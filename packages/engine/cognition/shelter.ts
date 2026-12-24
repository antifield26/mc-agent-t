import {
  clearingBlock,
  distance,
  inside,
  isAir,
  same,
  type Action,
  type ClearingBlock,
  type DoorFacing,
  type MinecraftAdapter,
  type Pos,
  type World,
  type Zone,
} from "../contracts.ts";
import type { Plan } from "../runtime/behavior-tree.ts";
import { nearStation, roomToCollect } from "./planner.ts";
import { mining, recipes } from "./recipes.ts";

export const clearingBlocks = clearingBlock.options;
export type { ClearingBlock };
export type ShelterMaterial = "oak_planks" | "cobblestone";
export type ShelterSite = {
  id: string;
  anchor: Pos;
  facing: DoorFacing;
  clearing: { at: Pos; block: ClearingBlock }[];
  distance: number;
  pathLength?: number;
};
export type ShelterPlan = { site: ShelterSite; material: ShelterMaterial };
export type ShelterPolicy = {
  buildZone: Zone;
  supplyZone: Zone;
  clearingLimit: number;
  clearingBlocks: readonly ClearingBlock[];
};
export type ShelterProgress = {
  cleared: readonly Pos[];
  built: readonly { at: Pos; item: string }[];
  skippedSupply?: readonly Pos[];
  surfaceCoal?: boolean;
};

const facings: DoorFacing[] = ["north", "east", "south", "west"];
const supports = new Set([
  "grass_block",
  "stone",
  "dirt",
  "cobblestone",
  "sand",
  "gravel",
  "oak_planks",
]);
const key = ({ x, y, z }: Pos) => `${x},${y},${z}`;
const offset = (p: Pos, x: number, y: number, z: number): Pos => ({
  x: p.x + x,
  y: p.y + y,
  z: p.z + z,
});
type Orientation = Pick<ShelterSite, "anchor" | "facing">;
const point = (site: Orientation, x: number, y: number, z: number) => {
  switch (site.facing) {
    case "north":
      return offset(site.anchor, x, y, z);
    case "east":
      return offset(site.anchor, 4 - z, y, x);
    case "south":
      return offset(site.anchor, 4 - x, y, 4 - z);
    case "west":
      return offset(site.anchor, z, y, 4 - x);
  }
};
export const entrance = (site: Orientation) => point(site, 2, 0, -1);
const lightSample = (site: ShelterSite) => point(site, 2, 0, 2);
type Terrain = Pick<MinecraftAdapter, "blockAt">;
const supported = (adapter: Terrain, feet: Pos) =>
  supports.has(adapter.blockAt(offset(feet, 0, -1, 0)) ?? "");
const approachOpen = (adapter: Terrain, site: Orientation) => {
  const at = entrance(site);
  return (
    supported(adapter, at) &&
    isAir(adapter.blockAt(at)) &&
    isAir(adapter.blockAt(offset(at, 0, 1, 0)))
  );
};
const inFootprint = (at: Pos, anchor: Pos) =>
  at.x >= anchor.x &&
  at.x < anchor.x + 5 &&
  at.z >= anchor.z &&
  at.z < anchor.z + 5;
const occupied = (w: World, anchor: Pos) =>
  w.entities.some(
    (e) =>
      e.name !== "item" &&
      inFootprint(e.at, anchor) &&
      e.at.y >= anchor.y &&
      e.at.y <= anchor.y + 2,
  );

