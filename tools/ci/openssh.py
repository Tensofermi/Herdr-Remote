#!/usr/bin/env python3
"""Exercise the native SSH client and two Rust clients against disposable Linux services.

Run as a non-root account after fetching the locked Cargo dependencies:
  python3 -I -B tools/ci/openssh.py --herdr /path/to/herdr
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import pwd
import re
import shlex
import shutil
import socket
import subprocess as sp
import tempfile
import time


# herdrdev/herdr v0.9.5, commit 2ecf19a92fc3a7fff75b6ce3655ef04f4625ec01.
# GitHub release asset 640898235 (herdr-linux-x86_64), digest pinned independently
# of the download. Never execute a different binary supplied by the runner.
HERDR_SHA256 = "14d9e8bc8b4a9e0118d77c32266f76d461f09b40342eb23752960bd89f59929d"
CORE = Path(__file__).resolve().parents[2] / "core"
LOOPBACK = "127.0.0.1"


def build_test():
    output = sp.check_output([
        "cargo", "test", "--offline", "--locked", "--test", "openssh_herdr",
        "--no-run", "--message-format=json-render-diagnostics",
    ], cwd=CORE, text=True, timeout=600)
    for msg in map(json.loads, output.splitlines()):
        if msg.get("target", {}).get("name") == "openssh_herdr" and msg.get("executable"):
            return msg["executable"]
    raise RuntimeError("Cargo did not produce the integration test")


def wait_for(predicate, description):
    deadline = time.monotonic() + 10
    while time.monotonic() < deadline:
        if predicate():
            return
        time.sleep(0.15)
    raise RuntimeError("Timed out waiting for " + description)


def stop(proc):
    if proc is not None and proc.poll() is None:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except sp.TimeoutExpired:
            proc.kill()
            proc.wait(timeout=5)


def alias_fixture(home, call):
    """A real foreground process with synthetic Claude registration and history."""
    cwd = home / "Claude"
    cwd.mkdir()
    # Multi-call coreutils dispatches by argv[0] and cannot run as "claude".
    shutil.copy("/usr/bin/python3", home / "claude")
    reply = json.loads(call(f"herdr workspace create --label names --focus --cwd {cwd}"))
    panel = reply["result"]["root_pane"]["pane_id"]
    if not re.fullmatch(r"[a-zA-Z0-9:]+", panel):
        raise RuntimeError("Invalid test panel")
    (home / "ask.py").write_text(r"""
import os, select, tty
tty.setraw(0)
cursor = 0
elapsed = 0
waiting = True
def draw():
    print("\x1b[H\x1b[2JWhich test layout?\r\n" +
          ("  1. Desktop\r\n❯ 2. Phone" if cursor else "❯ 1. Desktop\r\n  2. Phone") +
          "\r\nEnter to select · Esc to cancel", end="", flush=True)
draw()
while True:
    if waiting and not select.select([0], [], [], .09)[0]:
        elapsed += 1
        print(f"\x1b[5;1H⠋ Working ({elapsed}s · esc to interrupt)", end="", flush=True)
        continue
    key = os.read(0, 32)
    if key == b"\x1b[B":
        cursor = 1
        draw()
    elif key == b"\r":
        waiting = False
        print("\x1b[H\x1b[2JConfirmed-"+str(cursor), end="", flush=True)
    elif key == b"K":
        print("Dedicated-input",end="",flush=True)
""")
    command = shlex.join([str(home / "claude"), "-I", "-S", str(home / "ask.py")])
    call(f"herdr pane run {panel} {shlex.quote(command)}")
    wait_for(lambda: json.loads(call(f"herdr pane get {panel}"))["result"]["pane"].get("agent")
             == "claude", "synthetic Claude process")
    info = json.loads(call(f"herdr pane process-info --pane {panel}"))["result"]["process_info"]
    pid, = (p["pid"] for p in info["foreground_processes"] if p["name"] == "claude")
    ticks = Path("/proc", str(pid), "stat").read_text().rsplit(")", 1)[1].split()[19]
    sid = "10000000-1234-4abc-8123-000000000001"
    sessions = home / ".claude/sessions"
    sessions.mkdir(parents=True)
    (sessions / f"{pid}.json").write_text(json.dumps(dict(
        pid=pid, procStart=ticks, sessionId=sid, cwd=str(cwd))))
    project = home / ".claude/projects" / str(cwd).replace("/", "-")
    project.mkdir(parents=True)
    (project / f"{sid}.jsonl").write_text(json.dumps(dict(
        sessionId=sid, cwd=str(cwd), type="user", timestamp="2026-01-01T00:00:00.123Z",
        message=dict(role="user", content="Original title"))) + "\n")
    return panel


def run(home, server, test):
    account = pwd.getpwuid(os.getuid()).pw_name
    if not re.fullmatch(r"[a-zA-Z0-9._-]+", account) or not re.fullmatch(r"/[a-zA-Z0-9._/-]+", str(home)):
        raise RuntimeError("Use a simple test account and home path")
    env = dict(HOME=str(home), USER=account, LOGNAME=account, XDG_RUNTIME_DIR=str(home),
               PATH=f"{home}:/usr/bin:/bin", TERM="xterm-256color", SHELL="/bin/bash", LANG="C.UTF-8")
    config = home / ".config/herdr"
    config.mkdir(parents=True)
    (config / "config.toml").write_text(
        "onboarding = false\n[update]\nversion_check = false\nmanifest_check = false\n"
    )
    for key in ("host", "device0", "device1", "device2"):
        sp.run(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-C", "test-only",
                "-f", home / key], env=env, check=True, timeout=10)
    pin = sp.check_output(["ssh-keygen", "-lf", home / "host.pub", "-E", "sha256"],
                          env=env, text=True, timeout=5).split()[1]
    (home / "authorized_keys").write_text("".join(
        (home / f"device{i}.pub").read_text() for i in range(3)
    ))
    # Count Python starts in SSH exec channels. The Rust test later disables
    # new interpreters, while the existing reader should still handle requests.
    (home / "python3").write_text(
        '#!/bin/sh\nprintf x >> "$HOME/python-starts"\n'
        '[ ! -e "$HOME/no-python" ] || exit 19\nexec /usr/bin/python3 "$@"\n'
    )
    (home / "python3").chmod(0o700)
    (home / "command").write_text(
        f"#!/bin/sh\ncd {home} || exit 1\nexec /usr/bin/env -i "
        + shlex.join([f"{k}={v}" for k, v in env.items()])
        + ' /bin/bash --noprofile --norc -c "$SSH_ORIGINAL_COMMAND"\n'
    )
    (home / "command").chmod(0o700)
    with socket.socket() as reserved:
        reserved.bind((LOOPBACK, 0))
        port = reserved.getsockname()[1]
    (home / "known_hosts").write_text(f"[{LOOPBACK}]:{port} " + (home / "host.pub").read_text())
    (home / "sshd_config").write_text(f"""ListenAddress {LOOPBACK}
