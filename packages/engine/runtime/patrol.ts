import { setTimeout as delay } from "node:timers/promises";
import {
  DutyYield,
  provisionLight,
  sceneFor,
  type ProvisionHost,
} from "./provision.ts";
import { harvestUsed } from "../cognition/duty.ts";
import { duty } from "./work-selection.ts";
import { berryRoute } from "../cognition/foraging.ts";
import { forageScope } from "./foraging.ts";
import { z } from "zod";
import { RouteIssues, type LightReading } from "../memory/route-issues.ts";
import { RouteInspection } from "./route-inspection.ts";
import {
  policyVersion,
  reserved,
  survey,
  type Candidate,
} from "../cognition/patrol.ts";
import {
  distance,
  edibleCount,
  inside,
  same,
  terminal,
  UncollectedBerries,
  type Goal,
  type Pos,
  type Status,
} from "../contracts.ts";
import type { PatrolPolicy } from "../config.ts";
import { bridge } from "./orders.ts";
import type { Evidence } from "./action-recovery.ts";
import { answerPlaceQuestions } from "./places.ts";
import type { Scheduler } from "./scheduler.ts";

type Host = ProvisionHost &
  Pick<
    Scheduler,
    | "cfg"
    | "adapter"
    | "store"
    | "skills"
    | "goals"
    | "llm"
    | "stopped"
    | "assistance"
    | "survival"
    | "places"
    | "session"
  >;
type Transition = (goal: Goal, state: Status, reason: string) => void;
type Observation = LightReading;
const usage = z.strictObject({
  day: z.iso.date(),
  calls: z.int().nonnegative(),
  tokens: z.int().nonnegative(),
});
type Review = z.infer<typeof usage> & { blocked?: string };
const lightReply = z.object({
  status: z.literal("observed"),
  light: z.int().min(0).max(15),
});
const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

class SiteChanged extends Error {}

