import { randomUUID } from "node:crypto";
import { expect, test, vi } from "vitest";
import { createApi } from "../../apps/server/api.ts";
import { config } from "../../packages/engine/config.ts";
import { reserved } from "../../packages/engine/cognition/patrol.ts";
import type { HandoffRequest } from "../../packages/engine/runtime/handoff.ts";
import { MockAdapter } from "../../packages/engine/embodiment/mock.ts";
import {
  cabinNeeds,
  shelterTable,
} from "../../packages/engine/cognition/shelter.ts";
import { Store } from "../../packages/engine/memory/store.ts";
import { beijingDay } from "../../packages/engine/memory/action-ledger.ts";
import { Scheduler } from "../../packages/engine/runtime/scheduler.ts";
import {
  beginReview,
  campOwner,
  campNeedsTorch,
  campView,
  reviewWindow,
  siteUnavailable,
} from "../../packages/engine/runtime/camp.ts";

const p = (x: number, z = 0, y = 64) => ({ x, y, z });
const pilot = {
  version: "camp",
  world: "simulation",
  center: p(0),
  workstations: [{ at: p(-2), block: "crafting_table" }],
};
const policy = {
  buildZone: { dimension: "overworld", min: p(8), max: p(12, 4, 66) },
  supplyZone: { dimension: "overworld", min: p(-9, -8), max: p(2, 5, 68) },
  clearingLimit: 0,
  clearingBlocks: [],
};
const environment = {
  MC_WORLD: pilot.world,
  SESSION_MODE: "dynamic",
  ORDER_BRIDGE_TOKEN: randomUUID(),
  SPAWN_PILOT: JSON.stringify(pilot),
  SHELTER_POLICY: JSON.stringify(policy),
  PILOT_SITE_REVIEW: "true",
};
const key = "pilot.shelter/camp";
function fixture(opts: Record<string, string> = {}) {
  const db = new Store(":memory:"),
    adapter = new MockAdapter(),
    cfg = config({ ...environment, ...opts });
  adapter.start();
  adapter.set(p(-1), "crafting_table");
  adapter.set(p(-2), "crafting_table");
  adapter.world.inventory = { oak_log: 16, torch: 1, bread: 4 };
  const s = new Scheduler(cfg, adapter, db);
  const g = s.submitShelter(
    "在授权出生圈内自主选址建一座安全木屋",
    campOwner,
    "autonomy",
  );
  db.set(key, g.id);
  const j = g.shelter!;
  g.state = "paused";
  g.reason = siteUnavailable;
  j.waiting = "site";
  j.waitingSince = Date.now() - 45000;
  db.save(g);
  const attach = (host: Scheduler) => {
    host.session.allowed = () => true;
    host.skills.confirmSession = async () => {};
    host.skills.requestPermit = async () => {};
  };
  attach(s);
  return {
    s,
    g,
    j,
    adapter,
    db,
    cfg,
    attach,
    async close() {
      await s.close();
      db.close();
    },
  };
}

test("automatic reviews require an explicit opt-in and the current dynamic pilot", async () => {
  expect(() => config({ PILOT_SITE_REVIEW: "true" })).toThrow(
    /PILOT_SITE_REVIEW/,
  );
  expect(() => config({ ...environment, SESSION_MODE: "always" })).toThrow();
  expect(
    config({ ...environment, PILOT_SITE_REVIEW: undefined }).PILOT_SITE_REVIEW,
  ).toBe(false);
  const f = fixture({ PILOT_SITE_REVIEW: "false" });
  try {
    expect(campView(f.s).enabled).toBe(false);
    expect(beginReview(f.s, f.adapter.snapshot())).toBeUndefined();
  } finally {
    await f.close();
  }
});

test("choose only an approved workbench and budget the door, pick and shared sticks", async () => {
  const f = fixture();
  try {
    expect(shelterTable(f.adapter, policy)).toEqual(p(-2));
    f.adapter.set(p(-2), "air");
    expect(shelterTable(f.adapter, policy)).toBeUndefined();
    expect(cabinNeeds({}, false)).toMatchObject({
      logs: 18,
      coal: 1,
      placement: 58,
    });
    expect(cabinNeeds({ torch: 1, oak_log: 15 }, true)).toMatchObject({
      logs: 1,
      coal: 0,
      placement: 57,
    });
    expect(
      cabinNeeds({ torch: 1, oak_door: 1, oak_planks: 55 }, false),
    ).toMatchObject({ logs: 0, coal: 0, crafts: 0, placement: 57 });
  } finally {
    await f.close();
  }
});

test("Beijing midnight cannot shorten the backoff, clocks and lifetime totals survive restart", async () => {
  const f = fixture(),
    j = f.j;
  const now = Date.parse("2026-12-14T23:58:00+08:00");
  try {
    j.waitingSince = now;
    const set = (total: number, today: number) =>
      (j.review = {
        at: now - 10,
        day: beijingDay(now),
        today,
        total,
        automatic: true,
        version: "camp",
      });
    expect(reviewWindow(j, now)).toMatchObject({ nextAt: now + 30000 });
    set(1, 1);
    expect(reviewWindow(j, now)).toMatchObject({ nextAt: now + 300000 });
    set(3, 3);
    expect(reviewWindow(j, now)).toMatchObject({
      nextAt: now + 1800000,
      today: 3,
    });
    expect(reviewWindow(j, now + 1800000)).toMatchObject({
      today: 0,
      total: 3,
      reason: undefined,
    });
    expect(reviewWindow(j, now - 1).reason).toMatch(/时间/);
    set(9, 1);
    expect(reviewWindow(j, now + 86400000).reason).toMatch(/已用完/);
    set(2, 3);
    expect(reviewWindow(j, now + 86400000).reason).toMatch(/核对/);
    const earlier = now - 7200000;
    j.waitingSince = earlier;
    set(3, 3);
    j.review!.at = earlier;
    expect(reviewWindow(j, now)).toMatchObject({ nextAt: now + 120000 });
  } finally {
    await f.close();
  }
});

