"""Install a checksum-pinned agy in RUNNER_TEMP for the distribution test."""
import hashlib
import json
import os
import platform
import shutil
import tarfile
import tempfile
from pathlib import Path
from urllib.request import urlopen

# Pin the release and its hashes together in a data-only manifest.
pin = json.loads(Path(__file__).with_name("agy-builds.json").read_text(encoding="utf8"))
build = pin["artifacts"][platform.system() + "-" + platform.machine().lower()]
path, expected = build["path"], build["sha512"]
base = "https://storage.googleapis.com/antigravity-public/antigravity-cli/" + pin["release"] + "/"
root = Path(tempfile.mkdtemp(prefix="agy-", dir=os.environ["RUNNER_TEMP"]))
payload = root / "payload"
with urlopen(base + path, timeout=120) as response, payload.open("wb") as out:
    shutil.copyfileobj(response, out)
with payload.open("rb") as stream:
    if hashlib.file_digest(stream, "sha512").hexdigest() != expected:
        raise SystemExit("agy SHA-512 mismatch")
if path.endswith(".exe"):
    payload.rename(root / "agy.exe")
else:
    with tarfile.open(payload) as archive:
        binary, = (entry for entry in archive if entry.isfile() and Path(entry.name).name in {"antigravity", "agy"})
        with archive.extractfile(binary) as src, (root / "agy").open("wb") as out:
            shutil.copyfileobj(src, out)
    (root / "agy").chmod(0o755)
with open(os.environ["GITHUB_PATH"], "a", encoding="utf8") as out:
    print(root, file=out)
