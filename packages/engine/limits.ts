import { z } from "zod";
import type { PatrolPolicy } from "./config.ts";

export const limits = {
  logs: [24, 48],
  stone: [32, 96],
  coal: [8, 16],
  iron: [4, 8],
  berries: [4, 8],
  clearing: [4, 12],
  placement: [64, 128],
  torches: [4, 12],
  road: [4, 12],
  deposits: [8, 24],
  gifts: [2, 6],
} as const;
export type Resource = keyof typeof limits;
export type Budget = { daily: number; total: number };
export const defaultGarden: Budget = { daily: 4, total: 16 };
export const defaultReview: Budget = { daily: 3, total: 9 };
export const resources = z.enum(
  Object.keys(limits) as [Resource, ...Resource[]],
);

function budget(daily: number, total: number) {
  return z
    .strictObject({
      daily: z.int().positive().max(daily),
      total: z.int().positive().max(total),
    })
    .refine(
      (v) => v.total >= v.daily,
      "Daily allowance exceeds lifetime limit",
    );
}
export const gardenBudget = budget(64, 4096);
const id = z.string().regex(/^[a-zA-Z0-9_-]{1,48}$/);
const cap = z.int().positive().max(1024);
const pilot = z.strictObject({
  version: id,
  resources: z.partialRecord(resources, budget(10000, 1000000)).optional(),
  review: budget(64, 4096).optional(),
  garden: gardenBudget.optional(),
});
const patrol = z.strictObject({
  id,
  limits: z
    .strictObject({ cobblestone: cap, torch: cap, berryBushes: cap })
    .partial()
    .optional(),
  harvest: z.strictObject({ oak_log: cap, coal: cap }).partial().optional(),
});
const restock = z
  .strictObject({
    rule: z.uuid(),
    base: z.int().positive().max(2147483647),
    total: z.int().positive().max(2147483647),
  })
  .refine(
    (v) => v.total > v.base,
    "Restock increase must exceed the registered limit",
  );
export const gameLimits = z.strictObject({
  pilot: pilot.optional(),
  patrol: patrol.optional(),
  restock: restock.optional(),
});

// Keep authorization objects unchanged. Existing jobs, route memory and counters
// refer to their original identity even after an operator changes an allowance.
export function resolveLimits(
  raw: string | undefined,
  scope: {
    pilot?: { version: string };
    patrol?: PatrolPolicy;
    chest: boolean;
    garden: boolean;
    review: boolean;
  },
) {
  const input = gameLimits.parse(raw === undefined ? {} : JSON.parse(raw));
  const p = input.pilot,
    duty = input.patrol,
    policy = scope.patrol;
  if (
    p &&
    (p.version !== scope.pilot?.version ||
      (p.review && !scope.review) ||
      (p.garden && !scope.garden))
  )
    throw Error("GAME_LIMITS must match the active pilot and enabled duties");
  if (
    duty &&
    (!policy ||
      duty.id !== policy.id ||
      Object.keys(duty.limits ?? {}).some(
        (k) => !policy.limits[k as keyof PatrolPolicy["limits"]],
      ) ||
      Object.keys(duty.harvest ?? {}).some(
        (k) => !policy.provision?.harvest[k as "oak_log" | "coal"],
      ))
  )
    throw Error(
      "GAME_LIMITS cannot add a patrol duty or enable a disabled source",
    );
  if (input.restock && !scope.chest)
    throw Error("GAME_LIMITS restock requires a registered chest");
  return {
    resources: p?.resources ?? {},
    review: p?.review ?? defaultReview,
    garden: p?.garden ?? defaultGarden,
    patrol: policy
      ? {
          limits: { ...policy.limits, ...duty?.limits },
          harvest: policy.provision
            ? { ...policy.provision.harvest, ...duty?.harvest }
            : undefined,
        }
      : undefined,
    restock: input.restock,
  };
}
