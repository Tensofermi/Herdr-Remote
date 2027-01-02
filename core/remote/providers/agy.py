"""AGY conversation layout, workspace metadata and public transcript format."""
import re


class Agy:
    AGENT, KIND, FOLDER = "agy", "gm", "Gemini"
    ENTRY = None
    RESUME = ("--conversation", "--resume", "-r")
    ROOT = ".gemini/antigravity-cli"
    PRESENCE = "presence"
    LOCK_SUFFIX = ".lock"
    CONVERSATIONS = "conversations"
    BRAIN = "brain"
    ANNOTATIONS = "annotations"
    ANNOTATION_LIMIT = 64 * 1024
    CONVERSATION_SCHEMA = {"trajectory_meta": "cascade_id", "parent_references": "",
                           "trajectory_metadata_blob": "data", "steps": "step_type status"}
    # Observed step / status pair used to qualify existing conversations.
    # Keep both exact matches until another layout has a matching fixture.
    QUALIFYING_STEP = (14, 3)
    WORKSPACE_TAG, URI_TAG, ROOT_URI_TAG = 1, 1, 7
    USER = ("USER_EXPLICIT", "USER_INPUT")
    PLANNER = ("MODEL", "PLANNER_RESPONSE")
    COMMAND = ("MODEL", "GENERIC")
    COMPLETE = "DONE"
    # Fast byte filters avoid decoding large unrelated internal records.
    USER_MARKER = ('"' + USER[1] + '"').encode()
    PLANNER_MARKER = ('"' + PLANNER[1] + '"').encode()
    REQUEST = re.compile(r"\s*<USER_REQUEST>(.*?)</USER_REQUEST>", re.S)

    @classmethod
    def transcript(cls, root, sid):
        return root / cls.BRAIN / sid / ".system_generated/logs/transcript_full.jsonl"

    @staticmethod
    def varint(buf, i):
        value = 0
        for shift in range(0, 64, 7):
            if i >= len(buf):
                break
            b = buf[i]
            i += 1
            value |= (b & 127) << shift
            if b < 128:
                return value, i
        raise ValueError("invalid varint")

    @classmethod
    def fields(cls, buf, tag):
        # Only length-delimited workspace fields are needed from AGY's protobuf.
        i, out = 0, []
        while i < len(buf):
            key, i = cls.varint(buf, i)
            wire = key & 7
            if key < 8:
                raise ValueError("invalid field")
            if wire == 2:
                size, i = cls.varint(buf, i)
                if key >> 3 == tag:
                    out.append(buf[i:i + size])
                i += size
            elif wire == 0:
                _, i = cls.varint(buf, i)
            elif wire in (1, 5):
                i += 8 if wire == 1 else 4
            else:
                raise ValueError("unsupported field")
            if i > len(buf):
                raise ValueError("truncated metadata")
        return out

    @classmethod
    def eligible(cls, db, sid, wanted):
        if db.execute("SELECT cascade_id FROM trajectory_meta LIMIT 2").fetchall() != [(sid,)]:
            return False
        if db.execute("SELECT 1 FROM parent_references LIMIT 1").fetchone():
            return False
        meta, = db.execute("SELECT data FROM trajectory_metadata_blob LIMIT 2").fetchall()
        # Workspace URI appears both at 1.1 and 7. Both must match the launch directory.
        workspace, = cls.fields(meta[0], cls.WORKSPACE_TAG)
        if cls.fields(workspace, cls.URI_TAG) != [wanted] or cls.fields(meta[0], cls.ROOT_URI_TAG) != [wanted]:
            return False
        return bool(db.execute("SELECT 1 FROM steps WHERE step_type=? AND status=? LIMIT 1",
                               cls.QUALIFYING_STEP).fetchone())

    @classmethod
    def prompt(cls, text):
        # The first turn may include system context after the request envelope.
        if (not isinstance(text, str) or text.count("<USER_REQUEST>") != 1
                or text.count("</USER_REQUEST>") != 1):
            return ""
        request = cls.REQUEST.match(text)
        return request[1].strip() if request else ""

    @staticmethod
    def command(call):
        # Match only the executable, operation and a well-known agent prefix.
        # The result is composed exclusively of fixed labels, never arguments.
        args = call.get("args")
        line = args.get("CommandLine") if isinstance(args, dict) else None
        if call.get("name") == "run_command" and isinstance(line, str):
            match = re.match(r"^herdr agent (get|read|send|prompt|start|wait) (codex|claude|agy)(?=[-_\s]|$)", line)
            if match:
                verb = {"get": "检查", "read": "查看", "send": "联系", "prompt": "联系",
                        "start": "启动", "wait": "等待"}[match[1]]
                return verb + " " + {"codex": "Codex", "claude": "Claude", "agy": "Gemini"}[match[2]]
        return Agy.tool(call["name"])

    @staticmethod
    def tool(name):
        # Never derive labels from args, payloads, or custom MCP server names.
        if not isinstance(name, str) or not re.fullmatch(r"[a-z][a-z0-9_]{0,63}", name):
            return "调用工具"
        return "调用 " + ("MCP 工具" if name.startswith("mcp_") else name)
