import assert from "node:assert/strict";
import { join } from "node:path";
import { readFile, writeFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import type { overview } from "../apps/server/api.ts";
import type { Restocking } from "../packages/engine/runtime/restock.ts";
import { fixturePatrol } from "./patrol-test.ts";

export const cooperationPolicy = {
  ...fixturePatrol,
  limits: { torch: 0, cobblestone: 0, berryBushes: 0 },
  routes: [
    {
      name: "箱前小路",
      repairs: ["light"],
      points: [
        { x: -1, y: 69, z: 1 },
        { x: -2, y: 69, z: 1 },
      ],
    },
    {
      name: "桥头",
      repairs: ["light"],
      points: [
        { x: 1, y: 69, z: 1 },
        { x: 2, y: 69, z: 1 },
      ],
    },
  ],
  assistance: { follow: true, gift: true, reserve: 4 },
};
type State = ReturnType<typeof overview>;
type Visitor = { bot: Bot; messages: string[] };
export type Fixture = {
  dir: string;
  owner: Visitor;
  witness: Visitor;
  command: (line: string) => unknown;
  admin: (path: string, method?: string, payload?: unknown) => Promise<unknown>;
  until: (test: () => boolean, label: string, ms?: number) => Promise<void>;
  waitState: (
    test: (s: State) => boolean,
    label: string,
    ms?: number,
  ) => Promise<State>;
  countChest: (item: string) => Promise<number>;
  sendDelivery: (path: string, body: unknown) => Promise<unknown>;
  login: (name: string) => Promise<Visitor>;
};
function count(bot: Bot, item: string) {
  return bot.inventory
    .items()
    .filter((i) => i.name === item)
    .reduce((n, i) => n + i.count, 0);
}
export function withDb<T>(dir: string, read: (db: DatabaseSync) => T) {
  const db = new DatabaseSync(join(dir, "agent.sqlite"), { readOnly: true });
  try {
    return read(db);
  } finally {
    db.close();
  }
}
export async function say(
  f: Fixture,
  v: Visitor,
  text: string,
  match: (s: string) => boolean,
) {
  const start = v.messages.length;
  v.bot.chat("/lofii " + text);
  try {
    await f.until(
      () => v.messages.slice(start).some(match),
      "private reply to " + text,
      65000,
    );
  } catch (error) {
    throw Error(
      "Reply to " + text + ": " + JSON.stringify(v.messages.slice(start)),
      { cause: error },
    );
  }
  return v.messages.slice(start).find(match)!;
}
const bridgePoint = { x: 1, y: 69, z: 1 };
export async function runCooperation(f: Fixture) {
  let player = f.owner;
  const who = player.bot.username;
  const witness = f.witness.bot.username;
  const hasOffer = (s: State, kind: string) =>
    s.invitations.some((o) => o.player === who && o.kind === kind);
  const authority = (await f.sendDelivery("speaker", {
    owner: player.bot.player.uuid,
    player: who,
  })) as { admin: boolean };
  assert.equal(authority.admin, false);
  await f.waitState(
    (s) => s.session.state === "ready" && s.session.count === 2,
    "two authenticated players",
  );
  f.command("tp lofii 0.5 69 0.5");
  await f.waitState(
    (s) => s.world.at.y === 69 && Math.abs(s.world.at.x) <= 1,
    "authenticated worker at the camp",
  );
  f.command("difficulty normal");
  f.command("gamerule minecraft:spawn_mobs false");
  f.command("time set noon");
  f.command("setblock 1 70 2 light[level=15]");
  f.command("fill 3 69 2 7 69 2 air");
  f.command("item replace block 0 69 2 container.0 with air");
  f.command("tp " + who + " 1.5 69 1.5");
  await delay(1800);
  f.command("tp " + who + " 11.5 69 1.5");
  await f.waitState(
    (s) => hasOffer(s, "follow"),
    "active private follow offer",
  );
  f.command("tp " + who + " 1.5 69 1.5");
  f.command("effect give " + who + " minecraft:hunger 30 255 true");
  f.command("give lofii bread 5");
  const offered = await f.waitState(
    (s) => hasOffer(s, "gift") && hasOffer(s, "follow"),
    "both private offers active",
  );
  const offers = offered.invitations.filter((o) => o.player === who);
  await f.until(
    () =>
      offers.every((o) => player.messages.some((line) => line.includes(o.id))),
    "both invitations delivered to the same player",
  );
  const before = count(player.bot, "bread");
  const clarify = await say(
    f,
    player,
    "好呀",
    (s) =>
      /口粮|食物|面包|吃(?:点|些)?东西/u.test(s) &&
      /随行|跟随|跟你|陪你走/u.test(s),
  );
  assert.equal(count(player.bot, "bread"), before);
  assert.equal(((await f.admin("state")) as State).world.inventory.bread, 5);
  assert(
    !((await f.admin("state")) as State).goals.some((g) =>
      offers.some((o) => o.id === g.id),
    ),
  );
  const offset = player.messages.length;
  player.bot.chat("/lofii 我指的是口粮，给我一份就可以。");
  const assisted = await f.waitState(
    (s) =>
      s.goals.some(
        (g) =>
          g.id === offers.find((o) => o.kind === "gift")!.id &&
          g.assistance?.received === 1,
      ),
    "one real gift",
    65000,
  );
  await f.until(
    () => count(player.bot, "bread") === before + 1,
    "recipient inventory",
  );
  assert(
    !assisted.goals.some(
      (g) => g.id === offers.find((o) => o.kind === "follow")!.id,
    ),
  );
  assert.equal(count(f.witness.bot, "bread"), 0);
  assert.equal(assisted.world.inventory.bread, 4);
  console.log("Cooperation: gift clarified, verified both inventories");
  f.command("tp " + who + " -0.5 69 1.5");
  await f.until(
    () => Math.floor(player.bot.entity.position.x) === -1,
    "player on the first route",
  );
  await player.bot.lookAt(new Vec3(1.5, 68.99, 1.5), true);
  await f.until(
    () =>
      player.bot.blockAtCursor(8)?.position.equals(new Vec3(1, 68, 1)) === true,
    "player aiming at bridge floor",
  );
  await delay(250);
  const ambiguous = await say(
    f,
    player,
    "这里到了晚上好像挺暗的。",
    (s) => s.includes("箱前小路") && s.includes("桥头"),
  );
  const selected = await say(
    f,
    player,
    "我是指桥头那一处。",
    (s) => s.includes("桥头") && !s.includes("箱前小路"),
  );
  await f.admin("restock", "POST", { threshold: 2, target: 3, limit: 8 });
  await f.waitState(
    (s) => s.restock.rule?.status === "active",
    "authorized restock",
  );
  const agreement = await say(
    f,
    player,
    "营地共用箱的橡木我来放两根，余下的咱们分头补。",
    (s) => s.includes("根") && /两分钟|2 分钟/.test(s),
  );
  f.command("give lofii oak_log 2");
  await f.waitState(
    (s) => s.restock.rule?.used === 1,
    "worker's own one-log share",
  );
  f.command("give " + who + " oak_log 1");
  await f.until(() => count(player.bot, "oak_log") === 1, "player cargo");
  const box = await player.bot.openContainer(
    player.bot.blockAt(new Vec3(0, 69, 2))!,
  );
  try {
    await box.deposit(
      player.bot.inventory.items().find((i) => i.name === "oak_log")!.type,
      null,
      1,
    );
  } finally {
    box.close();
  }
  assert.equal(await f.countChest("oak_log"), 2);
  const giftWords = player.messages
    .slice(offset)
    .filter((s) => /口粮|同意|递给/.test(s));
  player.bot.quit();
  await f.waitState((s) => s.session.count === 1, "witness stays online");
  await delay(54_000);
  assert.equal(
    await f.countChest("oak_log"),
    2,
    "handover must wait 60 seconds after logout",
  );
  await f.waitState(
    (s) => s.restock.rule?.used === 2 && !s.restock.batch,
    "deadline closes original round",
    42000,
  );
  assert.equal(await f.countChest("oak_log"), 3);
  const stockLedger = JSON.parse(
    await readFile(join(f.dir, "mc-agent-orders/restock/current.json"), "utf8"),
  );
  assert.deepEqual(
    Object.values(stockLedger.receipts).map(
      (r) => (r as { deposited: number }).deposited,
    ),
    [1, 1],
  );
  console.log(
    "Cooperation: one player deposit, two distinct one-log worker receipts",
  );
  f.command("fill 20 68 -2 70 68 2 stone");
  f.command("tp lofii 64.5 69 0.5");
  await f.waitState(
    (s) => s.world.at.x > 60,
    "worker outside observation radius",
  );
  player = await f.login(who);
  const history = await say(
    f,
    player,
    "上回咱俩一起补木头的事办得怎么样？你亲手放了多少，收工时箱里几根？",
    (s) => s.includes("交付") && s.includes("2") && s.includes("3"),
  );
  const pending = await say(
    f,
    player,
    "上次我指的那儿，现在还暗吗？",
    (s) => s.includes("桥头") && /顺路|经过|待测/.test(s),
  );
  assert(
    pending.includes("亲自指认"),
    "the remembered bridge must be attributed to the player's designation",
  );
  f.command("setblock 1 70 2 light[level=9]");
  await delay(1400);
  const away = (await f.admin("state")) as State;
  assert(
    away.world.at.x > 60 && !away.active,
    "question did not dispatch a special trip",
  );
  const mark = player.messages.length;
  const walk = (await f.admin("goals", "POST", {
    text: "前往 18 69 0",
    intent: {
      kind: "single",
      skill: "moveTo",
      args: { at: { x: 18, y: 69, z: 0 } },
    },
  })) as { id: string };
  await f.until(
    () =>
      player.messages
        .slice(mark)
        .some((s) => s.includes("桥头") && /方块光|亮度/.test(s)),
    "private fresh measurement",
    45000,
  );
  const measurement = player.messages
    .slice(mark)
    .find((s) => s.includes("桥头") && /方块光|亮度/.test(s))!;
  await f.waitState(
    (s) => s.goals.some((g) => g.id === walk.id && g.state === "succeeded"),
    "independent camp walk completed",
  );
  const light = (await f.sendDelivery("light", {
    world: "fixture",
    dimension: "overworld",
    at: bridgePoint,
  })) as { status: string; light: number };
  assert.equal(light.status, "observed");
  assert.equal(/方块光\s*(\d+)/u.exec(measurement)?.[1], String(light.light));
  for (const msg of [
    clarify,
    selected,
    agreement,
    history,
    pending,
    measurement,
  ])
    assert(!f.witness.messages.includes(msg));
  const decisions = withDb(f.dir, (db) =>
    db
      .prepare(
        "SELECT detail FROM events WHERE kind='dialogue.understood' ORDER BY id",
      )
      .all()
      .map((r) => JSON.parse(String(r.detail))),
  );
  assert(
    decisions.length >= 7 &&
      decisions.every((d) => d.model && d.model !== "dialogue-fixture"),
  );
  const evidence = {
    ...withDb(f.dir, (db) => {
      const inputs = db
        .prepare("SELECT input FROM dialogue_turns ORDER BY rowid")
        .all()
        .map((r) => JSON.parse(String(r.input)));
      const sessions = [...new Set(inputs.map((u) => u.session))];
      assert.equal(sessions.length, 2);
      assert(
        inputs.every((u) => u.owner === player.bot.player.uuid && !u.admin),
      );
      const scene = inputs.find((u) => u.text.includes("到了晚上"))?.scene;
      assert.deepEqual(scene?.at, { x: -1, y: 69, z: 1 });
      assert.deepEqual(scene?.hit, { x: 1, y: 68, z: 1 });
      const round = db
        .prepare(
          "SELECT id,at,pledged,agentShare,deadline,leftAt,closedAt,closingStock FROM restock_cooperations WHERE owner=?",
        )
        .get(player.bot.player.uuid);
      assert(
        round &&
          round.closingStock === 3 &&
          round.pledged === 2 &&
          round.agentShare === 1,
      );
      assert(Number(round.closedAt) >= Number(round.leftAt) + 60_000);
      return {
        sessions,
        scene,
        round,
        receiptIds: Object.keys(stockLedger.receipts),
      };
    }),
    privateReceipts: await verifyPrivateReplays(f, player, measurement),
    model: decisions[0].model,
    decisions: decisions.map((d) => d.kind),
    owner: who,
    witness,
    nonOp: true,
    offers: offers.map((o) => o.kind),
    giftDelta: 1,
    clarify,
    giftWords,
    ambiguous,
    selected,
    agreement,
    beforeHandover: 2,
    workerDeposits: [1, 1],
    closingStock: 3,
    history,
    pending,
    measurement,
    light: light.light,
    walk: walk.id,
  };
  await writeFile(
    join(f.dir, "cooperation-evidence.json"),
    JSON.stringify(evidence, null, 2),
  );
  console.log("Real cooperation verified", JSON.stringify(evidence));
}

export async function verifyPrivateReplays(
  f: Fixture,
  player: Visitor,
  measurement: string,
) {
  const receipt = withDb(f.dir, (db) =>
    db
      .prepare(
        "SELECT q.id,q.owner,q.reply measurement,t.reply firstReply FROM place_questions q JOIN dialogue_turns t ON t.id=q.id WHERE q.reply=?",
      )
      .get(measurement),
  );
  assert(receipt && receipt.owner === player.bot.player.uuid);
  const firstReply = String(receipt.firstReply);
  const before = player.messages.length,
    other = f.witness.messages.length;
  for (const [kind, message] of [
    ["place", measurement],
    ["turn", firstReply],
  ]) {
    const body = {
      owner: receipt.owner,
      deliveryId: receipt.id,
      deliveryKind: kind,
      message,
    };
    for (let attempt = 0; attempt < 2; attempt++) {
      const replay = (await f.sendDelivery("notify", body)) as {
        status: string;
      };
      assert.equal(replay.status, "sent");
    }
    const wrongOwner = (await f.sendDelivery("notify", {
      ...body,
      owner: f.witness.bot.player.uuid,
    })) as { status: string };
    assert.equal(wrongOwner.status, "review");
    const changed = (await f.sendDelivery("notify", {
      ...body,
      message: message + "（另一条）",
    })) as { status: string };
    assert.equal(changed.status, "review");
  }
  await delay(500);
  for (const messages of [
    player.messages.slice(before),
    f.witness.messages.slice(other),
  ]) {
    assert(
      !messages.some((s) => s.includes(measurement) || s.includes(firstReply)),
    );
  }
  return {
    requestId: receipt.id,
    types: ["turn", "place"],
    replaysPerType: 2,
    duplicateMessages: 0,
    conflictingOwner: "review",
    conflictingText: "review",
  };
}

type Upgrade = Fixture & {
  legacyRevision: 9 | 10 | 11 | 12;
  legacyVersion: string;
  holdReplies: (yes: boolean) => void;
  snapshot: () => Promise<void>;
  bootCopy: (previous: boolean) => Promise<string>;
};
export async function runCooperationUpgrade(f: Upgrade) {
  await f.waitState(
    () =>
      withDb(
        f.dir,
        (db) =>
          !!db
            .prepare(
              "SELECT 1 FROM events WHERE kind='connection.authentication' AND json_extract(detail,'$.state')='accepted'",
            )
            .get(),
      ),
    "old worker authenticated",
  );
  f.command("tp lofii 0.5 69 0.5");
  f.command("give lofii oak_log 4");
  await f.waitState(
    (s) => s.world.at.y === 69 && s.world.inventory.oak_log === 4,
    "old worker at the marked chest with four logs",
  );
  const text = "采集 2 根橡木原木";
  await say(f, f.owner, text, (s) => s.includes("已受理"));
  const s = await f.waitState(
    (s) => s.goals.some((g) => g.order?.receipt?.deposited === 2),
    "old signed receipt",
    65000,
  );
  const goal = s.goals.find((g) => g.order?.receipt?.deposited === 2)!;
  const query = "查单 " + goal.order!.number;
  const check = (line: string) =>
    line.includes("#" + goal.order!.number) && /交付|完成/.test(line);
  await say(f, f.owner, query, check);
  await f.admin("restock", "POST", { threshold: 5, target: 6, limit: 4 });
  await f.waitState(
    (s) => s.restock.rule?.used === 2 && !s.restock.batch,
    "old allowance partly spent",
    65000,
  );
  assert.equal(await f.countChest("oak_log"), 6);
  if (f.legacyRevision >= 10)
    await say(f, f.owner, "把脚下记作老营门", (s) =>
      s.includes("给你记下了「老营门」"),
    );
  if (f.legacyRevision >= 11) {
    f.command("tp " + f.owner.bot.username + " -2.5 69 1.5");
    await delay(1200);
    await say(f, f.owner, "请带我去老营门", (s) => s.includes("我来带你去"));
    await f.until(
      () => f.owner.messages.some((s) => s.includes("我们都到了")),
      "old worker leads a private trip",
      25000,
    );
    await delay(800);
  }
  f.holdReplies(true);
  f.owner.bot.chat("/lofii 放哪儿");
  const getPending = (db: DatabaseSync) =>
    db
      .prepare(
        "SELECT id,reply,delivered FROM dialogue_turns WHERE json_extract(input,'$.text')='放哪儿'",
      )
      .get();
  await f.until(
    () => !!withDb(f.dir, getPending)?.reply,
    "old unsent dialogue result",
  );
  const pending = withDb(f.dir, getPending)!;
  assert.equal(pending.delivered, 0);
  await f.snapshot();
  // The old Agent can leave committed state in its WAL when the fixture
  // stops its process. The paired backup copies the database after flushing it.
  const oldDb = new DatabaseSync(join(f.dir, "agent.sqlite"));
  try {
    assert.equal(
      oldDb.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get()?.busy,
      0,
    );
    assert.equal(
      oldDb.prepare("PRAGMA user_version").get()?.user_version,
      f.legacyRevision,
    );
    assert.equal(
      oldDb.prepare("PRAGMA integrity_check").get()?.integrity_check,
      "ok",
    );
  } finally {
    oldDb.close();
  }
  const oldFiles = [
    "mc-agent-orders/restock/current.json",
    "mc-agent-orders/receipts/" + goal.id + ".json",
  ];
  const baseline = await Promise.all(
    oldFiles.map((name) => readFile(join(f.dir, name), "utf8")),
  );
  const orderRows = (db: DatabaseSync) =>
    db
      .prepare("SELECT number,owner,plan FROM dialogue_orders ORDER BY number")
      .all();
  const orders = withDb(f.dir, orderRows);
  const goalRows = (db: DatabaseSync) =>
    db.prepare("SELECT id,json FROM goals ORDER BY id").all();
  const priorGoals = withDb(f.dir, goalRows);
  const placeRows = (db: DatabaseSync) =>
    db
      .prepare("SELECT * FROM player_places ORDER BY world,owner,place_key")
      .all();
  const previousPlaces = f.legacyRevision >= 10 ? withDb(f.dir, placeRows) : [];
  const routes = (db: DatabaseSync) =>
    db.prepare("SELECT * FROM guide_routes ORDER BY rowid").all();
  const privateRows = f.legacyRevision >= 11 ? withDb(f.dir, routes) : [];
  const spatial = (db: DatabaseSync) => ({
    edges: db.prepare("SELECT * FROM road_edges ORDER BY rowid").all(),
    landmarks: db
      .prepare("SELECT * FROM landmark_observations ORDER BY rowid")
      .all(),
  });
  const priorMap =
    f.legacyRevision >= 12
      ? withDb(f.dir, spatial)
      : { edges: [], landmarks: [] };
  if (f.legacyRevision >= 11) {
    assert.equal(privateRows.length, 1);
    assert.equal(privateRows[0].owner, goal.order!.owner);
    assert(JSON.parse(String(privateRows[0].trail)).length >= 2);
  }
  if (f.legacyRevision >= 10)
    assert(
      previousPlaces.some(
        (p) =>
          p.owner === goal.order!.owner &&
          JSON.parse(String(p.place)).alias === "老营门" &&
          p.pointed,
      ),
    );
  assert(orders.length === 1);
  for (const previous of [false, true]) {
    const dir = await f.bootCopy(previous);
    withDb(dir, (db) => {
      assert.equal(
        db.prepare("PRAGMA user_version").get()?.user_version,
        previous ? f.legacyRevision : 12,
      );
      assert.equal(
        db.prepare("PRAGMA integrity_check").get()?.integrity_check,
        "ok",
      );
      assert.deepEqual(orderRows(db), orders);
      assert.deepEqual(goalRows(db), priorGoals);
      assert.equal(getPending(db)?.id, pending.id);
      if (f.legacyRevision >= 10)
        assert.deepEqual(placeRows(db), previousPlaces);
      if (!previous || f.legacyRevision >= 11)
        assert.deepEqual(routes(db), privateRows);
      if (!previous || f.legacyRevision >= 12)
        assert.deepEqual(spatial(db), priorMap);
      if (!previous) {
        for (const table of [
          "restock_cooperations",
          ...(f.legacyRevision === 9 ? ["player_places"] : []),
          "place_choices",
          "place_questions",
        ])
          assert.equal(
            db.prepare("SELECT count(*) AS n FROM " + table).get()?.n,
            0,
            table,
          );
      }
    });
    const receipt = (await f.sendDelivery("receipt", {
      id: goal.id,
      owner: goal.order!.owner,
      item: "oak_log",
      count: 2,
      ...goal.order!.chest,
    })) as { deposited: number; time: number };
    assert.equal(receipt.deposited, 2);
    assert.equal(receipt.time, goal.order!.receipt!.time);
    const witness = await f.login(f.witness.bot.username);
    const owner = await f.login(f.owner.bot.username);
    await f.until(
      () => owner.messages.includes(String(pending.reply)),
      "owner gets preserved private response",
      35000,
    );
    await delay(1700);
    assert.equal(owner.messages.filter((s) => s === pending.reply).length, 1);
    assert(!witness.messages.includes(String(pending.reply)));
    await say(f, owner, query, check);
    f.command("tp " + witness.bot.username + " 0.5 69 1.5");
    await delay(700);
    const box = await witness.bot.openContainer(
      witness.bot.blockAt(new Vec3(0, 69, 2))!,
    );
    try {
      assert.equal(
        box
          .containerItems()
          .filter((i) => i.name === "oak_log")
          .reduce((n, i) => n + i.count, 0),
        6,
      );
    } finally {
      box.close();
    }
    const restock = (
      (await f.admin("restock")) as ReturnType<Restocking["view"]>
    ).rule!;
    assert.equal(restock.used, 2);
    assert.equal(restock.remaining, 2);
    assert.deepEqual(
      await Promise.all(
        oldFiles.map((name) => readFile(join(dir, name), "utf8")),
      ),
      baseline,
    );
    await f.snapshot();
  }
  const evidence = {
    schema: [f.legacyRevision, 12, 12, f.legacyRevision],
    preservedPlaces: previousPlaces.length,
    preservedPrivateRoutes: privateRows.length,
    initialPublicEdges: priorMap.edges.length,
    initialLandmarks: priorMap.landmarks.length,
    originalGoal: goal.id,
    number: goal.order!.number,
    pendingMessage: pending.id,
    originalReceipt: goal.order!.receipt,
    preservedGoals: priorGoals.length,
    preservedOrderReferences: orders.length,
    verifiedOriginalWorldLedgers: oldFiles,
    box: 6,
    restockUsed: 2,
    restockRemaining: 2,
  };
  await writeFile(
    join(f.dir, "upgrade-evidence.json"),
    JSON.stringify(evidence, null, 2),
  );
  console.log(
    "Verified paired " + f.legacyVersion + " upgrade, restart and rollback",
    JSON.stringify(evidence),
  );
}
