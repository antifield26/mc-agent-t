import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import pf from "mineflayer-pathfinder";
import { Vec3 } from "vec3";
import { distance, same, type Pos } from "../packages/engine/contracts.ts";
import { routeCost } from "../packages/engine/cognition/guide-path.ts";
import type { Presence } from "../packages/engine/runtime/session.ts";
import { say, withDb, type Fixture } from "./cooperation-test.ts";

// Reconstruct only the turns, grades and walking surfaces of a field route
// in an empty fixture. No production world, identities or inventory required.
const litter = new Set([0, 3, 4, 7, 9, 12, 14, 17, 23, 39, 40]);
function trail() {
  const points: Pos[] = [{ x: -9, y: 67, z: -20 }];
  const turns = [
    [-12, -20],
    [-12, -19],
    [-13, -19],
    [-13, -18],
    [-14, -18],
    [-14, -9],
    [-13, -9],
    [-13, -8],
    [-1, -8],
    [-1, -4],
    [0, -4],
    [0, 1],
  ];
  for (const [toX, toZ] of turns) {
    const last = points.at(-1)!;
    assert(last.x === toX || last.z === toZ);
    while (points.at(-1)!.x !== toX || points.at(-1)!.z !== toZ) {
      const { x, y, z } = points.at(-1)!;
      const i = points.length;
      points.push({
        x: x + Math.sign(toX - x),
        y: y + (i === 11 ? -1 : [3, 37, 40].includes(i) ? 1 : 0),
        z: z + Math.sign(toZ - z),
      });
    }
  }
  assert.equal(points.length, 41);
  assert.deepEqual(points.at(-1), { x: 0, y: 69, z: 1 });
  assert.equal(routeCost(points), 44);
  return points;
}

export function prepareTerrain(command: Fixture["command"]) {
  const points = trail();
  command("fill -17 64 -22 1 71 1 air");
  command("fill -17 66 -22 1 66 1 bedrock");
  for (const [i, { x, y, z }] of points.entries()) {
    if (i === 3) {
      command(`setblock ${x} ${y - 4} ${z} stone`);
      command(`fill ${x} ${y - 3} ${z} ${x} ${y - 1} ${z} sand`);
    } else command(`setblock ${x} ${y - 1} ${z} grass_block`);
    if (litter.has(i)) command(`setblock ${x} ${y} ${z} leaf_litter`);
  }
  return points[0];
}

