import { randomUUID } from "node:crypto";
import { afterEach, expect, test, vi } from "vitest";
import { config } from "../../packages/engine/config.ts";
import type { Goal, Status } from "../../packages/engine/contracts.ts";
import { MockAdapter } from "../../packages/engine/embodiment/mock.ts";
import { Store } from "../../packages/engine/memory/store.ts";
import { Exploration } from "../../packages/engine/runtime/exploration.ts";
import { Restocking } from "../../packages/engine/runtime/restock.ts";
import { Scheduler } from "../../packages/engine/runtime/scheduler.ts";
import { selectWork } from "../../packages/engine/runtime/work-selection.ts";

const chest = {
  world: "simulation",
  dimension: "overworld",
  at: { x: 0, y: 64, z: 0 },
};
const zone = {
  dimension: chest.dimension,
  min: { x: -4, y: 63, z: -4 },
  max: { x: 4, y: 68, z: 4 },
};
const environment = {
  ADAPTER: "minecraft",
  SESSION_MODE: "dynamic",
  MC_WORLD: chest.world,
  ORDER_BRIDGE_TOKEN: "isolated-cooperative-restock-test-token",
  ORDER_CHEST: JSON.stringify(chest),
  WORK_ZONE: JSON.stringify(zone),
};
const participant = {
  owner: randomUUID(),
  session: randomUUID(),
  requestId: randomUUID(),
};
const visitor = {
  owner: randomUUID(),
  session: randomUUID(),
  requestId: randomUUID(),
};
const asPlayer = (who: typeof participant) => ({
  uuid: who.owner,
  session: who.session,
  name: "Player",
  dimension: chest.dimension,
  at: chest.at,
  hungry: false,
});
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function setup(patrol = false) {
  const cfg = config({
    ...environment,
    PATROL_POLICY: patrol
      ? JSON.stringify({
          id: "supply",
          world: chest.world,
          zone,
          supplyZone: zone,
          limits: { berryBushes: 1, torch: 0, cobblestone: 0 },
          routes: [],
        })
      : undefined,
  });
  const start = Date.now(),
    rule = randomUUID(),
    db = new Store(":memory:"),
    adapter = new MockAdapter();
  db.set("restock.rule", {
    id: rule,
    chest,
    zone,
    phase: "active",
    threshold: 2,
    target: 3,
    limit: 20,
    used: 0,
    replenishing: false,
  });
  const scheduler = new Scheduler(cfg, adapter, db),
    receipts = new Map<string, object>();
  const world = {
    now: start,
    stock: 0,
    used: 0,
    limit: undefined as number | undefined,
    online: [asPlayer(participant), asPlayer(visitor)],
    dropReply: false,
    receipts: true,
    reachable: true,
    depositBeforeTransfer: 0,
  };
  vi.spyOn(Date, "now").mockImplementation(() => world.now);
  vi.spyOn(scheduler.session, "allowed").mockImplementation(
    () => world.online.length > 0,
  );
  vi.spyOn(scheduler.session, "players").mockImplementation(() => world.online);
  const state = (g: Goal, s: Status, why: string) => {
    g.state = s;
    g.reason = why;
    db.save(g);
  };
  let service = new Restocking(scheduler, state, state);
  adapter.start();
  adapter.world.inventory.oak_log = 12;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, options: RequestInit) => {
      const request = JSON.parse(String(options.body));
      switch (new URL(url).pathname) {
        case "/capacity":
          return Response.json({ status: "observed", stock: world.stock });
        case "/restock/revoke":
          return Response.json({ status: "revoked" });
        case "/restock/observe":
          return Response.json({
            status: "active",
            limit: world.limit,
            used: world.used,
            pending: false,
            stock: world.stock,
            space: 64,
            carried: adapter.world.inventory.oak_log,
            accessible: true,
            reachable: world.reachable,
          });
        case "/restock/deliver": {
          if (world.limit && world.limit > 20)
            expect(request.increase).toEqual({
              rule,
              base: 20,
              total: world.limit,
            });
          world.stock += world.depositBeforeTransfer;
          world.depositBeforeTransfer = 0;
          const n = Math.max(0, Math.min(request.maximum, 3 - world.stock));
          if (!n)
            return Response.json({ status: "satisfied", stock: world.stock });
          expect(receipts.has(request.batch)).toBe(false);
          world.used += n;
          world.stock += n;
          adapter.world.inventory.oak_log -= n;
          const receipt = {
            ...chest,
            ...request,
            status: "delivered",
            item: "oak_log",
            count: n,
            debited: n,
            deposited: n,
            time: world.now,
            stockAfter: world.stock,
            used: world.used,
          };
          receipts.set(request.batch, receipt);
          if (world.dropReply) throw Error("simulated lost reply");
          return Response.json(receipt);
        }
        case "/restock/receipt":
          return Response.json(
            (world.receipts && receipts.get(request.batch)) || {
              status: "review",
            },
          );
        default:
          throw Error("unexpected bridge path " + url);
      }
    }),
  );
  const dispatch = async (
    ms: number,
    considerOtherDuty?: (
      stock: number,
      signal: AbortSignal,
    ) => Promise<boolean>,
  ) => {
    world.now = start + ms;
    await service.syncForDispatch();
    const batch = service.view().batch;
    if (batch?.state === "queued")
      await service.execute(
        scheduler.goals.get(batch.id)!,
        new AbortController().signal,
        considerOtherDuty,
      );
  };
  const restore = async () => {
    await service.close();
    scheduler.goals.clear();
    for (const goal of db.goals()) scheduler.goals.set(goal.id, goal);
    service = new Restocking(scheduler, state, state);
  };
  cleanup.push(async () => {
    await service.close();
    await scheduler.close();
    db.close();
  });
  return {
    world,
    adapter,
    scheduler,
    db,
    start,
    rule,
    receipts,
    dispatch,
    restore,
    get service() {
      return service;
    },
  };
}

