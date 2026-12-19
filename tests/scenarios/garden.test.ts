import { randomUUID } from "node:crypto";
import { afterEach, expect, test, vi } from "vitest";
import { config } from "../../packages/engine/config.ts";
import {
  gardenProof,
  gardenRequest,
  gardenSnapshot,
  type GardenTerms,
  type GardenSample,
  type Plot,
} from "../../packages/engine/cognition/garden.ts";
import { MockAdapter } from "../../packages/engine/embodiment/mock.ts";
import { beijingDay } from "../../packages/engine/memory/action-ledger.ts";
import { Store } from "../../packages/engine/memory/store.ts";
import { Scheduler } from "../../packages/engine/runtime/scheduler.ts";
import { supplyView } from "../../packages/engine/runtime/supplies.ts";
import {
  handoffRequest,
  type HandoffRequest,
} from "../../packages/engine/runtime/handoff.ts";
import type { Presence } from "../../packages/engine/runtime/session.ts";

const p = (x: number, z = 0, y = 64) => ({ x, y, z });
const zone = {
  dimension: "overworld",
  min: p(-50, -24, 59),
  max: p(50, 24, 78),
};
const pilot = { world: "simulation", center: p(-24), version: "camp" };
const patrol = {
  world: pilot.world,
  id: "food",
  zone,
  supplyZone: zone,
  routes: [],
  limits: { cobblestone: 0, torch: 0, berryBushes: 4 },
  foodReserve: 4,
};
const env = {
  MC_WORLD: pilot.world,
  SESSION_MODE: "dynamic",
  ORDER_BRIDGE_TOKEN: randomUUID(),
  CAMP_HANDOFF: "true",
  SELF_CARE: "true",
  CAMP_GARDEN: "true",
  SPAWN_PILOT: JSON.stringify(pilot),
  PATROL_POLICY: JSON.stringify(patrol),
};
function fixture(db = new Store(":memory:")) {
  const a = new MockAdapter();
  a.start();
  const s = new Scheduler(config(env), a, db);
  const crop = (x: number, slot: number): Plot => {
    a.set(p(x, 0, 63), "farmland");
    a.set(p(x), "carrots");
    return {
      slot,
      id: randomUUID(),
      at: p(x),
      stage: "growing",
      age: 7,
      condition: "clear",
    };
  };
  const first = crop(1, 1);
  const stock = { seeds: 0, wear: -1, carrots: 0, room: 2304, food: 0 };
  const g: GardenSample = {
    day: beijingDay(Date.now()),
    today: 0,
    used: 0,
    plots: [first],
    stock,
    blocked: false,
  };
  const user = {
    uuid: randomUUID(),
    session: randomUUID(),
    name: "Friend",
    at: p(1, 2),
    hungry: false,
    admin: true,
    dimension: "overworld",
  };
  const workerSession = randomUUID();
  const sample: Presence = {
    status: "observed",
    world: pilot.world,
    worker: true,
    workerAt: p(0),
    workerSession,
    workerDimension: "overworld",
    campHandoff: true,
    garden: g,
    players: [user],
    pilotVersion: pilot.version,
    spawn: { at: pilot.center, dimension: "overworld", protectionRadius: 0 },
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
  const meeting = {
    owner: user.uuid,
    session: user.session,
    workerSession,
    at: first.at,
    stage: "growing" as const,
    issuedAt: Date.now(),
    world: pilot.world,
  };
  const t: GardenTerms = {
    issuedAt: Date.now(),
    id: randomUUID(),
    plot: first.id,
    workerAt: p(0),
    workerSession,
    at: first.at,
    world: pilot.world,
    action: "harvest",
    before: stock,
    version: pilot.version,
    day: g.day,
    used: 0,
    today: 0,
  };
  const receipt = (t: GardenTerms) => ({
    status: "verified",
    terms: structuredClone(t),
    agent: s.cfg.MC_USERNAME,
    proof: randomUUID(),
    time: Date.now(),
    gross: 4,
    age: 0,
    after: { food: 3, carrots: 3, room: 2301, seeds: 0, wear: -1 },
  });
  const plan = (spent = 0, since = Date.now()) =>
    s.garden.choose(a.snapshot(), { since, spent });
  const bare = () => {
    Object.assign(first, { stage: "bare", age: -1 });
    a.set(p(1), "air");
    a.set(p(1, 0, 63), "grass_block");
  };
  return {
    s,
    a,
    db,
    sample,
    g,
    first,
    crop,
    user,
    plan,
    stock,
    t,
    meeting,
    receipt,
    bare,
    async close() {
      await s.close();
      db.close();
    },
  };
}
type Scene = ReturnType<typeof fixture>;
afterEach(() => {
  vi.restoreAllMocks();
});
test("garden authority requires dynamic paired handoffs, pilot and an explicit supply zone", () => {
  expect(config({}).CAMP_GARDEN).toBe(false);
  expect(config(env).CAMP_GARDEN).toBe(true);
  for (const override of [
    { CAMP_HANDOFF: "false" },
    { SPAWN_PILOT: undefined },
    { PATROL_POLICY: undefined },
    { PATROL_POLICY: JSON.stringify({ ...patrol, supplyZone: undefined }) },
    { SELF_CARE: "false" },
    { SESSION_MODE: "always" },
  ])
    expect(() => config({ ...env, ...override })).toThrow();
});
test("witness rejects duplicate plots, wrong evidence, and untrusted fields", async () => {
  const f = fixture();
  try {
    expect(gardenSnapshot.safeParse(f.g).success).toBe(true);
    expect(gardenRequest.safeParse(f.meeting).success).toBe(true);
    expect(gardenRequest.safeParse({ ...f.meeting, grant: true }).success).toBe(
      false,
    );
    for (const override of [
      { today: 1 },
      { used: 17 },
      { today: 5 },
      { plots: [f.first, { ...f.first, slot: 2 }] },
      { stock: { ...f.stock, seeds: 3 } },
      { stock: { ...f.stock, wear: 3 } },
      { plots: [{ ...f.first, age: 8 }] },
    ])
      expect(gardenSnapshot.safeParse({ ...f.g, ...override }).success).toBe(
        false,
      );
    expect(await f.s.garden.review(f.meeting)).toEqual({ status: "allowed" });
  } finally {
    await f.close();
  }
});
const denials: Record<string, (f: Scene) => unknown> = {
  "different administrator": (f) => (f.user.uuid = randomUUID()),
  "login changed": (f) => (f.user.session = randomUUID()),
  "lost OP": (f) => (f.user.admin = false),
  "worker relogged": (f) => (f.sample.workerSession = randomUUID()),
  "walked away": (f) => (f.user.at = p(6)),
  "changed dimension": (f) => (f.user.dimension = "the_nether"),
  "stale command": (f) => (f.meeting.issuedAt -= 6000),
  "different world": (f) => (f.meeting.world = "other"),
  "different worker evidence": (f) => (f.sample.workerAt = p(2)),
  "registered facility": (f) =>
    f.s.cfg.pilot!.protected.push({ ...zone, min: p(5), max: p(6) }),
  "new wall": (f) => f.a.set(p(4), "bricks"),
  "bed gone": (f) => f.a.set(p(1), "air"),
  "floor outside supply": (f) => (f.s.cfg.patrol!.supplyZone!.min.y = 64),
  "spawn buffer": (f) => (f.sample.spawn!.protectionRadius = 21),
  "handoff uncertain": (f) => (f.sample.handoffBlocked = true),
  emergency: (f) => (f.s.stopped = true),
  "bridge disabled": (f) => (f.sample.garden = undefined),
};
test.each(Object.entries(denials))(
  "refuse plot review when %s",
  async (_, change) => {
    const f = fixture();
    try {
      change(f);
      expect((await f.s.garden.review(f.meeting)).status).toBe("changed");
    } finally {
      await f.close();
    }
  },
);

const waits: Record<string, (f: Scene) => unknown> = {
  "not yet ripe": (f) => (f.first.age = 6),
  "harvest cap": (f) => (f.g.used = 16),
  "daily cap": (f) => {
    f.g.today = 4;
    f.g.used = 7;
  },
  yesterday: (f) => (f.g.day = "2020-10-01"),
  danger: (f) => (f.a.world.hazards = [p(1)]),
  "not enough room": (f) => (f.stock.room = 3),
  "wrong carrots": (f) => (f.stock.carrots = 1),
  "food changed": (f) => (f.stock.food = 1),
  "sufficient food": (f) => {
    f.stock.food = 4;
    f.a.world.inventory.bread = 4;
  },
  "harvesting disabled": (f) => f.db.set("disabled", ["collectBlock"]),
  "planting disabled": (f) => f.db.set("disabled", ["placeBlock"]),
  stopped: (f) => (f.s.stopped = true),
  "no worker": (f) => (f.sample.worker = false),
  "no one online": (f) => (f.sample.players = []),
  "uncertain journal": (f) => (f.sample.garden = { blocked: true }),
  "other task carries stock": (f) =>
    f.s.goals.set("load", {
      state: "queued",
      restock: { allocated: 1 },
    } as never),
  "player changed crop": (f) => (f.first.stage = "paused"),
  revoked: (f) => (f.first.stage = "revoked"),
};
for (const cause of [
  "unloaded",
  "protected",
  "danger",
  "covered",
  "changed",
  "occupied",
  "dry",
] as const)
  waits[cause] = (f) => (f.first.condition = cause);
test.each(Object.entries(waits))("garden waits for %s", async (_, change) => {
  const f = fixture();
  try {
    expect(f.plan()).toMatchObject({ cost: 0, action: "harvest" });
    change(f);
    expect(f.plan()).toBeUndefined();
  } finally {
    await f.close();
  }
});

test("only the explicitly reserved seed and tagged shared hoe allow tilling, even with food", async () => {
  const f = fixture();
  try {
    f.bare();
    f.a.world.inventory = { wooden_hoe: 1, carrot: 5 };
    f.a.world.edible = { carrot: 4 };
    Object.assign(f.stock, { food: 4, carrots: 4, room: 2100 });
    expect(f.plan()).toBeUndefined();
    f.stock.seeds = 1;
    expect(f.plan()).toBeUndefined();
    f.stock.wear = 1;
    expect(f.plan()).toMatchObject({ action: "plant", cost: 0 });
    f.a.world.inventory.carrot = 4;
    expect(f.plan()).toBeUndefined();
    f.a.world.inventory.carrot = 5;
    f.a.set(f.first.at, "short_grass");
    expect(f.plan()).toBeUndefined();
  } finally {
    await f.close();
  }
});
test("a remote grant never blocks a nearby handoff or permits extra seed", async () => {
  const f = fixture();
  try {
    f.bare();
    const remote: Plot = { ...f.first, id: randomUUID(), at: p(10) };
    f.first.slot = 2;
    f.g.plots.unshift(remote);
    const check = (id: string, item: "carrot" | "wooden_hoe") =>
      f.s.garden.material(
        f.sample,
        f.a.snapshot(),
        item,
        id,
        item === "carrot" ? f.stock.seeds : 0,
      );
    for (const item of ["carrot", "wooden_hoe"] as const) {
      expect(check(remote.id, item)).toBe(false);
      expect(check(f.first.id, item)).toBe(true);
    }
    f.a.world.inventory = { carrot: 1 };
    f.a.world.edible = {};
    f.stock.seeds = 1;
    expect(check(f.first.id, "carrot")).toBe(true);
    remote.stage = "revoked";
    expect(check(f.first.id, "carrot")).toBe(false);
    f.stock.seeds = 0;
    f.a.world.inventory = {};
    f.first.condition = "occupied";
    expect(check(f.first.id, "wooden_hoe")).toBe(false);
  } finally {
    await f.close();
  }
});
test("a confirmed site requires the ordinary handoff permission, matching grant, and current admin", async () => {
  const f = fixture();
  try {
    f.bare();
    const t = f.t;
    const req: HandoffRequest = {
      phase: "offer",
      issuedAt: Date.now(),
      terms: {
        id: randomUUID(),
        owner: f.user.uuid,
        session: f.user.session,
        workerSession: t.workerSession,
        world: t.world,
        dimension: "overworld",
        donorAt: f.user.at,
        workerAt: t.workerAt,
        item: "carrot",
        garden: t.plot,
        count: 1,
        held: 3,
        before: 0,
        carried: 0,
        slot: 0,
      },
    };
    expect(handoffRequest.safeParse(req).success).toBe(true);
    for (const change of [
      { garden: undefined },
      { item: "bread" },
      { item: "torch" },
      { count: 2 },
      { item: "wooden_hoe" },
    ])
      expect(
        handoffRequest.safeParse({ ...req, terms: { ...req.terms, ...change } })
          .success,
      ).toBe(false);
    expect((await f.s.handoffs.handle(req)).status).toBe("offer");
    f.user.admin = false;
    expect(
      (await f.s.handoffs.handle({ ...req, phase: "confirm" })).status,
    ).toBe("changed");
    f.user.admin = true;
    f.first.id = randomUUID();
    expect((await f.s.handoffs.handle(req)).status).toBe("changed");
    req.terms.garden = f.first.id;
    expect((await f.s.handoffs.handle(req)).status).toBe("offer");
    f.first.stage = "revoked";
    expect(
      (await f.s.handoffs.handle({ ...req, phase: "confirm" })).status,
    ).toBe("changed");
    expect(f.s.handoffs.pending).toBe(false);
  } finally {
    await f.close();
  }
});
test("only a matching full accounting at a single plot is final", async () => {
  const f = fixture();
  try {
    const t = f.t,
      r = f.receipt(t);
    const proof = (data: unknown) => gardenProof(t, data, f.s.cfg.MC_USERNAME);
    expect(proof(r)).toBeTruthy();
    for (const change of [
      { gross: 6 },
      { gross: 1 },
      { age: 1 },
      { status: "prepared" },
      { agent: "Other" },
      { proof: null },
      { time: t.issuedAt - 1 },
      { after: { ...r.after, room: 2200 } },
      { after: { ...r.after, food: 4 } },
      { after: { ...r.after, carrots: 2 } },
      { after: { ...r.after, seeds: 1 } },
      { after: { ...r.after, wear: 1 } },
    ])
      expect(proof({ ...r, ...change })).toBeUndefined();
    for (const change of [
      { workerAt: p(3) },
      { world: "different" },
      { version: "wrong" },
      { workerSession: randomUUID() },
      { plot: randomUUID() },
      { id: randomUUID() },
      { at: p(1, 1) },
      { day: "2001-01-02" },
      { issuedAt: t.issuedAt - 1 },
      { used: 16 },
      { action: "plant" },
    ])
      expect(proof({ ...r, terms: { ...r.terms, ...change } })).toBeUndefined();
    t.action = "plant";
    Object.assign(t.before, { wear: 0, seeds: 1, room: 2176 });
    const plant = {
      ...f.receipt(t),
      gross: 0,
      after: { ...f.stock, wear: 1, seeds: 0, room: 2240 },
    };
    expect(proof(plant)).toBeTruthy();
    for (const change of [
      { wear: 0 },
      { wear: 2 },
      { seeds: 1 },
      { food: 1 },
      { carrots: 1 },
    ])
      expect(
        proof({ ...plant, after: { ...plant.after, ...change } }),
      ).toBeUndefined();
  } finally {
    await f.close();
  }
});
test("two food sources never outrank a shorter third source", async () => {
  const f = fixture();
  try {
    f.a.set(p(1), "air");
    f.a.set(p(1, 0, 63), "dirt");
    f.g.plots = [f.crop(-4, 1)];
    f.a.set(p(5), "sweet_berry_bush");
    const choose = (chest: number) => {
      const w = f.a.snapshot();
      f.s.survival.foraging.choose(w, w.at, chest, f.plan());
      return f.s.survival.foraging.view()?.source;
    };
    expect(choose(1)).toBe("chest");
    expect(choose(4)).toBe("garden");
    f.a.set(p(2), "sweet_berry_bush");
    f.s.survival.foraging.reset();
    expect(choose(5)).toBe("berries");
  } finally {
    await f.close();
  }
});

test.each(["lost", "bad proof", "malformed refusal"])(
  "recover a %s harvest once, using only a read of the original receipt",
  async (fault) => {
    const f = fixture();
    let t: GardenTerms | undefined;
    const send = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (url, init) => {
        expect(String(url)).toMatch(/\/garden\/work$/);
        t = JSON.parse(String(init?.body)) as GardenTerms;
        if (fault === "lost") throw Error("disconnected");
        return Response.json(
          fault === "bad proof"
            ? { ...f.receipt(t), age: 7 }
            : { status: "changed", proof: "ambiguous" },
        );
      });
    expect(await f.s.survival.advance(f.a.snapshot())).toBe(false);
    expect(t).toBeDefined();
    expect(f.s.garden.pending).toBe(true);
    expect(supplyView(f.s).canMeet).toBe(false);
    expect(f.plan()).toBeUndefined();
    expect(await f.s.survival.advance(f.a.snapshot())).toBe(false);
    expect(send).toHaveBeenCalledTimes(1);
    await f.s.close();
    const later = fixture(f.db);
    try {
      expect(later.s.garden.pending).toBe(true);
      send.mockImplementation(async (url, init) => {
        expect(String(url)).toMatch(/\/garden\/receipt$/);
        expect(JSON.parse(String(init?.body))).toEqual(t);
        return Response.json(f.receipt(t!));
      });
      later.s.garden.tick();
      later.s.garden.tick();
      await vi.waitFor(() => expect(later.s.garden.pending).toBe(false));
      later.s.garden.tick();
      expect(send).toHaveBeenCalledTimes(2);
      expect(later.s.garden.view().harvest).toMatchObject({
        recovered: true,
        gross: 4,
        net: 3,
      });
      expect(supplyView(later.s).last).toMatchObject({
        source: "garden",
        count: 3,
      });
      expect(later.s.garden.view().summary).not.toContain(t!.plot);
      expect(later.s.garden.view().summary).not.toContain(f.user.uuid);
    } finally {
      await later.close();
    }
  },
);
test("revoke before a final presence fence cancels an adjacent step", async () => {
  const f = fixture();
  try {
    f.bare();
    f.g.plots = [f.crop(4, 1)];
    const pick = f.plan()!;
    expect(pick.cost).toBe(3);
    const act = vi.spyOn(f.a, "act"),
      debit = vi.fn();
    f.s.session.confirm = async () => {
      f.g.plots[0].stage = "revoked";
      return f.sample;
    };
    const moved = await f.s.garden.dispatch(
      pick,
      p(0),
      { since: Date.now(), spent: 0 },
      AbortSignal.timeout(2000),
      debit,
    );
    expect(moved).toBe(false);
    expect(act).not.toHaveBeenCalled();
    expect(debit).not.toHaveBeenCalled();
  } finally {
    await f.close();
  }
});

