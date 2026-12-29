import { randomUUID } from "node:crypto";
import { afterEach, expect, test, vi } from "vitest";
import {
  gardenProof,
  gardenSnapshot,
  type GardenTerms,
  type GardenSample,
} from "../../packages/engine/cognition/garden.ts";
import {
  grainProof,
  type Grain,
  type GrainAction,
} from "../../packages/engine/cognition/grain.ts";
import {
  nearCabin,
  observeShelterSites,
} from "../../packages/engine/cognition/shelter.ts";
import {
  campOwner,
  siteUnavailable,
} from "../../packages/engine/runtime/camp.ts";
import { config } from "../../packages/engine/config.ts";
import { MockAdapter } from "../../packages/engine/embodiment/mock.ts";
import { beijingDay } from "../../packages/engine/memory/action-ledger.ts";
import { Store } from "../../packages/engine/memory/store.ts";
import { Scheduler } from "../../packages/engine/runtime/scheduler.ts";
import type { Presence } from "../../packages/engine/runtime/session.ts";
import { WheatDuty } from "../../packages/engine/runtime/wheat.ts";
import { careLimits } from "../../packages/engine/cognition/survival.ts";

const p = (x: number, z = 0, y = 64) => ({ x, y, z });
const zone = {
  dimension: "overworld",
  min: p(-35, -22, 58),
  max: p(36, 22, 82),
};
const table = p(-6),
  water = p(12, 0, 63),
  tree = p(4, -5),
  grass = p(1);
const workstations = [{ block: "crafting_table", at: table }];
const pilot = {
  center: p(-26),
  version: "garden1",
  world: "simulation",
  workstations,
};
const env = {
  MC_WORLD: pilot.world,
  SESSION_MODE: "dynamic",
  ORDER_BRIDGE_TOKEN: randomUUID(),
  SELF_CARE: "true",
  CAMP_HANDOFF: "true",
  CAMP_GARDEN: "true",
  CAMP_WHEAT: "true",
  SPAWN_PILOT: JSON.stringify(pilot),
  PATROL_POLICY: JSON.stringify({
    id: "garden",
    world: pilot.world,
    zone,
    supplyZone: zone,
    routes: [],
    limits: { cobblestone: 0, torch: 0, berryBushes: 2 },
    foodReserve: 4,
  }),
  GAME_LIMITS: JSON.stringify({
    pilot: {
      version: pilot.version,
      resources: { clearing: { daily: 8, total: 48 } },
    },
  }),
};
const empty: Grain = {
  wheat: 0,
  timber: 0,
  seeds: 0,
  hoe: -1,
  slots: 36,
  sticks: 0,
  bread: 0,
};
function fixture(db = new Store(":memory:")) {
  const a = new MockAdapter();
  a.start();
  a.set(table, "crafting_table");
  a.set(water, "water");
  a.set(tree, "oak_log");
  a.set({ ...tree, y: 65 }, "oak_log");
  a.set({ ...tree, y: 66 }, "oak_leaves");
  a.set(grass, "short_grass");
  const s = new Scheduler(config(env), a, db);
  s.adapter.gardenSources = (n) => [
    n === "water" ? water : n === "short_grass" ? grass : tree,
  ];
  const grain = { ...empty };
  const stock = { seeds: 0, wear: -1, carrots: 0, room: 2304, food: 0, grain };
  const g: GardenSample = {
    blocked: false,
    plots: [],
    stock,
    day: beijingDay(Date.now()),
    used: 0,
    today: 0,
    limits: s.cfg.limits.garden,
    wheatTable: table,
  };
  const sample: Presence = {
    status: "observed",
    world: pilot.world,
    worker: true,
    workerAt: p(0),
    workerSession: randomUUID(),
    workerDimension: "overworld",
    campHandoff: true,
    garden: g,
    pilotVersion: pilot.version,
    spawn: { at: pilot.center, dimension: "overworld", protectionRadius: 0 },
    players: [
      {
        name: "Friend",
        uuid: randomUUID(),
        session: randomUUID(),
        dimension: "overworld",
        at: p(4, 4),
        hungry: false,
        admin: false,
      },
    ],
  };
  s.session.allowed = () => true;
  s.session.confirm = async () => sample;
  s.session.gardenSample = () => sample;
  s.session.placeWitness = () => ({
    time: Date.now(),
    at: sample.workerAt!,
    dimension: "overworld",
    world: pilot.world,
    players: sample.players,
    spawn: sample.spawn,
  });
  s.session.handoffsEnabled = () => true;
  const plan = (spent = 0) =>
    s.garden.choose(a.snapshot(), { since: Date.now(), spent });
  const advance = () => s.survival.advance(a.snapshot());
  const close = async () => {
    await s.close();
    db.close();
  };
  const plot = (x = 9) => {
    a.set(p(x), "wheat");
    a.set(p(x, 0, 63), "farmland");
    const bed = {
      id: randomUUID(),
      crop: "wheat",
      stage: "growing",
      slot: g.plots.length + 1,
      at: p(x),
      age: 7,
      condition: "clear",
    } as const;
    g.plots.push(bed);
    return g.plots.at(-1)!;
  };
  const carry = (values: Partial<Grain>) => {
    Object.assign(grain, values);
    Object.assign(a.world.inventory, {
      wheat: grain.wheat,
      wheat_seeds: grain.seeds,
      oak_log: grain.timber,
      wooden_hoe: Number(grain.hoe >= 0),
      stick: grain.sticks,
      bread: grain.bread,
    });
    stock.food = grain.bread;
    stock.room = grain.slots * 64;
  };
  return { a, db, g, grain, s, sample, plan, advance, close, plot, carry };
}
type Scene = ReturnType<typeof fixture>;
afterEach(() => {
  vi.restoreAllMocks();
});
test("wheat is opt-in on both sides and bound to a listed table", () => {
  expect(config({ ...env, CAMP_WHEAT: undefined }).CAMP_WHEAT).toBe(false);
  expect(() => config({ ...env, CAMP_GARDEN: "false" })).toThrow(/CAMP_WHEAT/);
  for (const stations of [
    [],
    [{ at: table, block: "furnace" }],
    [{ at: p(50), block: "crafting_table" }],
  ])
    expect(() =>
      config({
        ...env,
        SPAWN_PILOT: JSON.stringify({ ...pilot, workstations: stations }),
      }),
    ).toThrow(/CAMP_WHEAT/);
});

