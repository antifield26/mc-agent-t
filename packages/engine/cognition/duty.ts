import { z } from "zod";
import type { Goal, Pos } from "../contracts.ts";
import { recipes } from "./recipes.ts";

export const abilities = [
  "harvest_log",
  "harvest_coal",
  "craft_planks",
  "craft_sticks",
  "craft_pick",
  "craft_torch",
  "place_torch",
] as const;
export type Ability = (typeof abilities)[number];
export const dutyProposal = z.strictObject({
  steps: z.array(z.enum(abilities)).max(12),
  success: z.literal("measured_target_light"),
  stop: z.string().min(1).max(160),
  reason: z.string().min(1).max(240),
});
export const products: Partial<Record<Ability, string>> = {
  craft_planks: "oak_planks",
  craft_sticks: "stick",
  craft_pick: "wooden_pickaxe",
  craft_torch: "torch",
};
export const resources = [
  "torch",
  "coal",
  "stick",
  "wooden_pickaxe",
  "stone_pickaxe",
  "iron_pickaxe",
  "diamond_pickaxe",
  "netherite_pickaxe",
  "oak_planks",
  "oak_log",
] as const;
export type Stock = Record<string, number>;
export type PlanningScene = {
  stock: Stock;
  remaining: { oak_log: number; coal: number };
  sources: { oak_log: Pos[]; coal: Pos[] };
  table?: Pos;
  allowed: Ability[];
};
export type Entry = {
  id: string;
  revision: number;
  step: Ability;
  before: Stock;
  at?: Pos;
  state: "pending" | "verified";
};
export type DutyPlan = {
  revision: number;
  steps: Ability[];
  index: number;
  source: "local" | "model";
  scene: string;
  expected: Stock;
  entries: Entry[];
  retryAt?: number;
};
export function harvestUsed(
  goals: Iterable<Goal>,
  world: string,
  policy: string,
  step: Ability,
) {
  let n = 0;
  for (const g of goals)
    if (g.world === world && g.maintenance?.policy === policy)
      n +=
        g.maintenance.plan?.entries.filter((row) => row.step === step).length ??
        0;
  return n;
}
export function delta(step: Ability): Stock {
  if (step === "place_torch") return { torch: -1 };
  if (step === "harvest_log") return { oak_log: 1 };
  if (step === "harvest_coal") return { coal: 1 };
  const item = products[step]!,
    recipe = recipes[item];
  return {
    ...Object.fromEntries(
      Object.entries(recipe.needs).map(([k, n]) => [k, -n]),
    ),
    [item]: recipe.makes,
  };
}
export function hasPick(stock: Stock) {
  return Object.keys(stock).find((k) => k.endsWith("_pickaxe") && stock[k] > 0);
}
function apply(scene: PlanningScene, step: Ability) {
  if (!scene.allowed.includes(step)) return false;
  if (step === "harvest_log" || step === "harvest_coal") {
    const k = step === "harvest_log" ? "oak_log" : "coal";
    if (
      !scene.sources[k].length ||
      scene.remaining[k] <= 0 ||
      (k === "coal" && !hasPick(scene.stock))
    )
      return false;
    scene.sources[k].pop();
    scene.remaining[k]--;
  }
  if (step === "craft_pick" && !scene.table) return false;
  const changes = delta(step);
  if (Object.entries(changes).some(([k, n]) => (scene.stock[k] ?? 0) + n < 0))
    return false;
  for (const [k, n] of Object.entries(changes))
    scene.stock[k] = (scene.stock[k] ?? 0) + n;
  return true;
}
export function invalidStep(steps: Ability[], scene: PlanningScene) {
  if (
    steps.length > 12 ||
    steps.at(-1) !== "place_torch" ||
    steps.slice(0, -1).includes("place_torch")
  )
    return "The plan must end with exactly one placement.";
  const copy = structuredClone(scene);
  for (const [index, step] of steps.entries()) {
    const missing = Object.entries(delta(step)).filter(
      ([item, n]) => n < 0 && (copy.stock[item] ?? 0) < -n,
    );
    if (missing.length) {
      const detail = missing
        .map(
          ([item, n]) =>
            item + " (need " + -n + ", have " + (copy.stock[item] ?? 0) + ")",
        )
        .join(", ");
      return (
        "At step " +
        (index + 1) +
        ", " +
        step +
        " is missing " +
        detail +
        ". Prepare missing inputs or remove this step if its output is unnecessary."
      );
    }
    if (!apply(copy, step))
      return (
        step +
        " lacks a required input, source, workstation, or permission at this point."
      );
  }
  for (let index = 0; index < steps.length - 1; index++) {
    const shorter = structuredClone(scene);
    if (steps.every((action, j) => j === index || apply(shorter, action)))
      return (
        steps[index] +
        " at step " +
        (index + 1) +
        " can be removed: all remaining steps still run successfully without it. Keep the steps that supply the torch."
      );
  }
}
export function feasible(steps: Ability[], scene: PlanningScene) {
  return invalidStep(steps, scene) === undefined;
}
export function localSteps(original: PlanningScene): Ability[] {
  const scene = structuredClone(original),
    plan: Ability[] = [];
  const ensure = (item: string, n: number): boolean => {
    while ((scene.stock[item] ?? 0) < n) {
      const step =
        item === "coal"
          ? "harvest_coal"
          : item === "oak_log"
            ? "harvest_log"
            : abilities.find((a) => products[a] === item);
      if (!step || plan.length >= 11 || !scene.allowed.includes(step))
        return false;
      if (
        step === "harvest_coal" &&
        !hasPick(scene.stock) &&
        !ensure("wooden_pickaxe", 1)
      )
        return false;
      const inputs = Object.entries(recipes[item]?.needs ?? {});
      // Reserve each ingredient while preparing its siblings (sticks also consume planks).
      for (const [k, count] of inputs) {
        if (!ensure(k, count)) return false;
        scene.stock[k] -= count;
      }
      for (const [k, count] of inputs) scene.stock[k] += count;
      if (!apply(scene, step)) return false;
      plan.push(step);
    }
    return true;
  };
  return ensure("torch", 1) ? [...plan, "place_torch"] : [];
}
