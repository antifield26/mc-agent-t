import { isDeepStrictEqual } from "node:util";
import type { Bot } from "mineflayer";
import { recipes } from "../cognition/recipes.ts";

type Bag = Bot["inventory"];
type Client = Pick<Bot, "clickWindow" | "inventory" | "currentWindow"> & {
  // Mineflayer 4.39 also uses this server round trip before closing a
  // workbench. It is not in its public typings. Never guess without it.
  _syncWindow?: (bag: Bag) => Promise<void>;
};

function counts(bag: Bag) {
  const items = new Map<string, number>();
  for (const { name, count } of bag.items())
    items.set(name, (items.get(name) ?? 0) + count);
  return items;
}

// Finish the same authorized inventory recipe if its final put-away was
// lost. A reconnect with a stack on the cursor can drop it on the ground.
export function trackCraftResult(bot: Client, item: string) {
  const bag = bot.inventory;
  const recipe = recipes[item];
  if (bot.currentWindow || bag.selectedItem)
    throw Error("Inventory busy before crafting");
  if (!recipe || recipe.table || !bot._syncWindow) return;
  const sync = bot._syncWindow.bind(bot);
  const prior = counts(bag);
  for (const [input, needed] of Object.entries(recipe.needs)) {
    const left = (prior.get(input) ?? 0) - needed;
    if (left < 0) return;
    if (left) prior.set(input, left);
    else prior.delete(input);
  }
  const valid = (signal: AbortSignal, live: () => boolean) => {
    signal.throwIfAborted();
    return live() && !bot.currentWindow && bot.inventory === bag;
  };
  return async (signal: AbortSignal, live: () => boolean) => {
    if (!valid(signal, live)) return;
    await sync(bag);
    if (!valid(signal, live)) return;
    const held = bag.selectedItem as
      | (NonNullable<Bag["selectedItem"]> & {
          components?: unknown[];
          removedComponents?: unknown[];
        })
      | null;
    if (
      !held ||
      held.name !== item ||
      held.count !== recipe.makes ||
      held.components?.length !== 0 ||
      held.removedComponents?.length !== 0 ||
      bag.slots.slice(0, 5).some(Boolean) ||
      !isDeepStrictEqual(counts(bag), prior)
    )
      return;
    // Only a free main storage slot. No merging, dropping, workbench
    // clicks, additional crafting or pickup of nearby items.
    const slot = bag.slots.findIndex(
      (stack, i) =>
        i >= bag.inventoryStart && i < bag.hotbarStart && stack === null,
    );
    if (slot < 0) return;
    await bot.clickWindow(slot, 0, 0);
    if (!valid(signal, live))
      throw Error("Session ended while storing craft result");
    await sync(bag);
    prior.set(item, (prior.get(item) ?? 0) + recipe.makes);
    if (
      !valid(signal, live) ||
      bag.selectedItem ||
      !isDeepStrictEqual(counts(bag), prior)
    )
      throw Error("Server did not confirm the craft result");
  };
}
