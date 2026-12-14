import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import type { Goal, Pos } from "../packages/engine/contracts.ts";
import type { overview } from "../apps/server/api.ts";
import { verifyActualRoom } from "./shelter-test.ts";

type Session = { bot: Bot; messages: string[] };
type State = ReturnType<typeof overview>;
type Fixture = {
  dir: string;
  owner: Session;
  observer: Session;
  worker: Session;
  env: NodeJS.ProcessEnv;
  until: (check: () => boolean, label: string, ms?: number) => Promise<void>;
  command: (line: string) => unknown;
  center: () => Promise<Pos>;
  start: () => Promise<void>;
  restart: () => Promise<void>;
  admin: (path: string) => Promise<unknown>;
  wait: (
    check: (s: State) => boolean,
    label: string,
    ms?: number,
  ) => Promise<State>;
};

export const pilotVersion = "camp-resurvey";
export async function runCamp(f: Fixture) {
  const { command, worker, owner, observer, until, env } = f;
  const station = { x: 1, y: 69, z: -1 },
    anchor = { x: 9, y: 69, z: -9 };
  for (const line of [
    "gamerule minecraft:spawn_mobs false",
    "setworldspawn 0 69 0",
    "fill -22 68 -22 22 68 22 minecraft:dirt",
    "fill -22 69 -22 22 75 22 minecraft:air",
    "tp TestOwner -2.5 69 5.5",
    "tp TestOther -5.5 69 6.5",
    "tp lofii 0.5 69 0.5",
    "setblock 0 69 2 minecraft:chest",
    "setblock 1 69 -1 minecraft:crafting_table",
    "setblock -7 69 -2 minecraft:oak_log",
    "setblock -7 70 -2 minecraft:oak_leaves[persistent=true]",
    "setblock 11 69 -7 minecraft:bedrock",
    "clear lofii",
    "give lofii oak_log 15",
    "give lofii torch 1",
    "give lofii bread 4",
    "say camp_ready",
  ])
    command(line);
  await until(
    () =>
      worker.messages.some((m) => m.includes("camp_ready")) &&
      worker.bot.blockAt(new Vec3(11, 69, -7))?.name === "bedrock" &&
      worker.bot.inventory
        .items()
        .some((i) => i.name === "oak_log" && i.count === 15),
    "obstruction and supplies",
  );
  const center = await f.center();
  assert.deepEqual(center, { x: 0, y: 69, z: 0 });
  delete env.WORK_ZONE;
  env.SPAWN_PILOT = JSON.stringify({
    version: pilotVersion,
    world: "fixture",
    center,
    workstations: [{ at: station, block: "crafting_table" }],
  });
  env.PILOT_SITE_REVIEW = "true";
  env.SELF_CARE = "true";
  env.SHELTER_POLICY = JSON.stringify({
    buildZone: {
      dimension: "overworld",
      min: anchor,
      max: { x: 13, y: 71, z: -5 },
    },
    supplyZone: {
      dimension: "overworld",
      min: { x: -9, y: 69, z: -3 },
      max: { x: 3, y: 71, z: 0 },
    },
    clearingLimit: 0,
    clearingBlocks: [],
  });
  worker.bot.quit();
  await delay(500);
  await f.start();
  const initial = await f.wait(
    (s) => s.camp.state === "paused",
    "first site inspection",
  );
  const id = initial.camp.goalId!;
  const goal = (s: State) => s.goals.find((g) => g.id === id)!;
  assert.equal(goal(initial).steps, 0);
  assert.equal(goal(initial).shelter?.plan, undefined);
  assert.equal(initial.camp.survey?.accepted, 0);
  assert.equal(initial.camp.review?.total, 0);
  assert(initial.camp.canPause);
  const next = initial.camp.review!.nextAt!;
  assert.equal(next - goal(initial).shelter!.waitingSince!, 30_000);
  assert.equal(initial.pilot.resources.placement.total, 0);
  const ask = async (text: string, answer: string) => {
    const start = owner.messages.length;
    owner.bot.chat("/lofii " + text);
    await until(
      () => owner.messages.slice(start).some((m) => m.includes(answer)),
      "private " + text,
      45000,
    );
    assert(!observer.messages.some((m) => m.includes(answer)));
  };
  await ask("营地进度", "尚未动工");
  console.log("Camp blocked; no work dispatched. Restarting before review.");
  assert(Date.now() < next);
  await f.restart();
  const restored = (await f.admin("camp")) as State["camp"];
  assert.equal(restored.goalId, id);
  assert.equal(restored.review?.nextAt, next);
  assert.equal(restored.review?.total, 0);
  command("setblock 11 69 -7 minecraft:air");
  await until(
    () => observer.bot.blockAt(new Vec3(11, 69, -7))?.name === "air",
    "ground restored",
  );
  const done = await f.wait(
    (s) =>
      !!s.camp.review?.total &&
      ["paused", "failed", "cancelled", "succeeded"].includes(goal(s).state),
    "original camp order",
    360000,
  );
  const g: Goal = goal(done);
  assert.equal(g.state, "succeeded", g.reason + " after " + g.steps + " steps");
  assert.equal(done.goals.filter((x) => x.shelter).length, 1);
  assert.equal(g.shelter!.number, initial.camp.number);
  assert.equal(done.camp.review?.total, 1);
  assert(done.camp.review!.lastAt! >= next);
  assert.equal(done.camp.survey?.accepted, 1);
  assert.equal(done.camp.built, 57);
  assert.deepEqual(g.shelter!.plan!.site.anchor, anchor);
  assert.equal(done.pilot.resources.placement.total, 57);
  assert.equal(done.pilot.resources.torches.total, 1);
  assert.equal(done.pilot.resources.logs.total, 1);
  assert.equal(done.pilot.pending.length, 0);
  assert.equal(done.world.inventory.oak_door, 2);
  await ask("营地木屋的建造进度怎么样了？", "完工时已核实门和室内照明");
  const db = new DatabaseSync(join(f.dir, "agent.sqlite"), { readOnly: true });
  try {
    const turns = db
      .prepare(
        "SELECT json_extract(detail,'$.model') model FROM events WHERE kind='dialogue.understood' AND json_extract(detail,'$.kind')='camp_status' ORDER BY id",
      )
      .all();
    assert.equal(turns.length, 2);
    assert.equal(turns[0].model, "local");
    assert(typeof turns[1].model === "string" && turns[1].model !== "local");
    const plan = db
      .prepare(
        "SELECT json_extract(detail,'$.model') model FROM events WHERE kind='shelter.plan' AND goal=?",
      )
      .all(id);
    assert.equal(plan.length, 1);
    assert(typeof plan[0].model === "string" && plan[0].model !== "local");
    const door = db
      .prepare(
        "SELECT json_extract(detail,'$.action.args.table') station FROM events WHERE kind='shelter.action' AND goal=? AND json_extract(detail,'$.action.id')='craftItem' AND json_extract(detail,'$.action.args.item')='oak_door'",
      )
      .all(id);
    assert.equal(door.length, 1);
    assert.deepEqual(JSON.parse(String(door[0].station)), station);
    assert.equal(
      db.prepare("SELECT count(*) n FROM dialogue_orders").get()!.n,
      0,
    );
  } finally {
    db.close();
  }
  await verifyActualRoom(observer.bot, anchor, command, until);
  const result = {
    sameOrder: true,
    restoredDeadline: true,
    automaticReviews: 1,
    surveys: [initial.camp.survey, done.camp.survey],
    logs: 1,
    doorsCrafted: 3,
    doorInstalled: 1,
    placements: 57,
    torches: 1,
    steps: g.steps,
    midnightLightAndDoor: true,
    privateQueries: ["local", "model"],
  };
  await writeFile(
    join(f.dir, "camp-evidence.json"),
    JSON.stringify(result, null, 2) + "\n",
  );
  console.log("Verified autonomous cabin", JSON.stringify(result));
}
