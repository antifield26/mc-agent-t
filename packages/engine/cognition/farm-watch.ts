import {
  inside,
  same,
  type MinecraftAdapter,
  type Pos,
  type World,
} from "../contracts.ts";
import type { Config } from "../config.ts";
import type { WatchSample } from "./farm-time.ts";
import type { FarmReport } from "./farm-report.ts";
import { careLimits, exposed, threats } from "./survival.ts";

export function phantomSight(cfg: Config, a: MinecraftAdapter, w: World) {
  if (
    !w.online ||
    w.world !== cfg.world ||
    w.dimension !== "overworld" ||
    w.health < 18 ||
    w.food < 14 ||
    w.danger ||
    !inside(w.at, cfg.patrol?.supplyZone, w.dimension) ||
    exposed(
      w.at,
      threats(w).filter((t) => t.cause !== "敌对生物"),
    )
  )
    return;
  const sight = a.phantomSight?.();
  if (sight && sight.height >= 5 && sight.range >= 8 && sight.range <= 32)
    return sight;
}

// This state never grants a movement. The server samples the exact login
// distance; entity packets may first reach us after the phantom has flown out.
export class PhantomWatch {
  readonly report: NonNullable<FarmReport["watch"]>;
  readonly deadline: number;
  private seen: number;
  private range = 0;
  private checking?: number;
  private serverCheck?: number;
  private acknowledged = false;
  private readonly first: WatchSample;
  private readonly origin: Pos;
  constructor(first: WatchSample, origin: Pos, now: number, mono: number) {
    this.first = first;
    this.origin = origin;
    this.deadline = mono + careLimits.retreatMs - (now - first.since);
    this.seen = mono;
    this.report = { since: first.since, status: "watching" };
  }

  matches(next?: WatchSample) {
    return (
      !!next &&
      next.since === this.first.since &&
      next.entity === this.first.entity
    );
  }
  check(cfg: Config, a: MinecraftAdapter, w: World, now: number, mono: number) {
    if (mono >= this.deadline || now >= this.first.since + careLimits.retreatMs)
      return "观察幻翼超时，已收工";
    const sight = phantomSight(cfg, a, w);
    if (
      !sight ||
      sight.entity !== this.first.entity ||
      !same(w.at, this.origin) ||
      now < this.first.since ||
      mono < this.seen ||
      mono - this.seen > 1000
    )
      return "无法持续确认幻翼或原地安全，已收工";
    if (sight.range < this.range) return "幻翼正在接近，已收工";
    this.range = sight.range;
  }

  ready(mono: number) {
    if (
      this.report.status !== "checking" ||
      this.checking === undefined ||
      mono < this.seen ||
      mono - this.seen > 1000 ||
      mono - this.checking < careLimits.clearMs ||
      mono >= this.deadline
    )
      return;
    this.acknowledged = true;
    return this.first.since;
  }
  observe(plan: WatchSample, time: number, mono: number) {
    this.seen = mono;
    if (this.range < 12 || plan.phase === "watching") {
      return this.checking === undefined && plan.phase !== "clear";
    }
    if (this.checking === undefined) {
      this.checking = mono;
      this.serverCheck = time;
      this.report.status = "checking";
    }
    if (
      plan.phase === "clear" &&
      this.acknowledged &&
      mono - this.checking >= careLimits.clearMs &&
      time - this.serverCheck! >= careLimits.clearMs
    )
      this.report.status = "clear";
    return true;
  }
}
