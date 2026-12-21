import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  inside,
  position,
  same,
  terminal,
  type Action,
  type Goal,
  type Pos,
  type Status,
  type World,
  type Zone,
} from "../contracts.ts";
import { roomToCollect } from "../cognition/planner.ts";
import { reserved } from "../cognition/patrol.ts";
import type { Scheduler } from "./scheduler.ts";
import { bridge } from "./orders.ts";
import { RestockCooperations } from "./restock-cooperation.ts";

export const restockSettings = z
  .strictObject({
    threshold: z.int().min(1).max(1727),
    target: z.int().min(2).max(1728),
    limit: z.int().min(1).max(2147483647),
  })
  .refine((v) => v.threshold < v.target, "补货触发线须低于目标库存");

type Draft = z.infer<typeof restockSettings>;
type Rule = Draft & {
  id: string;
  chest: NonNullable<Scheduler["cfg"]["chest"]>;
  zone: Zone;
  phase: "draft" | "authorizing" | "active" | "revoking" | "revoked";
  used: number;
  replenishing: boolean;
};

const overview = z.object({
  status: z.enum([
    "active",
    "review",
    "unavailable",
    "revoked",
    "missing",
    "inactive",
    "busy",
  ]),
  used: z.int().nonnegative().optional(),
  limit: z.int().positive().optional(),
  pending: z.boolean().optional(),
  stock: z.int().nonnegative().optional(),
  space: z.int().nonnegative().optional(),
  carried: z.int().nonnegative().optional(),
  reachable: z.boolean().optional(),
  accessible: z.boolean().optional(),
});
type Observation = z.infer<typeof overview>;
// Keep the server's ceiling when narrowing a report to a usable stock count.
const ready = overview.extend({
  status: z.literal("active"),
  used: z.int().nonnegative(),
  pending: z.literal(false),
  stock: z.int().nonnegative(),
  space: z.int().nonnegative(),
  carried: z.int().nonnegative(),
  accessible: z.boolean(),
  reachable: z.boolean(),
});
type Ready = z.infer<typeof ready>;
const receipt = z.object({
  status: z.literal("delivered"),
  rule: z.uuid(),
  batch: z.uuid(),
  maximum: z.int(),
  item: z.literal("oak_log"),
  world: z.string(),
  dimension: z.string(),
  at: position,
  count: z.int().positive(),
  deposited: z.int().positive(),
  debited: z.int().positive(),
  time: z.int().positive(),
  stockAfter: z.int().nonnegative(),
  used: z.int().positive(),
});

const key = "restock.rule";
const waitingForPartner = "等待协作玩家按约补货";
const company = z.object({
  status: z.literal("observed"),
  world: z.string(),
  worker: z.boolean(),
  players: z.array(z.object({ uuid: z.uuid(), session: z.uuid() })),
});
type Participant = { owner: string; session: string; requestId: string };
const waiting = {
  materials: "等待作业区内可达的橡木原木",
  reserved: "等待其他职责解除原木预留",
  full: "等待共用箱腾出原木容量",
  position: "等待 lofii 能够接近共用箱",
  offline: "等待 lofii 上线",
  danger: "等待危险解除",
  review: "待核对 · 箱体、授权或入箱凭证需要检查",
  unavailable: "等待 Fabric 交付服务或交付箱所在区块",
  budget: "待核对 · 本批执行预算用尽",
  deposits: "等待试点入箱额度",
  logs: "等待试点采木额度",
  tool: "等待启用采集或移动技能",
};
type Engine = Pick<
  Scheduler,
  "cfg" | "adapter" | "store" | "goals" | "skills" | "stopped" | "session"
>;
type Batch = Goal & { restock: NonNullable<Goal["restock"]> };
type Plan = { action: Action } | { quantity: number } | { wait: string };
const message = (e: unknown) => (e instanceof Error ? e.message : "执行失败");

export class Restocking {
  private readonly engine: Engine;
  private readonly cooperation: RestockCooperations;
  private readonly transition: (g: Goal, state: Status, reason: string) => void;
  private readonly halt: (g: Goal, state: Status, reason: string) => void;
  private rule: Rule | undefined;
  private observed: Observation | undefined;
  private note = "";
  private pending?: Promise<void>;
  private polling?: AbortController;
  private nextPoll = 0;
  private closed = false;
  private requests = new AbortController();
  private companyObservedAt = 0;
  private companyPresent = false;

