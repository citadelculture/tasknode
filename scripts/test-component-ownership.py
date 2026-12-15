"""Exercise repository ownership through the same strict CLI as CI."""
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest


SCRIPTS = Path(__file__).resolve().parent


class OwnershipTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.write("src/client.js", "")
        self.write("shared.js", "")
        self.write("superstructure/product.toml", '''
id = "fixture"
title = "Fixture"
vertical = "Test"
visibility = "community"
shared_paths = ["shared.js", "superstructure/product.toml"]
''')
        self.manifest = self.write("superstructure/client/component.toml", '''
id = "client"
title = "Fixture client"
kind = "tooling"
core = false
visibility = "community"
[assurance]
required = []
[code]
paths = ["src"]
''')
        subprocess.run(["git", "init", "-q"], cwd=self.root, check=True)
        subprocess.run(["git", "add", "."], cwd=self.root, check=True)
        scripts = self.root / "scripts"
        scripts.mkdir()
        for name in ("check-superstructure", "component_kpis.py", "component_ownership.py"):
            shutil.copy(SCRIPTS / name, scripts)
        self.check(0, "1 components")

    def write(self, name, value):
        path = self.root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(value)
        return path

    def check(self, status, diagnostic):
        result = subprocess.run([self.root / "scripts/check-superstructure", "--strict"],
                                cwd=self.root, text=True, capture_output=True)
        self.assertEqual(result.returncode, status, result.stdout + result.stderr)
        self.assertIn(diagnostic, result.stdout)

    def test_empty_audit_marker_is_owned_and_cannot_supply_assurance(self):
        self.write("superstructure/client/audits/.gitkeep", "")
        subprocess.run(["git", "add", "superstructure/client/audits"], cwd=self.root, check=True)
        self.check(0, "1 components")
        self.manifest.write_text(self.manifest.read_text().replace('required = []', 'required = ["code-review"]'))
        self.check(1, "never reviewed")
        self.write("superstructure/client/audits/.gitkeep", "review")
        self.check(1, "filename must match")

    def test_incomplete_manifest(self):
        self.write("src/other.js", "")
        subprocess.run(["git", "add", "src/other.js"], cwd=self.root, check=True)
        self.manifest.write_text(self.manifest.read_text().replace('"src"', '"src/client.js"'))
        self.check(1, "unowned tracked file: src/other.js")

    def test_overlapping_manifests(self):
        path = "superstructure/other/component.toml"
        self.write(path, self.manifest.read_text().replace('id = "client"', 'id = "other"')
                   .replace('"src"', '"src/client.js"'))
        self.check(1, "overlapping ownership: src/client.js (other, client)")

    def test_overlap_with_shared_file(self):
        self.manifest.write_text(self.manifest.read_text().replace('["src"]', '["src", "shared.js"]'))
        self.check(1, "overlapping ownership: shared.js")

    def test_shared_directory_is_invalid(self):
        product = self.root / "superstructure/product.toml"
        product.write_text(product.read_text().replace('"shared.js"', '"src"'))
        self.check(1, "invalid shared file 'src'")

    def test_traversal_and_malformed_toml(self):
        original = self.manifest.read_text()
        self.manifest.write_text(original.replace('"src"', '"src/../src"'))
        self.check(1, "code.paths does not exist")
        self.manifest.write_text(original + 'paths = []\n')
        self.check(1, "does not parse")


if __name__ == "__main__":
    unittest.main()
