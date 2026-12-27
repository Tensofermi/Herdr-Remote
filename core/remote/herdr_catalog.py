"""Read-only catalog for the selected Herdr launch directories.

Session identity is independent of display names. A busy entry without a pane
is not safe to resume or focus. Never return file paths, argv or provider rows.
"""
import json
import os
import re
import sqlite3
import subprocess
from pathlib import Path

HOME = Path.home()
UUID = re.compile(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}")
BAD_DATA = (OSError, ValueError, KeyError, AttributeError, TypeError, sqlite3.Error, RecursionError)


def _file(path):
    return identity["regular"](path)


def _db(path):
    return identity["database"](path)


def _files(directory, pattern):
    try:
        if directory.resolve(strict=True) != directory:
            raise ValueError("unexpected link")
        for path in directory.iterdir():
            if path.match(pattern):
                yield path
    except FileNotFoundError:
        # A first-use provider may have no project history yet.
        return


def _rows(path, issues):
    _file(path)
    with path.open("rb") as f:
        for line in f:
            if len(line) > 2 * 1024 * 1024:
                issues.add("history_partial")
                continue
            try:
                row = json.loads(line)
                if isinstance(row, dict):
                    yield row
            except ValueError:
                issues.add("history_partial")
                continue


def _title(s):
    if not isinstance(s, str):
        return ""
    s = identity["visible_prompt"](s)
    s = re.sub(r"\x1b\[[0-?]*[ -/]*[@-~]", "", s)
    s = re.sub(r"[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]+", " ", s)
    s = " ".join(s.split())
    if s.startswith(("<", "[Request interrupted", "Caveat: The messages below")):
        return ""
    return s[:120]


def _item(sid, title, updated):
    return {"id": sid, "title": title, "updated": int(updated),
            "paneId": None, "terminalId": None, "busy": False}


def _agy(cwd, issues):
    schema = identity["Agy"]
    root = HOME / schema.ROOT
    wanted = cwd.as_uri().encode()
    for path in _files(root / schema.CONVERSATIONS, "*.db"):
        sid = path.stem
        if not UUID.fullmatch(sid):
            continue
        try:
            with _db(path) as db:
                if not schema.eligible(db, sid, wanted):
                    continue
            log = schema.transcript(root, sid)
            prompt = ""
            for r in _rows(log, issues):
                if (r.get("source"), r.get("type"), r.get("status")) != (*schema.USER, schema.COMPLETE):
                    continue
                if not r.get("error") and not r.get("tool_calls"):
                    prompt = _title(schema.prompt(r.get("content")))
                    if prompt:
                        break
            name = ""
            note = root / schema.ANNOTATIONS / (sid + ".pbtxt")
            if note.exists() and _file(note).st_size <= schema.ANNOTATION_LIMIT:
                match = re.search(r'(?m)^\s*title:\s*("(?:\\.|[^"\\])*")\s*$', note.read_text())
                if match:
                    try:
                        name = _title(json.loads(match[1]))
                    except ValueError:
                        pass
            if name or prompt:
                yield _item(sid, name or prompt, path.stat().st_mtime)
        except BAD_DATA as error:
            issues.add(identity["read_problem"](schema.AGENT, error))
            continue


def _claude(cwd, issues):
    schema = identity["Claude"]
    directory = schema.project(HOME, cwd)
    for path in _files(directory, "*.jsonl"):
        sid = path.stem
        if not UUID.fullmatch(sid):
            continue
        try:
            name = generated = prompt = ""
            for row in _rows(path, issues):
                if row.get("sessionId") != sid:
                    continue
                kind = row.get("type")
                if kind == "custom-title":
                    name = _title(row.get("customTitle"))
                elif kind == "ai-title":
                    generated = _title(row.get("aiTitle"))
                elif kind == "user" and not prompt:
                    if any(row.get(k) for k in schema.CATALOG_EXCLUDED):
                        continue
                    msg = row.get("message") or {}
                    if not isinstance(msg, dict) or msg.get("role") != "user":
                        continue
                    parts = schema.parts("user", msg.get("content"), row)
                    title = _title(" ".join(t for _, role, t in parts if role == "user"))
                    if title:
                        directory = Path(row.get("cwd") or ".")
                        if ".." in directory.parts or not directory.is_relative_to(cwd):
                            break
                        prompt = title
            if prompt:
                yield _item(sid, name or generated or prompt, path.stat().st_mtime)
        except BAD_DATA as error:
            issues.add(identity["read_problem"](schema.AGENT, error))
            continue


def _codex(cwd, issues):
    schema = identity["Codex"]
    root = HOME / schema.ROOT
    with _db(root / schema.STATE) as db:
        rows = db.execute(schema.CATALOG, (str(cwd),)).fetchall()
    for sid, name, first, created, updated, rollout in rows:
        if not UUID.fullmatch(sid):
            continue
        try:
            path = Path(rollout)
            if not schema.rollout(root, path, sid):
                continue
            _file(path)
            with path.open("rb") as f:
                first_row = json.loads(f.readline(2 * 1024 * 1024))
            head = first_row.get("payload", {})
            if first_row.get("type") != "session_meta" or head.get("id") != sid or head.get("cwd") != str(cwd):
                continue
            title = _title(name) or _title(first)
            if title:
                item = _item(sid, title, updated / 1000)
                item["_name"] = _title(name).casefold()
                item["_created"] = created / 1000
                yield item
        except BAD_DATA as error:
            issues.add(identity["read_problem"](schema.AGENT, error))
            continue

