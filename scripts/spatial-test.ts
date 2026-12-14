import assert from "node:assert/strict";
import { join } from "node:path";
import { readFile, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { same, type Pos } from "../packages/engine/contracts.ts";
import { say, withDb, type Fixture } from "./cooperation-test.ts";

const cell = (x: number, z: number) => ({ x, y: 69, z });
const fork = cell(0, -3);
const supply = cell(0, -4);
const arm = (x: number) =>
  [-3, -2, -1, 0].map((z) => cell(x, z)).concat([cell(0, 0), cell(0, 1)]);

export async function runSpatial(
  f: Fixture & { restart: () => Promise<void>; missedProbe: boolean },
) {
  const player = f.owner,
    who = player.bot.username;
  const power = (await f.sendDelivery("speaker", {
    owner: player.bot.player.uuid,
    player: who,
  })) as { admin: boolean };
  assert.equal(power.admin, false);
  const ready = () =>
    f.waitState(
      (s) => s.session.state === "ready" && s.session.count === 2,
      "ready after login",
    );
  await ready();
  const db = <T>(read: Parameters<typeof withDb<T>>[1]) => withDb(f.dir, read);
  const moves = (goal: string) =>
    db((sql) =>
      sql
        .prepare(
          `SELECT detail FROM events WHERE goal=? AND kind='skill.ok'
    AND json_extract(detail,'$.id')='moveTo' ORDER BY id`,
        )
        .all(goal)
        .map((r) => JSON.parse(String(r.detail)).result as Pos),
    );
  const labels = [
    "learned",
    "restarted",
    "reused",
    "broken",
    "detoured",
    "repaired",
    "rewalked",
  ];
  const stages: Record<string, unknown> = {};
  async function snapshot(label: string) {
    const s = await f.waitState((s) => !!s.spatial, "public road summary");
    assert(s.spatial);
    stages[label] = s.spatial;
    console.log(
      "Spatial",
      label,
      s.spatial.total,
      s.spatial.recent,
      s.spatial.blocked,
      s.spatial.recheck,
      s.spatial.transferred,
    );
    return s.spatial;
  }
  // Two equal six-step arms converge on the only public landing. The normal
  // search enumerates east first. Only the western bridge is open initially.
  f.command("difficulty peaceful");
  f.command("time set noon");
  f.command("tp TestOther 0.5 69 3.5");
  f.command("tp " + who + " 2.5 69 3.5");
  f.command("tp lofii 0.5 69 -4.5");
  f.command("fill -2 69 -3 2 71 1 stone");
  for (const x of [-1, 1]) f.command("fill " + x + " 69 -3 " + x + " 70 0 air");
  f.command("fill 0 69 -3 0 70 -3 air");
  f.command("fill 0 69 0 0 70 1 air");
  f.command("fill 1 69 -2 1 70 -2 stone");
  f.command("setblock -1 68 -2 oak_planks");
  await delay(900);
  const registered = await say(
    f,
    player,
    "营地共用箱现在还在原来的位置吗？",
    (s) => s.includes("登记位置有箱子"),
  );
  await f.waitState(
    (s) =>
      s.spatial?.landmarks.some(
        (l) => l.key === "chest" && l.reading?.state === "present",
      ) ?? false,
    "registered chest verified",
  );
  assert.equal(
    db((sql) => sql.prepare("SELECT count(*) AS n FROM road_edges").get()!.n),
    0,
    "seeing a landmark is not a walk",
  );
  const guide = async () => {
    f.command("tp lofii 0.5 69 -2.5");
    f.command("tp " + who + " 1.5 69 0.5");
    const start = await f.waitState(
      (s) => same(s.world.at, fork),
      "leader at the registered fork",
    );
    const existing = new Set(start.goals.map((g) => g.id));
    await delay(1200);
    const mark = player.messages.length;
    await say(f, player, "请在前面领路，带我去营地共用箱。", (s) =>
      s.includes("我来带你去"),
    );
    const finished = await f.waitState(
      (s) =>
        s.goals.some(
          (g) =>
            !existing.has(g.id) &&
            g.guide &&
            ["cancelled", "succeeded", "failed"].includes(g.state),
        ),
      "guide arrives",
    );
    const g = finished.goals.find((g) => !existing.has(g.id) && !!g.guide)!;
    assert.equal(g.state, "succeeded", g.reason);
    assert(g.guide?.arrival);
    assert.deepEqual(moves(g.id), arm(-1));
    assert.deepEqual(g.guide.trail, [fork, ...arm(-1)]);
    await f.until(
      () => player.messages.slice(mark).some((s) => s.includes("我们都到了")),
      "joint arrival delivered",
    );
    return {
      trail: g.guide.trail,
      shared: g.guide.shared ?? 0,
      transferred: g.guide.transferred ?? 0,
      reroutes: g.guide.reroutes,
    };
  };
  const first = await guide();
  assert.equal((await snapshot("learned")).recent, 6);
  assert.equal(await f.countChest("oak_log"), 2);
  f.command("fill 1 69 -2 1 70 -2 air");
  await f.restart();
  await ready();
  const reboot = await snapshot("restarted");
  assert.equal(reboot.recent, 6);
  assert.equal(reboot.walks, 6);
  assert.equal(
    reboot.landmarks.find((l) => l.key === "chest")?.reading?.state,
    "present",
  );
  const limit = f.missedProbe ? 8 : 6;
  const deliver = async (armX: number, expectedUsed: number) => {
    f.command("tp " + who + " 2.5 69 3.5");
    f.command("tp lofii 0.5 69 -3.5");
    f.command("give lofii oak_log 2");
    const start = await f.waitState(
      (s) => same(s.world.at, supply) && s.world.inventory.oak_log === 2,
      "loaded at a different origin",
    );
    const existing = new Set(start.goals.map((g) => g.id));
    if (expectedUsed === 2)
      await f.admin("restock", "POST", { threshold: 3, target: 4, limit });
    else
      f.command(
        "item replace block 0 69 2 container.0 with minecraft:oak_log 2",
      );
    const finished = await f.waitState(
      (s) => s.restock.rule?.used === expectedUsed && !s.restock.batch,
      "two logs delivered",
      45000,
    );
    const g = finished.goals.find((g) => !existing.has(g.id) && !!g.restock)!;
    assert.equal(g.state, "succeeded", g.reason);
    const path = moves(g.id);
    assert.deepEqual(path, [fork, ...arm(armX)]);
    assert.equal(await f.countChest("oak_log"), 4);
    const route = db((sql) =>
      JSON.parse(
        String(
          sql
            .prepare(
              "SELECT detail FROM events WHERE goal=? AND kind='route.arrived'",
            )
            .get(g.id)?.detail,
        ),
      ),
    );
    assert.equal(route.cargo, true);
    assert.equal(route.walked, 7);
    return { path, route, stock: 4 };
  };
  const reuse = await deliver(-1, 2);
  assert.equal(reuse.route.transferred, 6);
  assert.equal((await snapshot("reused")).transferred, 6);
  f.command("setblock -1 68 -2 air");
  await f.waitState(
    (s) => s.spatial?.blocked === 2,
    "passive observation rejects the missing bridge deck",
    12000,
  );
  await snapshot("broken");
  const ask = async (needle: string) => {
    const n = db(
      (sql) =>
        sql
          .prepare(
            "SELECT count(*) AS n FROM events WHERE kind='skill.ok' AND json_extract(detail,'$.id')='moveTo'",
          )
          .get()!.n,
    );
    const reply = await say(
      f,
      player,
      "上次你带我走的那条路现在还能走吗？请只告诉我路况。",
      (s) => s.includes(needle),
    );
    assert.equal(
      db(
        (sql) =>
          sql
            .prepare(
              "SELECT count(*) AS n FROM events WHERE kind='skill.ok' AND json_extract(detail,'$.id')='moveTo'",
            )
            .get()!.n,
      ),
      n,
    );
    return reply;
  };
  const blocked = await ask("缺少可靠支撑");
  const alternative = await deliver(1, 4);
  assert.equal((await snapshot("detoured")).blocked, 2);
  f.command("setblock -1 68 -2 oak_planks");
  await f.waitState(
    (s) => s.spatial?.recheck === 2,
    "restored deck is not yet successful evidence",
    12000,
  );
  await snapshot("repaired");
  const repaired = await ask("还没重新走通");
  f.command("fill 1 69 -2 1 70 -2 stone");
  const last = await guide();
  assert.equal((await snapshot("rewalked")).recheck, 0);
  assert.equal(last.transferred, 4);
  const open = await ask("路面和净空");
  assert(
    !f.witness.messages.some((s) =>
      /我们都到了|上次去「|路面和净空|缺少可靠支撑/.test(s),
    ),
  );
  assert.deepEqual(Object.keys(stages), labels);
  if (f.missedProbe) {
    // Interrupt one real approach at the last step. The receipt proves a
    // deposit, not a completed walk. The next delivery starts elsewhere.
    f.command("tp " + who + " 2.5 69 3.5");
    f.command("tp lofii -0.5 69 -4.5");
    f.command("give lofii oak_log 2");
    const start = await f.waitState(
      (s) => same(s.world.at, cell(-1, -5)) && s.world.inventory.oak_log === 2,
      "loaded for interrupted delivery",
    );
    f.command("item replace block 0 69 2 container.0 with minecraft:oak_log 2");
    const paid = await f.waitState(
      (s) => s.restock.rule?.used === 6 && !s.restock.batch,
      "interrupted batch settled from within reach",
      45000,
    );
    const batch = paid.goals.find(
      (g) => g.restock && !start.goals.some((p) => p.id === g.id),
    )!;
    assert.equal(batch.state, "succeeded", batch.reason);
    assert.deepEqual(moves(batch.id), [cell(-1, -4), ...arm(-1).slice(0, -1)]);
    assert.equal(await f.countChest("oak_log"), 4);
    assert.equal(paid.spatial!.walks, start.spatial!.walks);
    db((sql) => {
      assert.equal(
        sql
          .prepare(
            `SELECT count(*) AS n FROM events WHERE goal=? AND kind='skill.fail'
        AND json_extract(detail,'$.reason')='fixture: interrupted last delivery step'`,
          )
          .get(batch.id)?.n,
        1,
      );
      assert.equal(
        sql
          .prepare(
            "SELECT count(*) AS n FROM events WHERE goal=? AND kind='route.arrived'",
          )
          .get(batch.id)?.n,
        0,
      );
      assert.equal(
        sql
          .prepare(
            `SELECT count(*) AS n FROM settings
        WHERE key LIKE '["exploration",%' AND json_extract(json,'$.trip') IS NOT NULL`,
          )
          .get()?.n,
        0,
      );
    });
    console.log(
      "Interrupted delivery settled once with no invented step or pending trip",
    );
  }
  // A successful native probe yields one movement. A missed probe can
  // still prove this exact direct path, checking one step at a time.
  f.command("tp " + who + " 2.5 69 3.5");
  f.command("tp lofii -0.5 69 -12.5");
  f.command("give lofii oak_log 2");
  const far = await f.waitState(
    (s) => same(s.world.at, cell(-1, -13)) && s.world.inventory.oak_log === 2,
    "long delivery staged",
  );
  f.command("item replace block 0 69 2 container.0 with minecraft:oak_log 2");
  const after = await f.waitState(
    (s) => s.restock.rule?.used === limit && !s.restock.batch,
    "long delivery completed",
    45000,
  );
  const job = after.goals.find(
    (g) => g.restock && !far.goals.some((p) => p.id === g.id),
  )!;
  assert.equal(job.state, "succeeded", job.reason);
  const path = moves(job.id),
    directMoves = path.length;
  const recorded = db((sql) =>
    sql
      .prepare("SELECT detail FROM events WHERE goal=? AND kind='route.direct'")
      .all(job.id),
  );
  if (f.missedProbe) assert.equal(recorded.length, 1);
  if (recorded.length) {
    assert.equal(recorded.length, 1);
    assert.deepEqual(JSON.parse(String(recorded[0].detail)), {
      walked: 15,
      steps: 15,
    });
    assert.deepEqual(path, [
      ...Array.from({ length: 13 }, (_, i) => cell(-1, i - 12)),
      cell(0, 0),
      cell(0, 1),
    ]);
  } else assert.equal(directMoves, 1);
  const learned = after.spatial!.walks - far.spatial!.walks;
  assert.equal(learned, 7);
  assert.equal(
    db(
      (sql) =>
        sql
          .prepare(
            "SELECT count(*) n FROM road_edges WHERE abs(x)+abs(z-2)>8 OR abs(u)+abs(w-2)>8",
          )
          .get()?.n,
    ),
    0,
  );
  const direct = {
    missedProbe: f.missedProbe,
    directMoves,
    verifiedSteps: learned,
    stock: await f.countChest("oak_log"),
  };
  assert.equal(direct.stock, 4);
  f.command("fill 0 69 -3 0 70 -3 stone");
  const changed = await f.waitState(
    (s) =>
      !!s.spatial?.landmarks.some(
        (l) =>
          l.key === "route/岔路口" &&
          l.reading?.state === "blocked" &&
          l.reading.prior === "clear",
      ),
    "registered fork observed as obstructed",
  );
  const forkReport = await say(
    f,
    player,
    "营地登记的「岔路口」这段通路现在通不通？",
    (s) => s.includes("不符合通行条件"),
  );
  assert(
    !f.witness.messages.some((s) => /登记位置有箱子|不符合通行条件/.test(s)),
  );
  f.command("fill 0 69 -3 0 70 -3 air");
  const restored = await f.waitState(
    (s) =>
      !!s.spatial?.landmarks.some(
        (l) =>
          l.key === "route/岔路口" &&
          l.reading?.state === "clear" &&
          l.reading.prior === "blocked",
      ),
    "registered fork observed as clear",
  );
  assert.equal(restored.spatial?.walks, changed.spatial?.walks);
  assert(same(changed.world.at, restored.world.at));
  const ledger = JSON.parse(
    await readFile(join(f.dir, "mc-agent-orders/restock/current.json"), "utf8"),
  );
  const receipts = Object.values(ledger.receipts).map(
    (r) => (r as { deposited: number }).deposited,
  );
  assert.deepEqual(receipts, f.missedProbe ? [2, 2, 2, 2] : [2, 2, 2]);
  assert.equal(await f.countChest("oak_log"), 4);
  const model = db((sql) =>
    sql
      .prepare(
        `SELECT json_extract(e.detail,'$.model') AS model,
    json_extract(e.detail,'$.kind') AS kind,t.delivered FROM dialogue_turns t JOIN events e
    ON e.kind='dialogue.understood' AND json_extract(e.detail,'$.id')=t.id ORDER BY t.rowid`,
      )
      .all(),
  );
  assert.equal(model.length, 7);
  assert(
    model.every(
      (r) => r.delivered === 1 && String(r.model).startsWith("deepseek"),
    ),
  );
  const result = {
    registered,
    first,
    reuse,
    blocked,
    alternative,
    repaired,
    last,
    open,
    direct,
    forkReport,
    receipts,
    model,
    stages,
  };
  await writeFile(
    join(f.dir, "spatial-evidence.json"),
    JSON.stringify(result, null, 2),
  );
  console.log(
    "Directional reuse, passive invalidation, detour and verified reopening confirmed",
  );
}
