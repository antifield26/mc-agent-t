import { randomUUID } from "node:crypto";
import { test, expect, vi } from "vitest";
import { config } from "../../packages/engine/config.ts";
import { Store } from "../../packages/engine/memory/store.ts";
import { MockAdapter } from "../../packages/engine/embodiment/mock.ts";
import { Scheduler } from "../../packages/engine/runtime/scheduler.ts";
import { createApi } from "../../apps/server/api.ts";
import { Exploration } from "../../packages/engine/runtime/exploration.ts";
import { deliver } from "../../packages/engine/runtime/orders.ts";
const token = "test-order-bridge-credential-for-unit-tests";
const chest = {
  world: "simulation",
  dimension: "overworld",
  at: { x: 0, y: 64, z: 0 },
};
const env = {
  ORDER_BRIDGE_TOKEN: token,
  ORDER_CHEST: JSON.stringify(chest),
  MC_WORLD: chest.world,
  WORK_ZONE: JSON.stringify({
    dimension: chest.dimension,
    min: { x: -4, y: 63, z: -4 },
    max: { x: 4, y: 68, z: 4 },
  }),
};
test("orders accept only local bridge requests and enforce identity scope even for administrators", async () => {
  const adapter = new MockAdapter(),
    db = new Store(":memory:"),
    s = new Scheduler(
      config({
        ...env,
        SHELTER_POLICY: JSON.stringify({
          buildZone: {
            dimension: "overworld",
            min: { x: -4, y: 63, z: -4 },
            max: { x: 1, y: 68, z: 4 },
          },
          supplyZone: {
            dimension: "overworld",
            min: { x: 2, y: 63, z: -4 },
            max: { x: 4, y: 68, z: 4 },
          },
          clearingBlocks: ["short_grass"],
          clearingLimit: 1,
        }),
      }),
      adapter,
      db,
    );
  const api = await createApi(s, "private-administrator-token");
  const owner = randomUUID(),
    other = randomUUID();
  const send = (
    id: string,
    text: string,
    secret = token,
    remoteAddress = "127.0.0.1",
    admin?: boolean,
    issuedAt?: number,
  ) =>
    api.inject({
      method: "POST",
      url: "/bridge/command",
      headers: { authorization: "Bearer " + secret },
      remoteAddress,
      payload: { owner: id, player: "TestOwner", text, admin, issuedAt },
    });
  try {
    expect(
      (await send(owner, "采集 8 根橡木原木", "private-administrator-token"))
        .statusCode,
    ).toBe(403);
    expect(
      (await send(owner, "采集 8 根橡木原木", token, "198.51.100.1"))
        .statusCode,
    ).toBe(403);
    for (const command of [
      "制作一把木镐",
      "采集 65 根橡木原木",
      "采集 -1 根橡木原木",
      "采集1块石头",
    ]) {
      const reply = await send(owner, command, token, "127.0.0.1", true);
      expect(reply.statusCode).toBe(200);
      expect(reply.json().message).toContain("圆石");
      expect(reply.json().message).toContain("64");
      expect(reply.json()).not.toHaveProperty("ack");
    }
    expect(s.goals.size).toBe(0);
    const created = await send(
      owner,
      "采集 8 根橡木原木",
      token,
      "127.0.0.1",
      true,
    );
    expect(created.json().message).toContain("#1 已受理");
    expect((await send(other, "查单 1")).json()).toEqual(
      (await send(other, "查单 12345")).json(),
    );
    expect((await send(owner, "查单 1")).json().message).toContain(
      "橡木原木 × 8",
    );
    const g = [...s.goals.values()][0];
    expect(g.order?.reserved).toBe(false);
    expect(() => s.control(g.id, "resume")).toThrow();
    expect(g.confirmed).toBe(true);
    const second = await send(owner, "采集1块圆石", token, "127.0.0.1", true);
    expect(second.json().message).toContain("#2 已受理");
    expect(s.goals.size).toBe(2);
    const request = "请帮我制作一个可以进出而且有灯的小屋";
    const command = (id: string, text: string, admin: boolean) =>
      send(id, text, token, "127.0.0.1", admin);
    expect((await send(owner, request)).json()).not.toHaveProperty("ack");
    expect((await command(owner, request, false)).json()).not.toHaveProperty(
      "ack",
    );
    expect(
      (await command(owner, "采集1块圆石", false)).json(),
    ).not.toHaveProperty("ack");
    for (const malformed of ["查单 abc", "补充 #3", "补充 abc 新要求"]) {
      expect((await command(owner, malformed, true)).json()).not.toHaveProperty(
        "ack",
      );
    }
    expect(s.goals.size).toBe(2);
    const shelter = (await command(owner, request, true)).json();
    expect(shelter.message).toContain("#3 庇护所");
    const building = s.goals.get(shelter.ack)!;
    expect(building.text).toBe(request);
    expect(building.shelter?.owner).toBe(owner);
    expect(building.confirmed).toBe(true);
    expect((await command(owner, "查单 #3", false)).json().message).toContain(
      "#3 庇护所",
    );
    const missing = (await command(other, "查单 #999", true)).json();
    expect((await command(other, "查单 #3", true)).json()).toEqual(missing);
    expect((await command(other, "补充 3 请用圆石", true)).json()).toEqual(
      missing,
    );
    expect((await command(owner, "补充 2 请用圆石", true)).json()).toEqual(
      missing,
    );
    expect(
      (await command(owner, "补充 3 请用圆石", false)).json().message,
    ).toContain("无法使用");
    const early = await command(owner, "补充 3 请用圆石", true);
    expect(early.statusCode).toBe(200);
    expect(early.json().message).toContain("当前不在等待补充");
    expect(building.shelter!.clarifications).toEqual([]);
    building.state = "paused";
    building.shelter!.waiting = "input";
    building.shelter!.waitingSince = 2000;
    const revision = building.shelter!.revision;
    const stale = await send(
      owner,
      "补充 #3 请用木板",
      token,
      "127.0.0.1",
      true,
      1999,
    );
    expect(stale.json().message).toContain("原单已更新");
    expect(building.shelter!.revision).toBe(revision);
    const revised = await command(owner, "补充 #3 请用圆石", true);
    expect(revised.json().message).toContain("#3 庇护所");
    expect(building.shelter!.revision).toBe(revision + 1);
    expect(building.shelter!.clarifications).toEqual(["请用圆石"]);
    expect(
      (await command(owner, "补充 3 请用圆石", true)).json().message,
    ).toContain("#3 庇护所");
    expect(building.shelter!.revision).toBe(revision + 1);
    expect((await command(owner, "查单 3", true)).json().message).toContain(
      "#3 庇护所",
    );
    expect(s.goals.size).toBe(3);
    const ack = (id: string) =>
      api.inject({
        method: "POST",
        url: "/bridge/ack",
        headers: { authorization: "Bearer " + token },
        payload: { id: building.id, owner: id, status: "sent" },
      });
    const sent = () =>
      db
        .history(building.id)
        .filter(
          (event) =>
            event.kind === "shelter.notification" &&
            (event.detail as { status: string }).status === "sent",
        );
    await ack(other);
    expect(sent()).toHaveLength(0);
    await ack(owner);
    expect(sent()).toHaveLength(1);

    // Loading another save must not serve its legacy commands, even to
    // the same authenticated player, or link an ack to a foreign goal.
    g.world = "other-save";
    g.order!.chest = { ...g.order!.chest, world: g.world };
    building.world = "other-save";
    building.state = "paused";
    building.shelter!.waiting = "site";
    expect((await command(owner, "查单 #1", true)).json()).toEqual(missing);
    expect((await command(owner, "查单 #3", true)).json()).toEqual(missing);
    expect((await command(owner, "补充 3 改用木板", true)).json()).toEqual(
      missing,
    );
    await ack(owner);
    expect(sent()).toHaveLength(1);
    expect(building.state).toBe("paused");
  } finally {
    await api.close();
    await s.close();
    db.close();
  }
});
test("a reopened database retains other saves without importing their queued work into this session", async () => {
  const store = new Store(":memory:");
  const old = new Scheduler(config(env), new MockAdapter(), store);
  const g = await old.submit("采集1块圆石", { owner: randomUUID() });
  g.order!.reserved = true;
  store.save(g);
  await old.close();
  const next = new Scheduler(
    config({ MC_WORLD: "new-save" }),
    new MockAdapter("new-save"),
    store,
  );
  try {
    expect(next.goals.has(g.id)).toBe(false);
    expect(next.workView().eligible).toEqual([]);
    next.emergency();
    expect(store.goal(g.id)).toEqual(JSON.parse(JSON.stringify(g)));
  } finally {
    await next.close();
    store.close();
  }
});

