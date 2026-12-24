import { expect, test, vi } from "vitest";
import { Vec3 } from "vec3";
import { config } from "../../packages/engine/config.ts";
import { type Goal } from "../../packages/engine/contracts.ts";
import { MockAdapter } from "../../packages/engine/embodiment/mock.ts";
import { next, nearStation } from "../../packages/engine/cognition/planner.ts";
import { MineflayerAdapter } from "../../packages/engine/embodiment/mineflayer.ts";

test.each([
  [5.5, 69, -1, true],
  [5.5001, 69, -1, false],
  [5.85, 69, -0.8, false],
  [5.5, 69.1, -1, false],
  [-3.1, 69, -1, false],
  [-2.5, 69, -0.5, true],
] as const)("station reach from (%f, %f, %f)", (x, y, z, expected) => {
  const adapter = new MineflayerAdapter(config({}));
  const position = new Vec3(x, y, z);
  const table = new Vec3(1, 69, -1);
  Object.assign(adapter, { bot: { entity: { position } }, live: true });
  expect(nearStation(adapter, position.floored(), table)).toBe(expected);
  Object.assign(adapter, { live: false });
  expect(nearStation(adapter, position.floored(), table)).toBe(false);
});

test.each(["utility", "order", "smelt"] as const)(
  "%s planning approaches only the original station outside precise reach",
  (kind) => {
    const adapter = new MockAdapter();
    adapter.start();
    const at = { x: -4, y: 64, z: 0 };
    adapter.set(at, kind === "smelt" ? "furnace" : "crafting_table");
    adapter.world.inventory = { oak_planks: 3, stick: 2, raw_iron: 1, coal: 1 };
    const goal: Goal = {
      id: "edge",
      actor: "operator",
      text: "",
      reason: "",
      priority: 50,
      confirmed: true,
      state: "running",
      created: 1,
      updated: 1,
      steps: 0,
      elapsed: 0,
      intent: {
        kind: "obtain",
        item: kind === "smelt" ? "iron_ingot" : "wooden_pickaxe",
        count: 1,
      },
    };
    const work =
      kind === "order"
        ? { craft: true, table: at, requireStation: true }
        : undefined;
    const zone = { dimension: "overworld", min: at, max: adapter.world.at };
    const plan = () =>
      next(goal, adapter.snapshot(), adapter, zone, undefined, [], work);
    const check = vi
      .spyOn(adapter, "stationInReach")
      .mockReturnValueOnce(false);
    expect(plan()).toEqual({ action: { id: "moveTo", args: { at } } });
    expect(check).toHaveBeenCalledWith(at);
    adapter.world.at = { ...at, x: -3 };
    expect(plan()).toMatchObject({
      action: { id: kind === "smelt" ? "smeltIron" : "craftItem" },
    });
  },
);

test.each(["moved", "new session", "replaced", "different station"] as const)(
  "furnace rechecks %s before dispatch",
  async (change) => {
    const adapter = new MineflayerAdapter(config({}));
    const at = new Vec3(1, 64, 0);
    const block = { name: "furnace", position: at };
    const bot = {
      entity: { position: new Vec3(0.5, 64, 0.5) },
      inventory: { items: () => [] },
      blockAt: () => block,
      openFurnace: vi.fn(),
    };
    Object.assign(adapter, { bot, live: true });
    const find = vi.spyOn(adapter, "find").mockReturnValue(at);
    const ticket = vi.fn();
    const check = vi.fn(async () => {
      if (change === "moved") bot.entity.position = new Vec3(5.51, 64, 0);
      if (change === "new session") Object.assign(adapter, { bot: { ...bot } });
      if (change === "replaced") block.name = "chest";
      if (change === "different station")
        find.mockReturnValue(new Vec3(-1, 64, 0));
      return ticket;
    });
    await expect(
      adapter.act(
        { id: "smeltIron", args: {} },
        new AbortController().signal,
        false,
        check,
      ),
    ).rejects.toThrow(
      change === "moved"
        ? "out of reach"
        : change === "new session"
          ? "session changed"
          : "Furnace changed",
    );
    expect(check).toHaveBeenCalledOnce();
    expect(ticket).not.toHaveBeenCalled();
    expect(bot.openFurnace).not.toHaveBeenCalled();
  },
);

test.each([
  "marked",
  "missing metadata",
  "replaced table",
  "moved",
  "new session",
] as const)(
  "crafting rechecks %s after waiting for a permit, before opening a ticket",
  async (change) => {
    const adapter = new MineflayerAdapter(config({}));
    const log = {
      name: "oak_log",
      count: 1,
      components: [] as number[],
      removedComponents: [],
    };
    const items = [log];
    const table = new Vec3(1, 64, 0);
    const block = { name: "crafting_table", position: table };
    const bot = {
      entity: { position: new Vec3(0.5, 64, 0.5) },
      inventory: { items: () => items, selectedItem: null },
      registry: {
        itemsByName: { oak_planks: { id: 2 } },
        items: { 1: { name: "oak_log" } },
      },
      blockAt: () => block,
      recipesFor: () => [
        { result: { count: 4 }, delta: [{ id: 1, count: -1 }] },
      ],
      craft: vi.fn(),
    };
    Object.assign(adapter, { bot, live: true });
    const ticket = vi.fn();
    const check = vi.fn(async () => {
      if (change === "marked") items.push({ ...log, components: [1] });
      if (change === "missing metadata")
        Reflect.deleteProperty(log, "components");
      if (change === "replaced table") block.name = "chest";
      if (change === "moved") bot.entity.position = new Vec3(12, 64, 1);
      if (change === "new session") Object.assign(adapter, { bot: { ...bot } });
      return ticket;
    });
    await expect(
      adapter.act(
        { id: "craftItem", args: { item: "oak_planks", table } },
        new AbortController().signal,
        false,
        check,
      ),
    ).rejects.toThrow(
      change === "new session"
        ? "session changed"
        : change === "moved"
          ? "table out of reach"
          : change === "replaced table"
            ? "table changed"
            : "专用或改名原木",
    );
    expect(check).toHaveBeenCalledOnce();
    expect(ticket).not.toHaveBeenCalled();
    expect(bot.craft).not.toHaveBeenCalled();
  },
);
