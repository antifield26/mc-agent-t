import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import {
  farmRecord,
  farmView,
  rememberFarm,
  recoveryPlan,
  type FarmRecord,
  type FarmReport,
} from "../cognition/farm-report.ts";
import {
  farmAttempt,
  farmWindow,
  type FarmPolicy,
} from "../cognition/farm-time.ts";
import {
  PhantomWatch,
  phantomWarning,
  watchProblems,
  localWatchProblem,
} from "../cognition/farm-watch.ts";
import { matchesStock, type GardenTerms } from "../cognition/garden.ts";
import { wheatAction } from "../cognition/grain.ts";
import { assess, careLimits } from "../cognition/survival.ts";
import {
  Retreat,
  loneCreeper,
  verifyCorridor,
  sameRetreat,
  type RetreatSample,
} from "../cognition/farm-retreat.ts";
import { distance, inside, same, type Pos, type World } from "../contracts.ts";
import { bridge } from "./orders.ts";
import type { Scheduler } from "./scheduler.ts";
import type { Presence } from "./session.ts";

type Run = {
  id: string;
  cancel: AbortController;
  started: number;
  monotonic: number;
  opened: boolean;
  worker?: string;
  health?: number;
  travel: { spent: number; since: number };
  progress: number;
  errors: number;
  record: FarmReport;
  timer?: NodeJS.Timeout;
  flightTimer?: NodeJS.Timeout;
  sightTimer?: NodeJS.Timeout;
  waiting?: { mono: number; time: number; server: number; duration: number };
  canopy?: { from: Pos; to: Pos; began: number; waiting: boolean };
  survey?: {
    at: Pos;
    began: number;
    server: number;
    wall: number;
    last: number;
    checked: number;
    sampled: number;
  };
  flight?: Retreat;
  warning?: number;
  initialSight?: RetreatSample;
  watch?: PhantomWatch;
  checkLogged?: number;
  assessed?: boolean;
  firstWarning?: ReturnType<typeof phantomWarning>;
};

const clockReady = (p: FarmPolicy) =>
  !p.requireSync || existsSync("/run/systemd/timesync/synchronized");
const surveyHazard = "重新核实安全时遇险，已收工";
const canopyLost = "等麦许可或落点未能双端确认，已收工";
const surveyLost = "受阻后的安全复查中断，已收工";
const arrival = "有玩家进入，结束空服农务";
const restart = "服务曾中断，本时段不补跑";

// A shift owns a separate login. It never creates a player, a general dispatch
// permission or a goal. GameSession continues polling even during a long step.
export class FarmShift {
  private readonly h: Scheduler;
  private readonly key: string;
  private readonly policy?: FarmPolicy;
  private state: FarmRecord;
  private invalid = false;
  private previous?: { time: number; mono: number };
  private current?: Run;
  private pending?: Promise<void>;

  constructor(host: Scheduler) {
    this.h = host;
    const { cfg, store } = host;
    this.policy = cfg.farmShift;
    this.key = JSON.stringify(["camp.farm", cfg.world, cfg.MC_USERNAME]);
    this.state = { paused: false };
    let stored: unknown;
    try {
      stored = store.get(this.key, this.state);
    } catch {
      this.invalid = true;
      return;
    }
    const read = farmRecord.safeParse(stored);
    if (!read.success) {
      this.invalid = true;
      return;
    }
    this.state = read.data;
    if (this.state.last && !this.state.last.finished) {
      this.state.last.finished = Date.now();
      this.state.last.reason = restart;
      const { recovery } = this.state.last;
      if (recovery && recovery.status !== "ready") recovery.status = "stopped";
      if (this.state.last.watch && this.state.last.watch.status !== "clear")
        this.state.last.watch.status = "stopped";
      if (this.state.last.retreat && this.state.last.retreat.status !== "clear")
        this.state.last.retreat.status = "stopped";
      if (this.state.last.canopy?.status === "planned")
        this.state.last.canopy.status = "stopped";
      this.save("farm.interrupted");
    }
  }

  get waitingUnderCover() {
    return !!this.current?.canopy?.waiting;
  }

  get connecting() {
    return !!this.current?.opened && !this.current.worker;
  }
  get attempt() {
    return this.current?.record.start;
  }
  get token() {
    return this.current?.id;
  }
  watchReady() {
    const r = this.current;
    if (r?.watch?.report.status === "checking" && this.allowed()) {
      this.watch();
      if (
        this.current === r &&
        r.checkLogged !== undefined &&
        Date.now() - r.checkLogged >= careLimits.clearMs
      )
        return r.watch.ready(performance.now());
    }
  }
  get exclusive() {
    return !!this.current || !!this.pending;
  }
  async settled() {
    await this.pending;
  }

  private save(event?: string) {
    try {
      this.h.store.set(this.key, this.state);
      if (event) this.h.store.log(event, this.state);
      return true;
    } catch {
      // The attempt marker must be durable before even requesting the
      // server lease. A failed report write must not prevent disconnection.
      this.invalid = true;
      return false;
    }
  }

  // The receipt, action ticket and report share one SQLite transaction.
  // Publish the in-memory count only after that transaction commits.
  credit(start: number, action: GardenTerms["action"], recovered: boolean) {
    const last = this.state.last;
    if (!last || last.start !== start || this.invalid) return;
    const updated = { ...last };
    if (action === "seed") updated.cleared++;
    if (action === "sow") updated.planted++;
    if (action === "reap") updated.harvested++;
    if (action === "bread") updated.bread++;
    if (recovered) updated.recovered = (last.recovered ?? 0) + 1;
    this.h.store.set(this.key, { ...this.state, last: updated });
    this.h.store.log("farm.progress", updated);
    return () => {
      Object.assign(last, updated);
    };
  }

