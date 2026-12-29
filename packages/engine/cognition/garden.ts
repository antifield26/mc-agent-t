import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import {
  grainActions,
  grainBalance,
  grainProof,
  wheatAction,
} from "./grain.ts";
import { defaultGarden, gardenBudget } from "../limits.ts";
import {
  distance,
  edibleCount,
  inside,
  position,
  same,
  type Pos,
  type World,
  type Zone,
} from "../contracts.ts";
import { beijingDay } from "../memory/action-ledger.ts";
import { foodStock } from "./patrol.ts";
import {
  guideCost,
  routeCost,
  type GuideMap,
  type Preference,
} from "./guide-path.ts";
import { neighbours } from "./inspection.ts";
import { assess, exposed } from "./survival.ts";

const stamp = z.int().positive();
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const amount = z.int().min(0).max(2304);
const stock = z
  .strictObject({
    seeds: z.int().min(0).max(2),
    wear: z.int().min(-1).max(2),
    carrots: amount,
    food: amount,
    room: amount,
    grain: grainBalance.optional(),
  })
  .refine((s) => s.carrots <= s.food && s.carrots + s.room <= 2304);
const stage = z.enum(["bare", "growing"]);
const meeting = {
  owner: z.uuid(),
  session: z.uuid(),
  workerSession: z.uuid(),
  at: position,
  stage,
};
export const gardenRequest = z.strictObject({
  ...meeting,
  issuedAt: stamp,
  world: z.string().min(1),
});
export type GardenRequest = z.infer<typeof gardenRequest>;
const quota = {
  day,
  today: z.int().min(0).max(64),
  used: z.int().min(0).max(4096),
  limits: gardenBudget.optional(),
};
const plot = z.strictObject({
  crop: z.literal("wheat").optional(),
  slot: z.int().min(1).max(2),
  id: z.uuid(),
  at: position,
  stage: z.enum(["bare", "growing", "paused", "revoked"]),
  age: z.int().min(-1).max(7),
  condition: z.enum([
    "disabled",
    "protected",
    "changed",
    "covered",
    "unloaded",
    "dry",
    "occupied",
    "danger",
    "clear",
  ]),
});
export const gardenSnapshot = z
  .discriminatedUnion("blocked", [
    z.object({ blocked: z.literal(true) }),
    z.strictObject({
      blocked: z.literal(false),
      ...quota,
      plots: z.array(plot).max(2),
      stock: stock.optional(),
      wheatTable: position.optional(),
      grainMismatch: z.literal(true).optional(),
      visit: z.strictObject({ ...meeting, expires: stamp }).optional(),
    }),
  ])
  .refine(
    (s) =>
      s.blocked ||
      (s.today <= s.used &&
        (s.limits !== undefined ||
          (s.today <= defaultGarden.daily && s.used <= defaultGarden.total)) &&
        s.plots.every(
          (p, i) =>
            !(p.crop && p.stage === "bare") &&
            p.slot === i + 1 &&
            !s.plots.slice(0, i).some((a) => a.id === p.id || same(a.at, p.at)),
        )),
  );
export type GardenSample = Extract<
  z.infer<typeof gardenSnapshot>,
  { blocked: false }
>;
export type Plot = GardenSample["plots"][number];
const terms = z.strictObject({
  ...quota,
  id: z.uuid(),
  plot: z.uuid(),
  at: position,
  workerAt: position,
  workerSession: z.uuid(),
  world: z.string().min(1),
  version: z.string().min(1),
  action: z.enum(["plant", "harvest", ...grainActions]),
  before: stock,
  issuedAt: stamp,
});
export type GardenTerms = z.infer<typeof terms>;
const proof = z.strictObject({
  terms,
  status: z.literal("verified"),
  proof: z.uuid(),
  agent: z.string().min(1),
  gross: z.int().min(0).max(5),
  after: stock,
  age: z.union([z.literal(0), z.literal(-1)]),
  time: stamp,
});

