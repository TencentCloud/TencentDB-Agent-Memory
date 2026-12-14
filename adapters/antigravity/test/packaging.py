"""Run in a clean, Git-free build context, including on Windows."""
from pathlib import Path
import hashlib
import json
import shutil
import subprocess
import sys
import tempfile
import unittest
import zipfile


class PanelDownload(unittest.TestCase):
    def test_regeneration(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            plugin = root / "adapters/antigravity"
            shutil.copytree(Path(__file__).resolve().parents[1], plugin,
                            ignore=shutil.ignore_patterns("test", "node_modules", "__pycache__"))
            public = root / "MemoryPanel/web/public/downloads"
            public.mkdir(parents=True)
            other = public / "tdai-memory-agents.zip"
            other.write_bytes(b"unrelated")
            cmd = [sys.executable, str(plugin / "package.py"), "--worktree"]

            def build():
                report = subprocess.check_output([*cmd, "--update-panel"], cwd=root)
                return Path(json.loads(report)["file"])

            first = build()
            self.assertEqual(first.parent, public.resolve())
            initial = first.read_bytes()
            manifest = public / "tdam.json"
            version = json.loads((plugin / "plugin.json").read_bytes())["version"]
            expected = {"version": version, "bytes": len(initial), "sha256": hashlib.sha256(initial).hexdigest()}
            self.assertEqual(json.loads(manifest.read_bytes()), expected)
            stage = root / "docker-context/downloads"
            subprocess.check_output([*cmd, "--update-panel", "--panel-dir", str(stage)], cwd=root)
            self.assertEqual((stage / first.name).read_bytes(), initial)
            self.assertEqual((stage / "tdam.json").read_bytes(), manifest.read_bytes())
            first.write_bytes(b"stale")
            check = [*cmd, "artifacts", "--check-panel"]
            rejected = subprocess.run(check, cwd=root, capture_output=True)
            self.assertNotEqual(rejected.returncode, 0)
            self.assertIn(b"Panel ZIP", rejected.stderr)
            self.assertEqual(build().read_bytes(), initial)
            manifest.write_bytes(b"{}")
            self.assertNotEqual(subprocess.run(check, cwd=root, capture_output=True).returncode, 0)
            build()
            self.assertEqual(json.loads(manifest.read_bytes()), expected)
            hook = plugin / "src/hook.mjs"
            hook.write_bytes(hook.read_bytes() + b"\r\n// change\r\n")
            self.assertNotEqual(build().read_bytes(), initial)
            with zipfile.ZipFile(first) as archive:
                self.assertTrue(archive.read("src/hook.mjs").endswith(b"\n// change\n"))
                self.assertIn("README_CN.md", archive.namelist())
                self.assertNotIn("package.py", archive.namelist())
            subprocess.check_output(check, cwd=root)
            self.assertEqual(other.read_bytes(), b"unrelated")
            self.assertFalse((root / ".git").exists())


if __name__ == "__main__":
    unittest.main()
