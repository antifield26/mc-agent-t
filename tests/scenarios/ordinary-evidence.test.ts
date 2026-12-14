import { test, expect } from "vitest";
import { MockAdapter } from "../../packages/engine/embodiment/mock.ts";
import {
  baseline,
  observedEffect,
} from "../../packages/engine/runtime/action-recovery.ts";
import { Registry } from "../../packages/engine/runtime/skills.ts";
import { Store } from "../../packages/engine/memory/store.ts";

const at = { x: 1, y: 64, z: 1 };
const place = {
  id: "placeBlock",
  args: { at, item: "crafting_table" },
} as const;
const craft = { id: "craftItem", args: { item: "oak_planks" } } as const;
const zone = {
  dimension: "overworld",
  min: { x: -3, y: 64, z: -3 },
  max: { x: 3, y: 69, z: 3 },
};

test.each([place, craft])(
  "an ordinary $id waits for the debit after the world or product update",
  async (action) => {
    const store = new Store(":memory:");
    const adapter = new MockAdapter();
    adapter.start();
    const key = action.id === "placeBlock" ? "crafting_table" : "oak_log";
    adapter.world.inventory[key] = 1;
    const act = adapter.act.bind(adapter);
    const registry = new Registry(adapter, store, zone);
    let calls = 0,
      updated = false;
    let timer: NodeJS.Timeout | undefined;
    adapter.act = async (...args) => {
      calls++;
      await act(...args);
      adapter.world.inventory[key] = 1;
      timer = setTimeout(() => {
        adapter.world.inventory[key] = 0;
        updated = true;
      }, 35);
    };
    try {
      await registry.run(action, AbortSignal.timeout(4000), true, "ordinary");
      expect(updated).toBe(true);
      expect(calls).toBe(1);
      expect(store.ledger.pending()).toEqual([]);
    } finally {
      clearTimeout(timer);
      store.close();
    }
  },
);

test("a table without a matching debit remains pending until there is evidence", async () => {
  const store = new Store(":memory:");
  const adapter = new MockAdapter();
  adapter.start();
  adapter.world.inventory.crafting_table = 1;
  const act = adapter.act.bind(adapter);
  const registry = new Registry(adapter, store, zone);
  adapter.act = async (...args) => {
    await act(...args);
    adapter.world.inventory.crafting_table = 1;
  };
  try {
    await expect(
      registry.run(place, AbortSignal.timeout(5000), true, "ordinary"),
    ).rejects.toThrow("动作后的现场与物资变化不一致");
    expect(store.ledger.pending()).toHaveLength(1);
    expect(registry.reviewInterrupted("ordinary")).toContain("待核对");
    adapter.world.inventory.crafting_table = 0;
    expect(registry.reviewInterrupted("ordinary")).toBeUndefined();
    expect(store.ledger.pending()).toEqual([]);
  } finally {
    store.close();
  }
});

test("a gathered berry bush remains visible and cannot be harvested twice", async () => {
  const adapter = new MockAdapter();
  adapter.start();
  adapter.set(at, "sweet_berry_bush");
  const action = {
    id: "collectBlock",
    args: { at, block: "sweet_berry_bush" },
  } as const;
  const evidence = baseline(adapter, action, adapter.snapshot());
  expect(adapter.ripeBerry(at)).toBe(true);
  await adapter.act(action, AbortSignal.timeout(1000));
  expect(adapter.blockAt(at)).toBe("sweet_berry_bush");
  expect(adapter.ripeBerry(at)).toBe(false);
  expect(observedEffect(adapter, evidence)).toBe(true);
  await expect(adapter.act(action, AbortSignal.timeout(1000))).rejects.toThrow(
    "not ripe",
  );
  expect(adapter.world.inventory.sweet_berries).toBe(1);
  adapter.set(at, "air");
  expect(observedEffect(adapter, evidence)).toBe(false);
  adapter.set(at, "sweet_berry_bush");
  expect(adapter.ripeBerry(at)).toBe(true);
  expect(observedEffect(adapter, evidence)).toBe(false);
});