type Fixture = ReturnType<typeof fixture>;
const exclusions: Record<string, (f: Fixture) => void> = {
  "unregistered order": ({ db }) => db.set(key, randomUUID()),
  "different owner": ({ j }) => (j.owner = randomUUID()),
  "player work": ({ g }) => (g.actor = "admin"),
  "unconfirmed work": ({ g }) => (g.confirmed = false),
  "prior placement": ({ j }) => (j.started = true),
  "changed policy": ({ j }) => (j.policy = { ...j.policy, clearingLimit: 1 }),
  "a cancelled task": ({ g }) => (g.state = "cancelled"),
  "revised requirements": ({ j }) => j.revision++,
  "a different reason": ({ g }) => (g.reason = "施工区出现玩家"),
  "a different dimension": ({ g }) => (g.dimension = "the_nether"),
  "unresolved game transfer": ({ s }) =>
    (s.session.handoffsBlocked = () => true),
  "absent player": ({ s }) => (s.session.allowed = () => false),
  "death or danger": ({ adapter }) => (adapter.world.danger = true),
  "short rations": ({ cfg, adapter }) => {
    cfg.SELF_CARE = true;
    adapter.world.inventory.bread = 0;
  },
  emergency: ({ g }) => (g.emergencyHold = true),
  "expired budget": ({ g, cfg }) => (g.elapsed = cfg.GOAL_TIMEOUT_MS),
  "legacy review": ({ g }) => (g.legacyReview = true),
  "a prior rejected site": ({ j }) => j.rejectedSites.push("a"),
  "disabled skills": ({ db }) => db.set("disabled", ["craftItem"]),
  "pending receipt": ({ db }) => {
    db.ledger.begin("other", "skill", {}, {});
  },
  "previous action": ({ g, db }) =>
    db.ledger.finish(db.ledger.begin(g.id, "skill", {}, {})),
  "reserved allowance": ({ db }) =>
    db.ledger.finish(db.ledger.begin("other", "skill", {}, { placement: 8 })),
  "competing work": ({ s, g }) =>
    s.goals.set("busy", { ...g, id: "busy", state: "queued" }),
  "retired authorization": ({ j }) => {
    j.review = {
      version: "old",
      at: j.waitingSince!,
      day: beijingDay(j.waitingSince!),
      today: 1,
      total: 1,
      automatic: true,
    };
    j.waitingSince! -= 600000;
    j.review.at = j.waitingSince!;
    j.review.day = beijingDay(j.review.at);
  },
};
test.each(Object.keys(exclusions))(
  "no autonomous resurvey for %s",
  async (name) => {
    const f = fixture();
    try {
      expect(campView(f.s).canPause).toBe(true);
      exclusions[name](f);
      expect(beginReview(f.s, f.adapter.snapshot())).toBeUndefined();
      expect(f.db.history(f.g.id).some((e) => e.kind === "camp.review")).toBe(
        false,
      );
    } finally {
      await f.close();
    }
  },
);

test.each([
  {
    stock: { oak_log: 16, oak_door: 1, torch: 1 },
    requiredPlanks: 55,
    batches: 14,
    logs: 0,
    coal: 0,
  },
  {
    stock: { oak_log: 1, oak_planks: 54, oak_door: 1, torch: 1 },
    requiredPlanks: 55,
    batches: 1,
    logs: 0,
    coal: 0,
  },
  {
    stock: { oak_log: 15, torch: 1 },
    requiredPlanks: 61,
    batches: 16,
    logs: 1,
    coal: 0,
  },
  { stock: {}, requiredPlanks: 66, batches: 17, logs: 17, coal: 1 },
])(
  "the model sees the wood conversion and actual shortfall for $stock, and can still decline",
  async ({ stock, requiredPlanks, batches, logs, coal }) => {
    const f = fixture(),
      { adapter, db, s, g } = f;
    try {
      adapter.world.inventory = { bread: 4 };
      Object.assign(adapter.world.inventory, stock);
      if (logs) {
        adapter.set(p(-8, -5), "oak_log");
        adapter.set(p(-8, -5, 65), "oak_leaves");
      }
      if (coal) adapter.set(p(-8, -2), "coal_ore");
      const choose = vi.spyOn(s.llm, "chooseShelter").mockResolvedValue({
        model: "fixture",
        value: { kind: "blocked", reason: "暂不采用这处地形" },
      });
      const act = vi.spyOn(adapter, "act");
      adapter.events.emit("ready");
      await vi.waitFor(() => expect(g.reason).toBe("暂不采用这处地形"));
      expect(choose).toHaveBeenCalledTimes(1);
      expect(choose.mock.calls[0][0]).toMatchObject({
        inventory: { bread: 4, ...stock },
        sites: [{ alternatives: ["oak_planks"] }],
        sources: {
          oak_log: logs ? p(-8, -5) : null,
          coal_ore: coal ? p(-8, -2) : null,
        },
        cabinPreparation: {
          requiredPlanks,
          planksPerLog: 4,
          plankBatches: batches,
          harvest: { oak_log: logs, coal_ore: coal },
        },
      });
      expect(g.state).toBe("paused");
      expect(g.shelter?.waiting).toBe("input");
      expect(g.shelter?.plan).toBeUndefined();
      expect(g.steps).toBe(0);
      expect(
        beginReview(s, adapter.snapshot(), Date.now() + 86400000),
      ).toBeUndefined();
      expect(act).not.toHaveBeenCalled();
      expect(db.ledger.pending()).toHaveLength(0);
      expect(db.ledger.usage("logs").total).toBe(0);
    } finally {
      await f.close();
    }
  },
);

