import { beijingDay } from "../../packages/engine/memory/action-ledger.ts";
import { randomUUID } from "node:crypto";
import { expect, test, vi } from "vitest";
import { EventEmitter } from "node:events";
import {
  careDraft,
  dialogueDecision,
} from "../../packages/engine/cognition/dialogue.ts";
import {
  assess,
  careLimits,
  escapeStep,
  exposed,
  nearbyWork,
  safer,
  threats,
} from "../../packages/engine/cognition/survival.ts";
import {
  GuideMap,
  guideCost,
} from "../../packages/engine/cognition/guide-path.ts";
import { config } from "../../packages/engine/config.ts";
import {
  type Goal,
  type Pos,
  type World,
  type MinecraftAdapter,
} from "../../packages/engine/contracts.ts";
import { MockAdapter } from "../../packages/engine/embodiment/mock.ts";
import { MineflayerAdapter } from "../../packages/engine/embodiment/mineflayer.ts";
import { Store } from "../../packages/engine/memory/store.ts";
import { Scheduler } from "../../packages/engine/runtime/scheduler.ts";
import { CareNotices } from "../../packages/engine/runtime/care-notices.ts";
import {
  matchesReceipt,
  Rations,
} from "../../packages/engine/runtime/rations.ts";
import {
  observedEffect,
  baseline,
} from "../../packages/engine/runtime/action-recovery.ts";
const p = (x: number, z = 0, y = 64) => ({ x, y, z });
const zone = {
  dimension: "overworld",
  min: p(-24, -24, 56),
  max: p(24, 24, 79),
};
const chest = { world: "simulation", dimension: zone.dimension, at: p(0, 2) };
const policy = { floor: 4, daily: 4, total: 12 };
const env = {
  SELF_CARE: "true",
  WORK_ZONE: JSON.stringify(zone),
  MC_WORLD: "simulation",
  SESSION_MODE: "dynamic",
  ORDER_BRIDGE_TOKEN: "x".repeat(36),
  ORDER_CHEST: JSON.stringify(chest),
  RATION_POLICY: JSON.stringify(policy),
};
const danger = (at: Pos) => [{ cause: "敌对生物" as const, at, reach: 9 }];
function walkTo(at: Pos): Goal {
  return {
    id: randomUUID(),
    intent: { kind: "single", skill: "moveTo", args: { at } },
    text: "行走",
    actor: "operator",
    priority: 50,
    state: "queued",
    reason: "",
    steps: 0,
    created: 1,
    updated: 1,
    elapsed: 0,
    confirmed: true,
  };
}
function setup(overrides: NodeJS.ProcessEnv = {}) {
  const cfg = config({
    SELF_CARE: "true",
    WORK_ZONE: JSON.stringify(zone),
    ...overrides,
  });
  const a = new MockAdapter(),
    db = new Store(":memory:"),
    s = new Scheduler(cfg, a, db);
  return {
    a,
    s,
    db,
    close: async () => {
      await s.close();
      db.close();
    },
  };
}
test.each(["meal", "injury", "threat"] as const)(
  "issued collection defers only a routine meal, not urgent danger: %s",
  async (change) => {
    const f = setup();
    const { a, s } = f;
    a.start();
    a.world.inventory = { bread: 5 };
    const at = p(1);
    a.set(at, "oak_log");
    const goal = walkTo(at);
    goal.intent = { kind: "obtain", item: "oak_log", count: 1 };
    goal.state = "running";
    s.goals.set(goal.id, goal);
    const controller = new AbortController();
    let blocked: string | undefined;
    vi.spyOn(a, "act").mockImplementation(
      async (_action, signal, _shelter, before) => {
        (await before!(signal))();
        a.set(at, "air");
        a.world.food = 16;
        if (change === "injury") a.world.health = 9;
        if (change === "threat") a.world.danger = true;
        blocked = s.survival.wait(goal, a.snapshot());
        if (blocked) controller.abort();
        signal.throwIfAborted();
        a.world.inventory.oak_log = 1;
      },
    );
    try {
      const run = s.skills.run(
        { id: "collectBlock", args: { at, block: "oak_log" } },
        controller.signal,
        true,
        goal.id,
      );
      if (change === "meal") {
        await run;
        expect(blocked).toBeUndefined();
        expect(s.survival.wait(goal, a.snapshot())).toMatch(/吃/);
        expect(f.db.ledger.pending(goal.id)).toEqual([]);
      } else {
        await expect(run).rejects.toThrow();
        expect(blocked).toBeTruthy();
        expect(f.db.ledger.pending(goal.id)).toHaveLength(1);
      }
    } finally {
      await f.close();
    }
  },
);

