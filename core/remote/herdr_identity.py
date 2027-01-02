"""Shared identity checks for the SSH-only Herdr adapters.

The Rust caller loads this module into a private dictionary. A profile can
name working directories, never a command or a source file to execute.
"""
from contextlib import closing
from datetime import datetime
import hashlib
import json
import os
from pathlib import Path
import re
import sqlite3
import stat
import subprocess
import termios
import time

HOME = Path.home()
# The three schema classes are prepended by the SSH client. No provider
# modules are imported from the server or selected from untrusted input.
PROVIDERS = {schema.KIND: schema for schema in (Codex, Claude, Agy)}
AGENTS = {schema.AGENT: schema for schema in PROVIDERS.values()}
CLAUDE = HOME / Claude.ROOT
AGY = HOME / Agy.ROOT
CODEX = HOME / Codex.ROOT
UUID = re.compile(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}")
ERRORS = (OSError, ValueError, KeyError, IndexError, TypeError, AttributeError,
          sqlite3.Error, subprocess.SubprocessError, RecursionError, OverflowError)


# Each dispatch has a fresh identity namespace. Use this same mapping for
# listings, live model discovery, launch, resume and ownership checks.
WORK_DIRS = {}


def set_work_dirs(options):
    if not isinstance(options, dict) or options.keys() - PROVIDERS.keys():
        raise ValueError("invalid work directory selection")
    resolved = {}
    for kind, raw in options.items():
        if not isinstance(raw, str) or not raw.startswith(("~/", "/")) or len(raw.encode()) > 768:
            raise ValueError("invalid work directory")
        parts = raw.split("/")[1:]
        if any(part in ("", ".", "..") or part.strip() != part or len(part.encode()) > 255
               or not all(c.isalnum() or c in " ._-" for c in part) for part in parts):
            raise ValueError("invalid work directory")
        resolved[kind] = (HOME if raw.startswith("~/") else Path("/")).joinpath(*parts)
    WORK_DIRS.clear()
    WORK_DIRS.update(resolved)


def work_dir(kind):
    return WORK_DIRS.get(kind, HOME / PROVIDERS[kind].FOLDER)


def available_dir(path):
    try:
        return path.is_dir() and path.resolve(strict=True) == path and os.access(path, os.X_OK)
    except (OSError, RuntimeError):
        return False


def read_problem(agent, error):
    """Classify without echoing database paths, SQL or transcript bytes."""
    if isinstance(error, FileNotFoundError):
        reason = "missing"
    elif isinstance(error, PermissionError):
        reason = "permission"
    elif isinstance(error, sqlite3.Error):
        # Older Python lacks sqlite_errorcode. Compare known failure categories
        # only; the database exception string never leaves this process.
        if getattr(error, "sqlite_errorcode", None) in (5, 6) or "locked" in str(error).lower():
            reason = "busy"
        elif "no such column" in str(error).lower() or "no such table" in str(error).lower():
            reason = "schema"
        else:
            reason = "database"
    elif isinstance(error, OSError):
        reason = "io"
    else:
        reason = "schema"
    return agent + "_history_" + reason


def visible_prompt(text):
    """Strip only paired paste markers, never the pasted text or code examples.

    Claude uses both </pasted_content> and </pasted_content id="...">.
    The envelope may follow an introductory sentence or precede more text.
    This is a display transformation, never applied to outgoing input.
    """
    if "pasted_content" not in text:
        return text
    marker = re.compile(r'[ \t]*\\?<(/?)pasted_content(?:[ \t]+id="([a-zA-Z0-9_-]{1,64})")?>[ \t]*')
    fence = re.compile(r"^[ ]{0,3}(`{3,}|~{3,})")
    lines = text.splitlines(keepends=True)
    opened = None
    code = ""
    for n, line in enumerate(lines):
        clean = line.rstrip("\r\n")
        if code:
            if clean.lstrip().startswith(code) and not clean.strip().strip(code[0]):
                code = ""
            continue
        match = fence.match(clean)
        if match:
            code = match[1]
            continue
        tag = marker.fullmatch(clean)
        if tag:
            if not tag[1] and tag[2]:
                opened = (n, tag[2])
            elif opened and tag[1] and tag[2] in (None, opened[1]):
                lines[opened[0]] = lines[n] = ""
                opened = None
        elif opened is None and "pasted_content" in clean:
            pair = re.fullmatch(r'\\?<pasted_content id="([a-zA-Z0-9_-]{1,64})">(.*?)'
                                r'\\?</pasted_content(?: id="\1")?>', clean)
            if pair:
                lines[n] = pair[2] + line[len(clean):]
    result = "".join(lines)
    return result.strip("\r\n") if result != text else text