test("a higher-priority meal waits for the issued harvest, then runs before deposit", async () => {
  const f = setup();
  const s = f.scheduler,
    a = f.adapter;
  s.skills.confirmSession = async () => {};
  a.world.inventory = { oak_log: 2, bread: 1 };
  a.set({ x: 1, y: 64, z: 0 }, "oak_log");
  const sequence: string[] = [];
  const act = a.act.bind(a);
  vi.spyOn(a, "act").mockImplementation(
    async (action, signal, shelter, before) => {
      if (action.id === "collectBlock") {
        (await before!(signal))();
        a.set(action.args.at, "air");
        a.world.food = 16;
        await s.submit("进食", {
          actor: "autonomy",
          priority: 100,
          intent: { kind: "single", skill: "eatFood", args: {} },
        });
        signal.throwIfAborted();
        a.world.inventory.oak_log++;
        sequence.push("picked up");
        return;
      }
      if (action.id === "eatFood")
        sequence.push("meal with stock " + f.world.stock);
      return act(action, signal, shelter, before);
    },
  );
  await s.restock.syncForDispatch();
  const id = s.restock.view().batch!.id;
  await s.submit("查看背包", {
    priority: 1,
    intent: { kind: "single", skill: "getInventory", args: {} },
  });
  await vi.waitFor(() => expect(f.world.stock).toBe(3));
  expect(sequence).toEqual(["picked up", "meal with stock 0"]);
  expect(a.world.inventory.bread).toBe(0);
  expect(f.receipts.size).toBe(1);
  expect(f.db.ledger.pending(id)).toEqual([]);
});

