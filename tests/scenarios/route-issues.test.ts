import { expect, test, vi } from "vitest";
import { Store } from "../../packages/engine/memory/store.ts";
import {
  RouteIssues,
  type LightReading,
} from "../../packages/engine/memory/route-issues.ts";
import { config } from "../../packages/engine/config.ts";
import {
  policyVersion,
  survey,
} from "../../packages/engine/cognition/patrol.ts";
import { inspectionStep } from "../../packages/engine/cognition/inspection.ts";
import { MockAdapter } from "../../packages/engine/embodiment/mock.ts";
import { Scheduler } from "../../packages/engine/runtime/scheduler.ts";
import type {
  Goal,
  MinecraftAdapter,
} from "../../packages/engine/contracts.ts";
import { Restocking } from "../../packages/engine/runtime/restock.ts";

const at = (x: number, z = 0) => ({ x, y: 64, z });
test("missing box stock is unknown and cannot dispatch an empty-box restock", async () => {
  const { db, adapter } = setup();
  const chest = { world: "simulation", dimension: "overworld", at: at(0) };
  const cfg = config({
    ADAPTER: "minecraft",
    SESSION_MODE: "always",
    WORK_ZONE: JSON.stringify(zone),
    MC_WORLD: "simulation",
    ORDER_CHEST: JSON.stringify(chest),
    ORDER_BRIDGE_TOKEN: "a".repeat(64),
  });
  db.set("restock.rule", {
    id: "rule",
    chest,
    zone,
    threshold: 2,
    target: 3,
    limit: 1,
    used: 0,
    phase: "active",
    replenishing: false,
  });
  const scheduler = new Scheduler(cfg, adapter, db);
  const service = new Restocking(
    scheduler,
    () => {},
    () => {},
  );
  const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(
    Response.json({
      status: "active",
      used: 0,
      pending: false,
      space: 16,
      carried: 1,
      reachable: true,
      accessible: true,
    }),
  );
  try {
    await service.syncForDispatch();
    expect(fetch).toHaveBeenCalled();
    expect(service.view().stock).toBeNull();
    expect(service.view().batch).toBeNull();
    expect(scheduler.goals.size).toBe(0);
  } finally {
    fetch.mockRestore();
    await service.close();
    await scheduler.close();
    db.close();
  }
});
const zone = {
  dimension: "overworld",
  min: { x: 0, y: 63, z: 0 },
  max: { x: 100, y: 66, z: 2 },
};
function setup(x = 80, z = 0) {
  const points = [at(x, z), at(x + 1, z), at(x + 2, z)];
  const cfg = config({
    WORK_ZONE: JSON.stringify(zone),
    PATROL_POLICY: JSON.stringify({
      id: "camp",
      world: "simulation",
      zone,
      limits: { torch: 1, cobblestone: 0, berryBushes: 0 },
      routes: [{ name: "箱前", repairs: ["light"], points }],
    }),
  });
  const read = (i: number, light = 0): LightReading => ({
    at: points[i],
    world: "simulation",
    dimension: "overworld",
    light,
    observedAt: 1000 + i,
  });
  const db = new Store(":memory:");
  const adapter = new MockAdapter();
  adapter.world.online = true;
  adapter.world.entities.push({ name: "Alex", kind: "player", at: at(0, 2) });
  return { db, adapter, policy: cfg.patrol!, cfg, read };
}

test.each(["dark", "empty", "bright", "held", "stale", "paused"])(
  "restock rechecks a light duty queued during measurement (%s)",
  async (scenario) => {
    const { db, adapter, cfg, policy, read } = setup(2);
    new RouteIssues(db, policy, [read(0)]);
    adapter.world.inventory = { torch: 1 };
    const s = new Scheduler(cfg, adapter, db);
    try {
      const [job] = survey(
        policy,
        adapter,
        adapter.snapshot(),
        [],
        new Map([[JSON.stringify(at(2)), 0]]),
      );
      expect(job.kind).toBe("light");
      const g: Goal = {
        id: "concurrent",
        actor: "patrol",
        text: "补光",
        intent: { kind: "single", skill: "observeWorld", args: {} },
        world: policy.world,
        dimension: policy.zone.dimension,
        confirmed: true,
        state: scenario === "paused" ? "paused" : "queued",
        emergencyHold: scenario === "held",
        priority: 15,
        created: 1,
        updated: 1,
        steps: 0,
        elapsed: 0,
        reason: "",
        maintenance:
          scenario === "stale" ? { ...job, policyVersion: "old" } : job,
      };
      const light = vi.spyOn(adapter, "lightAt").mockImplementation((p) => {
        if (p.x === 3) s.goals.set(g.id, g);
        if (p.x !== 2) return 12;
        return scenario === "bright" && s.goals.has(g.id) ? 12 : 0;
      });
      const choice = await s.patrol.lightBeforeRestock(
        scenario === "empty" ? 0 : 1,
        new AbortController().signal,
      );
      expect(choice).toBe(scenario === "dark" ? g : undefined);
      expect([...s.goals.values()]).toEqual([g]);
      expect(light.mock.calls.length).toBeLessThanOrEqual(6);
    } finally {
      await s.close();
      db.close();
    }
  },
);

