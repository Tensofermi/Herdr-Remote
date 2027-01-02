"""One transfer per SSH stdin. No persistent process or script."""
import contextlib
import json
import os
import re
import secrets
import socket
import stat
import string
import struct
import sys

HOME = os.path.expanduser("~")
UPLOADS = ".herdr-uploads"
OLD_IMAGES = ".claudedeck-images"
MAX_FILE = 20 * 1024 * 1024
MAX_IMAGE = 8 * 1024 * 1024
MAX_HTML = 2 * 1024 * 1024
HTML = (".htm", ".html")
TEXT = (".txt", ".md", ".markdown")


class TooLarge(ValueError):
    pass

SAFE_NAME = r"[A-Za-z0-9][A-Za-z0-9._-]{0,119}"
DIR_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW


def require(condition):
    if not condition:
        raise ValueError("invalid transfer")


@contextlib.contextmanager
def directory(parts, create_uploads=False):
    """Walk one component at a time, retaining the opened directory for openat."""
    fd = os.open(HOME, DIR_FLAGS)
    try:
        require(os.fstat(fd).st_uid == os.geteuid())
        if create_uploads:
            with contextlib.suppress(FileExistsError):
                os.mkdir(UPLOADS, 0o700, dir_fd=fd)
        for part in parts:
            require(part not in ("", ".", "..") and "/" not in part)
            child = os.open(part, DIR_FLAGS, dir_fd=fd)
            os.close(fd)
            fd = child
            info = os.fstat(fd)
            require(info.st_uid == os.geteuid())
            if part in (UPLOADS, OLD_IMAGES):
                require(stat.S_IMODE(info.st_mode) == 0o700)
        yield fd
    finally:
        os.close(fd)


def upload(name, size, source):
    require(re.fullmatch(SAFE_NAME, name))
    require(type(size) is int and 0 <= size <= MAX_FILE)
    token = "".join(secrets.choice(string.ascii_letters + string.digits) for _ in range(12))
    basename = token + "-" + name
    with directory([UPLOADS], create_uploads=True) as root:
        # O_EXCL protects existing files, including on a random name collision.
        fd = os.open(basename, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW,
                     0o600, dir_fd=root)
        try:
            with os.fdopen(fd, "wb") as dest:
                left = size
                while left:
                    chunk = source.read(min(128 * 1024, left))
                    require(chunk and dest.write(chunk) == len(chunk))
                    left -= len(chunk)
                require(not source.read(1))
                dest.flush()
                os.fsync(fd)
                info = os.fstat(fd)
                require(info.st_size == size and info.st_nlink == 1 and
                        stat.S_IMODE(info.st_mode) == 0o600)
        except BaseException:
            os.unlink(basename, dir_fd=root)
            raise
    return (HOME + "/" + UPLOADS + "/" + basename).encode("ascii")


def snapshot(method, **params):
    """Read metadata only from the user-owned Herdr socket."""
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as conn:
        conn.settimeout(5)
        conn.connect(HOME + "/.config/herdr/herdr.sock")
        peer = struct.unpack("3i", conn.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))
        require(peer[1] == os.geteuid())
        conn.sendall(json.dumps(dict(id="preview", method=method, params=params)).encode() + b"\n")
        with conn.makefile("rb") as stream:
            reply = json.loads(stream.readline(8 * 1024 * 1024))
    require(reply.get("id") == "preview")
    return reply["result"]


def verify_scratch(pane, terminal, sid):
    # No other brain files or sessions are eligible. Check the foreground
    # process and the held AGY presence lock on both sides of the read.
    require(pane and terminal and identity["UUID"].fullmatch(sid))
    target = snapshot("pane.get", pane_id=pane)["pane"]
    require(target["pane_id"] == pane and target["terminal_id"] == terminal and target.get("agent") == "agy")
    group = snapshot("pane.process_info", pane_id=pane)["process_info"]
    match = identity["resolve"](target, group)
    require(match and match["sid"] == sid)
    return match["binding"]


def project_roots(pane, terminal):
    require(isinstance(pane, str) and pane and isinstance(terminal, str) and terminal)
    return {p.get("foreground_cwd") for p in snapshot("session.snapshot")["snapshot"]["panes"]
            if p.get("pane_id") == pane and p.get("terminal_id") == terminal}


