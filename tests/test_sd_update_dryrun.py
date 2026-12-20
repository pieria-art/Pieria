"""sd-update under DRY_RUN — the host-side half of the appliance bridge (ADR-119).

There is no apt, no systemd and no docker on the dev box, and there must not be: this suite drives the
REAL script with `DRY_RUN=1`, a tmp conf via SD_CONF, and a PATH of shell shims that record their argv
instead of doing anything. So the dispatch, the whitelist, the host-side re-validation and the conf
writes are all exercised, while nothing can reach a real host command — if a call ever escapes the
shims, the assertion that its argv landed in calls.log is what fails.

Conf writes are deliberately NOT dry-run-skipped (sd-conf is pure file surgery), so the conf is the
observable effect; everything that touches the host is a `[dry-run] ...` line in the log.
"""

import json
import os
import pathlib
import subprocess

import pytest

_ROOT = pathlib.Path(__file__).resolve().parents[1]
_BIN = _ROOT / "deploy" / "appliance" / "bin"

#: Every host command any arm may reach. A shim that is missing would fall through to the real binary,
#: which is exactly the accident this list exists to prevent.
SHIMMED = ["systemctl", "timedatectl", "docker", "apt-get", "git", "systemd-run", "wlr-randr",
           "flock", "dpkg", "logger", "hostnamectl"]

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


class Harness:
    def __init__(self, tmp_path):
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
        for name in SHIMMED:
            self._shim(name)
        # A box with no such tag is the realistic default, and it is what makes the update-app ref
        # re-validation testable: rev-parse must FAIL for an unknown tag.
        self._shim("git", 'case "$*" in *rev-parse*) exit 1 ;; esac\nexit 0')

    def _shim(self, name, body='exit 0'):
        p = self.bindir / name
        p.write_text(f'#!/bin/sh\nprintf "%s\\n" "{name} $*" >> "$SD_CALLS"\n{body}\n')
        p.chmod(0o755)

    def stub(self, name, body):
        """Replace a sibling HELPER (not a PATH command) with a stub script."""
        p = self.bindir / name
        p.write_text(f'#!/bin/sh\nprintf "%s\\n" "{name} $*" >> "$SD_CALLS"\n{body}\n')
        p.chmod(0o755)
        return p

    def request(self, action, **fields):
        (self.dir / "request.json").write_text(json.dumps({"action": action, "nonce": "n1", **fields}))

    def run(self, dry=True, **env):
        e = {**os.environ,
             "PATH": f"{self.bindir}:{os.environ['PATH']}",
             "SD_CALLS": str(self.calls),
             "SD_CONF": str(self.conf),
             "SD_SYSTEMD_DIR": str(self.systemd),
             "SD_LOCK_FILE": str(self.root.parent / "apt.lock"),
             "DRY_RUN": "1" if dry else "0"}
        e.update(env)
        return subprocess.run(["bash", str(_BIN / "sd-update"), str(self.root)],
                              capture_output=True, text=True, env=e)

    # --- observations -------------------------------------------------------
    @property
    def status(self):
        return json.loads((self.dir / "status.json").read_text())

    @property
    def conf_text(self):
        return self.conf.read_text()

    @property
    def log(self):
        f = self.dir / "last-update.log"
        return f.read_text() if f.exists() else ""

    @property
    def called(self):
        return self.calls.read_text() if self.calls.exists() else ""

    def conf_value(self, key):
        for line in self.conf_text.splitlines():
            if line.strip().startswith(f"{key}="):
                return line.split("=", 1)[1].strip()
        return None

    @property
    def request_consumed(self):
        return not (self.dir / "request.json").exists()


@pytest.fixture
def h(tmp_path):
    return Harness(tmp_path)


# --- the whitelist is the gate --------------------------------------------------------------------