export class Patrol {
  private readonly host: Host;
  private readonly enqueue: (candidate: Candidate, why: string) => Goal;
  private nextScan = 0;
  private nextReview = 0;
  private lastEvent = "";
  private lastReview = "";
  private pending?: Promise<void>;
  private session = new AbortController();
  private closed = false;
  private retryModelAt = 0;
  private trips = new Map<string, { start: Pos; last: Pos; detour: boolean }>();
  private note = "等待观测";
  private observed = new Map<string, Observation>();
  private memory?: RouteIssues;
  private sampleSequence = 0;
  private latestSample = new Map<string, number>();
  private inspection?: RouteInspection;
  constructor(
    host: Host,
    enqueue: (candidate: Candidate, why: string) => Goal,
  ) {
    this.host = host;
    this.enqueue = enqueue;
    this.observed = new Map(
      host.store.get<[string, Observation][]>(this.observationKey(), []),
    );
    if (host.cfg.patrol) {
      this.memory = new RouteIssues(
        host.store,
        host.cfg.patrol,
        this.mode() === "revoked" ? [] : this.observed.values(),
      );
      this.inspection = new RouteInspection(
        host,
        host.cfg.patrol,
        this.memory,
        (at, signal) => this.light(at, signal),
        () => {
          this.nextScan = 0;
        },
      );
      for (const goal of host.goals.values()) {
        const job = goal.maintenance;
        if (
          terminal(goal.state) ||
          !job ||
          job.kind !== "light" ||
          job.routeIssueId ||
          job.policyVersion !== policyVersion(host.cfg.patrol) ||
          goal.world !== host.cfg.patrol.world
        )
          continue;
        const issueId = this.issueAt(job.check)?.id;
        if (issueId) {
          job.routeIssueId = issueId;
          host.store.save(goal);
        }
      }
    }
    this.nextReview = host.store.get(
      "patrol.nextReview",
      Date.now() + host.cfg.PATROL_REVIEW_MS,
    );
    host.adapter.events.on("walked", (at, dim) => this.walked(at, dim));
  }
  report(
    owner: string,
    session: string,
    route: string,
    condition: string,
    remember = true,
  ) {
    const p = this.host.cfg.patrol,
      player = this.host.session
        .players()
        .find((v) => v.uuid === owner && v.session === session);
    if (
      !p ||
      this.mode() !== "active" ||
      !player ||
      player.dimension !== p.zone.dimension ||
      !p.routes.some((r) => r.name === route)
    )
      return "无法确认本次会话或已知路段";
    const key = "route.hints/" + policyVersion(p);
    const hints = this.host.store.get<
      Record<string, { owner: string; time: number; condition: string }>
    >(key, {});
    this.host.store.set(key, {
      ...hints,
      [route]: { owner, time: Date.now(), condition },
    });
    this.host.store.log("route.playerReport", {
      route,
      owner,
      condition,
      source: "player",
    });
    if (remember)
      this.host.places.noteRoute(
        owner,
        player.dimension,
        route,
        player.at,
        condition,
      );
    return "已收悉「" + route + "」路况，下次可复查时核实";
  }
  private observationKey() {
    const p = this.host.cfg.patrol;
    return "patrol.observations/" + (p ? policyVersion(p) : "disabled");
  }
  lastReading(at: Pos) {
    return this.observed.get(JSON.stringify(at));
  }
  private recordLight(at: Pos, level: number) {
    const p = this.host.cfg.patrol!,
      key = JSON.stringify(at),
      previous = this.observed.get(key);
    if (
      previous?.light === level &&
      Date.now() - previous.observedAt < 60000 &&
      !!this.issueAt(at) === level < p.minLight
    )
      return;
    const reading = {
      at,
      world: p.world,
      dimension: p.zone.dimension,
      light: level,
      observedAt: Date.now(),
    };
    this.observed.set(key, reading);
    this.memory?.observe(reading);
    this.host.store.set(this.observationKey(), [...this.observed.entries()]);
  }
  private walked(at: Pos, dimension: string) {
    const p = this.host.cfg.patrol;
    if (
      !p ||
      this.host.stopped ||
      dimension !== p.zone.dimension ||
      !inside(at, p.zone)
    ) {
      this.trips.clear();
      return;
    }
    for (const r of p.routes) {
      const first = r.points[0],
        last = r.points[r.points.length - 1],
        end = same(at, first) || same(at, last);
      let trip = this.trips.get(r.name);
      if (trip && distance(trip.last, at) > 3) {
        this.trips.delete(r.name);
        trip = undefined;
      }
      if (trip && end && !same(trip.start, at)) {
        if (trip.detour) {
          const id = this.routeKey(r.name);
          this.host.store.set(id, this.host.store.get(id, 0) + 1);
          this.host.store.log("patrol.route", {
            world: p.world,
            route: r.name,
            dimension,
            at,
          });
        }
        this.trips.delete(r.name);
        trip = undefined;
      }
      if (end && !trip)
        this.trips.set(r.name, { start: at, last: at, detour: false });
      else if (trip) {
        trip.last = at;
        if (!r.points.some((pt) => same(pt, at))) trip.detour = true;
      }
    }
  }
  private routeKey(name: string) {
    const p = this.host.cfg.patrol!;
    return JSON.stringify(["patrol.trips", p.world, policyVersion(p), name]);
  }
  invalidate() {
    this.interruptInspection();
    this.trips.clear();
    this.session.abort();
    this.session = new AbortController();
    this.nextScan = 0;
    this.lastEvent = "";
    this.conflictEvent = "";
  }
  interruptInspection() {
    this.inspection?.interrupt();
  }
  async close() {
    this.closed = true;
    this.invalidate();
    await this.pending;
  }
  private budget(): Review {
    const day = new Date(Date.now()).toISOString().slice(0, 10);
    const empty = { day, calls: 0, tokens: 0 };
    const stored = usage.safeParse(
      this.host.store.get<unknown>("patrol.modelBudget", empty),
    );
    if (!stored.success) return { ...empty, blocked: "模型用量记录待核对" };
    if (stored.data.day > day)
      return { ...stored.data, blocked: "模型用量日期晚于当前时间" };
    return stored.data.day === day ? stored.data : empty;
  }
  private controlKey() {
    const p = this.host.cfg.patrol;
    return JSON.stringify(["patrol.control", p?.world, p?.id]);
  }
  mode() {
    return this.host.store.get<"active" | "paused" | "revoked">(
      this.controlKey(),
      "active",
    );
  }
  setMode(op: "pause" | "resume" | "revoke") {
    if (!this.host.cfg.patrol) throw Error("未配置值守职责");
    if (this.mode() === "revoked" && op !== "revoke")
      throw Error("值守职责已撤回，需要新授权");
    this.invalidate();
    const mode =
      op === "resume" ? "active" : op === "pause" ? "paused" : "revoked";
    this.host.store.set(this.controlKey(), mode);
    this.host.store.log("patrol.control", {
      id: this.host.cfg.patrol.id,
      mode,
    });
  }
  view() {
    const p = this.host.cfg.patrol;
    const jobs = [...this.host.goals.values()].filter(
      (g) =>
        g.maintenance && g.maintenance.policy === p?.id && g.world === p?.world,
    );
    return {
      policy: p ?? null,
      harvest: p
        ? {
            oak_log: harvestUsed(jobs, p.world, p.id, "harvest_log"),
            coal: harvestUsed(jobs, p.world, p.id, "harvest_coal"),
          }
        : {},
      observations: [...this.observed.values()],
      routeIssues: this.memory?.issues ?? [],
      playerReports: p
        ? this.host.store.get("route.hints/" + policyVersion(p), {})
        : {},
      mode: this.mode(),
      note: this.note,
      budget: this.budget(),
      limits: this.host.cfg.limits.patrol,
      modelLimits: {
        calls: this.host.cfg.PATROL_MODEL_CALLS,
        tokens: this.host.cfg.PATROL_MODEL_TOKENS,
      },
      nextReview: this.nextReview,
      used: Object.fromEntries(
        ["road", "light", "food"].map((kind) => [
          kind,
          jobs.filter(
            (g) =>
              g.maintenance?.kind === kind && g.maintenance.stage !== "planned",
          ).length,
        ]),
      ),
      outstanding: jobs
        .filter((g) => !terminal(g.state))
        .map((g) => ({
          id: g.id,
          state: g.state,
          stage: g.maintenance!.stage,
          reason: g.reason,
        })),
    };
  }
  tick() {
    if (
      !this.host.cfg.patrol ||
      this.mode() !== "active" ||
      this.closed ||
      this.host.stopped ||
      this.pending ||
      Date.now() < this.nextScan
    )
      return;
    this.nextScan = Date.now() + 3000;
    const signal = this.session.signal;
    this.pending = this.decide(signal)
      .catch((e) => {
        if (!signal.aborted) this.note = errorText(e);
      })
      .finally(() => {
        this.pending = undefined;
      });
  }
  planForage(c: Candidate, reason: string) {
    if (c.kind !== "food" || !c.forage || !this.host.cfg.SELF_CARE)
      throw Error("无效的采摘选择");
    this.enqueue(c, reason);
    this.note = reason;
  }
  private async light(at: Pos, signal: AbortSignal) {
    const sequence = ++this.sampleSequence,
      key = JSON.stringify(at);
    const level = await this.readLight(at, signal);
    signal.throwIfAborted();
    if (
      level === null ||
      sequence < (this.latestSample.get(key) ?? 0) ||
      this.mode() !== "active" ||
      !this.host.session.allowed()
    )
      return null;
    this.latestSample.set(key, sequence);
    this.recordLight(at, level);
    return level;
  }
  private async readLight(at: Pos, signal: AbortSignal) {
    const { cfg, adapter } = this.host;
    if (adapter.mode === "mock") return adapter.lightAt(at);
    if (!cfg.ORDER_BRIDGE_TOKEN) return null;
    const raw = await bridge(
      cfg,
      "light",
      { at, world: cfg.world, dimension: cfg.patrol?.zone.dimension },
      signal,
    );
    const r = lightReply.safeParse(raw);
    return r.success ? r.data.light : null;
  }
  private async candidates(signal: AbortSignal, except?: Goal) {
    const { cfg, adapter, goals } = this.host,
      p = cfg.patrol!;
    const lights = new Map<string, number>(),
      w = adapter.snapshot();
    if (
      !w.online ||
      w.world !== p.world ||
      w.dimension !== p.zone.dimension ||
      w.danger
    )
      return [];
    const hasQuestions = !!this.host.store.db
      .prepare(
        "SELECT 1 FROM place_questions WHERE world=? AND reply IS NULL LIMIT 1",
      )
      .get(cfg.world);
    for (const route of p.routes.filter((r) => r.repairs.includes("light"))) {
      for (const point of route.points) {
        const key = JSON.stringify(point);
        if (
          lights.has(key) ||
          distance(w.at, point) > 48 ||
          adapter.blockAt(point) === null
        )
          continue;
        const level = await this.light(point, signal);
        signal.throwIfAborted();
        if (level !== null) {
          lights.set(key, level);
          if (hasQuestions)
            answerPlaceQuestions(
              this.host.store,
              cfg,
              point,
              level,
              Date.now(),
            );
        }
      }
    }
    signal.throwIfAborted();
    return survey(
      p,
      adapter,
      adapter.snapshot(),
      [...goals.values()].filter((g) => g !== except),
      lights,
      cfg.SELF_CARE ? [] : undefined,
      cfg.limits.patrol?.limits,
    ).filter((c) => {
      if (c.trigger !== "review") return true;
      const route = p.routes.find((r) =>
        r.points.some((pt) => same(pt, c.check)),
      )!;
      const trips = this.host.store.get(this.routeKey(route.name), 0);
      if (trips < 2) return false;
      c.observation += " · 实测绕行 " + trips + " 趟";
      return true;
    });
  }
  private conflictEvent = "";
  private issueAt(at: Pos) {
    return this.memory?.issues.find((i) => i.cells.some((c) => same(c.at, at)));
  }
  idleCandidate() {
    return !this.closed && this.mode() === "active"
      ? this.inspection?.candidate()
      : undefined;
  }
  async inspectIdle(signal?: AbortSignal, id?: string) {
    if (!this.closed && this.mode() === "active")
      await this.inspection?.inspectIdle(signal, id);
  }

