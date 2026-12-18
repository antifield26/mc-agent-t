import {
  distance,
  inside,
  isAir,
  same,
  type MinecraftAdapter,
  type Pos,
  type Zone,
} from "../contracts.ts";
import { neighbours } from "./inspection.ts";
import { supportsWalking } from "./patrol.ts";
import type { Config } from "../config.ts";

export type GuideDestination = {
  at: Pos;
  kind: "feet" | "block" | "chest";
};
export const guideLimits = {
  distance: 48,
  duration: 90_000,
  wait: 30_000,
  lead: 4,
  regroup: 2.5,
  requestAge: 30_000,
  maxExpanded: 4096,
};
export const guideCost = (a: Pos, b: Pos) =>
  Math.abs(a.x - b.x) + Math.abs(a.y - b.y) + Math.abs(a.z - b.z);
export const routeCost = (trail: Pos[]) =>
  trail
    .slice(1)
    .reduce((total, point, i) => total + guideCost(trail[i], point), 0);
export const guideKey = (at: Pos) => [at.x, at.y, at.z].join(",");
const above = (p: Pos, n = 1) => ({ ...p, y: p.y + n });
// This is only a walking clearance test. Ground cover is never an empty
// placement cell, and a sand column must end on an observed solid base.
const clearAtFeet = (block: string | null) =>
  isAir(block) || block === "leaf_litter";
const maxSandDepth = 3;

export type Passage =
  | { state: "clear"; surface: string }
  | {
      state:
        | "unknown"
        | "restricted"
        | "danger"
        | "support"
        | "obstruction"
        | "clearance";
    };
export type Preference = (from: Pos, to: Pos) => boolean;
type Node = { at: Pos; cost: number; hits: number; previous?: Node };
const trail = (end: Node) => {
  const route = [];
  for (let n: Node | undefined = end; n; n = n.previous) route.push(n.at);
  return route.reverse();
};

// The pilot ledger protects structures against construction. Its exact
// vanilla spawn square is public on foot, as are the registered approach
// cells beside the communal chest. No write permit is granted here.
export function guideAccess(cfg: Config, radius?: number) {
  const center = cfg.pilot?.center,
    chest = cfg.chest;
  const publicChest =
    chest &&
    chest.world === cfg.world &&
    chest.dimension === cfg.patrol?.zone.dimension
      ? chest.at
      : undefined;
  return {
    center,
    radius,
    chest: publicChest,
    entrance:
      cfg.patrol?.routes
        .flatMap((r) => r.points)
        .filter(
          (p) =>
            publicChest &&
            p.y === publicChest.y &&
            Math.max(
              Math.abs(p.x - publicChest.x),
              Math.abs(p.z - publicChest.z),
            ) === 1,
        ) ?? [],
  };
}
type Access = ReturnType<typeof guideAccess>;
function spawnSquare(area: Zone, access?: Access) {
  const center = access?.center,
    radius = access?.radius;
  return (
    !!center &&
    !!radius &&
    area.dimension === "overworld" &&
    !area.circle &&
    area.min.y === -64 &&
    area.max.y === 319 &&
    area.min.x === center.x - radius &&
    area.max.x === center.x + radius &&
    area.min.z === center.z - radius &&
    area.max.z === center.z + radius
  );
}

// A map is valid for one observation only. An unknown block cannot certify a route.
export class GuideMap {
  private readonly adapter: MinecraftAdapter;
  private readonly zone: Zone;
  private readonly excluded: Zone[];
  private readonly hazards: Pos[];
  private readonly cells = new Map<string, Passage>();
  private readonly access?: Access;

  constructor(
    adapter: MinecraftAdapter,
    zone: Zone,
    excluded: Zone[],
    hazards: Pos[],
    access?: Access,
  ) {
    this.adapter = adapter;
    this.zone = zone;
    this.access = access;
    this.excluded = excluded.filter((area) => !spawnSquare(area, access));
    this.hazards = hazards;
  }

  allowed(at: Pos) {
    return (
      inside(at, this.zone) &&
      !this.excluded.some(
        (area) =>
          inside(at, area, this.zone.dimension) &&
          !this.publicApproach(area, at),
      )
    );
  }
  private publicApproach(area: Zone, at: Pos) {
    const c = this.access?.chest;
    return (
      !!c &&
      area.min.y === area.max.y &&
      inside(c, area, this.zone.dimension) &&
      !!this.access?.entrance.some((p) => same(p, at))
    );
  }
  targetAllowed(d: GuideDestination) {
    // A named chest is a landmark, never a walking cell. Recheck the actual
    // chest in landings() and require a separate, authorized standing cell.
    return (
      this.allowed(d.at) ||
      (d.kind === "chest" &&
        !!this.access?.chest &&
        same(this.access.chest, d.at) &&
        inside(d.at, this.zone))
    );
  }

  private observe(at: Pos): Passage {
    if (!this.allowed(at) || !this.allowed(above(at)))
      return { state: "restricted" };
    if (this.hazards.some((h) => distance(at, h) < 4))
      return { state: "danger" };
    const feet = this.adapter.blockAt(at);
    if (feet === null) return { state: "unknown" };
    if (!clearAtFeet(feet)) return { state: "obstruction" };
    const head = this.adapter.blockAt(above(at));
    if (head === null) return { state: "unknown" };
    if (!isAir(head)) return { state: "clearance" };
    for (let depth = 0; depth <= maxSandDepth; depth++) {
      const below = above(at, -1 - depth);
      if (
        this.excluded.some((area) => inside(below, area, this.zone.dimension))
      )
        return { state: "restricted" };
      const block = this.adapter.blockAt(below);
      if (block === null) return { state: "unknown" };
      if (block !== "sand")
        return supportsWalking(block)
          ? { state: "clear", surface: [feet, depth, block].join("/") }
          : { state: "support" };
    }
    return { state: "support" };
  }