test("compare only recent verified yields of current grants on equally short routes", async () => {
  const db = new Store(":memory:");
  const rewarded = randomUUID();
  db.set(
    JSON.stringify(["camp.garden", "simulation", config(env).MC_USERNAME]),
    {
      history: [
        {
          action: "harvest",
          id: randomUUID(),
          plot: rewarded,
          gross: 5,
          net: 4,
          time: Date.now() - 1000,
          recovered: true,
        },
      ],
    },
  );
  const f = fixture(db);
  try {
    const other = f.crop(-1, 2);
    other.id = rewarded;
    f.g.plots.push(other);
    expect(f.plan()).toMatchObject({ id: rewarded, yield: 4, cost: 0 });
    const future = Date.now() + 7 * 86400000;
    expect(
      f.s.garden.choose(
        f.a.snapshot(),
        { since: future, spent: 0 },
        f.sample,
        future,
      )?.id,
    ).toBe(f.first.id);
    other.id = randomUUID();
    expect(f.plan()?.id).toBe(f.first.id);
    other.id = rewarded;
    other.age = 6;
    expect(f.plan()?.id).toBe(f.first.id);
  } finally {
    await f.close();
  }
});
test("unsafe or obstructed last landings cannot be approved", async () => {
  const f = fixture();
  try {
    const target = f.crop(3, 1);
    f.g.plots = [target];
    f.meeting.at = target.at;
    f.user.at = p(3, 2);
    for (const point of [p(3, 1), p(3, -1), p(2), p(4)])
      f.a.set(point, "water");
    expect((await f.s.garden.review(f.meeting)).status).toBe("changed");
    expect(f.plan()).toBeUndefined();
  } finally {
    await f.close();
  }
});
test("a visit cannot become a grant or outlive the inviting login", async () => {
  const f = fixture();
  try {
    f.bare();
    f.g.plots = [];
    const v = {
      owner: f.user.uuid,
      session: f.user.session,
      workerSession: f.t.workerSession,
      at: f.first.at,
      stage: "bare" as const,
      expires: Date.now() + 60000,
    };
    f.g.visit = v;
    const send = vi.spyOn(globalThis, "fetch");
    expect(f.plan()?.action).toBe("visit");
    expect(await f.s.survival.advance(f.a.snapshot())).toBe(false);
    expect(send).not.toHaveBeenCalled();
    expect(f.s.garden.view().plots).toHaveLength(0);
    for (const change of [
      { owner: randomUUID() },
      { session: randomUUID() },
      { workerSession: randomUUID() },
      { expires: Date.now() - 1 },
      { expires: Date.now() + 120000 },
    ]) {
      f.g.visit = { ...v, ...change };
      expect(f.plan()).toBeUndefined();
    }
  } finally {
    await f.close();
  }
});
test("long approaches share supply limits, never chain into an extra trip while hungry", async () => {
  const f = fixture();
  try {
    f.bare();
    f.g.plots = [f.crop(20, 1)];
    expect(f.plan()?.cost).toBe(19);
    expect(f.plan(29)?.cost).toBe(19);
    expect(f.plan(30)).toBeUndefined();
    expect(f.plan(0, Date.now() - 90000)).toBeUndefined();
    f.a.world.food = 6;
    expect(f.plan()).toBeUndefined();
  } finally {
    await f.close();
  }
});
test("a visit is still possible after a cancelled trip expires", async () => {
  const db = new Store(":memory:");
  db.set(
    JSON.stringify([
      "survival.state",
      pilot.world,
      "overworld",
      config(env).MC_USERNAME,
    ]),
    { supply: { since: Date.now() - 91000, spent: 4 }, holds: {} },
  );
  const f = fixture(db);
  try {
    f.bare();
    f.g.plots = [];
    f.g.visit = {
      owner: f.user.uuid,
      session: f.user.session,
      workerSession: f.t.workerSession,
      at: p(3),
      stage: "bare",
      expires: Date.now() + 60000,
    };
    expect(await f.s.survival.advance(f.a.snapshot())).toBe(false);
    expect(await f.s.survival.advance(f.a.snapshot())).toBe(true);
    expect(f.a.world.at).toEqual(p(1));
  } finally {
    await f.close();
  }
});