  async lightBeforeRestock(stock: number, signal: AbortSignal) {
    const { cfg, adapter, goals } = this.host;
    if (!cfg.patrol || !this.memory?.issues.length || this.mode() !== "active")
      return;
    const location = adapter.snapshot().at;
    const nearby = this.memory.issues
      .flatMap((i) => i.cells)
      .filter((c) => distance(location, c.at) <= 4);
    if (!nearby.length) return;
    const near = (at: Pos) => nearby.some((c) => same(c.at, at));
    const policy = cfg.patrol;
    const version = policyVersion(policy);
    const queued = () =>
      [...goals.values()].find(
        (g) =>
          g.state === "queued" &&
          !g.emergencyHold &&
          g.world === policy.world &&
          g.dimension === policy.zone.dimension &&
          g.maintenance?.kind === "light" &&
          g.maintenance.policy === policy.id &&
          g.maintenance.policyVersion === version &&
          g.maintenance.stage === "planned" &&
          near(g.maintenance.check),
      );
    let prior = queued();
    let fresh = await this.candidates(signal, prior);
    // A concurrent patrol can queue the very light that survey then suppresses.
    // Recheck it once with fresh readings, without excluding any other duty.
    const arrived = queued();
    if (stock > 0 && !prior && arrived) {
      prior = arrived;
      fresh = await this.candidates(signal, prior);
    }
    signal.throwIfAborted();
    if (
      stock <= 0 ||
      this.host.stopped ||
      queued() !== prior ||
      this.mode() !== "active" ||
      !this.host.session.allowed() ||
      (adapter.snapshot().inventory.torch ?? 0) <=
        reserved("torch", [...goals.values()])
    )
      return;
    const choice = fresh.find(
      (c) =>
        c.kind === "light" &&
        near(c.check) &&
        distance(adapter.snapshot().at, c.at) <= 4,
    );
    if (!choice) return;
    if (prior)
      return prior.maintenance!.key === choice.key &&
        same(prior.maintenance!.check, choice.check)
        ? prior
        : undefined;
    const concurrent = [...goals.values()].find(
      (g) =>
        !terminal(g.state) &&
        g.maintenance?.kind === "light" &&
        near(g.maintenance.check),
    );
    if (concurrent) return;
    choice.routeIssueId = this.issueAt(choice.check)?.id;
    return this.enqueue(choice, "箱内仍有原木，顺路先补光");
  }
  private conflictRetry = 0;
  private ask(
    input: unknown,
    trigger: "event" | "review",
    signal: AbortSignal,
  ) {
    return this.budgeted(input, trigger, signal, () =>
      this.host.llm.chooseDuty(input, signal),
    );
  }
  private async budgeted<T>(
    input: unknown,
    trigger: "event" | "review",
    signal: AbortSignal,
    call: () => Promise<{ value: T; tokens?: number }>,
  ) {
    const { cfg, llm, store } = this.host,
      budget = this.budget();
    const allowance = 1500 + Buffer.byteLength(JSON.stringify(input));
    const callLimit = cfg.PATROL_MODEL_CALLS - (trigger === "review" ? 1 : 0);
    if (
      !llm.status().configured ||
      budget.blocked ||
      budget.calls >= callLimit ||
      budget.tokens + allowance > cfg.PATROL_MODEL_TOKENS
    )
      return;
    budget.calls++;
    budget.tokens += allowance;
    store.set("patrol.modelBudget", budget);
    try {
      const answer = await call();
      signal.throwIfAborted();
      const current = this.budget();
      if (
        current.blocked ||
        current.day !== budget.day ||
        current.calls < budget.calls ||
        current.tokens < allowance
      )
        return;
      if (answer.tokens !== undefined) {
        const total = current.tokens - allowance + answer.tokens;
        if (
          !Number.isSafeInteger(answer.tokens) ||
          answer.tokens < 0 ||
          !Number.isSafeInteger(total)
        )
          throw Error("模型用量无效，保留预占");
        current.tokens = total;
        store.set("patrol.modelBudget", current);
      }
      store.log("patrol.decision", {
        trigger,
        ...answer.value,
        tokens: answer.tokens,
      });
      return answer.value;
    } catch (e) {
      signal.throwIfAborted();
      store.log("patrol.modelUnavailable", { trigger, reason: errorText(e) });
    }
  }
  private workEvent = "";
  private workReview = 0;
  async chooseWork(
    queue: Goal[],
    peers: Goal[],
    refresh: () => { queue: Goal[]; peers: Goal[]; fingerprint: string },
  ) {
    if (new Set(peers.map(duty)).size < 2) return this.chooseOrder(queue);
    const before = refresh(),
      signature = before.fingerprint,
      now = Date.now();
    const same = signature === this.workEvent;
    if (same && now < this.workReview) return before.queue[0];
    this.workEvent = signature;
    this.workReview = now + this.host.cfg.PATROL_REVIEW_MS;
    const candidates = peers.slice(0, 12).map((g) => ({
      key: g.id,
      duty: duty(g),
      priority: g.priority,
      steps: g.steps,
    }));
    const w = this.host.adapter.snapshot();
    const answer = await this.ask(
      {
        trigger: "work_selection",
        world: w.world,
        inventory: w.inventory,
        candidates,
      },
      same ? "review" : "event",
      this.session.signal,
    );
    const after = refresh(),
      valid =
        signature === after.fingerprint &&
        this.host.session.allowed() &&
        !this.host.stopped;
    const selected =
      valid && answer && candidates.some((c) => c.key === answer.key)
        ? after.peers.find((g) => g.id === answer.key)
        : undefined;
    const actual = selected ?? after.queue[0];
    const decision = {
      time: Date.now(),
      candidates,
      local: peers[0]?.id,
      proposed: answer?.key,
      selected: actual?.id,
      source: selected ? "model" : "local",
      reason: selected
        ? answer?.reason
        : valid
          ? "本地优先级与提交顺序"
          : "现场或候选已变化",
    };
    this.host.store.set("work.lastDecision", decision);
    this.host.store.log("work.choice", decision, actual?.id);
    return actual;
  }
  async chooseOrder(queue: Goal[]) {
    const first = queue[0],
      p = this.host.cfg.patrol;
    if (
      !p ||
      this.mode() !== "active" ||
      !first?.order ||
      first.order.reserved ||
      first.order.attempted
    )
      return first;
    const w = this.host.adapter.snapshot(),
      item = first.order.item,
      stock = w.inventory[item] ?? 0;
    const competing = queue.filter(
      (g) =>
        g.priority === first.priority &&
        g.order?.item === item &&
        !g.order.reserved &&
        !g.order.attempted,
    );
    if (
      competing.length < 2 ||
      stock < 1 ||
      competing.reduce((sum, g) => sum + g.order!.count, 0) <= stock
    )
      return first;
    const signature = JSON.stringify([
      w.world,
      w.dimension,
      item,
      stock,
      competing.map((g) => g.id),
    ]);
    const independent = queue.find((g) => !competing.includes(g));
    if (signature === this.conflictEvent && Date.now() < this.conflictRetry)
      return independent;
    this.conflictEvent = signature;
    this.conflictRetry = Date.now() + this.host.cfg.PATROL_REVIEW_MS;
    const signal = this.session.signal;
    const candidates = competing.slice(0, 12).map((g) => ({
      key: g.id,
      item,
      requested: g.order!.count,
      created: g.created,
    }));
    const answer = await this.ask(
      { trigger: "material_conflict", item, stock, candidates },
      "event",
      signal,
    );
    signal.throwIfAborted();
    const fresh = this.host.adapter.snapshot();
    if (
      !fresh.online ||
      fresh.danger ||
      fresh.world !== w.world ||
      fresh.dimension !== w.dimension ||
      (fresh.inventory[item] ?? 0) !== stock ||
      competing.some((g) => g.state !== "queued" || g.order?.reserved)
    )
      return;
    const choice = competing.find(
      (g) => g.id === answer?.key && candidates.some((c) => c.key === g.id),
    );
    this.note = choice
      ? answer!.reason
      : "交付任务争用 " + item + "，等待库存变化或模型复盘";
    return choice ?? independent;
  }
  private async decide(signal: AbortSignal) {
    const { cfg, goals, store } = this.host;
    const active = [...goals.values()].filter((g) => !terminal(g.state));
    const waiting = active.find(
      (g) =>
        g.state === "paused" &&
        !g.emergencyHold &&
        g.maintenance?.plan?.retryAt &&
        g.reason === "等待职责资源或复盘",
    );
    if (
      waiting &&
      waiting.maintenance!.policyVersion === policyVersion(cfg.patrol!) &&
      cfg.patrol &&
      !this.host.stopped
    ) {
      const plan = waiting.maintenance!.plan!;
      const light = await this.light(waiting.maintenance!.check, signal);
      if (
        (light !== null && light >= cfg.patrol.minLight) ||
        JSON.stringify(sceneFor(this.host, waiting)) !== plan.scene
      ) {
        waiting.state = "queued";
        waiting.reason = "职责现场已变化";
        store.save(waiting);
      }
    }
    const candidates = await this.candidates(signal);
    const food = candidates.find((c) => c.kind === "food");
    if (
      active.some(
        (g) =>
          g.maintenance &&
          g.state !== "paused" &&
          !(
            cfg.SELF_CARE &&
            food &&
            g.maintenance.kind !== "food" &&
            g.state === "queued" &&
            this.host.survival.wait(g, this.host.adapter.snapshot())
          ),
      )
    )
      return;
    if (!candidates.length) {
      if (Date.now() >= this.nextReview) {
        this.nextReview = Date.now() + cfg.PATROL_REVIEW_MS;
        store.set("patrol.nextReview", this.nextReview);
      }
      if (!this.conflictEvent) this.note = "等待库存、通路或光照变化";
      this.lastEvent = "";
      return;
    }
    if (food) {
      this.enqueue(food, food.observation);
      return;
    }
    const traffic = new Map(
      candidates.map((c) => [c.key, this.host.assistance.nearRoute(c.check)]),
    );
    candidates.sort(
      (a, b) =>
        Number(traffic.get(b.key)!.approaching) -
        Number(traffic.get(a.key)!.approaching),
    );
    const signature = JSON.stringify(
      candidates.map((c) => [c.key, c.observation, traffic.get(c.key)]),
    );
    const w = this.host.adapter.snapshot();
    const work = active
      .filter((g) => g.state === "running" || g.state === "queued")
      .map((g) => g.id);
    const recent = store
      .history(undefined, 60)
      .filter((e) =>
        ["goal.succeeded", "goal.replan", "patrol.route"].includes(e.kind),
      )
      .slice(0, 6);
    const event = JSON.stringify([
      signature,
      work,
      w.inventory.torch ?? 0,
      w.inventory.cobblestone ?? 0,
    ]);
    const review = JSON.stringify([event, recent.map((e) => e.id)]);
    const eventDue =
      candidates.some((c) => c.trigger === "blocked") &&
      this.lastEvent !== event;
    const reviewDue =
      Date.now() >= this.nextReview &&
      (review !== this.lastReview ||
        (this.retryModelAt > 0 && Date.now() >= this.retryModelAt));
    if (!eventDue && !reviewDue) return;
    this.retryModelAt = 0;
    this.lastEvent = event;
    if (reviewDue) {
      this.lastReview = review;
      this.nextReview = Date.now() + cfg.PATROL_REVIEW_MS;
      store.set("patrol.nextReview", this.nextReview);
    }
    const trigger = eventDue ? "event" : "review";
    const input = {
      trigger,
      work,
      health: w.health,
      food: w.food,
      inventory: {
        torch: w.inventory.torch ?? 0,
        cobblestone: w.inventory.cobblestone ?? 0,
      },
      candidates: candidates
        .map((c) => ({
          key: c.key,
          evidence: c.observation,
          players: traffic.get(c.key),
        }))
        .slice(0, 12),
      recent: recent.map((e) => ({
        kind: e.kind,
        goal: e.goal,
        ...(e.kind === "patrol.route" ? { route: e.detail } : {}),
      })),
    };
    let choice: Candidate | undefined,
      why = "";
    // The selected need will ask for a composed plan with its own durable goal ID.
    const answer =
      candidates.length === 1 &&
      candidates[0].kind === "light" &&
      (cfg.patrol?.provision || !w.inventory.torch)
        ? undefined
        : await this.ask(input, trigger, signal);
    if (answer) {
      why = answer.reason;
      choice = candidates.slice(0, 12).find((c) => c.key === answer.key);
      if (!choice) {
        this.note = why;
        return;
      }
    }
    if (!choice) {
      const conflict = candidates.some(
        (c) =>
          candidates.filter((other) => other.item === c.item).length > 1 &&
          candidates.filter((other) => other.item === c.item).length >
            (w.inventory[c.item] ?? 0) - reserved(c.item, active),
      );
      if (conflict) {
        this.retryModelAt = Date.now() + cfg.PATROL_REVIEW_MS;
        this.note = "材料冲突，等待模型或库存变化";
        return;
      }
      choice = candidates[0];
      why =
        "本地规则 · " +
        choice.observation +
        (traffic.get(choice.key)?.approaching ? " · 玩家正靠近通路" : "");
    }
    const fresh = await this.candidates(signal);
    const verified = fresh.find(
      (c) => c.key === choice.key && c.observation === choice.observation,
    );
    if (
      !verified ||
      this.host.stopped ||
      signal.aborted ||
      [...goals.values()].some(
        (g) => !terminal(g.state) && g.state !== "paused" && g.maintenance,
      )
    )
      return;
    if (verified.kind === "light")
      verified.routeIssueId = this.issueAt(verified.check)?.id;
    this.enqueue(verified, why);
    this.note = why;
  }