test("select a sequence from observations, without creating a plot before sowing", async () => {
  const f = fixture();
  try {
    expect(gardenSnapshot.safeParse(f.g).success).toBe(true);
    expect(f.plan()).toMatchObject({ action: "seed", cost: 0 });
    f.carry({ seeds: 1, slots: 35 });
    expect(f.plan()).toMatchObject({ action: "timber", at: tree });
    f.carry({ timber: 1, slots: 34 });
    expect(f.plan()).toMatchObject({ action: "hoe", at: table });
    f.carry({ timber: 0, hoe: 0, sticks: 2, slots: 33 });
    expect(f.plan()?.action).toBe("sow");
    expect(f.g.plots).toHaveLength(0);
    f.carry({ seeds: 0, hoe: 1, slots: 34 });
    const bed = f.plot();
    bed.age = 6;
    expect(f.plan()).toBeUndefined();
    bed.age = 7;
    expect(f.plan()).toMatchObject({ action: "reap", id: bed.id });
    bed.age = 0;
    f.carry({ wheat: 1, seeds: 1, slots: 32 });
    const second = f.plan();
    expect(second?.action).toBe("sow");
    expect(second?.at).not.toEqual(bed.at);
    f.plot(10).stage = "revoked";
    expect(f.plan()).toBeUndefined();
    f.carry({ wheat: 3 });
    f.g.used = f.g.limits!.total;
    f.g.today = f.g.limits!.daily;
    expect(f.plan()).toMatchObject({ action: "bread", at: table });
    f.carry({ bread: 4 });
    expect(f.plan()).toBeUndefined();
  } finally {
    await f.close();
  }
});

