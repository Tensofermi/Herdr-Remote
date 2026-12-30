"""Offline regression tests. From the repository root on Linux or WSL:

    python3 -B tests/test_herdr_management.py -v

Only Python's standard library is needed. Herdr, SSH, the provider CLIs and
the user's home directory are never used. The socket and /proc are simulated.
"""

import base64
import contextlib
import copy
import io
import json
import os
from pathlib import Path
from runpy import run_path
import shlex
import tempfile
import unittest
from unittest import mock


SRC = Path(__file__).resolve().parents[1] / "remote"
OWNER = "SHA256:" + "a" * 43
REQUEST = "1" * 32
OTHER = "SHA256:" + "b" * 43
# Directory, agent, resume argument, selected model, expected high-effort CLI arguments.
PROVIDERS = {
    "gm": ("Gemini", "agy", "--conversation", "gemini-4-neon",
           ["--model", "gemini-4-neon-high"]),
    "cc": ("Claude", "claude", "--resume", "claude-demo",
           ["--model", "claude-demo", "--effort", "high"]),
    "cx": ("Codex", "codex", "resume", "gpt-demo",
           ["--model", "gpt-demo", "-c", 'model_reasoning_effort="high"']),
}
IDS = {key: f"01234567-1234-4567-89ab-{i:012d}" for i, key in enumerate(PROVIDERS)}
module = run_path(str(Path(__file__).with_name("remote_loader.py")))["load"]


