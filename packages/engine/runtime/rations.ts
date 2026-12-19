import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import type { Config } from "../config.ts";
import { edibleCount, type World } from "../contracts.ts";
import { foodStock } from "../cognition/patrol.ts";
import { beijingDay } from "../memory/action-ledger.ts";
import type { Store } from "../memory/store.ts";
import { bridge } from "./orders.ts";

const amount = z.int().nonnegative();
const counts = z.object({
  stock: amount.max(1728),
  bread: amount.max(2304),
  carried: amount.max(2304),
  used: amount.max(4096),
  today: amount.max(64),
  day: z.iso.date(),
  count: amount.max(4),
});
const offer = counts.extend({ status: z.literal("observed") });
const observation = offer.extend({
  space: z
    .object({ chest: amount.max(1728), bag: amount.max(2304) })
    .optional(),
});
const receipt = counts.extend({
  status: z.literal("claimed"),
  id: z.uuid(),
  proof: z.uuid(),
  time: z.int().positive(),
  stockAfter: amount,
  breadAfter: amount,
});
type Quote = z.infer<typeof offer>;
type Limits = NonNullable<Config["rations"]>;
type Claim = {
  id: string;
  quote: Quote;
  policy: Limits;
  chest: NonNullable<Config["chest"]>;
};
type RecordState = {
  pending?: Claim;
  last?: {
    id: string;
    count: number;
    at: number;
    stockAfter: number;
    breadAfter: number;
    recovered: boolean;
  };
  balance?: {
    day: string;
    today: number;
    used: number;
    stock: number;
    observedAt: number;
  };
};
const review = "领粮凭证待核，暂停再次领取";

export function matchesReceipt(p: Claim, reply: unknown) {
  const decoded = receipt.safeParse(reply);
  if (!decoded.success) return;
  const r = decoded.data,
    q = p.quote;
  if (
    r.id !== p.id ||
    q.today > q.used ||
    r.count < 1 ||
    r.count !== q.count ||
    r.day !== q.day ||
    r.stock !== q.stock ||
    r.bread !== q.bread ||
    r.carried !== q.carried ||
    r.stockAfter !== q.stock - r.count ||
    r.breadAfter !== q.bread + r.count ||
    r.today !== q.today + r.count ||
    r.used !== q.used + r.count ||
    r.today > p.policy.daily ||
    r.used > p.policy.total ||
    r.stockAfter < p.policy.floor ||
    q.carried + r.count > 4 ||
    q.bread > q.carried
  )
    return;
  return r;
}