test("the third wheat favors the shorter complete trip and rechecks both legs", async () => {
  const f = fixture();
  try {
    f.a.set(grass, "air");
    f.sample.workerAt = f.a.world.at = p(6);
    const near = f.plot(8);
    const onward = f.plot(2);
    f.carry({ wheat: 1 });
    expect(f.plan()).toMatchObject({ id: near.id, cost: 1 });
    f.carry({ wheat: 2 });
    expect(f.plan()).toMatchObject({ id: onward.id, cost: 3 });
    // The current trip still needs enough room for the chosen standing cell.
    expect(f.plan(careLimits.supply - 1)).toMatchObject({
      id: near.id,
      cost: 1,
    });
    expect(f.plan(careLimits.supply)).toBeUndefined();
    onward.condition = "danger";
    expect(f.plan()).toMatchObject({ id: near.id });
    onward.condition = "clear";
    f.a.set(table, "air");
    expect(f.plan()).toMatchObject({ id: near.id });
    f.a.set(table, "crafting_table");
    expect(f.plan()).toMatchObject({ id: onward.id });
    f.sample.workerAt = f.a.world.at = p(3);
    expect(f.plan()).toMatchObject({ id: onward.id, cost: 0 });
    onward.age = 0;
    f.carry({ wheat: 3 });
    f.g.today = f.g.limits!.daily;
    f.g.used = f.g.limits!.total;
    expect(f.plan()).toMatchObject({ action: "bread", at: table, cost: 10 });
    f.a.set(table, "air");
    expect(f.plan()).toBeUndefined();
  } finally {
    await f.close();
  }
});

test("avoid a dead-end harvest side and converge on every fresh observation", async () => {
  const f = fixture();
  try {
    f.a.set(grass, "air");
    f.sample.workerAt = f.a.world.at = p(6);
    const bed = f.plot(2);
    for (const z of [-1, 1])
      for (const y of [64, 65]) f.a.set(p(3, z, y), "dirt");
    f.carry({ wheat: 1 });
    expect(f.plan()).toMatchObject({ id: bed.id, cost: 3 });
    f.carry({ wheat: 2 });
    const seen = new Set<string>();
    for (let spent = 0; spent <= 7; spent++) {
      const here = JSON.stringify(f.a.world.at);
      expect(seen.has(here)).toBe(false);
      seen.add(here);
      const pick = f.plan(spent);
      expect(pick).toMatchObject({ id: bed.id, cost: 7 - spent });
      expect(pick!.path.at(-1)!.x).toBe(2);
      if (spent < 7) f.sample.workerAt = f.a.world.at = pick!.path[1];
    }
    f.carry({ wheat: 3 });
    expect(f.plan()).toMatchObject({ action: "bread", cost: 8 });
  } finally {
    await f.close();
  }
});

test("forecast from a proposed wait cell requires an onward route for wheat number three", async () => {
  const f = fixture();
  try {
    f.a.set(grass, "air");
    const duty = new WheatDuty(f.s);
    const bed = f.plot(2);
    bed.age = 6;
    f.carry({ wheat: 2, slots: 3 });
    const forecast = (room = 3, clear = true) => {
      const w = f.a.snapshot();
      const view = f.s.skills.spatial!.view(w, "supply", careLimits.supply)!;
      return duty.growthRoute({ ...w, at: p(6) }, f.g, view, room, () => clear);
    };
    expect(forecast()).toMatchObject({
      plot: { id: bed.id },
      harvest: { cost: 3 },
      bake: { cost: 10 },
      total: 13,
    });
    expect(forecast()!.bake!.path[0]).toEqual(p(3));
    expect(forecast(2)).toBeUndefined();
    expect(forecast(3, false)).toBeUndefined();
    f.a.world.hostiles = [p(-14, 9)];
    expect(forecast()).toBeUndefined();
    f.a.world.hostiles = [];
    f.a.world.food = 6;
    expect(forecast()).toBeUndefined();
    expect(forecast(5)).toMatchObject({
      harvest: { cost: 5 },
      bake: { cost: 8 },
      total: 13,
    });
    expect(forecast(careLimits.nearby + 1)).toBeUndefined();
    f.a.world.food = 20;
    f.g.today = f.g.limits!.daily;
    expect(forecast()).toBeUndefined();
    f.g.today = 0;
    f.carry({ slots: 2 });
    expect(forecast()).toBeUndefined();
    f.carry({ slots: 3 });
    f.db.set("disabled", ["moveTo"]);
    expect(forecast()).toBeUndefined();
    f.db.set("disabled", []);
    f.a.set(table, "air");
    expect(forecast()).toBeUndefined();
    f.carry({ wheat: 1 });
    expect(forecast()).toMatchObject({ total: 3 });
    bed.age = 7;
    expect(forecast()).toBeUndefined();
    expect(duty.reason()).toBeUndefined();
    expect(duty.waitingForGrowth).toBe(false);
  } finally {
    await f.close();
  }
});

