"""Linux/WSL offline tests. Run python3 -B tests/test_herdr_identity.py -v.

Synthetic records and a real advisory lock live under a disposable HOME.
No provider, SSH server or Herdr daemon is contacted.
"""
import base64
import contextlib
import fcntl
import io
import json
import os
from pathlib import Path
from runpy import run_path
import sqlite3
import sys
import tempfile
import unittest
from unittest import mock

A = "aaaaaaaa-bbbb-cccc-dddd-001122334455"
B = "bbbbbbbb-bbbb-cccc-dddd-001122334455"
load = run_path(str(Path(__file__).with_name("remote_loader.py")))["load"]


class IdentityTests(unittest.TestCase):
    def setUp(self):
        stack = contextlib.ExitStack()
        self.addCleanup(stack.close)
        self.home = Path(stack.enter_context(tempfile.TemporaryDirectory())).resolve()
        stack.enter_context(mock.patch.dict(os.environ, {"HOME": str(self.home)}))
        self.i, self.h, self.c = [load("herdr_" + s) for s in ("identity", "history", "catalog")]
        self.c.identity = self.h.identity = vars(self.i)
        self.h.info = self.c._info = self.info
        self.pid = os.getpid()
        self.ticks = self.i.start(self.pid)
        self.pane = dict(pane_id="w1:p1", terminal_id="term_abc")
        self.proc = dict(pid=self.pid)
        self.group = dict(pane_id="w1:p1", shell_pid=2, foreground_processes=[self.proc])
        self.panes = [self.pane]

    def info(self, *args):
        if args[1] == "list":
            return {"panes": self.panes}
        if args[1] == "get":
            return {"pane": self.pane}
        return {"process_info": self.group}

    def configure(self, agent, folder):
        self.cwd = self.home / folder
        self.cwd.mkdir()
        self.pane.update(cwd=str(self.cwd), agent=agent)
        self.proc.update(cwd=str(self.cwd), name=agent, argv=[agent])

    def write(self, path, obj):
        path.parent.mkdir(exist_ok=True, parents=True)
        path.write_text(json.dumps(obj) + "\n")

    def current(self):
        return self.i.resolve(self.pane, self.group)

    def read(self, binding):
        return self.h.history("w1:p1", "term_abc", 10, binding, {})

    def register(self, sid, cwd=None, start=None):
        self.write(self.i.CLAUDE / "sessions" / f"{self.pid}.json",
                   dict(pid=self.pid, cwd=str(cwd or self.cwd), procStart=start or self.ticks, sessionId=sid))

    def transcript(self, sid):
        project = self.i.CLAUDE / "projects" / str(self.cwd).replace("/", "-")
        self.write(project / (sid + ".jsonl"), dict(sessionId=sid, type="user", cwd=str(self.cwd),
                                                    timestamp="2026-01-01T00:00:00.123Z",
                                                    message=dict(role="user", content="msg-" + sid[0])))

    def listed(self):
        manager = load("herdr_manage")
        manager.identity = vars(self.i)
        # Never trust a timestamp supplied by the Herdr snapshot.
        row = dict(self.pane, tab_id="w1:t1", agent_status="working", updatedAt=42)
        manager.snapshot = lambda: {"tabs": [], "panes": [row]}
        manager.checked_info = lambda pane: self.group
        return manager.panes("device")["result"]["panes"][0]

    def test_recent_cache_reuses_only_unchanged_safe_transcripts(self):
        self.configure("claude", "Claude")
        self.register(A)
        self.transcript(A)
        path = self.i.Claude.project(self.home, self.cwd) / (A + ".jsonl")
        with mock.patch.object(self.i, "scan_message_time", wraps=self.i.scan_message_time) as scan:
            row = self.listed()
            self.assertEqual(self.listed()["updatedAt"], row["updatedAt"])
            self.assertEqual(scan.call_count, 1)
            # Same size and mtime, different file. Neither the cached time nor
            # the latest invalid timestamp may promote the session.
            original = path.stat()
            other = path.with_suffix(".other")
            other.write_bytes(path.read_bytes().replace(b"2026-01-01", b"2026-77-01"))
            os.utime(other, ns=(original.st_atime_ns, original.st_mtime_ns))
            other.replace(path)
            self.assertNotIn("updatedAt", self.listed())
            self.assertEqual(self.listed()["binding"], row["binding"])
            self.assertEqual(scan.call_count, 2)
            self.transcript(A)
            self.assertEqual(self.listed()["updatedAt"], row["updatedAt"])
            self.assertEqual(scan.call_count, 3)
            os.link(path, other)
            self.assertNotIn("updatedAt", self.listed())
            self.assertEqual(scan.call_count, 3)

    def test_claude_update_needs_a_bound_session_and_safe_log(self):
        self.configure("claude", "Custom Project")
        self.transcript(A)
        self.assertNotIn("updatedAt", self.listed())
        self.register(A)
        path = self.i.Claude.project(self.home, self.cwd) / (A + ".jsonl")
        os.utime(path, ns=(0, 1_800_000_000_123_456_789))
        bound = self.current()
        row = self.listed()
        self.assertEqual(row["updatedAt"], 1_767_225_600_123)
        with path.open("a") as f:
            for extra in (dict(type="summary"), dict(type="user", toolUseResult={}),
                          dict(type="assistant", isSidechain=True), dict(type="user", isMeta=True)):
                f.write(json.dumps(dict(extra, sessionId=A, timestamp="2026-01-02T00:00:00Z",
                                        message=dict(role=extra["type"], content="ignored"))) + "\n")
        self.assertEqual(self.listed()["updatedAt"], row["updatedAt"])
        with path.open("a") as f:
            f.write(json.dumps(dict(sessionId=A, type="assistant", timestamp="2026-01-01T01:00:03+01:00",
                                    message=dict(role="assistant", content="reply"))) + "\n")
        self.assertEqual(self.listed()["updatedAt"], 1_767_225_603_000)
        # A multi-megabyte tool result should not demote an active conversation.
        with path.open("a") as f:
            f.write(json.dumps(dict(sessionId=A, type="user", timestamp="2026-01-02T00:00:00Z",
                                    message=dict(role="user", content=[dict(
                                        type="tool_result", content="x" * (3 * 1024 * 1024))]))) + "\n")
        self.assertEqual(self.listed()["updatedAt"], 1_767_225_603_000)
        self.assertEqual(row["binding"], bound["binding"])
        self.assertNotIn("updatedAt", bound)
        target = path.rename(self.home / "other")
        for link in (None, os.symlink, os.link):
            if link:
                link(target, path)
            row = self.listed()
            self.assertNotIn("updatedAt", row)
            self.assertEqual(row["binding"], bound["binding"])
            if link:
                path.unlink()

    def test_agy_update_uses_the_locked_transcript_not_the_lock_or_other_log(self):
        self.configure("agy", "Gemini")
        for index, sid in enumerate((A, B)):
            path = self.i.Agy.transcript(self.i.AGY, sid)
            self.write(path, dict(source="USER_EXPLICIT", type="USER_INPUT", status="DONE",
                                  created_at=f"2026-01-01T00:00:0{index}Z",
                                  content="<USER_REQUEST>question</USER_REQUEST>"))
            os.utime(path, ns=(0, 1_800_000_000_123_000_000 + index * 1_000_000))
        folder = self.i.AGY / "presence"
        folder.mkdir()
        with (folder / (A + ".lock")).open("w") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            self.assertEqual(self.listed()["updatedAt"], 1_767_225_600_000)
            path = self.i.Agy.transcript(self.i.AGY, A)
            with path.open("a") as f:
                for status, content in (("DONE", "answer"), ("RUNNING", "pending"), ("DONE", "")):
                    f.write(json.dumps(dict(source="MODEL", type="PLANNER_RESPONSE", status=status,
                                            created_at="2026-01-01T00:00:0" + ("2" if content == "answer" else "3") + "Z",
                                            content=content)) + "\n")
                f.write('{"created_at":"2026-01-03T00:00:00Z"')
            self.assertEqual(self.listed()["updatedAt"], 1_767_225_602_000)
        self.assertNotIn("updatedAt", self.listed())

    def test_codex_update_tracks_public_message_rows_of_confirmed_thread(self):
        self.make_codex()
        log = self.i.CODEX / "sessions" / ("rollout-" + A + ".jsonl")
        os.utime(log, ns=(0, 1_800_000_000_123_000_000))
        self.assertNotIn("updatedAt", self.listed())  # no clock column on older schemas
        with contextlib.closing(sqlite3.connect(self.i.CODEX / "thread_history_1.sqlite")) as db:
            db.execute("ALTER TABLE thread_items ADD COLUMN created_at_ms INTEGER")
            db.execute("UPDATE thread_items SET created_at_ms=1000")
            db.execute("UPDATE thread_items SET created_at_ms=5000 WHERE thread_id=?", (B,))
            db.commit()
            with mock.patch.object(self.i, "database", wraps=self.i.database) as database:
                row = self.listed()
                self.assertEqual(database.call_count, 2)
            self.assertEqual(row["updatedAt"], 1000)
            for index, (kind, expected) in enumerate((("commandExecution", 1000), ("userMessage", 3000),
                                                       ("agentMessage", 4000), ("fileChange", 4000)), 2):
                db.execute("INSERT INTO thread_items VALUES (?,?,?,?,?)", (A, kind, "{}", index, index*1000))
                db.commit()
                os.utime(log)
                self.assertEqual(self.listed()["updatedAt"], expected)
        self.assertNotIn("rollout", json.dumps(row))
        self.i.visible_matches.return_value = {A, B}
        self.assertNotIn("updatedAt", self.listed())
        self.i.visible_matches.return_value = {A}
        outside = log.rename(self.home / log.name)
        with contextlib.closing(sqlite3.connect(self.i.CODEX / "state_5.sqlite")) as db:
            db.execute("UPDATE threads SET rollout_path=? WHERE id=?", (str(outside), A))
            db.commit()
        changed = self.listed()
        self.assertNotIn("updatedAt", changed)
        self.assertEqual(changed["binding"], row["binding"])

    def test_unavailable_workspace_is_distinct_from_empty_history(self):
        self.assertEqual(self.c.catalog_reply("cc"), {"sessions": [], "warning": "workspace_unavailable"})
        self.configure("claude", "Claude")
        self.assertEqual(self.c.catalog_reply("cc"), {"sessions": []})

    def test_schema_error_is_actionable_without_sql_or_paths(self):
        self.make_codex()
        with contextlib.closing(sqlite3.connect(self.i.CODEX / "state_5.sqlite")) as db:
            db.execute("ALTER TABLE threads RENAME COLUMN first_user_message TO private_deleted")
            db.commit()
        self.assertEqual(self.c.catalog_reply("cx"), {"sessions": [], "warning": "codex_history_schema"})

    def test_readable_records_survive_partial_history_and_failed_activity_check(self):
        self.configure("claude", "Claude")
        self.transcript(A)
        self.register(A)
        project = self.i.Claude.project(self.home, self.cwd)
        (project / (B + ".jsonl")).write_text("private malformed data")
        with mock.patch.object(self.c, "_live_external", return_value=[]):
            reply = self.c.catalog_reply("cc")
        self.assertEqual(reply["warning"], "history_partial")
        self.assertEqual([r["id"] for r in reply["sessions"]], [A])
        with mock.patch.object(self.c, "_mark_active", side_effect=PermissionError("private")):
            reply = self.c.catalog_reply("cc")
        self.assertEqual(reply["warning"], "activity_unverified")
        self.assertNotIn("private", json.dumps(reply))
        self.assertTrue(reply["sessions"][0]["busy"])
        self.assertIsNone(reply["sessions"][0]["paneId"])

    def test_history_catalog_and_resume_follow_one_profile_directory(self):
        self.configure("claude", "Project A")
        self.transcript(A)
        self.panes.clear()
        with mock.patch.object(self.c, "_live_external", return_value=[]):
            self.assertFalse(self.c.validate_resume("cc", A))
            self.i.set_work_dirs({"cc": "~/Project A"})
            self.assertTrue(self.c.validate_resume("cc", A))
            self.assertEqual(self.c.catalog("cc")[0]["id"], A)
            self.i.set_work_dirs({"cc": "~/Project B"})
            self.assertFalse(self.c.validate_resume("cc", A))

    def test_pid_reuse_and_wrong_project_cannot_return_another_transcript(self):
        self.configure("claude", "Claude")
        self.transcript(A)
        self.register(A)
        binding = self.current()["binding"]
        msg, = self.read(binding)
        self.assertRegex(msg["id"], r"^[a-f0-9]{64}$")
        self.assertEqual((msg["role"], msg["text"]), ("user", "msg-a"))
        self.register(A, start="0")
        self.assertIsNone(self.current())
        with self.assertRaises(ValueError):
            self.read(binding)
        self.register(A, cwd=self.home / "Other")
        self.assertIsNone(self.current())
        self.assertFalse(self.c.validate_resume("cc", A))

    def test_new_process_then_session_transition_and_switch_mid_read(self):
        self.configure("claude", "Claude")
        self.transcript(A)
        initial = self.current()
        self.assertIsNone(initial["sid"])
        self.assertFalse(self.c.validate_resume("cc", A))
        self.register(A)
        bound = self.current()
        self.assertEqual(initial["processBinding"], bound["processBinding"])
        self.assertNotEqual(initial["binding"], bound["binding"])
        with self.assertRaises(ValueError):
            self.read(initial["binding"])

        def switch(*args):
            self.register(B)
            return [{"role": "user", "text": "discard"}]

        with mock.patch.object(self.h, "claude_history", side_effect=switch):
            with self.assertRaises(ValueError):
                self.read(bound["binding"])

    def test_node_entry_point_and_registration_without_herdr(self):
        self.configure("claude", "Claude")
        self.transcript(A)
        self.register(A)
        self.panes.clear()
        self.assertFalse(self.c.validate_resume("cc", A))
        self.panes.append(self.pane)
        self.proc.update(name="node", argv=["node", "/path/cli.js", "--resume", A])
        proc = self.home / "proc" / str(self.pid)
        proc.mkdir(parents=True)
        (proc / "exe").symlink_to(self.home / "node")
        (self.home / "node").touch()
        (proc / "cmdline").write_bytes(b"node\0/tmp/node_modules/@anthropic-ai/claude-code/cli.js\0")
        (proc / "stat").write_bytes(Path("/proc/self/stat").read_bytes())
        with mock.patch.object(self.i, "Path", side_effect=lambda root, *parts:
                               Path(self.home / "proc" if root == "/proc" else root, *parts)):
            self.assertEqual(self.current()["sid"], A)
            self.assertEqual(self.c.catalog("cc")[0]["paneId"], "w1:p1")
            self.assertFalse(self.c.validate_resume("cc", A))
            (proc / "cmdline").write_bytes(b"node\0/tmp/unrelated.js\0")
            self.assertIsNone(self.current())
            self.assertFalse(self.c.validate_resume("cc", A))

    def test_held_agy_lock_reserves_id_even_when_herdr_does_not_report_it(self):
        self.configure("agy", "Gemini")
        folder = self.i.AGY / "presence"
        folder.mkdir(parents=True)
        with (folder / (A + ".lock")).open("w") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            self.assertEqual(self.current()["sid"], A)
            entries = {A: self.c._item(A, "one", 1)}
            self.c._mark_active("gm", self.cwd, entries)
            self.assertEqual(entries[A]["paneId"], "w1:p1")
            self.panes.clear()
            entries = {A: self.c._item(A, "one", 1)}
            self.c._mark_active("gm", self.cwd, entries)
            self.assertTrue(entries[A]["busy"])
            self.assertIsNone(entries[A]["paneId"])
        entries = {A: self.c._item(A, "one", 1)}
        self.c._mark_active("gm", self.cwd, entries)
        self.assertFalse(entries[A]["busy"])

    def make_codex(self):
        self.configure("codex", "Codex")
        self.proc.update(argv=["codex", "resume", A])
        self.i.CODEX.mkdir()
        fixture = Path(__file__).parent / "fixtures/providers/codex-state5-history1"
        with contextlib.closing(sqlite3.connect(self.i.CODEX / "state_5.sqlite")) as state:
            state.executescript((fixture / "state_5.sql").read_text())
            for sid, name in [(A, "Alpha"), (B, "Beta")]:
                log = self.i.CODEX / "sessions" / ("rollout-" + sid + ".jsonl")
                self.write(log, dict(type="session_meta", payload=dict(id=sid, cwd=str(self.cwd))))
                state.execute("""INSERT INTO threads VALUES (?,?,?,?,1000,1000,0,?,
                              'codex-tui','user',NULL,NULL,NULL,?)""",
                              (sid, name, name, name, str(self.cwd), str(log)))
            state.commit()
        with contextlib.closing(sqlite3.connect(self.i.CODEX / "thread_history_1.sqlite")) as db:
            db.executescript((fixture / "thread_history_1.sql").read_text())
            for sid in (A, B):
                data = json.dumps(dict(type="agentMessage", text="msg-" + sid[0]))
                db.execute("INSERT INTO thread_items VALUES (?,'agentMessage',?,1)", (sid, data))
            db.commit()
        self.i.visible_matches = mock.Mock(return_value={A})
        self.pane["terminal_title_stripped"] = "Alpha"

    def test_codex_in_process_resume_and_no_title_reserve_ambiguous_candidates(self):
        self.make_codex()
        first = self.current()
        self.assertEqual(first["sid"], A)
        self.i.visible_matches.return_value = {B}
        self.pane["terminal_title_stripped"] = "Beta"
        active = self.current()
        self.assertEqual(active["sid"], B)
        self.assertEqual(first["processBinding"], active["processBinding"])
        self.assertNotEqual(first["binding"], active["binding"])
        msg, = self.read(active["binding"])
        self.assertRegex(msg["id"], r"^[a-f0-9]{64}$")
        self.assertEqual((msg["role"], msg["text"]), ("assistant", "msg-b"))
        with self.assertRaises(ValueError):
            self.read(first["binding"])
        self.assertFalse(self.c.validate_resume("cx", B))
        self.assertTrue(self.c.validate_resume("cx", A))
        self.pane["terminal_title_stripped"] = ""
        self.assertIsNone(self.current())
        self.assertFalse(self.c.validate_resume("cx", B))
        self.assertFalse(self.c.validate_resume("cx", A))

    def test_codex_shared_text_is_not_proof(self):
        self.make_codex()
        self.i.visible_matches.return_value = {A, B}
        self.assertIsNone(self.current())
        for entry in self.c.catalog("cx"):
            self.assertTrue(entry["busy"])
            self.assertIsNone(entry["paneId"])

    @contextlib.contextmanager
    def writer(self, sid):
        folder = self.i.CODEX / "thread-writer-locks"
        folder.mkdir(exist_ok=True)
        log = self.i.CODEX / "sessions" / ("rollout-" + sid + ".jsonl")
        with (folder / (sid + ".lock")).open("a") as f, log.open("a"):
            fcntl.flock(f, fcntl.LOCK_EX)
            yield

    def test_codex_real_writer_survives_question_scroll_and_switch(self):
        self.make_codex()
        self.proc["argv"] = ["codex"]
        self.pane.update(terminal_title_stripped="", agent_status="blocked")
        with self.writer(A):
            bound = self.current()
            self.assertEqual(bound["sid"], A)
            self.assertEqual(self.read(bound["binding"])[0]["text"], "msg-a")
            self.i.visible_matches.assert_not_called()
            with self.writer(B):
                self.assertIsNone(self.current())
                with self.assertRaises(ValueError):
                    self.read(bound["binding"])
        self.assertEqual(self.i.writer_owners(), {})  # stale files do not reserve sessions
        with self.writer(B):
            current = self.current()
            self.assertEqual(current["sid"], B)
            self.assertNotEqual(current["binding"], bound["binding"])
            with self.assertRaises(ValueError):
                self.read(bound["binding"])
            self.pane["terminal_title_stripped"] = "Alpha | Codex"
            self.assertIsNone(self.current())

    def test_detached_codex_writer_is_reserved_and_not_assigned_to_another_tui(self):
        self.make_codex()
        self.panes.clear()
        with self.writer(A):
            self.assertFalse(self.c.validate_resume("cx", A))
            self.assertTrue(self.c.validate_resume("cx", B))
        self.assertTrue(self.c.validate_resume("cx", A))

    def test_codex_reopened_tui_needs_live_peer_and_exact_title(self):
        self.make_codex()
        self.proc["argv"] = ["codex"]
        self.pane.update(terminal_title_stripped="Alpha | Codex", agent_status="blocked")
        self.i.visible_matches.return_value = set()
        self.assertIsNone(self.current())  # old thread, newer TUI, no readable text
        self.i.visible_matches.reset_mock()
        with mock.patch.object(self.i, "writer_owners", return_value={A: self.pid + 1}), \
                mock.patch.object(self.i, "codex_peers", return_value={"socket:[17]"}), \
                mock.patch.object(self.i, "verified_writer", return_value=True) as verify:
            first = self.current()
            self.assertEqual(first["sid"], A)
            self.assertEqual(verify.call_args.args[-1], {"socket:[17]"})
            self.i.visible_matches.assert_not_called()
            verify.return_value = False
            self.i.visible_matches.return_value = {A}
            self.assertIsNone(self.current())
            with self.assertRaises(ValueError):
                self.read(first["binding"])
            verify.return_value = True
            folder = Path(self.proc["cwd"]).name
            for title in (f"Alpha | {folder}", "[ . ] Action Required | Alpha | Codex",
                          f"[ ! ] Action Required | Alpha | {folder}"):
                self.pane["terminal_title_stripped"] = title
                self.assertEqual(self.current()["binding"], first["binding"])
            self.pane["terminal_title_stripped"] = "Alpha | wrong-project"
            self.assertIsNone(self.current())
            self.pane["terminal_title_stripped"] = "[ ! ] Action Required | Alpha | Codex"
            verify.return_value = False
            self.assertIsNone(self.current())
            verify.return_value = True
            self.pane["terminal_title_stripped"] = "Alpha other | Codex"
            self.assertIsNone(self.current())

    def test_codex_peer_pair_is_connected_and_not_internal(self):
        sockets = [(None, "socket:[10]"), (None, "socket:[11]")]
        links = b"""u_str ESTAB 0 0 * 10 * 11
u_str ESTAB 0 0 * 11 * 17
u_str ESTAB 0 0 * 13 * 18
u_str LISTEN 0 0 * 11 * 19
"""
        with mock.patch.object(self.i, "descriptors", return_value=iter(sockets)), \
                mock.patch.object(self.i.subprocess, "run", return_value=mock.Mock(stdout=links)):
            self.assertEqual(self.i.codex_peers(self.pid), {"socket:[17]"})

    def test_app_server_must_hold_matching_peer_rollout_and_write_lock(self):
        self.make_codex()
        log = self.i.CODEX / "sessions" / ("rollout-" + A + ".jsonl")
        lock = self.i.CODEX / "thread-writer-locks" / (A + ".lock")
        root = self.home / "proc" / str(self.pid)
        (root / "fd").mkdir(parents=True)
        (root / "fdinfo").mkdir()
        (root / "stat").write_bytes(Path("/proc/self/stat").read_bytes())
        (root / "comm").write_text("codex\n")
        (root / "cmdline").write_bytes(b"/bin/codex\0app-server\0--listen\0")
        (root / "fd/3").symlink_to("socket:[42]")
        (root / "fd/4").symlink_to(lock)
        (root / "fd/5").symlink_to(log)
        info = root / "fdinfo/4"
        info.write_text(f"lock:\t1: FLOCK ADVISORY WRITE {self.pid} fd:00:42 0 EOF")
        with self.writer(A), mock.patch.object(self.i, "Path", side_effect=lambda first, *parts:
                Path(self.home / "proc" if first == "/proc" else first, *parts)):
            check = self.i.verified_writer
            self.assertTrue(check(self.pid, A, log, {"socket:[42]"}))
            self.assertFalse(check(self.pid, A, log, {"socket:[18]"}))
            self.assertFalse(check(self.pid, A, log, set()))
            self.assertFalse(check(self.pid, B, log, {"socket:[42]"}))
            info.write_text("")
            self.assertFalse(check(self.pid, A, log, {"socket:[42]"}))

    def test_codex_unverified_changed_schema_gives_safe_diagnostic(self):
        self.make_codex()
        diagnostic = {}
        with mock.patch.object(self.i, "database", side_effect=sqlite3.OperationalError("private detail")):
            self.assertIsNone(self.i.resolve(self.pane, self.group, diagnostic=diagnostic))
        self.assertIn("数据库", diagnostic["identityReason"])
        self.assertNotIn("private detail", diagnostic["identityReason"])

    def test_single_oversize_message_is_returned_as_contiguous_parts(self):
        output = io.StringIO()
        text = "x" * 120000
        def read(pane, term, limit, binding, flags, mode, anchor):
            return self.h.page(iter([dict(id="a"*64, role="user", text=text)]), limit, flags, mode, anchor)
        with mock.patch.object(self.h, "history", side_effect=read), \
                mock.patch.object(sys, "argv", ["history", "w1:p1", "term_abc", "10", "a" * 64]), \
                contextlib.redirect_stdout(output):
            self.h.main()
        page = json.loads(output.getvalue())
        self.assertFalse(page["limited"])
        self.assertEqual([m["part"]["index"] for m in page["messages"]], [0, 1])
        self.assertEqual("".join(m["text"] for m in page["messages"]), text)

    def action_fixture(self):
        self.configure("claude", "Claude")
        self.register(A)
        self.bind_actions()

    def bind_actions(self):
        self.pane.update(focused=True, agent_status="idle")
        self.action = load("herdr_action")
        self.action.identity = vars(self.i)
        self.action.DIRECTORY.mkdir(parents=True, exist_ok=True)
        self.ops = []
        self.action.call = self.rpc
        self.req = dict(pane="w1:p1", terminal="term_abc", binding=self.current()["binding"], lines=20)

    def rpc(self, method, **kwargs):
        if method == "pane.get":
            return {"pane": dict(self.pane)}
        if method == "pane.process_info":
            return {"process_info": self.group}
        if method == "agent.get":
            return {"agent": dict(self.pane)}
        if method == "pane.read":
            return {"read": dict(pane_id="w1:p1", terminal_id="term_abc", text="test")}
        self.ops.append((method, kwargs))
        return {}

    def perform(self, action, value=""):
        payload = json.dumps(dict(self.req, action=action, value=value)).encode()
        self.action.run(base64.b64encode(payload))

    def assert_stale_binding(self, binding):
        with self.assertRaises(self.h.SessionChanged):
            self.read(binding)
        self.req["binding"] = binding
        for action in ("read", "check", "prompt", "paste", "key"):
            with self.assertRaises(SystemExit) as caught:
                self.perform(action, "enter")
            self.assertEqual(json.loads(caught.exception.code)["code"], "target_changed")
        self.assertEqual(self.ops, [])

    def check_new_transition(self, active, resume):
        for resumed in (False, True):
            with self.subTest(resumed=resumed):
                self.proc["argv"] = [self.pane["agent"]] + ([resume, A] if resumed else [])
                with active(A):
                    self.bind_actions()
                    before = self.current()
                    self.assertEqual(before["sid"], A)
                    self.assertNotEqual(before["binding"], before["processBinding"])
                    self.perform("check")
                    self.assertEqual(self.read(before["binding"])[0]["text"], "msg-a")

                # /new has detached A but has not yet registered B.
                self.assert_stale_binding(before["binding"])
                blank = self.current()
                if resumed:
                    # A launch argument still reserves A. Do not grant a weak binding.
                    self.assertIsNone(blank)
                    self.assert_stale_binding(before["processBinding"])
                else:
                    self.assertIsNone(blank["sid"])
                    self.assertEqual(blank["binding"], before["processBinding"])
                    self.assertEqual(self.read(blank["binding"]), [])
                    self.req["binding"] = blank["binding"]
                    self.perform("check")

                with active(B):
                    after = self.current()
                    self.assertEqual(after["sid"], B)
                    self.assertEqual(after["processBinding"], before["processBinding"])
                    self.assertNotIn(after["binding"], (before["binding"], before["processBinding"]))
                    self.assert_stale_binding(before["binding"])
                    self.assert_stale_binding(before["processBinding"])
                    self.req["binding"] = after["binding"]
                    self.perform("check")
                    self.assertEqual(self.read(after["binding"])[0]["text"], "msg-b")

    def test_claude_new_registration_gap(self):
        self.configure("claude", "Claude")

        @contextlib.contextmanager
        def active(sid):
            self.transcript(sid)
            self.register(sid)
            try:
                yield
            finally:
                (self.i.CLAUDE / "sessions" / f"{self.pid}.json").unlink()

        self.check_new_transition(active, "--resume")

    def test_codex_new_writer_gap(self):
        self.make_codex()
        self.pane["terminal_title_stripped"] = ""
        self.i.visible_matches.return_value = set()
        self.check_new_transition(self.writer, "resume")

    def test_agy_new_presence_gap(self):
        self.configure("agy", "Gemini")
        folder = self.i.AGY / "presence"
        folder.mkdir(parents=True)

        @contextlib.contextmanager
        def active(sid):
            self.write(self.i.Agy.transcript(self.i.AGY, sid),
                       dict(type="PLANNER_RESPONSE", source="MODEL", status="DONE", content="msg-" + sid[0]))
            with (folder / (sid + ".lock")).open("w") as lock:
                fcntl.flock(lock, fcntl.LOCK_EX)
                yield

        self.check_new_transition(active, "--conversation")

    def test_action_failures_return_only_structured_public_fields(self):
        self.action_fixture()
        secret = "private-user-hidden-prompt"
        for status, failure, code, message in (
                ("blocked", None, "agent_blocked", "等待确认"),
                ("idle", BlockingIOError(secret), "operation_busy", "正在执行"),
                ("idle", ValueError(secret), "action_failed", "避免重复发送"),
                ("idle", RecursionError(secret), "action_failed", "避免重复发送")):
            self.pane["agent_status"] = status
            with self.subTest(code=code), self.assertRaises(SystemExit) as caught:
                self.action.call = mock.Mock(side_effect=failure) if failure else self.rpc
                self.perform("prompt", secret)
            raw = caught.exception.code
            self.assertNotIn(secret, raw)
            self.assertIn(message, raw)
            error = json.loads(raw)
            self.assertEqual(error, dict(code=code, message=error["message"], detail=""))
        self.assertEqual(self.ops, [])

    def test_read_keys_and_send_reject_different_agent_session_process_or_terminal(self):
        self.action_fixture()
        for change in ("session", "process", "terminal", "agent"):
            with self.subTest(change=change):
                self.register(B if change == "session" else A)
                self.pane["terminal_id"] = "term_new" if change == "terminal" else "term_abc"
                self.pane["agent"] = self.proc["name"] = "agy" if change == "agent" else "claude"
                self.group["shell_pid"] = 22 if change == "process" else 2
                for op in ("read", "check", "prompt", "paste", "key", "focus"):
                    with self.assertRaises(SystemExit):
                        self.perform(op, "enter")
                self.assertEqual(self.ops, [])

    def test_switch_inside_agent_get_cannot_redirect_write(self):
        self.action_fixture()

        def switch(method, **kwargs):
            result = self.rpc(method, **kwargs)
            if method == "agent.get":
                self.register(B)
            return result

        self.action.call = switch
        for action in ("key", "paste", "prompt", "focus"):
            self.register(A)
            with self.assertRaises(SystemExit):
                self.perform(action, "enter")
        self.assertEqual(self.ops, [])

    def test_read_checks_binding_again_before_exposing_bytes(self):
        self.action_fixture()

        def switch(method, **kwargs):
            result = self.rpc(method, **kwargs)
            if method == "pane.read":
                self.register(B)
            return result

        self.action.call = switch
        buf = io.BytesIO()
        with contextlib.redirect_stdout(io.TextIOWrapper(buf, encoding="utf-8")) as output:
            with self.assertRaises(SystemExit):
                self.perform("read")
            self.assertEqual(output.buffer.getvalue(), b"")

    def test_code_indentation_survives_only_a_verified_agent_prompt(self):
        self.action_fixture()
        code = "build:\n\tgo build ./...\n\tgo test ./..."
        self.perform("prompt", code)
        self.assertEqual(self.ops, [("agent.prompt", {"target": "w1:p1", "text": code})])
        self.ops.clear()
        with self.assertRaisesRegex(SystemExit, "Tab"):
            self.perform("paste", code)
        self.pane["agent_status"] = "blocked"
        with self.assertRaises(SystemExit):
            self.perform("prompt", code)
        self.pane["agent_status"] = "idle"
        self.register(B)
        with self.assertRaises(SystemExit):
            self.perform("prompt", code)
        self.assertEqual(self.ops, [])

    def test_checked_actions_use_expected_rpc_and_management_lock(self):
        self.action_fixture()
        self.req["focused"] = True
        self.perform("check")
        self.pane["focused"] = False
        with self.assertRaises(SystemExit):
            self.perform("check")
        self.req["focused"] = False
        fd = os.open(self.action.DIRECTORY, os.O_DIRECTORY | os.O_RDONLY)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX)
            with self.assertRaises(SystemExit):
                self.perform("prompt", "blocked")
        finally:
            os.close(fd)
        self.pane["agent_status"] = "blocked"
        with self.assertRaises(SystemExit):
            self.perform("paste", "blocked")
        self.pane["agent_status"] = "idle"
        self.perform("prompt", "hello")
        self.perform("paste", "two\nlines")
        self.perform("key", "enter")
        self.perform("key", "pageup")
        self.assertEqual(self.ops, [
            ("agent.prompt", {"target": "w1:p1", "text": "hello"}),
            ("pane.send_input", {"pane_id": "w1:p1", "text": "two\nlines", "keys": []}),
            ("agent.send_keys", {"target": "w1:p1", "keys": ["enter"]}),
            ("pane.send_text", {"pane_id": "w1:p1", "text": "\x1b[5~"}),
        ])


if __name__ == "__main__":
    unittest.main()
