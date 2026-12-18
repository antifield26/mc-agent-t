import assert from "node:assert/strict";
import { writeFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { randomUUID } from "node:crypto";
import { say, withDb, type Fixture } from "./cooperation-test.ts";
import type { overview } from "../apps/server/api.ts";

export const rationPolicy = { floor: 4, daily: 4, total: 12 };
type State = ReturnType<typeof overview>;
type Query = {
  status: string;
  count: number;
  stock: number;
  used: number;
  today: number;
  id?: string;
};
function verifiedCareModel(dir: string) {
  const interpreted = withDb(dir, (db) =>
    db
      .prepare(
        "SELECT json_extract(detail,'$.model') model, json_extract(detail,'$.modelReply') modelReply FROM events WHERE kind='dialogue.understood' AND json_extract(detail,'$.kind')='self_care'",
      )
      .get(),
  );
  assert(
    interpreted?.model &&
      !["local", "controlled", "dialogue-fixture"].includes(
        String(interpreted.model),
      ),
  );
  assert.equal(
    interpreted.modelReply,
    1,
    "The real model must compose the delivered answer using observed facts",
  );
  return String(interpreted.model);
}

export async function runSurvival(
  f: Fixture & {
    refill: boolean;
    restartAfterClaim: () => Promise<unknown>;
    restartGame: () => Promise<void>;
  },
) {
  const state = async () => (await f.admin("state")) as State;
  const chest = {
    world: "fixture",
    dimension: "overworld",
    at: { x: 0, y: 69, z: 2 },
  };
  const query = async (path: string, body: unknown) =>
    (await f.sendDelivery("rations/" + path, body)) as Query;
  const check = () => query("status", { ...chest, policy: rationPolicy });
  const claims = async () =>
    Object.keys(
      JSON.parse(
        await readFile(join(f.dir, "mc-agent-orders", "rations.json"), "utf8"),
      ).claims,
    );
  const wait = async (
    test: (s: State) => boolean,
    description: string,
    ms = 40000,
  ) => {
    try {
      return await f.waitState(test, description, ms);
    } catch (error) {
      const s = await state();
      console.error(
        JSON.stringify({
          at: s.world.at,
          food: s.world.food,
          inventory: s.world.inventory,
          danger: s.world.danger,
          threats: s.world.hostiles,
          care: s.survival,
          work: s.work,
          goals: s.goals.map((g) => [g.text, g.state, g.reason]),
          events: s.events.slice(0, 8),
        }),
      );
      throw error;
    }
  };
  if (f.refill) {
    const empty = await wait(
      (s) =>
        s.survival.online &&
        s.survival.rations.balance?.stock === 0 &&
        s.survival.reason.includes("需要补充普通面包"),
      "An empty source should explain the shortage",
    );
    assert.deepEqual(
      [
        empty.survival.limited,
        empty.survival.stock,
        empty.survival.food,
        empty.survival.health,
      ],
      [true, 0, 20, 20],
    );
    assert.deepEqual(empty.world.at, { x: -9, y: 67, z: -20 });
    assert.equal(empty.survival.rations.space?.chest, 25 * 64);
    assert.equal(empty.supplies.breadToAdd, 8);
    const shortage = (m: string) => m.includes("需要补充普通面包");
    await f.until(
      () => f.owner.messages.some(shortage),
      "Private request for bread",
    );
    assert(!f.witness.messages.some(shortage));
    const answer = await say(
      f,
      f.witness,
      "你现在吃的够不够，还需要补点什么吗？",
      (m) => shortage(m) && m.includes("饱食度") && m.includes("口粮"),
    );
    assert(!answer.includes("#") && !answer.includes(f.owner.bot.username));
    assert.deepEqual((await state()).world.at, empty.world.at);
    assert.equal((await check()).used, 0);
    console.log(
      "Empty verified",
      JSON.stringify({
        adminOnly: true,
        respondedToInquiry: true,
        shortageStated: true,
        initialStock: 0,
        initialUsed: 0,
        remainedAtStart: true,
        model: verifiedCareModel(f.dir),
      }),
    );
    // Give the worker one eligible loaf. Replenish again after the first
    // receipt, when only three items remain in both its target and day cap.
    for (const [offered, held, left] of [
      [5, 1, 4],
      [12, 4, 9],
    ] as const) {
      f.command(
        "item replace block 0 69 2 container.1 with minecraft:bread " + offered,
      );
      const current = await wait(
        (s) =>
          s.survival.stock === held &&
          s.survival.rations.balance?.used === held &&
          !s.survival.rations.pending,
        "Observe partial pickup and the remaining daily allowance",
        125000,
      );
      assert.equal(current.survival.limited, held < 4);
      const balance = await check();
      assert.deepEqual(
        [balance.stock, balance.today, balance.used, balance.count],
        [left, held, held, 0],
      );
      assert.equal(await f.countChest("bread"), left + 2);
      assert.equal((await claims()).length, held === 1 ? 1 : 2);
    }
    const claimSizes = withDb(f.dir, (db) =>
      db
        .prepare(
          "SELECT json_extract(detail, '$.count') amount FROM events WHERE kind='survival.claim' ORDER BY id",
        )
        .all()
        .map((row) => row.amount),
    );
    assert.deepEqual(claimSizes, [1, 3]);
    console.log(
      "Stock verified",
      JSON.stringify({
        stockBefore: [5, 12],
        claimSizes,
        stockAfter: [4, 9],
        dayUsed: 4,
        remainingToday: 0,
      }),
    );
    return;
  }
  const request = (await f.restartAfterClaim()) as { id: string };
  const first = await wait(
    (s) =>
      s.survival.rations.last?.recovered === true &&
      s.world.inventory.bread === 5 &&
      s.world.edible?.bread === 4,
    "Restart must recover the original bread receipt",
  );
  assert.equal(first.survival.rations.last?.id, request.id);
  assert.equal(first.survival.rations.last?.stockAfter, 4);
  assert.equal(first.survival.rations.pending, undefined);
  assert.equal((await query("claim", request)).id, request.id);
  assert.equal(
    (await query("receipt", { ...chest, id: randomUUID() })).status,
    "review",
  );
  assert.equal(
    (
      await query("status", {
        ...chest,
        policy: { ...rationPolicy, daily: 24 },
      })
    ).status,
    "review",
  );
  assert.equal(
    (
      await query("status", {
        ...chest,
        at: { x: 1, y: 69, z: 2 },
        policy: rationPolicy,
      })
    ).status,
    "review",
  );
  assert.equal((await check()).stock, 4);
  assert.equal(
    await f.countChest("bread"),
    6,
    "Two named loaves stay outside the plain stock count",
  );
  assert.deepEqual(await claims(), [request.id]);
  const approach = withDb(f.dir, (db) =>
    db
      .prepare(
        "SELECT count(*) steps,max(json_extract(detail,'$.spent')) distance FROM events WHERE kind='survival.approach'",
      )
      .get(),
  )!;
  assert.equal(approach.steps, 40);
  assert.equal(approach.distance, 44);
  // Restore an open area for the separate near-work and threat tests.
  f.command("fill -17 64 -22 1 68 1 dirt");
  f.command("fill -17 69 -22 1 71 1 air");
  console.log(
    "Bread pickup, two named loaves, floor, identity, restart and replay passed",
  );
  f.command("difficulty normal");
  f.command("time set day");
  f.command("effect give lofii minecraft:hunger 45 250 true");
  await wait(
    (s) => s.world.food <= 16,
    "Real hunger did not reach the preventive threshold",
  );
  f.command("effect clear lofii minecraft:hunger");
  const fed = await wait(
    (s) =>
      !!s.survival.lastMeal && s.world.food > 16 && s.world.inventory.bread < 5,
    "Verified eating",
  );
  assert(fed.survival.lastMeal!.after > fed.survival.lastMeal!.before);
  assert.equal(fed.world.inventory.bread, (fed.world.edible?.bread ?? 0) + 1);
  assert.equal((await check()).count, 0);
  f.command("item replace block 0 69 2 container.1 with minecraft:bread 10");
  await delay(650);
  const balance = await check();
  assert.deepEqual(
    [balance.stock, balance.today, balance.used, balance.count],
    [10, 4, 4, 0],
  );
  assert.equal(
    (
      await query("claim", {
        ...request,
        id: randomUUID(),
        issuedAt: Date.now(),
      })
    ).status,
    "changed",
  );
  assert.equal(await f.countChest("bread"), 12);
  assert.deepEqual(await claims(), [request.id]);
  console.log(
    "Actual food loss and recovery, retained chest floor and daily cap passed",
  );

  const move = async (x: number) =>
    (await f.admin("goals", "POST", {
      text: "测试近程工作",
      intent: {
        kind: "single",
        skill: "moveTo",
        args: { at: { x, y: 69, z: 0 }, exact: true },
      },
    })) as { id: string };
  const far = await move(16),
    local = await move(-2);
  const limited = await wait(
    (s) => s.goals.some((g) => g.id === local.id && g.state === "succeeded"),
    "Local work with low reserves",
  );
  assert.equal(limited.goals.find((g) => g.id === far.id)?.state, "queued");
  assert.match(
    limited.work.waiting.find((v) => v.id === far.id)!.reason,
    /暂缓/,
  );
  await f.admin("goals/" + far.id + "/cancel", "POST");
  // The pilot may also have scheduled a house. Keep its materials and
  // planner out of the delivery probe until the two logs have an owner.
  const building = limited.goals.find(
    (g) => g.actor === "autonomy" && g.shelter,
  );
  if (
    building &&
    (building.state === "queued" ||
      building.state === "running" ||
      (building.state === "paused" && building.shelter?.waiting === "model"))
  ) {
    await f.admin("goals/" + building.id + "/pause", "POST");
    assert.equal(
      (await state()).goals.find((g) => g.id === building.id)?.state,
      "paused",
    );
  }
  f.command(
    "give lofii minecraft:bread " + (4 - (limited.world.edible?.bread ?? 0)),
  );
  f.command("give lofii minecraft:oak_log 2");
  f.command("tp lofii 0.5 69 -17.5");
  await wait(
    (s) =>
      s.world.inventory.oak_log === 2 &&
      s.world.inventory.bread === 5 &&
      s.world.edible?.bread === 4 &&
      s.world.at.z <= -17,
    "Ready to deliver",
  );
  f.owner.bot.chat("/lofii 请把你背包里已有的两根橡木原木送到共用箱。");
  const working = await wait(
    (s) => s.goals.some((g) => g.order && g.state === "running"),
    "An administrator delivery in progress",
    65000,
  );
  const order = working.goals.find((g) => g.order && g.state === "running")!;
  assert.equal(order.order!.count, 2);
  f.command(
    "execute at lofii run summon minecraft:husk ~8 ~ ~1 {NoAI:1b,Silent:1b,PersistenceRequired:1b}",
  );
  const evaded = await wait(
    (s) =>
      !!s.survival.episode?.moved &&
      s.goals.some((g) => g.id === order.id && g.state === "queued"),
    "Physical retreat",
  );
  assert(evaded.survival.episode!.moved <= 12);
  assert.equal(evaded.world.health, 20);
  assert.equal(evaded.world.inventory.oak_log, 2);
  assert.equal(await f.countChest("oak_log"), 2);
  await f.until(
    () => f.owner.messages.some((m) => m.includes("危险")),
    "Private interruption message",
  );
  assert(
    !f.witness.messages.some(
      (m) => m.includes("危险") || m.includes("#" + order.order!.number),
    ),
  );
  await delay(4800);
  assert.equal(
    (await state()).goals.find((g) => g.id === order.id)?.state,
    "queued",
    "Threat still near the original work",
  );
  f.command("kill @e[type=minecraft:husk]");
  const done = await wait(
    (s) => s.goals.some((g) => g.id === order.id && g.state === "succeeded"),
    "Original order must resume",
    60000,
  );
  const delivered = done.goals.find((g) => g.id === order.id)!;
  assert.equal(delivered.order!.receipt?.deposited, 2);
  assert.equal(done.goals.filter((g) => g.order).length, 1);
  assert.equal(await f.countChest("oak_log"), 4);
  assert.equal(done.world.inventory.oak_log ?? 0, 0);
  assert(done.survival.lastResume);
  const answer = await say(
    f,
    f.witness,
    "刚才为什么突然躲开？你现在还好吗，身上还剩多少口粮？",
    (m) => m.includes("口粮") && m.includes("饱食度"),
  );
  assert.match(answer, /敌对生物/);
  assert.match(answer, /已接着办原任务/);
  assert(
    !answer.includes(order.id) &&
      !answer.includes(f.owner.bot.username) &&
      !answer.includes("#"),
  );
  const questionModel = verifiedCareModel(f.dir);
  await f.restartGame();
  await f.login("lofii");
  assert.equal(
    (await check()).status,
    "unavailable",
    "An empty server cannot grant a claim",
  );
  await f.login(f.owner.bot.username);
  await delay(750);
  const restarted = await check();
  assert.deepEqual(
    [restarted.stock, restarted.today, restarted.used, restarted.count],
    [10, 4, 4, 0],
  );
  assert.equal((await query("claim", request)).id, request.id);
  // The test Agent is stopped. Fabric must reject inconsistent evidence
  // even if the chest and the latest marker are otherwise intact.
  const journal = join(f.dir, "mc-agent-orders", "rations.json");
  const original = await readFile(journal, "utf8");
  try {
    for (const change of [
      { status: "prepared" },
      { stockAfter: 3 },
      { used: 4.5 },
      { today: 0 },
      { proof: randomUUID() },
      { carried: -1 },
      { bread: 2, breadAfter: 6 },
    ]) {
      const altered = JSON.parse(original);
      Object.assign(altered.claims[request.id], change);
      await writeFile(journal, JSON.stringify(altered));
      assert.equal((await check()).status, "review");
      assert.equal((await query("claim", request)).status, "review");
    }
  } finally {
    await writeFile(journal, original);
  }
  assert.deepEqual(await check(), restarted);
  // Replace only the disposable fixture chest. Even at the same coordinates
  // a chest without the original proof cannot serve as a source or receipt.
  f.command("setblock 0 69 2 air");
  f.command("setblock 0 69 2 chest");
  f.command("item replace block 0 69 2 container.0 with bread 12");
  await delay(700);
  assert.equal((await check()).status, "review");
  assert.equal((await query("claim", request)).status, "review");
  assert.deepEqual(await claims(), [request.id]);
  const evidence = {
    supplyApproach: approach,
    outOfReachRejected: true,
    pairedRestart: true,
    emptyServerRejected: true,
    replacementRejected: true,
    inconsistentRecordsRejected: true,
    claimed: 4,
    plainLeft: 4,
    protectedNamed: 2,
    protectedInBag: 1,
    claims: (await claims()).length,
    recovered: true,
    dayUsed: balance.today,
    meal: fed.survival.lastMeal,
    nearbyAllowed: true,
    remoteHeld: true,
    retreat: done.survival.lastRetreat,
    delivered: delivered.order!.receipt!.deposited,
    orderContinuity: true,
    questionModel,
    modelReply: true,
    answer,
  };
  await writeFile(
    join(f.dir, "survival-evidence.json"),
    JSON.stringify(evidence, null, 2),
  );
  console.log(
    "Verified preventive retreat, private explanation and original delivery",
    JSON.stringify(evidence),
  );
}
