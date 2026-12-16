"""Build the runtime ZIP from Git or explicitly test unpublished worktree files."""
import argparse
import hashlib
import json
import re
from io import BytesIO
from pathlib import Path
import subprocess
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

parser = argparse.ArgumentParser()
parser.add_argument("output", type=Path, nargs="?", help="artifact directory (optional for --update-panel)")
source = parser.add_mutually_exclusive_group()
source.add_argument("--commit", default="HEAD")
source.add_argument("--worktree", action="store_true")
panel = parser.add_mutually_exclusive_group()
panel.add_argument("--update-panel", action="store_true", help="refresh the Panel download")
panel.add_argument("--check-panel", action="store_true", help="fail on a stale Panel download")
parser.add_argument("--panel-dir", type=Path, help="override the Panel downloads directory for staging")
args = parser.parse_args()
if not args.output and not args.update_panel:
    parser.error("provide an output directory or use --update-panel")
repo = Path(__file__).resolve().parents[2]
prefix = "adapters/antigravity/"

def git(*params):
    return subprocess.check_output(["git", *params], cwd=repo)

commit = None if args.worktree else git("rev-parse", "--verify", args.commit + "^{commit}").decode().strip()
root = repo / prefix
files = {"plugin.json", "hooks.json", "mcp_config.json", "README_CN.md", "logo.svg"}
if args.worktree:
    files.update(p.relative_to(root).as_posix() for p in (root / "src").rglob("*.mjs"))
    files.add("README.md")
else:
    tree = git("ls-tree", "-r", "--name-only", commit, "--", prefix).decode().splitlines()
    files.update(p.removeprefix(prefix) for p in tree if p.startswith(prefix + "src/") and p.endswith(".mjs"))
    if prefix + "README.md" in tree:
        files.add("README.md")

def content(rel):
    if commit:
        return git("show", f"{commit}:{prefix}{rel}")
    return (root / rel).read_bytes().replace(b"\r\n", b"\n")

if not {"src/hook.mjs", "src/mcp.mjs", "src/manage.mjs"} <= files:
    raise SystemExit("Antigravity runtime sources are missing")

buffer = BytesIO()
with ZipFile(buffer, "w") as archive:
    for rel in sorted(files):
        payload = content(rel)
        if rel == "plugin.json":
            version = json.loads(payload)["version"]
            if not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.+-]+)?", version):
                raise SystemExit("Invalid plugin version")
        info = ZipInfo(rel)
        # Use the same Unix-style header on all three build hosts.
        info.create_system = 3
        info.external_attr = 0o100644 << 16
        archive.writestr(info, payload, ZIP_DEFLATED)
data = buffer.getvalue()
digest = hashlib.sha256(data).hexdigest()
label = commit[:12] if commit else "worktree-" + digest[:12]
downloads = args.panel_dir or repo / "MemoryPanel/web/public/downloads"
download = downloads / f"tdam-{version}.zip"
manifest = downloads / "tdam.json"
descriptor = json.dumps({"version": version, "bytes": len(data), "sha256": digest}).encode()
path = download
if args.output:
    args.output.mkdir(parents=True, exist_ok=True)
    path = args.output / f"tdam-{version}-{label}.zip"
    path.write_bytes(data)
if args.update_panel:
    downloads.mkdir(parents=True, exist_ok=True)
    for file, payload in ((download, data), (manifest, descriptor)):
        if not file.is_file() or file.read_bytes() != payload:
            file.write_bytes(payload)
if args.check_panel:
    for file, payload in ((download, data), (manifest, descriptor)):
        if not file.is_file() or file.read_bytes() != payload:
            raise SystemExit(f"Panel ZIP or manifest is missing or stale ({file.name}). Run package.py --update-panel first.")
print(json.dumps({"file": str(path.resolve()), "commit": commit, "version": version, "sha256": digest}))
