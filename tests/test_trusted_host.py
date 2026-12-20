"""DNS-rebinding guard: a same-origin match only counts over https or under a trusted Host name."""


import pytest
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

import config
from app import app
from core.security import _origin_allowed, host_trusted

TRUSTED = [
    "192.168.1.5", "192.168.1.5:8000", "10.0.0.1", "[::1]", "[::1]:8000", "[fe80::1]:80", "8.8.8.8",
    "localhost", "LOCALHOST:8000", "a.localhost", "localhost.", "pieria", "art-curator:8000", "Pieria.",
    "pieria.local", "pieria.local:8000", "x.lan", "x.home", "x.home.arpa", "x.internal", "x.intranet",
    "x.localdomain", "x.private", "my.fritz.box", "box.tail1234.ts.net", "evillocal", "a.b.c.local",
]
UNTRUSTED = [
    "", " ", "evil.example", "evil.example:8000", "1.2.3.4.evil.com", "0x7f.1", "2130706433", "12345",
    "127.1", "[1.2.3.4]", "::1", "[::1", "::1]", "a@b", "x@pieria", "pie ria", "pieria:abc", "pieria:",
    "pieria:99999", "pieria\x00", "pieria\r\nx", ".", "..local", ".local", "x.evil-lan", "foo.notlan",
    "fritz.box.evil.com", "x.local.evil.com", "lan.evil.com", "localhost.evil.com", "évil.local",
    "a..local", "-a.local", "x.ts.net.evil.com", "example.com",
]


@pytest.mark.parametrize("host", TRUSTED)
def test_trusted_hosts(host):
    assert host_trusted(host), host


@pytest.mark.parametrize("host", UNTRUSTED)
def test_untrusted_hosts(host):
    assert not host_trusted(host), host


def test_configured_hosts(monkeypatch):
    monkeypatch.setattr(config, "ALLOWED_HOSTS", ["art.example.com", ".corp.example"])
    monkeypatch.setattr(config, "ALLOWED_ORIGINS", ["http://other.example:9000"])
    for ok in ("art.example.com", "ART.example.com:8000", "x.corp.example", "a.b.corp.example",
               "other.example:1234"):
        assert host_trusted(ok), ok
    for bad in ("example.com", "evilart.example.com", "x.art.example.com", "corp.example",
                "x.corp.example.evil.com"):
        assert not host_trusted(bad), bad


def test_origin_rules(monkeypatch):
    assert _origin_allowed("http://192.168.1.5:8000", "192.168.1.5:8000")
    assert not _origin_allowed("http://evil.example:8000", "evil.example:8000")
    assert not _origin_allowed("https://evil.example", "evil.example")    # https alone is not enough
    assert not _origin_allowed("https://evil.example", "evil.example", "cross-site")
    assert _origin_allowed("https://evil.example", "evil.example", "same-origin")
    assert _origin_allowed("https://evil.example", "evil.example", https_alone_suffices=True)  # ws only
    assert not _origin_allowed("http://evil.example", "evil.example", "same-origin")  # http never
    assert not _origin_allowed("http://evil.example", "192.168.1.5")      # not same origin
    monkeypatch.setattr(config, "ALLOWED_ORIGINS", ["http://evil.example:8000"])
    assert _origin_allowed("http://evil.example:8000", "anything")        # allowlist unchanged


def _client(host, scheme="http", **kw):
    return TestClient(app, base_url=f"{scheme}://{host}", headers={"Origin": f"{scheme}://{host}"}, **kw)


REBOUND = "evil.example:8000"
GOOD = ["192.168.1.5:8000", "pieria.local:8000", "pieria:8000", "[::1]:8000"]


def test_rebinding_post_refused_with_useful_detail():
    with _client(REBOUND) as c:
        r = c.post("/playlists", data={"name": "x"})
        assert r.status_code == 403
        assert "SD_ALLOWED_HOSTS" in r.json()["detail"]


def test_plain_cross_origin_body_unchanged():
    with TestClient(app, headers={"Origin": "http://evil.example"}) as c:
        r = c.post("/playlists", data={"name": "x"})
        assert r.status_code == 403 and r.text == "cross-origin request blocked"


def test_rebinding_appliance_update_and_tokens_refused(monkeypatch):
    monkeypatch.setattr(config, "IS_APPLIANCE", True)
    with _client(REBOUND) as c:
        assert c.post("/api/appliance/update", json={"action": "update-app"}).status_code == 403
        assert c.post("/api/settings/api-tokens", json={"name": "x"}).status_code == 403


def test_token_list_referer_path():
    # Origin-less browser GET: only a Referer proves same-origin.
    for host, want in ((REBOUND, 403), ("192.168.1.5:8000", 200)):
        with TestClient(app, base_url=f"http://{host}") as c:
            r = c.get("/api/settings/api-tokens", headers={"Referer": f"http://{host}/admin"})
            assert r.status_code == want, (host, r.status_code)


