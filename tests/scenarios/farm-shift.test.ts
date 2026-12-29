import { randomUUID } from "node:crypto";
import { createApi } from "../../apps/server/api.ts";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  farmAttempt,
  farmPolicy,
  watchSample,
  farmWindow,
  lastClosedWindow,
} from "../../packages/engine/cognition/farm-time.ts";
import type {
  GardenSample,
  GardenTerms,
} from "../../packages/engine/cognition/garden.ts";
import {
  loneCreeper,
  verifyCorridor,
} from "../../packages/engine/cognition/farm-retreat.ts";
import {
  farmRecord,
  recoveryPlan,
  type FarmReport,
} from "../../packages/engine/cognition/farm-report.ts";
import { phantomWarning } from "../../packages/engine/cognition/farm-watch.ts";
import { config } from "../../packages/engine/config.ts";
import { MockAdapter } from "../../packages/engine/embodiment/mock.ts";
import { beijingDay } from "../../packages/engine/memory/action-ledger.ts";
import { Store } from "../../packages/engine/memory/store.ts";
import { Scheduler } from "../../packages/engine/runtime/scheduler.ts";
import type { Presence } from "../../packages/engine/runtime/session.ts";

const at = (x: number, z = 0, y = 64) => ({ x, y, z });
const table = at(-6),
  water = at(12, 0, 63),
  tree = at(4, -5),
  grass = at(1);
const zone = {
  dimension: "overworld",
  min: at(-35, -22, 58),
  max: at(36, 22, 82),
};
const pilot = {
  center: at(-26),
  version: "grain",
  world: "simulation",
  workstations: [{ block: "crafting_table", at: table }],
};
const policy = {
  hours: [9, 13, 17, 21],
  minute: 15,
  duration: 20,
  requireSync: false,
};
const start = Date.parse("2028-02-29T09:15:00+08:00");
const env = {
  MC_WORLD: pilot.world,
  SESSION_MODE: "dynamic",
  AUTONOMY: "true",
  ORDER_BRIDGE_TOKEN: randomUUID(),
  SELF_CARE: "true",
  CAMP_HANDOFF: "true",
  CAMP_GARDEN: "true",
  CAMP_WHEAT: "true",
  SPAWN_PILOT: JSON.stringify(pilot),
  CAMP_FARM_SHIFT: JSON.stringify(policy),
  PATROL_POLICY: JSON.stringify({
    id: "farm",
    world: pilot.world,
    zone,
    supplyZone: zone,
    routes: [],
    limits: { cobblestone: 1, torch: 1, berryBushes: 2 },
  }),
  API_KEY: "test-only",
  MODEL: "simulation",
};
const tick = (ms = 500) => vi.advanceTimersByTimeAsync(ms);
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(start - 2000);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

test("Beijing slots end exclusively and only the first five seconds can open one", () => {
  let prior;
  for (let i = 0; i < 4; i++) {
    const slot = start + 4 * 3600000 * i;
    expect(farmWindow(policy, slot - 1)).toMatchObject({ next: slot });
    expect(farmAttempt(policy, slot - 1, prior)).toBeUndefined();
    expect(farmAttempt(policy, slot + 5000, prior)).toBeUndefined();
    const now = farmAttempt(policy, slot + 4999, prior);
    expect(now).toEqual({ start: slot, count: i + 1 });
    expect(farmAttempt(policy, slot, now)).toBeUndefined();
    expect(farmWindow(policy, slot + 1199999).start).toBe(slot);
    expect(farmWindow(policy, slot + 1200000).start).toBeUndefined();
    prior = now;
  }
  expect(
    farmAttempt(
      { ...policy, hours: [1, 2, 3, 22] },
      start + 13 * 3600000,
      prior,
    ),
  ).toBeUndefined();
  expect(farmAttempt(policy, start, prior)).toBeUndefined();
  expect(farmAttempt(policy, start + 86400000, prior)).toEqual({
    start: start + 86400000,
    count: 1,
  });
  expect(farmWindow(policy, start + 12 * 3600000).next).toBe(start + 86400000);
  expect(
    farmAttempt({ ...policy, minute: 38 }, start + 23 * 60000, {
      start,
      count: 1,
    }),
  ).toBeUndefined();
  const midnight = Date.parse("2027-01-01T00:00:00+08:00");
  const p = { ...policy, hours: [0, 23], minute: 40 };
  expect(farmWindow(p, midnight - 1).end).toBe(midnight);
  expect(farmWindow(p, midnight)).toEqual({ next: midnight + 2400000 });
});

test("only an explicit bounded schedule with all prerequisites can opt in", () => {
  expect(config({}).farmShift).toBeUndefined();
  expect(config(env).farmShift).toEqual(policy);
  for (const change of [
    { CAMP_WHEAT: "false" },
    { AUTONOMY: "false" },
    { CAMP_FARM_SHIFT: "" },
    { SESSION_MODE: "always" },
  ])
    expect(() => config({ ...env, ...change })).toThrow();
  for (const change of [
    { hours: [] },
    { hours: [0, 1, 2, 3, 4] },
    { hours: [9, 9] },
    { hours: [13, 9] },
    { hours: [24] },
    { minute: -1 },
    { minute: 41 },
    { minute: 0.5 },
    { duration: 21 },
    { duration: 0 },
    { requireSync: "true" },
    { always: true },
    { retreat: "true" },
    { retreat: null },
    { retreat: { enabled: true } },
    { phantomPair: true },
    { phantomPair: true, phantomWatch: false },
    { phantomPair: "true", phantomWatch: true },
    { phantomPair: 1, phantomWatch: true },
    { phantomPair: null },
    { phantomRecheck: true },
    { phantomRecheck: true, phantomWatch: false },
    { phantomRecheck: "true", phantomWatch: true },
    { phantomRecheck: null, phantomWatch: true },
    { phantomWatch: 1 },
    { phantomWatch: "true" },
    { phantomWatch: null },
  ])
    expect(farmPolicy.safeParse({ ...policy, ...change }).success).toBe(false);
});

function fixture(
  db = new Store(":memory:"),
  schedule:
    | (typeof policy & {
        retreat?: boolean;
        phantomWatch?: boolean;
        phantomPair?: boolean;
        phantomRecheck?: boolean;
        canopyWait?: boolean;
      })
    | undefined = policy,
) {
  const a = new MockAdapter();
  const s = new Scheduler(
    config({
      ...env,
      CAMP_FARM_SHIFT: schedule ? JSON.stringify(schedule) : undefined,
    }),
    a,
    db,
  );
  const login = vi.spyOn(a, "start");
  const leave = vi.spyOn(a, "close");
  a.set(table, "crafting_table");
  a.set(water, "water");
  a.set(tree, "oak_log");
  a.set({ ...tree, y: 65 }, "oak_log");
  a.set({ ...tree, y: 66 }, "oak_leaves");
  a.set(grass, "short_grass");
  a.set(at(-1), "sweet_berry_bush");
  s.adapter.gardenSources = (n) => [
    n === "water" ? water : n === "short_grass" ? grass : tree,
  ];
  const grain = {
    wheat: 0,
    timber: 0,
    seeds: 0,
    hoe: -1,
    slots: 36,
    sticks: 0,
    bread: 0,
  };
  const stock = { seeds: 0, wear: -1, carrots: 0, food: 0, room: 2304, grain };
  const garden: GardenSample = {
    blocked: false,
    plots: [],
    stock,
    day: beijingDay(Date.now()),
    used: 0,
    today: 0,
    limits: s.cfg.limits.garden,
    wheatTable: table,
  };
  const farm: NonNullable<Presence["farm"]> = {
    policy: structuredClone(schedule ?? policy),
    time: Date.now(),
    occupied: false,
    busy: false,
    account: false,
    blocked: false,
  };
  const sample: Presence = {
    status: "observed",
    world: pilot.world,
    worker: false,
    workerAt: at(0),
    workerSession: randomUUID(),
    workerDimension: "overworld",
    campHandoff: true,
    handoffBlocked: false,
    garden,
    pilotVersion: pilot.version,
    spawn: { at: pilot.center, dimension: "overworld", protectionRadius: 0 },
    players: [],
    farm,
  };
  const log: string[] = [];
  const actions: GardenTerms[] = [];
  const effect = {
    slowLogin: 0,
    arrival: false,
    refuse: false,
    recheck: undefined as unknown,
    offline: false,
    hold: false,
    lose: false,
    skew: 0,
    confirm: undefined as (() => void) | undefined,
  };
  const proof = (t: GardenTerms) => ({
    terms: t,
    status: "verified",
    agent: "MCAgentT",
    proof: randomUUID(),
    time: t.issuedAt,
    age: -1,
    gross: 0,
    after: t.before,
  });
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname;
    const input = JSON.parse(String(init.body));
    log.push(path);
    if (path === "/presence") {
      if (effect.offline) throw Error("unavailable");
      if (effect.slowLogin && s.farm.connecting) {
        await new Promise((resolve) => setTimeout(resolve, effect.slowLogin));
        effect.slowLogin = 0;
      }
      farm.time = Date.now() + effect.skew;
      farm.account = a.world.online;
      sample.worker = a.world.online && !effect.hold;
      sample.workerAt = a.world.at;
      if (farm.canopy && a.world.at.z === farm.canopy.to.z)
        farm.canopy.phase = "sheltered";
      if (farm.active && s.farm.view().last?.steps) effect.confirm?.();
      return Response.json(sample);
    }
    if (path === "/farm/canopy") {
      if (input.farm !== farm.active || farm.canopy || effect.refuse)
        return Response.json({ status: "changed" });
      farm.canopy = { from: input.from, to: input.to, phase: "moving" };
      return Response.json({ status: "reserved" });
    }
    if (path === "/farm/start") {
      if (effect.refuse) return Response.json({ status: "changed" });
      if (effect.arrival) farm.occupied = true;
      effect.recheck = input.recheck;
      farm.active = input.id;
      farm.busy = true;
      farm.last = input.stamp;
      return Response.json({ status: "reserved", id: input.id });
    }
    if (path === "/garden/shift") {
      if (!farm.active || input.shift !== farm.active)
        throw Error("wrong shift");
      const t = input.terms as GardenTerms;
      actions.push(t);
      if (t.action === "seed") a.set(t.at, "air");
      if (effect.lose) throw Error("lost reply");
      return Response.json(proof(t));
    }
    if (path === "/garden/receipt" && actions[0])
      return Response.json(proof(actions[0]));
    throw Error("unexpected " + path);
  });
  const bed = () => {
    a.set(at(9), "wheat");
    a.set(at(9, 0, 63), "farmland");
    garden.plots.push({
      id: randomUUID(),
      slot: 1,
      stage: "growing",
      crop: "wheat",
      age: 2,
      condition: "clear",
      at: at(9),
    });
  };
  const close = async () => {
    await s.close();
    db.close();
  };
  return {
    s,
    a,
    login,
    leave,
    db,
    garden,
    grain,
    stock,
    farm,
    sample,
    log,
    actions,
    effect,
    bed,
    close,
  };
}