type Cell = Extract<Action, { id: "placeBlock" }>["args"];
export function shelterCells({ site, material }: ShelterPlan): Cell[] {
  const cells: Cell[] = [];
  const add = (x: number, y: number, z: number, item = material as string) =>
    cells.push({ at: point(site, x, y, z), item });
  const wall = (x: number, z: number) =>
    (x === 0 || x === 4 || z === 0 || z === 4) && (x !== 2 || z !== 0);
  // Place the torch while the entire interior is still accessible.
  add(1, 0, 1, "torch");
  for (let x = 0; x < 5; x++)
    for (let z = 0; z < 5; z++) if (wall(x, z)) add(x, 0, z);
  // Keep the far corner low as a step onto the upper wall.
  for (let x = 0; x < 5; x++)
    for (let z = 0; z < 5; z++)
      if (wall(x, z) && (x !== 4 || z !== 4)) add(x, 1, z);
  for (let x = 0; x < 5; x++) for (let z = 0; z < 5; z++) add(x, 2, z);
  add(4, 1, 4);
  cells.push({
    at: point(site, 2, 0, 0),
    item: "oak_door",
    facing: site.facing,
  });
  return cells;
}

function inspectSite(
  adapter: Terrain,
  w: World,
  anchor: Pos,
  policy: ShelterPolicy,
): ShelterSite["clearing"] | undefined {
  if (
    !inside(anchor, policy.buildZone, w.dimension) ||
    !inside(offset(anchor, 4, 2, 4), policy.buildZone, w.dimension) ||
    occupied(w, anchor)
  )
    return;
  const clearing: ShelterSite["clearing"] = [];
  for (let x = 0; x < 5; x++) {
    for (let z = 0; z < 5; z++) {
      if (!supported(adapter, offset(anchor, x, 0, z))) return;
      for (let y = 2; y >= 0; y--) {
        const at = offset(anchor, x, y, z);
        const current = adapter.blockAt(at);
        if (isAir(current)) continue;
        const allowed = policy.clearingBlocks.find((k) => k === current);
        if (!allowed || clearing.length >= policy.clearingLimit) return;
        clearing.push({ at, block: allowed });
      }
    }
  }
  return clearing.sort((a, b) => b.at.y - a.at.y);
}

export const surveyCounts = () => ({
  checked: 0,
  footprints: 0,
  entrances: 0,
  protected: 0,
  probes: 0,
  accepted: 0,
});
export type SurveyCounts = ReturnType<typeof surveyCounts>;