def test_rebinding_websocket_refused():
    with _client(REBOUND) as c:
        with pytest.raises(WebSocketDisconnect) as e:
            with c.websocket_connect("/ws/rebdisp", headers={"host": REBOUND}):
                pass
        assert e.value.code == 1008


@pytest.mark.parametrize("host", GOOD)
def test_trusted_names_pass(host, monkeypatch):
    monkeypatch.setattr(config, "IS_APPLIANCE", True)
    with _client(host) as c:
        assert c.post("/playlists", data={"name": "ok"}).status_code != 403
        assert c.post("/api/settings/api-tokens", json={"name": "t"}).status_code == 201
        with c.websocket_connect("/ws/gooddisp", headers={"host": host}):
            pass


def test_https_custom_domain_passes_with_fetch_metadata():
    h = {"Sec-Fetch-Site": "same-origin"}
    with _client("art.example.com", scheme="https") as c:
        assert c.post("/playlists", data={"name": "ok"}, headers=h).status_code != 403
    with TestClient(app, base_url="https://art.example.com") as c:   # browser GET: no Origin
        r = c.get("/api/settings/api-tokens", headers={**h, "Referer": "https://art.example.com/admin"})
        assert r.status_code == 200
        r = c.get("/api/settings/api-tokens", headers=h)       # Referer stripped: the header is enough
        assert r.status_code == 200
    with _client("art.example.com", scheme="https") as c:
        assert c.options("/playlists", headers={"Access-Control-Request-Method": "POST",
                                                **h}).status_code == 204


@pytest.mark.parametrize("sfs", [None, "cross-site", "same-site", "none"])
def test_https_origin_over_plain_http_is_refused(sfs, monkeypatch):
    # The post-rebinding downgrade: https page of the attacker's own cert fetches http://its-name.
    monkeypatch.setattr(config, "IS_APPLIANCE", True)
    h = {"Origin": "https://evil.example:8000", **({"Sec-Fetch-Site": sfs} if sfs else {})}
    with TestClient(app, base_url="http://evil.example:8000") as c:
        assert c.post("/playlists", data={"name": "x"}, headers=h).status_code == 403
        assert c.post("/api/settings/api-tokens", json={"name": "x"}, headers=h).status_code == 403
        assert c.post("/api/appliance/update", json={"action": "update-app"}, headers=h).status_code == 403
        pre = c.options("/playlists", headers={**h, "Access-Control-Request-Method": "POST"})
        assert pre.status_code == 403
        r = c.get("/api/settings/api-tokens",
                  headers={k: v for k, v in {**h, "Referer": "https://evil.example:8000/"}.items()
                           if k != "Origin"})
        assert r.status_code == 403


def test_token_list_refusal_names_the_setting():
    with TestClient(app, base_url="http://art.example.com:8000") as c:
        r = c.get("/api/settings/api-tokens", headers={"Referer": "http://art.example.com:8000/admin"})
        assert r.status_code == 403 and "SD_ALLOWED_HOSTS" in r.json()["detail"]


def test_malformed_allowed_origins_never_raise(monkeypatch):
    monkeypatch.setattr(config, "ALLOWED_ORIGINS", ["http://[bad", "::::", "http://ok.example"])
    assert host_trusted("ok.example") and not host_trusted("evil.example")


def test_allowed_hosts_parsing(monkeypatch, caplog):
    got = config._parse_allowed_hosts(
        "https://Art.Example.com:8000/x, *.corp.example, .lan.example., plain.example., ,bad host,a@b")
    assert got == ["art.example.com", ".corp.example", ".lan.example", "plain.example"]
    assert "bad host" in caplog.text


def test_allowed_hosts_exact_and_suffix(monkeypatch):
    monkeypatch.setattr(config, "ALLOWED_HOSTS", ["art.example.com", ".corp.example"])
    for host in ("art.example.com:8000", "x.corp.example:8000"):
        with _client(host) as c:
            assert c.post("/playlists", data={"name": "ok"}).status_code != 403
    with _client("evil.example:8000") as c:
        assert c.post("/playlists", data={"name": "ok"}).status_code == 403


def test_allowed_origins_unchanged(monkeypatch):
    monkeypatch.setattr(config, "ALLOWED_ORIGINS", ["http://evil.example:8000"])
    with _client(REBOUND) as c:
        assert c.post("/playlists", data={"name": "ok"}).status_code != 403


def test_no_origin_callers_and_public_feed_unchanged():
    with TestClient(app, base_url=f"http://{REBOUND}") as c:   # curl / e-ink / HA send no Origin
        assert c.post("/playlists", data={"name": "ok"}).status_code != 403
        assert c.get("/api/catalog", headers={"Origin": "http://other.example"}).headers[
            "access-control-allow-origin"] == "*"


def test_warning_logged_once_per_host_and_capped(caplog):
    from core import security
    security._warned_hosts.clear()
    with caplog.at_level("WARNING", logger="core.security"):
        for _ in range(3):
            security.host_refusal("http://a.example", "a.example")
        for i in range(50):
            security.host_refusal(f"http://h{i}.example", f"h{i}.example")
    assert len(caplog.records) == 20
