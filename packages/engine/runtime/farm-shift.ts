import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import {
  farmAttempt,
  farmStamp,
  farmTime,
  farmWindow,
  type FarmPolicy,
} from "../cognition/farm-time.ts";
import { matchesStock, type GardenTerms } from "../cognition/garden.ts";
import { wheatAction } from "../cognition/grain.ts";
import { assess, careLimits } from "../cognition/survival.ts";
import { inside, same, type World } from "../contracts.ts";
import { bridge } from "./orders.ts";
import type { Scheduler } from "./scheduler.ts";
import type { Presence } from "./session.ts";

const total = z.int().nonnegative();
const report = farmStamp.extend({
  until: z.int().positive(),
  finished: z.int().positive().optional(),
  steps: total,
  meals: total,
  cleared: total,
  planted: total,
  harvested: total,
  bread: total,
  recovered: total.optional(),
  reason: z.string().max(160),
});
type Report = z.infer<typeof report>;
const skip = z.strictObject({
  start: farmStamp.shape.start,
  reason: z.string().max(80),
});
const saved = z.strictObject({
  paused: z.boolean(),
  last: report.optional(),
  skipped: skip.optional(),
});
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
  record: Report;
  timer?: NodeJS.Timeout;
};

const clockReady = (p: FarmPolicy) =>
  !p.requireSync || existsSync("/run/systemd/timesync/synchronized");
const arrival = "有玩家进入，结束空服农务";
const restart = "服务曾中断，本时段不补跑";

// A shift owns a separate login. It never creates a player, a general dispatch
// permission or a goal. GameSession continues polling even during a long step.
export class FarmShift {
  private readonly h: Scheduler;
  private readonly key: string;
  private readonly policy?: FarmPolicy;
  private state: z.infer<typeof saved>;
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
    const read = saved.safeParse(stored);
    if (!read.success) {
      this.invalid = true;
      return;
    }
    this.state = read.data;
    if (this.state.last && !this.state.last.finished) {
      this.state.last.finished = Date.now();
      this.state.last.reason = restart;
      this.save("farm.interrupted");
    }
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

  accepts(s: Presence) {
    const r = this.current;
    return !!(
      r &&
      this.allowed() &&
      s.worker &&
      s.workerSession === r.worker &&
      s.farm?.busy &&
      s.farm.account &&
      s.farm.active === r.id &&
      this.paired(s) &&
      this.ready(s) &&
      this.safe(this.h.adapter.snapshot())
    );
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

  watch() {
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
    if (r.worker && !this.safe(this.h.adapter.snapshot()))
      this.stop("身体、区域或安全条件已变化");
  }

  stop(reason: string) {
    this.previous = undefined;
    const r = this.current;
    if (!r) return;
    this.current = undefined;
    clearTimeout(r.timer);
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
  observe(s: Presence, idle: boolean, worldReady: boolean) {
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
      isDeepStrictEqual(p, s.farm.policy)
    ) {
      const reason =
        s.farm.ended === "arrival" ? arrival : "受伤或现场不安全，已收工";
      if (current) {
        this.stop(reason);
        return true;
      }
      if (
        last.finished &&
        [
          "角色断线，本时段不重连",
          "农务许可或角色会话已结束",
          "会话、现场或授权已变化",
        ].includes(last.reason)
      ) {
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
          if (!this.pending && s.garden)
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
    const record: Report = {
      ...at,
      until,
      reason: "正在核实服务器许可",
      steps: 0,
      meals: 0,
      cleared: 0,
      planted: 0,
      harvested: 0,
      bread: 0,
    };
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

  private async step(r: Run, s: Presence) {
    const h = this.h,
      w = h.adapter.snapshot(),
      g = s.garden,
      now = Date.now();
    if (!this.accepts(s) || !g || g.blocked || !g.stock?.grain)
      return this.stop("安全、库存或授权条件不足");
    r.health = w.health;
    if (r.record.steps >= h.cfg.MAX_STEPS) return this.stop("本次步数已用完");
    if (now + 3500 >= r.record.until) return this.stop("即将到点，提前收工");
    if (!s.workerAt || !same(s.workerAt, w.at) || !matchesStock(w, g)) {
      if (now - r.progress >= 15000) this.stop("位置或库存未对齐");
      return;
    }
    const risk = assess(w, 4);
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
        !r.travel.spent &&
        h.garden.waitingForGrowth
      ) {
        r.progress = now;
        return;
      }
      if (now - r.progress >= 30_000) this.stop(r.record.reason);
      return;
    }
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
      p = this.policy,
      now = Date.now();
    const enabled = !!p,
      active = !!this.current,
      last = this.state.last;
    const mismatch = !!(s && !isDeepStrictEqual(p, s.farm?.policy));
    const { paused, skipped } = this.state;
    const missed = skipped
      ? "北京时间 " +
        farmTime(skipped.start) +
        " 跳过，" +
        skipped.reason +
        "。"
      : "";
    const blocked = !!(
      this.invalid ||
      s?.farm?.blocked ||
      mismatch ||
      (p && !clockReady(p))
    );
    const slot = p ? farmWindow(p, now) : undefined;
    const next = slot?.next;
    const summary = !enabled
      ? "未启用空服农务。"
      : paused
        ? "空服农务已暂停。"
        : this.invalid
          ? "空服农务记录待核。"
          : mismatch
            ? "空服农务时间表不一致，暂停上线。"
            : blocked
              ? "空服农务等待核对时钟或服务端记录。"
              : !s
                ? "空服农务等待确认服务器状态。"
                : !this.configured()
                  ? "空服农务等待恢复值守授权。"
                  : active
                    ? "空服农务进行中，" +
                      last!.reason +
                      "，最晚北京时间 " +
                      farmTime(last!.until) +
                      " 收工。"
                    : "下次空服农务窗口为北京时间 " + farmTime(next!) + "。";
    const past = last?.finished
      ? "上次打草 " +
        last.cleared +
        " 次，播种 " +
        last.planted +
        " 格，收麦 " +
        last.harvested +
        " 株，做了 " +
        last.bread +
        " 个面包。" +
        last.reason +
        "。" +
        (last.recovered ? "收工后已核实原回执。" : "")
      : "";
    return {
      enabled,
      paused,
      active,
      blocked,
      mismatch,
      connected: !!s?.farm,
      serverBusy: s?.farm?.busy,
      windowEnds: slot?.end,
      policy: p,
      next,
      skipped: skipped && { ...skipped },
      last: last && { ...last },
      summary: summary + missed + past,
    };
  }
}
