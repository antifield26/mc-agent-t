import { expect, test, vi } from "vitest";
import { Vec3 } from "vec3";
import { pickupSides } from "../../packages/engine/embodiment/block-actions.ts";
import {
  entrance,
  nextShelterAction,
  observeShelterMaterials,
  observeShelterSites,
  shelterComplete,
  shelterSurvey,
  surveyCounts,
  type ShelterPolicy,
  type ShelterProgress,
} from "../../packages/engine/cognition/shelter.ts";
import { same, type Pos, type Zone } from "../../packages/engine/contracts.ts";
import { MockAdapter } from "../../packages/engine/embodiment/mock.ts";
import { Store } from "../../packages/engine/memory/store.ts";
import { Registry } from "../../packages/engine/runtime/skills.ts";

const buildZone: Zone = {
  dimension: "overworld",
  min: { x: 0, y: 64, z: 0 },
  max: { x: 4, y: 66, z: 4 },
};
const supplyZone: Zone = {
  dimension: "overworld",
  min: { x: 0, y: 64, z: 9 },
  max: { x: 4, y: 66, z: 12 },
};
const policy: ShelterPolicy = {
  buildZone,
  supplyZone,
  clearingLimit: 1,
  clearingBlocks: ["dirt"],
};
const raisedDirt: Pos = { x: 2, y: 64, z: 2 };

test("long pilot approaches use the surveyed entrance and recheck the site before placement", () => {
  const limits: number[] = [];
  class RoutedAdapter extends MockAdapter {
    observedPath(
      _at: Pos,
      collect: boolean,
      exact?: boolean,
      timeoutMs?: number,
    ) {
      expect(collect).toBe(false);
      expect(exact).toBe(true);
      limits.push(timeoutMs!);
      return "[]";
    }
  }
  const adapter = new RoutedAdapter();
  adapter.start();
  adapter.world.inventory = { oak_planks: 64, torch: 1, oak_door: 1 };
  adapter.world.at = { x: -35, y: 64, z: 1 };
  const distant = {
    ...policy,
    buildZone: {
      ...buildZone,
      min: { x: -40, y: 64, z: -1 },
      max: { x: 5, y: 66, z: 5 },
      circle: { x: 0, z: 0, radius: 96 },
    },
  };
  const observed = observeShelterSites(adapter, adapter.snapshot(), {
    ...policy,
    buildZone: { ...buildZone, circle: distant.buildZone.circle },
  });
  expect(limits).toEqual([220]);
  const local = adapter.snapshot();
  local.at = { x: -6, y: 64, z: 1 };
  expect(observeShelterSites(adapter, local, policy)).toHaveLength(1);
  expect(limits).toEqual([220, 165]);
  const plan = { site: observed[0], material: "oak_planks" as const };
  const next = () =>
    nextShelterAction(plan, adapter, adapter.snapshot(), distant, {
      cleared: [],
      built: [],
    });
  const at = entrance(plan.site);
  expect(next()).toEqual({
    action: { id: "moveTo", args: { at, exact: true } },
  });
  adapter.world.at = at;
  expect(next()).toMatchObject({
    action: { id: "placeBlock", args: { item: "torch" } },
  });
  adapter.set(raisedDirt, "chest");
  expect(next).toThrow("施工格出现未授权的变化");
});

test("shelter observation favors clear ground and excludes unapproved obstructions", () => {
  const adapter = new MockAdapter();
  adapter.start();
  adapter.set(raisedDirt, "dirt");
  const narrow = observeShelterSites(adapter, adapter.snapshot(), policy);
  expect(narrow).toHaveLength(1);
  expect(narrow[0].clearing).toEqual([{ at: raisedDirt, block: "dirt" }]);
  const wide = {
    ...policy,
    buildZone: { ...buildZone, max: { ...buildZone.max, x: 10 } },
  };
  expect(
    observeShelterSites(adapter, adapter.snapshot(), wide)[0].clearing,
  ).toEqual([]);
  adapter.set({ ...raisedDirt, y: 65 }, "oak_planks");
  expect(observeShelterSites(adapter, adapter.snapshot(), policy)).toEqual([]);
});

test("a guarded pickup under leaves does not settle for the side too far from a corner drop", () => {
  const current = new Vec3(1.66, 64, 0.46),
    drop = new Vec3(0.14, 64, 0.09);
  const here = current.floored(),
    near = new Vec3(-1, 64, 0),
    other = new Vec3(0, 64, -1);
  const sides = [here, near, other, new Vec3(0, 64, 1)];
  expect(pickupSides(sides, current, drop)).toEqual([near, other]);
  expect(pickupSides([here], current, drop)).toEqual([here]);
  expect(pickupSides([], current, drop)).toEqual([]);
  expect(pickupSides(sides, current, new Vec3(0.7, 64, 0.4))).toContain(here);
});

