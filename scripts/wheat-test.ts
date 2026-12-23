import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Vec3 } from "vec3";
import type { Pos } from "../packages/engine/contracts.ts";
import type { GardenTerms } from "../packages/engine/cognition/garden.ts";
import type { GardenFixture } from "./garden-test.ts";
import { ask } from "./supply-test.ts";

export const wheatTable = { x: -3, y: 69, z: -4 };
const growth = process.argv.includes("--growth");
export const wheatLimits = growth
  ? { daily: 13, total: 16 }
  : { daily: 3, total: 3 };

export async function runWheatTest(f: GardenFixture) {
  const { worker, owner, observer, env, wait, command } = f;
  const read = async () =>
    JSON.parse(
      await readFile(
        join(f.dir, "mc-agent-orders", "garden", "ledger.json"),
        "utf8",
      ),
    ) as {
      plots: { at: Pos; crop: string; stage: string }[];
      receipts: { terms: GardenTerms; gross: number }[];
    };
  // Pin loot streams for reproducibility. All items still come from actual
  // vanilla drops and recipes. Advance ages only to avoid a growth-time test.
  for (const line of [
    "gamerule minecraft:spawn_mobs false",
    "gamerule minecraft:random_tick_speed 0",
    "random reset minecraft:blocks/short_grass 14 false false",
    "random reset minecraft:blocks/wheat 42 false false",
    "setworldspawn 0 69 0",
    "fill -22 68 -22 22 68 22 minecraft:grass_block",
    "fill -22 69 -22 22 75 22 minecraft:air",
    "setblock -3 69 -4 minecraft:crafting_table",
    "fill -22 68 4 -5 68 21 minecraft:stone",
    "fill -19 68 7 -8 68 18 minecraft:water",
    "setblock -6 68 7 minecraft:farmland[moisture=7]",
    "setblock -6 69 7 minecraft:wheat[age=7]",
    "setblock 14 68 1 minecraft:water",
    "fill 6 69 0 11 69 6 minecraft:short_grass",
    "fill 8 69 -7 8 72 -7 minecraft:oak_log",
    "setblock 8 73 -7 minecraft:oak_leaves[distance=1,persistent=false]",
    ...(growth
      ? [
          "setblock 11 69 -16 minecraft:bedrock",
          "setblock -12 69 -2 minecraft:oak_log",
          "setblock -12 70 -2 minecraft:oak_leaves[persistent=true]",
        ]
      : // The closer western shore shares the only possible cabin footprint.
        // The eastern water source must supply both plots despite the detour.
        ["setblock -10 68 -6 minecraft:water"]),
    "tp TestOwner 4.5 69 -1.5",
    "tp TestOther 2.5 69 -3.5",
    "tp lofii 0.5 69 0.5",
    "clear lofii",
    "op TestOwner",
    "say wheat_ready",
  ])
    command(line);
  await f.until(
    () => worker.messages.some((s) => s.includes("wheat_ready")),
    "wheat terrain",
  );
  assert.equal(worker.bot.inventory.items().length, 0);
  worker.bot.quit();
  await delay(650);
  const center = ((await f.send("presence", {})) as { spawn: { at: Pos } })
    .spawn.at;
  delete env.WORK_ZONE;
  env.SPAWN_PILOT = JSON.stringify({
    version: "garden-test",
    world: "fixture",
    center,
    workstations: [{ block: "crafting_table", at: wheatTable }],
    protected: [
      {
        dimension: "overworld",
        min: { x: -22, y: 68, z: 6 },
        max: { x: -6, y: 75, z: 22 },
      },
    ],
  });
  const zone = {
    dimension: "overworld",
    min: { x: -22, y: 68, z: -22 },
    max: { x: 22, y: 75, z: 22 },
  };
  env.PATROL_POLICY = JSON.stringify({
    world: "fixture",
    id: "grain-site",
    zone,
    supplyZone: zone,
    foodReserve: 4,
    limits: { torch: 0, cobblestone: 0, berryBushes: 2 },
    minLight: 8,
    routes: [],
  });
  env.GAME_LIMITS = JSON.stringify({
    pilot: {
      version: "garden-test",
      garden: wheatLimits,
      resources: { clearing: { daily: 8, total: 48 } },
    },
  });
  env.CAMP_WHEAT = "true";
  env.PILOT_SITE_REVIEW = "true";
  env.SHELTER_POLICY = JSON.stringify({
    buildZone: {
      dimension: "overworld",
      min: growth ? { x: 9, y: 69, z: -18 } : { x: -15, y: 69, z: -8 },
      max: growth ? { x: 13, y: 71, z: -14 } : { x: -11, y: 71, z: -4 },
    },
    supplyZone: {
      dimension: "overworld",
      min: { x: -20, y: 69, z: -12 },
      max: { x: 3, y: 71, z: 0 },
    },
    clearingLimit: 0,
    clearingBlocks: [],
  });
  if (f.solo) return f.solo(f);
  await f.start();
  let stamp = "";
  const planted = await wait(
    (s) => {
      const g = s.supplies.garden;
      const next = JSON.stringify([
        g.last?.action,
        g.wheatReason,
        g.summary,
        s.world.online,
        s.world.inventory,
        s.pilot.resources.clearing.total,
      ]);
      if (next !== stamp) console.log("wheat-state", (stamp = next));
      return (
        g.plots[0]?.crop === "wheat" &&
        g.plots[0].age === 0 &&
        g.stock?.grain?.hoe === 1
      );
    },
    "first self-sown wheat",
    100000,
  );
  assert.equal(planted.supplies.stock, 0);
  assert.equal(planted.pilot.resources.logs.total, 1);
  const book = await read();
  const breaks = book.receipts.filter((r) => r.terms.action === "seed");
  assert.equal(breaks.length, 2);
  assert.equal(
    breaks.reduce((a, r) => a + r.gross, 0),
    1,
  );
  assert.equal(planted.pilot.resources.clearing.total, breaks.length);
  assert.equal(planted.world.inventory.stick, 2);
  assert.equal(planted.supplies.garden.used, 0);
  assert.equal(book.plots.length, 1);
  assert.equal(
    Number(owner.bot.blockAt(new Vec3(-6, 69, 7))?.getProperties().age),
    7,
  );
  assert(
    book.plots[0].at.x >= 10,
    "the player crop and stony pond must not be used",
  );
  const { x, y, z } = book.plots[0].at;
  const cell = new Vec3(x, y, z);
  const age = (n: number) =>
    command(`setblock ${x} ${y} ${z} minecraft:wheat[age=${n}]`);
  const current = () => Number(owner.bot.blockAt(cell)?.getProperties().age);
  assert.equal(owner.bot.blockAt(cell.offset(0, -1, 0))?.name, "farmland");
  console.log(
    "W1 first plot, one log, ordinary spare sticks and grass attempts",
    breaks.length,
  );
  await ask(f, owner, "菜圃", /小麦自给/);
  await ask(f, observer, "撤销菜地 1", /只有已认证管理员/);
  if (growth) return checkGrowth(f);
  age(6);
  await wait((s) => s.supplies.garden.plots[0]?.age === 6, "immature wheat");
  await delay(750);
  assert.equal(current(), 6);
  const restart = f.disconnectAfterCommit();
  age(7);
  await restart();
  const recovered = await wait(
    (s) =>
      s.session.state === "ready" &&
      s.supplies.garden.used === 1 &&
      s.supplies.garden.stock?.grain?.wheat === 1 &&
      !s.supplies.garden.pending,
    "reconcile one reap",
    50000,
  );
  assert.equal(current(), 0);
  assert.equal(recovered.pilot.resources.logs.total, 1);
  const receipt = (await read()).receipts.find(
    (r) => r.terms.action === "reap",
  )!;
  assert(receipt.gross >= 1 && receipt.gross <= 4);
  assert.deepEqual(await f.send("garden/work", receipt.terms), receipt);
  assert.deepEqual(
    await f.send("garden/receipt", { ...receipt.terms, action: "bread" }),
    { status: "review" },
  );
  console.log("W2 first harvest survived loss of acknowledgment and restart");
  if (receipt.gross > 1)
    await wait(
      (s) =>
        s.supplies.garden.plots.length === 2 &&
        s.supplies.garden.stock?.grain?.hoe === 2,
      "second plot from surplus seed",
    );
  age(7);
  await wait(
    (s) =>
      s.supplies.garden.used === 2 &&
      s.supplies.garden.stock?.grain?.wheat === 2,
    "second reap",
  );
  age(7);
  const done = await wait(
    (s) =>
      s.supplies.garden.used === 3 &&
      s.supplies.stock === 1 &&
      !!s.supplies.garden.bread &&
      s.world.inventory.bread === 1 &&
      s.supplies.garden.stock?.grain?.wheat === 0,
    "one loaf after last permitted harvest",
    50000,
  );
  assert.equal(done.supplies.garden.stock?.grain?.wheat, 0);
  assert.equal(done.supplies.garden.stock?.grain?.hoe, 2);
  assert.equal(done.pilot.resources.logs.total, 1);
  assert.equal(done.pilot.resources.clearing.total, breaks.length);
  assert.equal(done.supplies.garden.today, 3);
  assert.equal(done.supplies.garden.plots.length, 2);
  assert.equal(current(), 0);
  assert.equal(
    Number(owner.bot.blockAt(new Vec3(-6, 69, 7))?.getProperties().age),
    7,
  );
  const final = await read();
  assert.equal(final.plots.length, 2);
  assert(final.plots.every((p) => p.at.x >= 10));
  for (let x = -15; x <= -11; x++)
    for (let z = -8; z <= -4; z++) {
      assert.equal(owner.bot.blockAt(new Vec3(x, 68, z))?.name, "grass_block");
      assert.equal(owner.bot.blockAt(new Vec3(x, 69, z))?.name, "air");
    }
  console.log("W5 both plots spared the nearer cabin pad across reconnect");
  assert.deepEqual(
    final.receipts.filter((r) => r.terms.action === "reap").length,
    3,
  );
  assert.equal(
    final.receipts.filter((r) => r.terms.action === "hoe").length,
    1,
  );
  assert.equal(
    final.receipts.filter((r) => r.terms.action === "bread").length,
    1,
  );
  age(7);
  await wait((s) => s.supplies.garden.plots[0]?.age === 7, "harvest limit");
  await ask(f, owner, "撤销菜地 1", /已撤销/);
  await wait(
    (s) => s.supplies.garden.plots[0]?.stage === "revoked",
    "revoke wheat",
  );
  const again = await f.restartGame();
  await wait(
    (s) =>
      s.session.state === "ready" &&
      s.world.inventory.bread === 1 &&
      s.supplies.garden.used === 3 &&
      s.supplies.garden.plots[0]?.stage === "revoked" &&
      !s.supplies.garden.blocked,
    "replay wheat ledger",
    45000,
  );
  await ask(f, again, "菜圃", /已撤销/);
  assert.equal((await read()).receipts.length, final.receipts.length);
  console.log(
    "W3 shared slots, final harvest, one bread, revoke and paired restart verified",
  );
}