def test_an_unknown_action_is_refused_and_the_request_consumed(h):
    h.request("rm -rf /")
    r = h.run()
    assert r.returncode == 1
    assert h.status["state"] == "error"
    assert "unknown action" in h.status["message"]
    assert h.request_consumed
    assert h.called == ""          # nothing was executed before the whitelist rejected it


def test_no_request_is_a_silent_no_op(h):
    assert h.run().returncode == 0
    assert not (h.dir / "status.json").exists()


def test_the_conf_is_untouched_by_a_rejected_action(h):
    before = h.conf_text
    h.request("set-timezone", timezone="x; rm -rf /")
    h.run()
    assert h.conf_text == before


# --- the log survives the action ---------------------------------------------------------------

def test_the_log_is_persisted_world_readable_for_the_ui(h):
    h.request("update-scripts")
    h.run()
    log = h.dir / "last-update.log"
    assert log.exists()
    assert oct(log.stat().st_mode)[-3:] == "644"
    assert "install.sh" in log.read_text()


def test_status_json_is_world_readable(h):
    # Root writes it; uid 1000 in the container reads it (ADR-037).
    h.request("reboot")
    h.run()
    assert oct((h.dir / "status.json").stat().st_mode)[-3:] == "644"


# --- L6: sd-update runs as root and writes into the container-writable mailbox — a container-side
# attacker who plants a symlink there must not get a root write through it to an arbitrary path.

def test_write_status_does_not_follow_a_status_json_symlink(h, tmp_path):
    outside = tmp_path / "outside.txt"
    outside.write_text("do not touch")
    (h.dir / "status.json").symlink_to(outside)

    h.request("relaunch-kiosk")
    h.run()

    assert outside.read_text() == "do not touch"          # the symlink's target was never written to
    status_path = h.dir / "status.json"
    assert not status_path.is_symlink()                   # rename replaced the link with a real file
    assert json.loads(status_path.read_text())["state"] == "done"


def test_persist_log_does_not_follow_a_last_update_log_symlink(h, tmp_path):
    outside = tmp_path / "outside.log"
    outside.write_text("do not touch")
    (h.dir / "last-update.log").symlink_to(outside)

    h.request("update-scripts")
    h.run()

    assert outside.read_text() == "do not touch"
    log_path = h.dir / "last-update.log"
    assert not log_path.is_symlink()
    assert "install.sh" in log_path.read_text()


# --- the existing arms still behave ---------------------------------------------------------------

def test_reboot_writes_its_status_and_consumes_the_request_before_rebooting(h):
    h.request("reboot")
    assert h.run().returncode == 0
    assert h.status == {**h.status, "state": "done", "message": "rebooting"}
    assert h.request_consumed
    assert "[dry-run] systemctl reboot" in h.log
    assert "systemctl reboot" not in h.called    # the shim was never reached


# --- a request that predates this boot is not re-run (ADR-121 fix 4) -------------------------------
# request.json survives a reboot untouched, and sd-update.path re-fires on the next boot's first
# systemd pass — so a request queued before a reboot that then actually happened (update-system's own
# end-of-run reboot, or the watchdog rebooting mid-apt, 2026-09-20) would otherwise silently RE-RUN.

def test_a_stale_request_is_reported_and_consumed_without_running_anything(h):
    h.request("update-system", requested_at="2020-01-01T00:00:00+00:00")
    r = h.run(SD_BOOT_EPOCH="1700000000")   # far after 2020 — boot came after the request was queued
    assert r.returncode == 0
    assert h.status["state"] == "error"
    assert "interrupted by a reboot before it finished" in h.status["message"]
    assert h.request_consumed
    assert h.called == ""                    # nothing was ever dispatched — not even apt_lock's flock


def test_a_fresh_request_after_the_boot_it_was_made_in_still_runs(h):
    h.request("update-scripts", requested_at="2100-01-01T00:00:00+00:00")   # after the fake boot
    r = h.run(SD_BOOT_EPOCH="1700000000")
    assert r.returncode == 0
    assert h.status["state"] == "done"
    assert "install.sh" in h.log


