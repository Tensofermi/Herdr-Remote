"""Python 3.11+. Verify the independently packaged apps use the same core dependency builds."""
from pathlib import Path
import tomllib

ROOT = Path(__file__).resolve().parents[1]


def dependencies(folder):
    lock = ROOT / folder / "Cargo.lock"
    packages = tomllib.loads(lock.read_text(encoding="utf-8"))["package"]
    return {(p["name"], p["version"], p.get("source"), p.get("checksum")) for p in packages}


def main():
    core = dependencies("core")
    failures = []
    for app in ("android", "desktop"):
        locked = dependencies(f"{app}/src-tauri")
        shared = {p[0] for p in locked}
        # Desktop-only algorithms and test-only packages can be absent, while
        # Tauri may itself need other versions. Every shared build must match.
        for name, version, _, _ in sorted(core - locked):
            if name in shared:
                failures.append(f"{app} does not include the core build of {name} {version}")
    if failures:
        raise SystemExit("\n".join(failures))
    print("Both app lockfiles include matching builds for shared core packages.")


if __name__ == "__main__":
    main()
