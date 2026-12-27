"""Linux/WSL: python3 -I -B tests/test_herdr_history.py -v.

Only synthetic files and a local advisory lock are used. The Herdr lookup
is mocked, while the provider readers and JSON command line run unchanged.
"""
import contextlib
import fcntl
import io
import json
import os
from pathlib import Path
from runpy import run_path
import sqlite3
import sys
import tempfile
import unittest
from unittest import mock

SID = "aaaaaaaa-bbbb-cccc-dddd-001122334455"
load = run_path(str(Path(__file__).with_name("remote_loader.py")))["load"]


class HistoryTests(unittest.TestCase):
    def setUp(self):
        stack = contextlib.ExitStack()
        self.addCleanup(stack.close)
        self.home = Path(stack.enter_context(tempfile.TemporaryDirectory())).resolve()
        stack.enter_context(mock.patch.dict(os.environ, {"HOME": str(self.home)}))
        self.h = load("herdr_history")
        self.h.identity = vars(load("herdr_identity"))
        self.current = dict(pid=os.getpid(), cwd=str(self.home / "Claude"), sid=SID)
        self.agent = "claude"
        self.h.current_session = lambda *a: (self.agent, self.current.copy())
        self.claude = self.home / ".claude/projects" / self.current["cwd"].replace("/", "-") / (SID + ".jsonl")
        self.claude.parent.mkdir(parents=True)
        self.agy = self.home / ".gemini/antigravity-cli"
        self.log = self.agy / "brain" / SID / ".system_generated/logs/transcript_full.jsonl"
        self.log.parent.mkdir(parents=True)
        (self.agy / "presence").mkdir()
        self.lock = stack.enter_context((self.agy / "presence" / (SID + ".lock")).open("w"))
        fcntl.flock(self.lock, fcntl.LOCK_EX)
        (self.home / ".codex").mkdir()
        self.db = stack.enter_context(contextlib.closing(
            sqlite3.connect(self.home / ".codex/thread_history_1.sqlite")))
        self.db.execute("CREATE TABLE thread_items(thread_id,item_type,item_json,rollout_ordinal)")
        self.ordinal = 0

    def append(self, user, text, **extra):
        role = "user" if user else "assistant"
        if self.agent == "codex":
            self.ordinal += 1
            kind = "userMessage" if user else "agentMessage"
            item = dict(type=kind, **extra)
            if user:
                item["content"] = [{"type": "text", "text": text}]
            else:
                item["text"] = text
            self.db.execute("INSERT INTO thread_items VALUES (?,?,?,?)",
                            (SID, kind, json.dumps(item), self.ordinal))
            return
        if self.agent == "claude":
            log = self.claude
            row = dict(type=role, sessionId=SID, cwd=self.current["cwd"],
                       message=dict(role=role, content=text))
        else:
            log = self.log
            if user:
                text = "<USER_REQUEST>" + text + "</USER_REQUEST><ADDITIONAL_METADATA>private"
            row = dict(type="USER_INPUT" if user else "PLANNER_RESPONSE",
                       source="USER_EXPLICIT" if user else "MODEL", status="DONE", content=text)
        row.update(extra)
        with log.open("a", encoding="utf-8") as f:
            print(json.dumps(row, ensure_ascii=False), file=f)

    def request(self, *options, limit=36):
        self.db.commit()
        args = ["history", "w1:p1", "term_abc", str(limit), "b" * 64, *options]
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf), mock.patch.object(sys, "argv", args):
            self.h.main()
        result = json.loads(buf.getvalue())
        self.assertLess(len(buf.getvalue().encode()), 4 * 1024 * 1024)
        for row in result.get("prompts", result.get("messages")):
            self.assertRegex(row["id"], r"^[0-9a-f]{64}$")
        return result

    def test_changed_history_schema_reported_for_messages_and_outline(self):
        self.agent = "codex"
        self.db.execute("DROP TABLE thread_items")
        for options, key in [((), "messages"), (("outline",), "prompts")]:
            result = self.request(*options)
            self.assertEqual(result["warning"], "codex_history_schema")
            self.assertTrue(result["limited"])
            self.assertEqual(result[key], [])

    def test_all_sources_duplicate_questions_append_and_two_way_paging(self):
        for agent in ("claude", "codex", "agy"):
            with self.subTest(agent=agent):
                self.agent = agent
                for i in range(15):
                    self.append(True, "重复提问")
                    self.append(False, "reply " + str(i))
                all_rows = self.request()["messages"]
                self.assertEqual(len({m["id"] for m in all_rows}), 30)
                index = self.request("outline")
                self.assertFalse(index["limited"])
                prompts = index["prompts"]
                self.assertEqual([p["id"] for p in prompts], [r["id"] for r in all_rows[::2]])
                self.assertTrue(all(set(p) == {"text", "id"} and p["text"] == "重复提问" for p in prompts))
                self.append(True, "重复提问")
                self.append(False, "reply 15")
                self.assertEqual(self.request("outline")["prompts"][:-1], prompts)
                latest = self.request(limit=4)
                self.assertTrue(latest["more"])
                self.assertFalse(latest["newer"])
                self.assertEqual(latest["messages"][:2], all_rows[-2:])
                mid = prompts[7]["id"]
                around = self.request("around", mid, limit=9)
                self.assertEqual(around["messages"], all_rows[9:18])
                self.assertTrue(around["more"] and around["newer"])
                self.assertEqual(self.request("around", mid, limit=1)["messages"], [all_rows[14]])
                self.assertEqual(self.request("before", mid, limit=5)["messages"], all_rows[9:14])
                self.assertEqual(self.request("after", mid, limit=3)["messages"], all_rows[15:18])
                first = self.request("before", prompts[0]["id"])
                self.assertEqual(first["messages"], [])
                self.assertFalse(first["more"])
                last = self.request("after", latest["messages"][-1]["id"])
                self.assertEqual(last["messages"], [])
                self.assertFalse(last["newer"])

    def test_outline_beyond_500_messages_and_long_unicode_preview(self):
        self.agent = "codex"
        for i in range(1002):
            self.append(True, "q" + str(i))
            self.append(False, "private answer")
        self.append(True, "问题" * 220)
        index = self.request("outline", limit=1)
        self.assertTrue(index["limited"])
        self.assertEqual(len(index["prompts"]), 1000)
        self.assertEqual(index["prompts"][0]["text"], "q3")
        self.assertEqual(len(index["prompts"][-1]["text"]), 240)
        self.assertNotIn("private answer", json.dumps(index))
        near = self.request("around", index["prompts"][0]["id"], limit=2)
        self.assertEqual([m["text"] for m in near["messages"]], ["q3", "private answer"])
        self.assertTrue(near["more"] and near["newer"])
        self.assertEqual(self.request("around", index["prompts"][-1]["id"], limit=1)["messages"][0]["text"],
                         "问题" * 220)

    def test_both_directions_from_a_middle_prompt_reconstruct_the_session(self):
        # Exercise more than the phone's 200-message window. A repeated
        # question and a changing page size must not drop or duplicate turns.
        self.agent = "codex"
        for i in range(321):
            self.append(True, "继续")
            self.append(False, str(i))
        prompts = self.request("outline")["prompts"]
        middle = self.request("around", prompts[160]["id"], limit=40)
        messages = middle["messages"].copy()
        for direction, flag, edge in (("before", "more", 0), ("after", "newer", -1)):
            page = middle
            while page[flag]:
                self.assertLess(len(messages), 642)
                page = self.request(direction, messages[edge]["id"], limit=37)
                self.assertTrue(page["messages"])
                if direction == "before":
                    messages[:0] = page["messages"]
                else:
                    messages.extend(page["messages"])
        self.assertEqual([row["id"] for row in messages[::2]], [p["id"] for p in prompts])
        self.assertEqual([row["text"] for row in messages[1::2]], list(map(str, range(321))))

    def test_unexposed_rows_are_not_prompts_or_anchors(self):
        self.append(True, "first")
        self.append(True, "unrelated", cwd="/elsewhere")
        self.append(True, "hidden", isMeta=True)
        self.append(True, "side", isSidechain=True)
        self.append(True, "<command-name>private")
        self.append(False, "reply")
        self.assertEqual([p["text"] for p in self.request("outline")["prompts"]], ["first"])
        self.agent = "agy"
        self.append(True, "good")
        self.append(True, "hidden", status="PENDING")
        self.append(True, "tool", tool_calls=[1])
        self.append(False, "PRIVATE", type="GENERIC")
        self.append(False, "reply", thinking="PRIVATE")
        with self.log.open("ab") as f:
            f.write(b'{"type":"USER_INPUT"')
        self.assertEqual([m["text"] for m in self.request()["messages"]], ["good", "reply"])
        index = self.request("outline")
        self.assertEqual([p["text"] for p in index["prompts"]], ["good"])
        fcntl.flock(self.lock, fcntl.LOCK_UN)
        with self.assertRaises(SystemExit):
            self.request("around", index["prompts"][0]["id"])
        self.agent = "codex"
        self.append(True, "earlier")
        self.append(True, "latest")
        self.append(True, " ")
        one = self.request(limit=1)
        self.assertTrue(one["more"])
        self.assertEqual(one["messages"][0]["text"], "latest")

    def test_unknown_stale_and_malformed_anchors_fail(self):
        self.append(True, "q")
        anchored = self.request("outline")["prompts"][0]["id"]
        self.claude.write_bytes(b"")
        self.append(True, "z")
        self.append(True, "q")
        for opt in ("before", "after", "around"):
            with self.assertRaisesRegex(SystemExit, "提问目录"):
                self.request(opt, anchored)
        for args in [("before", ""), ("around", "A" * 64), ("outline", anchored),
                     ("after", anchored, "before", anchored), ("before", anchored + ";")]:
            with self.assertRaises(SystemExit):
                self.request(*args)

    def test_byte_budget_keeps_target_and_allows_continuing(self):
        self.agent = "codex"
        for i in range(15):
            self.append(i == 7, str(i) + "答" * 110000)
        anchor = self.request("outline")["prompts"][0]["id"]
        window = self.request("around", anchor, limit=13)
        self.assertTrue(window["more"] and window["newer"])
        self.assertFalse(window["limited"])
        self.assertIn(anchor, [m["id"] for m in window["messages"]])
        parts = window["messages"].copy()
        while window["newer"]:
            window = self.request("after", parts[-1]["id"])
            self.assertTrue(window["messages"])
            parts.extend(window["messages"])
        while True:
            window = self.request("before", parts[0]["id"])
            parts[:0] = window["messages"]
            if not window["more"]:
                break
        self.assertEqual(len(parts), 30)
        self.assertEqual(len(set(p["id"] for p in parts)), 30)
        for i in range(15):
            a, b = parts[i*2:i*2+2]
            self.assertEqual(a["part"], {"id": a["id"], "index": 0, "count": 2})
            self.assertEqual(b["part"], {"id": a["id"], "index": 1, "count": 2})
            self.assertEqual(a["text"] + b["text"], str(i) + "答" * 110000)

    def test_prompt_envelopes_are_removed_before_preview_and_paging_for_all_agents(self):
        for agent in ("claude", "codex", "agy"):
            self.agent = agent
            body = '正文\n    x = 3\n\n保留格式'
            raw = ('前言\n<pasted_content id="5759">\n' + body +
                   '\n</pasted_content id="5759">\n后记\n<pasted_content id="ac24">\n另一段\n</pasted_content>')
            self.append(True, raw)
            self.append(False, raw)
            rows = self.request()["messages"]
            expected = '前言\n' + body + '\n后记\n另一段'
            self.assertEqual([m["text"] for m in rows], [expected, raw])
            self.assertEqual(self.request("outline")["prompts"], [{"id": rows[0]["id"], "text": expected}])
            self.assertEqual(self.request("around", rows[0]["id"])["messages"], rows)

    def test_literal_tags_and_unmatched_or_mismatched_pastes_are_not_eaten(self):
        start = '<pasted_content id="5759">'
        end = '</pasted_content id="5759">'
        raw = start + "\n保留\n" + end
        self.assertEqual(self.h.identity["visible_prompt"](raw), "保留")
        self.assertEqual(self.h.identity["visible_prompt"](start + "内文" + end), "内文")
        self.assertEqual(self.h.identity["visible_prompt"]("\\" + raw), "保留")
        for literal in ("```xml\n" + raw + "\n```", "`" + start + "`", start + "文字",
                        start + "\n内容\n" + end.replace("5759","5758"), "请解释 " + start + "文本" + end):
            self.assertEqual(self.h.identity["visible_prompt"](literal), literal)
        catalog = load("herdr_catalog")
        catalog.identity = self.h.identity
        self.assertEqual(catalog._title(raw), "保留")

    def test_codex_commentary_activity_and_final_are_in_source_order(self):
        self.agent = "codex"
        self.append(True, "请检查")
        for kind, values in [
                ("agentMessage", {"text":"第一步", "phase":"commentary"}),
                ("reasoning", {"text":"PRIVATE"}),
                ("commandExecution", {"command":"PRIVATE", "status":"completed", "aggregatedOutput":"PRIVATE"}),
                ("agentMessage", {"text":"    中间说明", "phase":"commentary"}),
                ("fileChange", {"changes":["PRIVATE"], "status":"failed"}),
                ("mcpToolCall", {"status":"inProgress","arguments":"PRIVATE"}),
                ("webSearch", {"query":"PRIVATE"}),
                ("agentMessage", {"text":"最终答案\n完整结论", "phase":"final_answer"})]:
            self.ordinal += 1
            self.db.execute("INSERT INTO thread_items VALUES (?,?,?,?)",
                            (SID, kind, json.dumps(dict(type=kind, **values)), self.ordinal))
        rows = self.request()["messages"]
        self.assertEqual([m["text"] for m in rows], ["请检查", "第一步", "命令执行 · 已完成",
                         "    中间说明", "文件修改 · 未成功", "MCP 工具 · 进行中", "网页搜索", "最终答案\n完整结论"])
        self.assertEqual([r["role"] for r in rows].count("activity"), 4)
        self.assertEqual(self.request("outline")["prompts"], [dict(id=rows[0]["id"],text="请检查")])

    def test_unsupported_assistant_shapes_warn_without_exposing_payloads(self):
        for agent in ("codex", "claude", "agy"):
            with self.subTest(agent=agent):
                self.agent = agent
                self.append(True, "继续")
                self.append(False, {"text": "PRIVATE"})
                if agent == "claude":
                    self.append(False, [{"type": "future", "text": "PRIVATE"},
                                        {"type": "text", "text": {"value": "PRIVATE"}}])
                self.append(False, "下一条")
                result = self.request()
                self.assertEqual(result["warning"], "history_unsupported")
                self.assertEqual([r["text"] for r in result["messages"]], ["继续", "下一条"])
                self.assertNotIn("PRIVATE", json.dumps(result))
                self.assertNotIn("warning", self.request("outline"))

    def test_public_tag_examples_round_trip_across_sources_and_page_boundaries(self):
        prompt = "<think> 与 `<think>示意</think><answer>甲</answer>` 有何区别？"
        example = "<think>仅作示例</think><answer>乙</answer>"
        start = "前言\n\n| 示例 | `<think>+<answer>` |\n| --- | --- |\n| 甲 | 合格 |\n\n"
        # Split inside a tag. Classify public text before transport fragmentation.
        reply = (start + "字" * (self.h.MAX_TEXT - len(start) - 3) + "`" + example + "`\n\n"
                 + "```xml\n" + example + "\n```\n\n<tool_result>示例</tool_result>\n"
                 + "    <analysis> ⑴ ⊕ ∀ 🧪 </think> <think> 结尾保留。\n")
        for agent in ("codex", "claude", "agy"):
            with self.subTest(agent=agent):
                self.agent = agent
                self.append(True, prompt)
                self.append(False, reply, thinking="PRIVATE")
                result = self.request()
                self.assertNotIn("warning", result)
                self.assertNotIn("PRIVATE", json.dumps(result))
                rows = result["messages"]
                self.assertEqual([r["role"] for r in rows], ["user", "assistant", "assistant"])
                self.assertEqual(rows[0]["text"], prompt)
                self.assertEqual(rows[1]["text"] + rows[2]["text"], reply)
                self.assertEqual(self.request("outline")["prompts"], [{"id": rows[0]["id"], "text": prompt}])
                self.assertEqual(self.request("after", rows[1]["id"], limit=1)["messages"], rows[2:])
        catalog = load("herdr_catalog")
        catalog.identity = self.h.identity
        self.assertEqual([r["title"] for r in catalog._claude(Path(self.current["cwd"]), set())], [prompt])

    def test_reverse_reader_crosses_fixed_block_boundaries_and_skips_partial_tail(self):
        size = 128 * 1024
        for length in (size-1, size, size+1, size*4):
            data = b"first\n" + b"y" * length + b"\n\nlast\nunfinished"
            self.claude.write_bytes(data)
            records = [(0, b"first"), (6, b"y" * length), (8+length, b"last")]
            self.assertEqual(list(self.h.recent_lines(self.claude, {}, None, True)), records[::-1])
            records.append((13+length, b"unfinished"))
            self.assertEqual(list(self.h.recent_lines(self.claude, {}, None)), records[::-1])

    def test_bounded_file_suffix_preserves_absolute_ids(self):
        for agent in ("claude", "agy"):
            self.agent = agent
            self.append(True, "q")
            self.append(True, "q")
            path = self.claude if agent == "claude" else self.log
            expected = self.request("outline")["prompts"][1]
            bound = len(path.read_bytes().splitlines(keepends=True)[1])
            original = self.h.recent_lines
            with mock.patch.object(self.h, "recent_lines",
                                   side_effect=lambda p, f, n, **kw: original(p, f, bound, **kw)):
                idx = self.request("outline")
                self.assertTrue(idx["limited"])
                self.assertEqual(idx["prompts"], [expected])
                self.assertEqual(self.request("around", expected["id"])["messages"][0]["id"], expected["id"])


if __name__ == "__main__":
    unittest.main()
