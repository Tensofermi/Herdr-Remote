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
    def prompt(value):
        """Legacy local commands and reminders use user-role text blocks."""
        if not isinstance(value, str):
            return ""
        if value.lstrip().startswith(("<local-command-", "<command-name>", "<command-message>",
                                     "<command-args>", "<task-notification>", "<teammate-message",
                                     "<bash-input>", "<bash-stdout>", "<bash-stderr>",
                                     "[Request interrupted", "Caveat: The messages below")):
            return ""
        return re.sub(r"<system-reminder(?:\s[^<>]*)?>.*?(?:</system-reminder\s*>|\Z)",
                      "", value, flags=re.I | re.S)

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
    def parts(cls, role, body, row, flags=None):
        """Return public parts in source order, keyed by original block index."""
        if isinstance(body, str):
            body = [{"type": "text", "text": body}]
        if not isinstance(body, list):
            if role == "assistant" and flags is not None:
                flags.setdefault("warning", "history_unsupported")
            body = []
        result = row.get("toolUseResult")
        if role == "user":
            blocks = [(i, b) for i, b in enumerate(body) if isinstance(b, dict)]
            # Never mistake tool returns or accompanying text for questions.
            results = [(i, "activity", cls.activity(b, result)) for i, b in blocks
                       if cls.result(b.get("type"))]
            if results:
                return results
            if result is not None or row.get("sourceToolAssistantUUID"):
                return [(0, "activity", cls.activity({}, result))]
            texts = [cls.prompt(b.get("text")) for _, b in blocks if b.get("type") in ("text", "Text")]
            return [(0, "user", "\n".join(t for t in texts if t))]

        parts = []
        # Block type, never words in a text block, determines visibility.
        for i, block in enumerate(body):
            kind = block.get("type") if isinstance(block, dict) else None
            if kind in ("text", "Text") and isinstance(block.get("text"), str):
                parts.append((i, "assistant", block["text"]))
            elif kind in cls.CALLS or cls.result(kind):
                parts.append((i, "activity", cls.activity(block, result)))
            elif kind not in ("thinking", "redacted_thinking", "image", "document") and flags is not None:
                flags.setdefault("warning", "history_unsupported")
        return parts
