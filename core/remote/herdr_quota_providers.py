"""Read subscription limits via the signed-in CLIs. Never submit a model prompt."""
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime as _QuotaDatetime
import json
import os
from pathlib import Path
import selectors
import signal
import subprocess
import tempfile
import time

_QUOTA_COMMANDS = {
    "codex": ["app-server", "--listen", "stdio://"],
    "agy": ["usage", "--json"],
    "claude": ["--safe-mode", "--strict-mcp-config", "--no-session-persistence",
               "--tools", "", "--input-format", "stream-json", "--output-format",
               "stream-json", "--verbose", "-p"],
}
_QUOTA_TIMEOUT = 18
_QUOTA_BYTES = 1024 * 1024


class _QuotaError(Exception):
    pass


def _quota_reset(value):
    if isinstance(value, str):
        try:
            stamp = _QuotaDatetime.fromisoformat(value.replace("Z", "+00:00"))
            value = stamp.timestamp() if stamp.tzinfo else None
        except (ValueError, OverflowError, OSError):
            return None
    if type(value) in (int, float) and 1 <= value <= 253402300799:
        return int(value)
    return None


def _quota_rows(name, data):
    rows = {}

    def number(n, maximum=100):
        return type(n) in (int, float) and 0 <= n <= maximum

    def add(group, minutes, remaining, reset):
        if (not group or type(minutes) is not int or not 1 <= minutes <= 525600
                or not number(remaining)):
            return
        key = group, minutes
        row = dict(group=group, windowMinutes=minutes, remaining=round(float(remaining), 2),
                   resetsAt=_quota_reset(reset))
        # Conflicting duplicates cannot be assigned to a single quota.
        rows[key] = row if rows.get(key, row) == row else None

    def used(group, minutes, value, reset, precise=None):
        if number(value):
            n = precise if value != 100 and number(precise) else value
            add(group, minutes, 100 - n, reset)

    if name == "codex":
        buckets = data.get("rateLimitsByLimitId")
        bucket = buckets.get("codex") if buckets else data.get("rateLimits")
        if isinstance(bucket, dict) and bucket.get("limitId") in (None, "codex"):
            for key in ("primary", "secondary"):
                w = bucket.get(key)
                if isinstance(w, dict):
                    used("codex", w.get("windowDurationMins"), w.get("usedPercent"), w.get("resetsAt"))
    elif name == "agy":
        if data.get("status") != "SUCCESS":
            _quota_failure(data.get("error"))
        if data["command"]["name"] != "usage":
            raise _QuotaError("unsupported")
        groups = {"Gemini Models": "gemini", "Claude and GPT models": "agy_shared"}
        for group in data["command"]["data"]["groups"]:
            kind = groups.get(group.get("name")) if isinstance(group, dict) else None
            if not kind:
                continue
            for w in group.get("buckets") or []:
                if not isinstance(w, dict):
                    continue
                minutes = {"5h": 300, "weekly": 10080}.get(w.get("window"))
                fraction = w.get("remaining_fraction")
                if number(fraction, 1):
                    add(kind, minutes, 100 * fraction, w.get("reset_time"))
    else:
        limits = data.get("rate_limits")
        if not limits:
            raise _QuotaError("unavailable")
        for key, group in (("five_hour", "claude"), ("seven_day", "claude"),
                           ("seven_day_opus", "opus"), ("seven_day_sonnet", "sonnet"),
                           ("seven_day_oauth_apps", "oauth")):
            w = limits.get(key)
            if isinstance(w, dict):
                used(group, 300 if key == "five_hour" else 10080, w.get("utilization"),
                     w.get("resets_at"), w.get("utilization_precise"))
        # Do not fold dynamically named per-model limits into the overall allowance.
        named = set(rows)
        for w in limits.get("limits") or []:
            if not isinstance(w, dict):
                continue
            minutes = {("session", "session"): 300, ("weekly_all", "weekly"): 10080}.get(
                (w.get("kind"), w.get("group")))
            scope = w.get("scope") or {}
            if (minutes and ("claude", minutes) not in named and isinstance(scope, dict)
                    and scope.get("model") is None and scope.get("surface") is None):
                used("claude", minutes, w.get("percent"), w.get("resets_at"), w.get("percent_precise"))
    result = [row for row in rows.values() if row]
    if not result:
        raise _QuotaError("unsupported")
    return sorted(result, key=lambda r: r["windowMinutes"])


def _quota_failure(error):
    # Only return a fixed code. CLI diagnostics can contain account data and paths.
    reason = str(error).lower()
    if any(s in reason for s in ("please sign in", "not logged in", "login required",
                                 "authentication required", "not authenticated", "unauthorized")):
        raise _QuotaError("login")
    if any(s in reason for s in ("unknown option", "unknown command", "unrecognized subcommand",
                                 "unknown request", "unsupported request", "method not found")):
        raise _QuotaError("unsupported")
    raise _QuotaError("unavailable")


