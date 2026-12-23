import { setTimeout as delay } from "node:timers/promises";
import {
  inside,
  same,
  terminal,
  type World,
  type Pos,
  type Goal,
  type Action,
} from "../contracts.ts";
import { guideCost, routeCost } from "../cognition/guide-path.ts";
import { berryPickupPath, berryRoute } from "../cognition/foraging.ts";
import { Foraging } from "./foraging.ts";
import {
  assess,
  careLimits,
  destination,
  escapeStep,
  exposed,
  nearbyWork,
  safer,
} from "../cognition/survival.ts";
import { foodStock } from "../cognition/patrol.ts";
import type { Scheduler } from "./scheduler.ts";
import { breadRequest } from "./supplies.ts";
import { CareNotices } from "./care-notices.ts";
import { Rations } from "./rations.ts";

type Budget = { since: number; spent: number };
type Episode = Budget & { at: Pos; cause: string; moved: number };
type Hold = {
  at?: Pos;
  origin?: Pos;
  needsStock?: boolean;
  reason: string;
  episode?: number;
};
type Saved = {
  episode?: Episode;
  restrictedFrom?: Pos;
  supply?: Budget;
  lastRetreat?: Episode;
  lastMeal?: { at: number; before: number; after: number };
  lastResume?: number;
  resumedEpisode?: number;
  holds: Record<string, Hold>;
};
const danger = "附近有危险，先撤离并复查";
const limited = "口粮或体力不足，暂缓远行和高风险工作";
const cooling = "等待现场持续安全";
const mealDue = "先吃点东西恢复体力";
const readOnly = new Set([
  "getStatus",
  "getInventory",
  "observeWorld",
  "findBlock",
  "stopAllActions",
]);