// Yield between terrain batches and individual pathfinder queries. The live
// driver lets presence, stop and hazard events run between these slices.
export function* shelterSurvey(
  adapter: MinecraftAdapter,
  w: World,
  policy: ShelterPolicy,
  stats: SurveyCounts,
  rejected: readonly string[] = [],
): Generator<void, ShelterSite[]> {
  if (!w.online || w.dimension !== policy.buildZone.dimension) return [];
  const anchors: Pos[] = [];
  const { min, max } = policy.buildZone;
  const radius = policy.buildZone.circle ? 48 : 18,
    height = policy.buildZone.circle ? 16 : 2;
  for (
    let y = Math.max(min.y, w.at.y - height);
    y <= Math.min(max.y - 2, w.at.y + height);
    y++
  )
    for (
      let x = Math.max(min.x, w.at.x - radius);
      x <= Math.min(max.x - 4, w.at.x + radius);
      x++
    )
      for (
        let z = Math.max(min.z, w.at.z - radius);
        z <= Math.min(max.z - 4, w.at.z + radius);
        z++
      ) {
        if (++stats.checked % 1024 === 0) yield;
        const at = { x, y, z };
        if (!inside(at, policy.buildZone) || !supported(adapter, at)) continue;
        const block = adapter.blockAt(at);
        if (isAir(block) || policy.clearingBlocks.some((b) => b === block))
          anchors.push(at);
      }
  anchors.sort(
    (a, b) =>
      distance(offset(a, 2, 0, 2), w.at) - distance(offset(b, 2, 0, 2), w.at),
  );

  const candidates: ShelterSite[] = [];
  const withClearing: { anchor: Pos; clearing: ShelterSite["clearing"] }[] = [];
  const overlaps = (anchor: Pos) =>
    candidates.some(
      (site) =>
        Math.abs(site.anchor.x - anchor.x) < 5 &&
        Math.abs(site.anchor.z - anchor.z) < 5,
    );
  // A distant entrance can require more than one short pathfinder slice.
  // Share the original time budget across the probes in each pass.
  const maxProbes = 24,
    sliceMs = 55;
  let probesLeft = maxProbes,
    searchMs = maxProbes * sliceMs;
  let visited = 0;
  let retried = false;
  for (const anchor of anchors) {
    if (++visited % 32 === 0) yield;
    if (overlaps(anchor)) continue;
    const clearing = inspectSite(adapter, w, anchor, policy);
    if (!clearing) continue;
    stats.footprints++;
    if (clearing.length) {
      withClearing.push({ anchor, clearing });
      continue;
    }
    yield* tryApproaches(anchor, clearing);
    if (candidates.length === 6 || (candidates.length && probesLeft <= 0))
      break;
  }
  if (!candidates.length) {
    probesLeft = maxProbes;
    searchMs = maxProbes * sliceMs;
    withClearing.sort((a, b) => a.clearing.length - b.clearing.length);
    for (const { anchor, clearing } of withClearing) {
      if (++visited % 8 === 0) yield;
      if (!overlaps(anchor)) yield* tryApproaches(anchor, clearing);
      if (candidates.length === 6 || probesLeft <= 0) break;
    }
  }
  return candidates.sort(
    (a, b) => a.clearing.length - b.clearing.length || a.distance - b.distance,
  );

  function* tryApproaches(anchor: Pos, clearing: ShelterSite["clearing"]) {
    if (probesLeft <= 0 || searchMs <= 0) return;
    const options = facings
      .map((facing): ShelterSite => {
        const site = {
          id: `${key(anchor)},${facing}`,
          anchor,
          clearing,
          facing,
          distance: 0,
        };
        site.distance = Math.round(distance(w.at, entrance(site)) * 10) / 10;
        return site;
      })
      .filter(
        (site) => !rejected.includes(site.id) && approachOpen(adapter, site),
      )
      .sort((a, b) => a.distance - b.distance);
    for (const site of options) {
      stats.entrances++;
      if (siteConflict(adapter, site)) {
        stats.protected++;
        continue;
      }
      if (adapter.observedPath) {
        const long = policy.buildZone.circle && site.distance > 24;
        // A single possible plot has at most four approaches. Use more
        // of the shared budget there, even while the pathfinder is cold.
        const slices = long ? 4 : anchors.length === 1 ? 3 : 1;
        let path: string | undefined;
        for (;;) {
          if (probesLeft <= 0 || searchMs <= 0) return;
          const timeout = Math.min(searchMs, sliceMs * slices);
          yield;
          if (!approachOpen(adapter, site) || siteConflict(adapter, site))
            break;
          const now = inspectSite(adapter, w, anchor, policy);
          if (
            !now ||
            now.length !== clearing.length ||
            now.some(
              ({ at, block }, i) =>
                !same(at, clearing[i].at) || block !== clearing[i].block,
            )
          )
            break;
          probesLeft--;
          stats.probes++;
          const start = performance.now();
          path = adapter.observedPath(entrance(site), false, true, timeout);
          const spent = performance.now() - start;
          searchMs -= Math.ceil(spent);
          if (searchMs <= 0) probesLeft = 0;
          // A cold search can spend its entire slice on the only entrance.
          // Yield before one more probe and charge both to the same budget.
          if (path || !long || retried || candidates.length || spent < timeout)
            break;
          retried = true;
        }
        if (!path) continue;
        const steps: unknown = JSON.parse(path);
        if (Array.isArray(steps)) site.pathLength = steps.length;
      }
      stats.accepted++;
      candidates.push(site);
      return;
    }
  }
}

export function observeShelterSites(
  adapter: MinecraftAdapter,
  w: World,
  policy: ShelterPolicy,
) {
  const search = shelterSurvey(adapter, w, policy, surveyCounts());
  for (;;) {
    const result = search.next();
    if (result.done) return result.value;
  }
}