test("a fruitless survey is read-only, with no model call or repeated wake on restart", async () => {
  const { db, g, s, adapter, attach, cfg } = fixture();
  adapter.set(p(10, 1), "bedrock");
  const choose = vi.spyOn(s.llm, "chooseShelter");
  const act = vi.spyOn(adapter, "act");
  let second: Scheduler | undefined;
  try {
    adapter.events.emit("ready");
    await vi.waitFor(() =>
      expect(db.goal(g.id)?.shelter?.survey?.checked).toBe(1),
    );
    expect(g.reason).toBe(siteUnavailable);
    expect(choose).not.toHaveBeenCalled();
    expect(act).not.toHaveBeenCalled();
    expect(g.steps).toBe(0);
    const when = campView(s).review?.nextAt;
    expect(when).toBe(g.shelter!.waitingSince! + 300_000);
    await s.close();
    const next = new MockAdapter();
    next.start();
    second = new Scheduler(cfg, next, db);
    attach(second);
    expect(campView(second).review).toMatchObject({ total: 1, nextAt: when });
    expect(beginReview(second, next.snapshot())).toBeUndefined();
    expect(db.goals()).toHaveLength(1);
  } finally {
    await (second ?? s).close();
    db.close();
  }
});

test("same order, exact door inputs and no pending charge after a complete build", async () => {
  const f = fixture(),
    { adapter, db, g, s } = f;
  const act = vi.spyOn(adapter, "act");
  try {
    adapter.events.emit("ready");
    await vi.waitFor(() => expect(g.state, g.reason).toBe("succeeded"), {
      timeout: 5000,
    });
    expect(db.goals().map((x) => x.id)).toEqual([g.id]);
    expect(campView(s).review?.total).toBe(1);
    expect(act.mock.calls.map(([a]) => a)).toContainEqual({
      id: "craftItem",
      args: { item: "oak_door", table: p(-2) },
    });
    expect(db.ledger.usage("placement")).toMatchObject({ total: 57, held: 0 });
    expect(db.ledger.pending()).toEqual([]);
    expect(g.shelter!.built).toHaveLength(57);
    expect(campView(s).summary).toContain("完工时");
  } finally {
    await f.close();
  }
});

test.each(["pause", "cancel", "emergency"] as const)(
  "%s prevents future review even after a reset",
  async (op) => {
    const f = fixture();
    try {
      if (op === "emergency") {
        f.s.emergency();
        f.s.reset();
      } else f.s.control(f.g.id, op);
      expect(f.g.state).toBe(op === "cancel" ? "cancelled" : "paused");
      expect(
        beginReview(f.s, f.adapter.snapshot(), Date.now() + 86400000),
      ).toBeUndefined();
      expect(f.j.review).toBeUndefined();
      expect(f.db.goal(f.g.id)?.emergencyHold).toBe(
        op === "emergency" ? true : undefined,
      );
    } finally {
      await f.close();
    }
  },
);

test("a stop wins during a broad survey and incomplete counts never replace an observation", async () => {
  const f = fixture({ SHELTER_POLICY: "" }),
    { s, adapter, g } = f;
  const read = adapter.blockAt.bind(adapter);
  let reads = 0;
  adapter.blockAt = (p) => {
    if (++reads === 1) setImmediate(() => s.emergency());
    return read(p);
  };
  try {
    adapter.events.emit("ready");
    await vi.waitFor(() => expect(g.emergencyHold).toBe(true));
    expect(reads).toBeGreaterThan(0);
    expect(reads).toBeLessThan(300000);
    expect(g.shelter?.survey).toBeUndefined();
    expect(g.shelter?.review?.total).toBe(1);
    expect(g.steps).toBe(0);
    expect(f.db.ledger.pending()).toEqual([]);
  } finally {
    await f.close();
  }
});

test("if the ground changes during the final permission check, no inventory or placement is booked", async () => {
  const f = fixture(),
    { adapter, s, g, db } = f;
  s.skills.requestPermit = async () => {
    adapter.set(p(10, 2), "bedrock");
  };
  try {
    adapter.events.emit("ready");
    await vi.waitFor(() =>
      expect(g.shelter!.rejectedSites.length).toBeGreaterThan(0),
    );
    expect(db.ledger.pending()).toEqual([]);
    expect(adapter.world.inventory.oak_log).toBe(16);
    expect(g.steps).toBe(0);
    expect(
      beginReview(s, adapter.snapshot(), Date.now() + 3600000),
    ).toBeUndefined();
  } finally {
    await f.close();
  }
});

