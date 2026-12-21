import { setImmediate as yieldTurn } from "node:timers/promises";
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { afterEach, expect, test, vi } from "vitest";
import { GardenSurvey } from "../../packages/engine/embodiment/garden-survey.ts";

const zone = {
  dimension: "overworld",
  min: { x: -1, y: 63, z: 0 },
  max: { x: 6, y: 65, z: 4 },
};
const names = ["air", "water", "dirt", "grass_block", "short_grass", "oak_log"];
function fixture() {
  const blocks = names.map((name, id) => ({ name, id }));
  const cells = new Map<string, string>();
  const put = (x: number, y: number, z: number, name: string) =>
    cells.set([x, y, z].join(), name);
  const position = new Vec3(0.5, 64, 0.5);
  const read = vi.fn(({ x, y, z }: Vec3) => {
    // Failing to check the column before a neighbouring read invalidates
    // this entire scan, just like a disappearing chunk during a disconnect.
    if (x < 0 || z < 0) throw Error("unloaded");
    return names.indexOf(cells.get([x, y, z].join()) ?? "air");
  });
  const bot = {
    registry: {
      blocks,
      blocksByName: Object.fromEntries(blocks.map((b) => [b.name, b])),
    },
    game: { dimension: "overworld" },
    world: {
      getColumn: (x: number, z: number) => x >= 0 && z >= 0,
      getBlockType: read,
    },
    entity: { position },
    blockAt: ({ x }: Vec3) => ({
      getProperties: () => ({ level: x === 2 ? 1 : 0 }),
    }),
  } as unknown as Bot;
  return { bot, read, put, position, survey: new GardenSurvey() };
}

afterEach(() => {
  vi.restoreAllMocks();
});
test("only loaded shoreline sources with an open surface and grounded wild materials become hints", async () => {
  vi.spyOn(performance, "now").mockReturnValue(1);
  const { bot, survey, put, read } = fixture();
  for (const x of [0, 2, 4]) {
    put(x, 63, 1, "water");
    put(x, 63, 2, "dirt");
  }
  put(4, 64, 1, "oak_log");
  put(6, 63, 1, "water"); // no neighbouring solid cell
  put(1, 64, 3, "oak_log");
  put(1, 63, 3, "grass_block");
  put(1, 65, 3, "oak_log");
  put(2, 64, 2, "short_grass");
  put(5, 64, 4, "short_grass");
  put(7, 63, 4, "dirt");
  put(7, 64, 4, "short_grass");
  expect(survey.read(bot, zone, "water")).toBeUndefined();
  await yieldTurn();
  const calls = read.mock.calls.length;
  expect(survey.read(bot, zone, "water")).toEqual([{ x: 0, y: 63, z: 1 }]);
  expect(survey.read(bot, zone, "oak_log")).toEqual([{ x: 1, y: 64, z: 3 }]);
  expect(survey.read(bot, zone, "short_grass")).toEqual([
    { x: 2, y: 64, z: 2 },
  ]);
  expect(read).toHaveBeenCalledTimes(calls);
});

test("a retired connection cannot publish or continue a partially scanned batch", async () => {
  let elapsed = 0;
  vi.spyOn(performance, "now").mockImplementation(() => (elapsed += 13));
  const { bot, survey, read } = fixture();
  expect(survey.read(bot, zone, "water")).toBeUndefined();
  survey.clear();
  await yieldTurn();
  expect(read).not.toHaveBeenCalled();
  expect(survey.read(bot, zone, "water")).toBeUndefined();
  survey.clear();
});

test("position, connection, policy, clock and age invalidate cached hints", async () => {
  vi.spyOn(performance, "now").mockReturnValue(0);
  let now = 15000;
  vi.spyOn(Date, "now").mockImplementation(() => now);
  const { bot, position, survey, put } = fixture();
  const start = async (b = bot, region = zone) => {
    expect(survey.read(b, region, "short_grass")).toBeUndefined();
    await yieldTurn();
    return survey.read(b, region, "short_grass");
  };
  expect(await start()).toEqual([]);
  put(3, 63, 2, "dirt");
  put(3, 64, 2, "short_grass");
  now += 14999;
  expect(survey.read(bot, zone, "short_grass")).toEqual([]);
  now++;
  expect(await start()).toHaveLength(1);
  now--;
  expect(await start()).toHaveLength(1);
  position.x += 13;
  expect(await start()).toHaveLength(1);
  const fresh = { ...bot } as Bot;
  expect(await start(fresh)).toHaveLength(1);
  expect(await start(fresh, { ...zone, max: { ...zone.max, x: 2 } })).toEqual(
    [],
  );
});
