"""One targeted operation per SSH channel. The identity helper is bundled by Rust."""
import base64
import fcntl
import json
import os
from pathlib import Path
import socket
import struct
import sys

DIRECTORY = Path.home() / ".config/herdr"
peer = None


def fail(code, message):
    # Only local constants go to stderr, never RPC payloads or exceptions.
    sys.exit(json.dumps(dict(code=code, message=message, detail=""), ensure_ascii=False))


def refuse():
    fail("target_changed", "目标助手、会话或终端已变化，请刷新后重新选择")


def call(method, **params):
    global peer
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as s:
        s.settimeout(5)
        s.connect(str(DIRECTORY / "herdr.sock"))
        current = struct.unpack("3i", s.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))
        if current[1] != os.geteuid() or peer not in (None, current):
            refuse()
        peer = current
        request = {"id": "mobile", "method": method, "params": params}
        s.sendall(json.dumps(request, ensure_ascii=False).encode("utf-8") + b"\n")
        with s.makefile("rb") as f:
            result = json.loads(f.readline(8 * 1024 * 1024))
    if result.get("id") != "mobile":
        refuse()
    if "error" in result:
        if result["error"].get("code") == "agent_blocked":
            fail("agent_blocked", "该面板正在等待确认，请先查看原始终端")
        fail("action_unconfirmed", "Herdr 未确认操作，请核对面板后再继续")
    return result["result"]


def verify(req):
    pid, tid, expected = req["pane"], req["terminal"], req.get("binding")
    p = call("pane.get", pane_id=pid)["pane"]
    if not pid or not tid or p["pane_id"] != pid or p.get("terminal_id") != tid:
        refuse()
    if req.get("focused") and not p.get("focused"):
        fail("focus_changed", "电脑端焦点已切换，请返回列表重新选择")
    # A preview names a physical terminal only. Its agent may have become
    # identifiable since the list refresh. Never downgrade a bound request.
    if req["action"] == "read" and "binding" in req and expected is None:
        return p
    if not expected:
        refuse()
    info = call("pane.process_info", pane_id=pid)["process_info"]
    if p.get("agent"):
        match = identity["resolve"](p, info)
        if not match or match["binding"] != expected:
            refuse()
    elif identity["shell_target"](p, info)[0] != expected:
        refuse()
    return p


def read_text(req):
    pane = req["pane"]
    before = verify(req)
    snap = call("pane.read", pane_id=pane, lines=req["lines"], source="recent_unwrapped",
                format="text", strip_ansi=True)["read"]
    if (snap["pane_id"] != pane or snap.get("terminal_id", req["terminal"]) != req["terminal"]
            or snap.get("agent", before.get("agent")) != before.get("agent")
            or not isinstance(snap["text"], str)):
        refuse()
    if verify(req).get("agent") != before.get("agent"):
        refuse()
    return snap["text"]


def perform(req):
    pane, action = req["pane"], req["action"]
    if action == "read":
        sys.stdout.buffer.write(read_text(req).encode("utf-8"))
        return
    if action == "check":
        verify(req)
        return
    # Cooperate with launch/finish. External desktop activity can still race
    # a Herdr RPC, so resolve the foreground process at the point of action.
    fd = os.open(DIRECTORY, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if action == "answer":
            answer_question(req)
            return
        p = verify(req)
        if not p.get("agent"):
            if action == "focus":
                call("pane.focus", pane_id=pane)
                verify(dict(req, focused=True))
                return
            # A shell command is never an agent prompt or a write to the
            # shared PTY. Send one complete line to this exact pane only.
            value = req.get("value")
            if (action != "prompt" or not isinstance(value, str) or not value.strip()
                    or not value.isprintable() or len(value.encode()) > 4096):
                fail("shell_command_invalid", "请发送不超过 4096 字节的单行命令，其他输入请使用原始终端")
            current = verify(req)
            info = call("pane.process_info", pane_id=pane)["process_info"]
            state = identity["shell_status"](current, info, call)
            if not state["shell_ready"] or state["binding"] != req["binding"]:
                fail("shell_not_ready", "未确认空闲命令行，请打开原始终端检查")
            latest = call("pane.process_info", pane_id=pane)["process_info"]
            if (latest["shell_pid"] != info["shell_pid"]
                    or latest["foreground_process_group_id"] != info["foreground_process_group_id"]
                    or identity["shell_target"](current, latest)[0] != req["binding"]):
                refuse()
            result = call("pane.send_input", pane_id=pane, text=value, keys=["enter"])
            if result.get("type") != "ok":
                fail("shell_unconfirmed", "命令结果未确认，请检查终端，避免重复发送")
            return
        # Waiting for confirmation is precisely when the raw terminal is
        # needed. Route explicitly, never retry a rejected agent operation.
        blocked = p.get("agent_status") == "blocked"
        if blocked:
            if action not in ("key", "focus"):
                fail("agent_blocked", "该面板正在等待确认，请先查看原始终端")
        else:
            agent = call("agent.get", target=pane)["agent"]
            if (agent["pane_id"] != pane or agent.get("terminal_id") != req["terminal"]
                    or agent.get("agent") != p["agent"] or agent.get("agent_status") == "blocked"):
                refuse()
        current = verify(req)
        if (current.get("agent") != p["agent"]
                or (current.get("agent_status") == "blocked") != blocked):
            refuse()
        if action == "prompt":
            call("agent.prompt", target=pane, text=req["value"])
        elif action == "paste":
            # Only agent.prompt accepts literal code indentation. A raw PTY
            # can interpret Tab as completion or as an interactive choice.
            if "\t" in req["value"]:
                fail("paste_tab", "仅粘贴时不支持 Tab，请改用发送或先转为空格")
            call("pane.send_input", pane_id=pane, text=req["value"], keys=[])
        elif action == "key":
            key = req["value"]
            page = {"pageup": "\x1b[5~", "pagedown": "\x1b[6~"}.get(key)
            if blocked:
                result = call("pane.send_input", pane_id=pane, text=page or "", keys=[] if page else [key])
                if result.get("type") != "ok":
                    fail("key_unconfirmed", "按键结果未确认，请检查终端，避免重复发送")
            elif page:
                call("pane.send_text", pane_id=pane, text=page)
            else:
                call("agent.send_keys", target=pane, keys=[key])
        elif action == "focus":
            if blocked:
                call("pane.focus", pane_id=pane)
                verify(dict(req, focused=True))
            else:
                call("agent.focus", target=pane)
        else:
            refuse()
    finally:
        os.close(fd)


def run(payload):
    try:
        perform(json.loads(base64.b64decode(payload, validate=True)))
    except BlockingIOError:
        fail("operation_busy", "会话正在执行其他操作，请等待完成后再试")
    except Exception:
        fail("action_failed", "无法核对目标或操作结果，请刷新后核对，避免重复发送")
