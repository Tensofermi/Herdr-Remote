"""Runs only via SSH stdin. No persistent helper, control socket or command
line supplied by the phone. The protected operations target Herdr 0.9.5.
"""
import base64
import fcntl
import json
import os
from pathlib import Path
import re
import secrets
import shlex
import socket
import struct
import sys
import time

HOME = Path.home()
SOCKET = HOME / ".config/herdr/herdr.sock"
KINDS = ("gm", "cc", "cx")
SESSION = re.compile(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}")
LABEL = re.compile(r"CD-(gm|cc|cx)-[0-9a-f]{16}")
PEER = None

# Only these messages can leave the service, even if a daemon, adapter or
# exception supplies its own reason. Keep the codes stable across translations.
CLOSE_REASONS = {
    "split_tab": "标签中有分屏，请先在电脑上核对布局。",
    "last_tab": "这是工作区最后一个标签。请先在此工作区新建会话。",
    "shell_not_ready": "未确认空闲的 Bash 提示符，请先在原始终端检查。",
    "shell_foreground": "终端仍有前台任务，请先在原始终端检查。",
    "shell_jobs": "终端有后台或已暂停的任务，请先在原始终端检查 jobs。",
}
ERRORS = {
    **CLOSE_REASONS,
    "pane_changed": "面板信息已变化，请刷新列表",
    "service_changed": "Herdr 服务已变化，请刷新",
    "action_unconfirmed": "Herdr 未确认操作，请先刷新，不要重复提交",
    "foreign_pane": "只允许管理本机创建的面板",
    "shell_unverified": "无法核对终端进程，请刷新后重试",
    "launch_conflict": "启动请求已使用，请刷新列表",
    "session_reserved": "该会话已在手机创建的标签中，请打开原面板",
    "launch_invalid": "无效的启动请求",
    "model_unavailable": "不支持该模型或强度，请重新选择",
    "model_invalid": "模型参数无效",
    "workspace_unavailable": "助手工作目录不存在、无权限或包含符号链接，请检查服务器设置",
    "resume_unverified": "无法确认该历史会话已空闲且属于当前目录，请刷新",
    "close_unsafe": "面板忙碌、存在分屏或归属不明，已拒绝关闭",
    "session_changed": "会话已变化，请刷新后再关闭",
    "name_invalid": "共享名称无效，请输入最多 64 个字符的单行文字",
    "name_changed": "会话已变化，请重新选择后再命名",
    "name_unavailable": "无法确认共享名称，请刷新并检查远端存储权限",
    "shell_changed": "终端状态已变化，请重新检查",
    "close_unconfirmed": "关闭结果未确认，请刷新列表核对",
    "operation_unsupported": "不支持的操作",
    "operation_busy": "已有会话操作正在进行，请先刷新",
    "management_unconfirmed": "无法确认会话状态，请刷新列表，不要重复操作",
}


def fail(code):
    if code not in ERRORS:
        code = "management_unconfirmed"
    sys.exit(json.dumps(dict(code=code, message=ERRORS[code], detail=""), ensure_ascii=False))


class Refused(Exception):
    pass


def require(condition, code="pane_changed"):
    if not condition:
        raise Refused(code)


def call(method, **params):
    """One request per connection. Abort if the server changed mid-operation."""
    global PEER
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as s:
        s.settimeout(5)
        s.connect(str(SOCKET))
        peer = struct.unpack("3i", s.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))
        require(peer[1] == os.geteuid() and PEER in (None, peer), "service_changed")
        PEER = peer
        message = {"id": "mobile", "method": method, "params": params}
        s.sendall(json.dumps(message).encode("utf-8") + b"\n")
        with s.makefile("rb") as stream:
            reply = json.loads(stream.readline(8 * 1024 * 1024))
    require(reply.get("id") == "mobile" and "result" in reply, "action_unconfirmed")
    return reply["result"]


def snapshot():
    return call("session.snapshot")["snapshot"]


def one(items, key, value):
    matches = [item for item in items if item.get(key) == value]
    require(len(matches) == 1)
    return matches[0]


def initial_env(pid):
    # Only keep our own launch fields, never print/export process environments.
    prefix = (b"CDM_", b"HERDR_PANE_ID=", b"HERDR_WORKSPACE_ID=", b"HERDR_TAB_ID=")
    data = Path("/proc", str(pid), "environ").read_bytes()
    return dict(entry.decode("ascii").split("=", 1)
                for entry in data.split(b"\0") if entry.startswith(prefix))