  private async observeWriteSite(
    g: Goal,
    p: PatrolPolicy,
    signal: AbortSignal,
  ) {
    const job = g.maintenance!;
    const lights = new Map<string, number>();
    if (job.kind === "light") {
      const level = await this.light(job.check, signal);
      signal.throwIfAborted();
      if (level === null) throw Error("等待服务端确认目标点亮度");
      if (level >= p.minLight)
        throw new SiteChanged("目标点亮度已达标，未施工");
      lights.set(JSON.stringify(job.check), level);
    }
    return () => {
      signal.throwIfAborted();
      const { adapter, cfg, goals, stopped } = this.host;
      if (
        stopped ||
        this.mode() !== "active" ||
        cfg.patrol !== p ||
        g.state !== "running" ||
        job.stage !== "planned"
      )
        throw Error("值守授权已变更");
      const w = adapter.snapshot();
      const others = [...goals.values()].filter((other) => other !== g);
      if (job.forage) {
        const view = this.host.skills.spatial?.view(w, "supply", -1);
        if (
          !cfg.SELF_CARE ||
          !view ||
          job.forage.scope !== forageScope(view, cfg.MC_USERNAME) ||
          (adapter.berryRoom && !adapter.berryRoom())
        )
          throw new SiteChanged("采摘授权或背包空间已变化");
      }
      const current = survey(
        p,
        adapter,
        w,
        others,
        lights,
        job.kind === "food" ? [job.at] : [],
        cfg.limits.patrol?.limits,
      ).some(
        (c) =>
          c.key === job.key &&
          c.policyVersion === job.policyVersion &&
          same(c.check, job.check),
      );
      if (!current) throw new SiteChanged("现场条件已变化，未施工");
      return w.inventory[job.item] ?? 0;
    };
  }