def _quota_local_proxy():
    # SSH exec sessions may not inherit a proxy set by interactive CLI wrappers.
    # Only accept a loopback HTTP port in the same private store as the cache.
    try:
        with alias_directory() as directory:
            with alias_file(directory, "quota-proxy-port", os.O_RDONLY) as fd:
                raw = os.read(fd, 8)
        port = raw.strip()
        if len(raw) < 8 and port.isdigit() and 1 <= int(port) <= 65535:
            return "http://127.0.0.1:" + str(int(port))
    except (OSError, ValueError):
        pass
    return None


def _quota_env():
    env = os.environ.copy()
    paths = [str(Path.home() / ".local/bin"), *env.get("PATH", os.defpath).split(os.pathsep)]
    env["PATH"] = os.pathsep.join(p for p in paths if os.path.isabs(p))
    if not any(env.get(k) for k in (
            "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy")):
        proxy = env.get("QUOTA_PROXY") or _quota_local_proxy()
        if proxy:
            env.update(HTTP_PROXY=proxy, HTTPS_PROXY=proxy)
    env.update(DISABLE_AUTOUPDATER="1", DISABLE_TELEMETRY="1", DISABLE_ERROR_REPORTING="1")
    return env


def _quota_exchange(name, p, deadline):
    def send(packet):
        p.stdin.write((json.dumps(packet) + "\n").encode())

    if name == "codex":
        info = {"name": "herdr_remote", "title": "Herdr Remote", "version": "1"}
        send({"id": 1, "method": "initialize", "params": {"clientInfo": info}})
        expected = 1
    else:
        if name == "claude":
            send({"type": "control_request", "request_id": "quota",
                  "request": {"subtype": "get_usage", "skip_behaviors": True}})
        p.stdin.close()

    out, err = bytearray(), bytearray()
    budget = _QUOTA_BYTES
    with selectors.DefaultSelector() as pipes:
        pipes.register(p.stdout, selectors.EVENT_READ, out)
        pipes.register(p.stderr, selectors.EVENT_READ, err)
        while pipes.get_map():
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise TimeoutError()
            for key, _ in pipes.select(remaining):
                chunk = os.read(key.fd, 65536)
                if not chunk:
                    pipes.unregister(key.fd)
                    continue
                budget -= len(chunk)
                if budget < 0:
                    raise _QuotaError("unsupported")
                key.data.extend(chunk)
                if name != "codex" or key.data is err or b"\n" not in chunk:
                    continue
                # The app-server needs stdin left open until both RPCs complete.
                lines = out.split(b"\n")
                out[:] = lines.pop()
                for line in lines:
                    event = json.loads(line)
                    if type(event.get("id")) is not int or event["id"] != expected:
                        continue
                    if "error" in event:
                        _quota_failure(event["error"])
                    if expected == 2:
                        return event["result"]
                    if not isinstance(event["result"], dict):
                        raise _QuotaError("unsupported")
                    send({"method": "initialized"})
                    send({"id": 2, "method": "account/rateLimits/read"})
                    expected = 2
    if p.wait(timeout=max(0, deadline - time.monotonic())) or not out:
        _quota_failure(err)
    if name == "agy":
        return json.loads(out)
    if name == "claude":
        for line in out.splitlines():
            event = json.loads(line)
            if event.get("type") == "control_response":
                reply = event["response"]
                if reply.get("request_id") == "quota":
                    if reply["subtype"] == "success":
                        return reply["response"]
                    _quota_failure(reply.get("error"))
    raise _QuotaError("unsupported")


def _quota_request(name):
    deadline = time.monotonic() + _QUOTA_TIMEOUT
    with tempfile.TemporaryDirectory(prefix="herdr-quota-", dir="/tmp") as directory:
        with subprocess.Popen([name, *_QUOTA_COMMANDS[name]], cwd=directory, env=_quota_env(),
                              stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                              start_new_session=True, bufsize=0) as p:
            try:
                result = _quota_exchange(name, p, deadline)
                p.stdin.close()
                if p.returncode is None:
                    try:
                        p.wait(timeout=max(0, min(0.5, deadline - time.monotonic())))
                    except subprocess.TimeoutExpired:
                        pass
                return result
            finally:
                # This child owns a new process group. Kill its helpers too, even
                # if the leader exited while a helper still holds the pipe open.
                if p.returncode is None:
                    try:
                        os.killpg(p.pid, signal.SIGKILL)
                    except ProcessLookupError:
                        pass


def _quota_check(name):
    try:
        return {"error": None, "rows": _quota_rows(name, _quota_request(name))}
    except _QuotaError as e:
        code = e.args[0]
    except (TimeoutError, subprocess.TimeoutExpired):
        code = "timeout"
    except FileNotFoundError:
        code = "missing"
    except (KeyError, AttributeError, ValueError, TypeError, RecursionError, OverflowError):
        code = "unsupported"
    except (OSError, subprocess.SubprocessError):
        code = "unavailable"
    return {"error": code, "rows": []}


def query_all():
    with ThreadPoolExecutor(max_workers=3) as pool:
        return dict(zip(_QUOTA_COMMANDS, pool.map(_quota_check, _QUOTA_COMMANDS)))