test("a growing bed waits behind a usable harvest or second sowing", async () => {
  const f = fixture();
  try {
    const young = f.plot();
    young.age = 6;
    f.carry({ hoe: 1, seeds: 1, slots: 32 });
    expect(f.plan()?.action).toBe("sow");
    expect(f.s.garden.waitingForGrowth).toBe(false);
    const mature = f.plot(10);
    expect(f.plan()).toMatchObject({ action: "reap", id: mature.id });
    expect(f.s.garden.waitingForGrowth).toBe(false);
    mature.condition = "occupied";
    expect(f.plan()).toBeUndefined();
    expect(f.s.garden.waitingForGrowth).toBe(true);
    young.age = 7;
    expect(f.plan()).toMatchObject({ action: "reap", id: young.id });
    expect(f.s.garden.waitingForGrowth).toBe(false);
    expect(f.db.ledger.pending()).toEqual([]);
  } finally {
    await f.close();
  }
});

test("a shore scan cooldown rechecks the existing crop and never delays harvest", async () => {
  const f = fixture();
  try {
    const young = f.plot();
    young.age = 0;
    f.carry({ hoe: 1, seeds: 1, slots: 32 });
    f.s.adapter.gardenSources = () => [];
    expect(f.plan()).toBeUndefined();
    expect(f.s.garden.waitingForGrowth).toBe(true);
    young.condition = "dry";
    expect(f.plan()).toBeUndefined();
    expect(f.s.garden.waitingForGrowth).toBe(false);
    young.condition = "clear";
    expect(f.plan()).toBeUndefined();
    expect(f.s.garden.waitingForGrowth).toBe(true);
    young.age = 7;
    expect(f.plan()).toMatchObject({ action: "reap", id: young.id });
    expect(f.s.garden.waitingForGrowth).toBe(false);
  } finally {
    await f.close();
  }
});

const noGrowthWait: Record<string, (f: Scene) => void> = {
  "insufficient space": (f) => f.carry({ slots: 1 }),
  "daily quota": (f) => (f.g.used = f.g.today = f.g.limits!.daily),
  "total quota": (f) => (f.g.used = f.g.limits!.total),
  "wrong scope": (f) => (f.db.ledger.scope = "other"),
  "unverified stock": (f) => (f.g.grainMismatch = true),
  "unavailable crop": (f) => (f.g.plots[0].condition = "occupied"),
  "unknown age": (f) => (f.g.plots[0].age = -1),
  "changed crop": (f) => f.a.set(p(9), "air"),
  "unsafe target": (f) => (f.a.world.hostiles = [p(18, 9)]),
  "blocked access": (f) => {
    for (const at of [p(8), p(10), p(9, 1), p(9, -1)]) f.a.set(at, "stone");
  },
  "disabled harvesting": (f) => f.db.set("disabled", ["collectBlock"]),
  "disabled replanting": (f) => f.db.set("disabled", ["placeBlock"]),
  "disabled travel": (f) => f.db.set("disabled", ["moveTo"]),
  "disabled crafting": (f) => f.db.set("disabled", ["craftItem"]),
};
test.each(Object.entries(noGrowthWait))(
  "waiting for ripening is revoked on %s",
  async (_, change) => {
    const f = fixture();
    try {
      f.plot().age = 4;
      expect(f.plan()).toBeUndefined();
      expect(f.s.garden.waitingForGrowth).toBe(true);
      change(f);
      expect(f.plan()).toBeUndefined();
      expect(f.s.garden.waitingForGrowth).toBe(false);
    } finally {
      await f.close();
    }
  },
);

