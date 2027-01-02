"""One SSH login, one read-only dispatcher. EOF ends the interpreter.

Only the initial client bundle is compiled. Every subsequent line is data.
The notification socket is a wake-up hint only. Every snapshot resolves its
own identities and opens fresh RPC connections, even for the same pane.
"""
import hashlib
import json
import os
import re
import socket
import struct
import sys
import time


class StatusWatch:
    """One read-only Herdr subscription per interpreter, never a write target.

    Protocol 22 events lack a terminal, process, session or sequence number.
    They can wake a fresh snapshot, but never replace its status. For very short
    tasks the focused pane goes working -> idle without a persistent done.
    """

    KIND = "pane.agent_status_changed"

    def __init__(self):
        self.sock = None
        self.targets = {}
        self.peer = None
        self.tail = b""
        self.checked = 0
        self.message_times = {}  # Display metadata only, scoped to this SSH reader.

    def close(self):
        if self.sock:
            self.sock.close()
        self.sock = self.peer = None
        self.tail = b""
        self.targets = {}

    def subscribe(self, path, peer, ids):
        self.sock = socket.socket(socket.AF_UNIX)
        self.sock.settimeout(0.5)
        self.sock.connect(str(path))
        other = struct.unpack("3i", self.sock.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))
        if other != peer or other[1] != os.geteuid():
            raise ValueError()
        params = {"subscriptions": [{"type": self.KIND, "pane_id": key} for key in ids]}
        request = {"id": "watch", "method": "events.subscribe", "params": params}
        self.sock.sendall(json.dumps(request).encode() + b"\n")
        while b"\n" not in self.tail:
            chunk = self.sock.recv(4096)
            if not chunk or len(self.tail) >= 4096:
                raise ValueError()
            self.tail += chunk
        line, self.tail = self.tail.split(b"\n", 1)
        if json.loads(line) != {"id": "watch", "result": {"type": "subscription_started"}}:
            raise ValueError()
        self.sock.setblocking(False)
        self.peer = peer
        self.checked = time.monotonic()

    def changes(self):
        """Nonblocking and bounded. Lost stream or backlog => full resync."""
        if not self.sock or time.monotonic() - self.checked > 5:
            self.close()
            return None
        changes = {}
        try:
            while True:
                try:
                    chunk = self.sock.recv(16384)
                except BlockingIOError:
                    break
                if not chunk or len(self.tail) + len(chunk) > 65536:
                    raise ValueError()
                self.tail += chunk
            *lines, self.tail = self.tail.split(b"\n")
            for line in lines:
                event = json.loads(line)
                data = event["data"]
                key = data["pane_id"]
                if event["event"] != self.KIND or key not in self.targets:
                    raise ValueError()
                changes.setdefault(key, []).append((data["agent"], data["agent_status"]))
            self.checked = time.monotonic()
            return changes
        except (OSError, KeyError, TypeError, ValueError, RecursionError):
            self.close()
            return None

    def update(self, scope, result, changes):
        # The fingerprint is for display continuity only. No process info,
        # binding, session ID or authorized target is retained by this helper.
        targets = {}
        for row in result["panes"]:
            row.pop("just_finished", None)
            key, agent = row["pane_id"], row.get("agent")
            token = None
            if agent and row.get("binding") and row.get("processBinding"):
                fields = [row["terminal_id"], agent, row["binding"], row["processBinding"]]
                token = hashlib.sha256(json.dumps(fields).encode()).digest()
            targets[key] = token
            events = (changes or {}).get(key, [])
            if (token and self.peer == scope["PEER"] and self.targets.get(key) == token
                    and row.get("agent_status") == "idle" and len(events) >= 2
                    and events[-2:] == [(agent, "working"), (agent, "idle")]):
                row["just_finished"] = True
        if not targets or self.peer != scope["PEER"] or targets.keys() != self.targets.keys():
            self.close()
            if targets:
                try:
                    self.subscribe(scope["SOCKET"], scope["PEER"], targets)
                except (OSError, ValueError, TypeError, RecursionError):
                    self.close()
        self.targets = targets
        result["watching"] = self.sock is not None


def dispatch(programs, request, watch):
    operation = request["op"]
    args = request["args"]
    if operation not in ("panes", "probe", "history", "read", "question", "guard") or not isinstance(args, list):
        raise ValueError()
    if operation in ("panes", "probe"):
        if len(args) != 1 or not re.fullmatch(r"SHA256:[A-Za-z0-9+/]{43}", args[0]):
            raise ValueError()
        changes = watch.changes()
        if operation == "probe" and changes == {}:
            return None
        operation = "panes"
    library = {"__name__": "herdr_identity"}
    exec(programs["identity"], library)
    scope = {"__name__": "herdr_" + operation, "identity": library}
    exec(programs["read" if operation in ("question", "guard") else operation], scope)
    if operation in ("question", "guard"):
        pane, terminal, agent, binding = args
        target = dict(pane=pane, terminal=terminal, agent=agent, binding=binding or None)
        if operation == "guard":
            return scope["panel_guard"](target)[0]
        return scope["live_question"](target)
    if operation == "panes":
        library["MESSAGE_TIMES"] = watch.message_times
        if "workDirs" in request:
            library["set_work_dirs"](request["workDirs"])
        reply = scope["panes"](args[0])
        if "result" in reply:
            watch.update(scope, reply["result"], changes)
        return reply
    if operation == "read":
        pane, terminal, binding, lines = args
        if not (1 <= int(lines) <= 10000):
            raise ValueError()
        # Never pass a caller-selected action into perform() on this channel.
        return scope["read_text"]({"action": "read", "pane": pane, "terminal": terminal,
                                   "binding": binding or None, "lines": int(lines)})
    return scope["query"](args)


def serve(sources, stream, out):
    programs = {key: compile(source, key + ".py", "exec") for key, source in sources.items()}
    watch = StatusWatch()
    try:
        run(programs, stream, out, watch)
    finally:
        watch.close()


def run(programs, stream, out, watch):
    for line in iter(lambda: stream.readline(4097), b""):
        if len(line) > 4096 or not line.endswith(b"\n"):
            return
        request = json.loads(line)
        number = request["id"]
        if type(number) is not int or number < 1:
            return
        try:
            result = dispatch(programs, request, watch)
            reply = "+" + json.dumps(result, ensure_ascii=False, separators=(",", ":"), allow_nan=False)
        except SystemExit as exc:
            if request["op"] in ("read", "question", "guard"):
                reply = "-" + str(exc)
            else:
                reply = "-" + json.dumps({"code": "history_changed", "message": str(exc)}, ensure_ascii=False)
        except OSError:
            reply = '-{"code":"reader_io","message":"无法访问 Herdr，请检查服务和权限"}'
        except Exception:
            reply = '-{"code":"reader_schema","message":"无法解析会话，请运行服务器自检"}'
        out.write((reply[0] + str(number) + " " + reply[1:] + "\n").encode("utf-8", "replace"))
        out.flush()


if __name__ == "__main__":
    serve(sources, sys.stdin.buffer, sys.stdout.buffer)
