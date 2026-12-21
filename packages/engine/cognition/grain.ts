import { z } from "zod";

const count = z.int().min(0).max(2304);
export const grainBalance = z
  .strictObject({
    seeds: count,
    wheat: z.int().min(0).max(3),
    timber: z.int().min(0).max(1),
    hoe: z.int().min(-1).max(2),
    bread: count,
    sticks: count,
    slots: z.int().min(0).max(36),
  })
  .refine((b) => !b.timber || b.hoe === -1);
export type Grain = z.infer<typeof grainBalance>;
export const grainActions = [
  "seed",
  "timber",
  "hoe",
  "sow",
  "reap",
  "bread",
] as const;
export type GrainAction = (typeof grainActions)[number];
export function wheatAction(name: string): name is GrainAction {
  return grainActions.some((a) => a === name);
}

export function grainReady(action: GrainAction, b: Grain) {
  switch (action) {
    case "seed":
      return !b.seeds && b.slots >= 1;
    case "timber":
      return !!b.seeds && !b.timber && b.hoe === -1 && b.slots >= 2;
    case "hoe":
      return !!b.timber && b.hoe === -1 && b.slots >= 1;
    case "sow":
      return !!b.seeds && b.hoe >= 0 && b.hoe < 2;
    case "reap":
      return b.wheat < 3 && b.slots >= 2;
    case "bread":
      return b.wheat === 3 && b.slots >= 1;
  }
}

// Match exact tagged ingredient deltas. Bread and surplus sticks are ordinary
// stacks. A zero-yield grass break is a successful, chargeable observation.
export function grainProof(
  action: GrainAction,
  gross: number,
  b: Grain,
  a: Grain,
) {
  if (!grainReady(action, b)) return false;
  const expected = { ...b, slots: a.slots };
  switch (action) {
    case "seed":
      if (gross > 1 || a.slots !== b.slots - gross) return false;
      expected.seeds += gross;
      break;
    case "timber":
      if (gross !== 1 || a.slots !== b.slots - 1) return false;
      expected.timber++;
      break;
    case "hoe":
      if (gross !== 1 || a.slots > b.slots || a.slots < b.slots - 1)
        return false;
      expected.hoe = 0;
      expected.timber = 0;
      expected.sticks += 2;
      break;
    case "sow":
      if (gross !== 0 || a.slots < b.slots || a.slots > b.slots + 1)
        return false;
      expected.seeds--;
      expected.hoe++;
      break;
    case "reap":
      if (gross < 1 || gross > 4 || a.slots > b.slots || a.slots < b.slots - 2)
        return false;
      expected.wheat++;
      expected.seeds += gross - 1;
      break;
    case "bread":
      if (gross !== 1 || a.slots < b.slots || a.slots > b.slots + 3)
        return false;
      expected.wheat = 0;
      expected.bread++;
      break;
  }
  return (Object.keys(expected) as (keyof Grain)[]).every(
    (k) => a[k] === expected[k],
  );
}