test.each([
  [{ oak_log: 0, torch: 1 }, "橡木原木"],
  [{ oak_log: 17, torch: 0 }, "煤矿石"],
] as const)(
  "an unavailable source is named before gathering from %j",
  async (stock, missing) => {
    const f = fixture(),
      { adapter, db, g, s } = f;
    adapter.world.inventory = { bread: 4, ...stock };
    const choose = vi.spyOn(s.llm, "chooseShelter");
    try {
      adapter.events.emit("ready");
      await vi.waitFor(() =>
        expect(g.reason).toContain("没有核实到可达的" + missing),
      );
      expect(g.steps).toBe(0);
      expect(choose).not.toHaveBeenCalled();
      expect(db.ledger.pending()).toEqual([]);
      expect(g.shelter?.waiting).toBe(
        missing === "煤矿石" ? "lighting" : "input",
      );
      expect(campView(s).summary).toContain(missing);
      g.reason = "private input " + g.id;
      expect(campView(s).summary).not.toContain(g.id);
      expect(campView(s).review?.nextAt).toBeUndefined();
    } finally {
      await f.close();
    }
  },
);

test("the first site review cannot use covered coal to bypass the lighting wait", async () => {
  const f = fixture(),
    { adapter, db, g, j } = f;
  try {
    adapter.world.inventory = { bread: 4, oak_log: 17 };
    const ore = p(-8, -7);
    adapter.set(ore, "coal_ore");
    adapter.set({ ...ore, y: 100 }, "stone");
    adapter.events.emit("ready");
    await vi.waitFor(() => expect(j.waiting).toBe("lighting"));
    expect(j.review).toMatchObject({ surfaceCoal: true, total: 1 });
    expect(g.steps).toBe(0);
    expect(adapter.blockAt(ore)).toBe("coal_ore");
    expect(db.ledger.usage("coal").total).toBe(0);
  } finally {
    await f.close();
  }
});

async function lightingWait() {
  const f = fixture();
  f.adapter.world.inventory = { bread: 4, oak_log: 17 };
  f.adapter.events.emit("ready");
  await vi.waitFor(() => expect(f.j.waiting).toBe("lighting"));
  return f;
}

test.each(["coal", "torch"])(
  "one unreserved %s unlocks the next full site review only after the current delay",
  async (item) => {
    const f = await lightingWait(),
      { s, g, j, adapter, db } = f;
    try {
      const view = campView(s),
        when = view.review!.nextAt!;
      expect(when).toBe(j.waitingSince! + 300_000);
      expect(view.summary).toContain("火把或煤");
      expect(view.canPause).toBe(true);
      expect(db.goal(g.id)?.shelter?.waiting).toBe("lighting");
      const probe = (now = when) => beginReview(s, adapter.snapshot(), now);
      expect(probe()).toBeUndefined();
      expect(probe(when + 5_000)).toBeUndefined();
      expect(j.review?.total).toBe(1);
      adapter.world.inventory[item] = 1;
      expect(probe(when - 1)).toBeUndefined();
      adapter.world.danger = true;
      expect(probe()).toBeUndefined();
      adapter.world.danger = false;
      s.session.allowed = () => false;
      expect(probe()).toBeUndefined();
      s.session.allowed = () => true;
      expect(probe()).toBe(g);
      expect(j.review?.total).toBe(2);
      expect(db.ledger.pending()).toEqual([]);
      expect(g.steps).toBe(0);
    } finally {
      await f.close();
    }
  },
);

test.each([
  "pause",
  "stop",
  "no automatic review",
  "stale survey",
  "no site",
  "input",
  "limit",
  "already assigned",
  "prior action",
] as const)(
  "lighting does not permit another automatic review after %s",
  async (cause) => {
    const f = await lightingWait(),
      { g, j, s, adapter, db } = f;
    try {
      adapter.world.inventory.torch = 1;
      switch (cause) {
        case "pause":
          s.control(g.id, "pause");
          break;
        case "stop":
          s.emergency();
          s.reset();
          break;
        case "no automatic review":
          j.review!.automatic = false;
          break;
        case "stale survey":
          j.survey!.at = j.review!.at - 1;
          break;
        case "no site":
          j.survey!.accepted = 0;
          break;
        case "input":
          j.waiting = "input";
          break;
        case "limit":
          j.review!.total = 9;
          break;
        case "already assigned":
          j.planSequence = 1;
          break;
        case "prior action":
          db.ledger.finish(db.ledger.begin(g.id, "skill", {}, {}));
          break;
      }
      expect(
        beginReview(s, adapter.snapshot(), Date.now() + 86400000),
      ).toBeUndefined();
      expect(campView(s).canPause).toBe(false);
    } finally {
      await f.close();
    }
  },
);

