import {
  distance,
  same,
  type Goal,
  type Pos,
  type World,
} from "../contracts.ts";
import { foodStock } from "./patrol.ts";
import {
  guideCost,
  guideKey,
  type GuideMap,
  type Preference,
} from "./guide-path.ts";
import { neighbours } from "./inspection.ts";

export const careLimits = {
  warning: 9,
  hot: 1.5,
  retreat: 12,
  retreatMs: 15000,
  clearMs: 4000,
  supply: 24,
  supplyMs: 20000,
  nearby: 8,
};
const hostile = new Set([
  "zombie",
  "skeleton",
  "creeper",
  "spider",
  "cave_spider",
  "witch",
  "warden",
  "drowned",
  "husk",
  "stray",
  "blaze",
  "pillager",
  "vindicator",
  "ravager",
  "zombie_villager",
  "bogged",
  "silverfish",
  "vex",
  "evoker",
  "wither_skeleton",
  "phantom",
  "wither",
  "ghast",
  "breeze",
  "zoglin",
  "hoglin",
  "magma_cube",
]);
export const hostileMob = (kind: string, name?: string) =>
  kind !== "player" && !!name && hostile.has(name);
export const burning = new Set(["fire", "soul_fire", "lava"]);

export type Threat = {
  at: Pos;
  reach: number;
  cause: "敌对生物" | "火源或熔岩";
};
export function threats(w: World): Threat[] {
  const mobs =
    w.hostiles ??
    w.entities.filter((e) => hostileMob(e.kind, e.name)).map((e) => e.at);
  const heat = w.hazards.filter((p) => !mobs.some((m) => same(p, m)));
  return [
    ...mobs.map((at) => ({
      at,
      reach: careLimits.warning,
      cause: "敌对生物" as const,
    })),
    ...heat.map((at) => ({
      at,
      reach: careLimits.hot,
      cause: "火源或熔岩" as const,
    })),
  ];
}
export const exposed = (at: Pos, dangers: Threat[]) =>
  dangers.find((t) => distance(at, t.at) <= t.reach);

export function assess(w: World, target: number) {
  const stock = foodStock(w),
    hazards = threats(w),
    threat = exposed(w.at, hazards);
  return {
    stock,
    target,
    hazards,
    threat,
    hurt: w.health <= 10,
    hungry: w.food <= 6,
    needsFood: w.food <= 16 || (w.health < 18 && w.food < 20),
    short: stock < target,
    limited: stock < target || w.food < 14 || w.health < 16,
  };
}

// Require actual improvement in the smallest margin. Never approach another
// hazard already inside its warning distance or cross a new warning boundary.
export function safer(from: Pos, to: Pos, threats: Threat[]) {
  let before = Infinity,
    after = Infinity;
  for (const t of threats) {
    const a = distance(from, t.at) - t.reach,
      b = distance(to, t.at) - t.reach;
    if (b <= 0 && (a > 0 || b < a)) return false;
    before = Math.min(before, a);
    after = Math.min(after, b);
  }
  return before <= 0 && after > before;
}

type Escape = {
  at: Pos;
  first: Pos;
  known: boolean;
  cost: number;
  margin: number;
};
// Look ahead for dead ends. Rank complete escapes before partial progress.
// Prefer a rechecked familiar first step if it leads out within this budget.
export function escapeStep(
  map: GuideMap,
  origin: Pos,
  threats: Threat[],
  budget: number,
  familiar?: Preference,
) {
  const open: Escape[] = [];
  const seen = new Map<string, number>();
  let best: Escape | undefined;
  const expand = (from: Pos, parent?: Escape) => {
    for (const side of neighbours(from))
      for (const dy of [0, 1, -1]) {
        const at = { ...side, y: side.y + dy },
          known = parent?.known ?? !!familiar?.(from, at),
          key = guideKey(at) + (known ? "/known" : "");
        const cost = (parent?.cost ?? 0) + guideCost(from, at);
        if (
          cost > budget ||
          (seen.get(key) ?? Infinity) <= cost ||
          !safer(from, at, threats)
        )
          continue;
        if (!(parent ? map.step(from, at) : map.exit(from, at))) continue;
        const margin = Math.min(
          ...threats.map((t) => distance(at, t.at) - t.reach),
        );
        const next = {
          at,
          first: parent?.first ?? at,
          known,
          cost,
          margin,
        };
        seen.set(key, cost);
        open.push(next);
      }
  };
  expand(origin);
  for (let n = 0; n < open.length && n < 512; n++) {
    const step = open[n];
    if (step.margin > 0) {
      if (
        !best ||
        best.margin <= 0 ||
        (step.known && !best.known) ||
        (step.known === best.known && step.cost < best.cost)
      )
        best = step;
      continue;
    }
    if (
      best &&
      best.margin > 0 &&
      (best.known || !step.known) &&
      step.cost >= best.cost
    )
      continue;
    if (
      !best ||
      step.margin > best.margin ||
      (step.margin === best.margin && step.known && !best.known)
    )
      best = step;
    expand(step.at, step);
  }
  return best;
}

export function destination(g: Goal, chest?: Pos): Pos | undefined {
  if (g.order) return g.order.chest.at;
  if (g.restock) return chest;
  if (g.maintenance) return g.maintenance.at;
  if (g.intent.kind === "single" && g.intent.skill === "moveTo") {
    const p = g.intent.args.at as Pos | undefined;
    if (p && [p.x, p.y, p.z].every(Number.isSafeInteger)) return p;
  }
}

// Reconciliation is always allowed to read the original receipt. A prepared
// delivery may finish nearby, but gathering, building and guiding must wait.
export function nearbyWork(g: Goal, w: World, origin: Pos, chest?: Pos) {
  if (g.order?.attempted || g.restock?.attempt !== undefined) return true;
  const at = destination(g, chest);
  if (
    at &&
    (guideCost(w.at, at) > careLimits.nearby ||
      guideCost(origin, at) > careLimits.nearby)
  )
    return false;
  if (g.order)
    return (
      !g.dialogue?.fresh && (w.inventory[g.order.item] ?? 0) >= g.order.count
    );
  if (g.restock) return !!at && (w.inventory.oak_log ?? 0) > 0;
  if (g.maintenance)
    return g.maintenance.kind === "food" || g.maintenance.stage !== "planned";
  if (
    g.guide ||
    g.assistance ||
    g.shelter ||
    g.inspectRoute ||
    g.actor === "route-inspection"
  )
    return false;
  return (
    g.intent.kind === "mark" ||
    g.intent.kind === "prefer_tool" ||
    (g.intent.kind === "single" &&
      ([
        "getInventory",
        "getStatus",
        "observeWorld",
        "findBlock",
        "equipItem",
        "eatFood",
        "stopAllActions",
      ].includes(g.intent.skill) ||
        (g.intent.skill === "moveTo" && !!at)))
  );
}
