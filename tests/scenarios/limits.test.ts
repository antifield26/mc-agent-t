import { randomUUID } from "node:crypto";
import { afterEach, expect, test, vi } from "vitest";
import { createApi } from "../../apps/server/api.ts";
import { Scheduler } from "../../packages/engine/runtime/scheduler.ts";
import { MockAdapter } from "../../packages/engine/embodiment/mock.ts";
import { config } from "../../packages/engine/config.ts";
import {
  dutyBudget,
  policyVersion,
} from "../../packages/engine/cognition/patrol.ts";
import { limits, type Resource } from "../../packages/engine/limits.ts";
import { Store } from "../../packages/engine/memory/store.ts";

const world = "simulation",
  version = "camp";
const zone = {
  dimension: "overworld",
  min: { x: -20, y: 60, z: -20 },
  max: { x: 20, y: 70, z: 20 },
};
const pilot = { version, world, center: { x: 0, y: 64, z: 0 } };
const patrol = {
  world,
  id: "watch",
  zone,
  supplyZone: zone,
  routes: [],
  limits: { torch: 3, cobblestone: 4, berryBushes: 2 },
  provision: {
    harvest: { oak_log: 3, coal: 0 },
    craftTorch: true,
    prepareTools: true,
  },
};
const env = {
  MC_WORLD: world,
  SESSION_MODE: "dynamic",
  ORDER_BRIDGE_TOKEN: randomUUID(),
  SPAWN_PILOT: JSON.stringify(pilot),
  PATROL_POLICY: JSON.stringify(patrol),
  PILOT_SITE_REVIEW: "true",
  CAMP_HANDOFF: "true",
  CAMP_GARDEN: "true",
  SELF_CARE: "true",
  ORDER_CHEST: JSON.stringify({
    world,
    at: pilot.center,
    dimension: zone.dimension,
  }),
};
const resources = Object.fromEntries(
  Object.entries(limits).map(([k, [d, t]]) => [
    k,
    { daily: d * 2, total: t * 4 },
  ]),
);
const policy = {
  pilot: {
    version,
    resources,
    review: { daily: 6, total: 36 },
    garden: { daily: 8, total: 64 },
  },
  patrol: {
    id: patrol.id,
    limits: { berryBushes: 8, torch: 12 },
    harvest: { oak_log: 12 },
  },
  restock: { rule: randomUUID(), base: 24, total: 96 },
};
function from(input: unknown) {
  return config({ ...env, GAME_LIMITS: JSON.stringify(input) });
}
const opened: Store[] = [];
function setup() {
  const db = new Store(":memory:");
  opened.push(db);
  db.ledger.activate(version, pilot);
  return db;
}
afterEach(() => {
  vi.useRealTimers();
  for (const db of opened.splice(0)) db.close();
});
test("a quota change preserves authority, policy hashes and unrelated ceilings", () => {
  const before = config(env),
    after = from(policy);
  expect(after.pilot).toEqual(before.pilot);
  expect(after.patrol).toEqual(before.patrol);
  expect(policyVersion(before.patrol!)).toBe(policyVersion(after.patrol!));
  expect(before.limits.review).toEqual({ daily: 3, total: 9 });
  expect(before.limits.garden).toEqual({ daily: 4, total: 16 });
  expect(after.limits.review).toEqual(policy.pilot.review);
  expect(after.limits.garden).toEqual(policy.pilot.garden);
  expect(after.limits.patrol?.harvest).toEqual({ oak_log: 12, coal: 0 });
  expect(after.limits.restock).toEqual(policy.restock);
  for (const [kind, n] of [
    ["food", 8],
    ["light", 12],
    ["road", 4],
  ] as const)
    expect(
      dutyBudget(after.patrol!, kind, [], after.limits.patrol?.limits)
        .remaining,
    ).toBe(n);
  expect(
    from({ pilot: { version, resources: { coal: { daily: 1, total: 2 } } } })
      .limits.resources.logs,
  ).toBeUndefined();
});
test.each([
  { pilot: { version: "other", resources } },
  { pilot: { version, resources: { log: { daily: 1, total: 4 } } } },
  { pilot: { version, resources: { logs: { daily: 7, total: 6 } } } },
  { pilot: { version, resources: { logs: { daily: 0, total: 1 } } } },
  { pilot: { version, review: { daily: 1.5, total: 2 } } },
  { pilot: { version, garden: { daily: 4, total: 4097 } } },
  { pilot: { version, garden: { daily: 65, total: 72 } } },
  { patrol: { id: "different", limits: { torch: 7 } } },
  { patrol: { id: "watch", harvest: { coal: 3 } } },
  { patrol: { id: "watch", limits: { cobblestone: 0 } } },
  { restock: { ...policy.restock, total: 24 } },
  { restock: { ...policy.restock, rule: "*" } },
  { restock: { ...policy.restock, threshold: 1 } },
  { garden: { daily: 1, total: 3 } },
])("unknown, invalid or unbound overrides fail closed %#", (bad) =>
  expect(() => from(bad)).toThrow(),
);
test("limits never enable disabled functionality", () => {
  for (const key of [
    "PILOT_SITE_REVIEW",
    "CAMP_GARDEN",
    "SPAWN_PILOT",
    "ORDER_CHEST",
    "PATROL_POLICY",
  ]) {
    expect(() =>
      config({ ...env, [key]: undefined, GAME_LIMITS: JSON.stringify(policy) }),
    ).toThrow();
  }
});
test.each(Object.keys(limits) as Resource[])(
  "preserves charges, holds and manual credit for %s",
  (r) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-01T15:59:59Z"));
    const b = setup().ledger,
      [d, t] = limits[r];
    b.topUp(r, 3, "one");
    const old = b.begin("g", "skill", {}, { [r]: d });
    expect(() => b.begin("g", "skill", {}, { [r]: 1 })).toThrow();
    b.activate(version, pilot, from(policy).limits.resources);
    b.finish(b.begin("a", "skill", {}, { [r]: d }));
    expect(() => b.begin("g", "skill", {}, { [r]: 1 })).toThrow();
    vi.advanceTimersByTime(2000);
    expect(b.usage(r)).toMatchObject({
      held: d,
      daily: d,
      total: 2 * d,
      dailyLimit: d * 2,
      totalLimit: 4 * t + 3,
    });
    b.finish(old);
    expect(b.topUp(r, 3, "one")).toBe(false);
    let remaining = 4 * t + 3 - 2 * d;
    while (remaining > 0) {
      const n = Math.min(2 * d, remaining);
      b.finish(b.begin("fill", "skill", {}, { [r]: n }));
      remaining -= n;
      vi.advanceTimersByTime(86400000);
    }
    expect(() => b.begin("extra", "skill", {}, { [r]: 1 })).toThrow();
    b.activate(version, pilot);
    expect(b.usage(r)).toMatchObject({
      total: t * 4 + 3,
      dailyLimit: d,
      totalLimit: t + 3,
    });
    expect(() => b.begin("extra", "skill", {}, { [r]: 1 })).toThrow();
  },
);
test("a caught nested failure does not leak an action or the placement part of a repair", () => {
  const db = setup(),
    b = db.ledger;
  b.atomic(() => {
    b.finish(b.begin("first", "skill", {}, { road: 4 }));
    expect(() =>
      b.begin("second", "skill", {}, { placement: 1, road: 1 }),
    ).toThrow();
    expect(() =>
      b.begin("third", "skill", {}, { torches: 1 }, () => {
        throw Error("checkpoint");
      }),
    ).toThrow();
    b.topUp("stone", 2, "manual");
  });
  expect(b.usage("road").total).toBe(4);
  expect(b.usage("placement").total).toBe(0);
  expect(b.usage("torches").total).toBe(0);
  expect(b.usage("stone").totalLimit).toBe(98);
  expect(b.pending()).toEqual([]);
  expect(db.db.prepare("select count(*) as n from actions").get()?.n).toBe(2);
});
test("unrelated IDs and interrupted actions cannot be settled or reused as a top up", () => {
  const b = setup().ledger;
  const x = b.begin("x", "skill", { resource: "road", amount: 1 }, { road: 1 });
  expect(() => b.topUp("road", 1, x)).toThrow();
  b.finish(x, 0);
  expect(() => b.topUp("road", 1, x)).toThrow();
  expect(() => b.finish(x, 1)).toThrow();
  expect(() => b.finish("missing", 1)).toThrow();
  const walk = b.begin("z", "guide.move", {}, {});
  b.interruptGuide("z");
  expect(() => b.finish(walk)).toThrow();
  expect(b.topUp("road", 1, "add")).toBe(true);
  expect(() => b.finish("add", 1)).toThrow();
  expect(b.usage("road").totalLimit).toBe(13);
});
test("a clock rollback cannot release a future charge as new daily capacity", () => {
  vi.useFakeTimers();
  const b = setup().ledger;
  b.finish(b.begin("a", "skill", {}, { road: 4 }));
  vi.setSystemTime(Date.now() - 86400000);
  expect(() => b.begin("b", "skill", {}, { road: 1 })).toThrow();
});

