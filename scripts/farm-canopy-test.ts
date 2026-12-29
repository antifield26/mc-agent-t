import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { GardenFixture } from "./garden-test.ts";
import type { Presence } from "../packages/engine/runtime/session.ts";

export function canopyCase() {
  const args = process.argv.filter((arg) => arg.startsWith("--canopy-case="));
  if (!args.length) return;
  const name = args[0].slice("--canopy-case=".length);
  assert(
    args.length === 1 &&
      ["resume", "disabled", "blocked", "danger"].includes(name),
  );
  return name;
}

export async function observeCanopy(
  f: GardenFixture,
  name: string,
  id: string,
  confirmTerrain: () => Promise<void>,
) {
  const { command, wait, dir } = f;
  assert.equal(f.env.MC_HOST, "127.0.0.1");
  assert.match(
    await readFile(join(dir, "server.properties"), "utf8"),
    /^server-ip=127\.0\.0\.1\s*$/m,
  );
  const sample = async () => {
    const s = (await f.send("presence", { farm: id })) as Presence;
    assert(s.farm?.active === id && s.worker && !s.players.length && s.garden);
    assert(!s.garden.blocked);
    assert.equal(s.farm.policy.canopyWait, name !== "disabled");
    assert.equal(s.garden.stock?.grain?.wheat, 2);
    assert.equal(s.garden.plots.length, 2);
    assert(
      s.garden.plots.every(
        (p) =>
          p.crop === "wheat" &&
          p.stage === "growing" &&
          p.age >= 0 &&
          p.age < 7,
      ),
    );
    return { workerAt: s.workerAt, farm: s.farm, plots: s.garden.plots };
  };
  // Keep the worker above open ground through an actual period of confirmed
  // growth waiting. The two real, replanted plots remain untouched.
  const started = Date.now();
  const held = await wait(
    (s) => {
      const r = s.supplies.garden.farm.last!;
      assert(!r.finished && !r.canopy);
      return (
        r.harvested === 2 &&
        Date.now() - started >= 2000 &&
        (r.growthMs ?? 0) >= 2000
      );
    },
    "waiting for two immature plots under open sky",
    15000,
  );
  const from = held.world.at;
  const before = await sample();
  assert.deepEqual(before.workerAt, from);
  assert(!before.farm?.canopy);
  const steps = held.supplies.garden.farm.last!.steps;
  assert.equal(from.y, 69);
  // All ground around the eastern water source in this fixture is flat
  // grass except the water, the plots and the short-grass strip to the west.
  const to = [
    [1, 0],
    [0, -1],
    [0, 1],
    [-1, 0],
  ]
    .map(([dx, dz]) => ({ x: from.x + dx, y: from.y, z: from.z + dz }))
    .find(
      ({ x, z }) =>
        !(x === 14 && z === 1) &&
        !(x >= 6 && x <= 11 && z >= 0 && z <= 6) &&
        !before.plots.some((p) => p.at.x === x && p.at.z === z),
    );
  assert(to, "fixture needs a clear neighbour");
  const { x, y, z } = to;
  if (name === "blocked")
    command(`setblock ${x} ${y + 1} ${z} minecraft:stone`);
  command(`setblock ${x} ${y + 3} ${z} minecraft:oak_log`);
  command(
    `setblock ${x} ${y + 2} ${z} minecraft:oak_leaves[distance=1,persistent=false]`,
  );
  // In a refusal case, a failed terrain setup could otherwise look like
  // a valid decision to stay put. Require the server to confirm all layers.
  command(
    [
      "execute",
      `if block ${x} ${y - 1} ${z} minecraft:grass_block`,
      `if block ${x} ${y} ${z} minecraft:air`,
      `if block ${x} ${y + 1} ${z} minecraft:${name === "blocked" ? "stone" : "air"}`,
      `if block ${x} ${y + 2} ${z} minecraft:oak_leaves[distance=1,persistent=false]`,
      `if block ${x} ${y + 3} ${z} minecraft:oak_log`,
      "run say canopy_fixture_ready",
    ].join(" "),
  );
  await confirmTerrain();
  const expectMove = name === "resume" || name === "danger";
  if (expectMove) {
    const arrived = await wait(
      (s) => {
        const r = s.supplies.garden.farm.last!;
        assert(!r.finished, r.reason);
        return r.canopy?.status === "sheltered";
      },
      "paired confirmation of one canopy step",
      15000,
    );
    assert.deepEqual(arrived.world.at, to);
    assert.equal(arrived.supplies.garden.farm.last!.steps, steps + 1);
  }
  const stationary = Date.now();
  await wait((s) => {
    const r = s.supplies.garden.farm.last!;
    assert(
      !r.finished &&
        !s.supplies.garden.pending &&
        r.harvested === 2 &&
        !r.bread,
    );
    assert.equal(r.canopy?.status, expectMove ? "sheltered" : undefined);
    assert.equal(r.steps, steps + Number(expectMove));
    assert.deepEqual(s.world.at, expectMove ? to : from);
    return Date.now() - stationary >= (expectMove ? 2000 : 5000);
  }, "no second step or premature work");
  const after = await sample();
  assert.deepEqual(after.workerAt, expectMove ? to : from);
  assert.deepEqual(
    after.farm?.canopy,
    expectMove ? { from, to, phase: "sheltered" } : undefined,
  );
  if (name === "danger") {
    command("difficulty easy");
    command(
      "execute at lofii run summon minecraft:skeleton ~ ~ ~5 {NoAI:1b,Invulnerable:1b,PersistenceRequired:1b}",
    );
    const gone = await wait(
      (s) =>
        !s.world.online &&
        !s.supplies.garden.farm.active &&
        !!s.supplies.garden.farm.last?.finished &&
        s.supplies.garden.farm.last.exit === "hostile",
      "leave shelter on new danger",
      12000,
    );
    const r = gone.supplies.garden.farm.last!;
    assert.equal(r.steps, steps + 1);
    assert.equal(r.exit, "hostile");
    assert.equal(
      ((await f.send("presence", {})) as Presence).farm?.ended,
      "hostile",
    );
  }
}