/** A real v0.17 carrot harvest is the common checkpoint. Exercise the new
 * paired services and a separate restore from that exact checkpoint. */
export async function testMixedGarden(
  dir: string,
  wait: GardenFixture["wait"],
  command: GardenFixture["command"],
  send: GardenFixture["send"],
  boot: (previous: boolean) => Promise<() => Promise<void>>,
) {
  const read = async (root: string) =>
    JSON.parse(
      await readFile(
        join(root, "mc-agent-orders", "garden", "ledger.json"),
        "utf8",
      ),
    ) as {
      plots: { id: string; at: Pos; crop?: string }[];
      receipts: { terms: GardenTerms }[];
    };
  const original = await read(dir);
  assert.equal(original.plots.length, 1);
  assert.equal(original.receipts.length, 2);
  const [plant, carrot] = original.receipts;
  assert.equal(plant.terms.action, "plant");
  assert.equal(carrot.terms.action, "harvest");
  for (const previous of [false, true]) {
    const stop = await boot(previous);
    const root = join(dir, previous ? "rollback" : "upgrade");
    const start = await wait(
      (s) =>
        s.session.state === "ready" &&
        s.supplies.garden.used === 1 &&
        !!s.supplies.garden.stock,
      "prior garden",
    );
    assert.equal(start.supplies.garden.stock!.wear, 1);
    assert.deepEqual(await send("garden/receipt", carrot.terms), carrot);
    if (previous) {
      assert.equal(start.supplies.garden.plots.length, 1);
      assert.equal(start.pilot.resources.logs.total, 0);
      assert.equal(start.pilot.resources.clearing.total, 0);
      assert.deepEqual(await read(root), original);
      console.log(
        "Restored the unchanged v0.17.0 plot, handoff and harvest receipts",
      );
      return;
    }
    command("clear lofii minecraft:carrot");
    const pair = await wait(
      (s) =>
        s.supplies.garden.plots[1]?.crop === "wheat" &&
        s.supplies.garden.stock?.grain?.hoe === 1,
      "one carrot, one self-sown wheat",
      90000,
    );
    assert.equal(pair.supplies.garden.stock!.wear, 1);
    assert.equal(pair.supplies.garden.plots[0].age, 0);
    assert.equal(pair.pilot.resources.logs.total, 1);
    const book = await read(root);
    assert.deepEqual(book.plots[0], original.plots[0]);
    assert.deepEqual(book.receipts.slice(0, 2), original.receipts);
    assert.equal(book.plots.length, 2);
    const { x, y, z } = book.plots[1].at;
    command(`setblock ${x} ${y} ${z} minecraft:wheat[age=7]`);
    const reap = await wait(
      (s) =>
        s.supplies.garden.used === 2 &&
        s.supplies.garden.stock?.grain?.wheat === 1,
      "account carrot and wheat on the same limit",
    );
    assert.equal(reap.supplies.garden.plots.length, 2);
    assert.equal(reap.supplies.garden.plots[1].age, 0);
    assert.equal(reap.supplies.garden.stock?.wear, 1);
    assert.equal(reap.pilot.pending.length, 0);
    assert.deepEqual(await send("garden/receipt", carrot.terms), carrot);
    console.log(
      "Upgraded v0.17.0 carrot plot, shared two cells and harvest counter with wheat",
    );
    await stop();
  }
}

