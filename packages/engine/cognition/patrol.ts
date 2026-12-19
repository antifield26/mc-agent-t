import { createHash } from "node:crypto";
import type { PatrolPolicy } from "../config.ts";
import {
  distance,
  edibleCount,
  foods,
  inside,
  isAir,
  same,
  type Goal,
  type Maintenance,
  type MinecraftAdapter,
  type Pos,
  type World,
} from "../contracts.ts";

export const policyVersion = (policy: PatrolPolicy) =>
  createHash("sha256").update(JSON.stringify(policy)).digest("hex");
export const foodStock = (w: World) =>
  foods.reduce((n, item) => n + edibleCount(w, item), 0);
const support = new Set([
  "stone",
  "dirt",
  "grass_block",
  "cobblestone",
  "oak_planks",
  "deepslate",
  "smooth_stone",
  "stone_bricks",
  "andesite",
  "granite",
  "diorite",
]);
const offset = (p: Pos, dy: number): Pos => ({ ...p, y: p.y + dy });
export const supportsWalking = (block: string | null) =>
  support.has(block ?? "");
export type Candidate = Maintenance & {
  trigger: "blocked" | "review" | "food";
};

export function reserved(item: string, goals: readonly Goal[]) {
  let amount = 0;
  for (const g of goals) {
    if (g.state === "queued" || g.state === "running" || g.state === "paused") {
      if (
        g.assistance?.attempted &&
        !g.assistance.received &&
        g.assistance.item === item
      )
        amount++;
      if (g.maintenance?.stage === "attempted" && g.maintenance.item === item)
        return Infinity;
      if (
        g.maintenance?.plan?.entries.some(
          (e) => e.state === "pending" && Object.hasOwn(e.before, item),
        )
      )
        return Infinity;
      if (
        g.order &&
        g.order.item === item &&
        (g.order.reserved || g.state === "queued" || g.state === "running")
      )
        amount += g.order.count;
      if (item === "oak_log" && g.restock) amount += g.restock.allocated;
      if (item === "torch" && g.shelter?.torchHandoff) amount++;
      if (
        g.shelter?.started &&
        [
          "torch",
          "cobblestone",
          "oak_log",
          "oak_planks",
          "stick",
          "coal",
          "wooden_pickaxe",
        ].includes(item)
      )
        return Infinity;
    }
  }
  return amount;
}

// A write with an uncertain outcome continues to use the original limit.
export function dutyBudget(
  policy: PatrolPolicy,
  kind: Candidate["kind"],
  goals: readonly Goal[],
  limits = policy.limits,
) {
  const prior = goals.filter(
    (g) =>
      g.world === policy.world &&
      g.maintenance?.policy === policy.id &&
      g.maintenance.kind === kind,
  );
  const cap =
    limits[
      kind === "food"
        ? "berryBushes"
        : kind === "road"
          ? "cobblestone"
          : "torch"
    ];
  return {
    prior,
    remaining:
      cap - prior.filter((g) => g.maintenance!.stage !== "planned").length,
  };
}

