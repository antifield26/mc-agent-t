import { expect, test, vi } from "vitest";
import { trackCraftResult } from "../../packages/engine/embodiment/craft-result.ts";

function fixture(full = false) {
  const stack = (name: string, count: number) => ({
    name,
    count,
    components: [] as number[],
    removedComponents: [] as number[],
  });
  const product = stack("oak_planks", 4);
  const slots: (ReturnType<typeof stack> | null)[] = Array(46).fill(null);
  slots[9] = stack("oak_door", 3);
  slots[10] = stack("oak_planks", 50);
  slots[36] = stack("oak_log", 1);
  if (full) slots.fill(stack("dirt", 64), 11, 36);
  const bag = {
    hotbarStart: 36,
    inventoryStart: 9,
    slots,
    selectedItem: null as typeof product | null,
    items: () => slots.slice(9, 45).filter(Boolean),
  };
  const reply = vi.fn(async () => {
    if (reply.mock.calls.length === 1) bag.selectedItem = product;
  });
  const click = vi.fn(async (slot: number) => {
    slots[slot] = bag.selectedItem;
    bag.selectedItem = null;
  });
  const bot = {
    inventory: bag,
    currentWindow: null as object | null,
    clickWindow: click,
    _syncWindow: reply,
  };
  const start = (item = "oak_planks", atTable = false) =>
    trackCraftResult(
      bot as unknown as Parameters<typeof trackCraftResult>[0],
      item,
      atTable,
    );
  const controller = new AbortController();
  const finish = start()!;
  slots[36] = null;
  const alive = vi.fn(() => true);
  const run = () => finish(controller.signal, alive);
  return {
    bot,
    bag,
    product,
    stack,
    slots,
    start,
    click,
    reply,
    controller,
    run,
    alive,
  };
}

test("a real cursor result goes into one free storage slot only after server confirmation", async () => {
  const { slots, run, bag, click, reply, product } = fixture();
  expect(bag.selectedItem).toBeNull();
  await run();
  expect(reply).toHaveBeenCalledTimes(2);
  expect(click.mock.calls).toEqual([[11, 0, 0]]);
  expect(slots[11]).toBe(product);
  expect(slots[10]?.count).toBe(50);
  expect(bag.selectedItem).toBeNull();
});

test.each([
  "partial",
  "other",
  "modified",
  "removed",
  "unknown",
  "input",
  "grid",
  "bag",
  "full",
  "no cursor",
  "busy",
  "different bag",
  "lost session",
  "already in bag",
] as const)("never moves a cursor when the evidence is %s", async (reason) => {
  const f = fixture(reason === "full"),
    { bot, bag, slots, product, stack, click, reply, run, alive } = f;
  switch (reason) {
    case "partial":
      product.count = 3;
      break;
    case "other":
      product.name = "bread";
      break;
    case "modified":
      product.components.push(1);
      break;
    case "removed":
      product.removedComponents.push(1);
      break;
    case "unknown":
      Reflect.deleteProperty(product, "components");
      break;
    case "input":
      slots[36] = stack("oak_log", 1);
      break;
    case "grid":
      slots[1] = stack("oak_log", 1);
      break;
    case "bag":
      slots[9] = stack("oak_door", 2);
      break;
    case "full":
      break;
    case "no cursor":
      reply.mockImplementation(async () => {});
      break;
    case "busy":
      reply.mockImplementation(async () => {
        bag.selectedItem = product;
        bot.currentWindow = {};
      });
      break;
    case "different bag":
      reply.mockImplementation(async () => {
        bag.selectedItem = product;
        bot.inventory = { ...bag };
      });
      break;
    case "lost session":
      alive.mockReturnValueOnce(true).mockReturnValue(false);
      break;
    case "already in bag":
      reply.mockImplementation(async () => {
        slots[10] = stack("oak_planks", 54);
      });
      break;
  }
  await run();
  expect(click).not.toHaveBeenCalled();
});

test("an interrupted window synchronization never clicks after cancellation", async () => {
  const { controller, reply, click, run, bag, product } = fixture();
  reply.mockImplementation(async () => {
    bag.selectedItem = product;
    controller.abort();
  });
  await expect(run()).rejects.toMatchObject({ name: "AbortError" });
  expect(click).not.toHaveBeenCalled();
});

test("server rejection of a put-away click cannot be disguised by client prediction", async () => {
  const { run, reply, bag, product, slots, click } = fixture();
  reply.mockImplementation(async () => {
    bag.selectedItem = product;
    slots[11] = null;
  });
  await expect(run()).rejects.toThrow("did not confirm");
  expect(click).toHaveBeenCalledTimes(1);
});

test("a stale reply cannot move the same stack twice if the session ends after the click", async () => {
  const { run, click, reply, alive } = fixture();
  click.mockImplementation(async () => {
    alive.mockReturnValue(false);
  });
  await expect(run()).rejects.toThrow("Session ended");
  expect(click).toHaveBeenCalledTimes(1);
  expect(reply).toHaveBeenCalledTimes(1);
});

test("a failed inventory round trip never causes a blind put-away", async () => {
  const { run, click, reply } = fixture();
  reply.mockRejectedValueOnce(Error("offline"));
  await expect(run()).rejects.toThrow("offline");
  expect(click).not.toHaveBeenCalled();
});

