import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { foodStock } from "../cognition/patrol.ts";
import { assess } from "../cognition/survival.ts";
import {
  distance,
  edibleCount,
  inside,
  position,
  same,
  type World,
} from "../contracts.ts";
import { torchOrder } from "./camp.ts";
import { bridge } from "./orders.ts";
import type { Scheduler } from "./scheduler.ts";
import type { Presence } from "./session.ts";

const amount = z.int().min(0).max(4);
const terms = z
  .strictObject({
    id: z.uuid(),
    owner: z.uuid(),
    session: z.uuid(),
    workerSession: z.uuid(),
    world: z.string().min(1),
    dimension: z.string().min(1),
    donorAt: position,
    workerAt: position,
    item: z.enum(["bread", "torch", "wooden_hoe", "carrot"]),
    garden: z.uuid().optional(),
    count: amount.min(1),
    slot: z.int().min(0).max(8),
    held: z.int().min(1).max(64),
    before: amount,
    carried: z.int().min(0).max(2304),
  })
  .refine(
    (t) =>
      t.count <= t.held &&
      !!t.garden === (t.item === "carrot" || t.item === "wooden_hoe") &&
      (t.item === "bread"
        ? t.before <= t.carried && t.carried + t.count <= 4
        : t.count === 1 &&
          (t.item === "carrot" ? t.before <= 1 : t.before === 0) &&
          (t.item !== "wooden_hoe" || t.held === 1)),
  );
const stamp = z.int().positive();
export const handoffRequest = z.strictObject({
  phase: z.enum(["offer", "confirm"]),
  issuedAt: stamp,
  terms,
});
export type HandoffRequest = z.infer<typeof handoffRequest>;
type Claim = Omit<HandoffRequest, "phase"> & { cabin?: string };
const wire = ({ issuedAt, terms }: Claim) => ({ issuedAt, terms });
const receipt = z.strictObject({
  status: z.literal("received"),
  proof: z.uuid(),
  agent: z.string().min(1),
  time: stamp,
  terms,
  issuedAt: stamp,
  heldAfter: z.int().nonnegative(),
  after: amount,
  carriedAfter: z.int().nonnegative(),
});
type Entry = {
  id: string;
  owner: string;
  item: Claim["terms"]["item"];
  count: number;
  time: number;
  heldAfter: number;
  after: number;
  recovered: boolean;
};
type State = { pending?: Claim; latest: Entry[] };
const review = {
  status: "review",
  message: "上次递交的凭证待核，暂不再次收取。",
};
const changed = {
  status: "changed",
  message: "现场、授权或需求已变化，这次没有收取物资。",
};
export const busy = {
  status: "busy",
  message: "我还在忙，请等我停稳后再发起递交。",
};
export const describe = (entry: Pick<Entry, "item" | "count">) =>
  ({
    bread: entry.count + " 个普通面包",
    torch: "1 支普通火把",
    wooden_hoe: "1 把菜圃专用木锄",
    carrot: "1 根种用胡萝卜",
  })[entry.item];

export function receivedProof(
  claim: Claim,
  data: unknown,
  username: string,
  now = Date.now(),
) {
  const parsed = receipt.safeParse(data);
  if (!parsed.success) return;
  const r = parsed.data,
    t = claim.terms;
  if (
    !isDeepStrictEqual(r.terms, t) ||
    r.agent !== username ||
    r.issuedAt !== claim.issuedAt ||
    r.time < claim.issuedAt ||
    r.time > now + 1000 ||
    r.heldAfter !== t.held - t.count ||
    r.after !== t.before + t.count ||
    r.carriedAfter !== t.carried + (t.item === "bread" ? t.count : 0)
  )
    return;
  return r;
}

// No inbound player grant is persisted. Only the exact terms of a transfer
// already confirmed on the game thread can enter the pending receipt slot.
export class Handoffs {
  private h: Scheduler;
  private key: string;
  private state: State;
  private generation = 0;
  private proposals = new Map<string, Claim>();
  private recovering?: Promise<void>;
  private dispatching = false;
  private retry = 0;
  private abort = new AbortController();

