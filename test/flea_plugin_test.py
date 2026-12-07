#!/usr/bin/env python3
# The Flea plugin (flea-plugin/): its protocol answers, run as Flea runs it (JSON lines on
# stdin/stdout, LC_ALL=C), and cloud-sync.py's `flea-plugin` installer against a fake Flea CLI.
# Nothing here talks to the cloud or to a real Flea.
# Run: python3 test/flea_plugin_test.py

import json
import os
import stat
import subprocess
import sys
import tempfile
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
ENGINE = ROOT / "cloud-sync.py"
PLUGIN = ROOT / "flea-plugin" / "bin" / "run"
MANIFEST = json.loads((ROOT / "flea-plugin" / "manifest.json").read_text())

passes = failures = 0


def test(name, fn):
  global passes, failures
  try:
    fn()
    passes += 1
    print("  ok   " + name)
  except AssertionError as error:
    failures += 1
    print("  FAIL " + name + "\n       " + str(error))


def eq(a, b):
  assert a == b, f"{a!r} != {b!r}"


class Home:
  """A fake home with one Google Drive account kept at ~/Drive and its engine state."""

  def __init__(self, accounts=True, state=None):
    self.tmp = tempfile.TemporaryDirectory()
    self.home = Path(self.tmp.name)
    self.drive = self.home / "Drive"
    (self.drive / "Kept").mkdir(parents=True)
    (self.drive / "Online").mkdir()
    store = self.home / ".local" / "state" / "omarchy"
    store.mkdir(parents=True)
    if accounts:
      (store / "cloud-drives.json").write_text(json.dumps({"version": 1, "accounts": [
        {"remoteName": "gdrive", "type": "drive", "displayName": "gdrive", "folderPath": "~/Drive",
         "browseMountPath": "~/Drive-Browse"}]}))
    self.state_home = self.home / ".local" / "state"
    remote = self.state_home / "omarchy-storage-drives" / "cloud" / "gdrive"
    remote.mkdir(parents=True)
    (remote / "selection.json").write_text(json.dumps({"folders": ["Kept"], "rootFiles": True}))
    (remote / "state.json").write_text(json.dumps(state if state is not None else {
      "lastResult": "ok", "finishedTs": int(time.time()), "syncing": False, "baseline": True}))
    self.bin = self.home / "bin"
    self.bin.mkdir()

  def env(self, **extra):
    env = {"HOME": str(self.home), "XDG_STATE_HOME": str(self.state_home),
           "XDG_CONFIG_HOME": str(self.home / ".config"), "LC_ALL": "C",
           "PATH": f"{self.bin}:/usr/bin:/bin", "STORAGE_DRIVES_ENGINE": str(ENGINE)}
    env.update(extra)
    return env

  def plugin(self, *messages):
    lines = "".join(json.dumps(m) + "\n" for m in messages)
    out = subprocess.run([str(PLUGIN)], input=lines, capture_output=True, text=True,
                         env=self.env(), timeout=60)
    assert out.returncode == 0, out.stderr
    return [json.loads(line) for line in out.stdout.splitlines()]

  def close(self):
    self.tmp.cleanup()


HELLO = {"op": "hello", "protocolVersion": 1, "flea": "0.4.3", "language": "en", "decimal": ".",
         "settings": {}, "kinds": ["menu-action", "rail-section"]}


def t_manifest_declares_only_existing_kinds_with_their_blocks():
  eq(MANIFEST["kinds"], ["menu-action", "rail-section"])
  assert MANIFEST["menuActions"] and MANIFEST["railSection"]
  assert not MANIFEST["id"].startswith("flea."), "the flea. prefix is Flea's own"
  assert os.access(PLUGIN, os.X_OK), "bin/run must be executable"
  ours = json.loads((ROOT / "manifest.json").read_text())["version"]
  eq(MANIFEST["version"], ours)  # the installer updates Flea's copy whenever Storage Drives changes it


def t_handshake_then_rail_rows_name_the_drive_and_its_state():
  home = Home()
  try:
    ready, section = home.plugin(HELLO, {"op": "section"})
    eq(ready, {"op": "ready", "protocolVersion": 1})
    eq(section["op"], "section")
    eq(section["rows"], [{"id": "gdrive", "label": "Drive", "glyph": "cloud", "state": "on",
                          "opens": str(home.drive)}])
  finally:
    home.close()