test("an ongoing trip cannot gain time by waiting for a crop", async () => {
  const f = fixture();
  try {
    f.plot().age = 4;
    for (const spent of [1, 48, 49]) {
      expect(f.plan(spent)).toBeUndefined();
      expect(f.s.garden.waitingForGrowth).toBe(false);
    }
  } finally {
    await f.close();
  }
});

const singlePad = {
  buildZone: { ...zone, min: p(7, -2), max: p(11, 2, 66) },
  supplyZone: zone,
  clearingLimit: 0,
  clearingBlocks: [],
};
const otherShore = p(0, -17, 63);

function sharedGround(alternate = false, register = true) {
  const f = fixture();
  const { s, a, db } = f;
  s.cfg.PILOT_SITE_REVIEW = true;
  s.cfg.shelter = config({
    ...env,
    SHELTER_POLICY: JSON.stringify(singlePad),
  }).shelter;
  const cabin = register
    ? s.submitShelter("自主木屋", campOwner, "autonomy")
    : undefined;
  if (cabin) {
    cabin.state = "paused";
    cabin.reason = siteUnavailable;
    cabin.shelter!.waiting = "site";
    cabin.shelter!.waitingSince = Date.now() - 90_000;
    db.set("pilot.shelter/" + pilot.version, cabin.id);
    db.save(cabin);
  }
  if (alternate) {
    a.set(otherShore, "water");
    const scan = s.adapter.gardenSources!;
    s.adapter.gardenSources = (name, area) =>
      name === "water" ? [water, otherShore] : scan(name, area);
  }
  return { ...f, cabin };
}

test.each([false, true])(
  "the only open cabin pad survives both sowings, registered order=%s",
  async (register) => {
    const f = sharedGround(true, register);
    try {
      const { s, a, g, cabin, db } = f;
      const probe = vi.fn(() => "[]");
      s.adapter.observedPath = probe;
      const original = structuredClone(cabin);
      for (let i = 0; i < 2; ++i) {
        f.carry({ hoe: i, seeds: 1, slots: 32 });
        const pick = f.plan();
        expect(pick?.action).toBe("sow");
        expect(pick!.at.z).toBeLessThan(-10);
        expect(nearCabin(pick!.at, singlePad.buildZone.min)).toBe(false);
        a.set(pick!.at, "wheat");
        a.set({ ...pick!.at, y: 63 }, "farmland");
        g.plots.push({
          id: randomUUID(),
          at: pick!.at,
          age: 0,
          crop: "wheat",
          stage: "growing",
          slot: i + 1,
          condition: "clear",
        });
      }
      expect(cabin).toEqual(original);
      expect(probe).not.toHaveBeenCalled();
      expect(db.ledger.pending()).toEqual([]);
      expect(db.ledger.usage("clearing").total).toBe(0);
      expect(
        observeShelterSites(s.adapter, a.snapshot(), singlePad),
      ).toHaveLength(1);
    } finally {
      await f.close();
    }
  },
);

test("one conflicting shore spends nothing on seed, timber or a survey", async () => {
  const f = sharedGround();
  try {
    expect(f.plan()).toBeUndefined();
    expect(f.s.garden.view().wheatReason).toContain("为木屋");
    expect(f.cabin!.shelter!.review).toBeUndefined();
    expect(f.g.plots).toHaveLength(0);
    expect(f.db.ledger.usage("logs").total).toBe(0);
    expect(f.db.ledger.usage("clearing").total).toBe(0);
  } finally {
    await f.close();
  }
});