def test_a_request_with_no_requested_at_is_never_treated_as_stale(h):
    # Backward compatibility: an older/hand-written request.json without the field must not 500.
    h.request("update-scripts")
    r = h.run(SD_BOOT_EPOCH="1700000000")
    assert r.returncode == 0
    assert h.status["state"] == "done"


def test_update_app_without_a_ref_tracks_origin_main(h):
    h.request("update-app")
    h.run()
    assert h.status["state"] == "done"
    assert "[dry-run] git -c safe.directory" in h.log
    assert "reset --hard origin/main" in h.log
    assert "[dry-run] docker compose" in h.log and "up -d --build" in h.log
    assert "[dry-run] systemctl restart getty@tty1" in h.log


def test_update_app_and_scripts_prune_dangling_only_under_dry_run(h):
    for action in ("update-app", "update-scripts"):
        h.request(action)
        h.run()
        assert h.status["state"] == "done"
        assert "[dry-run] timeout 120 docker image prune -f" in h.log
        assert "[dry-run] timeout 300 docker builder prune -f --filter until=24h" in h.log
        for bad in ("prune -a", "--all", "system prune", "volume"):
            assert bad not in h.log


def test_update_app_refuses_a_ref_that_is_not_a_real_tag(h):
    # The endpoint's regex is the first gate; this is the authoritative one.
    h.request("update-app", ref="v9.9.9")
    assert h.run().returncode == 1
    assert "not a known tag" in h.status["message"]
    assert h.request_consumed


# --- settings arms (ADR-119) ---------------------------------------------------------------------

def test_set_timezone_writes_the_conf_sets_the_host_and_restarts_the_container(h):
    h.request("set-timezone", timezone="America/Chicago")
    h.run()
    assert h.status["state"] == "done"
    assert h.conf_value("TIMEZONE") == "America/Chicago"
    assert "[dry-run] timedatectl set-timezone America/Chicago" in h.log
    # ADR-118: /etc/localtime is a bind mount resolved at container START.
    assert "[dry-run] docker compose" in h.log and "restart" in h.log


def test_the_host_re_validates_the_timezone_and_leaves_the_conf_byte_identical(h):
    before = h.conf_text
    h.request("set-timezone", timezone="America/Chicago; rm -rf /")
    h.run()
    assert h.status["state"] == "error"
    assert h.conf_text == before
    # conf_export legitimately probes `timedatectl show`; what must never have run is the setter.
    assert "timedatectl set-timezone" not in h.called


def test_set_orientation_90_writes_both_keys(h):
    h.request("set-orientation", orientation="90")
    h.run()
    assert h.conf_value("ROTATE") == "90"
    assert h.conf_value("EINK_ORIENTATION") == "portrait"       # ADR-059 #2
    assert "[dry-run] systemctl restart getty@tty1" in h.log


def test_set_orientation_180_is_still_a_landscape_panel(h):
    h.request("set-orientation", orientation="180")
    h.run()
    assert h.conf_value("ROTATE") == "180"
    assert h.conf_value("EINK_ORIENTATION") == ""


def test_set_orientation_landscape_blanks_rotate(h):
    h.conf.write_text(h.conf_text.replace("ROTATE=", "ROTATE=270"))
    h.request("set-orientation", orientation="landscape")
    h.run()
    assert h.conf_value("ROTATE") == ""
    assert h.conf_value("EINK_ORIENTATION") == ""


def test_set_orientation_rejects_a_value_the_endpoint_would_never_send(h):
    before = h.conf_text
    h.request("set-orientation", orientation="45")
    assert h.run().returncode == 1
    assert h.status["state"] == "error"
    assert h.conf_text == before


def test_set_orientation_cancels_a_pending_preview_revert(h):
    h.request("set-orientation", orientation="90")
    h.run()
    assert "[dry-run] systemctl stop sd-orientation-revert.service" in h.log


