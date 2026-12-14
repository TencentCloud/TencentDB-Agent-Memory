"""Install a checksum-pinned agy in RUNNER_TEMP for the distribution test."""
import hashlib
import os
import platform
import shutil
import tarfile
import tempfile
from pathlib import Path
from urllib.request import urlopen

# Google CLI manifests for 1.5.29. Refresh the URLs and SHA-512s together.
base = "https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.29-4984632496750592/"
builds = {
    ("Linux", "x86_64"): (
        "linux-x64/cli_linux_x64.tar.gz",
        "c1a8daa2fba8a7e03d2281c524bf48ff8f76d83d8f91b8dda24d9638b913eed3c98a83bc7b2d3e46ca285ce908bc363ac0d04332a37b53ffa24bab989f892c26",
    ),
    ("Windows", "amd64"): (
        "windows-x64/cli_windows_x64.exe",
        "63eefc00e67f8ccde8a0d24abcb1af4a6ebb275f81391ffd2d6393f67048e5368b4bcfa3fcf8eeb73ab219a8ca4ac03fc56eae12ac1154f2507805cc9a0bd4ab",
    ),
    ("Darwin", "arm64"): (
        "darwin-arm/cli_mac_arm64.tar.gz",
        "262f2eaadd97abf27d27a313240c83a05179ea1904c85ab9454d8c0da13ec4ff5dc40d7d1e0ce7ea158805c8c1c5c6ac57b57361199d11f4ece618b23da590b5",
    ),
    ("Darwin", "x86_64"): (
        "darwin-x64/cli_mac_x64.tar.gz",
        "38520edc21bed0e0a5828511ce40f858beb50b23f042dd11bbae03d6d912d4aa30dea6eba9101e02ad005c8c2d66700d4b6b1229cf9a11271ef8756947e9a763",
    ),
}

path, expected = builds[platform.system(), platform.machine().lower()]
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