  pause(paused: boolean) {
    if (!this.policy || this.invalid) throw Error("空服农务未配置或记录待核");
    this.state.paused = paused;
    this.previous = undefined;
    if (paused) this.stop("运营者已暂停空服农务");
    if (this.invalid || !this.save(paused ? "farm.paused" : "farm.resumed"))
      throw Error("农务记录无法保存，暂停上线");
    return this.view();
  }

  private configured() {
    const { cfg, patrol, stopped } = this.h;
    return !!(
      this.policy &&
      !this.invalid &&
      !this.state.paused &&
      !stopped &&
      cfg.AUTONOMY &&
      cfg.CAMP_WHEAT &&
      cfg.CAMP_GARDEN &&
      cfg.SELF_CARE &&
      cfg.sessionMode === "dynamic" &&
      patrol.mode() === "active" &&
      clockReady(this.policy)
    );
  }

  private paired(sample: Presence) {
    const f = sample.farm;
    return !!(
      this.policy &&
      f &&
      !f.blocked &&
      !f.occupied &&
      !sample.players.length &&
      isDeepStrictEqual(f.policy, this.policy) &&
      Math.abs(f.time - Date.now()) <= 2000 &&
      sample.world === this.h.cfg.world &&
      sample.pilotVersion === this.h.cfg.pilot?.version
    );
  }

  private safe(w: World) {
    const { cfg } = this.h;
    const risk = assess(w, 4);
    return (
      w.online &&
      w.world === cfg.world &&
      w.dimension === "overworld" &&
      inside(w.at, cfg.patrol?.supplyZone, w.dimension) &&
      !w.danger &&
      !risk.threat &&
      w.health >= 16 &&
      w.health >= (this.current?.health ?? 0) &&
      !(risk.hungry && !risk.stock)
    );
  }

  private ready(sample: Presence) {
    const h = this.h;
    const care = h.survival.view();
    return (
      h.farmIdle() &&
      !care.episode &&
      !care.rations.pending &&
      h.garden.farmAvailable(sample)
    );
  }

  private within(r: Run) {
    const now = Date.now(),
      elapsed = performance.now() - r.monotonic;
    return (
      now >= r.started &&
      now < r.record.until &&
      elapsed >= 0 &&
      elapsed < r.record.until - r.started &&
      Math.abs(now - r.started - elapsed) <= 2000
    );
  }

  allowed() {
    const r = this.current,
      s = this.h.session.farmSample();
    return !!(
      r?.opened &&
      r.worker &&
      !r.cancel.signal.aborted &&
      this.within(r) &&
      this.configured() &&
      s &&
      this.paired(s) &&
      s.worker &&
      s.workerSession === r.worker &&
      s.farm?.busy &&
      s.farm.account &&
      s.farm.active === r.id
    );
  }

  private sessionValid(s: Presence) {
    const r = this.current;
    return !!(
      r &&
      this.allowed() &&
      s.worker &&
      s.workerSession === r.worker &&
      s.workerDimension === "overworld" &&
      s.farm?.busy &&
      s.farm.account &&
      s.farm.active === r.id &&
      this.paired(s) &&
      this.ready(s)
    );
  }

  accepts(s: Presence) {
    const recovery = this.current?.record.recovery;
    return (!recovery || recovery.status === "ready") && this.safeSession(s);
  }

  private cleared(s: Presence) {
    const edge = this.current?.canopy,
      observed = s.farm?.canopy;
    if (
      edge
        ? !observed ||
          !same(edge.from, observed.from) ||
          !same(edge.to, observed.to) ||
          (this.current?.record.canopy?.status === "sheltered" &&
            observed.phase !== "sheltered")
        : observed
    )
      return false;
    const watch = this.current?.watch;
    if (
      watch
        ? watch.report.status !== "clear" ||
          !watch.matches(s.farm?.watch) ||
          s.farm?.watch?.phase !== "clear" ||
          s.farm.retreat
        : s.farm?.watch
    )
      return false;
    const flight = this.current?.flight,
      plan = s.farm?.retreat;
    return flight
      ? flight.report.status === "clear" &&
          plan?.phase === "clear" &&
          flight.matches(plan)
      : !plan;
  }

  private safeSession(s: Presence) {
    return (
      this.cleared(s) &&
      this.sessionValid(s) &&
      this.safe(this.h.adapter.snapshot())
    );
  }

  private retreatReady(s: Presence, w: World, observed = w.at) {
    const h = this.h,
      r = this.current,
      plan = s.farm?.retreat;
    return !!(
      r &&
      !r.watch &&
      !s.farm?.watch &&
      plan &&
      this.policy?.retreat &&
      plan.since >= r.record.start &&
      plan.since <= s.farm!.time &&
      this.sessionValid(s) &&
      s.workerAt &&
      same(s.workerAt, observed) &&
      !s.garden?.blocked &&
      s.garden?.stock?.grain &&
      matchesStock(w, s.garden) &&
      w.health >= (r.health ?? 0) &&
      !h.store.get<string[]>("disabled", []).includes("moveTo")
    );
  }

  private retreatValid(s: Presence, w: World) {
    const plan = s.farm?.retreat;
    return (
      !!plan &&
      this.retreatReady(s, w) &&
      verifyCorridor(this.h.cfg, this.h.adapter, w, plan)
    );
  }

