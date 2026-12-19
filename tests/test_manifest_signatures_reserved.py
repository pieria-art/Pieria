"""`signatures` (post-quantum agility) is RESERVED: old clients ignore it, but it is covered by the
Ed25519 `signature`, so it cannot be tampered with after signing (docs/manifest-v2.md)."""

import copy

import federation
import publisher
from manifest_validator import is_valid


def _signed_with_extra():
    manifest = {
        "manifest_version": 2, "id": "c", "title": "C",
        "publisher": {"id": "p", "name": "P"},
        "items": [{"id": "a", "title": "A",
                   "image": {"full_url": "https://pub.test/a.jpg", "license": "CC0-1.0"}}],
        "signatures": [{"alg": "future-pq-sig", "public_key": "AAAA", "signature": "BBBB"}],
    }
    priv, _pub = publisher.keygen()
    return publisher.sign_manifest(manifest, priv)


def test_unknown_alg_signatures_array_validates():
    assert is_valid(_signed_with_extra())


def test_unknown_alg_signatures_array_verifies_ed25519():
    m = _signed_with_extra()
    assert federation.verify_signature(m)
    assert "signatures" in federation.canonical_bytes(m).decode()  # covered by the Ed25519 signature


def test_tampering_with_signatures_array_breaks_verification():
    m = _signed_with_extra()
    t = copy.deepcopy(m)
    t["signatures"][0]["signature"] = "CCCC"
    assert not federation.verify_signature(t)
    t = copy.deepcopy(m)
    t["signatures"].append({"alg": "x", "public_key": "k", "signature": "s"})
    assert not federation.verify_signature(t)
    t = copy.deepcopy(m)
    del t["signatures"]
    assert not federation.verify_signature(t)
