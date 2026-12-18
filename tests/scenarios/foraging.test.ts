import { expect, test, vi } from "vitest";
import {
  berryRoute,
  visibleBerries,
} from "../../packages/engine/cognition/foraging.ts";
import {
  GuideMap,
  guideKey,
  routeCost,
} from "../../packages/engine/cognition/guide-path.ts";
import { config } from "../../packages/engine/config.ts";
import {
  type MinecraftAdapter,
  type Pos,
} from "../../packages/engine/contracts.ts";
import { MockAdapter } from "../../packages/engine/embodiment/mock.ts";
import { Store } from "../../packages/engine/memory/store.ts";
import { Scheduler } from "../../packages/engine/runtime/scheduler.ts";
import { provenBushes } from "../../packages/engine/runtime/foraging.ts";
import {
  baseline,
  observedEffect,
} from "../../packages/engine/runtime/action-recovery.ts";

const p = (x: number, z = 0, y = 64) => ({ x, y, z });
const zone = {
  dimension: "overworld",
  min: p(-24, -24, 50),
  max: p(24, 24, 87),
};
const bush = "sweet_berry_bush";
const policy = {
  id: "camp",
  world: "simulation",
  zone,
  supplyZone: zone,
  limits: { berryBushes: 4, cobblestone: 0, torch: 0 },
  routes: [],
};
const base = {
  SELF_CARE: "true",
  WORK_ZONE: JSON.stringify(zone),
  PATROL_POLICY: JSON.stringify(policy),
};
function fixture(options: NodeJS.ProcessEnv = {}, db = new Store(":memory:")) {
  const a = new MockAdapter(),
    s = new Scheduler(config({ ...base, ...options }), a, db);
  a.start();
  a.world.inventory = { bread: 3 };
  return {
    a,
    s,
    db,
    async close() {
      await s.close();
      db.close();
    },
  };
}
function plan(
  a: MockAdapter,
  positions: Pos[],
  anchor = p(0),
  proven: Pos[] = [],
  protectedCells: Pos[] = [],
) {
  const w = a.snapshot();
  const map = new GuideMap(
    a,
    zone,
    protectedCells.map((at) => ({ ...zone, min: at, max: at })),
    w.hazards,
  );
  return berryRoute(
    map,
    a,
    w,
    anchor,
    positions,
    new Set(proven.map(guideKey)),
  );
}
function wall(a: MockAdapter, at: Pos) {
  a.set(at, "stone");
  a.set({ ...at, y: 65 }, "stone");
}
const done = async (db: Store) =>
  vi.waitFor(() => expect(db.goals().at(-1)?.state).toBe("succeeded"), {
    timeout: 3500,
  });