  // A poll may span the landing of the one dispatched step. The game stream
  // and bridge can also straddle the tracked creeper's next block boundary.
  // Never credit or act on either mismatch. Only request fresh observations
  // from a stationary cell while both parties still see the same entity.
  private async align(r: Run, s: Presence, w: World, signal: AbortSignal) {
    const first = s.farm?.retreat;
    if (!first) throw Error("服务端未确认退路");
    const limit = performance.now() + 350;
    const stop = AbortSignal.any([signal, AbortSignal.timeout(350)]);
    const expected = r.flight?.expectedIndex ?? 0;
    for (let check = 0; check < 3; check++) {
      const plan = s.farm?.retreat,
        mob = loneCreeper(w, !!r.flight);
      if (!plan || !mob || (same(mob, plan.mob) && plan.index === expected))
        break;
      const lagging =
        plan.index + 1 === expected &&
        plan.index === r.flight?.report.moved &&
        plan.phase === "moving";
      if (
        !sameRetreat(first, plan) ||
        (r.flight && !r.flight.matches(plan)) ||
        (plan.index !== expected && !lagging) ||
        expected >= plan.path.length ||
        !same(w.at, plan.path[expected]) ||
        distance(mob, plan.mob) > Math.sqrt(3) ||
        !this.retreatReady(s, w, plan.path[plan.index]) ||
        !verifyCorridor(this.h.cfg, this.h.adapter, w, {
          ...plan,
          index: expected,
          mob,
        })
      )
        throw Error("无法持续确认同一目标或退路");
      // Back-to-back HTTP reads can all finish before even one game tick.
      // Let entity packets catch up without moving or extending the lease.
      await delay(60, undefined, { signal: stop });
      s = await this.h.session.farmPresence(r.id, stop);
      stop.throwIfAborted();
      if (performance.now() >= limit) throw Error("重观测已超时");
      w = this.h.adapter.snapshot();
      if (
        !s.farm?.retreat ||
        !sameRetreat(first, s.farm.retreat) ||
        s.farm.retreat.index < plan.index ||
        s.farm.retreat.index > expected
      )
        throw Error("重观测时撤离许可发生变化");
    }
    return s;
  }

  // A fresh read for this one internal movement, never for food or cultivation.
  async confirmRetreat(signal: AbortSignal) {
    const r = this.current;
    if (!r?.flight || !this.allowed()) throw Error("没有有效撤离许可");
    const s = await this.h.session.farmPresence(r.id, signal);
    return this.align(r, s, this.h.adapter.snapshot(), signal);
  }

  authorizeRetreat(at: Pos, w: World, s?: Presence) {
    const r = this.current;
    if (
      !r?.flight ||
      !s?.farm?.retreat ||
      !this.retreatValid(s, w) ||
      r.record.steps >= this.h.cfg.MAX_STEPS ||
      Date.now() + careLimits.clearMs >= r.record.until
    )
      throw Error("短撤条件已变化");
    r.flight.dispatch(s.farm.retreat, at, Date.now(), performance.now());
    r.record.steps++;
    if (!this.save("farm.retreatStep")) throw Error("无法记录撤离步数");
  }

  private async withdraw(r: Run, s: Presence, w: World) {
    const h = this.h;
    let plan = s.farm?.retreat,
      now = Date.now(),
      mono = performance.now();
    // The spawn chunk can arrive before the first entity packet. Only wait
    // at the exact login point while the server still tracks the same threat.
    // There is no grace period after a sighting, step, or loss of observation.
    if (r.initialSight && !sameRetreat(r.initialSight, plan))
      return this.stop("登录点的撤离许可已变化，已收工");
    if (
      plan &&
      !r.flight &&
      r.record.steps === 0 &&
      this.policy?.retreat &&
      r.warning === undefined &&
      !plan.index &&
      plan.phase === "moving" &&
      plan.since >= r.record.start &&
      plan.since <= s.farm!.time &&
      s.farm!.time - plan.since < 2000 &&
      now - plan.since < 2000 &&
      mono - r.monotonic < 5000 &&
      this.sessionValid(s) &&
      w.online &&
      w.world === h.cfg.world &&
      w.dimension === "overworld" &&
      inside(w.at, h.cfg.patrol?.supplyZone, w.dimension) &&
      s.workerAt &&
      same(w.at, s.workerAt) &&
      same(w.at, plan.path[0]) &&
      w.health >= 18 &&
      w.food >= 14 &&
      !w.danger &&
      !w.hazards.length &&
      !w.hostiles?.length &&
      !w.entities.length
    ) {
      r.initialSight = plan;
      r.record.reason = "等待登录点的首份生物观测";
      return;
    }
    if (plan) {
      const mob = loneCreeper(w, !!r.flight);
      if (
        mob &&
        (!same(mob, plan.mob) ||
          (r.flight && plan.index !== r.flight.expectedIndex))
      ) {
        try {
          s = await this.align(r, s, w, r.cancel.signal);
        } catch {
          if (this.current === r)
            this.stop("无法持续确认同一目标或退路，已收工");
          return;
        }
        if (this.current !== r) return;
        plan = s.farm?.retreat;
        w = h.adapter.snapshot();
        now = Date.now();
        mono = performance.now();
      }
    }
    if (!plan || !this.retreatValid(s, w))
      return this.stop("无法确认整条退路或现场，已收工");
    if (!r.flight) {
      if (
        plan.index ||
        plan.phase !== "moving" ||
        r.record.steps + plan.path.length - 1 > h.cfg.MAX_STEPS ||
        now + careLimits.clearMs >= r.record.until
      )
        return this.stop("撤离起点、步数或时间不足，已收工");
      r.initialSight = undefined;
      r.flight = new Retreat(plan, now, mono);
      r.record.retreat = r.flight.report;
      r.record.reason = "正在远离苦力怕";
      r.flightTimer = setTimeout(
        () => {
          if (this.current === r && r.flight?.report.status !== "clear")
            this.stop("短撤与复查超时，已收工");
        },
        Math.max(0, r.flight.deadline - mono),
      );
      if (!this.save("farm.retreat")) return this.stop("无法记录撤离，已收工");
    }
    r.health = w.health;
    const flight = r.flight;
    const prior = flight.report.status;
    const next = flight.next(plan, h.adapter.settled?.() ?? true, now, mono);
    if (next === "stop") return this.stop("短撤未能按时核实落点或路线，已收工");
    if (next === "wait" || next === "clear") {
      if (!this.safe(w)) return this.stop("复查期间再次遇险，已收工");
      if (next === "clear") {
        clearTimeout(r.flightTimer);
        r.progress = now;
        r.record.reason = "短撤后已连续安全至少 4 秒，重新核实农务";
      } else r.record.reason = "已离开警戒范围，等待现场持续安全";
      if (
        prior !== flight.report.status &&
        !this.save(next === "clear" ? "farm.retreatClear" : "farm.retreatCheck")
      )
        return this.stop("无法保存撤离结果，已收工");
      if (next === "clear") this.recovered(r);
      return;
    }
    try {
      await h.skills.retreatStep(this, next, r.cancel.signal);
    } catch {
      if (this.current === r) this.stop("撤离途中条件变化，已收工");
    }
  }