REQUEST = re.compile(r"[0-9a-f]{32}")
# First actual interactive prompt, not a sleep or an empty process list.
# Keep any shell hooks appended by .bashrc. Markers are read-only descriptors
# on this Bash's own /proc directories and disappear when it exits.
PROMPT = 'if [[ -z ${CDM_READY-} && -z ${CDM_SENT-} ]]; then exec {CDM_READY}</proc/self; fi'


def marker(root, name):
    target = str(root / name) if name else str(root)
    for fd in root.joinpath("fd").iterdir():
        try:
            if os.readlink(fd) == target:
                return True
        except FileNotFoundError:
            continue
    return False


def binding_fields(pane, current):
    if current:
        pane.update(binding=current["binding"], processBinding=current["processBinding"])
        if current["sid"]:
            pane["sessionId"] = current["sid"]


def checked_info(pane):
    info = call("pane.process_info", pane_id=pane["pane_id"])["process_info"]
    require(info["pane_id"] == pane["pane_id"])
    return info


def inspect(snap, pane, device, info, current, label=None):
    """Return ownership and safe action state, never trust a display label alone."""
    wid, tab, pid = pane["workspace_id"], pane["tab_id"], pane["pane_id"]
    t = one(snap["tabs"], "tab_id", tab)
    match = LABEL.fullmatch(t.get("label", ""))
    require(match and (label is None or match[0] == label) and t["workspace_id"] == wid)
    kind = match[1]
    provider = identity["PROVIDERS"][kind]
    agent = provider.AGENT
    shell = info["shell_pid"]
    require(type(shell) is int and shell > 1)
    env = initial_env(shell)
    require(env.get("CDM_DEVICE") == device and env.get("CDM_TAG") == match[0]
            and env.get("HERDR_WORKSPACE_ID") == wid and env.get("HERDR_TAB_ID") == tab
            and env.get("HERDR_PANE_ID") == pid, "foreign_pane")
    status = {"managed": kind, "shell": shell, "empty": False, "running": False,
              "can_close": False, "label": match[0], "revision": pane.get("revision"),
              "shellStart": identity["start"](shell), "state": "unconfirmed"}
    root = Path("/proc", str(shell))
    if REQUEST.fullmatch(env.get("CDM_REQUEST", "")):
        status["requestId"] = env["CDM_REQUEST"]
        if not marker(root, "task") and not pane.get("agent"):
            status["state"] = "not_sent"
    cwd = identity["work_dir"](kind)
    # Older receipts predate custom directories and only authorise the default.
    if env.get("CDM_CWD"):
        if env["CDM_CWD"] != identity["digest"](str(cwd)):
            return status
    elif cwd != HOME / provider.FOLDER:
        return status
    if not identity["available_dir"](cwd):
        return status
    directory = str(cwd)
    if (t["pane_count"] != 1 or sum(p["tab_id"] == tab for p in snap["panes"]) != 1
            or pane.get("cwd") != directory or pane.get("foreground_cwd") != directory):
        return status
    group = info["foreground_processes"]
    if not group or not root.joinpath("cwd").samefile(directory):
        return status
    children = root.joinpath("task", str(shell), "children").read_text().split()
    # This marker permits initial dispatch only. A returned shell needs its
    # own live foreground, TTY and prompt checks before it can be closed.
    if (not pane.get("agent") and len(group) == 1 and group[0]["pid"] == shell
            and info.get("foreground_process_group_id") == shell
            and group[0]["name"] == "bash" and group[0].get("cwd") == directory
            and not children and pane.get("agent_status") not in ("working", "blocked")
            and status["state"] == "not_sent" and marker(root, "")):
        status["empty"] = True
    elif pane.get("agent") == agent and current and current["cwd"] == directory:
        process = current["pid"]
        launched = initial_env(process).get("CDM_RUN") == match[0]
        status["running"] = launched and (not env.get("CDM_RESUME") or env["CDM_RESUME"] == current["sid"])
        # /resume inside a running TUI can switch from A to B. A retry of
        # the original request cannot claim success or close B. A fresh
        # selection of the verified B in the list can still use B normally.
        status["switched"] = launched and not status["running"] and bool(current["sid"])
        status["pid"] = process
        status["binding"] = current["binding"]
        foreground = info["foreground_process_group_id"]
        if status["running"]:
            status["state"] = "ready"
        status["can_close"] = (status["running"] and pane.get("agent_status") in ("idle", "done")
                               and os.getpgid(process) == foreground and bool(children)
                               and all(os.getpgid(int(c)) == foreground for c in children)
                               and sum(item["workspace_id"] == wid for item in snap["tabs"]) >= 2)
    return status


