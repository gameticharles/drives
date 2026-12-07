#!/usr/bin/env python3
# The selection's undo stack and log (cloud-sync.py `select`, `select --undo`):
# every change keeps what it replaced, undo puts it back (the only way back to
# a set of subfolders once their parent was kept whole), and each change is
# one JSON line in selection.log. Nothing here talks to the cloud.
# Run: python3 test/history_test.py

import argparse
import importlib.util
import io
import json
import sys
import tempfile
from contextlib import redirect_stdout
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


def eq(a, b):
  assert a == b, f"{a!r} != {b!r}"


class Sandbox:
  def __init__(self):
    self.tmp = tempfile.TemporaryDirectory()
    self.saved = cs.STATE_BASE
    cs.STATE_BASE = Path(self.tmp.name) / "cloud"
    self.paths = cs.remote_paths("gdrive")

  def select(self, set=None, add=(), remove=(), toggle=(), root_files=None, undo=False):
    out = io.StringIO()
    with redirect_stdout(out):
      cs.cmd_select(argparse.Namespace(remote="gdrive", set=set, add=list(add), remove=list(remove),
                                       toggle=list(toggle), root_files=root_files, undo=undo))
    return json.loads(out.getvalue())

  def log(self):
    path = self.paths["selection_log_path"]
    return [json.loads(line) for line in path.read_text().splitlines()] if path.exists() else []

  def close(self):
    cs.STATE_BASE = self.saved
    self.tmp.cleanup()


START = ["Docs", "Students/BSc/2024/Pair", "Students/BSc/2026"]


def t_undo_brings_back_subfolders_after_the_parent_was_kept_whole():
  box = Sandbox()
  try:
    box.select(set=START)
    out = box.select(toggle=["Students/BSc"])
    eq(out["folders"], ["Docs", "Students/BSc"])
    assert out["undo"]["available"]
    eq(out["undo"]["text"], "Kept Students/BSc; stopped keeping Students/BSc/2024/Pair, Students/BSc/2026")
    out = box.select(undo=True)
    eq(sorted(out["folders"]), sorted(START))
    # The filters follow the selection undo put back.
    filters = box.paths["filters_path"].read_text()
    assert "+ /Students/BSc/2026/**" in filters and "+ /Students/BSc/**" not in filters, filters
    # Undo goes back step by step, to before the first change, then stops.
    out = box.select(undo=True)
    eq(out["folders"], [])
    eq(out["undo"]["available"], False)
    try:
      box.select(undo=True)
      raise AssertionError("an empty history must refuse")
    except ValueError as error:
      eq(str(error), "Nothing to undo")
  finally:
    box.close()


def t_each_change_is_one_log_line_and_no_change_is_none():
  box = Sandbox()
  try:
    box.select(set=START)
    box.select(toggle=["Students/BSc"])
    box.select(toggle=["Students/BSc"])
    box.select(add=["Docs"])  # already kept: no change, no line, no undo step
    box.select(root_files=True)
    box.select(undo=True)
    log = box.log()
    eq([line["action"] for line in log], ["set", "toggle", "toggle", "root-files", "undo"])
    eq(log[2]["change"], "Stopped keeping Students/BSc")
    eq(log[3]["change"], "Loose files on")
    eq(log[4]["change"], "Undid: Loose files on")
    eq(log[1]["before"]["folders"], sorted(START, key=str.casefold))
    eq(log[1]["after"]["folders"], ["Docs", "Students/BSc"])
    assert all(isinstance(line["ts"], int) and line["time"] for line in log)
    eq(len(cs.load_selection_history(box.paths)), 3)
  finally:
    box.close()


def t_history_keeps_only_the_last_steps_and_the_log_trims_itself():
  box = Sandbox()
  try:
    for n in range(cs.SELECTION_UNDO_DEPTH + 5):
      box.select(set=[f"F{n}"])
    eq(len(cs.load_selection_history(box.paths)), cs.SELECTION_UNDO_DEPTH)
    saved = cs.SELECTION_LOG_LINES
    cs.SELECTION_LOG_LINES = 4
    try:
      for n in range(10):
        box.select(set=[f"G{n}"])
      assert len(box.log()) <= 2 * cs.SELECTION_LOG_LINES, len(box.log())
      eq(box.log()[-1]["after"]["folders"], ["G9"])
    finally:
      cs.SELECTION_LOG_LINES = saved
  finally:
    box.close()


def t_folder_list_offers_the_undo():
  box = Sandbox()
  try:
    eq(cs.undo_offer(box.paths), {"available": False, "text": "", "ts": 0})
    box.select(set=["Docs"])
    offer = cs.undo_offer(box.paths)
    eq(offer["text"], "Kept Docs")
    assert offer["ts"] > 0
  finally:
    box.close()


test("undo brings back subfolders after their parent was kept whole", t_undo_brings_back_subfolders_after_the_parent_was_kept_whole)
test("each change is one log line; no change is none", t_each_change_is_one_log_line_and_no_change_is_none)
test("the history keeps the last steps and the log trims itself", t_history_keeps_only_the_last_steps_and_the_log_trims_itself)
test("the folder list offers the undo", t_folder_list_offers_the_undo)
print(f"\n{passes} passed, {failures} failed")
sys.exit(1 if failures else 0)
