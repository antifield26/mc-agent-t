// Reproducible independent reference. The production search shares one flood
// between all bushes. The oracle instead relaxes each directed step and then
// scores every landing, using the same one-snapshot terrain contract.
import assert from "node:assert/strict";
import { berryRoute } from "../packages/engine/cognition/foraging.ts";
import {
  GuideMap,
  guideCost,
  guideKey,
  routeCost,
} from "../packages/engine/cognition/guide-path.ts";
import { neighbours } from "../packages/engine/cognition/inspection.ts";
import { MockAdapter } from "../packages/engine/embodiment/mock.ts";
import type { Pos } from "../packages/engine/contracts.ts";

const seed = 150014;
let state = seed;
const random = (max: number) => {
  state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
  return Math.floor((state / 4294967296) * max);
};
const samples = 3000;
let reachable = 0,
  reused = 0,
  detours = 0;
for (let n = 0; n < samples; n++) {
  const a = new MockAdapter();
  a.start();
  const w = a.snapshot(),
    cells: Pos[] = [],
    bushes: Pos[] = [],
    known = new Set<string>();
  const zone = {
    dimension: w.dimension,
    min: { x: -5, y: 60, z: -5 },
    max: { x: 5, y: 69, z: 5 },
  };
  const anchor = { x: random(7) - 3, z: random(7) - 3, y: 64 };
  for (let x = -5; x <= 5; x++)
    for (let z = -5; z <= 5; z++) {
      const origin = x === 0 && z === 0;
      const h = origin ? 0 : random(3),
        pos = { x, y: 64 + h, z };
      for (let i = 0; i < h; i++) a.set({ x, y: 64 + i, z }, "stone");
      const kind = origin ? 0 : random(20);
      if (kind < 14) cells.push(pos);
      else if (kind < 16) {
        a.set(pos, "sweet_berry_bush");
        bushes.push(pos);
        if (random(2)) known.add(guideKey(pos));
      } else {
        for (let y = pos.y; y <= zone.max.y; y++) a.set({ ...pos, y }, "stone");
      }
    }
  const map = new GuideMap(a, zone, [], []);
  const path = berryRoute(map, a, w, anchor, bushes, known);
  const index = new Map(
    cells
      .filter((c) => guideCost(c, anchor) <= 8)
      .map((p) => [p.x + "," + p.z, p]),
  );
  const cost = new Map([[index.get("0,0")!, 0]]);
  for (let i = 0; i < 8; i++) {
    let changed = false;
    for (const [c, from] of [...cost]) {
      for (const adj of neighbours(c)) {
        const next = index.get(adj.x + "," + adj.z);
        if (!next || Math.abs(c.y - next.y) > 1) continue;
        const d = from + 1 + Math.abs(c.y - next.y);
        if (d <= 8 && d < (cost.get(next) ?? Infinity)) {
          cost.set(next, d);
          changed = true;
        }
      }
    }
    if (!changed) break;
  }
  const options = bushes
    .flatMap((b) => {
      if (guideCost(b, anchor) > 8 || guideCost(b, w.at) > 8) return [];
      const key = guideKey(b);
      return [...cost]
        .filter(([p]) => p.y === b.y && guideCost(p, b) === 1)
        .map(([, distance]) => ({ distance, reused: known.has(key), key }));
    })
    .sort(
      (l, r) =>
        l.distance - r.distance ||
        Number(r.reused) - Number(l.reused) ||
        (l.key < r.key ? -1 : l.key > r.key ? 1 : 0),
    );
  assert.deepEqual(
    path && {
      distance: path.cost,
      reused: path.reused,
      key: guideKey(path.bush),
    },
    options[0],
    "terrain " + n,
  );
  if (path) {
    reachable++;
    if (path.reused) reused++;
    if (path.cost > guideCost(path.bush, w.at) - 1) detours++;
    assert.equal(routeCost(path.path), path.cost);
    assert.deepEqual(path.path[0], w.at);
    for (const [i, p] of path.path.entries()) {
      assert(guideCost(p, anchor) <= 8);
      if (i) assert(map.step(path.path[i - 1], p));
    }
  }
}
assert(reachable > 0 && reachable < samples && reused > 0 && detours > 0);
console.log(JSON.stringify({ seed, samples, reachable, reused, detours }));