def inspect_current(snap, pane, device, label=None):
    info = checked_info(pane)
    return inspect(snap, pane, device, info, identity["resolve"](pane, info), label)


def layout_reason(snap, pane):
    tab = one(snap["tabs"], "tab_id", pane["tab_id"])
    require(tab["workspace_id"] == pane["workspace_id"])
    if tab["pane_count"] != 1 or sum(p["tab_id"] == pane["tab_id"] for p in snap["panes"]) != 1:
        return CLOSE_REASONS["split_tab"]
    if sum(t["workspace_id"] == pane["workspace_id"] for t in snap["tabs"]) < 2:
        return CLOSE_REASONS["last_tab"]
    return ""


def shell_panel(snap, pane, info):
    try:
        state = identity["shell_status"](pane, info, call)
    except (OSError, ValueError, KeyError, TypeError):
        raise Refused("shell_unverified")
    reason = layout_reason(snap, pane)
    if reason:
        state.update(can_close=False, close_reason=reason)
    return state


def panes(device):
    snap = snapshot()
    marked = {t["tab_id"] for t in snap["tabs"] if LABEL.fullmatch(t.get("label", ""))}
    for p in snap["panes"]:
        for field in ("managed", "can_close", "launchState", "requestId", "sessionId", "updatedAt",
                      "binding", "processBinding", "identityReason", "shell", "shell_ready", "close_reason"):
            p.pop(field, None)
        try:
            info = checked_info(p)
            current = identity["resolve"](p, info, diagnostic=p, listing=True)
            binding_fields(p, current)
            if not p.get("agent"):
                p.update(shell_panel(snap, p, info))
            elif p.get("agent_status") in ("working", "busy", "blocked"):
                p["close_reason"] = "助手仍在工作或等待确认，请先处理当前任务。"
            elif reason := layout_reason(snap, p):
                p["close_reason"] = reason
            if p["tab_id"] in marked:
                status = inspect(snap, p, device, info, current)
                p["managed"] = status["managed"]
                if status.get("requestId"):
                    # The original wrapper returned. A manually relaunched
                    # agent is usable but cannot acknowledge the old request.
                    if not (current and not status["running"] and
                            marker(Path("/proc", str(status["shell"])), "fd")):
                        p.update(requestId=status["requestId"],
                                 launchState="ready" if status.get("switched") else status["state"])
                if status["can_close"]:
                    p["can_close"] = True
        except (Refused, OSError, KeyError, TypeError, ValueError):
            if p.get("agent") and not p.get("binding"):
                p.setdefault("identityReason", "暂时无法核对面板的前台进程")
    attach_names(snap["panes"])
    return {"id": "mobile", "result": {"type": "pane_list", "panes": snap["panes"]}}


def launch_result(pane, request_id, state):
    return {"paneId": pane["pane_id"], "terminalId": pane["terminal_id"],
            "requestId": request_id, "state": state, "pending": state != "ready"}


def existing(snap, device, request_id, signature, kind, session):
    # An acknowledgement can be lost after tab.create or pane.send_input.
    # The initial shell environment is our receipt for the life of the tab.
    # Even a renamed tab must not trigger a second launch.
    duplicates = []
    reserved = False
    for pane in snap["panes"]:
        info = checked_info(pane)
        env = initial_env(info["shell_pid"])
        if env.get("CDM_DEVICE") == device and env.get("CDM_REQUEST") == request_id:
            require(env.get("CDM_OPTIONS") == signature, "launch_conflict")
            current = identity["resolve"](pane, info)
            status = inspect(snap, pane, device, info, current)
            duplicates.append(launch_result(pane, request_id, status["state"]))
        if session and env.get("CDM_RESUME") == session and env.get("CDM_TAG", "").startswith("CD-" + kind + "-"):
            root = Path("/proc", str(info["shell_pid"]))
            # Fully returned wrappers or commands that never reached Bash
            # cannot keep a historical session reserved forever.
            if (not env.get("CDM_REQUEST") or (marker(root, "task") and not marker(root, "fd"))):
                if (not env.get("CDM_REQUEST") and not pane.get("agent")
                        and identity["shell_status"](pane, info, call)["can_close"]):
                    # Legacy wrappers have no completion FD. A verified prompt
                    # releases this reservation, not the fresh catalog checks.
                    continue
                current = identity["resolve"](pane, info)
                if (current and current["sid"] and current["sid"] != session
                        and pane.get("agent") == identity["PROVIDERS"][kind].AGENT
                        and initial_env(current["pid"]).get("CDM_RUN") == env["CDM_TAG"]
                        and time.time() - int(env.get("CDM_CREATED", "0")) >= 15):
                    continue
                reserved = True
    require(len(duplicates) <= 1)
    if duplicates:
        return duplicates[0]
    require(not reserved, "session_reserved")