def test_setting_the_orientation_preserves_every_other_key(h):
    h.request("set-orientation", orientation="90")
    h.run()
    assert "GEMINI_API_KEY=sk-not-a-real-key" in h.conf_text
    assert "WATCHDOG=observe" in h.conf_text
    assert h.conf_text.splitlines()[0].startswith("# Pieria")


def test_preview_orientation_arms_a_revert_to_the_CURRENT_conf_orientation(h):
    # Already mounted portrait: an expired preview must go back to 270, not to landscape.
    h.conf.write_text(h.conf_text.replace("ROTATE=", "ROTATE=270"))
    h.request("preview-orientation", orientation="90")
    h.run()
    assert "[dry-run] systemctl stop sd-orientation-revert.service" in h.log
    assert "sd-rotate-now apply 90" in h.log
    assert "--on-active=30 --unit=sd-orientation-revert --collect" in h.log
    assert "sd-rotate-now revert 270" in h.log
    assert "reverts in 30 seconds" in h.status["message"]


def test_preview_orientation_reverts_to_landscape_when_the_conf_is_blank(h):
    h.request("preview-orientation", orientation="90")
    h.run()
    assert "sd-rotate-now revert landscape" in h.log


def test_preview_orientation_does_not_touch_the_conf(h):
    before = h.conf_text
    h.request("preview-orientation", orientation="90")
    h.run()
    assert h.conf_text == before


def test_set_display_name_renames_and_relaunches_but_never_touches_the_hostname(h):
    h.request("set-display-name", display_id="new_name")
    h.run()
    assert h.conf_value("DISPLAY_ID") == "new_name"
    assert h.conf_value("HOSTNAME") == "pieria-abcd"      # ADR-083
    assert "[dry-run] systemctl restart getty@tty1" in h.log


# --- set-hostname (ADR-083 policy lifted, ADR-148) -------------------------------------------------

def test_set_hostname_applies_it_everywhere_and_reports_old_and_new(h, tmp_path):
    hosts = tmp_path / "hosts"
    hosts.write_text("127.0.0.1\tlocalhost\n127.0.1.1\tpieria-abcd  # old\n::1\tlocalhost\n")
    h.request("set-hostname", hostname="Hall-TV")           # uppercase is normalised, not refused
    r = h.run(SD_HOSTS_FILE=str(hosts))
    assert r.returncode == 0, r.stderr
    assert h.conf_value("HOSTNAME") == "hall-tv"
    assert h.conf_value("DISPLAY_ID") == "living_room"      # the display name is a separate setting
    assert "[dry-run] hostnamectl set-hostname hall-tv" in h.log
    assert hosts.read_text() == "127.0.0.1\tlocalhost\n127.0.1.1\thall-tv\n::1\tlocalhost\n"
    assert "[dry-run] systemctl restart avahi-daemon" in h.log
    assert "[dry-run] systemctl restart --no-block sd-avahi-publish" in h.log
    assert "[dry-run] systemctl restart getty@tty1" in h.log     # the kiosk relaunch
    st = h.status
    assert st["state"] == "done" and st["action"] == "set-hostname"
    assert st["old_hostname"] == "pieria-abcd" and st["new_hostname"] == "hall-tv"
    assert isinstance(st["ips"], list)
    assert "hall-tv.local" in st["message"]
    assert h.request_consumed


def test_set_hostname_appends_the_hosts_line_when_there_is_none(h, tmp_path):
    hosts = tmp_path / "hosts"
    hosts.write_text("127.0.0.1\tlocalhost\n")
    h.request("set-hostname", hostname="hall-tv")
    h.run(SD_HOSTS_FILE=str(hosts))
    assert hosts.read_text() == "127.0.0.1\tlocalhost\n127.0.1.1\thall-tv\n"


