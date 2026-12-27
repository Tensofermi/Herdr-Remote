"""Bundled, read-only history adapter. Runs on the SSH host from stdin.

Only visible messages from a positively identified foreground session may
leave the host. A changed or ambiguous binding invalidates the entire read.
"""
import hashlib
import json
import os
import re
import stat
import subprocess
import sys
from collections import deque
from itertools import islice
from pathlib import Path

HOME = Path.home()
HERDR = os.environ.get("HERDR_EXE") or HOME / ".local/bin/herdr"


def info(*args):
    result = subprocess.run([str(HERDR), *args], check=True, timeout=4,
                            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                            stderr=subprocess.DEVNULL)
    return json.loads(result.stdout)["result"]


class MissingAnchor(Exception):
    """The caller must refresh the outline, never search for similar text."""


class SessionChanged(ValueError):
    """Contains only a fixed message suitable for display."""


MAX_PROMPTS = 1000
MAX_PREVIEW = 240
MAX_TEXT = 100000
MAX_BYTES = 1200000


def message(agent, sid, position, role, text, native=None):
    # Absolute source positions distinguish identical prompts and do not move
    # as the newest-N window advances. A changed record without a provider ID
    # invalidates its old anchor instead of pointing at replacement text.
    marker = native if isinstance(native, str) and native else text
    token = json.dumps([agent, sid, position, role, marker], ensure_ascii=False,
                       separators=(",", ":")).encode()
    if role == "user":
        text = identity["visible_prompt"](text)
    return {"id": hashlib.sha256(token).hexdigest(), "role": role, "text": text}


def pieces(records):
    """Split before pagination, in reverse order to match the provider iterators.
    Every fragment is addressable by the same before/after API. Keep the
    original ID on the first piece so outline jumps still point to the start.
    """
    for item in records:
        text = item["text"]
        if len(text) <= MAX_TEXT:
            yield item
            continue
        root = item["id"]
        count = (len(text) + MAX_TEXT - 1) // MAX_TEXT
        for i in reversed(range(count)):
            key = hashlib.sha256(f"{root}:{i}".encode()).hexdigest() if i else root
            yield {"id": key, "role": item["role"], "text": text[i*MAX_TEXT:(i+1)*MAX_TEXT],
                   "part": {"id": root, "index": i, "count": count}}


def page(records, limit, flags, mode, anchor):
    """Consume visible records newest first. Keep only the adjacent window.
    All returned slices are chronological. Relative cursors exclude the
    anchor, so consecutive pages can be joined without duplicates.
    """
    flags.update(more=False, newer=False)
    if mode == "outline":
        prompts = []
        for item in records:
            if item["role"] != "user":
                continue
            if len(prompts) == MAX_PROMPTS:
                flags["limited"] = True
                break
            text = item["text"]
            if len(text) > MAX_PREVIEW:
                text = text[:MAX_PREVIEW - 1] + "…"
                flags["limited"] = True
            prompts.append({"id": item["id"], "text": text})
        return prompts[::-1]

    records = pieces(records)
    if anchor:
        # A very old target need not retain all intervening assistant text.
        following = deque()
        size = 0
        for item in records:
            if item["id"] == anchor:
                break
            if mode != "before":
                following.appendleft(item)
                size += len(item["text"])
                while len(following) > limit or size > MAX_BYTES:
                    size -= len(following.pop()["text"])
                    flags["newer"] = True
        else:
            raise MissingAnchor()
        if mode == "after":
            flags["more"] = True
            return list(following)
        if mode == "around":
            preceding = min(5, max(0, limit - 2))
            older = list(islice(records, preceding + 1))
            room = limit - min(len(older), preceding) - 1
            flags["more"] = len(older) > preceding
            flags["newer"] |= len(following) > room
            return older[:preceding][::-1] + [item] + list(following)[:room]
        flags["newer"] = True

    # Latest page, or the messages immediately before the anchor.
    items = []
    size = 0
    for item in records:
        if len(items) == limit:
            flags["more"] = True
            break
        # The number of characters is a lower bound on UTF-8 bytes. Stop
        # accumulating early; fit() enforces the exact wire budget later.
        size += len(item["text"])
        if size > MAX_BYTES:
            flags["more"] = True
            break
        items.append(item)
    return items[::-1]