def regular(path):
    st = path.lstat()
    if (not stat.S_ISREG(st.st_mode) or st.st_uid != os.geteuid() or
            st.st_nlink != 1 or path.resolve(strict=True) != path):
        raise ValueError("untrusted provider record")
    return st


def database(path):
    regular(path)
    # Use an existing WAL when present. Do not create -shm files on a host.
    wal, shm = (Path(str(path) + s) for s in ("-wal", "-shm"))
    live = wal.exists() and regular(wal).st_size > 0
    if live:
        regular(shm)
    flags = "?mode=ro" if live else "?mode=ro&immutable=1"
    return closing(sqlite3.connect(path.as_uri() + flags, uri=True, timeout=0.4))


def start(pid):
    if type(pid) is not int or pid <= 1:
        raise ValueError("invalid pid")
    path = Path("/proc", str(pid))
    if path.stat().st_uid != os.geteuid():
        raise ValueError("unknown pid")
    return path.joinpath("stat").read_text().rsplit(")", 1)[1].split()[19]


def processes(group, agent, cwd=None):
    """Prefer the native process over its npm launcher. Recognize JS-only
    installs by entry point and renamed binaries by their installed inode.
    """
    local = [p for p in group if cwd is None or p.get("cwd") == cwd]
    direct = [p for p in local if p.get("name") == agent]
    if direct:
        return direct
    matches = []
    entry = AGENTS[agent].ENTRY if agent in AGENTS else None
    installed = HOME / ".local/bin" / agent
    for process in local:
        path = Path("/proc", str(process["pid"]))
        exe = (path / "exe").resolve(strict=True)
        if exe.name in ("node", "nodejs"):
            if entry:
                argv = (path / "cmdline").read_bytes().split(b"\0", 2)
                if len(argv) >= 2 and argv[1].startswith(b"/"):
                    script = Path(os.fsdecode(argv[1])).resolve()
                    if str(script).endswith(entry):
                        matches.append(process)
        elif exe.name == agent or (installed.is_file() and installed.samefile(exe)):
            matches.append(process)
    return matches


def claude_id(pid, cwd, ticks):
    path = CLAUDE / Claude.SESSIONS / (str(pid) + ".json")
    if not path.exists():
        return None
    if regular(path).st_size > Claude.REGISTRATION_LIMIT:
        raise ValueError("invalid registration")
    state = json.loads(path.read_bytes())
    sid = Claude.registration(state, pid, ticks)
    if state.get("cwd") != cwd or not sid or not UUID.fullmatch(sid):
        raise ValueError("stale registration")
    return sid


def agy_locks(pid):
    """Group held presence locks by conversation, retaining fd and inode
    for history's before/after check. /new can leave unlocked fds open.
    """
    process = Path("/proc", str(pid))
    locks = {}
    for fd, link in descriptors(pid):
        target = Path(link)
        if (target.parent != AGY / Agy.PRESENCE or target.suffix != Agy.LOCK_SUFFIX
                or not UUID.fullmatch(target.stem)):
            continue
        try:
            info = (process / "fdinfo" / fd.name).read_text()
            if not re.search(r"^lock:\s+\d+:\s+FLOCK\s+ADVISORY\s+WRITE\s+", info, re.M):
                continue
            st = fd.stat()
            if os.path.samestat(st, target.stat()):
                locks.setdefault(target.stem, set()).add((fd.name, st.st_dev, st.st_ino))
        except FileNotFoundError:
            continue
    return locks


def requested(agent, argv):
    flags = AGENTS[agent].RESUME
    result = set()
    for i, arg in enumerate(argv[1:], 1):
        name, sep, value = arg.partition("=")
        if name in flags:
            if not sep and i + 1 < len(argv):
                value = argv[i + 1]
            if UUID.fullmatch(value):
                result.add(value)
    return result


