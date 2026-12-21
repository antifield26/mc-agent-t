import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import type { Goal, Pos } from "../packages/engine/contracts.ts";
import type { overview } from "../apps/server/api.ts";
import { supplyTorch } from "./supply-test.ts";
import { verifyActualRoom } from "./shelter-test.ts";

type Session = { bot: Bot; messages: string[] };
type State = ReturnType<typeof overview>;
type Fixture = {
  dir: string;
  occupied: boolean;
  gather: boolean;
  drift: boolean;
  cursor: boolean;
  lighting: boolean;
  handoff: boolean;
  resume: (id: string) => Promise<void>;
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
export function verifyCabinPlan(
  db: DatabaseSync,
  id: string,
  expected: {
    requiredPlanks: number;
    plankBatches: number;
    logs: number;
    coal: number;
  },
  realModel: boolean,
) {
  const observations = db
    .prepare(
      "SELECT json_extract(detail,'$.cabinPreparation') preparation FROM events WHERE kind='shelter.observation' AND goal=? ORDER BY id",
    )
    .all(id);
  assert.equal(observations.length, 1);
  assert.deepEqual(JSON.parse(String(observations[0].preparation)), {
    requiredPlanks: expected.requiredPlanks,
    planksPerLog: 4,
    plankBatches: expected.plankBatches,
    harvest: { oak_log: expected.logs, coal_ore: expected.coal },
  });
  const plan = db
    .prepare(
      "SELECT json_extract(detail,'$.model') model FROM events WHERE kind='shelter.plan' AND goal=?",
    )
    .all(id);
  assert.equal(plan.length, 1);
  if (realModel)
    assert(typeof plan[0].model === "string" && plan[0].model !== "local");
  const crafts = db
    .prepare(
      "SELECT count(*) n FROM events WHERE kind='shelter.action' AND goal=? AND json_extract(detail,'$.action.args.item')='oak_planks' AND json_extract(detail,'$.action.id')='craftItem'",
    )
    .get(id);
  assert.equal(crafts?.n, expected.plankBatches);
}

export async function runCamp(f: Fixture) {
  const { command, worker, owner, observer, until, env } = f;
  const station = { x: 1, y: 69, z: -1 },
    anchor = { x: 9, y: 69, z: -9 };
  const grove: string[] = [];
  if (f.gather) {
    for (const x of [-7, -10, -13, -16, -19])
      for (const z of [-2, -5, -8, -11]) {
        grove.push(
          "setblock " + x + " 69 " + z + " minecraft:oak_log",
          "setblock " +
            x +
            " 70 " +
            z +
            " minecraft:oak_leaves[persistent=true]",
        );
      }
    if (!f.lighting) grove.push("setblock -7 69 -14 minecraft:coal_ore");
  }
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
    ...(f.gather
      ? grove
      : [
          "give lofii oak_log 15",
          ...(f.lighting ? [] : ["give lofii torch 1"]),
        ]),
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
        .some((i) => i.name === "bread" && i.count === 4) &&
      (f.gather
        ? worker.bot.blockAt(new Vec3(-7, 69, -14))?.name ===
          (f.lighting ? "air" : "coal_ore")
        : worker.bot.inventory
            .items()
            .some((i) => i.name === "oak_log" && i.count === 15)),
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
      min: f.gather ? { x: -20, y: 69, z: -16 } : { x: -9, y: 69, z: -3 },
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
  if (f.gather) assert.deepEqual(initial.world.inventory, { bread: 4 });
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
  const attempts = f.occupied || f.lighting ? 2 : 1;
  let blockedAt: number | undefined, secondDeadline: number | undefined;
  if (f.lighting) {
    const shortage = await f.wait(
      (s) => s.camp.review?.total === 1 && goal(s).state === "paused",
      "the site is ready but lighting is missing",
      45000,
    );
    assert.equal(goal(shortage).shelter?.waiting, "lighting");
    assert.equal(goal(shortage).steps, 0);
    assert.equal(goal(shortage).shelter?.plan, undefined);
    assert.equal(shortage.camp.survey?.accepted, 1);
    assert.equal(shortage.pilot.pending.length, 0);
    assert(shortage.camp.canPause);
    await ask("营地进度", "火把或煤");
    secondDeadline = shortage.camp.review!.nextAt!;
    assert.equal(
      secondDeadline - goal(shortage).shelter!.waitingSince!,
      300_000,
    );
    await f.restart();
    const afterRestart = (await f.admin("camp")) as State["camp"];
    assert.equal(afterRestart.review?.nextAt, secondDeadline);
    if (!f.handoff) {
      console.log(
        "Lighting unavailable. Waiting beyond the real five-minute backoff with no supplies.",
      );
      await delay(Math.max(0, secondDeadline - Date.now() + 5000));
    }
    const held = await f.wait(
      (s) => s.session.state === "ready" && s.world.online,
      "authenticated after waiting",
    );
    assert.equal(held.camp.review?.total, 1);
    assert.equal(held.camp.state, "paused");
    assert.match(
      held.camp.reason!,
      f.handoff ? /等待下次复勘时间/ : /火把或煤/,
    );
    assert.equal(goal(held).shelter?.waiting, "lighting");
    assert.equal(goal(held).steps, 0);
    assert.equal(held.pilot.resources.logs.total, 0);
    assert.equal(held.pilot.resources.placement.total, 0);
    assert.equal(held.pilot.pending.length, 0);
    assert.equal(held.world.inventory.torch ?? 0, 0);
    assert.equal(held.world.inventory.coal ?? 0, 0);
    if (f.handoff) {
      assert(held.supplies.torch && held.supplies.canMeet);
      await supplyTorch(f);
      assert(Date.now() < secondDeadline);
      await f.restart();
      const waiting = await f.wait(
        (s) => s.session.state === "ready" && s.world.inventory.torch === 1,
        "reserved torch after restart",
      );
      assert(goal(waiting).shelter?.torchHandoff);
      assert.equal(goal(waiting).steps, 0);
      assert.equal(waiting.camp.review?.nextAt, secondDeadline);
      assert.equal(waiting.pilot.resources.torches.total, 0);
      assert.equal(waiting.supplies.handoff.last?.item, "torch");
      console.log(
        "Cabin torch retained through restart. Waiting for the original review deadline.",
      );
      await delay(Math.max(0, secondDeadline - Date.now() - 2000));
    } else if (f.gather) {
      command("setblock -7 69 -14 minecraft:coal_ore");
      console.log(
        "Exposed coal is now available. No supply or resume command.",
      );
    } else command("give lofii torch 1");
    if (!f.gather)
      console.log("One fixture torch supplied. No resume command.");
  }
  if (f.occupied) {
    const enter = async () => {
      command("tp TestOther 11.5 69 -6.5");
      await until(
        () =>
          observer.bot.entity.position.floored().equals(new Vec3(11, 69, -7)),
        "observer occupies plot",
      );
    };
    const leave = async () => {
      command("tp TestOther -5.5 69 6.5");
      await until(
        () =>
          observer.bot.entity.position.floored().equals(new Vec3(-6, 69, 6)),
        "observer vacates plot",
      );
    };
    await enter();
    assert(Date.now() < next);
    const blocked = await f.wait(
      (s) => s.camp.review?.total === 1 && goal(s).state === "paused",
      "first review finds an occupied plot",
      45_000,
    );
    assert.equal(goal(blocked).steps, 0);
    assert.equal(blocked.camp.survey?.footprints, 0);
    assert.equal(blocked.pilot.resources.placement.total, 0);
    assert.equal(blocked.pilot.resources.logs.total, 0);
    assert.equal(blocked.pilot.pending.length, 0);
    secondDeadline = blocked.camp.review!.nextAt!;
    assert.equal(
      secondDeadline - goal(blocked).shelter!.waitingSince!,
      300_000,
    );
    await leave();
    await f.restart();
    const again = (await f.admin("camp")) as State["camp"];
    assert.equal(again.review?.total, 1);
    assert.equal(again.review?.nextAt, secondDeadline);
    console.log(
      "Occupied footprint rejected before work. Waiting for the real five-minute backoff.",
    );
    await delay(Math.max(0, secondDeadline - Date.now() - 5000));
    const idle = (await f.admin("camp")) as State["camp"];
    assert.equal(idle.review?.total, 1);
    assert.equal(idle.state, "paused");
    const building = await f.wait(
      (s) =>
        s.camp.review?.total === 2 &&
        (s.camp.built! >= 1 || goal(s).state === "paused"),
      "second review unlocks the original order",
      120_000,
    );
    assert.equal(goal(building).state, "running", goal(building).reason);
    await enter();
    const paused = await f.wait(
      (s) => goal(s).state === "paused",
      "someone entered during construction",
    );
    assert.match(goal(paused).reason, /玩家或实体/);
    assert.equal(paused.camp.canPause, false);
    assert.equal(paused.camp.review?.nextAt, undefined);
    assert.equal(paused.pilot.pending.length, 0);
    blockedAt = paused.camp.built!;
    assert(blockedAt >= 1 && blockedAt < 57);
    await leave();
    await delay(3200);
    const held = (await f.admin("camp")) as State["camp"];
    assert.equal(held.built, blockedAt);
    assert.equal(held.state, "paused");
    console.log(
      "Active construction stopped for an occupant at",
      blockedAt,
      "placements. Explicitly resuming the same order.",
    );
    await f.resume(id);
  }
  const done = await f.wait(
    (s) =>
      s.camp.review?.total === attempts &&
      ["paused", "failed", "cancelled", "succeeded"].includes(goal(s).state),
    "original camp order",
    360000,
  );
  const g: Goal = goal(done);
  assert.equal(g.state, "succeeded", g.reason + " after " + g.steps + " steps");
  assert.equal(done.goals.filter((x) => x.shelter).length, 1);
  assert.equal(g.shelter!.number, initial.camp.number);
  assert.equal(done.camp.review?.total, attempts);
  assert(done.camp.review!.lastAt! >= (secondDeadline ?? next));
  assert.equal(done.camp.survey?.accepted, 1);
  assert.equal(done.camp.built, 57);
  assert.deepEqual(g.shelter!.plan!.site.anchor, anchor);
  assert.equal(done.pilot.resources.placement.total, 57);
  assert.equal(done.pilot.resources.torches.total, 1);
  assert.equal(done.pilot.resources.logs.total, f.gather ? 17 : 1);
  assert.equal(done.pilot.resources.coal.total, f.gather ? 1 : 0);
  if (f.lighting && f.gather)
    assert.equal(g.shelter!.review?.surfaceCoal, true);
  if (f.gather) {
    assert.equal(done.world.inventory.oak_planks, 2);
    assert.equal(done.world.inventory.torch, 3);
    assert.equal(done.world.inventory.wooden_pickaxe, 1);
    assert.equal(done.world.inventory.stick, 1);
  }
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
    assert.equal(turns.length, f.lighting ? 3 : 2);
    for (const turn of turns.slice(0, -1)) assert.equal(turn.model, "local");
    const last = turns.at(-1)!;
    assert(typeof last.model === "string" && last.model !== "local");
    verifyCabinPlan(
      db,
      id,
      f.gather
        ? { requiredPlanks: 66, plankBatches: 17, logs: 17, coal: 1 }
        : { requiredPlanks: 61, plankBatches: 16, logs: 1, coal: 0 },
      true,
    );
    if (f.gather) {
      const attempts = db.prepare(
        "SELECT count(*) n FROM events WHERE kind='shelter.action' AND goal=? AND json_extract(detail,'$.action.id')=? AND coalesce(json_extract(detail,'$.action.args.item'), json_extract(detail,'$.action.args.block'))=?",
      );
      assert.equal(attempts.get(id, "craftItem", "wooden_pickaxe")!.n, 1);
      assert.equal(attempts.get(id, "collectBlock", "coal_ore")!.n, 1);
      assert.equal(g.shelter!.recheckTool, undefined);
      if (f.drift) {
        const failed = db
          .prepare(
            "SELECT id FROM events WHERE kind='skill.fail' AND goal=? AND json_extract(detail,'$.reason')='fixture: selected pick missing before dig'",
          )
          .all(id);
        assert.equal(failed.length, 1);
        const previous = db
          .prepare(
            "SELECT json_extract(detail,'$.action') previous FROM events WHERE goal=? AND kind='shelter.action' AND id<? ORDER BY id DESC LIMIT 1",
          )
          .get(id, failed[0].id);
        assert.deepEqual(JSON.parse(String(previous?.previous)), {
          id: "equipItem",
          args: { item: "wooden_pickaxe" },
        });
        const transitions = db
          .prepare(
            `SELECT kind FROM events WHERE id>? AND (
            (kind='connection.lost' AND json_extract(detail,'$')='Reconciling inventory with the server')
            OR kind IN ('connection.ready','shelter.action')
          ) ORDER BY id LIMIT 3`,
          )
          .all(failed[0].id);
        assert.deepEqual(
          transitions.map((r) => r.kind),
          ["connection.lost", "connection.ready", "shelter.action"],
        );
      }
    }
    if (f.cursor) {
      assert.equal(
        await readFile(join(f.dir, "cursor-parked"), "utf8"),
        "oak_planks 4",
      );
      assert.equal(done.world.inventory.oak_planks, 3);
      assert.equal(
        db
          .prepare(
            "SELECT count(*) n FROM events WHERE goal=? AND kind='skill.fail' AND json_extract(detail,'$.id')='craftItem'",
          )
          .get(id)?.n,
        0,
      );
      assert.equal(
        db
          .prepare(
            "SELECT count(*) n FROM events WHERE kind='connection.lost' AND json_extract(detail,'$')='Reconciling inventory with the server'",
          )
          .get()?.n,
        0,
      );
    }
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
    automaticReviews: attempts,
    occupiedBeforeAndDuring: f.occupied,
    stoppedAt: blockedAt,
    surveys: [initial.camp.survey, done.camp.survey],
    logs: done.pilot.resources.logs.total,
    coal: done.pilot.resources.coal.total,
    fromBreadOnly: f.gather,
    toolRechecked: f.drift,
    cursorRecovered: f.cursor,
    waitedForLighting: f.lighting,
    doorsCrafted: 3,
    doorInstalled: 1,
    placements: 57,
    torches: 1,
    steps: g.steps,
    midnightLightAndDoor: true,
    privateQueries: f.lighting
      ? ["local", "local", "model"]
      : ["local", "model"],
  };
  await writeFile(
    join(f.dir, "camp-evidence.json"),
    JSON.stringify(result, null, 2) + "\n",
  );
  console.log("Verified autonomous cabin", JSON.stringify(result));
}