def launch(device, workspace, kind, session, catalog, models, request_id, model, effort):
    require(kind in KINDS and re.fullmatch(r"w[A-Za-z0-9]{1,32}", workspace))
    require(isinstance(request_id, str) and REQUEST.fullmatch(request_id), "launch_invalid")
    provider = identity["PROVIDERS"][kind]
    cwd = identity["work_dir"](kind)
    # Keep old request IDs idempotent for the three original directories.
    extra = [] if cwd == HOME / provider.FOLDER else [str(cwd)]
    signature = identity["digest"](workspace, kind, session, model, effort, *extra)
    before = snapshot()
    previous = existing(before, device, request_id, signature, kind, session)
    if previous:
        return previous
    one(before["workspaces"], "workspace_id", workspace)
    try:
        flags = models["model_args"](kind, model, effort)
    except ValueError:
        raise Refused("model_unavailable")
    require(isinstance(flags, list) and len(flags) <= 16 and all(
        isinstance(a, str) and a.isprintable() and 0 < len(a) <= 512 for a in flags), "model_invalid")
    resume = provider.RESUME[0]
    require(identity["available_dir"](cwd), "workspace_unavailable")
    if session is not None:
        require(SESSION.fullmatch(session) and catalog["validate_resume"](kind, session) is True,
                "resume_unverified")
    label = "CD-" + kind + "-" + secrets.token_hex(8)
    fresh = call("tab.create", workspace_id=workspace, cwd=str(cwd), label=label,
                 focus=False, env={"CDM_DEVICE": device, "CDM_TAG": label, "CDM_REQUEST": request_id,
                                   "CDM_CWD": identity["digest"](str(cwd)),
                                   "CDM_OPTIONS": signature, "CDM_RESUME": session or "",
                                   "CDM_CREATED": str(int(time.time())),
                                   "PROMPT_COMMAND": PROMPT})
    root, tab = fresh["root_pane"], fresh["tab"]
    tid, pid, terminal = tab["tab_id"], root["pane_id"], root["terminal_id"]
    require(tab["workspace_id"] == workspace == root["workspace_id"]
            and root["tab_id"] == tid and tab["label"] == label and tab["pane_count"] == 1
            and not any(x["tab_id"] == tid for x in before["tabs"])
            and not any(x["pane_id"] == pid or x["terminal_id"] == terminal for x in before["panes"]))
    unsent = launch_result(root, request_id, "not_sent")

    def verify():
        snap = snapshot()
        p = one(snap["panes"], "pane_id", pid)
        require(p["terminal_id"] == terminal and p["tab_id"] == tid and p["workspace_id"] == workspace)
        status = inspect_current(snap, p, device, label)
        require(status.get("requestId") == request_id)
        return p, status

    deadline = time.monotonic() + 4
    previous = None
    while time.monotonic() < deadline:
        time.sleep(0.2)
        try:
            p, status = verify()
        except (OSError, KeyError, TypeError, ValueError, Refused):
            return unsent
        if p["focused"] or p.get("agent"):
            return unsent
        if status["empty"] and previous == status:
            break
        previous = status if status["empty"] else None
    else:
        return unsent
    if session:
        # Startup can take seconds. Re-check for a concurrent desktop
        # resume and any change to this fresh shell before sending input.
        try:
            if catalog["validate_resume"](kind, session) is not True:
                return unsent
            p, status = verify()
            if p["focused"] or previous != status:
                return unsent
        except (OSError, KeyError, TypeError, ValueError, Refused):
            return unsent
    # Do not retry if the socket acknowledgement is lost. The sent/done
    # descriptors distinguish a wrapper in flight from one that has returned.
    args = [kind] + ([resume, session] if session is not None else []) + flags
    command = ('exec {CDM_SENT}</proc/self/task && exec {CDM_READY}<&- && '
               + f'declare -F {kind} >/dev/null && CDM_RUN="$CDM_TAG" ' + shlex.join(args)
               + '; exec {CDM_DONE}</proc/self/fd')
    pending = launch_result(root, request_id, "unconfirmed")
    try:
        call("pane.send_input", pane_id=pid, text=command, keys=["enter"])
    except (OSError, KeyError, TypeError, ValueError, Refused):
        return pending
    deadline = time.monotonic() + 4
    while time.monotonic() < deadline:
        time.sleep(0.3)
        try:
            _, status = verify()
        except (OSError, KeyError, TypeError, ValueError, Refused):
            return pending
        if status["running"]:
            return launch_result(root, request_id, "ready")
    return pending