test("self-care is opt-in and a ration allowance needs both caps, a floor and a fixed authenticated destination", () => {
  expect(config({}).SELF_CARE).toBe(false);
  expect(config(env).rations).toEqual(policy);
  for (const bad of [
    { SELF_CARE: "false" },
    { SESSION_MODE: "always" },
    { ORDER_CHEST: "" },
    { ORDER_BRIDGE_TOKEN: "" },
    ...[
      { floor: 0 },
      { total: 1 },
      { daily: 0 },
      { item: "apple" },
      { daily: 2.5 },
    ].map((x) => ({ RATION_POLICY: JSON.stringify({ ...policy, ...x }) })),
  ])
    expect(() => config({ ...env, ...bad })).toThrow();
  expect(() => config({ SELF_CARE: "true", ADAPTER: "minecraft" })).toThrow();
});
test("protected food stacks stay visible without authorizing a long trip or an automatic meal", async () => {
  const f = setup();
  try {
    const { a, s } = f;
    Object.assign(a.world, {
      online: true,
      inventory: { bread: 8 },
      edible: {},
      food: 14,
    });
    expect(s.survival.view().stock).toBe(0);
    expect(await s.survival.advance(a.snapshot())).toBe(false);
    expect(s.survival.wait(walkTo(p(15)), a.snapshot())).toContain("暂缓");
    await expect(
      s.skills.run(
        { id: "eatFood", args: {} },
        new AbortController().signal,
        true,
      ),
    ).rejects.toThrow("Cannot eat");
  } finally {
    await f.close();
  }
});
test("only low-risk local work proceeds and even local walks use observed single-cell steps", async () => {
  const f = setup();
  try {
    const { a, s } = f;
    for (let z = -4; z <= 4; z++) {
      a.set(p(1, z), "stone");
      a.set(p(1, z, 65), "stone");
    }
    const act = vi.spyOn(a, "act");
    s.start();
    const detour = await s.submit("绕路", { intent: walkTo(p(2)).intent });
    const safe = await s.submit("短程", { intent: walkTo(p(-3)).intent });
    await vi.waitFor(() => expect(safe.state).toBe("succeeded"));
    expect(a.messages).toEqual([]);
    expect(detour.state).toBe("queued");
    expect(
      s.workView().waiting.find((g) => g.id === detour.id)?.reason,
    ).toContain("短程");
    expect(act.mock.calls.map(([a]) => a)).toEqual(
      [-1, -2, -3].map((x) => ({
        id: "moveTo",
        args: { at: p(x), exact: true, adjacentOnly: true },
      })),
    );
  } finally {
    await f.close();
  }
});
test("a newly blocked second step cannot be replaced by automatic pathfinding", async () => {
  const f = setup();
  try {
    const { s, a } = f;
    const act = a.act.bind(a);
    a.act = async (...args) => {
      await act(...args);
      if (a.world.at.x === 1) {
        a.set(p(2), "stone");
        a.set(p(2, 0, 65), "stone");
      }
    };
    s.start();
    const g = await s.submit("行走", { intent: walkTo(p(2)).intent });
    await vi.waitFor(() => expect(a.world.at.x).toBe(1));
    expect(g.state).not.toBe("succeeded");
    expect(a.world.at).toEqual(p(1));
  } finally {
    await f.close();
  }
});
test("an empty pack does not prevent authorized nearby foraging and eating while a long job waits", async () => {
  const f = setup({
    PATROL_POLICY: JSON.stringify({
      id: "test-self-care",
      world: "simulation",
      zone,
      supplyZone: zone,
      limits: { torch: 0, cobblestone: 0, berryBushes: 1 },
      routes: [],
    }),
  });
  try {
    const { a, s, db } = f;
    a.set(p(3), "sweet_berry_bush");
    a.world.food = 6;
    s.start();
    const long = await s.submit("远行", {
      intent: walkTo(p(19)).intent,
      priority: 100,
    });
    s.patrol.tick();
    await vi.waitFor(() => expect(s.survival.view().lastMeal?.before).toBe(6), {
      timeout: 5200,
    });
    expect(a.world.food).toBeGreaterThan(6);
    expect(a.world.at).toEqual(p(2));
    expect(
      db
        .goals()
        .filter(
          (g) => g.maintenance?.kind === "food" && g.state === "succeeded",
        ),
    ).toHaveLength(1);
    expect(long.state).toBe("queued");
    expect(a.messages).toEqual([]);
  } finally {
    await f.close();
  }
}, 8000);
test("administrator and owner notices use authenticated sessions, deduplicate, and omit private order details for others", async () => {
  const f = setup({ ORDER_BRIDGE_TOKEN: "x".repeat(36) });
  const messages: Array<{
    owner: string;
    message: string;
    adminOnly: boolean;
    deliveryId: string;
    session: string;
  }> = [];
  const stub = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async (_, init) => {
      messages.push(JSON.parse(String(init?.body)));
      return Response.json({ status: "sent" });
    });
  const n = new CareNotices(f.s);
  try {
    const [owner, admin, bystander] = [false, true, false].map((admin, i) => ({
      name: "Player" + i,
      uuid: randomUUID(),
      session: randomUUID(),
      admin,
      at: p(0),
      dimension: "overworld",
      hungry: false,
    }));
    vi.spyOn(f.s.session, "players").mockReturnValue([owner, admin, bystander]);
    const g = walkTo(p(1));
    g.order = {
      owner: owner.uuid,
      number: 17,
      item: "oak_log",
      count: 1,
      chest,
      attempted: false,
      progress: 0,
      reserved: true,
    };
    f.s.goals.set(g.id, g);
    n.report("危险，等待复查", [g]);
    await vi.waitFor(() => expect(messages).toHaveLength(2));
    n.report("危险，等待复查", [g]);
    await n.close();
    expect(messages).toHaveLength(2);
    expect(messages[0]).toMatchObject({
      owner: owner.uuid,
      adminOnly: false,
      session: owner.session,
    });
    expect(messages[0].message).toContain("#17");
    expect(messages[1]).toMatchObject({
      owner: admin.uuid,
      adminOnly: true,
      session: admin.session,
    });
    expect(messages[1].message).not.toContain("#17");
    expect(messages[0].deliveryId).not.toBe(messages[1].deliveryId);
  } finally {
    stub.mockRestore();
    await n.close();
    await f.close();
  }
});
test("the same admin notice retains its delivery ID across an unknown HTTP outcome and restart", async () => {
  const f = setup({ ORDER_BRIDGE_TOKEN: "x".repeat(36) });
  const deliveries: string[] = [];
  const stub = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async (_, init) => {
      deliveries.push(JSON.parse(String(init?.body)).deliveryId);
      if (deliveries.length === 1) throw Error("reply lost");
      return Response.json({ status: "sent" });
    });
  try {
    vi.spyOn(f.s.session, "players").mockReturnValue([
      {
        name: "Admin",
        uuid: randomUUID(),
        session: randomUUID(),
        admin: true,
        at: p(0),
        dimension: "overworld",
        hungry: false,
      },
    ]);
    const a = new CareNotices(f.s);
    a.report("缺粮", []);
    await a.close();
    const b = new CareNotices(f.s);
    b.tick();
    await b.close();
    expect(deliveries).toHaveLength(2);
    expect(deliveries[1]).toBe(deliveries[0]);
  } finally {
    stub.mockRestore();
    await f.close();
  }
});
test("recognizes an early threat separately from food, injury and players named like mobs", () => {
  const a = new MockAdapter();
  const w = a.snapshot();
  w.entities = [{ kind: "player", at: p(1), name: "zombie" }];
  expect(assess(w, 4)).toMatchObject({
    stock: 0,
    short: true,
    needsFood: false,
    limited: true,
    threat: undefined,
  });
  w.hostiles = [p(9)];
  expect(assess(w, 4).threat?.cause).toBe("敌对生物");
  w.hostiles = [];
  w.health = 5;
  w.danger = true;
  w.food = 18;
  expect(assess(w, 4)).toMatchObject({
    hurt: true,
    needsFood: true,
    threat: undefined,
  });
  w.hazards = [p(1)];
  expect(threats(w)[0].cause).toBe("火源或熔岩");
  w.food = 20;
  w.inventory = { bread: 2, cooked_beef: 1, carrot: 1, rotten_flesh: 64 };
  expect(assess(w, 4)).toMatchObject({
    short: false,
    stock: 4,
    needsFood: false,
  });
});
test("model replies must cover current facts without duplicates, stale claims, orders or private positions", async () => {
  const f = setup();
  try {
    const { s, a } = f;
    Object.assign(a.world, { online: true, inventory: { apple: 4 } });
    const first = s.survival.facts().required;
    const model = {
      kind: "self_care",
      lead: "rations",
      vitals: "hunger_first",
      rations: "count",
      retreat: "action_first",
      includeMeal: false,
    } as const;
    const ordered = careDraft(s.survival.facts(), model);
    expect(s.survival.answer(ordered)).toEqual({
      fromModel: true,
      message: first[1][1] + first[0][1] + first[2][0],
    });
    expect(
      dialogueDecision.safeParse({
        decision: { ...model, lead: "private position" },
      }).success,
    ).toBe(false);
    expect(
      dialogueDecision.safeParse({ decision: { ...model, message: "secret" } })
        .success,
    ).toBe(false);
    const draft = first.map((group) => group.at(-1)!).reverse();
    expect(s.survival.answer(draft)).toEqual({
      fromModel: true,
      message: draft.join(""),
    });
    for (const proposed of [
      draft.slice(1),
      [draft[0], ...draft.slice(0, -1)],
      [...draft, "#99 (1,2,3)"],
      [...draft.slice(1), "已经领了 4 份。"],
    ]) {
      const reply = s.survival.answer(proposed);
      expect(reply.fromModel).toBe(false);
      expect(reply.message).not.toMatch(/#99|1,2,3|已经领/);
    }
    a.world.inventory.apple = 1;
    a.world.hostiles = [p(2)];
    s.survival.sense(a.snapshot());
    const changed = s.survival.answer(draft);
    expect(changed.fromModel).toBe(false);
    expect(changed.message).toContain("1/4");
    expect(changed.message).toContain("敌对生物");
    expect(changed.message).not.toContain("可以正常工作");
    const riskReply = s.survival.answer(
      careDraft(s.survival.facts(), { ...model, lead: "retreat" }),
    );
    expect(riskReply.fromModel).toBe(true);
    expect(riskReply.message).toMatch(/^我先停下观察，是因为遇到了敌对生物/);
    a.world.online = false;
    expect(s.survival.answer(draft).message).not.toContain("/20");
  } finally {
    await f.close();
  }
});
test("improves threat margin, prefers a verified familiar exit and rejects an unsafe shortcut", () => {
  const a = new MockAdapter(),
    risk = danger(p(0, -9));
  const map = () => new GuideMap(a, zone, [], []);
  const hint = (_: Pos, to: Pos) => to.x === -1;
  expect(escapeStep(map(), p(0), risk, 1, hint)).toMatchObject({
    known: true,
    first: p(-1),
  });
  a.set(p(-1, 0, 65), "stone");
  const safe = escapeStep(map(), p(0), risk, 1, hint)!;
  expect(safe.known).toBe(false);
  expect(exposed(safe.first, risk)).toBeUndefined();
  expect(safer(p(0), p(1), [...risk, ...danger(p(10))])).toBe(false);
  expect(escapeStep(map(), p(0), risk, 0)).toBeUndefined();
});
test("a still walkable familiar escape is preferred, but only when it can get clear in time", () => {
  const a = new MockAdapter(),
    risk = danger(p(0, -8));
  const map = new GuideMap(a, zone, [], []);
  const hint = (_: Pos, to: Pos) => to.x === -1;
  expect(escapeStep(map, p(0), risk, 2, hint)).toMatchObject({
    known: true,
    first: p(-1),
  });
  const clear = danger(p(0, -7));
  expect(escapeStep(map, p(0), clear, 2, hint)).toMatchObject({
    known: false,
    first: p(0, 1),
  });
  expect(escapeStep(map, p(0), clear, 3, hint)).toMatchObject({
    known: true,
    first: p(-1),
  });
});
test("no leap over an unknown cell, private parcel, ceiling or missing floor", () => {
  const a = new MockAdapter();
  const at = a.blockAt.bind(a);
  const adapter: MinecraftAdapter = a;
  adapter.blockAt = (q) => (q.x === -1 ? null : at(q));
  a.set(p(0, 1, 65), "stone");
  a.set(p(0, -1, 63), "air");
  a.set(p(0, -1, 62), "lava");
  const m = new GuideMap(
    a,
    zone,
    [{ dimension: "overworld", min: p(1), max: p(1) }],
    [],
  );
  expect(escapeStep(m, p(0), danger(p(-3)), 12)).toBeUndefined();
});
test("burning origin permits a level escape only, without allowing entry into fire", () => {
  const a = new MockAdapter();
  a.set(p(0), "fire");
  const map = new GuideMap(a, zone, [], []);
  expect(map.step(p(0), p(1))).toBe(false);
  expect(map.exit(p(0), p(1))).toBe(true);
  expect(map.exit(p(1), p(0))).toBe(false);
  expect(map.exit(p(0), p(1, 0, 65))).toBe(false);
  expect(map.exit(p(0), p(2))).toBe(false);
});
test("a full stomach cannot hide missing provisions or permit creeping across the zone", () => {
  const a = new MockAdapter(),
    w = a.snapshot();
  const goal = walkTo(p(8));
  expect(nearbyWork(goal, w, p(0))).toBe(true);
  expect(nearbyWork(goal, w, p(-1))).toBe(false);
  expect(nearbyWork({ ...goal, guide: {} } as Goal, w, p(0))).toBe(false);
  expect(
    nearbyWork(
      { ...goal, intent: { kind: "obtain", item: "oak_log", count: 1 } },
      w,
      p(0),
    ),
  ).toBe(false);
});
// A wounded player regenerating health can lose food while chewing.
// Replay the ordering recorded on Fabric: 19 -> 17, finish, 19, slot debit.
function mealDuringHealing(world: World, mode: string) {
  const client = new EventEmitter();
  const berries = {
    name: "sweet_berries",
    count: 4,
    components: [],
    removedComponents: [],
  };
  const named = { ...berries, count: 2, components: [{}] };
  Object.assign(world, {
    online: true,
    food: 19,
    health: 9,
    inventory: { sweet_berries: 6 },
    edible: { sweet_berries: 4 },
  });
  const bot = Object.assign(new EventEmitter(), {
    _client: client,
    entity: { id: 7 },
    inventory: { items: () => [berries, named] },
    heldItem: berries,
    food: 19,
    meals: 0,
    async consume() {
      bot.meals++;
      bot.food = mode === "spent after" ? 19 : 17;
      bot.emit("health");
      if (mode === "early rise") {
        bot.food = 19;
        bot.emit("health");
      }
      if (mode !== "missing")
        client.emit("entity_status", {
          entityId: mode === "other player" ? 8 : 7,
          entityStatus: mode === "wrong status" ? 2 : 9,
        });
      bot.food = mode === "no recovery" ? 17 : mode === "spent after" ? 20 : 19;
      bot.emit("health");
      if (mode === "named") named.count--;
      else if (mode !== "no debit")
        berries.count -= mode === "two debits" ? 2 : 1;
      world.inventory.sweet_berries = berries.count + named.count;
      world.edible!.sweet_berries = berries.count;
      if (mode === "spent after") {
        bot.food = 19;
        bot.emit("health");
      }
      world.food = bot.food;
    },
  });
  const adapter = new MineflayerAdapter(config({}));
  Object.assign(adapter, { bot, live: true });
  return { adapter, client, bot };
}
test.each(["spent during", "spent after"])(
  "a meal settles one action despite hunger %s chewing",
  async (mode) => {
    const f = setup();
    try {
      const { adapter, client, bot } = mealDuringHealing(f.a.world, mode);
      const actor: MinecraftAdapter = f.a;
      actor.act = adapter.act.bind(adapter);
      const action = { id: "eatFood", args: {} } as const;
      const prior = baseline(actor, action, actor.snapshot());
      await expect(
        f.s.skills.run(action, AbortSignal.timeout(4000), true, "meal"),
      ).resolves.toBe(19);
      expect(bot.meals).toBe(1);
      expect(bot.listenerCount("health")).toBe(0);
      expect(client.listenerCount("entity_status")).toBe(0);
      expect(f.db.ledger.pending()).toEqual([]);
      expect(
        f.db.db.prepare("SELECT state FROM actions WHERE goal='meal'").all(),
      ).toEqual([{ state: "verified" }]);
      // A later restart cannot manufacture the transient completion signal.
      expect(observedEffect(actor, prior)).toBe(false);
    } finally {
      await f.close();
    }
  },
);
test.concurrent.each([
  "other player",
  "wrong status",
  "missing",
  "no recovery",
  "early rise",
  "named",
  "no debit",
  "two debits",
])(
  "hunger recovery still needs a local completion and one plain food debit: %s",
  async (mode) => {
    const { adapter, client, bot } = mealDuringHealing(
      new MockAdapter().world,
      mode,
    );
    await expect(
      adapter.act({ id: "eatFood", args: {} }, AbortSignal.timeout(4000)),
    ).rejects.toThrow("Server state did not confirm eatFood");
    expect(bot.meals).toBe(1);
    expect(bot.listenerCount("health")).toBe(0);
    expect(client.listenerCount("entity_status")).toBe(0);
  },
);
test("a missing named item cannot reconcile an interrupted plain meal", () => {
  const a = new MockAdapter();
  Object.assign(a.world, {
    online: true,
    food: 17,
    inventory: { bread: 3 },
    edible: { bread: 2 },
  });
  const before = baseline(a, { id: "eatFood", args: {} }, a.snapshot());
  a.world.food = 20;
  a.world.inventory.bread--;
  expect(observedEffect(a, before)).toBe(false);
  a.world.edible = { bread: 1 };
  expect(observedEffect(a, before)).toBe(true);
});
test("unrelated inventory loss cannot confirm eating", async () => {
  const f = setup();
  try {
    const { a, s } = f;
    a.world.food = 15;
    a.world.inventory = { bread: 1, stone: 1 };
    a.world.online = true;
    const evidence = baseline(a, { id: "eatFood", args: {} }, a.snapshot());
    a.act = async () => {
      a.world.food += 3;
      a.world.inventory.stone--;
    };
    await expect(
      s.skills.run(
        { id: "eatFood", args: {} },
        new AbortController().signal,
        true,
      ),
    ).rejects.toThrow("Postcondition");
    expect(observedEffect(a, evidence)).toBe(false);
    a.world.inventory.bread--;
    expect(observedEffect(a, evidence)).toBe(true);
  } finally {
    await f.close();
  }
});

function quote() {
  const q = {
    status: "observed" as const,
    stock: 10,
    carried: 1,
    bread: 0,
    count: 3,
    today: 0,
    used: 2,
    day: beijingDay(Date.now()),
  };
  const claim = { id: randomUUID(), quote: q, policy, chest };
  const receipt = {
    ...q,
    status: "claimed",
    id: claim.id,
    stockAfter: 7,
    breadAfter: 3,
    proof: randomUUID(),
    time: Date.now(),
    today: 3,
    used: 5,
  };
  return { q, claim, receipt };
}
test("a receipt binds both sides of the transfer, quote, identity, day and caps", () => {
  const { claim, receipt } = quote();
  expect(matchesReceipt(claim, receipt)).toEqual(receipt);
  for (const invalid of [
    { id: randomUUID() },
    { time: 0 },
    { proof: null },
    { count: 0 },
    { count: 4 },
    { status: "prepared" },
    { stockAfter: 8 },
    { breadAfter: 4 },
    { day: beijingDay(Date.now() + 86400000) },
    { today: 4 },
    { used: 3 },
    { carried: 2 },
  ])
    expect(matchesReceipt(claim, { ...receipt, ...invalid })).toBeUndefined();
  for (const change of [{ daily: 2 }, { total: 4 }, { floor: 8 }])
    expect(
      matchesReceipt({ ...claim, policy: { ...policy, ...change } }, receipt),
    ).toBeUndefined();
});
test("an interrupted claim is read-only through two restarts, an ambiguous reply and policy replenishment", async () => {
  const cfg = config(env),
    db = new Store(":memory:"),
    a = new MockAdapter();
  const { q, receipt } = quote(),
    requests: string[] = [];
  const signal = new AbortController().signal;
  const w: World = { ...a.snapshot(), inventory: { apple: 1 } };
  let receiptFound = false;
  const stub = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async (input, init) => {
      const op = new URL(String(input)).pathname;
      requests.push(op);
      if (op === "/rations/status") return Response.json(q);
      if (op === "/rations/claim") {
        receipt.id = JSON.parse(String(init?.body)).id;
        throw Error("lost acknowledgement");
      }
      return Response.json(receiptFound ? receipt : { status: "review" });
    });
  try {
    const original = new Rations(cfg, db);
    await original.check(w, signal);
    await expect(original.take(() => w, signal)).rejects.toThrow("lost");
    const second = new Rations(cfg, db);
    expect(second.pending).toBe(true);
    await second.check(w, signal);
    await second.take(() => w, signal);
    expect(second.pending).toBe(true);
    const third = new Rations(
      { ...cfg, rations: { ...policy, total: 24 } },
      db,
    );
    receiptFound = true;
    await third.check({ ...w, inventory: { apple: 1, bread: 3 } }, signal);
    expect(third.pending).toBe(false);
    expect(third.view().last).toMatchObject({
      count: 3,
      recovered: true,
      stockAfter: 7,
    });
    expect(requests).toEqual([
      "/rations/status",
      "/rations/claim",
      "/rations/receipt",
      "/rations/receipt",
    ]);
  } finally {
    stub.mockRestore();
    db.close();
  }
});
test.each([
  { space: { chest: 3, bag: 64 }, reason: "共用箱空间不足" },
  { space: { chest: 64, bag: 0 }, reason: "背包没有可用空间" },
  { space: { chest: 1728, bag: 64 }, reason: "等待核实" },
  { space: { chest: 64, bag: 2305 }, reason: "尚未核实" },
])(
  "capacity advice is local to the observation ($reason)",
  async ({ space, reason }) => {
    const db = new Store(":memory:"),
      cfg = config(env),
      a = new MockAdapter(),
      r = new Rations(cfg, db);
    const stub = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(
        Response.json({ ...quote().q, stock: 1, space, count: 0 }),
      );
    try {
      const w: World = { ...a.snapshot(), inventory: { apple: 1 } };
      await r.check(w, new AbortController().signal);
      expect(r.reason).toContain(reason);
      expect(r.ready).toBe(false);
      expect(JSON.parse(String(stub.mock.calls[0][1]?.body)).includeSpace).toBe(
        true,
      );
      if (reason.includes("空间"))
        expect(r.view().space).toEqual({ ...space, carried: 1 });
      else expect(r.view().space).toBeUndefined();
      expect(new Rations(cfg, db).view().space).toBeUndefined();
      r.reset();
      expect(r.view().space).toBeUndefined();
    } finally {
      stub.mockRestore();
      db.close();
    }
  },
);

