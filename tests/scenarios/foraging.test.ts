import { beijingDay } from "../../packages/engine/memory/action-ledger.ts";
import { expect, test, vi } from "vitest";
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import {
  berryPickupPath,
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
  UncollectedBerries,
  type MinecraftAdapter,
  type Pos,
} from "../../packages/engine/contracts.ts";
import { MockAdapter } from "../../packages/engine/embodiment/mock.ts";
import {
  berryDrop,
  groundBerries,
} from "../../packages/engine/embodiment/block-actions.ts";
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

test("a rolled drop can be reached around one corner inside the original errand", () => {
  const a = new MockAdapter();
  a.start();
  const site = p(4),
    drop = p(5.162, 0.733);
  a.set(site, bush);
  a.world.at = p(3);
  a.world.entities = [{ name: "item", kind: "other", at: p(5) }];
  const path = (spent = 3, anchor = p(0), supply = zone) =>
    berryPickupPath(
      new GuideMap(a, zone, [], []),
      a.snapshot(),
      site,
      drop,
      supply,
      anchor,
      spent,
    );
  expect(path(6)).toEqual([p(3), p(3, 1), p(4, 1)]);
  expect(path(7)).toBeUndefined();
  expect(path(3, p(-4))).toBeUndefined();
  expect(path(3, p(0), { ...zone, max: p(4, 9, 80) })).toBeUndefined();
  a.world.hostiles = [p(6)];
  expect(path()).toBeUndefined();
  a.world.hostiles = [];
  a.world.entities.push({ kind: "player", name: "item", at: p(3, 1) });
  wall(a, p(3, -1));
  expect(path()).toBeUndefined();
});

test("old, ambiguous, modified or replaced drops cannot guide a pickup", () => {
  const point = new Vec3(4, 64, 0);
  const stack = {
    name: "sweet_berries",
    count: 3,
    components: [] as string[],
    removedComponents: [],
  };
  const entity = {
    name: "item",
    id: 7,
    position: point.offset(1.16, 0, 0.73),
    getDroppedItem: () => ({ ...stack }),
  };
  const entities: Record<number, typeof entity> = { 7: entity };
  const account = () =>
    groundBerries(
      { entities } as unknown as Bot,
      point,
      new Map([[entity as unknown as Bot["entity"], 3]]),
    );
  const locate = (fresh = true) =>
    berryDrop(
      { entities } as unknown as Bot,
      point,
      new Map(fresh ? [[entity as unknown as Bot["entity"], 3]] : []),
    );
  expect(locate(false)).toBeUndefined();
  entities[9] = { ...entity, id: 9 };
  expect(locate()).toBeUndefined();
  expect(account()).toBe(3);
  delete entities[9];
  stack.components.push("custom_name");
  expect(locate()).toBeUndefined();
  expect(account()).toBeUndefined();
  stack.components = [];
  const observe = locate()!;
  expect(observe()).toEqual(entity.position);
  stack.count = 2;
  expect(locate()).toBeUndefined();
  expect(account()).toBeUndefined();
  expect(observe()).toBeUndefined();
  stack.count = 3;
  entities[7] = { ...entity };
  expect(observe()).toBeUndefined();
  expect(account()).toBeUndefined();
});