test.each([0, 3])(
  "an interrupted dig stays pending across stock checks and restart until pickup is verified (stock %i)",
  async (stock) => {
    const f = setup();
    f.adapter.world.inventory.oak_log = 3;
    await f.service.syncForDispatch();
    const batch = f.service.view().batch!;
    const at = { x: 2, y: 64, z: 0 };
    const id = f.db.ledger.begin(
      batch.id,
      "skill",
      {
        action: { id: "collectBlock", args: { at, block: "oak_log" } },
        block: "oak_log",
        world: chest.world,
        dimension: chest.dimension,
        at: chest.at,
        inventory: { oak_log: 3 },
        food: 20,
        cancelledDigAt: f.start,
      },
      {},
    );
    // The block broke but the log is still on the ground. Another player
    // may even fill the chest while the original batch is on hold.
    f.adapter.set(at, "air");
    f.world.stock = stock;
    for (const ms of [2000, 4000]) {
      await f.dispatch(ms);
      expect(f.scheduler.goals.get(batch.id)).toMatchObject({
        state: "paused",
        reason: expect.stringContaining("待核对"),
      });
      expect(f.db.ledger.pending(batch.id).map((r) => r.id)).toEqual([id]);
      expect(f.world.stock).toBe(stock);
      expect(f.receipts.size).toBe(0);
      await f.restore();
    }
    f.adapter.world.inventory.oak_log++;
    await f.dispatch(6000);
    expect(f.scheduler.goals.get(batch.id)?.state).toBe("succeeded");
    expect(f.db.ledger.pending(batch.id)).toHaveLength(0);
    expect(f.receipts.size).toBe(stock ? 0 : 1);
    expect(f.world.stock).toBe(3);
    expect(f.world.used).toBe(3 - stock);
  },
);

test("a newly reserved administrator order keeps its logs through the pre-deposit scheduling yield", async () => {
  const f = setup();
  f.adapter.world.inventory.oak_log = 3;
  f.db.set("disabled", ["collectBlock"]);
  await f.service.claim(participant, 1);
  const orderId = randomUUID();
  await f.dispatch(0, async () => {
    const batch = f.scheduler.goals.get(f.service.view().batch!.id)!;
    f.scheduler.goals.set(orderId, {
      ...batch,
      id: orderId,
      actor: "admin",
      restock: undefined,
      state: "paused",
      order: {
        number: 1,
        owner: "admin",
        item: "oak_log",
        count: 2,
        chest,
        reserved: true,
        attempted: false,
        progress: 2,
      },
    });
    return false;
  });
  expect([f.world.stock, f.world.used, f.receipts.size]).toEqual([0, 0, 0]);
  expect(f.service.view().batch?.allocated).toBe(1);
  f.scheduler.goals.delete(orderId);
  await f.dispatch(2000);
  expect([f.world.stock, f.world.used, f.receipts.size]).toEqual([2, 2, 1]);
});

test("online partners split one restock round; only the unfilled amount is delivered at the original deadline", async () => {
  const f = setup();
  expect(await f.service.claim(participant, 2)).toContain("我先备 1 根");
  await f.dispatch(0);
  expect(f.world.stock).toBe(1);
  expect(await f.service.claim(visitor, 1)).toContain("本轮已和一名玩家");
  expect(await f.service.cooperationHistory(visitor.owner)).toContain(
    "没有查到",
  );
  f.world.stock++; // Actual player deposit, with no personal receipt.
  await f.dispatch(118_000);
  expect(f.world.used).toBe(1);
  await f.restore();
  expect(await f.service.claim(participant, 2)).toContain("我先备 1 根");
  expect(
    f.service.cooperationContext(participant.owner).ownRound?.handoverAt,
  ).toBe(f.start + 120_000);
  await f.dispatch(119_999);
  expect(f.world.stock).toBe(2);
  await f.dispatch(121_500);
  expect([f.world.stock, f.world.used, f.receipts.size]).toEqual([3, 2, 2]);
  const history = await f.service.cooperationHistory(participant.owner);
  expect(history).toContain("交付 2 根");
  expect(history).toContain("结案时箱里有 3 根");
  expect(history).toContain("归属未知");
});

test("teammate leaving gives 60 seconds to reconnect; reconnect resumes the original online deadline", async () => {
  const f = setup();
  await f.service.claim(participant, 2);
  await f.dispatch(0);
  f.world.online = [asPlayer(visitor)];
  await f.dispatch(5000);
  await f.dispatch(60_000);
  expect(f.world.used).toBe(1);
  f.world.online.push({ ...asPlayer(participant), session: randomUUID() });
  await f.dispatch(63_000);
  await f.dispatch(118_000);
  expect(f.world.used).toBe(1);
  await f.dispatch(120_000);
  expect(f.world.used).toBe(3);
});

