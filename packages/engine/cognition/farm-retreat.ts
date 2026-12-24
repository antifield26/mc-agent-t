import { z } from "zod";
import {
  distance,
  inside,
  position,
  same,
  type MinecraftAdapter,
  type Pos,
  type World,
} from "../contracts.ts";
import type { Config } from "../config.ts";
import { GuideMap } from "./guide-path.ts";
import { assess, careLimits, exposed, hostileMob } from "./survival.ts";

export const retreatLimit = 12;
export const retreatMs = 15_000;
const coordinate = z.number().min(-30_000_000).max(30_000_000);
const center = (p: Pos) => ({ x: p.x + 0.5, y: p.y, z: p.z + 0.5 });

// The server proposes a full route only to the holder of this login. Never
// interpret arbitrary positions supplied to a skill as a retreat.
export const retreatSample = z
  .strictObject({
    since: z.int().positive(),
    path: z
      .array(position)
      .min(2)
      .max(retreatLimit + 1),
    origin: z.strictObject({
      x: coordinate,
      y: z.number().min(-2048).max(2048),
      z: coordinate,
    }),
    index: z.int().min(0).max(retreatLimit),
    phase: z.enum(["moving", "checking", "clear"]),
    entity: z.int().positive().max(2147483647),
    mob: position,
  })
  .refine(({ path, index, phase, origin }) => {
    if (
      index >= path.length ||
      (index === path.length - 1) !== (phase !== "moving")
    )
      return false;
    let before = distance(center(path[0]), origin);
    // The initial measurement uses the actual player, not the centre of the cell.
    if (before < 7 - Math.SQRT1_2 || before > 9 + Math.SQRT1_2) return false;
    for (let i = 1; i < path.length; i++) {
      const p = path[i],
        d = distance(center(p), origin);
      if (
        p.y !== path[0].y ||
        distance(path[i - 1], p) !== 1 ||
        d <= before + 0.049
      )
        return false;
      before = d;
    }
    return before >= 12;
  });
export type RetreatSample = z.infer<typeof retreatSample>;

export function sameRetreat(first: RetreatSample, s?: RetreatSample) {
  return (
    !!s &&
    first.since === s.since &&
    first.entity === s.entity &&
    same(first.origin, s.origin) &&
    first.path.length === s.path.length &&
    first.path.every((p, i) => same(p, s.path[i]))
  );
}

export const retreatReport = z.strictObject({
  since: z.int().positive(),
  moved: z.int().min(0).max(retreatLimit),
  status: z.enum(["moving", "checking", "clear", "stopped"]),
});
export type RetreatReport = z.infer<typeof retreatReport>;

// A player with a matching display name is never a confirmation. Require
// both the hostile scan and the specific entity even on crowded servers.
export function loneCreeper(w: World, tracking = false) {
  if (
    !w.online ||
    w.danger ||
    w.health < 18 ||
    w.food < 14 ||
    w.dimension !== "overworld"
  )
    return;
  const risks = assess(w, 4).hazards;
  if (
    exposed(
      w.at,
      risks.filter((h) => h.cause !== "敌对生物"),
    )
  )
    return;
  const hostile = risks.filter((h) => h.cause === "敌对生物"),
    visible = w.entities.filter((e) => hostileMob(e.kind, e.name));
  // A retreat can carry both parties outside the initial 17-block scan.
  // Only continue following an already identified target if both sensors
  // agree and there are no additional threats. The adapter verifies its id.
  const nearby = (e: { at: Pos }) => distance(e.at, w.at) <= 17;
  const distant = tracking && !hostile.some(nearby) && !visible.some(nearby);
  const risksInRange = distant ? hostile : hostile.filter(nearby),
    mobs = distant ? visible : visible.filter(nearby);
  if (
    risksInRange.length !== 1 ||
    mobs.length !== 1 ||
    mobs[0].name !== "creeper" ||
    !same(risksInRange[0].at, mobs[0].at) ||
    distance(w.at, mobs[0].at) > 32
  )
    return;
  return mobs[0].at;
}

