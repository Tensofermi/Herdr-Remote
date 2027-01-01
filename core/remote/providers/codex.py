"""Codex CLI disk schema. Keep state and history versions independent."""


class Codex:
    AGENT, KIND, FOLDER = "codex", "cx", "Codex"
    ENTRY = "/@openai/codex/bin/codex.js"
    RESUME = ("resume",)
    ROOT = ".codex"
    STATE = "state_5.sqlite"
    STATE_PATTERN = "state_*.sqlite"
    HISTORY = "thread_history_1.sqlite"
    WRITERS = "thread-writer-locks"
    SESSIONS = "sessions"
    LOCK_SUFFIX = ".lock"
    STATE_SCHEMA = {
        "threads": "id name title first_user_message created_at_ms updated_at_ms rollout_path "
                   "cwd originator thread_source archived agent_role agent_path attached_thread_parent_id"
    }
    HISTORY_SCHEMA = {"thread_items": "thread_id item_type item_json rollout_ordinal"}

    # Catalog and identity must have exactly the same definition of an
    # eligible thread. Each query projects only columns its schema requires.
    THREADS = """ FROM threads WHERE cwd=? AND originator='codex-tui' AND thread_source='user'
                   AND archived=0 AND agent_role IS NULL AND agent_path IS NULL
                   AND attached_thread_parent_id IS NULL"""
    IDENTITY = ("SELECT id, name, title, created_at_ms, rollout_path" + THREADS +
                " ORDER BY updated_at_ms DESC")
    CATALOG = "SELECT id, name, first_user_message, created_at_ms, updated_at_ms, rollout_path" + THREADS
    # Optional projection for the sidebar only. Older history schemas still
    # support the conversation reader even when they have no message clock.
    LAST_MESSAGE = """SELECT created_at_ms FROM thread_items WHERE thread_id=?
                      AND item_type IN ('userMessage','agentMessage')
                      ORDER BY rollout_ordinal DESC LIMIT 1"""
    VISIBLE = """SELECT item_json FROM thread_items WHERE thread_id=?
                  AND item_type IN ('userMessage','agentMessage')
                  ORDER BY rollout_ordinal DESC LIMIT 8"""

    ACTIVITIES = {
        "commandExecution": "命令执行", "fileChange": "文件修改", "webSearch": "网页搜索",
        "imageView": "查看图片", "imageGeneration": "图片生成", "mcpToolCall": "MCP 工具",
        "dynamicToolCall": "工具调用", "collabAgentToolCall": "协作任务",
    }

    @classmethod
    def rollout(cls, root, path, sid):
        return root / cls.SESSIONS in path.parents and path.name.endswith("-" + sid + ".jsonl")

    @classmethod
    def items(cls, db, sid, outline):
        kinds = ("userMessage",) if outline else ("userMessage", "agentMessage", *cls.ACTIVITIES)
        sql = ("SELECT rollout_ordinal,item_type,item_json FROM thread_items WHERE thread_id=? AND item_type IN ("
               + ",".join("?" for _ in kinds) + ") ORDER BY rollout_ordinal DESC")
        return db.execute(sql, (sid, *kinds))

    @classmethod
    def activity(cls, kind, msg):
        # Never include shell arguments, tool payloads, environment or reasoning.
        name = cls.ACTIVITIES[kind]
        status = msg.get("status")
        if status in ("failed", "error", "declined", "cancelled", "aborted") or msg.get("error"):
            return name + " · 未成功"
        if status in ("inProgress", "running", "pending", "started"):
            return name + " · 进行中"
        if type(msg.get("exitCode")) is int and msg["exitCode"]:
            return name + " · 退出码 " + str(msg["exitCode"])
        return name + (" · 已完成" if status in ("completed", "done", "success") else "")
