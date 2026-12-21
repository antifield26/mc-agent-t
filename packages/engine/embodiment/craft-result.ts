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

type Stack = NonNullable<Bag["selectedItem"]> & {
  components?: unknown[];
  removedComponents?: unknown[];
};

function plain(stack: Stack) {
  return (
    stack.components?.length === 0 && stack.removedComponents?.length === 0
  );
}

// Complete an inventory recipe without a second craft. The server can
// keep either the product or unused input on the cursor when the client
// already predicts the final inventory. Disconnecting can drop that stack.
export function trackCraftResult(bot: Client, item: string, atTable = false) {
  const bag = bot.inventory;
  const recipe = recipes[item];
  if (bot.currentWindow || bag.selectedItem)
    throw Error("Inventory busy before crafting");
  if (!recipe || !bot._syncWindow) return;
  const sync = bot._syncWindow.bind(bot);
  if (atTable) {
    // The workbench and the player's inventory are two separate windows.
    // Late workbench packets can overwrite the predicted inventory after
    // closing. Read the player window back before reporting the product.
    // Never move a stack or retry a recipe in this branch.
    return async (signal: AbortSignal, live: () => boolean) => {
      const check = () => {
        signal.throwIfAborted();
        if (
          !live() ||
          bot.currentWindow ||
          bot.inventory !== bag ||
          bag.selectedItem
        )
          throw Error(
            "Unable to confirm inventory after using the crafting table",
          );
      };
      check();
      await sync(bag);
      check();
    };
  }
  if (recipe.table) return;
  const expected = counts(bag);
  const allowed = new Map([[item, recipe.makes]]);
  for (const [input, needed] of Object.entries(recipe.needs)) {
    const left = (expected.get(input) ?? 0) - needed;
    if (left < 0) return;
    if (left) {
      expected.set(input, left);
      // With multiple source stacks the recipe need not have used the
      // stack that would explain this particular remainder.
      const sources = bag.items().filter((stack) => stack.name === input);
      if (sources.length === 1 && plain(sources[0])) allowed.set(input, left);
    } else expected.delete(input);
  }
  expected.set(item, (expected.get(item) ?? 0) + recipe.makes);
  const valid = (signal: AbortSignal, live: () => boolean) => {
    signal.throwIfAborted();
    return live() && !bot.currentWindow && bot.inventory === bag;
  };
  return async (signal: AbortSignal, live: () => boolean) => {
    if (!valid(signal, live)) return;
    await sync(bag);
    if (!valid(signal, live)) return;
    const held = bag.selectedItem as Stack | null;
    if (
      !held ||
      allowed.get(held.name) !== held.count ||
      !plain(held) ||
      bag.slots.slice(0, 5).some(Boolean)
    )
      return;
    const combined = counts(bag);
    combined.set(held.name, (combined.get(held.name) ?? 0) + held.count);
    if (!isDeepStrictEqual(combined, expected)) return;
    // Only a free main storage slot. No merging, dropping, workbench
    // clicks, additional crafting or pickup of nearby items.
    const slot = bag.slots.findIndex(
      (stack, i) =>
        i >= bag.inventoryStart && i < bag.hotbarStart && stack === null,
    );
    if (slot < 0) return;
    await bot.clickWindow(slot, 0, 0);
    if (!valid(signal, live))
      throw Error("Session ended while storing craft stack");
    await sync(bag);
    if (
      !valid(signal, live) ||
      bag.selectedItem ||
      bag.slots.slice(0, 5).some(Boolean) ||
      !isDeepStrictEqual(counts(bag), expected)
    )
      throw Error("Server did not confirm the craft result");
  };
}
