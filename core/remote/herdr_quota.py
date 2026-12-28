"""One private, replaceable quota snapshot per Linux account.

Bundled after herdr_aliases (private directory and file helpers) and
herdr_quota_providers. Only the normalized public response is cached.
"""
import fcntl
import json
import os
from pathlib import Path
import secrets
import time


HOME = Path.home()
QUOTA_FILE = "quota-v1.json"
QUOTA_LIMIT = 16 * 1024
QUOTA_GROUPS = {"codex": ("codex",), "agy": ("gemini", "agy_shared"),
                "claude": ("claude", "opus", "sonnet", "oauth")}
QUOTA_ERRORS = ("missing", "login", "timeout", "unavailable", "unsupported")


def _quota_time(value):
    return type(value) is int and 1 <= value <= 253402300799


def _valid_quota_rows(kind, rows):
    if not isinstance(rows, list) or len(rows) > 16:
        return False
    seen = set()
    for row in rows:
        if not isinstance(row, dict) or row.keys() != {"group", "windowMinutes", "remaining", "resetsAt"}:
            return False
        group, window, remaining = row["group"], row["windowMinutes"], row["remaining"]
        if not (group in QUOTA_GROUPS[kind] and type(window) is int and 1 <= window <= 525600
                and type(remaining) in (int, float) and 0 <= remaining <= 100
                and (row["resetsAt"] is None or _quota_time(row["resetsAt"]))
                and (group, window) not in seen):
            return False
        seen.add((group, window))
    return True


def _read_quota(directory):
    try:
        with alias_file(directory, QUOTA_FILE, os.O_RDONLY) as fd:
            meta = os.fstat(fd)
            with os.fdopen(fd, "rb", closefd=False) as stream:
                raw = stream.read(QUOTA_LIMIT + 1)
    except FileNotFoundError:
        return None, None
    return _parse_quota(raw), (meta.st_ino, meta.st_mtime_ns)


def _parse_quota(raw):
    if len(raw) > QUOTA_LIMIT:
        return None
    try:
        data = json.loads(raw.decode("utf-8"), object_pairs_hook=unique_keys)
    except (ValueError, RecursionError, OverflowError):
        return None
    if not (isinstance(data, dict) and data.keys() == {"checkedAt", "providers"}
            and _quota_time(data["checkedAt"]) and data["checkedAt"] <= time.time()
            and isinstance(data["providers"], list) and len(data["providers"]) == len(QUOTA_GROUPS)):
        return None
    for kind, item in zip(QUOTA_GROUPS, data["providers"]):
        if not (isinstance(item, dict) and item.keys() == {"id", "updatedAt", "error", "rows"}
                and item["id"] == kind and _valid_quota_rows(kind, item["rows"])):
            return None
        updated, error = item["updatedAt"], item["error"]
        if item["rows"]:
            if not (_quota_time(updated) and updated <= data["checkedAt"]):
                return None
        elif updated is not None:
            return None
        if error not in QUOTA_ERRORS and not (error is None and updated == data["checkedAt"]):
            return None
    return data


def _write_quota(directory, data):
    raw = json.dumps(data, separators=(",", ":"), allow_nan=False).encode()
    if len(raw) > QUOTA_LIMIT:
        raise ValueError()
    tmp = ".quota-" + secrets.token_hex(16)
    with alias_file(directory, tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL) as fd:
        try:
            with os.fdopen(fd, "wb", closefd=False) as stream:
                stream.write(raw)
            os.fsync(fd)
            os.replace(tmp, QUOTA_FILE, src_dir_fd=directory, dst_dir_fd=directory)
        except BaseException:
            os.unlink(tmp, dir_fd=directory)
            raise
    os.fsync(directory)


def _query_quota(cached, timeout=False):
    try:
        reply = {} if timeout else query_all()
    except Exception:
        reply = {}
    now = int(time.time())
    previous = {p["id"]: p for p in cached["providers"]} if cached and cached["checkedAt"] <= now else {}
    providers = []
    for kind in QUOTA_GROUPS:
        item = reply.get(kind) if isinstance(reply, dict) else None
        error = "timeout" if timeout else "unavailable"
        if isinstance(item, dict):
            if item.get("error") in QUOTA_ERRORS:
                error = item["error"]
            elif (item.get("error", False) is None and item.get("rows")
                  and _valid_quota_rows(kind, item["rows"])):
                providers.append(dict(id=kind, updatedAt=now, error=None, rows=item["rows"]))
                continue
            else:
                error = "unsupported"
        old = previous.get(kind, {})
        providers.append(dict(id=kind, updatedAt=old.get("updatedAt"), error=error, rows=old.get("rows", [])))
    return dict(checkedAt=now, providers=providers)


def _quota_fresh(cached):
    return cached and 0 <= time.time() - cached["checkedAt"] < 600


def quota(mode):
    cached = result = None
    read_only = mode not in ("auto", "refresh")
    try:
        with alias_directory(create=not read_only) as directory:
            cached, observed = _read_quota(directory)
            if read_only:
                return cached or dict(checkedAt=None, providers=[])
            if mode == "auto" and _quota_fresh(cached):
                return cached
            # Keep the lock independent of the replaced inode. A concurrent
            # manual refresh joins the leader instead of querying again.
            with alias_file(directory, ".quota.lock", os.O_RDWR | os.O_CREAT) as lock:
                deadline = time.monotonic() + 20
                joined = False
                while True:
                    try:
                        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                        break
                    except BlockingIOError:
                        joined = True
                        remaining = deadline - time.monotonic()
                        if remaining <= 0:
                            return _query_quota(cached, timeout=True)
                        time.sleep(min(0.05, remaining))
                # Replacement can finish between the first read and flock,
                # even twice within one second of wall clock time.
                cached, current = _read_quota(directory)
                if cached and current != observed:
                    return cached
                if joined:
                    return _query_quota(cached, timeout=True)
                result = _query_quota(cached)
                # Do not overwrite an unexpected replacement during the query.
                if _read_quota(directory)[1] == current:
                    _write_quota(directory, result)
                return result
    except (ValueError, OSError):
        # Never retry a live query just because writing the result failed.
        if read_only:
            return dict(checkedAt=None, providers=[])
        return result or _query_quota(cached)


def run_quota(mode):
    print(json.dumps(quota(mode), separators=(",", ":"), allow_nan=False))
