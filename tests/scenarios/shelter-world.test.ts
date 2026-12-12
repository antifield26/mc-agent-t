import { expect, test } from "vitest";
import {
  nextShelterAction,
  observeShelterMaterials,
  observeShelterSites,
  shelterComplete,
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