  constructor(
    engine: Engine,
    transition: (g: Goal, state: Status, reason: string) => void,
    halt: (g: Goal, state: Status, reason: string) => void,
  ) {
    this.engine = engine;
    this.cooperation = new RestockCooperations(engine.store.db);
    this.transition = transition;
    this.halt = halt;
    this.rule = engine.store.get<Rule | undefined>(key, undefined);
    if (this.rule) {
      restockSettings.parse({
        threshold: this.rule.threshold,
        target: this.rule.target,
        limit: this.rule.limit,
      });
      z.int().nonnegative().max(2147483647).parse(this.rule.used);
      this.increase(this.rule);
    }
  }

  // An increase is bound to one registration. Never persist it in the rule
  // sent to authorize or allow a successor to inherit the previous ceiling.
  private increase(rule: Rule) {
    const value = this.engine.cfg.limits.restock;
    if (value?.rule !== rule.id) return;
    if (value.base !== rule.limit)
      throw Error("GAME_LIMITS does not match the original restock limit");
    return value;
  }

  private limit(rule: Rule) {
    return this.increase(rule)?.total ?? rule.limit;
  }

  private configured() {
    const { cfg } = this.engine;
    return (
      cfg.ADAPTER === "minecraft" &&
      !!cfg.chest &&
      !!cfg.zone &&
      !!cfg.ORDER_BRIDGE_TOKEN
    );
  }

  private bound(rule: Rule) {
    const { cfg } = this.engine;
    return (
      this.configured() &&
      cfg.chest?.world === rule.chest.world &&
      cfg.chest.dimension === rule.chest.dimension &&
      same(cfg.chest.at, rule.chest.at) &&
      cfg.zone?.dimension === rule.zone.dimension &&
      same(cfg.zone.min, rule.zone.min) &&
      same(cfg.zone.max, rule.zone.max) &&
      inside(rule.chest.at, rule.zone, rule.chest.dimension)
    );
  }

  cooperationContext(owner: string) {
    const rule = this.rule;
    const latest = this.cooperation.latest(owner, this.engine.cfg.world);
    return {
      authorized:
        !!rule &&
        this.bound(rule) &&
        rule.phase === "active" &&
        rule.used < this.limit(rule) &&
        this.engine.store.ledger.remaining("deposits") > 0,
      item: "oak_log",
      target: rule?.target,
      threshold: rule?.threshold,
      assigned: rule ? !!this.cooperation.active(rule.id) : false,
      ownRound: latest
        ? {
            playerPromised: latest.pledged,
            agentShare: latest.agentShare,
            agentDeposited: latest.deposited,
            awaitingReceipt: latest.pending > 0,
            handoverAt: latest.deadline,
            outcome: latest.outcome,
            stockAtClosure: latest.closingStock,
          }
        : undefined,
    };
  }

  private async participants(signal: AbortSignal) {
    const { cfg, session } = this.engine;
    if (cfg.sessionMode === "dynamic")
      return session.allowed() ? session.players() : [];
    const presence = company.parse(await bridge(cfg, "presence", {}, signal));
    const players =
      presence.world === cfg.world && presence.worker ? presence.players : [];
    this.companyPresent = players.length > 0;
    this.companyObservedAt = Date.now();
    return players;
  }

  async claim(input: Participant, count: number) {
    const { cfg } = this.engine;
    const existing = () =>
      this.cooperation.original(input.requestId, input.owner, cfg.world);
    const prior = existing();
    if (prior) return this.cooperation.agreement(prior);
    const rule = this.rule;
    if (
      !rule ||
      !this.bound(rule) ||
      rule.phase !== "active" ||
      rule.used >= this.limit(rule) ||
      this.engine.store.ledger.remaining("deposits") === 0 ||
      this.engine.stopped
    )
      return "现行职责没有可用的橡木补货授权。";
    if (!Number.isSafeInteger(count) || count < 1 || count > 1728)
      return "请说明你打算放多少根橡木原木。";
    if (this.open(rule)?.restock.attempt !== undefined)
      return "正在核实原批次的入箱回执，请等本次入箱结清后再约分工。";
    const observed = await this.observe(rule, this.requests.signal);
    if (!observed) return "还不能核实共用箱的实数和授权，暂时无法约定分工。";
    this.update(observed);
    const players = await this.participants(this.requests.signal);
    if (
      !players.some(
        (p) => p.uuid === input.owner && p.session === input.session,
      )
    )
      return "本次登录已经结束，等你回来再约分工。";
    if (
      rule !== this.rule ||
      rule.phase !== "active" ||
      this.engine.stopped ||
      this.closed
    )
      return "补货职责已经暂停。";
    const round = this.cooperation.active(rule.id);
    if (round)
      return round.owner === input.owner
        ? this.cooperation.agreement(round)
        : "本轮已和一名玩家约好分工，你也可以直接补箱，我入箱前会再数一次。";
    const current = this.open(rule);
    if (current?.restock.attempt !== undefined || rule.used !== observed.used)
      return "正在核实原批次的入箱回执，请等本次入箱结清后再约分工。";
    if (
      this.remaining(rule, observed) === 0 ||
      observed.stock >= rule.target ||
      (!rule.replenishing && observed.stock >= rule.threshold)
    )
      return `刚核实共用箱有 ${observed.stock} 根橡木，现行职责无需启动补货。`;
    const share = Math.min(
      this.remaining(rule, observed),
      this.engine.store.ledger.remaining("deposits"),
      Math.max(0, rule.target - observed.stock - count),
    );
    this.engine.store.ledger.atomic(() => {
      this.cooperation.start(
        input.requestId,
        rule.id,
        input.owner,
        rule.chest,
        count,
        share,
        rule.target,
        Date.now(),
      );
      this.engine.store.set(key, { ...rule, replenishing: true });
    });
    rule.replenishing = true;
    this.engine.store.events.emit("change", "restock");
    this.nextPoll = 0;
    return this.cooperation.agreement(existing()!);
  }

