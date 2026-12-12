import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import pf from "mineflayer-pathfinder";
import { distance, same, type Goal } from "../packages/engine/contracts.ts";
import type { Presence } from "../packages/engine/runtime/session.ts";
import { say, withDb, type Fixture } from "./cooperation-test.ts";

const point = (x: number, z = 0) => ({ x, y: 69, z });
async function walk(player: Fixture["owner"], x: number, z: number) {
  const b = player.bot;
  if (!b.pathfinder) b.loadPlugin(pf.pathfinder);
  const movement = new pf.Movements(b);
  movement.canDig = movement.allow1by1towers = movement.allowParkour = false;
  movement.canOpenDoors = false;
  movement.scafoldingBlocks = [];
  b.pathfinder.setMovements(movement);
  b.pathfinder.thinkTimeout = 3000;
  const timeout = setTimeout(() => b.pathfinder.setGoal(null), 12000);
  try {
    await b.pathfinder.goto(new pf.goals.GoalBlock(x, 69, z));
  } finally {
    clearTimeout(timeout);
  }
}

export async function runGuide(f: Fixture) {
  let player = f.owner;
  const who = player.bot.username,
    owner = player.bot.player.uuid;
  const sample = async () => (await f.sendDelivery("presence", {})) as Presence;
  const current = async () =>
    (await sample()).players.find((p) => p.uuid === owner)!;
  const authority = (await f.sendDelivery("speaker", {
    owner,
    player: who,
  })) as { admin: boolean };
  assert.equal(authority.admin, false);
  await f.waitState(
    (s) => s.session.state === "ready" && s.session.count === 2,
    "both players and worker ready",
  );
  f.command("difficulty peaceful");
  f.command("time set noon");
  f.command("fill 1 69 -2 10 72 1 air");
  f.command("tp TestOther 2.5 69 3.5");
  f.command("tp lofii 0.5 69 0.5");
  f.command("tp " + who + " 8.5 69 0.5");
  await delay(1200);
  const first = await current();
  assert(same(first.at, point(8)));
  const landmark = await say(f, player, "请把我脚下的位置记作西坡。", (s) =>
    s.includes("给你记下了「西坡」"),
  );
  assert(landmark.includes("8, 69, 0"));
  const sessions = new Set([first.session]);
  const trips: Goal[] = [];
  const departure = async (text: string) => {
    player.bot.quit();
    await f.waitState(
      (s) => s.session.count === 1,
      "witness keeps the worker online",
    );
    player = await f.login(who);
    // Coordinates are reset only between outings. During an outing both
    // participants move through the game under their own walking controls.
    f.command("tp " + who + " 0.5 69 -0.5");
    f.command("tp lofii 0.5 69 0.5");
    await delay(1550);
    const start = await current();
    assert(!sessions.has(start.session));
    sessions.add(start.session);
    assert(same(start.at, point(0, -1)));
    assert(same((await sample()).workerAt!, point(0)));
    await say(f, player, text, (s) => s.includes("我来带你去「西坡」"));
    const isCurrent = (g: Goal) => g.guide?.session === start.session;
    const waiting = await f.waitState(
      (s) =>
        s.goals.some(
          (g) =>
            isCurrent(g) &&
            (g.guide?.waiting?.reason === "gap" || g.state === "cancelled"),
        ),
      "leader pauses for its own player",
      18000,
    );
    const g = waiting.goals.find(isCurrent)!;
    assert.equal(g.state, "running", g.reason);
    assert(g.steps >= 2 && g.steps <= 4);
    assert.equal(g.guide!.owner, owner);
    assert(distance(waiting.world.at, start.at) <= 4);
    await f.until(
      () => player.messages.some((m) => m.includes("等你，靠近后继续走")),
      "private regroup notice",
      6000,
    );
    await delay(1200);
    assert(same((await sample()).workerAt!, waiting.world.at));
    assert.equal(
      withDb(
        f.dir,
        (db) => db.prepare("SELECT count(*) AS n FROM guide_routes").get()?.n,
      ),
      trips.length ? 1 : 0,
    );
    return g;
  };
  for (const repeat of [false, true]) {
    const g = await departure(
      repeat
        ? "再领我去一趟西坡吧，你在前面走。"
        : "请在前面带路，带我去上次我指认的西坡。",
    );
    if (repeat) {
      assert(g.guide!.reused >= 2);
      f.command("fill 5 69 0 5 70 0 stone");
      await delay(500);
    }
    await walk(player, 3, -1);
    await f.waitState(
      (s) =>
        s.world.at.x >= 5 ||
        s.goals.some((j) => j.id === g.id && j.state === "cancelled"),
      "leader restarts after regroup",
    );
    await walk(player, 7, -1);
    const finished = await f.waitState(
      (s) =>
        s.goals.some(
          (j) => j.id === g.id && ["cancelled", "succeeded"].includes(j.state),
        ),
      "joint arrival",
      24000,
    );
    const done = finished.goals.find((j) => j.id === g.id)!;
    const trip = done.guide!;
    assert.equal(done.state, "succeeded", done.reason);
    assert(trip.arrival && same(trip.arrival.worker, point(8)));
    const live = await sample(),
      partner = live.players.find((p) => p.uuid === owner)!;
    assert(
      same(live.workerAt!, point(8)) && distance(partner.at, point(8)) <= 2.5,
    );
    assert.equal(partner.session, trip.session);
    assert(
      trip.trail.every((p, i) => !i || distance(p, trip.trail[i - 1]) === 1),
    );
    assert.equal(trip.walked, trip.trail.length - 1);
    assert.equal(trip.reroutes > 0, repeat);
    if (repeat) {
      assert(!trip.trail.some((p) => same(p, point(5))));
      assert(!trip.trail.some((p) => same(p, point(6, 1))));
      assert(trip.walked > 8);
    } else assert.equal(trip.walked, 8);
    await f.until(
      () => player.messages.some((s) => s.includes("我们都到了")),
      "private joint arrival notice",
    );
    const rows = withDb(f.dir, (db) =>
      db.prepare("SELECT kind,state FROM actions WHERE goal=?").all(g.id),
    );
    assert(
      rows.length === trip.walked &&
        rows.every((r) => r.kind === "guide.move" && r.state === "verified"),
    );
    const memory = withDb(f.dir, (db) =>
      db.prepare("SELECT owner,trail FROM guide_routes").all(),
    );
    assert.equal(memory.length, 1);
    assert.equal(memory[0].owner, owner);
    assert.deepEqual(JSON.parse(String(memory[0].trail)), trip.trail);
    trips.push(done);
  }
  const history = await say(
    f,
    player,
    "上次你领我去西坡的那趟带路，最后我们都到了吗？有没有绕路？",
    (s) => s.includes("上次去「西坡」") && s.includes("我们都到了"),
  );
  assert(
    history.includes("改道") &&
      history.includes(trips[1].guide!.walked + " 格"),
  );
  assert(
    !f.witness.messages.some((m) =>
      /西坡|我们都到了|等你，靠近后继续走/.test(m),
    ),
  );
  const third = await departure("我还想去西坡，麻烦你领我过去。");
  player.bot.quit();
  const stopped = await f.waitState(
    (s) =>
      s.session.count === 1 &&
      s.goals.some((j) => j.id === third.id && j.state === "cancelled"),
    "owner disconnect stops guidance despite online witness",
  );
  assert(!stopped.goals.find((j) => j.id === third.id)!.guide!.arrival);
  const after = (await sample()).workerAt!;
  await delay(1200);
  assert(same((await sample()).workerAt!, after));
  player = await f.login(who);
  await f.until(
    () =>
      player.messages.some(
        (s) => s.includes("去「西坡」") && s.includes("已结束"),
      ),
    "owner-only interruption report",
  );
  await delay(1500);
  assert(same((await sample()).workerAt!, after));
  assert.equal(
    player.messages.filter(
      (s) => s.includes("去「西坡」") && s.includes("已结束"),
    ).length,
    1,
  );
  assert(!f.witness.messages.some((m) => m.includes("西坡")));
  const last = await current();
  assert(!sessions.has(last.session));
  sessions.add(last.session);
  const stale = (await f.sendDelivery("notify", {
    owner,
    session: third.guide!.session,
    message: "过期的出发通知",
    deliveryKind: "guide",
    deliveryId: randomUUID(),
  })) as { status: string };
  assert.equal(stale.status, "offline");
  // PROJECT.md's "我们回家" should resolve the speaker's own home. The
  // bystander cannot resume or stop this trip, even next to the leader.
  f.command("fill 5 69 0 5 70 0 air");
  f.command("tp " + who + " 6.5 69 0.5");
  await delay(900);
  const home = await say(f, player, "请把我现在脚下的地方记作「家」。", (s) =>
    s.includes("给你记下了「家」"),
  );
  assert(home.includes("6, 69, 0"));
  f.command("tp " + who + " 0.5 69 -0.5");
  f.command("tp lofii 0.5 69 0.5");
  await delay(1300);
  await say(f, player, "我们回家。", (s) => s.includes("我来带你去「家」"));
  const paused = await f.waitState(
    (s) =>
      s.goals.some(
        (g) =>
          g.guide?.session === last.session &&
          g.guide.waiting?.reason === "gap",
      ),
    "homeward outing",
  );
  const homeId = paused.goals.find(
    (g) => g.guide?.session === last.session,
  )!.id;
  await say(f, player, "等我一下", (s) => s.includes("我在这里等你"));
  await say(f, f.witness, "停止带路", (s) => s.includes("没有正在给你带路"));
  await walk(player, 3, -1);
  await delay(1100);
  assert(same((await sample()).workerAt!, paused.world.at));
  await say(f, player, "继续带路", (s) => s.includes("继续带你去「家」"));
  await walk(player, 5, -1);
  const arrived = await f.waitState(
    (s) => s.goals.some((g) => g.id === homeId && g.state === "succeeded"),
    "both got home",
  );
  assert(same(arrived.world.at, point(6)));
  await f.until(
    () =>
      player.messages.some(
        (m) => m.includes("去「家」") && m.includes("我们都到了"),
      ),
    "private homecoming",
  );
  assert(
    !f.witness.messages.some(
      (m) => m.includes("「家」") || m.includes("我们都到了"),
    ),
  );
  assert(!player.messages.includes("过期的出发通知"));
  assert.equal(
    withDb(
      f.dir,
      (db) => db.prepare("SELECT count(*) AS n FROM road_edges").get()!.n,
    ),
    0,
    "home, private names and interrupted trips must not populate the public graph",
  );
  const earlier = await say(
    f,
    player,
    "上次你带我去西坡那一趟，结果怎么样？",
    (s) => s.includes("上次去「西坡」"),
  );
  assert(!earlier.includes("我们都到了") && !earlier.includes("「家」"));
  assert(!f.witness.messages.some((m) => m.includes("西坡")));
  f.command("tp lofii 2.5 69 2.5");
  f.command("tp " + who + " 1.5 69 1.5");
  await delay(1200);
  const before = await f.countChest("oak_log");
  await say(f, player, "请你带我去营地共用箱。", (s) =>
    s.includes("我来带你去「营地共用箱」"),
  );
  const atChest = await f.waitState(
    (s) =>
      s.goals.some(
        (g) =>
          g.guide?.place.key.startsWith("chest/") && g.state === "succeeded",
      ),
    "registered public approach",
  );
  const publicWalk = atChest.goals.find((g) =>
    g.guide?.place.key.startsWith("chest/"),
  )!;
  assert.deepEqual(publicWalk.guide!.trail, [point(2, 2), point(1, 2)]);
  assert.equal(publicWalk.guide!.spawnProtection, 16);
  await f.until(
    () =>
      player.messages.some(
        (m) => m.includes("营地共用箱") && m.includes("我们都到了"),
      ),
    "private chest arrival notice",
  );
  assert(
    !f.witness.messages.some(
      (m) => m.includes("营地共用箱") && m.includes("我们都到了"),
    ),
  );
  assert.equal(await f.countChest("oak_log"), before);
  assert.equal(
    withDb(
      f.dir,
      (db) => db.prepare("SELECT count(*) AS n FROM charges").get()?.n,
    ),
    0,
  );
  const decisions = withDb(f.dir, (db) =>
    db
      .prepare(
        "SELECT detail FROM events WHERE kind='dialogue.understood' ORDER BY id",
      )
      .all()
      .map((r) => JSON.parse(String(r.detail))),
  );
  const modelTurns = decisions.filter((d) => d.model !== "local");
  assert(
    modelTurns.length >= 9 &&
      modelTurns.every(
        (d) => d.model && !["dialogue-fixture", "controlled"].includes(d.model),
      ),
  );
  assert.equal(decisions.length - modelTurns.length, 3);
  const evidence = {
    model: modelTurns[0].model,
    decisions: modelTurns.length,
    localControls: 3,
    nonAdmin: true,
    authenticatedSessions: sessions.size,
    privateLandmark: point(8),
    publicWalk: {
      spawnProtection: 16,
      registeredLanding: point(1, 2),
      stockBeforeAndAfter: before,
      charges: 0,
      avoidedProtectedCell: point(6, 1),
    },
    homecoming: {
      id: homeId,
      arrival: arrived.goals.find((g) => g.id === homeId)!.guide!.arrival,
      ownerPauseAndResume: true,
      deniedBystanderStop: true,
      staleNoticeRejected: true,
    },
    trips: trips.map((g) => ({
      id: g.id,
      trail: g.guide!.trail,
      walked: g.guide!.walked,
      reused: g.guide!.reused,
      reroutes: g.guide!.reroutes,
      arrival: g.guide!.arrival,
      verifiedMoves: g.steps,
      heldForPlayer: true,
    })),
    history,
    earlier,
    interrupted: third.id,
    stoppedAt: after,
    witnessReceivedPrivateMessages: false,
    interruptionReports: 1,
    autoResumed: false,
  };
  await writeFile(
    join(f.dir, "guide-evidence.json"),
    JSON.stringify(evidence, null, 2),
  );
  console.log("Real guided walks verified", JSON.stringify(evidence));
}