test("a lighting wait survives restart and the next survey rejects a newly occupied site", async () => {
  const { g, j, adapter, s, cfg, attach, db } = await lightingWait();
  let restarted: Scheduler | undefined;
  try {
    const now = Date.now();
    j.review!.at = now - 330_000;
    j.review!.day = beijingDay(j.review!.at);
    j.survey!.at = now - 329_000;
    j.waitingSince = now - 328_000;
    db.save(g);
    await s.close();
    adapter.start();
    restarted = new Scheduler(cfg, adapter, db);
    attach(restarted);
    const act = vi.spyOn(adapter, "act");
    expect(campView(restarted).reason).toContain("火把或煤");
    expect(beginReview(restarted, adapter.snapshot())).toBeUndefined();
    adapter.world.inventory.torch = 1;
    adapter.set(p(10, 1), "bedrock");
    adapter.events.emit("ready");
    await vi.waitFor(() => expect(db.goal(g.id)?.reason).toBe(siteUnavailable));
    expect(db.goal(g.id)?.shelter?.review?.total).toBe(2);
    expect(act).not.toHaveBeenCalled();
    expect(db.ledger.pending()).toEqual([]);
  } finally {
    await (restarted ?? s).close();
    db.close();
  }
});

test("camp summaries report the stored order state without quoting arbitrary reasons", async () => {
  const f = fixture();
  try {
    f.g.reason = "private reason " + f.g.id;
    for (const [state, message] of [
      ["archived", "已归档"],
      ["approval", "等待审批"],
      ["failed", "任务失败"],
      ["cancelled", "已取消"],
      ["paused", "等待人工核对"],
    ] as const) {
      f.g.state = state;
      const { summary, review } = campView(f.s);
      expect(summary).toContain(message);
      expect(summary).not.toContain(f.g.id);
      expect(review?.nextAt).toBeUndefined();
    }
  } finally {
    await f.close();
  }
});

test.each(["restored", "missing", "limited"] as const)(
  "a pick lost from the client before digging is reconciled before any retry: %s",
  async (outcome) => {
    const f = fixture(),
      { adapter, g, j, db } = f;
    const ore = p(-8, -5);
    adapter.set(ore, "coal_ore");
    adapter.world.inventory = {
      bread: 4,
      oak_log: 17,
      wooden_pickaxe: 1,
      stick: 1,
    };
    adapter.world.equipment.hand = "wooden_pickaxe";
    const act = adapter.act.bind(adapter);
    let drift = true;
    const issue = vi
      .spyOn(adapter, "act")
      .mockImplementation(async (...args) => {
        const [a] = args;
        if (drift && a.id === "collectBlock" && a.args.block === "coal_ore") {
          drift = false;
          delete adapter.world.inventory.wooden_pickaxe;
          delete adapter.world.equipment.hand;
          throw Error("tool missing before dig");
        }
        return act(...args);
      });
    const reload = vi.fn(() => {
      if (outcome !== "limited") adapter.close();
    });
    Object.assign(adapter, { reconcileInventory: reload });
    try {
      adapter.events.emit("ready");
      await vi.waitFor(() => expect(reload).toHaveBeenCalledOnce());
      expect(j.skippedSupply ?? []).toEqual([]);
      expect(j.recheckTool).toBe("wooden_pickaxe");
      expect(
        db.goals().find((row) => row.id === g.id)?.shelter?.recheckTool,
      ).toBe("wooden_pickaxe");
      expect(adapter.blockAt(ore)).toBe("coal_ore");
      expect(g.steps).toBe(0);
      expect(db.ledger.pending()).toEqual([]);
      expect(db.ledger.usage("coal").total).toBe(0);
      if (outcome !== "limited") {
        expect(g.state).toBe("queued");
        if (outcome === "restored") adapter.world.inventory.wooden_pickaxe = 1;
        adapter.start();
      }
      if (outcome === "restored") {
        await vi.waitFor(() => expect(g.state).toBe("succeeded"), {
          timeout: 4000,
        });
        expect(db.ledger.usage("coal").total).toBe(1);
        expect(j.recheckTool).toBeUndefined();
        expect(j.built.length).toBe(57);
      } else {
        await vi.waitFor(() => expect(g.state).toBe("paused"));
        expect(g.reason).toContain("工具");
        expect(g.steps).toBe(0);
      }
      expect(j.review?.total).toBe(1);
      expect(
        issue.mock.calls.some(
          ([a]) => a.id === "craftItem" && a.args.item === "wooden_pickaxe",
        ),
      ).toBe(false);
    } finally {
      await f.close();
    }
  },
);

test("the original quota covers the whole cabin before any gathering begins", async () => {
  const f = fixture(),
    { adapter, db, g, s } = f;
  adapter.world.inventory.oak_log = 0;
  db.ledger.finish(db.ledger.begin("prior", "skill", {}, { logs: 10 }));
  const choose = vi.spyOn(s.llm, "chooseShelter");
  try {
    adapter.events.emit("ready");
    await vi.waitFor(() => expect(g.reason).toContain("试点额度不足"));
    expect(g.steps).toBe(0);
    expect(choose).not.toHaveBeenCalled();
    expect(db.ledger.usage("logs").total).toBe(10);
    expect(campView(s).canPause).toBe(false);
  } finally {
    await f.close();
  }
});