export function siteConflict(adapter: MinecraftAdapter, site: Orientation) {
  if (!adapter.siteConflict) return;
  const door = entrance(site),
    a = site.anchor;
  return adapter.siteConflict(
    { x: Math.min(a.x, door.x), y: a.y, z: Math.min(a.z, door.z) },
    { x: Math.max(a.x + 4, door.x), y: a.y + 2, z: Math.max(a.z + 4, door.z) },
  );
}
// A 5 by 5 cabin, one cell for the entrance and the four-cell asset
// buffer. Use the same horizontal margin for an actual or prospective pad.
export const nearCabin = (at: Pos, anchor: Pos) =>
  Math.abs(at.x - anchor.x - 2) <= 7 && Math.abs(at.z - anchor.z - 2) <= 7;

// Tilling can destroy the only level patch even before an idle cabin has
// chosen a site. Look for one clear pad on the proposed bed's level. Prefer
// a disjoint pad on the next ring so a broad plain remains farmable. This is
// only a reason to avoid a cell, never a plan, path proof or review ticket.
export function gardenCabinSpace(
  adapter: MinecraftAdapter,
  w: World,
  policy: ShelterPolicy,
  bed: Pos,
) {
  const area = policy.buildZone;
  if (!adapter.siteConflict || bed.y < area.min.y || bed.y + 2 > area.max.y)
    return;
  // A temporary visitor should not make a viable pad disposable.
  const empty = { ...w, entities: [] };
  const clear = { ...policy, clearingLimit: 0 };
  // A block can belong to 25 overlapping footprints. Only reuse geometry
  // during this synchronous check, including when confirming a delayed sow.
  const cells = new Map<string, string | null>();
  const ground = {
    blockAt(p: Pos) {
      const id = key(p);
      const known = cells.get(id);
      if (known !== undefined) return known;
      const value = adapter.blockAt(p);
      cells.set(id, value);
      return value;
    },
  };
  let guards = 0;
  for (const r of [8, 0, 1, 2, 3, 4, 5, 6, 7]) {
    for (let x = -r; x <= r; ++x)
      for (let z = -r; z <= r; ++z) {
        if (Math.max(Math.abs(x), Math.abs(z)) !== r) continue;
        const anchor = offset(bed, x - 2, 0, z - 2);
        if (!inspectSite(ground, empty, anchor, clear)) continue;
        for (const facing of facings) {
          const site = { anchor, facing };
          if (!approachOpen(ground, site)) continue;
          if (!siteConflict(adapter, site)) return anchor;
          // Bound work near a protected facility. A rejected pad grants
          // nothing and must never block a whole shoreline.
          if (++guards >= 12) return;
        }
      }
  }
}

