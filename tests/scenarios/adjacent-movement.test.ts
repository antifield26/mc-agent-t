import { expect, test, vi } from "vitest";
import mcData from "minecraft-data";
import { Vec3 } from "vec3";
import { config } from "../../packages/engine/config.ts";
import { MineflayerAdapter } from "../../packages/engine/embodiment/mineflayer.ts";

function crossing(reason = "NoPath") {
  const cfg = config({});
  const adapter = new MineflayerAdapter(cfg);
  const controller = new AbortController();
  const target = { x: 1, y: 64, z: 0 };
  const entity = {
    position: new Vec3(0.5, 64, 0.5),
    onGround: true,
    velocity: new Vec3(0, 0, 0),
  };
  const pathfinder = {
    movements: {},
    goto: vi.fn(async () => {
      entity.position = new Vec3(1.5, 64, 0.5);
      throw Object.assign(new Error("late path result"), { name: reason });
    }),
    setGoal: vi.fn(),
    setMovements: vi.fn(),
  };
  const bot = {
    game: { dimension: "overworld" },
    registry: mcData(cfg.MC_VERSION),
    entity,
    pathfinder,
    inventory: { items: () => [] },
    clearControlStates: vi.fn(),
  };
  Object.assign(adapter, { bot, live: true });
  const act = () =>
    adapter.act(
      { id: "moveTo", args: { at: target, exact: true, adjacentOnly: true } },
      controller.signal,
    );
  return { act, bot, entity, controller, pathfinder };
}

test("a late NoPath needs an exact stationary landing without a second dispatch", async () => {
  const { act, bot, pathfinder } = crossing();
  await expect(act()).resolves.toBeUndefined();
  expect(pathfinder.goto).toHaveBeenCalledTimes(1);
  expect(bot.clearControlStates).toHaveBeenCalled();
  expect(pathfinder.setMovements).toHaveBeenLastCalledWith(
    pathfinder.movements,
  );
});

test("an exact landing may take more than 150 ms to settle, with no retry", async () => {
  const { act, entity, pathfinder } = crossing();
  entity.velocity.x = 0.04;
  const run = act();
  const timer = setTimeout(() => {
    entity.velocity.x = 0;
  }, 225);
  try {
    await expect(run).resolves.toBeUndefined();
    expect(pathfinder.goto).toHaveBeenCalledTimes(1);
  } finally {
    clearTimeout(timer);
  }
});

test.each([
  "stays in motion",
  "leaves then returns",
  "session ends",
  "aborted while waiting",
])("does not credit a delayed landing that %s", async (reason) => {
  const { act, entity, bot, controller, pathfinder } = crossing();
  entity.velocity.x = 0.04;
  const run = act();
  const a = setTimeout(() => {
    if (reason === "leaves then returns") entity.position.x = 2.2;
    if (reason === "session ends") bot.game.dimension = "the_end";
    if (reason === "aborted while waiting") controller.abort();
  }, 100);
  const b = setTimeout(() => {
    entity.position.x = 1.5;
    if (reason !== "stays in motion") entity.velocity.x = 0;
  }, 350);
  try {
    await expect(run).rejects.toThrow();
    expect(pathfinder.goto).toHaveBeenCalledTimes(1);
  } finally {
    clearTimeout(a);
    clearTimeout(b);
  }
});

test.each(["pushed", "falling", "cancelled", "dimension", "GoalChanged"])(
  "a late landing does not count when %s",
  async (reason) => {
    const { act, bot, entity, controller } = crossing(
      reason === "GoalChanged" ? reason : "NoPath",
    );
    const pending = act();
    if (reason === "pushed") entity.position.x = 0.9;
    if (reason === "falling") entity.onGround = false;
    if (reason === "cancelled") controller.abort();
    if (reason === "dimension") bot.game.dimension = "the_nether";
    await expect(pending).rejects.toThrow();
  },
);