test("operator detail needs a token, while status questions cannot create player work or leak identifiers", async () => {
  const f = fixture(),
    { db, g, s } = f;
  const token = randomUUID(),
    api = await createApi(s, token);
  try {
    const url = "/api/camp",
      headers = { authorization: "Bearer " + token };
    expect((await api.inject({ url })).statusCode).toBe(401);
    const panel = (await api.inject({ url, headers })).json();
    expect(panel.goalId).toBe(g.id);
    expect(panel.summary).toContain("上次没找到");
    expect(panel.summary).not.toContain(g.id);
    expect(panel.summary).not.toContain(campOwner);
    s.session.allowed = () => false;
    const turn = {
      owner: randomUUID(),
      session: randomUUID(),
      player: "Visitor",
      admin: false,
      requestId: randomUUID(),
      text: "营地进度",
    };
    const model = vi.spyOn(s.llm, "understandDialogue").mockResolvedValue({
      model: "test",
      value: {
        decision: {
          kind: "create",
          steps: [{ kind: "shelter", request: "another" }],
        },
      },
    });
    s.dialogue.receive(turn);
    s.dialogue.receive(turn);
    expect(model).not.toHaveBeenCalled();
    expect(
      db.db.prepare("select reply from dialogue_turns").all(),
    ).toHaveLength(1);
    s.dialogue.receive({
      ...turn,
      requestId: randomUUID(),
      text: "营地木屋怎么还没动工？",
    });
    s.session.allowed = () => true;
    await s.dialogue.tick();
    const replies = db.db
      .prepare("select reply from dialogue_turns order by rowid")
      .all();
    expect(replies[1].reply).toContain("营地木屋");
    expect(db.goals()).toHaveLength(1);
    expect(db.db.prepare("select * from dialogue_orders").all()).toHaveLength(
      0,
    );
    expect(
      (
        await api.inject({
          method: "POST",
          url: "/api/goals/" + g.id + "/pause",
          headers,
        })
      ).statusCode,
    ).toBe(200);
    expect(campView(s).canPause).toBe(false);
  } finally {
    await api.close();
    await f.close();
  }
});

test("delivery receipts keep their history without reserving supplies after completion", async () => {
  const f = fixture();
  try {
    const id = randomUUID();
    const order = {
      ...f.g,
      id,
      shelter: undefined,
      state: "paused" as const,
      order: {
        number: 2,
        owner: randomUUID(),
        item: "oak_log" as const,
        count: 1,
        reserved: true,
        attempted: true,
        progress: 1,
        chest: { world: "simulation", dimension: "overworld", at: p(-5) },
      },
    };
    f.s.goals.set(id, order);
    expect(beginReview(f.s, f.adapter.snapshot())).toBeUndefined();
    f.s.goals.set(id, { ...order, state: "succeeded" });
    expect(beginReview(f.s, f.adapter.snapshot())).toBe(f.g);
  } finally {
    await f.close();
  }
});

test.each(["queued", "running"] as const)(
  "crash with a %s observation spends its ticket and observes a new backoff",
  async (state) => {
    const { s, adapter, g, db, cfg, attach } = fixture();
    expect(beginReview(s, adapter.snapshot())).toBe(g);
    g.state = state;
    db.save(g);
    await s.close();
    const next = new MockAdapter();
    next.start();
    const recovered = new Scheduler(cfg, next, db);
    attach(recovered);
    try {
      expect(db.goal(g.id)?.state).toBe("paused");
      expect(campView(recovered).review?.total).toBe(1);
      expect(beginReview(recovered, next.snapshot())).toBeUndefined();
      expect(campView(recovered).review?.nextAt).toBeGreaterThan(
        Date.now() + 290000,
      );
    } finally {
      await recovered.close();
      db.close();
    }
  },
);

test("the daily cap and lifetime cap stay on the original dormant order", async () => {
  const { s, j, adapter, g, db, close } = fixture();
  let now = Date.parse("2026-12-14T10:00:00+08:00");
  j.waitingSince = now - 31000;
  try {
    for (let day = 0; day < 3; day++) {
      for (let attempt = 0; attempt < 3; attempt++) {
        expect(beginReview(s, adapter.snapshot(), now)).toBe(g);
        expect(j.review).toMatchObject({
          total: day * 3 + attempt + 1,
          today: attempt + 1,
        });
        j.waitingSince = now + 1;
        now += 3600000;
      }
      expect(beginReview(s, adapter.snapshot(), now)).toBeUndefined();
      now += 21 * 3600000;
    }
    expect(beginReview(s, adapter.snapshot(), now)).toBeUndefined();
    expect(j.review?.total).toBe(9);
    expect(db.ledger.pending()).toEqual([]);
  } finally {
    await close();
  }
});

test.each([
  "unregistered order",
  "different owner",
  "player work",
  "prior placement",
  "changed policy",
  "a different reason",
  "absent player",
  "emergency",
  "expired budget",
  "disabled skills",
  "pending receipt",
  "previous action",
  "reserved allowance",
  "retired authorization",
  "unresolved game transfer",
])(
  "the recorded lighting shortage stops requesting a torch after %s",
  async (name) => {
    const f = await lightingWait();
    try {
      expect(campNeedsTorch(f.s, f.adapter.snapshot())).toBe(true);
      exclusions[name](f);
      expect(campNeedsTorch(f.s, f.adapter.snapshot())).toBe(false);
      expect(f.j.started).toBe(name === "prior placement");
    } finally {
      await f.close();
    }
  },
);
test("only one uncovered lighting gap can request a torch, without modifying the survey or clock", async () => {
  const f = await lightingWait();
  const { s, j, adapter } = f;
  try {
    const needs = () => campNeedsTorch(s, adapter.snapshot());
    const saved = structuredClone(j);
    expect(needs()).toBe(true);
    expect(j).toEqual(saved);
    for (const item of ["coal", "torch"]) {
      adapter.world.inventory[item] = 1;
      expect(needs()).toBe(false);
      delete adapter.world.inventory[item];
    }
    j.review!.total = 9;
    expect(needs()).toBe(false);
    j.review!.total = 1;
    j.survey!.accepted = 0;
    expect(needs()).toBe(false);
    j.survey!.accepted = 1;
    s.control(f.g.id, "pause", "manual");
    expect(needs()).toBe(false);
  } finally {
    await f.close();
  }
});

