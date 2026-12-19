import type { Goal } from "../../packages/engine/contracts.ts";
import { test, expect, vi } from "vitest";
import { setTimeout as delay } from "node:timers/promises";
import { randomUUID } from "node:crypto";
import { config } from "../../packages/engine/config.ts";
import { Store } from "../../packages/engine/memory/store.ts";
import { MockAdapter } from "../../packages/engine/embodiment/mock.ts";
import { Scheduler } from "../../packages/engine/runtime/scheduler.ts";
import { createApi } from "../../apps/server/api.ts";

const at = (x: number, z: number, y = 64) => ({ x, y, z });
const zone = {
  dimension: "overworld",
  min: at(-4, -4, 60),
  max: at(20, 15, 70),
};
const policy = {
  id: "test-duty",
  world: "simulation",
  zone,
  limits: { torch: 1, cobblestone: 1, berryBushes: 0 },
  routes: [{ name: "箱前", repairs: ["light"], points: [at(0, 0), at(1, 0)] }],
};
function setup(p = policy, extra: NodeJS.ProcessEnv = {}) {
  const db = new Store(":memory:"),
    adapter = new MockAdapter();
  const cfg = config({
    WORK_ZONE: JSON.stringify(zone),
    PATROL_POLICY: JSON.stringify(p),
    ...extra,
  });
  const s = new Scheduler(cfg, adapter, db);
  adapter.start();
  return {
    db,
    adapter,
    s,
    close: async () => {
      await s.close();
      db.close();
    },
  };
}

test("a late model answer cannot spend a torch after a player lights the path", async () => {
  const { s, adapter, close } = setup(policy, {
    API_KEY: "fixture",
    MODEL: "fixture",
  });
  try {
    adapter.world.inventory.torch = 1;
    let resolve!: (v: {
      value: { key: string; reason: string };
      model: string;
      tokens: number;
    }) => void;
    const model = vi.spyOn(s.llm, "chooseDuty").mockImplementation(
      () =>
        new Promise((r) => {
          resolve = r;
        }),
    );
    s.patrol.tick();
    await vi.waitFor(() => expect(model).toHaveBeenCalledOnce());
    const prompt = model.mock.calls[0][0] as { candidates: { key: string }[] };
    adapter.set(at(0, 1), "torch");
    resolve({
      value: { key: prompt.candidates[0].key, reason: "补光" },
      model: "fixture",
      tokens: 83,
    });
    await vi.waitFor(() =>
      expect(s.patrol.view().observations.some((o) => o.light >= 8)).toBe(true),
    );
    expect(s.goals.size).toBe(0);
    expect(s.patrol.view().budget.tokens).toBe(83);
    expect(adapter.world.inventory.torch).toBe(1);
  } finally {
    await close();
  }
});

test("offline or exhausted model waits on conflicting maintenance, then only spends one authorized torch", async () => {
  const p = {
    ...policy,
    routes: [
      ...policy.routes,
      { name: "第二段", repairs: ["light"], points: [at(16, 0), at(17, 0)] },
    ],
  };
  const { s, adapter, close } = setup(p, {
    API_KEY: "fixture",
    MODEL: "fixture",
    PATROL_MODEL_CALLS: "0",
  });
  try {
    adapter.world.inventory.torch = 1;
    const model = vi.spyOn(s.llm, "chooseDuty");
    s.patrol.tick();
    await vi.waitFor(() => expect(s.patrol.view().note).toContain("冲突"));
    expect(s.goals.size).toBe(0);
    expect(model).not.toHaveBeenCalled();
    s.controlPatrol("pause");
    adapter.set(at(16, 1), "torch");
    s.controlPatrol("resume");
    s.patrol.tick();
    await vi.waitFor(() => expect(s.patrol.view().used.light).toBe(1));
    await vi.waitFor(() =>
      expect([...s.goals.values()][0].state).toBe("succeeded"),
    );
    expect(adapter.world.inventory.torch).toBe(0);
    s.controlPatrol("revoke");
    expect(() => s.controlPatrol("resume")).toThrow();
  } finally {
    await close();
  }
});

