import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Bot } from "mineflayer";
import { MineflayerAdapter } from "../packages/engine/embodiment/mineflayer.ts";

// Isolated process only. Take a real recipe result after door crafting,
// then lose the local cursor update before the final put-away click.
const act = MineflayerAdapter.prototype.act;
let armed = true;
MineflayerAdapter.prototype.act = async function (...args) {
  const [a] = args;
  if (
    !armed ||
    a.id !== "craftItem" ||
    a.args.item !== "oak_planks" ||
    !this.snapshot().inventory.oak_door
  )
    return act.apply(this, args);
  armed = false;
  const bot = (this as unknown as { bot: Bot }).bot;
  const putAway = bot.putAway;
  let parked = false;
  bot.putAway = async (slot) => {
    if (parked || slot !== 0 || bot.currentWindow)
      return putAway.call(bot, slot);
    assert.equal(bot.inventory.slots[slot]?.name, "oak_planks");
    await bot.clickWindow(slot, 0, 0);
    await bot.waitForTicks(2);
    assert.equal(bot.inventory.selectedItem?.name, "oak_planks");
    assert.equal(bot.inventory.selectedItem?.count, 4);
    bot.inventory.selectedItem = null;
    parked = true;
    writeFileSync(
      join(dirname(process.env.DB_PATH!), "cursor-parked"),
      "oak_planks 4",
      { flag: "wx" },
    );
  };
  try {
    await act.apply(this, args);
    assert(parked);
    assert.equal(bot.inventory.selectedItem, null);
  } finally {
    bot.putAway = putAway;
  }
};