def visible_matches(pane_id, ids):
    # Only the current visible screen may corroborate a Codex thread.
    # Scrollback can still contain the previous thread after /resume.
    out = subprocess.run([os.environ.get("HERDR_EXE") or str(HOME / ".local/bin/herdr"), "pane", "read", pane_id,
                          "--source", "visible", "--format", "text", "--raw"],
                         check=True, timeout=2, stdin=subprocess.DEVNULL,
                         stdout=subprocess.PIPE, stderr=subprocess.DEVNULL).stdout
    def compact(s):
        return re.sub(r"[\W_]+", "", s).casefold()
    visible = compact(re.sub(r"\x1b\[[0-?]*[ -/]*[@-~]", "", out.decode("utf-8", "replace")))
    matches = set()
    if len(visible) < 20:
        return matches
    with database(CODEX / Codex.HISTORY) as db:
        for sid in ids:
            records = db.execute(Codex.VISIBLE, (sid,))
            for item, in records:
                row = json.loads(item)
                text = row.get("text") or ""
                if row.get("type") == "userMessage":
                    text = " ".join(b.get("text", "") for b in row.get("content", [])
                                    if isinstance(b, dict) and b.get("type") in ("text", "Text"))
                sample = compact(text[:1200])
                if any(sample[i:i+20] in visible for i in range(0, len(sample)-19, 20)):
                    matches.add(sid)
                    break
    return matches


def writer_owners():
    """A leftover .lock file is normal. Only kernel-held Codex writer locks
    on this user's original inodes count, including on an app-server.
    """
    root = CODEX / Codex.WRITERS
    if not root.is_dir():
        return {}
    locks = {}
    for line in Path("/proc/locks").read_text().splitlines():
        fields = line.split()
        if fields[1:4] != ["FLOCK", "ADVISORY", "WRITE"]:
            continue
        major, minor, ino = fields[5].split(":")
        locks[int(major, 16), int(minor, 16), int(ino)] = int(fields[4])
    owners = {}
    for lock in root.glob("*" + Codex.LOCK_SUFFIX):
        if not UUID.fullmatch(lock.stem):
            continue
        try:
            st = regular(lock)
        except (FileNotFoundError, ValueError):
            continue
        pid = locks.get((os.major(st.st_dev), os.minor(st.st_dev), st.st_ino))
        if pid and pid > 1:
            owners[lock.stem] = pid
    return owners


def descriptors(pid):
    for fd in Path("/proc", str(pid), "fd").iterdir():
        try:
            yield fd, os.readlink(fd)
        except FileNotFoundError:
            continue


def codex_peers(pid):
    """The TUI may reconnect to a long-lived Codex app-server. Match the
    connected Unix socket pair, never the daemon's age, cwd or environment.
    """
    sockets = {s[8:-1] for _, s in descriptors(pid) if s.startswith("socket:[")}
    if not sockets:
        return set()
    result = subprocess.run(["/usr/bin/ss", "-xHn"], stdout=subprocess.PIPE,
                            stdin=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                            check=True, timeout=1)
    peers = set()
    for line in result.stdout.decode("utf-8", "replace").splitlines():
        fields = line.split()
        if (len(fields) >= 8 and fields[:2] == ["u_str", "ESTAB"] and
                fields[5] in sockets and fields[7].isdecimal() and fields[7] not in sockets):
            peers.add("socket:[" + fields[7] + "]")
    return peers


def verified_writer(pid, sid, rollout, peers=None):
    """Recheck the lock after the database lookup. Also require the matching
    open rollout and, for a separate app-server, the TUI's live socket peer.
    """
    root = Path("/proc", str(pid))
    ticks = start(pid)
    if peers is not None:
        if not peers or root.joinpath("comm").read_text().strip() != "codex":
            return False
        argv = root.joinpath("cmdline").read_bytes().split(b"\0", 2)
        if len(argv) < 2 or argv[1] != b"app-server":
            return False
    log = Path(rollout)
    if not Codex.rollout(CODEX, log, sid):
        return False
    regular(log)
    lock = CODEX / Codex.WRITERS / (sid + Codex.LOCK_SUFFIX)
    regular(lock)
    connected, opened, held = peers is None, False, False
    for fd, link in descriptors(pid):
        if peers and link in peers:
            connected = True
        elif link == str(log):
            opened = fd.samefile(log)
        elif link == str(lock):
            info = (root / "fdinfo" / fd.name).read_text()
            held = fd.samefile(lock) and bool(re.search(
                rf"^lock:\s+\d+:\s+FLOCK\s+ADVISORY\s+WRITE\s+{pid}\s+", info, re.M))
    return bool(connected and opened and held and start(pid) == ticks)