test("a busy cursor or window, a table recipe and missing sync support cannot enable a transfer", () => {
  const { bot, bag, start, product, click } = fixture();
  expect(start("oak_door")).toBeUndefined();
  bag.selectedItem = product;
  expect(() => start()).toThrow("busy");
  bag.selectedItem = null;
  bot.currentWindow = {};
  expect(() => start()).toThrow("busy");
  bot.currentWindow = null;
  Reflect.deleteProperty(bot, "_syncWindow");
  expect(start()).toBeUndefined();
  expect(click).not.toHaveBeenCalled();
});

function heldInput(split = false, modified = false) {
  const f = fixture();
  const { slots, stack, reply, bag } = f;
  slots[36] = stack("oak_log", 7);
  if (modified) slots[36].components.push(1);
  if (split) slots[37] = stack("oak_log", 1);
  const finish = f.start()!;
  slots[36] = null;
  slots[10] = stack("oak_planks", 54);
  const remainder = stack("oak_log", 6);
  reply.mockImplementation(async () => {
    if (reply.mock.calls.length === 1) bag.selectedItem = remainder;
  });
  return {
    ...f,
    remainder,
    settle: () => finish(f.controller.signal, f.alive),
  };
}

test("unspent material can be returned only with the finished batch and its full ledger", async () => {
  const { settle, bag, click, reply, slots, remainder } = heldInput();
  await settle();
  expect(reply).toHaveBeenCalledTimes(2);
  expect(click.mock.calls).toEqual([[11, 0, 0]]);
  expect(slots[11]).toBe(remainder);
  expect(slots[10]?.count).toBe(54);
  expect(bag.selectedItem).toBeNull();
});

test.each([
  "missing product",
  "extra product",
  "old inputs",
  "wrong count",
  "other item",
  "changed stack",
  "no metadata",
  "two sources",
  "modified source",
  "leftover grid",
  "new session",
  "busy window",
  "cancelled",
] as const)("does not touch a material remainder with %s", async (reason) => {
  const { settle, click, slots, remainder, stack, bot, alive, controller } =
    heldInput(reason === "two sources", reason === "modified source");
  switch (reason) {
    case "missing product":
      slots[10] = stack("oak_planks", 50);
      break;
    case "extra product":
      slots[10] = stack("oak_planks", 55);
      break;
    case "old inputs":
      slots[36] = stack("oak_log", 6);
      break;
    case "wrong count":
      remainder.count = 5;
      break;
    case "other item":
      remainder.name = "birch_log";
      break;
    case "changed stack":
      remainder.components.push(1);
      break;
    case "no metadata":
      Reflect.deleteProperty(remainder, "removedComponents");
      break;
    case "leftover grid":
      slots[3] = stack("oak_log", 1);
      break;
    case "new session":
      alive.mockReturnValueOnce(true).mockReturnValue(false);
      break;
    case "busy window":
      bot.currentWindow = {};
      break;
    case "cancelled":
      controller.abort();
      break;
  }
  if (reason === "cancelled")
    await expect(settle()).rejects.toMatchObject({ name: "AbortError" });
  else await settle();
  expect(click).not.toHaveBeenCalled();
});

test("a changed count after storing the ingredient fails confirmation", async () => {
  const { settle, click, slots, reply, bag, remainder } = heldInput();
  reply.mockImplementation(async () => {
    if (reply.mock.calls.length === 1) bag.selectedItem = remainder;
    else slots[11] = null;
  });
  await expect(settle()).rejects.toThrow("did not confirm");
  expect(click).toHaveBeenCalledTimes(1);
});

test("a workbench read replaces stale torch counts without moving a stack", async () => {
  const { start, reply, slots, stack, click, controller, alive } = fixture();
  slots[12] = stack("torch", 4);
  const finish = start("torch", true)!;
  slots[12] = null;
  reply.mockImplementation(async () => {
    slots[12] = stack("torch", 8);
  });
  await finish(controller.signal, alive);
  expect(reply).toHaveBeenCalledOnce();
  expect(slots.at(12)?.count).toBe(8);
  expect(click).not.toHaveBeenCalled();
});

test.each(["disconnect", "cursor", "window", "abort", "changed bag"] as const)(
  "a table result cannot authorize a transfer after %s",
  async (change) => {
    const { bot, bag, reply, start, click, controller, alive, product } =
      fixture();
    const finish = start("oak_door", true)!;
    reply.mockImplementation(async () => {
      switch (change) {
        case "disconnect":
          alive.mockReturnValue(false);
          break;
        case "cursor":
          bag.selectedItem = product;
          break;
        case "window":
          bot.currentWindow = {};
          break;
        case "abort":
          controller.abort();
          break;
        case "changed bag":
          bot.inventory = { ...bag };
          break;
      }
    });
    await expect(finish(controller.signal, alive)).rejects.toThrow();
    expect(reply).toHaveBeenCalledOnce();
    expect(click).not.toHaveBeenCalled();
  },
);

test("a session that ended before the table read cannot issue any inventory request", async () => {
  const { reply, start, click, controller, alive } = fixture();
  const finish = start("torch", true)!;
  alive.mockReturnValue(false);
  await expect(finish(controller.signal, alive)).rejects.toThrow();
  expect(reply).not.toHaveBeenCalled();
  expect(click).not.toHaveBeenCalled();
});
