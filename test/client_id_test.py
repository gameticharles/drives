#!/usr/bin/env python3
# Google Drive on rclone's shared client ID (cloud-sync.py): telling which
# remotes use it, reading rclone.conf, and checking what the `client-id`
# helper accepts. Nothing here talks to Google or changes rclone's config.
# Run: python3 test/client_id_test.py

import importlib.util
import sys
from unittest.mock import patch, call
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("cloud_sync", HERE.parent / "cloud-sync.py")
cs = importlib.util.module_from_spec(spec)
spec.loader.exec_module(cs)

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


def t_shared():
  assert cs.uses_shared_client_id({"type": "drive", "token": "{}"})
  assert cs.uses_shared_client_id({"type": "drive", "client_id": "  "})
  assert not cs.uses_shared_client_id({"type": "drive", "client_id": "1-a.apps.googleusercontent.com"})
  assert not cs.uses_shared_client_id({"type": "onedrive"}), "only Google Drive"
  assert not cs.uses_shared_client_id(None)
  assert not cs.uses_shared_client_id({})


def t_conf_section():
  with tempfile.TemporaryDirectory() as tmp:
    conf = Path(tmp) / "rclone.conf"
    # A token is JSON with % signs in it at times: no interpolation.
    conf.write_text('[gdrive]\ntype = drive\ntoken = {"access_token":"a%2Fb"}\n\n[box]\ntype = box\n')
    real = cs.rclone_conf_path
    cs.rclone_conf_path = lambda rclone=None: conf
    try:
      section = cs.remote_conf_section(None, "gdrive")
      assert section and section["token"] == '{"access_token":"a%2Fb"}', section
      assert cs.uses_shared_client_id(section)
      assert cs.remote_conf_section(None, "missing") is None
      assert cs.is_remote_authenticated("", "gdrive", "drive")
      assert not cs.is_remote_authenticated("", "box", "box"), "no token"
      conf.write_text("# Encrypted rclone configuration File\n\nRCLONE_ENCRYPT_V0:\nabc\n")
      assert cs.remote_conf_section(None, "gdrive") is None, "encrypted config cannot be read"
    finally:
      cs.rclone_conf_path = real


def t_inputs():
  assert cs.GOOGLE_CLIENT_ID.match("123456789012-abcdefghijklmnop0123456789abcdef.apps.googleusercontent.com")
  assert not cs.GOOGLE_CLIENT_ID.match("123.apps.googleusercontent.com.evil")
  assert not cs.GOOGLE_CLIENT_ID.match("my client")
  assert cs.GOOGLE_CLIENT_SECRET.match("GOCSPX-AbCdEf_123456")
  assert not cs.GOOGLE_CLIENT_SECRET.match("short")
  assert not cs.GOOGLE_CLIENT_SECRET.match("has space in it")


def t_default_interval():
  units = cs.unit_sources("gdrive", Path.home() / "Google Drive", Path.home() / "Cloud-Browse")
  assert "OnUnitInactiveSec=30min" in units["omarchy-storage-sync-gdrive.timer"]


def t_onedrive_login():
  with tempfile.TemporaryDirectory() as tmp, patch.object(cs, "STATE_BASE", Path(tmp)), \
       patch.object(cs, "rclone_bin", return_value="rclone"), \
       patch.object(cs, "service_active", return_value=True) as active, \
       patch.object(cs, "run", return_value=(0, "", "")) as run, \
       patch.object(cs.subprocess, "call", return_value=0) as login, \
       patch.object(cs, "remote_conf_section", return_value={"type": "onedrive", "drive_id": "first"}) as section:
    folder = Path(tmp) / "local"
    folder.mkdir()
    paths = cs.remote_paths("work")
    cache = {"identity": {"email": "old"}, "about": {"used": 4}, "localBytes": {"size": 1}}
    cs.save_cache(paths, cache)
    assert cs.onedrive_login("work", folder) == 0
    args = login.call_args.args[0]
    assert "--no-output" in args and any("prompt=select_account" in arg for arg in args)
    assert cs.load_cache(paths) == {"localBytes": {"size": 1}}
    unit = paths["browse_service_name"]
    assert run.call_args_list == [call(["systemctl", "--user", "stop", unit], timeout=30),
                                  call(["systemctl", "--user", "start", unit], timeout=60)]
    cs.bind_drive_cache(cache, "second")
    assert "identity" not in cache and "about" not in cache
    run.reset_mock()
    login.return_value = 1
    assert cs.onedrive_login("work", folder) == 1
    assert run.call_args.args[0][-2:] == ["start", unit]
    run.reset_mock()
    active.return_value = False
    login.return_value = 0
    cs.patch_state(paths, baseline=True)
    section.side_effect = [{"type": "onedrive", "drive_id": "first"}, {"drive_id": "second"}]
    try:
      cs.onedrive_login("work", folder)
      raise AssertionError("different drive accepted for an existing baseline")
    except RuntimeError as error:
      assert str(error) == cs.DRIVE_CHANGED
    assert not run.called
    assert cs.load_state(paths)["syncDriveId"] == "first"
    section.side_effect = None
    section.return_value = {"drive_id": "second"}
    cs.save_selection(paths, {"entireDrive": True})
    with patch.object(cs, "configured_remotes", return_value=({"work": "onedrive"}, "")), \
         patch.object(cs, "sync_paused", return_value=False), patch.object(Path, "home", return_value=Path(tmp)), \
         patch.object(cs, "stream_bisync", side_effect=AssertionError("wrong account reached bisync")):
      assert cs.do_run("work", str(folder), True) == 1
    section.return_value = {"type": "onedrive", "drive_id": "first"}
    assert cs.onedrive_login("work", folder) == 0
    assert not cs.load_state(paths)["lastError"]


test("OneDrive account choice, cache, browse lifecycle and sync guard", t_onedrive_login)
test("only Google Drive without a client_id is on the shared one", t_shared)
test("rclone.conf sections read as written", t_conf_section)
test("client ID and secret checks", t_inputs)
test("auto-sync defaults to every 30 minutes", t_default_interval)
print(f"\n{passes} passed, {failures} failed")
sys.exit(1 if failures else 0)