const supplyBlocks = ["oak_log", "stone", "cobblestone", "coal_ore"] as const;
function supply(
  adapter: MinecraftAdapter,
  block: (typeof supplyBlocks)[number],
  origin: Pos,
  policy: ShelterPolicy,
  skip: readonly Pos[] = [],
  surfaceCoal = false,
) {
  const excluded = [...skip];
  // Let a distant source use more of the same five-probe time budget.
  // A timeout is never proof of reachability.
  const sliceMs = 55,
    attempts = 5;
  let searchMs = attempts * sliceMs;
  const allowed = (at: Pos) =>
    (block === "oak_log" || roomToCollect(adapter, at)) &&
    (!surfaceCoal || block !== "coal_ore" || exposedCoal(adapter, at)) &&
    !adapter.siteConflict?.(at, at);
  let timedOut: Pos | undefined;
  for (let attempt = 0; attempt < attempts && searchMs > 0; attempt++) {
    const next = adapter.find(block, policy.supplyZone, excluded, allowed);
    // Only revisit a slow distant source when there are no alternatives.
    // A second probe must fit both original limits and prove the path.
    const at = next ?? timedOut;
    if (!at) return;
    if (!next && (adapter.blockAt(at) !== block || !allowed(at))) return;
    if (!adapter.observedPath) return at;
    const timeout = Math.min(
      searchMs,
      sliceMs * (distance(origin, at) > 10 ? 3 : 1),
    );
    const start = performance.now();
    if (adapter.observedPath(at, true, false, timeout)) return at;
    const spent = Math.ceil(performance.now() - start);
    searchMs -= spent;
    if (!next) return;
    if (timeout > sliceMs && spent >= timeout) timedOut = at;
    excluded.push(at);
  }
}
// A lighting wake-up must not infer access from underground blocks in a
// loaded chunk. Only a verified open column counts, even after re-planning.
export function exposedCoal(adapter: MinecraftAdapter, at: Pos) {
  if (adapter.blockAt(at) !== "coal_ore") return false;
  for (let y = at.y + 1; y <= 319; y++)
    if (!isAir(adapter.blockAt({ ...at, y }))) return false;
  return true;
}
export function observeShelterMaterials(
  adapter: MinecraftAdapter,
  w: World,
  policy: ShelterPolicy,
  skippedSupply: readonly Pos[] = [],
  needed: readonly string[] = supplyBlocks,
  surfaceCoal = false,
) {
  const sources = {} as Record<(typeof supplyBlocks)[number], Pos | null>;
  for (const block of supplyBlocks)
    sources[block] = needed.includes(block)
      ? (supply(adapter, block, w.at, policy, skippedSupply, surfaceCoal) ??
        null)
      : null;
  return { inventory: { ...w.inventory }, sources };
}

export function shelterTable(adapter: MinecraftAdapter, policy: ShelterPolicy) {
  return (
    adapter.find(
      "crafting_table",
      policy.buildZone,
      [],
      adapter.approvedTable,
    ) ??
    (adapter.approvedTable && policy.supplyZone !== policy.buildZone
      ? adapter.find(
          "crafting_table",
          policy.supplyZone,
          [],
          adapter.approvedTable,
        )
      : undefined)
  );
}

// Budget the complete unstarted wooden cabin. A door batch, pickaxe and
// sticks share planks with the walls. One log yields four planks.
export function cabinNeeds(inventory: World["inventory"], table: boolean) {
  const need = (item: string, count = 1) =>
    Math.max(0, count - (inventory[item] ?? 0));
  const torch = need("torch"),
    coal = torch && need("coal");
  const pick =
    coal &&
    ["wooden_pickaxe", "stone_pickaxe", "iron_pickaxe"].every((k) => need(k))
      ? 1
      : 0;
  const door = need("oak_door");
  const station = Number(!table && !!(door || pick));
  const sticks = Math.ceil(
    need("stick", torch + pick * 2) / recipes.stick.makes,
  );
  const tables = need("crafting_table", station);
  const requiredPlanks =
    55 +
    door * recipes.oak_door.needs.oak_planks +
    pick * recipes.wooden_pickaxe.needs.oak_planks +
    sticks * recipes.stick.needs.oak_planks +
    tables * recipes.crafting_table.needs.oak_planks;
  const planksPerLog = recipes.oak_planks.makes;
  const batches = Math.ceil(need("oak_planks", requiredPlanks) / planksPerLog);
  const logs = need("oak_log", batches);
  return {
    logs,
    coal,
    placement: 57 + station,
    torches: 1,
    crafts: door + torch + pick + sticks + tables + batches,
    preparation: {
      requiredPlanks,
      planksPerLog,
      plankBatches: batches,
      harvest: { oak_log: logs, coal_ore: coal },
    },
  };
}

function matchingDoor(adapter: MinecraftAdapter, site: ShelterSite) {
  const at = point(site, 2, 0, 0);
  const lower = adapter.doorAt(at);
  const upper = adapter.doorAt(offset(at, 0, 1, 0));
  return (
    lower?.facing === site.facing &&
    lower.half === "lower" &&
    upper?.facing === site.facing &&
    upper.half === "upper" &&
    upper.hinge === lower.hinge &&
    upper.open === lower.open
  );
}