// An outstanding claim has exactly one next operation: read its receipt.
// Never derive a replacement ID from a timeout or a client inventory delta.
export class Rations {
  private cfg: Config;
  private store: Store;
  private key: string;
  private state: RecordState;
  private quote?: Quote;
  private space?: { chest: number; bag: number; carried: number };
  private retry = 0;
  reason = "";
  constructor(cfg: Config, store: Store) {
    this.cfg = cfg;
    this.store = store;
    this.key = JSON.stringify(["survival.rations", cfg.world, cfg.MC_USERNAME]);
    this.state = store.get(this.key, {});
    if (this.state.pending) this.reason = review;
  }
  private save(next: RecordState) {
    this.store.set(this.key, next);
    this.state = next;
  }
  get pending() {
    return !!this.state.pending;
  }
  get ready() {
    return !!this.quote && !this.pending;
  }
  view() {
    return {
      enabled: !!this.cfg.rations,
      policy: this.cfg.rations,
      pending: this.state.pending?.id,
      last: this.state.last,
      balance: this.state.balance,
      space: this.space,
      reason: this.reason,
      nextCheck: this.retry,
    };
  }
  defer(why: string, ms = 30000) {
    this.quote = undefined;
    this.reason = why;
    this.retry = Date.now() + ms;
  }
  reset() {
    this.quote = undefined;
    this.space = undefined;
    this.retry = 0;
    this.reason = this.pending ? review : "";
  }
  async check(w: World, signal: AbortSignal) {
    const { rations: policy, chest } = this.cfg;
    if (!policy || !chest || Date.now() < this.retry) return;
    if (this.quote && this.state.balance) {
      const age = Date.now() - this.state.balance.observedAt;
      if (
        age >= 0 &&
        age < 5000 &&
        this.quote.day === beijingDay(Date.now()) &&
        this.quote.carried === foodStock(w) &&
        this.quote.bread === edibleCount(w, "bread")
      )
        return;
      this.quote = undefined;
    }
    if (this.pending) {
      await this.recover(signal);
      return;
    }
    this.space = undefined;
    const previous = this.state,
      observedAt = Date.now();
    const raw = await bridge(
      this.cfg,
      "rations/status",
      { ...chest, policy, includeSpace: true },
      signal,
    );
    signal.throwIfAborted();
    if (this.state !== previous) return;
    const decoded = observation.safeParse(raw);
    if (!decoded.success) return this.defer("共用箱或领粮授权尚未核实");
    const { space, ...q } = decoded.data;
    if (
      q.day !== beijingDay(Date.now()) ||
      Date.now() < observedAt ||
      Date.now() - observedAt >= 5000 ||
      q.today > q.used ||
      (previous.balance &&
        (q.used < previous.balance.used ||
          q.day < previous.balance.day ||
          (q.day === previous.balance.day &&
            q.today < previous.balance.today))) ||
      q.bread !== edibleCount(w, "bread") ||
      q.carried !== foodStock(w) ||
      q.bread > q.carried ||
      (space &&
        (q.stock + space.chest > 1728 ||
          q.bread + space.bag > 2304 ||
          q.count > space.bag)) ||
      q.count >
        Math.max(
          0,
          Math.min(
            4 - q.carried,
            q.stock - policy.floor,
            policy.daily - q.today,
            policy.total - q.used,
          ),
        )
    )
      return this.defer("等待核实背包和共用箱", 5000);
    this.save({
      ...previous,
      balance: {
        day: q.day,
        today: q.today,
        used: q.used,
        stock: q.stock,
        observedAt,
      },
    });
    if (space) this.space = { ...space, carried: q.carried };
    if (q.count === 0) {
      if (q.used >= policy.total)
        return this.defer("领粮总额度已用完，需要管理员补充额度");
      if (q.today >= policy.daily) return this.defer("今天的领粮额度已用完");
      if (space?.bag === 0) return this.defer("背包没有可用空间");
      if (policy.floor === 1728)
        return this.defer("箱底已达单箱容量，无法领粮");
      if (space && q.stock + space.chest <= policy.floor)
        return this.defer("共用箱空间不足，放满也没有超过箱底的余粮");
      if (q.stock <= policy.floor)
        return this.defer(
          "共用箱需要补充普通面包，至少留 " + policy.floor + " 个",
        );
      return this.defer("背包没有可用空间");
    }
    this.reason = "";
    this.quote = q;
  }
  async take(live: () => World, signal: AbortSignal) {
    const { rations: policy, chest } = this.cfg;
    const quote = this.quote;
    if (!policy || !chest || this.pending || !quote) return;
    signal.throwIfAborted();
    const observedAt = this.state.balance?.observedAt,
      now = Date.now();
    if (
      observedAt === undefined ||
      now < observedAt ||
      now - observedAt >= 5000 ||
      beijingDay(now) !== quote.day
    )
      return this.defer("领粮观测已过期，重新核实", 1000);
    const w = live();
    if (
      edibleCount(w, "bread") !== quote.bread ||
      foodStock(w) !== quote.carried
    )
      return this.defer("途中背包已变化，重新核实", 1000);
    const claim = { id: randomUUID(), chest, policy, quote };
    this.space = undefined;
    this.save({ ...this.state, pending: claim });
    this.defer(review, 2000);
    const result = await bridge(
      this.cfg,
      "rations/claim",
      {
        ...chest,
        policy,
        quote,
        id: claim.id,
        issuedAt: observedAt,
      },
      signal,
    );
    signal.throwIfAborted();
    const state = z
      .object({ status: z.enum(["changed", "unavailable"]) })
      .safeParse(result);
    if (state.success) {
      // Fabric returns these only before preparing the transfer.
      if (this.state.pending?.id !== claim.id) return;
      this.save({ ...this.state, pending: undefined });
      return this.defer("领取条件已变化，稍后再核实", 5000);
    }
    const r = this.finish(claim, result, false);
    if (!r) return;
    // Client slot updates can trail Fabric's durable acknowledgement.
    for (let i = 0; i < 20; i++) {
      if (edibleCount(live(), "bread") === r.breadAfter) return;
      await delay(100, undefined, { signal });
    }
    this.defer("领粮已入账，等待背包同步", 10000);
  }
  private async recover(signal: AbortSignal) {
    const claim = this.state.pending!;
    this.defer(review);
    const raw = await bridge(
      this.cfg,
      "rations/receipt",
      { ...claim.chest, id: claim.id },
      signal,
    );
    signal.throwIfAborted();
    this.finish(claim, raw, true);
  }
  private finish(claim: Claim, reply: unknown, recovered: boolean) {
    if (this.state.pending?.id !== claim.id) return;
    const r = matchesReceipt(claim, reply);
    if (!r) {
      this.defer(review);
      return;
    }
    const next = {
      last: {
        id: r.id,
        count: r.count,
        at: r.time,
        stockAfter: r.stockAfter,
        breadAfter: r.breadAfter,
        recovered,
      },
      balance: {
        day: r.day,
        today: r.today,
        used: r.used,
        stock: r.stockAfter,
        observedAt: r.time,
      },
    };
    this.store.ledger.atomic(() => {
      this.store.set(this.key, next);
      this.store.log("survival.claim", next.last);
    });
    this.state = next;
    this.defer("", 1000);
    return r;
  }
}
