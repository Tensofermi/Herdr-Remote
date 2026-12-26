"""Read-only, bounded compatibility samples. Loaded with the identity helpers.

Only fixed summaries and a strictly parsed Herdr version cross the SSH channel.
No shell initialization, harness launch, database migration or terminal input.
"""
import itertools
import json
import os
from pathlib import Path
import re
import socket
import sqlite3
import struct
import subprocess
import time


def version():
    exe = os.environ.get("HERDR_EXE", "")
    if not exe.startswith("/") or Path(exe).name != "herdr":
        return "error", "missing_executable", "未配置 Herdr 可执行程序"
    try:
        result = subprocess.run([exe, "--version"], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                stderr=subprocess.DEVNULL, timeout=2, check=False)
    except FileNotFoundError:
        return "error", "missing_executable", "找不到 Herdr 可执行程序"
    except subprocess.TimeoutExpired:
        return "unknown", "version_unknown", "无法识别 Herdr 版本"
    match = re.fullmatch(rb"(?:herdr\s+)?v?([0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3})",
                         result.stdout.strip(), re.I)
    if result.returncode or not match:
        return "unknown", "version_unknown", "无法识别 Herdr 版本"
    number = match[1].decode("ascii")
    if number != "0.9.5":
        return "warn", "untested_version", f"Herdr {number}，当前适配基于 0.9.5"
    return "ok", "known_version", "Herdr 0.9.5"


def recent(directory, pattern):
    """Bound directory traversal, including in homes with extensive history."""
    try:
        resolved = directory.resolve(strict=True)
    except FileNotFoundError:
        return None
    if resolved != directory:
        raise PermissionError()
    files = (p for p in itertools.islice(directory.iterdir(), 256) if re.fullmatch(pattern, p.name))
    return max(files, key=lambda p: p.lstat().st_mtime_ns, default=None)


def size(path):
    """Distinguish a missing sample from one we cannot safely inspect."""
    try:
        return identity["regular"](path).st_size
    except FileNotFoundError:
        return None
    except ValueError:
        raise PermissionError() from None


def workspace_metadata(db):
    """Check the same two URI tags used for resume, without exposing either URI."""
    provider = identity["Agy"]
    rows = db.execute("SELECT typeof(data), length(data), CASE WHEN typeof(data)='blob' AND "
                      "length(data)<=262144 THEN data END FROM trajectory_metadata_blob LIMIT 2").fetchall()
    if not rows:
        return "schema_ok"  # Empty but structurally valid new database.
    if len(rows) != 1 or rows[0][0] != "blob":
        return "metadata_changed"
    _, length, data = rows[0]
    if length > 262144:
        return "sample_limit"
    try:
        workspace, = provider.fields(data, provider.WORKSPACE_TAG)
        uri, = provider.fields(workspace, provider.URI_TAG)
        if uri.startswith(b"file:///") and provider.fields(data, provider.ROOT_URI_TAG) == [uri]:
            return "schema_ok"
    except ValueError:
        pass
    return "metadata_changed"


def schema(path, tables, inspect=None):
    length = size(path)
    if length is None:
        return "no_sample"
    if not length:
        return "schema_empty"
    with identity["database"](path) as db:
        db.execute("PRAGMA query_only=ON")
        db.execute("PRAGMA trusted_schema=OFF")
        if not db.execute("SELECT 1 FROM sqlite_master WHERE type='table' LIMIT 1").fetchone():
            return "schema_empty"
        for table, columns in tables.items():
            if not db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (table,)).fetchone():
                return "schema_changed"
            available = {row[1] for row in db.execute(f"PRAGMA table_info({table})")}
            if not set(columns.split()).issubset(available):
                return "schema_changed"
        return inspect(db) if inspect else "schema_ok"


def codex():
    root, provider = identity["CODEX"], identity["Codex"]
    missing = []
    for file, tables in ((provider.STATE, provider.STATE_SCHEMA), (provider.HISTORY, provider.HISTORY_SCHEMA)):
        result = schema(root / file, tables)
        if result == "schema_changed":
            return "warn", "schema_changed", "Codex 数据表缺少会话识别或历史读取所需字段"
        if result == "schema_empty":
            return "unknown", "schema_empty", "Codex 数据库尚未建表"
        if result == "no_sample":
            pattern = re.sub(r"\d+$", "[0-9]+", Path(file).stem) + r"\.sqlite"
            if recent(root, pattern):
                return "warn", "other_layout", "检测到其他版本的 Codex 数据库，需核对兼容性"
            missing.append(file)
    if missing == [provider.STATE]:
        return "unknown", "state_missing", "未找到 Codex 会话数据库"
    if missing == [provider.HISTORY]:
        return "unknown", "history_missing", "未找到 Codex 历史数据库"
    if missing:
        return "unknown", "no_sample", "Codex 会话或历史数据库尚无可检查的样本"
    return "ok", "schema_ok", "Codex 会话与历史数据表字段齐全"


