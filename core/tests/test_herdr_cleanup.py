"""Linux / WSL only. Every scenario gets its own disposable, private HOME."""
import importlib.util
import io
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest
from unittest import mock

SCRIPT = Path(__file__).resolve().parents[2] / "tools/herdr_cleanup.py"
NAME = "abcdefgh1234-report.txt"
PHOTO = "phone-aB0123456789.jpg"
JPEG = b"\xff\xd8\xff\xe0\x00\x10JFIF\x00\x01\x01\x00\x00\x01\x00\x01\x00\x00\xff\xd9"


class CleanupTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.home = Path(temp.name).resolve()
        spec = importlib.util.spec_from_file_location("herdr_cleanup", SCRIPT)
        self.tool = importlib.util.module_from_spec(spec)
        with mock.patch.dict(os.environ, HOME=str(self.home)):
            spec.loader.exec_module(self.tool)
        self.assertEqual(self.tool.HOME, self.home)
        self.uploads = self.home / self.tool.UPLOADS
        self.images = self.home / self.tool.IMAGES
        self.now = time.time_ns()

    def run_cli(self, *args, status=0):
        result = subprocess.run([sys.executable, "-I", "-B", str(SCRIPT), *args],
                                env={**os.environ, "HOME": str(self.home)},
                                capture_output=True, timeout=10)
        self.assertEqual(result.returncode, status, result.stderr)
        return result.stdout.decode()

    def age(self, path, days=31):
        stamp = self.now - days * self.tool.DAY_NS
        os.utime(path, ns=(stamp, stamp), follow_symlinks=False)
        return path

    def write(self, path, data=b"x", days=31, mode=0o600):
        path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        path.write_bytes(data)
        path.chmod(mode)
        return self.age(path, days)

    def test_preview_then_apply_both_platforms_and_repeat(self):
        desktop = Path(self.tool.files["upload"]("report.txt", 3, io.BytesIO(b"abc")).decode())
        self.age(desktop)
        mobile = self.write(self.images / PHOTO, JPEG)
        recent = self.write(self.uploads / NAME, days=29)
        before = mobile.stat()
        output = self.run_cli()
        self.assertIn("仅预览", output)
        self.assertIn(desktop.name, output)
        self.assertIn(mobile.name, output)
        self.assertNotIn(recent.name, output)
        self.assertEqual(mobile.stat().st_atime_ns, before.st_atime_ns)
        self.assertEqual(desktop.read_bytes(), b"abc")
        self.assertEqual(mobile.read_bytes(), JPEG)
        output = self.run_cli("--apply")
        self.assertIn("已删除 2 个", output)
        self.assertNotIn(desktop.name, output)
        self.assertFalse(desktop.exists())
        self.assertFalse(mobile.exists())
        self.assertTrue(recent.exists())
        self.assertIn("已删除 0 个", self.run_cli("--apply"))
        self.assertIn(recent.name, self.run_cli("--days", "7"))
        self.assertTrue(recent.exists())

    def test_exact_boundary_and_foreign_owner_do_not_qualify(self):
        path = self.write(self.uploads / NAME, days=30)
        with self.tool.files["directory"]([self.tool.UPLOADS]) as root:
            args = root, self.tool.UPLOADS, NAME
            self.assertIsNone(self.tool.candidate(*args, path.stat().st_mtime_ns))
            self.assertIsNotNone(self.tool.candidate(*args, self.now))
            with mock.patch.object(os, "geteuid", return_value=os.geteuid() + 1):
                self.assertIsNone(self.tool.candidate(*args, self.now))

    def test_names_modes_links_nested_files_and_size_limits_are_preserved(self):
        hard = self.write(self.uploads / NAME)
        os.link(hard, self.home / "copy")
        target = self.write(self.home / "unrelated")
        (self.uploads / "abcdefghijkl-link").symlink_to(target)
        (self.images).mkdir(mode=0o700)
        (self.images / "phone-ABCDEFGHIJKL.jpg").symlink_to(target)
        self.write(self.uploads / "short-file.txt")
        self.write(self.uploads / "ABCDEFGHIJKL-unsafe\nname.txt")
        self.write(self.uploads / "ABCDEFGHIJKL-.hidden")
        self.write(self.uploads / "ABCDEFGHIJKL-permissions", mode=0o640)
        self.write(self.uploads / "ABCDEFGHIJKL-setuid", mode=0o4600)
        self.write(self.uploads / "ABCDEFGHIJKL-zero", b"")
        self.write(self.uploads / "nested" / NAME)
        os.mkfifo(self.uploads / "ABCDEFGHIJKL-pipe", 0o600)
        self.age(self.uploads / "ABCDEFGHIJKL-pipe")
        self.write(self.images / PHOTO, b"not a JPEG")
        self.write(self.images / "phone-short.jpg", JPEG)
        self.write(self.images / "phone-123456789012.png", JPEG)
        self.write(self.images / "phone-123456789012.jpg", JPEG, mode=0o644)
        oversized = self.write(self.uploads / "abcdefghijkl-big")
        with oversized.open("ab") as file:
            file.truncate(self.tool.files["MAX_FILE"] + 1)
        self.age(oversized)
        before = set(self.home.rglob("*"))
        self.assertIn("已删除 0 个", self.run_cli("--apply"))
        self.assertEqual(set(self.home.rglob("*")), before)
        self.assertEqual(target.read_bytes(), b"x")

    def test_directory_checks_precede_any_removal(self):
        desktop = self.write(self.uploads / NAME)
        self.images.mkdir(mode=0o700)
        self.images.chmod(0o755)
        self.run_cli("--apply", status=1)
        self.assertTrue(desktop.exists())
        self.images.rmdir()
        other = self.write(self.home / "other" / PHOTO, JPEG)
        self.images.symlink_to(other.parent)
        self.run_cli("--apply", status=1)
        self.assertTrue(desktop.exists())
        self.assertTrue(other.exists())
        self.images.unlink()
        self.home.chmod(0o770)
        self.run_cli("--apply", status=1)
        self.assertTrue(desktop.exists())

    def test_directory_file_and_timestamp_replacement_fail_final_check(self):
        path = self.write(self.uploads / NAME)
        with self.tool.files["directory"]([self.tool.UPLOADS]) as root:
            args = root, self.tool.UPLOADS, NAME
            old = self.tool.candidate(*args, self.now)
            self.age(path, 40)
            with self.assertRaises(ValueError):
                self.tool.remove_checked(*args, old, self.now)
            old = self.tool.candidate(*args, self.now)
            path.rename(self.uploads / "moved")
            self.write(path, days=40)
            with self.assertRaises(ValueError):
                self.tool.remove_checked(*args, old, self.now)
            old = self.tool.candidate(*args, self.now)
            self.uploads.rename(self.home / "renamed")
            self.write(path)
            with self.assertRaises(ValueError):
                self.tool.remove_checked(*args, old, self.now)
            self.assertTrue(path.exists())
            self.assertTrue((self.home / "renamed" / NAME).exists())

    def test_missing_directories_and_invalid_flags_do_not_change_files(self):
        self.run_cli("--apply")
        self.assertFalse(list(self.home.iterdir()))
        path = self.write(self.uploads / NAME)
        for args in (("--app",), ("--apply", "--days", "0"), ("--apply", "--days", "-1"),
                     ("--apply", "--days", "0.5"), ("--apply", "--path", str(self.home))):
            self.run_cli(*args, status=2)
            self.assertTrue(path.exists())


if __name__ == "__main__":
    unittest.main()
