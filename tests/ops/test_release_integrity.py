"""Exercise a modern release directory without fetching tags or building a game."""
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch


def script(name):
    path = Path(__file__).resolve().parents[2] / "scripts" / (name + ".py")
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


verify_release = script("verify-release")
fabric = script("fabric")


class ReleaseIntegrity(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.version = "0.17.0"
        self.commit = "a" * 40
        self.tag_type = "tag"
        platform = dict(minecraft="26.1.2", fabricLoader="fixture", fabricApi="fixture", easyAuth="fixture", jdk=25)
        artifacts = []
        self.jar = self.root / "mc-agent-orders-0.17.0.jar"
        self.source = self.root / "mc-agent-t-0.17.0.tar.gz"
        for file in [self.jar, self.source]:
            data = file.name.encode()
            file.write_bytes(data)
            digest = hashlib.sha256(data).hexdigest()
            artifacts.append(dict(file=file.name, sha256=digest))
            (self.root / (file.name + ".sha256")).write_bytes(f"{digest}  {file.name}\n".encode())
        self.manifest = self.root / "mc-agent-t-0.17.0.json"
        self.manifest.write_bytes(json.dumps(dict(version=self.version, commit=self.commit,
                                                  artifacts=artifacts, **platform)).encode())
        self.evidence = dict(version=self.version, candidate=self.commit, artifacts=artifacts, platform=platform,
                             manifestSha256=hashlib.sha256(self.manifest.read_bytes()).hexdigest())
        git = patch.object(verify_release, "git", side_effect=self.git)
        git.start()
        self.addCleanup(git.stop)

    def git(self, action, *args):
        if action == "cat-file":
            return self.tag_type
        if action == "rev-parse":
            return self.commit
        self.assertEqual((action, *args), ("show", "HEAD:docs/releases/v0.17.0-evidence.json"))
        return json.dumps(self.evidence)

    def verify(self):
        return verify_release.verify(self.version, self.root)

    def test_all_five_files_required(self):
        self.assertEqual(len(self.verify()), 2)
        for path in list(self.root.iterdir()):
            saved = path.read_bytes()
            path.unlink()
            with self.assertRaisesRegex(ValueError, "missing or non-regular"):
                self.verify()
            path.write_bytes(saved)
        self.assertEqual(len(self.verify()), 2)

    def test_manifest_must_be_byte_identical(self):
        self.manifest.write_bytes(self.manifest.read_bytes() + b" ")
        with self.assertRaisesRegex(ValueError, "manifest digest differs"):
            self.verify()

    def test_release_uses_annotated_tag(self):
        self.tag_type = "commit"
        with self.assertRaisesRegex(ValueError, "annotated release tag"):
            self.verify()

    def test_platform_evidence_must_be_complete(self):
        del self.evidence["platform"]["jdk"]
        with self.assertRaisesRegex(ValueError, "incomplete"):
            self.verify()

    @unittest.skipIf(os.name == "nt", "symlink privilege is optional on Windows")
    def test_link_to_a_matching_jar_is_not_an_attachment(self):
        actual = self.root / "external"
        self.jar.rename(actual)
        self.jar.symlink_to(actual)
        with self.assertRaisesRegex(ValueError, "non-regular"):
            self.verify()

    def test_local_mod_build_does_not_replace_an_archived_jar(self):
        candidate = self.root / "candidate"
        saved = self.jar.read_bytes()
        candidate.write_bytes(saved)
        fabric.install_mod(candidate, self.jar)
        candidate.write_bytes(b"changed code")
        with self.assertRaisesRegex(ValueError, "checksummed mod"):
            fabric.install_mod(candidate, self.jar)
        self.assertEqual(saved, self.jar.read_bytes())


if __name__ == "__main__":
    unittest.main()
