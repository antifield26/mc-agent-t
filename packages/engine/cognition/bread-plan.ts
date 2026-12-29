import type { Pos } from "../contracts.ts";
import type { Plot } from "./garden.ts";
import { neighbours } from "./inspection.ts";

type Leg = { path: Pos[]; cost: number };
type Plan = { plot: Plot; harvest: Leg; bake?: Leg; total: number };

// At most two plots and four standing cells per plot. The second leg has
// its own travel allowance only after a verified reap. Never dispatch it
// from this estimate or carry either path over to the next observation.
export function planHarvest(
  plots: Plot[],
  harvestFrom: (plot: Plot, landing?: Pos) => Leg | undefined,
  toTable?: (landing: Pos) => Leg | undefined,
): Plan | undefined {
  let best: Plan | undefined;
  if (toTable) {
    for (const plot of plots) {
      for (const landing of neighbours(plot.at)) {
        const harvest = harvestFrom(plot, landing);
        if (!harvest) continue;
        const bake = toTable(landing);
        if (!bake) continue;
        const total = harvest.cost + bake.cost;
        // Minimize remaining cost on the same graph at every step. A tie
        // must never send us away from an equally good current standing cell.
        if (
          !best ||
          total < best.total ||
          (total === best.total && harvest.cost < best.harvest.cost)
        )
          best = { plot, harvest, bake, total };
      }
    }
    if (best) return best;
  }
  // A safe, already mature harvest is still useful if baking must wait.
  for (const plot of plots) {
    const harvest = harvestFrom(plot);
    if (harvest && (!best || harvest.cost < best.total))
      best = { plot, harvest, total: harvest.cost };
  }
  return best;
}