  constructor(h: Scheduler) {
    this.h = h;
    this.key = JSON.stringify([
      "camp.handoffs",
      h.cfg.world,
      h.cfg.MC_USERNAME,
    ]);
    this.state = h.store.get<State>(this.key, { latest: [] });
  }
  get committing() {
    return this.dispatching;
  }
  get pending() {
    return !!this.state.pending;
  }
  view() {
    const last = this.state.latest[0];
    return {
      enabled: this.h.cfg.CAMP_HANDOFF,
      connected: this.h.session.handoffsEnabled(),
      blocked: this.h.session.handoffsBlocked(),
      pending: this.state.pending?.terms.id,
      last: last && {
        item: last.item,
        count: last.count,
        at: last.time,
        recovered: last.recovered,
      },
    };
  }
  ownerReport(owner: string) {
    const last = this.state.latest.find((e) => e.owner === owner);
    if (this.state.pending?.terms.owner === owner) return review.message;
    if (!last) return "还没有你在这个世界交给我的物资回执。";
    const time = new Date(last.time + 8 * 3600_000)
      .toISOString()
      .slice(0, 19)
      .replace("T", " ");
    return (
      "上次在北京时间 " +
      time +
      "，我收到了你递交的" +
      describe(last) +
      "。交接时你主手剩 " +
      last.heldAfter +
      " 个，我背包里同种物品有 " +
      last.after +
      " 个。"
    );
  }
  private match(
    body: HandoffRequest,
    sample: Presence | undefined,
    w: World,
  ): Claim | undefined {
    const { cfg, patrol, session, skills, survival, store } = this.h;
    const t = body.terms;
    const p = sample?.players.find(
      (e) => e.uuid === t.owner && e.session === t.session,
    );
    const age = Date.now() - body.issuedAt;
    if (
      !cfg.CAMP_HANDOFF ||
      !sample?.campHandoff ||
      sample.handoffBlocked ||
      sample.garden?.blocked ||
      this.h.garden.held ||
      this.state.latest.some((entry) => entry.id === t.id) ||
      this.abort.signal.aborted ||
      this.h.stopped ||
      !session.allowed() ||
      !skills.mayDispatch() ||
      (cfg.patrol && patrol.mode() !== "active") ||
      store.ledger.pending().length ||
      age < 0 ||
      age > 4000 ||
      !sample.worker ||
      !p ||
      !sample.workerAt ||
      sample.workerSession !== t.workerSession ||
      sample.world !== t.world ||
      cfg.world !== t.world ||
      w.world !== t.world ||
      !w.online ||
      sample.workerDimension !== t.dimension ||
      p.dimension !== t.dimension ||
      w.dimension !== t.dimension ||
      !same(t.donorAt, p.at) ||
      distance(t.donorAt, t.workerAt) > 4 ||
      !same(t.workerAt, sample.workerAt) ||
      !same(w.at, sample.workerAt) ||
      !inside(t.donorAt, cfg.zone, t.dimension) ||
      !inside(t.workerAt, cfg.zone, t.dimension) ||
      w.danger ||
      w.health <= 0 ||
      assess(w, 4).threat ||
      foodStock(w) !== t.carried
    )
      return;
    const care = survival.view(w);
    if (!care.online || care.episode || care.rations.pending) return;
    const claim = wire(body);
    if (t.item === "bread")
      return t.before === edibleCount(w, "bread") &&
        t.carried + t.count <= care.target
        ? claim
        : undefined;
    if (t.item === "carrot" || t.item === "wooden_hoe")
      return p.admin &&
        t.garden &&
        this.h.garden.material(sample, w, t.item, t.garden, t.before)
        ? claim
        : undefined;
    const cabin = torchOrder(this.h, w);
    return cabin ? { ...claim, cabin } : undefined;
  }
  invalidate() {
    this.generation++;
    this.proposals.clear();
  }
  async handle(body: HandoffRequest) {
    if (!this.h.cfg.CAMP_HANDOFF)
      return { status: "disabled", message: "这里没有启用当面递交。" };
    if (this.pending) return review;
    const generation = this.generation;
    const signal = AbortSignal.any([
      this.abort.signal,
      AbortSignal.timeout(9000),
    ]);
    const sample = await this.h.session.confirm(signal).catch(() => undefined);
    if (this.pending) return review;
    if (generation !== this.generation || signal.aborted) return changed;
    const now = Date.now();
    for (const [id, p] of this.proposals)
      if (p.issuedAt > now || now - p.issuedAt >= 30000)
        this.proposals.delete(id);
    const owner = body.terms.owner;
    const proposal = this.proposals.get(owner);
    this.proposals.delete(owner);
    const request = this.match(body, sample, this.h.adapter.snapshot());
    if (!request) return changed;
    if (body.phase === "offer") {
      if (this.proposals.size >= 128) return busy;
      this.proposals.set(owner, structuredClone(request));
      return { status: "offer" };
    }
    if (
      !proposal ||
      proposal.issuedAt > request.issuedAt ||
      proposal.cabin !== request.cabin ||
      !isDeepStrictEqual(proposal.terms, request.terms)
    )
      return changed;
    this.save({ ...this.state, pending: request });
    this.dispatching = true;
    try {
      const raw = await bridge(
        this.h.cfg,
        "handoff/receive",
        wire(request),
        signal,
      );
      if (isDeepStrictEqual(raw, { status: "changed" })) {
        // Only the server's explicit refusal before journal creation is final.
        this.save({ latest: this.state.latest });
        return changed;
      }
      const entry = this.finish(request, raw, false);
      if (entry)
        return {
          status: "received",
          message:
            "收到了你递交的" +
            describe(entry) +
            "。交接时你主手剩 " +
            entry.heldAfter +
            " 个，我背包里同种物品有 " +
            entry.after +
            " 个。谢谢！",
        };
    } catch {
      /* A timeout is never evidence of a refusal. */
    } finally {
      this.dispatching = false;
    }
    this.retry = Date.now() + 2000;
    return review;
  }
  private save(state: State, entry?: Entry) {
    // Reserve before forwarding the confirmed debit. Only an explicit
    // pre-write refusal releases the hold. A missing reply keeps it intact.
    const claim = state.pending ?? this.state.pending;
    const goal = claim?.cabin ? this.h.goals.get(claim.cabin) : undefined;
    const held = state.pending?.terms.id;
    const update =
      goal?.shelter &&
      !entry &&
      (held || goal.shelter.torchHandoff === claim?.terms.id)
        ? { ...goal, shelter: { ...goal.shelter, torchHandoff: held } }
        : undefined;
    this.h.store.ledger.atomic(() => {
      if (update) this.h.store.save(update);
      this.h.store.set(this.key, state);
      if (entry)
        this.h.store.log("camp.received", {
          item: entry.item,
          count: entry.count,
          recovered: entry.recovered,
        });
    });
    if (update && goal?.shelter) {
      goal.shelter.torchHandoff = held;
      goal.updated = update.updated;
    }
    this.state = state;
  }
  private finish(request: Claim, raw: unknown, recovered: boolean) {
    const r = receivedProof(request, raw, this.h.cfg.MC_USERNAME);
    if (!r || this.state.pending !== request) return;
    const { id, owner, item, count } = r.terms;
    const entry = {
      id,
      owner,
      item,
      count,
      recovered,
      time: r.time,
      heldAfter: r.heldAfter,
      after: r.after,
    };
    this.save(
      {
        latest: [
          entry,
          ...this.state.latest.filter((e) => e.owner !== owner),
        ].slice(0, 256),
      },
      entry,
    );
    return entry;
  }
  // Recovery needs no player, model, new transfer, or current action allowance.
  tick() {
    const claim = this.state.pending;
    if (
      !claim ||
      this.dispatching ||
      this.recovering ||
      this.abort.signal.aborted ||
      !this.h.cfg.ORDER_BRIDGE_TOKEN ||
      Date.now() < this.retry
    )
      return;
    this.retry = Date.now() + 30000;
    this.recovering = bridge(
      this.h.cfg,
      "handoff/receipt",
      wire(claim),
      this.abort.signal,
    )
      .then((raw) => {
        this.finish(claim, raw, true);
      })
      .catch(() => {})
      .finally(() => {
        this.recovering = undefined;
      });
  }
  async close() {
    this.invalidate();
    this.abort.abort();
    await this.recovering;
  }
}
