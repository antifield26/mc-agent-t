import { expect, test, vi } from "vitest";
import { EventEmitter } from "node:events";
import { performance } from "node:perf_hooks";
import mineflayer, { type Bot } from "mineflayer";
import protocol from "minecraft-protocol";
import pf from "mineflayer-pathfinder";
import mcData from "minecraft-data";
import { Vec3 } from "vec3";
import type { Pos } from "../../packages/engine/contracts.ts";
import { config } from "../../packages/engine/config.ts";
import { MineflayerAdapter } from "../../packages/engine/embodiment/mineflayer.ts";

function crossing(reason = "NoPath", x = 1) {
  const cfg = config({});
  const adapter = new MineflayerAdapter(cfg);
  const controller = new AbortController();
  const target = { x, y: 64, z: 0 };
  const entity = {
    position: new Vec3(0.5, 64, 0.5),
    onGround: true,
    velocity: new Vec3(0, 0, 0),
  };
  const pathfinder = {
    movements: {},
    goto: vi.fn<(goal: pf.goals.Goal) => Promise<void>>(async () => {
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
  return { act, bot, entity, controller, pathfinder, adapter };
}

test.each([
  { target: "crafting_table", shelter: true, exact: false, diagonal: true },
  { target: "crafting_table", shelter: true, exact: true, diagonal: false },
  { target: "crafting_table", shelter: false, exact: false, diagonal: false },
  { target: "chest", shelter: true, exact: false, diagonal: false },
])(
  "workstation arrival at a diagonal, target=$target shelter=$shelter exact=$exact",
  async ({ target, shelter, exact, diagonal }) => {
    const { adapter, pathfinder, controller, entity } = crossing();
    const station = { x: 1, y: 69, z: -1 };
    vi.spyOn(adapter, "blockAt").mockReturnValue(target);
    pathfinder.goto.mockImplementationOnce(async (goal) => {
      const end = (x: number, y: number, z: number) =>
        goal.isEnd({ x, y, z } as Parameters<typeof goal.isEnd>[0]);
      // Both horizontal signs occur on a return from the grove. The adjacent
      // block is clear and the table itself is solid.
      expect(end(0, 69, -2)).toBe(diagonal);
      expect(end(2, 69, 0)).toBe(diagonal);
      expect(end(0, 69, -1)).toBe(!exact);
      expect(end(0, 70, -2)).toBe(false);
      expect(end(3, 69, -1)).toBe(false);
      expect(end(1, 69, -1)).toBe(true);
      entity.position = diagonal
        ? new Vec3(0.33, 69, -1.44)
        : new Vec3(1.5, 69, -0.5);
    });
    await adapter.act(
      { id: "moveTo", args: { at: station, exact } },
      controller.signal,
      shelter,
    );
    expect(pathfinder.goto).toHaveBeenCalledOnce();
  },
);

test.each([1, -1])(
  "a split pathfinder search still recognizes the exact neighbour at x=%i",
  async (x) => {
    const { act, bot, entity, pathfinder } = crossing("NoPath", x);
    // Use the installed pathfinder. Its first slice returns a waypoint at
    // the centre of a full block and the next slice checks that same node.
    const probe = Object.assign(new EventEmitter(), bot, {
      entities: {},
      blockAt: (p: Vec3) => ({
        position: p.floored(),
        shapes: p.y < 64 ? [[0, 0, 0, 1, 1, 1]] : [],
        type: bot.registry.blocksByName[p.y < 64 ? "stone" : "air"].id,
      }),
    }) as unknown as Bot;
    pf.pathfinder(probe);
    const moves = probe.pathfinder.movements;
    moves.allowEntityDetection = false;
    const waypoint = { x: x + 0.5, y: 64, z: 0.5 };
    let now = 0;
    moves.getNeighbors = (from) => {
      if (from.x !== 0) return [];
      now += 50;
      return [{ ...from, x, hash: [x, 64, 0].join(","), cost: 1 }];
    };
    pathfinder.goto.mockImplementationOnce(async (goal) => {
      const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
      try {
        const results = Array.from(
          probe.pathfinder.getPathFromTo(moves, entity.position, goal),
          ({ result }) => result,
        );
        expect(results.map((r) => r.status)).toEqual(["partial", "success"]);
        const point = results[0].path[0];
        expect(point).toMatchObject(waypoint);
        for (const other of [
          { x: x + 0.25 },
          { x: 0.5 },
          { y: 65 },
          { z: -0.5 },
        ])
          expect(goal.isEnd({ ...point, ...other })).toBe(false);
      } finally {
        clock.mockRestore();
      }
      entity.position = new Vec3(waypoint.x, waypoint.y, waypoint.z);
    });
    await expect(act()).resolves.toBeUndefined();
    expect(pathfinder.goto).toHaveBeenCalledTimes(1);
  },
);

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

test.each([
  "pushed",
  "falling",
  "cancelled",
  "dimension",
  "respawn",
  "GoalChanged",
])("a late landing does not count when %s", async (reason) => {
  const { act, bot, entity, controller } = crossing(
    reason === "GoalChanged" ? reason : "NoPath",
  );
  const pending = act();
  if (reason === "pushed") entity.position.x = 0.9;
  if (reason === "falling") entity.onGround = false;
  if (reason === "cancelled") controller.abort();
  if (reason === "dimension") bot.game.dimension = "the_nether";
  if (reason === "respawn") bot.entity = { ...entity };
  await expect(pending).rejects.toThrow();
});

function fieldProbe(
  wall: "open" | "detour" | "closed" = "open",
  visible = true,
  floor: "solid" | "bridge" | "step" = "solid",
) {
  const { bot, entity } = crossing();
  const target = new Vec3(21, 64, -22);
  entity.position = new Vec3(-2.5, 64, -2.5);
  const zone = {
    dimension: "overworld",
    min: { x: -32, y: 62, z: -32 },
    max: { x: 32, y: 70, z: 32 },
    circle: { x: 0, z: 0, radius: 32 },
  };
  const adapter = new MineflayerAdapter({
    ...config({}),
    sessionMode: "dynamic",
    zone,
  });
  const raycast = vi.fn(() => (visible ? { position: target } : null));
  let below = 0;
  if (floor === "step") target.y--;
  const probe = Object.assign(new EventEmitter(), bot, {
    entities: {},
    game: { ...bot.game, minY: -64 },
    world: { raycast },
    blockAt(p: Vec3) {
      if (p.y < 63) below++;
      const ground = floor === "step" && p.x > 0 ? 62 : 63;
      const solid =
        (floor === "bridge" ? p.y === ground : p.y <= ground) ||
        (p.x === 1 &&
          p.y < 68 &&
          ((wall === "closed" && Math.abs(p.z) < 32) ||
            (wall === "detour" && p.z < 2)));
      return {
        position: p.floored(),
        shapes: solid ? [[0, 0, 0, 1, 1, 1]] : [],
        boundingBox: solid ? "block" : "empty",
        type: bot.registry.blocksByName[solid ? "stone" : "air"].id,
      };
    },
  }) as unknown as Bot;
  pf.pathfinder(probe);
  Object.assign(adapter, { bot: probe, live: true });
  const find = probe.pathfinder.getPathFromTo;
  let expanded = 0;
  probe.pathfinder.getPathFromTo = function* (moves, ...args) {
    const neighbors = moves.getNeighbors.bind(moves);
    moves.getNeighbors = (node) => {
      ++expanded;
      return neighbors(node);
    };
    yield* find(moves, ...args);
  };
  function path(collect = false, ms = 55) {
    // One millisecond per expansion. Exercise partial slices and the real
    // search budget without depending on processor speed or test load.
    const timer = vi
      .spyOn(performance, "now")
      .mockImplementation(() => expanded);
    try {
      const result = adapter.observedPath(target, collect, !collect, ms);
      return result ? (JSON.parse(result) as Pos[]) : undefined;
    } finally {
      timer.mockRestore();
    }
  }
  return { target, path, raycast, below: () => below };
}

test("a no-dig route over a solid bridge never scans the void below", () => {
  const { target, path, below } = fieldProbe("open", true, "bridge");
  expect(path()?.at(-1)).toEqual(target);
  expect(below()).toBe(0);
});

test("a real open step down still uses the pathfinder's landing checks", () => {
  const { target, path, below } = fieldProbe("open", true, "step");
  const route = path();
  expect(route?.at(-1)).toEqual(target);
  expect(route?.some((p) => p.x === 1 && p.y === 63)).toBe(true);
  expect(below()).toBeGreaterThan(0);
});

test("a distant open entrance fits a short cardinal search even across slices", () => {
  const { target, path } = fieldProbe();
  const route = path();
  expect(route).toHaveLength(43);
  expect(route?.at(-1)).toEqual(target);
  expect(fieldProbe().path(false, 30)).toBeUndefined();
});

test("a cardinal proof can detour but never accepts a wall or leaves the pilot circle", () => {
  expect(
    fieldProbe("detour")
      .path(false, 450)
      ?.some((p) => p.x === 1 && p.z >= 2),
  ).toBe(true);
  expect(fieldProbe("closed").path(false, 5000)).toBeUndefined();
});

test("quick material probes still require a reachable visible face", () => {
  const { path, raycast } = fieldProbe();
  expect(path(true)?.length).toBeLessThan(43);
  expect(raycast).toHaveBeenCalled();
  const obscured = fieldProbe("open", false);
  expect(obscured.path(true)).toBeUndefined();
  expect(obscured.raycast).toHaveBeenCalled();
});

test("only scheduled adapters prepare codecs, without opening a connection", () => {
  const codec = vi.spyOn(protocol, "createSerializer");
  const parser = vi.spyOn(protocol, "createDeserializer");
  const connect = vi.spyOn(mineflayer, "createBot").mockImplementation(() => {
    throw Error("unexpected login");
  });
  try {
    const cfg = config({ MC_VERSION: "26.1.2" });
    new MineflayerAdapter(cfg);
    expect(codec).not.toHaveBeenCalled();
    expect(parser).not.toHaveBeenCalled();
    const a = new MineflayerAdapter({
      ...cfg,
      farmShift: { hours: [9], minute: 15, duration: 20, requireSync: true },
    });
    for (const spy of [codec, parser]) {
      expect(spy.mock.calls.map(([o]) => o.state).sort()).toEqual([
        "configuration",
        "handshaking",
        "login",
        "play",
      ]);
      expect(spy.mock.calls.every(([o]) => o.version === cfg.MC_VERSION)).toBe(
        true,
      );
    }
    expect(connect).not.toHaveBeenCalled();
    expect(a.hostileSight()).toBeUndefined();
  } finally {
    codec.mockRestore();
    parser.mockRestore();
    connect.mockRestore();
  }
});

test("the login frame reads precise distances even with many nearer harmless entities", () => {
  const a = new MineflayerAdapter(config({}));
  const entity = { position: new Vec3(0.5, 64, 0.5) };
  const mob = (id: number, name: string, x: number, y: number) => ({
    id,
    name,
    type: "mob",
    position: new Vec3(x, y, 0.5),
  });
  const animals = Array.from({ length: 80 }, (_, i) => mob(i, "cow", 1, 64));
  Object.assign(a, {
    live: true,
    bot: {
      entity,
      entities: [
        ...animals,
        mob(81, "phantom", 9.5, 76),
        mob(82, "phantom", 6.5, 70),
        mob(83, "creeper", 10, 64),
        mob(84, "phantom", 40, 67),
      ],
    },
  });
  expect(a.hostileSight()).toEqual([
    { entity: 81, phantom: true, range: 15, height: 12 },
    { entity: 82, phantom: true, range: Math.hypot(6, 6), height: 6 },
    { entity: 83, phantom: false, range: 9.5, height: 0 },
  ]);
});