test("a matching receipt retires only its own interrupted approach in the settlement transaction", async () => {
  const adapter = new MockAdapter(),
    db = new Store(":memory:"),
    s = new Scheduler(config(env), adapter, db);
  const signal = AbortSignal.timeout(5000);
  try {
    adapter.start();
    adapter.world.at = { x: 2, y: 64, z: 0 };
    adapter.set(chest.at, "chest");
    const trips = (s.skills.exploration = new Exploration(
      db,
      adapter,
      s.skills,
      s.cfg.zone!,
      "orders",
    ));
    const g = await s.submit("采集 2 块圆石", { owner: randomUUID() });
    const other = await s.submit("采集 2 块圆石", { owner: randomUUID() });
    vi.spyOn(s.skills, "walk").mockRejectedValueOnce(
      Error("interrupted last step"),
    );
    await expect(
      trips.approach(g.id, chest.at, true, true, signal),
    ).rejects.toThrow("last step");
    const interrupted = trips.known(chest.at);
    expect(interrupted?.trip?.pending).toEqual({ x: 1, y: 64, z: 0 });
    const receipt = (goal: typeof g) =>
      Response.json({
        ...chest,
        status: "delivered",
        id: goal.id,
        owner: goal.order!.owner,
        item: "cobblestone",
        count: 2,
        debited: 2,
        deposited: 2,
        time: Date.now(),
      });
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(receipt(other))
      .mockResolvedValueOnce(Response.json({ status: "full" }))
      .mockImplementationOnce(async () => {
        db.db.exec(
          "CREATE TEMP TRIGGER reject_saved_receipt BEFORE INSERT ON goals BEGIN SELECT RAISE(ABORT,'save interrupted'); END;",
        );
        return receipt(g);
      })
      .mockResolvedValueOnce(receipt(g));
    vi.stubGlobal("fetch", fetcher);
    const finish = (goal: typeof g) =>
      deliver(s, goal, adapter.snapshot(), signal);
    await finish(other);
    expect(trips.known(chest.at)).toEqual(interrupted);
    await expect(finish(g)).rejects.toThrow("腾出");
    expect(trips.known(chest.at)).toEqual(interrupted);
    await expect(finish(g)).rejects.toThrow("save interrupted");
    expect(trips.known(chest.at)).toEqual(interrupted);
    db.db.exec("DROP TRIGGER reject_saved_receipt");
    await finish(g);
    expect(fetcher.mock.calls.at(-1)?.[0]).toMatch(/\/receipt$/);
    expect(g.order?.receipt?.deposited).toBe(2);
    expect(trips.known(chest.at)?.trip).toBeUndefined();
    expect(db.history(g.id).some((e) => e.kind === "route.arrived")).toBe(
      false,
    );
    expect(db.ledger.pending(g.id)).toHaveLength(0);
  } finally {
    vi.unstubAllGlobals();
    await s.close();
    db.close();
  }
});