// Let the server hydrate and grow every plant. Keep a thirteenth harvest in
// reserve to distinguish a full pantry from a capped or broken duty.
async function checkGrowth(f: GardenFixture) {
  const { wait, command } = f;
  const ready = await wait(
    (s) => !!s.camp.goalId,
    "original cabin held for food",
  );
  const id = ready.camp.goalId!;
  type State = typeof ready;
  const goal = (s: State) => s.goals.find((g) => g.id === id)!;
  assert.equal(goal(ready).steps, 0);
  assert.equal(ready.supplies.stock, 0);
  const natural = process.argv.includes("--natural-first");
  const start = Date.now();
  let slow = natural,
    previous = "",
    immature = false;
  const accelerate = () => {
    command("time set day");
    command("gamerule minecraft:random_tick_speed 240");
  };
  if (slow) command("gamerule minecraft:random_tick_speed 3");
  else accelerate();
  const limit = natural ? 4 * 60 * 60_000 : 20 * 60_000;
  while (Date.now() - start < limit) {
    const s = (await f.admin("state")) as State;
    assert.equal(s.camp.goalId, id);
    const g = s.supplies.garden;
    assert(!g.blocked);
    if (g.used === undefined || !g.stock) {
      await delay(250);
      continue;
    }
    assert(g.used <= 12);
    if (s.world.inventory.bread !== 4) {
      assert.equal(goal(s).steps, 0);
      assert.equal(goal(s).shelter?.survey, undefined);
    }
    const ages = g.plots.map((p) => p.age);
    if (ages.some((a) => a > 0 && a < 7)) immature = true;
    const stage = JSON.stringify([s.world.inventory.bread ?? 0, g.used, ages]);
    if (stage !== previous) {
      previous = stage;
      console.log(
        "Growth",
        slow ? 3 : 240,
        Math.round((Date.now() - start) / 1000),
        stage,
      );
    }
    if (slow && s.world.inventory.bread === 1) {
      assert(g.used >= 3);
      assert(immature);
      console.log(
        "First loaf at normal random tick speed",
        Math.round((Date.now() - start) / 1000),
      );
      slow = false;
      accelerate();
    }
    if (s.world.inventory.bread === 4) break;
    await delay(slow ? 3000 : 500);
  }
  assert(immature);
  const paused = await wait(
    (s) =>
      s.camp.state === "paused" &&
      s.world.inventory.bread === 4 &&
      s.supplies.garden.used === 12,
    "four loaves unlock the cabin",
  );
  assert.equal(paused.camp.goalId, id);
  assert.equal(goal(paused).shelter?.waiting, "site");
  assert.equal(paused.supplies.garden.used, 12);
  assert.equal(paused.supplies.garden.plots.length, 2);
  command("setblock 11 69 -16 minecraft:air");
  const reviewed = await wait(
    (s) => s.camp.review?.total === 1 && goal(s).state === "paused",
    "same cabin noticed restored plot",
    60000,
  );
  assert.equal(reviewed.camp.goalId, id);
  assert.equal(goal(reviewed).shelter?.waiting, "lighting");
  assert.equal(goal(reviewed).steps, 0);
  assert.equal(reviewed.pilot.resources.logs.total, 1);
  assert.equal(reviewed.pilot.resources.coal.total, 0);
  assert.equal(reviewed.pilot.resources.placement.total, 0);
  assert.equal(reviewed.pilot.pending.length, 0);
  const full = await wait(
    (s) => s.supplies.garden.plots.some((p) => p.age === 7),
    "another ripe plant left alone",
    120000,
  );
  assert.equal(full.supplies.stock, 4);
  assert.equal(full.supplies.garden.used, 12);
  assert.equal(full.supplies.garden.stock?.grain?.wheat, 0);
  console.log(
    "W4",
    JSON.stringify({
      naturalFirst: natural,
      sameOrder: true,
      loaves: 4,
      used: 12,
      ripeHeld: true,
      waiting: "lighting",
    }),
  );
}