export class Survival {
  private readonly host: Scheduler;
  private readonly key: string;
  private readonly saved: Saved;
  private readonly meals: Rations;
  readonly foraging: Foraging;
  private readonly notices: CareNotices;
  private current?: {
    controller: AbortController;
    kind: "eat" | "retreat" | "supply";
  };
  private health?: number;
  private clearFrom = 0;
  private retry = 0;
  private mealRetry = 0;
  private injuryUntil = 0;
  private lastReport = "";
  private problem = "";
  constructor(host: Scheduler) {
    this.host = host;
    this.key = JSON.stringify([
      "survival.state",
      host.cfg.world,
      host.cfg.zone?.dimension,
      host.cfg.MC_USERNAME,
    ]);
    this.saved = host.store.get<Saved>(this.key, { holds: {} });
    this.meals = new Rations(host.cfg, host.store);
    this.foraging = new Foraging(host);
    this.notices = new CareNotices(host);
  }
  private save() {
    this.host.store.set(this.key, this.saved);
  }
  private target() {
    return this.host.cfg.patrol?.foodReserve ?? 4;
  }
  private eligible(w: World) {
    const { cfg } = this.host;
    return (
      cfg.SELF_CARE &&
      w.online &&
      w.health > 0 &&
      w.world === cfg.world &&
      w.dimension === cfg.zone?.dimension
    );
  }
  private authorized(w: World) {
    return (
      this.eligible(w) &&
      this.host.skills.mayDispatch() &&
      inside(w.at, this.host.cfg.zone, w.dimension) &&
      (!this.host.cfg.patrol || this.host.patrol.mode() === "active")
    );
  }
  cancel() {
    this.host.handoffs.invalidate();
    this.current?.controller.abort();
    this.foraging.reset();
    this.meals.reset();
    this.clearFrom = 0;
    this.health = undefined;
  }
  async close() {
    this.cancel();
    await this.notices.close();
  }
  // Called synchronously on a hazard event and before selection. Reconnect
  // cannot clear the escape budget or credit time spent offline as safe.
  sense(w: World, now = Date.now()) {
    if (!this.eligible(w) || this.host.stopped || !this.host.session.allowed())
      return;
    const risk = assess(w, this.target()),
      state = this.saved;
    if (this.health !== undefined && w.health < this.health)
      this.injuryUntil = now + careLimits.clearMs;
    this.health = w.health;
    const cause =
      risk.threat?.cause ?? (w.danger && !risk.hurt ? "现场危险" : undefined);
    if (cause) {
      this.clearFrom = 0;
      if (this.current && this.current.kind !== "retreat")
        this.current.controller.abort();
      if (!state.episode) {
        state.episode = { at: w.at, since: now, spent: 0, moved: 0, cause };
        this.retry = 0;
        this.problem = "";
        this.host.patrol.invalidate();
        this.host.store.log("survival.warning", {
          cause,
          health: w.health,
          food: w.food,
        });
        this.save();
      }
    } else if (state.episode) {
      if (!this.clearFrom) this.clearFrom = now;
      if (now - this.clearFrom >= careLimits.clearMs) {
        const episode = state.episode;
        state.lastRetreat = episode;
        delete state.episode;
        this.problem = "";
        this.clearFrom = 0;
        this.host.store.log("survival.clear", {
          cause: episode.cause,
          moved: episode.moved,
        });
        this.save();
      }
    }
    if (risk.limited !== !!state.restrictedFrom) {
      state.restrictedFrom = risk.limited ? w.at : undefined;
      this.save();
    }
    if (!risk.short && !this.meals.pending && !this.current) {
      if (state.supply && !this.host.garden.wanted()) {
        delete state.supply;
        this.save();
      }
      this.meals.reset();
    }
  }
  private halt(w: World, goal?: Goal) {
    const risk = assess(w, this.target());
    if (risk.threat || (w.danger && !risk.hurt)) return danger;
    if (this.saved.episode) return cooling;
    if (
      goal?.maintenance?.kind === "food" &&
      goal.maintenance.stage !== "planned"
    )
      return;
    if (risk.hurt || Date.now() < this.injuryUntil) return "受伤后先停工恢复";
    if (risk.hungry && goal?.maintenance?.kind !== "food")
      return "饱食度过低，先补给";
    if (risk.needsFood && risk.stock > 0 && Date.now() >= this.mealRetry)
      return mealDue;
  }
  wait(g: Goal, w: World) {
    if (!this.eligible(w)) return;
    if (
      !g.guide &&
      !g.order &&
      !g.restock &&
      !g.maintenance &&
      !g.shelter &&
      !g.assistance &&
      !g.inspectRoute &&
      g.actor !== "route-inspection" &&
      g.intent.kind === "single" &&
      readOnly.has(g.intent.skill)
    )
      return;
    const risk = assess(w, this.target()),
      pending = this.saved.holds[g.id];
    const stop = this.halt(w, g);
    if (stop)
      return stop === mealDue && this.host.skills.isCollecting(g.id)
        ? undefined
        : stop;
    if (
      g.maintenance?.kind === "food" &&
      g.maintenance.stage === "planned" &&
      (this.host.handoffs.pending ||
        this.host.session.handoffsBlocked() ||
        this.meals.pending)
    )
      return "补给凭证待核";
    const at = destination(g, this.host.cfg.chest?.at);
    if (
      [pending?.origin, pending?.at, at].some(
        (point) => point && exposed(point, risk.hazards),
      )
    )
      return "原作业地点附近仍有危险";
    if (
      risk.limited &&
      (pending?.needsStock ||
        !nearbyWork(
          g,
          w,
          this.saved.restrictedFrom ?? w.at,
          this.host.cfg.chest?.at,
        ))
    )
      return limited;
    if (
      risk.limited &&
      at &&
      !g.order?.attempted &&
      g.restock?.attempt === undefined &&
      (!g.maintenance || g.maintenance.stage === "planned") &&
      !this.nearRoute(w, at, g)
    )
      return "附近暂无已确认安全的短程通路";
  }
  private nearRoute(w: World, at: Pos, g: Goal) {
    const map = this.host.skills.spatial?.view(w, "supply", 0)?.map;
    if (!map) return;
    if (g.maintenance?.kind === "food")
      return berryRoute(
        map,
        this.host.adapter,
        w,
        this.saved.restrictedFrom ?? w.at,
        [at],
      )?.path;
    const ends =
      (g.order || g.restock) &&
      this.host.cfg.chest &&
      same(at, this.host.cfg.chest.at)
        ? map.landings({ kind: "chest", at })
        : [at];
    const path = map.route(w.at, ends, careLimits.nearby);
    const { hazards } = assess(w, this.target());
    if (
      path?.every(
        (p) =>
          !exposed(p, hazards) &&
          guideCost(this.saved.restrictedFrom ?? w.at, p) <= careLimits.nearby,
      )
    )
      return path;
  }
  pickupPath(w: World, id: string, drop: Pos, spent: number) {
    const h = this.host,
      g = h.goals.get(id),
      job = g?.maintenance;
    const supply = h.cfg.patrol?.supplyZone;
    if (
      !supply ||
      !this.authorized(w) ||
      g?.actor !== "patrol" ||
      g.state !== "running" ||
      job?.kind !== "food" ||
      !job.forage ||
      job.stage !== "attempted" ||
      h.adapter.ripeBerry?.(job.at) !== false ||
      h.adapter.blockAt(job.at) !== "sweet_berry_bush" ||
      h.adapter.siteConflict?.(job.at, job.at)
    )
      return;
    const map = h.skills.spatial?.view(w, "supply", -1)?.map;
    if (map)
      return berryPickupPath(
        map,
        w,
        job.at,
        drop,
        supply,
        this.saved.restrictedFrom ?? w.at,
        spent,
      );
  }
  shortPath(a: Action, w: World, g?: Goal) {
    if (!g || !this.eligible(w) || !assess(w, this.target()).limited) return;
    if (
      (a.id === "moveTo" && !a.args.adjacentOnly) ||
      (a.id === "collectBlock" && a.args.block === "sweet_berry_bush")
    ) {
      const route = this.nearRoute(w, a.args.at, g);
      if (!route) throw Error("缺少已确认的近程通路");
      return route;
    }
  }
  // A change after the planner's last sample is a preemption, not a failed
  // task. Save the actual work location so a short exit cannot cause a loop.
  interrupt(g: Goal, w: World, reason: string, at?: Pos) {
    if (!this.eligible(w) || g.actor === "route-inspection" || g.guide) return;
    const hold: Hold = {
      reason,
      origin: w.at,
      at,
      episode: this.saved.episode?.since,
      needsStock: reason === limited,
    };
    this.saved.holds[g.id] = hold;
    this.host.store.log("survival.interrupt", { reason }, g.id);
    this.save();
    this.report(reason, [g]);
  }
  before(g: Goal, w: World, a?: Action) {
    if (!this.eligible(w) || (a && readOnly.has(a.id))) return;
    const wait = this.wait(g, w);
    if (wait || !a) return wait;
    const risk = assess(w, this.target());
    if ("at" in a.args && exposed(a.args.at, risk.hazards))
      return "原作业地点附近仍有危险";
    if (risk.limited) {
      if (
        "at" in a.args &&
        (guideCost(w.at, a.args.at) > careLimits.nearby ||
          guideCost(this.saved.restrictedFrom ?? w.at, a.args.at) >
            careLimits.nearby)
      )
        return limited;
      if (
        (a.id === "collectBlock" && a.args.block !== "sweet_berry_bush") ||
        [
          "placeBlock",
          "smeltIron",
          "clearShelterBlock",
          "followPlayer",
        ].includes(a.id)
      )
        return limited;
    }
  }
  resume(g: Goal) {
    const hold = this.saved.holds[g.id];
    if (!hold) return;
    if (hold.episode !== undefined) this.saved.resumedEpisode = hold.episode;
    delete this.saved.holds[g.id];
    this.saved.lastResume = Date.now();
    this.save();
    this.host.store.log("survival.resume", { steps: g.steps }, g.id);
    this.report("现场已复核，继续办理原任务", [g]);
  }
  private report(message: string, affected: Goal[]) {
    const key = JSON.stringify([message, affected.map((g) => g.id)]);
    if (key === this.lastReport) return;
    this.lastReport = key;
    this.notices.report(message, affected);
  }
  private foodAdvice(stock: number) {
    if (this.host.garden.held) return "菜圃凭证待核，暂停补给";
    if (this.host.handoffs.pending || this.host.session.handoffsBlocked())
      return "递交凭证待核，暂停收取";
    if (this.meals.pending) return this.meals.reason;
    const selected = this.foraging.recent(stock);
    if (selected && selected.source !== "wait") return selected.reason;
    const p = this.host.cfg.patrol;
    if (
      !selected &&
      (this.host.cfg.rations || (p?.supplyZone && p.limits.berryBushes)) &&
      !this.meals.reason
    )
      return "";
    const reason = this.meals.reason || "需要补充口粮";
    const n = breadRequest({
      online: true,
      stock,
      target: this.target(),
      rations: this.meals.view(),
    });
    const detail =
      n && selected?.source === "wait"
        ? "，按刚才的箱存和额度还差 " + n + " 个普通面包"
        : "";
    return reason + detail;
  }
  tick(w: World) {
    if (!this.eligible(w) || this.host.stopped) return;
    const state = this.saved;
    // A normal in-flight write is not a missing receipt. Don't send
    // review warnings while its synchronous acknowledgement is pending.
    if (this.host.garden.committing || this.host.handoffs.committing) return;
    this.notices.prune();
    for (const id of Object.keys(state.holds)) {
      const g = this.host.goals.get(id);
      if (!g || terminal(g.state)) {
        delete state.holds[id];
        this.save();
      }
    }
    const affected = [...this.host.goals.values()].filter(
      (g) => g.state === "queued" && this.wait(g, w),
    );
    const risk = assess(w, this.target());
    const issue =
      this.halt(w) ?? (affected.length ? this.wait(affected[0], w) : undefined);
    const supply = risk.short && this.foraging.recent(risk.stock);
    const need =
      risk.short &&
      (!supply || supply.source === "wait") &&
      !risk.threat &&
      !this.saved.episode
        ? this.foodAdvice(risk.stock)
        : "";
    if ((issue && issue !== mealDue) || need) {
      const message = [
        issue,
        this.problem,
        need && risk.short
          ? need +
            "，随身 " +
            risk.stock +
            "/" +
            risk.target +
            " 份" +
            (this.host.cfg.CAMP_HANDOFF && this.host.session.handoffsEnabled()
              ? "。用 /lofii 补给 查看当前需要"
              : "")
          : undefined,
      ]
        .filter(Boolean)
        .join("。");
      if (message) this.report(message, affected);
    } else if (
      !this.saved.lastResume ||
      Date.now() - this.saved.lastResume > 10000
    ) {
      this.lastReport = "";
      this.notices.clear();
    }
    this.notices.tick();
  }
  view(w = this.host.adapter.snapshot()) {
    const r = assess(w, this.target());
    const farming = this.host.farm?.allowed();
    const online =
      this.eligible(w) && (this.host.session.allowed() || !!farming);
    const active = this.saved.episode;
    const reason = !this.host.cfg.SELF_CARE
      ? "未启用自主照料"
      : this.host.stopped
        ? "紧急停止"
        : !online
          ? "等待角色上线并确认现场"
          : farming
            ? "正在空服农务，只照料小麦与自己"
            : !this.authorized(w)
              ? "等待行动授权"
              : this.problem ||
                this.halt(w) ||
                (r.short ? this.foodAdvice(r.stock) : this.meals.reason) ||
                (Object.values(this.saved.holds).some((h) =>
                  [h.at, h.origin].some((p) => p && exposed(p, r.hazards)),
                )
                  ? "原作业地点附近仍有危险"
                  : "") ||
                (this.current?.kind === "supply"
                  ? "正在补给"
                  : r.short
                    ? "随身口粮不足，优先补给"
                    : r.limited
                      ? "体力还没恢复，暂缓远行和高风险工作"
                      : "当前可以正常工作");
    return {
      enabled: this.host.cfg.SELF_CARE,
      online,
      reason,
      health: online ? w.health : null,
      food: online ? w.food : null,
      stock: online ? r.stock : null,
      target: r.target,
      limited: online && r.limited,
      episode: active,
      lastRetreat: this.saved.lastRetreat,
      lastMeal: this.saved.lastMeal,
      lastResume: this.saved.lastResume,
      rations: this.meals.view(),
      interrupted: Object.keys(this.saved.holds).length,
    };
  }
  facts(): { required: string[][]; meal?: string } {
    const s = this.view();
    if (!s.enabled || !s.online) return { required: [[s.reason + "。"]] };
    const last = s.episode ?? s.lastRetreat,
      health = Math.round(s.health! * 10) / 10;
    const required = [
      [
        `我现在生命 ${health}/20，饱食度 ${s.food}/20。`,
        `我现在饱食度 ${s.food}/20，生命 ${health}/20。`,
      ],
      [
        `随身口粮 ${s.stock}/${s.target} 份。`,
        `我随身带了 ${s.stock} 份口粮，目标是 ${s.target} 份。`,
      ],
      [s.reason + "。"],
    ];
    if (last) {
      const move = last.moved ? "撤了 " + last.moved + " 格" : "先停下观察";
      const resumed =
        !s.episode && this.saved.resumedEpisode === last.since
          ? "现场复核后已接着办原任务。"
          : "";
      required.push([
        `最近一次遇到${last.cause}，${move}。${resumed}`,
        `我${move}，是因为遇到了${last.cause}。${resumed}`,
      ]);
    }
    return {
      required,
      meal: s.lastMeal
        ? `上次开始吃东西时饱食度是 ${s.lastMeal.before}，吃完核实时是 ${s.lastMeal.after}。`
        : undefined,
    };
  }
  // Re-read on return from the model. No stale value, invented explanation
  // or private detail can be smuggled into a public player's status reply.
  answer(sentences?: string[]) {
    const { required, meal } = this.facts();
    const body = sentences?.filter((s) => s !== meal);
    if (
      sentences &&
      body &&
      body.length === required.length &&
      sentences.length - body.length <= 1 &&
      required.every((group) => body.some((s) => group.includes(s)))
    ) {
      return { message: sentences.join(""), fromModel: true };
    }
    return {
      message: required.map((group) => group[0]).join(""),
      fromModel: false,
    };
  }