test("only the observed total survives a split or a delayed merger", () => {
  const point = new Vec3(4, 64, 0);
  const stack = (id: number, count: number, z: number) => ({
    id,
    name: "item",
    count,
    position: point.offset(0.94, 0, z),
    getDroppedItem() {
      return {
        name: "sweet_berries",
        count: this.count,
        components: [],
        removedComponents: [],
      };
    },
  });
  const north = stack(2, 1, -0.27),
    south = stack(3, 2, 1.02);
  const entities: Record<number, typeof north> = { 2: north, 3: south };
  const fresh = new Map<Bot["entity"], number>(
    [north, south].map((e) => [e as unknown as Bot["entity"], e.count]),
  );
  const locate = () => berryDrop({ entities } as unknown as Bot, point, fresh);
  const account = () =>
    groundBerries({ entities } as unknown as Bot, point, fresh);
  const picked = locate()!;
  expect(picked()).toEqual(south.position);
  delete entities[north.id];
  expect(locate()).toBeUndefined();
  expect(account()).toBeUndefined();
  south.count = 3;
  expect(account()).toBe(3);
  expect(picked()).toBeUndefined();
  const merged = locate()!;
  expect(merged()).toEqual(south.position);
  south.position.z += 0.5;
  expect(merged()).toBeUndefined();
  south.count = 4;
  expect(locate()).toBeUndefined();
  expect(account()).toBeUndefined();

  // An observed old stack may be on either side of the merge. This only
  // explains a missed pickup. It must never authorize another step.
  const earlier = stack(8, 1, 0.3);
  const old = new Map([[earlier as unknown as Bot["entity"], earlier.count]]);
  const reconcile = () =>
    groundBerries({ entities } as unknown as Bot, point, fresh, old);
  expect(reconcile()).toBe(3);
  delete entities[south.id];
  entities[earlier.id] = earlier;
  earlier.count = 4;
  expect(reconcile()).toBe(3);
  expect(locate()).toBeUndefined();
  earlier.position = point.offset(2.1, 0, 0.7);
  expect(reconcile()).toBe(3);
  expect(locate()).toBeUndefined();
  earlier.count++;
  expect(reconcile()).toBeUndefined();
  earlier.count--;
  earlier.position = point.offset(3.1, 0, 0.7);
  expect(reconcile()).toBeUndefined();
  delete entities[earlier.id];
  entities[9] = stack(9, 4, 0.3);
  expect(reconcile()).toBeUndefined();
});