def codex_id(proc, pane, ticks, explicit, rollouts=None):
    """Return the confirmed ID and every plausible reservation.
    A launch argument alone does not survive an in-process /resume.
    """
    path = CODEX / Codex.STATE
    if not path.exists():
        if any(CODEX.glob(Codex.STATE_PATTERN)):
            raise sqlite3.DatabaseError("unknown Codex state schema")
        return None, explicit
    with database(path) as state:
        rows = state.execute(Codex.IDENTITY, (proc["cwd"],)).fetchall()
    if not rows:
        return None, explicit
    title = (pane.get("terminal_title_stripped") or "").strip().casefold()
    born = time.time() - float(Path("/proc/uptime").read_text().split()[0]) + int(ticks) / os.sysconf("SC_CLK_TCK")
    # Codex labels the TUI with the workspace basename, even when a
    # different agent launched it. Keep literal matches as competing IDs.
    # Additional forms are usable only with a verified live writer.
    variants = {title}
    if pane.get("agent_status") == "blocked":
        variants.add(re.sub(r"^\[ [!.] \] action required \| ", "", title))
    folder = Path(proc["cwd"]).name.casefold()
    named, exact, launched, decorated = set(), set(), set(), set()
    ids = {} if rollouts is None else rollouts
    for sid, name, fallback, created, rollout in rows:
        if not UUID.fullmatch(sid):
            continue
        ids[sid] = rollout
        if any(isinstance(s, str) and s.strip() and
               title in (s.strip().casefold(), s.strip().casefold() + " | codex")
               for s in (name, fallback)):
            exact.add(sid)
        if any(isinstance(s, str) and s.strip() and
               any(s.strip().casefold() + " | " + suffix in variants
                   for suffix in ("codex", folder) if suffix)
               for s in (name, fallback)):
            decorated.add(sid)
        if any(isinstance(s, str) and len(s.strip()) >= 3 and title.startswith(s.strip().casefold())
               for s in (name, fallback)):
            named.add(sid)
        if isinstance(created, (int, float)) and abs(created / 1000 - born) <= 12:
            launched.add(sid)
    decorated -= exact
    exact |= decorated
    named = exact or named
    owners = writer_owners()
    direct = {k for k, v in owners.items() if v == proc["pid"] and k in ids}
    if direct:
        # The foreground process itself owns the writer. A table, a question
        # dialog or scrollback does not change which thread it has open.
        if len(direct) == 1 and (not named or direct <= named):
            sid = next(iter(direct))
            if verified_writer(proc["pid"], sid, ids[sid]):
                return sid, direct
        return None, direct | named | explicit
    # A daemon can serve several TUIs. Require a unique full title AND a
    # live peer. Never select the only open thread merely by elimination.
    if len(exact) == 1 and exact <= owners.keys():
        sid = next(iter(exact))
        try:
            if verified_writer(owners[sid], sid, ids[sid], codex_peers(proc["pid"])):
                return sid, exact
        except (OSError, subprocess.SubprocessError):
            pass
        return None, exact | explicit | launched
    if decorated:
        return None, exact | explicit | launched
    visible = visible_matches(pane["pane_id"], ids)
    candidates = named | launched | explicit | visible
    if (named or visible) & owners.keys():
        return None, candidates
    if len(visible) == 1:
        if visible <= (named or (explicit | launched)):
            return next(iter(visible)), visible
    if not visible and len(named) == 1 and named <= (explicit or launched):
        return next(iter(named)), named
    if not candidates and (pane.get("agent_status") == "blocked" or
                           (title and title not in ("codex", "openai codex"))):
        # A non-empty, unknown conversation is not a blank, just-started TUI.
        return None, set(ids)
    return None, candidates


