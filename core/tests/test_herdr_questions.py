"""The visible pane is the only source of live choices. No real transcripts."""
from pathlib import Path
from runpy import run_path
import tempfile
import unittest
from unittest.mock import Mock

load = run_path(str(Path(__file__).with_name("remote_loader.py")))["load"]
parse = load("herdr_questions").parse_question
MENU = """Question 1/2
  Which layout?
  › 1. Phone
       Test on Android
    2. Desktop
    3. Both
  tab to add notes | enter to submit answer | esc to interrupt"""


class ParseTests(unittest.TestCase):
    def test_codex_wrapped(self):
        card = parse(MENU, False)
        self.assertTrue(card["title"].endswith("Which layout?"))
        self.assertEqual(card["selected"], 0)
        self.assertEqual(card["options"], ["Phone\nTest on Android", "Desktop", "Both"])

    def test_claude_and_chinese(self):
        card = parse("选择部署方式？\n 1. 手动\n❯ 2. 自动\nEnter to select · Tab/Arrow keys to navigate", False)
        self.assertEqual((card["selected"], card["options"]), (1, ["手动", "自动"]))
        card = parse("│选择要运行的测试│\n│❯ [x] 设备│\n│  [ ] 云端│\n空格切换 · 回车确认", False)
        self.assertEqual(card["options"], ["[x] 设备", "[ ] 云端"])

    def test_no_guess_on_incomplete_or_ambiguous_menu(self):
        for text in ["❯ 2. A\n3. B", "❯ 1. X\n❯ 2. Y", "Enable feature?", "1. no cursor\n2. example"]:
            self.assertEqual(parse(text, True)["options"], [])
            self.assertIsNone(parse(text + "\nEnter to select", False))
        self.assertIsNone(parse("  1. foo\n› 2. bar\nPlain text", False))
        self.assertIsNone(parse(MENU + "\n$ shell"*8, False))
        self.assertIsNone(parse(" \n─", True))

    def test_unnumbered_claude_menu_without_blocked_status(self):
        question = "Trust this folder?\n\n Files here can run code without asking.\n\n"
        footer = "\n\n enter to confirm · esc to cancel"
        for selected, options in enumerate((" ❯ No, exit\n   Yes, I trust this folder",
                                            "   No, exit\n ❯ Yes, I trust this folder")):
            card = parse(question + options + footer, False)
            self.assertEqual(card["selected"], selected)
            self.assertEqual(card["options"], ["No, exit", "Yes, I trust this folder"])
            self.assertIn("Trust this folder?", card["title"])
            self.assertIsNone(parse(question + options, False))
        for malformed in (" ❯ Jump\n      explanation", " ❯ Abort\n ❯ Confirm", " ❯ Only"):
            self.assertIsNone(parse(question + malformed + footer, False))
            self.assertFalse(parse(question + malformed + footer, True)["options"])

    def test_permission_context_and_scope_are_visible(self):
        title = "Allow command?\n  git push origin main\n" + ("  additional output\n"*90) + "Do you want to proceed?"
        menu = title + "\n❯ 1. Yes\n2. Always allow\n3. No\nEnter to confirm\nScope: all projects"
        card = parse(menu, True)
        self.assertEqual(card["title"], title)
        self.assertEqual(card["options"][1], "Always allow")
        self.assertIn("all projects", card["hint"])
        self.assertIsNone(parse("x"*65537 + menu, True))
        self.assertIsNone(parse("› 1. prose\n2. text\n⠋ Working (1s · esc to interrupt)", False))

    def test_binary_only_on_blocked_final_line(self):
        for text in ["Continue? [y/N]", "Proceed (Y/n):", "退出？[n/y]"]:
            self.assertTrue(parse(text, True)["yesNo"])
            self.assertIsNone(parse(text, False))
            self.assertFalse(parse(text + "\nnext", True).get("yesNo"))


