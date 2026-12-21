import { expect, test, vi } from "vitest";
import { Vec3 } from "vec3";
import type { Bot } from "mineflayer";
import {
  inside,
  distance,
  type Pos,
  type Zone,
} from "../../packages/engine/contracts.ts";
import { nearbySupply } from "../../packages/engine/embodiment/nearby-supply.ts";

const at = (x: number, z = 0, y = 64) => ({ x, y, z });
const area: Zone = {
  dimension: "overworld",
  min: at(-40, -40, -64),
  max: at(40, 40, 319),
};
const key = (p: Pos) => [p.x, p.y, p.z].join(",");
function observed(positions: Pos[], origin = new Vec3(0.5, 64, 0.5)) {
  const present = new Set(positions.map(key));
  const missing = new Set<number>();
  const inspected = new Set<string>();
  const blockAt = vi.fn((p: Vec3) =>
    present.has(key(p)) ? { type: 1 } : null,
  );
  const bot = {
    entity: { position: origin },
    game: { dimension: "overworld", height: 384, minY: -64 },
    blockAt,
    world: {
      getColumn: (cx: number) => !missing.has(cx),
      getBlockType: (p: Vec3) => {
        const k = key(p);
        if (inspected.has(k)) throw Error("overlapping searches");
        inspected.add(k);
        return present.has(k) ? 1 : 0;
      },
    },
  } as unknown as Bot;
  const find = (
    accept: (p: Pos) => boolean,
    zone: Zone = area,
    skip: Pos[] = [],
  ) => {
    inspected.clear();
    return nearbySupply(bot, 1, zone, skip, accept);
  };
  return { find, missing, present, inspected, blockAt };
}

test("full site checks run nearest first and stop at the first safe source", () => {
  const grove = Array.from({ length: 20 }, (_, i) => at(i + 1));
  const { find, present, blockAt } = observed(grove);
  const guard = vi.fn((p: Pos) => p.x >= 3);
  expect(find(guard, area, [at(1)])).toEqual(at(3));
  expect(guard.mock.calls).toEqual([[at(2)], [at(3)]]);
  expect(blockAt).toHaveBeenCalledTimes(2);
  present.delete(key(at(3)));
  expect(find(guard)).toEqual(at(4));
});

test("unloaded columns, changed observations and other dimensions never pass the guard", () => {
  const { find, missing, blockAt, inspected } = observed([
    at(-1),
    at(2),
    at(3),
  ]);
  const guard = vi.fn(() => true);
  expect(find(guard, { ...area, dimension: "the_nether" })).toBeUndefined();
  expect(inspected.size).toBe(0);
  missing.add(-1);
  blockAt.mockReturnValueOnce(null);
  expect(find(guard)).toEqual(at(3));
  expect(guard.mock.calls).toEqual([[at(3)]]);
  expect(inspected.has(key(at(-1)))).toBe(false);
});

test.each([8, 9, 16, 17, 32])(
  "a source %i blocks from floored feet stays eligible at a search boundary",
  (r) => {
    const { find } = observed([at(-1 - r)], new Vec3(-0.1, 64.7, 0.9));
    expect(
      find(() => true, { ...area, min: at(-38, -1), max: at(1, 1) }),
    ).toEqual(at(-1 - r));
  },
);

test("the complete sphere agrees with a direct distance and zone check", () => {
  const origin = at(-1, 1);
  const zone = {
    ...area,
    min: at(-39, -34, 61),
    max: at(33, 36, 70),
    circle: { x: -2, z: 0, radius: 32 },
  };
  const points = [
    at(-33, 1),
    at(-33, 2),
    at(-34, 1),
    at(30, 1),
    at(20, -30),
    at(-1, 1, 60),
    at(1, 1, 71),
    at(5, 8),
    at(-10, 6, 68),
    at(-9, 5, 63),
    at(8, 17),
  ];
  const { find, inspected } = observed(points, new Vec3(-0.2, 64.6, 1.2));
  const actual: Pos[] = [];
  expect(
    find((p) => {
      actual.push(p);
      return false;
    }, zone),
  ).toBeUndefined();
  const expected = points
    .filter((p) => inside(p, zone) && distance(p, origin) <= 32)
    .sort((a, b) => distance(a, origin) - distance(b, origin));
  expect(actual).toEqual(expected);
  for (const p of [at(-33, 2), at(30, 1), at(0, 0, 71)])
    expect(inspected.has(key(p))).toBe(false);
});
