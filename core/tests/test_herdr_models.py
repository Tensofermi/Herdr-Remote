"""Tests use a temporary HOME and a local AGY stand-in. No network."""
import importlib.util
import json
import os
from pathlib import Path
from runpy import run_path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

SOURCE = Path(__file__).resolve().parents[1] / "remote/herdr_models.py"
spec = importlib.util.spec_from_file_location("herdr_models", SOURCE)
models = importlib.util.module_from_spec(spec)
spec.loader.exec_module(models)

LIST = """claude-opus-5-5-high\tClaude Opus 5.5 (High)
claude-opus-5-5-low\tClaude Opus 5.5 (Low)
claude-opus-5-5-medium\tClaude Opus 5.5 (Medium)
future-model-xhigh\tFuture Model (XHigh)
future-standalone\tStandalone
malformed;arg\tIgnore
--not-an-option\tIgnore
"""


class ModelTests(unittest.TestCase):
    def setUp(self):
        home = tempfile.TemporaryDirectory()
        self.addCleanup(home.cleanup)
        self.home = Path(home.name)
        env = patch.dict(os.environ, {"HOME": str(self.home)})
        env.start()
        models.identity = vars(run_path(str(Path(__file__).with_name("remote_loader.py")))["load"]("herdr_identity"))
        self.addCleanup(env.stop)
        (self.home / ".local/bin").mkdir(parents=True)
        (self.home / ".local/bin/agy").touch()
        (self.home / "Gemini").mkdir()
        catalog = self.home / ".claude/cache/model-catalog"
        catalog.mkdir(parents=True)
        cat = {"id": "claude-opus-5-5", "name": "Opus 5.5", "runtime": {"effort_levels": ["high", "max"]}}
        (catalog / "full.json").write_text(json.dumps({"catalog": {"config": {"models": [cat]}}}))

    @patch.object(models.subprocess, "run")
    def test_same_display_family_uses_the_selected_harness(self, run):
        run.return_value.stdout = LIST.encode()
        ident = "claude-opus-5-5"
        self.assertEqual(models.model_args("gm", ident, "high"), ["--model", ident + "-high"])
        self.assertEqual(models.model_args("cc", ident, "high"), ["--model", ident, "--effort", "high"])
        self.assertEqual(models.model_args("cc", ident, "max")[-1], "max")
        for kind, effort in (("gm", "max"), ("gm", None), ("cx", "high")):
            with self.assertRaises(ValueError):
                models.model_args(kind, ident, effort)
        self.assertEqual(run.call_args.args[0],
                         ["/usr/bin/timeout", "-k", "2", "18", str(self.home / ".local/bin/agy"), "models"])
        self.assertEqual(run.call_args.kwargs["cwd"], self.home / "Gemini")
        self.assertEqual(run.call_args.kwargs["timeout"], 22)
        self.assertFalse(run.call_args.kwargs.get("shell"))

    @patch.object(models.subprocess, "run")
    def test_profile_controls_agy_model_lookup_directory(self, run):
        run.return_value.stdout = LIST.encode()
        target = self.home / "Work"
        target.mkdir()
        models.identity["set_work_dirs"]({"gm": str(target)})
        self.assertTrue(models.models("gm"))
        self.assertEqual(run.call_args.kwargs["cwd"], target)
        models.identity["set_work_dirs"]({"gm": "~/Missing"})
        self.assertTrue(all(m["fallback"] for m in models.models("gm")))
        run.assert_called_once()

    def test_discovery_ignores_shell_initialization_and_path_shadows(self):
        exe = self.home / ".local/bin/agy"
        exe.write_text('#!/bin/sh\n[ "$PWD" = "$HOME/Gemini" ] && [ "$#" = 1 ] && [ "$1" = models ] || exit 1\n'
                       'printf "local-id\\tLocal Model\\n"\n')
        exe.chmod(0o700)
        trap = self.home / "agy"
        trap.write_text('#!/bin/sh\n: > "$HOME/unintended"\n')
        trap.chmod(0o700)
        (self.home / ".bashrc").write_text(': > "$HOME/unintended"\n')
        with patch.dict(os.environ, PATH=str(self.home)):
            self.assertEqual([r["id"] for r in models.models("gm")], ["local-id"])
            exe.unlink()
            self.assertTrue(all(r.get("fallback") for r in models.models("gm")))
        self.assertFalse((self.home / "unintended").exists())

    @patch.object(models.subprocess, "run")
    def test_discover_new_model_and_require_exact_live_tiers(self, run):
        run.return_value.stdout = LIST.encode()
        rows = models.models("gm")
        self.assertEqual([row["id"] for row in rows], ["claude-opus-5-5","future-model","future-standalone"])
        self.assertEqual(rows[0]["efforts"], ["low", "medium", "high"])
        self.assertEqual(models.model_args("gm", "future-model", "xhigh"), ["--model", "future-model-xhigh"])
        self.assertEqual(models.model_args("gm", "future-standalone", None), ["--model","future-standalone"])
        with self.assertRaises(ValueError):
            models.model_args("gm", "gemini-4-neon", "high")
        run.return_value.stdout = b"future-standalone\tStandalone\n"
        with self.assertRaises(ValueError):
            models.model_args("gm", "future-model", "xhigh")

    @patch.object(models.subprocess, "run", side_effect=subprocess.TimeoutExpired("models", 18))
    def test_stale_options_are_disclosed(self, run):
        self.assertEqual(models.model_args("gm", None, None), [])
        run.assert_not_called()
        rows = models.models("gm")
        self.assertTrue(rows and all(m.get("fallback") for m in rows))
        self.assertEqual(models.model_args("gm", "claude-sonnet-5-5", "low"),
                         ["--model", "claude-sonnet-5-5-low"])

    def test_malformed_efforts_do_not_hide_other_models(self):
        root = self.home / ".codex"
        root.mkdir()
        rows = [dict(slug="gpt-a", display_name="A", visibility="list", supported_reasoning_levels=42),
                dict(slug="gpt-b", display_name="B", visibility="list",
                     supported_reasoning_levels=[dict(effort="high")])]
        (root / "models_cache.json").write_text(json.dumps({"models": rows}))
        self.assertEqual([r["efforts"] for r in models.models("cx")], [[], ["high"]])


if __name__ == "__main__":
    unittest.main()