  async cooperationHistory(owner: string, currentStock = false) {
    const round = this.cooperation.latest(owner, this.engine.cfg.world);
    if (!round) return "没有查到你在这个世界参与的共同补货记录。";
    const summary = this.cooperation.describe(round);
    if (!currentStock) return summary;
    const { chest } = this.engine.cfg;
    if (
      !chest ||
      chest.world !== round.world ||
      chest.dimension !== round.dimension ||
      !same(chest.at, JSON.parse(round.at) as Pos)
    )
      return summary + " 原共用箱已经变更，当前数量未知。";
    const raw = await bridge(
      this.engine.cfg,
      "capacity",
      { ...chest, item: "oak_log" },
      this.requests.signal,
    ).catch(() => {
      this.requests.signal.throwIfAborted();
      return null;
    });
    const result = z
      .object({ status: z.literal("observed"), stock: z.int().nonnegative() })
      .safeParse(raw);
    return (
      summary +
      (result.success
        ? ` 共用箱现在实有 ${result.data.stock} 根橡木原木。`
        : " 当前箱存待核实。")
    );
  }

  view() {
    const rule = this.rule;
    const g = rule && this.open(rule);
    return {
      configured: this.configured(),
      rule: rule
        ? {
            ...rule,
            baseLimit: rule.limit,
            limit: this.limit(rule),
            serverLimit: this.observed?.limit ?? null,
            remaining: Math.max(0, this.limit(rule) - rule.used),
            status:
              rule.phase === "active" && rule.used >= this.limit(rule)
                ? ("exhausted" as const)
                : rule.phase,
          }
        : null,
      stock: this.observed?.stock ?? null,
      space: this.observed?.space ?? null,
      note: this.note,
      batch: g
        ? {
            id: g.id,
            state: g.state,
            reason: g.reason,
            allocated: g.restock.allocated,
            checking: g.restock.attempt !== undefined,
            canResume: this.canResume(g),
          }
        : null,
    };
  }

  create(input: Draft) {
    const settings = restockSettings.parse(input);
    const { cfg } = this.engine;
    if (!this.configured() || !cfg.chest || !cfg.zone)
      throw Error("请先配置 Fabric 交付箱和作业区");
    const prior = this.rule;
    if (
      prior &&
      (this.open(prior) ||
        ["authorizing", "revoking"].includes(prior.phase) ||
        (prior.phase === "active" && prior.used < this.limit(prior)))
    )
      throw Error("请先结清或撤回上一条补货规则");
    this.rule = {
      ...settings,
      id: randomUUID(),
      chest: cfg.chest,
      zone: cfg.zone,
      phase: "authorizing",
      used: 0,
      replenishing: false,
    };
    this.save();
    this.update(undefined, "等待 Fabric 确认授权");
    this.nextPoll = 0;
    return this.view();
  }

  revoke(id: string) {
    const rule = this.requireRule(id);
    if (rule.phase === "revoked" || rule.phase === "revoking")
      return this.view();
    const nextPhase = rule.phase === "draft" ? "revoked" : "revoking";
    this.engine.store.ledger.atomic(() => {
      rule.phase = nextPhase;
      rule.replenishing = false;
      this.cooperation.finish(rule.id, "授权已撤回", null);
      this.save();
    });
    this.polling?.abort();
    this.holdRevokedBatch(rule);
    this.update(
      undefined,
      nextPhase === "revoking" ? "撤回待确认" : "授权已撤回",
    );
    this.nextPoll = 0;
    return this.view();
  }

  private requireRule(id: string) {
    if (!this.rule || this.rule.id !== id) throw Error("找不到这条补货规则");
    return this.rule;
  }

  private save() {
    this.engine.store.set(key, this.rule);
    this.engine.store.events.emit("change", "restock");
  }

