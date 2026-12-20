"""Origin/CORS trust checks shared by the CORS middleware, the appliance-update route, and the
`/ws` handshake.

The app is a no-login LAN kiosk (ADR-013/015): the trust boundary is "you are a device on my
LAN". These helpers decide whether a request's `Origin` header should be treated as trusted
(same-origin under a trusted Host name or https, or explicitly configured via `SD_ALLOWED_ORIGINS`;
extra plain-http names via `SD_ALLOWED_HOSTS`) — closes DNS rebinding.
"""

import functools
import ipaddress
import logging
import re
from urllib.parse import urlsplit

import config

logger = logging.getLogger(__name__)

# The read-only public FEED (what integrations consume) stays cross-origin readable even when the
# Origin isn't otherwise trusted — shared by the CORS middleware's is_public_read check.
_PUBLIC_FEED_GET_PREFIXES = ("/next-image", "/api/catalog", "/display/")

# Names that only resolve on a LAN / router (a rebinding page cannot sit under them from the internet).
_LAN_SUFFIXES = (".local", ".lan", ".home", ".home.arpa", ".internal", ".intranet", ".localdomain",
                 ".private", ".fritz.box", ".ts.net")
_LABEL = re.compile(r"[a-z0-9_]([a-z0-9_-]*[a-z0-9_])?")
_PORT = re.compile(r"[0-9]{1,5}")

HOST_HINT = ("Pieria was opened under a name that is not trusted over plain http. Open it by its IP "
             "address or .local name, or add the name to SD_ALLOWED_HOSTS.")


def _split_host(host: str) -> str | None:
    """Host header -> lowercase hostname without port or one trailing dot; None when malformed."""
    host = host.strip().lower() if isinstance(host, str) else ""
    if not host or not host.isascii() or not host.isprintable() or " " in host or "@" in host:
        return None
    if host.startswith("["):
        end = host.find("]")
        if end == -1:
            return None
        name, rest = host[:end + 1], host[end + 1:]
        if rest and not (rest[0] == ":" and _PORT.fullmatch(rest[1:]) and int(rest[1:]) < 65536):
            return None
    else:
        name, sep, port = host.partition(":")
        if sep and not (_PORT.fullmatch(port) and int(port) < 65536):
            return None
    if name.endswith(".") and not name.startswith("["):
        name = name[:-1]
    return name or None


def _is_ip(name: str) -> bool:
    bracketed = name.startswith("[") and name.endswith("]")
    try:
        ip = ipaddress.ip_address(name[1:-1] if bracketed else name)
    except ValueError:
        return False
    return ip.version == 6 if bracketed else True


def _name_in(name: str, entries) -> bool:
    for e in entries:
        e = e.strip().lower().rstrip(".")
        if e.startswith("."):
            if len(e) > 1 and name.endswith(e):
                return True
        elif e and name == e:
            return True
    return False


@functools.lru_cache(maxsize=8)
def _origin_hosts(origins: tuple) -> tuple:
    """Hostnames of the SD_ALLOWED_ORIGINS entries; a malformed entry is skipped, never raises."""
    out = []
    for o in origins:
        try:
            h = urlsplit(o).hostname
        except ValueError:
            continue
        if h:
            out.append(h)
    return tuple(out)


def host_trusted(host: str) -> bool:
    """True when the Host header names the box in a way a rebinding page cannot (see module doc)."""
    name = _split_host(host)
    if name is None:
        return False
    if _is_ip(name):
        return True
    if not all(_LABEL.fullmatch(lb) for lb in name.split(".")):
        return False
    if name == "localhost" or name.endswith(".localhost"):
        return True
    if "." not in name:
        return not name.isdigit()
    if name.endswith(_LAN_SUFFIXES):
        return True
    return _name_in(name, list(getattr(config, "ALLOWED_HOSTS", [])) + list(
        _origin_hosts(tuple(config.ALLOWED_ORIGINS))))


def _same_origin(origin: str, host: str) -> bool:
    """True when the request Origin points back at the same host:port the request was addressed to
    (the kiosk loading its own page). Origin is `scheme://host[:port]`; Host is `host[:port]`."""
    sep = origin.find("://")
    return bool(origin) and bool(host) and sep != -1 and origin[sep + 3:] == host


def _origin_allowed(origin: str, host: str, sec_fetch_site: str | None = None, *,
                    https_alone_suffices: bool = False) -> bool:
    """SD_ALLOWED_ORIGINS entries pass. Otherwise Origin must match Host AND either Host is a trusted
    name, or (untrusted name) Origin is https with `Sec-Fetch-Site: same-origin` — browsers omit that
    header on plain http and script cannot set it, so a rebound page fetching http://its-name with an
    https Origin is refused. https_alone_suffices drops the header test for the websocket handshake
    only (browsers send no Sec-Fetch-Site on wss and mixed content blocks ws:// from https pages).
    Never X-Forwarded-*."""
    if origin in config.ALLOWED_ORIGINS:
        return True
    if not _same_origin(origin, host):
        return False
    if host_trusted(host):
        return True
    if not origin.lower().startswith("https://"):
        return False
    return https_alone_suffices or (sec_fetch_site or "").strip() == "same-origin"


_warned_hosts: set[str] = set()


def host_refusal(origin: str, host: str, sec_fetch_site: str | None = None, **kw) -> str | None:
    """HOST_HINT when a request was refused only because its Host name is untrusted (else None);
    logs one warning per distinct host, capped."""
    if (not origin or _origin_allowed(origin, host, sec_fetch_site, **kw)
            or not _same_origin(origin, host) or host_trusted(host)):
        return None
    safe = "".join(c if c.isprintable() else "?" for c in (_split_host(host) or "?")[:100])
    if safe not in _warned_hosts and len(_warned_hosts) < 20:
        _warned_hosts.add(safe)
        logger.warning("Refused a request under untrusted host name %r; open Pieria by IP or .local "
                       "name, or add %s to SD_ALLOWED_HOSTS.", safe, safe)
    return HOST_HINT