// Coordinates are identified from the authorized walking route; no new area can be supplied by a model.
export function survey(
  policy: PatrolPolicy,
  adapter: MinecraftAdapter,
  w: World,
  goals: readonly Goal[],
  lights: ReadonlyMap<string, number>,
  berries?: readonly Pos[],
  limits = policy.limits,
) {
  const options: Candidate[] = [];
  const budgets = new Map<Candidate["kind"], ReturnType<typeof dutyBudget>>();
  const seen = new Set<string>();
  const area = policy.zone,
    version = policyVersion(policy);
  if (
    !w.online ||
    w.danger ||
    w.dimension !== area.dimension ||
    w.world !== policy.world
  )
    return options;
  const air = (p: Pos) => isAir(adapter.blockAt(p));
  const solid = (p: Pos) => support.has(adapter.blockAt(p) ?? "");
  const headroom = (p: Pos) => air(p) && air(offset(p, 1));
  const occupied = (p: Pos) =>
    w.entities.some((e) => e.kind !== "object" && distance(e.at, p) < 1.25);
  const add = (
    kind: Candidate["kind"],
    at: Pos,
    check: Pos,
    walk: Pos[],
    trigger: Candidate["trigger"],
    observation: string,
  ) => {
    const item =
      kind === "food"
        ? "sweet_berries"
        : kind === "road"
          ? "cobblestone"
          : "torch";
    const key = kind + "/" + [at.x, at.y, at.z].join(",");
    if (seen.has(key)) return;
    const budget = budgets.get(kind) ?? dutyBudget(policy, kind, goals, limits);
    budgets.set(kind, budget);
    if (budget.remaining <= 0) return;
    const { prior } = budget;
    if (
      prior.some(
        (g) =>
          (g.maintenance!.key === key ||
            (kind === "light" &&
              same(g.maintenance!.check, check) &&
              ["paused", "queued", "running"].includes(g.state))) &&
          (["paused", "queued", "running"].includes(g.state) ||
            (g.maintenance!.observation === observation &&
              (g.state === "failed" || g.state === "cancelled") &&
              Date.now() - g.updated < 60000)),
      )
    )
      return;
    if (kind === "road" && (w.inventory[item] ?? 0) <= reserved(item, goals))
      return;
    seen.add(key);
    options.push({
      policy: policy.id,
      policyVersion: version,
      key,
      kind,
      at,
      check,
      walk,
      trigger,
      item,
      stage: "planned",
      observation,
    });
  };
  if (
    policy.supplyZone &&
    foodStock(w) < policy.foodReserve &&
    limits.berryBushes > 0
  ) {
    const ready = (p: Pos) => !occupied(p) && adapter.ripeBerry?.(p) === true;
    const found = berries ?? [
      adapter.find("sweet_berry_bush", policy.supplyZone, [], ready),
    ];
    for (const at of found)
      if (at && inside(at, policy.supplyZone, w.dimension) && ready(at))
        add("food", at, at, [], "food", "口粮 " + foodStock(w));
  }
  for (const route of policy.routes) {
    for (const [i, p] of route.points.entries()) {
      if (distance(w.at, p) > 48 || !headroom(p)) continue;
      const ground = offset(p, -1),
        from = route.points[i - 1],
        to = route.points[i + 1];
      if (
        route.repairs.includes("road") &&
        from &&
        to &&
        inside(ground, area) &&
        air(ground) &&
        solid(offset(ground, -1)) &&
        !occupied(ground) &&
        headroom(from) &&
        headroom(to) &&
        solid(offset(from, -1)) &&
        solid(offset(to, -1))
      ) {
        // A two-level ascent cannot be walked directly without the intermediate step.
        // A loaded one-cell depression with a walkable alternative is a periodic review candidate.
        const blocked = Math.abs(to.y - from.y) === 2;
        add(
          "road",
          ground,
          p,
          [from, p, to],
          blocked ? "blocked" : "review",
          route.name + (blocked ? " · 两格高差" : " · 通路有一格凹陷"),
        );
      }
      if (
        !route.repairs.includes("light") ||
        !solid(ground) ||
        options.some((c) => c.kind === "light" && distance(c.check, p) <= 2)
      )
        continue;
      const light = lights.get(JSON.stringify(p));
      if (light === undefined || light >= policy.minLight) continue;
      for (const [dx, dz] of [
        [1, 0],
        [-1, 0],
        [0, 1],
        [0, -1],
      ]) {
        const at = { x: p.x + dx, y: p.y, z: p.z + dz };
        if (
          !inside(at, area) ||
          !air(at) ||
          !solid(offset(at, -1)) ||
          occupied(at) ||
          route.points.some((cell) => same(cell, at))
        )
          continue;
        add("light", at, p, [], "blocked", route.name + " · 方块光 " + light);
        break;
      }
    }
  }
  return options;
}