test("distant supplies share the original pathfinding budget and unproven paths stay excluded", () => {
  const limits: number[] = [];
  let elapsed = 0;
  class RoutedAdapter extends MockAdapter {
    observedPath(
      _at: Pos,
      collect: boolean,
      exact?: boolean,
      timeoutMs?: number,
    ) {
      expect(collect).toBe(true);
      expect(exact).toBe(false);
      limits.push(timeoutMs!);
      elapsed += timeoutMs!;
      return undefined;
    }
  }
  const a = new RoutedAdapter();
  a.start();
  const w = a.snapshot();
  const timer = vi.spyOn(performance, "now").mockImplementation(() => elapsed);
  try {
    const { sources } = observeShelterMaterials(a, w, policy, [], ["stone"]);
    expect(limits).toEqual([165, 110]);
    expect(sources.stone).toBeNull();
    limits.length = 0;
    observeShelterMaterials(a, w, policy, [], ["oak_log"]);
    expect(limits).toEqual([55, 55, 55, 55, 55]);
  } finally {
    timer.mockRestore();
  }
});

test("shelter observation and execution skip inaccessible and excluded supply", () => {
  const unreachable = { x: 0, y: 64, z: 9 };
  const excluded = { x: 1, y: 64, z: 9 };
  class RoutedAdapter extends MockAdapter {
    observedPath(at: Pos, collect: boolean) {
      if (collect && same(at, unreachable)) return undefined;
      return "[]";
    }
  }
  const adapter = new RoutedAdapter();
  adapter.start();
  adapter.world.inventory = { torch: 1, oak_door: 1 };
  const w = adapter.snapshot();
  const plan = {
    site: observeShelterSites(adapter, w, policy)[0],
    material: "oak_planks" as const,
  };
  const observation = observeShelterMaterials(adapter, w, policy, [excluded]);
  expect(observation.sources.oak_log).not.toBeNull();
  expect(observation.sources.oak_log).not.toEqual(unreachable);
  expect(observation.sources.oak_log).not.toEqual(excluded);
  expect(
    nextShelterAction(plan, adapter, w, policy, {
      cleared: [],
      built: [],
      skippedSupply: [excluded],
    }),
  ).toEqual({
    action: {
      id: "collectBlock",
      args: { block: "oak_log", at: observation.sources.oak_log },
    },
  });
});

test("the scoped registry and final room checks require observed clearing, door and light", async () => {
  const adapter = new MockAdapter();
  adapter.start();
  adapter.set(raisedDirt, "dirt");
  adapter.world.inventory = { oak_planks: 64, oak_door: 1, torch: 1 };
  const plan = {
    site: observeShelterSites(adapter, adapter.snapshot(), policy)[0],
    material: "oak_planks" as const,
  };
  const store = new Store(":memory:");
  const registry = new Registry(adapter, store, {
    ...buildZone,
    max: supplyZone.max,
  });
  const cleared: Pos[] = [];
  const built: ShelterProgress["built"][number][] = [];
  const progress = { cleared, built };
  const authority = { ...policy, clearingRemaining: 1 };
  const signal = AbortSignal.timeout(5000);
  try {
    const clear = {
      id: "clearShelterBlock" as const,
      args: { at: raisedDirt, block: "dirt" as const },
    };
    await expect(registry.run(clear, signal, true)).rejects.toThrow("Clearing");
    expect(adapter.blockAt(raisedDirt)).toBe("dirt");
    await expect(
      registry.run(clear, signal, true, "test", {
        ...authority,
        clearingRemaining: 0,
      }),
    ).rejects.toThrow("Clearing");
    for (let i = 0; i < 100; i++) {
      const next = nextShelterAction(
        plan,
        adapter,
        adapter.snapshot(),
        policy,
        progress,
      );
      if ("done" in next) break;
      const a = next.action;
      await registry.run(a, signal, true, "test", {
        ...authority,
        clearingRemaining: policy.clearingLimit - cleared.length,
      });
      if (a.id === "clearShelterBlock") cleared.push(a.args.at);
      if (a.id === "placeBlock") built.push(a.args);
    }
    expect(cleared).toEqual([raisedDirt]);
    expect(
      shelterComplete(plan, adapter, adapter.snapshot(), policy, progress),
    ).toBe(true);
    const door = built.find((cell) => cell.item === "oak_door");
    expect(door).toBeDefined();
    adapter.set({ ...door!.at, y: door!.at.y + 1 }, "air");
    expect(
      shelterComplete(plan, adapter, adapter.snapshot(), policy, progress),
    ).toBe(false);
  } finally {
    store.close();
  }
});