test("an enclosed nearest bush never hides another source, and an anchored errand cannot drift", () => {
  const a = new MockAdapter();
  a.start();
  const enclosed = p(2),
    available = p(-4);
  for (const q of [enclosed, available, p(9), p(-8), p(5, 4), p(4, 0, 68)])
    a.set(q, bush);
  for (const q of [p(1), p(2, 1), p(2, -1), p(3)]) wall(a, q);
  const found = visibleBerries(a, p(0), p(0), zone);
  expect(found).toHaveLength(4);
  const best = plan(a, found, p(0), [enclosed]);
  expect(best).toMatchObject({ bush: available, cost: 3, reused: false });
  expect(routeCost(best!.path)).toBe(3);
  expect(best!.path.at(-1)).toEqual(p(-3));
  expect(plan(a, [enclosed])).toBeUndefined();
  expect(plan(a, [available], p(5))).toBeUndefined();
  expect(plan(a, [available], p(0), [], [available])).toBeUndefined();
  expect(visibleBerries(a, p(0), p(0), { ...zone, max: p(-1, 8, 75) })).toEqual(
    [p(-8), available],
  );
});
test("hazards, unavailable cells, occupied landings and height changes are included in reachability", () => {
  const a = new MockAdapter();
  a.start();
  const target = p(3);
  a.set(target, bush);
  a.world.entities = [{ at: p(2), name: "Test", kind: "player" }];
  expect(plan(a, [target])!.cost).toBe(4);
  a.world.entities = [];
  a.world.hostiles = [p(11)];
  a.world.hazards = [p(11)];
  expect(plan(a, [target])).toBeUndefined();
  a.world.hazards = [];
  a.world.hostiles = [];
  a.set(p(1), "stone");
  expect(plan(a, [target])!.cost).toBe(4);
  const read = a.blockAt.bind(a);
  vi.spyOn(a as MinecraftAdapter, "blockAt").mockImplementation((at) =>
    at.x === 1 ? null : read(at),
  );
  expect(plan(a, [target])).toBeUndefined();
});
test("only a previously picked, currently ripe, equally close site wins a tie after restart", async () => {
  const first = fixture();
  const site = p(4);
  first.a.set(site, bush);
  first.s.start();
  await done(first.db);
  const g = first.db.goals()[0],
    info = g.maintenance!.forage!;
  expect(info).toMatchObject({ picked: 1, reused: false, distance: 3 });
  expect(first.a.world.at).toEqual(p(3));
  expect(first.a.world.inventory.sweet_berries).toBe(1);
  expect(first.a.ripeBerry(site)).toBe(false);
  expect(provenBushes([g], info.scope, g.updated)).toContain(guideKey(site));
  expect(provenBushes([g], info.scope, g.updated - 1).size).toBe(0);
  expect(provenBushes([g], info.scope, g.updated + 7 * 86400000).size).toBe(0);
  expect(provenBushes([g], info.scope + "other", g.updated).size).toBe(0);
  expect(
    provenBushes([{ ...g, state: "paused" }], info.scope, g.updated).size,
  ).toBe(0);
  await first.s.close();
  const second = fixture({}, first.db);
  try {
    for (const q of [site, p(-4)]) second.a.set(q, bush);
    expect(plan(second.a, [p(-4), site])?.bush).toEqual(p(-4));
    expect(plan(second.a, [p(-4), site], p(0), [site])?.bush).toEqual(site);
    second.a.set(p(-3), bush);
    expect(plan(second.a, [p(-3), site], p(0), [site])?.bush).toEqual(p(-3));
    second.a.set(p(-3), "air");
    second.s.start();
    await vi.waitFor(
      () =>
        expect(
          second.db.goals().filter((q) => q.state === "succeeded"),
        ).toHaveLength(2),
      { timeout: 3500 },
    );
    const again = second.db.goals().find((q) => q.id !== g.id)!;
    expect(again.maintenance).toMatchObject({
      at: site,
      forage: { picked: 1, reused: true },
    });
    expect(second.s.skills.spatial!.summary().total).toBe(0);
  } finally {
    await second.close();
  }
});
test.each([
  "full",
  "disabled",
  "paused",
  "occupied",
  "hazard",
  "unripe",
  "far",
  "wrong-zone",
  "quota",
] as const)("no dispatch on %s", async (scenario) => {
  const f = fixture(
    scenario === "wrong-zone"
      ? {
          PATROL_POLICY: JSON.stringify({
            ...policy,
            supplyZone: { ...zone, max: p(0, 24, 87) },
          }),
        }
      : scenario === "quota"
        ? {
            PATROL_POLICY: JSON.stringify({
              ...policy,
              limits: { ...policy.limits, berryBushes: 0 },
            }),
          }
        : {},
  );
  const { a, s, db } = f;
  try {
    a.set(scenario === "far" ? p(9) : p(3), bush);
    if (scenario === "full") (a as MinecraftAdapter).berryRoom = () => false;
    if (scenario === "disabled") db.set("disabled", ["collectBlock"]);
    if (scenario === "paused") s.controlPatrol("pause");
    if (scenario === "occupied")
      a.world.entities = [{ at: p(3), name: "Test", kind: "player" }];
    if (scenario === "hazard") {
      a.world.hazards = [p(11)];
      a.world.hostiles = [p(11)];
    }
    if (scenario === "unripe") vi.spyOn(a, "ripeBerry").mockReturnValue(false);
    expect(await s.survival.advance(a.snapshot())).toBe(false);
    expect(db.goals()).toHaveLength(0);
    expect(db.ledger.pending()).toHaveLength(0);
    expect(a.world.at).toEqual(p(0));
  } finally {
    await f.close();
  }
});
test("a named drop, an untouched bush or unrelated inventory gain cannot prove a meal", async () => {
  const a = new MockAdapter();
  a.start();
  const at = p(1);
  a.set(at, bush);
  a.world.edible = {};
  const action = {
    id: "collectBlock" as const,
    args: { at, block: "sweet_berry_bush" as const },
  };
  const e = baseline(a, action, a.snapshot());
  a.world.inventory.sweet_berries = 1;
  a.world.edible.sweet_berries = 1;
  expect(observedEffect(a, e)).toBe(false);
  vi.spyOn(a, "ripeBerry").mockReturnValue(false);
  expect(observedEffect(a, e)).toBe(true);
  a.world.edible.sweet_berries = 0;
  expect(observedEffect(a, e)).toBe(false);
  a.world.inventory.sweet_berries = a.world.edible.sweet_berries = 4;
  expect(observedEffect(a, e)).toBe(false);
  a.set(at, "air");
  a.world.inventory.sweet_berries = a.world.edible.sweet_berries = 1;
  expect(observedEffect(a, e)).toBe(false);
});