test("a different player stays online: time spent away survives restart and only the live deficit is taken over", async () => {
  const f = setup();
  await f.service.claim(participant, 2);
  await f.dispatch(0);
  f.world.online = [asPlayer(visitor)];
  await f.dispatch(2_000);
  f.world.stock++;
  await f.restore();
  await f.dispatch(60_000);
  expect(f.world.used).toBe(1);
  await f.dispatch(62_000);
  expect(f.world.used).toBe(2);
  expect(f.world.stock).toBe(3);
});

test("external completion records zero agent receipts and historical stock stays distinct from current stock", async () => {
  const f = setup();
  await f.service.claim(participant, 2);
  f.world.stock = 3;
  await f.dispatch(0);
  f.world.stock--;
  await f.restore();
  const history = await f.service.cooperationHistory(participant.owner, true);
  expect(history).toContain("实际交付 0 根");
  expect(history).toContain("结案时箱里有 3 根");
  expect(history).toContain("现在实有 2 根");
  expect(f.receipts.size).toBe(0);
  vi.mocked(fetch).mockRejectedValueOnce(
    new TypeError("capacity connection interrupted"),
  );
  const unavailable = await f.service.cooperationHistory(
    participant.owner,
    true,
  );
  expect(unavailable).toContain("结案时箱里有 3 根");
  expect(unavailable).toContain("当前箱存待核实");
});

test("low food, an empty bag or a safety hold keeps berry gathering eligible", async () => {
  const f = setup();
  await f.service.syncForDispatch();
  const batch = f.scheduler.goals.get(f.service.view().batch!.id!)!;
  batch.restock!.allocated = 3;
  const gather: Goal = {
    ...batch,
    id: randomUUID(),
    actor: "patrol",
    priority: 75,
    restock: undefined,
    intent: { kind: "single", skill: "observeWorld", args: {} },
    maintenance: {
      kind: "food",
      policy: "supply",
      policyVersion: "v1",
      key: "berries",
      item: "sweet_berries",
      at: chest.at,
      check: chest.at,
      walk: [],
      stage: "planned",
      observation: "口粮",
    },
  };
  const next = (food: number, berries: number, blocked = false) => {
    const w = f.adapter.snapshot();
    w.food = food;
    w.inventory = { oak_log: 3, sweet_berries: berries };
    return selectWork([batch, gather], w, {
      priority: (g) => g.priority,
      urgentWaiting: false,
      awaitingReceipt: false,
      urgent: () => false,
      safetyWait: (g) => (blocked && g === batch ? "先补给" : undefined),
    }).queue[0];
  };
  expect(next(19, 3)).toBe(batch);
  expect(next(20, 0)).toBe(batch);
  expect(next(13, 1)).toBe(gather);
  expect(next(19, 0)).toBe(gather);
  expect(next(20, 2, true)).toBe(gather);
  batch.state = "paused";
  expect(next(19, 3)).toBe(gather);
  batch.state = "queued";
  batch.restock!.allocated = 0;
  expect(next(19, 3)).toBe(gather);
});