class AsyncTests(unittest.TestCase):
    def test_preview_and_historical_reply(self):
        import json
        schema = load("herdr_identity").Codex
        db = Mock()
        msg = dict(id="call_test", type="agentMessage", delivery="async",
                   questions=[dict(title="Pick", options=["One", "Two"])])
        db.execute.return_value = [(json.dumps(msg),)]
        self.assertEqual(schema.preview(db, "sid"), ("call_test", "Pick", ["One", "Two"]))
        db.execute.return_value = [('{"type":"userMessage"}',), (json.dumps(msg),)]
        self.assertIsNone(schema.preview(db, "sid"))
        item = json.dumps(["request_user_input_async", "call_test", 0])
        raw = json.dumps([dict(answer="Two", question="Pick", questionItemId=item)])
        xml = "<send_user_message_question_reply>\n" + raw + "\n</send_user_message_question_reply>"
        self.assertEqual(schema.replies(xml), [(("call_test", 0), "Pick", "Two")])
        for text in ["prefix" + xml, xml + "suffix", xml.replace("request_user_input_async", "x")]:
            self.assertEqual(schema.replies(text), [])

    def test_progress_only_for_observed_status(self):
        q = load("herdr_questions")
        q.call = Mock(return_value={"agent":dict(agent="claude", pane_id="w4:pA", agent_status="working")})
        row = "● [12:00:59] herdr agent wait target --timeout 600000 running"
        self.assertEqual(q.notice("agy", row)["notice"], "后台等待　Claude w4:pA · 工作中")
        self.assertIsNone(q.notice("agy", row + " PRIVATE"))
        self.assertIsNone(q.notice("codex", row))
        q.call.assert_called_once_with("agent.get", target="target")
        self.assertIn("重连", q.notice("codex", "• Reconnecting... 2/5 (32m 33s • esc to interrupt)")["notice"])


