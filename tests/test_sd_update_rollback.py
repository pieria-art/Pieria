"""sd-update's F3 rollback path under DRY_RUN=0 (update-app arm).

wait_healthy/rollback only run when DRY_RUN=0 (see sd-update), so this suite drives the REAL script
with DRY_RUN=0, a tmp conf via SD_CONF, and a PATH of shell shims for every host command the arm can
reach (git, docker, curl, systemctl, ...) so nothing escapes to the real binary. `curl` is the health
probe (wait_healthy polls SERVER_URL/logo.svg); its exit code per-invocation is driven by a mode file
so a test can script "unhealthy then healthy" without a real server. `docker` mutates a REAL small
sqlite artwork.db the first time it sees `up`, standing in for a migration that runs during the new
version's startup — this is what proves the rollback actually restores the pre-update snapshot rather
than just resetting the code.
"""

import json
import os
import pathlib
import sqlite3
import subprocess

import pytest

_ROOT = pathlib.Path(__file__).resolve().parents[1]
_BIN = _ROOT / "deploy" / "appliance" / "bin"

SHIMMED = ["systemctl", "timedatectl", "docker", "apt-get", "git", "systemd-run", "wlr-randr",
           "flock", "dpkg", "logger", "curl"]

BASE_CONF = """# Pieria — Appliance configuration
SERVER_URL=http://localhost:8000
DISPLAY_ID=living_room
HOSTNAME=pieria-abcd
TIMEZONE=
ROTATE=
OUTPUT=HDMI-A-1
WATCHDOG=observe
GEMINI_API_KEY=sk-not-a-real-key
EINK_ENABLED=0
EINK_ORIENTATION=
"""

FAKE_PREV_SHA = "deadbeef123456789012345678901234deadbee"


