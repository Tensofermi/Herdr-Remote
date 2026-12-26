"""Offline checks for terminal previews and explicit confirmation controls."""
import contextlib
import importlib.util
import io
from pathlib import Path
import tempfile
import unittest
from unittest.mock import Mock


class PreviewTests(unittest.TestCase):
    def setUp(self):
        spec = importlib.util.spec_from_file_location(
            "herdr_action", Path(__file__).resolve().parents[1] / "remote/herdr_action.py")
        self.action = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(self.action)
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.action.DIRECTORY = Path(folder.name)
        self.pane = dict(pane_id="w1:p1", terminal_id="term_a", agent="codex",
                         agent_status="blocked", focused=False)
        self.binding = "b" * 64
        self.req = dict(pane="w1:p1", terminal="term_a", binding=self.binding, lines=40)
        self.resolve = Mock(return_value={"binding": self.binding})
        self.action.identity = {"resolve": self.resolve}
        self.action.call = self.rpc
        self.read = dict(pane_id="w1:p1", terminal_id="term_a", text="确认？")
        self.after_read = {}
        self.calls = []
        self.ack = {"type": "ok"}
        self.focused = True

    def rpc(self, method, **params):
        self.calls.append((method, params))
        if method == "pane.get":
            return {"pane": self.pane.copy()}
        if method == "pane.read":
            self.pane.update(self.after_read)
            return {"read": self.read.copy()}
        if method == "pane.process_info":
            return {"process_info": {"pane_id": self.pane["pane_id"]}}
        if method == "pane.focus":
            self.pane["focused"] = self.focused
            return {"type": "ok"}
        if method == "pane.send_input":
            return self.ack
        self.fail("unexpected call: " + method)

    def preview(self, binding=None, rejected=False):
        with contextlib.redirect_stdout(io.TextIOWrapper(io.BytesIO())) as stream:
            with self.assertRaises(SystemExit) if rejected else contextlib.nullcontext():
                self.action.perform(dict(self.req, binding=binding, action="read"))
            self.assertEqual(stream.buffer.getvalue(), b"" if rejected else "确认？".encode())

    def test_unbound_preview_only_reads_the_named_terminal(self):
        for agent in ("codex", "claude", "agy", None):
            self.pane["agent"] = agent
            self.calls.clear()
            self.preview()
            self.assertEqual([m for m, _ in self.calls], ["pane.get", "pane.read", "pane.get"])
            self.assertEqual(self.calls[1][1], dict(pane_id="w1:p1", lines=40,
                             source="recent_unwrapped", format="text", strip_ansi=True))
        self.resolve.assert_not_called()

    def test_unbound_preview_rejects_changes_before_exposing_text(self):
        for field, value in (("terminal_id", "term_other"), ("pane_id", "w1:p2"), ("agent", "agy"),
                             ("agent", None)):
            with self.subTest(field=field, value=value):
                original = self.pane.copy()
                self.after_read = {field: value}
                self.preview(rejected=True)
                self.pane = original
                self.after_read = {}
                read = self.read.copy()
                self.read[field] = value
                self.preview(rejected=True)
                self.read = read
        self.pane["terminal_id"] = "term_other"
        self.calls.clear()
        self.preview(rejected=True)
        self.assertEqual([m for m, _ in self.calls], ["pane.get"])

    def test_bound_read_cannot_fall_back_to_preview(self):
        self.resolve.side_effect = [None, {"binding": self.binding}, {"binding": "c" * 64}]
        self.preview(self.binding, rejected=True)
        self.preview(self.binding, rejected=True)
        self.preview("", rejected=True)
        self.assertEqual(sum(m == "pane.read" for m, _ in self.calls), 1)

    def test_unbound_requests_never_authorize_actions_or_checks(self):
        for agent in ("codex", None):
            self.pane["agent"] = agent
            for action in ("check", "focus", "prompt", "paste", "key"):
                with self.subTest(agent=agent, action=action), self.assertRaises(SystemExit):
                    self.action.perform(dict(self.req, binding=None, action=action, value="enter"))
        self.assertEqual(set(m for m, _ in self.calls), {"pane.get"})

    def test_blocked_agent_allows_checked_focus_and_explicit_keys_only(self):
        self.action.perform(dict(self.req, action="focus"))
        self.assertTrue(self.pane["focused"])
        self.assertEqual(self.resolve.call_count, 3)
        for key in ("enter", "pageup"):
            self.action.perform(dict(self.req, action="key", value=key))
        for action in ("prompt", "paste"):
            with self.assertRaises(SystemExit):
                self.action.perform(dict(self.req, action=action, value="ok"))
        self.assertEqual([c for c in self.calls if c[0] in ("pane.focus", "pane.send_input")], [
            ("pane.focus", {"pane_id": "w1:p1"}),
            ("pane.send_input", {"pane_id": "w1:p1", "text": "", "keys": ["enter"]}),
            ("pane.send_input", {"pane_id": "w1:p1", "text": "\x1b[5~", "keys": []}),
        ])

    def test_blocked_agent_switch_blocks_focus_and_input(self):
        for action in ("key", "focus"):
            self.resolve.side_effect = [{"binding": self.binding}, {"binding": "c" * 64}]
            with self.assertRaises(SystemExit):
                self.action.perform(dict(self.req, action=action, value="enter"))
        self.assertFalse(any(m in ("pane.focus", "pane.send_input") for m, _ in self.calls))

    def test_normal_input_cannot_turn_into_a_confirmation_mid_flight(self):
        def become_blocked(method, **params):
            if method == "agent.get":
                old = self.pane.copy()
                self.pane["agent_status"] = "blocked"
                return {"agent": old}
            return self.rpc(method, **params)

        self.action.call = become_blocked
        for action in ("prompt", "paste", "key", "focus"):
            self.pane["agent_status"] = "idle"
            with self.subTest(action=action), self.assertRaises(SystemExit):
                self.action.perform(dict(self.req, action=action, value="enter"))
        self.assertFalse(any(m in ("pane.focus", "pane.send_input") for m, _ in self.calls))

    def test_blocked_actions_reject_missing_confirmation_without_retry(self):
        self.focused = False
        self.ack = {}
        for action in ("focus", "key"):
            with self.assertRaises(SystemExit):
                self.action.perform(dict(self.req, action=action, value="enter"))
        self.assertEqual([m for m, _ in self.calls if m in ("pane.focus", "pane.send_input")],
                         ["pane.focus", "pane.send_input"])


if __name__ == "__main__":
    unittest.main()
