import { setImmediate as yieldTurn } from "node:timers/promises";
import { Vec3 } from "vec3";
import type { Bot } from "mineflayer";
import { distance, inside, isAir, type Pos, type Zone } from "../contracts.ts";
import { neighbours } from "../cognition/inspection.ts";
import { careLimits } from "../cognition/survival.ts";

type Kind = "short_grass" | "water" | "oak_log";
type Sources = Record<Kind, Pos[]>;
const empty = (): Sources => ({ short_grass: [], water: [], oak_log: [] });

// Search already loaded, observed cells in small slices. A large body of
// water must not monopolise the event loop or crowd out the shoreline.
// These positions are search hints only, never authority to interact.
export class GardenSurvey {
  private batch?: {
    bot: Bot;
    zone: Zone;
    from: Pos;
    started: number;
    data?: Sources;
  };
  clear() {
    this.batch = undefined;
  }
  read(bot: Bot, zone: Zone, kind: Kind) {
    const now = Date.now();
    const feet = bot.entity.position.floored();
    const from = { x: feet.x, y: feet.y, z: feet.z };
    const b = this.batch;
    if (
      b &&
      b.bot === bot &&
      b.zone === zone &&
      now >= b.started &&
      now - b.started < 15_000 &&
      distance(b.from, from) <= 12
    ) {
      return b.data?.[kind]
        .filter((at) => distance(at, from) <= careLimits.supply)
        .sort((a, b) => distance(a, from) - distance(b, from))
        .slice(0, kind === "water" ? 256 : 128);
    }
    const current: NonNullable<typeof this.batch> = {
      bot,
      zone,
      from,
      started: now,
    };
    this.batch = current;
    void this.observe(bot, zone, from, () => this.batch === current)
      .catch(() => empty())
      .then((data) => {
        if (this.batch === current) current.data = data;
      });
  }

  private async observe(
    bot: Bot,
    zone: Zone,
    origin: Pos,
    valid: () => boolean,
  ) {
    const result = empty(),
      r = careLimits.supply;
    const ids = bot.registry.blocksByName,
      water = ids.water.id,
      grass = ids.short_grass.id,
      oak = ids.oak_log.id;
    const cell = new Vec3(0, 0, 0);
    const type = (p: Pos) =>
      bot.world.getColumn(p.x >> 4, p.z >> 4)
        ? bot.world.getBlockType(new Vec3(p.x, p.y, p.z))
        : -1;
    let slice = performance.now();
    const x0 = Math.max(origin.x - r, zone.min.x),
      x1 = Math.min(origin.x + r, zone.max.x);
    for (let x = x0; x <= x1; x++) {
      const rz = Math.floor(Math.sqrt(r * r - (x - origin.x) ** 2));
      const z0 = Math.max(origin.z - rz, zone.min.z),
        z1 = Math.min(origin.z + rz, zone.max.z);
      for (let z = z0; z <= z1; z++) {
        if (performance.now() - slice >= 12) {
          await yieldTurn();
          if (!valid()) return empty();
          slice = performance.now();
        }
        if (!bot.world.getColumn(x >> 4, z >> 4)) continue;
        // Each climb costs one horizontal and one vertical crossing.
        const dy = Math.min(
          Math.floor(r / 2) + 1,
          Math.floor(
            Math.sqrt(r * r - (x - origin.x) ** 2 - (z - origin.z) ** 2),
          ),
        );
        cell.x = x;
        cell.z = z;
        const y1 = Math.min(origin.y + dy, zone.max.y);
        for (
          cell.y = Math.max(origin.y - dy, zone.min.y);
          cell.y <= y1;
          cell.y++
        ) {
          const id = bot.world.getBlockType(cell);
          if (
            (id !== water && id !== grass && id !== oak) ||
            !inside(cell, zone, bot.game.dimension)
          )
            continue;
          const at = { x, y: cell.y, z };
          if (id === water) {
            if (
              type({ x, y: cell.y + 1, z }) !== ids.air.id ||
              !neighbours(at).some((p) => {
                const k = type(p);
                return (
                  k !== water &&
                  !!bot.registry.blocks[k] &&
                  !isAir(bot.registry.blocks[k].name)
                );
              }) ||
              Number(bot.blockAt(cell, false)?.getProperties().level) !== 0
            )
              continue;
            result.water.push(at);
          } else {
            const soil = type({ x, y: cell.y - 1, z });
            if (soil === ids.dirt.id || soil === ids.grass_block.id)
              result[id === oak ? "oak_log" : "short_grass"].push(at);
          }
        }
      }
    }
    return result;
  }
}
