#!/usr/bin/env python3
"""Optional Linux maintenance utility. No deletion unless --apply is explicit."""
import argparse
from contextlib import ExitStack, suppress
import os
from pathlib import Path
import re
from runpy import run_path
import stat
import sys
import time


# Use the actual transfer policy, including the no-follow openat directory walk.
files = run_path(str(Path(__file__).resolve().parents[1] / "core/remote/herdr_files.py"))
HOME = Path(files["HOME"])
UPLOADS, IMAGES = files["UPLOADS"], files["OLD_IMAGES"]
DESKTOP_NAME = re.compile(r"[A-Za-z0-9]{12}-" + files["SAFE_NAME"])
PHONE_LIMIT = 4 * 1024 * 1024  # core/src/commands.rs decode_jpeg
DAY_NS = 86400 * 10**9


def trusted_home():
    if not HOME.is_absolute() or HOME == HOME.parent or HOME.resolve(strict=True) != HOME:
        return False
    info = HOME.lstat()
    return (stat.S_ISDIR(info.st_mode) and info.st_uid == os.geteuid()
            and os.getuid() == os.geteuid() and not info.st_mode & 0o022)


def candidate(root, folder, name, cutoff):
    if folder == UPLOADS:
        if not DESKTOP_NAME.fullmatch(name):
            return None
    elif folder == IMAGES:
        try:
            files["image_parts"](str(HOME / IMAGES / name))
        except ValueError:
            return None
    else:
        return None
    info = os.stat(name, dir_fd=root, follow_symlinks=False)
    if not (stat.S_ISREG(info.st_mode) and stat.S_IMODE(info.st_mode) == 0o600
            and info.st_uid == os.geteuid() and info.st_nlink == 1
            and info.st_dev == os.fstat(root).st_dev and info.st_mtime_ns < cutoff
            and 0 < info.st_size <= (PHONE_LIMIT if folder == IMAGES else files["MAX_FILE"])):
        return None
    if folder == IMAGES:
        # A manually added non-JPEG with a matching name is never a candidate.
        flags = os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW | os.O_NOCTTY | os.O_NOATIME
        fd = os.open(name, flags, dir_fd=root)
        try:
            if not os.path.samestat(info, os.fstat(fd)):
                return None
            sample = os.pread(fd, 14, 0) + os.pread(fd, 2, max(0, info.st_size - 2))
            if info.st_size < 16 or not files["is_image"](name, sample):
                return None
        finally:
            os.close(fd)
    return info


def remove_checked(root, folder, name, before, cutoff):
    # Reopen the fixed path to detect directory replacement and recheck the
    # entry immediately before unlinkat. Never resolve a candidate symlink.
    with files["directory"]([folder]) as current:
        if not trusted_home() or not os.path.samestat(os.fstat(root), os.fstat(current)):
            raise ValueError()
        info = candidate(current, folder, name, cutoff)
        if (info is None or not os.path.samestat(info, before) or info.st_size != before.st_size
                or info.st_mtime_ns != before.st_mtime_ns or info.st_ctime_ns != before.st_ctime_ns):
            raise ValueError()
        os.unlink(name, dir_fd=current)


def main(argv=None):
    parser = argparse.ArgumentParser(description="预览过期的 Herdr 上传副本", allow_abbrev=False)
    parser.add_argument("--days", type=int, default=30, help="保留天数，默认 30 天")
    parser.add_argument("--apply", action="store_true", help="实际删除符合条件的过期副本")
    args = parser.parse_args(argv)
    if not 1 <= args.days <= 36500:
        parser.error("保留天数应在 1 到 36500 之间")
    cutoff = time.time_ns() - args.days * DAY_NS
    count = total = failed = 0
    try:
        if not trusted_home():
            raise ValueError()
        with ExitStack() as stack:
            # Validate both directories before the first unlink. Missing
            # directories are normal and are never created by this utility.
            roots = {}
            for folder in (UPLOADS, IMAGES):
                with suppress(FileNotFoundError):
                    roots[folder] = stack.enter_context(files["directory"]([folder]))
            for folder, root in roots.items():
                with os.scandir(root) as entries:
                    for entry in entries:
                        try:
                            info = candidate(root, folder, entry.name, cutoff)
                            if info is None:
                                continue
                            if args.apply:
                                remove_checked(root, folder, entry.name, info, cutoff)
                            else:
                                print(f"~/{folder}/{entry.name}  {info.st_size} B")
                            count += 1
                            total += info.st_size
                        except (OSError, ValueError):
                            failed += 1
    except (OSError, ValueError, RuntimeError):
        print("无法安全检查目录，已停止。请核对当前账户、目录权限和链接。", file=sys.stderr)
        failed += 1
    action = "已删除" if args.apply else "仅预览，符合条件的文件有"
    print(f"{action} {count} 个，共 {total} B。保留最近 {args.days} 天的文件。")
    if failed:
        print("部分项目未能核对或处理，请检查后重新预览。", file=sys.stderr)
    return int(bool(failed))


if __name__ == "__main__":
    sys.exit(main())