  private recordMiss(g: Goal, error: UncollectedBerries, state: Transition) {
    const { adapter, store } = this.host;
    const job = g.maintenance!;
    if (
      job.kind !== "food" ||
      job.stage !== "attempted" ||
      !Number.isSafeInteger(error.count) ||
      error.count < 1 ||
      error.count > 3
    )
      return false;
    const [ticket, extra] = store.ledger.pending(g.id);
    if (!ticket || extra || ticket.kind !== "skill") return false;
    const e = ticket.evidence as Evidence;
    const w = adapter.snapshot();
    if (
      !w.online ||
      w.world !== e.world ||
      w.dimension !== e.dimension ||
      e.action.id !== "collectBlock" ||
      e.action.args.block !== "sweet_berry_bush" ||
      !same(e.action.args.at, job.at) ||
      e.block !== "sweet_berry_bush" ||
      adapter.blockAt(job.at) !== e.block ||
      adapter.ripeBerry?.(job.at) !== false ||
      job.before !== (e.inventory.sweet_berries ?? 0) ||
      job.before !== (w.inventory.sweet_berries ?? 0) ||
      edibleCount(w, job.item) !== e.berriesBefore
    )
      return false;
    // Charge the harvest without crediting a successful food delivery.
    store.ledger.atomic(() => {
      store.ledger.finish(ticket.id);
      store.log(
        "patrol.uncollected",
        { action: ticket.id, onGround: error.count },
        g.id,
      );
      job.stage = "uncollected";
      g.steps++;
      state(g, "failed", "已采摘，浆果仍在地面，未补入口粮");
    });
    return true;
  }
  async execute(g: Goal, parent: AbortSignal, state: Transition) {
    const { adapter, cfg, store, skills } = this.host,
      p = cfg.patrol,
      job = g.maintenance!;
    let last = Date.now();
    const account = () => {
      const now = Date.now();
      g.elapsed += Math.max(0, now - last);
      last = now;
    };
    const deadline = AbortSignal.timeout(
      Math.max(1, cfg.GOAL_TIMEOUT_MS - g.elapsed),
    );
    const signal = AbortSignal.any([parent, deadline]);
    const checkBudget = () => {
      account();
      signal.throwIfAborted();
      if (g.elapsed >= cfg.GOAL_TIMEOUT_MS || g.steps >= cfg.MAX_STEPS)
        throw Error("任务步数或执行时间已用尽");
    };
    state(g, "running", "核对现场");
    try {
      const initial = adapter.snapshot();
      if (
        !p ||
        this.mode() !== "active" ||
        job.policyVersion !== policyVersion(p) ||
        initial.world !== p.world ||
        initial.dimension !== p.zone.dimension ||
        !inside(
          job.at,
          job.kind === "food" ? p.supplyZone : p.zone,
          initial.dimension,
        )
      )
        throw Error("值守授权或世界已变更");
      if (initial.danger) throw Error("等待危险解除");
      if (job.stage === "planned") {
        checkBudget();
        const resource =
          job.kind === "food"
            ? "berries"
            : job.kind === "road"
              ? "road"
              : "torches";
        if (
          store.ledger.remaining(resource) === 0 ||
          (job.kind !== "food" && store.ledger.remaining("placement") === 0)
        )
          throw Error("试点额度不足，暂停备料和作业");
        if (
          job.kind === "light" &&
          (p.provision ||
            job.plan ||
            (initial.inventory.torch ?? 0) <=
              reserved(
                "torch",
                [...this.host.goals.values()].filter((other) => other !== g),
              ))
        ) {
          await provisionLight(
            this.host,
            g,
            signal,
            checkBudget,
            async (s) => {
              const verify = await this.observeWriteSite(g, p, s);
              verify();
            },
            () => this.host.assistance.urgentWaiting(),
            (input) =>
              this.budgeted(input, "event", signal, async () => {
                const answer = await this.host.llm.planDuty(input, signal);
                return {
                  ...answer,
                  value: { ...answer.value, model: answer.model },
                };
              }),
          );
        }
        const checkSite = await this.observeWriteSite(g, p, signal);
        checkSite();
        const beforeWrite = async (actionSignal: AbortSignal) => {
          const recheck = await this.observeWriteSite(g, p, actionSignal);
          return () => {
            checkBudget();
            job.before = recheck();
            if (job.forage) {
              const live = adapter.snapshot();
              const map = skills.spatial?.view(live, "supply", -1)?.map;
              if (
                !map ||
                berryRoute(map, adapter, live, live.at, [job.at])?.cost !== 0 ||
                adapter.siteConflict?.(job.at, job.at)
              )
                throw new SiteChanged("采摘落脚点或灌木已不可用");
              job.forage.edibleBefore = edibleCount(live, job.item);
            }
            if (
              job.kind !== "food" &&
              job.before <=
                reserved(
                  job.item,
                  [...this.host.goals.values()].filter((other) => other !== g),
                )
            )
              throw Error("材料已预留");
            if (job.plan)
              store.log(
                "duty.dispatch",
                {
                  revision: job.plan.revision,
                  actionId: g.id + "/place",
                  step: "place_torch",
                },
                g.id,
              );
            job.stage = "attempted";
            store.save(g);
          };
        };
        await skills.run(
          job.kind === "food"
            ? {
                id: "collectBlock",
                args: { block: "sweet_berry_bush", at: job.at },
              }
            : { id: "placeBlock", args: { item: job.item, at: job.at } },
          signal,
          true,
          g.id,
          undefined,
          beforeWrite,
        );
        if (job.stage === "planned") throw Error("动作缺少写入检查点");
      }
      signal.throwIfAborted();
      if (job.stage === "attempted") {
        const before = job.before;
        const confirmed = () => {
          if (before === undefined) return false;
          const live = adapter.snapshot(),
            count = live.inventory[job.item] ?? 0;
          if (job.kind !== "food")
            return count === before - 1 && adapter.blockAt(job.at) === job.item;
          if (
            !live.online ||
            live.world !== g.world ||
            live.dimension !== g.dimension ||
            adapter.blockAt(job.at) !== "sweet_berry_bush" ||
            adapter.ripeBerry?.(job.at) !== false ||
            count <= before ||
            count - before > 3
          )
            return false;
          if (job.forage) {
            if (
              job.forage.edibleBefore === undefined ||
              edibleCount(live, job.item) - job.forage.edibleBefore !==
                count - before
            )
              return false;
            job.forage.picked = count - before;
          }
          return true;
        };
        // Block and inventory updates can arrive independently after one write.
        const deadline = Date.now() + 3000;
        while (before !== undefined && !confirmed() && Date.now() < deadline)
          await delay(100, undefined, { signal });
        if (!confirmed()) throw Error("待核对 · 动作结果或物资消耗不明");
        job.stage = "placed";
        g.steps++;
        account();
        store.save(g);
      }
      if (job.kind === "road") {
        // Older placed entries counted the write only at final verification.
        g.steps = Math.max(1, g.steps);
        for (let i = job.walkedSteps ?? 0; i < job.walk.length; i++) {
          checkBudget();
          const at = job.walk[i];
          if (adapter.blockAt(job.at) !== "cobblestone")
            throw Error("待核对 · 路面已改变");
          await skills.run(
            { id: "moveTo", args: { at, exact: true } },
            signal,
            true,
            g.id,
          );
          job.walkedSteps = i + 1;
          g.steps++;
          account();
          store.save(g);
        }
      } else if (job.kind === "light") {
        let measured: number | null = null;
        for (let attempt = 0; attempt < 6; attempt++) {
          measured = await this.light(job.check, signal);
          if (measured !== null && measured >= p.minLight) break;
          await delay(250, undefined, { signal });
        }
        if (
          adapter.blockAt(job.at) !== "torch" ||
          measured === null ||
          measured < p.minLight
        )
          throw Error("待核对 · 目标点亮度尚未达到要求");
        store.log("patrol.light", { at: job.check, light: measured }, g.id);
      }
      signal.throwIfAborted();
      skills.settleObserved(g.id);
      job.stage = "verified";
      g.steps = Math.max(1, g.steps);
      state(
        g,
        "succeeded",
        job.kind === "road"
          ? "已实走修复路段"
          : job.kind === "food"
            ? "已核对口粮入包"
            : "目标点照度已达标",
      );
    } catch (e) {
      if (
        e instanceof UncollectedBerries &&
        !signal.aborted &&
        g.state === "running" &&
        this.recordMiss(g, e, state)
      )
        return;
      if (g.state === "running")
        state(
          g,
          e instanceof DutyYield
            ? "queued"
            : e instanceof SiteChanged && job.stage === "planned"
              ? "cancelled"
              : "paused",
          deadline.aborted ? "任务执行时间已用尽" : errorText(e),
        );
    } finally {
      account();
      store.save(g);
    }
  }
}
