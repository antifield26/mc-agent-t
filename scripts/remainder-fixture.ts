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
  const original = bot.craft;
  let stage = "waiting for the second plank batch";
  let parked = false,
    lost = false;
  adapter.events.once("disconnect", () => {
    lost = true;
  });
  // Wait for the recipe to finish updating its output and crafting grid.
  // A hook inside putAway can race the client's remaining recipe clicks.
  bot.craft = async (recipe, count, table) => {
    const target =
      !table &&
      recipe.result.id === bot.registry.itemsByName.oak_planks.id &&
      bag.items().some((i) => i.name === "oak_log" && i.count === 7);
    if (!target) return original.call(bot, recipe, count, table);
    bot.craft = original;
    stage = "crafting after table placement";
    await original.call(bot, recipe, count, table);
    stage = "checking the authoritative six-log remainder";
    await bot.waitForTicks(5);
    await bot._syncWindow(bag);
    assert.equal(bot.currentWindow, null);
    const logs = bag.items().filter((i) => i.name === "oak_log");
    assert.equal(logs.length, 1);
    const [input] = logs;
    assert.equal(input.count, 6);
    assert.equal(bag.selectedItem, null);
    assert(!bag.slots.slice(0, 5).some(Boolean));
    assert.equal(bag.items().find((i) => i.name === "oak_planks")?.count, 4);
    assert(!bag.items().some((i) => i.name === "crafting_table"));
    stage = "confirming the stack on the server cursor";
    await bot.clickWindow(input.slot, 0, 0);
    await bot._syncWindow(bag);
    const held = bot.inventory.selectedItem;
    assert.equal(held?.name, "oak_log");
    assert.equal(held?.count, 6);
    bag.selectedItem = null;
    bag.updateSlot(input.slot, input);
    console.log("Fixture parked 6 remaining logs on server cursor");
    parked = true;
    stage = "recovering the held stack";
  };
  return () => {
    assert(parked, "Remainder injection failed while " + stage);
    assert(!lost, "Connection lost while " + stage);
    assert.equal(bag.selectedItem, null);
    assert.equal(adapter.snapshot().inventory.oak_log, 5);
    assert.equal(adapter.snapshot().inventory.oak_planks, 3);
  };
}