  hazard(): void {
    const r = this.current;
    if (r?.survey) return this.stop(surveyHazard);
    if (r?.canopy) return this.stop("遇险，已结束空服农务");
    if (
      r?.opened &&
      this.policy?.phantomWatch &&
      !r.flight &&
      !r.initialSight &&
      !r.record.steps &&
      r.watch?.report.status !== "clear"
    ) {
      if (r.watch) return this.watch();
      const warning = phantomWarning(
        this.h.cfg,
        this.h.adapter,
        this.h.adapter.snapshot(),
      );
      if (!r.assessed && warning && performance.now() - r.monotonic >= 5000)
        return this.stop(watchProblems.first);
      if (
        !r.assessed &&
        warning &&
        (!r.firstWarning ||
          r.firstWarning.every(
            (e, i) =>
              e.entity === warning[i]?.entity && e.range <= warning[i].range,
          ))
      ) {
        // Never retain mutable positions returned by an adapter across frames.
        const earlier = r.firstWarning;
        r.firstWarning = warning.map((e, i) => ({
          ...e,
          // Preserve a sighting even if another alarm arrived before the
          // bridge identified the target. Only rechecks read this latch.
          ...(earlier?.[i]?.visible ? { visible: true } : {}),
        }));
        return;
      }
    }
    if (
      r?.opened &&
      !r.watch &&
      r.firstWarning === undefined &&
      this.policy?.retreat &&
      r.flight?.report.status !== "clear" &&
      (!r.worker || !this.pending || r.flight) &&
      loneCreeper(this.h.adapter.snapshot())
    ) {
      // A local warning can precede the next server observation. Do not
      // grant an action here. A matching server corridor is still mandatory.
      r.warning ??= performance.now();
      return;
    }
    this.stop("遇险，已结束空服农务");
  }

  async confirm(signal: AbortSignal) {
    const r = this.current;
    if (!r || !this.allowed()) throw Error("空服农务已结束");
    try {
      return await this.h.session.confirmFarm(r.id, signal);
    } catch (e) {
      if (this.current === r) this.stop("会话、现场或授权已变化");
      throw e;
    }
  }

  watch(): void {
    const r = this.current;
    if (!r) return;
    if (!this.within(r)) return this.stop("已到结束时间或时钟变化");
    if (
      !this.configured() ||
      (!this.connecting && !this.h.session.farmSample())
    )
      return this.stop("失去有效观察或农务授权");
    if (!r.worker && Date.now() - r.started >= 30_000)
      return this.stop("未及时核实角色身份");
    if (!r.worker) return;
    const w = this.h.adapter.snapshot();
    if (
      r.canopy &&
      r.record.canopy?.status === "planned" &&
      (!this.safe(w) ||
        w.health < 18 ||
        w.food <= 16 ||
        !this.h.adapter.hostileSight?.()?.every((e) => e.range > 17) ||
        !(same(w.at, r.canopy.from) || same(w.at, r.canopy.to)) ||
        performance.now() - r.canopy.began >= 4000)
    )
      return this.stop("身体、区域或安全条件已变化");
    if (
      r.survey &&
      (!same(w.at, r.survey.at) ||
        !this.safe(w) ||
        performance.now() - r.survey.last > 1000)
    )
      return this.stop(surveyLost);
    if (r.watch && r.watch.report.status !== "clear") {
      const reason = r.watch.check(
        this.h.cfg,
        this.h.adapter,
        w,
        Date.now(),
        performance.now(),
      );
      if (reason || w.health < (r.health ?? 0))
        this.stop(reason ?? "观察幻翼期间受伤，已收工");
      return;
    }
    if (r.flight && r.flight.report.status !== "clear") {
      const sight = loneCreeper(w, true);
      if (
        !r.flight.live(Date.now(), performance.now()) ||
        !sight ||
        !this.h.adapter.tracksCreeper?.(r.flight.sample.entity, sight) ||
        w.health < (r.health ?? 0) ||
        !inside(w.at, this.h.cfg.patrol?.supplyZone, w.dimension)
      )
        this.stop("撤离时失去观察或现场条件已变化");
      return;
    }
    if (!this.safe(w)) {
      if (
        this.policy?.retreat &&
        !r.flight &&
        !r.watch &&
        loneCreeper(w) &&
        w.health >= (r.health ?? 0) &&
        w.world === this.h.cfg.world &&
        inside(w.at, this.h.cfg.patrol?.supplyZone, w.dimension) &&
        (r.warning === undefined || performance.now() - r.warning < 1500)
      )
        return this.hazard();
      this.stop("身体、区域或安全条件已变化");
    }
  }

  stop(reason: string) {
    this.previous = undefined;
    const r = this.current;
    if (!r) return;
    this.current = undefined;
    clearTimeout(r.timer);
    clearTimeout(r.sightTimer);
    const recovery = r.record.recovery;
    if (recovery && recovery.status !== "ready") recovery.status = "stopped";
    clearTimeout(r.flightTimer);
    if (r.record.retreat && r.record.retreat.status !== "clear")
      r.record.retreat.status = "stopped";
    if (r.record.watch && r.record.watch.status !== "clear")
      r.record.watch.status = "stopped";
    if (r.record.canopy?.status === "planned")
      r.record.canopy.status = "stopped";
    r.cancel.abort();
    if (r.opened) this.h.session.releaseFarm();
    r.record.reason = reason;
    r.record.finished = Date.now();
    this.save("farm.ended");
  }

