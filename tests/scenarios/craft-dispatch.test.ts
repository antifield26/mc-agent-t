import { expect, test, vi } from "vitest";
import { Vec3 } from "vec3";
import { config } from "../../packages/engine/config.ts";
import { MineflayerAdapter } from "../../packages/engine/embodiment/mineflayer.ts";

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
        : change === "moved" || change === "replaced table"
          ? "table changed"
          : "专用或改名原木",
    );
    expect(check).toHaveBeenCalledOnce();
    expect(ticket).not.toHaveBeenCalled();
    expect(bot.craft).not.toHaveBeenCalled();
  },
);
