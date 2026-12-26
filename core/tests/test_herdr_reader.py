"""Exercise multiple RPCs with one bootstrapped reader, no disk or SSH."""
import io
import json
from pathlib import Path
from runpy import run_path
import unittest
from unittest.mock import patch

serve = run_path(str(Path(__file__).parents[1] / "remote/herdr_reader.py"))["serve"]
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