test.each(["walking", "eating"])(
  "topping up berries while %s cannot displace a loaded delivery",
  async (phase) => {
    const f = setup(true),
      s = f.scheduler,
      a = f.adapter;
    s.skills.confirmSession = async () => {};
    a.world.at = { x: 4, y: 64, z: 0 };
    a.world.inventory = { oak_log: 3, sweet_berries: 3 };
    a.set(chest.at, "chest");
    a.set({ x: 4, y: 64, z: 3 }, "sweet_berry_bush");
    Object.assign(a, { observedPath: () => undefined });
    f.world.reachable = false;
    let triggered = false;
    const actions: string[] = [];
    const act = a.act.bind(a);
    vi.spyOn(a, "act").mockImplementation(
      async (action, signal, shelter, before) => {
        if (action.id === "moveTo" && !triggered) {
          triggered = true;
          if (phase === "eating") {
            a.world.food = 19;
            await s.submit("进食", {
              actor: "autonomy",
              priority: 100,
              intent: { kind: "single", skill: "eatFood", args: {} },
            });
          } else {
            s.patrol.tick();
            await new Promise((resolve) => setImmediate(resolve));
          }
          signal.throwIfAborted();
        }
        if (action.id === "eatFood") {
          actions.push("meal at stock " + f.world.stock);
          s.patrol.tick();
          await new Promise((resolve) => setImmediate(resolve));
        }
        if (action.id === "collectBlock") {
          actions.push("berries at stock " + f.world.stock);
          a.world.at = { x: 4, y: 64, z: 2 };
        }
        const value = await act(action, signal, shelter, before);
        if (action.id === "moveTo" && a.world.at.x === 1)
          f.world.reachable = true;
        return value;
      },
    );
    await s.restock.syncForDispatch();
    const id = s.restock.view().batch!.id;
    await s.submit("查看背包", {
      priority: 1,
      intent: { kind: "single", skill: "getInventory", args: {} },
    });
    await vi.waitFor(() =>
      expect(actions.some((a) => a.startsWith("berries"))).toBe(true),
    );
    expect(actions).toEqual([
      ...(phase === "eating" ? ["meal at stock 0"] : []),
      "berries at stock 3",
    ]);
    expect(f.receipts.size).toBe(1);
    expect(f.receipts.has(id)).toBe(true);
    expect(s.skills.exploration!.known(chest.at)?.trip).toBeUndefined();
  },
);

test("a displaced delivery holds without charging the unknown step on every poll, then resumes once at its origin", async () => {
  const f = setup(),
    s = f.scheduler,
    a = f.adapter;
  const travel = (s.skills.exploration = new Exploration(
    f.db,
    a,
    s.skills,
    zone,
    "restock",
  ));
  s.skills.confirmSession = async () => {};
  const origin = { x: 4, y: 64, z: 0 };
  a.world.at = origin;
  a.set(chest.at, "chest");
  Object.assign(a, { observedPath: () => undefined });
  f.world.reachable = false;
  const walk = vi
    .spyOn(s.skills, "walk")
    .mockRejectedValueOnce(Error("interrupted"));
  await f.dispatch(0);
  const id = f.service.view().batch!.id;
  const interrupted = travel.known(chest.at)?.trip;
  expect(interrupted?.pending).toEqual({ x: 3, y: 64, z: 0 });
  a.world.at = { x: 4, y: 64, z: 2 };
  const run = vi.spyOn(travel, "approach");
  for (const ms of [2000, 4000, 6000]) {
    await f.dispatch(ms);
    expect(f.service.view().batch).toMatchObject({
      id,
      state: "paused",
      reason: "待核对 · 探路实走位置不明",
    });
    expect(travel.known(chest.at)?.trip).toEqual(interrupted);
  }
  expect(f.world.used).toBe(0);
  expect(walk).toHaveBeenCalledTimes(1);
  expect(run).not.toHaveBeenCalled();
  await expect(
    travel.approach(id, chest.at, true, true, AbortSignal.timeout(2000)),
  ).rejects.toThrow("实走位置不明");
  expect(travel.known(chest.at)?.trip).toEqual(interrupted);
  a.world.at = origin;
  const act = a.act.bind(a);
  vi.spyOn(a, "act").mockImplementation(async (...args) => {
    const result = await act(...args);
    if (a.world.at.x === 1) f.world.reachable = true;
    return result;
  });
  await f.dispatch(8000);
  expect(f.receipts.size).toBe(1);
  expect(f.receipts.has(id)).toBe(true);
  expect(
    f.db
      .history(id)
      .filter((e) => e.kind === "route.arrived")
      .map((e) => e.detail),
  ).toEqual([expect.objectContaining({ walked: 4 })]);
});