class ManagementTests(unittest.TestCase):
    def setUp(self):
        stack = contextlib.ExitStack()
        self.addCleanup(stack.close)
        self.home = Path(stack.enter_context(tempfile.TemporaryDirectory())).resolve()
        stack.enter_context(mock.patch.dict(os.environ, {"HOME": str(self.home)}))
        self.models = module("herdr_models")
        self.m = module("herdr_manage")
        self.ready = True
        self.replaced = False
        self.m.identity = vars(module("herdr_identity"))
        self.models.identity = self.m.identity
        self.m.identity.update(start=lambda pid: "1000", resolve=self.resolve)
        self.m.SOCKET.parent.mkdir(parents=True)
        for folder, *_ in PROVIDERS.values():
            (self.home / folder).mkdir()
        self.write(".claude/cache/model-catalog/demo.json", {"catalog": {"config": {"models": [
            {"id": "claude-demo", "name": "Claude", "runtime": {"effort_levels": ["high", "extra"]}},
            {"id": "claude-injected;cmd", "name": "Bad entry"},
        ]}}})
        self.write(".codex/models_cache.json", {"models": [
            {"slug": "gpt-demo", "display_name": "GPT", "visibility": "list",
             "supported_reasoning_levels": [{"effort": "high"}, {"effort": "extra"}]},
            {"slug": "gpt-hidden", "display_name": "Hidden", "visibility": "hidden"},
        ]})

        self.tabs = [dict(tab_id="w2:t1", label="Work", workspace_id="w2", pane_count=1)]
        self.panes = [dict(pane_id="w2:p1", terminal_id="term_old", tab_id="w2:t1",
                           workspace_id="w2", focused=True)]
        self.sent = []
        self.closed = []
        self.created = []
        self.shell = self.home / "proc/100"
        (self.shell / "task/100").mkdir(parents=True)
        (self.home / "proc/200").mkdir()
        (self.home / "proc/101").mkdir()
        (self.home / "proc/101/environ").write_bytes(b"")
        (self.shell / "fd").mkdir()
        stack.enter_context(mock.patch.object(self.m, "call", side_effect=self.api))
        stack.enter_context(mock.patch.object(self.m.time, "sleep"))
        stack.enter_context(mock.patch.object(self.m.os, "getpgid", return_value=200))
        # Redirect only the module's /proc paths. All other file operations
        # refer to the disposable HOME initialized above.
        stack.enter_context(mock.patch.object(
            self.m, "Path", side_effect=lambda root, *parts:
            Path(self.home / "proc" if root == "/proc" else root, *parts)))

    def write(self, relative, obj):
        path = self.home / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(obj), encoding="utf-8")

    def resolve(self, pane, group, diagnostic=None, *, listing=False):
        if not pane.get("agent"):
            return None
        return dict(binding="a" * 64, processBinding="c" * 64, pid=200, cwd=pane["cwd"],
                    sid=IDS["cc"] if self.replaced else self.created[-1]["env"]["CDM_RESUME"] or None)

    def api(self, method, **params):
        if method == "session.snapshot":
            return {"snapshot": {"workspaces": [{"workspace_id": "w2"}],
                                 "tabs": copy.deepcopy(self.tabs),
                                 "panes": copy.deepcopy(self.panes)}}
        if method == "tab.create":
            self.created.append(params)
            tab = dict(tab_id="w2:t2", label=params["label"], workspace_id="w2", pane_count=1)
            pane = dict(pane_id="w2:pB", terminal_id="term_new", workspace_id="w2",
                        tab_id="w2:t2", cwd=params["cwd"], foreground_cwd=params["cwd"],
                        focused=False, agent_status="unknown")
            self.tabs.append(tab)
            self.panes.append(pane)
            if self.ready:
                (self.shell / "fd/10").symlink_to(self.shell, target_is_directory=True)
            self.agent = PROVIDERS[tab["label"].split("-")[1]][1]
            env = dict(params["env"], HERDR_PANE_ID="w2:pB", HERDR_TAB_ID="w2:t2",
                       HERDR_WORKSPACE_ID="w2")
            (self.shell / "environ").write_bytes(
                b"".join(f"{k}={v}\0".encode() for k, v in env.items()))
            (self.shell / "cwd").symlink_to(params["cwd"], target_is_directory=True)
            (self.shell / "task/100/children").write_text("")
            return {"tab": tab, "root_pane": pane}
        if method == "pane.process_info":
            if params["pane_id"] == "w2:p1":
                return {"process_info": dict(pane_id="w2:p1", shell_pid=101)}
            active = bool(self.sent)
            pid = 200 if active else 100
            proc = dict(pid=pid, cwd=self.panes[-1]["cwd"], name=self.agent if active else "bash")
            return {"process_info": dict(pane_id="w2:pB", shell_pid=100,
                                         foreground_process_group_id=pid, foreground_processes=[proc])}
        if method == "pane.send_input":
            (self.shell / "fd/10").unlink()
            (self.shell / "fd/11").symlink_to(self.shell / "task", target_is_directory=True)
            self.sent.append(params)
            self.panes[-1].update(agent=self.agent, agent_status="idle")
            (self.home / "proc/200/environ").write_text("CDM_RUN=" + self.tabs[-1]["label"] + "\0")
            (self.shell / "task/100/children").write_text("200 ")
            return {}
        if method == "pane.close":
            self.closed.append(params)
            self.panes[:] = [p for p in self.panes if p["pane_id"] != params["pane_id"]]
            return {"type": "ok"}
        self.fail(f"Unexpected socket method {method}")

    def finish(self, device=OWNER, terminal="term_new", binding="a" * 64):
        self.m.finish(device, "w2:pB", terminal, binding)

    def launch(self, kind, sid=None, model=None, effort=None, request_id=REQUEST):
        payload = {"op": "launch", "workDirs": getattr(self, "dirs", {}), "device": OWNER, "workspace": "w2", "kind": kind,
                   "session": sid, "model": model, "effort": effort, "requestId": request_id}
        catalog = f"def validate_resume(kind, sid): return {IDS!r}.get(kind) == sid"
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            self.m.run(base64.b64encode(json.dumps(payload).encode()),
                       base64.b64encode(catalog.encode()),
                       base64.b64encode((SRC / "herdr_models.py").read_bytes()))
        return json.loads(out.getvalue())

    def test_custom_path_is_data_and_part_of_the_launch_receipt(self):
        target = self.home / "Project One" / "研发"
        target.mkdir(parents=True)
        self.dirs = {"cx": "~/Project One/研发"}
        result = self.launch("cx")
        self.assertEqual(result["state"], "ready")
        self.assertEqual(self.created[0]["cwd"], str(target))
        self.assertNotIn("Project One", self.sent[0]["text"])
        self.assertEqual(self.m.panes(OWNER)["result"]["panes"][-1]["managed"], "cx")
        self.dirs = {"cx": str(target)}
        self.assertEqual(self.launch("cx"), result)
        self.dirs = {}
        with self.assertRaisesRegex(SystemExit, "launch_conflict"):
            self.launch("cx")
        self.assertEqual(len(self.created), 1)
        self.assertEqual(len(self.sent), 1)
        with self.assertRaises(self.m.Refused):
            self.finish()
        self.assertFalse(self.closed)

    def test_missing_unsafe_and_symlinked_paths_never_start_or_fall_back(self):
        (self.home / "alias").symlink_to(self.home / "Codex", target_is_directory=True)
        for value in ("~/missing", "~/alias", "~/../Codex", "/tmp//repo", "cx", "~/x;bash",
                      "~/$(id)", "~other/foo", "/", "~/", "/a/\x01"):
            self.dirs = {"cx": value}
            with self.assertRaisesRegex(SystemExit, "workspace_unavailable"):
                self.launch("cx")
        self.assertFalse(self.created)
        self.assertFalse(self.sent)

    def test_default_and_explicit_models(self):
        for kind, (_, _, _, model, flags) in PROVIDERS.items():
            with self.subTest(kind=kind):
                self.assertEqual(self.models.model_args(kind, None, None), [])
                available = {row["id"]: row["efforts"] for row in self.models.models(kind)}
                self.assertIn("high", available[model])
                self.assertNotIn("extra", available[model])
                self.assertEqual(self.models.model_args(kind, model, "high"), flags)
                if kind != "gm":
                    self.assertEqual(available, {model: ["high"]})
        self.assertEqual(self.models.model_args("gm", "gemini-pro-orchestrator", None),
                         ["--model", "gemini-pro-orchestrator"])

    def test_structured_failures_redact_invalid_options_and_remote_exceptions(self):
        secret = "private-model-and-credentials"
        with self.assertRaises(SystemExit) as caught:
            self.launch("cc", model=secret)
        fault = json.loads(caught.exception.code)
        self.assertEqual(fault, dict(code="model_unavailable", message="不支持该模型或强度，请重新选择", detail=""))
        for failure, code in ((self.m.Refused(secret), "management_unconfirmed"),
                              (OSError(secret), "management_unconfirmed"),
                              (BlockingIOError(secret), "operation_busy")):
            self.m.call.side_effect = failure
            with self.subTest(code=code), self.assertRaises(SystemExit) as caught:
                self.launch("cc")
            self.assertNotIn(secret, caught.exception.code)
            fault = json.loads(caught.exception.code)
            self.assertEqual(fault, dict(code=code, message=fault["message"], detail=""))
        self.assertEqual(self.created, [])
        self.assertEqual(self.sent, [])

    def test_close_reason_is_limited_to_public_messages(self):
        payload = dict(op="finish", device=OWNER, pane="w2:p1", terminal="term_old", binding="a"*64)
        secret = "private-shell-and-session"
        for reason, code in ((secret, "close_unsafe"), (self.m.CLOSE_REASONS["shell_jobs"], "shell_jobs")):
            status = dict(can_close=False, close_reason=reason)
            with mock.patch.object(self.m, "shell_panel", return_value=status), self.assertRaises(SystemExit) as caught:
                self.m.run(base64.b64encode(json.dumps(payload).encode()), "", "")
            self.assertNotIn(secret, caught.exception.code)
            self.assertEqual(json.loads(caught.exception.code),
                             dict(code=code, message=self.m.ERRORS[code], detail=""))
        self.assertEqual(self.closed, [])

    def test_cross_provider_or_invalid_options_never_create_a_tab(self):
        for kind, (_, _, _, model, _) in PROVIDERS.items():
            for other, (_, _, _, wrong_model, _) in PROVIDERS.items():
                if kind != other:
                    with self.assertRaises(ValueError):
                        self.models.model_args(kind, wrong_model, "high")
                    with self.assertRaises(SystemExit):
                        self.launch(kind, IDS[other], model, "high")
            for choice, level in [(model, "invalid"), (None, "high"), (model + ";cmd", "high")]:
                with self.assertRaises(SystemExit):
                    self.launch(kind, None, choice, level)
        with self.assertRaises(SystemExit):
            self.launch("gm", None, "gemini-4-neon")
        self.assertEqual(self.created, [])
        self.assertEqual(self.sent, [])

    def check_launch(self, kind, resume):
        folder, _, argument, model, flags = PROVIDERS[kind]
        sid = IDS[kind] if resume else None
        result = self.launch(kind, sid, model, "high")
        self.assertEqual(result, {"paneId": "w2:pB", "terminalId": "term_new", "pending": False,
                                  "state": "ready", "requestId": REQUEST})
        self.assertEqual(len(self.created), 1)
        self.assertIs(self.created[0]["focus"], False)
        self.assertEqual(self.created[0]["cwd"], str(self.home / folder))
        self.assertEqual(len(self.sent), 1)
        sent = self.sent[0]
        self.assertEqual(sent["pane_id"], "w2:pB")
        self.assertEqual(sent["keys"], ["enter"])
        self.assertEqual(self.created[0]["env"]["PROMPT_COMMAND"], self.m.PROMPT)
        prefix = 'exec {CDM_SENT}</proc/self/task && exec {CDM_READY}<&- && '
        suffix = '; exec {CDM_DONE}</proc/self/fd'
        self.assertTrue(sent["text"].endswith(suffix))
        prefix += f'declare -F {kind} >/dev/null && CDM_RUN="$CDM_TAG" '
        self.assertTrue(sent["text"].startswith(prefix))
        self.assertEqual(shlex.split(sent["text"][len(prefix):-len(suffix)]),
                         [kind] + ([argument, sid] if resume else []) + flags)
        self.assertEqual(self.closed, [])

    def test_finish_requires_matching_device_terminal_and_idle_agent(self):
        self.launch("cx")
        pane = self.panes[-1]
        for device, terminal in [(OTHER, "term_new"), (OWNER, "term_old")]:
            with self.assertRaises(self.m.Refused):
                self.finish(device, terminal)
        for state in ("working", "blocked", "unknown"):
            pane["agent_status"] = state
            with self.assertRaises(self.m.Refused):
                self.finish()
        pane["agent_status"] = "done"
        self.tabs[-1]["pane_count"] = 2
        with self.assertRaises(self.m.Refused):
            self.finish()
        self.tabs[-1]["pane_count"] = 1
        self.assertEqual(self.closed, [])
        self.finish()
        self.assertEqual(self.closed, [{"pane_id": "w2:pB"}])

    def test_finish_rejects_stale_binding_and_transition_during_verification(self):
        self.launch("cx")
        with self.assertRaises(self.m.Refused):
            self.finish(binding="b" * 64)
        count = 0

        def transition(method, **params):
            nonlocal count
            data = self.api(method, **params)
            if method == "pane.process_info":
                count += 1
                if count == 2:
                    self.panes[-1]["agent_status"] = "working"
            return data

        self.m.call.side_effect = transition
        with self.assertRaises(self.m.Refused):
            self.finish()
        self.assertEqual(self.closed, [])

    def test_acknowledgement_loss_never_replays_input(self):
        def lost_ack(method, **params):
            data = self.api(method, **params)
            if method == "pane.send_input":
                raise TimeoutError()
            return data

        self.m.call.side_effect = lost_ack
        first = self.launch("cx")
        self.assertEqual(first["state"], "unconfirmed")
        self.assertEqual(self.launch("cx")["state"], "ready")
        with self.assertRaises(SystemExit):
            self.launch("gm")
        self.assertEqual((len(self.created), len(self.sent)), (1, 1))

    def test_pending_shell_without_prompt_never_receives_input(self):
        self.ready = False
        with mock.patch.object(self.m.time, "monotonic", side_effect=[0, 1, 2, 5]):
            self.assertEqual(self.launch("cc")["state"], "not_sent")
        self.assertEqual(self.launch("cc")["state"], "not_sent")
        self.assertEqual(self.sent, [])
        self.assertEqual(len(self.created), 1)
        with self.assertRaises(self.m.Refused):
            self.finish()
        self.assertEqual(self.closed, [])

    def test_resume_waits_for_requested_session_not_just_agent(self):
        self.replaced = True
        with mock.patch.object(self.m.time, "monotonic", side_effect=[0, 1, 2, 3, 4, 9]):
            result = self.launch("cx", IDS["cx"])
        self.assertEqual(result["state"], "unconfirmed")
        panel = self.m.panes(OWNER)["result"]["panes"][-1]
        self.assertNotIn("can_close", panel)
        self.assertEqual(panel["sessionId"], IDS["cc"])
        self.assertEqual(panel["launchState"], "ready")
        self.assertEqual(self.launch("cx", IDS["cx"])["state"], "unconfirmed")
        self.assertEqual(panel["requestId"], REQUEST)
        self.assertNotIn("requestId", self.m.panes(OTHER)["result"]["panes"][-1])
        with self.assertRaises(SystemExit):
            self.launch("cx", IDS["cx"], request_id="c" * 32)
        self.assertEqual(len(self.created), 1)


# A fresh HOME and socket fixture for every provider and launch mode.
for _kind in PROVIDERS:
    for _resume in (True, False):
        _name = f"test_{_kind}_{'resume' if _resume else 'new'}"
        setattr(ManagementTests, _name,
                lambda self, k=_kind, r=_resume: self.check_launch(k, r))


if __name__ == "__main__":
    unittest.main()