class GuardTests(unittest.TestCase):
    def setUp(self):
        self.lib = load("herdr_action")
        path = Path(__file__).parents[1]/"remote/herdr_questions.py"
        exec(compile(path.read_bytes(), str(path), "exec"), vars(self.lib))
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.lib.DIRECTORY = Path(tmp.name)
        self.lib.call = self.rpc
        self.lib.identity = dict(AGENTS={"codex"}, processes=lambda group, agent: group,
                                 start=lambda pid: "100", digest=load("herdr_identity").digest,
                                 resolve=Mock(return_value=dict(pid=10, binding="s")))
        self.pane = dict(pane_id="w1:p1", terminal_id="term_A", agent="codex",
                         agent_status="blocked", state_change_seq=2)
        self.info = dict(pane_id="w1:p1", shell_pid=1, foreground_processes=[dict(pid=10)])
        self.req = dict(pane="w1:p1",terminal="term_A",binding="s",agent="codex")
        self.text = MENU
        self.replace = None
        self.writes = []

    def rpc(self, method, **args):
        if method == "pane.get":
            return {"pane":self.pane.copy()}
        if method == "pane.process_info":
            return {"process_info":self.info}
        if method == "pane.read":
            self.assertEqual(args,dict(pane_id="w1:p1",source="visible",format="text",strip_ansi=True))
            snap = {"read":dict(pane_id="w1:p1",revision=1,source="visible",text=self.text)}
            if self.replace:
                self.text = self.replace
            return snap
        if method == "pane.send_input":
            self.writes.append(args)
            return {"type":"ok"}
        self.fail(method)

    def token(self):
        return self.lib.live_question(self.req)["token"]

    def act(self, token, key):
        self.lib.perform(dict(self.req, action="answer", token=token, value=key))

    def test_queued_only_allows_open_and_ignores_working_timer(self):
        self.text = ("• Working (1s • esc to interrupt)\n• Queued follow-up inputs\n"
                     "  ? 1 question · 8s\n    shift+← to answer\n\n› Ask Codex to do anything")
        token = self.token()
        self.text = self.text.replace("8s", "7s").replace("1s", "2s")
        self.assertEqual(self.lib.live_question(self.req)["mode"], "queued")
        for key in ["enter", 0, "esc", {"draft":"text"}]:
            with self.assertRaises(SystemExit):
                self.act(token, key)
        self.act(token, "open")
        self.assertEqual(self.writes, [dict(pane_id="w1:p1", text="", keys=["shift+left"])])
        self.text = MENU
        with self.assertRaises(SystemExit):
            self.act(token, "open")

    def test_expanded_is_scoped_to_active_widget(self):
        self.text = ("Old terminal output\n• Queued follow-up inputs\n\n  Pick a test\n\n"
                     "  › 1. Phone\n    2. Desktop\n    3. Other\n\n"
                     "  enter submit   ^] skip   shift+→ main prompt")
        card = self.lib.live_question(self.req)
        self.assertEqual(card["title"], "Pick a test")
        self.text = self.text.replace("   shift+→", "\n  shift+→")
        self.assertEqual(self.lib.live_question(self.req)["mode"], "expanded")
        card = self.lib.live_question(self.req)
        self.assertNotIn("Old terminal", card["screen"])
        self.replace = self.text.replace("Old terminal", "Unrelated")
        self.act(card["token"], 1)
        self.assertEqual(self.writes[-1]["keys"], ["down"])
        self.replace = None
        self.text = self.text.replace("Desktop","Tablet")
        with self.assertRaises(SystemExit):
            self.act(card["token"], "enter")
        self.act(self.token(), "back")
        self.assertEqual(self.writes[-1]["keys"], ["shift+right"])

    def test_other_repaints_with_the_typed_answer_before_enter(self):
        self.text = ("• Queued follow-up inputs\n\n  Pick a test\n\n"
                     "    1. Phone\n    2. Desktop\n  › 3. Other\n\n"
                     "  enter submit   ^] skip   shift+→ main prompt")
        token = self.token()
        with self.assertRaises(SystemExit):
            self.act(token, "enter")
        value = "中国　北京"
        self.act(token, {"draft":value})
        self.assertEqual(self.writes, [dict(pane_id="w1:p1", text=value, keys=[])])
        self.text = self.text.replace("Other", value)
        self.assertNotEqual(self.token(), token)
        self.act(self.token(), "enter")
        self.assertEqual(self.writes[-1]["keys"], ["enter"])

    def test_free_text_is_separate_from_confirmation(self):
        self.text = ("• Queued follow-up inputs\n\n  Name?\n\n  Type your answer\n\n"
                     "  enter submit   ^] skip   shift+→ main prompt")
        token = self.token()
        for value in ["\r", "line\nbreak", "bad\x1b", "x"*2049]:
            with self.assertRaises(SystemExit):
                self.act(token, {"draft":value})
        self.act(token, {"draft":"蓝色"})
        self.assertEqual(self.writes, [dict(pane_id="w1:p1", text="蓝色", keys=[])])
        self.text = self.text.replace("Type your answer", "蓝色")
        with self.assertRaises(SystemExit):
            self.act(token, "enter")
        self.act(self.token(), "enter")
        self.assertEqual(self.writes[-1]["keys"], ["enter"])

    def test_move_only_then_explicit_confirm(self):
        self.act(self.token(), 2)
        self.assertEqual(self.writes,[dict(pane_id="w1:p1",text="",keys=["down","down"])])
        self.act(self.token(),"enter")
        self.assertEqual(self.writes[-1]["keys"],["enter"])

    def test_history_unavailable_does_not_route_by_focus(self):
        self.req["binding"] = None
        self.act(self.token(),"esc")
        self.lib.identity["resolve"].assert_not_called()
        self.assertEqual(self.writes,[dict(pane_id="w1:p1",text="",keys=["esc"])])

    def test_changed_target_prompt_process_or_state_rejects(self):
        token = self.token()
        for field, value in [("terminal_id","term_other"),("agent","agy"),("state_change_seq",3)]:
            old = self.pane[field]
            self.pane[field] = value
            with self.assertRaises(SystemExit):
                self.act(token, "enter")
            self.pane[field] = old
        self.req["binding"] = None
        token = self.token()
        self.info["foreground_processes"][0]["pid"] = 12
        with self.assertRaises(SystemExit):
            self.act(token,"enter")
        token = self.token()
        self.text = MENU.replace("Phone","Other")
        with self.assertRaises(SystemExit):
            self.act(token,"enter")
        self.assertEqual(self.writes,[])

    def test_delayed_idle_status_does_not_replace_menu(self):
        self.pane["agent_status"] = "unknown"
        token = self.token()
        self.pane["agent_status"] = "idle"
        self.act(token, "enter")
        self.pane["agent_status"] = "blocked"
        with self.assertRaises(SystemExit):
            self.act(token, "enter")
        self.assertEqual(len(self.writes), 1)

    def test_only_known_footer_timers_may_change(self):
        token = self.token()
        self.text = MENU + "\n⠋ Working (1s · esc to interrupt)"
        self.replace = MENU + "\n⠏ Working (22s · esc to interrupt)"
        self.act(token, "enter")
        self.assertEqual(len(self.writes), 1)
        self.text = MENU + "\nScope: all projects"
        with self.assertRaises(SystemExit):
            self.act(token, "enter")
        self.assertEqual(len(self.writes), 1)

    def test_repaint_during_identity_check(self):
        token = self.token()
        self.replace = MENU.replace("Phone","Changed")
        with self.assertRaises(SystemExit):
            self.act(token,"enter")
        self.assertFalse(self.writes)

    def test_never_send_arbitrary_input_or_guess(self):
        for key in (-1, 3, True, "y", "rm", "\r"):
            with self.assertRaises(SystemExit):
                self.act(self.token(),key)
        self.assertFalse(self.writes)
        self.text = "Continue? [y/N]"
        self.act(self.token(),"n")
        self.assertEqual(self.writes,[dict(pane_id="w1:p1",text="n",keys=[])])


if __name__ == "__main__":
    unittest.main()