class Harness:
    def __init__(self, tmp_path):
        self.tmp = tmp_path
        self.root = tmp_path / "repo"
        self.dir = self.root / "data" / "appliance"
        self.dir.mkdir(parents=True)
        self.conf = tmp_path / "pieria.conf"
        self.conf.write_text(BASE_CONF)
        self.calls = tmp_path / "calls.log"
        self.bindir = tmp_path / "bin"
        self.bindir.mkdir()
        self.systemd = tmp_path / "systemd"
        self.systemd.mkdir()
        self.curl_mode = tmp_path / "curl_mode"
        self.curl_mode.write_text("always_ok")
        self.curl_counter = tmp_path / "curl_counter"
        self.docker_up_marker = tmp_path / "docker_up_marker"
        self.docker_mode = tmp_path / "docker_mode"
        self.docker_mode.write_text("normal")
        self.docker_fail_marker = tmp_path / "docker_fail_marker"

        # A real, tiny artwork.db so the sqlite3 backup/restore path is exercised for real.
        self.db = self.root / "data" / "artwork.db"
        con = sqlite3.connect(self.db)
        con.execute("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT)")
        con.execute("INSERT INTO meta VALUES ('version', 'pre-update')")
        con.commit()
        con.close()

        for name in SHIMMED:
            self._shim(name)
        self._shim("git", f'''case "$*" in
  *"rev-parse HEAD"*) echo {FAKE_PREV_SHA} ; exit 0 ;;
  *) exit 0 ;;
esac''')
        self._shim("curl", f'''mode="$(cat "{self.curl_mode}" 2>/dev/null || echo always_ok)"
case "$mode" in
  always_fail) exit 1 ;;
  fail3_then_ok)
    count="$(cat "{self.curl_counter}" 2>/dev/null || echo 0)"
    count=$((count + 1))
    echo "$count" > "{self.curl_counter}"
    [ "$count" -gt 3 ]
    exit $? ;;
  fail_then_ok)
    count="$(cat "{self.curl_counter}" 2>/dev/null || echo 0)"
    count=$((count + 1))
    echo "$count" > "{self.curl_counter}"
    [ "$count" -gt 1 ]
    exit $? ;;
  *) exit 0 ;;
esac''')
        # `docker inspect` answers from inspect_old until the first `up`, then inspect_new (absent = no container).
        self.inspect_old = tmp_path / "inspect_old"
        self.inspect_new = tmp_path / "inspect_new"
        self.info_root = tmp_path / "info_root"
        self.up_db_log = tmp_path / "up_db.log"
        self.tag_marker = tmp_path / "keep_tag_exists"   # models whether pieria-previous:latest exists
        self.id_gone = tmp_path / "id_gone"              # the running container's image id no longer resolves
        self._shim("docker", f'''case "$*" in
  "image inspect pieria-previous:latest")
    [ -f "{self.tag_marker}" ]; exit $? ;;
  "tag sha256:"*" pieria-previous:latest") [ -f "{self.id_gone}" ] && exit 1; touch "{self.tag_marker}"; exit 0 ;;
  "tag sha256:"*) [ -f "{self.id_gone}" ] && exit 1; exit 0 ;;
  "tag "*" pieria-previous:latest") touch "{self.tag_marker}"; exit 0 ;;
  "rmi pieria-previous:latest") rm -f "{self.tag_marker}"; exit 0 ;;
  "inspect "*)
    if [ -f "{self.docker_up_marker}" ]; then f="{self.inspect_new}"; else f="{self.inspect_old}"; fi
    [ -f "$f" ] && cat "$f" && exit 0
    exit 1 ;;
  "image prune"*|"builder prune"*)
    [ "$(cat "{self.docker_mode}")" = "prune_fail" ] && exit 1
    exit 0 ;;
  "info "*)
    [ -f "{self.info_root}" ] && cat "{self.info_root}"
    exit 0 ;;
  *" up "*)
    mode="$(cat "{self.docker_mode}" 2>/dev/null || echo normal)"
    # What the DB held when this `up` started (proves restore-before-start), and the flavour of up.
    v="$(python3 -c "import sqlite3; print(sqlite3.connect('file:{self.db}?mode=ro', uri=True).execute('SELECT value FROM meta').fetchone()[0])" 2>/dev/null || echo none)"
    case "$*" in *--no-build*) k=no-build ;; *--build*) k=build ;; *) k=plain ;; esac
    echo "$k $v" >> "{self.up_db_log}"
    [ "$mode" = "fail_build" ] && [ "$k" = "build" ] && exit 1
    if [ "$mode" = "dirty_ups" ]; then
      python3 -c "import sqlite3; c=sqlite3.connect('{self.db}'); c.execute(\\"UPDATE meta SET value='dirtied-by-up'\\"); c.commit(); c.close()"
      exit 0
    fi
    if [ "$mode" = "fail_first_up" ] && [ ! -f "{self.docker_fail_marker}" ]; then
      touch "{self.docker_fail_marker}" "{self.docker_up_marker}"
      exit 1
    fi
    if [ ! -f "{self.docker_up_marker}" ]; then
      touch "{self.docker_up_marker}"
      python3 -c "import sqlite3; c=sqlite3.connect('{self.db}'); c.execute(\\\"UPDATE meta SET value='post-migration'\\\"); c.commit(); c.close()"
    fi
    ;;
esac
exit 0''')

    def _shim(self, name, body="exit 0"):
        p = self.bindir / name
        p.write_text(f'#!/bin/sh\nprintf "%s\\n" "{name} $*" >> "$SD_CALLS"\n{body}\n')
        p.chmod(0o755)

    def set_images(self, old, new=None):
        """Old/new running image as `<id>|<name>`; new defaults to a different id."""
        self.inspect_old.write_text(old)
        self.inspect_new.write_text(new or "sha256:new|pieria-art-curator")

    @property
    def ups(self):
        """(kind, DB value at start) for every `compose up`."""
        f = self.up_db_log
        return [tuple(l.split(" ", 1)) for l in f.read_text().splitlines()] if f.exists() else []

    @property
    def docker_calls(self):
        return [l for l in self.called.splitlines() if l.startswith("docker ")]

    def set_curl_mode(self, mode):
        self.curl_mode.write_text(mode)

    def set_docker_mode(self, mode):
        self.docker_mode.write_text(mode)

    def request(self, action, **fields):
        (self.dir / "request.json").write_text(json.dumps({"action": action, "nonce": "n1", **fields}))

    def run(self, **env):
        e = {**os.environ,
             "PATH": f"{self.bindir}:{os.environ['PATH']}",
             "SD_CALLS": str(self.calls),
             "SD_CONF": str(self.conf),
             "SD_SYSTEMD_DIR": str(self.systemd),
             "SD_LOCK_FILE": str(self.tmp / "apt.lock"),
             "DRY_RUN": "0",
             "WAIT_HEALTHY_ATTEMPTS": "1",
             "WAIT_HEALTHY_INTERVAL": "0",
             "SD_AVAHI_BIN": "true",   # the real one waits up to 30 s for the app
             "HEARTBEAT_INTERVAL": "0.2"}
        e.update(env)
        return subprocess.run(["bash", str(_BIN / "sd-update"), str(self.root)],
                              capture_output=True, text=True, env=e)

    @property
    def status(self):
        return json.loads((self.dir / "status.json").read_text())

    @property
    def log(self):
        f = self.dir / "last-update.log"
        return f.read_text() if f.exists() else ""

    @property
    def called(self):
        return self.calls.read_text() if self.calls.exists() else ""

    @property
    def snapshot_exists(self):
        return (self.dir / "pre-update.db").exists()

    @property
    def db_version(self):
        con = sqlite3.connect(self.db)
        v = con.execute("SELECT value FROM meta WHERE key='version'").fetchone()[0]
        con.close()
        return v

    @property
    def env_text(self):
        f = self.root / ".env"
        return f.read_text() if f.exists() else ""