def t_a_failed_or_paused_drive_is_off_with_a_reason():
  home = Home(state={"lastResult": "error", "finishedTs": 1, "syncing": False})
  try:
    _, section = home.plugin(HELLO, {"op": "section"})
    eq((section["rows"][0]["label"], section["rows"][0]["state"]), ("Drive · failed", "off"))
    (home.state_home / "omarchy-storage-drives" / "cloud" / "paused.json").write_text("{}")
    _, section = home.plugin(HELLO, {"op": "section"})
    eq((section["rows"][0]["label"], section["rows"][0]["state"]), ("Drive · paused", "off"))
  finally:
    home.close()


def t_status_reads_the_selection_and_refuses_outside_a_drive():
  home = Home()
  try:
    _, kept, online, outside = home.plugin(
      HELLO,
      {"op": "run", "action": "status", "paths": [str(home.drive / "Kept")], "settings": {}},
      {"op": "run", "action": "status", "paths": [str(home.drive / "Online")], "settings": {}},
      {"op": "run", "action": "status", "paths": [str(home.home)], "settings": {}})
    eq(kept["op"], "done")
    assert kept["message"].startswith("Kept: synced and kept on this device. Drive last synced today at "), kept
    eq(online["op"], "done")
    assert online["message"].startswith("Online: online only"), online
    eq(outside["op"], "error")
  finally:
    home.close()


def t_sync_now_outside_a_drive_and_unknown_requests_are_errors_not_crashes():
  home = Home()
  try:
    replies = home.plugin(
      HELLO,
      {"op": "run", "action": "sync-now", "paths": [], "folder": str(home.home), "settings": {}},
      {"op": "run", "action": "nope", "paths": [str(home.drive)], "settings": {}},
      {"op": "list", "path": "/"},
      {"op": "settings", "settings": {}},
      {"op": "cancel"},
      {"op": "section"})  # after cancel: never answered
    eq([r["op"] for r in replies], ["ready", "error", "error", "error", "done"])
  finally:
    home.close()


def t_without_the_engine_the_rail_is_empty_and_actions_explain():
  home = Home()
  try:
    lines = "".join(json.dumps(m) + "\n" for m in (
      HELLO, {"op": "section"}, {"op": "run", "action": "status", "paths": [str(home.drive)], "settings": {}}))
    out = subprocess.run([str(PLUGIN)], input=lines, capture_output=True, text=True, timeout=60,
                         env=home.env(STORAGE_DRIVES_ENGINE=""))
    _, section, status = [json.loads(line) for line in out.stdout.splitlines()]
    eq(section, {"op": "section", "rows": []})
    eq(status["op"], "error")
    assert "not installed" in status["message"], status
  finally:
    home.close()


FAKE_FLEA = r"""#!/usr/bin/env python3
import json, os, sys
from pathlib import Path
db = Path(os.environ["FAKE_FLEA_DB"])
state = json.loads(db.read_text()) if db.exists() else {}
with open(os.environ["FAKE_FLEA_LOG"], "a") as log:
    log.write(" ".join(sys.argv[1:]) + "\n")
verb = sys.argv[2] if len(sys.argv) > 2 else ""
pid = "gameticharles.storage-drives"
if verb == "list":
    plugins = [{"id": pid, **state}] if state else []
    print(json.dumps({"t": "plugins", "id": 0, "plugins": plugins}))
elif verb == "add":
    manifest = json.loads((Path(sys.argv[3]) / "manifest.json").read_text())
    state = {"version": manifest["version"], "enabled": False}
elif verb == "enable":
    state["enabled"] = True
elif verb == "remove":
    state = {}
db.write_text(json.dumps(state))
"""


def fake_flea(home, gui=True, installed=None):
  for name, body in (("flea", FAKE_FLEA), ("flea-gui", "#!/bin/sh\n")):
    if name == "flea-gui" and not gui:
      continue
    path = home.bin / name
    path.write_text(body)
    path.chmod(path.stat().st_mode | stat.S_IXUSR)
  db = home.home / "flea-db.json"
  if installed is not None:
    db.write_text(json.dumps(installed))
  return {"FAKE_FLEA_DB": str(db), "FAKE_FLEA_LOG": str(home.home / "flea-log.txt")}