test("an interrupted approach ends only after the original batch receipt is recovered", async () => {
  const f = setup(),
    s = f.scheduler;
  const travel = (s.skills.exploration = new Exploration(
    f.db,
    f.adapter,
    s.skills,
    zone,
    "restock",
  ));
  f.adapter.world.at = { x: 2, y: 64, z: 0 };
  f.adapter.set(chest.at, "chest");
  Object.assign(f.adapter, { observedPath: () => undefined });
  f.world.reachable = false;
  const walk = vi
    .spyOn(s.skills, "walk")
    .mockRejectedValueOnce(Error("interrupted last step"));
  await f.dispatch(0);
  const id = f.service.view().batch!.id;
  const interrupted = travel.known(chest.at);
  expect(interrupted?.trip?.pending).toEqual({ x: 1, y: 64, z: 0 });
  f.world.reachable = true;
  f.world.dropReply = true;
  await f.dispatch(2000);
  expect(f.world.used).toBe(3);
  expect(travel.known(chest.at)).toEqual(interrupted);
  await f.restore();
  f.world.receipts = false;
  await f.dispatch(4000);
  expect(travel.known(chest.at)).toEqual(interrupted);
  f.world.receipts = true;
  f.world.dropReply = false;
  await f.dispatch(6000);
  expect(f.service.view().batch).toBeNull();
  expect(f.receipts.size).toBe(1);
  expect(travel.known(chest.at)?.trip).toBeUndefined();
  expect(f.db.history(id).some((e) => e.kind === "route.arrived")).toBe(false);
  expect(walk).toHaveBeenCalledTimes(1);
  f.adapter.world.at = { x: -4, y: 64, z: 0 };
  s.skills.confirmSession = async () => {};
  await travel.approach(
    "next",
    chest.at,
    true,
    true,
    new AbortController().signal,
  );
  expect(f.adapter.world.at).toEqual({ x: -1, y: 64, z: 0 });
});

test("pending handoff checks its original receipt; an empty server cannot perform another deposit", async () => {
  const f = setup();
  await f.service.claim(participant, 2);
  f.world.dropReply = true;
  await f.dispatch(0);
  expect(f.world.used).toBe(1);
  f.world.online = [];
  f.world.receipts = false;
  await f.dispatch(2000);
  expect(f.service.view().batch?.checking).toBe(true);
  expect(await f.service.cooperationHistory(participant.owner)).toContain(
    "尚待回执核对",
  );
  await f.restore();
  f.world.dropReply = false;
  f.world.receipts = true;
  await f.dispatch(3000);
  expect(f.service.view().batch).toBeNull();
  expect(f.world.used).toBe(1);
  await f.dispatch(121_000);
  expect(f.world.used).toBe(1);
  f.world.online = [asPlayer(participant)];
  await f.dispatch(123_000);
  expect(f.world.used).toBe(3);
  expect(f.receipts.size).toBe(2);
  expect(await f.service.cooperationHistory(participant.owner)).toContain(
    "交付 3 根",
  );
});

test("a revoked or untriggered rule never becomes a personal order", async () => {
  const f = setup();
  f.world.stock = 2;
  expect(await f.service.claim(participant, 2)).toContain("无需启动");
  expect(
    f.service.cooperationContext(participant.owner).ownRound,
  ).toBeUndefined();
  f.world.stock = 0;
  await f.service.claim(participant, 2);
  f.service.revoke(f.rule);
  await f.dispatch(60_000);
  expect(await f.service.cooperationHistory(participant.owner)).toContain(
    "授权已撤回",
  );
  expect(f.world.used).toBe(0);
});

test("simultaneous pledges have one owner, and Fabric's final recheck can finish with no worker deposit", async () => {
  const f = setup();
  const speakers = [participant, visitor];
  const replies = await Promise.all(
    speakers.map((input) => f.service.claim(input, 2)),
  );
  const winner = replies.findIndex((s) => s.includes("我先备"));
  expect(winner).toBeGreaterThanOrEqual(0);
  expect(replies[1 - winner]).toContain("本轮已和一名玩家");
  f.world.depositBeforeTransfer = 4;
  await f.dispatch(0);
  expect(f.world.used).toBe(0);
  expect(f.receipts.size).toBe(0);
  expect(await f.service.cooperationHistory(speakers[winner].owner)).toContain(
    "结案时箱里有 4 根",
  );
});