  private update(observed: Observation | undefined, note = "") {
    if (
      JSON.stringify(this.observed) === JSON.stringify(observed) &&
      note === this.note
    )
      return;
    this.observed = observed;
    this.note = note;
    this.engine.store.events.emit("change", "restock");
  }

  private open(rule: Rule): Batch | undefined {
    return [...this.engine.goals.values()].find(
      (g) => g.restock?.rule === rule.id && !terminal(g.state),
    ) as Batch | undefined;
  }

  canResume(g: Goal) {
    return (
      !this.engine.stopped &&
      g.emergencyHold === true &&
      g.state === "paused" &&
      !!this.rule &&
      this.rule.phase === "active" &&
      this.bound(this.rule) &&
      this.open(this.rule) === g
    );
  }

  private state(g: Batch, state: Status, reason: string) {
    if (reason === waitingForPartner) g.restock.allocated = 0;
    if (g.state !== state || g.reason !== reason)
      this.transition(g, state, reason);
  }

  private holdRevokedBatch(rule: Rule) {
    const g = this.open(rule);
    if (!g) return;
    const checking = g.restock.attempt !== undefined;
    if (!checking) g.restock.allocated = 0;
    const state = checking ? "paused" : "cancelled";
    const reason = checking
      ? "待核对 · 撤回时有入箱请求在途"
      : "授权已撤回，备货留在背包";
    if (g.state === "running") this.halt(g, state, reason);
    else this.state(g, state, reason);
  }

  async close() {
    this.closed = true;
    this.requests.abort();
    await this.pending;
  }

  tick() {
    if (this.closed || !this.rule) return;
    if (
      this.rule.replenishing &&
      this.engine.cfg.sessionMode === "dynamic" &&
      this.engine.session.allowed()
    ) {
      const round = this.cooperation.active(this.rule.id);
      if (round)
        this.cooperation.presence(
          round,
          this.engine.session.players(),
          Date.now(),
        );
    }
    if (this.pending || Date.now() < this.nextPoll) return;
    this.nextPoll = Date.now() + 1500;
    const request = new AbortController();
    this.polling = request;
    const signal = AbortSignal.any([this.requests.signal, request.signal]);
    this.pending = this.poll(this.rule, signal)
      .catch((error) => {
        if (!signal.aborted)
          this.update(undefined, "交付服务暂不可用 · " + message(error));
      })
      .finally(() => {
        this.pending = undefined;
        this.polling = undefined;
      });
  }
  async syncForDispatch() {
    this.tick();
    await this.pending;
  }

  private async call(
    path: string,
    body: unknown,
    signal = this.requests.signal,
  ) {
    return bridge(this.engine.cfg, "restock/" + path, body, signal);
  }

