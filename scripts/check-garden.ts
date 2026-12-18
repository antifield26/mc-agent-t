// Reference solver for single-plot approaches. Build independent terrain,
// then relax every directed edge without the production A* search or hints.
import assert from "node:assert/strict";
import { gardenRoute } from "../packages/engine/cognition/garden.ts";
import {
  GuideMap,
  routeCost,
} from "../packages/engine/cognition/guide-path.ts";
import { MockAdapter } from "../packages/engine/embodiment/mock.ts";
import type { Pos } from "../packages/engine/contracts.ts";

const seed = 160017;
let random = seed;
function draw(size: number) {
  random = (Math.imul(random, 1664525) + 1013904223) >>> 0;
  return Math.floor((random / 4294967296) * size);
}
const point = (x: number, z: number, y = 64) => ({ x, y, z });
const key = (p: Pos) => p.x + "," + p.z;
const delta = (a: Pos, b: Pos) => Math.abs(a.x - b.x) + Math.abs(a.z - b.z);
const samples = 4000;
let reachable = 0,
  detours = 0,
  visits = 0;
for (let i = 0; i < samples; i++) {
  const a = new MockAdapter();
  a.start();
  const w = a.snapshot();
  const zone = {
    dimension: w.dimension,
    min: point(-6, -6, 60),
    max: point(6, 6, 70),
  };
  const supply = {
    ...zone,
    min: point(draw(3) - 6, draw(3) - 6, 60),
    max: point(6 - draw(3), 6 - draw(3), 69),
  };
  const target = point(1 + draw(5), draw(9) - 4, 64 + draw(2));
  const meet =
    i % 2 === 0 ? point(target.x - 1, target.z + 2, target.y) : undefined;
  const avoid = [target, point(draw(6) + 1, draw(7) - 3)];
  const room = draw(16);
  const cells: Pos[] = [];
  for (let x = -6; x <= 6; x++)
    for (let z = -6; z <= 6; z++) {
      const origin = !x && !z;
      const height = origin ? 64 : 64 + draw(3);
      const p = point(x, z, height);
      const blocked = !origin && draw(6) === 0;
      for (let y = 64; y < (blocked ? 71 : height); y++)
        a.set(point(x, z, y), "stone");
      const occupied = !origin && draw(16) === 0;
      if (occupied)
        w.entities.push({ kind: "player", name: "Bystander", at: p });
      if (
        !blocked &&
        !occupied &&
        !avoid.some((q) => q.x === x && q.z === z) &&
        x >= supply.min.x &&
        x <= supply.max.x &&
        z >= supply.min.z &&
        z <= supply.max.z
      )
        cells.push(p);
    }
  const map = new GuideMap(a, zone, [], []);
  const pick = gardenRoute(
    map,
    w,
    supply,
    target,
    room,
    avoid,
    i % 3 === 0 ? (p, q) => p.x < q.x : undefined,
    meet,
  );
  let expected = Infinity;
  if (target.x <= supply.max.x) {
    const index = new Map(cells.map((p) => [key(p), p]));
    const cost = new Map([[index.get("0,0")!, 0]]);
    for (let pass = 0; pass < room; ++pass) {
      let changed = false;
      for (const [p, c] of [...cost]) {
        for (const [dx, dz] of [
          [1, 0],
          [0, 1],
          [-1, 0],
          [0, -1],
        ]) {
          const q = index.get(p.x + dx + "," + (p.z + dz));
          if (!q || Math.abs(q.y - p.y) > 1) continue;
          const next = c + 1 + Math.abs(q.y - p.y);
          if (next <= room && next < (cost.get(q) ?? Infinity)) {
            cost.set(q, next);
            changed = true;
          }
        }
      }
      if (!changed) break;
    }
    for (const [end, c] of cost) {
      if (end.y !== target.y || delta(target, end) !== 1) continue;
      if (meet && Math.hypot(end.x - meet.x, end.z - meet.z) > 3) continue;
      expected = Math.min(expected, c);
    }
  }
  assert.equal(pick?.cost ?? Infinity, expected, `garden reference case ${i}`);
  if (pick) {
    assert.equal(routeCost(pick.path), expected);
    assert(
      pick.path.every((c) =>
        cells.some((p) => key(c) === key(p) && c.y === p.y),
      ),
    );
    ++reachable;
    if (meet) ++visits;
    if (expected > delta(w.at, target) - 1 + Math.abs(w.at.y - target.y))
      ++detours;
  }
}
assert(reachable > 0 && visits > 0 && detours > 0);
console.log(
  "Garden route comparisons",
  JSON.stringify({ seed, samples, reachable, visits, detours }),
);