def fit(items, flags, mode, anchor):
    """Limit the serialized payload without skipping any intermediate turns.
    Around requests always retain their target, even for very long replies.
    """
    if not items:
        return []
    start = len(items) if mode in ("latest", "before") else 0
    if mode == "around":
        start = next(i for i, item in enumerate(items) if item["id"] == anchor)
    end = start
    budget = MAX_BYTES
    result = deque()

    def add(item, left=False):
        nonlocal budget
        msg = dict(id=item["id"], role=item["role"], text=item["text"])
        if "part" in item:
            msg["part"] = item["part"]
        cost = len(json.dumps(msg, ensure_ascii=False, separators=(",", ":")).encode()) + 1
        if cost > budget:
            return False
        if item.get("filtered"):
            flags.setdefault("warning", "agy_filtered")
        budget -= cost
        if left:
            result.appendleft(msg)
        else:
            result.append(msg)
        return True

    if mode == "around":
        # Reserve the target and, where possible, its immediate answer first.
        for _ in range(2):
            if end == len(items) or not add(items[end]):
                break
            end += 1
    while start and add(items[start - 1], left=True):
        start -= 1
    while end < len(items) and add(items[end]):
        end += 1
    flags["more"] |= start > 0
    flags["newer"] |= end < len(items)
    return list(result)


def recent_lines(path, flags, max_bytes=None, require_newline=False):
    """Read a snapshot backwards, lazily. Keep one block and one spanning
    record, not the whole file. Offsets remain absolute across page requests.
    """
    expected = identity["regular"](path)
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as f:
        st = os.fstat(f.fileno())
        if (not stat.S_ISREG(st.st_mode) or st.st_uid != os.geteuid() or st.st_nlink != 1
                or not os.path.samestat(expected, st)):
            raise ValueError("untrusted transcript")
        end = st.st_size
        base = max(0, end - max_bytes) if max_bytes is not None else 0
        if base:
            flags["limited"] = True
            f.seek(base - 1)
            if f.read(1) != b"\n":
                f.readline(end - base)
                base = f.tell()
        trailing = require_newline
        fragments = []
        while end > base:
            size = min(end - base, 128 * 1024)
            end -= size
            f.seek(end)
            data = f.read(size)
            if len(data) != size:
                raise ValueError("transcript changed while reading")
            right = size
            while True:
                left = data.rfind(b"\n", 0, right) + 1
                if not trailing and right > left:
                    fragments.append(data[left:right])
                if left == 0 and end > base:
                    break
                if fragments:
                    yield end + left, b"".join(reversed(fragments))
                    fragments.clear()
                trailing = False
                if left == 0:
                    break
                right = left - 1


def text_blocks(body):
    if isinstance(body, str):
        return body
    if not isinstance(body, list):
        return ""
    return "\n".join(b["text"] for b in body if isinstance(b, dict)
                     and b.get("type") in ("text", "Text") and isinstance(b.get("text"), str))


def claude_history(sid, cwd, limit, flags, mode, anchor):
    schema = identity["Claude"]
    project = schema.project(HOME, cwd)
    path = project / (sid + ".jsonl")

    def visible():
        for offset, line in recent_lines(path, flags, None):
            try:
                row = json.loads(line)
            except (ValueError, RecursionError):
                flags["limited"] = True
                continue
            if not isinstance(row, dict) or row.get("sessionId") != sid:
                continue
            role = row.get("type")
            if role not in ("user", "assistant") or (mode == "outline" and role != "user"):
                continue
            if any(row.get(k) for k in schema.HISTORY_EXCLUDED):
                continue
            # A command may change cwd within the registered project. This is
            # metadata only: always open the transcript under the original cwd.
            directory = row.get("cwd", cwd)
            if (not isinstance(directory, str) or "\0" in directory or ".." in Path(directory).parts
                    or not Path(directory).is_relative_to(cwd)):
                continue
            msg = row.get("message")
            if not isinstance(msg, dict) or msg.get("role") != role:
                continue
            # The file iterator runs backwards. Reverse within a row too, so
            # page() restores the exact sequence even at an intra-row cursor.
            for i, kind, text in reversed(schema.parts(role, msg.get("content"), row)):
                if not text.strip() or (mode == "outline" and kind != "user"):
                    continue
                position = offset if i == 0 else [offset, i]
                yield message(schema.AGENT, sid, position, kind, text, row.get("uuid"))

    return page(visible(), limit, flags, mode, anchor)