test("empty farm login cannot grant ordinary work, take berries, request a model or spend twice", async () => {
  const f = fixture();
  try {
    const patrol = vi.spyOn(f.s.patrol, "tick"),
      restock = vi.spyOn(f.s.restock, "tick");
    f.s.start();
    await tick(1999);
    expect(f.login).not.toHaveBeenCalled();
    await tick(1);
    expect(f.login).toHaveBeenCalledTimes(1);
    expect(f.s.session.allowed()).toBe(false);
    expect(f.s.session.view()).toMatchObject({ state: "farming", count: 0 });
    await expect(f.s.checkModel()).rejects.toThrow(/农务/);
    await expect(
      f.s.skills.run(
        { id: "moveTo", args: { at: at(2) } },
        new AbortController().signal,
        true,
        "",
      ),
    ).rejects.toThrow(/认证/);
    await tick();
    expect(f.actions.map((t) => t.action)).toEqual(["seed"]);
    expect(f.db.ledger.usage("clearing").total).toBe(1);
    expect(f.s.farm.view().last).toMatchObject({ cleared: 1, start, steps: 1 });
    expect(f.s.garden.pending).toBe(false);
    expect(f.s.goals.size).toBe(0);
    expect(patrol).not.toHaveBeenCalled();
    expect(restock).not.toHaveBeenCalled();
    expect([...new Set(f.log)]).toEqual([
      "/presence",
      "/farm/start",
      "/garden/shift",
    ]);
    f.s.farm.pause(true);
    expect(f.a.world.online).toBe(false);
    f.s.farm.pause(false);
    await tick(8000);
    expect(f.login).toHaveBeenCalledTimes(1);
  } finally {
    await f.close();
  }
});

type Scene = ReturnType<typeof fixture>;
const deny: Record<string, (f: Scene) => void> = {
  "Fabric disabled": (f) => delete f.sample.farm,
  "mismatched schedule": (f) => {
    f.farm.policy.minute = 14;
  },
  "guest awaiting authentication": (f) => {
    f.farm.occupied = true;
  },
  "existing session on server": (f) => {
    f.farm.busy = true;
  },
  "handoff unknown": (f) => {
    delete f.sample.handoffBlocked;
  },
  "server blocked": (f) => {
    f.farm.blocked = true;
  },
  "server clock ahead": (f) => {
    f.effect.skew = 8000;
  },
  "already used on Fabric": (f) => {
    f.farm.last = { start, count: 1 };
  },
  "inconsistent harvest limit": (f) => {
    f.garden.limits = { daily: 7, total: 64 };
  },
  "changed workstation": (f) => {
    f.garden.wheatTable = at(5);
  },
  "garden review": (f) => {
    f.garden.grainMismatch = true;
  },
  "handoff pending": (f) => {
    f.sample.handoffBlocked = true;
  },
  "pilot changed": (f) => {
    f.sample.pilotVersion = "other";
  },
  "wrong world": (f) => {
    f.sample.world = "second";
  },
  emergency: (f) => {
    f.s.emergency();
  },
  revoked: (f) => {
    f.s.controlPatrol("revoke");
  },
  paused: (f) => {
    f.s.farm.pause(true);
  },
};
test.each(Object.entries(deny))(
  "skips an unsafe start: %s",
  async (_, change) => {
    const f = fixture();
    try {
      change(f);
      f.s.start();
      await tick(8000);
      expect(f.login).not.toHaveBeenCalled();
      expect(f.log).not.toContain("/farm/start");
      expect(f.s.session.allowed()).toBe(false);
    } finally {
      await f.close();
    }
  },
);

test("claim is consumed before login even if Fabric refuses", async () => {
  const f = fixture();
  try {
    f.effect.refuse = true;
    f.s.start();
    await tick(2600);
    f.effect.refuse = false;
    await tick(1500);
    expect(f.login).not.toHaveBeenCalled();
    expect(f.log.filter((p) => p === "/farm/start")).toHaveLength(1);
    expect(f.s.farm.view().last?.reason).toContain("许可");
  } finally {
    await f.close();
  }
});

test("an interrupted attempt survives restart, clock rollback and missing peer history", async () => {
  const f = fixture();
  f.bed();
  f.s.start();
  await tick(2500);
  expect(f.s.farm.exclusive).toBe(true);
  const copied = f.db.db
    .prepare("select key,json from settings where key like '%camp.farm%'")
    .get();
  await f.close();
  const db = new Store(":memory:");
  db.set(String(copied!.key), JSON.parse(String(copied!.json)));
  vi.setSystemTime(start - 1500);
  const g = fixture(db);
  try {
    expect(g.s.farm.view().last?.reason).toContain("中断");
    g.s.start();
    await tick(5000);
    expect(g.login).not.toHaveBeenCalled();
    expect(g.log).not.toContain("/farm/start");
    vi.setSystemTime(start + 4 * 3600000 - 2000);
    await tick(2500);
    expect(g.login).toHaveBeenCalledTimes(1);
    expect(g.s.farm.view().last?.count).toBe(2);
  } finally {
    await g.close();
  }
});

test.each([
  "late restart",
  "wall clock jump",
  "pause until opening",
  "last sample unavailable",
])("does not catch up after %s", async (reason) => {
  const f = fixture();
  try {
    if (reason === "late restart") vi.setSystemTime(start + 50);
    if (reason === "pause until opening") f.s.farm.pause(true);
    if (reason === "last sample unavailable") f.effect.offline = true;
    f.s.start();
    await tick(500);
    if (reason === "wall clock jump") vi.setSystemTime(start + 50);
    await tick(1600);
    f.effect.offline = false;
    f.s.farm.pause(false);
    await tick(3000);
    expect(f.login).not.toHaveBeenCalled();
  } finally {
    await f.close();
  }
});

const halt: Record<string, (f: Scene) => void> = {
  "unauthenticated arrival": (f) => {
    f.farm.occupied = true;
  },
  "world mismatch": (f) => {
    f.sample.world = "other";
  },
  "worker session replaced": (f) => {
    f.sample.workerSession = randomUUID();
  },
  "server permit lost": (f) => {
    delete f.farm.active;
  },
  "worker lost": (f) => {
    f.effect.hold = true;
  },
  "server lost": (f) => {
    f.effect.offline = true;
  },
  hurt: (f) => {
    f.a.world.health--;
  },
  threat: (f) => {
    f.a.world.hostiles = [at(1)];
  },
  "hazard event": (f) => f.a.events.emit("hazard"),
  "unexpected disconnect": (f) => f.a.close(),
  "clock rollback": () => vi.setSystemTime(start - 1000),
  "clock jump": () => vi.setSystemTime(start + 40000),
  "outside supply area": (f) => {
    f.a.world.at = at(40);
  },
  "rations complete": (f) => {
    f.a.world.inventory.bread = f.grain.bread = f.stock.food = 4;
  },
  "server ledger blocked": (f) => {
    f.garden.grainMismatch = true;
  },
  "garden limit": (f) => {
    f.garden.used = f.garden.today = f.garden.limits!.daily;
  },
  "pending handoff": (f) => {
    f.sample.handoffBlocked = true;
  },
  "patrol suspended": (f) => f.s.controlPatrol("pause"),
  emergency: (f) => f.s.emergency(),
};
test.each(Object.entries(halt))(
  "ends the shift without a second login after %s",
  async (_, interrupt) => {
    const f = fixture();
    f.bed();
    try {
      f.s.start();
      await tick(3000);
      expect(f.s.farm.exclusive).toBe(true);
      interrupt(f);
      await tick(2000);
      expect(f.s.farm.view().last?.finished).toBeDefined();
      expect(f.login).toHaveBeenCalledTimes(1);
      expect(f.a.world.online).toBe(false);
      expect(f.actions).toHaveLength(0);
    } finally {
      await f.close();
    }
  },
);

test.each([
  ["arrival", "玩家"],
  ["unsafe", "安全"],
  ["hurt", "受伤"],
  ["environment", "环境"],
  ["phantom", "幻翼"],
  ["approaching", "接近"],
  ["watchTimeout", "超时"],
  ["watchLost", "无法持续"],
  ["watchMissing", "追踪"],
  ["watchStale", "计时"],
  ["watchOccluded", "遮挡"],
  ["hostile", "敌对生物"],
  ["hostiles", "多个"],
  ["noRoute", "短撤条件"],
  ["interrupted", "观察中断"],
  ["targetLost", "原先的普通苦力怕"],
  ["additional", "其他敌对生物"],
  ["deviation", "落点、距离"],
  ["corridor", "障碍或危险"],
  ["again", "再次遇险"],
] as const)(
  "a disconnect can precede the matching server report for %s",
  async (ended, expected) => {
    const f = fixture();
    try {
      f.bed();
      f.s.start();
      await tick(3000);
      f.a.close();
      f.farm.busy = false;
      delete f.farm.active;
      f.farm.ended = ended;
      f.farm.last = { start: start - 86400000, count: 1 };
      await tick(1000);
      expect(f.s.farm.view().last?.reason).toContain("断线");
      f.farm.last.start = start;
      await tick(1000);
      expect(f.s.farm.view().last?.reason).toContain(expected);
      expect(f.s.farm.view().last?.exit).toBe(ended);
      expect(f.login).toHaveBeenCalledTimes(1);
      expect(f.s.farm.exclusive).toBe(false);
    } finally {
      await f.close();
    }
  },
);

test("the first player ends solo work before regular authenticated scheduling can start", async () => {
  const f = fixture();
  f.bed();
  try {
    f.s.start();
    await tick(2600);
    f.farm.occupied = true;
    await tick();
    expect(f.leave).toHaveBeenCalledTimes(1);
    expect(f.s.session.allowed()).toBe(false);
    expect(f.s.farm.view().last?.reason).toContain("玩家");
    await tick(1000);
    expect(f.login).toHaveBeenCalledTimes(1);
    f.sample.players.push({
      uuid: randomUUID(),
      session: randomUUID(),
      name: "Guest",
      at: at(2),
      dimension: "overworld",
      hungry: false,
    });
    f.a.world.inventory.bread = f.grain.bread = f.stock.food = 4;
    await tick(1100);
    expect(f.login).toHaveBeenCalledTimes(2);
    expect(f.s.farm.exclusive).toBe(false);
    expect(f.s.session.allowed()).toBe(true);
    expect(f.s.session.view().state).toBe("ready");
    expect(f.s.farm.view().last?.reason).toContain("玩家");
  } finally {
    await f.close();
  }
});