test("two traversals with a detour qualify a shallow pit for periodic review; empty reviews make no model call", async () => {
  const points = [at(0, 0), at(1, 0), at(2, 0)];
  for (const periodic of [false, true]) {
    const { s, adapter, close } = setup(
      { ...policy, routes: [{ name: "补给路", repairs: ["road"], points }] },
      {
        PATROL_REVIEW_MS: periodic ? "1000" : "86400000",
        API_KEY: "fixture",
        MODEL: "fixture",
      },
    );
    try {
      adapter.world.inventory.cobblestone = 1;
      adapter.set(at(1, 0, 63), "air");
      const model = vi
        .spyOn(s.llm, "chooseDuty")
        .mockImplementation(async (input) => {
          const { candidates } = input as { candidates: { key: string }[] };
          return {
            value: { key: candidates[0].key, reason: "复盘两次绕行" },
            model: "fixture",
            tokens: 90,
          };
        });
      for (const cell of [points[0], at(1, 1), points[2], at(1, 1), points[0]])
        adapter.events.emit("walked", cell, "overworld");
      await delay(1050);
      s.patrol.tick();
      await delay(40);
      expect(model.mock.calls.length).toBe(periodic ? 1 : 0);
      if (periodic) {
        await vi.waitFor(() =>
          expect([...s.goals.values()][0]?.state).toBe("succeeded"),
        );
        expect(s.patrol.view().used.road).toBe(1);
        expect(s.patrol.view().budget.tokens).toBe(90);
        expect(adapter.blockAt(at(1, 0, 63))).toBe("cobblestone");
        s.patrol.invalidate();
        s.patrol.tick();
        await delay(25);
        expect(model).toHaveBeenCalledOnce();
      } else expect(s.goals.size).toBe(0);
    } finally {
      await close();
    }
  }
});

test("concurrent and restarted console submissions return the original goal; deliberate repeats get fresh IDs", async () => {
  const { s, db, close } = setup(),
    token = "fixture-console-long-token",
    id = randomUUID();
  let api = await createApi(s, token),
    resumed: Scheduler | undefined;
  const send = (text: string, requestId: string) =>
    api.inject({
      method: "POST",
      url: "/api/goals",
      headers: { authorization: "Bearer " + token },
      payload: { text, requestId },
    });
  try {
    const [one, two] = await Promise.all([send("背包", id), send("背包", id)]);
    expect(one.statusCode).toBe(201);
    expect(two.json().id).toBe(one.json().id);
    expect((await send("状态", id)).statusCode).toBe(409);
    await api.close();
    await s.close();
    resumed = new Scheduler(s.cfg, new MockAdapter(), db);
    api = await createApi(resumed, token);
    expect((await send("背包", id)).json().id).toBe(one.json().id);
    expect((await send("背包", randomUUID())).json().id).not.toBe(
      one.json().id,
    );
  } finally {
    await api.close();
    if (resumed) await resumed.close();
    await close();
  }
});

test("a scarce shared stack triggers one choice between equal-priority direct orders", async () => {
  const { s, adapter, close } = setup(policy, {
    API_KEY: "fixture",
    MODEL: "fixture",
  });
  try {
    const chest = { world: "simulation", dimension: "overworld", at: at(0, 0) };
    const order = (count: number): Goal => ({
      id: randomUUID(),
      world: chest.world,
      dimension: chest.dimension,
      intent: { kind: "obtain", item: "oak_log", count },
      actor: "operator",
      text: "原木",
      confirmed: true,
      priority: 50,
      state: "queued",
      created: Date.now(),
      updated: Date.now(),
      steps: 0,
      elapsed: 0,
      reason: "",
      order: {
        number: count,
        owner: randomUUID(),
        item: "oak_log",
        count,
        chest,
        progress: 0,
        reserved: false,
        attempted: false,
      },
    });
    const queue = [order(5), order(2)];
    adapter.world.inventory.oak_log = 2;
    const model = vi.spyOn(s.llm, "chooseDuty").mockResolvedValue({
      model: "fixture",
      value: { key: queue[1].id, reason: "现有两根可以直接交付第二单" },
      tokens: 87,
    });
    expect(await s.patrol.chooseOrder(queue)).toBe(queue[1]);
    expect(model).toHaveBeenCalledOnce();
    expect(s.patrol.view().budget.tokens).toBe(87);
    adapter.world.inventory.oak_log = 8;
    expect(await s.patrol.chooseOrder(queue)).toBe(queue[0]);
    expect(model).toHaveBeenCalledOnce();
  } finally {
    await close();
  }
});