  private run(r: Run, task: () => Promise<void>) {
    this.pending = task()
      .catch(() => {
        if (this.current === r) this.stop("无法核实农务结果，等待复查");
      })
      .finally(() => {
        this.pending = undefined;
      });
  }

  // Observe both sides of the boundary. Starting the process in the middle
  // of a window, a stale sample or a jump in system time cannot trigger it.
  observe(s: Presence, idle: boolean, worldReady: boolean, superseded = false) {
    const p = this.policy;
    if (!p) return false;
    const now = Date.now(),
      mono = performance.now(),
      current = this.current;
    // A server-side disconnect can arrive before the next HTTP sample.
    // Only refine an ambiguous exit for the same window, never an operator stop.
    const last = this.state.last;
    if (
      !this.invalid &&
      last &&
      !s.farm?.busy &&
      s.farm?.ended &&
      s.farm.last?.start === last.start &&
      (last.serverCount ?? last.count) === s.farm.last.count &&
      s.world === this.h.cfg.world &&
      s.pilotVersion === this.h.cfg.pilot?.version &&
      !s.farm.blocked &&
      Math.abs(s.farm.time - now) <= 2000 &&
      isDeepStrictEqual(p, s.farm.policy)
    ) {
      const reason = (
        {
          arrival,
          unsafe: "受伤或现场不安全，已收工",
          hurt: "生命过低或受伤，已收工",
          environment: "身体状态、环境或所在区域不安全，已收工",
          hostile: "附近出现其他敌对生物，已收工",
          hostiles: "附近有多个敌对生物，已收工",
          phantom: "遇到不符合观察条件的幻翼，已收工",
          watchOccluded: "服务端确认幻翼视线被遮挡，已收工",
          watchMissing: "服务端无法继续追踪原幻翼，已收工",
          watchStale: "服务端观测或计时已失效，已收工",
          watchLost: "无法持续确认幻翼或原地安全，已收工",
          approaching: "幻翼接近或飞低，已收工",
          watchTimeout: "观察幻翼超时，已收工",
          noRoute: "当前威胁或退路不符合短撤条件，已收工",
          interrupted: "短撤观察中断或超时，已收工",
          targetLost: "无法继续确认原先的普通苦力怕，已收工",
          additional: "避险期间出现其他敌对生物，已收工",
          deviation: "短撤落点、距离或耗时不再安全，已收工",
          corridor: "短撤路上或落点附近出现障碍或危险，已收工",
          again: "避险后再次遇险，已收工",
        } as const
      )[s.farm.ended];
      if (current) {
        last.exit = s.farm.ended;
        this.stop(reason);
        return true;
      }
      if (
        last.finished &&
        !last.exit &&
        (localWatchProblem(last.reason) ||
          [
            surveyHazard,
            surveyLost,
            canopyLost,
            "遇险，已结束空服农务",
            "身体、区域或安全条件已变化",
            "安全、库存或授权条件不足",
            "无法持续确认幻翼或原地安全，已收工",
            "角色断线，本时段不重连",
            "农务许可或角色会话已结束",
            "会话、现场或授权已变化",
          ].includes(last.reason))
      ) {
        last.exit = s.farm.ended;
        if (s.farm.ended !== "watchLost" || !localWatchProblem(last.reason))
          last.reason = reason;
        this.save("farm.exitConfirmed");
      }
    }
    if (current) {
      if (
        !this.configured() ||
        !this.within(current) ||
        !this.paired(s) ||
        !idle
      ) {
        this.stop(
          s.players.length || s.farm?.occupied
            ? arrival
            : "服务器状态或农务授权已变化",
        );
      } else if (current.opened) {
        if (
          !s.farm?.busy ||
          s.farm.active !== current.id ||
          (current.worker &&
            (!s.worker || current.worker !== s.workerSession || !worldReady))
        )
          this.stop("农务许可或角色会话已结束");
        else if (worldReady && s.worker && s.workerSession) {
          current.worker = s.workerSession;
          if (
            !s.garden &&
            // After a completed watch or retreat a poll can race our own
            // write. Ignore only that obsolete inventory and wait for a
            // fresh poll. A truly missing sample or changed plan still ends it.
            !(
              superseded &&
              !current.survey &&
              (current.watch || current.flight) &&
              s.farm.account &&
              this.cleared(s) &&
              this.safe(this.h.adapter.snapshot())
            ) &&
            (current.survey ||
              current.firstWarning ||
              current.flight ||
              current.initialSight ||
              s.farm?.retreat ||
              current.watch ||
              s.farm?.watch)
          )
            this.stop("避险期间无法确认菜圃状态，已收工");
          else if (!this.pending && s.garden)
            this.run(current, () => this.step(current, s));
        }
      }
      return true;
    }
    if (this.pending) return true;
    const prior = this.previous;
    this.previous = undefined;
    const available =
      idle &&
      this.configured() &&
      this.paired(s) &&
      !s.worker &&
      !s.farm!.account &&
      !s.farm!.busy &&
      !s.farm!.active;
    if (available) this.previous = { time: now, mono };
    const { start } = farmWindow(p, now);
    // Keep an explanation for a missed window without replacing a previous
    // harvest or counting the skip as work. Never turn a skip into a retry.
    if (
      !start ||
      this.invalid ||
      (this.state.last?.start ?? 0) >= start ||
      (this.state.skipped?.start ?? 0) >= start
    )
      return false;
    const skip = (reason: string) => {
      this.state.skipped = { start, reason };
      this.save("farm.skipped");
      return false;
    };
    if (this.state.paused) return skip("已暂停");
    if (
      !idle ||
      s.players.length ||
      s.farm?.occupied ||
      s.worker ||
      s.farm?.account
    )
      return skip("已有玩家或角色在线");
    if (!available) return skip("时间表、授权或服务端状态未确认");
    const at = farmAttempt(p, now, this.state.last);
    if (
      !at ||
      !prior ||
      prior.time >= start ||
      now - prior.time > 3000 ||
      Math.abs(now - prior.time - (mono - prior.mono)) > 1000
    )
      return skip("错过开头或时钟变化");
    if (!this.ready(s)) return skip("在途任务、菜圃或物资待核");
    const server = farmAttempt(p, now, s.farm!.last);
    if (!server) return skip("服务端已记下尝试或达到当日上限");
    delete this.state.skipped;
    const until = Math.min(
      at.start + p.duration * 60000,
      now + this.h.cfg.GOAL_TIMEOUT_MS,
    );
    const record: FarmReport = {
      ...at,
      ...(server.count !== at.count ? { serverCount: server.count } : {}),
      until,
      reason: "正在核实服务器许可",
      steps: 0,
      meals: 0,
      cleared: 0,
      planted: 0,
      harvested: 0,
      bread: 0,
    };
    const recovery = recoveryPlan(this.state.last, s.farm!, at.start);
    if (recovery) record.recovery = recovery;
    const recheck =
      recovery?.cause === "watchOccluded" && p.phantomRecheck
        ? { ...s.farm!.last! }
        : undefined;
    rememberFarm(this.state);
    this.state.last = record;
    if (!this.save("farm.attempt")) return false;
    const r: Run = {
      id: randomUUID(),
      cancel: new AbortController(),
      started: now,
      monotonic: mono,
      opened: false,
      travel: { since: now, spent: 0 },
      progress: now,
      errors: 0,
      record,
    };
    this.current = r;
    r.timer = setTimeout(() => {
      if (this.current === r) this.stop("本次农务时间已用完");
    }, until - now);
    this.run(r, async () => {
      const { cfg, adapter } = this.h;
      const reply = await bridge(
        cfg,
        "farm/start",
        {
          id: r.id,
          agent: cfg.MC_USERNAME,
          world: cfg.world,
          version: cfg.pilot!.version,
          policy: p,
          stamp: server,
          ...(recheck && { recheck }),
        },
        AbortSignal.any([r.cancel.signal, AbortSignal.timeout(2000)]),
      );
      if (this.current !== r) return;
      if (
        !isDeepStrictEqual(reply, { status: "reserved", id: r.id }) ||
        !this.within(r) ||
        !this.configured() ||
        !this.ready(s) ||
        Date.now() >= at.start + 5000
      )
        return this.stop("本时段未获双端许可");
      // A player can enter during the durable reservation. Ask again before
      // connecting and never borrow a login that is already on the server.
      const fresh = await this.h.session.farmPresence(r.id, r.cancel.signal);
      if (this.current !== r) return;
      if (
        !this.paired(fresh) ||
        fresh.worker ||
        fresh.farm?.account ||
        !this.ready(fresh) ||
        !this.within(r) ||
        !this.configured() ||
        Date.now() >= at.start + 5000
      )
        return this.stop("上线前空服或现场条件已变化");
      r.opened = true;
      r.record.reason = "角色正在上线";
      adapter.start();
    });
    return true;
  }

