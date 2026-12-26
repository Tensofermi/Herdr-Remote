"""Provider-specific launch options. Executed on the SSH host via stdin."""
import json
from pathlib import Path
import re
import subprocess

LEVELS = ("none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra", "persistent")
# Verified via 'agy models' on AGY 1.6.0. Used only when live discovery is
# unavailable. Identical names in AGY and Claude Code use different argv.
AGY_OFFLINE = (
    ("gemini-4-neon", "Gemini 4 Neon", ["low", "medium", "high", "xhigh"]),
    ("gemini-4-carbon", "Gemini 4 Carbon", ["low", "medium", "high"]),
    ("gemini-helium", "Gemini Helium", ["low", "medium", "high", "xhigh"]),
    ("gemini-4-hydrogen", "Gemini 4 Hydrogen", ["low", "medium", "high", "xhigh"]),
    ("gemini-pro-orchestrator-neon", "Orchestrator (Neon)", []),
    ("gemini-pro-orchestrator", "Orchestrator (Carbon)", []),
    ("claude-opus-5-5", "Claude Opus 5.5", ["low", "medium", "high"]),
    ("claude-sonnet-5-5", "Claude Sonnet 5.5", ["low", "medium", "high"]),
)


def _parse_agy(text):
    # The CLI prints exact-id<TAB>Display name (Effort). Leave standalone
    # IDs intact. Never infer a tier that the provider didn't list.
    rows, groups = {}, {}
    for line in text.splitlines():
        key, tab, name = line.partition("\t")
        name = name.strip()
        if not (tab and re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_.:/+-]{0,119}", key)
                and name.isprintable() and 0 < len(name) <= 128):
            continue
        rows[key] = name
    for key, name in rows.items():
        base, _, level = key.rpartition("-")
        match = re.search(r"\s*\(([^()]*)\)\s*$", name)
        if base and base not in rows and level in LEVELS and match and match[1].lower() == level:
            row = groups.setdefault(base, dict(id=base, name=name[:match.start()] or base,
                                               efforts=[], requiresEffort=True))
            row["efforts"].append(level)
        else:
            groups[key] = dict(id=key, name=name, efforts=[], requiresEffort=False)
    for row in groups.values():
        row["efforts"].sort(key=LEVELS.index)
    return list(groups.values())


def _agy_models():
    # Discovery must not execute shell startup files, aliases or functions.
    # Keep the launch directory and the original process-group time limits.
    home = Path.home()
    exe, workspace = home / ".local/bin/agy", identity["work_dir"]("gm")
    if exe.is_file() and identity["available_dir"](workspace):
        try:
            p = subprocess.run(["/usr/bin/timeout", "-k", "2", "18", str(exe), "models"],
                               cwd=workspace, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                               stderr=subprocess.DEVNULL, timeout=22, check=True)
            rows = _parse_agy(p.stdout.decode("utf-8"))
            if rows:
                return rows
        except (OSError, UnicodeError, subprocess.SubprocessError):
            pass
    return [dict(id=key, name=name, efforts=levels, requiresEffort=bool(levels), fallback=True)
            for key, name, levels in AGY_OFFLINE]


def _cache(path):
    try:
        if not path.is_symlink() and path.is_file() and path.stat().st_size <= 8 * 1024 * 1024:
            data = json.loads(path.read_bytes())
            if isinstance(data, dict):
                return data
    except (OSError, ValueError, RecursionError):
        pass
    return {}


def _claude(home):
    folder = home / ".claude/cache/model-catalog"
    files = []
    for f in folder.glob("*.json"):
        try:
            files.append((f.stat().st_mtime_ns, f))
        except OSError:
            continue
    for _, f in sorted(files, reverse=True):
        try:
            rows = _cache(f)["catalog"]["config"]["models"]
            # The CLI also saves a sparse index with no names or capabilities.
            if isinstance(rows, list) and any(isinstance(r, dict) and r.get("name") for r in rows):
                return rows
        except (KeyError, TypeError):
            pass
    return []


def models(kind):
    if kind == "gm":
        return _agy_models()
    if kind not in ("cx", "cc"):
        raise ValueError("unknown harness")
    home = Path.home()
    rows = (_claude(home) if kind == "cc"
            else _cache(home / ".codex/models_cache.json").get("models"))
    result = {}
    if not isinstance(rows, list):
        return []
    for row in rows:
        if not isinstance(row, dict):
            continue
        if kind == "cx":
            if row.get("visibility") != "list":
                continue
            key, name = row.get("slug"), row.get("display_name")
            capabilities = row.get("supported_reasoning_levels")
            levels = [item.get("effort") for item in (capabilities if isinstance(capabilities, list) else [])
                      if isinstance(item, dict)]
            allowed = LEVELS
            prefix = "gpt-"
        else:
            key, name = row.get("id"), row.get("name")
            runtime = row.get("runtime")
            levels = runtime.get("effort_levels") if isinstance(runtime, dict) else None
            allowed = ("low", "medium", "high", "xhigh", "max")
            prefix = "claude-"
        if not (isinstance(key, str) and re.fullmatch(prefix + r"[a-z0-9][a-z0-9._-]{0,95}", key)
                and isinstance(name, str) and name.isprintable() and 0 < len(name) <= 100):
            continue
        result[key] = dict(id=key, name=name,
                           efforts=[x for x in allowed if isinstance(levels, list) and x in levels])
    return list(result.values())


def model_args(kind, model, effort):
    # Revalidate against the matching catalog on every launch, including resume.
    if kind not in ("cx", "cc", "gm"):
        raise ValueError("unknown harness")
    if model is None and effort is None:
        return []
    match = next((m for m in models(kind) if m["id"] == model), None)
    if (not match or (effort is not None and effort not in match["efforts"])
            or (effort is None and match.get("requiresEffort"))):
        raise ValueError("unavailable model or effort")
    if kind == "gm":
        return ["--model", model + "-" + effort if effort else model]
    args = ["--model", model]
    if effort:
        args += (["--effort", effort] if kind == "cc"
                 else ["-c", 'model_reasoning_effort="' + effort + '"'])
    return args