def test_set_hostname_leaves_the_real_etc_hosts_alone_under_dry_run(h):
    h.request("set-hostname", hostname="hall-tv")
    h.run()
    assert "[dry-run] set 127.0.1.1 -> hall-tv in /etc/hosts" in h.log


@pytest.mark.parametrize("bad", ["-a", "a-", "a" * 64, "a.b", "a_b", "a b", "a;rm -rf /", "$(id)",
                                 "a`id`", "a\\nb", "", "x/y"])
def test_set_hostname_refuses_a_bad_name_on_the_host_too(h, bad):
    before = h.conf_text
    h.request("set-hostname", hostname=bad)
    r = h.run()
    assert r.returncode == 1
    assert h.status["state"] == "error"
    assert h.conf_text == before
    assert "hostnamectl" not in h.called and "hostnamectl" not in h.log
    assert h.request_consumed


def test_a_failed_hostnamectl_does_not_write_the_conf(h, tmp_path):
    h.stub("hostnamectl", "exit 1")
    h.request("set-hostname", hostname="hall-tv")
    # Real mode would fall back to writing /etc/hostname (needs root); in dry-run `run` cannot fail,
    # so assert the ordering instead: OS first, then the conf, then the services.
    h.run()
    log = h.log
    assert log.index("hostnamectl set-hostname") < log.index("sd-conf set HOSTNAME=hall-tv")
    assert log.index("sd-conf set HOSTNAME=hall-tv") < log.index("systemctl restart avahi-daemon")


def test_a_display_rename_restarts_the_eink_client_only_when_one_is_enabled(h):
    h.request("set-display-name", display_id="new_name")
    h.run()
    assert "systemctl restart sd-eink" not in h.log

    h2_conf = h.conf_text.replace("EINK_ENABLED=0", "EINK_ENABLED=1")
    h.conf.write_text(h2_conf)
    h.request("set-display-name", display_id="other_name")
    h.run()
    assert "[dry-run] systemctl restart sd-eink" in h.log


def test_set_watchdog_writes_the_conf_and_restarts_nothing(h):
    h.request("set-watchdog", watchdog="enforce")
    h.run()
    assert h.conf_value("WATCHDOG") == "enforce"
    assert "systemctl" not in h.log       # the timer re-sources the conf on its next tick


def test_set_watchdog_rejects_a_mode_that_is_not_one_of_the_three(h):
    h.request("set-watchdog", watchdog="enforce; reboot")
    h.run()
    assert h.status["state"] == "error"
    assert h.conf_value("WATCHDOG") == "observe"


def test_reopen_setup_reboots_after_re_arming_the_wizard(h):
    h.request("reopen-setup")
    assert h.run().returncode == 0
    assert h.status["state"] == "done"
    assert "setup wizard" in h.status["message"]
    assert h.request_consumed
    assert "sd-image-prep --enable-setup" in h.log
    assert "[dry-run] systemctl reboot" in h.log
    assert "systemctl reboot" not in h.called


def test_every_settings_arm_exports_conf_json_for_the_ui(h):
    h.request("set-watchdog", watchdog="off")
    h.run()
    exported = json.loads((h.dir / "conf.json").read_text())
    assert exported["values"]["WATCHDOG"] == "off"
    assert not any("KEY" in k for k in exported["values"])    # never the Gemini key


def test_conf_export_failure_does_not_publish_empty_conf_json(h):
    # A previously-good conf.json must survive a broken `sd-conf export` untouched — publishing an
    # empty file would make the admin UI show every setting as blank/default.
    (h.dir / "conf.json").write_text('{"values": {"WATCHDOG": "observe"}}')
    fake_conf_bin = h.stub("sd-conf", 'case "$*" in *export*) exit 1 ;; esac\nexit 0')
    h.request("set-watchdog", watchdog="off")
    h.run(SD_CONF_BIN=str(fake_conf_bin))
    assert json.loads((h.dir / "conf.json").read_text())["values"]["WATCHDOG"] == "observe"