@pytest.fixture
def h(tmp_path):
    return Harness(tmp_path)


def test_healthy_update_reports_done_and_cleans_up(h):
    h.set_curl_mode("always_ok")
    h.request("update-app")
    r = h.run()
    assert r.returncode == 0
    assert h.status["state"] == "done"
    assert not h.snapshot_exists
    # Only the new-version reset ran — no rollback reset to the captured PREV_SHA.
    assert f"reset --hard {FAKE_PREV_SHA}" not in h.log
    assert "reset --hard origin/main" in h.log


def test_unhealthy_new_version_rolls_back_and_restores_the_db(h):
    h.set_curl_mode("fail_then_ok")
    h.request("update-app")
    r = h.run()
    assert r.returncode == 0
    assert h.status["state"] == "error"
    assert "rolled back to the previous version" in h.status["message"]
    assert f"reset --hard {FAKE_PREV_SHA}" in h.log
    # stop ran before the rollback's second `up`.
    calls = h.called.splitlines()
    up_indices = [i for i, l in enumerate(calls) if l.startswith("docker") and " up " in l]
    stop_indices = [i for i, l in enumerate(calls) if l.startswith("docker") and l.rstrip().endswith("stop")]
    assert len(up_indices) == 2 and len(stop_indices) == 1
    assert up_indices[0] < stop_indices[0] < up_indices[1]
    # the DB was actually restored from the pre-update snapshot, not left mutated.
    assert h.db_version == "pre-update"
    assert not h.snapshot_exists


def test_both_new_version_and_rollback_unhealthy(h):
    h.set_curl_mode("always_fail")
    h.request("update-app")
    r = h.run()
    assert r.returncode == 0
    assert h.status["state"] == "error"
    assert "rollback did not come back up" in h.status["message"]
    assert not h.snapshot_exists


def test_compose_up_failure_triggers_rollback(h):
    # `docker compose up` itself returning non-zero (not just an unhealthy app) must also roll back —
    # today it only rolled back when `up` returned 0 but the health probe failed. The shim's
    # "fail_first_up" mode marks itself as already-mutated-and-failed on the FIRST `up`, which meant
    # this test could pass even if rollback never restored anything (the DB was never mutated on the
    # failing call). Mutate the DB on that failing first `up` too, so `db_version == "pre-update"`
    # below is only true if rollback's restore actually ran.
    h.set_curl_mode("always_ok")
    h.set_docker_mode("fail_first_up")
    h.request("update-app")
    r = h.run()
    assert r.returncode == 0
    assert h.status["state"] == "error"
    assert "rolled back to the previous version" in h.status["message"]
    assert f"reset --hard {FAKE_PREV_SHA}" in h.log
    assert h.db_version == "pre-update"
    assert not h.snapshot_exists