  private async poll(rule: Rule, signal: AbortSignal) {
    const g = this.open(rule);
    if (rule.phase === "draft" || (rule.phase === "revoked" && !g)) return;
    if (!this.bound(rule)) {
      this.update(undefined, "待核对 · 交付箱或作业区配置已变更");
      return;
    }
    if (rule.phase === "authorizing") {
      const v = overview.parse(
        await this.call(
          "authorize",
          {
            id: rule.id,
            threshold: rule.threshold,
            target: rule.target,
            limit: rule.limit,
            ...rule.chest,
            zone: rule.zone,
          },
          signal,
        ),
      );
      if (rule !== this.rule || rule.phase !== "authorizing" || this.closed)
        return;
      if (
        v.status === "busy" ||
        v.status === "inactive" ||
        (v.status === "unavailable" && v.used === undefined)
      ) {
        rule.phase = "draft";
        this.save();
        this.update(
          v,
          v.status === "unavailable"
            ? "请检查指定交付箱后重新创建补货规则"
            : "Fabric 已保留另一条授权，请核对服务端状态",
        );
      } else if (
        v.status === "active" ||
        (v.status === "unavailable" && v.used !== undefined)
      ) {
        rule.phase = "active";
        this.save();
        this.update(v);
      } else this.update(v, waiting.review);
      return;
    }
    if (rule.phase === "revoking") {
      const v = overview.parse(
        await this.call("revoke", { rule: rule.id }, signal),
      );
      if (v.status === "revoked" && rule === this.rule && !this.closed) {
        rule.phase = "revoked";
        this.save();
        this.update(v, "授权已撤回");
      }
      return;
    }
    if (g?.restock.attempt !== undefined && g.state !== "running") {
      const raw = await this.call(
        "receipt",
        {
          rule: rule.id,
          batch: g.id,
          maximum: g.restock.attempt,
        },
        signal,
      );
      if (!signal.aborted) this.settle(rule, g, raw, true);
      return;
    }
    if (rule.phase !== "active" || g?.state === "running") return;
    const observed = await this.observe(rule, signal);
    if (this.closed || rule !== this.rule || rule.phase !== "active") return;
    const current = this.open(rule);
    if (
      current !== g ||
      current?.restock.attempt !== undefined ||
      current?.state === "running"
    )
      return;
    if (!observed) return;
    // Publish stock and its reason together, once per change.
    if (this.engine.stopped || g?.emergencyHold) return this.update(observed);
    if (g) {
      const review = this.engine.skills.reviewInterrupted(g.id);
      if (review) {
        this.state(g, "paused", review);
        return this.update(observed);
      }
    }
    if (observed.stock >= rule.target || this.remaining(rule, observed) === 0) {
      this.finishRound(
        rule,
        observed.stock >= rule.target ? "已达标" : "额度用尽",
        observed.stock,
      );
      if (g)
        this.state(
          g,
          "succeeded",
          observed.stock >= rule.target ? "库存已达到目标" : "本次授权额度用尽",
        );
      this.update(
        observed,
        this.remaining(rule, observed) === 0 ? "授权额度用尽" : "",
      );
      return;
    }
    if (!g && !rule.replenishing && observed.stock >= rule.threshold)
      return this.update(observed);
    if (this.engine.store.ledger.remaining("deposits") === 0) {
      if (g) this.state(g, "paused", waiting.deposits);
      this.update(observed, waiting.deposits);
      return;
    }
    if (
      !g &&
      [...this.engine.goals.values()].filter((goal) => !terminal(goal.state))
        .length >= 64
    ) {
      this.update(observed, "等待任务队列腾出空间");
      return;
    }
    this.update(observed);
    const batch = g ?? this.enqueue(rule, observed.stock);
    const held = this.heldByOthers(batch);
    const available = Math.max(0, observed.carried - held);
    if (batch.restock.allocated > available) {
      batch.restock.allocated = available;
      this.engine.store.save(batch);
    }
    const next = this.plan(
      rule,
      batch,
      observed,
      this.engine.adapter.snapshot(),
      held,
    );
    if ("wait" in next) this.state(batch, "paused", next.wait);
    else this.state(batch, "queued", "根据箱内实际库存补货");
  }

  private remaining(rule: Rule, v: Ready) {
    return Math.max(0, this.limit(rule) - v.used);
  }

  private finishRound(
    rule: Rule,
    outcome: string,
    stock: number | null,
    time = Date.now(),
  ) {
    this.engine.store.ledger.atomic(() => {
      this.cooperation.finish(rule.id, outcome, stock, time);
      if (rule.replenishing) {
        rule.replenishing = false;
        this.save();
      }
    });
  }

  private enqueue(rule: Rule, stock: number): Batch {
    if (!rule.replenishing) {
      rule.replenishing = true;
      this.save();
    }
    const now = Date.now();
    const g: Batch = {
      id: randomUUID(),
      actor: "restock",
      text: "共用箱补充橡木原木",
      intent: {
        kind: "obtain",
        item: "oak_log",
        count: Math.min(64, rule.target - stock, this.limit(rule) - rule.used),
      },
      priority: 25,
      confirmed: true,
      state: "paused",
      reason: "等待首次检查",
      created: now,
      updated: now,
      steps: 0,
      elapsed: 0,
      world: rule.chest.world,
      dimension: rule.chest.dimension,
      restock: { rule: rule.id, allocated: 0 },
    };
    this.engine.goals.set(g.id, g);
    this.engine.store.save(g);
    return g;
  }

  private async observe(rule: Rule, signal?: AbortSignal) {
    const observed = overview.parse(
      await this.call(
        "observe",
        { rule: rule.id, increase: this.increase(rule) },
        signal,
      ),
    );
    if (
      this.rule !== rule ||
      rule.phase !== "active" ||
      signal?.aborted ||
      this.closed
    )
      return;
    if (observed.status === "revoked") {
      rule.phase = "revoked";
      this.save();
      this.holdRevokedBatch(rule);
      this.cooperation.finish(rule.id, "授权已撤回", null);
      this.update(observed, "授权已撤回");
      return;
    }
    if (
      (observed.limit !== undefined && observed.limit !== this.limit(rule)) ||
      (this.increase(rule) &&
        observed.status === "active" &&
        observed.limit === undefined)
    ) {
      this.update(observed, "待核对 · 补货额度与 Fabric 不一致");
      return;
    }
    const active = ready.safeParse(observed);
    if (!active.success || active.data.used !== rule.used) {
      this.update(
        observed,
        observed.status === "unavailable"
          ? waiting.unavailable
          : waiting.review,
      );
      return;
    }
    const round = this.cooperation.active(rule.id);
    if (round) {
      const players = await this.participants(signal ?? this.requests.signal);
      if (!players.length) {
        this.update(observed, "等待已认证玩家回来续办共同补货");
        return;
      }
      this.cooperation.presence(round, players, Date.now());
    }
    return active.data;
  }