test("bread capacity is excluded from the withdrawal and its pending evidence", async () => {
  const db = new Store(":memory:"),
    cfg = config(env),
    a = new MockAdapter(),
    r = new Rations(cfg, db);
  const q = quote().q,
    signal = new AbortController().signal;
  const stub = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(
      Response.json({ ...q, space: { chest: 128, bag: 64 } }),
    )
    .mockResolvedValueOnce(Response.json({ status: "review" }));
  try {
    const w: World = { ...a.snapshot(), inventory: { apple: 1 } };
    await r.check(w, signal);
    expect(r.view().space).toEqual({ chest: 128, bag: 64, carried: 1 });
    await r.take(() => w, signal);
    const claim = JSON.parse(String(stub.mock.calls[1][1]?.body));
    expect(claim.quote).toEqual(q);
    expect(claim).not.toHaveProperty("includeSpace");
    expect(r.pending).toBe(true);
    expect(r.view().space).toBeUndefined();
    expect(
      db.db
        .prepare(
          "select json from settings where key like '%survival.rations%'",
        )
        .get()?.json,
    ).not.toContain("space");
  } finally {
    stub.mockRestore();
    db.close();
  }
});

test.each(["stock", "today", "used", "inventory"] as const)(
  "no claim when %s makes the quote unusable",
  async (reason) => {
    const db = new Store(":memory:"),
      r = new Rations(config(env), db),
      a = new MockAdapter(),
      signal = new AbortController().signal;
    const q = quote().q;
    if (reason === "stock") q.stock = 4;
    if (reason === "today") q.today = 4;
    if (reason === "used") q.used = 12;
    if (reason !== "inventory") {
      q.count = 0;
      a.world.inventory.apple = 1;
    }
    const spy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () => Response.json(q));
    try {
      await r.check(a.snapshot(), signal);
      await r.take(() => a.snapshot(), signal);
      expect(r.ready).toBe(false);
      expect(r.view().reason).toBeTruthy();
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
      db.close();
    }
  },
);
test.each([
  "pickup",
  "presence",
  "pushed again",
  "teleport",
  "new dimension",
  "cancelled",
])(
  "cargo survey handles a changed origin during %s without dispatching a stale step",
  async (reason) => {
    const f = setup();
    const { a, s } = f;
    const controller = new AbortController();
    try {
      Object.assign(a.world, {
        online: true,
        at: p(4, 2),
        inventory: { bread: 4, oak_log: 2 },
      });
      a.set(chest.at, "chest");
      const travel = s.skills.exploration!;
      const act = vi.spyOn(a, "act");
      let checked = 0;
      if (reason === "pickup" || reason === "cancelled") {
        (a as MinecraftAdapter).settled = () => {
          if (++checked === 3) {
            a.world.at = p(4, 1);
            if (reason === "cancelled") controller.abort();
          }
          return checked >= 3;
        };
      } else {
        s.skills.confirmSession = async () => {
          if (++checked === 1) {
            a.world.at = reason === "teleport" ? p(12, 1) : p(4, 1);
            if (reason === "new dimension") a.world.dimension = "the_nether";
          } else if (reason === "pushed again" && checked === 2)
            a.world.at = p(4, 0);
        };
      }
      const walking = travel.approach(
        "carrying",
        chest.at,
        true,
        true,
        controller.signal,
      );
      if (reason === "presence" || reason === "pickup") {
        await walking;
        expect(guideCost(a.world.at, chest.at)).toBe(1);
        const first = act.mock.calls[0][0];
        expect(first.id === "moveTo" && guideCost(p(4, 1), first.args.at)).toBe(
          1,
        );
        expect(
          f.db.history("carrying").find((e) => e.kind === "route.arrived")
            ?.detail,
        ).toMatchObject({
          walked: reason === "presence" ? 5 : 4,
        });
        expect(travel.known(chest.at)?.trip).toBeUndefined();
        if (reason === "presence")
          expect(s.skills.spatial!.summary().total).toBe(0);
      } else {
        await expect(walking).rejects.toThrow();
        expect(act).not.toHaveBeenCalled();
        expect(travel.view().some((r) => r.trip?.pending)).toBe(false);
      }
      expect(a.world.inventory.oak_log).toBe(2);
    } finally {
      await f.close();
    }
  },
);
test("a missed native probe after retreat does not turn a fully observed direct delivery into repeated cargo surveys", async () => {
  const f = setup();
  try {
    const { s, a } = f;
    Object.assign(a.world, {
      at: p(-2, -17),
      inventory: { oak_log: 2, bread: 4 },
      online: true,
    });
    a.set(chest.at, "chest");
    (a as MinecraftAdapter).observedPath = () => undefined;
    const g = walkTo(chest.at);
    g.order = {
      owner: randomUUID(),
      number: 1,
      item: "oak_log",
      count: 2,
      chest,
      attempted: false,
      progress: 2,
      reserved: true,
    };
    s.goals.set(g.id, g);
    const travel = s.skills.exploration!;
    expect(travel.needsSurvey(chest.at, false)).toBe(true);
    const act = vi.spyOn(a, "act");
    await travel.approach(
      g.id,
      chest.at,
      true,
      true,
      AbortSignal.timeout(5000),
    );
    expect(guideCost(a.world.at, chest.at)).toBe(1);
    expect(act).toHaveBeenCalledTimes(20);
    expect(
      act.mock.calls.every(
        ([step]) => step.id === "moveTo" && step.args.adjacentOnly,
      ),
    ).toBe(true);
    expect(travel.known(chest.at)).toBeNull();
    expect(a.world.inventory.oak_log).toBe(2);
  } finally {
    await f.close();
  }
});
test.each([
  { start: p(-23, -24), move: true, label: "48 complete cells" },
  { start: p(-24, -24), move: false, label: "49 cells" },
  { start: p(0, -8), move: false, label: "9 cells when hurt", health: 10 },
  { start: p(0, -7), move: true, label: "8 cells when hungry", food: 6 },
  { start: p(0, -8), move: false, label: "9 cells when hungry", food: 6 },
  {
    start: p(0, -12),
    move: false,
    label: "distant entrance blocked during confirmation",
    block: true,
  },
  {
    start: p(0, -12),
    move: false,
    label: "injury during confirmation",
    hurt: true,
  },
])("a measured supply trip respects $label", async (c) => {
  const f = setup(env);
  const { a, s } = f;
  vi.spyOn(s.session, "allowed").mockReturnValue(true);
  const status = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async () =>
      Response.json({ ...quote().q, carried: 0, count: 4 }),
    );
  try {
    Object.assign(a.world, {
      online: true,
      at: c.start,
      food: c.food ?? 20,
      health: c.health ?? 20,
    });
    a.set(chest.at, "chest");
    s.skills.confirmSession = async () => {
      if (c.block) a.set(p(0, 1), "stone");
      if (c.hurt) a.world.health = 9;
    };
    expect(await s.survival.advance(a.snapshot())).toBe(c.move);
    expect(guideCost(a.world.at, c.start)).toBe(c.move ? 1 : 0);
    expect(status).toHaveBeenCalledTimes(1);
  } finally {
    status.mockRestore();
    await f.close();
  }
});
test("the supply quote expires on the way and a player taking the last surplus stops the trip", async () => {
  const f = setup(env);
  const { s, a } = f;
  const now = Date.now();
  vi.spyOn(s.session, "allowed").mockReturnValue(true);
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  const stock = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(
      Response.json({ ...quote().q, carried: 0, count: 4 }),
    )
    .mockResolvedValueOnce(
      Response.json({ ...quote().q, carried: 0, stock: 4, count: 0 }),
    );
  try {
    Object.assign(a.world, { online: true, at: p(0, -12) });
    a.set(chest.at, "chest");
    s.skills.confirmSession = async () => {};
    expect(await s.survival.advance(a.snapshot())).toBe(true);
    const after = a.world.at;
    clock.mockReturnValue(now + 5001);
    expect(await s.survival.advance(a.snapshot())).toBe(false);
    expect(a.world.at).toEqual(after);
    expect(s.survival.view().rations.reason).toContain("补充普通面包");
    expect(
      s.survival.wait(walkTo(p(0, after.z + 8)), a.snapshot()),
    ).toBeUndefined();
    expect(s.survival.wait(walkTo(p(0, after.z + 9)), a.snapshot())).toContain(
      "暂缓",
    );
    expect(stock).toHaveBeenCalledTimes(2);
  } finally {
    clock.mockRestore();
    stock.mockRestore();
    await f.close();
  }
});
test("early hunger leads to one verified meal while no task or model is required", async () => {
  const f = setup();
  try {
    f.a.world.food = 16;
    f.a.world.inventory.apple = 5;
    f.s.start();
    await vi.waitFor(() =>
      expect(f.s.survival.view().lastMeal).toMatchObject({
        before: 16,
        after: 20,
      }),
    );
    expect(f.a.world.inventory.apple).toBe(4);
    expect(f.db.goals()).toHaveLength(0);
  } finally {
    await f.close();
  }
});
test("a disabled move skill cannot be bypassed by internal flight or a submitted escape field", async () => {
  const f = setup();
  try {
    f.a.world.online = true;
    f.a.world.danger = true;
    f.a.world.hostiles = [p(3)];
    const act = vi.spyOn(f.a, "act"),
      signal = new AbortController().signal;
    const move = {
      id: "moveTo",
      args: { at: p(-1), exact: true, adjacentOnly: true },
    } as const;
    await expect(f.s.skills.run(move, signal, true)).rejects.toThrow("Danger");
    await expect(
      f.s.skills.run(
        { ...move, args: { ...move.args, escape: true } } as typeof move,
        signal,
        true,
      ),
    ).rejects.toThrow();
    f.s.skills.enable("moveTo", false);
    expect(await f.s.survival.advance(f.a.snapshot())).toBe(false);
    expect(act).not.toHaveBeenCalled();
  } finally {
    await f.close();
  }
});
test("a newly obstructed landing after confirmation aborts without charging a step", async () => {
  const f = setup();
  try {
    f.a.world.online = true;
    f.a.world.hostiles = [p(8)];
    const act = vi.spyOn(f.a, "act");
    f.s.skills.confirmSession = async (_signal, _id, action) => {
      if (action?.id === "moveTo") f.a.set(action.args.at, "stone");
    };
    expect(await f.s.survival.advance(f.a.snapshot())).toBe(false);
    expect(act).not.toHaveBeenCalled();
    expect(f.s.survival.view().episode?.spent).toBe(0);
  } finally {
    await f.close();
  }
});