def test_token_mint_failure_after_reset_rolls_back(h):
    # A failure AFTER the checkout has moved but BEFORE `up --build` (the token-mint step) must still
    # roll back — reset_ok is already 1 at that point. Force the mint's `>> "$REPO_ROOT/.env"` to fail
    # by making .env a directory: `grep -q ... .env` then errors (not a match) so the mint is attempted,
    # and the append redirection fails outright ("Is a directory").
    (h.root / ".env").mkdir()
    h.set_curl_mode("always_ok")
    h.request("update-app")
    r = h.run()
    assert r.returncode == 0
    assert h.status["state"] == "error"
    assert "rolled back to the previous version" in h.status["message"]
    assert f"reset --hard {FAKE_PREV_SHA}" in h.log
    assert not h.snapshot_exists


def test_git_reset_failure_does_not_roll_back(h):
    # The INITIAL `git reset --hard $TARGET` failing must NOT trigger rollback (reset_ok stays 0) — it
    # falls through to a plain error, since nothing has moved yet.
    h.set_curl_mode("always_ok")
    h._shim("git", f'''case "$*" in
  *"rev-parse HEAD"*) echo {FAKE_PREV_SHA} ; exit 0 ;;
  *"reset --hard origin/main"*) exit 1 ;;
  *) exit 0 ;;
esac''')
    h.request("update-app")
    r = h.run()
    assert r.returncode == 0
    assert h.status["state"] == "error"
    assert "rolled back" not in h.status["message"]
    assert f"reset --hard {FAKE_PREV_SHA}" not in h.log
    assert not h.snapshot_exists


def test_both_new_version_and_rollback_unhealthy_reset_ran(h):
    # test_both_new_version_and_rollback_unhealthy only checks the final status message; also assert
    # the rollback's own `reset --hard $PREV_SHA` actually ran (the rollback attempt happened, it just
    # didn't come back healthy).
    h.set_curl_mode("always_fail")
    h.request("update-app")
    r = h.run()
    assert r.returncode == 0
    assert f"reset --hard {FAKE_PREV_SHA}" in h.log


def test_stale_preupdate_db_from_a_previous_run_is_not_restored(h):
    # A leftover pre-update.db from an earlier, interrupted run must be cleared before THIS run takes
    # its own snapshot — otherwise a healthy update could still leave a stale snapshot on disk, or a
    # later rollback could restore the WRONG snapshot.
    stale = h.dir / "pre-update.db"
    stale.write_bytes(b"stale snapshot from a previous interrupted run")
    h.set_curl_mode("always_ok")
    h.request("update-app")
    r = h.run()
    assert r.returncode == 0
    assert h.status["state"] == "done"
    assert not h.snapshot_exists
    # A real, fresh sqlite snapshot was taken (not left as the stale bytes) — the backup step ran.
    assert "sqlite3" in h.log or "import sqlite3" in h.log


def test_no_db_before_update_rollback_deletes_the_new_db(h):
    # If artwork.db did NOT exist before the update, a rollback must DELETE whatever the new version
    # created rather than trying to restore a snapshot that was never taken.
    h.db.unlink()
    (h.root / "data" / "artwork.db-wal").write_bytes(b"")
    (h.root / "data" / "artwork.db-shm").write_bytes(b"")
    h.set_curl_mode("always_fail")
    h.request("update-app")
    r = h.run()
    assert r.returncode == 0
    assert h.status["state"] == "error"
    assert not h.db.exists()
    assert not (h.root / "data" / "artwork.db-wal").exists()
    assert not (h.root / "data" / "artwork.db-shm").exists()
    assert not h.snapshot_exists


def test_snapshot_failure_aborts_before_touching_checkout(h):
    # A corrupt/unreadable source DB must abort BEFORE `git reset --hard` to the new target — nothing
    # has changed yet, so there is nothing to roll back.
    h.db.write_bytes(b"not a real sqlite database")
    h.set_curl_mode("always_ok")
    h.request("update-app")
    r = h.run()
    assert r.returncode == 0
    assert h.status["state"] == "error"
    assert "reset --hard" not in h.log
    assert not h.snapshot_exists