  private quantity(rule: Rule, observed: Ready) {
    const gap = Math.max(
      0,
      Math.min(
        64,
        rule.target - observed.stock,
        this.remaining(rule, observed),
        this.engine.store.ledger.remaining("deposits"),
        observed.space,
      ),
    );
    const round = this.cooperation.active(rule.id);
    if (!round) return gap;
    const { cfg, session } = this.engine;
    if (
      cfg.sessionMode === "dynamic"
        ? !session.allowed()
        : !this.companyPresent || Date.now() - this.companyObservedAt >= 3000
    )
      return 0;
    return round.handedOver
      ? gap
      : Math.min(gap, Math.max(0, round.agentShare - round.deposited));
  }

  private surroundings(at: Pos, w: World) {
    const a = this.engine.adapter;
    const observations: string[] = [];
    for (let x = -1; x <= 1; x++)
      for (let y = -1; y <= 2; y++)
        for (let z = -1; z <= 1; z++)
          observations.push(
            a.blockAt({ x: at.x + x, y: at.y + y, z: at.z + z }) ?? "?",
          );
    return JSON.stringify([w.at, observations]);
  }

  private heldByOthers(g: Batch) {
    return reserved(
      "oak_log",
      [...this.engine.goals.values()].filter((other) => other.id !== g.id),
    );
  }

  private plan(rule: Rule, g: Batch, v: Ready, w: World, held: number): Plan {
    if (!w.online) return { wait: waiting.offline };
    if (w.danger) return { wait: waiting.danger };
    if (w.world !== rule.chest.world || w.dimension !== rule.chest.dimension)
      return { wait: waiting.review };
    if (v.stock >= rule.target || this.remaining(rule, v) === 0)
      return { quantity: 0 };
    if (
      g.steps >= this.engine.cfg.MAX_STEPS ||
      g.elapsed >= this.engine.cfg.GOAL_TIMEOUT_MS
    )
      return { wait: waiting.budget };
    if (v.space === 0) return { wait: waiting.full };
    if (!v.accessible) return { wait: waiting.position };
    const quantity = this.quantity(rule, v);
    if (quantity <= 0)
      return {
        wait:
          this.engine.store.ledger.remaining("deposits") === 0
            ? waiting.deposits
            : waitingForPartner,
      };
    if (!Number.isFinite(held)) return { wait: waiting.reserved };
    const available = Math.max(0, v.carried - held);
    if (available >= quantity && v.reachable) return { quantity };
    const disabled = this.engine.store.get<string[]>("disabled", []);
    if (available >= quantity) {
      if (disabled.includes("moveTo")) return { wait: waiting.tool };
      const hold = this.engine.skills.exploration?.deliveryWait(
        g.id,
        rule.chest.at,
        w,
      );
      if (hold) return { wait: hold };
      if (g.restock.approach === this.surroundings(rule.chest.at, w)) {
        const route = this.engine.adapter.observedPath?.(rule.chest.at, false);
        if (
          !this.engine.skills.exploration &&
          (route === undefined || route === g.restock.approachRoute)
        )
          return { wait: waiting.position };
      }
      return { action: { id: "moveTo", args: { at: rule.chest.at } } };
    }
    if (this.engine.store.ledger.remaining("logs") === 0)
      return { wait: waiting.logs };
    if (disabled.includes("collectBlock")) return { wait: waiting.tool };
    const obstacles = (g.restock.obstacles ?? []).filter(
      (x) => x.observation === this.surroundings(x.at, w),
    );
    let at = this.engine.adapter.find(
      "oak_log",
      rule.zone,
      obstacles.map((x) => x.at),
      (p) => roomToCollect(this.engine.adapter, p),
    );
    if (!at) {
      const blocked = obstacles.find(
        (entry) =>
          this.engine.adapter.blockAt(entry.at) === "oak_log" &&
          roomToCollect(this.engine.adapter, entry.at),
      );
      if (blocked) {
        const route = this.engine.adapter.observedPath?.(blocked.at, true);
        if (route !== undefined && route !== blocked.route) at = blocked.at;
      }
    }
    return at
      ? { action: { id: "collectBlock", args: { block: "oak_log", at } } }
      : { wait: waiting.materials };
  }

