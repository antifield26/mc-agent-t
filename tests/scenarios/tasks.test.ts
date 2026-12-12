import { test, expect } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { config } from "../../packages/engine/config.ts";
import { MockAdapter } from "../../packages/engine/embodiment/mock.ts";
import { Scheduler } from "../../packages/engine/runtime/scheduler.ts";
import { Store } from "../../packages/engine/memory/store.ts";
import { terminal, type Goal } from "../../packages/engine/contracts.ts";
function setup(env: NodeJS.ProcessEnv = {}, file = ":memory:") {
  const cfg = config(env),
    db = new Store(file),
    a = new MockAdapter(cfg.world),
    s = new Scheduler(cfg, a, db);
  s.start();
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
async function wait(fn: () => boolean) {
  const end = Date.now() + 8000;
  while (!fn()) {
    if (Date.now() > end) throw Error("Timed out");
    await delay(5);
  }
}
async function done(g: Goal) {
  await wait(() => terminal(g.state));
  expect(g.state, g.reason).toBe("succeeded");
}
test.each([
  ["收集8个橡木原木", "oak_log", 8],
  ["制作工作台", "crafting_table", 1],
  ["制作一把木镐", "wooden_pickaxe", 1],
  ["收集3个圆石", "cobblestone", 3],
  ["制作石镐", "stone_pickaxe", 1],
] as const)("%s from empty inventory", async (t, item, n) => {
  const f = setup();
  try {
    const g = await f.s.submit(t, { confirmed: true });
    await done(g);
    expect(f.a.world.inventory[item]).toBeGreaterThanOrEqual(n);
  } finally {
    await f.close();
  }
});
test("base verifies shelter and stores landmark across restart", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "mc-memory-")), "db");
  const f = setup({}, path);
  try {
    await done(await f.s.submit("帮我建立一个生存基地。", { confirmed: true }));
    expect(f.a.find("chest")).toBeTruthy();
  } finally {
    await f.close();
  }
  const db = new Store(path);
  expect(
    db.memories("simulation", "overworld").some((m) => m.label === "基地"),
  ).toBe(true);
  expect(db.goals()[0].state).toBe("succeeded");
  db.close();
});
test("auto-eating and danger interrupt", async () => {
  const f = setup({ AUTONOMY: "true" });
  try {
    f.a.world.food = 10;
    f.a.world.inventory.bread = 2;
    await wait(() => f.a.world.food > 10);
    f.a.latency = 80;
    const g = await f.s.submit("收集8个橡木原木", { confirmed: true });
    await wait(() => g.state === "running");
    f.a.world.danger = true;
    f.a.events.emit("hazard");
    expect(g.state).toBe("paused");
    await delay(100);
    expect(f.a.world.inventory.oak_log).toBeUndefined();
  } finally {
    await f.close();
  }
});
test("disconnect requeues remaining work and emergency stop persists", async () => {
  const f = setup();
  try {
    f.a.latency = 30;
    const g = await f.s.submit("收集8个橡木原木", { confirmed: true });
    await wait(() => g.steps > 0);
    f.a.close();
    await wait(() => g.state === "queued");
    f.a.start();
    await done(g);
    expect(f.a.world.inventory.oak_log).toBe(8);
    f.s.emergency();
    expect(f.db.get("emergency", false)).toBe(true);
  } finally {
    await f.close();
  }
});
test("invalid model actions rejected before scheduling", async () => {
  const f = setup();
  try {
    await expect(
      f.s.submit("model", {
        intent: { kind: "single", skill: "moveTo", args: { at: { x: "bad" } } },
      }),
    ).rejects.toThrow();
    expect(f.s.goals.size).toBe(0);
  } finally {
    await f.close();
  }
});
test.each([
  ["制作铁镐", ["iron_pickaxe"]],
  [
    "制作完整的石制工具",
    ["stone_pickaxe", "stone_shovel", "stone_axe", "stone_hoe", "stone_sword"],
  ],
] as const)("%s resolves all dependencies", async (text, items) => {
  const f = setup();
  try {
    await done(await f.s.submit(text, { confirmed: true }));
    for (const item of items)
      expect(f.a.world.inventory[item]).toBeGreaterThanOrEqual(1);
  } finally {
    await f.close();
  }
});
test("deadline and step limits terminate without late writes", async () => {
  const f = setup({ MAX_STEPS: "1", GOAL_TIMEOUT_MS: "1000" });
  try {
    const g = await f.s.submit("收集8个橡木原木", { confirmed: true });
    await wait(() => terminal(g.state));
    expect(g.state).toBe("failed");
    expect(f.a.world.inventory.oak_log).toBe(1);
    f.a.latency = 1500;
    const later = await f.s.submit("收集2个橡木原木", { confirmed: true });
    await wait(() => terminal(later.state));
    await delay(550);
    expect(later.state).toBe("failed");
    expect(f.a.world.inventory.oak_log).toBe(1);
  } finally {
    await f.close();
  }
});
test("memory ranks nearby records and updates facts in place", async () => {
  const f = setup();
  try {
    const common = {
      kind: "semantic" as const,
      world: "simulation",
      dimension: "overworld",
      label: "iron_ore",
      confidence: 1,
      importance: 1,
    };
    f.db.remember({ ...common, at: { x: 0, y: 64, z: 0 } }, "near");
    f.db.remember({ ...common, at: { x: 100, y: 64, z: 0 } }, "far");
    f.db.remember({ ...common, at: { x: 1, y: 64, z: 0 } }, "near");
    expect(
      f.db.memories("simulation", "overworld", { x: 0, y: 64, z: 0 }, "iron"),
    ).toMatchObject([{ id: "near" }, { id: "far" }]);
    expect(f.db.memories("other")).toEqual([]);
  } finally {
    await f.close();
  }
});
test("pause, cancel, preemption and bounded replan", async () => {
  const f = setup();
  try {
    f.a.latency = 20;
    const act = f.a.act.bind(f.a);
    let once = true;
    f.a.act = async (a, s) => {
      if (a.id === "collectBlock" && once) {
        once = false;
        throw Error("Resource changed");
      }
      return act(a, s);
    };
    const g = await f.s.submit("收集8个橡木原木", { confirmed: true });
    await wait(() => g.steps > 0);
    const high = await f.s.submit("背包", { priority: 95 });
    await done(high);
    await done(g);
    expect(f.db.history(g.id).some((e) => e.kind === "goal.replan")).toBe(true);
    const g2 = await f.s.submit("制作木镐", { confirmed: true });
    f.s.control(g2.id, "pause");
    f.s.control(g2.id, "resume");
    f.s.control(g2.id, "cancel");
    expect(g2.state).toBe("cancelled");
  } finally {
    await f.close();
  }
});

test("hazard-paused work stays held through emergency reset and restart until explicitly resumed", async () => {
  const f = setup();
  let resumed: Scheduler | undefined;
  try {
    f.a.latency = 100;
    const g = await f.s.submit("收集2个橡木原木");
    await wait(() => g.state === "running");
    f.a.world.danger = true;
    f.a.events.emit("hazard");
    expect(g.reason).toBe("Danger detected");
    f.s.emergency();
    await f.s.close();
    const adapter = new MockAdapter();
    resumed = new Scheduler(f.s.cfg, adapter, f.db);
    const held = resumed.goals.get(g.id)!;
    resumed.start();
    resumed.reset();
    await delay(1150);
    expect(held.state).toBe("paused");
    expect(held.emergencyHold).toBe(true);
    expect(adapter.world.inventory.oak_log).toBeUndefined();
    resumed.control(held.id, "resume");
    await done(held);
    expect(adapter.world.inventory.oak_log).toBe(2);
  } finally {
    await resumed?.close();
    await f.close();
  }
});