def digest(*parts):
    return hashlib.sha256(json.dumps(parts, separators=(",", ":")).encode()).hexdigest()


def shell_target(pane, info):
    """A terminal stays addressable after its agent exits. Never reuse its
    agent binding for Bash or a replacement shell, even at the same pane ID.
    """
    if (pane.get("agent") or info["pane_id"] != pane["pane_id"]
            or not pane.get("terminal_id")):
        raise ValueError("not a shell pane")
    pid = info["shell_pid"]
    ticks = start(pid)
    root = Path("/proc", str(pid))
    cwd = os.readlink(root / "cwd")
    return digest("shell-v1", pane["pane_id"], pane["terminal_id"], pid, ticks, cwd), cwd


def prompt_matches(text, cwd):
    # recent_unwrapped joins long paths even on narrow screens. Match a whole
    # prompt, not merely output ending in '$', an editable draft or PS2.
    lines = text.rstrip().splitlines()
    if not lines:
        return False
    shown = cwd
    if cwd == str(HOME) or cwd.startswith(str(HOME) + "/"):
        shown = "~" + cwd[len(str(HOME)):]
    return bool(re.fullmatch(
        r"(?:\([^()\n]{1,128}\) )*[\w.-]+@[\w.-]+:(?:" +
        re.escape(shown) + "|" + re.escape(cwd) + r")[#$]", lines[-1]))


def blank_prompt(pane, rpc, cwd, cols):
    def read(source):
        snap = rpc("pane.read", pane_id=pane["pane_id"], lines=6,
                   source=source, format="text", strip_ansi=True)["read"]
        if snap["pane_id"] != pane["pane_id"] or snap.get("terminal_id", pane["terminal_id"]) != pane["terminal_id"]:
            raise ValueError("terminal changed")
        return snap["text"]

    text = read("recent_unwrapped")
    # Bash's "read -e -p" can use the same tty mode as readline and can
    # even supply a prompt identical to PS1. Reject a visible pending read.
    recent = text.rstrip().splitlines()
    if len(recent) > 1 and re.search(r"\bread\b.*\s-[A-Za-z]*p", recent[-2]):
        return False
    if prompt_matches(text, cwd):
        return True
    # After shrinking the PTY, Herdr can prepend a fragment of the old
    # prompt to the new one. Only accept a full prompt occupying complete
    # physical rows and a final partial row, preceded by its own fragments.
    if not text.strip().endswith(("$", "#")) or cols < 10:
        return False
    merged = text.rstrip().splitlines()[-1]
    rows = read("recent").rstrip().splitlines()
    for count in range(2, min(len(rows), 6) + 1):
        if len(rows[-count]) != cols or not rows[-count].isascii():
            break
        prompt = "".join(rows[-count:])
        if prompt_matches(prompt, cwd) and merged.endswith(prompt):
            prefix = merged[:-len(prompt)]
            if not prefix or len(prefix) > 6 * cols or len(prefix) % cols:
                return False
            # Several consecutive resizes can leave prefixes of different
            # lengths. Each must be an exact incomplete copy of this prompt.
            for _ in range(6):
                if not prefix:
                    return True
                n = 0
                while n < min(len(prompt), len(prefix)) and prefix[n] == prompt[n]:
                    n += 1
                if n < 8 or n == len(prompt):
                    return False
                prefix = prefix[n:]
            return not prefix
    return False


