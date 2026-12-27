"""Linux / WSL: python3 -I -B core/tests/test_herdr_agy.py -v

Only synthetic transcripts and a temporary local advisory lock are used.
"""
import fcntl
import json
import os
from pathlib import Path
from runpy import run_path
import tempfile
import unittest
from unittest import mock

SID = "12345678-1234-4321-8abc-000000000002"
load = run_path(str(Path(__file__).with_name("remote_loader.py")))["load"]


def call(name):
    return {"name": name, "args": {"contents": "PRIVATE"}, "id": "PRIVATE"}


class AgyHistoryTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        home = Path(temp.name).resolve()
        env = mock.patch.dict(os.environ, {"HOME": str(home)})
        env.start()
        self.addCleanup(env.stop)
        self.h = load("herdr_history")
        self.h.identity = vars(load("herdr_identity"))
        root = home / ".gemini/antigravity-cli"
        self.path = root / "brain" / SID / ".system_generated/logs/transcript_full.jsonl"
        self.path.parent.mkdir(parents=True)
        (root / "presence").mkdir()
        self.lock = (root / "presence" / (SID + ".lock")).open("w")
        self.addCleanup(self.lock.close)
        fcntl.flock(self.lock, fcntl.LOCK_EX)

    def append(self, kind, content=None, source="MODEL", status="DONE", **more):
        row = {"type": kind, "content": content, "source": source, "status": status,
               "id": "reused-step-id", "thinking": "PRIVATE", **more}
        with self.path.open("a", encoding="utf-8") as f:
            print(json.dumps(row, ensure_ascii=False), file=f)

    def question(self, text, **more):
        self.append("USER_INPUT", "<USER_REQUEST>" + text + "</USER_REQUEST><ADDITIONAL_METADATA>PRIVATE",
                    source="USER_EXPLICIT", **more)

    def read(self, mode="latest", anchor=None, limit=40, sid=SID):
        flags = {"limited": False}
        items = self.h.agy_history(os.getpid(), sid, limit, flags, mode, anchor)
        if mode != "outline":
            items = self.h.fit(items, flags, mode, anchor)
        for row in items:
            self.assertRegex(row["id"], r"^[0-9a-f]{64}$")
        self.assertNotIn("PRIVATE", json.dumps(items))
        return items

    def test_narration_precedes_calls_and_generic_output_stays_private(self):
        self.question("检查文件")
        self.append("PLANNER_RESPONSE", "准备检查。", tool_calls=[call("read_file"), call("run_command")])
        self.append("GENERIC", "PRIVATE")
        self.append("GENERIC", "PRIVATE", exit_code=0)
        self.append("PLANNER_RESPONSE", tool_calls=[call("edit_file")])
        self.append("GENERIC", "PRIVATE", exit_code=2)
        self.append("PLANNER_RESPONSE", "    示例代码\n    保留缩进\n")
        rows = self.read()
        self.assertEqual([(row["role"], row["text"]) for row in rows], [
            ("user", "检查文件"),
            ("assistant", "准备检查。"),
            ("activity", "调用 read_file"),
            ("activity", "调用 run_command"),
            ("activity", "命令执行完成（退出码 0）"),
            ("activity", "调用 edit_file"),
            ("activity", "命令执行失败（退出码 2）"),
            ("assistant", "    示例代码\n    保留缩进\n"),
        ])
        self.assertEqual(self.read("outline"), [{"id": rows[0]["id"], "text": "检查文件"}])

    def test_rejects_unfinished_untrusted_and_ambiguous_envelopes(self):
        self.question("唯一有效提问")
        self.question("PRIVATE", status="RUNNING")
        self.question("PRIVATE", error={"message": "PRIVATE"})
        self.question("PRIVATE", tool_calls=[call("run_command")])
        self.question("<USER_REQUEST>PRIVATE</USER_REQUEST>")
        self.question("<system-reminder>PRIVATE</system-reminder>")
        self.append("USER_INPUT", "PRIVATE", source="USER_EXPLICIT")
        self.append("USER_INPUT", "<USER_REQUEST>PRIVATE</USER_REQUEST>")
        self.append("PLANNER_RESPONSE", "PRIVATE", source="USER_EXPLICIT")
        self.append("PLANNER_RESPONSE", "PRIVATE", status="RUNNING", tool_calls=[call("run_command")])
        self.append("PLANNER_RESPONSE", "PRIVATE", error=True)
        for tag in ("thinking", "tool_call", "tool_result", "ADDITIONAL_METADATA", "analysis"):
            self.append("PLANNER_RESPONSE", f"<{tag}>PRIVATE</{tag}>")
        self.append("GENERIC", "PRIVATE", status="RUNNING", exit_code=0)
        self.append("GENERIC", "PRIVATE", source="USER_EXPLICIT", exit_code=0)
        for fake in (None, "0", 1.5, False, True, 999999, {"PRIVATE": 1}):
            self.append("GENERIC", "PRIVATE", exit_code=fake)
        with self.path.open("ab") as f:
            f.write(b'{"type":"PLANNER_RESPONSE","status":"DONE","source":"MODEL","content":"PRIVATE"}')
        for mode in ("latest", "outline"):
            self.assertEqual([row["text"] for row in self.read(mode)], ["唯一有效提问"])

    def test_only_safe_labels_and_no_raw_calls_or_unknown_fields(self):
        self.append("PLANNER_RESPONSE", "<thinking>PRIVATE", tool_calls=[
            call("mcp_private_server"), call("run_command\nPRIVATE"), call("update_steps"),
            {"args": "PRIVATE"}, "PRIVATE", None,
        ])
        self.append("GENERIC", {"content": "PRIVATE"}, exit_code=-9)
        rows = self.read()
        self.assertEqual([row["role"] for row in rows], ["activity"] * 4)
        self.assertEqual([row["text"] for row in rows], [
            "调用 MCP 工具", "调用工具", "调用 update_steps", "命令执行失败（退出码 -9）"])
        self.assertEqual(self.read("outline"), [])

    def test_inline_tag_examples_keep_complete_questions_answers_and_outline(self):
        first = "如何在文档中显示 `<think>`？"
        answer = "前言。\n\n示例一是 `<think>`。\n\n示例二也是 `<think>`。\n\n结尾。"
        second = "请比较 `<think>` 和 `<think>` 的写法。"
        short = "两处都是 `<think>`。也可写作 `<think><answer>` 或 `<analysis> → <result>、<score>`。"
        self.question(first)
        self.append("PLANNER_RESPONSE", answer, tool_calls=[call("read_file")], analysis="PRIVATE")
        self.question(second)
        self.append("PLANNER_RESPONSE", short, metadata={"notes": "PRIVATE"})
        rows = self.read()
        self.assertEqual([(r["role"], r["text"]) for r in rows], [
            ("user", first), ("assistant", answer), ("activity", "调用 read_file"),
            ("user", second), ("assistant", short),
        ])
        self.assertEqual(self.read("outline"), [
            {"id": rows[0]["id"], "text": first}, {"id": rows[3]["id"], "text": second},
        ])
        self.assertEqual(self.read("after", rows[0]["id"], 1), [rows[1]])

    def test_inline_examples_do_not_exempt_internal_payloads_or_malformed_spans(self):
        for text in (
            "<think>PRIVATE</think>",
            "开头 `<think>`，夹杂 <think>PRIVATE</think>，结尾。",
            "`<think>` 后面 <THINK>PRIVATE",
            "<thinking>PRIVATE</thinking>，示例 `<think>`",
            "`<think>` <analysis>PRIVATE</analysis>",
            "`<think>PRIVATE</think>`",
            "`<think>PRIVATE<answer>`",
            "`<think>隐藏内容<answer>`",
            "`<think>+<tool_result>`",
            "`<think>+<answer>` <thinking>PRIVATE</thinking>",
            "`<think>+<answer>PRIVATE`",
            "`<think>+<answer>",
            "`<think>+<answer>` <tool_result>PRIVATE</tool_result>",
            "`<think>+<answer>` <ADDITIONAL_METADATA>PRIVATE",
            "`<think>PRIVATE",
            r"\`<think>`PRIVATE",
            "``<think>``PRIVATE",
            "`<think>` <tool_result>PRIVATE</tool_result>",
            "`<tool_call>`PRIVATE",
            "`<think>` <ADDITIONAL_METADATA>PRIVATE",
        ):
            self.question(text)
            self.append("PLANNER_RESPONSE", text)
        self.append("PLANNER_RESPONSE", "`<think>` PRIVATE", status="RUNNING")
        self.append("GENERIC", "`<think>` PRIVATE")
        self.assertEqual(self.read(), [])
        self.assertEqual(self.read("outline"), [])

    def test_repeated_tools_and_questions_keep_unique_intra_row_cursors(self):
        self.question("继续")
        self.append("PLANNER_RESPONSE", "检查一下", tool_calls=[call("read_file")] * 3)
        self.question("继续")
        rows = self.read()
        self.assertEqual(len({m["id"] for m in rows}), 6)
        self.append("PLANNER_RESPONSE", "完成")
        self.assertEqual(self.read()[:-1], rows)
        self.assertEqual([p["id"] for p in self.read("outline")], [rows[0]["id"], rows[-1]["id"]])
        for i in range(1, len(rows) - 1):
            key = rows[i]["id"]
            self.assertEqual(self.read("before", key, 1), [rows[i - 1]])
            self.assertEqual(self.read("after", key, 1), [rows[i + 1]])
            self.assertEqual(self.read("around", key, 1), [rows[i]])

    def test_multiple_examples_after_tools_keep_the_entire_reply(self):
        self.question("对比两种写法")
        self.append("PLANNER_RESPONSE", tool_calls=[call("read_file")])
        self.append("GENERIC", "PRIVATE", exit_code=0)
        reply = ("检查完成。\n\n| 样本 | `<think>+<answer>` 格式 |\n| --- | --- |\n| A | 合格 |\n\n"
                 "示例：`<think>示意</think><answer>蓝</answer>`\r\n"
                 "两个符号 ``<think>...</think><answer>...</answer>``。\n"
                 "~~~xml\n<analysis>\n例子\n</analysis>\n<result>示范</result>\n~~~~\n"
                 "示范 `f('<thinking>示例</thinking>')` 和 `<answer>`。\n结尾。")
        self.append("PLANNER_RESPONSE", reply, thinking="PRIVATE", analysis="PRIVATE")
        rows = self.read()
        self.assertEqual([r["role"] for r in rows], ["user", "activity", "activity", "assistant"])
        self.assertEqual(rows[-1]["text"], reply)
        self.assertEqual(self.read(limit=1), rows[-1:])
        self.assertEqual(self.read("after", rows[2]["id"]), rows[-1:])

    def test_ambiguous_content_warns_on_affected_page_only(self):
        self.question("第一轮")
        self.append("PLANNER_RESPONSE", tool_calls=[call("read_file")])
        self.append("PLANNER_RESPONSE", "示例 `<think>模板</think><out>示范</out>` <analysis>PRIVATE")
        self.question("第二轮")
        self.append("PLANNER_RESPONSE", "公开答复")

        def window(mode, anchor=None):
            flags = {"limited": False}
            items = self.h.agy_history(os.getpid(), SID, 2, flags, mode, anchor)
            rows = self.h.fit(items, flags, mode, anchor)
            self.assertNotIn("PRIVATE", json.dumps([rows, flags]))
            self.assertTrue(all("filtered" not in row for row in rows))
            return rows, flags.get("warning")

        latest, warning = window("latest")
        self.assertIsNone(warning)
        earlier, warning = window("before", latest[0]["id"])
        self.assertEqual(warning, "agy_filtered")
        self.assertEqual([r["role"] for r in earlier], ["user", "activity"])

    def test_markdown_is_not_an_escape_for_metadata_or_malformed_envelopes(self):
        for text in (
            "```xml\n<think>PRIVATE</think><out>例</out>\n",
            "~~~xml\n<thinking>PRIVATE\n~~~",
            "`<think>PRIVATE<analysis>PRIVATE</analysis></think><answer>例</answer>`",
            "`<think>PRIVATE</analysis><out>例</out>`",
            "`<think>示例</think><tool_result>PRIVATE</tool_result>`",
            "`<think>示例</think><ADDITIONAL_METADATA>PRIVATE</ADDITIONAL_METADATA>`",
            "<thinking>PRIVATE `</thinking>` PRIVATE",
        ):
            self.question(text)
            self.append("PLANNER_RESPONSE", text)
        self.assertEqual(self.read(), [])
        self.assertEqual(self.read("outline"), [])

    def test_long_mixed_message_is_complete_before_activity(self):
        self.question("完整输出")
        reply = "    开头\n" + "长答复" * 80000 + "\n    结尾\n"
        self.append("PLANNER_RESPONSE", reply, tool_calls=[call("write_file")])
        recent = self.read(limit=2)
        self.assertEqual(recent[-1]["role"], "activity")
        earlier = self.read("before", recent[0]["id"])
        self.assertEqual("".join(m["text"] for m in earlier[1:] + recent[:-1]), reply)
        self.assertEqual(self.read("outline")[0]["id"], earlier[0]["id"])

    def test_lock_required_for_prompts_and_activities(self):
        self.question("继续")
        self.append("PLANNER_RESPONSE", "准备处理", tool_calls=[call("manage_task")])
        first = self.read("outline")[0]["id"]
        self.assertEqual(self.read(sid=SID[:-1] + "3"), [])
        fcntl.flock(self.lock, fcntl.LOCK_UN)
        self.assertEqual(self.read(), [])
        self.assertEqual(self.read("outline"), [])
        current = ("agy", {"sid": SID, "pid": os.getpid()})
        with mock.patch.object(self.h, "current_session", return_value=current):
            with self.assertRaises(self.h.MissingAnchor):
                self.h.history("w1:p1", "term_01", 40, "b" * 64, {}, "around", first)


if __name__ == "__main__":
    unittest.main()