  private observePhantom(r: Run, s: Presence, w: World, now: number) {
    const h = this.h,
      plan = s.farm?.watch,
      mono = performance.now();
    const fail = () => this.stop(watchProblems.identity);
    if (
      !this.policy?.phantomWatch ||
      !plan ||
      !s.farm ||
      r.flight ||
      r.initialSight ||
      r.warning !== undefined ||
      s.farm.retreat ||
      r.record.steps ||
      !this.sessionValid(s) ||
      now + 3500 >= r.record.until ||
      (plan.recheck &&
        (!this.policy.phantomRecheck ||
          r.record.recovery?.cause !== "watchOccluded" ||
          plan.second !== undefined)) ||
      (plan.second !== undefined && !this.policy.phantomPair)
    )
      return fail();
    if (
      !s.workerAt ||
      !same(s.workerAt, w.at) ||
      !s.garden ||
      s.garden.blocked ||
      !s.garden.stock?.grain ||
      !matchesStock(w, s.garden)
    )
      return this.stop(watchProblems.stock);
    if (w.health < (r.health ?? 0)) return this.stop(watchProblems.hurt);

    if (
      !r.record.watch &&
      (now - plan.since >= 2000 || mono - r.monotonic >= 5000)
    )
      return this.stop(watchProblems.first);
    if (!r.watch) {
      if (
        r.assessed ||
        plan.phase === "clear" ||
        (r.firstWarning &&
          (r.firstWarning[0].entity !== plan.entity ||
            (r.firstWarning[1] && r.firstWarning[1].entity !== plan.second))) ||
        plan.since < r.started ||
        plan.since > s.farm.time
      )
        return fail();
      r.watch = new PhantomWatch(plan, { ...w.at }, now, mono, r.firstWarning);
      r.flightTimer = setTimeout(
        () => {
          if (this.current === r && r.watch?.report.status !== "clear")
            this.stop(watchProblems.timeout);
        },
        Math.max(0, r.watch.deadline - mono),
      );
    }
    const watch = r.watch,
      before = watch.report.status,
      waiting = watch.waitingForSight;
    if (!watch.matches(plan)) return fail();
    const reason = watch.check(h.cfg, h.adapter, w, now, mono);
    if (reason) return this.stop(reason);
    r.health = w.health;
    if (plan.phase === "clear" && !this.safe(w)) return fail();
    if (!watch.acquired) {
      if (!watch.observe(plan, s.farm.time, mono)) return fail();
      r.record.reason = "等待登录点的完整幻翼观测";
      return;
    }
    if (!r.record.watch) {
      r.record.watch = watch.report;
      r.record.reason =
        plan.second === undefined
          ? "在登录点原地观察幻翼"
          : "在登录点原地观察两只幻翼";
      if (!this.save("farm.watch")) return fail();
      if (plan.recheck) {
        r.record.reason = "上次幻翼被挡，原地等视线恢复";
        if (!this.save("farm.visibilityWait")) return fail();
        r.sightTimer = setTimeout(
          () => {
            if (this.current === r && watch.waitingForSight)
              this.stop(watchProblems.occluded);
          },
          Math.max(0, watch.visibilityDeadline - performance.now()),
        );
      }
    }
    if (!watch.observe(plan, s.farm.time, mono)) return fail();
    if (plan.recheck && !watch.waitingForSight && (waiting || r.sightTimer)) {
      clearTimeout(r.sightTimer);
      r.sightTimer = undefined;
      r.record.reason = "双端视线已恢复，继续原地观察";
      if (!this.save("farm.visibilityRestored")) return fail();
    }
    const status = watch.report.status;
    if (before === status) return;
    if (!this.safe(w)) return fail();
    if (status === "clear") {
      clearTimeout(r.flightTimer);
      r.progress = now;
      r.record.reason = "幻翼远离后连续安全至少 4 秒，重新核实农务";
    } else r.record.reason = "幻翼已远离，原地复查安全";
    if (!this.save(status === "clear" ? "farm.watchClear" : "farm.watchCheck"))
      return fail();
    // Anchor release to the durable check event as well as both clocks.
    // A slow SQLite commit must not shorten the auditable quiet interval.
    if (status === "checking") r.checkLogged = Date.now();
    if (status === "clear") this.recovered(r);
  }

