"""Behaviour of admin.js's update-app flow, run under node with a stubbed DOM/fetch/confirmModal."""
import json
import re
import shutil
import subprocess
from pathlib import Path

import pytest

ADMIN = Path(__file__).resolve().parent.parent / "static" / "admin.js"
pytestmark = pytest.mark.skipif(not shutil.which("node"), reason="node not installed")


def _fn(src, header):
    """Source of the top-level function starting at `header`, up to its closing `\\n}\\n`."""
    i = src.index(header)
    return src[i:src.index("\n}\n", i) + 3]


HARNESS = """
const API_BASE = ''; const _esc = s => String(s); const _MAINT_DANGER = new Set(['update-app']);
const _MAINT_PROMPTS = {}; let _pollCalls = 0; function _pollMaint() { _pollCalls++; }
function _maintButtons() {}
const els = {}; const el = id => els[id] || (els[id] = {textContent: '', style: {}});
const document = {getElementById: el};
let check = {target: 'v1.1.5', current: '1.1.5', update_available: false};
let prompts = [], bodies = [], onConfirm = () => {};
const confirmModal = async (p) => { prompts.push(p); onConfirm(); return true; };
const fetch = async (url, init) => {
  if (init) { bodies.push(JSON.parse(init.body)); return {ok: true, json: async () => ({})}; }
  return {ok: true, json: async () => check};
};
"""
CASES = """
(async () => {
  const out = {};
  const run = async (extra) => { prompts = []; bodies = []; await applianceAction('update-app', extra);
    return {prompt: prompts[0], ref: bodies[0].ref}; };
  out.pending = await run({}); out.pendingBtn = el('maint-update-app').textContent;
  check = {target: 'v1.2.0', current: '1.1.5', update_available: true};
  await refreshUpdateCheck(false); out.updBtn = el('maint-update-app').textContent;
  out.upd = await run({});
  onConfirm = () => { _updateTarget = 'v9.9.9'; };            // a check lands while the dialog is open
  out.mid = await run({}); onConfirm = () => {};
  out.main = await run({ref: 'main'}); out.explicit = await run({ref: 'v1.0.0'});
  check = {error: 'x'}; _updateTarget = null;
  out.unknown = await run({});
  console.log(JSON.stringify(out));
})();
"""


def test_update_app_flow():
    src = ADMIN.read_text()
    code = "\n".join([HARNESS, "let _updateTarget = null, _updateRunning = null;",
                      _fn(src, "async function refreshUpdateCheck"), _fn(src, "function _updateAppPrompt"),
                      _fn(src, "async function applianceAction"), CASES])
    r = subprocess.run(["node", "-e", code], capture_output=True, text=True, timeout=30)
    assert r.returncode == 0, r.stderr
    o = json.loads(r.stdout.strip().splitlines()[-1])
    assert o["pending"]["ref"] == "v1.1.5" and o["pending"]["prompt"].startswith("Reinstall v1.1.5?")  # refreshed first
    assert o["pendingBtn"] == "↻ Reinstall v1.1.5"
    assert o["updBtn"] == "⬆ Update to v1.2.0" and o["upd"]["prompt"].startswith("Update to v1.2.0 now?")
    assert o["mid"]["ref"] == "v1.2.0" and "v1.2.0" in o["mid"]["prompt"]   # confirmed value is what is sent
    assert o["main"]["ref"] == "main" and "origin/main" in o["main"]["prompt"]
    assert o["explicit"]["prompt"].startswith("Install v1.0.0?") and o["explicit"]["ref"] == "v1.0.0"
    assert o["unknown"].get("ref") is None and o["unknown"]["prompt"].startswith("Install the newest release")
    assert not re.search("origin/main", o["upd"]["prompt"] + o["pending"]["prompt"])
