"""Linux / WSL: python3 -I -B core/tests/test_herdr_claude.py -v

All transcripts are synthetic and live under a temporary project directory.
"""
import json
from pathlib import Path
from runpy import run_path
import tempfile
import unittest

SID = "12345678-1234-4321-8abc-000000000001"
load = run_path(str(Path(__file__).with_name("remote_loader.py")))["load"]


def text(value):
    return {"type": "text", "text": value}


class ClaudeHistoryTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.h = load("herdr_history")
        self.h.identity = vars(load("herdr_identity"))
        self.h.HOME = Path(temp.name).resolve()
        self.cwd = str(self.h.HOME / "Claude")
        self.log = self.h.HOME / ".claude/projects" / self.cwd.replace("/", "-") / (SID + ".jsonl")
        self.log.parent.mkdir(parents=True)

    def append(self, role, content, **extra):
        row = {"type": role, "cwd": self.cwd, "sessionId": SID,
               "message": {"role": role, "content": content, "id": "reused-provider-message"}}
        row.update(extra)
        with self.log.open("a", encoding="utf-8") as stream:
            print(json.dumps(row, ensure_ascii=False), file=stream)

    def read(self, mode="latest", anchor=None, limit=40):
        flags = {"limited": False}
        result = self.h.claude_history(SID, self.cwd, limit, flags, mode, anchor)
        if mode != "outline":
            result = self.h.fit(result, flags, mode, anchor)
        for item in result:
            self.assertRegex(item["id"], r"^[a-f0-9]{64}$")
        self.assertNotIn("PRIVATE", json.dumps(result))
        return result

    def test_interleaved_text_tools_and_multiple_assistant_rows_in_order(self):
        self.append("user", "分析这个文件")
        self.append("assistant", [
            {"type": "thinking", "thinking": "PRIVATE", "signature": "PRIVATE"},
            text("先读文件。"),
            {"type": "tool_use", "name": "Read", "input": {"path": "PRIVATE"}},
            text("再看测试。"),
            {"type": "tool_use", "name": "Bash", "input": {"command": "PRIVATE"}},
            {"type": "redacted_thinking", "data": "PRIVATE"},
        ], uuid="one")
        self.append("user", [
            {"type": "tool_result", "content": [text("PRIVATE")], "tool_use_id": "PRIVATE"},
            {"type": "tool_result", "content": "PRIVATE", "is_error": True},
            text("PRIVATE"),
        ], toolUseResult={"output": "PRIVATE"})
        self.append("assistant", [text("    def ok():\n        return True\n")], uuid="two")
        self.append("assistant", "检查结束。", uuid="three")
        rows = self.read()
        self.assertEqual([(m["role"], m["text"]) for m in rows], [
            ("user", "分析这个文件"),
            ("assistant", "先读文件。"),
            ("activity", "正在调用 Read"),
            ("assistant", "再看测试。"),
            ("activity", "正在调用 Bash"),
            ("activity", "工具执行完成"),
            ("activity", "工具执行失败"),
            ("assistant", "    def ok():\n        return True\n"),
            ("assistant", "检查结束。"),
        ])
        self.assertEqual(self.read("outline"), [{"id": rows[0]["id"], "text": "分析这个文件"}])

    def test_real_prompts_only_and_no_internal_or_legacy_tool_payloads(self):
        self.append("user", [text("<system-reminder>PRIVATE</system-reminder>"), text("继续")])
        self.append("user", "PRIVATE", isMeta=True)
        self.append("user", "PRIVATE", isCompactSummary=True)
        self.append("user", "<local-command-stdout>PRIVATE</local-command-stdout>")
        self.append("user", "Caveat: The messages below PRIVATE")
        self.append("user", "<task-notification>PRIVATE</task-notification>")
        self.append("user", "PRIVATE", toolUseResult="PRIVATE")
        self.append("user", "PRIVATE", sourceToolAssistantUUID="PRIVATE",
                    toolUseResult={"status": "failed", "stderr": "PRIVATE"})
        self.append("assistant", "PRIVATE", isApiErrorMessage=True)
        self.append("assistant", [{"type": "tool_use", "name": "PRIVATE\nraw output", "input": "PRIVATE"},
                                  {"type": "tool_use", "name": "mcp__PRIVATE__run"}])
        self.append("assistant", "结果已更新", metadata={"notes": "PRIVATE"})
        self.assertEqual([m["text"] for m in self.read()], [
            "继续", "收到工具结果", "工具执行失败", "正在调用工具", "正在调用 MCP 工具", "结果已更新"])
        self.assertEqual([m["text"] for m in self.read("outline")], ["继续"])

    def test_visibility_uses_role_and_block_type_not_the_text(self):
        prompt = "<think> 是什么？"
        reply = "<system-reminder>示例</system-reminder>\n<thinking>演示</thinking>"
        tail = "    结论 `<think>`。<think> 后文仍可阅读。\n"
        self.append("user", [text("<system-reminder>PRIVATE</system-reminder>" + prompt)])
        self.append("assistant", [
            {"type": "thinking", "thinking": "PRIVATE", "text": "PRIVATE"},
            {"type": "tool_use", "name": "Read", "input": "PRIVATE"},
            text(reply),
            {"type": "redacted_thinking", "data": "PRIVATE", "text": "PRIVATE"},
            text(tail),
        ])
        rows = self.read()
        self.assertEqual([(m["role"], m["text"]) for m in rows], [
            ("user", prompt), ("activity", "正在调用 Read"), ("assistant", reply),
            ("assistant", tail),
        ])
        self.assertEqual(self.read("outline"), [{"id": rows[0]["id"], "text": prompt}])
        self.assertEqual(self.read("after", rows[1]["id"], 1), [rows[2]])

    def test_project_children_are_valid_but_siblings_and_sidechains_never_are(self):
        self.append("user", "代码在哪", cwd=self.cwd + "/src")
        self.append("assistant", "这里", cwd=self.cwd + "/src/pkg")
        for role in ("user", "assistant"):
            for wrong in ("/elsewhere", self.cwd + "-other", self.cwd + "/../secret", 123):
                self.append(role, "PRIVATE", cwd=wrong)
            self.append(role, "PRIVATE", isSidechain=True)
            self.append(role, "PRIVATE", sessionId=SID[:-1] + "2")
        self.append("assistant", "PRIVATE", message={"role": "user", "content": "PRIVATE"})
        self.assertEqual([m["text"] for m in self.read()], ["代码在哪", "这里"])
        self.assertEqual([m["text"] for m in self.read("outline")], ["代码在哪"])

    def test_server_tools_and_missing_body_only_return_status(self):
        self.append("assistant", [
            {"type": "server_tool_use", "name": "web_search", "input": "PRIVATE"},
            {"type": "web_search_tool_result", "content": {
                "type": "web_search_tool_result_error", "error_code": "PRIVATE"}},
        ])
        self.append("user", None, toolUseResult={"content": "PRIVATE"})
        self.append("user", [text("PRIVATE"), {"type": "code_execution_tool_result", "content": "PRIVATE"}])
        self.assertEqual([m["text"] for m in self.read()],
                         ["正在调用 web_search", "工具执行失败", "收到工具结果", "工具执行完成"])
        self.assertEqual(self.read("outline"), [])

    def test_identical_parts_have_distinct_stable_cursors_inside_one_row(self):
        self.append("user", "继续")
        call = {"type": "tool_use", "name": "Read", "input": "PRIVATE"}
        self.append("assistant", [text("结果"), call, text("结果"), call, text("结果")],
                    uuid="single-row")
        rows = self.read()
        self.assertEqual(len({item["id"] for item in rows}), 6)
        self.append("user", "继续")
        self.assertEqual(self.read()[:-1], rows)
        for i in range(1, len(rows) - 1):
            anchor = rows[i]["id"]
            self.assertEqual(self.read("before", anchor, 1), [rows[i - 1]])
            self.assertEqual(self.read("after", anchor, 1), [rows[i + 1]])
            self.assertEqual(self.read("around", anchor, 1), [rows[i]])
        self.assertEqual([m["id"] for m in self.read("outline")],
                         [rows[0]["id"], self.read()[-1]["id"]])

    def test_large_jsonl_rows_and_old_prompts_survive_without_returning_blobs(self):
        self.append("user", "问题")
        first = self.read("outline")[0]
        self.append("assistant", [text("开始"), {"type": "thinking",
                    "thinking": "PRIVATE" + "x" * (3 * 1024 * 1024)}, text("完成分析")])
        self.append("user", [{"type": "tool_result", "content": "PRIVATE" + "y" * (6 * 1024 * 1024)}])
        self.append("assistant", "答复")
        self.assertGreater(self.log.stat().st_size, 8 * 1024 * 1024)
        self.assertEqual(self.read("outline"), [first])
        self.assertEqual([m["text"] for m in self.read("around", first["id"])],
                         ["问题", "开始", "完成分析", "工具执行完成", "答复"])

    def test_public_answer_over_two_mib_round_trips_across_pages_and_activity(self):
        self.append("user", "完整展示")
        answer = "    开头\n" + "保留所有字符" * 120000 + "\n    结尾\n"
        self.assertGreater(len(answer.encode()), 2 * 1024 * 1024)
        self.append("assistant", [text(answer), {"type": "tool_use", "name": "Read"},
                                  text("    最终结论\n")], uuid="large")
        rows = self.read(limit=3)
        for _ in range(8):
            if rows[0]["role"] == "user":
                break
            previous = self.read("before", rows[0]["id"], 3)
            self.assertTrue(previous)
            self.assertEqual(self.read("after", previous[-1]["id"], 1), rows[:1])
            rows[:0] = previous
        self.assertEqual(rows[0]["id"], self.read("outline")[0]["id"])
        self.assertEqual(len(rows), len(set(m["id"] for m in rows)))
        self.assertEqual("".join(m["text"] for m in rows[1:-2]), answer)
        self.assertEqual(rows[-2]["role"], "activity")
        self.assertEqual(rows[-1]["text"], "    最终结论\n")


if __name__ == "__main__":
    unittest.main()