export function gardenProof(
  request: GardenTerms,
  raw: unknown,
  agent: string,
  now = Date.now(),
) {
  const parsed = proof.safeParse(raw);
  if (!parsed.success) return;
  const r = parsed.data,
    t = r.terms,
    cap = t.limits ?? defaultGarden,
    b = t.before,
    a = r.after;
  if (
    !isDeepStrictEqual(t, request) ||
    r.agent !== agent ||
    t.issuedAt > r.time ||
    r.time > now + 1000 ||
    t.day !== beijingDay(t.issuedAt) ||
    t.today > t.used ||
    (t.action !== "bread" && t.used >= cap.total) ||
    (!t.limits && t.today > defaultGarden.daily) ||
    t.at.y !== t.workerAt.y ||
    guideCost(t.at, t.workerAt) !== 1
  )
    return;
  if (wheatAction(t.action)) {
    const crop = t.action === "sow" || t.action === "reap";
    const bread = Number(t.action === "bread");
    if (
      !b.grain ||
      !a.grain ||
      !t.limits ||
      b.food >= 4 ||
      (t.action !== "bread" && t.today >= cap.daily) ||
      crop === (t.id === t.plot) ||
      r.age !== (crop ? 0 : -1) ||
      !grainProof(t.action, r.gross, b.grain, a.grain) ||
      a.seeds !== b.seeds ||
      a.wear !== b.wear ||
      a.carrots !== b.carrots ||
      a.food !== b.food + bread ||
      a.room !== b.room + 64 * (a.grain.slots - b.grain.slots)
    )
      return;
    return r;
  }
  if (
    r.age !== 0 ||
    !!b.grain !== !!a.grain ||
    (b.grain &&
      a.grain &&
      (b.grain.seeds !== a.grain.seeds ||
        b.grain.hoe !== a.grain.hoe ||
        b.grain.wheat !== a.grain.wheat ||
        b.grain.timber !== a.grain.timber ||
        b.grain.sticks !== a.grain.sticks ||
        b.grain.bread !== a.grain.bread))
  )
    return;
  if (t.action === "plant") {
    if (
      r.gross !== 0 ||
      b.wear < 0 ||
      a.room !== b.room + (b.seeds === 1 ? 64 : 0) ||
      a.wear !== b.wear + 1 ||
      a.seeds !== b.seeds - 1 ||
      a.food !== b.food ||
      a.carrots !== b.carrots
    )
      return;
  } else {
    const net = r.gross - 1;
    if (
      t.today >= cap.daily ||
      b.food >= 4 ||
      b.room < 4 ||
      net < 1 ||
      a.wear !== b.wear ||
      a.seeds !== b.seeds ||
      a.food !== b.food + net ||
      a.carrots !== b.carrots + net ||
      a.room !== b.room - net
    )
      return;
  }
  return r;
}

export function matchesStock(w: World, s: GardenSample) {
  const b = s.stock;
  return (
    !!b &&
    b.food === foodStock(w) &&
    b.carrots === edibleCount(w, "carrot") &&
    b.carrots + b.seeds <= (w.inventory.carrot ?? 0) &&
    Number(b.wear >= 0) + Number((b.grain?.hoe ?? -1) >= 0) <=
      (w.inventory.wooden_hoe ?? 0) &&
    (!b.grain ||
      (b.grain.bread === edibleCount(w, "bread") &&
        b.grain.sticks <= (w.inventory.stick ?? 0) &&
        b.grain.wheat <= (w.inventory.wheat ?? 0) &&
        b.grain.seeds <= (w.inventory.wheat_seeds ?? 0) &&
        b.grain.timber <= (w.inventory.oak_log ?? 0)))
  );
}

export type GardenPick = {
  id: string;
  action: "visit" | GardenTerms["action"];
  at: Pos;
  path: Pos[];
  cost: number;
  yield: number;
};

export function gardenRoute(
  map: GuideMap,
  w: World,
  supply: Zone,
  at: Pos,
  room: number,
  avoid: Pos[],
  preference?: Preference,
  meet?: Pos,
  landing?: Pos,
) {
  const risk = assess(w, 4);
  if (
    room < 0 ||
    w.danger ||
    risk.threat ||
    risk.hurt ||
    exposed(at, risk.hazards) ||
    !inside(at, supply, w.dimension)
  )
    return;
  const safe = (p: Pos) =>
    inside(p, supply, w.dimension) &&
    !avoid.some((q) => q.x === p.x && q.z === p.z) &&
    !exposed(p, risk.hazards) &&
    !w.entities.some((e) => same(e.at, p));
  const ends = neighbours(at).filter(
    (p) =>
      (!landing || same(p, landing)) &&
      safe(p) &&
      (!meet || distance(p, meet) <= 3) &&
      map.walkable(p),
  );
  const path = map.route(w.at, ends, room, preference, safe);
  if (path) return { path, cost: routeCost(path) };
}

// Only verified net yields break ties between equally distant ripe plots.
export function rankPlots(picks: GardenPick[]) {
  return picks.sort((a, b) => a.cost - b.cost || b.yield - a.yield)[0] as
    GardenPick | undefined;
}
