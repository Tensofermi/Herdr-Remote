"""Load the same isolated source bundle that Rust sends on stdin over SSH."""
from pathlib import Path
from types import ModuleType


REMOTE = Path(__file__).resolve().parents[1] / "remote"


def load(name):
    module = ModuleType(name)
    path = REMOTE / (name + ".py")
    parts = [path]
    if name == "herdr_identity":
        parts = [REMOTE / "providers" / (agent + ".py") for agent in ("codex", "claude", "agy")] + parts
    elif name in ("herdr_manage", "herdr_projects"):
        parts = [REMOTE / "herdr_aliases.py"] + parts
    elif name == "herdr_quota":
        parts = [REMOTE / "herdr_aliases.py", REMOTE / "herdr_quota_providers.py"] + parts
    source = b"\n".join(part.read_bytes() for part in parts)
    exec(compile(source, str(path), "exec"), vars(module))
    return module