def claude():
    path = recent(identity["CLAUDE"] / identity["Claude"].SESSIONS, r"[1-9][0-9]{0,9}\.json")
    length = size(path) if path else None
    if length is None:
        return "unknown", "no_sample", "暂无 Claude 会话登记样本，可在启动 Claude 后重试"
    limit = identity["Claude"].REGISTRATION_LIMIT
    if length > limit:
        return "unknown", "sample_limit", "Claude 会话登记样本过大"
    try:
        with path.open("rb") as f:
            record = json.loads(f.read(limit + 1))
    except (ValueError, RecursionError):
        return "unknown", "registration_invalid", "Claude 会话登记文件暂时无法解码"
    if (isinstance(record, dict) and record.get("pid") == int(path.stem)
            and str(record.get("procStart")).isdigit() and isinstance(record.get("cwd"), str)
            and record["cwd"].startswith("/") and isinstance(record.get("sessionId"), str)
            and identity["UUID"].fullmatch(record["sessionId"])):
        return "ok", "registration_ok", "Claude 会话登记样本的身份字段齐全"
    return "warn", "registration_changed", "Claude 会话登记样本字段不完整或格式有变化"


class Inspector:
    def __init__(self):
        self.panes = None
        self.peer = None
        self.live = None
        self.deadline = 0

    def rpc(self, method, **params):
        if method not in ("session.snapshot", "pane.process_info", "pane.read"):
            raise ValueError()
        request = dict(id="diagnose", method=method, params=params)
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as s:
            s.settimeout(max(0, min(1, self.deadline - time.monotonic())))
            s.connect(str(identity["HOME"] / ".config/herdr/herdr.sock"))
            peer = struct.unpack("3i", s.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))
            if peer[1] != os.geteuid() or self.peer not in (None, peer):
                raise ValueError()
            self.peer = peer
            s.sendall(json.dumps(request).encode() + b"\n")
            with s.makefile("rb") as stream:
                reply = json.loads(stream.readline(8 * 1024 * 1024))
        if reply.get("id") != request["id"]:
            raise ValueError()
        return reply["result"]

    def snapshot(self):
        self.deadline = time.monotonic() + 4
        try:
            snap = self.rpc("session.snapshot")["snapshot"]
            if (not isinstance(snap["tabs"], list) or not isinstance(snap["panes"], list)
                    or not all(p.get("pane_id") and p.get("terminal_id") for p in snap["panes"])):
                raise ValueError()
            self.panes = snap["panes"]
        except PermissionError:
            return "error", "socket_denied", "当前账号无权连接 Herdr 默认会话"
        except FileNotFoundError:
            return "error", "socket_unavailable", "无法连接 Herdr 默认会话，请检查服务是否运行"
        except ConnectionRefusedError:
            return "error", "not_running", "Herdr 默认会话未监听"
        except OSError:
            return "error", "socket_unresponsive", "Herdr 默认会话未正常响应"
        except (ValueError, KeyError, TypeError, AttributeError):
            return "error", "snapshot_unverified", "无法核对 Herdr 服务身份或会话快照格式"
        return "ok", "snapshot_ok", "Herdr 默认会话可读取"

    def sample(self, agent):
        candidates = (p for p in self.panes if (p.get("agent") or None) == agent)
        for pane in itertools.islice(candidates, 3):
            info = self.rpc("pane.process_info", pane_id=pane["pane_id"])["process_info"]
            if info.get("pane_id") == pane["pane_id"]:
                yield pane, info

    def shell(self):
        if self.panes is None:
            return "unknown", "snapshot_missing", "缺少可用的面板快照"
        if not any(not pane.get("agent") for pane in self.panes):
            return "unknown", "no_shell", "没有可检查的普通终端"
        for pane, info in self.sample(None):
            try:
                status = identity["shell_status"](pane, info, self.rpc)
            except identity["ERRORS"]:
                continue
            if status.get("shell_ready"):
                return "ok", "prompt_ok", "识别到 Bash 空提示符"
        return "unknown", "prompt_unverified", "未确认 Bash 空提示符，可在空闲终端重试"

    def presence(self):
        if self.panes is None:
            return "unknown", "snapshot_missing", "缺少可用的面板快照"
        if not any(pane.get("agent") == "agy" for pane in self.panes):
            return "unknown", "not_running", "当前面板中没有 AGY"
        for pane, info in self.sample("agy"):
            current = identity["resolve"](pane, info)
            if current and current.get("sid") and identity["UUID"].fullmatch(current["sid"]):
                self.live = current["sid"]
                return "ok", "lock_verified", "AGY 前台进程持有唯一的会话锁"
        provider = identity["Agy"]
        record = recent(identity["AGY"] / provider.PRESENCE,
                        identity["UUID"].pattern + re.escape(provider.LOCK_SUFFIX))
        if not record or size(record) is None:
            return "unknown", "no_sample", "未找到 AGY 会话锁记录"
        return "unknown", "lock_unverified", "未确认 AGY 活跃会话锁，可在打开会话后重试"

    def agy(self):
        folder = identity["AGY"] / identity["Agy"].CONVERSATIONS
        path = folder / (self.live + ".db") if self.live else recent(folder, identity["UUID"].pattern + r"\.db")
        result = schema(path, identity["Agy"].CONVERSATION_SCHEMA, workspace_metadata) if path else "no_sample"
        if result == "no_sample":
            return "unknown", "no_sample", "暂无 AGY 会话数据库样本"
        if result == "schema_empty":
            return "unknown", "schema_empty", "AGY 数据库尚未建表"
        if result == "schema_changed":
            return "warn", "schema_changed", "AGY 数据表缺少恢复会话所需字段"
        if result == "metadata_changed":
            return "warn", "metadata_changed", "无法识别 AGY 工作区元数据"
        if result == "sample_limit":
            return "unknown", "sample_limit", "AGY 工作区元数据过大"
        return "ok", "schema_ok", "AGY 会话数据库样本字段齐全"

    def transcript(self):
        provider = identity["Agy"]
        brain = identity["AGY"] / provider.BRAIN
        folder = brain / self.live if self.live else recent(brain, identity["UUID"].pattern)
        path = provider.transcript(identity["AGY"], folder.name) if folder else None
        length = size(path) if path else None
        if length is None:
            return "unknown", "no_sample", "暂无 AGY 对话记录样本"
        with path.open("rb") as f:
            sample = f.read(262145)
        if len(sample) > 262144:
            sample = sample[:262144].rpartition(b"\n")[0]
            if not sample:
                return "unknown", "sample_limit", "AGY 对话首条记录过大"
        invalid = changed = False
        for line in sample.splitlines()[:32]:
            try:
                row = json.loads(line)
            except (ValueError, RecursionError):
                invalid |= bool(line.strip())
                continue
            if not isinstance(row, dict):
                changed = True
                continue
            pair = row.get("source"), row.get("type")
            if pair in (provider.PLANNER, provider.USER):
                if row.get("status") == provider.COMPLETE and isinstance(row.get("content"), str):
                    return "ok", "transcript_ok", "AGY 对话样本包含可识别的消息字段"
                if not isinstance(row.get("status"), str) or row.get("status") == provider.COMPLETE:
                    changed = True
        if changed:
            return "warn", "transcript_changed", "AGY 消息状态或正文字段格式有变化"
        if invalid:
            return "unknown", "transcript_invalid", "AGY 对话记录暂时无法解码"
        return "unknown", "no_message", "AGY 样本中未找到可识别的已完成消息"