test("ambiguous delivery remains reserved, only permits receipt lookup and rejects wrong quantities", async () => {
  const adapter = new MockAdapter(),
    db = new Store(":memory:"),
    s = new Scheduler(config(env), adapter, db);
  const fetcher = vi.fn();
  vi.stubGlobal("fetch", fetcher);
  try {
    const g = await s.submit("采集 3 块圆石", {
      owner: randomUUID(),
    });
    g.confirmed = true;
    g.state = "paused";
    g.order!.attempted = true;
    g.order!.reserved = true;
    const world = {
      ...adapter.snapshot(),
      world: chest.world,
      dimension: chest.dimension,
    };
    const signal = AbortSignal.timeout(5000);
    fetcher.mockResolvedValueOnce(Response.json({ status: "review" }));
    await expect(deliver(s, g, world, signal)).rejects.toThrow("待核对");
    fetcher.mockResolvedValueOnce(
      Response.json({
        status: "delivered",
        id: g.id,
        owner: g.order!.owner,
        item: "cobblestone",
        count: 3,
        debited: 2,
        deposited: 2,
        time: Date.now(),
        ...chest,
      }),
    );
    await expect(deliver(s, g, world, signal)).rejects.toThrow("待核对");
    expect(
      fetcher.mock.calls.every(([url]) => String(url).endsWith("/receipt")),
    ).toBe(true);
    expect(g.order?.receipt).toBeUndefined();
    expect(() => s.control(g.id, "cancel")).toThrow();
  } finally {
    vi.unstubAllGlobals();
    await s.close();
    db.close();
  }
});
test("operator can resume an approved legacy path failure only before delivery", async () => {
  const db = new Store(":memory:"),
    s = new Scheduler(config(env), new MockAdapter(), db);
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue(Response.json({ status: "offline" })),
  );
  try {
    const g = await s.submit("采集1块圆石", {
      owner: randomUUID(),
    });
    g.state = "failed";
    g.confirmed = false;
    g.reason = "Took to long to decide path to goal!";
    expect(() => s.control(g.id, "resume")).toThrow();
    g.confirmed = true;
    g.order!.attempted = true;
    expect(() => s.control(g.id, "resume")).toThrow();
    g.order!.attempted = false;
    g.order!.reserved = true;
    const resumed = s.control(g.id, "resume");
    expect(resumed).toMatchObject({
      id: g.id,
      confirmed: true,
      state: "queued",
      order: { number: 1, reserved: false },
    });
    expect(s.goals.size).toBe(1);
  } finally {
    await s.close();
    vi.unstubAllGlobals();
    db.close();
  }
});
test.each(["full", "delivered"])(
  "a failed local save keeps the original deposit and quota pending for %s",
  async (outcome) => {
    const db = new Store(":memory:"),
      adapter = new MockAdapter(),
      s = new Scheduler(config(env), adapter, db);
    try {
      db.ledger.activate("test-deposit", { world: chest.world });
      const g = await s.submit("采集 2 块圆石", { owner: randomUUID() });
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => {
          // Simulate a storage failure exactly as the server reply is being settled.
          db.db.exec(
            "CREATE TEMP TRIGGER fail_goal_save BEFORE INSERT ON goals BEGIN SELECT RAISE(ABORT,'interrupted save'); END;",
          );
          return Response.json(
            outcome === "full"
              ? { status: outcome }
              : {
                  status: "delivered",
                  id: g.id,
                  owner: g.order!.owner,
                  item: "cobblestone",
                  count: 2,
                  debited: 2,
                  deposited: 2,
                  time: Date.now(),
                  ...chest,
                },
          );
        }),
      );
      const world = {
        ...adapter.snapshot(),
        world: chest.world,
        dimension: chest.dimension,
        at: chest.at,
      };
      await expect(
        deliver(s, g, world, AbortSignal.timeout(3000)),
      ).rejects.toThrow("interrupted save");
      expect(g.order?.attempted).toBe(true);
      expect(g.order?.receipt).toBeUndefined();
      expect(
        db.goals().find((goal) => goal.id === g.id)?.order?.attempted,
      ).toBe(true);
      expect(db.ledger.pending(g.id)).toHaveLength(1);
      expect(db.ledger.usage("deposits").held).toBe(2);
    } finally {
      db.db.exec("DROP TRIGGER IF EXISTS fail_goal_save");
      await s.close();
      vi.unstubAllGlobals();
      db.close();
    }
  },
);