test.each(["received", "uncertain", "refused", "replaced"])(
  "a cabin torch is reserved for the same order throughout the backoff: %s",
  async (result) => {
    const f = await lightingWait();
    const { s, cfg, g, j, db, adapter } = f;
    cfg.SELF_CARE = true;
    cfg.CAMP_HANDOFF = true;
    const original = structuredClone(j.review),
      when = j.waitingSince! + 300000;
    const body: HandoffRequest = {
      phase: "offer",
      issuedAt: Date.now(),
      terms: {
        id: randomUUID(),
        owner: randomUUID(),
        session: randomUUID(),
        workerSession: randomUUID(),
        world: cfg.world,
        dimension: "overworld",
        donorAt: p(1),
        workerAt: p(0),
        item: "torch",
        count: 1,
        slot: 0,
        held: 2,
        before: 0,
        carried: 4,
      },
    };
    const t = body.terms;
    s.session.confirm = async () => ({
      status: "observed",
      world: cfg.world,
      campHandoff: true,
      worker: true,
      workerAt: t.workerAt,
      workerDimension: "overworld",
      workerSession: t.workerSession,
      players: [
        {
          uuid: t.owner,
          session: t.session,
          at: t.donorAt,
          name: "Donor",
          hungry: false,
          dimension: t.dimension,
        },
      ],
    });
    const send = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      expect(reserved("torch", [db.goal(g.id)!])).toBe(1);
      if (result === "refused") return Response.json({ status: "changed" });
      adapter.world.inventory.torch = 1;
      if (result === "uncertain") throw Error("lost");
      return Response.json({
        status: "received",
        issuedAt: body.issuedAt,
        terms: t,
        proof: randomUUID(),
        time: Date.now(),
        agent: cfg.MC_USERNAME,
        heldAfter: 1,
        after: 1,
        carriedAfter: 4,
      });
    });
    try {
      expect(await s.requestHandoff(body)).toEqual({ status: "offer" });
      expect(reserved("torch", [g])).toBe(0);
      if (result === "replaced") {
        const replacement = structuredClone(g);
        replacement.id = randomUUID();
        s.goals.set(replacement.id, replacement);
        db.set(key, replacement.id);
        expect(campNeedsTorch(s, adapter.snapshot())).toBe(true);
      }
      const outcome = await s.requestHandoff({ ...body, phase: "confirm" });
      expect(outcome.status).toBe(
        result === "received"
          ? "received"
          : result === "uncertain"
            ? "review"
            : "changed",
      );
      expect(send).toHaveBeenCalledTimes(result === "replaced" ? 0 : 1);
      expect(j.review).toEqual(original);
      const held = result === "received" || result === "uncertain";
      expect(reserved("torch", [g])).toBe(held ? 1 : 0);
      expect(db.goal(g.id)?.shelter?.torchHandoff).toBe(
        held ? t.id : undefined,
      );
      expect(beginReview(s, adapter.snapshot(), when - 1)).toBeUndefined();
      if (result !== "replaced")
        expect(beginReview(s, adapter.snapshot(), when)).toBe(
          result === "received" ? g : undefined,
        );
      expect(db.ledger.usage("torches").total).toBe(0);
    } finally {
      await f.close();
      send.mockRestore();
    }
  },
);

test("expanded site reviews keep both the waiting period and the previous job counters", async () => {
  const f = fixture(),
    j = f.j,
    caps = { daily: 6, total: 36 };
  try {
    const now = Date.parse("2026-12-14T12:00:00+08:00");
    const at = now - 3 * 3600000;
    j.waitingSince = at;
    j.review = {
      at,
      day: beijingDay(at),
      today: 3,
      total: 9,
      automatic: true,
      version: "camp",
    };
    expect(reviewWindow(j, now, caps)).toMatchObject({
      reason: undefined,
      daily: 6,
      limit: 36,
      today: 3,
      total: 9,
    });
    expect(reviewWindow(j, at + 1, caps).reason).toMatch(/等待/);
    j.review.today = 6;
    expect(reviewWindow(j, now, caps).reason).toMatch(/等待/);
    expect(reviewWindow(j, now + 86400000, caps)).toMatchObject({
      today: 0,
      total: 9,
      reason: undefined,
    });
    j.review.total = 36;
    expect(reviewWindow(j, now + 86400000, caps).reason).toMatch(/已用完/);
    expect(reviewWindow(j, now).reason).toMatch(/已用完/);
  } finally {
    await f.close();
  }
});