def test_conf_export_empty_output_does_not_publish_empty_conf_json(h):
    (h.dir / "conf.json").write_text('{"values": {"WATCHDOG": "observe"}}')
    fake_conf_bin = h.stub("sd-conf", 'case "$*" in *export*) exit 0 ;; esac\nexit 0')
    h.request("set-watchdog", watchdog="off")
    h.run(SD_CONF_BIN=str(fake_conf_bin))
    assert json.loads((h.dir / "conf.json").read_text())["values"]["WATCHDOG"] == "observe"


# --- action arms (ADR-119) -----------------------------------------------------------------------

def test_relaunch_kiosk_restarts_the_login_session(h):
    h.request("relaunch-kiosk")
    h.run()
    assert h.status["state"] == "done"
    assert "[dry-run] systemctl restart getty@tty1" in h.log


def test_restart_app_also_relaunches_the_kiosk(h):
    # A reloaded container leaves the Canvas connected with a stalled advance timer, so the picture
    # would sit frozen until the next cycle.
    h.request("restart-app")
    h.run()
    assert "[dry-run] docker compose" in h.log and "restart" in h.log
    assert "[dry-run] systemctl restart getty@tty1" in h.log


def test_poweroff_writes_its_status_and_consumes_the_request_first(h):
    h.request("poweroff")
    assert h.run().returncode == 0
    assert h.status["state"] == "done"
    assert h.status["message"] == "powering off"
    assert h.request_consumed
    assert "[dry-run] systemctl poweroff" in h.log
    assert "systemctl poweroff" not in h.called


def test_support_bundle_runs_the_collector(h):
    h.request("support-bundle")
    h.run()
    assert h.status["state"] == "done"
    assert "sd-support-bundle" in h.log
    assert "download" in h.status["message"]


# --- OS updates (ADR-119) --------------------------------------------------------------------

def _os_check_stub(h, reboot="0"):
    """Stand in for sd-os-check. The real one shells out to apt, which must never happen here."""
    return h.stub("sd-os-check", f'case "$*" in *--print-reboot*) echo {reboot} ;; esac\nexit 0')


def test_check_os_updates_just_runs_the_checker(h):
    stub = _os_check_stub(h)
    h.request("check-os-updates")
    h.run(SD_OS_CHECK_BIN=str(stub))
    assert h.status["state"] == "done"
    assert "sd-os-check" in h.log


def test_update_system_reboots_when_the_plan_says_so(h):
    stub = _os_check_stub(h, reboot="1")
    h.request("update-system")
    assert h.run(SD_OS_CHECK_BIN=str(stub)).returncode == 0
    assert h.status["state"] == "done"
    assert "rebooting" in h.status["message"]
    assert h.request_consumed
    assert "[dry-run] systemctl reboot" in h.log
    assert "systemctl reboot" not in h.called       # never actually reached


def test_update_system_relaunches_the_kiosk_when_no_reboot_is_needed(h):
    # Chromium may still have been upgraded under a running kiosk.
    stub = _os_check_stub(h, reboot="0")
    h.request("update-system")
    h.run(SD_OS_CHECK_BIN=str(stub))
    assert h.status["state"] == "done"
    assert "rebooting" not in h.status["message"]
    assert "[dry-run] systemctl restart getty@tty1" in h.log


def test_update_system_decides_the_reboot_question_before_upgrading(h):
    # Afterwards the simulation is empty, so asking later would always answer "no".
    stub = _os_check_stub(h, reboot="1")
    h.request("update-system")
    h.run(SD_OS_CHECK_BIN=str(stub))
    log = h.log
    assert log.index("reboot_likely=1") < log.index("full-upgrade")


