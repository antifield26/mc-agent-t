import type { Bot } from "mineflayer";
import pf from "mineflayer-pathfinder";
import { Vec3 } from "vec3";
import { setTimeout as delay } from "node:timers/promises";
import {
  distance,
  drop,
  foods,
  isAir,
  UncollectedBerries,
  type Action,
  type BeforeWrite,
  type BerryPickup,
  type Pos,
} from "../contracts.ts";

// The item package exposes component deltas at runtime but its public type
// omits them. Reject modified or uninspectable food on the 26.1.2 adapter.
export function plainFood(item: Bot["heldItem"]) {
  return !!item && foods.includes(item.name) && plainStack(item);
}

export function plainStack(item: Bot["heldItem"]) {
  if (!item) return false;
  const stack = item as typeof item & {
    components?: unknown[];
    removedComponents?: unknown[];
  };
  return (
    stack.components?.length === 0 && stack.removedComponents?.length === 0
  );
}

// Never chase a pre-existing stack or switch targets if a drop disappears.
// If several stacks remain apart, choose just one. A merge must conserve
// the original total, even when the entity updates arrive out of order.
export function berryDrop(
  b: Bot,
  point: Vec3,
  fresh: ReadonlyMap<Bot["entity"], number>,
) {
  const nearby = Object.values(b.entities).filter(
    (e) =>
      e.name === "item" &&
      e.position.distanceTo(point.offset(0.5, 0, 0.5)) <= 1.5 &&
      e.getDroppedItem()?.name === "sweet_berries",
  );
  const total = [...fresh.values()].reduce((n, v) => n + v, 0);
  if (total < 1 || total > 3) return;
  let entity: Bot["entity"] | undefined;
  let count = 0,
    remaining = total;
  for (const e of nearby) {
    const stack = e.getDroppedItem();
    if (!fresh.has(e) || !stack || !plainFood(stack) || stack.count < 1) return;
    remaining -= stack.count;
    if (stack.count > count) {
      entity = e;
      count = stack.count;
    }
  }
  if (!entity || remaining !== 0) return;
  const at = entity.position.clone();
  return () => {
    if (
      b.entities[entity.id] !== entity ||
      entity.position.distanceTo(at) > 0.15
    )
      return;
    const current = entity.getDroppedItem();
    if (
      current?.name === "sweet_berries" &&
      current.count === count &&
      plainFood(current)
    )
      return at;
  };
}

// This larger observation radius never authorizes movement. New and old
// stacks can merge, but their combined count must still be accounted for
// on the original entities. Unknown or replacement stacks cannot contribute.
const groundRadius = 2.5;
export function groundBerries(
  b: Bot,
  point: Vec3,
  fresh: ReadonlyMap<Bot["entity"], number>,
  old: ReadonlyMap<Bot["entity"], number> = new Map(),
) {
  const total = [...fresh.values()].reduce((n, v) => n + v, 0);
  if (total < 1 || total > 3) return;
  let remaining = total + [...old.values()].reduce((n, v) => n + v, 0);
  for (const [e, before] of [...fresh, ...old]) {
    if (!b.entities[e.id]) continue;
    if (b.entities[e.id] !== e) return;
    const stack = e.getDroppedItem();
    if (
      e.position.distanceTo(point.offset(0.5, 0, 0.5)) > groundRadius ||
      stack?.name !== "sweet_berries" ||
      !plainFood(stack) ||
      stack.count < before
    )
      return;
    remaining -= stack.count;
  }
  if (remaining === 0) return total;
}

export async function clearShelterBlock(
  b: Bot,
  args: Extract<Action, { id: "clearShelterBlock" }>["args"],
  signal: AbortSignal,
  beforeWrite?: BeforeWrite,
) {
  const { at, block } = args;
  const point = new Vec3(at.x, at.y, at.z);
  const visible = b.blockAt(point);
  if (!visible || !b.canSeeBlock(visible) || !b.canDigBlock(visible)) {
    await b.pathfinder.goto(
      new pf.goals.GoalLookAtBlock(point, b.world, { reach: 4 }),
    );
  }
  signal.throwIfAborted();
  const commit = await beforeWrite?.(signal);
  signal.throwIfAborted();
  const target = b.blockAt(point);
  if (target?.name !== block || !b.canDigBlock(target)) {
    throw Error("Clearing target changed or became inaccessible");
  }
  commit?.();
  await b.dig(target);
}