export async function runGuideTerrain(f: Fixture) {
  const points = trail(),
    player = f.owner,
    owner = player.bot.player.uuid;
  const sample = async () => (await f.sendDelivery("presence", {})) as Presence;
  const authority = (await f.sendDelivery("speaker", {
    owner,
    player: player.bot.username,
  })) as { admin: boolean };
  assert.equal(authority.admin, false);
  await f.waitState(
    (s) => s.session.state === "ready" && s.session.count === 2,
    "terrain test participants",
  );
  f.command("difficulty peaceful");
  f.command("time set noon");
  f.command("tp TestOther 1.5 69 3.5");
  f.command("tp TestOwner 2.5 69 4.5");
  f.command("tp lofii 3.5 69 4.5");
  prepareTerrain(f.command);
  await delay(700);
  const start = points[0];
  for (const actor of ["lofii", "TestOwner"])
    f.command(`tp ${actor} ${start.x + 0.5} ${start.y} ${start.z + 0.5}`);
  await delay(1300);
  const read = (p: Pos, dy = 0) =>
    player.bot.blockAt(new Vec3(p.x, p.y + dy, p.z))?.name;
  const surfaces = () =>
    points.map((p, i) => [
      read(p),
      read(p, -1),
      ...(i === 3 ? [-2, -3, -4].map((d) => read(p, d)) : []),
    ]);
  const initial = surfaces();
  for (const [i, col] of initial.entries()) {
    assert.deepEqual(
      col,
      [
        litter.has(i) ? "leaf_litter" : "air",
        ...(i === 3 ? ["sand", "sand", "sand", "stone"] : ["grass_block"]),
      ],
      "column " + i,
    );
  }
  assert.equal(await f.countChest("oak_log"), 2);
  const before = await sample();
  assert(same(before.workerAt!, start));
  assert(same(before.players.find((p) => p.uuid === owner)!.at, start));
  const b = player.bot;
  if (!b.pathfinder) b.loadPlugin(pf.pathfinder);
  const moves = new pf.Movements(b);
  moves.allowSprinting =
    moves.allowParkour =
    moves.canDig =
    moves.allow1by1towers =
    moves.canOpenDoors =
      false;
  moves.scafoldingBlocks = [];
  const neighbors = moves.getNeighbors.bind(moves);
  moves.getNeighbors = (node) =>
    neighbors(node).filter(
      (p) =>
        points.some((q) => same(p, q)) &&
        Math.abs(node.x - p.x) + Math.abs(node.z - p.z) === 1,
    );
  b.pathfinder.setMovements(moves);
  b.pathfinder.thinkTimeout = 3000;
  await say(f, player, "请你带我去营地共用箱。", (m) =>
    m.includes("我来带你去「营地共用箱」"),
  );
  let followed = 0;
  const deadline = Date.now() + 97000;
  while (Date.now() < deadline) {
    const current = await f.waitState(
      (s) => s.goals.some((g) => !!g.guide),
      "active guide",
    );
    const g = current.goals.find((g) => g.guide)!;
    if (g.state === "cancelled")
      throw Error(
        "Interrupted on step " +
          g.steps +
          " while following " +
          followed +
          ": " +
          g.reason,
      );
    if (g.state === "succeeded") break;
    if (g.guide!.waiting && followed < g.steps) {
      const target = points[g.steps - 1];
      const timeout = setTimeout(() => b.pathfinder.setGoal(null), 6500);
      try {
        await b.pathfinder.goto(
          new pf.goals.GoalBlock(target.x, target.y, target.z),
        );
      } finally {
        clearTimeout(timeout);
      }
      followed = g.steps;
    }
    await delay(120);
  }
  const state = await f.waitState(
    (s) => s.goals.some((g) => g.guide && g.state === "succeeded"),
    "walk with ground cover",
    2000,
  );
  const goal = state.goals.find((g) => g.guide)!;
  const t = goal.guide!;
  assert.deepEqual(t.trail, points);
  assert.equal(t.walked, 44);
  assert.equal(goal.steps, 40);
  assert(t.arrival);
  assert(distance(t.arrival.worker, t.arrival.player) <= 2.5);
  const end = await sample();
  assert(same(end.workerAt!, points.at(-1)!));
  assert(
    distance(end.players.find((p) => p.uuid === owner)!.at, {
      x: 0,
      y: 69,
      z: 2,
    }) <= 2.5,
  );
  await f.until(
    () => player.messages.some((m) => m.includes("我们都到了")),
    "joint arrival report",
  );
  assert(!f.witness.messages.some((m) => m.includes("我们都到了")));
  assert.deepEqual(surfaces(), initial);
  assert.equal(await f.countChest("oak_log"), 2);
  const { model, waits, deferred } = withDb(f.dir, (db) => {
    const rows = db
      .prepare("SELECT kind,state FROM actions WHERE goal=?")
      .all(goal.id);
    assert.equal(rows.length, 40);
    assert(
      rows.every((r) => r.state === "verified" && r.kind === "guide.move"),
    );
    assert.equal(db.prepare("SELECT count(*) AS n FROM charges").get()?.n, 0);
    assert.equal(
      db
        .prepare(
          "SELECT n FROM activity WHERE skill='moveTo' AND kind='skill.ok'",
        )
        .get()?.n,
      goal.steps,
    );
    assert.equal(
      db
        .prepare(
          "SELECT n FROM activity WHERE skill='moveTo' AND kind='skill.fail'",
        )
        .get(),
      undefined,
    );
    const deferred = Number(
      db
        .prepare("SELECT count(*) AS n FROM events WHERE kind='skill.deferred'")
        .get()?.n,
    );
    const stored = db
      .prepare("SELECT trail FROM guide_routes WHERE owner=?")
      .get(owner);
    assert.deepEqual(JSON.parse(String(stored?.trail)), points);
    // The start is not a registered public landmark. Keep the complete
    // private record but publish only the last five verified approaches
    // within eight cells (including elevation changes) of the chest.
    const shared = db
      .prepare(
        "SELECT x,y,z,u,v,w FROM road_edges WHERE source='guide' ORDER BY rowid",
      )
      .all();
    assert.equal(shared.length, 5);
    assert.deepEqual(
      shared.map((r) => [r.x, r.y, r.z, r.u, r.v, r.w]),
      points.slice(-5).map((p, i) => {
        const before = points.at(i - 6)!;
        return [before.x, before.y, before.z, p.x, p.y, p.z];
      }),
    );
    const turn = db
      .prepare(
        "SELECT detail FROM events WHERE kind='dialogue.understood' ORDER BY id DESC LIMIT 1",
      )
      .get();
    const waits = Number(
      db
        .prepare("SELECT count(*) AS n FROM events WHERE kind='guide.wait'")
        .get()?.n,
    );
    return { model: JSON.parse(String(turn?.detail)).model, waits, deferred };
  });
  assert(waits > 0);
  assert(model && !["dialogue-fixture", "controlled", "local"].includes(model));
  const result = {
    goal: goal.id,
    model,
    nonAdmin: true,
    verifiedMoves: goal.steps,
    failedMoves: 0,
    deferredBeforeDispatch: deferred,
    waits,
    walked: t.walked,
    elapsedMs: t.arrival.at - goal.created,
    arrival: t.arrival,
    litterCells: litter.size,
    sandDepth: 3,
    surfaceUnchanged: true,
    charges: 0,
    stockBeforeAndAfter: 2,
    verifiedSavedRoute: true,
    publicApproachSteps: 5,
    witnessReceivedReport: false,
  };
  await writeFile(
    join(f.dir, "terrain-evidence.json"),
    JSON.stringify(result, null, 2),
  );
  console.log("Real guided terrain verified", JSON.stringify(result));
}