  private recovered(r: Run) {
    const recovery = r.record.recovery;
    if (!recovery || recovery.status === "ready") return;
    recovery.status = "ready";
    r.survey = undefined;
    r.progress = Date.now();
    if (!this.save("farm.recoveryReady")) this.stop("无法保存复查结果，已收工");
  }

  // A clear login after a blocked attempt still needs consecutive fresh
  // samples. Existing watch/retreat paths already have their own quiet hold.
  private survey(r: Run, at: Pos, now: number, server: number) {
    const mono = performance.now(),
      prior = r.survey;
    if (!prior) {
      r.survey = {
        at: { ...at },
        began: mono,
        server,
        wall: now,
        last: mono,
        checked: server,
        sampled: now,
      };
      r.record.recovery!.status = "checking";
      r.record.reason = "上次遇险，原地复查登录点、身体和农务条件";
      if (!this.save("farm.recoveryCheck"))
        this.stop("无法保存复查记录，已收工");
      return;
    }
    if (
      !same(at, prior.at) ||
      mono < prior.last ||
      mono - prior.last > 1000 ||
      server < prior.checked ||
      server - prior.checked > 1000 ||
      now < prior.sampled ||
      now - prior.sampled > 1000
    )
      return this.stop(surveyLost);
    prior.last = mono;
    prior.checked = server;
    prior.sampled = now;
    if (
      Math.min(mono - prior.began, server - prior.server, now - prior.wall) >=
      careLimits.clearMs
    ) {
      r.record.reason = "受阻后已连续安全至少 4 秒，按当前库存和麦地续办";
      this.recovered(r);
    }
  }

  private async shelter(r: Run, w: World, to: Pos, now: number) {
    const h = this.h,
      from = { ...w.at };
    const signal = AbortSignal.any([
      r.cancel.signal,
      AbortSignal.timeout(3900),
    ]);
    r.canopy = { from, to, began: performance.now(), waiting: false };
    r.record.canopy = { since: now, status: "planned" };
    r.record.reason = "等麦，核实相邻树冠";
    // Burn the only attempt and charge the normal step before any network I/O.
    r.record.steps++;
    if (!this.save("farm.canopyPlan")) return this.stop("无法保存等麦计划");
    try {
      const result = await bridge(
        h.cfg,
        "farm/canopy",
        { farm: r.id, from, to },
        signal,
      );
      if (
        !isDeepStrictEqual(result, { status: "reserved" }) ||
        this.current !== r
      )
        throw Error("等麦许可未核实");
      await h.skills.farmCare(this, to, signal, (live, s) => {
        const time = Date.now();
        if (
          !s ||
          s.farm?.canopy?.phase !== "moving" ||
          !same(live.at, from) ||
          time + 4000 >= r.record.until ||
          !isDeepStrictEqual(w.inventory, live.inventory) ||
          h.garden.choose(live, r.travel, s, time, true, this) ||
          !isDeepStrictEqual(h.garden.canopySpot(live, s, this, time), to)
        )
          throw Error("等麦条件有变");
      });
      // The adapter may observe the landing just before the next server tick.
      for (let i = 0; i < 5; i++) {
        if (i) await delay(60, undefined, { signal });
        const s = await this.confirm(signal),
          live = h.adapter.snapshot();
        signal.throwIfAborted();
        if (
          this.current !== r ||
          !same(live.at, to) ||
          !s.workerAt ||
          !s.garden ||
          s.garden.blocked ||
          !matchesStock(live, s.garden) ||
          !isDeepStrictEqual(w.inventory, live.inventory) ||
          !h.adapter.hostileSight?.()?.every((e) => e.range > 17) ||
          h.adapter.blockAt({ ...to, y: to.y + 2 }) !== "oak_leaves"
        )
          break;
        if (s.farm?.canopy?.phase === "sheltered" && same(s.workerAt, to)) {
          r.record.canopy.status = "sheltered";
          r.record.reason = "已到相邻树冠下，重新核实麦地";
          r.progress = Date.now();
          r.travel = { spent: 1, since: r.progress };
          r.canopy.waiting = true;
          if (!this.save("farm.canopySheltered")) this.stop("无法保存等麦结果");
          return;
        }
      }
    } catch {
      // A lost reply never licenses a second movement.
    }
    if (this.current === r) this.stop(canopyLost);
  }