def shell_status(pane, info, rpc):
    binding, cwd = shell_target(pane, info)
    status = dict(binding=binding, shell_ready=False, can_close=False,
                  close_reason="未确认空闲的 Bash 提示符，请先在原始终端检查。")
    pid = info["shell_pid"]
    root = Path("/proc", str(pid))
    try:
        if not root.joinpath("exe").samefile("/bin/bash"):
            return status
        status["shell"] = True
        group = info["foreground_processes"]
        if (len(group) != 1 or group[0]["pid"] != pid or group[0]["name"] != "bash"
                or info["foreground_process_group_id"] != pid or os.getpgid(pid) != pid
                or group[0].get("cwd") != cwd
                or pane.get("agent_status") in ("working", "busy", "blocked")):
            status["close_reason"] = "终端仍有前台任务，请先在原始终端检查。"
            return status
        # Bash builtins are not child processes. Require the interactive
        # readline TTY mode, a sleeping shell and an empty prompt together.
        if root.joinpath("stat").read_text().rsplit(")", 1)[1].split()[0] != "S":
            return status
        if not re.fullmatch(r"/dev/pts/\d+", os.readlink(root / "fd/0")):
            return status
        fd = os.open(root / "fd/0", os.O_RDONLY | os.O_NOCTTY | os.O_NONBLOCK)
        try:
            flags = termios.tcgetattr(fd)[3]
            cols = os.get_terminal_size(fd).columns
        finally:
            os.close(fd)
        if flags & (termios.ECHO | termios.ICANON) or not flags & termios.ISIG:
            return status
        if not blank_prompt(pane, rpc, cwd, cols) or shell_target(pane, info)[0] != binding:
            return status
        status["shell_ready"] = True
        if root.joinpath("task", str(pid), "children").read_text().split():
            status["close_reason"] = "终端有后台或已暂停的任务，请先在原始终端检查 jobs。"
            return status
        status.update(can_close=True, close_reason="")
    except ERRORS + (termios.error,):
        pass
    return status


def recent_lines(path, flags, max_bytes=None, require_newline=False):
    """Read a snapshot backwards, lazily. Keep one block and one spanning
    record, not the whole file. Offsets remain absolute across page requests.
    """
    expected = regular(path)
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


# Only the persistent reader can reuse these times across calls. Never cache
# ownership or a binding. The log must still pass regular() on each listing.
MESSAGE_TIMES = {}


def jsonl_message_time(agent, path, sid, cwd):
    info = regular(path)
    key = (agent, sid, cwd)
    stamp = (info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns)
    saved = MESSAGE_TIMES.get(key)
    if saved and saved[0] == stamp:
        return saved[1]
    updated = scan_message_time(agent, path, sid, cwd)
    if len(MESSAGE_TIMES) >= 128 and key not in MESSAGE_TIMES:
        del MESSAGE_TIMES[next(iter(MESSAGE_TIMES))]
    MESSAGE_TIMES[key] = (stamp, updated)
    return updated


def scan_message_time(agent, path, sid, cwd):
    # Bound the cost of listing idle panes with large logs. A partial write,
    # tool result or metadata-only resume must never promote an old thread.
    for _, line in recent_lines(path, {}, 8 * 1024 * 1024, require_newline=True):
        if agent == Agy.AGENT and Agy.USER_MARKER not in line and Agy.PLANNER_MARKER not in line:
            continue
        try:
            row = json.loads(line)
            if not isinstance(row, dict):
                continue
            if agent == Claude.AGENT:
                role, message = row.get("type"), row.get("message")
                if (row.get("sessionId") != sid or role not in ("user", "assistant")
                        or not isinstance(message, dict) or message.get("role") != role
                        or any(row.get(k) for k in Claude.HISTORY_EXCLUDED)):
                    continue
                directory = row.get("cwd", cwd)
                if (not isinstance(directory, str) or "\0" in directory or ".." in Path(directory).parts
                        or not Path(directory).is_relative_to(cwd)):
                    continue
                parts = Claude.parts(role, message.get("content"), row)
                if not any(kind == role and text.strip() for _, kind, text in parts):
                    continue
                stamp = row.get("timestamp")
            else:
                if row.get("status") != Agy.COMPLETE or row.get("error"):
                    continue
                kind, content = (row.get("source"), row.get("type")), row.get("content")
                if kind == Agy.USER:
                    if row.get("tool_calls") or not Agy.prompt(content):
                        continue
                elif kind != Agy.PLANNER or not isinstance(content, str) or not content.strip():
                    continue
                stamp = row.get("created_at")
        except (TypeError, ValueError, RecursionError):
            continue
        # The most recent public message needs an unambiguous timestamp.
        if isinstance(stamp, str):
            # Older Python accepts three or six fractional digits. AGY may emit nanoseconds.
            iso = re.sub(r"\.(\d+)(?=Z|[+-])", lambda m: "." + m[1][:6].ljust(6, "0"), stamp)
            try:
                parsed = datetime.fromisoformat(iso.replace("Z", "+00:00"))
                if parsed.tzinfo is not None:
                    return int(parsed.timestamp() * 1000)
            except (ValueError, OverflowError, OSError):
                pass
        return None