test("light gained while approaching prevents the write and preserves the allowance", async () => {
  const { s, adapter, close } = setup();
  try {
    adapter.world.inventory.torch = 1;
    const act = adapter.act.bind(adapter);
    vi.spyOn(adapter, "act").mockImplementation((...args) => {
      if (args[0].id === "placeBlock") adapter.set(at(0, 1), "torch");
      return act(...args);
    });
    s.patrol.tick();
    await vi.waitFor(() =>
      expect([...s.goals.values()][0]?.state).toBe("cancelled"),
    );
    expect(adapter.world.inventory.torch).toBe(1);
    expect(s.patrol.view().used.light).toBe(0);
  } finally {
    await close();
  }
});

test("a disabled placement can resume with its original allowance", async () => {
  const { s, adapter, close } = setup();
  try {
    adapter.world.inventory.torch = 1;
    s.skills.enable("placeBlock", false);
    s.patrol.tick();
    await vi.waitFor(() =>
      expect([...s.goals.values()][0]?.reason).toBe("Skill disabled"),
    );
    const [g] = s.goals.values();
    expect(g.maintenance?.stage).toBe("planned");
    expect(s.patrol.view().used.light).toBe(0);
    s.skills.enable("placeBlock", true);
    s.control(g.id, "resume");
    await vi.waitFor(() => expect(g.state).toBe("succeeded"));
    expect(s.patrol.view().used.light).toBe(1);
  } finally {
    await close();
  }
});

test("road verification resumes from the last budgeted waypoint", async () => {
  const points = [at(0, 0, 63), at(1, 0), at(2, 0, 65)];
  const { s, adapter, close } = setup(
    {
      ...policy,
      routes: [{ name: "台阶", repairs: ["road"], points }],
    },
    { MAX_STEPS: "2" },
  );
  try {
    adapter.world.inventory.cobblestone = 1;
    adapter.set(points[0], "air");
    adapter.set(at(1, 0, 63), "air");
    adapter.set(at(2, 0, 64), "stone");
    s.patrol.tick();
    await vi.waitFor(() =>
      expect([...s.goals.values()][0]?.state).toBe("paused"),
    );
    const [g] = s.goals.values();
    expect(g.steps).toBe(2);
    expect(g.elapsed).toBeGreaterThan(0);
    expect(adapter.world.at).toEqual(points[0]);
    s.cfg.MAX_STEPS = 4;
    s.control(g.id, "resume");
    await vi.waitFor(() => expect(g.state).toBe("succeeded"));
    expect(g.steps).toBe(4);
    expect(adapter.world.at).toEqual(points[2]);
    expect(s.patrol.view().used.road).toBe(1);
  } finally {
    await close();
  }
});

test("an approach that exhausts the time budget cannot dispatch a late write", async () => {
  const { s, adapter, close } = setup(policy, { GOAL_TIMEOUT_MS: "1000" });
  try {
    adapter.latency = 1400;
    adapter.world.inventory.torch = 1;
    s.patrol.tick();
    await vi.waitFor(
      () => expect([...s.goals.values()][0]?.state).toBe("paused"),
      { timeout: 2500 },
    );
    await delay(450);
    const [g] = s.goals.values();
    expect(g.maintenance?.stage).toBe("planned");
    expect(g.elapsed).toBeGreaterThanOrEqual(990);
    expect(g.steps).toBe(0);
    expect(s.patrol.view().used.light).toBe(0);
    expect(adapter.world.inventory.torch).toBe(1);
  } finally {
    await close();
  }
});

