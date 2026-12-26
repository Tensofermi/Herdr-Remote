"""Versioned provider layout checks using sanitized and synthetic records."""
from contextlib import closing
import json
import os
from pathlib import Path
from runpy import run_path
import shutil
import sqlite3
import tempfile
import unittest
from unittest import mock

load = run_path(str(Path(__file__).with_name("remote_loader.py")))["load"]
FIXTURES = Path(__file__).parent / "fixtures/providers"
SID = "12345678-9abc-4def-8123-456789abcdef"


class ProviderTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.home = Path(temp.name).resolve()
        env = mock.patch.dict(os.environ, {"HOME": str(self.home)})
        env.start()
        self.addCleanup(env.stop)
        self.identity = load("herdr_identity")
        self.history = load("herdr_history")
        self.catalog = load("herdr_catalog")
        self.catalog.identity = self.history.identity = vars(self.identity)
        self.catalog._info = lambda *_: {"panes": []}

    def check_schema(self, db, schema):
        for table, names in schema.items():
            present = {row[1] for row in db.execute(f"PRAGMA table_info({table})")}
            self.assertTrue(present, table)
            self.assertLessEqual(set(names.split()), present, table)

    def test_codex_0_179_layout_and_message_projection(self):
        sample = FIXTURES / "codex-0.179.0"
        schema = self.identity.Codex
        base = self.home / schema.ROOT
        base.mkdir()
        with closing(sqlite3.connect(base / schema.STATE)) as db:
            db.executescript((sample / "state_5.sql").read_text())
            self.check_schema(db, schema.STATE_SCHEMA)
            for sql in (schema.CATALOG, schema.IDENTITY):
                db.execute(sql, ("fixture",)).fetchall()
        with closing(sqlite3.connect(base / schema.HISTORY)) as db:
            db.executescript((sample / "thread_history_1.sql").read_text())
            self.check_schema(db, schema.HISTORY_SCHEMA)
            data = (sample / "message.json").read_text()
            db.execute("INSERT INTO thread_items (thread_id,item_type,item_json,rollout_ordinal) "
                       "VALUES (?,?,?,1)", (SID, "userMessage", data))
            db.commit()
            self.assertEqual(db.execute(schema.VISIBLE, (SID,)).fetchone()[0], data)
        messages = self.history.codex_history(SID, 10, {}, "latest", None)
        self.assertEqual([(m["role"], m["text"]) for m in messages], [("user", "hello fixture")])

    def test_codex_state5_history1(self):
        folder = FIXTURES / "codex-state5-history1"
        codex = self.identity.Codex
        with closing(sqlite3.connect(":memory:")) as db:
            db.executescript((folder / "state_5.sql").read_text())
            db.executescript((folder / "thread_history_1.sql").read_text())
            self.check_schema(db, codex.STATE_SCHEMA)
            self.check_schema(db, codex.HISTORY_SCHEMA)
        # Never infer the schema from the newest file or treat the process
        # as an unbound, brand-new session when only another version exists.
        root = self.home / ".codex"
        root.mkdir()
        (root / "state_999.sqlite").touch()
        with self.assertRaises(sqlite3.DatabaseError):
            self.identity.codex_id({}, {}, "1", set())

    def test_claude_2_1_353_registration_and_message_projection(self):
        sample = FIXTURES / "claude-2.1.353"
        sessions = self.home / ".claude/sessions"
        project = self.home / ".claude/projects/-sandbox-Claude"
        sessions.mkdir(parents=True)
        project.mkdir(parents=True)
        shutil.copyfile(sample / "session.json", sessions / "42.json")
        transcript = project / (SID + ".jsonl")
        shutil.copyfile(sample / "transcript.jsonl", transcript)
        registration = json.loads((sessions / "42.json").read_text())
        self.assertEqual(registration["version"], "2.1.353")
        self.assertEqual(registration["procStart"], "9876543")
        for line in transcript.read_text().splitlines():
            self.assertEqual(json.loads(line)["version"], registration["version"])
        cwd = "/sandbox/Claude"
        self.assertEqual(self.identity.claude_id(42, cwd, "9876543"), SID)
        with self.assertRaises(ValueError):
            self.identity.claude_id(42, cwd, "9876544")
        rows = self.history.claude_history(SID, cwd, 20, {}, "latest", None)
        self.assertEqual([(r["role"], r["text"]) for r in rows],
                         [("user", "Fixture question"), ("assistant", "Fixture reply")])

    def test_claude_registration_v1(self):
        folder = FIXTURES / "claude-registration-v1"
        sessions = self.home / ".claude/sessions"
        sessions.mkdir(parents=True)
        record = sessions / "42.json"
        shutil.copyfile(folder / "session.json", record)
        self.assertEqual(self.identity.claude_id(42, "/sandbox/Claude", "9876543"), SID)
        project = self.home / ".claude/projects/-sandbox-Claude"
        project.mkdir(parents=True)
        shutil.copyfile(folder / "transcript.jsonl", project / (SID + ".jsonl"))
        rows = self.history.claude_history(SID, "/sandbox/Claude", 20, {}, "latest", None)
        self.assertEqual([r["text"] for r in rows], ["查看样例", "已查看", "正在调用 Read"])
        incomplete = json.loads(record.read_text())
        del incomplete["procStart"]
        record.write_text(json.dumps(incomplete))
        with self.assertRaises(ValueError):
            self.identity.claude_id(42, "/sandbox/Claude", "9876543")

    def test_agy_trajectory_v1(self):
        folder = FIXTURES / "agy-trajectory-v1"
        cwd = self.home / "Gemini"
        cwd.mkdir()
        root = self.home / ".gemini/antigravity-cli"
        log = root / "brain" / SID / ".system_generated/logs/transcript_full.jsonl"
        log.parent.mkdir(parents=True)
        shutil.copyfile(folder / "transcript.jsonl", log)
        db_path = root / "conversations" / (SID + ".db")
        db_path.parent.mkdir()
        # Independent encoding of tags 1.1 and 7, with the temporary URI.
        def field(key, value):
            n, length = len(value), bytearray()
            while n >= 128:
                length.append(128 | (n & 127))
                n >>= 7
            return bytes([key]) + length + bytes([n]) + value

        url = cwd.as_uri().encode()
        with closing(sqlite3.connect(db_path)) as db:
            db.executescript((folder / "conversation.sql").read_text())
            self.check_schema(db, self.identity.Agy.CONVERSATION_SCHEMA)
            db.execute("INSERT INTO trajectory_metadata_blob VALUES (?)",
                       (field(10, field(10, url)) + field(58, url),))
            db.commit()
            [entry] = self.catalog.catalog("gm")
            self.assertEqual((entry["id"], entry["title"]), (SID, "查看样例"))
            rows = list(self.history.agy_records(log, SID, {}, "latest"))
            self.assertEqual([r["text"] for r in reversed(rows)], ["查看样例", "已查看", "调用 read_file"])
            db.execute("UPDATE trajectory_metadata_blob SET data=?", (field(10, field(10, url)),))
            db.commit()
            self.assertEqual(self.catalog.catalog("gm"), [])
