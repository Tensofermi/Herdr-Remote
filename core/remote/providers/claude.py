"""Claude Code project layout and supported registration / transcript fields."""
import re


class Claude:
    AGENT, KIND, FOLDER = "claude", "cc", "Claude"
    ENTRY = "/@anthropic-ai/claude-code/cli.js"
    RESUME = ("--resume", "-r")
    ROOT = ".claude"
    SESSIONS = "sessions"
    PROJECTS = "projects"
    REGISTRATION_LIMIT = 256 * 1024
    EXCLUDED = ("isSidechain", "isMeta", "isCompactSummary")
    HISTORY_EXCLUDED = (*EXCLUDED, "isApiErrorMessage")
    CATALOG_EXCLUDED = (*EXCLUDED, "toolUseResult")
    CALLS = ("tool_use", "server_tool_use", "mcp_tool_use")

    @staticmethod
    def registration(row, pid, ticks):
        # A pid may be recycled. procStart is the Linux process start tick,
        # not wall-clock time. The catalog reserves this ID across all cwd's.
        if row.get("pid") == pid and str(row.get("procStart")) == ticks:
            return row.get("sessionId")
        return None

    @classmethod
    def project(cls, home, cwd):
        return home / cls.ROOT / cls.PROJECTS / str(cwd).replace("/", "-")

    @staticmethod
    def text(value):
        """Filter protocol wrappers without stripping indentation from visible text."""
        if not isinstance(value, str):
            return ""
        if value.lstrip().startswith(("<local-command-", "<command-name>", "<command-message>",
                                     "<command-args>", "<task-notification>", "<teammate-message",
                                     "<bash-input>", "<bash-stdout>", "<bash-stderr>",
                                     "[Request interrupted")):
            return ""
        if "<" not in value:
            return value
        # Match envelopes in the protocol view, but always return original
        # slices so that Markdown examples, whitespace and anchors survive.
        parts, start = [], 0
        for span in re.finditer(r"<(system-reminder|think|thinking|redacted_thinking)(?:\s[^<>]*)?>"
                                r".*?(?:</\1\s*>|\Z)", protocol_view(value), re.I | re.S):
            parts.append(value[start:span.start()])
            start = span.end()
        return "".join(parts) + value[start:]

    @staticmethod
    def result(kind):
        return isinstance(kind, str) and (kind == "tool_result" or kind.endswith("_tool_result"))

    @classmethod
    def activity(cls, block, result=None):
        # Neither tool arguments nor tool output are public. A result's opaque
        # ID does not imply it belongs to the immediately preceding message.
        if block.get("type") in cls.CALLS:
            name = block.get("name")
            if isinstance(name, str) and re.fullmatch(r"[A-Za-z][A-Za-z0-9_-]{0,63}", name):
                return "正在调用 " + ("MCP 工具" if name.startswith("mcp__") else name)
            return "正在调用工具"
        meta = result if isinstance(result, dict) else {}
        content = block.get("content")
        kind = content.get("type") if isinstance(content, dict) else None
        if (block.get("is_error") or meta.get("is_error") or meta.get("isError")
                or (isinstance(kind, str) and kind.endswith("_error"))
                or meta.get("status") in ("error", "failed", "interrupted", "cancelled")):
            return "工具执行失败"
        return "工具执行完成" if block else "收到工具结果"

    @classmethod
    def parts(cls, role, body, row):
        """Return public parts in source order, keyed by original block index."""
        if isinstance(body, str):
            body = [{"type": "text", "text": body}]
        if not isinstance(body, list):
            body = []
        blocks = [(i, b) for i, b in enumerate(body) if isinstance(b, dict)]
        result = row.get("toolUseResult")
        if role == "user":
            # Never mistake tool returns or accompanying text for questions.
            results = [(i, "activity", cls.activity(b, result)) for i, b in blocks
                       if cls.result(b.get("type"))]
            if results:
                return results
            if result is not None or row.get("sourceToolAssistantUUID"):
                return [(0, "activity", cls.activity({}, result))]
            texts = [cls.text(b.get("text")) for _, b in blocks if b.get("type") in ("text", "Text")]
            return [(0, "user", "\n".join(t for t in texts if t))]

        parts = []
        for i, block in blocks:
            kind = block.get("type")
            if kind in ("text", "Text"):
                parts.append((i, "assistant", cls.text(block.get("text"))))
            elif kind in cls.CALLS or cls.result(kind):
                parts.append((i, "activity", cls.activity(block, result)))
        return parts