const pathFloors = new Set([
  "grass_block",
  "dirt",
  "stone",
  "cobblestone",
  "andesite",
  "granite",
  "diorite",
  "deepslate",
]);

export function verifyCorridor(
  cfg: Config,
  adapter: MinecraftAdapter,
  w: World,
  plan: RetreatSample,
) {
  const supply = cfg.patrol?.supplyZone,
    mob = loneCreeper(w, plan.index > 0);
  if (
    !cfg.pilot ||
    !supply ||
    w.world !== cfg.world ||
    !mob ||
    !adapter.tracksCreeper?.(plan.entity, mob) ||
    !same(mob, plan.mob) ||
    !same(w.at, plan.path[plan.index])
  )
    return false;
  const map = new GuideMap(adapter, supply, cfg.pilot.protected, []);
  const risks = assess(w, 4).hazards;
  const heat = risks.filter((t) => t.cause !== "敌对生物");
  const other = risks.filter((t) => t.cause === "敌对生物" && !same(t.at, mob));
  for (let i = plan.index; i < plan.path.length; i++) {
    const p = plan.path[i];
    const floor = { ...p, y: p.y - 1 };
    if (
      !inside(p, cfg.zone, w.dimension) ||
      !inside(floor, supply, w.dimension) ||
      !pathFloors.has(adapter.blockAt(floor) ?? "") ||
      !map.walkable(p) ||
      exposed(p, heat) ||
      exposed(p, other) ||
      w.entities.some((e) => same(e.at, p)) ||
      (i > plan.index && !map.step(plan.path[i - 1], p))
    )
      return false;
  }
  return distance(mob, plan.path.at(-1)!) > careLimits.warning;
}

// Monotonic limits apply independently of the server's own per-tick checks.
// Credit a cell only when both observers agree, never when just dispatched.
export class Retreat {
  readonly sample: RetreatSample;
  readonly report: RetreatReport;
  readonly deadline: number;
  private sent = 0;
  private checked?: number;
  private previous?: number;

  constructor(plan: RetreatSample, now: number, mono: number) {
    this.sample = plan;
    this.deadline = mono + retreatMs - Math.max(0, now - plan.since);
    this.report = { since: plan.since, moved: 0, status: "moving" };
  }

  get expectedIndex() {
    return this.sent;
  }
  matches(s: RetreatSample | undefined) {
    return sameRetreat(this.sample, s);
  }
  live(now: number, mono: number) {
    return (
      now >= this.sample.since - 2000 &&
      now < this.sample.since + retreatMs &&
      mono < this.deadline &&
      (this.previous === undefined ||
        (mono >= this.previous && mono - this.previous <= 1500))
    );
  }
  next(s: RetreatSample, settled: boolean, now: number, mono: number) {
    if (!this.matches(s) || !this.live(now, mono) || s.index !== this.sent)
      return "stop";
    this.previous = mono;
    this.report.moved = s.index;
    if (s.phase === "moving") {
      if (
        this.checked !== undefined ||
        mono + careLimits.clearMs >= this.deadline
      )
        return "stop";
      return s.path[s.index + 1];
    }
    this.report.status = "checking";
    if (!settled) return this.checked === undefined ? "wait" : "stop";
    this.checked ??= mono;
    if (s.phase !== "clear" || mono - this.checked < careLimits.clearMs)
      return "wait";
    this.report.status = "clear";
    return "clear";
  }
  dispatch(s: RetreatSample, at: Pos, now: number, mono: number) {
    if (
      !this.matches(s) ||
      !this.live(now, mono) ||
      this.report.status !== "moving" ||
      s.phase !== "moving" ||
      s.index !== this.sent ||
      this.sent !== this.report.moved ||
      !same(s.path[this.sent + 1], at) ||
      mono + careLimits.clearMs >= this.deadline
    )
      throw Error("撤离路线或时间已变化");
    this.sent++;
  }
}
