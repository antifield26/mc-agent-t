// Offline comparison against Dijkstra on simple columns of known height.
// The oracle enumerates each possible first step independently. It uses
// neither the runtime's traversability predicates nor its search frontier.
import assert from "node:assert/strict";
import {
  escapeStep,
  type Threat,
} from "../packages/engine/cognition/survival.ts";
import { GuideMap } from "../packages/engine/cognition/guide-path.ts";
import { MockAdapter } from "../packages/engine/embodiment/mock.ts";
import type { MinecraftAdapter, Pos } from "../packages/engine/contracts.ts";

const seed = 130014;
let state = seed;
function random() {
  state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
  return state / 4294967296;
}
const int = (n: number) => Math.floor(random() * n);
const zone = {
  dimension: "overworld",
  min: { x: -11, y: 59, z: -11 },
  max: { x: 11, y: 70, z: 11 },
};
const origin = { x: 0, y: 64, z: 0 };
const key = ({ x, z }: Pick<Pos, "x" | "z">) => x + "," + z;
const offsets = [
  [0, 1],
  [0, -1],
  [1, 0],
  [-1, 0],
];
const margin = (p: Pos, t: Threat) =>
  Math.hypot(p.x - t.at.x, p.y - t.at.y, p.z - t.at.z) - t.reach;
type Field = {
  heights: Map<string, number>;
  hot: boolean;
  danger: Threat[];
  known: Set<string>;
  budget: number;
};
function generate(): Field {
  const heights = new Map<string, number>();
  const hot = random() < 0.18;
  const obstacles = random() * 0.5,
    rough = random() < 0.6;
  for (let x = -11; x <= 11; x++)
    for (let z = -11; z <= 11; z++) {
      if (x === 0 && z === 0) heights.set(key(origin), 64);
      else if (random() >= obstacles)
        heights.set(key({ x, z }), rough ? 63 + int(3) : 64);
    }
  const danger: Threat[] = [
    hot
      ? { at: origin, reach: 1.5, cause: "火源或熔岩" }
      : {
          at: { x: int(13) - 6, y: 64 + int(3) - 1, z: int(13) - 6 },
          reach: 9,
          cause: "敌对生物",
        },
  ];
  if (int(3) === 1) {
    const at = { x: int(21) - 10, y: 64, z: int(21) - 10 };
    danger.push(
      random() < 0.3
        ? { at, reach: 1.5, cause: "火源或熔岩" }
        : { at, reach: 9, cause: "敌对生物" },
    );
  }
  const known = new Set(
    offsets.filter(() => random() < 0.4).map(([x, z]) => key({ x, z })),
  );
  return { heights, hot, danger, known, budget: 1 + int(12) };
}
function oracle({ heights, hot, danger, known, budget }: Field) {
  const bestDist = new Map<string, number>();
  const todo: { pos: Pos; distance: number; initial?: Pos }[] = [
    { pos: origin, distance: 0 },
  ];
  let best: { score: number; distance: number; isKnown: boolean } | undefined;
  const score = (p: Pos) => Math.min(...danger.map((t) => margin(p, t)));
  while (todo.length) {
    todo.sort((a, b) => b.distance - a.distance);
    const { pos, distance, initial } = todo.pop()!;
    const prior = score(pos);
    if (initial) {
      const isKnown = known.has(key(initial));
      if (prior > 0) {
        // The first safe destination popped is cheapest within its class.
        if (!best || best.score <= 0 || (isKnown && !best.isKnown))
          best = { score: prior, distance, isKnown };
        continue;
      }
      if (
        !best ||
        best.score < prior ||
        (best.score === prior && isKnown && !best.isKnown)
      )
        best = { score: prior, distance, isKnown };
    }
    for (const [dx, dz] of offsets) {
      const x = pos.x + dx,
        z = pos.z + dz;
      const y = heights.get(key({ x, z }));
      if (
        y === undefined ||
        Math.abs(y - pos.y) > 1 ||
        (hot && !initial && y !== pos.y)
      )
        continue;
      const p = { x, y, z };
      const cost = distance + 1 + Math.abs(y - pos.y);
      const first = initial ?? p;
      const label = key(first) + "/" + key(p);
      if (
        cost > budget ||
        (bestDist.get(label) ?? Infinity) <= cost ||
        score(p) <= prior
      )
        continue;
      if (
        danger.some((t) => margin(p, t) <= 0 && margin(p, t) < margin(pos, t))
      )
        continue;
      bestDist.set(label, cost);
      todo.push({ pos: p, distance: cost, initial: first });
    }
  }
  return best;
}

const count = {
  seed,
  cases: 6000,
  fullyEscaped: 0,
  partialOnly: 0,
  noExit: 0,
  knownFirst: 0,
  hotOrigin: 0,
  secondThreat: 0,
};
const adapter: MinecraftAdapter = new MockAdapter();
for (let n = 0; n < count.cases; n++) {
  const field = generate();
  const { heights, hot, danger, known, budget } = field;
  if (hot) count.hotOrigin++;
  if (danger.length > 1) count.secondThreat++;
  adapter.blockAt = (p) => {
    const height = heights.get(key(p));
    if (height === undefined) return null;
    if (!p.x && !p.z && hot && p.y === 64) return "fire";
    return p.y >= height ? "air" : "stone";
  };
  const map = new GuideMap(adapter, zone, [], []);
  const actual = escapeStep(map, origin, danger, budget, (_, b) =>
    known.has(key(b)),
  );
  const best = oracle(field);
  const context = "seed " + seed + " case " + n;
  assert.equal(!!actual, !!best, context + " escape presence");
  if (!best || !actual) {
    count.noExit++;
    continue;
  }
  assert.equal(
    known.has(key(actual.first)),
    best.isKnown,
    context + " familiar first edge",
  );
  assert.equal(actual.margin > 0, best.score > 0, context + " reachability");
  const score = (p: Pos) => Math.min(...danger.map((t) => margin(p, t)));
  assert(
    actual.cost <= budget && score(actual.first) > score(origin),
    context + " progress",
  );
  if (best.score > 0) {
    count.fullyEscaped++;
    assert.equal(actual.cost, best.distance, context + " escape cost");
  } else {
    count.partialOnly++;
    assert.equal(actual.margin, best.score, context + " partial margin");
  }
  if (best.isKnown) count.knownFirst++;
}
console.log(JSON.stringify(count));
