import { guideCost, guideKey, type GuideMap } from "./guide-path.ts";
import { neighbours } from "./inspection.ts";
import { assess, careLimits, exposed } from "./survival.ts";
import {
  inside,
  same,
  type MinecraftAdapter,
  type Pos,
  type World,
  type Zone,
} from "../contracts.ts";

// The anchor is fixed for the entire shortage. Count vertical crossings and
// never use successive harvests to extend the short-errand radius.
export function visibleBerries(
  adapter: MinecraftAdapter,
  at: Pos,
  anchor: Pos,
  supply: Zone,
) {
  const found: Pos[] = [];
  const n = careLimits.nearby;
  for (let dx = -n; dx <= n; dx++)
    for (let dz = Math.abs(dx) - n; dz <= n - Math.abs(dx); dz++) {
      const height = n - Math.abs(dx) - Math.abs(dz);
      for (let dy = -height; dy <= height; dy++) {
        const p = { x: at.x + dx, y: at.y + dy, z: at.z + dz };
        if (
          inside(p, supply) &&
          guideCost(p, anchor) <= n &&
          adapter.blockAt(p) === "sweet_berry_bush" &&
          adapter.ripeBerry?.(p)
        )
          found.push(p);
      }
    }
  return found;
}

export type Pick = { bush: Pos; path: Pos[]; cost: number; reused: boolean };
type Landing = { at: Pos; cost: number; parent?: Landing };

// A harvested stack can roll beyond automatic pickup range. At most turn
// one corner of this bush, spending what remains of the original errand.
export function berryPickupPath(
  map: GuideMap,
  w: World,
  bush: Pos,
  drop: Pos,
  supply: Zone,
  anchor: Pos,
  spent: number,
) {
  const { hazards, hurt, threat } = assess(w, 4);
  const { nearby } = careLimits;
  const origin = w.at;
  const cell = {
    x: Math.floor(drop.x),
    y: Math.floor(drop.y),
    z: Math.floor(drop.z),
  };
  const allowed = (p: Pos) =>
    inside(p, supply, w.dimension) &&
    map.allowed(p) &&
    guideCost(anchor, p) <= nearby &&
    !exposed(p, hazards) &&
    !w.entities.some(
      (e) =>
        e.kind !== "object" &&
        !(e.kind === "other" && e.name === "item") &&
        same(e.at, p),
    );
  if (
    w.danger ||
    hurt ||
    threat ||
    !Number.isSafeInteger(spent) ||
    spent < 0 ||
    spent + 2 > nearby ||
    cell.y !== bush.y ||
    origin.y !== bush.y ||
    guideCost(origin, bush) !== 1 ||
    !allowed(origin) ||
    !allowed(bush) ||
    !allowed(cell)
  )
    return;
  const gap = (p: Pos) =>
    Math.max(Math.abs(p.x + 0.5 - drop.x), Math.abs(p.z + 0.5 - drop.z));
  const sides = neighbours(bush).filter(
    (p) => p.x !== origin.x && p.z !== origin.z && gap(p) <= 1.2,
  );
  for (const end of sides.sort((a, b) => gap(a) - gap(b))) {
    const corner = {
      x: origin.x + end.x - bush.x,
      y: origin.y,
      z: origin.z + end.z - bush.z,
    };
    if (
      allowed(corner) &&
      allowed(end) &&
      map.step(origin, corner) &&
      map.step(corner, end)
    )
      return [origin, corner, end];
  }
}

// One bounded flood for all ripe bushes. Inspect the entire winning distance
// bucket before applying a memory tie break. Standing in a bush is unsafe.
export function berryRoute(
  map: GuideMap,
  adapter: MinecraftAdapter,
  w: World,
  anchor: Pos,
  candidates: Pos[],
  proven: ReadonlySet<string> = new Set(),
): Pick | undefined {
  const { hazards } = assess(w, 4);
  const budget = careLimits.nearby;
  const valid = (p: Pos) =>
    guideCost(p, anchor) <= budget && !exposed(p, hazards);
  if (!candidates.length || !valid(w.at) || !map.walkable(w.at)) return;
  const targets = new Map<string, Pos[]>();
  for (const bush of candidates) {
    if (!valid(bush) || guideCost(w.at, bush) > budget || !map.allowed(bush))
      continue;
    for (const end of neighbours(bush)) {
      if (adapter.blockAt(end) !== "air") continue;
      const k = guideKey(end);
      const list = targets.get(k) ?? [];
      list.push(bush);
      targets.set(k, list);
    }
  }
  if (!targets.size) return;
  const levels: Landing[][] = Array.from({ length: budget + 1 }, () => []);
  const visited = new Map([[guideKey(w.at), 0]]);
  levels[0].push({ at: w.at, cost: 0 });
  for (const bucket of levels) {
    let best: Pick | undefined;
    for (const node of bucket) {
      const key = guideKey(node.at);
      if (visited.get(key) !== node.cost) continue;
      for (const bush of targets.get(key) ?? []) {
        if (w.entities.some((e) => e.kind !== "object" && same(e.at, node.at)))
          continue;
        const reused = proven.has(guideKey(bush));
        if (
          best &&
          (Number(best.reused) > Number(reused) ||
            (best.reused === reused && guideKey(best.bush) <= guideKey(bush)))
        )
          continue;
        const path: Pos[] = [];
        for (let p: Landing | undefined = node; p; p = p.parent)
          path.push(p.at);
        best = { bush, path: path.reverse(), cost: node.cost, reused };
      }
      if (best || node.cost === budget) continue;
      for (const side of neighbours(node.at))
        for (const dy of [0, 1, -1]) {
          const cost = node.cost + 1 + Math.abs(dy);
          if (cost > budget) continue;
          const at = { ...side, y: side.y + dy },
            next = guideKey(at);
          if (
            (visited.get(next) ?? Infinity) <= cost ||
            !valid(at) ||
            !map.step(node.at, at)
          )
            continue;
          visited.set(next, cost);
          levels[cost].push({ at, cost, parent: node });
        }
    }
    if (best) return best;
  }
}
