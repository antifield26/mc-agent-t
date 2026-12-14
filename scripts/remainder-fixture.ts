import assert from "node:assert/strict";
import type { Bot } from "mineflayer";
import type { MineflayerAdapter } from "../packages/engine/embodiment/mineflayer.ts";

// Loopback fixture only. After placing the table, park the unused input
// on the server cursor while the client still predicts a complete batch.
export function parkRemainder(adapter: MineflayerAdapter) {
  const bot = (
    adapter as unknown as {
      bot: Bot & {
        _syncWindow: (bag: Bot["inventory"]) => Promise<void>;
      };
    }
  ).bot;
  const bag = bot.inventory;
  const original = bot.putAway;
  let parked = false,
    lost = false;
  adapter.events.once("disconnect", () => {
    lost = true;
  });
  bot.putAway = async (slot: number) => {
    await original.call(bot, slot);
    if (parked || slot !== 0 || bot.currentWindow) return;
    const logs = bag.items().filter((i) => i.name === "oak_log");
    if (logs.length !== 1 || logs[0].count !== 6) return;
    await bot._syncWindow(bag);
    const input = bag.items().find((i) => i.name === "oak_log");
    assert(input && input.count === 6);
    assert.equal(bag.selectedItem, null);
    assert.equal(bag.items().find((i) => i.name === "oak_planks")?.count, 4);
    assert(!bag.items().some((i) => i.name === "crafting_table"));
    await bot.clickWindow(input.slot, 0, 0);
    await bot._syncWindow(bag);
    const held = bot.inventory.selectedItem;
    assert.equal(held?.name, "oak_log");
    assert.equal(held?.count, 6);
    bag.selectedItem = null;
    bag.updateSlot(input.slot, input);
    console.log("Fixture parked 6 remaining logs on server cursor");
    parked = true;
    bot.putAway = original;
  };
  return () => {
    assert(parked && !lost);
    assert.equal(bag.selectedItem, null);
    assert.equal(adapter.snapshot().inventory.oak_log, 5);
    assert.equal(adapter.snapshot().inventory.oak_planks, 3);
  };
}
