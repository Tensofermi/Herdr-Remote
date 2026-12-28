"""Synthetic responses and temporary CLI stand-ins only. Never run real providers."""
import json
import os
from pathlib import Path
from runpy import run_path
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

quota = run_path(str(Path(__file__).with_name("remote_loader.py")))["load"]("herdr_quota")


def agy(*groups):
    return {"status": "SUCCESS", "command": {"name": "usage", "data": {"groups": groups}}}


class QuotaTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.home = Path(directory.name)
        self.bin = self.home / ".local/bin"
        self.bin.mkdir(parents=True)
        env = patch.dict(os.environ, HOME=str(self.home), PATH=".:relative:", clear=True)
        env.start()
        self.addCleanup(env.stop)
        home = patch.object(quota, "HOME", self.home)
        home.start()
        self.addCleanup(home.stop)

    def test_private_proxy_port_is_loopback_only_and_respects_environment(self):
        port = self.home / ".local/state/herdr-remote/quota-proxy-port"
        port.parent.mkdir(mode=0o700, parents=True)
        port.write_text("8080\n")
        port.chmod(0o600)
        self.assertEqual(quota._quota_env()["HTTPS_PROXY"], "http://127.0.0.1:8080")
        with patch.dict(os.environ, HTTPS_PROXY="existing"):
            self.assertEqual(quota._quota_env()["HTTPS_PROXY"], "existing")
        port.chmod(0o644)
        self.assertNotIn("HTTPS_PROXY", quota._quota_env())
        port.chmod(0o600)
        for invalid in ("-1", "0", "65536", "8080\nextra", "http://example.com"):
            port.write_text(invalid)
            self.assertNotIn("HTTPS_PROXY", quota._quota_env())

    def install(self, name, program):
        path = self.bin / name
        path.write_text(f"#!{sys.executable} -I\nimport os, sys, json, time\n" + program)
        path.chmod(0o700)

    def test_requests_use_only_usage_commands_and_run_in_parallel(self):
        # The barrier cannot complete if any two CLIs are serialized.
        barrier = """
assert all(os.path.isabs(d) for d in os.environ['PATH'].split(':'))
assert os.environ['HTTPS_PROXY'] == 'synthetic'
assert not os.listdir('.')
os.mkdir(os.path.join(os.environ['HOME'], os.path.basename(sys.argv[0])))
while not all(os.path.isdir(os.path.join(os.environ['HOME'], n)) for n in ('agy','claude','codex')):
    time.sleep(.01)
"""
        self.install("codex", barrier + """
assert sys.argv[1:] == ['app-server', '--listen', 'stdio://']
assert json.loads(input())['method'] == 'initialize'
print(json.dumps({'id':1,'result':{}}), flush=True)
assert json.loads(input()) == {'method':'initialized'}
assert json.loads(input()) == {'method':'account/rateLimits/read','id':2}
print(json.dumps({'id':17,'error':'ignore'}))
print(json.dumps({'id':2,'result':{'rateLimitsByLimitId':{
    'codex':{'limitName':'SECRET','primary':{'usedPercent':10,'windowDurationMins':10080,'resetsAt':2000000000}},
    'SECRET':{'primary':{'usedPercent':100,'windowDurationMins':300}}}}}), flush=True)
assert not sys.stdin.read()
""")
        data = agy({"name": "Claude and GPT models", "buckets": [
            {"window": "weekly", "remaining_fraction": 0},
            {"window": "5h", "remaining_fraction": .257, "reset_time": "2033-05-18T05:33:20+02:00"}]},
                   {"name": "Gemini Models", "buckets": [{"window": "5h", "remaining_fraction": 1}]})
        self.install("agy", barrier + """
assert sys.argv[1:] == ['usage','--json'] and not sys.stdin.read()
""" + f"print({json.dumps(data)!r})")
        self.install("claude", barrier + """
assert sys.argv[1:] == ['--safe-mode','--strict-mcp-config','--no-session-persistence','--tools','',
    '--input-format','stream-json','--output-format','stream-json','--verbose','-p']
assert json.load(sys.stdin) == {'type':'control_request','request_id':'quota',
    'request':{'subtype':'get_usage','skip_behaviors':True}}
print(json.dumps({'type':'system','message':'SECRET'}))
print(json.dumps({'type':'control_response','response':{'request_id':'quota','subtype':'success',
    'response':{'rate_limits':{'limits':[{'kind':'session','group':'session','percent':4,'percent_precise':3.5},
                                         {'kind':'weekly_all','group':'weekly','percent':100}]}}}}))
""")
        with patch.dict(os.environ, QUOTA_PROXY="synthetic"), patch.object(quota, "_QUOTA_TIMEOUT", 4):
            result = quota.query_all()
        self.assertNotIn("SECRET", json.dumps(result))
        self.assertEqual([v["error"] for v in result.values()], [None] * 3)
        self.assertEqual(result["codex"]["rows"], [
            dict(group="codex", windowMinutes=10080, remaining=90.0, resetsAt=2000000000)])
        self.assertEqual(result["agy"]["rows"], [
            dict(group="agy_shared", windowMinutes=300, remaining=25.7, resetsAt=2000000000),
            dict(group="gemini", windowMinutes=300, remaining=100.0, resetsAt=None),
            dict(group="agy_shared", windowMinutes=10080, remaining=0.0, resetsAt=None)])
        self.assertEqual(result["claude"]["rows"], [
            dict(group="claude", windowMinutes=300, remaining=96.5, resetsAt=None),
            dict(group="claude", windowMinutes=10080, remaining=0.0, resetsAt=None)])

    def test_existing_proxy_and_missing_clients(self):
        self.assertNotIn("HTTPS_PROXY", quota._quota_env())
        with patch.dict(os.environ, QUOTA_PROXY="secondary", https_proxy="existing"):
            env = quota._quota_env()
            self.assertEqual(env["https_proxy"], "existing")
            self.assertNotIn("HTTPS_PROXY", env)
        self.assertEqual(quota.query_all(), {k: {"error": "missing", "rows": []}
                                             for k in ("codex", "agy", "claude")})

    def test_codex_legacy_limits_and_unsupported_buckets(self):
        w = {"usedPercent": 15, "windowDurationMins": 300, "resetsAt": "no timezone"}
        data = {"rateLimits": {"primary": w, "secondary": None}}
        self.assertEqual(quota._quota_rows("codex", data), [
            dict(group="codex", windowMinutes=300, remaining=85, resetsAt=None)])
        data["rateLimitsByLimitId"] = {"other": {"secondary": w}}
        with self.assertRaises(quota._QuotaError):
            quota._quota_rows("codex", data)

    def test_unknown_or_invalid_data_is_never_full_allowance(self):
        buckets = [{"window": "5h", "remaining_fraction": n} for n in
                   (None, "0", True, -1, 1.5, float("nan"), float("inf"))]
        buckets += [{"window": "other", "remaining_fraction": 1}, {"window": "weekly"}]
        data = agy({"name": "UNKNOWN", "buckets": [{"window": "5h", "remaining_fraction": 1}]},
                   {"name": "Gemini Models", "buckets": buckets})
        with self.assertRaises(quota._QuotaError):
            quota._quota_rows("agy", data)
        buckets.extend([{"window": "5h", "remaining_fraction": v} for v in (0.1, 0.7)])
        with self.assertRaises(quota._QuotaError):
            quota._quota_rows("agy", data)

    def test_named_claude_windows_stay_separate(self):
        limits = {"five_hour": {"utilization": 100, "utilization_precise": 99.9},
                  "seven_day": {"utilization": 0}, "seven_day_opus": {"utilization": 77},
                  "seven_day_sonnet": {"utilization": 50, "utilization_precise": 49.5},
                  "seven_day_oauth_apps": {"utilization": 9}, "seven_day_SECRET": {"utilization": 80},
                  "limits": [{"kind": "session", "group": "session", "percent": 10}]}
        rows = quota._quota_rows("claude", {"rate_limits": limits})
        self.assertEqual([(r["group"], r["remaining"]) for r in rows],
                         [("claude", 0), ("claude", 100), ("opus", 23), ("sonnet", 50.5), ("oauth", 91)])
        scoped = dict(kind="weekly_all", group="weekly", percent=5, scope={"model": {"display_name": "Opus"}})
        with self.assertRaises(quota._QuotaError):
            quota._quota_rows("claude", {"rate_limits": {"limits": [scoped]}})

    def test_errors_are_independent_and_redacted(self):
        self.install("agy", "sys.exit('SECRET please sign in')")
        self.install("claude", "sys.stdin.read(); print('SECRET' * 50000)")
        self.install("codex", "input(); print(json.dumps({'id':1, 'error':'SECRET'}))")
        with patch.object(quota, "_QUOTA_BYTES", 8192):
            result = quota.query_all()
        self.assertEqual(result, {
            "codex": {"error": "unavailable", "rows": []},
            "claude": {"error": "unsupported", "rows": []},
            "agy": {"error": "login", "rows": []},
        })

    def test_timeout_kills_helper_holding_pipe_after_leader_exits(self):
        self.install("agy", """
if not os.fork():
    open(os.path.join(os.environ["HOME"], "started"), "w").close()
    time.sleep(1)
    open(os.path.join(os.environ["HOME"], "escaped"), "w").close()
""")
        with patch.object(quota, "_QUOTA_TIMEOUT", 0.5):
            self.assertEqual(quota._quota_check("agy"), {"error": "timeout", "rows": []})
        self.assertTrue((self.home / "started").exists())
        time.sleep(0.7)
        self.assertFalse((self.home / "escaped").exists())
