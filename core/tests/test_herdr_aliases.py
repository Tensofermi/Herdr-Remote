"""Exercise the bundled helpers against isolated accounts without a Herdr socket."""
import base64
from concurrent.futures import ThreadPoolExecutor
from contextlib import redirect_stdout
import io
import json
import os
from pathlib import Path
from runpy import run_path
import stat
import tempfile
import unittest
from unittest import mock


load = run_path(str(Path(__file__).with_name("remote_loader.py")))["load"]
SID = "01234567-1234-4567-89ab-0123456789ab"
OTHER = "f" + SID[1:]


class NameTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)
        self.path = self.home / ".local/state/herdr-remote/session-aliases.json"
        self.pane = dict(pane_id="w1:p1", terminal_id="term1", tab_id="w1:t1", agent="codex",
                         sharedName="forged", nameRevision=88, sessionId=OTHER)
        self.current = dict(binding="a"*64, processBinding="c"*64, sid=SID)
        self.phone = self.client(self.home)
        self.desktop = self.client(self.home)

    def client(self, home):
        with mock.patch.dict(os.environ, HOME=str(home)):
            m = load("herdr_manage")
            m.identity = vars(load("herdr_identity"))
        m.snapshot = lambda: {"panes": [self.pane.copy()], "tabs": []}
        m.checked_info = lambda pane: {}
        m.identity["resolve"] = lambda *a, **kw: self.current
        return m

    def rpc(self, client, op, **kw):
        device = "SHA256:" + ("a" if client is self.phone else "b")*43
        req = self.request(**kw)
        req.update(op=op, device=device)
        catalog = f"""def catalog_reply(kind):
    return dict(sessions=[dict(id='{SID}', title='original'), dict(id='{OTHER}', title='original')])"""
        out = io.StringIO()
        with redirect_stdout(out):
            client.run(base64.b64encode(json.dumps(req).encode()), base64.b64encode(catalog.encode()), "")
        return json.loads(out.getvalue())

    def request(self, **kw):
        return dict(dict(pane=self.pane["pane_id"], terminal=self.pane["terminal_id"], binding="a"*64,
                         kind="cx", session=SID, name="我的会话", revision=0), **kw)

    def row(self, client=None):
        return self.rpc(client or self.desktop, "panes")["result"]["panes"][0]

    def test_shared_between_devices_and_history_not_terminals_providers_or_accounts(self):
        self.assertEqual(self.row()["nameRevision"], 0)
        self.assertFalse(self.path.parent.exists())
        for kind, agent in (("cx", "codex"), ("cc", "claude"), ("gm", "agy")):
            self.pane["agent"] = agent
            self.assertEqual(self.row()["sharedName"], "")
            self.assertFalse(self.rpc(self.phone, "rename", kind=kind, name=agent)["conflict"])
            self.pane.update(pane_id=self.pane["pane_id"] + "x", terminal_id=self.pane["terminal_id"] + "y")
            self.assertEqual(self.row()["sharedName"], agent)
            history = self.rpc(self.desktop, "catalog", kind=kind)["sessions"]
            self.assertEqual([r["sharedName"] for r in history], [agent, ""])
            self.assertEqual(history[0]["title"], "original")
            self.current["sid"] = OTHER
            self.assertEqual(self.row()["sharedName"], "")
            self.current["sid"] = SID
        self.assertEqual(self.row(self.client(self.home / "other"))["sharedName"], "")
        self.assertEqual(stat.S_IMODE(self.path.parent.stat().st_mode), 0o700)
        self.assertEqual(stat.S_IMODE(self.path.stat().st_mode), 0o600)

    def test_two_writers_and_stale_edits_after_clear(self):
        with ThreadPoolExecutor(max_workers=2) as pool:
            jobs = [pool.submit(c.rename, self.request(name=name))
                    for c, name in ((self.phone, "A"), (self.desktop, "B"))]
            results = [job.result() for job in jobs]
        self.assertEqual(sum(r["conflict"] for r in results), 1)
        self.assertEqual({r["sharedName"] for r in results}, {self.row()["sharedName"]})
        self.assertEqual(self.rpc(self.desktop, "rename", name="", revision=1),
                         dict(sharedName="", nameRevision=2, conflict=False))
        self.assertEqual(self.rpc(self.phone, "rename"), dict(sharedName="", nameRevision=2, conflict=True))
        self.assertEqual(self.row()["sharedName"], "")

    def test_invalid_or_changed_identity_never_writes(self):
        for params in (dict(kind="gm"), dict(terminal="other"), dict(pane="other"), dict(session=OTHER),
                       dict(binding="d"*64), dict(revision=True), dict(revision=-1)):
            with self.assertRaises(self.phone.Refused):
                self.phone.rename(self.request(**params))
        self.assertFalse(self.path.parent.exists())
        self.phone.identity["resolve"] = mock.Mock(side_effect=[self.current, dict(self.current, sid=OTHER)])
        with self.assertRaisesRegex(self.phone.Refused, "name_changed"):
            self.phone.rename(self.request())
        self.assertFalse(self.path.exists())
        self.current = None
        self.assertNotIn("nameRevision", self.row())
        self.assertNotIn("sharedName", self.row())

    def test_alias_validation_and_redaction(self):
        for name in (" name", "x\nz", "ab\u202ec", "a\u200fb", "\udfff", "😀"*65):
            with self.assertRaises(SystemExit) as caught:
                self.rpc(self.phone, "rename", name=name)
            self.assertEqual(json.loads(caught.exception.code)["code"], "name_invalid")
        self.rpc(self.phone, "rename", name="😀"*64)
        self.assertEqual(self.row()["sharedName"], "😀"*64)

    def test_corrupt_or_insecure_store_does_not_break_lists_or_allow_overwrite(self):
        self.rpc(self.phone, "rename")
        original = self.path.read_bytes()
        for data, mode in ((b"broken", 0o600), (original, 0o644),
                           (b'{"version":1,"entries":{},"entries":{}}', 0o600),
                           (original.replace(b'"version":1', b'"version":2'), 0o600)):
            self.path.write_bytes(data)
            self.path.chmod(mode)
            row = self.row()
            self.assertNotIn("sharedName", row)
            self.assertNotIn("nameRevision", row)
            self.assertEqual(row["binding"], self.current["binding"])
            self.assertEqual(self.rpc(self.desktop, "catalog")["sessions"][0]["title"], "original")
            with self.assertRaisesRegex(self.phone.Refused, "name_unavailable"):
                self.phone.rename(self.request(revision=1))
            self.assertEqual(self.path.read_bytes(), data)

    def test_symlinked_parent_data_and_lock_are_refused(self):
        outside = self.home / "outside"
        outside.mkdir()
        base = self.home / ".local"
        base.symlink_to(outside)
        with self.assertRaisesRegex(self.phone.Refused, "name_unavailable"):
            self.phone.rename(self.request())
        self.assertFalse(list(outside.iterdir()))
        base.unlink()
        self.path.parent.mkdir(parents=True, mode=0o700)
        private = outside / "private"
        private.write_bytes(b"private")
        for target in (self.path.with_name(".names.lock"), self.path):
            target.symlink_to(private)
            with self.assertRaisesRegex(self.phone.Refused, "name_unavailable"):
                self.phone.rename(self.request())
            self.assertTrue(target.is_symlink())
            self.assertEqual(private.read_bytes(), b"private")
            target.unlink()

    def test_failed_atomic_replace_preserves_prior_file(self):
        self.phone.rename(self.request())
        files = list(self.path.parent.iterdir())
        with mock.patch.object(os, "replace", side_effect=OSError("sensitive path")):
            with self.assertRaisesRegex(SystemExit, "name_unavailable") as error:
                self.rpc(self.desktop, "rename", name="deleted", revision=1)
        self.assertNotIn("sensitive", str(error.exception))
        self.assertCountEqual(files, list(self.path.parent.iterdir()))
        self.assertEqual(self.row()["sharedName"], "我的会话")