def image_parts(path, pane=None, terminal=None):
    require(path.startswith(HOME + "/") and len(path.encode()) <= 4096)
    require("\\" not in path and all(c.isprintable() for c in path))
    parts = path[len(HOME) + 1:].split("/")
    require(len(parts) >= 2 and all(parts))
    require(parts[-1].lower().endswith((".jpg", ".jpeg", ".png", ".gif", ".webp") + HTML + TEXT + (".pdf",)))
    if parts[0] == UPLOADS:
        require(len(parts) == 2 and re.fullmatch(r"[A-Za-z0-9]{12}-" + SAFE_NAME, parts[1]))
    elif parts[0] == ".gemini":
        require(len(parts) == 6 and parts[1:3] == ["antigravity-cli", "brain"]
                and parts[4] == "scratch" and not parts[5].startswith("."))
    elif parts[0] == OLD_IMAGES:
        require(len(parts) == 2 and re.fullmatch(r"phone-[A-Za-z0-9]{12}\.jpg", parts[1]))
    else:
        require(all(not p.startswith(".") for p in parts))
        # A pane at HOME never grants access to the entire home directory.
        require(pane and terminal)
        roots = project_roots(pane, terminal)
        require(any(HOME + "/" + "/".join(parts[:i]) in roots for i in range(1, len(parts))))
    return parts


def is_image(name, data):
    """Require matching container signatures before any file bytes leave the host."""
    ext = name.rsplit(".", 1)[-1].lower()
    if ext in ("jpg", "jpeg"):
        return len(data) >= 16 and data.startswith(b"\xff\xd8\xff") and data.endswith(b"\xff\xd9")
    if ext == "png":
        return (len(data) >= 45 and data.startswith(b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR")
                and data.endswith(b"\x00\x00\x00\x00IEND\xaeB\x60\x82"))
    if ext == "gif":
        return len(data) >= 14 and data[:6] in (b"GIF87a", b"GIF89a") and data.endswith(b";")
    return (ext == "webp" and len(data) >= 20 and data.startswith(b"RIFF")
            and int.from_bytes(data[4:8], "little") == len(data) - 8
            and data[8:16] in (b"WEBPVP8 ", b"WEBPVP8L", b"WEBPVP8X"))


def preview(path, pane, terminal):
    parts = image_parts(path, pane, terminal)
    html = parts[-1].lower().endswith(HTML)
    text = parts[-1].lower().endswith(TEXT)
    scratch = parts[0] == ".gemini"
    if scratch:
        binding = verify_scratch(pane, terminal, parts[3])
    limit = MAX_HTML if html or text else MAX_IMAGE
    with directory(parts[:-1]) as root:
        fd = os.open(parts[-1], os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW | os.O_NOCTTY,
                     dir_fd=root)
        with os.fdopen(fd, "rb") as source:
            info = os.fstat(fd)
            require(stat.S_ISREG(info.st_mode) and info.st_uid == os.geteuid()
                    and info.st_nlink == 1 and info.st_size > 0)
            if info.st_size > limit:
                raise TooLarge()
            data = source.read(info.st_size + 1)
            require(len(data) == info.st_size and os.fstat(fd).st_mtime_ns == info.st_mtime_ns)
    if scratch:
        require(verify_scratch(pane, terminal, parts[3]) == binding)
    if text:
        require(b"\0" not in data and data.decode("utf-8"))
    elif parts[-1].lower().endswith(".pdf"):
        require(data.startswith(b"%PDF-") and b"%%EOF" in data[-1024:])
    elif html:
        require(b"\0" not in data and "<" in data.decode("utf-8"))
    else:
        require(is_image(parts[-1], data))
    return data


def transfer(source):
    header = source.readline(8192)
    require(header.endswith(b"\n"))
    req = json.loads(header)
    if req["op"] == "upload":
        return upload(req["name"], req["size"], source)
    require(req["op"] == "preview" and not source.read(1))
    return preview(req["path"], req["pane"], req["terminal"])


def fail(code, message):
    sys.exit(json.dumps(dict(code=code, message=message, detail=""), ensure_ascii=False))


if __name__ == "__main__":
    try:
        sys.stdout.buffer.write(transfer(sys.stdin.buffer))
    except FileNotFoundError:
        fail("attachment_missing", "请确认附件、目录和 Herdr 服务仍然可用")
    except PermissionError:
        fail("attachment_permission", "附件操作被拒绝，请核对文件和目录权限")
    except TooLarge:
        fail("attachment_large", "附件过大，图片和 PDF 上限 8 MiB，网页和文本上限 2 MiB")
    except ValueError:
        fail("attachment_invalid", "附件不可用，请检查当前项目目录、文件权限或格式")
    except Exception:
        fail("attachment_failed", "附件不可用，请检查当前项目目录、文件权限或格式")