test.each([
  "cancelled",
  "disabled",
  "many pads",
  "blocked floor",
  "unavailable entrance",
] as const)(
  "provisional avoidance leaves the shore usable with %s",
  async (change) => {
    const f = sharedGround();
    try {
      if (change === "cancelled") f.cabin!.state = "cancelled";
      if (change === "disabled") f.s.cfg.PILOT_SITE_REVIEW = false;
      if (change === "many pads") {
        f.s.cfg.shelter = config(env).shelter;
        f.cabin!.shelter!.policy = f.s.cfg.shelter!;
      }
      if (change === "blocked floor") f.a.set(p(9, 0), "bedrock");
      if (change === "unavailable entrance")
        for (const at of [p(9, 3), p(9, -3), p(6), p(12)])
          f.a.set(at, "bedrock");
      f.carry({ hoe: 0, seeds: 1, slots: 34 });
      expect(f.plan()?.action).toBe("sow");
      expect(f.cabin!.shelter!.review).toBeUndefined();
    } finally {
      await f.close();
    }
  },
);

test("newly freed ground invalidates a cached bed at the final authorization check", async () => {
  const f = sharedGround();
  try {
    f.carry({ hoe: 0, seeds: 1, slots: 34 });
    const obstruction = p(9);
    f.a.set(obstruction, "bedrock");
    const bed = f.plan()!;
    expect(bed.action).toBe("sow");
    const standing = bed.path.at(-1)!;
    f.a.world.at = standing;
    f.sample.workerAt = standing;
    const ready = f.plan()!;
    expect(ready.at).toEqual(bed.at);
    expect(ready.cost).toEqual(0);
    const send = vi.spyOn(globalThis, "fetch");
    f.s.session.confirm = async () => {
      f.a.set(obstruction, "air");
      return f.sample;
    };
    const debit = vi.fn();
    await expect(
      f.s.garden.dispatch(
        ready,
        standing,
        { since: Date.now(), spent: 0 },
        new AbortController().signal,
        debit,
      ),
    ).resolves.toBe(false);
    expect(f.s.garden.view().wheatReason).toContain("为木屋");
    expect(debit).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(f.db.ledger.pending()).toEqual([]);
    expect(f.g.plots).toHaveLength(0);
  } finally {
    await f.close();
  }
});

test("candidates and cached hints recheck the work area after a safe walk", async () => {
  const f = fixture();
  try {
    const next = p(1, -3);
    f.a.set(next, "short_grass");
    const previous = f.s.adapter.gardenSources!;
    f.s.adapter.gardenSources = (n, z) =>
      n === "short_grass" ? [grass, next] : previous(n, z);
    expect(f.plan()?.at).toEqual(grass);
    f.a.world.hostiles = [p(10, 9)];
    expect(f.plan()?.at).toEqual(next);
    f.a.world.hostiles = [p(-14, 9)];
    expect(f.plan()).toBeUndefined();
  } finally {
    await f.close();
  }
});
const deny: Record<string, (f: Scene) => unknown> = {
  "no client opt-in": (f) => (f.s.cfg.CAMP_WHEAT = false),
  "server opt-out": (f) => delete f.g.wheatTable,
  "unregistered table": (f) => (f.g.wheatTable = p(-5)),
  "missing table": (f) => f.a.set(table, "air"),
  "enemy in table safety box": (f) => (f.a.world.hostiles = [p(-14, 9)]),
  "enemy diagonally beside grass": (f) => (f.a.world.hostiles = [p(10, 9)]),
  "hitbox at grass safety margin": (f) => (f.a.world.hostiles = [p(11, 10)]),
  "unknown supply": (f) => (f.s.adapter.gardenSources = undefined),
  "no water": (f) => f.a.set(water, "dirt"),
  unauthenticated: (f) => (f.sample.players = []),
  "no worker": (f) => (f.sample.worker = false),
  "pending handoff": (f) => (f.sample.handoffBlocked = true),
  "old balance": (f) => (f.g.grainMismatch = true),
  "wrong scope": (f) => (f.db.ledger.scope = "other"),
  "not short": (f) => f.carry({ bread: 4 }),
  full: (f) => f.carry({ slots: 0 }),
  "reserved ingredients missing": (f) => (f.grain.timber = 1),
  "under shelter": (f) => f.a.set(p(1, 0, 85), "stone"),
  "player building": (f) => f.a.set(p(4, 2), "bricks"),
  protected: (f) =>
    f.s.cfg.pilot!.protected.push({ ...zone, min: p(2), max: p(3) }),
  spawn: (f) => (f.sample.spawn!.protectionRadius = 25),
  "soil excluded": (f) => (f.s.cfg.patrol!.supplyZone!.min.y = 64),
  "already growing": (f) => (f.plot().age = 2),
  "old revoked plots": (f) => {
    f.plot().stage = "revoked";
    f.plot(10).stage = "revoked";
  },
  hurt: (f) => (f.a.world.health = 10),
  danger: (f) => (f.a.world.danger = true),
  stopped: (f) => (f.s.stopped = true),
  skill: (f) => f.db.set("disabled", ["clearShelterBlock"]),
  "no craft": (f) => f.db.set("disabled", ["craftItem"]),
  "order awaiting receipt": (f) =>
    f.db.ledger.begin("job", "skill", {}, { logs: 1 }),
  "harvest exhausted": (f) => (f.g.used = f.g.limits!.total),
  "no logs": (f) =>
    f.db.ledger.finish(
      f.db.ledger.begin(
        "prior",
        "skill",
        {},
        { logs: f.db.ledger.remaining("logs") },
      ),
    ),
  "daily clearing exhausted": (f) =>
    f.db.ledger.finish(
      f.db.ledger.begin("prior", "skill", {}, { clearing: 8 }),
    ),
};
test.each(Object.entries(deny))("bootstrap waits on %s", async (_, change) => {
  const f = fixture();
  try {
    change(f);
    expect(f.plan()).toBeUndefined();
    expect(f.s.garden.pending).toBe(false);
  } finally {
    await f.close();
  }
});