  // The scheduler owns one control loop. Do at most one physical action
  // here and let the next iteration observe the actual result.
  async advance(w: World) {
    if (!this.eligible(w)) return false;
    this.sense(w);
    const r = assess(w, this.target()),
      state = this.saved;
    const now = Date.now();
    const kind =
      r.threat && state.episode && now >= this.retry
        ? "retreat"
        : !r.threat &&
            (!w.danger || r.hurt) &&
            r.needsFood &&
            r.stock &&
            now >= this.mealRetry
          ? "eat"
          : !r.threat &&
              !state.episode &&
              (!w.danger || r.hurt) &&
              (r.short || this.meals.pending || this.host.garden.wanted()) &&
              (this.host.cfg.CAMP_GARDEN ||
                this.host.cfg.rations ||
                (r.short &&
                  this.host.cfg.patrol?.supplyZone &&
                  this.host.cfg.patrol.limits.berryBushes))
            ? "supply"
            : undefined;
    if (!kind || !this.authorized(w)) return false;
    const controller = new AbortController();
    this.current = { controller, kind };
    try {
      if (kind === "retreat") return await this.retreat(w, controller.signal);
      if (kind === "eat") {
        await this.host.skills.run(
          { id: "eatFood", args: {} },
          controller.signal,
          true,
          "",
          undefined,
          async () => () => {
            const live = this.host.adapter.snapshot(),
              risk = assess(live, this.target());
            if (
              !this.authorized(live) ||
              risk.threat ||
              !risk.needsFood ||
              (live.danger && !risk.hurt)
            )
              throw Error("进食条件已变化");
          },
        );
        const after = this.host.adapter.snapshot();
        state.lastMeal = { at: Date.now(), before: w.food, after: after.food };
        this.save();
        this.host.store.log("survival.eat", state.lastMeal);
        this.problem = "";
        return true;
      }
      return await this.supply(w, controller.signal);
    } catch (e) {
      if (controller.signal.aborted) return false;
      this.host.store.log("survival.deferred", {
        kind,
        reason: e instanceof Error ? e.message : "unavailable",
      });
      if (kind === "supply")
        this.meals.defer(
          this.meals.pending ? "领粮凭证待核，暂停再次领取" : "共用箱暂不可达",
          10000,
        );
      else if (kind === "eat") {
        this.mealRetry = Date.now() + 10000;
        this.problem = "进食结果未确认，稍后复核";
      } else {
        this.problem = "暂时找不到安全退路，已停工";
        this.retry = Date.now() + 3000;
      }
      return false;
    } finally {
      this.current = undefined;
    }
  }
  private timed(b: Budget, duration: number, signal: AbortSignal) {
    const left = b.since + duration - Date.now();
    if (left <= 0 || left > duration) throw Error("本趟时间已用尽或时钟不符");
    return AbortSignal.any([signal, AbortSignal.timeout(left)]);
  }
  private async retreat(w: World, parent: AbortSignal) {
    const episode = this.saved.episode!;
    const left = careLimits.retreat - episode.spent;
    if (left <= 0 || Date.now() - episode.since >= careLimits.retreatMs) {
      this.problem = "本次短撤额度已用尽，停下等候安全";
      return false;
    }
    const signal = this.timed(episode, careLimits.retreatMs, parent);
    // A cancelled sprint can carry the player across one last cell. Sample
    // after the old movement controls have cleared, before selecting an exit.
    const adapter = this.host.adapter;
    if (adapter.settled && !episode.spent) {
      for (let i = 0; i < 15; i++) {
        await delay(50, undefined, { signal });
        if (adapter.settled() && Date.now() - episode.since >= 250) break;
      }
      w = this.host.adapter.snapshot();
      if (!this.authorized(w) || !assess(w, this.target()).threat) return true;
      if (!adapter.settled()) throw Error("尚未停稳");
    }
    const map = this.host.skills.spatial?.view(
      { ...w, hazards: [] },
      "supply",
      left,
    );
    const step =
      map &&
      escapeStep(
        map.map,
        w.at,
        assess(w, this.target()).hazards,
        left,
        map.preference,
      );
    if (!step) throw Error("无安全退路");
    const to = step.first,
      cost = guideCost(w.at, to);
    await this.host.skills.careStep(to, signal, (live) => {
      const fresh = this.host.skills.spatial?.view(
        { ...live, hazards: [] },
        "supply",
        0,
      );
      if (
        !this.authorized(live) ||
        !same(w.at, live.at) ||
        !fresh?.map.exit(live.at, to) ||
        !safer(live.at, to, assess(live, this.target()).hazards)
      )
        throw Error("威胁方向或撤离落脚点已变化");
      episode.spent += cost;
      this.save();
    });
    episode.moved += cost;
    if (this.saved.restrictedFrom) this.saved.restrictedFrom = to;
    this.problem = "";
    this.save();
    this.host.store.log("survival.retreat", {
      cost,
      known: step.known,
      spent: episode.spent,
      moved: episode.moved,
    });
    return true;
  }
  private async supply(w: World, parent: AbortSignal) {
    if (
      (this.host.garden.held ||
        this.host.handoffs.pending ||
        this.host.session.handoffsBlocked()) &&
      !this.meals.pending
    )
      return false;
    const { skills, adapter, cfg, session } = this.host,
      chest = cfg.chest!;
    const signal = AbortSignal.any([parent, AbortSignal.timeout(17000)]);
    const wasPending = this.meals.pending;
    try {
      if (wasPending || foodStock(w) < this.target())
        await this.meals.check(w, signal);
    } catch (e) {
      if (wasPending || signal.aborted) throw e;
      this.meals.defer("暂时无法核实共用箱", 10000);
    }
    if (wasPending) return !this.meals.pending;
    const garden = this.host.garden;
    const b = this.saved.supply ?? { since: Date.now(), spent: 0 };
    if (
      cfg.CAMP_GARDEN &&
      (Date.now() < b.since || Date.now() - b.since >= careLimits.supplyMs)
    ) {
      // A cancelled visit must not leave a short-of-food worker with an
      // expired budget forever. Close that trip before considering another.
      delete this.saved.supply;
      this.save();
      return false;
    }
    // A boolean ends this iteration. Only an explicit chest choice falls
    // through to the existing withdrawal route and its independent checks.
    const pick = async (distance?: number) => {
      let sample = session.gardenSample();
      const seen = sample?.garden;
      if (
        cfg.CAMP_GARDEN &&
        seen &&
        !seen.blocked &&
        ((cfg.CAMP_WHEAT &&
          seen.stock?.grain &&
          (!sample?.workerAt || !same(sample.workerAt, w.at))) ||
          seen.visit ||
          (seen.used < cfg.limits.garden.total &&
            seen.plots.some(
              (p) =>
                p.condition === "clear" &&
                ((p.stage === "growing" &&
                  p.age === 7 &&
                  seen.today < cfg.limits.garden.daily) ||
                  (p.stage === "bare" &&
                    seen.stock &&
                    seen.stock.seeds > 0 &&
                    seen.stock.wear >= 0)),
            )))
      )
        sample = await session.confirm(signal);
      const current = adapter.snapshot();
      if (
        !this.authorized(current) ||
        !same(current.at, w.at) ||
        this.saved.episode ||
        Date.now() < this.injuryUntil ||
        signal.aborted
      )
        return false;
      const plot = garden.choose(
        current,
        b,
        sample,
        Date.now(),
        distance === undefined,
      );
      const risk = assess(current, this.target());
      if (risk.short && !(plot?.action === "visit" && !risk.hungry)) {
        if (
          this.foraging.choose(
            current,
            this.saved.restrictedFrom ?? current.at,
            distance,
            plot,
          )
        )
          return false;
        const source = this.foraging.view()?.source;
        if (source === "chest") return;
        if (source !== "garden" && plot?.action !== "plant") return false;
      }
      if (!plot) return false;
      if (plot.action === "visit" && plot.cost === 0) {
        if (this.saved.supply) {
          delete this.saved.supply;
          this.save();
        }
        return false;
      }
      const moved = await garden.dispatch(
        plot,
        current.at,
        b,
        this.timed(b, careLimits.supplyMs, signal),
        (cost) => {
          b.spent += cost;
          this.saved.supply = b;
          this.save();
        },
      );
      if (moved) {
        if (plot.cost === 0) {
          delete this.saved.supply;
          this.meals.reset();
          this.foraging.reset();
        } else if (this.saved.restrictedFrom)
          this.saved.restrictedFrom = plot.path[1];
        this.save();
      }
      return moved;
    };
    if (!this.meals.ready || foodStock(w) >= this.target())
      return (await pick()) ?? false;
    if (adapter.blockAt(chest.at) !== "chest") {
      this.meals.defer("共用箱暂不可达", 10000);
      return (await pick()) ?? false;
    }
    const live = () => {
      signal.throwIfAborted();
      const sample = adapter.snapshot(),
        r = assess(sample, this.target());
      if (
        !this.authorized(sample) ||
        (sample.danger && !r.hurt) ||
        r.threat ||
        !same(sample.at, w.at) ||
        sample.dimension !== chest.dimension ||
        adapter.blockAt(chest.at) !== "chest"
      )
        throw Error("角色、补给箱或现场已变化");
      return sample;
    };
    const here = live();
    const r = assess(here, this.target());
    const view = skills.spatial!.view(here, "supply", careLimits.supply);
    if (!view || !view.map.walkable(w.at)) throw Error("补给起点尚未确认安全");
    const ends = view.map.landings({ kind: "chest", at: chest.at });
    if (ends.some((at) => same(at, w.at))) {
      const alternative = await pick(0);
      if (alternative !== undefined) return alternative;
      const sample = await session.confirm(signal);
      if (
        cfg.pilot &&
        sample?.spawn?.protectionRadius !==
          session.placeWitness()?.spawn?.protectionRadius
      )
        throw Error("补给时出生保护范围已变化");
      if (
        !skills.spatial
          ?.view(live(), "supply", 0)
          ?.map.landings({ kind: "chest", at: chest.at })
          .some((at) => same(at, w.at))
      )
        throw Error("共用箱入口已变化");
      await this.meals.take(live, signal);
      delete this.saved.supply;
      this.save();
      return true;
    }
    if (here.danger) {
      this.meals.defer("受伤较重，先在原地等候补给", 10000);
      return false;
    }
    const room =
      (r.hurt || r.hungry ? careLimits.nearby : careLimits.supply) - b.spent;
    const path = view.map.route(here.at, ends, room, view.preference);
    if (
      !path ||
      path.length < 2 ||
      path.some((p) => exposed(p, r.hazards)) ||
      Date.now() - b.since >= careLimits.supplyMs
    ) {
      delete this.saved.supply;
      this.save();
      this.meals.defer("缺少限额内安全的共用箱通路");
      return (await pick()) ?? false;
    }
    const to = path[1];
    const distance = routeCost(path);
    const alternative = await pick(distance);
    if (alternative !== undefined) return alternative;
    this.saved.supply = b;
    await skills.careStep(
      to,
      this.timed(b, careLimits.supplyMs, signal),
      (sample) => {
        const checked = live(),
          risk = assess(checked, this.target());
        const remaining =
          (risk.hurt || risk.hungry ? careLimits.nearby : careLimits.supply) -
          b.spent;
        const map = skills.spatial?.view(checked, "supply", 0)?.map;
        if (
          !map ||
          distance > remaining ||
          !map
            .landings({ kind: "chest", at: chest.at })
            .some((at) => same(at, path.at(-1)!)) ||
          path.some(
            (point, i) =>
              exposed(point, risk.hazards) ||
              (i > 0 && !map.step(path[i - 1], point)),
          ) ||
          foodStock(checked) >= this.target()
        )
          throw Error("补给路段或需求已变化");
        b.spent += guideCost(sample.at, to);
        this.save();
      },
    );
    // Verified care steps can relocate a hungry worker. Ordinary short
    // errands must still share an anchor so they cannot chain into a trek.
    if (this.saved.restrictedFrom) {
      this.saved.restrictedFrom = to;
      this.save();
    }
    this.host.store.log("survival.approach", {
      spent: b.spent,
      known: !!view.hint(here.at, to),
    });
    return true;
  }
}
