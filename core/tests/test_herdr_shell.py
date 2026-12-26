"""Offline Linux checks. Use a private Bash PTY and a fake Herdr socket API."""
import copy
import os
from pathlib import Path
from runpy import run_path
import pty
import select
import signal
import tempfile
import time
import unittest
from unittest import mock

load = run_path(str(Path(__file__).with_name("remote_loader.py")))["load"]


class ShellTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.home = Path(temp.name)
        env = {"HOME": temp.name, "PATH": "/usr/bin:/bin", "TERM": "xterm-256color",
               "PS1": r"tester@demo:\w$ ", "HISTFILE": "/dev/null", "INPUTRC": "/dev/null"}
        with mock.patch.dict(os.environ, env):
            self.i = load("herdr_identity")
            self.m = load("herdr_manage")
            self.a = load("herdr_action")
        self.a.DIRECTORY.mkdir(parents=True)
        self.a.identity = self.m.identity = vars(self.i)
        self.a.call = self.m.call = self.rpc
        self.pid, self.fd = pty.fork()
        if self.pid == 0:
            try:
                os.chdir(temp.name)
                os.execve("/bin/bash", ["bash", "--noprofile", "--norc", "-i"], env)
            finally:
                os._exit(1)
        self.addCleanup(self.cleanup)
        self.wait_for(b"tester@demo:~$ ")
        self.tab = dict(tab_id="w1:t1", label="Desk", workspace_id="w1", pane_count=1)
        self.tabs = [self.tab, dict(self.tab, tab_id="w1:t2")]
        self.pane = dict(pane_id="w1:p1", terminal_id="term_demo", workspace_id="w1",
                         tab_id="w1:t1", focused=False, agent_status="unknown")
        self.panes = [self.pane]
        self.info = dict(pane_id="w1:p1", shell_pid=self.pid, foreground_process_group_id=self.pid,
                         foreground_processes=[dict(name="bash", pid=self.pid, cwd=temp.name)])
        self.text = "tester@demo:~$"
        self.sent, self.closed = [], []
        self.req = dict(pane="w1:p1", terminal="term_demo", binding=self.row()["binding"])

    def cleanup(self):
        os.close(self.fd)
        try:
            os.kill(self.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        os.waitpid(self.pid, 0)

    def wait_for(self, token):
        buf = b""
        deadline = time.monotonic() + 3
        while time.monotonic() < deadline:
            if select.select([self.fd], [], [], 0.05)[0]:
                buf += os.read(self.fd, 4096)
            if token in buf and Path(f"/proc/{self.pid}/stat").read_text().split()[2] == "S":
                return
        self.fail("private Bash prompt not ready")

    def rpc(self, method, **params):
        if method == "session.snapshot":
            return {"snapshot": copy.deepcopy(dict(panes=self.panes, tabs=self.tabs))}
        self.assertEqual(params["pane_id"], self.pane["pane_id"])
        if method == "pane.get":
            return {"pane": self.pane.copy()}
        if method == "pane.process_info":
            return {"process_info": copy.deepcopy(self.info)}
        if method == "pane.read":
            return {"read": dict(self.pane, text=self.text)}
        if method == "pane.focus":
            self.pane["focused"] = True
            return {"pane": self.pane.copy()}
        if method == "pane.send_input":
            self.sent.append(params)
            return {"type": "ok"}
        if method == "pane.close":
            self.closed.append(params)
            self.panes.clear()
            return {"type": "ok"}
        self.fail(method)

    def row(self):
        return self.m.panes("phone")["result"]["panes"][0]

    def finish(self):
        self.m.finish("phone", "w1:p1", "term_demo", self.req["binding"])

    def test_unmanaged_bash_runs_one_command_without_focus_then_opens_and_closes(self):
        self.assertTrue(self.row()["can_close"])
        self.a.perform(dict(self.req, action="prompt", value="pwd"))
        self.assertFalse(self.pane["focused"])
        self.assertEqual(self.sent, [dict(pane_id="w1:p1", text="pwd", keys=["enter"])])
        self.a.perform(dict(self.req, action="focus"))
        self.a.perform(dict(self.req, action="check", focused=True))
        self.assertTrue(self.pane["focused"])
        self.finish()
        self.assertEqual(self.closed, [dict(pane_id="w1:p1")])
        self.assertEqual(self.panes, [])

    def test_no_control_chars_multiline_stale_binding_or_unchecked_paste(self):
        for command in ("pwd\nid", "pwd\r", "pwd\t", "\x1b[A", "字" * 1400):
            with self.assertRaises(SystemExit):
                self.a.perform(dict(self.req, action="prompt", value=command))
        for action in ("key", "paste"):
            with self.assertRaises(SystemExit):
                self.a.perform(dict(self.req, action=action, value="pwd"))
        self.req["binding"] = "a" * 64
        with self.assertRaises(SystemExit):
            self.a.perform(dict(self.req, action="prompt", value="pwd"))
        with self.assertRaises(self.m.Refused):
            self.finish()
        self.assertFalse(self.sent or self.closed)

    def test_draft_foreground_job_or_builtin_read_are_not_an_idle_prompt(self):
        for text in ("tester@demo:~$ unfinished", "tester@demo:~$ read -re var",
                     "tester@demo:~$ read -re -p 'tester@demo:~$ ' x\nubuntu@demo:~$",
                     "tester@demo:~/wrong$", "output ending in $"):
            self.text = text
            self.assertFalse(self.row()["shell_ready"])
            with self.assertRaises(self.m.Refused):
                self.finish()
        self.text = "tester@demo:~$"
        self.info["foreground_process_group_id"] += 1
        self.assertFalse(self.row()["can_close"])
        self.info["foreground_process_group_id"] = self.pid
        os.write(self.fd, b"read -r -p 'READING> ' value\r")
        self.wait_for(b"READING> ")
        self.assertFalse(self.row()["shell_ready"])
        self.assertFalse(self.closed)

    def test_split_last_tab_and_transition_right_before_close(self):
        self.tab["pane_count"] = 2
        self.assertIn("分屏", self.row()["close_reason"])
        self.tab["pane_count"] = 1
        spare = self.tabs.pop()
        self.assertIn("最后", self.row()["close_reason"])
        self.tabs.append(spare)
        with mock.patch.object(self.m.time, "sleep", side_effect=lambda _: self.pane.update(agent="codex")):
            with self.assertRaises(self.m.Refused):
                self.finish()
        self.assertEqual(self.closed, [])

    def test_verified_wrapped_prompt_after_resize(self):
        cwd = self.home / "Claude"
        prompt = "(base) tester@demo-host-001:~/Claude$"
        for cols, prefix in [(35, prompt[:35]), (27, prompt[:35] + prompt[:19])]:
            frames = {"recent_unwrapped": prefix + prompt,
                      "recent": "\n".join((prefix, prompt[:cols], prompt[cols:]))}

            def read(method, source, **_):
                return {"read": dict(self.pane, text=frames[source])}

            self.assertTrue(self.i.blank_prompt(self.pane, read, str(cwd), cols))
            frames["recent_unwrapped"] = "x" * cols + prompt
            self.assertFalse(self.i.blank_prompt(self.pane, read, str(cwd), cols))


if __name__ == "__main__":
    unittest.main()