function seedReceipt(t: GardenTerms) {
  return {
    terms: t,
    status: "verified",
    agent: "MCAgentT",
    proof: randomUUID(),
    time: Date.now(),
    age: -1,
    gross: 0,
    after: t.before,
  };
}
test.each(["success", "changed", "lost", "corrupt"])(
  "charge one clearing even with zero drops, %s",
  async (fault) => {
    let f = fixture();
    let original: GardenTerms | undefined;
    try {
      const send = vi
        .spyOn(globalThis, "fetch")
        .mockImplementation(async (url, init) => {
          expect(String(url)).toMatch(/garden\/work$/);
          original = JSON.parse(String(init?.body)) as GardenTerms;
          expect(f.db.ledger.usage("clearing").held).toBe(1);
          expect(f.s.garden.pending).toBe(true);
          if (fault === "lost") throw Error("lost");
          return Response.json(
            fault === "changed"
              ? { status: "changed" }
              : fault === "corrupt"
                ? { ...seedReceipt(original), gross: 1 }
                : seedReceipt(original),
          );
        });
      expect(await f.advance()).toBe(fault === "success");
      expect(original?.action).toBe("seed");
      if (fault === "lost" || fault === "corrupt") {
        expect(f.s.garden.held).toBe(true);
        expect(f.db.ledger.usage("clearing")).toMatchObject({
          total: 1,
          held: 1,
        });
        expect(await f.advance()).toBe(false);
        await f.s.close();
        f = fixture(f.db);
        send.mockImplementation(async (url, init) => {
          expect(String(url)).toMatch(/garden\/receipt$/);
          expect(JSON.parse(String(init?.body))).toEqual(original);
          return Response.json(seedReceipt(original!));
        });
        f.s.garden.tick();
        await vi.waitFor(() => expect(f.s.garden.pending).toBe(false));
        expect(f.s.garden.view().last?.recovered).toBe(true);
        f.s.garden.tick();
      }
      expect(f.s.garden.pending).toBe(false);
      expect(f.db.ledger.usage("clearing")).toMatchObject({
        total: fault === "changed" ? 0 : 1,
        held: 0,
      });
      expect(send).toHaveBeenCalledTimes(
        ["lost", "corrupt"].includes(fault) ? 2 : 1,
      );
      expect(f.db.ledger.pending()).toEqual([]);
    } finally {
      await f.close();
    }
  },
);