test("garden limits must agree before work and the original receipt policy survives a later reduction", async () => {
  const f = fixture();
  try {
    const limits = { daily: 8, total: 64 };
    f.s.cfg.limits.garden = limits;
    expect(f.plan()).toBeUndefined();
    expect(f.s.garden.view()).toMatchObject({ mismatch: true, blocked: true });
    Object.assign(f.g, { limits: { ...limits }, used: 16, today: 4 });
    expect(f.plan()).toMatchObject({ action: "harvest" });
    expect(f.s.garden.view()).toMatchObject({
      mismatch: false,
      limits,
      used: 16,
      today: 4,
    });
    const verify = (t: GardenTerms) =>
      gardenProof(t, f.receipt(t), f.s.cfg.MC_USERNAME);
    const t = { ...f.t, used: 16, today: 4, limits };
    expect(verify({ ...f.t, used: 16, today: 4 })).toBeUndefined();
    expect(verify(t)).toBeTruthy();
    expect(
      gardenProof(
        t,
        f.receipt({ ...t, limits: { daily: 8, total: 65 } }),
        f.s.cfg.MC_USERNAME,
      ),
    ).toBeUndefined();
    f.g.today = 8;
    expect(f.plan()).toBeUndefined();
    expect(verify({ ...t, today: 8 })).toBeUndefined();
    Object.assign(f.g, { used: 64, today: 0 });
    expect(f.plan()).toBeUndefined();
    expect(verify({ ...t, used: 64 })).toBeUndefined();
    f.s.cfg.limits.garden = { daily: 4, total: 16 };
    f.g.limits = f.s.cfg.limits.garden;
    expect(f.plan()).toBeUndefined();
    expect(verify(t)).toBeTruthy();
  } finally {
    await f.close();
  }
});