def test_update_system_runs_the_whole_apt_sequence(h):
    stub = _os_check_stub(h)
    h.request("update-system")
    h.run(SD_OS_CHECK_BIN=str(stub))
    log = h.log
    for fragment in ("apt-get -y", "DPkg::Lock::Timeout=300", "--force-confold",
                     "update", "full-upgrade", "autoremove --purge", "apt-get clean"):
        assert fragment in log, fragment
    # The stack is brought back explicitly: a containerd upgrade restarts the daemon under us.
    assert "[dry-run] docker compose" in log and "up -d" in log


def test_update_system_refreshes_the_count_afterwards(h):
    # Otherwise the UI would keep showing the pre-upgrade number until 04:30 tomorrow.
    stub = _os_check_stub(h)
    h.request("update-system")
    h.run(SD_OS_CHECK_BIN=str(stub))
    log = h.log
    # The pre-upgrade decision is recorded, and the post-upgrade re-check ran after the compose bring-up.
    assert "reboot_likely=" in log
    assert log.index("up -d") < log.index("sd-os-check")
    assert "--no-update" in log


def test_update_system_takes_the_shared_apt_lock(h):
    stub = _os_check_stub(h)
    h.request("update-system")
    h.run(SD_OS_CHECK_BIN=str(stub))
    assert "flock -w 600" in h.called


def test_update_system_bows_out_when_the_lock_is_held(h):
    stub = _os_check_stub(h)
    h.stub("flock", "exit 1")
    h.request("update-system")
    assert h.run(SD_OS_CHECK_BIN=str(stub)).returncode == 1
    assert h.status["state"] == "error"
    assert "still running" in h.status["message"]
    assert "apt-get" not in h.called


# --- the opt-in weekly schedule (ADR-119) ---------------------------------------------------------

def _dropin(h):
    return h.systemd / "sd-os-upgrade.timer.d" / "10-pieria.conf"


def test_setting_weekly_writes_the_conf_the_dropin_and_enables_the_timer(h):
    h.request("set-os-schedule", schedule="weekly", time="03:30")
    h.run()
    assert h.status["state"] == "done"
    assert h.conf_value("OS_UPDATE_SCHEDULE") == "weekly"
    assert h.conf_value("OS_UPDATE_TIME") == "03:30"
    body = _dropin(h).read_text()
    assert "OnCalendar=Sun *-*-* 03:30:00" in body
    # A drop-in ACCUMULATES list values: without the reset the timer would fire at both times.
    assert "OnCalendar=\n" in body
    assert "[dry-run] systemctl enable --now sd-os-upgrade.timer" in h.log
    assert "03:30" in h.status["message"]


def test_turning_the_schedule_off_disables_the_timer(h):
    h.request("set-os-schedule", schedule="off")
    h.run()
    assert h.conf_value("OS_UPDATE_SCHEDULE") == "off"
    assert "[dry-run] systemctl disable --now sd-os-upgrade.timer" in h.log
    assert "enable --now" not in h.log


def test_an_omitted_time_keeps_what_the_conf_already_holds(h):
    h.request("set-os-schedule", schedule="weekly", time="04:45")
    h.run()
    h.request("set-os-schedule", schedule="off")
    h.run()
    assert h.conf_value("OS_UPDATE_TIME") == "04:45"


def test_an_omitted_time_on_a_fresh_conf_defaults_to_three_am(h):
    h.request("set-os-schedule", schedule="weekly")
    h.run()
    assert h.conf_value("OS_UPDATE_TIME") == "03:00"


@pytest.mark.parametrize("bad", ["25:00", "3:00", "03:60", "0a:00"])
def test_the_host_re_validates_the_time_before_it_reaches_a_unit_file(h, bad):
    # This string is interpolated into a systemd unit; the endpoint is the first gate, not the only one.
    h.request("set-os-schedule", schedule="weekly", time=bad)
    assert h.run().returncode == 1
    assert h.status["state"] == "error"
    assert not _dropin(h).exists()


def test_the_schedule_reloads_systemd_so_the_dropin_takes_effect(h):
    h.request("set-os-schedule", schedule="weekly", time="02:15")
    h.run()
    assert "[dry-run] systemctl daemon-reload" in h.log


