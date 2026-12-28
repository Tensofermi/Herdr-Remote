"""Synthetic per-account snapshots, no real providers or account data."""
from concurrent.futures import ThreadPoolExecutor
from contextlib import redirect_stdout
import fcntl
import io
import json
import os
from pathlib import Path
from runpy import run_path
import stat
import tempfile
import threading
import unittest
from unittest import mock


load = run_path(str(Path(__file__).with_name("remote_loader.py")))["load"]
COLD = {"checkedAt": None, "providers": []}
NOW = 1800000000


def samples(remaining=82.5):
    return {kind: dict(error=None, rows=[dict(group=group, remaining=remaining,
                                             windowMinutes=300, resetsAt=NOW + 600)])
            for kind, group in (("codex", "codex"), ("agy", "gemini"), ("claude", "sonnet"))}


class QuotaTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)
        self.path = self.home / ".local/state/herdr-remote/quota-v1.json"
        self.query = mock.Mock(return_value=samples())
        self.client = self.device()

    def device(self):
        with mock.patch.dict(os.environ, HOME=str(self.home)):
            client = load("herdr_quota")
        client.query_all = self.query
        client.time = mock.Mock(wraps=client.time)
        client.time.time.return_value = NOW
        return client

    def test_read_only_cold_shared_auto_ttl_forced_refresh_and_rollback(self):
        out = io.StringIO()
        with redirect_stdout(out):
            self.client.run_quota("cache")
        self.assertEqual(len(out.getvalue().splitlines()), 1)
        self.assertEqual(json.loads(out.getvalue()), COLD)
        self.assertFalse(list(self.home.iterdir()))
        self.query.assert_not_called()
        first = self.client.quota("auto")
        self.assertEqual(stat.S_IMODE(self.path.parent.stat().st_mode), 0o700)
        self.assertEqual(stat.S_IMODE(self.path.stat().st_mode), 0o600)
        self.assertEqual(json.loads(self.path.read_bytes()), first)
        other = self.device()
        other.time.time.return_value = NOW + 599
        self.assertEqual(other.quota("auto"), first)
        other.time.time.return_value = NOW + 600
        self.assertEqual(other.quota("cache"), first)
        self.query.assert_called_once_with()
        self.assertEqual(other.quota("auto")["checkedAt"], NOW + 600)
        self.query.return_value = samples(0)
        self.assertEqual(other.quota("refresh")["providers"][0]["rows"][0]["remaining"], 0)
        self.assertEqual(self.client.quota("cache"), COLD)
        self.assertEqual(self.client.quota("auto")["checkedAt"], NOW)
        self.assertEqual(self.query.call_count, 4)

    def test_each_provider_keeps_its_last_success_after_failure(self):
        first = self.client.quota("auto")
        self.client.time.time.return_value = NOW + 600
        self.query.return_value = samples(1)
        self.query.return_value["agy"] = {"error": "login", "rows": []}
        refreshed = self.client.quota("auto")
        self.assertEqual(refreshed["checkedAt"], NOW + 600)
        codex, agy, claude = refreshed["providers"]
        self.assertEqual(agy, dict(first["providers"][1], error="login"))
        self.assertEqual(codex["updatedAt"], NOW + 600)
        self.assertEqual(claude["rows"][0]["remaining"], 1)
        self.assertEqual(self.client.quota("auto"), refreshed)
        self.assertEqual(self.query.call_count, 2)
        self.query.side_effect = RuntimeError("SECRET")
        failed = self.client.quota("refresh")
        self.assertEqual(failed["providers"], [dict(item, error="unavailable") for item in refreshed["providers"]])
        self.assertNotIn(b"SECRET", self.path.read_bytes())

    def test_bad_provider_data_cannot_reach_cache_or_output(self):
        for change in (dict(group="SECRET"), dict(group="gemini"), dict(extra="SECRET"),
                       dict(remaining=float("nan")), dict(remaining=-1), dict(remaining=True),
                       dict(remaining=101), dict(windowMinutes=0), dict(resetsAt=-1)):
            reply = samples()
            reply["codex"]["rows"][0].update(change)
            reply["agy"]["error"] = "SECRET"
            reply["claude"]["rows"] *= 2
            self.query.return_value = reply
            response = self.client.quota("refresh")
            for item in response["providers"]:
                self.assertEqual(item, dict(id=item["id"], updatedAt=None, rows=[], error="unsupported"))
            self.assertNotIn(b"SECRET", self.path.read_bytes())

    def test_invalid_cache_never_reaches_client_and_can_be_replaced(self):
        self.client.quota("auto")
        original = self.path.read_bytes()
        for raw in (b"bad", b" " * self.client.QUOTA_LIMIT + original,
                    original.replace(b'"checkedAt":', b'"checkedAt":1,"checkedAt":'),
                    original.replace(b'"id":', b'"private":"SECRET","id":'),
                    original.replace(b'"error":null', b'"error":"SECRET"'),
                    original.replace(b'"group":"codex"', b'"group":"SECRET"'),
                    original.replace(b'"remaining":82.5', b'"remaining":true')):
            self.path.write_bytes(raw)
            self.assertEqual(self.client.quota("cache"), COLD)
            self.assertEqual(self.path.read_bytes(), raw)
            self.client.quota("auto")
            self.assertEqual(self.path.read_bytes(), original)

    def test_concurrent_refresh_joins_and_cache_read_does_not_wait(self):
        first = self.client.quota("auto")
        desktop = self.device()
        started, joined = threading.Event(), threading.Event()

        def refresh():
            started.set()
            joined.wait(2)
            return samples(42)

        self.query.side_effect = refresh
        def wait_for_leader(seconds):
            joined.set()
            self.client.time.sleep(seconds)

        desktop.time.sleep.side_effect = wait_for_leader
        with ThreadPoolExecutor(max_workers=2) as pool:
            leader = pool.submit(self.client.quota, "refresh")
            self.assertTrue(started.wait(2))
            self.assertEqual(self.client.quota("cache"), first)
            other = pool.submit(desktop.quota, "refresh")
            self.assertEqual(leader.result(), other.result())
        self.assertTrue(joined.is_set())
        self.assertEqual(leader.result()["providers"][0]["rows"][0]["remaining"], 42)
        self.assertEqual(self.query.call_count, 2)

    def test_refresh_joins_if_publication_finished_just_before_lock(self):
        self.client.quota("auto")
        self.query.return_value = samples(17)
        other = self.device()
        flock = fcntl.flock

        def finish_other_refresh(*args):
            other.quota("refresh")
            return flock(*args)

        self.client.fcntl = mock.Mock(wraps=fcntl, LOCK_EX=fcntl.LOCK_EX, LOCK_NB=fcntl.LOCK_NB)
        self.client.fcntl.flock.side_effect = finish_other_refresh
        result = self.client.quota("refresh")
        self.assertEqual(result["providers"][0]["rows"][0]["remaining"], 17)
        self.assertEqual(self.query.call_count, 2)

    def test_joined_refresh_without_publication_keeps_old_rows_with_error(self):
        first = self.client.quota("auto")
        with self.path.with_name(".quota.lock").open() as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            self.client.time.sleep.side_effect = lambda _: fcntl.flock(lock, fcntl.LOCK_UN)
            result = self.client.quota("refresh")
        self.assertEqual(result["providers"], [dict(item, error="timeout") for item in first["providers"]])
        self.query.assert_called_once_with()

    def test_lock_timeout_preserves_snapshot_and_skips_second_query(self):
        first = self.client.quota("auto")
        with self.path.with_name(".quota.lock").open() as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            self.client.time.monotonic.side_effect = [0, 20]
            result = self.client.quota("refresh")
        self.assertEqual(result["providers"], [dict(item, error="timeout") for item in first["providers"]])
        self.assertEqual(self.client.quota("cache"), first)
        self.query.assert_called_once_with()

    def test_unsafe_paths_are_untouched_and_queries_still_work(self):
        outside = self.home / "outside"
        outside.mkdir()
        base = self.home / ".local"
        base.symlink_to(outside)
        self.assertEqual(self.client.quota("refresh")["checkedAt"], NOW)
        self.assertFalse(list(outside.iterdir()))
        base.unlink()
        self.path.parent.mkdir(mode=0o700, parents=True)
        secret = outside / "data"
        secret.write_bytes(b"SECRET")
        secret.chmod(0o600)
        for path in (self.path.with_name(".quota.lock"), self.path):
            for link in (path.symlink_to, lambda src: os.link(src, path)):
                link(secret)
                self.assertEqual(self.client.quota("cache"), COLD)
                result = self.client.quota("refresh")
                self.assertEqual(result["checkedAt"], NOW)
                self.assertTrue(path.samefile(secret))
                self.assertEqual(secret.read_bytes(), b"SECRET")
                path.unlink()
        self.client.quota("auto")
        original = self.path.read_bytes()
        self.query.return_value = samples(1)
        for path, mode in ((self.path, 0o644), (self.path.parent, 0o755)):
            prior = path.stat().st_mode
            path.chmod(mode)
            self.assertEqual(self.client.quota("cache"), COLD)
            self.assertEqual(self.client.quota("refresh")["providers"][0]["rows"][0]["remaining"], 1)
            self.assertEqual(self.path.read_bytes(), original)
            path.chmod(prior)

    def test_data_file_swapped_during_query_is_left_alone(self):
        self.client.quota("auto")
        aliases = self.path.with_name("session-aliases.json")
        aliases.write_bytes(b"SECRET")

        def swap():
            self.path.unlink()
            self.path.symlink_to(aliases)
            return samples(31)

        self.query.side_effect = swap
        result = self.client.quota("refresh")
        self.assertTrue(self.path.is_symlink())
        self.assertEqual(aliases.read_bytes(), b"SECRET")
        self.assertEqual(result["providers"][0]["rows"][0]["remaining"], 31)
        self.assertEqual(self.query.call_count, 2)

    def test_failed_publication_keeps_old_snapshot_and_never_retries_query(self):
        first = self.client.quota("auto")
        self.query.return_value = samples(1)
        files = list(self.path.parent.iterdir())
        with mock.patch.object(os, "replace", side_effect=OSError("SECRET")):
            result = self.client.quota("refresh")
        self.assertEqual(result["providers"][0]["rows"][0]["remaining"], 1)
        self.assertEqual(self.query.call_count, 2)
        self.assertEqual(self.client.quota("cache"), first)
        self.assertCountEqual(list(self.path.parent.iterdir()), files)


if __name__ == "__main__":
    unittest.main()