export function checkShelterSite(
  plan: ShelterPlan,
  adapter: MinecraftAdapter,
  w: World,
  policy: ShelterPolicy,
  progress: ShelterProgress,
): string | undefined {
  const { site } = plan;
  const anchor = site.anchor;
  if (
    !w.online ||
    !inside(anchor, policy.buildZone, w.dimension) ||
    !inside(offset(anchor, 4, 2, 4), policy.buildZone, w.dimension)
  )
    return "施工区与当前世界不一致";
  const conflict = siteConflict(adapter, site);
  if (conflict) return conflict;
  if (occupied(w, anchor)) return "施工区内有玩家或实体";
  if (!approachOpen(adapter, site)) return "入口通道不可用";
  const built = new Map(progress.built.map(({ at, item }) => [key(at), item]));
  const cleared = new Set(progress.cleared.map(key));
  const clearing = new Map(
    site.clearing.map(({ at, block }) => [key(at), block]),
  );
  const door = point(site, 2, 0, 0);
  const doorBuilt = built.get(key(door)) === "oak_door";
  if (doorBuilt && !matchingDoor(adapter, site))
    return "门的状态与施工记录不符";
  for (let x = 0; x < 5; x++) {
    for (let z = 0; z < 5; z++) {
      if (!supported(adapter, offset(anchor, x, 0, z)))
        return "施工承托面已变化";
      for (let y = 0; y < 3; y++) {
        const at = offset(anchor, x, y, z);
        const expected = built.get(key(at));
        const seen = adapter.blockAt(at);
        if (expected) {
          if (seen !== expected) return "已建方块与施工记录不符";
          continue;
        }
        if (doorBuilt && same(at, offset(door, 0, 1, 0))) continue;
        if (isAir(seen)) continue;
        if (
          cleared.has(key(at)) ||
          !clearing.has(key(at)) ||
          seen !== clearing.get(key(at))
        )
          return "施工格出现未授权的变化";
      }
    }
  }
}

export function shelterComplete(
  plan: ShelterPlan,
  adapter: MinecraftAdapter,
  w: World,
  policy: ShelterPolicy,
  progress: ShelterProgress,
) {
  if (checkShelterSite(plan, adapter, w, policy, progress)) return false;
  const placed = new Set(progress.built.map(({ at }) => key(at)));
  const litCenter = (adapter.lightAt(lightSample(plan.site)) ?? 0) >= 8;
  // The center is two unobstructed steps from the verified emitting source.
  const torch = point(plan.site, 1, 0, 1);
  const litByTorch =
    adapter.blockAt(torch) === "torch" &&
    (adapter.lightAt(torch) ?? 0) >= 10 &&
    isAir(adapter.blockAt(point(plan.site, 1, 0, 2))) &&
    isAir(adapter.blockAt(lightSample(plan.site)));
  return (
    shelterCells(plan).every(({ at }) => placed.has(key(at))) &&
    matchingDoor(adapter, plan.site) &&
    (litCenter || litByTorch)
  );
}

export class ShelterBlocked extends Error {
  readonly kind: "site" | "materials" | "verify";
  constructor(kind: ShelterBlocked["kind"], message: string) {
    super(message);
    this.kind = kind;
  }
}