test("the final observer can veto a seed hit without creating a ticket", async () => {
  const f = fixture();
  try {
    f.effect.confirm = () => {
      f.farm.occupied = true;
    };
    f.s.start();
    await tick(4100);
    expect(f.login).toHaveBeenCalledTimes(1);
    expect(f.actions).toHaveLength(0);
    expect(f.db.ledger.usage("clearing").total).toBe(0);
    expect(f.s.garden.pending).toBe(false);
    expect(f.s.farm.exclusive).toBe(false);
  } finally {
    await f.close();
  }
});

test("a lost empty-shift response triggers only a receipt lookup, even after leaving", async () => {
  const f = fixture();
  try {
    f.effect.lose = true;
    f.s.start();
    await tick(3000);
    expect(f.s.garden.pending).toBe(true);
    expect(f.a.world.online).toBe(false);
    expect(f.db.ledger.usage("clearing").held).toBe(1);
    await tick(5000);
    expect(f.s.garden.pending).toBe(false);
    expect(f.actions).toHaveLength(1);
    expect(f.db.ledger.usage("clearing")).toMatchObject({ total: 1, held: 0 });
    expect(f.log.filter((x) => x.includes("/garden/"))).toEqual([
      "/garden/shift",
      "/garden/receipt",
    ]);
    expect(f.s.garden.view().last).toMatchObject({
      action: "seed",
      recovered: true,
    });
    expect(f.s.farm.view().last).toMatchObject({ cleared: 1, recovered: 1 });
    expect(f.s.farm.view().summary).toContain("已核实原回执");
  } finally {
    await f.close();
  }
});

test("an immature crop may grow until the deadline but no wider session opens", async () => {
  const f = fixture(new Store(":memory:"), { ...policy, duration: 1 });
  try {
    f.bed();
    const skills = vi.spyOn(f.a, "act");
    f.s.start();
    await tick(57500);
    expect(f.s.farm.view().last?.growthMs).toBeGreaterThan(50000);
    expect(f.a.world.online).toBe(true);
    expect(f.s.farm.view().last?.reason).toContain("成熟");
    await tick(4500);
    expect(f.a.world.online).toBe(false);
    expect(f.s.farm.exclusive).toBe(false);
    expect(f.login).toHaveBeenCalledTimes(1);
    expect(f.actions).toHaveLength(0);
    expect(skills).not.toHaveBeenCalled();
  } finally {
    await f.close();
  }
});

test("a player arriving while the reservation is confirmed prevents a login", async () => {
  const f = fixture();
  try {
    f.effect.arrival = true;
    f.s.start();
    await tick(2500);
    f.farm.occupied = false;
    await tick(5000);
    expect(f.login).not.toHaveBeenCalled();
    expect(f.actions).toHaveLength(0);
    expect(f.s.farm.view().last?.reason).toContain("上线前");
    expect(f.log.filter((p) => p === "/farm/start")).toHaveLength(1);
  } finally {
    await f.close();
  }
});

test("only the admin may suspend future shifts and resumption cannot force a login", async () => {
  const f = fixture(),
    token = randomUUID();
  const api = await createApi(f.s, token);
  const headers = { authorization: "Bearer " + token };
  try {
    await api.ready();
    const url = "/api/farm";
    for (const key of ["", env.ORDER_BRIDGE_TOKEN]) {
      const bad = { authorization: "Bearer " + key };
      expect((await api.inject({ url, headers: bad })).statusCode).toBe(401);
      expect(
        (
          await api.inject({
            url: url + "/pause",
            method: "POST",
            headers: bad,
          })
        ).statusCode,
      ).toBe(401);
    }
    const control = (op: string) =>
      api.inject({ url: url + "/" + op, method: "POST", headers });
    expect((await control("start")).statusCode).toBe(400);
    expect((await control("pause")).json().paused).toBe(true);
    const copy = new Scheduler(config(env), new MockAdapter(), f.db);
    expect(copy.farm.view().paused).toBe(true);
    await copy.close();
    f.s.start();
    await tick(2200);
    expect((await control("resume")).json().paused).toBe(false);
    await tick(3000);
    expect(f.login).not.toHaveBeenCalled();
    expect((await api.inject({ url, headers })).json()).toMatchObject({
      enabled: true,
      paused: false,
      active: false,
    });
  } finally {
    await api.close();
    await f.close();
  }
});

test("verified meals rely on the ordinary food count and never open a supply task", async () => {
  const f = fixture();
  try {
    f.bed();
    f.a.world.food = 16;
    f.a.latency = 30;
    f.stock.food = 1;
    f.grain.bread = 1;
    f.a.world.inventory.bread = 1;
    f.s.start();
    await tick(3000);
    // Advancing the scheduler clock does not finish asynchronous adapter I/O.
    await f.s.farm.settled();
    expect(f.s.farm.view().last?.meals).toBe(1);
    expect(f.a.world.food).toBe(20);
    expect(f.s.survival.view()).toMatchObject({ online: true, stock: 0 });
    expect(f.s.goals.size).toBe(0);
    expect(f.actions).toHaveLength(0);
    expect(f.log).not.toContain("/rations/claim");
  } finally {
    await f.close();
  }
});

test("a cold server can finish the login without granting work on a stale observation", async () => {
  const f = fixture();
  try {
    f.effect.slowLogin = 6500;
    f.s.start();
    await tick(8000);
    expect(f.s.farm.connecting).toBe(true);
    expect(f.s.farm.allowed()).toBe(false);
    expect(f.s.session.allowed()).toBe(false);
    expect(f.actions).toHaveLength(0);
    await tick(1000);
    expect(f.s.farm.connecting).toBe(false);
    expect(f.actions.map((a) => a.action)).toEqual(["seed"]);
    expect(f.login).toHaveBeenCalledTimes(1);
  } finally {
    await f.close();
  }
});

test("the most recently closed window is a Beijing wall-clock projection", () => {
  const minute = 60000,
    day = 86400000;
  expect(lastClosedWindow(policy, start + 20 * minute - 1)).toBe(
    start - 12 * 3600000,
  );
  expect(lastClosedWindow(policy, start + 20 * minute)).toBe(start);
  expect(lastClosedWindow(policy, start + day + 20 * minute)).toBe(start + day);
  const one = { ...policy, hours: [23], minute: 40 };
  const midnight = Date.parse("2028-03-01T00:00:00+08:00");
  expect(lastClosedWindow(one, midnight - 1)).toBe(
    midnight - day - 20 * minute,
  );
  expect(lastClosedWindow(one, midnight)).toBe(midnight - 20 * minute);
});
test("a power gap is visible only against matching records, with no synthetic skip or charge", async () => {
  const key = JSON.stringify(["camp.farm", pilot.world, "MCAgentT"]);
  const db = new Store(":memory:");
  const prior = { start: start - 12 * 3600000, count: 2 };
  const original = {
    paused: false,
    last: {
      ...prior,
      until: prior.start + 1200000,
      finished: prior.start + 500,
      steps: 0,
      meals: 0,
      cleared: 0,
      planted: 0,
      harvested: 0,
      bread: 0,
      reason: "上次正常收工",
    },
  };
  db.set(key, original);
  vi.setSystemTime(start + 21 * 60000);
  const f = fixture(db);
  try {
    expect(f.s.farm.view().unrecorded).toBeUndefined();
    f.farm.last = prior;
    f.s.start();
    await tick(1200);
    const v = f.s.farm.view();
    expect(v.unrecorded).toBe(start);
    expect(v.summary).toContain("02-29 09:15 未见尝试记录");
    expect(v.summary).toContain("上次正常收工");
    expect(v.skipped).toBeUndefined();
    f.farm.last = { start, count: 1 };
    await tick(1400);
    expect(f.s.farm.view().unrecorded).toBeUndefined();
    expect(db.get(key, null)).toEqual(original);
    expect(f.login).not.toHaveBeenCalled();
    expect(
      db
        .history()
        .some((e) => e.kind === "farm.skipped" || e.kind === "farm.attempt"),
    ).toBe(false);
  } finally {
    await f.close();
  }
});

test("skipping a window documents the reason but cannot authorize a retry", async () => {
  const f = fixture();
  try {
    f.farm.occupied = true;
    f.s.start();
    await tick(2100);
    expect(f.s.farm.view().skipped).toMatchObject({ start });
    expect(f.s.farm.view().summary).toContain("已有玩家");
    f.farm.occupied = false;
    await tick(1500);
    expect(f.login).not.toHaveBeenCalled();
    expect(
      f.db.history().filter((e) => e.kind === "farm.skipped"),
    ).toHaveLength(1);
  } finally {
    await f.close();
  }
});

test("a broken attempt marker or a failed write cannot grant even the first login", async () => {
  const key = JSON.stringify(["camp.farm", pilot.world, "MCAgentT"]);
  for (const scenario of ["unreadable", "bad shape", "write failure"]) {
    vi.setSystemTime(start - 2000);
    const db = new Store(":memory:");
    if (scenario === "unreadable")
      db.db.prepare("INSERT INTO settings VALUES(?,?)").run(key, "{");
    if (scenario === "bad shape")
      db.set(key, { paused: false, last: { start } });
    const f = fixture(db);
    try {
      if (scenario === "write failure") {
        const set = db.set.bind(db);
        vi.spyOn(db, "set").mockImplementation((k, v) => {
          if (k === key) throw Error("read-only file");
          return set(k, v);
        });
      }
      f.s.start();
      await tick(3500);
      expect(f.s.farm.view().blocked, scenario).toBe(true);
      expect(f.login).not.toHaveBeenCalled();
      expect(f.log).not.toContain("/farm/start");
    } finally {
      await f.close();
    }
  }
});

test("a real queued assignment takes precedence over a new empty-server login", async () => {
  const f = fixture();
  try {
    await f.s.submit("收集8个橡木原木", {
      intent: { kind: "obtain", item: "oak_log", count: 8 },
    });
    f.s.start();
    await tick(4500);
    expect(f.s.goals.size).toBe(1);
    expect(f.login).not.toHaveBeenCalled();
    expect(f.actions).toHaveLength(0);
  } finally {
    await f.close();
  }
});

