import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import type { overview } from "../apps/server/api.ts";
import type { Goal } from "../packages/engine/contracts.ts";

const at = (x: number, y: number, z: number) => ({ x, y, z });
const zone = {
  dimension: "overworld",
  min: at(-8, 68, -8),
  max: at(10, 74, 10),
};
export const fixturePatrol = {
  id: "isolated-v050",
  world: "fixture",
  zone,
  supplyZone: zone,
  foodReserve: 4,
  limits: { torch: 1, cobblestone: 1, berryBushes: 5 },
  minLight: 8,
  routes: [
    {
      name: "台阶",
      repairs: ["road"],
      points: [at(2, 69, -4), at(3, 70, -4), at(4, 71, -4)],
    },
    {
      name: "箱边路段",
      repairs: ["light"],
      points: [at(0, 69, 3), at(1, 69, 3)],
    },
  ],
};
type Fixture = {
  countChest: (name: string) => Promise<number>;
  admin: (path: string, method?: string, payload?: unknown) => Promise<unknown>;
  command: (line: string) => unknown;
  realModel: boolean;
  observer: Bot;
  until: (test: () => boolean, label: string, ms?: number) => Promise<void>;
  waitFault: () => Promise<void>;
  restart: () => Promise<void>;
};
type State = ReturnType<typeof overview>;
export async function runPatrol(f: Fixture) {
  const state = async () => (await f.admin("state")) as State;
  async function wait(test: (s: State) => boolean, label: string, ms = 90000) {
    const end = Date.now() + ms;
    let s: State;
    do {
      s = await state();
      if (test(s)) return s;
      await delay(350);
    } while (Date.now() < end);
    throw Error(
      label +
        " " +
        JSON.stringify({
          world: {
            at: s.world.at,
            health: s.world.health,
            food: s.world.food,
            inventory: s.world.inventory,
          },
          patrol: s.patrol,
          jobs: s.goals.map((g) => [g.text, g.state, g.reason]),
          events: s.events.slice(0, 8),
        }),
    );
  }
  f.command("tp lofii 0.5 69 0.5");
  f.command("time set day");
  f.command("gamerule minecraft:random_tick_speed 0");
  f.command("fill 4 69 -4 4 70 -4 stone");
  // The legacy patrol has no pickup detour. Reproduce one miss, then
  // settle subsequent drops on the near edge, before their pickup delay
  // expires. Only move the berries released by each actual harvest.
  const bushes = new Set<number>();
  const settle = (e: Bot["entity"]) => {
    const { x, y, z } = e.position.floored();
    if (
      y !== 69 ||
      z !== 6 ||
      x < 3 ||
      x > 7 ||
      bushes.has(x) ||
      e.getDroppedItem()?.name !== "sweet_berries"
    )
      return;
    const landing = bushes.size ? 6.05 : 7.35;
    bushes.add(x);
    f.command(
      `execute positioned ${x + 0.5} 69.5 6.5 as @e[type=minecraft:item,distance=..0.85,nbt={Item:{id:"minecraft:sweet_berries"}}] run data merge entity @s {Pos:[${x + 0.5}d,69.0d,${landing}d],Motion:[0.0d,0.0d,0.0d]}`,
    );
  };
  f.observer.on("itemDrop", settle);
  try {
    f.command("fill 3 69 6 7 69 6 sweet_berry_bush[age=3]");
    const stocked = await wait(
      (s) =>
        (s.world.inventory.sweet_berries ?? 0) >= 4 &&
        s.pilot.pending.length === 0,
      "self-stocked provisions",
    );
    const attempts = stocked.goals.filter(
      (g) => g.maintenance?.kind === "food",
    );
    assert.equal(attempts.length, 3);
    assert.equal(bushes.size, 3);
    assert.equal(stocked.patrol.used.food, 3);
    assert.equal(
      attempts.filter(
        (g) => g.state === "failed" && g.maintenance?.stage === "uncollected",
      ).length,
      1,
    );
    assert.equal(attempts.filter((g) => g.state === "succeeded").length, 2);
    assert.deepEqual(stocked.pilot.pending, []);
  } finally {
    f.observer.off("itemDrop", settle);
  }
  f.command("give lofii cobblestone 1");
  f.command("give lofii torch 1");
  await f.waitFault();
  await f.restart();
  let s = await wait(
    (s) =>
      ["road", "light"].every((k) =>
        s.goals.some(
          (g) => g.maintenance?.kind === k && g.state === "succeeded",
        ),
      ),
    "two verified repairs after restart",
  );
  assert.equal(s.patrol.used.road, 1);
  assert.equal(s.patrol.used.light, 1);
  const road = s.goals.find((g) => g.maintenance?.kind === "road")!;
  const light = s.goals.find((g) => g.maintenance?.kind === "light")!;
  assert.equal(road.steps, 4);
  assert.equal(road.maintenance?.walkedSteps, 3);
  assert(road.elapsed > 0);
  const events = async (g: Goal) =>
    ((await f.admin("goals/" + g.id)) as { events: State["events"] }).events;
  // A berry pickup can leave the worker outside torch reach. Only the
  // measured approach adds steps to the one journalled placement.
  const lightEvents = await events(light);
  const approach = lightEvents.filter(
    (e) =>
      e.kind === "skill.ok" && (e.detail as { id: string }).id === "moveTo",
  );
  assert.equal(light.steps, 1 + approach.length);
  assert.equal(
    (await events(road)).filter(
      (e) =>
        e.kind === "skill.ok" && (e.detail as { id: string }).id === "moveTo",
    ).length,
    3,
  );
  assert.equal(f.observer.blockAt(new Vec3(3, 69, -4))?.name, "cobblestone");
  assert(
    lightEvents.some(
      (e) =>
        e.kind === "patrol.light" && (e.detail as { light: number }).light >= 8,
    ),
  );
  f.command("time set midnight");
  let independentlyLit = false;
  f.observer.on("messagestr", (m) => {
    if (m.includes("patrol_verify_light")) independentlyLit = true;
  });
  f.command(
    'execute positioned 0 69 3 if predicate {condition:"minecraft:location_check",predicate:{light:{light:{min:8}}}} run say patrol_verify_light',
  );
  await f.until(
    () => independentlyLit,
    "nighttime server light verification",
    10000,
  );
  const ack = (await f.admin("goals", "POST", {
    text: "背包",
    requestId: "ae5a10c8-09e9-4dbc-9228-111111111111",
  })) as Goal;
  assert.equal(
    (
      (await f.admin("goals", "POST", {
        text: "背包",
        requestId: "ae5a10c8-09e9-4dbc-9228-111111111111",
      })) as Goal
    ).id,
    ack.id,
  );
  if (f.realModel)
    assert(
      s.patrol.budget.calls >= 1 &&
        s.events.some((e) => e.kind === "patrol.decision"),
    );
  console.log(
    "Actual Fabric food stock, road traversal, measured light, persisted placement fault, unchanged allowance and command replay passed",
    s.patrol.used,
  );
  // Drain hunger and inflict damage in the isolated world, then let the original duty recover.
  f.command("time set day");
  f.command("difficulty normal");
  f.command("effect give lofii minecraft:hunger 45 250 true");
  await wait((s) => s.world.food < 20, "hunger applied", 45000);
  f.command("effect clear lofii minecraft:hunger");
  const result = (await f.admin("restock", "POST", {
    threshold: 3,
    target: 4,
    limit: 2,
  })) as { rule: { id: string } };
  const active = await wait(
    (s) =>
      s.goals.some(
        (g) => g.restock?.rule === result.rule.id && g.state === "running",
      ),
    "original restock started",
  );
  const original = active.goals.find(
    (g) => g.restock?.rule === result.rule.id,
  )!;
  f.command("damage lofii 15 minecraft:generic");
  await wait((s) => s.world.health <= 6, "injury observed", 10000);
  s = await wait(
    (s) =>
      s.restock.rule?.id === result.rule.id &&
      s.restock.rule.used === 2 &&
      !s.restock.batch &&
      !s.active,
    "unassisted return to original restock",
    180000,
  );
  assert(
    s.goals.some(
      (g) =>
        g.actor === "autonomy" &&
        g.intent.kind === "single" &&
        g.intent.skill === "eatFood" &&
        g.state === "succeeded",
    ),
  );
  assert.equal(
    s.goals.filter(
      (g) => g.restock?.rule === result.rule.id && g.restock.receipt,
    ).length,
    1,
  );
  assert.equal(
    s.goals.find((g) => g.id === original.id)?.restock?.receipt?.deposited,
    2,
  );
  assert((await events(original)).some((e) => e.kind === "goal.paused"));
  assert.deepEqual(s.pilot.pending, [], "unsettled action after restocking");
  assert.equal(await f.countChest("oak_log"), 4);
  console.log(
    "Self-provisioned food, low-health interruption, automatic recovery and exactly one two-log receipt passed",
    s.world.health,
    s.world.food,
  );
}