test.each(["待采集 · 等待材料", "待交付 · 请腾出交付箱后恢复"])(
  "a stock order rechecks its target when a player fills the chest during %s",
  async (reason) => {
    const db = new Store(":memory:"),
      adapter = new MockAdapter(),
      s = new Scheduler(config(env), adapter, db);
    const requests: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        const path = new URL(url).pathname;
        requests.push(path);
        return Response.json(
          path === "/capacity"
            ? { status: "observed", stock: 2, space: 0 }
            : { status: "offline" },
        );
      }),
    );
    try {
      const g = await s.submit("备两把石镐", {
        owner: randomUUID(),
        intent: { kind: "obtain", item: "stone_pickaxe", count: 2 },
        stockTarget: 2,
      });
      g.state = "paused";
      g.reason = reason;
      db.save(g);
      s.start();
      await vi.waitFor(() => expect(g.state).toBe("succeeded"), {
        timeout: 3500,
      });
      expect(g.order?.stockObserved).toBe(2);
      expect(requests).not.toContain("/deliver");
      expect(db.ledger.pending(g.id)).toHaveLength(0);
    } finally {
      await s.close();
      vi.unstubAllGlobals();
      db.close();
    }
  },
);
test("enabled orders require a destination inside the authorized world and zone", () => {
  expect(() => config({ ...env, MC_WORLD: "other" })).toThrow(
    "world and work zone",
  );
  expect(() => config({ ...env, WORK_ZONE: undefined })).toThrow(
    "world and work zone",
  );
});