function retreatFixture(enabled = true) {
  const f = fixture(undefined, { ...policy, retreat: enabled });
  // A flat escape towards positive Z, no grass or workstations on the route.
  const path = Array.from({ length: 5 }, (_, i) => at(0, i));
  const mob = at(0, -8);
  f.a.world.entities = [{ name: "creeper", kind: "hostile", at: mob }];
  f.a.world.hazards = [mob];
  f.a.world.hostiles = [mob];
  const plan: NonNullable<typeof f.farm.retreat> = {
    since: start,
    origin: { x: 0.5, y: 64, z: -7.5 },
    entity: 78,
    mob,
    path,
    index: 0,
    phase: "moving",
  };
  f.s.adapter.tracksCreeper = (id) => id === 78;
  f.farm.retreat = plan;
  return { ...f, plan };
}

test("one retreat spends steps but no supplies, requires both clocks, then hands back to this window", async () => {
  const f = retreatFixture();
  try {
    f.s.start();
    await tick(2001);
    f.a.events.emit("hazard");
    for (let i = 1; i <= 4; i++) {
      await tick();
      await f.s.farm.settled();
      expect(f.s.farm.view().last?.reason).toMatch(/远离/);
      expect(f.s.farm.view().active).toBe(true);
      expect(f.s.farm.view().last?.steps).toBe(i);
      expect(f.a.world.at).toEqual(at(0, i));
      f.plan.index = i;
      if (i === 4) f.plan.phase = "checking";
      expect(f.actions).toHaveLength(0);
      expect(f.db.ledger.usage("clearing").total).toBe(0);
      expect(f.s.session.allowed()).toBe(false);
    }
    await tick();
    expect(f.s.farm.view().last?.retreat).toMatchObject({
      moved: 4,
      status: "checking",
    });
    f.plan.phase = "clear";
    await tick(3990);
    expect(f.s.farm.view().last?.retreat?.status).toBe("checking");
    expect(f.s.farm.view().last?.steps).toBe(4);
    await tick(10);
    expect(f.s.farm.view().last?.retreat?.status).toBe("clear");
    expect(f.actions).toHaveLength(0);
    // The grass is inside the original warning radius. No supply trip may return there until the threat is gone.
    f.a.world.entities = [];
    f.a.world.hostiles = [];
    f.a.world.hazards = [];
    for (let i = 0; i < 12 && !f.actions.length; i++) {
      await tick();
      await f.s.farm.settled();
    }
    expect(f.actions[0]?.action).toBe("seed");
    expect(f.db.ledger.usage("clearing").total).toBe(1);
    expect(f.login).toHaveBeenCalledTimes(1);
    expect(f.s.farm.view().last?.steps).toBeGreaterThan(4);
  } finally {
    await f.close();
  }
});

test("a tracked creeper can leave the local scan without disappearing from observation", async () => {
  const f = retreatFixture();
  try {
    const w = f.a.world,
      p = f.plan;
    p.index = 4;
    p.phase = "checking";
    w.online = true;
    w.at = p.path.at(-1)!;
    function locate(z: number) {
      p.mob = at(0, z);
      w.entities[0].at = p.mob;
      w.hazards = w.hostiles = [p.mob];
    }
    locate(-14);
    const confirmed = () => verifyCorridor(f.s.cfg, f.s.adapter, w, p);
    expect(loneCreeper(w)).toBeUndefined();
    expect(confirmed()).toBe(true);
    p.entity++;
    expect(confirmed()).toBe(false);
    p.entity--;
    locate(-28);
    expect(confirmed()).toBe(true);
    locate(-29);
    expect(confirmed()).toBe(false);
    locate(-14);
    w.hostiles!.push(at(0, -8));
    expect(confirmed()).toBe(false);
    locate(-14);
    w.hostiles = [];
    expect(confirmed()).toBe(false);
    locate(-14);
    w.entities = [];
    expect(confirmed()).toBe(false);
  } finally {
    await f.close();
  }
});

type EscapeScene = ReturnType<typeof retreatFixture>;
const badRoutes: Record<string, (f: EscapeScene) => void> = {
  "missing server plan": (f) => {
    delete f.farm.retreat;
  },
  "other world": (f) => {
    f.a.world.world = "different";
  },
  "client threat lost": (f) => {
    f.a.world.entities = [];
  },
  "client sees an extra enemy": (f) => {
    f.a.world.hostiles!.push(at(-3));
  },
  "player named creeper": (f) => {
    f.a.world.entities[0].kind = "player";
  },
  "closer than allowed": (f) => {
    f.a.world.danger = true;
  },
  "flames near the landing": (f) => {
    f.a.world.hazards.push(at(0, 5));
  },
  "hidden landing": (f) => {
    f.a.set(at(0, 4, 65), "oak_leaves");
  },
  "wheat on the last cell": (f) => {
    f.a.set(at(0, 4), "wheat");
  },
  "unsuitable floor in a cached corridor": (f) => {
    f.a.set(at(0, 4, 63), "oak_planks");
  },
  "missing floor": (f) => {
    f.a.set(at(0, 4, 63), "air");
  },
  "occupied landing": (f) => {
    f.a.world.entities.push({ name: "cow", kind: "passive", at: at(0, 4) });
  },
  "off duty": (f) => {
    f.s.farm.pause(true);
  },
  "not enough health": (f) => {
    f.a.world.health = 17;
  },
  "not enough food": (f) => {
    f.a.world.food = 13;
  },
  "stale inventory": (f) => {
    f.grain.sticks = 1;
  },
  "insufficient steps": (f) => {
    f.s.cfg.MAX_STEPS = 3;
  },
  "disabled walking": (f) => {
    f.s.skills.enable("moveTo", false);
  },
  "unauthenticated visitor": (f) => {
    f.farm.occupied = true;
  },
  "mismatched policy": (f) => {
    f.farm.policy.retreat = false;
  },
  "other creature": (f) => {
    f.a.world.entities[0].name = "zombie";
  },
  "wrong threat identity": (f) => {
    f.plan.entity = 79;
  },
  "client cannot track this entity": (f) => {
    delete f.s.adapter.tracksCreeper;
  },
  "changed threat position": (f) => {
    f.plan.mob = at(1, -8);
  },
  "shifted origin": (f) => {
    f.plan.path[0] = at(-1);
  },
  "unsafe endpoint": (f) => {
    f.plan.path.pop();
  },
  "jump or diagonal": (f) => {
    f.plan.path[1] = at(1, 1);
  },
  "outside supply claim": (f) => {
    f.s.cfg.patrol!.supplyZone!.max.z = 3;
  },
  "protected last cell": (f) => {
    f.s.cfg.pilot!.protected.push({ ...zone, min: at(0, 4), max: at(0, 4) });
  },
};
test.each(Object.entries(badRoutes))("no first step if %s", async (_, bad) => {
  const f = retreatFixture();
  try {
    f.s.start();
    await tick(2001);
    bad(f);
    await tick(2000);
    await f.s.farm.settled();
    expect(f.s.farm.view().active).toBe(false);
    expect(f.s.farm.view().last?.steps).toBe(0);
    expect(f.a.world.at).toEqual(at(0));
    expect(f.actions).toHaveLength(0);
    expect(f.login).toHaveBeenCalledTimes(1);
  } finally {
    await f.close();
  }
});

test("an enabled server cannot grant a client a retreat while locally disabled", async () => {
  const f = retreatFixture(false);
  try {
    f.s.start();
    await tick(2001);
    f.a.events.emit("hazard");
    await tick(3000);
    expect(f.s.farm.view().last).toMatchObject({ steps: 0 });
    expect(f.a.world.online).toBe(false);
    expect(f.actions).toHaveLength(0);
  } finally {
    await f.close();
  }
});

const changes: Record<string, (f: EscapeScene) => void> = {
  "new visitor": (f) => {
    f.farm.occupied = true;
  },
  "danger closing in": (f) => {
    f.a.world.danger = true;
    f.a.events.emit("hazard");
  },
  "loss of sight": (f) => {
    f.a.world.entities = [];
  },
  "new injury": (f) => {
    f.a.world.health = 19;
  },
  "unavailable permit": (f) => {
    delete f.farm.active;
  },
  "server disconnect": (f) => {
    f.effect.offline = true;
  },
  "changed worker": (f) => {
    f.sample.workerSession = randomUUID();
  },
  "plan withheld": (f) => {
    delete f.farm.retreat;
  },
  "position not acknowledged": (f) => {
    f.plan.index = 0;
  },
  "holding movement too long": (f) => {
    f.plan.since -= 16000;
  },
  "route changed": (f) => {
    f.plan.path.push(at(0, 5));
  },
  "path blocked": (f) => {
    f.a.set(at(0, 3), "oak_log");
  },
  "cannot account": (f) => {
    f.garden.grainMismatch = true;
  },
  "time adjusted": () => {
    vi.setSystemTime(start + 25000);
  },
  "manual stop": (f) => {
    f.s.farm.pause(true);
  },
};
test.each(Object.entries(changes))(
  "withdrawal stops without spending or relogging on %s",
  async (_, change) => {
    const f = retreatFixture();
    try {
      f.s.start();
      await tick(2501);
      await f.s.farm.settled();
      expect(f.a.world.at).toEqual(at(0, 1));
      f.plan.index = 1;
      change(f);
      await tick(3000);
      await f.s.farm.settled();
      expect(f.a.world.online).toBe(false);
      expect(f.s.farm.view().last).toMatchObject({
        steps: 1,
        retreat: { status: "stopped" },
      });
      expect(f.a.world.at).toEqual(at(0, 1));
      expect(f.actions).toHaveLength(0);
      expect(f.db.ledger.pending()).toHaveLength(0);
      expect(f.login).toHaveBeenCalledTimes(1);
    } finally {
      await f.close();
    }
  },
);
test("a last-moment barrier at the exit prevents dispatch after the async identity check", async () => {
  const f = retreatFixture();
  try {
    f.s.start();
    await tick(2501);
    await f.s.farm.settled();
    f.plan.index = 1;
    let reads = 0;
    f.effect.confirm = () => {
      if (++reads === 2) f.a.set(at(0, 4), "water");
    };
    await tick();
    await f.s.farm.settled();
    expect(reads).toBe(2);
    expect(f.s.farm.view().last).toMatchObject({
      steps: 1,
      retreat: { moved: 1, status: "stopped" },
    });
    expect(f.a.world.at).toEqual(at(0, 1));
    expect(f.actions).toHaveLength(0);
  } finally {
    await f.close();
  }
});