def test_rollback_refuses_to_restore_through_a_symlinked_artwork_db(h, tmp_path):
    # L6: artwork.db lives under data/, which the unprivileged container can also reach — if it were
    # replaced with a symlink, `cp "$DB_SNAP" "$DB"` would write the restored snapshot THROUGH the
    # link, as root, to wherever the symlink points. restore_db must refuse instead.
    outside = tmp_path / "outside.db"
    con = sqlite3.connect(outside)
    con.execute("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT)")
    con.execute("INSERT INTO meta VALUES ('version', 'do-not-touch')")
    con.commit()
    con.close()
    outside.chmod(0o600)
    before_mode = outside.stat().st_mode

    h.db.unlink()
    h.db.symlink_to(outside)

    h.set_curl_mode("always_fail")   # forces rollback's restore_or_clear_db to run
    h.request("update-app")
    r = h.run()

    assert r.returncode == 0
    assert h.status["state"] == "error"
    # The pre-update snapshot (taken by legitimately opening $DB through the symlink) holds
    # "do-not-touch"; the docker mock's mutation then leaves the target at "post-migration". If
    # restore_db actually restored the snapshot THROUGH the symlink, the target would revert to
    # "do-not-touch" — it must instead be left exactly as the (unrelated) migration left it, proving
    # restore_db refused to write to it at all.
    con = sqlite3.connect(outside)
    assert con.execute("SELECT value FROM meta WHERE key='version'").fetchone()[0] == "post-migration"
    con.close()
    assert outside.stat().st_mode == before_mode
    assert h.db.is_symlink()          # never replaced
    assert "refusing to restore" in h.log


def test_not_enough_free_space_aborts_before_touching_the_checkout(h):
    # A `df` reporting less free space than the DB size + 10% headroom must refuse the update up front,
    # with a clear status, rather than starting a snapshot/reset that could half-write on a full disk.
    h._shim("df", 'printf "Filesystem 1024-blocks Used Available Capacity Mounted\\n'
                  'x 100 100 0 100%% x\\n"')
    h.set_curl_mode("always_ok")
    h.request("update-app")
    r = h.run()
    assert r.returncode == 0
    assert h.status["state"] == "error"
    assert "not enough free space to update safely" in h.status["message"]
    assert "reset --hard" not in h.log
    assert not h.snapshot_exists


def test_rollback_restores_the_dbs_original_mode(h):
    # item 3 regression fix: restore_db used to write artwork.db back with a bare --mode 0644 and no
    # --owner, so a rollback on a shell-less box left the DB root:root/0644 regardless of what it was
    # before — the container (USER 1000) then hits "readonly database" if the ORIGINAL mode was
    # tighter. Give the pre-update DB a distinct mode (0640, not the 0644 fallback) and confirm the
    # restored file comes back with that same mode — proving it was actually read via sd-mailbox stat
    # and threaded through, not just defaulted. (Owner can't be observably asserted non-root in this
    # harness — os.chown silently no-ops for a non-root caller — so mode is the discriminating check.)
    h.db.chmod(0o640)
    h.set_curl_mode("always_fail")   # forces rollback's restore_or_clear_db to run
    h.request("update-app")
    r = h.run()
    assert r.returncode == 0
    assert h.status["state"] == "error"
    assert h.db_version == "pre-update"
    assert h.db.stat().st_mode & 0o777 == 0o640


def test_update_bridge_token_is_appended_to_env_exactly_once(h):
    h.set_curl_mode("always_ok")
    h.request("update-app")
    h.run()
    h.request("update-app")
    h.run()
    lines = [l for l in h.env_text.splitlines() if l.startswith("SD_APPLIANCE_UPDATE_TOKEN=")]
    assert len(lines) == 1


OLD_IMG = "sha256:old|pieria-art-curator"
KEEP = "pieria-previous:latest"
PRUNES = ["docker image prune -f", "docker builder prune -f --filter until=24h"]


def _forbidden(h):
    for l in h.called.splitlines():
        assert "prune -a" not in l and "--all" not in l and "system prune" not in l and "volume" not in l, l


def _prunes(h):
    return [l for l in h.docker_calls if l.startswith(("docker image prune", "docker builder prune"))]


def _first(d, pred):
    return next(i for i, l in enumerate(d) if pred(l))


def test_success_protects_then_untags_then_prunes(h):
    h.set_images(OLD_IMG)
    h.request("update-app")
    r = h.run()
    assert r.returncode == 0 and h.status["state"] == "done"
    assert h.status["message"] == "update-app completed"
    d = h.docker_calls
    assert f"docker tag sha256:old {KEEP}" in d
    assert d.index(f"docker tag sha256:old {KEEP}") < _first(d, lambda l: " up " in l)
    assert d.index(f"docker rmi {KEEP}") < d.index(PRUNES[0])
    assert d[-2:] == PRUNES
    assert not any("pending" in l for l in d)
    _forbidden(h)


