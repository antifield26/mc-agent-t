import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { inside, same, type Pos, type Zone } from "../contracts.ts";

// Mineflayer's extra-info predicate visits whole sections (including outside
// the search sphere), constructs full blocks and calls the site guard before
// sorting. A single guard may inspect 324 surrounding cells. For scarce pilot
// materials, enumerate loaded types in disjoint shells and only run that
// guard on the nearest remaining candidates. Never cache across observations.
export function nearbySupply(
  bot: Pick<Bot, "entity" | "world" | "game" | "blockAt">,
  type: number,
  zone: Zone,
  skip: Pos[],
  accept: (at: Pos) => boolean,
) {
  const dimension = String(bot.game.dimension);
  if (zone.dimension !== dimension) return;
  const origin = bot.entity.position.floored();
  const probe = new Vec3(0, 0, 0);
  let previous = -1;
  for (const radius of [8, 16, 32]) {
    const matches: { at: Pos; squared: number }[] = [];
    const firstX = Math.max(zone.min.x, origin.x - radius);
    const lastX = Math.min(zone.max.x, origin.x + radius);
    const firstZ = Math.max(zone.min.z, origin.z - radius);
    const lastZ = Math.min(zone.max.z, origin.z + radius);
    for (let x = firstX; x <= lastX; x++) {
      for (let z = firstZ; z <= lastZ; z++) {
        const horizontal = (x - origin.x) ** 2 + (z - origin.z) ** 2;
        if (
          horizontal > radius * radius ||
          !bot.world.getColumn(x >> 4, z >> 4)
        )
          continue;
        const height = Math.floor(Math.sqrt(radius * radius - horizontal));
        const low = Math.max(zone.min.y, origin.y - height);
        const high = Math.min(zone.max.y, origin.y + height);
        if (low > high || !inside({ x, y: low, z }, zone, dimension)) continue;
        for (let y = low; y <= high; y++) {
          const squared = horizontal + (y - origin.y) ** 2;
          if (
            squared <= previous ||
            bot.world.getBlockType(probe.set(x, y, z)) !== type
          )
            continue;
          const at = { x, y, z };
          if (!skip.some((p) => same(p, at))) matches.push({ at, squared });
        }
      }
    }
    matches.sort((a, b) => a.squared - b.squared);
    for (const { at } of matches) {
      if (
        bot.blockAt(probe.set(at.x, at.y, at.z), false)?.type === type &&
        accept(at)
      )
        return at;
    }
    previous = radius * radius;
  }
}
