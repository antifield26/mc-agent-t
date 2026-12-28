import {
  inside,
  same,
  type HostileSight,
  type MinecraftAdapter,
  type Pos,
  type World,
} from "../contracts.ts";
import type { Config } from "../config.ts";
import type { WatchSample } from "./farm-time.ts";
import type { FarmReport } from "./farm-report.ts";
import { careLimits, exposed, threats } from "./survival.ts";

// A matching server disconnect cannot explain a more specific local failure.
export const watchProblems = {
  occluded: "本地未能持续确认幻翼视线，已收工",
  view: "本地无法核实登录点或身体状态，已收工",
  stock: "观察时背包或位置与服务端不一致，已收工",
  identity: "幻翼观察许可或目标不一致，已收工",
  first: "未及时取得完整的幻翼初始观测，已收工",
  missing: "本地失去已观察的幻翼，已收工",
  stale: "本地幻翼观测已过期，已收工",
  extra: "本地发现额外威胁，已收工",
  closer: "幻翼正在接近，已收工",
  low: "本地观测到幻翼过低或过近，已收工",
  hurt: "观察幻翼期间受伤，已收工",
  timeout: "观察幻翼超时，已收工",
} as const;
export const localWatchProblem = (s: string) =>
  Object.values(watchProblems).some((reason) => reason === s);

function frame(cfg: Config, a: MinecraftAdapter, w: World) {
  if (
    !w.online ||
    w.world !== cfg.world ||
    w.dimension !== "overworld" ||
    !(w.health >= 18 && w.food >= 14) ||
    w.danger ||
    !inside(w.at, cfg.patrol?.supplyZone, w.dimension) ||
    exposed(
      w.at,
      threats(w).filter((t) => t.cause !== "敌对生物"),
    )
  )
    return;
  const contacts = a.hostileSight?.();
  if (
    !contacts ||
    contacts.some(
      (c) =>
        !Number.isFinite(c.height) ||
        !Number.isFinite(c.range) ||
        c.range < 0 ||
        !Number.isSafeInteger(c.entity) ||
        c.entity < 0,
    ) ||
    new Set(contacts.map((c) => c.entity)).size !== contacts.length
  )
    return;
  return contacts;
}

// The block-based alarm may precede the server's exact login sample. This
// only pins a warning while standing still. It never admits a target.
export function phantomWarning(cfg: Config, a: MinecraftAdapter, w: World) {
  const visible = frame(cfg, a, w)
    ?.filter((e) => e.range <= 17)
    .sort((a, b) => a.range - b.range);
  if (!visible?.length || visible.length > 2 || visible.some((e) => !e.phantom))
    return;
  const [first, second] = visible;
  if (
    first.range < 8 ||
    first.range > careLimits.warning + Math.sqrt(3) ||
    first.height < 5 ||
    (second &&
      (!cfg.farmShift?.phantomPair || second.range < 12 || second.height < 8))
  )
    return;
  return visible;
}

// The server checks exact admission distances at authentication. By the
// first network frame a target may already be farther away. Track by ID,
// including after their order by distance changes. Do not persist IDs.
export class PhantomWatch {
  readonly report: NonNullable<FarmReport["watch"]>;
  readonly deadline: number;
  private seen: number;
  private checking?: number;
  private serverCheck?: number;
  private acknowledged = false;
  private readonly first: WatchSample;
  private readonly origin: Pos;
  private readonly ranges = new Map<number, number>();
  private complete = false;
  private localVisible = false;
  private serverVisible = false;
  get waitingForSight() {
    return !!this.first.recheck && !(this.localVisible && this.serverVisible);
  }
  get visibilityDeadline() {
    return this.deadline - careLimits.retreatMs + 3000;
  }
  constructor(
    first: WatchSample,
    origin: Pos,
    now: number,
    mono: number,
    warning?: HostileSight[],
  ) {
    this.first = { ...first };
    this.origin = origin;
    this.deadline = mono + careLimits.retreatMs - (now - first.since);
    this.seen = mono;
    this.report = {
      since: first.since,
      status: "watching",
      ...(first.recheck ? { recheck: true as const } : {}),
      ...(first.second !== undefined ? { targets: 2 as const } : {}),
    };
    for (const e of warning ?? []) {
      this.ranges.set(e.entity, e.range);
      if (first.recheck && e.entity === first.entity && e.visible)
        this.localVisible = true;
    }
  }