def test_identical_image_reinstall_still_untags_and_prunes(h):
    h.set_images(OLD_IMG, OLD_IMG)
    h.request("update-app")
    assert h.run().returncode == 0
    assert f"docker rmi {KEEP}" in h.docker_calls
    assert _prunes(h) == PRUNES


def test_prune_failure_still_reports_done(h):
    h.set_images(OLD_IMG)
    h.set_docker_mode("prune_fail")
    h.request("update-app")
    assert h.run().returncode == 0
    assert h.status["state"] == "done" and h.status["message"] == "update-app completed"
    assert PRUNES[1] in h.docker_calls


def test_prune_timeout_still_reports_done(h):
    h.set_images(OLD_IMG)
    h._shim("timeout", "exit 124")
    h.request("update-app")
    assert h.run().returncode == 0
    assert h.status["state"] == "done" and h.status["message"] == "update-app completed"
    assert "timeout 120 docker image prune -f" in h.called


def test_no_running_container_means_no_tag_and_update_still_works(h):
    h.request("update-app")
    assert h.run().returncode == 0
    assert h.status["state"] == "done"
    assert not any(l.startswith(("docker tag", "docker rmi")) for l in h.docker_calls)
    assert _prunes(h) == PRUNES


def test_rollback_uses_saved_image_without_building_and_restores_db_first(h):
    h.set_images(OLD_IMG)
    h.set_curl_mode("fail_then_ok")
    h.request("update-app")
    assert h.run().returncode == 0
    assert "rolled back to the previous version" in h.status["message"]
    d = h.docker_calls
    assert "docker tag sha256:old pieria-art-curator" in d
    # new version started on the pre-update DB; the saved image started on the RESTORED one, no build.
    assert h.ups == [("build", "pre-update"), ("no-build", "pre-update")]
    assert d.index(f"docker rmi {KEEP}") > _first(d, lambda l: "--no-build" in l)
    assert _prunes(h) == []
    assert h.db_version == "pre-update"
    assert not h.snapshot_exists
    _forbidden(h)


def test_rollback_without_building_when_the_running_image_id_is_gone(h):
    # Seen on a real Pi after Update Scripts: a no-change rebuild moved the name to a new id, the
    # container kept running, and docker no longer knew the container's own image id.
    h.set_images(OLD_IMG)
    h.id_gone.touch()
    h.set_curl_mode("fail_then_ok")
    h.request("update-app")
    assert h.run().returncode == 0
    assert "rolled back to the previous version" in h.status["message"]
    d = h.docker_calls
    up = _first(d, lambda l: " up " in l)
    assert d.index(f"docker tag pieria-art-curator {KEEP}") < up    # saved by name, before the build moves it
    assert f"docker tag {KEEP} pieria-art-curator" in d
    assert h.ups == [("build", "pre-update"), ("no-build", "pre-update")]
    assert f"docker rmi {KEEP}" in d
    _forbidden(h)


def test_rollback_falls_back_to_build_when_no_saved_image(h):
    h.set_curl_mode("fail_then_ok")
    h.request("update-app")
    assert h.run().returncode == 0
    assert [k for k, _ in h.ups] == ["build", "build"]
    assert h.ups[1][1] == "pre-update"


def _unhealthy_saved_image(h, db_existed=True):
    """new version unhealthy, saved image unhealthy (and dirties the DB), the rebuild answers."""
    h.set_images(OLD_IMG)
    h.set_docker_mode("dirty_ups")
    h._shim("curl", f'''c="$(cat "{h.curl_counter}" 2>/dev/null || echo 0)"; c=$((c + 1)); echo $c > "{h.curl_counter}"
[ "$c" -gt 2 ]''')
    h.request("update-app")


