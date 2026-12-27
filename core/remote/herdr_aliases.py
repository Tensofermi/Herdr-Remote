"""Shared session names. Bundled in the same namespace as herdr_manage.py."""
from contextlib import contextmanager
import stat


ALIAS_FILE = "session-aliases.json"
ALIAS_LIMIT = 2 * 1024 * 1024
MAX_REVISION = 2**32 - 1
ALIAS_ERRORS = (OSError, ValueError, TypeError, RecursionError, OverflowError)


def valid_name(name):
    return (isinstance(name, str) and len(name) <= 64 and name == name.strip()
            and not re.search(r"[\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069\ud800-\udfff]", name))


@contextmanager
def alias_directory(create=False):
    # Pin each component by descriptor. A pre-existing symlink anywhere in
    # the path must never redirect a login to another account's storage.
    flags = os.O_DIRECTORY | os.O_RDONLY | os.O_NOFOLLOW
    if HOME.anchor != "/" or ".." in HOME.parts:
        raise ValueError()
    directory = os.open("/", flags)
    try:
        parents = HOME.parts[1:]
        for i, part in enumerate((*parents, ".local", "state", "herdr-remote")):
            if create and i >= len(parents):
                try:
                    os.mkdir(part, mode=0o700, dir_fd=directory)
                except FileExistsError:
                    pass
            child = os.open(part, flags, dir_fd=directory)
            os.close(directory)
            directory = child
        meta = os.fstat(directory)
        if meta.st_uid != os.geteuid() or stat.S_IMODE(meta.st_mode) != 0o700:
            raise PermissionError()
        yield directory
    finally:
        os.close(directory)


@contextmanager
def alias_file(directory, name, flags):
    fd = os.open(name, flags | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600, dir_fd=directory)
    try:
        meta = os.fstat(fd)
        if (not stat.S_ISREG(meta.st_mode) or meta.st_uid != os.geteuid()
                or meta.st_nlink != 1 or stat.S_IMODE(meta.st_mode) != 0o600):
            raise PermissionError()
        yield fd
    finally:
        os.close(fd)


def unique_keys(pairs):
    obj = dict(pairs)
    if len(obj) != len(pairs):
        raise ValueError()
    return obj


def read_aliases(directory):
    try:
        with alias_file(directory, ALIAS_FILE, os.O_RDONLY) as fd:
            with os.fdopen(fd, "rb", closefd=False) as stream:
                raw = stream.read(ALIAS_LIMIT + 1)
    except FileNotFoundError:
        return {}
    if len(raw) > ALIAS_LIMIT:
        raise ValueError()
    data = json.loads(raw.decode("utf-8"), object_pairs_hook=unique_keys)
    if (not isinstance(data, dict) or data.keys() != {"version", "entries"}
            or type(data["version"]) is not int or data["version"] != 1
            or not isinstance(data["entries"], dict)):
        raise ValueError()
    for key, row in data["entries"].items():
        kind, _, session = key.partition(":")
        if (kind not in KINDS or not SESSION.fullmatch(session) or not isinstance(row, dict)
                or row.keys() != {"sharedName", "nameRevision"} or not valid_name(row["sharedName"])
                or type(row["nameRevision"]) is not int or not 1 <= row["nameRevision"] <= MAX_REVISION):
            raise ValueError()
    return data["entries"]


def write_aliases(directory, entries):
    data = json.dumps({"version": 1, "entries": entries}, ensure_ascii=False, separators=(",", ":")).encode()
    if len(data) > ALIAS_LIMIT:
        raise ValueError()
    tmp = ".names-" + secrets.token_hex(16)
    with alias_file(directory, tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL) as fd:
        try:
            with os.fdopen(fd, "wb", closefd=False) as stream:
                stream.write(data)
            os.fsync(fd)
            os.replace(tmp, ALIAS_FILE, src_dir_fd=directory, dst_dir_fd=directory)
        except BaseException:
            os.unlink(tmp, dir_fd=directory)
            raise
    os.fsync(directory)


def name_entry(entries, key):
    return entries.get(key, {"sharedName": "", "nameRevision": 0})


def attach_names(rows, kind=None):
    # One atomic snapshot, never one file access per pane/session. Only
    # expose names for the server-verified rows in this reply.
    for row in rows:
        row.pop("sharedName", None)
        row.pop("nameRevision", None)
    try:
        with alias_directory() as directory:
            entries = read_aliases(directory)
    except FileNotFoundError:
        entries = {}
    except ALIAS_ERRORS:
        return
    for row in rows:
        if kind:
            key = kind + ":" + row["id"]
        elif row.get("sessionId") and row.get("binding") and row.get("processBinding"):
            provider = identity["AGENTS"].get(row.get("agent"))
            if not provider:
                continue
            key = provider.KIND + ":" + row["sessionId"]
        else:
            continue
        row.update(name_entry(entries, key))


def check_name_target(req):
    # The shared label follows the resolved conversation, not the pane,
    # the device that launched it or the session originally resumed there.
    pane = one(snapshot()["panes"], "pane_id", req["pane"])
    require(pane["terminal_id"] == req["terminal"] and pane.get("agent") == identity["PROVIDERS"][req["kind"]].AGENT)
    current = identity["resolve"](pane, checked_info(pane))
    require(current and current["sid"] == req["session"] and current["binding"] == req["binding"]
            and current["binding"] != current["processBinding"], "name_changed")


def rename(req):
    kind, session, name, revision = req["kind"], req["session"], req["name"], req["revision"]
    require(kind in KINDS and isinstance(session, str) and SESSION.fullmatch(session)
            and isinstance(req["binding"], str) and re.fullmatch("[0-9a-f]{64}", req["binding"])
            and valid_name(name) and type(revision) is int and 0 <= revision <= MAX_REVISION,
            "name_invalid")
    check_name_target(req)
    key = kind + ":" + session
    try:
        # The lock must survive replacement of the data file. Readers need
        # no lock, as they always see either the old or new complete file.
        with alias_directory(create=True) as directory, \
                alias_file(directory, ".names.lock", os.O_RDWR | os.O_CREAT) as lock:
            for attempt in range(50):
                try:
                    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    break
                except BlockingIOError:
                    if attempt == 49:
                        raise Refused("operation_busy")
                    time.sleep(0.01)
            entries = read_aliases(directory)
            check_name_target(req)
            previous = name_entry(entries, key)
            if previous["nameRevision"] != revision:
                return dict(previous, conflict=True)
            require(revision < MAX_REVISION, "name_unavailable")
            # Keep a tombstone for clears so an old editor cannot revive a name.
            entries[key] = dict(sharedName=name, nameRevision=revision + 1)
            write_aliases(directory, entries)
            return dict(entries[key], conflict=False)
    except ALIAS_ERRORS:
        raise Refused("name_unavailable")