  matches(next?: WatchSample) {
    return (
      !!next &&
      next.since === this.first.since &&
      next.entity === this.first.entity &&
      next.second === this.first.second &&
      next.recheck === this.first.recheck &&
      (next.phase !== "occluded" || (!!next.recheck && !this.serverVisible))
    );
  }
  get acquired() {
    return this.complete;
  }

  check(cfg: Config, a: MinecraftAdapter, w: World, now: number, mono: number) {
    if (mono >= this.deadline || now >= this.first.since + careLimits.retreatMs)
      return watchProblems.timeout;
    if (now < this.first.since || mono < this.seen || mono - this.seen > 1000)
      return watchProblems.stale;
    if (
      !this.complete &&
      (now - this.first.since >= 2000 ||
        mono >= this.deadline - careLimits.retreatMs + 2000)
    )
      return watchProblems.first;
    if (this.first.recheck) {
      if (
        !cfg.farmShift?.phantomRecheck ||
        !cfg.farmShift.phantomWatch ||
        this.first.second !== undefined
      )
        return watchProblems.identity;
      if (
        this.waitingForSight &&
        (now - this.first.since >= 3000 || mono >= this.visibilityDeadline)
      )
        return watchProblems.occluded;
    }
    const contacts = frame(cfg, a, w);
    if (!contacts || !same(w.at, this.origin)) return watchProblems.view;
    const { entity, second } = this.first;
    if (
      second !== undefined &&
      (!cfg.farmShift?.phantomPair || entity === second)
    )
      return watchProblems.identity;
    if (
      contacts.some(
        (e) => e.range <= 17 && e.entity !== entity && e.entity !== second,
      )
    )
      return watchProblems.extra;
    // Packets may arrive separately, interleaved with passive mobs or drops.
    // Once an ID has been seen even one missing sample is terminal.
    for (const id of [entity, second]) {
      if (id === undefined) continue;
      const e = contacts.find((c) => c.entity === id);
      const prior = this.ranges.get(id);
      if (!e) {
        if (prior !== undefined) return watchProblems.missing;
        continue;
      }
      if (!e.phantom || e.range > 32) return watchProblems.missing;
      if (prior !== undefined && e.range < prior) return watchProblems.closer;
      if (
        e.height < (id === entity ? 5 : 8) ||
        e.range < (id === entity ? 8 : 12)
      )
        return watchProblems.low;
      if (this.first.recheck) {
        // Unknown geometry is not evidence of an obstruction. Never allow
        // an already visible local target to disappear behind a block again.
        if (typeof e.visible !== "boolean" || (this.localVisible && !e.visible))
          return watchProblems.occluded;
        this.localVisible = e.visible;
      }
      this.ranges.set(id, e.range);
    }
    this.complete =
      this.ranges.has(entity) &&
      (second === undefined || this.ranges.has(second));
  }

  ready(mono: number) {
    if (
      !this.complete ||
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
    if (!this.matches(plan)) return false;
    if (
      this.waitingForSight &&
      (time - plan.since >= 3000 || mono >= this.visibilityDeadline)
    )
      return false;
    if (plan.phase !== "occluded") this.serverVisible = true;
    this.seen = mono;
    if (
      this.waitingForSight ||
      !this.complete ||
      [...this.ranges.values()].some((x) => x < 12) ||
      plan.phase === "watching"
    ) {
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