test("a reachable exposed coal seam can wake the original order, never from a view or a stale path", async () => {
  const f = await lightingWait(),
    { s, j, g, adapter, db } = f;
  try {
    const ore = p(-8, -7);
    adapter.set(ore, "coal_ore");
    const observe = vi
      .fn<() => string | undefined>()
      .mockReturnValue(undefined);
    s.adapter.observedPath = observe;
    const when = campView(s).review!.nextAt!;
    expect(campNeedsTorch(s, adapter.snapshot())).toBe(true);
    const probe = (time: number) => beginReview(s, adapter.snapshot(), time);
    expect(probe(when - 1)).toBeUndefined();
    expect(observe).not.toHaveBeenCalled();
    expect(probe(when)).toBeUndefined();
    expect(observe).toHaveBeenCalledTimes(1);
    observe.mockReturnValue("[]");
    expect(probe(when + 29999)).toBeUndefined();
    expect(observe).toHaveBeenCalledTimes(1);
    expect(j.review?.total).toBe(1);
    expect(probe(when + 30000)).toBe(g);
    expect(j.review).toMatchObject({ total: 2, surfaceCoal: true });
    expect(db.ledger.usage("coal").total).toBe(0);
    expect(adapter.blockAt(ore)).toBe("coal_ore");
    expect(db.ledger.pending()).toEqual([]);
  } finally {
    await f.close();
  }
});

test.each([
  "no proof",
  "protected",
  "outside",
  "covered",
  "no quota",
  "offline",
  "manual pause",
  "danger",
  "missing wood",
])("no coal recovery for %s", async (condition) => {
  const f = await lightingWait(),
    { s, j, adapter, db, g } = f;
  try {
    const ore = condition === "outside" ? p(-12, -7) : p(-8, -7);
    adapter.set(ore, "coal_ore");
    const when = campView(s).review!.nextAt!;
    if (condition !== "no proof") s.adapter.observedPath = () => "[]";
    if (condition === "covered") adapter.set({ ...ore, y: 100 }, "stone");
    if (condition === "protected") s.adapter.siteConflict = () => "protected";
    if (condition === "no quota")
      db.ledger.finish(
        db.ledger.begin(
          "prior",
          "skill",
          {},
          { coal: db.ledger.remaining("coal") },
        ),
      );
    if (condition === "offline") s.session.allowed = () => false;
    if (condition === "manual pause") s.control(g.id, "pause");
    if (condition === "danger") adapter.world.danger = true;
    if (condition === "missing wood") adapter.world.inventory.oak_log = 0;
    expect(beginReview(s, adapter.snapshot(), when)).toBeUndefined();
    expect(j.review?.total).toBe(1);
  } finally {
    await f.close();
  }
});

test("a disconnect after an accepted survey reports an interruption without retrying the ticket", async () => {
  const f = fixture(),
    { s, adapter, db, g, j } = f;
  const act = vi.spyOn(adapter, "act");
  vi.spyOn(s.llm, "chooseShelter").mockImplementationOnce(async () => {
    adapter.events.emit("disconnect", "interrupted");
    throw Error("connection interrupted");
  });
  try {
    adapter.events.emit("ready");
    await vi.waitFor(() => expect(g.reason).toContain("复勘中断"));
    expect(g.state).toBe("paused");
    expect(j.survey?.accepted).toBeGreaterThan(0);
    expect(j.waiting).toBe("review");
    const v = campView(s);
    expect(v.observation).toContain("复勘中断");
    expect(v.summary).not.toContain("没找到");
    expect(v.review).toMatchObject({
      total: 1,
      nextAt: j.waitingSince! + 300_000,
    });
    expect(beginReview(s, adapter.snapshot())).toBeUndefined();
    expect(act).not.toHaveBeenCalled();
    expect(db.ledger.pending()).toEqual([]);
    expect(db.goals()).toHaveLength(1);
    expect(s.control(g.id, "pause")).toBeTruthy();
    expect(
      beginReview(s, adapter.snapshot(), v.review!.nextAt! + 1),
    ).toBeUndefined();
  } finally {
    await f.close();
  }
});

test.each(["queued", "running"] as const)(
  "a %s review interrupted by restart retains its count and backoff",
  async (state) => {
    const { s, g, adapter, cfg, db, attach } = fixture();
    let next: Scheduler | undefined;
    try {
      expect(beginReview(s, adapter.snapshot())).toBe(g);
      await s.close();
      g.state = state;
      db.save(g);
      const second = new MockAdapter();
      second.start();
      next = new Scheduler(cfg, second, db);
      attach(next);
      const v = campView(next);
      expect(v.state).toBe("paused");
      expect(v.summary).toContain("复勘中断");
      expect(v.summary).not.toContain("没找到");
      expect(v.review?.total).toBe(1);
      expect(
        beginReview(next, second.snapshot(), v.review!.nextAt! - 1),
      ).toBeUndefined();
      expect(beginReview(next, second.snapshot(), v.review!.nextAt!)?.id).toBe(
        g.id,
      );
      expect(next.goals.get(g.id)?.shelter?.review?.total).toBe(2);
      expect(db.ledger.pending()).toEqual([]);
    } finally {
      await (next ?? s).close();
      db.close();
    }
  },
);

test("a lighting probe cannot charge a new review after its presence sample expires", async () => {
  const f = await lightingWait(),
    { s, j, adapter, db } = f;
  try {
    adapter.set(p(-8, -7), "coal_ore");
    const when = campView(s).review!.nextAt!;
    let available = true;
    s.session.allowed = () => available;
    s.adapter.observedPath = () => {
      available = false;
      return "[]";
    };
    expect(beginReview(s, adapter.snapshot(), when)).toBeUndefined();
    expect(available).toBe(false);
    expect(j.review?.total).toBe(1);
    expect(db.ledger.pending()).toEqual([]);
  } finally {
    await f.close();
  }
});