# --- L6: data/appliance as a directory-level symlink (sd-mailbox) --------------------------------

def test_a_symlinked_appliance_dir_is_refused_and_the_outside_dir_untouched(tmp_path):
    """The app container (uid 1000) can replace data/appliance with a symlink to anywhere (e.g.
    /etc). sd-update now does every read/write into that directory through sd-mailbox, which opens
    data/ then "appliance" with O_NOFOLLOW — a symlinked appliance dir must make every arm refuse to
    write there rather than writing through it, and the outside target must stay empty."""
    root = tmp_path / "repo"
    (root / "data").mkdir(parents=True)
    outside = tmp_path / "outside"
    outside.mkdir()
    (root / "data" / "appliance").symlink_to(outside)

    bindir = tmp_path / "bin"
    bindir.mkdir()
    for name in SHIMMED:
        p = bindir / name
        p.write_text("#!/bin/sh\nexit 0\n")
        p.chmod(0o755)

    conf = tmp_path / "pieria.conf"
    conf.write_text(BASE_CONF)

    # request.json can't be written into the (now symlinked) appliance dir via the harness's normal
    # path, so drop it straight into the outside dir the symlink resolves to — sd-update reads it
    # through sd-mailbox too, so a symlinked appliance dir means it never sees a request at all
    # (mbox read fails closed) and no-ops.
    (outside / "request.json").write_text('{"action": "relaunch-kiosk", "nonce": "n1"}')

    env = {**os.environ, "PATH": f"{bindir}:{os.environ['PATH']}", "SD_CONF": str(conf),
           "SD_SYSTEMD_DIR": str(tmp_path / "systemd"), "DRY_RUN": "1"}
    r = subprocess.run(["bash", str(_BIN / "sd-update"), str(root)],
                        capture_output=True, text=True, env=env)

    assert r.returncode == 0
    # Nothing was ever written into the outside dir: no status.json, no last-update.log, and the
    # planted request.json is untouched (never consumed, since sd-update never saw it).
    assert not (outside / "status.json").exists()
    assert not (outside / "last-update.log").exists()
    assert (outside / "request.json").exists()
    # And the symlink itself was never replaced by sd-mailbox trying to (re)create the directory.
    assert (root / "data" / "appliance").is_symlink()



def test_hosts_rewrite_keeps_aliases_skips_127_0_1_10_and_is_atomic(h, tmp_path):
    hosts = tmp_path / "hosts"
    hosts.write_text("127.0.0.1 localhost\n127.0.1.10 other\n  127.0.1.1\told-name alias1 alias2 # c\n# 127.0.1.1 x\n")
    hosts.chmod(0o640)
    h.request("set-hostname", hostname="hall-tv")
    h.run(SD_HOSTS_FILE=str(hosts))
    assert hosts.read_text() == ("127.0.0.1 localhost\n127.0.1.10 other\n"
                                 "127.0.1.1\thall-tv alias1 alias2\n# 127.0.1.1 x\n")
    assert oct(hosts.stat().st_mode)[-3:] == "640"                 # mode preserved across the rename
    assert [p.name for p in tmp_path.iterdir() if p.name.startswith(".sd-hosts")] == []   # temp cleaned up


def test_a_failed_hosts_rewrite_leaves_the_file_intact_and_is_non_fatal(h, tmp_path):
    hosts = tmp_path / "hosts"
    hosts.write_text("127.0.0.1 localhost\n127.0.1.1 old\n")
    before = hosts.read_text()
    h.stub("awk", "exit 1")
    h.request("set-hostname", hostname="hall-tv")
    h.run(SD_HOSTS_FILE=str(hosts))
    assert hosts.read_text() == before                              # never truncated
    assert "could not update" in h.log
    assert h.conf_value("HOSTNAME") == "hall-tv" and h.status["state"] == "done"