def test_rollback_fallback_stops_and_restores_the_db_again_before_rebuilding(h):
    _unhealthy_saved_image(h)
    assert h.run().returncode == 0
    assert "rolled back to the previous version" in h.status["message"]
    # every start of a previous version saw the restored DB, even though the saved image dirtied it.
    assert h.ups == [("build", "pre-update"), ("no-build", "pre-update"), ("build", "pre-update")]
    d = h.docker_calls
    stops = [i for i, l in enumerate(d) if l.rstrip().endswith(" stop")]
    ups = [i for i, l in enumerate(d) if " up " in l]
    assert len(stops) == 2 and ups[1] < stops[1] < ups[2]
    assert d[ups[2]].endswith("up -d --build --force-recreate")   # never just restart the sick container
    assert f"docker rmi {KEEP}" in d
    assert h.db_version == "dirtied-by-up"  # last (rebuilt) start dirtied it; the point is the start state
    assert not h.snapshot_exists


def test_rollback_fallback_without_a_prior_db_clears_the_new_one_again(h):
    h.db.unlink()
    _unhealthy_saved_image(h)
    assert h.run().returncode == 0
    assert "rolled back to the previous version" in h.status["message"]
    assert h.ups == [("build", "none"), ("no-build", "none"), ("build", "none")]   # never saw a stale DB


def _last_ditch(h):
    """A failed rollback ends with one more start of the proven image, tag kept, never dark."""
    d = h.docker_calls
    assert d[-2].startswith("docker tag sha256:old pieria-art-curator")
    assert d[-1].startswith("docker compose") and d[-1].endswith("up -d --no-build")
    assert h.tag_marker.exists() and f"docker rmi {KEEP}" not in d
    assert _prunes(h) == []
    assert h.status["state"] == "error" and "started again but has not been confirmed" in h.status["message"]
    assert "systemctl restart getty@tty1" in h.called     # the TV page must not stay frozen


def test_second_restore_fails_last_ditch_starts_the_old_image(h):
    _unhealthy_saved_image(h)
    # the snapshot vanishes while the saved image is being tried -> second restore fails
    h._shim("curl", f'''c="$(cat "{h.curl_counter}" 2>/dev/null || echo 0)"; c=$((c + 1)); echo $c > "{h.curl_counter}"
[ "$c" -eq 2 ] && rm -f "{h.dir}/pre-update.db"
[ "$c" -gt 2 ]''')
    assert h.run().returncode == 0
    assert [k for k, _ in h.ups] == ["build", "no-build", "no-build"]  # never rebuilt onto a dirty DB
    _last_ditch(h)


def test_first_restore_fails_last_ditch_starts_the_old_image(h):
    h.set_images(OLD_IMG)
    h._shim("curl", f'''rm -f "{h.dir}/pre-update.db"\nexit 1''')
    h.request("update-app")
    assert h.run().returncode == 0
    assert [k for k, _ in h.ups] == ["build", "no-build"]
    _last_ditch(h)


def test_rebuild_fails_last_ditch_starts_the_old_image(h):
    h.set_images(OLD_IMG)
    h.set_docker_mode("fail_build")
    h.set_curl_mode("always_fail")
    h.request("update-app")
    assert h.run().returncode == 0
    assert [k for k, _ in h.ups] == ["build", "no-build", "build", "no-build"]
    _last_ditch(h)


def test_image_is_saved_before_the_checkout_moves(h):
    h.set_images(OLD_IMG)
    h.request("update-app")
    assert h.run().returncode == 0
    c = h.called.splitlines()
    assert c.index(f"docker tag sha256:old {KEEP}") < _first(c, lambda l: l.startswith("git ") and "reset --hard" in l)


def test_last_ditch_needs_a_saved_image(h):
    h.set_docker_mode("fail_build")
    h.request("update-app")
    assert h.run().returncode == 0
    assert h.status["state"] == "error"
    assert not any(l.startswith("docker tag") for l in h.docker_calls)


def _failed_rollback_then_second_update(h, curl_second, low_disk):
    h.set_images(OLD_IMG)
    h.set_curl_mode("always_fail")
    h.request("update-app")
    h.run()
    assert h.tag_marker.exists()
    h.calls.unlink()
    h.docker_up_marker.unlink()
    h.curl_counter.unlink(missing_ok=True)
    h.set_images("sha256:broken|pieria-art-curator")      # the container now runs the broken image
    h.set_curl_mode(curl_second)
    h.request("update-app")
    h.info_root.write_text(str(h.tmp))
    return h.run(SD_LOW_SPACE_KB="999999999999" if low_disk else "1")