// A low canopy can prevent standing on the drop. A path to any side
// may already be complete while the drop is still out of pickup range.
// Prefer nearby standing positions without bypassing guarded movements.
export function pickupSides(sides: Vec3[], current: Vec3, drop: Vec3) {
  const here = current.floored();
  const close = sides.filter((cell) => {
    const p = cell.equals(here) ? current : cell.offset(0.5, 0, 0.5);
    return Math.max(Math.abs(p.x - drop.x), Math.abs(p.z - drop.z)) <= 1.2;
  });
  return close.length ? close : sides;
}

export async function harvestBlock(
  b: Bot,
  args: Extract<Action, { id: "collectBlock" }>["args"],
  signal: AbortSignal,
  count: (item: string) => number,
  go: (p: Pos, range: number) => Promise<void>,
  beforeWrite?: BeforeWrite,
  guardedWalk = false,
  approached = false,
  pickup?: BerryPickup,
) {
  const { at, block } = args;
  const point = new Vec3(at.x, at.y, at.z);
  if (block === "sweet_berry_bush") {
    // Berry bushes have no solid sight face. Interact from a neighboring standing cell.
    const sides = [
      [1, 0],
      [-1, 0],
      [0, 1],
      [0, -1],
    ]
      .map(([dx, dz]) => point.offset(dx, 0, dz))
      .filter(
        (p) =>
          b.blockAt(p)?.name === "air" &&
          b.blockAt(p.offset(0, -1, 0))?.boundingBox === "block",
      )
      .sort(
        (a, c) =>
          a.distanceTo(b.entity.position) - c.distanceTo(b.entity.position),
      );
    if (!sides.length) throw Error("No standing cell by berry bush");
    const beside = () =>
      sides.some((p) => p.equals(b.entity.position.floored()));
    if (!approached) await go(sides[0], 0);
    else if (!beside()) throw Error("采摘落脚点已变化");
    signal.throwIfAborted();
    const commit = await beforeWrite?.(signal);
    signal.throwIfAborted();
    const bush = b.blockAt(point);
    if (approached && !beside()) throw Error("离开了核实的采摘位置");
    if (bush?.name !== block || Number(bush.getProperties().age) < 2)
      throw Error("Berry bush is not ripe");
    const prior = count("sweet_berries");
    const seen = new Set(Object.values(b.entities).map((e) => e.id));
    const worker = b.entity;
    const old = new Map<Bot["entity"], number>();
    for (const e of Object.values(b.entities)) {
      if (
        e.name !== "item" ||
        e.position.distanceTo(point.offset(0.5, 0, 0.5)) > groundRadius
      )
        continue;
      const stack = e.getDroppedItem();
      if (stack?.name === "sweet_berries" && plainFood(stack))
        old.set(e, stack.count);
    }
    const fresh = new Map<Bot["entity"], number>();
    // Inventory metadata can arrive twice for one entity. Capture its
    // first stack at the bush, before it rolls or merges with another.
    const remember = (e: Bot["entity"]) => {
      if (
        seen.has(e.id) ||
        fresh.has(e) ||
        e.name !== "item" ||
        !e.position.floored().equals(point)
      )
        return;
      const stack = e.getDroppedItem();
      if (stack?.name === "sweet_berries" && plainFood(stack))
        fresh.set(e, stack.count);
    };
    let tried = false;
    commit?.();
    b.on("itemDrop", remember);
    try {
      await b.activateBlock(bush);
      for (let i = 0; i < 10 && count("sweet_berries") <= prior; i++)
        await delay(100, undefined, { signal });
    } finally {
      b.off("itemDrop", remember);
    }
    for (let i = 10; i < 40 && count("sweet_berries") <= prior; i++) {
      if (
        pickup &&
        !tried &&
        fresh.size &&
        (fresh.size === 1 || i >= 25) &&
        count("sweet_berries") === prior
      ) {
        const locate = berryDrop(b, point, fresh);
        if (locate) {
          tried = true;
          await pickup(() =>
            count("sweet_berries") === prior ? locate() : undefined,
          );
        }
      }
      await delay(100, undefined, { signal });
    }
    // Blindly walking forward can put the worker inside the bush. Report
    // a known miss only if the original drops are still present in full.
    signal.throwIfAborted();
    if (b.entity === worker && count("sweet_berries") === prior) {
      const left = groundBerries(b, point, fresh, old);
      if (left) throw new UncollectedBerries(left);
    }
    if (count("sweet_berries") <= prior)
      throw Error("Berry pickup not verified");
    return;
  }
  const visible = b.blockAt(point);
  if (!visible || !b.canSeeBlock(visible) || !b.canDigBlock(visible))
    await b.pathfinder.goto(
      new pf.goals.GoalLookAtBlock(point, b.world, { reach: 4 }),
    );
  signal.throwIfAborted();
  const commit = await beforeWrite?.(signal);
  signal.throwIfAborted();
  const target = b.blockAt(point);
  if (
    target?.name !== block ||
    !b.canDigBlock(target) ||
    !target.canHarvest(b.heldItem?.type ?? null)
  )
    throw Error("Block changed, inaccessible or requires another tool");
  if (
    beforeWrite &&
    block === "coal_ore" &&
    b.heldItem?.enchants.some((e) => ["fortune", "silk_touch"].includes(e.name))
  )
    throw Error("无法核对附魔工具的采煤数量");
  const item = drop[block] ?? block,
    prior = count(item);
  commit?.();
  await b.dig(target);
  signal.throwIfAborted();
  const deadline = Date.now() + 8000;
  while (count(item) <= prior && Date.now() < deadline) {
    await delay(250, undefined, { signal });
    if (count(item) > prior) break;
    const dropped = b.nearestEntity(
      (e) => distance(e.position, at) < 5 && e.getDroppedItem()?.name === item,
    );
    if (dropped) {
      const p = dropped.position.floored(),
        dy = dropped.position.y - b.entity.position.y;
      const feet = p;
      const standable = (cell: Vec3) =>
        b.blockAt(cell, false)?.boundingBox === "empty" &&
        b.blockAt(cell.offset(0, 1, 0), false)?.boundingBox === "empty" &&
        b.blockAt(cell.offset(0, -1, 0), false)?.boundingBox === "block";
      if (standable(feet) && Math.abs(dy) < 1.3) {
        await go(p, 0);
      } else {
        const sides = [
          [1, 0],
          [-1, 0],
          [0, 1],
          [0, -1],
        ].flatMap(([x, z]) =>
          [0, -1].map((y) => feet.offset(x, y, z)).filter(standable),
        );
        const choices = guardedWalk
          ? pickupSides(sides, b.entity.position, dropped.position)
          : sides;
        if (choices.length)
          await b.pathfinder.goto(
            new pf.goals.GoalCompositeAny(
              choices.map((v) => new pf.goals.GoalBlock(v.x, v.y, v.z)),
            ),
          );
      }
      signal.throwIfAborted();
      if (dy >= 1.5) {
        b.setControlState("jump", true);
        try {
          await delay(350, undefined, { signal });
        } finally {
          b.setControlState("jump", false);
        }
      }
      const dx = dropped.position.x - b.entity.position.x,
        dz = dropped.position.z - b.entity.position.z;
      const gap = Math.hypot(dx, dz);
      if (!guardedWalk && gap > 0.18 && gap <= 2.5) {
        const floor = b.blockAt(
          b.entity.position.offset((dx / gap) * 0.5, -0.3, (dz / gap) * 0.5),
          false,
        );
        if (floor?.boundingBox === "block") {
          await b.lookAt(
            new Vec3(
              dropped.position.x,
              b.entity.position.y + 1.6,
              dropped.position.z,
            ),
            true,
          );
          signal.throwIfAborted();
          b.setControlState("forward", true);
          try {
            await delay(180, undefined, { signal });
          } finally {
            b.setControlState("forward", false);
          }
        }
      }
    } else if (distance(b.entity.position, at) > 2) await go(at, 1);
  }
  if (count(item) <= prior) {
    const nearby = Object.values(b.entities)
      .filter((e) => e.name === "item" && distance(e.position, at) < 8)
      .map((e) => ({
        item: e.getDroppedItem()?.name,
        at: e.position.floored(),
      }));
    throw Error(
      "Pickup unconfirmed for " +
        item +
        "; observed drops " +
        JSON.stringify(nearby),
    );
  }
}
export async function placeBlock(
  b: Bot,
  args: Extract<Action, { id: "placeBlock" }>["args"],
  signal: AbortSignal,
  equip: (item: string) => Promise<void>,
  until: (ok: () => boolean, ms: number) => Promise<void>,
  beforeWrite?: BeforeWrite,
) {
  const { at, item, facing } = args;
  const point = new Vec3(at.x, at.y, at.z);
  const faces = (
    item === "oak_door" || item === "torch"
      ? [[0, -1, 0]]
      : [
          [0, -1, 0],
          [1, 0, 0],
          [-1, 0, 0],
          [0, 0, 1],
          [0, 0, -1],
          [0, 1, 0],
        ]
  )
    .map(([x, y, z]) => new Vec3(x, y, z))
    .filter((dir) => b.blockAt(point.plus(dir))?.boundingBox === "block");
  if (!faces.length) throw Error("No solid placement reference");
  // Pathfinder 2.4.5 defaults facing to unrestricted and implements getFaceAndRef
  // in lib/goals.js. Its declaration requires facing and omits this method.
  const options = {
    range: 4.4,
    LOS: true,
    faces,
  } as unknown as ConstructorParameters<typeof pf.goals.GoalPlaceBlock>[2];
  const goal = new pf.goals.GoalPlaceBlock(
    point,
    b.world,
    options,
  ) as InstanceType<typeof pf.goals.GoalPlaceBlock> & {
    getFaceAndRef(p: Vec3): { face: Vec3; ref: Vec3 } | null;
  };
  const constraints: InstanceType<typeof pf.goals.Goal>[] = [goal];
  await equip(item);
  // The pathfinder tests the centre of a voxel; the actual head can stop
  // off-centre behind a corner. Try another visible standing position.
  for (let attempt = 0; attempt < 10; attempt++) {
    signal.throwIfAborted();
    const feet = b.entity.position.floored();
    const body = b.entity.position;
    const occupying =
      body.x + 0.31 > at.x &&
      body.x - 0.31 < at.x + 1 &&
      body.z + 0.31 > at.z &&
      body.z - 0.31 < at.z + 1 &&
      body.y + 1.81 > at.y &&
      body.y < at.y + 1;
    const side = goal.getFaceAndRef(body.offset(0, 1.6, 0)),
      ref = side && b.blockAt(side.ref);
    if (!isAir(b.blockAt(point)?.name ?? null))
      throw Error("Placement site changed");
    if (side && ref && !occupying) {
      const interactive = ["chest", "crafting_table", "furnace"].includes(
        ref.name,
      );
      if (interactive) b.setControlState("sneak", true);
      try {
        await equip(item);
        signal.throwIfAborted();
        if (facing) {
          const yaw = {
            north: 0,
            east: -Math.PI / 2,
            south: Math.PI,
            west: Math.PI / 2,
          }[facing];
          // Mineflayer's placement defaults to looking at the clicked face.
          // Keep the intended door yaw instead, after sending it to the server.
          await b.look(yaw, b.entity.pitch, true);
          await b.waitForTicks(1);
          signal.throwIfAborted();
          await equip(item);
        }
        const commit = beforeWrite && (await beforeWrite(signal));
        signal.throwIfAborted();
        if (
          !isAir(b.blockAt(point)?.name ?? null) ||
          b.blockAt(ref.position)?.stateId !== ref.stateId
        )
          throw Error("Placement site or reference changed");
        commit?.();
        if (facing) {
          const oriented = b as Bot & {
            _placeBlockWithOptions(
              reference: typeof ref,
              face: Vec3,
              options: { forceLook: "ignore"; swingArm: "right" },
            ): Promise<void>;
          };
          await oriented._placeBlockWithOptions(ref, side.face.scaled(-1), {
            forceLook: "ignore",
            swingArm: "right",
          });
        } else {
          await b.placeBlock(ref, side.face.scaled(-1));
        }
        await until(() => b.blockAt(point)?.name === item, 1500);
        return;
      } catch (e) {
        signal.throwIfAborted();
        if (beforeWrite) throw e;
        if (b.blockAt(point)?.name === item) return;
        if (
          !(e instanceof Error) ||
          !e.message.includes("Server refused to place")
        )
          throw e;
      } finally {
        if (interactive) b.setControlState("sneak", false);
      }
    }
    constraints.push(
      new pf.goals.GoalInvert(new pf.goals.GoalBlock(feet.x, feet.y, feet.z)),
    );
    await b.pathfinder.goto(new pf.goals.GoalCompositeAll(constraints));
    await b.waitForTicks(2);
  }
  throw Error("No reachable placement face after repositioning");
}