test("a failed local settlement keeps the original attempt and only attributes its server receipt once", async () => {
  const f = setup();
  await f.service.claim(participant, 2);
  f.db.db
    .exec(`CREATE TRIGGER interrupt_cooperation BEFORE UPDATE ON restock_cooperation_batches
    WHEN NEW.deposited IS NOT NULL BEGIN SELECT RAISE(ABORT,'lost local write'); END`);
  await f.dispatch(0);
  expect(f.world.used).toBe(1);
  expect(f.service.view().batch?.checking).toBe(true);
  expect(f.db.ledger.pending()).toHaveLength(1);
  expect(
    f.service.cooperationContext(participant.owner).ownRound?.agentDeposited,
  ).toBe(0);
  f.db.db.exec("DROP TRIGGER interrupt_cooperation");
  await f.restore();
  await f.dispatch(3000);
  expect(f.receipts.size).toBe(1);
  expect(f.db.ledger.pending()).toHaveLength(0);
  expect(
    f.service.cooperationContext(participant.owner).ownRound?.agentDeposited,
  ).toBe(1);
});

test.each(["exhausted", "target", "deposits"] as const)(
  "restock keeps the verified server ceiling at %s across polls and reload",
  async (reason) => {
    const f = setup();
    f.scheduler.cfg.limits.restock = { rule: f.rule, base: 20, total: 80 };
    f.world.limit = 80;
    f.world.used = reason === "exhausted" ? 80 : 20;
    f.world.stock = reason === "target" ? 3 : 0;
    if (reason === "deposits") {
      const ledger = f.db.ledger;
      ledger.activate("example", {}, { deposits: { daily: 1, total: 2 } });
      ledger.finish(ledger.begin("other", "skill", {}, { deposits: 1 }), 1);
    }
    const saved = f.db.get<Record<string, unknown>>("restock.rule", {});
    f.db.set("restock.rule", { ...saved, used: f.world.used });
    for (const ms of [0, 4000]) {
      await f.restore();
      await f.dispatch(ms);
      const view = f.service.view();
      expect(view).toMatchObject({
        rule: { id: f.rule, used: f.world.used, serverLimit: 80, limit: 80 },
        stock: f.world.stock,
        batch: null,
      });
      const events = vi.fn();
      f.db.events.on("change", events);
      await f.dispatch(ms + 2000);
      f.db.events.off("change", events);
      expect(f.service.view()).toEqual(view);
      expect(events).not.toHaveBeenCalledWith("restock");
    }
    expect(f.receipts.size).toBe(0);
  },
);

test("only the existing rule, base and server ceiling can spend the increase", async () => {
  const f = setup();
  f.scheduler.cfg.limits.restock = { rule: f.rule, base: 20, total: 80 };
  const saved = f.db.get<Record<string, unknown>>("restock.rule", {});
  f.db.set("restock.rule", { ...saved, used: 20 });
  f.world.used = 20;
  await f.restore();
  for (const [idx, limit] of [undefined, 20, 79].entries()) {
    f.world.limit = limit;
    await f.dispatch(idx * 4000);
    expect(f.service.view().note).toMatch(/额度与 Fabric 不一致/);
    expect(f.service.view().batch).toBeNull();
  }
  f.world.limit = 80;
  f.world.dropReply = true;
  await f.dispatch(12000);
  expect(f.world.used).toBe(23);
  expect(f.service.view().batch?.checking).toBe(true);
  expect(await f.service.claim(participant, 1)).toMatch(/入箱回执/);
  // A cap reduction while the process is down cannot undo the physical deposit.
  f.scheduler.cfg.limits.restock = undefined;
  f.world.limit = 20;
  await f.restore();
  await f.dispatch(16000);
  expect(f.service.view().rule).toMatchObject({
    id: f.rule,
    limit: 20,
    baseLimit: 20,
    used: 23,
    remaining: 0,
    status: "exhausted",
  });
  expect(f.db.get("restock.rule", {})).toMatchObject({ limit: 20, used: 23 });
  f.world.stock = 0;
  f.scheduler.cfg.limits.restock = { rule: randomUUID(), base: 20, total: 80 };
  await f.dispatch(20000);
  expect(f.receipts.size).toBe(1);
  expect(f.service.view().rule?.limit).toBe(20);
  f.scheduler.cfg.limits.restock = { rule: f.rule, base: 21, total: 80 };
  await expect(f.restore()).rejects.toThrow(/original restock limit/);
});