def codex_history(sid, limit, flags, mode, anchor):
    schema = identity["Codex"]

    def visible(db):
        # Filter before counting: image-only or unfinished messages cannot
        # mistakenly hide the existence of older visible records.
        items = schema.items(db, sid, mode == "outline")
        for ordinal, kind, raw in items:
            try:
                msg = json.loads(raw)
            except (TypeError, ValueError, RecursionError):
                flags["limited"] = True
                continue
            if not isinstance(msg, dict) or msg.get("type") != kind:
                continue
            if kind == "userMessage":
                role, text = "user", text_blocks(msg.get("content"))
            elif kind == "agentMessage":
                role, text = "assistant", msg.get("text")
            else:
                role, text = "activity", schema.activity(kind, msg)
            if isinstance(text, str) and text.strip():
                yield message(schema.AGENT, sid, ordinal, role, text, msg.get("id"))

    with identity["database"](HOME / schema.ROOT / schema.HISTORY) as db:
        return page(visible(db), limit, flags, mode, anchor)


def agy_records(path, sid, flags, mode):
    # Reading backwards, attach a fixed warning to the closest visible record
    # in the same turn. Only fit() can tell if it makes the requested page.
    # Do not expose discarded text or manufacture a cursor for a private row.
    filtered = False
    for item in _agy_steps(path, sid, flags, mode):
        if item is None:
            filtered = True
            continue
        if filtered:
            item["filtered"] = True
            filtered = False
        yield item


def _agy_steps(path, sid, flags, mode):
    schema = identity["Agy"]
    for offset, line in recent_lines(path, flags, None, require_newline=True):
        if schema.USER_MARKER not in line and (mode == "outline" or
                (schema.PLANNER_MARKER not in line and b'"exit_code"' not in line)):
            continue
        try:
            row = json.loads(line)
        except (ValueError, RecursionError):
            flags["limited"] = True
            continue
        if not isinstance(row, dict) or row.get("status") != schema.COMPLETE or row.get("error"):
            continue
        kind = row.get("source"), row.get("type")
        calls = row.get("tool_calls")
        native = row.get("id")
        if kind == schema.USER:
            if not calls and (prompt := schema.prompt(row.get("content"))):
                yield message(schema.AGENT, sid, offset, "user", prompt, native)
        elif mode == "outline":
            continue
        elif kind == schema.PLANNER:
            # A single planner step can contain both narration and calls.
            # page() consumes newest first, so emit calls in reverse, then
            # narration. Keep the original offset for an existing text anchor.
            if isinstance(calls, list):
                for index in reversed(range(len(calls))):
                    call = calls[index]
                    if isinstance(call, dict) and call.get("name"):
                        yield message(schema.AGENT, sid, [offset, index], "activity",
                                      schema.tool(call["name"]), native)
            text = row.get("content")
            if schema.public_text(text):
                yield message(schema.AGENT, sid, offset, "assistant", text, native)
            elif not calls and isinstance(text, str) and text.strip():
                yield None
        elif kind == schema.COMMAND:
            # Generic payloads can contain command output, file data or
            # internal logs. A process exit code is the only public evidence.
            code = row.get("exit_code")
            if type(code) is int and -255 <= code <= 255:
                status = "命令执行完成" if code == 0 else "命令执行失败"
                yield message(schema.AGENT, sid, offset, "activity", f"{status}（退出码 {code}）", native)


