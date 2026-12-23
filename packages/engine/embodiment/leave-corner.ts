import type { Bot } from "mineflayer";
import { setTimeout as delay } from "node:timers/promises";
import { inside, isAir, same, type Zone } from "../contracts.ts";

// At a solid corner the collision box can touch one face and overhang
// the other. The server then rejects even a cardinal path's first step.
// Walk towards the centre of the current cell without changing position
// packets, the authorized route or the goal's arrival tolerance.
export function leaveCorner(
  bot: Bot,
  zone: Zone | undefined,
  signal: AbortSignal,
  current: () => boolean,
) {
  const entity = bot.entity;
  const dimension = bot.game.dimension;
  const p = entity.position;
  if (!entity.onGround || !Number.isInteger(p.y) || !zone) return;
  const cell = p.floored();
  const dx = cell.x + 0.5 - p.x;
  const dz = cell.z + 0.5 - p.z;
  // The player's 0.6-wide box touches the edge at a 0.2 offset.
  if (
    Math.abs(Math.min(Math.abs(dx), Math.abs(dz)) - 0.2) > 0.001 ||
    Math.max(Math.abs(dx), Math.abs(dz)) <= 0.2 ||
    !inside(cell, zone, String(dimension)) ||
    Math.hypot(entity.velocity.x, entity.velocity.z) >= 0.015
  )
    return;
  const corner = cell.offset(-Math.sign(dx), 0, -Math.sign(dz));
  if (
    ![0, 1].some(
      (y) =>
        bot.blockAt(corner.offset(0, y, 0), false)?.boundingBox === "block",
    )
  )
    return;

  const clear = () =>
    current() &&
    bot.entity === entity &&
    bot.game.dimension === dimension &&
    entity.onGround &&
    entity.position.y === cell.y &&
    same(entity.position.floored(), cell) &&
    isAir(bot.blockAt(cell, false)?.name ?? null) &&
    isAir(bot.blockAt(cell.offset(0, 1, 0), false)?.name ?? null) &&
    !!bot
      .blockAt(cell.offset(0, -1, 0), false)
      ?.shapes.some(
        (s) => s.length === 6 && s.every((v, i) => v === Number(i >= 3)),
      );
  if (!clear()) return;
  return step();
  async function step() {
    signal.throwIfAborted();
    bot.clearControlStates();
    await bot.look(Math.atan2(-dx, -dz), 0, true);
    signal.throwIfAborted();
    let done = false,
      arrived = false;
    let ticks = 0;
    const centred = () =>
      Math.max(
        Math.abs(cell.x + 0.5 - entity.position.x),
        Math.abs(cell.z + 0.5 - entity.position.z),
      ) < 0.16;
    const advance = () => {
      if (done) return;
      const safe = !signal.aborted && clear();
      arrived = safe && centred();
      if (!safe || arrived || ++ticks >= 12) {
        done = true;
        bot.clearControlStates();
      }
    };
    try {
      if (!clear()) throw Error("拐角处站位发生变化");
      bot.on("physicsTick", advance);
      bot.setControlState("sneak", true);
      bot.setControlState("forward", true);
      for (let i = 0; i < 40 && !done; i++)
        await delay(25, undefined, { signal });
      signal.throwIfAborted();
      if (!arrived || !clear() || !centred()) throw Error("未能在原格站稳");
    } finally {
      bot.off("physicsTick", advance);
      bot.clearControlStates();
    }
  }
}
