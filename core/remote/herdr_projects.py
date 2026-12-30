"""Shared project order, membership and per-project UTF-8 track files.

Bundled after herdr_aliases.py. Writers (including cooperating local editors)
lock .projects.lock before changing a file, never the inode being replaced.
"""
import base64
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import time


HOME = Path.home()
INDEX = "projects-v1.json"
INDEX_LIMIT = 2 * 1024 * 1024
TRACK_LIMIT = 128 * 1024
PROJECT_ID = re.compile(r"[0-9a-f]{32}")
MEMBER = re.compile(
    r'\["w[A-Za-z0-9]{1,32}:p[A-Za-z0-9]{1,32}","term_[A-Za-z0-9]{1,64}"\]'
    r'|s:(?:codex|claude|agy):[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}')


def check(ok):
    if not ok:
        raise ValueError()


def group_ids(groups):
    check(isinstance(groups, list) and len(groups) <= 256)
    ids, names, members = set(), set(), set()
    for row in groups:
        check(isinstance(row, dict) and row.keys() == {"id", "name", "members"})
        key, name = row["id"], row["name"]
        check(PROJECT_ID.fullmatch(key) and key not in ids)
        check(valid_name(name) and 1 <= len(name) <= 48 and name != "未分组" and name.lower() not in names)
        ids.add(key)
        names.add(name.lower())
        check(isinstance(row["members"], list) and len(members) + len(row["members"]) <= 4096)
        for member in row["members"]:
            check(MEMBER.fullmatch(member) and member not in members)
            members.add(member)
    return ids


def identity(meta):
    return meta.st_dev, meta.st_ino, meta.st_size, meta.st_mtime_ns, meta.st_ctime_ns


def current(directory, name):
    try:
        return identity(os.stat(name, dir_fd=directory, follow_symlinks=False))
    except FileNotFoundError:
        return None


def read_file(directory, name, limit):
    with alias_file(directory, name, os.O_RDONLY) as fd:
        before = identity(os.fstat(fd))
        with os.fdopen(fd, "rb", closefd=False) as stream:
            raw = stream.read(limit + 1)
        check(len(raw) <= limit and before == identity(os.fstat(fd)))
    return raw, before


def read_index(directory):
    try:
        raw, version = read_file(directory, INDEX, INDEX_LIMIT)
    except FileNotFoundError:
        return {"revision": 0, "groups": []}, set(), None
    index = json.loads(raw.decode(), object_pairs_hook=unique_keys)
    check(isinstance(index, dict) and index.keys() == {"revision", "groups", "retired"})
    check(type(index["revision"]) is int and 1 <= index["revision"] <= MAX_REVISION)
    active = group_ids(index["groups"])
    retired = index.pop("retired")
    check(isinstance(retired, list) and all(PROJECT_ID.fullmatch(key) for key in retired))
    check(len(set(retired)) == len(retired) and not active.intersection(retired))
    return index, set(retired), version


def write_new(directory, name, raw):
    with alias_file(directory, name, os.O_WRONLY | os.O_CREAT | os.O_EXCL) as fd:
        try:
            with os.fdopen(fd, "wb", closefd=False) as stream:
                stream.write(raw)
            os.fsync(fd)
            return identity(os.fstat(fd))
        except BaseException:
            os.unlink(name, dir_fd=directory)
            raise


def seed_track(directory, name, raw):
    # Link only fully synced bytes, atomically refusing any existing path.
    # Drop the staging name before publishing the project in the index.
    tmp = ".project-" + secrets.token_hex(16)
    stamp = write_new(directory, tmp, raw)
    try:
        os.link(tmp, name, src_dir_fd=directory, dst_dir_fd=directory, follow_symlinks=False)
    finally:
        os.unlink(tmp, dir_fd=directory)
    result = current(directory, name)
    check(result and result[:-1] == stamp[:-1])  # link/unlink changes ctime
    return result