test("an interrupted retreat never persists a route or relogs after restart", async () => {
  const f = retreatFixture();
  f.s.start();
  await tick(2501);
  await f.s.farm.settled();
  const row = f.db.db
    .prepare("select key,json from settings where key like '%camp.farm%'")
    .get()!;
  const saved = JSON.parse(String(row.json));
  expect(saved.last.retreat.status).toBe("moving");
  expect(Object.keys(saved.last.retreat).sort()).toEqual([
    "moved",
    "since",
    "status",
  ]);
  await f.close();
  const db = new Store(":memory:");
  db.set(String(row.key), saved);
  vi.setSystemTime(start - 900);
  const restored = fixture(db, { ...policy, retreat: true });
  try {
    restored.s.start();
    await tick(3000);
    expect(restored.s.farm.view().last?.retreat?.status).toBe("stopped");
    expect(restored.s.farm.view().last?.reason).toContain("中断");
    expect(restored.login).not.toHaveBeenCalled();
    expect(restored.log).not.toContain("/farm/start");
  } finally {
    await restored.close();
  }
});

test.each(["absent", "appears", "server retracts", "new route"])(
  "first entity update %s after the terrain, never move on the terrain alone",
  async (mode) => {
    const f = retreatFixture(),
      w = f.a.world;
    const threat = {
      entities: w.entities,
      hostiles: w.hostiles,
      hazards: w.hazards,
    };
    w.entities = [];
    w.hostiles = [];
    w.hazards = [];
    try {
      f.s.start();
      await tick(2501);
      expect(f.s.farm.view().last?.reason).toContain("首份生物观测");
      expect(f.s.farm.view().last?.steps).toBe(0);
      if (mode === "appears") {
        Object.assign(w, threat);
        f.a.events.emit("hazard");
      } else if (mode === "server retracts") delete f.farm.retreat;
      else if (mode === "new route") {
        Object.assign(w, threat);
        f.plan.since++;
      }
      await tick(mode === "appears" ? 500 : 2000);
      await f.s.farm.settled();
      expect(f.s.farm.view().active).toBe(mode === "appears");
      expect(f.s.farm.view().last?.steps).toBe(mode === "appears" ? 1 : 0);
      expect(f.actions).toHaveLength(0);
      expect(f.login).toHaveBeenCalledTimes(1);
    } finally {
      await f.close();
    }
  },
);

test.each([
  "align",
  "different id",
  "missing",
  "injured",
  "persistent",
  "occupied",
  "blocked",
])(
  "a descending creeper crosses a packet boundary during retreat: %s",
  async (mode) => {
    const f = retreatFixture();
    try {
      f.s.start();
      await tick(2501);
      await f.s.farm.settled();
      expect(f.a.world.at).toEqual(at(0, 1));
      f.plan.index = 1;
      f.plan.mob = at(0, -8, 63);
      let reads = 0;
      f.effect.confirm = () => {
        ++reads;
        if (reads !== 2) return;
        expect(f.s.farm.view().last?.steps).toBe(1);
        expect(f.a.world.at).toEqual(at(0, 1));
        if (mode !== "persistent") {
          f.a.world.entities[0].at = f.plan.mob;
          f.a.world.hostiles = [f.plan.mob];
          f.a.world.hazards = [f.plan.mob];
        }
        if (mode === "different id") {
          f.plan.entity = 79;
          f.s.adapter.tracksCreeper = () => true;
        }
        if (mode === "missing") f.a.world.entities = [];
        if (mode === "injured") f.a.world.health = 18;
        if (mode === "occupied") f.farm.occupied = true;
        if (mode === "blocked") f.a.set(at(0, 4), "stone");
      };
      await tick(800);
      await f.s.farm.settled();
      const ok = mode === "align";
      expect(reads).toBeGreaterThanOrEqual(2);
      expect(reads).toBeLessThanOrEqual(4);
      expect(f.a.world.at).toEqual(at(0, ok ? 2 : 1));
      expect(f.s.farm.view().active).toBe(ok);
      expect(f.actions).toEqual([]);
      expect(f.login).toHaveBeenCalledTimes(1);
    } finally {
      await f.close();
    }
  },
);

test("no retreat identity, permit or route is included in the operational view", async () => {
  const f = retreatFixture();
  try {
    f.s.start();
    await tick(2501);
    await f.s.farm.settled();
    const state = f.s.farm.view();
    expect(state.active).toBe(true);
    expect(state.last?.retreat).toEqual({
      status: "moving",
      since: start,
      moved: 0,
    });
    expect(JSON.stringify(state)).not.toMatch(
      /"(path|mob|entity|origin)"|creeper/,
    );
    expect(JSON.stringify(state)).not.toContain(f.farm.active!);
    state.last!.retreat!.moved = 9;
    expect(f.s.farm.view().last?.retreat?.moved).toBe(0);
  } finally {
    await f.close();
  }
});

test.each([
  "caught up",
  "never caught up",
  "skip ahead",
  "visitor",
  "wrong id",
  "lost position",
  "new threat",
])(
  "a bridge poll started before the landing can only trigger fresh observations: %s",
  async (mode) => {
    const f = retreatFixture();
    try {
      f.s.start();
      await tick(2501);
      await f.s.farm.settled();
      expect(f.a.world.at).toEqual(at(0, 1));
      let reads = 0;
      f.effect.confirm = () => {
        ++reads;
        if (reads === 1 || mode === "never caught up") {
          f.plan.index = 0;
          f.sample.workerAt = at(0);
          return;
        }
        if (reads !== 2) return;
        expect(f.s.farm.view().last?.steps).toBe(1);
        expect(f.s.farm.view().last?.retreat?.moved).toBe(0);
        expect(f.a.world.at).toEqual(at(0, 1));
        f.plan.index = mode === "skip ahead" ? 2 : 1;
        if (mode === "visitor") f.farm.occupied = true;
        if (mode === "wrong id") f.plan.entity = 79;
        if (mode === "lost position") delete f.sample.workerAt;
        if (mode === "new threat") f.a.world.hostiles!.push(at(4));
      };
      await tick(800);
      await f.s.farm.settled();
      const ok = mode === "caught up";
      expect(reads).toBeGreaterThanOrEqual(2);
      expect(reads).toBeLessThanOrEqual(4);
      expect(f.a.world.at).toEqual(at(0, ok ? 2 : 1));
      expect(f.s.farm.view().active).toBe(ok);
      expect(f.s.farm.view().last?.retreat?.moved).toBe(ok ? 1 : 0);
      expect(f.actions).toEqual([]);
      expect(f.login).toHaveBeenCalledTimes(1);
    } finally {
      await f.close();
    }
  },
);

test.each([
  { moved: 1, since: start, status: "moving" },
  { moved: 1, since: start, status: "checking" },
  { moved: 0, since: start, status: "clear" },
  { moved: 1, since: start - 1, status: "clear" },
  { moved: 2, since: start, status: "clear" },
  { moved: 1, since: start + 1200000, status: "clear" },
  { moved: 1, since: start, status: "stopped", path: [at(0)] },
])(
  "inconsistent or over-disclosing persisted record is held for review %#",
  async (retreat) => {
    const db = new Store(":memory:");
    const key = JSON.stringify(["camp.farm", pilot.world, "MCAgentT"]);
    const last = {
      start,
      count: 1,
      until: start + 1200000,
      finished: start + 6000,
      steps: 1,
      meals: 0,
      cleared: 0,
      planted: 0,
      harvested: 0,
      bread: 0,
      reason: "",
      retreat,
    };
    db.set(key, { paused: false, last });
    const f = fixture(db, { ...policy, retreat: true });
    try {
      vi.setSystemTime(start + 4 * 3600000 - 2000);
      f.s.start();
      await tick(4000);
      expect(f.s.farm.view().blocked).toBe(true);
      expect(f.s.farm.view().last).toBeUndefined();
      expect(f.login).not.toHaveBeenCalled();
      expect(db.get(key, null)).toEqual({ paused: false, last });
    } finally {
      await f.close();
    }
  },
);

test.each(["occupied ripe crop", "no second shore", "table obstructed"])(
  "a reachable growing crop keeps the original shift open despite %s",
  async (block) => {
    const f = fixture(new Store(":memory:"), { ...policy, duration: 1 });
    try {
      f.bed();
      if (block === "occupied ripe crop") {
        f.a.set(at(10), "wheat");
        f.a.set(at(10, 0, 63), "farmland");
        f.garden.plots.push({
          ...f.garden.plots[0],
          at: at(10),
          id: randomUUID(),
          slot: 2,
          age: 7,
          condition: "occupied",
        });
      } else {
        Object.assign(f.grain, { seeds: 1, hoe: 1, slots: 34 });
        Object.assign(f.a.world.inventory, { wheat_seeds: 1, wooden_hoe: 1 });
        f.stock.room = 34 * 64;
        if (block === "no second shore") f.s.adapter.gardenSources = () => [];
        else f.a.set(table, "air");
      }
      const skills = vi.spyOn(f.a, "act");
      f.s.start();
      await tick(43000);
      expect(f.s.farm.view().active).toBe(true);
      expect(f.s.farm.view().last?.reason).toContain("成熟");
      expect(f.s.session.allowed()).toBe(false);
      await tick(19000);
      expect(f.a.world.online).toBe(false);
      expect(f.login).toHaveBeenCalledTimes(1);
      expect(f.actions).toEqual([]);
      expect(f.db.ledger.pending()).toEqual([]);
      expect(skills).not.toHaveBeenCalled();
    } finally {
      await f.close();
    }
  },
);

function watchFixture(enabled = true, pair = false) {
  const f = fixture(undefined, {
    ...policy,
    retreat: true,
    phantomWatch: enabled,
    ...(pair ? { phantomPair: true } : {}),
  });
  const sight = { phantom: true, entity: 81, range: 8.5, height: 6 };
  const plan: NonNullable<typeof f.farm.watch> = {
    entity: 81,
    since: start,
    phase: "watching",
  };
  f.s.adapter.hostileSight = () => [sight];
  f.farm.watch = plan;
  return { ...f, sight, plan };
}

test("wait for both clocks, then repeat the farm checks before dispatch", async () => {
  const f = watchFixture();
  try {
    f.s.start();
    await tick(2500);
    expect(f.s.farm.view().last?.watch).toEqual({
      since: start,
      status: "watching",
    });
    expect(f.s.farm.accepts(f.sample)).toBe(false);
    f.sight.range = 12;
    f.plan.phase = "checking";
    await tick();
    f.plan.phase = "clear";
    await tick(3999);
    expect(f.s.farm.view().last?.watch?.status).toBe("checking");
    expect(f.actions).toEqual([]);
    await tick(1);
    expect(f.s.farm.view().last?.watch?.status).toBe("clear");
    expect(f.actions).toEqual([]);
    await tick();
    expect(f.actions.map((a) => a.action)).toEqual(["seed"]);
    expect(f.s.farm.view().last?.steps).toBe(1);
    expect(JSON.stringify(f.s.farm.view())).not.toContain("entity");
    expect(f.login).toHaveBeenCalledTimes(1);
  } finally {
    await f.close();
  }
});

