"""Build the runtime-only Antigravity zip from a specific Git commit."""
import argparse
import hashlib
import json
from pathlib import Path
import subprocess
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

parser = argparse.ArgumentParser()
parser.add_argument("output", type=Path)
parser.add_argument("--commit", default="HEAD")
args = parser.parse_args()
repo = Path(__file__).resolve().parents[2]
prefix = "adapters/antigravity/"

def git(*params):
    return subprocess.check_output(["git", *params], cwd=repo)

commit = git("rev-parse", "--verify", args.commit + "^{commit}").decode().strip()
manifest = json.loads(git("show", f"{commit}:{prefix}plugin.json"))
files = git("ls-tree", "-r", "--name-only", commit, "--", prefix).decode().splitlines()
args.output.mkdir(parents=True, exist_ok=True)
path = args.output / f"tdam-{manifest['version']}-{commit[:12]}.zip"
with ZipFile(path, "w") as archive:
    for source in sorted(files):
        rel = source.removeprefix(prefix)
        if not rel.startswith("src/") and rel not in {
            "plugin.json", "hooks.json", "mcp_config.json", "README_CN.md", "logo.svg"
        }:
            continue
        info = ZipInfo(rel)
        info.external_attr = 0o100644 << 16
        archive.writestr(info, git("show", f"{commit}:{source}"), ZIP_DEFLATED)
print(json.dumps({"file": str(path.resolve()), "commit": commit, "version": manifest["version"],
                  "sha256": hashlib.sha256(path.read_bytes()).hexdigest()}))