test("upgrade imports only authorized latest dark cells, merges neighbours, preserves identity and never reimports resolved cells", () => {
  const { db, policy, read } = setup();
  try {
    const samples = [
      read(0),
      read(2),
      { ...read(1), world: "other" },
      { ...read(1), dimension: "nether" },
      { ...read(1), at: at(20) },
      read(1, 9),
    ];
    const m = new RouteIssues(db, policy, samples);
    expect(m.issues).toHaveLength(2);
    const id = m.issues[0].id;
    m.observe({ ...read(1), observedAt: 2000 });
    expect(m.issues.map((i) => i.id)).toEqual([id]);
    m.observe({ ...read(1, 9), observedAt: 3000 });
    expect(m.issues[0].cells.map((c) => c.at.x).sort()).toEqual([80, 82]);
    const next = new RouteIssues(db, policy, samples);
    expect(next.issues).toEqual(m.issues);
    for (const i of [0, 2]) next.observe({ ...read(i, 12), observedAt: 4000 });
    expect(new RouteIssues(db, policy, samples).issues).toEqual([]);
  } finally {
    db.close();
  }
});

test("a process killed in flight cannot regain its last step or its elapsed inspection budget", () => {
  const { db, policy, read } = setup();
  try {
    const m = new RouteIssues(db, policy, [read(0)]);
    m.issues[0].trip = {
      walked: 14,
      elapsed: 8000,
      activeAt: Date.now() - 30000,
      pendingStep: 2,
    };
    m.save();
    const restored = new RouteIssues(db, policy, []);
    expect(restored.issues[0].trip).toEqual({ walked: 16, elapsed: 20000 });
    expect(new RouteIssues(db, policy, []).issues).toEqual(restored.issues);
  } finally {
    db.close();
  }
});

test("dedicated trip follows confirmed steps, stays inside the plot and stops after 24 walked cells", async () => {
  const { db, adapter, cfg, policy, read } = setup();
  db.set("patrol.observations/" + policyVersion(policy), [["old", read(0)]]);
  const s = new Scheduler(cfg, adapter, db);
  try {
    adapter.set(at(1), "stone");
    expect(
      inspectionStep(
        adapter,
        { ...zone, max: { ...zone.max, z: 0 } },
        at(0),
        at(80),
        24,
      ).step?.y,
    ).toBe(65);
    adapter.set({ ...at(1), y: 65 }, "stone");
    expect(inspectionStep(adapter, zone, at(0), at(80), 24).step).toEqual(
      at(0, 1),
    );
    await s.patrol.inspectIdle();
    expect(s.patrol.view().routeIssues[0]).toMatchObject({
      failures: 1,
      reason: "本趟复查额度已用尽",
    });
    expect(
      db.history(undefined, 100).filter((e) => e.kind === "skill.ok"),
    ).toHaveLength(24);
    expect(adapter.world.at.x).toBeLessThan(24);
  } finally {
    await s.close();
    db.close();
  }
});

test("a dark-road inspection joins a supply detour on the visible prefix and keeps its own 24-cell limit", async () => {
  const { db, adapter, cfg, policy, read } = setup(80, 1);
  db.set("patrol.observations/" + policyVersion(policy), [["old", read(0)]]);
  adapter.world.at = at(0, 1);
  for (const p of [at(1, 1), at(3, 0), at(3, 2)]) {
    adapter.set(p, "stone");
    adapter.set({ ...p, y: 65 }, "stone");
  }
  const s = new Scheduler(cfg, adapter, db);
  try {
    expect(inspectionStep(adapter, zone, at(0, 1), at(80, 1), 24).step).toEqual(
      at(0, 2),
    );
    const path = [at(0, 1), at(0), at(1), at(2), at(2, 1)];
    const view = s.skills.spatial!.view(adapter.snapshot(), "supply", 24)!;
    view.book.record(
      "supply",
      path.slice(1).map((to, i) => {
        const from = path[i],
          p = view.map.passage(from, to);
        if (p.state !== "clear") throw Error("unreachable test step");
        return { from, to, surface: p.surface, time: Date.now() };
      }),
    );
    await s.patrol.inspectIdle();
    const actual = db
      .history(undefined, 100)
      .filter((e) => e.kind === "skill.ok")
      .toReversed()
      .map((e) => (e.detail as { result: unknown }).result);
    expect(actual).toHaveLength(24);
    expect(actual.slice(0, 4)).toEqual(path.slice(1));
    expect(s.skills.spatial!.summary()).toMatchObject({
      walks: 28,
      reused: 4,
      transferred: 4,
    });
    expect(s.patrol.view().routeIssues[0].reason).toContain("额度已用尽");
  } finally {
    await s.close();
    db.close();
  }
});