test.each([
  "confirmed",
  "still unknown",
  "budget exhausted",
  "quick rejection",
  "resource gone",
  "new claim",
] as const)(
  "an isolated distant source may only use the remainder of its search budget: %s",
  (outcome) => {
    const at = { x: 1, y: 64, z: 12 };
    const limits: number[] = [];
    let elapsed = 0;
    class OnlySource extends MockAdapter {
      siteConflict() {
        return outcome === "new claim" && limits.length > 0
          ? "occupied"
          : undefined;
      }
      observedPath(
        _at: Pos,
        collect: boolean,
        exact?: boolean,
        timeoutMs?: number,
      ) {
        expect(collect).toBe(true);
        expect(exact).toBe(false);
        limits.push(timeoutMs!);
        if (limits.length === 1) {
          elapsed +=
            outcome === "quick rejection"
              ? 7
              : outcome === "budget exhausted"
                ? 290
                : 170;
          if (outcome === "resource gone") this.set(at, "air");
          return undefined;
        }
        return outcome === "still unknown" ? undefined : "[]";
      }
    }
    const a = new OnlySource();
    a.start();
    a.set(at, "oak_log");
    const single = {
      ...policy,
      supplyZone: { dimension: "overworld", min: at, max: at },
    };
    const timer = vi
      .spyOn(performance, "now")
      .mockImplementation(() => elapsed);
    try {
      const { sources } = observeShelterMaterials(
        a,
        a.snapshot(),
        single,
        [],
        ["oak_log"],
      );
      expect(limits).toEqual(
        ["confirmed", "still unknown"].includes(outcome) ? [165, 105] : [165],
      );
      expect(sources.oak_log).toEqual(outcome === "confirmed" ? at : null);
    } finally {
      timer.mockRestore();
    }
  },
);

test.each([
  { event: "cold", spent: 220, count: 2, accepted: 1 },
  { event: "fast rejection", spent: 9, count: 1, accepted: 0 },
  { event: "timeout again", spent: 228, count: 2, accepted: 0 },
  { event: "budget depleted", spent: 1320, count: 1, accepted: 0 },
  { event: "new fence", spent: 230, count: 1, accepted: 0 },
  { event: "new chest", spent: 232, count: 1, accepted: 0 },
  { event: "changed clearing", spent: 234, count: 1, accepted: 0 },
  { event: "protected", spent: 236, count: 1, accepted: 0 },
  { event: "last 5ms", spent: 1315, count: 2, accepted: 1 },
])(
  "a single distant entrance after $event",
  ({ event, spent, count, accepted }) => {
    const adapter = new MockAdapter();
    adapter.start();
    adapter.world.at = { x: -35, y: 64, z: 1 };
    const at = { x: -1, y: 64, z: 2 };
    for (const facing of ["east", "north", "south"] as const) {
      adapter.set(entrance({ anchor: buildZone.min, facing }), "oak_fence");
    }
    let elapsed = 0,
      protectedNow = false;
    const probe = vi.fn(
      (p: Pos, collect: boolean, exact?: boolean, ms?: number) => {
        expect(p).toEqual(at);
        expect(collect).toBe(false);
        expect(exact).toBe(true);
        expect(ms).toBe(Math.min(220, 1320 - elapsed));
        elapsed += elapsed ? ms! : spent;
        return elapsed > spent && event !== "timeout again" ? "[]" : undefined;
      },
    );
    Object.assign(adapter, {
      observedPath: probe,
      siteConflict: () => (protectedNow ? "nearby" : undefined),
    });
    const stats = surveyCounts();
    const search = shelterSurvey(
      adapter,
      adapter.snapshot(),
      {
        ...policy,
        buildZone: { ...buildZone, circle: { x: 0, z: 0, radius: 96 } },
      },
      stats,
    );
    const timer = vi
      .spyOn(performance, "now")
      .mockImplementation(() => elapsed);
    try {
      for (;;) {
        const item = search.next();
        if (item.done) {
          expect(item.value).toHaveLength(accepted);
          break;
        }
        if (!probe.mock.calls.length) continue;
        if (event === "new fence") adapter.set(at, "oak_fence");
        if (event === "new chest") adapter.set(raisedDirt, "chest");
        if (event === "changed clearing") adapter.set(raisedDirt, "dirt");
        if (event === "protected") protectedNow = true;
      }
    } finally {
      timer.mockRestore();
    }
    expect(probe).toHaveBeenCalledTimes(count);
    expect(stats).toMatchObject({ probes: count, accepted, entrances: 1 });
    expect(elapsed).toBeLessThanOrEqual(1320);
  },
);