def agy_history(pid, sid, limit, flags, mode, anchor):
    """Return recent public messages for the conversation locked by this AGY process."""

    try:
        process = Path("/proc") / str(pid)
        if process.stat().st_uid != os.geteuid():
            return []
        schema = identity["Agy"]
        root = Path.home() / schema.ROOT
        presence = root / schema.PRESENCE
        # Session identity comes only from a held lock, never from cwd or mtime.
        locks = []
        for fd in (process / "fd").iterdir():
            try:
                target = Path(os.readlink(fd))
            except FileNotFoundError:
                continue
            if (target.parent == presence and target.suffix == schema.LOCK_SUFFIX
                    and identity["UUID"].fullmatch(target.stem)):
                locks.append((fd, target))
        if len(locks) != 1:
            return []
        fd, lock = locks[0]
        if lock.stem != sid:
            return []
        info = process / "fdinfo" / fd.name
        held = re.compile(r"^lock:\s+\d+:\s+FLOCK\s+ADVISORY\s+WRITE\s+", re.M)
        if not held.search(info.read_text()) or not fd.samefile(lock):
            return []
        path = schema.transcript(root, lock.stem)
        if path.resolve(strict=True) != path:
            return []
        messages = page(agy_records(path, sid, flags, mode), limit, flags, mode, anchor)
        # A process that changed conversations or exited while reading invalidates this result.
        if os.readlink(fd) != str(lock) or not held.search(info.read_text()) or not fd.samefile(lock):
            raise ValueError("AGY lock changed")
        return messages
    except (OSError, ValueError, TypeError, OverflowError, AttributeError, KeyError, IndexError, RecursionError) as error:
        flags["warning"] = identity["read_problem"]("agy", error)
        if anchor:
            raise MissingAnchor()
        flags["limited"] = True
        return []


def current_session(pane_id, terminal_id, binding):
    pane = info("pane", "get", pane_id)["pane"]
    if pane["pane_id"] != pane_id or pane.get("terminal_id") != terminal_id:
        raise SessionChanged("终端已更换，请重新选择面板")
    group = info("pane", "process-info", "--pane", pane_id)["process_info"]
    diagnostic = {}
    current = identity["resolve"](pane, group, diagnostic=diagnostic)
    if not current:
        raise SessionChanged(diagnostic.get("identityReason", "正在核对前台助手"))
    if current["binding"] != binding:
        raise SessionChanged("当前助手或会话已切换，正在重新核对")
    return pane["agent"], current


def history(pane_id, terminal_id, limit, binding, flags, mode="latest", anchor=None):
    agent, current = current_session(pane_id, terminal_id, binding)
    sid = current["sid"]
    items = []
    if sid:
        try:
            if agent == "codex":
                items = codex_history(sid, limit, flags, mode, anchor)
            elif agent == "claude":
                items = claude_history(sid, current["cwd"], limit, flags, mode, anchor)
            else:
                items = agy_history(current["pid"], sid, limit, flags, mode, anchor)
        except identity["ERRORS"] as error:
            flags["warning"] = identity["read_problem"](agent, error)
            # Only a verified default request may fall back to a live pane.
            if anchor:
                raise MissingAnchor()
            flags["limited"] = True
    if current_session(pane_id, terminal_id, binding) != (agent, current):
        raise SessionChanged("读取期间会话发生变化，已丢弃此次结果")
    if anchor and not (items or flags.get("more") or flags.get("newer")):
        raise MissingAnchor()
    return items


def selection(args):
    if not args:
        return "latest", None
    if args == ["outline"]:
        return "outline", None
    if (len(args) == 2 and args[0] in ("around", "before", "after")
            and re.fullmatch(r"[0-9a-f]{64}", args[1])):
        return args[0], args[1]
    raise ValueError("invalid history cursor")


def query(argv):
    try:
        pane, terminal, count, binding, *args = argv
        limit = max(1, min(500, int(count)))
        mode, anchor = selection(args)
        result = {"more": False, "newer": False, "limited": False}
        items = history(pane, terminal, limit, binding, result, mode, anchor)
        if mode == "outline":
            result = {"prompts": items, "limited": result["limited"],
                      **({"warning": result["warning"]} if result.get("warning") else {})}
        else:
            result["messages"] = fit(items, result, mode, anchor)
    except MissingAnchor:
        sys.exit("这条消息已不在可读取的历史中，请刷新提问目录")
    except SessionChanged as error:
        sys.exit(str(error))
    except Exception:
        sys.exit("会话身份已变化或无法确认，请刷新面板")
    return result


def main():
    print(json.dumps(query(sys.argv[1:]), ensure_ascii=False, separators=(",", ":")))


if __name__ == "__main__":
    main()