type WatchScene = ReturnType<typeof watchFixture>;
const watchInterruptions: Record<string, (f: WatchScene) => void> = {
  "target replaced": (f) => f.sight.entity++,
  "server changes target": (f) => f.plan.entity++,
  "different start": (f) => f.plan.since++,
  "target lost": (f) => delete f.s.adapter.hostileSight,
  "target closes": (f) => (f.sight.range -= 0.01),
  "target descends": (f) => (f.sight.height = 4.99),
  "beyond tracking range": (f) => (f.sight.range = 32.01),
  "player displaced": (f) => (f.a.world.at = at(1)),
  hurt: (f) => f.a.world.health--,
  hunger: (f) => (f.a.world.food = 13),
  environment: (f) => (f.a.world.danger = true),
  revoked: (f) => delete f.farm.watch,
  "unexpected clear": (f) => (f.plan.phase = "clear"),
  "second response": (f) =>
    (f.farm.retreat = {
      since: start,
      entity: 2,
      path: [at(0), at(1)],
      mob: at(-8),
      origin: at(-8),
      phase: "moving",
      index: 0,
    }),
  "player joins": (f) => (f.farm.occupied = true),
  mismatch: (f) => (f.farm.policy.phantomWatch = false),
  "no inventory": (f) => delete f.sample.garden,
  unavailable: (f) => (f.effect.offline = true),
  "operator pause": (f) => f.s.farm.pause(true),
};
test.each(Object.entries(watchInterruptions))(
  "watch ends without work after %s",
  async (_, interrupt) => {
    const f = watchFixture();
    try {
      f.s.start();
      await tick(2600);
      expect(f.s.farm.view().last?.watch?.status).toBe("watching");
      interrupt(f);
      await tick(3500);
      expect(f.s.farm.view().last).toMatchObject({
        steps: 0,
        watch: { status: "stopped" },
      });
      expect(f.actions).toEqual([]);
      expect(f.login).toHaveBeenCalledTimes(1);
      expect(f.s.farm.exclusive).toBe(false);
    } finally {
      await f.close();
    }
  },
);

test.each([
  "disabled",
  "timeout",
  "too late",
  "no server confirmation",
  "still checking",
  "no first sight",
  "changed before first sight",
])("a phantom cannot grant a new attempt: %s", async (mode) => {
  const f = watchFixture(mode !== "disabled");
  try {
    if (mode === "too late") {
      delete f.farm.watch;
      f.bed();
    }
    if (mode.includes("first sight")) delete f.s.adapter.hostileSight;
    f.s.start();
    await tick(2600);
    if (mode === "too late") f.farm.watch = f.plan;
    if (mode === "changed before first sight") {
      f.plan.entity++;
      f.sight.entity++;
      f.s.adapter.hostileSight = () => [f.sight];
    }
    if (mode === "no server confirmation") f.sight.range = 13;
    if (mode === "still checking") {
      f.sight.range = 13;
      f.plan.phase = "checking";
    }
    await tick(16000);
    expect(f.s.farm.exclusive).toBe(false);
    expect(f.s.farm.view().last?.steps).toBe(0);
    expect(f.actions).toEqual([]);
    expect(f.login).toHaveBeenCalledTimes(1);
  } finally {
    await f.close();
  }
});

test.each(["count", "pause", "clock", "policy"])(
  "late server exit cannot overwrite a mismatched or protected report: %s",
  async (mode) => {
    const f = fixture();
    try {
      f.bed();
      f.s.start();
      await tick(2800);
      if (mode === "pause") f.s.farm.pause(true);
      else f.a.close();
      const reason = f.s.farm.view().last!.reason;
      f.farm.busy = false;
      delete f.farm.active;
      f.farm.ended = "phantom";
      if (mode === "count") f.farm.last!.count = 2;
      if (mode === "clock") f.effect.skew = 5000;
      if (mode === "policy") f.farm.policy.phantomWatch = true;
      await tick(2000);
      expect(f.s.farm.view().last?.reason).toBe(reason);
      expect(f.s.farm.view().last?.exit).toBeUndefined();
    } finally {
      await f.close();
    }
  },
);

test("a refused start spends only the local attempt and the next exit matches the actual server count", async () => {
  const f = fixture();
  try {
    f.bed();
    f.effect.refuse = true;
    f.s.start();
    await tick(2600);
    expect(f.login).not.toHaveBeenCalled();
    f.effect.refuse = false;
    vi.setSystemTime(start + 4 * 3600000 - 2000);
    await tick(2700);
    expect(f.s.farm.view().last).toMatchObject({ count: 2, serverCount: 1 });
    f.a.close();
    f.farm.busy = false;
    delete f.farm.active;
    f.farm.ended = "phantom";
    await tick();
    expect(f.s.farm.view().last?.exit).toBe("phantom");
    expect(f.s.farm.view().recent.map((r) => r.start)).toEqual([start]);
  } finally {
    await f.close();
  }
});

test("a watch disconnected by its deadline keeps the local timeout when the server reports the lost connection", async () => {
  const f = watchFixture();
  try {
    f.s.start();
    await tick(17100);
    f.farm.busy = false;
    delete f.farm.active;
    f.farm.ended = "watchLost";
    await tick();
    expect(f.s.farm.view().last).toMatchObject({
      exit: "watchLost",
      reason: expect.stringContaining("超时"),
    });
  } finally {
    await f.close();
  }
});

function pairFixture(enabled = true) {
  const f = watchFixture(true, enabled);
  const far = { phantom: true, entity: 82, height: 8, range: 12 };
  const frame = [far, f.sight];
  f.plan.second = far.entity;
  f.s.adapter.hostileSight = () => frame;
  return { ...f, far, frame };
}

test("a watch packet binds two distinct numeric IDs", () => {
  const plan = { entity: 1, since: start, phase: "watching" };
  for (const second of [1, -1, "8", 2.5, null])
    expect(watchSample.safeParse({ ...plan, second }).success).toBe(false);
  expect(watchSample.parse({ ...plan, second: 0 })).toEqual({
    ...plan,
    second: 0,
  });
});

test.each(["near first", "far first", "both", "benign entities first"])(
  "observe both identities before granting work: %s",
  async (mode) => {
    const f = pairFixture();
    try {
      f.frame.splice(0);
      if (mode === "near first" || mode === "both") f.frame.push(f.sight);
      if (mode === "far first" || mode === "both") f.frame.push(f.far);
      if (mode === "benign entities first")
        f.a.world.entities = [{ kind: "animal", name: "cow", at: at(3) }];
      f.s.start();
      await tick(2500);
      expect(f.s.farm.view().last?.watch?.status).toBe(
        mode === "both" ? "watching" : undefined,
      );
      expect(f.s.farm.accepts(f.sample)).toBe(false);
      expect(f.s.farm.watchReady()).toBeUndefined();
      f.frame.splice(0, f.frame.length, f.far, f.sight);
      await tick();
      expect(f.s.farm.view().last?.watch).toEqual({
        since: start,
        status: "watching",
        targets: 2,
      });
      f.plan.phase = "checking";
      f.sight.range = 13; // The original near target is now the farther one.
      f.frame.reverse();
      await tick();
      f.plan.phase = "clear";
      await tick(3999);
      expect(f.actions).toEqual([]);
      expect(f.s.farm.view().last?.watch?.status).toBe("checking");
      await tick(1);
      expect(f.s.farm.view().last?.watch?.status).toBe("clear");
      expect(JSON.stringify(f.s.farm.view())).not.toMatch(/"entity"|"second"/);
      await tick();
      expect(f.actions.map((a) => a.action)).toEqual(["seed"]);
      expect(f.login).toHaveBeenCalledTimes(1);
    } finally {
      await f.close();
    }
  },
);

const pairBreaks: Record<string, (f: ReturnType<typeof pairFixture>) => void> =
  {
    "second starts approaching": (f) => (f.far.range -= 0.001),
    "first descends": (f) => (f.sight.height = 4.999),
    "second descends": (f) => (f.far.height = 7.99),
    "second out of range": (f) => (f.far.range = 32.01),
    "second lost": (f) => f.frame.shift(),
    "second replaced": (f) => f.far.entity++,
    "second is not a phantom": (f) => (f.far.phantom = false),
    "third threat": (f) => f.frame.push({ ...f.far, entity: 123, range: 17 }),
    "IDs swapped": (f) => {
      [f.plan.entity, f.plan.second] = [f.far.entity, f.sight.entity];
    },
    "server drops second": (f) => delete f.plan.second,
    "invalid duplicate": (f) => f.frame.push(f.far),
    "no finite height": (f) => (f.far.height = NaN),
    "no finite distance": (f) => (f.far.range = NaN),
    "policy withdrawn": (f) => delete f.farm.policy.phantomPair,
    hurt: (f) => f.a.world.health--,
    "another player": (f) => (f.farm.occupied = true),
    "stale clock": (f) => (f.effect.skew = 2500),
    "unexpected disconnect": (f) => f.a.close(),
  };
test.each(Object.entries(pairBreaks))(
  "a joint safety check is revoked if %s",
  async (_, end) => {
    const f = pairFixture();
    try {
      f.far.range = 15;
      f.s.start();
      await tick(2500);
      f.sight.range = 12;
      f.plan.phase = "checking";
      await tick(3900);
      expect(f.s.farm.view().last?.watch?.status).toBe("checking");
      end(f);
      await tick(1500);
      expect(f.s.farm.view().last).toMatchObject({
        steps: 0,
        watch: { targets: 2, status: "stopped" },
      });
      expect(f.s.farm.watchReady()).toBeUndefined();
      expect(f.s.farm.exclusive).toBe(false);
      expect(f.login).toHaveBeenCalledTimes(1);
      expect(f.actions).toEqual([]);
      expect(f.db.ledger.pending()).toEqual([]);
    } finally {
      await f.close();
    }
  },
);

test.each([
  "opt-out",
  "incomplete",
  "lost before complete",
  "unexpected ID",
  "bad height",
  "overlap",
  "early clear",
  "body",
])("no second target permission after %s", async (mode) => {
  const f = pairFixture(mode !== "opt-out");
  try {
    if (mode === "incomplete" || mode === "lost before complete") f.frame.pop();
    if (mode === "unexpected ID") f.far.entity++;
    if (mode === "bad height") f.far.height = 7.9;
    if (mode === "overlap") f.far.range = 11.99;
    if (mode === "early clear") f.plan.phase = "clear";
    if (mode === "body") f.a.world.health = 17;
    f.s.start();
    await tick(2600);
    if (mode === "lost before complete") f.frame.splice(0, 1, f.sight);
    await tick(3000);
    expect(f.s.farm.exclusive).toBe(false);
    expect(f.s.farm.view().last?.watch).toBeUndefined();
    expect(f.actions).toEqual([]);
    const reason = f.s.farm.view().last!.reason;
    f.farm.busy = false;
    delete f.farm.active;
    f.farm.ended = "watchLost";
    await tick();
    expect(f.s.farm.view().last?.reason).toBe(reason);
    expect(f.s.farm.view().last?.exit).toBe("watchLost");
  } finally {
    await f.close();
  }
});

