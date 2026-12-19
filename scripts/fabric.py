"""Build the server-only mod or start the pinned Fabric fixture using a JDK 25."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
from urllib.request import Request, urlopen
from zipfile import ZipFile, ZipInfo, ZIP_DEFLATED

ROOT = Path(__file__).resolve().parents[1]
CACHE = ROOT / "data/fabric/26.1.2"
SOURCE = ROOT / "packages/fabric"
VERSION = json.loads((ROOT / "package.json").read_text("utf-8"))["version"]
MOD = ROOT / "artifacts" / f"mc-agent-orders-{VERSION}.jar"
MAVEN = "https://maven.fabricmc.net/"
LIBS = {
    "org/ow2/asm/asm/9.10.1/asm-9.10.1.jar": "ed825d10ab1399c8c0cb669e688cf0c8c82629b4c8399b58352b68e92ca10fcb",
    "org/ow2/asm/asm-analysis/9.10.1/asm-analysis-9.10.1.jar": "dede75a21306b65974ecd8f87114ff6970f09fb794157a4ca09ab25c888c2bfc",
    "org/ow2/asm/asm-commons/9.10.1/asm-commons-9.10.1.jar": "6d0abefb7cbf972ea16edb37ec14835372505063a45f976ab7ea889ed9497895",
    "org/ow2/asm/asm-tree/9.10.1/asm-tree-9.10.1.jar": "3dfb0d5b6a106cd40b5b250e39935fbf2f927f4477546a5369a3ac609cf0506b",
    "org/ow2/asm/asm-util/9.10.1/asm-util-9.10.1.jar": "1bb99d091fba2597dc6d51193e9bbcf0d8447e7ed96bd8f0198b18152f09655c",
    "net/fabricmc/sponge-mixin/0.17.5+mixin.0.8.7/sponge-mixin-0.17.5+mixin.0.8.7.jar": "03f0065023bfc3045d71bfb99872451d9ad5a0800a5a0dac34ab8c7d5c134f5d",
    "net/fabricmc/fabric-loader/0.20.1/fabric-loader-0.20.1.jar": "d0c5a082e07410aaff9de7ab196aa6b4236002870f9ba3ad5c1260fcce5110ad",
}
MODS = {
    "https://cdn.modrinth.com/data/P7dR8mSH/versions/3dM0X6ou/fabric-api-0.155.3%2B26.1.2.jar": "fa0308b42e9cd0dc3ff946f246d199d74547e0c946d7e3c9780a2537155307baf25129f69bd1349273babf879ffb4608b7e4af0740938f9c0f7b371b1c67d6ca",
    "https://cdn.modrinth.com/data/aZj58GfX/versions/vhJKPZFP/easyauth-mc26.1-3.5.2.jar": "bff86a85d6a57fc25b6eadf1f452d0596c11697e3b148cf63a9cbcd9d17f534dd990e37b5dbeb8b9a90148de5726ec0891ebebfa127f8f0420cf69b93852cf6c",
}


def digest(path, algo):
    with path.open("rb") as f:
        return hashlib.file_digest(f, algo).hexdigest()


def fetch(url, expected):
    path = CACHE / url.split("/")[-1].replace("%2B", "+")
    algo = "sha512" if len(expected) == 128 else "sha256"
    if path.exists() and digest(path, algo) == expected:
        return path
    with tempfile.NamedTemporaryFile(dir=CACHE, delete=False) as tmp:
        temporary = Path(tmp.name)
    try:
        with urlopen(Request(url, headers={"User-Agent": "MC-Agent-T build"}), timeout=45) as response, temporary.open("wb") as f:
            shutil.copyfileobj(response, f)
        if digest(temporary, algo) != expected:
            raise ValueError("Artifact checksum mismatch for " + path.name)
        temporary.replace(path)
    finally:
        temporary.unlink(missing_ok=True)
    return path


def unpack(archive, prefix, label):
    jars = []
    with ZipFile(archive) as z:
        for member in sorted(z.namelist()):
            if member.startswith(prefix) and member.endswith(".jar"):
                target = CACHE / label / Path(member).name
                target.parent.mkdir(exist_ok=True)
                data = z.read(member)
                if not target.exists() or target.read_bytes() != data:
                    target.write_bytes(data)
                jars.append(target)
    return jars


def classpath(paths):
    return os.pathsep.join(str(p) for p in paths)


def add_entry(archive, name, data):
    entry = ZipInfo(name, (1980, 1, 1, 0, 0, 0))
    entry.create_system = 3
    entry.external_attr = 0o100644 << 16
    archive.writestr(entry, data, compress_type=ZIP_DEFLATED)


def install_mod(candidate, output):
    checksum = output.with_name(output.name + ".sha256")
    if output.is_symlink() or checksum.is_symlink():
        raise ValueError("Expected regular Fabric output files")
    if checksum.exists():
        expected = (digest(candidate, "sha256") + "  " + output.name + "\n").encode("ascii")
        if checksum.read_bytes() != expected or (output.exists() and output.read_bytes() != candidate.read_bytes()):
            raise ValueError("Refusing to replace a checksummed mod. Build the new release with release:archive HEAD")
        if output.exists():
            return
    candidate.replace(output)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=["build", "run", "prepare"])
    parser.add_argument("--dir", type=Path)
    parser.add_argument("--mod-jar", type=Path, default=MOD)
    args = parser.parse_args()
    CACHE.mkdir(parents=True, exist_ok=True)
    vanilla = Path(os.environ.get("MC_TEST_JAR", ROOT / "data/live-fixture/server.jar"))
    if digest(vanilla, "sha256") != "cd47e7c38328f64768fd17af8fcd8b22496b40b63d4ffee81e71ae059fedcb42":
        raise ValueError("Supply the official 26.1.2 server bundle in MC_TEST_JAR")
    loader = [fetch(MAVEN + path, sha) for path, sha in LIBS.items()]
    mods = [fetch(url, sha) for url, sha in MODS.items()]
    game = unpack(vanilla, "META-INF/versions/", "game")
    libraries = unpack(vanilla, "META-INF/libraries/", "libraries")
    runtime = loader + game + libraries
    nested = unpack(mods[0], "META-INF/jars/", "api")
    if args.action == "prepare":
        return
    if args.action == "build":
        MOD.parent.mkdir(exist_ok=True)
        with tempfile.TemporaryDirectory(dir=CACHE) as work:
            dest = Path(work)
            subprocess.run(["javac", "--release", "25", "-encoding", "UTF-8", "-proc:none", "-cp",
                            classpath(runtime + mods + nested), "-d", str(dest),
                            *map(str, sorted(SOURCE.rglob("*.java")))], check=True)
            candidate = dest / MOD.name
            with ZipFile(candidate, "w", compression=ZIP_DEFLATED) as out:
                for path in sorted(dest.rglob("*.class")):
                    add_entry(out, path.relative_to(dest).as_posix(), path.read_bytes())
                manifest = json.loads((SOURCE / "fabric.mod.json").read_text("utf-8"))
                if manifest["version"] != VERSION:
                    raise ValueError("Package and Fabric versions differ")
                add_entry(out, "fabric.mod.json", json.dumps(manifest).encode("utf-8"))
                add_entry(out, "META-INF/LICENSE", (ROOT / "LICENSE").read_bytes())
            install_mod(candidate, MOD)
        print(MOD)
    else:
        directory = args.dir.resolve()
        if not (directory / "eula.txt").exists():
            raise ValueError("Supply an isolated server directory with an accepted EULA")
        (directory / "mods").mkdir(exist_ok=True)
        for src in mods + [args.mod_jar.resolve()]:
            shutil.copy2(src, directory / "mods" / src.name)
        command = ["java", "-Xms256m", "-Xmx1g", "-Dfabric.gameJarPath="+str(game[0]), "-cp", classpath(runtime),
                   "net.fabricmc.loader.impl.launch.knot.KnotServer", "nogui"]
        # Replace the launcher so the fixture owns the actual server lifetime.
        os.chdir(directory)
        if os.name == "nt":
            raise SystemExit(subprocess.call(command))
        os.execvp(command[0], command)


if __name__ == "__main__":
    main()