def wrapper(name):
    path = identity["HOME"] / ".bashrc"
    length = size(path)
    if length is None:
        return "unknown", "no_sample", "未找到 Bash 启动文件"
    if length > 1024 * 1024:
        return "unknown", "sample_limit", "Bash 启动文件过大"
    if length:
        # This is static evidence only. Never source startup scripts to test a function.
        with path.open("rb") as f:
            text = f.read(1024 * 1024).decode("utf-8", "replace")
        if re.search(rf"(?m)^[ \t]*(?:function[ \t]+{name}\b(?:[ \t]*\([ \t]*\))?|"
                     rf"{name}[ \t]*\([ \t]*\))[ \t]*(?:\{{|$)", text):
            return "ok", "declaration_seen", f"发现 {name} 的 Bash 函数声明，未执行"
    return "unknown", "not_observed", f"未识别到 {name} 的 Bash 函数声明"


def report():
    inspector = Inspector()
    checks = {}

    def check(key, fn, *args):
        try:
            state, code, message = fn(*args)
        except PermissionError:
            state, code, message = "unknown", "unreadable", "权限或文件安全校验未通过"
        except Exception as error:
            # A local failure must not invalidate unrelated checks. Only the
            # database checks may produce SQLite-specific diagnostic codes.
            database = key in ("codex", "agy")
            if database and isinstance(error, (sqlite3.OperationalError, FileNotFoundError, ValueError)):
                state, code, message = "unknown", "database_unavailable", "数据库暂时无法只读打开"
            elif database and isinstance(error, sqlite3.DatabaseError):
                state, code, message = "warn", "database_invalid", "无法识别 SQLite 数据库格式"
            else:
                state, code, message = "unknown", "unavailable", "暂时无法读取或核对该项，请稍后重试"
        checks[key] = dict(id=key, state=state, code=code, message=message)

    check("herdr", version)
    check("socket", inspector.snapshot)
    check("agy_presence", inspector.presence)
    check("shell", inspector.shell)
    check("codex", codex)
    check("claude", claude)
    check("agy", inspector.agy)
    check("agy_transcript", inspector.transcript)
    for name in ("gm", "cc", "cx"):
        check(name, wrapper, name)
    order = ("herdr", "socket", "codex", "claude", "agy", "agy_presence",
             "agy_transcript", "shell", "gm", "cc", "cx")
    return {"version": 1, "checks": [checks[key] for key in order]}


if __name__ == "__main__":
    print(json.dumps(report(), ensure_ascii=False))
