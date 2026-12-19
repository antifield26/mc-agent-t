"""Check the local release pair against its Git tag and committed acceptance record."""
import argparse
import hashlib
import json
from pathlib import Path
import re
import subprocess
import sys


def git(*args):
    return subprocess.check_output(["git", *args], text=True, encoding="utf-8").strip()


def artifact(directory, name):
    path = directory / name
    if path.is_symlink() or not path.is_file():
        raise ValueError("missing or non-regular release file: " + name)
    return path


def verify(version, directory):
    if not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", version):
        raise ValueError("expected a numeric release version")
    commit = git("rev-parse", "--verify", f"refs/tags/v{version}^{{commit}}")
    target = tuple(map(int, version.split(".")))
    if target >= (0, 17, 0) and git("cat-file", "-t", "refs/tags/v" + version) != "tag":
        raise ValueError("expected an annotated release tag")
    evidence = json.loads(git("show", f"HEAD:docs/releases/v{version}-evidence.json"))
    candidate = evidence["candidate"]
    # v0.6.0 embedded the entire release manifest under 'candidate'.
    if version == "0.6.0" and isinstance(candidate, dict):
        evidence, candidate = candidate, candidate["commit"]
    raw = artifact(directory, f"mc-agent-t-{version}.json").read_bytes()
    if target >= (0, 17, 0) and hashlib.sha256(raw).hexdigest() != evidence.get("manifestSha256"):
        raise ValueError("manifest digest differs from the acceptance record")
    manifest = json.loads(raw.decode("utf-8"))
    if (candidate != commit or manifest["commit"] != commit
            or manifest["version"] != version or evidence["version"] != version):
        raise ValueError("tag, acceptance record and manifest must identify the same release")
    names = [f"mc-agent-t-{version}.tar.gz", f"mc-agent-orders-{version}.jar"]
    platform = evidence.get("platform", {})
    fields = ("minecraft", "fabricLoader", "fabricApi", "easyAuth", "jdk")
    if target >= (0, 13, 0) and (
            not isinstance(platform, dict) or not all(platform.get(k) for k in fields)
            or set(manifest) != {"version", "commit", "artifacts", *fields}):
        raise ValueError("incomplete or unexpected platform and manifest fields")
    if not isinstance(platform, dict) or any(
            manifest.get(k) != platform[k] for k in fields if k in platform):
        raise ValueError("release platform differs from the acceptance record")
    entries = []
    for name in names:
        with artifact(directory, name).open("rb") as stream:
            digest = hashlib.file_digest(stream, "sha256").hexdigest()
        checksum = artifact(directory, name + ".sha256")
        if checksum.read_bytes() != (digest + "  " + name + "\n").encode("ascii"):
            raise ValueError("checksum file differs from release artifact: " + name)
        entries.append({"file": name, "sha256": digest})
    expected = sorted(entries, key=lambda entry: entry["file"])
    for record in (manifest, evidence):
        if sorted(record["artifacts"], key=lambda entry: entry["file"]) != expected:
            raise ValueError("artifact names or SHA-256 differ from the accepted release pair")
    return [f'{entry["sha256"]}  {entry["file"]}' for entry in entries]


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("version", help="e.g. 0.17.0")
    parser.add_argument("--artifacts", type=Path, default=Path("artifacts"))
    args = parser.parse_args()
    try:
        print("\n".join(verify(args.version, args.artifacts)))
    except (KeyError, TypeError, ValueError, OSError, subprocess.CalledProcessError) as error:
        sys.exit(f"Release verification failed: {error}")
