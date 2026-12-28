"""Verify the shared lockfile and dependencies of each shipped target."""
from pathlib import Path
import re
import subprocess

ROOT = Path(__file__).resolve().parents[1]


def check_glib():
    # Include GTK/WebKitGTK even when CI only builds Windows, macOS and Android.
    tree = subprocess.check_output([
        "cargo", "tree", "--locked", "--workspace", "--target", "all",
        "--all-features", "--prefix", "none", "--format", "{p}", "--color", "never",
    ], cwd=ROOT, text=True)
    versions = sorted(set(re.findall(r"^glib v(\S+)", tree, re.MULTILINE)))
    for version in versions:
        if re.match(r"0\.1[5-9]\.", version):
            raise SystemExit(f"GHSA-wrw7-89jp-8q8g: affected glib {version} in workspace")
    print("OK all targets, glib", ", ".join(versions) or "absent")


def check(package, target):
    # Selecting the whole workspace together would unify desktop features into Android.
    tree = subprocess.check_output([
        "cargo", "tree", "--locked", "--package", package, "--target", target,
        "--edges", "normal,build", "--prefix", "depth", "--format", "{p}|{f}", "--color", "never",
    ], cwd=ROOT, text=True)
    features = {}
    for line in tree.splitlines():
        match = re.fullmatch(r"\d+(herdr-core|russh|rsa) v.+\|(.*)", line)
        if match:
            name, enabled = match.groups()
            features.setdefault(name, set()).update(enabled.removesuffix(" (*)").split(","))
    desktop = package == "herdr-romote"
    for name, flag in (("herdr-core", "desktop"), ("russh", "rsa")):
        if name not in features or (flag in features[name]) != desktop:
            raise SystemExit(f"{package} on {target}: expected {name}/{flag} = {desktop}")
    if ("rsa" in features) != desktop:
        raise SystemExit(f"{package} on {target}: expected rsa dependency = {desktop}")
    if package == "herdr-android" and not re.search(r"^1jni v", tree, re.MULTILINE):
        raise SystemExit("Android must depend directly on jni")
    print(f"OK {package} on {target}")


if __name__ == "__main__":
    if not (ROOT / "Cargo.lock").is_file():
        raise SystemExit("Missing root Cargo.lock")
    for member in ("core", "desktop/src-tauri", "android/src-tauri"):
        if (ROOT / member / "Cargo.lock").exists():
            raise SystemExit(f"Unexpected member lockfile: {member}/Cargo.lock")
    check_glib()
    check("herdr-core", "x86_64-unknown-linux-gnu")
    check("herdr-android", "aarch64-linux-android")
    check("herdr-romote", "x86_64-pc-windows-msvc")
    check("herdr-romote", "aarch64-apple-darwin")
    check("herdr-romote", "x86_64-apple-darwin")
