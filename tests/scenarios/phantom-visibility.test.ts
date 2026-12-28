import { expect, test, vi } from "vitest";
import { Vec3 } from "vec3";
import { config } from "../../packages/engine/config.ts";
import { MineflayerAdapter } from "../../packages/engine/embodiment/mineflayer.ts";

function scene(phantomRecheck = true) {
  const adapter = new MineflayerAdapter({
    ...config({}),
    farmShift: {
      hours: [9],
      minute: 15,
      duration: 20,
      requireSync: true,
      phantomWatch: true,
      phantomRecheck,
    },
  });
  const entity = {
    position: new Vec3(0.5, 69, 0.5),
    eyeHeight: 1.62,
    height: 1.8,
  };
  const mob = {
    id: 4,
    type: "mob",
    name: "phantom",
    position: new Vec3(0.5, 75, 6.5),
    height: 0.5,
  };
  const raycast = vi.fn<
    (
      from: Vec3,
      direction: Vec3,
      length: number,
    ) => { intersect: Vec3 } | null | undefined
  >(() => null);
  const getColumn = vi.fn<(x: number, z: number) => object | null>(() => ({}));
  Object.assign(adapter, {
    live: true,
    bot: {
      entity,
      game: { minY: -64, height: 384 },
      entities: [
        mob,
        { ...mob, id: 5, name: "creeper" },
        { ...mob, id: 6, position: new Vec3(0.5, 75, 34.5) },
      ],
      world: { getColumn, raycast },
    },
  });
  return {
    entity,
    mob,
    raycast,
    getColumn,
    frame: () => adapter.hostileSight()!,
  };
}

test("a local ray joins the current player and ordinary phantom eye positions", () => {
  const { entity, raycast, frame } = scene();
  for (const eye of [1.62, 1.27]) {
    entity.eyeHeight = eye;
    const contacts = frame();
    expect(contacts).toHaveLength(2);
    expect(contacts[0].visible).toBe(true);
    expect(contacts[1].visible).toBeUndefined();
    const [from, dir, length] = raycast.mock.calls.at(-1)!;
    expect(from).toEqual(new Vec3(0.5, 69 + Math.fround(eye), 0.5));
    expect(dir.norm()).toBeCloseTo(1);
    const end = from.plus(dir.scaled(length));
    expect(end.y).toBeCloseTo(75 + Math.fround(0.175), 7);
    expect(end.z).toBeCloseTo(6.5);
    expect(end.x).toBeCloseTo(0.5);
  }
  expect(raycast).toHaveBeenCalledTimes(2);
});

test("the same tracked phantom may disappear behind a wall and become visible again", () => {
  const { frame, raycast } = scene();
  raycast.mockReturnValueOnce({ intersect: new Vec3(0.5, 72.6, 3) });
  const hidden = frame()[0];
  expect(hidden).toMatchObject({
    entity: 4,
    visible: false,
    range: Math.hypot(6, 6),
  });
  expect(frame()[0]).toEqual({ ...hidden, visible: true });
});

test("a missing intermediate chunk cannot look like an unobstructed ray", () => {
  const { entity, mob, getColumn, raycast, frame } = scene();
  entity.position = new Vec3(-0.5, 69, -0.5);
  mob.position = new Vec3(16.5, 75, -0.5);
  getColumn.mockImplementation((x) => (x === 0 ? null : {}));
  expect(frame()[0].visible).toBeUndefined();
  expect(getColumn).toHaveBeenCalledWith(0, -1);
  expect(raycast).not.toHaveBeenCalled();
});

test("an opt-out, unavailable ray or invalid eye position cannot establish visibility", () => {
  const disabled = scene(false);
  expect(disabled.frame()[0]).not.toHaveProperty("visible");
  expect(disabled.raycast).not.toHaveBeenCalled();
  const { entity, mob, raycast, frame } = scene();
  raycast.mockImplementationOnce(() => {
    throw Error("incomplete chunk");
  });
  expect(frame()[0].visible).toBeUndefined();
  raycast.mockReturnValueOnce(undefined);
  expect(frame()[0].visible).toBeUndefined();
  mob.height = 1;
  expect(frame()[0].visible).toBeUndefined();
  mob.height = 0.5;
  entity.eyeHeight = NaN;
  expect(frame()[0].visible).toBeUndefined();
  expect(raycast).toHaveBeenCalledTimes(2);
});