const chestEnv = {
  SESSION_MODE: "dynamic",
  MC_WORLD: "simulation",
  ORDER_BRIDGE_TOKEN: "a".repeat(36),
  RATION_POLICY: JSON.stringify({ floor: 4, daily: 4, total: 12 }),
};
test.each([
  { chest: 3, bush: 5, choice: "chest", move: true },
  { chest: 4, bush: 4, choice: "berries", move: false },
  { chest: 5, bush: 2, choice: "berries", move: false },
  { chest: 3, bush: 4, choice: "berries", move: false, stock: 4 },
  { chest: 3, bush: 4, choice: "berries", move: false, unavailable: true },
  { chest: 3, bush: 4, choice: "berries", move: false, blocked: true },
  { chest: 3, bush: 4, choice: "berries", move: false, error: true },
])(
  "compare real route costs to a current, usable chest quote %#",
  async (trial) => {
    const at = p(0, trial.chest);
    const f = fixture({
      ...chestEnv,
      ORDER_CHEST: JSON.stringify({
        world: "simulation",
        dimension: zone.dimension,
        at,
      }),
    });
    const { a, s } = f;
    vi.spyOn(s.session, "allowed").mockReturnValue(true);
    s.skills.confirmSession = async () => {};
    const ask = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      if (trial.error) throw Error("offline");
      if (trial.unavailable) return Response.json({ status: "unavailable" });
      return Response.json({
        status: "observed",
        stock: trial.stock ?? 8,
        bread: 3,
        carried: 3,
        used: 0,
        today: 0,
        day: "2026-12-18",
        count: trial.stock ? 0 : 1,
      });
    });
    try {
      a.set(at, "chest");
      a.set(p(trial.bush), bush);
      if (trial.blocked)
        for (const q of [p(1, 3), p(-1, 3), p(0, 2), p(0, 4)]) wall(a, q);
      expect(await s.survival.advance(a.snapshot())).toBe(trial.move);
      expect(s.survival.foraging.view()?.source).toBe(trial.choice);
      expect(
        ask.mock.calls.every(([url]) =>
          String(url).endsWith("/rations/status"),
        ),
      ).toBe(true);
      if (trial.move) expect(a.world.at).toEqual(p(0, 1));
    } finally {
      await f.close();
      ask.mockRestore();
    }
  },
);
test.each(["bush", "landing"])(
  "a newly occupied %s is rechecked without a write and another bush feeds the worker",
  async (occupied) => {
    const f = fixture();
    const { a, s, db } = f;
    const close = p(3),
      other = p(-4);
    a.set(close, bush);
    a.set(other, bush);
    const act = a.act.bind(a);
    let moved = false;
    vi.spyOn(a, "act").mockImplementation(async (...args) => {
      const res = await act(...args);
      if (
        !moved &&
        args[0].id === "moveTo" &&
        (occupied === "bush" || a.world.at.x === 2)
      ) {
        moved = true;
        a.world.entities = [
          {
            at: occupied === "bush" ? close : a.world.at,
            name: "Traveller",
            kind: "player",
          },
        ];
      }
      return res;
    });
    try {
      s.start();
      await vi.waitFor(
        () =>
          expect(db.goals().some((g) => g.state === "succeeded")).toBe(true),
        { timeout: 5500 },
      );
      const jobs = db.goals().filter((g) => g.maintenance);
      expect(
        jobs.find((g) => g.state === "cancelled")?.maintenance,
      ).toMatchObject({ at: close, stage: "planned" });
      expect(
        jobs.find((g) => g.state === "succeeded")?.maintenance,
      ).toMatchObject({ at: other, stage: "verified" });
      expect(a.ripeBerry(close)).toBe(true);
      expect(a.world.inventory.sweet_berries).toBe(1);
      expect(db.ledger.pending()).toEqual([]);
    } finally {
      await f.close();
    }
  },
  8000,
);