def install(home, extra, *flags):
  out = subprocess.run([sys.executable, str(ENGINE), "flea-plugin", *(flags or ("--install",))],
                       capture_output=True, text=True, env=home.env(**extra), timeout=60)
  assert out.returncode == 0, out.stderr
  log = Path(extra["FAKE_FLEA_LOG"]) if extra else None
  calls = [line.split()[1] for line in log.read_text().splitlines()] if log and log.exists() else []
  return json.loads(out.stdout), calls


def t_first_install_adds_and_enables_then_the_same_version_is_left_alone():
  home = Home()
  try:
    extra = fake_flea(home)
    result, calls = install(home, extra)
    eq((result["installed"], result["changed"], result["enabled"]), (True, True, True))
    eq(calls, ["list", "add", "enable"])
    result, calls = install(home, extra)
    eq(result["changed"], False)
    eq(calls, ["list", "add", "enable", "list"])
  finally:
    home.close()


def t_an_update_keeps_a_plugin_the_user_disabled_disabled():
  home = Home()
  try:
    extra = fake_flea(home, installed={"version": "0.0.1", "enabled": False})
    result, calls = install(home, extra)
    eq((result["changed"], result["enabled"]), (True, False))
    eq(calls, ["list", "remove", "add"])
  finally:
    home.close()


def t_a_newer_plugin_from_the_other_shell_is_never_downgraded():
  home = Home()
  try:
    extra = fake_flea(home, installed={"version": "99.0.0", "enabled": True})
    result, calls = install(home, extra)
    eq((result["installed"], result["changed"]), (True, False))
    eq(calls, ["list"])
  finally:
    home.close()


def t_a_plugin_the_user_removed_is_not_installed_again():
  home = Home()
  try:
    extra = fake_flea(home)
    install(home, extra)
    result, _ = install(home, extra, "--remove")
    eq(result["installed"], False)
    result, calls = install(home, extra)
    eq((result["installed"], result["changed"]), (False, False))
    eq(calls[-1], "list")
  finally:
    home.close()


def t_mutts_flea_and_a_machine_without_drives_are_left_alone():
  home = Home()
  try:
    extra = fake_flea(home, gui=False)  # mutt's /usr/bin/flea has no flea-gui beside it
    result, calls = install(home, extra)
    eq(result, {"ok": True, "flea": False})
    eq(calls, [])
  finally:
    home.close()
  home = Home(accounts=False)
  try:
    extra = fake_flea(home)
    result, calls = install(home, extra)
    eq((result["installed"], result["changed"]), (False, False))
    eq(calls, ["list"])
  finally:
    home.close()


test("the manifest declares only existing kinds, with their blocks", t_manifest_declares_only_existing_kinds_with_their_blocks)
test("handshake, then a rail row naming the drive and its state", t_handshake_then_rail_rows_name_the_drive_and_its_state)
test("a failed or paused drive is off, with the reason", t_a_failed_or_paused_drive_is_off_with_a_reason)
test("status reads the selection and refuses outside a drive", t_status_reads_the_selection_and_refuses_outside_a_drive)
test("sync-now outside a drive and unknown requests are errors, not crashes", t_sync_now_outside_a_drive_and_unknown_requests_are_errors_not_crashes)
test("without the engine the rail is empty and actions explain", t_without_the_engine_the_rail_is_empty_and_actions_explain)
test("first install adds and enables; the same version is left alone", t_first_install_adds_and_enables_then_the_same_version_is_left_alone)
test("an update keeps a plugin the user disabled disabled", t_an_update_keeps_a_plugin_the_user_disabled_disabled)
test("a newer plugin from the other shell is never downgraded", t_a_newer_plugin_from_the_other_shell_is_never_downgraded)
test("a plugin the user removed is not installed again", t_a_plugin_the_user_removed_is_not_installed_again)
test("mutt's flea and a machine without drives are left alone", t_mutts_flea_and_a_machine_without_drives_are_left_alone)
print(f"\n{passes} passed, {failures} failed")
sys.exit(1 if failures else 0)
