import {
  distance,
  foods,
  edibleCount,
  inside,
  type Intent,
  type MinecraftAdapter,
  type World,
  type Zone,
} from "../contracts.ts";
import type { Memory } from "../memory/store.ts";
type Candidate = { intent: Intent; score: number; priority: number };
export function chooseAutonomy(
  w: World,
  adapter: MinecraftAdapter,
  zone: Zone | undefined,
  memories: Memory[],
  busy: boolean,
): Candidate | undefined {
  const candidates: Candidate[] = [];
  const hasFood = foods.some((k) => edibleCount(w, k) > 0);
  const present = (intent: Intent, score: number, priority = 10) => {
    candidates.push({ intent, score: score - (busy ? 25 : 0), priority });
  };
  if (w.food < 14 && hasFood)
    present(
      { kind: "single", skill: "eatFood", args: {} },
      90 + (14 - w.food) + (20 - w.health),
      100,
    );
  if (!busy && !w.danger) {
    const base = memories.find(
      (m) => m.kind === "spatial" && m.label === "基地",
    );
    if (
      base &&
      w.time > 12500 &&
      w.time < 23500 &&
      distance(w.at, base.at) > 2.5 &&
      distance(w.at, base.at) < 64
    )
      present({ kind: "single", skill: "moveTo", args: { at: base.at } }, 70);
    if (zone && w.food < 16 && !hasFood)
      present(
        { kind: "obtain", item: "sweet_berries", count: 2 },
        55 + (16 - w.food) * 2,
      );
    if (
      zone &&
      !["wooden_pickaxe", "stone_pickaxe", "iron_pickaxe"].some(
        (t) => w.inventory[t] > 0,
      )
    )
      present({ kind: "obtain", item: "wooden_pickaxe", count: 1 }, 40);
    const visits = memories.filter(
      (m) => m.kind === "episodic" || m.label === "危险区域",
    );
    for (const [dx, dz] of [
      [6, 0],
      [0, 6],
      [-6, 0],
      [0, -6],
    ]) {
      const at = { x: w.at.x + dx, y: w.at.y, z: w.at.z + dz };
      if (
        !inside(at, zone, w.dimension) ||
        adapter.blockAt(at) !== "air" ||
        adapter.blockAt({ ...at, y: at.y + 1 }) !== "air" ||
        !["dirt", "grass_block", "stone", "cobblestone"].includes(
          adapter.blockAt({ ...at, y: at.y - 1 }) ?? "",
        ) ||
        visits.some((m) => m.label === "危险区域" && distance(m.at, at) < 8)
      )
        continue;
      const novelty = Math.min(64, ...visits.map((m) => distance(m.at, at)));
      present(
        { kind: "single", skill: "moveTo", args: { at } },
        10 + novelty / 8,
      );
    }
    present({ kind: "single", skill: "observeWorld", args: {} }, 1);
  }
  return candidates.sort((a, b) => b.score - a.score)[0];
}