test("flight budget counts attempted distance, persists through reconnect and refuses a thirteenth step", async () => {
  const f = setup();
  try {
    const a = f.a;
    a.world.online = true;
    for (let i = 0; i < careLimits.retreat; i++) {
      const from = a.world.at;
      a.world.hostiles = [p(from.x + 1, from.z)];
      expect(await f.s.survival.advance(a.snapshot())).toBe(true);
      expect(guideCost(from, a.world.at)).toBe(1);
    }
    const before = a.world.at;
    await f.s.close();
    const next = new Scheduler(f.s.cfg, a, f.db);
    try {
      a.world.online = true;
      a.world.hostiles = [p(before.x + 1, before.z)];
      expect(await next.survival.advance(a.snapshot())).toBe(false);
      expect(a.world.at).toEqual(before);
      expect(next.survival.view().episode?.spent).toBe(careLimits.retreat);
    } finally {
      await next.close();
    }
  } finally {
    f.db.close();
  }
});
test("no motion or ration effects escape emergency stop while a presence check is in flight", async () => {
  const f = setup();
  try {
    f.a.world.online = true;
    f.a.world.hostiles = [p(6)];
    f.s.skills.confirmSession = async () => {
      f.s.emergency();
    };
    const act = vi.spyOn(f.a, "act");
    expect(await f.s.survival.advance(f.a.snapshot())).toBe(false);
    expect(act).not.toHaveBeenCalled();
    expect(f.db.get("emergency", false)).toBe(true);
    expect(f.s.survival.view().episode!.spent).toBe(0);
  } finally {
    await f.close();
  }
});
test("a stopped movement is replanned once, but manual pauses always survive clearance", async () => {
  const f = setup();
  try {
    const { s, a, db } = f;
    a.world.inventory.bread = 4;
    a.latency = 150;
    s.start();
    const g = await s.submit("行走", {
      intent: {
        kind: "single",
        skill: "moveTo",
        args: { at: p(8), exact: true },
      },
    });
    await vi.waitFor(() => expect(g.state).toBe("running"));
    a.world.hostiles = [p(7)];
    a.events.emit("hazard");
    expect(g.state).toBe("queued");
    s.control(g.id, "pause");
    a.world.hostiles = [];
    const now = Date.now();
    s.survival.sense(a.snapshot(), now);
    s.survival.sense(a.snapshot(), now + careLimits.clearMs + 1);
    expect(s.workView().eligible).toHaveLength(0);
    expect(g.state).toBe("paused");
    await vi.waitFor(() => expect(db.ledger.pending(g.id)).toHaveLength(0));
    s.control(g.id, "resume");
    await vi.waitFor(() => expect(g.state).toBe("succeeded"), {
      timeout: 3000,
    });
    expect(g.steps).toBe(1);
    expect(
      db.history(g.id).filter((e) => e.kind === "survival.resume"),
    ).toHaveLength(1);
  } finally {
    await f.close();
  }
});
test("an old threat keeps work waiting after the local cooldown; the actual target must also be safe", async () => {
  const f = setup();
  try {
    const { a, s } = f;
    a.world.online = true;
    a.world.inventory.bread = 4;
    a.world.hostiles = [p(8)];
    const goal = walkTo(p(-4));
    s.survival.sense(a.snapshot());
    s.survival.interrupt(goal, a.snapshot(), "危险");
    a.world.at = p(-3);
    const now = Date.now();
    s.survival.sense(a.snapshot(), now);
    expect(s.survival.wait(goal, a.snapshot())).toContain("持续安全");
    s.survival.sense(a.snapshot(), now + careLimits.clearMs + 1);
    expect(s.survival.wait(goal, a.snapshot())).toContain("原作业地点");
    a.world.hostiles = [];
    expect(s.survival.wait(goal, a.snapshot())).toBeUndefined();
  } finally {
    await f.close();
  }
});

