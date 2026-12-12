import {
  baseline,
  observedCancelledDig,
} from "../../packages/engine/runtime/action-recovery.ts";
import { Scheduler } from "../../packages/engine/runtime/scheduler.ts";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { Store } from "../../packages/engine/memory/store.ts";
import { type Goal, inside } from "../../packages/engine/contracts.ts";
import { Library } from "../../packages/engine/learning/library.ts";
import { Registry } from "../../packages/engine/runtime/skills.ts";
import { MockAdapter } from "../../packages/engine/embodiment/mock.ts";
import { Exploration } from "../../packages/engine/runtime/exploration.ts";
import { protectedSite } from "../../packages/engine/cognition/assets.ts";
import { config } from "../../packages/engine/config.ts";
const zone = config({}).zone!,
  p = (x: number, z: number) => ({ x, y: 64, z });
const dbs: Store[] = [];
function database() {
  const db = new Store(":memory:");
  dbs.push(db);
  return db;
}
afterEach(() => {
  vi.useRealTimers();
  for (const db of dbs.splice(0)) db.close();
});
test("shared limits hold unresolved actions across Beijing midnight and charge partial receipts once", () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-09T15:59:59Z"));
  const { ledger } = database();
  ledger.activate("v8", { world: "fixture" });
  const a = ledger.begin("delivery", "order.deposit", {}, { deposits: 6 });
  expect(() =>
    ledger.begin("restock", "restock.deposit", {}, { deposits: 3 }),
  ).toThrow("额度");
  vi.setSystemTime(new Date("2026-12-09T16:00:01Z"));
  expect(ledger.usage("deposits")).toMatchObject({
    daily: 6,
    total: 6,
    held: 6,
  });
  ledger.finish(a, 4);
  ledger.finish(a, 4);
  expect(() => ledger.finish(a, 3)).toThrow();
  expect(ledger.usage("deposits")).toMatchObject({
    daily: 0,
    total: 4,
    held: 0,
  });
  const b = ledger.begin("road", "place", {}, { placement: 4, road: 4 });
  ledger.finish(b);
  expect(() =>
    ledger.begin("road", "place", {}, { placement: 1, road: 1 }),
  ).toThrow();
  expect(ledger.usage("placement").total).toBe(4);
  ledger.topUp("road", 5, "restock-limits");
  ledger.topUp("road", 5, "restock-limits");
  expect(() => ledger.topUp("road", 6, "restock-limits")).toThrow();
  expect(ledger.usage("road")).toMatchObject({ dailyLimit: 4, totalLimit: 17 });
  expect(() => ledger.activate("v8", { world: "other" })).toThrow();
});
test("an interrupted dig requires the original intact block, stable yield count and fresh observation", () => {
  const a = new MockAdapter(),
    at = p(1, 0);
  a.start();
  a.world.at = p(0, 0);
  a.set(at, "oak_log");
  const e = baseline(
    a,
    { id: "collectBlock", args: { at, block: "oak_log" } },
    a.snapshot(),
  );
  expect(observedCancelledDig(a, e, 3000)).toBe(false);
  e.cancelledDigAt = 1000;
  expect(observedCancelledDig(a, e, 2000)).toBe(false);
  expect(observedCancelledDig(a, e, 3000)).toBe(true);
  a.world.inventory.oak_log = (a.world.inventory.oak_log ?? 0) + 1;
  expect(observedCancelledDig(a, e, 3000)).toBe(false);
  a.set(at, "air");
  expect(observedCancelledDig(a, e, 3000)).toBe(false);
  a.close();
});
test("interrupting a follow preserves unrelated commitments and rollback keeps both journals intact", () => {
  const db = database(),
    ledger = db.ledger;
  ledger.begin("escort", "aid.follow", { session: "a" }, {});
  ledger.begin("delivery", "order.deposit", { receipt: "b" }, {});
  expect(() =>
    ledger.atomic(() => {
      ledger.interruptFollow("escort");
      throw Error("interruption");
    }),
  ).toThrow();
  expect(ledger.pending("escort")).toHaveLength(1);
  ledger.atomic(() => ledger.interruptFollow("escort"));
  expect(ledger.pending("escort")).toHaveLength(0);
  expect(ledger.pending("delivery")).toHaveLength(1);
});
test("64 complete actions survive more than 500 intervening records, reject 65 and wrong outcome", async () => {
  const db = database(),
    lib = new Library(db);
  const g: Goal = {
    id: "source",
    intent: { kind: "obtain", item: "oak_log", count: 1 },
    confirmed: true,
    priority: 50,
    state: "succeeded",
    created: 1,
    updated: 1,
    steps: 64,
    elapsed: 1,
    text: "原木",
    actor: "operator",
    reason: "完成",
  };
  db.save(g);
  db.log(
    "skill.ok",
    { id: "collectBlock", args: { block: "oak_log", at: p(-6, 9) } },
    g.id,
  );
  for (let i = 0; i < 550; i++) db.log("observed", {}, g.id);
  for (let i = 1; i < 64; i++)
    db.log("skill.ok", { id: "getInventory", args: {} }, g.id);
  db.log("goal.succeeded", {}, g.id);
  expect(await lib.learn("supply", g.id, zone)).toBe(1);
  expect(lib.load("supply", 1)[0].id).toBe("collectBlock");
  db.log("skill.ok", { id: "getStatus", args: {} }, g.id);
  db.log("goal.succeeded", {}, g.id);
  g.steps++;
  db.save(g);
  await expect(lib.learn("supply", g.id, zone)).rejects.toThrow("64");
  const other = { ...g, id: "incorrect", steps: 1 };
  db.save(other);
  db.log("skill.ok", { id: "getInventory", args: {} }, other.id);
  await expect(lib.learn("supply", other.id, zone)).rejects.toThrow(
    "original goal",
  );
  expect(lib.active().supply).toBe(1);
});
test("schema 7 takeover keeps original receipts, review and manual stops across two opens", () => {
  const dir = mkdtempSync(join(tmpdir(), "mc-migration-")),
    file = join(dir, "agent.sqlite");
  try {
    const old = new DatabaseSync(file);
    old.exec(
      "CREATE TABLE goals(id TEXT PRIMARY KEY,json TEXT); CREATE TABLE events(id INTEGER PRIMARY KEY,time INTEGER,goal TEXT,kind TEXT,detail TEXT); CREATE TABLE settings(key TEXT PRIMARY KEY,json TEXT); PRAGMA user_version=7",
    );
    for (const g of [
      { id: "unclear", state: "running", intent: { kind: "base" } },
      {
        id: "manual",
        state: "paused",
        reason: "管理员已暂停",
        intent: { kind: "base" },
      },
      { id: "box", state: "running", order: { attempted: true } },
    ])
      old.prepare("INSERT INTO goals VALUES(?,?)").run(g.id, JSON.stringify(g));
    old.close();
    for (let i = 0; i < 2; i++) {
      const db = new Store(file);
      try {
        expect(db.goal("unclear")).toMatchObject({
          state: "paused",
          legacyReview: true,
        });
        expect(db.goal("manual")?.reason).toBe("管理员已暂停");
        expect(db.goal("box")?.receiptAction).toBe("v7/box");
        expect(db.ledger.pending("box")).toHaveLength(1);
      } finally {
        db.close();
      }
    }
  } finally {
    rmSync(dir, { recursive: true });
  }
});
test.each(["offline", "stale"])(
  "cross-duty %s choice falls back to current eligible work",
  async (mode) => {
    const db = database(),
      a = new MockAdapter(),
      s = new Scheduler(config({}), a, db);
    try {
      const first = await s.submit("背包"),
        other = await s.submit("物资", {
          intent: { kind: "obtain", item: "oak_log", count: 1 },
        });
      const queue = [first, other];
      let generation = 0;
      vi.spyOn(s.llm, "status").mockReturnValue({
        configured: mode === "stale",
        model: "fixture",
        verified: null,
      });
      vi.spyOn(s.llm, "chooseDuty").mockImplementation(async () => {
        generation++;
        return {
          value: { key: other.id, reason: "原先选择" },
          model: "fixture",
        };
      });
      const choice = await s.patrol.chooseWork(queue, queue, () => ({
        queue,
        peers: queue,
        fingerprint: String(generation),
      }));
      expect(choice).toBe(first);
      expect(db.get("work.lastDecision", {})).toMatchObject({
        source: "local",
        selected: first.id,
      });
    } finally {
      await s.close();
    }
  },
);
test("insufficient placement quota leaves both duty journal and world untouched", async () => {
  const a = new MockAdapter(),
    db = database();
  db.ledger.activate("pilot", {});
  a.start();
  a.world.inventory.torch = 1;
  db.ledger.begin("prior", "reserve", {}, { torches: 4 });
  const dispatch = vi.fn(),
    registry = new Registry(a, db, zone);
  await expect(
    registry.run(
      { id: "placeBlock", args: { at: p(1, 1), item: "torch" } },
      AbortSignal.timeout(2000),
      true,
      "test",
      undefined,
      async () => dispatch,
    ),
  ).rejects.toThrow("额度");
  expect(dispatch).not.toHaveBeenCalled();
  expect(a.blockAt(p(1, 1))).toBe("air");
  expect(db.ledger.usage("placement").total).toBe(0);
});
test("circle and protected footprint include intermediate cells, uncertain blocks and four-block buffer", () => {
  const a = new MockAdapter(),
    z = { ...zone, circle: { x: 0, z: 0, radius: 10 } };
  expect(inside(p(6, 8), z)).toBe(true);
  expect(inside(p(7, 8), z)).toBe(false);
  a.set(p(-4, 0), "oak_fence_gate");
  expect(protectedSite(a, z, [], p(0, 0), p(3, 2), () => false)).toContain(
    "oak_fence_gate",
  );
  expect(
    protectedSite(a, z, [], p(1, 0), p(3, 2), () => false),
  ).toBeUndefined();
  a.set(p(0, 0), "barrel");
  expect(protectedSite(a, z, [], p(1, 0), p(3, 2), () => false)).toContain(
    "barrel",
  );
});
test("observed U detour can begin away from destination and only a fully walked direction is learned", async () => {
  const a = new MockAdapter(),
    db = database();
  a.start();
  const start = p(0, 0),
    target = p(2, 0);
  const allowed = [
    start,
    p(-1, 0),
    p(-1, 1),
    p(-1, 2),
    p(0, 2),
    p(1, 2),
    p(2, 2),
    p(2, 1),
  ];
  const cells = new Set(allowed.map((p) => p.x + "," + p.z));
  a.blockAt = (at) =>
    at.y === 63 && cells.has(at.x + "," + at.z)
      ? "stone"
      : at.y < 64
        ? "lava"
        : "air";
  const engine = new Exploration(
    db,
    a,
    new Registry(a, db, zone),
    zone,
    "pilot",
  );
  await engine.approach(
    "empty",
    target,
    false,
    true,
    AbortSignal.timeout(5000),
  );
  expect(engine.known(target)?.paths[0].cells).toEqual(allowed);
  expect(engine.known(start)).toBeNull();
  a.world.at = start;
  await engine.approach(
    "carrying",
    target,
    true,
    true,
    AbortSignal.timeout(5000),
  );
  expect(a.world.at).toEqual(p(2, 1));
  expect(engine.known(target)?.paths).toHaveLength(1);
});
test("a cargo trip turns back, retains cooldown and refuses a second immediate allowance", async () => {
  const db = database(),
    a = new MockAdapter();
  a.start();
  const target = p(34, 0);
  a.blockAt = (at) =>
    at.y === 63 && at.z === 0 ? "stone" : at.y < 64 ? "lava" : "air";
  const trips = new Exploration(
    db,
    a,
    new Registry(a, db, zone),
    zone,
    "bound",
  );
  await expect(
    trips.approach("carrying", target, true, true, AbortSignal.timeout(5000)),
  ).rejects.toThrow("间隔");
  expect(a.world.at).toEqual(p(0, 0));
  expect(trips.known(target)?.next).toBeGreaterThan(Date.now());
  await expect(
    trips.approach("new", target, false, true, AbortSignal.timeout(5000)),
  ).rejects.toThrow("间隔");
});