test("an earlier distant phantom cannot hide a nearer alarm on a rounded block boundary", async () => {
  const f = pairFixture();
  try {
    f.s.start();
    await tick(2500);
    f.sight.range = 9.45;
    const p = () =>
      phantomWarning(f.s.cfg, f.s.adapter, f.s.adapter.snapshot());
    expect(p()?.map((e) => e.entity)).toEqual([81, 82]);
    f.frame.unshift({ entity: 700, phantom: true, range: 24, height: 20 });
    expect(p()?.map((e) => e.entity)).toEqual([81, 82]);
    f.frame[0].range = 16;
    expect(p()).toBeUndefined();
  } finally {
    await f.close();
  }
});

test.each([
  "outgoing",
  "approaching",
  "other approaches",
  "loses sight",
  "different entity",
  "different server identity",
  "missing pair authorization",
])(
  "a rounded hazard before the login sample is only a warning: %s",
  async (mode) => {
    const f = pairFixture(mode !== "missing pair authorization");
    try {
      f.sight.range = 9.3;
      f.far.range = 15;
      f.s.start();
      await tick(2001);
      f.a.events.emit("hazard");
      expect(f.s.farm.watchReady()).toBeUndefined();
      f.sight.range = mode === "approaching" ? 9.2 : 9.7;
      f.far.range = mode === "other approaches" ? 14.9 : 15.5;
      if (mode === "different entity") f.far.entity++;
      if (mode === "different server identity") f.plan.entity++;
      if (mode === "loses sight") f.frame.shift();
      await tick(600);
      if (mode === "outgoing") {
        expect(f.s.farm.view().last?.watch).toMatchObject({
          targets: 2,
          status: "watching",
        });
        expect(f.s.farm.accepts(f.sample)).toBe(false);
      } else {
        expect(f.s.farm.exclusive).toBe(false);
        expect(f.s.farm.view().last?.steps).toBe(0);
      }
      expect(f.actions).toEqual([]);
      expect(f.login).toHaveBeenCalledTimes(1);
    } finally {
      await f.close();
    }
  },
);

const priorStamp = { start: start - 12 * 3600000, count: 2 };
const incident: FarmReport = {
  ...priorStamp,
  until: priorStamp.start + 1200000,
  finished: priorStamp.start + 3800,
  steps: 0,
  meals: 0,
  cleared: 0,
  planted: 0,
  harvested: 0,
  bread: 0,
  exit: "watchOccluded",
  reason: "上次收工",
};

test("only a matching recent incident can arm recovery", () => {
  const peer = {
    policy,
    last: priorStamp,
    time: start,
    occupied: false,
    busy: false,
    account: false,
    blocked: false,
  };
  expect(recoveryPlan(incident, peer, start)).toEqual({
    from: priorStamp.start,
    cause: "watchOccluded",
    status: "planned",
  });
  for (const patch of [
    { exit: undefined, reason: "watchOccluded" },
    { exit: "arrival" },
    { finished: undefined },
    { finished: start + 1 },
    { steps: 1 },
    { meals: 1 },
    { cleared: 1 },
    { planted: 1 },
    { harvested: 1 },
    { recovered: 1 },
    { bread: 1 },
    { growthMs: 100 },
    { serverCount: 1 },
  ] as Partial<FarmReport>[])
    expect(
      recoveryPlan({ ...incident, ...patch }, peer, start),
    ).toBeUndefined();
  expect(
    recoveryPlan(incident, { ...peer, ended: "hurt" }, start),
  ).toBeUndefined();
  expect(
    recoveryPlan(incident, { ...peer, last: undefined }, start),
  ).toBeUndefined();
  expect(recoveryPlan(incident, peer, start + 86400000)).toBeUndefined();
  expect(
    recoveryPlan(
      incident,
      { ...peer, policy: { ...policy, hours: [9, 13] } },
      start,
    ),
  ).toBeUndefined();
  const recovery = {
    from: incident.start - 60000,
    cause: incident.exit,
    status: "stopped",
  };
  const watch = { since: incident.start, status: "stopped", recheck: true };
  for (const patch of [
    { until: incident.start - 1 },
    { watch, recovery: { ...recovery, status: "ready" } },
    { growthMs: -1 },
    { growthMs: 1200001 },
    { recovery: { ...recovery, from: incident.start } },
    { recovery: { ...recovery, status: "checking" } },
    { recovery: { ...recovery, cause: "arrival" } },
    { watch },
    { watch, recovery: { ...recovery, cause: "hurt" } },
    { watch: { ...watch, targets: 2 }, recovery },
  ])
    expect(
      farmRecord.safeParse({ paused: false, last: { ...incident, ...patch } })
        .success,
    ).toBe(false);
  const sample = { since: start, entity: 2, phase: "occluded" };
  expect(watchSample.safeParse(sample).success).toBe(false);
  expect(
    watchSample.safeParse({ ...sample, recheck: true, second: 1 }).success,
  ).toBe(false);
});

function blockedLogin(recheck = true, prior: FarmReport = incident) {
  const db = new Store(":memory:");
  db.set(JSON.stringify(["camp.farm", pilot.world, "MCAgentT"]), {
    paused: false,
    last: prior,
  });
  const f = fixture(db, {
    ...policy,
    phantomWatch: true,
    phantomRecheck: recheck,
  });
  f.farm.last = priorStamp;
  const sight: {
    phantom: boolean;
    entity: number;
    range: number;
    height: number;
    visible?: boolean;
  } = { phantom: true, entity: 81, range: 8.5, height: 6, visible: false };
  const plan: NonNullable<typeof f.farm.watch> = {
    since: start,
    entity: 81,
    phase: "occluded",
    recheck: true,
  };
  f.s.adapter.hostileSight = () => [sight];
  f.farm.watch = plan;
  return { ...f, sight, plan };
}

test("a safe return earns a fresh four seconds before resuming with the live plot", async () => {
  const f = blockedLogin(false, { ...incident, exit: "hurt" });
  delete f.farm.watch;
  f.s.adapter.hostileSight = () => [];
  try {
    f.s.start();
    await tick(6000);
    expect(f.s.farm.view().last?.recovery?.status).toBe("checking");
    expect(f.actions).toEqual([]);
    expect(f.s.farm.accepts(f.sample)).toBe(false);
    f.bed();
    await tick(3000);
    const v = f.s.farm.view();
    expect(v.last?.recovery?.status).toBe("ready");
    expect(v.last?.growthMs).toBeGreaterThan(0);
    expect(f.actions).toEqual([]);
    expect(f.effect.recheck).toBeUndefined();
  } finally {
    await f.close();
  }
});

test("recovery requires both sightlines, then fresh dual clearance before one verified action", async () => {
  const f = blockedLogin();
  try {
    f.s.start();
    await tick(2500);
    expect(f.effect.recheck).toEqual(priorStamp);
    expect(f.s.farm.view().last?.watch?.recheck).toBe(true);
    f.sight.range = 12;
    f.plan.phase = "checking";
    await tick();
    expect(f.s.farm.view().last?.watch?.status).toBe("watching");
    f.sight.visible = true;
    await tick();
    expect(f.s.farm.view().last?.watch?.status).toBe("checking");
    f.plan.phase = "clear";
    await tick(3999);
    expect(f.s.farm.view().last?.recovery?.status).toBe("planned");
    expect(f.actions).toEqual([]);
    await tick(501);
    expect(f.s.farm.view().last?.recovery?.status).toBe("ready");
    expect(f.actions.map((t) => t.action)).toEqual(["seed"]);
    expect(f.s.farm.view().recent[0].exit).toBe("watchOccluded");
    expect(JSON.stringify(f.s.farm.view())).not.toContain("entity");
  } finally {
    await f.close();
  }
});

for (const [name, mutate] of Object.entries<
  (f: ReturnType<typeof blockedLogin>) => void
>({
  "missing target": (f) => (f.s.adapter.hostileSight = () => []),
  "unknown geometry": (f) => delete f.sight.visible,
  "local approach": (f) => (f.sight.range -= 0.01),
  "local height": (f) => (f.sight.height = 4.9),
  drift: (f) => (f.a.world.at = at(2)),
  hurt: (f) => f.a.world.health--,
  "new arrival": (f) => (f.farm.occupied = true),
  "lost grant": (f) => delete f.plan.recheck,
  "local target changed": (f) => f.sight.entity++,
  "server target changed": (f) => f.plan.entity++,
  "second hostile": (f) =>
    (f.s.adapter.hostileSight = () => [
      f.sight,
      { ...f.sight, entity: 89, range: 16 },
    ]),
  "visibility timeout": () => {},
}))
  test("blind hold fails closed on " + name, async () => {
    const f = blockedLogin();
    try {
      f.s.start();
      await tick(2500);
      expect(f.s.farm.view().last?.watch?.status).toBe("watching");
      mutate(f);
      await tick(name === "visibility timeout" ? 2500 : 500);
      expect(f.s.farm.view().last?.recovery?.status).toBe("stopped");
      expect(f.a.world.online).toBe(false);
      expect(f.actions).toEqual([]);
      expect(f.login).toHaveBeenCalledTimes(1);
    } finally {
      await f.close();
    }
  });

test.each(["local", "server"])(
  "an obstruction on the %s side never gets a second wait",
  async (side) => {
    const f = blockedLogin();
    try {
      f.s.start();
      await tick(2500);
      f.plan.phase = "watching";
      f.sight.visible = true;
      await tick();
      if (side === "local") f.sight.visible = false;
      else f.plan.phase = "occluded";
      await tick();
      expect(f.a.world.online).toBe(false);
      expect(f.s.farm.view().last?.recovery?.status).toBe("stopped");
      expect(f.actions).toEqual([]);
    } finally {
      await f.close();
    }
  },
);

test("initial packet ordering spends the existing login budget and never restarts the visibility deadline", async () => {
  const f = blockedLogin();
  try {
    let delivered = false;
    f.s.adapter.hostileSight = () => (delivered ? [f.sight] : []);
    f.s.start();
    await tick(2500);
    expect(f.s.farm.view().last?.watch).toBeUndefined();
    delivered = true;
    await tick(500);
    expect(f.s.farm.view().last?.watch?.recheck).toBe(true);
    await tick(2000);
    expect(f.a.world.online).toBe(false);
    expect(f.actions).toEqual([]);
  } finally {
    await f.close();
  }
});

