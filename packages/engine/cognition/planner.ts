import {
  distance,
  inside,
  parseAction,
  same,
  type Action,
  type Goal,
  type MinecraftAdapter,
  type Pos,
  type World,
  type Zone,
} from "../contracts.ts";
import { mining, recipes } from "./recipes.ts";
import { selector, sequence, type Plan } from "../runtime/behavior-tree.ts";
export type { Plan } from "../runtime/behavior-tree.ts";
export function baseBlocks(p: Pos) {
  const cells: { item: string; at: Pos }[] = [];
  const add = (x: number, y: number, z: number, item: string) =>
    cells.push({ at: { x: p.x + x, y: p.y + y, z: p.z + z }, item });
  add(1, 0, 1, "chest");
  const wall = (x: number, z: number) =>
    (x === 0 || x === 4 || z === 0 || z === 4) && !(x === 2 && z === 0);
  for (let x = 0; x < 5; x++)
    for (let z = 0; z < 5; z++) if (wall(x, z)) add(x, 0, z, "cobblestone");
  // Keep the foundation accessible as a step until the entire roof is supported.
  add(0, 1, 0, "oak_planks");
  for (let x = 0; x < 5; x++)
    for (let z = 0; z < 5; z++) add(x, 2, z, "oak_planks");
  for (let x = 0; x < 5; x++)
    for (let z = 0; z < 5; z++)
      if (wall(x, z) && (x !== 0 || z !== 0)) add(x, 1, z, "oak_planks");
  add(2, 0, 0, "oak_door");
  return cells;
}
const air = (n: string | null) => n === "air" || n === "cave_air";
export function roomToCollect(adapter: MinecraftAdapter, at: Pos) {
  const topOpen = air(adapter.blockAt({ ...at, y: at.y + 1 }));
  for (const [dx, dz] of [
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1],
  ]) {
    const side = { x: at.x + dx, y: at.y, z: at.z + dz };
    const sideOpen = air(adapter.blockAt(side));
    if (!sideOpen && !topOpen) continue;
    // A side opening or an exposed floor needs room for the miner's feet and head.
    for (const y of sideOpen ? [at.y - 1, at.y] : [at.y + 1]) {
      if (
        air(adapter.blockAt({ ...side, y })) &&
        air(adapter.blockAt({ ...side, y: y + 1 }))
      )
        return true;
    }
  }
  return false;
}
export function orderCollectionSource(
  adapter: MinecraftAdapter,
  item: "oak_log" | "cobblestone",
  zone?: Zone,
  skip: Pos[] = [],
  reachable?: (p: Pos) => boolean,
) {
  for (const block of mining[item]) {
    const at = adapter.find(
      block,
      zone,
      skip,
      (p) => roomToCollect(adapter, p) && (!reachable || reachable(p)),
    );
    if (at) return { block, at };
  }
}
const ground = new Set([
  "grass_block",
  "stone",
  "dirt",
  "cobblestone",
  "sand",
  "gravel",
  "oak_planks",
]);
export function site(adapter: MinecraftAdapter, w: World, zone?: Zone): Pos {
  for (let r = 3; r <= 9; r++)
    for (const [dx, dz] of [
      [r, 0],
      [-r - 4, 0],
      [0, r],
      [0, -r - 4],
    ]) {
      const p = { x: w.at.x + dx, y: w.at.y, z: w.at.z + dz };
      if (
        !inside(p, zone, w.dimension) ||
        !inside({ x: p.x + 4, y: p.y + 2, z: p.z + 4 }, zone)
      )
        continue;
      if (
        w.entities.some(
          (e) =>
            e.name !== "item" &&
            e.at.x >= p.x - 1 &&
            e.at.x <= p.x + 5 &&
            e.at.z >= p.z - 1 &&
            e.at.z <= p.z + 5 &&
            e.at.y >= p.y - 1 &&
            e.at.y <= p.y + 2,
        )
      )
        continue;
      let clear = true;
      for (let x = 0; x < 5 && clear; x++)
        for (let z = 0; z < 5 && clear; z++) {
          const cell = { x: p.x + x, y: p.y - 1, z: p.z + z };
          clear = ground.has(adapter.blockAt(cell) ?? "");
          for (let y = 0; y < 3 && clear; y++)
            clear = air(adapter.blockAt({ ...cell, y: p.y + y }));
        }
      if (clear) return p;
    }
  throw Error("No observed flat 5×5 site in work zone");
}
// Keep the planner's four-block limit. At the edge of a cell the actual
// feet can already be outside the adapter's interaction range.
export function nearStation(adapter: MinecraftAdapter, from: Pos, at: Pos) {
  return distance(from, at) <= 4 && adapter.stationInReach(at);
}

