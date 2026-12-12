import {
  distance,
  inside,
  isAir,
  type MinecraftAdapter,
  type Pos,
  type Zone,
} from "../contracts.ts";
import type { Obstacle } from "../memory/route-issues.ts";
import { supportsWalking } from "./patrol.ts";

export function cleared(adapter: MinecraftAdapter, obstacle: Obstacle) {
  const block = adapter.blockAt(obstacle.at);
  return obstacle.needs === "air" ? isAir(block) : supportsWalking(block);
}
export function neighbours(at: Pos) {
  return [
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1],
  ].map(([dx, dz]) => ({ x: at.x + dx, y: at.y, z: at.z + dz }));
}
// Search only observed, walkable cells. A confirmed prefix is useful even
// when the target's chunk has not loaded. The runner rechecks after each step.
export function inspectionStep(
  adapter: MinecraftAdapter,
  zone: Zone,
  from: Pos,
  target: Pos,
  remaining: number,
  route?: {
    allowed: (a: Pos, b: Pos) => boolean;
    toward: (ends: Pos[]) => Pos | undefined;
  },
) {
  let best: Pos | undefined, obstacle: Obstacle | undefined;
  const ends: Pos[] = [];
  let closest = distance(from, target),
    obstacleDistance = Infinity;
  const seen = new Map([[JSON.stringify(from), 0]]);
  const queue = [{ at: from, first: from, depth: 0 }];
  for (let index = 0; index < queue.length; index++) {
    const node = queue[index];
    if (node.depth + 1 > remaining) continue;
    for (const side of neighbours(node.at)) {
      for (const dy of [0, 1, -1]) {
        const at = { ...side, y: side.y + dy };
        // A jump or descent can report separate horizontal and vertical cell crossings.
        const depth = node.depth + 1 + Math.abs(dy);
        if (depth > remaining) continue;
        const key = JSON.stringify(at);
        if ((seen.get(key) ?? Infinity) <= depth || !inside(at, zone)) continue;
        const checks: Obstacle[] = [
          { at, needs: "air" },
          { at: { ...at, y: at.y + 1 }, needs: "air" },
          { at: { ...at, y: at.y - 1 }, needs: "support" },
        ];
        if (dy > 0)
          checks.push({ at: { ...node.at, y: node.at.y + 2 }, needs: "air" });
        if (dy < 0) checks.push({ at: { ...at, y: at.y + 2 }, needs: "air" });
        const pass = route?.allowed(node.at, at);
        const blocked = pass
          ? undefined
          : checks.find((check) => !cleared(adapter, check));
        const gap = distance(at, target);
        if (blocked) {
          if (gap < obstacleDistance && adapter.blockAt(blocked.at) !== null) {
            obstacle = blocked;
            obstacleDistance = gap;
          }
          continue;
        }
        if (pass === false) continue;
        seen.set(key, depth);
        const first = node.depth === 0 ? at : node.first;
        if (gap < closest) {
          best = first;
          closest = gap;
          ends.length = 0;
        }
        if (route && gap === closest && best) ends.push(at);
        if (gap === 0) return { step: route?.toward([at]) ?? first };
        queue.push({ at, first, depth });
      }
    }
  }
  return {
    step: (ends.length && route ? route.toward(ends) : undefined) ?? best,
    obstacle,
  };
}