test("upgrade releases a proven disabled-skill rejection and retains an uncertain write", async () => {
  const { s, adapter, db, close } = setup();
  let restarted: Scheduler | undefined;
  try {
    adapter.world.inventory.torch = 1;
    s.skills.enable("placeBlock", false);
    s.patrol.tick();
    await vi.waitFor(() =>
      expect([...s.goals.values()][0]?.reason).toBe("Skill disabled"),
    );
    await s.close();
    const [rejected] = db.goals();
    rejected.maintenance!.stage = "attempted";
    rejected.maintenance!.before = 1;
    db.save(rejected);
    const uncertain = structuredClone(rejected);
    uncertain.id = randomUUID();
    uncertain.reason = "待核对 · 动作结果或物资消耗不明";
    db.save(uncertain);
    restarted = new Scheduler(s.cfg, new MockAdapter(), db);
    expect(restarted.goals.get(rejected.id)?.maintenance?.stage).toBe(
      "planned",
    );
    expect(restarted.goals.get(uncertain.id)?.maintenance?.stage).toBe(
      "attempted",
    );
    expect(restarted.patrol.view().used.light).toBe(1);
  } finally {
    await restarted?.close();
    await close();
  }
});

test.each([
  { day: "2999-12-31", calls: 2, tokens: 5 },
  { day: "2020-01-01", calls: -1, tokens: 2 },
  { day: "invalid", calls: 0, tokens: 0 },
  { day: "2020-01-01", calls: 2, tokens: 0.1 },
])(
  "invalid or future model budgets retain their evidence and block requests: %j",
  async (stored) => {
    const { s, db, adapter, close } = setup(policy, {
      API_KEY: "fixture",
      MODEL: "fixture",
    });
    try {
      db.set("patrol.modelBudget", stored);
      adapter.world.inventory.torch = 1;
      const model = vi
        .spyOn(s.llm, "chooseDuty")
        .mockRejectedValue(Error("unexpected request"));
      expect(s.patrol.view().budget.blocked).toBeTruthy();
      s.patrol.tick();
      await vi.waitFor(() =>
        expect(s.patrol.view().observations.length).toBeGreaterThan(0),
      );
      expect(model).not.toHaveBeenCalled();
      expect(db.get("patrol.modelBudget", {})).toEqual(stored);
    } finally {
      await close();
    }
  },
);
test.each([83, -10])(
  "expanded UTC limits retain prior spend and settle %i reported tokens conservatively",
  async (tokens) => {
    const { s, db, adapter, close } = setup(policy, {
      API_KEY: "fixture",
      MODEL: "fixture",
      PATROL_MODEL_CALLS: "96",
      PATROL_MODEL_TOKENS: "200000",
    });
    try {
      const day = new Date(Date.now()).toISOString().slice(0, 10);
      db.set("patrol.modelBudget", { day, calls: 48, tokens: 100000 });
      adapter.world.inventory.torch = 1;
      const model = vi.spyOn(s.llm, "chooseDuty").mockResolvedValue({
        value: { key: "wait", reason: "等待" },
        model: "fixture",
        tokens,
      });
      s.patrol.tick();
      await vi.waitFor(() => expect(model).toHaveBeenCalledOnce());
      await vi.waitFor(() =>
        expect(
          db
            .history()
            .some(
              (e) =>
                e.kind ===
                (tokens < 0 ? "patrol.modelUnavailable" : "patrol.decision"),
            ),
        ).toBe(true),
      );
      const view = s.patrol.view();
      expect(view.modelLimits).toEqual({ calls: 96, tokens: 200000 });
      expect(view.budget.calls).toBe(49);
      if (tokens < 0) expect(view.budget.tokens).toBeGreaterThan(101500);
      else expect(view.budget.tokens).toBe(100083);
    } finally {
      await close();
    }
  },
);
