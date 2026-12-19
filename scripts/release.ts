import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { acquireLease } from "../packages/engine/memory/lease.ts";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const ref =
  process.argv[2] ??
  "v" + JSON.parse(readFileSync("package.json", "utf8")).version;
const commit = execFileSync(
  "git",
  ["rev-parse", "--verify", "--end-of-options", ref + "^{commit}"],
  { encoding: "utf8" },
).trim();
const manifest = JSON.parse(
  execFileSync("git", ["show", commit + ":package.json"], { encoding: "utf8" }),
);
const version: string = manifest.version;
if (
  manifest.name !== "mc-agent-t" ||
  typeof version !== "string" ||
  !/^\d+\.\d+\.\d+(?:[-+][a-zA-Z0-9.+-]+)?$/.test(version)
)
  throw Error("Release manifest mismatch");
const name = "mc-agent-t-" + version;
const out = resolve("artifacts");
mkdirSync(out, { recursive: true });
const stage = mkdtempSync(join(out, ".stage-"));
const file = name + ".tar.gz";
const mod = "mc-agent-orders-" + version + ".jar";
const release = name + ".json";
try {
  const archive = join(stage, file);
  execFileSync("git", [
    "archive",
    "--format=tar.gz",
    "--prefix=" + name + "/",
    "--output=" + archive,
    commit,
  ]);
  const work = mkdtempSync(join(tmpdir(), "mc-release-"));
  try {
    execFileSync("tar", ["-xf", archive, "-C", work]);
    const source = join(work, name);
    // Older tagged builders use a repository-relative cache. Only seed downloaded
    // JARs: the archived builder checks their digests and extracts its own classes.
    const cache = resolve("data/fabric/26.1.2");
    const seed = join(source, "data/fabric/26.1.2");
    mkdirSync(seed, { recursive: true });
    if (existsSync(cache)) {
      for (const entry of readdirSync(cache, { withFileTypes: true })) {
        if (entry.isFile() && entry.name.endsWith(".jar"))
          copyFileSync(join(cache, entry.name), join(seed, entry.name));
      }
    }
    execFileSync("python", ["scripts/fabric.py", "build"], {
      cwd: source,
      stdio: "inherit",
      env: {
        ...process.env,
        MC_TEST_JAR: resolve(
          process.env.MC_TEST_JAR ?? "data/live-fixture/server.jar",
        ),
      },
    });
    copyFileSync(join(source, "artifacts", mod), join(stage, mod));
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  const artifacts = [file, mod].map((file) => {
    const sha256 = createHash("sha256")
      .update(readFileSync(join(stage, file)))
      .digest("hex");
    writeFileSync(join(stage, file + ".sha256"), sha256 + "  " + file + "\n");
    return { file, sha256 };
  });
  writeFileSync(
    join(stage, release),
    JSON.stringify(
      {
        version,
        commit,
        minecraft: "26.1.2",
        fabricLoader: "0.20.1",
        fabricApi: "0.155.3+26.1.2",
        easyAuth: "3.5.2",
        jdk: 25,
        artifacts,
      },
      null,
      2,
    ) + "\n",
  );
  const lease = acquireLease(resolve("data", name + ".publish"));
  try {
    // Rebuilding a candidate must never replace a previously tagged release pair.
    const tag = "v" + version;
    const files = [file, file + ".sha256", mod, mod + ".sha256", release];
    const publish = new Set(files);
    if (
      execFileSync("git", ["tag", "--list", tag], { encoding: "utf8" }).trim()
    ) {
      const accepted = execFileSync(
        "git",
        ["rev-parse", "refs/tags/" + tag + "^{commit}"],
        { encoding: "utf8" },
      ).trim();
      if (accepted !== commit)
        throw Error("Release version already tagged at " + accepted);
      // Compare the whole set before replacing anything. For an already tagged
      // version only missing files may be installed. Identical files stay put.
      for (const entry of files) {
        const path = join(out, entry),
          stat = lstatSync(path, { throwIfNoEntry: false });
        if (!stat) continue;
        if (
          !stat.isFile() ||
          !readFileSync(path).equals(readFileSync(join(stage, entry)))
        )
          throw Error("Tagged release differs, refusing to overwrite " + entry);
        publish.delete(entry);
      }
    }
    // Readers verify both digests against the manifest published last.
    for (const entry of publish)
      renameSync(join(stage, entry), join(out, entry));
  } finally {
    lease.close();
  }
  console.log(commit, artifacts[0].sha256, join(out, file));
} finally {
  rmSync(stage, { recursive: true, force: true });
}