def _run(*args):
    return subprocess.run([os.environ.get("HERDR_EXE") or str(HOME / ".local/bin/herdr"), *args], check=True, timeout=4,
                          stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                          stderr=subprocess.DEVNULL).stdout


def _info(*args):
    return json.loads(_run(*args))["result"]


def _live_external(kind, cwd, items):
    """Provider registrations can outlive Herdr's agent marker or belong to
    another terminal. A live registration still reserves its session.
    """
    schema = identity["PROVIDERS"][kind]
    if kind == "cc":
        for path in (HOME / schema.ROOT / schema.SESSIONS).glob("*.json"):
            if not path.stem.isdecimal():
                continue
            pid = int(path.stem)
            try:
                ticks = identity["start"](pid)
            except (ProcessLookupError, FileNotFoundError):
                continue
            if _file(path).st_size > schema.REGISTRATION_LIMIT:
                continue
            row = json.loads(path.read_bytes())
            sid = schema.registration(row, pid, ticks)
            if sid in items:
                yield sid, pid
    elif kind == "gm":
        # Reading the kernel's table does not take any locks or create files.
        # Ignore stale lock files. Only held exclusive locks reserve an ID.
        held = {}
        for line in Path("/proc/locks").read_text().splitlines():
            fields = line.split()
            if fields[1:4] != ["FLOCK", "ADVISORY", "WRITE"]:
                continue
            major, minor, ino = fields[5].split(":")
            held[(int(major, 16), int(minor, 16), int(ino))] = int(fields[4])
        for sid in items:
            path = HOME / schema.ROOT / schema.PRESENCE / (sid + schema.LOCK_SUFFIX)
            if path.exists():
                st = _file(path)
                pid = held.get((os.major(st.st_dev), os.minor(st.st_dev), st.st_ino))
                if pid is not None:
                    yield sid, pid


def _mark_active(kind, cwd, items):
    agent = identity["PROVIDERS"][kind].AGENT
    found, uncertain = {}, set()
    for pane in _info("pane", "list")["panes"]:
        if pane.get("agent") != agent:
            continue
        pane_id = pane["pane_id"]
        group = _info("pane", "process-info", "--pane", pane_id)["process_info"]
        current, candidates = identity["identify"](pane, group)
        if not current:
            uncertain.update(candidates)
            continue
        sid = current["sid"]
        if not sid:
            # An unregistered Claude could have reused any local transcript.
            if kind == "cc" and current["cwd"] == str(cwd):
                uncertain.update(items)
            continue
        if sid in items:
            if current["cwd"] != str(cwd):
                uncertain.add(sid)
            else:
                found.setdefault(sid, []).append((pane_id, pane["terminal_id"], current["pid"]))
    for sid, pid in _live_external(kind, cwd, items):
        if not any(p[2] == pid for p in found.get(sid, ())):
            uncertain.add(sid)
    if kind == "cx":
        # A daemon can keep a writer alive after its TUI detaches. Do not
        # offer to resume it a second time or confuse the daemon with a pane.
        uncertain.update(identity["writer_owners"]().keys() - found.keys())
    for sid in (found.keys() | uncertain) & items.keys():
        items[sid]["busy"] = True
        if sid not in uncertain and len(found[sid]) == 1:
            items[sid]["paneId"], items[sid]["terminalId"] = found[sid][0][:2]


def catalog(kind, issues=None):
    if issues is None:
        issues = set()
    schema = identity["PROVIDERS"].get(kind)
    if not schema:
        return []
    cwd = identity["work_dir"](kind)
    if not identity["available_dir"](cwd):
        issues.add("workspace_unavailable")
        return []
    reader = {"gm": _agy, "cc": _claude, "cx": _codex}[kind]
    items = {}
    try:
        for entry in reader(cwd, issues):
            items[entry["id"]] = entry
    except BAD_DATA as error:
        issues.add(identity["read_problem"](schema.AGENT, error))
    if items:
        try:
            _mark_active(kind, cwd, items)
        except BAD_DATA + (subprocess.SubprocessError, IndexError):
            issues.add("activity_unverified")
            # The catalog can still be shown, but a failed runtime check must
            # not authorize a second process for a potentially open session.
            for item in items.values():
                item.update(busy=True, paneId=None, terminalId=None)
    for item in items.values():
        item.pop("_created", None)
        item.pop("_name", None)
    return sorted(items.values(), key=lambda item: (-item["updated"], item["id"]))


def catalog_reply(kind):
    issues = set()
    rows = catalog(kind, issues)
    result = {"sessions": rows}
    if issues:
        result["warning"] = "activity_unverified" if "activity_unverified" in issues else sorted(issues)[0]
    return result


def validate_resume(kind, session_id):
    if not isinstance(session_id, str) or not UUID.fullmatch(session_id):
        return False
    try:
        return any(row["id"] == session_id and not row["busy"] for row in catalog(kind))
    except BAD_DATA + (subprocess.SubprocessError, IndexError):
        return False