test("a counter jump or impossible stock is never substituted for a receipt", async () => {
  const f = setup();
  f.world.used = 5;
  await f.dispatch(0);
  expect(f.service.view().rule?.used).toBe(0);
  expect(f.service.view().batch).toBeNull();
  f.world.used = 0;
  f.world.dropReply = true;
  await f.dispatch(5000);
  const id = f.service.view().batch!.id;
  const good = f.receipts.get(id)!;
  for (const [i, change] of [
    { used: 5 },
    { stockAfter: 2 },
    { debited: 2 },
  ].entries()) {
    f.receipts.set(id, { ...good, ...change });
    await f.dispatch(10000 + i * 5000);
    expect(f.service.view().batch?.checking).toBe(true);
    expect(f.service.view().rule?.used).toBe(0);
  }
  f.receipts.set(id, good);
  await f.restore();
  await f.dispatch(30000);
  expect(f.service.view().rule?.used).toBe(3);
  expect(f.receipts.size).toBe(1);
  expect(f.service.view().batch).toBeNull();
});

test("pilot deposits and logging bound automatic restock before gathering or moving", async () => {
  const f = setup(),
    ledger = f.db.ledger;
  ledger.activate(
    "example",
    {},
    { deposits: { daily: 2, total: 6 }, logs: { daily: 1, total: 2 } },
  );
  f.adapter.world.inventory.oak_log = 0;
  const id = ledger.begin("other", "skill", {}, { logs: 1 });
  const find = vi.spyOn(f.adapter, "find");
  await f.dispatch(0);
  expect(f.service.view().batch?.reason).toContain("采木额度");
  expect(find).not.toHaveBeenCalled();
  ledger.finish(id);
  f.adapter.world.inventory.oak_log = 3;
  await f.dispatch(4000);
  expect(f.world.used).toBe(2);
  expect(ledger.usage("deposits")).toMatchObject({
    daily: 2,
    held: 0,
    total: 2,
  });
  await f.dispatch(8000);
  expect(f.service.view().batch).toBeNull();
  expect(f.service.view().note).toContain("入箱额度");
  expect(f.receipts.size).toBe(1);
  await f.dispatch(86400000);
  expect(f.world.used).toBe(3);
  expect(ledger.usage("deposits")).toMatchObject({
    daily: 1,
    held: 0,
    total: 3,
  });
});

test("failed local batch checkpoint rolls back both the attempt and the held quota", async () => {
  const f = setup();
  f.db.ledger.activate("example", {});
  const save = f.db.save.bind(f.db);
  const write = vi.spyOn(f.db, "save").mockImplementation((g) => {
    if (g.restock?.attempt) throw Error("storage unavailable");
    save(g);
  });
  await f.dispatch(0);
  expect(f.world.used).toBe(0);
  expect(f.service.view().batch).toMatchObject({
    checking: false,
    reason: "storage unavailable",
  });
  expect(f.db.ledger.pendingCount()).toBe(0);
  expect(f.db.ledger.usage("deposits").held).toBe(0);
  write.mockRestore();
  await f.dispatch(5000);
  expect(f.world.used).toBe(3);
  expect(f.receipts.size).toBe(1);
  expect(f.db.ledger.usage("deposits").total).toBe(3);
});