def finish(device, pane_id, terminal_id, binding):
    require(isinstance(binding, str) and re.fullmatch("[0-9a-f]{64}", binding))
    previous = None
    for _ in range(2):
        if previous is not None:
            time.sleep(0.2)
        snap = snapshot()
        pane = one(snap["panes"], "pane_id", pane_id)
        require(pane["terminal_id"] == terminal_id)
        if pane.get("agent"):
            status = inspect_current(snap, pane, device)
        else:
            status = shell_panel(snap, pane, checked_info(pane))
        if not status["can_close"]:
            code = next((k for k, text in CLOSE_REASONS.items()
                         if text == status.get("close_reason")), "close_unsafe")
            raise Refused(code)
        require(status.get("binding") == binding, "session_changed")
        require(previous is None or previous == status)
        previous = status
    # Last read after process inspection. Herdr 0.9.5 has no conditional
    # close. The shared action lock also excludes input from this client.
    final = snapshot()
    latest = one(final["panes"], "pane_id", pane_id)
    require(latest == pane and (not pane.get("agent") or latest.get("agent_status") in ("idle", "done")))
    require(one(final["tabs"], "tab_id", pane["tab_id"]) == one(snap["tabs"], "tab_id", pane["tab_id"]))
    require(sum(t["workspace_id"] == pane["workspace_id"] for t in final["tabs"]) >= 2)
    require(sum(p["tab_id"] == pane["tab_id"] for p in final["panes"]) == 1)
    require(not layout_reason(final, latest))
    if not latest.get("agent"):
        require(shell_panel(final, latest, checked_info(latest)) == previous,
                "shell_changed")
    result = call("pane.close", pane_id=pane_id)
    require(result.get("type") == "ok" and
            not any(p["terminal_id"] == terminal_id for p in snapshot()["panes"]),
            "close_unconfirmed")
    return {}


def helper(name, source):
    # Only the compiled-in Python modules are passed here. The separate
    # request payload is always parsed as data, never as code.
    namespace = {"__name__": name, "identity": identity}
    if source:
        exec(compile(base64.b64decode(source, validate=True), name + ".py", "exec"), namespace)
    return namespace


def run(payload, source, model_source):
    try:
        req = json.loads(base64.b64decode(payload, validate=True))
        device, op = req["device"], req["op"]
        require(re.fullmatch(r"SHA256:[A-Za-z0-9+/]{43}", device))
        try:
            identity["set_work_dirs"](req.get("workDirs", {}))
        except ValueError:
            raise Refused("workspace_unavailable")
        catalog = helper("herdr_catalog", source)
        models = helper("herdr_models", model_source)
        if op == "panes":
            result = panes(device)
        elif op == "catalog":
            require(req["kind"] in KINDS)
            result = catalog["catalog_reply"](req["kind"])
            attach_names(result["sessions"], req["kind"])
        elif op == "rename":
            result = rename(req)
        elif op == "models":
            require(req["kind"] in KINDS)
            result = {"models": models["models"](req["kind"])}
        else:
            # Serialize management actions without leaving a lock file behind.
            fd = os.open(SOCKET.parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                if op == "launch":
                    require(req["kind"] in KINDS)
                    result = launch(device, req["workspace"], req["kind"], req["session"], catalog, models,
                                    req["requestId"], req.get("model"), req.get("effort"))
                elif op == "finish":
                    result = finish(device, req["pane"], req["terminal"], req["binding"])
                else:
                    raise Refused("operation_unsupported")
            finally:
                os.close(fd)
        print(json.dumps(result, ensure_ascii=False, separators=(",", ":")))
    except Refused as error:
        fail(str(error))
    except BlockingIOError:
        fail("operation_busy")
    except Exception:
        fail("management_unconfirmed")