  async execute(
    goal: Goal,
    parent: AbortSignal,
    yieldToLight?: (stock: number, signal: AbortSignal) => Promise<boolean>,
    mealWaiting?: () => boolean,
  ) {
    const g = goal as Batch;
    const rule = this.rule;
    if (
      !rule ||
      g.restock.rule !== rule.id ||
      rule.phase !== "active" ||
      !this.bound(rule)
    ) {
      this.state(g, "paused", waiting.review);
      return;
    }
    if (g.restock.attempt !== undefined) {
      this.state(g, "paused", waiting.review);
      return;
    }
    const start = Date.now();
    const signal = AbortSignal.any([
      parent,
      AbortSignal.timeout(
        Math.max(1, this.engine.cfg.GOAL_TIMEOUT_MS - g.elapsed),
      ),
    ]);
    this.state(g, "running", "已按授权开始补货");
    try {
      while (
        !signal.aborted &&
        g.state === "running" &&
        rule.phase === "active"
      ) {
        const observed = await this.observe(rule, signal);
        signal.throwIfAborted();
        if (!observed) {
          this.state(g, "paused", this.note || waiting.review);
          return;
        }
        this.update(observed);
        const world = this.engine.adapter.snapshot();
        const held = this.heldByOthers(g);
        const next = this.plan(rule, g, observed, world, held);
        if ("wait" in next) {
          g.restock.allocated = Math.min(
            g.restock.allocated,
            Math.max(0, observed.carried - held),
          );
          this.state(g, "paused", next.wait);
          return;
        }
        const quantity = this.quantity(rule, observed);
        g.restock.allocated = Math.min(
          Math.max(0, observed.carried - held),
          quantity,
        );
        this.engine.store.save(g);
        if (
          yieldToLight &&
          quantity > 0 &&
          g.restock.allocated > 0 &&
          (await yieldToLight(observed.stock, signal))
        ) {
          signal.throwIfAborted();
          this.state(g, "queued", "顺路补光后续办原补货批次");
          return;
        }
        signal.throwIfAborted();
        // Both the player's share and competing duties' reservations can change during the yield.
        if (
          this.quantity(rule, observed) !== quantity ||
          this.heldByOthers(g) !== held
        )
          continue;
        if ("quantity" in next) {
          if (next.quantity <= 0) {
            this.finishRound(
              rule,
              observed.stock >= rule.target ? "已达标" : "额度用尽",
              observed.stock,
            );
            this.state(g, "succeeded", "库存已达到目标或授权额度用尽");
            return;
          }
          if (this.engine.cfg.SELF_CARE) {
            await this.engine.skills.confirmTransfer(g.id, signal);
            if (
              this.quantity(rule, observed) !== quantity ||
              this.heldByOthers(g) !== held
            )
              continue;
          }
          const prepared = {
            ...g.restock,
            attempt: next.quantity,
            attemptLimit: this.limit(rule),
          };
          const ticket = this.engine.store.ledger.begin(
            g.id,
            "restock.deposit",
            { rule: rule.id, batch: g.id, maximum: next.quantity },
            { deposits: next.quantity },
            (id) => {
              this.cooperation.reserveBatch(rule.id, g.id);
              this.engine.store.save({
                ...g,
                receiptAction: id,
                restock: prepared,
              });
            },
          );
          g.receiptAction = ticket;
          g.restock = prepared;
          const raw = await this.call(
            "deliver",
            {
              rule: rule.id,
              batch: g.id,
              maximum: next.quantity,
              increase: this.increase(rule),
            },
            signal,
          );
          signal.throwIfAborted();
          this.settle(rule, g, raw, false);
          return;
        }
        try {
          const { skills } = this.engine,
            action = next.action;
          const probe =
            (action.id === "moveTo" || action.id === "collectBlock") &&
            skills.exploration &&
            skills.exploration.needsSurvey(
              action.args.at,
              action.id === "collectBlock",
              g.restock.allocated > 0,
            );
          if (
            probe &&
            skills.exploration &&
            (action.id === "moveTo" || action.id === "collectBlock")
          )
            await skills.exploration.approach(
              g.id,
              action.args.at,
              g.restock.allocated > 0,
              skills.idleFor(g.id),
              signal,
            );
          if (!probe || action.id !== "moveTo")
            await skills.run(action, signal, true, g.id);
          signal.throwIfAborted();
          g.steps++;
          if (next.action.id === "moveTo") {
            g.restock.approach = this.surroundings(
              rule.chest.at,
              this.engine.adapter.snapshot(),
            );
            g.restock.approachRoute = this.engine.adapter.observedPath?.(
              rule.chest.at,
              false,
            );
          } else {
            g.restock.allocated = Math.min(
              quantity,
              Math.max(
                0,
                (this.engine.adapter.snapshot().inventory.oak_log ?? 0) -
                  this.heldByOthers(g),
              ),
            );
          }
          this.engine.store.save(g);
          if (action.id === "collectBlock" && mealWaiting?.()) {
            this.state(g, "queued", "已核实拾取，进食后续办原补货批次");
            return;
          }
        } catch (error) {
          signal.throwIfAborted();
          const changed = this.engine.adapter.snapshot();
          if (next.action.id === "collectBlock") {
            const { at } = next.action.args;
            const other = (g.restock.obstacles ?? []).filter(
              (x) => !same(x.at, at),
            );
            g.restock.obstacles = [
              ...other,
              {
                at,
                observation: this.surroundings(at, changed),
                route: this.engine.adapter.observedPath?.(at, true),
              },
            ].slice(-64);
          } else {
            g.restock.approach = this.surroundings(rule.chest.at, changed);
            g.restock.approachRoute = this.engine.adapter.observedPath?.(
              rule.chest.at,
              false,
            );
          }
          this.state(g, "paused", message(error));
          return;
        }
      }
    } catch (error) {
      if (g.state === "running")
        this.state(
          g,
          "paused",
          g.restock.attempt === undefined ? message(error) : waiting.review,
        );
    } finally {
      g.elapsed += Math.max(0, Date.now() - start);
      this.engine.store.save(g);
    }
  }