test("an interrupted check keeps distance and active time; a different delivery location can finish it without walking", async () => {
  const { db, adapter, cfg, policy, read } = setup(70);
  db.set("patrol.observations/" + policyVersion(policy), [["old", read(0)]]);
  const s = new Scheduler(cfg, adapter, db);
  let time = Date.now();
  const clock = vi.spyOn(Date, "now").mockImplementation(() => time);
  const base = adapter.act.bind(adapter);
  const steps = vi
    .spyOn(adapter, "act")
    .mockImplementation(async (a, ...args) => {
      await base(a, ...args);
      if (a.id === "moveTo") {
        time += adapter.world.at.x === 14 ? 1500 : 500;
        adapter.events.emit("walked", adapter.world.at, "overworld");
        if (adapter.world.at.x === 14) s.patrol.interruptInspection();
      }
    });
  try {
    await s.patrol.inspectIdle();
    expect(s.patrol.view().routeIssues[0]).toMatchObject({
      failures: 0,
      trip: { walked: 14, elapsed: 8000 },
    });
    time += 60000;
    adapter.world.at = at(70);
    adapter.set(at(69), "torch");
    await s.patrol.inspectIdle();
    expect(s.patrol.view().routeIssues).toEqual([]);
    expect(steps).toHaveBeenCalledTimes(14);
  } finally {
    clock.mockRestore();
    await s.close();
    db.close();
  }
});

test("an unavailable light reading at a visible cell keeps the issue without walking or claiming an obstacle", async () => {
  const { db, adapter, cfg, read, policy } = setup(3);
  db.set("patrol.observations/" + policyVersion(policy), [["old", read(0)]]);
  const s = new Scheduler(cfg, adapter, db);
  vi.spyOn(adapter as MinecraftAdapter, "lightAt").mockReturnValue(null);
  try {
    await s.patrol.inspectIdle();
    expect(adapter.world.at).toEqual(at(0));
    expect(s.patrol.view().routeIssues[0]).toMatchObject({
      cells: [read(0)],
      reason: "等待服务端确认可见格的亮度",
    });
    expect(s.patrol.view().routeIssues[0].obstacle).toBeUndefined();
  } finally {
    await s.close();
    db.close();
  }
});

test("the 20 second trip limit stops a slow walk with distance remaining", async () => {
  const { db, adapter, cfg, policy, read } = setup();
  db.set("patrol.observations/" + policyVersion(policy), [["old", read(0)]]);
  const s = new Scheduler(cfg, adapter, db);
  let time = Date.now();
  const clock = vi.spyOn(Date, "now").mockImplementation(() => time);
  const base = adapter.act.bind(adapter);
  vi.spyOn(adapter, "act").mockImplementation(async (a, ...args) => {
    await base(a, ...args);
    time += 5000;
  });
  try {
    await s.patrol.inspectIdle();
    expect(adapter.world.at.x).toBe(4);
    expect(s.patrol.view().routeIssues[0].trip).toBeUndefined();
    expect(s.patrol.view().routeIssues[0].nextCheck).toBeGreaterThan(time);
  } finally {
    clock.mockRestore();
    await s.close();
    db.close();
  }
});

test("repeated physical obstructions back off across restarts; only a directly observed clearance brings the trip forward", async () => {
  const { db, adapter, cfg, policy, read } = setup();
  const m = new RouteIssues(db, policy, [read(0)]);
  const obstacle = { at: at(1), needs: "air" as const };
  adapter.set(obstacle.at, "stone");
  m.defer(m.issues[0], "挡路", obstacle);
  const first = m.issues[0].nextCheck;
  m.defer(m.issues[0], "挡路", obstacle);
  expect(m.issues[0].nextCheck).toBeGreaterThan(first);
  const s = new Scheduler(cfg, adapter, db);
  let time = Date.now();
  const clock = vi.spyOn(Date, "now").mockImplementation(() => time);
  try {
    adapter.events.emit("chat", {
      text: "那格已经清掉了",
      player: "Alex",
      verified: true,
    });
    await s.patrol.inspectIdle();
    expect(adapter.world.at).toEqual(at(0));
    adapter.set(obstacle.at, "air");
    time += 1001;
    await s.patrol.inspectIdle();
    expect(adapter.world.at.x).toBe(24);
  } finally {
    clock.mockRestore();
    await s.close();
    db.close();
  }
});