  private async step(r: Run, s: Presence) {
    const h = this.h,
      w = h.adapter.snapshot(),
      g = s.garden,
      now = Date.now();
    const waiting = r.waiting;
    r.waiting = undefined;
    if (
      r.survey &&
      (s.farm?.watch || s.farm?.retreat || r.warning !== undefined)
    )
      return this.stop(surveyHazard);
    if (
      (s.farm?.watch || r.watch || r.firstWarning !== undefined) &&
      r.watch?.report.status !== "clear"
    )
      return this.observePhantom(r, s, w, now);
    r.assessed = true;
    if (
      !r.watch &&
      (s.farm?.retreat || r.flight || r.initialSight) &&
      r.flight?.report.status !== "clear"
    )
      return this.withdraw(r, s, w);
    if (!this.safeSession(s) || !g || g.blocked || !g.stock?.grain)
      return this.stop("安全、库存或授权条件不足");
    r.health = w.health;
    if (r.record.steps >= h.cfg.MAX_STEPS) return this.stop("本次步数已用完");
    if (now + 3500 >= r.record.until) return this.stop("即将到点，提前收工");
    if (!s.workerAt || !same(s.workerAt, w.at) || !matchesStock(w, g)) {
      if (r.survey) return this.stop("复查期间位置或库存未对齐");
      if (now - r.progress >= 15000) this.stop("位置或库存未对齐");
      return;
    }
    const risk = assess(w, 4);
    if (r.record.recovery && r.record.recovery.status !== "ready")
      return this.survey(r, w.at, now, s.farm!.time);
    const signal = AbortSignal.any([
      r.cancel.signal,
      AbortSignal.timeout(15_000),
    ]);
    if (risk.needsFood && risk.stock) {
      r.record.reason = "吃随身普通口粮";
      r.record.steps++;
      await h.skills.farmCare(this, undefined, signal, (live, sample) => {
        if (
          !sample ||
          !this.accepts(sample) ||
          !sample.workerAt ||
          !same(sample.workerAt, live.at) ||
          !sample.garden ||
          sample.garden.blocked ||
          !matchesStock(live, sample.garden) ||
          !assess(live, 4).needsFood
        )
          throw Error("进食条件变化");
      });
      if (this.current !== r) return;
      h.session.invalidateGarden();
      r.record.meals++;
      r.progress = Date.now();
      if (!this.save("farm.meal")) this.stop("无法保存用餐记录");
      return;
    }
    if (!risk.short) return this.stop("随身口粮已够四份");
    if (
      g.stock.grain.wheat !== 3 &&
      (g.today >= h.cfg.limits.garden.daily ||
        g.used >= h.cfg.limits.garden.total)
    )
      return this.stop("收获额度已用完");
    const growing = g.plots.some(
      (p) =>
        p.crop === "wheat" &&
        p.stage === "growing" &&
        p.condition === "clear" &&
        p.age >= 0 &&
        p.age < 7,
    );
    // Waiting is not a supply trip. Preserve its cost through the first
    // real trip and start the travel clock when that trip actually starts.
    if (r.canopy?.waiting) r.travel.since = now;
    if (now - r.travel.since >= careLimits.supplyMs) {
      if (r.travel.spent) return this.stop("本次取料行程超时");
      r.travel = { since: now, spent: 0 };
    }
    const pick = h.garden.choose(w, r.travel, s, now, true, this);
    if (!pick) {
      const why = h.garden.wheatReason();
      r.record.reason = why ?? "核实安全通路与专用物资";
      if (
        growing &&
        g.stock.grain.wheat !== 3 &&
        (!r.travel.spent || r.canopy?.waiting) &&
        h.garden.waitingForGrowth
      ) {
        const mono = performance.now(),
          server = s.farm!.time;
        let duration = 0;
        if (waiting) {
          const elapsed = [
            mono - waiting.mono,
            now - waiting.time,
            server - waiting.server,
          ];
          if (elapsed.every((n) => n >= 0 && n <= 1000)) {
            const interval = Math.floor(Math.min(...elapsed));
            duration = waiting.duration + interval;
            r.record.growthMs = (r.record.growthMs ?? 0) + interval;
          }
        }
        if (
          this.policy?.canopyWait &&
          !r.record.canopy &&
          duration >= 2000 &&
          r.record.steps + 1 < h.cfg.MAX_STEPS &&
          now + 6000 < r.record.until
        ) {
          const to = h.garden.canopySpot(w, s, this, now);
          if (to) return this.shelter(r, w, to, now);
        }
        r.waiting = { mono, time: now, server, duration };
        r.progress = now;
        return;
      }
      if (now - r.progress >= 30_000) this.stop(r.record.reason);
      return;
    }
    if (r.canopy) r.canopy.waiting = false;
    if (!wheatAction(pick.action)) return this.stop("超出小麦作业范围");
    r.record.reason = h.garden.wheatReason() ?? "正在照料小麦";
    r.record.steps++;
    const ok = await h.garden.dispatch(
      pick,
      w.at,
      r.travel,
      signal,
      (cost) => {
        r.travel.spent += cost;
      },
      this,
    );
    if (this.current !== r) return;
    if (h.garden.pending) return this.stop("菜圃凭证待核，只查原单");
    if (!ok) {
      if (++r.errors >= 3 || signal.aborted)
        this.stop("现场反复变化，停止尝试");
      return;
    }
    r.progress = Date.now();
    r.errors = 0;
    if (pick.cost === 0) {
      r.travel = { since: r.progress, spent: 0 };
    }
  }

  view() {
    const s = this.h.session.farmSample(),
      policy = this.policy;
    return farmView(this.state, {
      policy,
      server: s?.farm,
      now: Date.now(),
      active: !!this.current,
      invalid: this.invalid,
      mismatch: !!(s && !isDeepStrictEqual(policy, s.farm?.policy)),
      clockReady: !policy || clockReady(policy),
      configured: this.configured(),
    });
  }
}
