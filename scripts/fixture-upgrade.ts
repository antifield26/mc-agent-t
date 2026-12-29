import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

// Each release uses its own paired server and agent. The cooperation fixture
// also checks the SQLite revision of the original and restored snapshots.
const releases = [
  { version: "0.23.0", kind: "cooperation", revision: 12 },
  { version: "0.22.0", kind: "cooperation", revision: 12 },
  { version: "0.21.0", kind: "cooperation", revision: 12 },
  { version: "0.20.0", kind: "cooperation", revision: 12 },
  { version: "0.19.0", kind: "cooperation", revision: 12 },
  { version: "0.18.0", kind: "cooperation", revision: 12 },
  { version: "0.17.0", kind: "cooperation", revision: 12 },
  { version: "0.16.0", kind: "cooperation", revision: 12 },
  { version: "0.15.0", kind: "cooperation", revision: 12 },
  { version: "0.14.0", kind: "cooperation", revision: 12 },
  { version: "0.13.0", kind: "cooperation", revision: 12 },
  { version: "0.12.0", kind: "cooperation", revision: 12 },
  { version: "0.11.1", kind: "cooperation", revision: 11 },
  { version: "0.11.0", kind: "cooperation", revision: 11 },
  { version: "0.10.1", kind: "cooperation", revision: 10 },
  { version: "0.9.1", kind: "cooperation", revision: 9 },
  { version: "0.8.0", kind: "patrol" },
  { version: "0.7.0", kind: "patrol" },
  { version: "0.6.0", kind: "patrol" },
  { version: "0.5.0", kind: "patrol" },
  { version: "0.4.0", kind: "shelter" },
  { version: "0.3.0", kind: "restock" },
] as const;

export function fixtureUpgrade(args: readonly string[]) {
  const flag = args.find(
    (arg) => arg.startsWith("--upgrade") || arg.startsWith("--garden-upgrade"),
  );
  if (!flag) return;
  // An unrelated fixture can finish before the upgrade assertions ever run.
  if (args.length !== 1)
    throw Error("Run one upgrade fixture at a time, without other scenarios");
  if (flag === "--upgrade")
    return { version: "0.2.0", kind: "orders" } as const;
  if (flag === "--garden-upgrade")
    return { version: "0.17.0", kind: "garden" } as const;
  const release = releases.find(
    ({ version }) => flag === "--upgrade-v" + version.replaceAll(".", ""),
  );
  if (!release) throw Error("Unknown upgrade fixture: " + flag);
  return release;
}

// Freeze both inputs before creating a world. Use the same verified bytes
// for the original boot and rollback, even when a custom JAR path is used.
export function fixturePair(
  upgrade: NonNullable<ReturnType<typeof fixtureUpgrade>>,
  cwd = process.cwd(),
  env = process.env,
) {
  const { version } = upgrade;
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  const ref = upgrade.kind === "shelter" ? "17d7e85" : "refs/tags/v" + version;
  const commit = git("rev-parse", "--verify", ref + "^{commit}");
  const name = `mc-agent-orders-${version}.jar`;
  const path = env["MC_V" + version.replaceAll(".", "") + "_FABRIC_JAR"];
  const jar = readFileSync(resolve(cwd, path ?? "artifacts/" + name));
  // Releases before the public snapshot need a private checkout to replay.
  const [major, minor] = version.split(".").map(Number);
  if ((major > 0 || minor >= 17) && git("cat-file", "-t", ref) !== "tag")
    throw Error(`Expected an annotated upgrade tag for v${version}`);
  if (major > 0 || minor >= 13) {
    const record: {
      version: string;
      candidate: string;
      artifacts: { file: string; sha256: string }[];
    } = JSON.parse(git("show", `HEAD:docs/releases/v${version}-evidence.json`));
    if (record.version !== version || record.candidate !== commit)
      throw Error(`Upgrade tag differs from the accepted v${version} commit`);
    const files = record.artifacts.filter((item) => item.file === name);
    if (
      files.length !== 1 ||
      files[0].sha256 !== createHash("sha256").update(jar).digest("hex")
    )
      throw Error(`Upgrade JAR differs from the accepted ${name}`);
  }
  return { commit, name, jar };
}