export function next(
  g: Goal,
  w: World,
  adapter: MinecraftAdapter,
  zone?: Zone,
  preferredTool?: string,
  skip: Pos[] = [],
  orderWork?: { craft: boolean; table?: Pos; requireStation: boolean },
): Plan {
  const action = (a: Action): Plan => ({ action: a });
  function utilityBlock(item: string): Plan | undefined {
    const existing = adapter.find(item, zone);
    if (existing) {
      if (!nearStation(adapter, w.at, existing))
        return action({ id: "moveTo", args: { at: existing } });
      return;
    }
    if (!(w.inventory[item] > 0)) return obtain(item, 1);
    for (let r = 1; r <= 4; r++)
      for (const [dx, dz] of [
        [r, 0],
        [0, r],
        [-r, 0],
        [0, -r],
      ]) {
        const at = { x: w.at.x + dx, y: w.at.y, z: w.at.z + dz };
        if (
          g.anchor &&
          at.x >= g.anchor.x &&
          at.x <= g.anchor.x + 4 &&
          at.z >= g.anchor.z &&
          at.z <= g.anchor.z + 4
        )
          continue;
        if (
          inside(at, zone, w.dimension) &&
          air(adapter.blockAt(at)) &&
          ground.has(adapter.blockAt({ ...at, y: at.y - 1 }) ?? "")
        )
          return action({ id: "placeBlock", args: { item, at } });
      }
    throw Error("No observed clear placement surface");
  }
  function obtain(item: string, count: number, forceCraft = false): Plan {
    if (!forceCraft && (w.inventory[item] ?? 0) >= count)
      return { done: item + " × " + w.inventory[item] };
    if (item === "iron_ingot") {
      const furnace = utilityBlock("furnace");
      if (furnace) return furnace;
      for (const k of ["raw_iron", "coal"])
        if (!w.inventory[k]) return obtain(k, 1);
      return action({ id: "smeltIron", args: {} });
    }
    const recipe = Object.hasOwn(recipes, item) ? recipes[item] : undefined;
    if (recipe) {
      if (recipe.table) {
        if (orderWork?.requireStation || orderWork?.table) {
          const at = orderWork.table;
          if (
            !at ||
            !inside(at, zone, w.dimension) ||
            adapter.blockAt(at) !== "crafting_table"
          )
            throw Error("待核对 · 授权工作台不可用");
          if (!nearStation(adapter, w.at, at))
            return action({ id: "moveTo", args: { at } });
        } else {
          const plan = utilityBlock("crafting_table");
          if (plan) return plan;
        }
      }
      for (const [part, n] of Object.entries(recipe.needs))
        if ((w.inventory[part] ?? 0) < n) return obtain(part, n);
      return action({
        id: "craftItem",
        args: {
          item,
          ...(recipe.table && orderWork?.table
            ? { table: orderWork.table }
            : {}),
        },
      });
    }
    const blocks = Object.hasOwn(mining, item)
      ? mining[item as keyof typeof mining]
      : undefined;
    if (!blocks) throw Error("No acquisition method for " + item);
    if (["cobblestone", "coal", "raw_iron"].includes(item)) {
      const tools =
        item === "raw_iron"
          ? ["iron_pickaxe", "stone_pickaxe"]
          : ["iron_pickaxe", "stone_pickaxe", "wooden_pickaxe"];
      const tool =
        preferredTool &&
        tools.includes(preferredTool) &&
        w.inventory[preferredTool] > 0
          ? preferredTool
          : tools.find((t) => w.inventory[t] > 0);
      if (!tool) return obtain(tools.at(-1)!, 1);
      if (w.equipment.hand !== tool)
        return action({ id: "equipItem", args: { item: tool } });
    }
    if (g.order && (item === "oak_log" || item === "cobblestone")) {
      const source = orderCollectionSource(adapter, item, zone, skip);
      if (source) return action({ id: "collectBlock", args: source });
      throw Error("No observed " + blocks.join("/") + " in work zone");
    }
    const collect = selector(
      blocks.map((block) => () => {
        const at = adapter.find(block, zone, skip);
        if (at) return action({ id: "collectBlock", args: { block, at } });
      }),
    )();
    if (collect) return collect;
    throw Error("No observed " + blocks.join("/") + " in work zone");
  }
  const i = g.intent;
  if (i.kind === "prefer_tool") return { done: "已记录工具偏好 " + i.item };
  if (i.kind === "stone_kit") {
    const tools = [
      "stone_pickaxe",
      "stone_shovel",
      "stone_axe",
      "stone_hoe",
      "stone_sword",
    ];
    const kit = sequence(
      tools.map((item) => () => obtain(item, 1)),
      "Full stone tool set verified",
    )();
    if (!kit) throw Error("Cannot obtain required tools");
    return kit;
  }
  if (i.kind === "mark") return { done: i.label };
  if (i.kind === "base") {
    if (!g.anchor) throw Error("Missing base site");
    const remaining = baseBlocks(g.anchor).filter(
      (cell) => adapter.blockAt(cell.at) !== cell.item,
    );
    const required: Record<string, number> = {};
    for (const cell of remaining) {
      if (!air(adapter.blockAt(cell.at)))
        throw Error("Site changed or unloaded");
      required[cell.item] = (required[cell.item] ?? 0) + 1;
    }
    for (const [item, count] of Object.entries(required))
      if ((w.inventory[item] ?? 0) < count) return obtain(item, count);
    return remaining.length
      ? action({ id: "placeBlock", args: remaining[0] })
      : { done: "Survival shelter, door and chest verified" };
  }
  if (i.kind === "obtain") return obtain(i.item, i.count, orderWork?.craft);
  if (i.kind === "routine") throw Error("Routine requires a published version");
  if (g.steps) return { done: "Skill verified" };
  return action(parseAction(i.skill, i.args));
}
export function knownBlock(a: MinecraftAdapter, p: Pos) {
  return a.blockAt(p) !== null;
}
export const near = (a: Pos, b: Pos) => same(a, b) || distance(a, b) <= 2.5;