def attach_update(pane, sid, cwd, rollouts):
    """Display-only message time. No file mtime, focus or status fallback."""
    try:
        agent = pane["agent"]
        if agent == Codex.AGENT:
            path = Path(rollouts[sid])
            if ".." in path.parts or not Codex.rollout(CODEX, path, sid):
                return
            regular(path)
            with database(CODEX / Codex.HISTORY) as db:
                row = db.execute(Codex.LAST_MESSAGE, (sid,)).fetchone()
            updated = row[0] if row else None
        elif agent == Claude.AGENT and Path(cwd).is_absolute():
            path = Claude.project(HOME, cwd) / (sid + ".jsonl")
            updated = jsonl_message_time(agent, path, sid, cwd)
        elif agent == Agy.AGENT:
            updated = jsonl_message_time(agent, Agy.transcript(AGY, sid), sid, cwd)
        else:
            return
        if type(updated) is int and 0 < updated <= 253_402_300_799_999:
            pane["updatedAt"] = updated
    except ERRORS + (RuntimeError,):
        pass  # An older schema or an unsafe log cannot affect the binding.


def identify(pane, group, *, listing=False):
    """Return (binding or None, reserved session IDs). Ambiguous evidence
    never grants write access. A newly started process without any current
    session can still receive its first message, with a process-only binding.
    """
    agent = pane.get("agent")
    if (agent not in AGENTS or not pane.get("terminal_id")
            or not pane.get("pane_id") or group["pane_id"] != pane["pane_id"]):
        raise ValueError("unidentified agent")
    matches = processes(group["foreground_processes"], agent)
    if len(matches) != 1:
        raise ValueError("ambiguous foreground process")
    proc = matches[0]
    pid, cwd = proc["pid"], proc["cwd"]
    if not cwd or (pane.get("foreground_cwd") and pane["foreground_cwd"] != cwd):
        raise ValueError("agent changed directory")
    ticks = start(pid)
    explicit = requested(agent, proc.get("argv") or [])
    rollouts = {}  # Reuse the existing state query, never scan sessions for an ID.
    if agent == Claude.AGENT:
        sid = claude_id(pid, cwd, ticks)
        reserved = {sid} if sid else explicit
    elif agent == Agy.AGENT:
        locks = set(agy_locks(pid))
        sid = next(iter(locks)) if len(locks) == 1 else None
        reserved = locks or explicit
    else:
        sid, reserved = codex_id(proc, pane, ticks, explicit, rollouts)
    if start(pid) != ticks:
        raise ValueError("process changed")
    if not sid and reserved:
        return None, reserved
    process = digest(pane["pane_id"], pane["terminal_id"], group["shell_pid"], agent, pid, ticks, cwd)
    if listing and sid:
        attach_update(pane, sid, cwd, rollouts)
    return {"binding": digest(process, sid) if sid else process, "processBinding": process,
            "sid": sid, "pid": pid, "cwd": cwd}, reserved


def resolve(pane, group, diagnostic=None, *, listing=False):
    # Export only fixed messages. SQLite exceptions, argv, /proc and paths
    # can contain private data and must not be sent to the UI.
    try:
        current, _ = identify(pane, group, listing=listing)
        if current:
            return current
        reason = "暂时无法唯一确定当前会话"
    except sqlite3.DatabaseError:
        reason = "暂时无法读取 Codex 会话数据库，请检查数据库状态或版本"
    except subprocess.SubprocessError:
        reason = "暂时无法读取终端状态"
    except (FileNotFoundError, ProcessLookupError):
        reason = "助手进程或会话记录正在变化"
    except PermissionError:
        reason = "没有权限读取助手进程或会话记录"
    except ERRORS:
        reason = "前台进程或会话记录与当前面板不一致"
    if diagnostic is not None and pane.get("agent"):
        diagnostic["identityReason"] = reason
    return None
