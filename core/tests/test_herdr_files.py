"""Linux / WSL: python3 -B core/tests/test_herdr_files.py -v

Use a private temporary home, isolated files and a fake local Herdr socket.
No SSH client, existing session or user credentials are used.
"""
import base64
import importlib.util
import io
import json
import os
from pathlib import Path
import socket
import stat
import subprocess
import sys
import tempfile
import threading
import unittest
from unittest import mock

SCRIPT = Path(__file__).resolve().parents[1] / "remote/herdr_files.py"
spec = importlib.util.spec_from_file_location("herdr_files", SCRIPT)
files = importlib.util.module_from_spec(spec)
spec.loader.exec_module(files)
PNG = base64.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8"
                       "/x8AAwMCAO+jRz8AAAAASUVORK5CYII=")
GIF = base64.b64decode("R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==")
WEBP = base64.b64decode("UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA")
JPEG = b"\xff\xd8\xff\xe0\x00\x10JFIF\x00\x01\x01\x00\x00\x01\x00\x01\x00\x00\xff\xd9"


class FileTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.home = Path(temp.name)
        self.project = self.home / "Codex"
        self.project.mkdir()
        self.uploads = self.home / files.UPLOADS
        override = mock.patch.object(files, "HOME", str(self.home))
        override.start()
        self.addCleanup(override.stop)

    def upload(self, name, data, size=None):
        return Path(files.upload(name, len(data) if size is None else size, io.BytesIO(data)).decode())

    def test_transfer_errors_are_structured_and_do_not_disclose_paths(self):
        name = "PRIVATE-USER-CREDENTIAL"
        missing = str(self.home / files.UPLOADS / ("ABCDEFGHIJKL-" + name + ".jpg"))
        for req, code in ((dict(op="preview", path=missing, pane="p1", terminal="t1"), "attachment_missing"),
                          (dict(op="upload", name="../" + name, size=1), "attachment_invalid"),
                          (dict(op="preview"), "attachment_failed")):
            result = subprocess.run([sys.executable, "-I", "-B", str(SCRIPT)],
                                    env={**os.environ, "HOME": str(self.home)},
                                    input=json.dumps(req).encode() + b"\n", capture_output=True)
            self.assertNotEqual(result.returncode, 0)
            self.assertEqual(result.stdout, b"")
            self.assertNotIn(name.encode(), result.stderr)
            self.assertNotIn(str(self.home).encode(), result.stderr)
            error = json.loads(result.stderr)
            self.assertIn("附件", error["message"])
            self.assertEqual(error, dict(code=code, message=error["message"], detail=""))

    def test_real_stdin_bootstrap_and_exact_size_boundary(self):
        script = SCRIPT.read_bytes()
        bootstrap = ('import sys;exec(compile(sys.stdin.buffer.read(%d), "herdr_files.py", "exec"))'
                     % len(script))
        data = bytes(range(256)) * (files.MAX_FILE // 256)
        header = json.dumps({"op": "upload", "size": len(data), "name": "payload.bin"}).encode()
        result = subprocess.run([sys.executable, "-I", "-B", "-c", bootstrap],
                                env={**os.environ, "HOME": str(self.home)}, input=script + header + b"\n" + data, check=True, capture_output=True)
        saved = Path(result.stdout.decode())
        self.assertEqual(saved.parent, self.uploads)
        self.assertRegex(saved.name, r"^[a-zA-Z0-9]{12}-payload\.bin$")
        self.assertEqual(saved.read_bytes(), data)
        self.assertEqual(stat.S_IMODE(saved.stat().st_mode), 0o600)
        self.assertEqual(stat.S_IMODE(self.uploads.stat().st_mode), 0o700)

    def test_partial_oversize_or_failed_upload_leaves_no_files(self):
        for data, size in [(b"", files.MAX_FILE + 1), (b"x", 2), (b"abc", 2), (b"", -1)]:
            with self.assertRaises(ValueError):
                self.upload("sample.bin", data, size)
        with mock.patch.object(files.os, "fsync", side_effect=OSError("full disk")):
            with self.assertRaises(OSError):
                self.upload("sample.bin", b"data")
        self.assertEqual(list(self.uploads.iterdir()), [])

    def test_never_overwrite_follow_symlinks_or_accept_shell_tokens(self):
        for name in ("x;date", "..", "-name", "x\npwd", "/home/a", "../x", "$x", "a" * 121):
            with self.assertRaises(ValueError):
                self.upload(name, b"x")
        self.uploads.symlink_to(self.project, target_is_directory=True)
        with self.assertRaises(OSError):
            self.upload("sample.bin", b"x")
        self.assertEqual(list(self.project.iterdir()), [])
        self.uploads.unlink()
        with mock.patch.object(files.secrets, "choice", return_value="A"):
            existing = self.upload("sample.bin", b"first")
            with self.assertRaises(FileExistsError):
                self.upload("sample.bin", b"second")
            self.assertEqual(existing.read_bytes(), b"first")

    def test_images_only_in_device_upload_dirs(self):
        for name, data in (("a.png", PNG), ("b.jpeg", JPEG), ("c.gif", GIF), ("d.webp", WEBP)):
            path = self.upload(name, data)
            self.assertEqual(files.preview(str(path), "p1", "t1"), data)
        legacy = self.home / files.OLD_IMAGES
        legacy.mkdir(mode=0o700)
        path = legacy / "phone-aB0123456789.jpg"
        path.write_bytes(JPEG)
        self.assertEqual(files.preview(str(path), "p1", "t1"), JPEG)
        for name, data in (("a.png", JPEG), ("b.png", b"private"), ("c.svg", PNG)):
            with self.assertRaises(ValueError):
                files.preview(str(self.upload(name, data)), "p1", "t1")

    def test_document_links(self):
        pdf = b"%PDF-1.4\n%%EOF\n"
        with mock.patch.object(files, "project_roots", return_value={str(self.project)}):
            for name, content in [("demo.pdf", pdf), ("notes.txt", "文本".encode()), ("doc.md", b"# Test")]:
                path = self.project / name
                path.write_bytes(content)
                self.assertEqual(files.preview(str(path), "p1", "t1"), content)
                path.write_bytes(b"\x00bad")
                with self.assertRaises(ValueError):
                    files.preview(str(path), "p1", "t1")
        path = self.upload("brief.md", b"demo")
        self.assertEqual(files.preview(str(path), "p1", "t1"), b"demo")

    def test_scratch_requires_same_active_gemini(self):
        import re
        sid = "12345678-1234-4321-8abc-000000000002"
        folder = self.home / ".gemini" / "antigravity-cli" / "brain" / sid / "scratch"
        folder.mkdir(parents=True)
        path = folder / "result.pdf"
        data = b"%PDF-1.7\n%%EOF"
        path.write_bytes(data)
        pane = dict(pane_id="p1", terminal_id="t1", agent="agy")
        target = dict(sid=sid, binding="verified")
        lookup = mock.Mock(return_value=target)
        def rpc(method, **args):
            return dict(pane=pane) if method == "pane.get" else dict(process_info={})
        with mock.patch.object(files, "snapshot", side_effect=rpc), \
                mock.patch.object(files, "identity", dict(UUID=re.compile(r"[\da-f-]{36}"), resolve=lookup), create=True):
            self.assertEqual(files.preview(str(path), "p1", "t1"), data)
            for bad in (folder.parent / path.name, folder / ".hidden.pdf", folder / "../unexpected.pdf"):
                with self.assertRaises(ValueError):
                    files.preview(str(bad), "p1", "t1")
            with self.assertRaises(ValueError):
                files.preview(str(path), "p1", "other")
            lookup.side_effect = [target, dict(sid="other", binding="changed")]
            with self.assertRaises(ValueError):
                files.preview(str(path), "p1", "t1")

    def test_html_preserves_bytes_and_checks_project_type_and_size(self):
        path = self.project / "图表 1.HTML"
        good = "<details><summary>展开</summary>明细</details>".encode()
        with mock.patch.object(files, "project_roots", return_value={str(self.project)}) as roots:
            path.write_bytes(good)
            req = dict(op="preview", path=str(path), pane="p1", terminal="t1")
            self.assertEqual(files.transfer(io.BytesIO(json.dumps(req).encode() + b"\n")), good)
            roots.assert_called_once_with("p1", "t1")
            for bad in (b"<html>\xff", b"no markup", b"<p>\0", PNG, good * (files.MAX_HTML // len(good) + 1)):
                path.write_bytes(bad)
                with self.assertRaises(ValueError):
                    files.preview(str(path), "p1", "t1")
            path.write_bytes(good)
            link = self.project / "link.htm"
            link.symlink_to(path)
            with self.assertRaises(OSError):
                files.preview(str(link), "p1", "t1")
            roots.return_value = set()
            with self.assertRaises(ValueError):
                files.preview(str(path), "p1", "t1")

    def test_project_check_uses_local_daemon_only(self):
        path = self.project / "图.png"
        path.write_bytes(PNG)
        sock = self.home / ".config/herdr/herdr.sock"
        sock.parent.mkdir(parents=True)
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as server:
            server.settimeout(5)
            server.bind(str(sock))
            server.listen()
            requests = []

            def reply():
                conn, _ = server.accept()
                with conn:
                    requests.append(json.loads(conn.recv(1024)))
                    data = {"id": "preview", "result": {"snapshot": {
                        "panes": [{"foreground_cwd": str(self.project), "pane_id": "p1", "terminal_id": "t1"}]}}}
                    conn.sendall(json.dumps(data).encode() + b"\n")

            worker = threading.Thread(target=reply)
            worker.start()
            self.assertEqual(files.preview(str(path), "p1", "t1"), PNG)
            worker.join(timeout=5)
            self.assertEqual([r["method"] for r in requests], ["session.snapshot"])

    def test_forbids_hidden_paths_inactive_projects_and_home_as_root(self):
        with mock.patch.object(files, "project_roots", return_value={str(self.home), str(self.project)}):
            for relative in (".ssh/a.png", "a.png", "Codex/../a.png", "Codex/.env/a.png",
                             "Codex2/a.png", "Codex//a.png", "Pictures/a.png", "Codex/.key.png",
                             ".herdr-uploads/other.png", ".claudedeck-images/other.jpg"):
                with self.assertRaises(ValueError):
                    files.image_parts(str(self.home) + "/" + relative, "p1", "t1")
            for path in ("/etc/passwd", "http://example.org/a.png", "file:///tmp/foo.png"):
                with self.assertRaises(ValueError):
                    files.image_parts(path, "p1", "t1")

    def test_no_symlinks_hardlinks_special_or_oversized_files(self):
        image = self.project / "a.png"
        image.write_bytes(PNG)
        link = self.project / "b.png"
        link.symlink_to(image)
        nested = self.project / "nested"
        nested.symlink_to(self.project, target_is_directory=True)
        fifo = self.project / "fifo.png"
        os.mkfifo(fifo)
        huge = self.project / "large.png"
        with huge.open("wb") as out:
            out.truncate(files.MAX_IMAGE + 1)
        with mock.patch.object(files, "project_roots", return_value={str(self.project)}):
            for path in (link, nested / "a.png", fifo, huge):
                with self.assertRaises((ValueError, OSError)):
                    files.preview(str(path), "p1", "t1")
            os.link(image, self.project / "hard.png")
            with self.assertRaises(ValueError):
                files.preview(str(image), "p1", "t1")
        with mock.patch.object(files.os, "geteuid", return_value=os.geteuid() + 1):
            with self.assertRaises(ValueError):
                self.upload("owner.png", PNG)


if __name__ == "__main__":
    unittest.main()