  private settle(rule: Rule, g: Batch, raw: unknown, recovery: boolean) {
    // The same physical receipt settles the allowance, personal history, and batch checkpoint.
    const previous = {
      state: g.state,
      reason: g.reason,
      restock: structuredClone(g.restock),
    };
    const oldRule = { ...rule };
    try {
      this.engine.store.ledger.atomic(() =>
        this.applySettlement(rule, g, raw, recovery),
      );
    } catch (error) {
      Object.assign(g, previous);
      Object.assign(rule, oldRule);
      throw error;
    }
  }

  private applySettlement(
    rule: Rule,
    g: Batch,
    raw: unknown,
    recovery: boolean,
  ) {
    const response = receipt.safeParse(raw);
    if (response.success) {
      const v = response.data;
      if (
        v.rule !== rule.id ||
        v.batch !== g.id ||
        v.maximum !== g.restock.attempt ||
        v.count > v.maximum ||
        v.count !== v.debited ||
        v.count !== v.deposited ||
        v.used > (g.restock.attemptLimit ?? rule.limit) ||
        v.used !== rule.used + v.count ||
        v.stockAfter < v.count ||
        v.stockAfter > rule.target ||
        v.world !== rule.chest.world ||
        v.dimension !== rule.chest.dimension ||
        !same(v.at, rule.chest.at)
      ) {
        this.state(g, "paused", waiting.review);
        return;
      }
      if (g.receiptAction)
        this.engine.store.ledger.finish(g.receiptAction, v.deposited);
      this.engine.skills.exploration?.settleDelivery(g.id, rule.chest);
      this.cooperation.receipt(g.id, v.deposited, v.time);
      rule.used = v.used;
      if (rule.used >= this.limit(rule) || v.stockAfter >= rule.target)
        this.finishRound(
          rule,
          v.stockAfter >= rule.target ? "已达标" : "额度用尽",
          v.stockAfter,
          v.time,
        );
      this.save();
      g.restock.receipt = { deposited: v.deposited, time: v.time };
      g.restock.allocated = 0;
      this.state(g, "succeeded", "已核实入箱 " + v.deposited + " 根");
      return;
    }
    const { status, stock } = z
      .object({ status: z.string(), stock: z.int().nonnegative().optional() })
      .parse(raw);
    if (
      status === "revoked" ||
      (!recovery &&
        ["full", "short", "unavailable", "satisfied", "exhausted"].includes(
          status,
        ))
    ) {
      if (g.receiptAction) this.engine.store.ledger.finish(g.receiptAction, 0);
      this.cooperation.noEffect(g.id);
      delete g.restock.attempt;
      delete g.restock.attemptLimit;
      if (status === "full") this.state(g, "paused", waiting.full);
      else if (status === "short" || status === "unavailable")
        this.state(
          g,
          "paused",
          status === "short" ? waiting.materials : waiting.position,
        );
      else if (status === "revoked") {
        g.restock.allocated = 0;
        this.cooperation.finish(rule.id, "授权已撤回", null);
        this.state(g, "cancelled", "授权已撤回，备货留在背包");
      } else {
        g.restock.allocated = 0;
        this.finishRound(
          rule,
          status === "satisfied" ? "已达标" : "额度用尽",
          stock ?? null,
        );
        this.state(
          g,
          "succeeded",
          status === "satisfied" ? "库存已达到目标" : "授权额度用尽",
        );
      }
    } else this.state(g, "paused", waiting.review);
  }
}