test.each(["off", "mismatch", "worked", "other"])(
  "a recheck offered without a matching grant is refused (%s)",
  async (which) => {
    const f = blockedLogin(which !== "off", {
      ...incident,
      ...(which === "worked" ? { steps: 1 } : {}),
      exit: which === "other" ? "hurt" : "watchOccluded",
    });
    if (which === "mismatch") f.farm.last = { ...priorStamp, count: 1 };
    try {
      f.s.start();
      await tick(3000);
      expect(f.effect.recheck).toBeUndefined();
      expect(f.a.world.online).toBe(false);
      expect(f.actions).toEqual([]);
    } finally {
      await f.close();
    }
  },
);

test("a restart cancels the survey and never resumes that permit", async () => {
  const db = new Store(":memory:");
  db.set(JSON.stringify(["camp.farm", pilot.world, "MCAgentT"]), {
    paused: false,
    last: {
      ...incident,
      start,
      count: 1,
      until: start + 1200000,
      finished: undefined,
      exit: undefined,
      recovery: { from: priorStamp.start, cause: "hurt", status: "checking" },
    },
  });
  const f = fixture(db);
  try {
    f.s.start();
    await tick(7000);
    const v = f.s.farm.view();
    expect(v.last?.recovery?.status).toBe("stopped");
    expect(v.blocked).toBe(false);
    expect(f.login).not.toHaveBeenCalled();
  } finally {
    await f.close();
  }
});

test("a late matching server exit after an interrupted survey affects the next attempt", async () => {
  const f = blockedLogin();
  delete f.farm.watch;
  f.s.adapter.hostileSight = () => [];
  try {
    f.s.start();
    await tick(3500);
    expect(f.s.farm.view().last?.recovery?.status).toBe("checking");
    f.a.events.emit("hazard");
    expect(f.a.world.online).toBe(false);
    f.farm.busy = false;
    delete f.farm.active;
    f.farm.ended = "hurt";
    await tick();
    expect(f.s.farm.view().last?.exit).toBe("hurt");
    vi.setSystemTime(start + 4 * 3600000 - 2000);
    await tick(3000);
    expect(f.s.farm.view().last?.recovery).toEqual({
      from: start,
      cause: "hurt",
      status: "checking",
    });
    expect(f.effect.recheck).toBeUndefined();
    expect(f.actions).toEqual([]);
  } finally {
    await f.close();
  }
});

function underTree(canopyWait = true) {
  const f = fixture(undefined, { ...policy, canopyWait });
  f.bed();
  f.a.set(at(9, 1), "wheat");
  f.a.set(at(9, 1, 63), "farmland");
  f.garden.plots.push({
    ...f.garden.plots[0],
    id: randomUUID(),
    slot: 2,
    at: at(9, 1),
  });
  f.a.set(at(-1), "air");
  f.a.set(at(0, 1, 66), "oak_leaves");
  f.a.set(at(0, 1), "leaf_litter");
  f.s.adapter.hostileSight = () => [];
  f.grain.wheat = 2;
  f.a.world.inventory.wheat = 2;
  return f;
}

test("canopy: one charged step with proof, then long safe growth and no replay", async () => {
  const f = underTree();
  try {
    f.s.start();
    await tick(7500);
    const view = f.s.farm.view();
    expect(view.last).toMatchObject({
      steps: 1,
      canopy: { status: "sheltered" },
    });
    expect(view.summary).toContain("相邻树冠");
    expect(f.a.world.at).toEqual(at(0, 1));
    expect(f.s.garden.view().breadPlan).toEqual({
      source: "live",
      wheat: 2,
      missing: 1,
      next: "harvest",
    });
    await tick(93000);
    expect(f.s.farm.view().last?.growthMs).toBeGreaterThan(90000);
    expect(f.s.farm.exclusive).toBe(true);
    expect(f.log.filter((p) => p === "/farm/canopy")).toHaveLength(1);
    expect(f.actions).toHaveLength(0);
    f.s.farm.hazard();
    expect(f.s.farm.view().last?.finished).toBeDefined();
  } finally {
    await f.close();
  }
});

test.each([
  "disabled",
  "head",
  "crop",
  "table",
  "noSight",
  "enemy",
  "noRoute",
  "paired",
  "stock",
  "skill",
])("canopy refuses %s before asking to move", async (why) => {
  const f = underTree(why !== "disabled");
  try {
    if (why === "head") f.a.set(at(0, 1, 65), "stone");
    if (why === "crop") f.a.set(at(0, 1), "wheat");
    if (why === "table") f.a.set(table, "air");
    if (why === "noSight") f.s.adapter.hostileSight = () => undefined;
    if (why === "enemy")
      f.s.adapter.hostileSight = () => [
        { entity: 1, range: 15, height: 4, phantom: true },
      ];
    if (why === "noRoute") f.a.set(at(0, 1, 63), "farmland");
    if (why === "paired") delete f.farm.policy.canopyWait;
    if (why === "stock") f.grain.slots = 2;
    if (why === "skill") f.db.set("disabled", ["moveTo"]);
    f.s.start();
    await tick(7100);
    expect(f.log).not.toContain("/farm/canopy");
    expect(f.a.world.at).toEqual(at(0));
  } finally {
    await f.close();
  }
});

test.each(["refusal", "mismatch", "ripe", "arrival", "lostRoof"])(
  "canopy stops with its only step consumed after %s",
  async (why) => {
    const f = underTree();
    try {
      f.s.start();
      await tick(3100);
      if (why === "refusal") f.effect.refuse = true;
      f.effect.confirm = () => {
        if (why === "mismatch" && f.farm.canopy) f.farm.canopy.to = at(0, -1);
        if (why === "ripe") f.garden.plots[0].age = 7;
        if (why === "arrival") f.farm.occupied = true;
        if (why === "lostRoof") f.a.set(at(0, 1, 66), "air");
      };
      await tick(5700);
      expect(f.log.filter((p) => p === "/farm/canopy")).toHaveLength(1);
      expect(f.s.farm.view().last).toMatchObject({
        steps: 1,
        canopy: { status: "stopped" },
        finished: expect.any(Number),
      });
      expect(f.a.world.at).toEqual(at(0));
    } finally {
      await f.close();
    }
  },
);

test("canopy: a crash after charging stops the edge without relogin or coordinates", async () => {
  const db = new Store(":memory:");
  const key = JSON.stringify(["camp.farm", pilot.world, "MCAgentT"]);
  const last = {
    start,
    count: 1,
    until: start + 1200000,
    steps: 1,
    meals: 0,
    cleared: 0,
    planted: 0,
    harvested: 0,
    bread: 0,
    growthMs: 2250,
    canopy: { since: start + 6400, status: "planned" },
    reason: "等待核实",
  };
  db.set(key, { paused: false, last });
  vi.setSystemTime(start + 7000);
  const f = fixture(db, { ...policy, canopyWait: true });
  try {
    const saved = f.s.farm.view().last;
    expect(saved).toMatchObject({
      steps: 1,
      canopy: { status: "stopped" },
      finished: expect.any(Number),
    });
    expect(farmRecord.safeParse(db.get(key, {})).success).toBe(true);
    for (const bad of [
      { steps: 0 },
      { growthMs: 0 },
      { finished: start + 8000 },
      { canopy: { ...last.canopy, to: at(0, 1) } },
    ])
      expect(
        farmRecord.safeParse({ paused: false, last: { ...last, ...bad } })
          .success,
      ).toBe(false);
    f.s.start();
    await tick(3000);
    expect(f.login).not.toHaveBeenCalled();
  } finally {
    await f.close();
  }
});

test.each([
  [["reap", "sow", "reap", "sow", "hoe", "timber", "seed"], 2],
  [["reap", "reap", "reap", "bread"], 3],
  [["bread", "reap", "reap", "reap"], 0],
  [["reap", "reap", "sow"], undefined],
  [["reap", "reap", "reap", "reap", "seed"], undefined],
] as const)(
  "offline bread progress uses only a consistent receipt chain %j",
  async (actions, expected) => {
    const db = new Store(":memory:");
    db.set(JSON.stringify(["camp.garden", pilot.world, "MCAgentT"]), {
      history: actions.map((action) => ({ action, id: randomUUID() })),
    });
    const f = fixture(db);
    try {
      const info = f.s.garden.view();
      if (expected === undefined) expect(info.breadPlan).toBeUndefined();
      else {
        expect(info.breadPlan).toEqual({
          wheat: expected,
          missing: 3 - expected,
          source: "receipts",
          next: expected === 3 ? "table" : "harvest",
        });
        expect(info.summary).toContain("按已核回执");
      }
      expect(info.stock).toBeUndefined();
    } finally {
      await f.close();
    }
  },
);

test("canopy: attach a delayed matching server stop without releasing the charged step", async () => {
  const f = underTree();
  try {
    f.s.start();
    await tick(3100);
    f.effect.refuse = true;
    await tick(4100);
    expect(f.s.farm.view().last?.canopy?.status).toBe("stopped");
    f.farm.busy = false;
    delete f.farm.active;
    f.farm.ended = "environment";
    await tick(1400);
    expect(f.s.farm.view().last).toMatchObject({
      exit: "environment",
      steps: 1,
      canopy: { status: "stopped" },
    });
    expect(f.login).toHaveBeenCalledTimes(1);
  } finally {
    await f.close();
  }
});

test.each(["superseded", "missing", "unsafe", "wrong-target"])(
  "after a verified write, handle a %s garden poll without replay",
  async (mode) => {
    const f = watchFixture();
    try {
      f.s.start();
      await tick(2500);
      f.sight.range = 12;
      f.plan.phase = "checking";
      await tick();
      f.plan.phase = "clear";
      await tick(4500);
      expect(f.actions.map((a) => a.action)).toEqual(["seed"]);
      f.effect.confirm = () => {
        f.effect.confirm = undefined;
        if (mode === "missing") delete f.sample.garden;
        else f.s.session.invalidateGarden();
        if (mode === "unsafe") f.farm.occupied = true;
        if (mode === "wrong-target") f.plan.entity++;
      };
      await tick();
      expect(f.s.session.gardenSample()).toBeUndefined();
      expect(f.actions).toHaveLength(1);
      expect(f.s.farm.exclusive).toBe(mode === "superseded");
      if (mode === "superseded") {
        f.bed();
        await tick(1000);
        expect(f.s.farm.view().last?.growthMs).toBeGreaterThan(0);
        expect(f.s.farm.view().last?.cleared).toBe(1);
        expect(f.actions).toHaveLength(1);
      }
    } finally {
      await f.close();
    }
  },
);