test("delayed dispatch rechecks the exact plot and newly disabled skills", async () => {
  const f = fixture();
  try {
    const send = vi.spyOn(globalThis, "fetch");
    f.s.session.confirm = async () => {
      f.db.set("disabled", ["collectBlock"]);
      return f.sample;
    };
    expect(await f.advance()).toBe(false);
    expect(send).not.toHaveBeenCalled();
    expect(f.db.ledger.usage("clearing").total).toBe(0);
  } finally {
    await f.close();
  }
});

test("quota rollover restores only the daily portion and requires a matching server date", async () => {
  const f = fixture();
  try {
    const now = Date.now();
    const spy = vi.spyOn(Date, "now").mockReturnValue(now);
    const save = f.db.ledger;
    save.finish(save.begin("prior", "skill", {}, { clearing: 8 }));
    expect(f.plan()).toBeUndefined();
    spy.mockReturnValue(now + 86400000);
    expect(f.plan()).toBeUndefined();
    f.g.day = beijingDay(now + 86400000);
    expect(f.plan()?.action).toBe("seed");
    expect(save.usage("clearing")).toMatchObject({
      total: 8,
      daily: 0,
      held: 0,
    });
  } finally {
    await f.close();
  }
});

const transitions: [GrainAction, number, Partial<Grain>, Partial<Grain>][] = [
  ["seed", 0, {}, {}],
  ["seed", 1, {}, { seeds: 1, slots: 35 }],
  ["timber", 1, { seeds: 1, slots: 35 }, { timber: 1, slots: 34 }],
  [
    "hoe",
    1,
    { timber: 1, slots: 35 },
    { timber: 0, hoe: 0, slots: 34, sticks: 2 },
  ],
  ["sow", 0, { seeds: 1, hoe: 0, slots: 34 }, { seeds: 0, hoe: 1, slots: 35 }],
  ["reap", 1, { hoe: 1, slots: 35 }, { wheat: 1, slots: 34 }],
  [
    "reap",
    4,
    { hoe: 2, seeds: 1, slots: 34 },
    { wheat: 1, seeds: 4, slots: 33 },
  ],
  ["bread", 1, { wheat: 3, slots: 35 }, { wheat: 0, bread: 1 }],
];
test.each(transitions)(
  "strict %s receipt for gross %i",
  (action, gross, prior, delta) => {
    const b = { ...empty, ...prior },
      a = { ...b, ...delta };
    expect(grainProof(action, gross, b, a)).toBe(true);
    const stock = (grain: Grain) => ({
      grain,
      wear: -1,
      seeds: 0,
      carrots: 0,
      room: grain.slots * 64,
      food: grain.bread,
    });
    const id = randomUUID(),
      crop = action === "sow" || action === "reap",
      now = Date.now();
    const t: GardenTerms = {
      id,
      plot: crop ? randomUUID() : id,
      workerAt: p(0),
      at: p(1),
      workerSession: randomUUID(),
      world: pilot.world,
      version: pilot.version,
      action,
      before: stock(b),
      day: beijingDay(now),
      today: 0,
      used: 0,
      issuedAt: now,
      limits: { daily: 4, total: 16 },
    };
    const proof = {
      ...seedReceipt(t),
      age: crop ? 0 : -1,
      gross,
      after: stock(a),
    };
    expect(gardenProof(t, proof, "MCAgentT")).toBeTruthy();
    for (const change of [
      { gross: gross + 1 },
      { age: 1 },
      { terms: { ...t, id: randomUUID() } },
      { after: { ...proof.after, food: 4 } },
      { after: stock({ ...a, timber: a.timber ? 0 : 1 }) },
      { after: stock({ ...a, seeds: a.seeds + 1 }) },
      { after: stock({ ...a, wheat: a.wheat + 1 }) },
      { after: stock({ ...a, sticks: a.sticks + 1 }) },
    ])
      expect(
        gardenProof(t, { ...proof, ...change }, "MCAgentT"),
      ).toBeUndefined();
    const final = { ...t, today: 4, used: 16 };
    expect(!!gardenProof(final, { ...proof, terms: final }, "MCAgentT")).toBe(
      action === "bread",
    );
  },
);