Port {port}
HostKey {home}/host
PidFile {home}/sshd.pid
AuthorizedKeysFile {home}/authorized_keys
AuthenticationMethods publickey
PasswordAuthentication no
PermitRootLogin no
AllowUsers {account}
DisableForwarding yes
PermitUserRC no
UsePAM no
PrintMotd no
ForceCommand {home}/command
""")
    ssh = ["ssh", "-q", "-F", "/dev/null", "-p", str(port), "-i", str(home / "device0"),
           "-o", "IdentitiesOnly=yes", "-o", "IdentityAgent=none", "-o", "BatchMode=yes",
           "-o", "ConnectTimeout=3", "-o", "GlobalKnownHostsFile=/dev/null",
           "-o", f"UserKnownHostsFile={home}/known_hosts", "-o", "StrictHostKeyChecking=yes"]
    destination = f"{account}@{LOOPBACK}"

    def call(command):
        return sp.check_output([*ssh, destination, command], cwd=home, env=env,
                               stdin=sp.DEVNULL, text=True, timeout=8)

    daemon = sp.Popen([server, "-D", "-e", "-f", home / "sshd_config"],
                      cwd=home, env=env, stderr=sp.DEVNULL)
    terminal = None
    try:
        wait_for(lambda: (home / "sshd.pid").exists() or daemon.poll() is not None, "OpenSSH")
        if daemon.poll() is not None or call('echo "$HOME"').strip() != str(home):
            raise RuntimeError("Disposable sshd failed to initialize")
        terminal = sp.Popen([*ssh, "-tt", destination, "stty cols 100 rows 36; exec herdr"],
                            cwd=home, env=env, stdin=sp.PIPE, stdout=sp.DEVNULL, stderr=sp.DEVNULL)
        wait_for(lambda: (config / "herdr.sock").is_socket(), "Herdr")
        background = alias_fixture(home, call)
        call(f"herdr workspace create --label smoke --focus --cwd {home}")
        with socket.socket(socket.AF_UNIX) as sock:
            sock.settimeout(4)
            sock.connect(str(config / "herdr.sock"))
            sock.sendall(b'{"id":"ci","method":"session.snapshot","params":{}}\n')
            panes = json.loads(sock.makefile("rb").readline())["result"]["snapshot"]["panes"]
        panel = next(p["pane_id"] for p in panes if p.get("focused"))
        if not re.fullmatch(r"[a-zA-Z0-9:]+", panel):
            raise RuntimeError("Invalid Herdr panel")
        call(f"herdr pane run {panel} 'echo native-$((21+21))'")
        wait_for(lambda: "native-42" in call(f"herdr pane read {panel}"), "native marker")
        sp.run([test, "--ignored", "--exact", "openssh_herdr", "--nocapture"], cwd=home,
               env=dict(env, TEST_PORT=str(port), TEST_PIN=pin, TEST_PANEL=panel, TEST_ALIAS_PANE=background),
               timeout=100, check=True)
        if terminal.poll() is not None or "accepted-yes-ci" not in call(f"herdr pane read {panel}"):
            raise RuntimeError("Native SSH lost the shared session")
        print("PASS native SSH retained the task after both clients disconnected")
    finally:
        try:
            # A failed assertion or a test timeout may interrupt the outage.
            paused, active = config / "herdr.sock.paused", config / "herdr.sock"
            if paused.is_socket() and not active.exists():
                paused.rename(active)
            if active.is_socket():
                sp.run([home / "herdr", "server", "stop"], env=env, cwd=home,
                       capture_output=True, timeout=6, check=True)
        finally:
            try:
                stop(terminal)
            finally:
                stop(daemon)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--herdr", type=Path, required=True)
    parser.add_argument("--sshd", type=Path, default=Path("/usr/sbin/sshd"))
    args = parser.parse_args()
    if os.getuid() == 0:
        raise SystemExit("Run under a regular test account, never as root")
    os.umask(0o077)
    with tempfile.TemporaryDirectory(prefix="herdr-ci-", dir=Path.home()) as temp:
        folder = Path(temp)
        binary = folder / "herdr"
        shutil.copyfile(args.herdr, binary)
        if hashlib.sha256(binary.read_bytes()).hexdigest() != HERDR_SHA256:
            raise SystemExit("Herdr release digest mismatch")
        binary.chmod(0o700)
        run(folder, args.sshd.resolve(), build_test())
