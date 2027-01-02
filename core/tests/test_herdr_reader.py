"""Exercise multiple RPCs with one bootstrapped reader, no disk or SSH."""
import io
import json
from pathlib import Path
from runpy import run_path
import socket
import time
import unittest
from unittest.mock import Mock, patch

reader = run_path(str(Path(__file__).parents[1] / "remote/herdr_reader.py"))
serve = reader["serve"]
device = "SHA256:" + "A" * 43
sources = {
    "identity": "bindings = []",
    "panes": """
def panes(device):
    identity['bindings'].append(device)
    return {'checks':len(identity['bindings'])}
""",
    "read": """
def read_text(req):
    return [req['action'], req['binding'], req['lines']]
""",
    "history": """
def query(args):
    if args[0] == 'stale':
        raise SystemExit('会话发生变化')
    if args[0] == 'error':
        raise ValueError('PRIVATE')
    return {'args':args}
""",
}


class ReaderTests(unittest.TestCase):
    def exchange(self, requests):
        lines = b"".join((json.dumps({"id":i, "op":op, "args":args}) + "\n").encode()
                         for i, (op, args) in enumerate(requests, 1))
        output = io.BytesIO()
        serve(sources, io.BytesIO(lines), output)
        return [(status, json.loads(data)) for status, data in
                (line.split(" ", 1) for line in output.getvalue().decode().splitlines())]

    def test_one_bootstrap_fresh_identity_each_time(self):
        with patch("builtins.compile", wraps=compile) as compiler:
            replies = self.exchange([("panes", [device]), ("history", ["中\n文", "outline"]),
                                     ("panes", [device])])
        self.assertEqual(compiler.call_count, 4)
        self.assertEqual(replies, [("+1", {"checks": 1}), ("+2", {"args": ["中\n文", "outline"]}),
                                   ("+3", {"checks": 1})])

    def test_message_times_are_local_to_one_reader(self):
        program = """
def panes(device):
    cache = identity['MESSAGE_TIMES']
    count = cache.get('test', 0) + 1
    cache['test'] = count
    return {'checks':count}
"""
        with patch.dict(sources, panes=program):
            for _ in range(2):
                self.assertEqual(self.exchange([("panes", [device])] * 2),
                                 [("+1", {"checks": 1}), ("+2", {"checks": 2})])

    def test_errors_are_isolated_and_never_execute_an_operation(self):
        replies = self.exchange([("launch", []), ("finish", []), ("panes", ["invalid"]),
                                 ("history", ["error"]), ("history", ["stale"]), ("panes", [device])])
        self.assertEqual([r[0] for r in replies], ["-1", "-2", "-3", "-4", "-5", "+6"])
        self.assertNotIn("PRIVATE", str(replies))
        self.assertEqual(replies[4][1]["code"], "history_changed")

    def test_live_output_can_only_read_and_preserves_binding(self):
        requests = [("read", ["w1:p1", "term_test", value, "40"]) for value in ("", "b" * 64)]
        self.assertEqual(self.exchange(requests), [
            ("+1", ["read", None, 40]), ("+2", ["read", "b" * 64, 40])])

    def test_incomplete_or_oversized_input_closes_reader(self):
        for line in [b"{}", b" " * 4096 + b"\n"]:
            output = io.BytesIO()
            serve(sources, io.BytesIO(line), output)
            self.assertEqual(output.getvalue(), b"")


class StatusTests(unittest.TestCase):
    def setUp(self):
        self.watch = reader["StatusWatch"]()
        self.watch.sock, self.writer = socket.socketpair()
        self.watch.sock.setblocking(False)
        self.watch.peer = (123, 42, 42)
        self.watch.checked = time.monotonic()
        self.watch.targets = {"w1:p1": None}
        self.scope = {"PEER": self.watch.peer, "SOCKET": "/unused"}
        self.addCleanup(self.writer.close)
        self.addCleanup(self.watch.close)

    def row(self, **changes):
        pane = dict(pane_id="w1:p1", agent="codex", agent_status="idle", binding="b",
                    processBinding="p", terminal_id="term_1")
        pane.update(changes)
        self.watch.update(self.scope, {"panes": [pane]}, self.watch.changes())
        return pane

    def send(self, *states, agent="codex"):
        for state in states:
            data = dict(pane_id="w1:p1", agent=agent, agent_status=state)
            self.writer.sendall((json.dumps(dict(event=self.watch.KIND, data=data)) + "\n").encode())

    def test_quiet_probe_does_not_run_any_adapter(self):
        self.assertIsNone(reader["dispatch"]({}, {"op": "probe", "args": [device]}, self.watch))
        self.writer.sendall(b'{"event":')
        self.assertEqual(self.watch.changes(), {})
        self.writer.sendall(b'"pane.agent_status_changed","data":'
                            b'{"pane_id":"w1:p1","agent":"agy","agent_status":"blocked"}}\n')
        self.assertEqual(self.watch.changes(), {"w1:p1": [("agy", "blocked")]})

    def test_short_turn_is_only_a_cue_for_the_same_verified_idle_process(self):
        for agent in ("codex", "claude", "agy"):
            self.row(agent=agent)
            self.send("working", "blocked", "working", "idle", agent=agent)
            self.assertTrue(self.row(agent=agent)["just_finished"])
            self.assertNotIn("just_finished", self.row(agent=agent))
            self.send("working", "idle", "working", agent=agent)
            self.assertNotIn("just_finished", self.row(agent=agent))
        for change in (dict(agent="agy"), dict(terminal_id="term_2"), dict(processBinding="q"),
                       dict(binding=None), dict(binding="new"), dict(agent_status="blocked")):
            self.row()
            self.send("working", "idle")
            latest = self.row(**change)
            self.assertNotIn("just_finished", latest)
            self.assertEqual(latest["agent_status"], change.get("agent_status", "idle"))

    def test_bad_stream_and_reader_pause_discard_events_and_force_a_snapshot(self):
        self.row()
        self.send("working", "idle")
        self.writer.sendall(b'invalid\n')
        self.assertIsNone(self.watch.changes())
        self.assertIsNone(self.watch.sock)
        self.watch.subscribe = Mock(side_effect=OSError())
        self.assertNotIn("just_finished", self.row(just_finished=True))
        self.assertIsNone(self.watch.sock)

    def test_long_pause_discards_backlog(self):
        self.row()
        self.send("working", "idle")
        self.watch.checked -= 10
        self.assertIsNone(self.watch.changes())
        self.assertIsNone(self.watch.sock)
