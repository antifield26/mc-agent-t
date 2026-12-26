// Each release uses its own paired server and agent. The cooperation fixture
// also checks the SQLite revision of the original and restored snapshots.
const releases = [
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