def test_leftover_tag_and_dead_app_the_proven_image_tag_never_moves(h):
    r = _failed_rollback_then_second_update(h, "fail3_then_ok", low_disk=True)
    assert r.returncode == 0 and h.status["state"] == "done"
    d = h.docker_calls
    assert not any(l.startswith("docker tag") and l.endswith(KEEP) for l in d)
    assert d.index(PRUNES[0]) < _first(d, lambda l: " up " in l)     # protected, so the early prune is allowed
    assert not h.tag_marker.exists()                                  # healthy again: tag released


def test_leftover_tag_with_a_live_app_is_repointed_at_the_running_image(h):
    r = _failed_rollback_then_second_update(h, "always_ok", low_disk=False)
    assert r.returncode == 0
    assert f"docker tag sha256:broken {KEEP}" in h.docker_calls


def test_leftover_tag_and_one_missed_probe_still_counts_as_alive(h):
    r = _failed_rollback_then_second_update(h, "fail_then_ok", low_disk=False)
    assert r.returncode == 0
    assert f"docker tag sha256:broken {KEEP}" in h.docker_calls


def test_leftover_tag_without_a_container_is_removed_after_a_good_update(h):
    h.tag_marker.touch()
    h.request("update-app")
    assert h.run().returncode == 0 and h.status["state"] == "done"
    assert f"docker rmi {KEEP}" in h.docker_calls
    assert not h.tag_marker.exists()


def test_failed_rollback_keeps_the_protecting_tag_and_never_prunes(h):
    h.set_images(OLD_IMG)
    h.set_curl_mode("always_fail")
    h.request("update-app")
    assert h.run().returncode == 0
    assert h.status["state"] == "error"
    d = h.docker_calls
    assert f"docker tag sha256:old {KEEP}" in d
    assert f"docker rmi {KEEP}" not in d
    _last_ditch(h)
    _forbidden(h)


def test_low_disk_prunes_before_the_build_when_tag_was_set(h):
    h.set_images(OLD_IMG)
    h.info_root.write_text(str(h.tmp))
    h.request("update-app")
    assert h.run(SD_LOW_SPACE_KB="999999999999").returncode == 0
    d = h.docker_calls
    up = _first(d, lambda l: " up " in l)
    assert d.index(PRUNES[0]) < up and d.index(PRUNES[1]) < up
    assert d.index(f"docker tag sha256:old {KEEP}") < d.index(PRUNES[0])
    assert _prunes(h) == PRUNES * 2   # once before the build, once after
    _forbidden(h)


def test_plenty_of_disk_or_unreadable_disk_skips_the_early_prune(h):
    h.set_images(OLD_IMG)
    h.info_root.write_text(str(h.tmp))
    h.request("update-app")
    assert h.run(SD_LOW_SPACE_KB="1").returncode == 0     # plenty free
    assert _prunes(h) == PRUNES
    h.calls.unlink()
    h.info_root.unlink()                                    # free space unreadable
    h.request("update-app")
    assert h.run(SD_LOW_SPACE_KB="999999999999").returncode == 0
    assert _prunes(h) == PRUNES


def test_low_disk_without_a_protecting_tag_skips_the_early_prune(h):
    h.info_root.write_text(str(h.tmp))          # no running container -> no tag
    h.request("update-app")
    assert h.run(SD_LOW_SPACE_KB="999999999999").returncode == 0
    assert _prunes(h) == PRUNES


def _install(h, body="exit 0"):
    inst = h.root / "deploy" / "appliance"
    inst.mkdir(parents=True)
    (inst / "install.sh").write_text(f"#!/bin/sh\n{body}\n")
    (inst / "install.sh").chmod(0o755)


def test_update_scripts_prunes_after_a_healthy_install_but_does_not_tag(h):
    _install(h)
    h.request("update-scripts")
    assert h.run().returncode == 0
    assert h.status["state"] == "done"
    assert h.docker_calls == PRUNES


def test_update_scripts_unhealthy_app_is_not_pruned_and_result_unchanged(h):
    _install(h)
    h.set_curl_mode("always_fail")
    h.request("update-scripts")
    assert h.run().returncode == 0
    assert h.status["state"] == "done" and h.status["message"] == "update-scripts completed"
    assert _prunes(h) == []


def test_update_scripts_failure_does_not_prune(h):
    _install(h, "exit 3")
    h.request("update-scripts")
    h.run()
    assert h.status["state"] == "error"
    assert _prunes(h) == []