def publish(directory, name, raw, version):
    tmp = ".project-" + secrets.token_hex(16)
    write_new(directory, tmp, raw)
    try:
        # Detect an external editor replacing or modifying the file while
        # the new bytes were being synced, even if it didn't take our lock.
        if current(directory, name) != version:
            return False
        os.replace(tmp, name, src_dir_fd=directory, dst_dir_fd=directory)
        tmp = None
        return True
    finally:
        if tmp is not None:
            os.unlink(tmp, dir_fd=directory)


def save_groups(directory, req, index, retired, version):
    new = group_ids(req["groups"])
    revision = req["revision"]
    check(type(revision) is int and 0 <= revision <= MAX_REVISION)
    if revision != index["revision"]:
        return dict(index, conflict=True)
    check(revision < MAX_REVISION and not new.intersection(retired))
    old = {g["id"] for g in index["groups"]}
    result = dict(revision=revision + 1, groups=req["groups"])
    raw = json.dumps(dict(result, retired=sorted(retired | (old - new))),
                     ensure_ascii=False, separators=(",", ":")).encode()
    check(len(raw) <= INDEX_LIMIT)
    # Only publish membership after exclusive creation of all new files.
    # A retired id stays reserved even if the user later removes its file.
    created = {}
    try:
        for row in result["groups"]:
            if row["id"] not in old:
                name = row["id"] + ".track"
                created[name] = seed_track(directory, name, ("# " + row["name"] + "\n").encode())
        if created:
            os.fsync(directory)
        check(publish(directory, INDEX, raw, version))
    except BaseException:
        for name, stamp in created.items():
            if current(directory, name) == stamp:
                os.unlink(name, dir_fd=directory)
        raise
    os.fsync(directory)
    return dict(result, conflict=False)


def track_result(raw, conflict):
    return dict(revision=hashlib.sha256(raw).hexdigest(), text=raw.decode(), conflict=conflict)


def track(directory, req, index):
    key = req["id"]
    check(PROJECT_ID.fullmatch(key) and any(g["id"] == key for g in index["groups"]))
    name = key + ".track"
    raw, version = read_file(directory, name, TRACK_LIMIT)
    if req["op"] == "track":
        return track_result(raw, False)
    check(re.fullmatch("[0-9a-f]{64}", req["revision"]) and isinstance(req["text"], str))
    new = req["text"].encode()
    check(len(new) <= TRACK_LIMIT)
    if hashlib.sha256(raw).hexdigest() != req["revision"]:
        return track_result(raw, True)
    if not publish(directory, name, new, version):
        return track_result(read_file(directory, name, TRACK_LIMIT)[0], True)
    os.fsync(directory)
    return track_result(new, False)


def projects(req):
    fields = {"read": {"op"}, "save": {"op", "revision", "groups"},
              "track": {"op", "id"}, "saveTrack": {"op", "id", "revision", "text"}}
    check(isinstance(req, dict) and req.keys() == fields.get(req.get("op")))
    if req["op"] == "read":
        try:
            with alias_directory() as directory:
                return dict(read_index(directory)[0], conflict=False)
        except FileNotFoundError:
            return dict(revision=0, groups=[], conflict=False)
    with alias_directory(create=req["op"] == "save") as directory, \
            alias_file(directory, ".projects.lock", os.O_CREAT | os.O_RDWR) as lock:
        for attempt in range(100):
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except BlockingIOError:
                if attempt == 99:
                    raise
                time.sleep(0.01)
        index, retired, version = read_index(directory)
        if req["op"] == "save":
            return save_groups(directory, req, index, retired, version)
        return track(directory, req, index)


def run_projects(payload):
    try:
        req = json.loads(base64.b64decode(payload, validate=True).decode(), object_pairs_hook=unique_keys)
        print(json.dumps(projects(req), separators=(",", ":")))
    except ALIAS_ERRORS:
        raise SystemExit(1) from None
