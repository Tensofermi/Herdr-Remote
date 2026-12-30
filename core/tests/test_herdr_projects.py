"""Two isolated clients sharing only a synthetic, temporary Linux home."""
from concurrent.futures import ThreadPoolExecutor
import hashlib
import os
from pathlib import Path
from runpy import run_path
import stat
import tempfile
import threading
import unittest
from unittest import mock


load = run_path(str(Path(__file__).with_name("remote_loader.py")))["load"]
A, B = "a" * 32, "b" * 32
MEMBERS = ['["w2:pB","term_100"]', "s:codex:00000000-aaaa-bbbb-cccc-000000000000"]
GROUP = dict(id=A, name="研究", members=MEMBERS)
SECOND = dict(id=B, name="Inbox", members=[])
READ = dict(op="read")
SAVE = dict(op="save", revision=0, groups=[GROUP])
TRACK = dict(op="track", id=A)


class ProjectTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.home = Path(temp.name)
        self.folder = self.home / ".local/state/herdr-remote"
        self.index = self.folder / "projects-v1.json"
        self.path = self.folder / (A + ".track")
        self.other = self.folder / (B + ".track")
        self.client, self.peer = load("herdr_projects"), load("herdr_projects")
        self.client.HOME = self.peer.HOME = self.home
        self.run_op = self.client.projects
        self.errors = self.client.ALIAS_ERRORS

    def test_layout_and_document_have_independent_revisions(self):
        self.assertEqual(self.run_op(READ), dict(revision=0, groups=[], conflict=False))
        self.assertFalse(self.folder.exists())
        layout = self.run_op(SAVE)
        self.assertEqual(layout, dict(revision=1, groups=[GROUP], conflict=False))
        self.assertEqual(self.peer.projects(READ), layout)
        self.assertEqual(stat.S_IMODE(self.folder.stat().st_mode), 0o700)
        for path in (self.index, self.path, self.folder / ".projects.lock"):
            self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)
        raw = "# 研究\n".encode()
        self.assertEqual(self.path.read_bytes(), raw)
        state = self.peer.projects(TRACK)
        self.assertEqual(state, dict(revision=hashlib.sha256(raw).hexdigest(), text=raw.decode(), conflict=False))
        updated = [SECOND, dict(GROUP, name="更名")]
        self.assertEqual(self.run_op(dict(SAVE, revision=1, groups=updated))["revision"], 2)
        self.assertEqual(self.other.read_bytes(), b"# Inbox\n")
        self.assertEqual(self.peer.projects(TRACK), state)
        edit = dict(op="saveTrack", id=A, revision=state["revision"], text="一\r\n二\n")
        result = self.peer.projects(edit)
        self.assertEqual(self.path.read_bytes(), edit["text"].encode())
        self.assertEqual(self.run_op(TRACK), result)
        self.assertEqual(self.run_op(READ), dict(revision=2, groups=updated, conflict=False))

    def test_retired_id_cannot_read_edit_or_adopt_old_file(self):
        self.run_op(SAVE)
        rev = self.run_op(TRACK)["revision"]
        self.run_op(dict(SAVE, revision=1, groups=[]))
        self.assertEqual(self.run_op(SAVE), dict(revision=2, groups=[], conflict=True))
        for req in [TRACK, dict(op="saveTrack", id=A, revision=rev, text=""),
                    dict(SAVE, revision=2)]:
            with self.assertRaises(self.errors):
                self.peer.projects(req)
        self.assertEqual(self.path.read_bytes(), "# 研究\n".encode())
        self.path.unlink()
        with self.assertRaises(self.errors):
            self.run_op(dict(SAVE, revision=2))

    def race(self, first, second):
        barrier = threading.Barrier(2, timeout=5)

        def submit(client, request):
            barrier.wait()
            return client.projects(request)

        with ThreadPoolExecutor(2) as pool:
            replies = list(pool.map(submit, [self.client, self.peer], [first, second]))
        saved, conflict = sorted(replies, key=lambda r: r["conflict"])
        self.assertFalse(saved["conflict"])
        self.assertEqual(conflict, dict(saved, conflict=True))
        return saved

    def test_two_clients_racing_on_both_revisions(self):
        saved = self.race(SAVE, dict(SAVE, groups=[SECOND]))
        self.assertEqual(self.run_op(READ), saved)
        self.assertEqual(len(list(self.folder.glob("*.track"))), 1)
        key = saved["groups"][0]["id"]
        read = dict(TRACK, id=key)
        edit = dict(op="saveTrack", id=key, revision=self.run_op(read)["revision"], text="甲")
        result = self.race(edit, dict(edit, text="乙"))
        self.assertEqual(self.peer.projects(read), result)
        self.assertEqual(self.run_op(READ), saved)

    def test_agent_edits_before_and_during_save(self):
        self.run_op(SAVE)
        edit = dict(op="saveTrack", id=A, revision=self.run_op(TRACK)["revision"], text="草稿")
        self.path.write_bytes("已修改\r\n".encode())
        self.assertEqual(self.run_op(edit), dict(self.run_op(TRACK), conflict=True))
        edit["revision"] = self.run_op(TRACK)["revision"]
        original = self.client.write_new

        def external_change(*args):
            result = original(*args)
            self.path.write_bytes(b"agent saved")
            return result

        with mock.patch.object(self.client, "write_new", external_change):
            self.assertEqual(self.run_op(edit), dict(self.run_op(TRACK), conflict=True))
        self.assertEqual(self.path.read_bytes(), b"agent saved")
        self.assertFalse(list(self.folder.glob(".project-*")))

    def test_invalid_data_never_changes_valid_metadata(self):
        self.run_op(SAVE)
        old = self.index.read_bytes()
        bad = [dict(GROUP, id="../projects"), dict(GROUP, id=A.upper()),
               dict(GROUP, members=[MEMBERS[0].replace(",", ", ")]), dict(GROUP, members=["s:unknown:uuid"]),
               dict(GROUP, name="未分组"), dict(GROUP, name=" x"), dict(GROUP, name="x\u202e"),
               dict(GROUP, name="界"*49), dict(GROUP, collapsed=True), dict(GROUP, members=MEMBERS*2)]
        invalid = [[row] for row in bad] + [[GROUP, dict(SECOND, members=MEMBERS)],
                   [GROUP, dict(SECOND, id=A)], [dict(GROUP, name="inbox"), SECOND]]
        for req in [dict(SAVE, revision=True), dict(TRACK, id="../projects"), dict(READ, path="x"),
                    *(dict(SAVE, revision=1, groups=groups) for groups in invalid)]:
            with self.subTest(req=req), self.assertRaises(self.errors):
                self.run_op(req)
        self.assertEqual(self.index.read_bytes(), old)
        for raw in (b"{", b'{"revision":3,"revision":1,"groups":[],"retired":[]}',
                    b" " * (self.client.INDEX_LIMIT + 1)):
            self.index.write_bytes(raw)
            for req in (READ, SAVE, TRACK):
                with self.assertRaises(self.errors):
                    self.run_op(req)
            self.assertEqual(self.index.read_bytes(), raw)

    def test_utf8_byte_budget_and_damaged_files(self):
        self.run_op(SAVE)
        req = dict(op="saveTrack", id=A, revision=self.run_op(TRACK)["revision"], text="🌱" * 32768)
        with self.assertRaises(self.errors):
            self.run_op(dict(req, text=req["text"] + "x"))
        self.assertEqual(self.run_op(req)["text"], req["text"])
        self.assertEqual(self.path.stat().st_size, 128 * 1024)
        for raw in (b"\xff", b"x" * (128 * 1024 + 1)):
            self.path.write_bytes(raw)
            with self.assertRaises(self.errors):
                self.run_op(TRACK)

    def test_existing_file_and_failed_publish_do_not_clobber_or_leak(self):
        self.folder.mkdir(parents=True, mode=0o700)
        self.other.write_bytes(b"keep")
        self.other.chmod(0o600)
        with self.assertRaises(self.errors):
            self.run_op(dict(SAVE, groups=[GROUP, SECOND]))
        with mock.patch.object(os, "replace", side_effect=OSError()), self.assertRaises(self.errors):
            self.run_op(SAVE)
        self.assertFalse(self.path.exists())
        self.assertEqual(self.other.read_bytes(), b"keep")
        self.assertEqual(self.run_op(READ)["revision"], 0)
        self.assertFalse(list(self.folder.glob(".project-*")))

    def test_unsafe_directory_index_lock_or_track_is_rejected(self):
        victim = self.home / "unrelated"
        victim.write_bytes(b"keep")
        victim.chmod(0o600)
        (self.home / ".local").symlink_to(self.home)
        with self.assertRaises(self.errors):
            self.run_op(SAVE)
        (self.home / ".local").unlink()
        self.run_op(SAVE)
        self.folder.chmod(0o755)
        with self.assertRaises(self.errors):
            self.run_op(READ)
        self.folder.chmod(0o700)
        for path in (self.path, self.index, self.folder / ".projects.lock"):
            content = path.read_bytes()
            path.chmod(0o644)
            with self.assertRaises(self.errors):
                self.run_op(TRACK)
            path.unlink()
            path.symlink_to(victim)
            with self.assertRaises(self.errors):
                self.run_op(TRACK)
            path.unlink()
            os.link(victim, path)
            with self.assertRaises(self.errors):
                self.run_op(TRACK)
            path.unlink()
            path.write_bytes(content)
            path.chmod(0o600)
        self.assertEqual(victim.read_bytes(), b"keep")