  private cell(at: Pos) {
    const key = guideKey(at);
    const saved = this.cells.get(key);
    if (saved !== undefined) return saved;
    const observation = this.observe(at);
    this.cells.set(key, observation);
    return observation;
  }
  walkable(at: Pos) {
    return this.cell(at).state === "clear";
  }

  passage(from: Pos, to: Pos): Passage {
    if (
      Math.abs(from.y - to.y) > 1 ||
      Math.abs(from.x - to.x) + Math.abs(from.z - to.z) !== 1
    )
      return { state: "restricted" };
    const start = this.cell(from);
    if (start.state !== "clear") return start;
    const end = this.cell(to);
    if (end.state !== "clear") return end;
    if (from.y !== to.y) {
      const clearance = above(from.y < to.y ? from : to, 2);
      if (!this.allowed(clearance)) return { state: "restricted" };
      const block = this.adapter.blockAt(clearance);
      if (block === null) return { state: "unknown" };
      if (!isAir(block)) return { state: "clearance" };
    }
    return { state: "clear", surface: start.surface + ">" + end.surface };
  }
  step(from: Pos, to: Pos) {
    return this.passage(from, to).state === "clear";
  }
  // Only an escape may leave a burning cell. Even here require an observed
  // solid floor, level ground, permitted headroom and a normal dry landing.
  exit(from: Pos, to: Pos) {
    if (this.step(from, to)) return true;
    return (
      from.y === to.y &&
      guideCost(from, to) === 1 &&
      this.allowed(from) &&
      this.allowed(above(from)) &&
      ["fire", "soul_fire", "lava"].includes(
        this.adapter.blockAt(from) ?? "",
      ) &&
      isAir(this.adapter.blockAt(above(from))) &&
      !this.excluded.some((area) =>
        inside(above(from, -1), area, this.zone.dimension),
      ) &&
      supportsWalking(this.adapter.blockAt(above(from, -1))) &&
      this.walkable(to)
    );
  }

  landings(destination: GuideDestination) {
    const { at, kind } = destination;
    if (!this.targetAllowed(destination)) return [];
    if (kind === "chest") {
      if (this.adapter.blockAt(at) !== "chest") return [];
      return neighbours(at).filter((p) => this.walkable(p));
    }
    if (kind === "feet") return this.walkable(at) ? [at] : [];
    // A marker on the floor denotes the walking cell above it. Tall landmarks
    // may instead have a safe approach at the same level.
    if (!this.adapter.blockAt(at) || isAir(this.adapter.blockAt(at))) return [];
    if (this.walkable(above(at))) return [above(at)];
    return neighbours(at).filter((p) => this.walkable(p));
  }

  // A bounded A* search. Integer cost buckets include both horizontal and
  // vertical cell crossings. A partial route is never offered to a companion.
  route(
    from: Pos,
    ends: Pos[],
    budget: number,
    prefer?: Preference,
    allowStep?: (at: Pos) => boolean,
  ): Pos[] | undefined {
    budget = Math.floor(budget);
    if (!ends.length || !this.walkable(from) || budget < 0) return;
    const estimate = (p: Pos) =>
      Math.min(...ends.map((end) => guideCost(end, p)));
    const first = estimate(from);
    if (first > budget) return;
    // With hints, process equal f-scores in ascending cost. Every possible
    // predecessor then runs before its successor, including a higher step.
    // A familiar detour can never beat a shorter confirmed path.
    const buckets: Node[][][] = Array.from({ length: budget + 1 }, () => []);
    const origin = { at: from, cost: 0, hits: 0 };
    const seen = new Map<string, Node>([[guideKey(from), origin]]);
    let expanded = 0;
    buckets[first][0] = [origin];
    for (let rank = first; rank <= budget; rank++) {
      let best: Node | undefined;
      for (const group of buckets[rank])
        for (const node of group ?? []) {
          if (node !== seen.get(guideKey(node.at))) continue;
          if (++expanded > guideLimits.maxExpanded) return best && trail(best);
          if (ends.some((end) => same(node.at, end))) {
            if (!prefer) return trail(node);
            if (!best || node.hits > best.hits) best = node;
            continue;
          }
          for (const side of neighbours(node.at)) {
            for (const dy of [0, 1, -1]) {
              const at = above(side, dy),
                key = guideKey(at);
              const cost = node.cost + 1 + Math.abs(dy);
              const prior = seen.get(key);
              if (
                prior &&
                (prior.cost < cost || (!prefer && prior.cost === cost))
              )
                continue;
              const priority = cost + estimate(at);
              if (
                priority > budget ||
                (allowStep && !allowStep(at)) ||
                !this.step(node.at, at)
              )
                continue;
              const hits = node.hits + (prefer?.(node.at, at) ? 1 : 0);
              if (prior?.cost === cost && prior.hits >= hits) continue;
              const next = { at, cost, hits, previous: node };
              seen.set(key, next);
              (buckets[priority][prefer ? cost : 0] ??= []).push(next);
            }
          }
        }
      if (best) return trail(best);
    }
  }
}
