import { EventEmitter } from "node:events";
import { expect, test, vi } from "vitest";
import { Vec3 } from "vec3";
import type { Bot } from "mineflayer";
import { leaveCorner } from "../../packages/engine/embodiment/leave-corner.ts";

function corner(sx = 1, sz = -1) {
  const cell = new Vec3(-3, 69, -5);
  const zone = { dimension: "overworld", min: cell, max: cell };
  const controller = new AbortController();
  const controls = new Set<string>();
  const entity = {
    position: cell.offset(0.5 + sx * 0.2, 0, 0.5 + sz * 0.46),
    velocity: new Vec3(0, 0, 0),
    onGround: true,
  };
  const world = {
    corner: true,
    feet: "air",
    head: "air",
    support: 1,
    loaded: true,
    live: true,
  };
  const bot = Object.assign(new EventEmitter(), {
    game: { dimension: zone.dimension },
    entity,
    look: vi.fn(async () => {}),
    clearControlStates: () => controls.clear(),
    setControlState: (key: string, on: boolean) =>
      on ? controls.add(key) : controls.delete(key),
    blockAt: (p: Vec3) => {
      if (world.corner && p.equals(cell.offset(sx, 0, sz)))
        return { boundingBox: "block" };
      if (!world.loaded && p.y === 68) return null;
      if (p.y === 68) return { shapes: [[0, 0, 0, 1, world.support, 1]] };
      return { name: p.y === 69 ? world.feet : world.head };
    },
  });
  const run = () =>
    leaveCorner(
      bot as unknown as Bot,
      zone,
      controller.signal,
      () => world.live,
    );
  const tick = () => bot.emit("physicsTick");
  const centre = () => {
    entity.position = cell.offset(0.5, 0, 0.5);
    tick();
  };
  const released = () => {
    expect([...controls]).toEqual([]);
    expect(bot.listenerCount("physicsTick")).toBe(0);
  };
  return {
    entity,
    world,
    zone,
    controller,
    bot,
    controls,
    run,
    tick,
    centre,
    released,
  };
}

test.each([
  [1, -1],
  [-1, 1],
  [1, 1],
  [-1, -1],
])("walks inward at corner %i / %i", async (sx, sz) => {
  const { bot, run, entity, controls, centre, released } = corner(sx, sz);
  const original = entity.position.clone();
  const pending = run();
  await Promise.resolve();
  expect(bot.look).toHaveBeenCalledWith(
    expect.closeTo(Math.atan2(0.2 * sx, 0.46 * sz), 5),
    0,
    true,
  );
  expect([...controls]).toEqual(["sneak", "forward"]);
  expect(entity.position).toEqual(original);
  centre();
  expect(controls.size).toBe(0);
  await expect(pending).resolves.toBeUndefined();
  released();
});

test.each([
  "centre",
  "no wall",
  "head",
  "feet",
  "partial floor",
  "unloaded",
  "falling",
  "moving",
  "outside",
  "wrong world",
])("skips corner controls for %s", (reason) => {
  const { bot, world, zone, entity, run, released } = corner();
  if (reason === "centre") entity.position.z = -4.5;
  if (reason === "no wall") world.corner = false;
  if (reason === "head") world.head = "oak_log";
  if (reason === "feet") world.feet = "water";
  if (reason === "unloaded") world.loaded = false;
  if (reason === "partial floor") world.support = 0.5;
  if (reason === "falling") entity.onGround = false;
  if (reason === "moving") entity.velocity.x = 0.07;
  if (reason === "outside") zone.min = zone.min.offset(1, 0, 0);
  if (reason === "wrong world") bot.game.dimension = "the_end";
  expect(run()).toBeUndefined();
  expect(bot.look).not.toHaveBeenCalled();
  released();
});

test.each([
  "cancelled",
  "falling",
  "pushed",
  "session",
  "dimension",
  "head",
  "floor",
  "unloaded",
  "stuck",
])("stops in the same tick on %s, even after a late return", async (reason) => {
  const {
    run,
    controller,
    entity,
    bot,
    controls,
    world,
    tick,
    centre,
    released,
  } = corner();
  const pending = run();
  await Promise.resolve();
  expect(controls.size).toBe(2);
  if (reason === "cancelled") controller.abort();
  if (reason === "falling") entity.onGround = false;
  if (reason === "pushed") entity.position.x += 1;
  if (reason === "session") world.live = false;
  if (reason === "dimension") bot.game.dimension = "the_nether";
  if (reason === "head") world.head = "oak_log";
  if (reason === "unloaded") world.loaded = false;
  if (reason === "floor") world.support = 0;
  for (let i = 0; i < (reason === "stuck" ? 12 : 1); i++) tick();
  expect(controls.size).toBe(0);
  Object.assign(world, { head: "air", support: 1, live: true, loaded: true });
  bot.game.dimension = "overworld";
  entity.onGround = true;
  centre();
  await expect(pending).rejects.toThrow();
  released();
});