test("restock authorization requires the operator token and the exact saved rule", async () => {
  const db = new Store(":memory:");
  const scheduler = new Scheduler(
    config({ ...env, ADAPTER: "minecraft" }),
    new MockAdapter(),
    db,
  );
  const operator = "private-administrator-token";
  const api = await createApi(scheduler, operator);
  const send = (url: string, payload: unknown, secret = operator) =>
    api.inject({
      method: "POST",
      url,
      payload: JSON.stringify(payload),
      headers: {
        authorization: "Bearer " + secret,
        "content-type": "application/json",
      },
    });
  try {
    const parameters = { threshold: 4, target: 8, limit: 12 };
    expect((await send("/api/restock", parameters, token)).statusCode).toBe(
      401,
    );
    expect(
      (await send("/api/restock", { ...parameters, target: 4 })).statusCode,
    ).toBe(400);
    const created = await send("/api/restock", parameters);
    expect(created.statusCode).toBe(200);
    expect(created.json().rule).toMatchObject({
      status: "authorizing",
      used: 0,
      remaining: 12,
    });
    expect(
      (await send("/api/restock/" + randomUUID() + "/revoke", {})).statusCode,
    ).toBe(409);
    expect(scheduler.restock.view().rule?.status).toBe("authorizing");
    expect(scheduler.goals.size).toBe(0);
  } finally {
    await api.close();
    await scheduler.close();
    db.close();
  }
});

test("a paused collection order wakes for an accessible cobblestone block", async () => {
  const db = new Store(":memory:"),
    adapter = new MockAdapter();
  const s = new Scheduler(config(env), adapter, db);
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ status: "unavailable" })),
  );
  try {
    const g = await s.submit("采集1块圆石", {
      owner: randomUUID(),
      intent: { kind: "obtain", item: "cobblestone", count: 1 },
    });
    g.state = "paused";
    g.reason = "待采集 · 等待作业区内的材料";
    db.save(g);
    adapter.world.inventory.wooden_pickaxe = 1;
    adapter.set({ x: 2, y: 64, z: 0 }, "cobblestone");
    s.start();
    await vi.waitFor(
      () => expect(adapter.world.inventory.cobblestone).toBe(1),
      { timeout: 3000 },
    );
  } finally {
    await s.close();
    vi.unstubAllGlobals();
    db.close();
  }
});

test("reset preserves an active restock batch until explicit resume and a fresh stock observation", async () => {
  const db = new Store(":memory:"),
    adapter = new MockAdapter();
  const cfg = config({ ...env, ADAPTER: "minecraft", SESSION_MODE: "always" });
  const rule = randomUUID();
  db.set("restock.rule", {
    id: rule,
    chest,
    zone: cfg.zone,
    phase: "active",
    threshold: 2,
    target: 4,
    limit: 4,
    used: 0,
    replenishing: true,
  });
  const s = new Scheduler(cfg, adapter, db);
  const observe = vi.fn(async () =>
    Response.json({
      status: "active",
      stock: 4,
      space: 64,
      used: 0,
      pending: false,
      carried: 0,
      accessible: true,
      reachable: true,
    }),
  );
  vi.stubGlobal("fetch", observe);
  try {
    const g = await s.submit("背包");
    g.restock = { rule, allocated: 0 };
    g.state = "paused";
    g.reason = "等待共用箱腾出原木容量";
    db.save(g);
    s.emergency();
    s.reset();
    s.restock.tick();
    await vi.waitFor(() => expect(s.restock.view().stock).toBe(4));
    expect(g.state).toBe("paused");
    expect(g.emergencyHold).toBe(true);
    expect(s.restock.view().batch?.canResume).toBe(true);
    s.control(g.id, "resume");
    expect(s.restock.view().batch?.canResume).toBe(false);
    s.start();
    await vi.waitFor(() => expect(g.state).toBe("succeeded"), {
      timeout: 3500,
    });
    expect(observe.mock.calls.length).toBeGreaterThan(1);
  } finally {
    await s.close();
    vi.unstubAllGlobals();
    db.close();
  }
});