test.each([
  "arrived",
  "collected",
  "vanished",
  "occupied",
  "disabled",
  "revoked",
] as const)(
  "the pickup shares one harvest ticket and rechecks the next step when %s",
  async (scenario) => {
    const f = fixture();
    const { a, s, db } = f;
    a.set(p(4), bush);
    const act = a.act.bind(a);
    const steps: Pos[] = [];
    let harvesting = false,
      writes = 0,
      visible = true;
    const success = scenario === "arrived" || scenario === "collected";
    s.skills.confirmSession = async (_signal, _goal, action) => {
      if (!harvesting || action?.id !== "moveTo" || steps.length !== 1) return;
      if (scenario === "vanished") visible = false;
      if (scenario === "occupied")
        a.world.entities = [
          { name: "Traveller", kind: "player", at: action.args.at },
        ];
      if (scenario === "disabled") s.skills.enable("moveTo", false);
      if (scenario === "revoked") throw Error("Session expired");
    };
    vi.spyOn(a as MinecraftAdapter, "act").mockImplementation(
      async (action, signal, shelter, before, approached, pickup) => {
        await act(action, signal, shelter, before);
        if (action.id === "collectBlock") {
          writes++;
          expect(approached).toBe(true);
          expect(pickup).toBeTypeOf("function");
          delete a.world.inventory.sweet_berries;
          harvesting = true;
          await pickup!(() => (visible ? p(5.16, 0.73) : undefined));
          if (!a.world.inventory.sweet_berries) throw Error("No pickup");
        } else if (harvesting && action.id === "moveTo") {
          steps.push(a.world.at);
          if (
            scenario === "collected" ||
            (steps.length === 2 && scenario === "arrived")
          ) {
            visible = false;
            a.world.inventory.sweet_berries = 2;
          }
        }
      },
    );
    try {
      s.start();
      await vi.waitFor(
        () =>
          expect(db.goals()[0]?.state).toBe(success ? "succeeded" : "paused"),
        { timeout: 3500 },
      );
      expect(writes).toBe(1);
      expect(steps).toEqual(
        scenario === "arrived" ? [p(3, 1), p(4, 1)] : [p(3, 1)],
      );
      expect(db.ledger.pending()).toHaveLength(success ? 0 : 1);
      expect(db.goals()[0].maintenance?.forage?.picked).toBe(
        success ? 2 : undefined,
      );
    } finally {
      await f.close();
    }
  },
);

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
test.each([
  "accounted",
  "without self-care",
  "still ripe",
  "wrong quantity",
  "inventory changed",
  "missing proof",
  "different dimension",
])(
  "only fully accounted ground drops settle a failed harvest: %s",
  async (mode) => {
    const f = fixture({ SELF_CARE: String(mode !== "without self-care") });
    const { a, s, db } = f;
    const known = mode === "accounted" || mode === "without self-care";
    const act = a.act.bind(a);
    const at = p(1);
    try {
      db.ledger.activate("harvest", policy);
      a.set(at, bush);
      vi.spyOn(a, "act").mockImplementation(async (...args) => {
        await act(...args);
        if (args[0].id !== "collectBlock") return;
        if (mode !== "inventory changed")
          delete a.world.inventory.sweet_berries;
        if (mode === "still ripe")
          vi.spyOn(a, "ripeBerry").mockReturnValue(true);
        if (mode === "different dimension") a.world.dimension = "the_nether";
        if (mode === "missing proof") throw Error("Berry pickup not verified");
        throw new UncollectedBerries(mode === "wrong quantity" ? 4 : 2);
      });
      s.start();
      await vi.waitFor(
        () => expect(db.goals()[0]?.state).toBe(known ? "failed" : "paused"),
        { timeout: 4000 },
      );
      const [g] = db.goals();
      expect(g.maintenance?.stage).toBe(known ? "uncollected" : "attempted");
      expect(db.ledger.usage("berries")).toMatchObject({
        total: 1,
        daily: 1,
        held: known ? 0 : 1,
      });
      expect(db.ledger.pending()).toHaveLength(known ? 0 : 1);
      expect(s.patrol.view().used.food).toBe(1);
      expect(
        db.db
          .prepare(
            "SELECT json_extract(detail,'$.onGround') AS n FROM events WHERE kind='patrol.uncollected'",
          )
          .all(),
      ).toEqual(known ? [{ n: 2 }] : []);
      expect(
        provenBushes([g], g.maintenance?.forage?.scope ?? "", Date.now()).size,
      ).toBe(0);
      if (known) expect(() => s.control(g.id, "resume")).toThrow();
    } finally {
      await f.close();
    }
  },
);
test.each(["meal", "emergency"])(
  "patrol pickup after an issued harvest handles %s without a second write",
  async (cause) => {
    const f = fixture({ SELF_CARE: "false" });
    const { a, s, db } = f;
    const act = a.act.bind(a);
    const events: string[] = [];
    try {
      a.set(p(1), bush);
      vi.spyOn(a, "act").mockImplementation(async (...args) => {
        if (args[0].id === "eatFood") events.push("eat");
        await act(...args);
        if (args[0].id !== "collectBlock") return;
        events.push("harvest");
        delete a.world.inventory.sweet_berries;
        a.world.food = 15;
        if (cause === "emergency") s.emergency();
        else
          await s.submit("进食", {
            actor: "autonomy",
            priority: 100,
            intent: { kind: "single", skill: "eatFood", args: {} },
          });
        args[1].throwIfAborted();
        a.world.inventory.sweet_berries = 2;
        events.push("pickup");
      });
      s.start();
      const stop = cause === "emergency";
      await vi.waitFor(
        () =>
          expect(
            db
              .goals()
              .filter((g) => g.state === (stop ? "paused" : "succeeded")),
          ).toHaveLength(stop ? 1 : 2),
        { timeout: 3500 },
      );
      expect(events).toEqual(stop ? ["harvest"] : ["harvest", "pickup", "eat"]);
      expect(db.ledger.pending()).toHaveLength(stop ? 1 : 0);
      expect(s.patrol.view().used.food).toBe(1);
    } finally {
      await f.close();
    }
  },
);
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
        day: beijingDay(Date.now()),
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