export function nextShelterAction(
  plan: ShelterPlan,
  adapter: MinecraftAdapter,
  w: World,
  policy: ShelterPolicy,
  progress: ShelterProgress,
): Plan {
  const conflict = checkShelterSite(plan, adapter, w, policy, progress);
  if (conflict) throw new ShelterBlocked("site", conflict);
  const built = new Set(progress.built.map(({ at }) => key(at)));
  const remaining = shelterCells(plan).filter(({ at }) => !built.has(key(at)));
  if (!remaining.length) {
    if (!shelterComplete(plan, adapter, w, policy, progress))
      throw new ShelterBlocked("verify", "尚未核实入口或室内人工照明");
    return { done: "已核实庇护所的墙、屋顶、可进出的门和室内照明" };
  }
  const cleared = new Set(progress.cleared.map(key));
  const pending = plan.site.clearing.filter(
    ({ at, block }) => !cleared.has(key(at)) && adapter.blockAt(at) === block,
  );
  if (progress.cleared.length + pending.length > policy.clearingLimit)
    throw new ShelterBlocked("site", "施工整地将超出剩余额度");

  const action = (a: Action): Plan => ({ action: a });
  function table(): Plan | Pos {
    const at = shelterTable(adapter, policy);
    if (at)
      return !nearStation(adapter, w.at, at)
        ? action({ id: "moveTo", args: { at } })
        : at;
    if (!w.inventory.crafting_table) return obtain("crafting_table", 1);
    for (let r = 1; r <= 5; r++)
      for (const [x, z] of [
        [r, 0],
        [-r, 0],
        [0, r],
        [0, -r],
      ]) {
        const at = offset(w.at, x, 0, z);
        if (
          !inside(at, policy.buildZone, w.dimension) ||
          inFootprint(at, plan.site.anchor) ||
          distance(at, entrance(plan.site)) < 2 ||
          !supported(adapter, at) ||
          !isAir(adapter.blockAt(at)) ||
          adapter.siteConflict?.(at, at)
        )
          continue;
        return action({
          id: "placeBlock",
          args: { at, item: "crafting_table" },
        });
      }
    throw new ShelterBlocked(
      "materials",
      "施工区内没有可用工作台或获准的放置位置",
    );
  }

  function obtain(item: string, count: number): Plan {
    const recipe = Object.hasOwn(recipes, item) ? recipes[item] : undefined;
    if (recipe) {
      for (const [part, needed] of Object.entries(recipe.needs))
        if ((w.inventory[part] ?? 0) < needed) return obtain(part, needed);
      if (!recipe.table) return action({ id: "craftItem", args: { item } });
      const station = table();
      if (!("x" in station)) return station;
      return action({ id: "craftItem", args: { item, table: station } });
    }
    const blocks = Object.hasOwn(mining, item)
      ? mining[item as keyof typeof mining].filter(
          (b): b is (typeof supplyBlocks)[number] =>
            supplyBlocks.some((allowed) => allowed === b),
        )
      : [];
    if (item === "cobblestone" || item === "coal") {
      const tools = ["iron_pickaxe", "stone_pickaxe", "wooden_pickaxe"];
      const chosen = tools.find((tool) => w.inventory[tool] > 0);
      if (!chosen) return obtain("wooden_pickaxe", 1);
      if (!tools.includes(w.equipment.hand) || !w.inventory[w.equipment.hand])
        return action({ id: "equipItem", args: { item: chosen } });
    }
    for (const block of blocks) {
      const at = supply(
        adapter,
        block,
        w.at,
        policy,
        progress.skippedSupply,
        progress.surfaceCoal,
      );
      if (at) return action({ id: "collectBlock", args: { at, block } });
    }
    throw new ShelterBlocked("materials", `授权采集点缺少 ${item} × ${count}`);
  }

  const needed: Record<string, number> = {};
  for (const { item } of remaining) needed[item] = (needed[item] ?? 0) + 1;
  for (const [item, count] of Object.entries(needed))
    if ((w.inventory[item] ?? 0) < count) return obtain(item, count);
  // Approach the surveyed entrance before asking the placement pathfinder
  // to find a visible face. The next action checks the site again on arrival.
  const door = entrance(plan.site);
  if (
    policy.buildZone.circle &&
    inside(door, policy.buildZone, w.dimension) &&
    distance(w.at, door) > 8
  )
    return action({ id: "moveTo", args: { at: door, exact: true } });
  if (pending.length)
    return action({ id: "clearShelterBlock", args: pending[0] });
  return action({ id: "placeBlock", args: remaining[0] });
}
