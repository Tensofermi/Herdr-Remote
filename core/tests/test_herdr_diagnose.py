"""Offline compatibility fixtures. Linux/WSL, no developer HOME or SSH access."""
import contextlib
import fcntl
import io
import json
import os
from pathlib import Path
from runpy import run_path
import socketserver
import sqlite3
import tempfile
import threading
import unittest
from unittest import mock

load = run_path(str(Path(__file__).with_name("remote_loader.py")))["load"]
SCRIPT = Path(__file__).resolve().parents[1] / "remote/herdr_diagnose.py"
SID = "aaaaaaaa-bbbb-cccc-dddd-001122334455"
PRIVATE = "private-user-secret-credential"
IDS = ["herdr", "socket", "codex", "claude", "agy", "agy_presence",
       "agy_transcript", "shell", "gm", "cc", "cx"]


class Diagnose(unittest.TestCase):
    def setUp(self):
        stack = self.stack = contextlib.ExitStack()
        self.addCleanup(stack.close)
        self.home = Path(stack.enter_context(tempfile.TemporaryDirectory())).resolve()
        self.exe = self.home / "herdr"
        self.exe.write_text('#!/bin/sh\n[ "$#" = 1 ] && [ "$1" = --version ] || exit 1\n'
                            'printf "%s\\n" "$FAKE_VERSION"\nprintf "%s" "$PRIVATE" >&2\n')
        self.exe.chmod(0o700)
        stack.enter_context(mock.patch.dict(os.environ, HOME=str(self.home), HERDR_EXE=str(self.exe),
                                            FAKE_VERSION="herdr 0.9.5", PRIVATE=PRIVATE))
        self.identity = load("herdr_identity")
        self.codex = self.identity.CODEX
        self.claude = self.identity.CLAUDE / "sessions" / "1234.json"
        self.agy = self.identity.AGY
        self.db = self.agy / "conversations" / (SID + ".db")
        self.log = self.agy / "brain" / SID / ".system_generated/logs/transcript_full.jsonl"
        self.lock = self.agy / "presence" / (SID + ".lock")
        self.calls = []

    def herdr_socket(self, malformed=False, empty=False):
        class Handler(socketserver.StreamRequestHandler):
            def handle(handler):
                req = json.loads(handler.rfile.readline())
                method, params = req["method"], req["params"]
                self.calls.append(method)
                pane = params.get("pane_id")
                if malformed:
                    reply = {"id": req["id"], "error": PRIVATE}
                elif method == "session.snapshot":
                    panes = [dict(pane_id="w1:p1", terminal_id="term_one", agent="agy", title=PRIVATE),
                             dict(pane_id="w1:p2", terminal_id="term_two", agent=None)]
                    reply = dict(id=req["id"], result=dict(snapshot=dict(tabs=[], panes=[] if empty else panes)))
                elif method == "pane.process_info":
                    proc = dict(pid=os.getpid(), cwd=str(self.home), name="agy" if pane == "w1:p1" else "bash")
                    info = dict(pane_id=pane, shell_pid=3, foreground_processes=[proc])
                    reply = dict(id=req["id"], result=dict(process_info=info))
                elif method == "pane.read" and pane == "w1:p2":
                    read = dict(pane_id=pane, terminal_id="term_two", text=f"{PRIVATE}@host:~$ ")
                    reply = dict(id=req["id"], result=dict(read=read))
                else:
                    reply = {"error": PRIVATE}
                handler.wfile.write(json.dumps(reply).encode() + b"\n")

        path = self.home / ".config/herdr/herdr.sock"
        path.parent.mkdir(parents=True)
        server = self.stack.enter_context(socketserver.UnixStreamServer(str(path), Handler))
        thread = threading.Thread(target=server.serve_forever, args=(.02,), daemon=True)
        thread.start()
        self.stack.callback(thread.join)
        self.stack.callback(server.shutdown)

    def run_checks(self):
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            run_path(str(SCRIPT), init_globals={"identity": vars(self.identity)}, run_name="__main__")
        self.assertEqual(err.getvalue(), "")
        for secret in (PRIVATE, SID, str(self.home), "Traceback", "PermissionError"):
            self.assertNotIn(secret, out.getvalue())
        data = json.loads(out.getvalue())
        self.assertEqual(data["version"], 1)
        self.assertEqual([x["id"] for x in data["checks"]], IDS)
        for check in data["checks"]:
            self.assertEqual(set(check), {"id", "state", "code", "message"})
            self.assertIn(check["state"], ("ok", "warn", "unknown", "error"))
            self.assertRegex(check["code"], r"^[a-z][a-z_]*$")
        return {x["id"]: x for x in data["checks"]}

    @staticmethod
    def sqlite(path, ddl):
        path.parent.mkdir(parents=True, exist_ok=True)
        with contextlib.closing(sqlite3.connect(path)) as db:
            db.executescript(ddl)

    def opened(self):
        self.sqlite(self.codex / "state_5.sqlite", """
            CREATE TABLE threads(id,name,title,first_user_message,created_at_ms,updated_at_ms,rollout_path,
                                 cwd,originator,thread_source,archived,agent_role,agent_path,attached_thread_parent_id);
        """)
        self.sqlite(self.codex / "thread_history_1.sqlite",
                    "CREATE TABLE thread_items(thread_id,item_type,item_json,rollout_ordinal)")
        self.sqlite(self.db, """
            CREATE TABLE trajectory_meta(cascade_id);
            CREATE TABLE parent_references(parent_id);
            CREATE TABLE trajectory_metadata_blob(data);
            CREATE TABLE steps(step_type,status);
        """)
        self.claude.parent.mkdir(parents=True)
        self.claude.write_text(json.dumps(dict(pid=1234, procStart="42", sessionId=SID, cwd="/srv/" + PRIVATE)))
        self.log.parent.mkdir(parents=True)
        self.log.write_text(json.dumps(dict(source="USER_EXPLICIT", type="USER_INPUT", status="DONE",
                                            content=f"<USER_REQUEST>{PRIVATE}</USER_REQUEST>")) + "\n")
        self.lock.parent.mkdir(parents=True)
        self.lock.touch()

    def test_complete_samples_and_active_lock_without_mutations(self):
        self.herdr_socket()
        self.opened()
        held = self.stack.enter_context(self.lock.open("rb"))
        fcntl.flock(held, fcntl.LOCK_EX | fcntl.LOCK_NB)
        (self.home / ".bashrc").write_text(
            'touch "$HOME/unsafe"\ngm() { echo "$PRIVATE"; }\nfunction cc {\n :\n}\nfunction cx () { :; }\n')

        def prompts(pane, info, rpc):
            self.assertEqual(info["pane_id"], "w1:p2")
            return {"shell_ready": self.identity.blank_prompt(pane, rpc, str(self.home), 80)}

        def files():
            return {p: (p.stat().st_mtime_ns, p.read_bytes()) for p in self.home.rglob("*") if p.is_file()}

        before = files()
        with mock.patch.object(self.identity, "shell_status", side_effect=prompts):
            result = self.run_checks()
        self.assertTrue(all(v["state"] == "ok" for v in result.values()), result)
        self.assertEqual(self.calls, ["session.snapshot", "pane.process_info", "pane.process_info", "pane.read"])
        self.assertEqual(before, files())

    def test_absence_does_not_imply_upgrade(self):
        result = self.run_checks()
        self.assertEqual(result["herdr"]["state"], "ok")
        self.assertEqual(result["socket"]["code"], "socket_unavailable")
        self.assertTrue(all(result[k]["state"] == "unknown" for k in IDS[2:]), result)
        for key in ("codex", "claude", "agy", "agy_transcript", "gm", "cc", "cx"):
            self.assertEqual(result[key]["code"], "no_sample")
        for key in ("shell", "agy_presence"):
            self.assertEqual(result[key]["code"], "snapshot_missing")
        self.assertEqual(list(self.home.iterdir()), [self.exe])

    def test_changed_release_layouts_and_stale_lock_are_distinct(self):
        self.herdr_socket()
        self.opened()
        os.environ["FAKE_VERSION"] = "herdr 0.10.1"
        (self.codex / "state_5.sqlite").rename(self.codex / "state_6.sqlite")
        self.sqlite(self.db, "DROP TABLE steps; CREATE TABLE steps(step_type);")
        self.claude.write_text(json.dumps(dict(pid=1234, new_field=PRIVATE)))
        self.log.write_text(json.dumps(dict(type="UNFAMILIAR", content=PRIVATE, status="DONE")))
        (self.home / ".bashrc").write_text("# gm() { :; }\nalias cc='claude'\nexport cx=1\n")
        result = self.run_checks()
        self.assertEqual(result["herdr"]["code"], "untested_version")
        self.assertEqual(result["codex"]["code"], "other_layout")
        self.assertEqual(result["claude"]["code"], "registration_changed")
        self.assertEqual(result["agy"]["code"], "schema_changed")
        self.assertEqual(result["agy_presence"]["state"], "unknown")
        self.assertEqual(result["agy_transcript"]["code"], "no_message")
        self.assertTrue(all(result[k]["state"] == "unknown" for k in ("gm", "cc", "cx", "shell")))

    def test_errors_and_nonstandard_versions_do_not_leak_or_abort_other_checks(self):
        self.herdr_socket(malformed=True)
        self.opened()
        os.environ["FAKE_VERSION"] = "herdr 0.9.5 " + PRIVATE
        self.sqlite(self.codex / "thread_history_1.sqlite", "DROP TABLE thread_items; CREATE TABLE changed(id);")
        self.claude.write_text(PRIVATE)
        (self.home / ".bashrc").symlink_to(self.claude)
        result = self.run_checks()
        self.assertEqual(result["herdr"]["state"], "unknown")
        self.assertEqual(result["socket"]["code"], "snapshot_unverified")
        self.assertEqual(self.calls, ["session.snapshot"])
        self.assertEqual(result["codex"]["code"], "schema_changed")
        self.assertEqual(result["claude"]["state"], "unknown")
        self.assertEqual(result["claude"]["code"], "registration_invalid")
        self.assertEqual(result["agy"]["state"], "ok")
        self.assertEqual(result["gm"]["code"], "unreadable")

    def test_idle_service_is_distinct_from_missing_records_and_permission_failures(self):
        self.herdr_socket(empty=True)
        self.opened()
        self.exe.chmod(0o600)
        self.claude.chmod(0o000)
        self.log.write_text(PRIVATE)
        (self.codex / "thread_history_1.sqlite").rename(self.codex / "inactive")
        self.db.write_text(PRIVATE * 100)
        result = self.run_checks()
        self.assertEqual(result["herdr"]["code"], "unreadable")
        self.assertEqual(result["socket"]["code"], "snapshot_ok")
        self.assertEqual(result["agy_presence"]["code"], "not_running")
        self.assertEqual(result["shell"]["code"], "no_shell")
        self.assertEqual(result["codex"]["code"], "history_missing")
        if os.geteuid() != 0:
            self.assertEqual(result["claude"]["code"], "unreadable")
        self.assertEqual(result["agy"]["code"], "database_invalid")
        self.assertEqual(result["agy_transcript"]["code"], "transcript_invalid")
        self.assertEqual(self.calls, ["session.snapshot"])

    def test_compatible_tables_can_have_incompatible_opaque_metadata(self):
        self.opened()
        self.log.write_text(json.dumps(dict(type="PLANNER_RESPONSE", source="MODEL", status="DONE",
                                            content={"unfamiliar": PRIVATE})))
        self.sqlite(self.db, "INSERT INTO trajectory_metadata_blob VALUES (x'0001');")
        result = self.run_checks()
        self.assertEqual(result["agy"]["code"], "metadata_changed")
        self.assertEqual(result["agy"]["state"], "warn")
        self.assertEqual(result["agy_transcript"]["code"], "transcript_changed")

        def field(tag, data):
            return bytes([(tag << 3) | 2, len(data)]) + data

        uri = b"file:///" + PRIVATE.encode()
        for other, expected in ((uri + b"-other", "metadata_changed"), (uri, "schema_ok")):
            blob = field(1, field(1, uri)) + field(7, other)
            with contextlib.closing(sqlite3.connect(self.db)) as db:
                db.execute("UPDATE trajectory_metadata_blob SET data=?", (blob,))
                db.commit()
            self.assertEqual(self.run_checks()["agy"]["code"], expected)

    def test_oversized_samples_and_empty_databases_are_inconclusive(self):
        self.opened()
        self.sqlite(self.db, "INSERT INTO trajectory_metadata_blob VALUES (zeroblob(262145));")
        self.log.write_bytes(b"{" * 262145)
        self.claude.write_bytes(b"{" * (self.identity.Claude.REGISTRATION_LIMIT + 1))
        (self.home / ".bashrc").write_bytes(b"#" * (1024 * 1024 + 1))
        (self.codex / "state_5.sqlite").write_bytes(b"")
        result = self.run_checks()
        for key in ("agy", "agy_transcript", "claude", "gm", "cc", "cx"):
            self.assertEqual(result[key]["code"], "sample_limit")
            self.assertEqual(result[key]["state"], "unknown")
        self.assertEqual(result["codex"]["code"], "schema_empty")

    def test_live_database_without_existing_shared_memory_creates_nothing(self):
        self.opened()
        wal = self.codex / "state_5.sqlite-wal"
        wal.write_bytes(b"fixture")
        result = self.run_checks()
        self.assertEqual(result["codex"]["state"], "unknown")
        self.assertEqual(result["codex"]["code"], "database_unavailable")
        self.assertFalse((self.codex / "state_5.sqlite-shm").exists())
        self.assertEqual(wal.read_bytes(), b"fixture")


if __name__ == "__main__":
    unittest.main()