test("the read-only admin summary distinguishes credit and holds, never waking a worker or returning private evidence", async () => {
  const db = new Store(":memory:");
  opened.push(db);
  const a = new MockAdapter(),
    token = randomUUID(),
    cfg = config({
      ...env,
      GAME_LIMITS: JSON.stringify(policy),
      MAX_STEPS: "800",
      GOAL_TIMEOUT_MS: "1800000",
      PATROL_MODEL_CALLS: "96",
      PATROL_MODEL_TOKENS: "200000",
      RATION_POLICY: JSON.stringify({ floor: 4, daily: 8, total: 48 }),
    });
  const s = new Scheduler(cfg, a, db),
    api = await createApi(s, token);
  const headers = { authorization: "Bearer " + token };
  try {
    const url = "/api/limits";
    for (const req of [
      {},
      { headers: { authorization: "Bearer " + env.ORDER_BRIDGE_TOKEN } },
    ])
      expect((await api.inject({ url, ...req })).statusCode).toBe(401);
    const payload = { requestId: randomUUID(), resource: "logs", amount: 3 };
    const add = (body: typeof payload) =>
      api.inject({
        url: "/api/pilot/allowance",
        method: "POST",
        payload: body,
        headers,
      });
    expect((await add(payload)).statusCode).toBe(200);
    expect((await add(payload)).statusCode).toBe(200);
    expect(
      (await add({ ...payload, amount: 4 })).statusCode,
    ).toBeGreaterThanOrEqual(400);
    expect(
      db.history().filter((e) => e.kind === "pilot.allowance"),
    ).toHaveLength(1);
    const hold = db.ledger.begin(
      "unpublished",
      "test",
      { secret: "sensitive" },
      { logs: 1 },
    );
    const result = await api.inject({ url, headers });
    expect(result.statusCode).toBe(200);
    expect(result.body).not.toContain("sensitive");
    expect(result.body).not.toContain(hold);
    expect(result.body).not.toContain(env.ORDER_BRIDGE_TOKEN);
    expect(result.json()).toMatchObject({
      pilot: {
        version,
        pending: 1,
        resources: {
          logs: {
            held: 1,
            daily: 1,
            dailyLimit: 48,
            total: 1,
            totalLimit: 195,
            configured: 192,
            extra: 3,
          },
        },
      },
      review: { enabled: true, limits: policy.pilot.review },
      garden: { enabled: true, limits: policy.pilot.garden, used: null },
      rations: {
        policy: { floor: 4, daily: 8, total: 48 },
        lastObserved: null,
      },
      restock: null,
      patrol: {
        id: patrol.id,
        limits: {
          limits: { torch: 12, cobblestone: 4, berryBushes: 8 },
          harvest: { oak_log: 12, coal: 0 },
        },
      },
      model: { limits: { calls: 96, tokens: 200000 } },
      task: { maxSteps: 800, timeoutMs: 1800000 },
    });
    expect(Object.keys(result.json().pilot.resources)).toHaveLength(11);
    expect(a.snapshot().online).toBe(false);
  } finally {
    await api.close();
    await s.close();
  }
});