test.each([5000, -1])(
  "a %i ms change to the clock invalidates a live bread quote before writing",
  async (offset) => {
    const db = new Store(":memory:"),
      r = new Rations(config(env), db),
      signal = new AbortController().signal;
    const w = { ...new MockAdapter().snapshot(), inventory: { apple: 1 } };
    const now = Date.now(),
      time = vi.spyOn(Date, "now").mockReturnValue(now);
    const fetch = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(Response.json(quote().q));
    try {
      await r.check(w, signal);
      expect(r.ready).toBe(true);
      time.mockReturnValue(now + offset);
      await r.take(() => w, signal);
      expect(r.pending).toBe(false);
      expect(r.view().reason).toMatch(/过期/);
      expect(fetch).toHaveBeenCalledOnce();
    } finally {
      time.mockRestore();
      fetch.mockRestore();
      db.close();
    }
  },
);

test("a local log failure after a physical withdrawal leaves the same pending id in RAM and SQLite", async () => {
  const db = new Store(":memory:"),
    cfg = config(env),
    r = new Rations(cfg, db),
    signal = new AbortController().signal;
  const w = { ...new MockAdapter().snapshot(), inventory: { apple: 1 } };
  const { q, receipt } = quote(),
    ops: string[] = [];
  const fetch = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async (url, init) => {
      const op = new URL(String(url)).pathname;
      ops.push(op);
      if (op === "/rations/status") return Response.json(q);
      if (op === "/rations/claim")
        receipt.id = JSON.parse(String(init?.body)).id;
      return Response.json(receipt);
    });
  const log = vi.spyOn(db, "log").mockImplementationOnce(() => {
    throw Error("disk full");
  });
  try {
    await r.check(w, signal);
    await expect(r.take(() => w, signal)).rejects.toThrow(/disk full/);
    expect(r.view().pending).toBe(receipt.id);
    expect(new Rations(cfg, db).view().pending).toBe(receipt.id);
    r.reset();
    await r.take(() => w, signal);
    await r.check(w, signal);
    expect(ops).toEqual([
      "/rations/status",
      "/rations/claim",
      "/rations/receipt",
    ]);
    expect(r.pending).toBe(false);
    expect(r.view().last).toMatchObject({
      id: receipt.id,
      count: 3,
      recovered: true,
    });
    expect(
      db.history().filter((e) => e.kind === "survival.claim"),
    ).toHaveLength(1);
  } finally {
    log.mockRestore();
    fetch.mockRestore();
    db.close();
  }
});

test("a higher bread allowance still requires chronological and physically possible counters", async () => {
  const db = new Store(":memory:"),
    cfg = config({
      ...env,
      RATION_POLICY: JSON.stringify({ ...policy, daily: 8, total: 48 }),
    });
  const w = { ...new MockAdapter().snapshot(), inventory: { apple: 1 } },
    signal = new AbortController().signal;
  const r = new Rations(cfg, db),
    { q } = quote(),
    first = { ...q, today: 4, used: 12 };
  const fetch = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(Response.json(first));
  try {
    await r.check(w, signal);
    expect(r.ready).toBe(true);
    for (const invalid of [
      { day: beijingDay(Date.now() - 86400000) },
      { today: 5, used: 3 },
      { stock: 1729 },
      { used: 11 },
      { today: 3 },
      { today: 6 },
      { used: 46 },
    ]) {
      r.reset();
      fetch.mockResolvedValueOnce(Response.json({ ...first, ...invalid }));
      await r.check(w, signal);
      expect(r.ready).toBe(false);
      expect(r.view().balance).toMatchObject({ used: 12, today: 4 });
    }
  } finally {
    fetch.mockRestore();
    db.close();
  }
});
