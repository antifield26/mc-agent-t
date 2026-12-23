import { randomUUID } from "node:crypto";
import { createApi } from "../../apps/server/api.ts";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  farmAttempt,
  farmPolicy,
  farmWindow,
} from "../../packages/engine/cognition/farm-time.ts";
import type {
  GardenSample,
  GardenTerms,
} from "../../packages/engine/cognition/garden.ts";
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
  ])
    expect(farmPolicy.safeParse({ ...policy, ...change }).success).toBe(false);
});

function fixture(
  db = new Store(":memory:"),
  schedule: typeof policy | undefined = policy,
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
      if (farm.active && s.farm.view().last?.steps) effect.confirm?.();
      return Response.json(sample);
    }
    if (path === "/farm/start") {
      if (effect.refuse) return Response.json({ status: "changed" });
      if (effect.arrival) farm.occupied = true;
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

test.each(["arrival", "unsafe"] as const)(
  "a disconnect can precede the matching server report for %s",
  async (ended) => {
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
      expect(f.s.farm.view().last?.reason).toContain(
        ended === "arrival" ? "玩家" : "安全",
      );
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
