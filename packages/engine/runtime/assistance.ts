import { randomUUID } from "node:crypto";
import {
  distance,
  foods,
  edibleCount,
  inside,
  terminal,
  type Goal,
  type Invitation,
  type Pos,
  type Status,
} from "../contracts.ts";
import { policyVersion, reserved } from "../cognition/patrol.ts";
import { bridge } from "./orders.ts";
import type { Scheduler } from "./scheduler.ts";

type Transition = (g: Goal, state: Status, why: string) => void;
const understandingGrace = 15000;
type AidKind = Invitation["kind"];
type AidOperation = "accept" | "decline" | "stop";
export type AidCandidate = { id: string; kind: AidKind; active: boolean };
type AidReply = {
  owner: string;
  session: string;
  requestId: string;
  issuedAt?: number;
  text: string;
  aidOffers?: AidCandidate[];
};
export class Assistance {
  private host: Scheduler;
  private invite: (offer: Invitation) => Goal;
  private previous = new Map<string, Pos>();
  private motion = new Map<string, { from: Pos; at: Pos; time: number }>();
  private pending?: Promise<void>;
  private controller = new AbortController();
  private offers: Invitation[];
  private cooldown = new Map<string, number>();
  constructor(host: Scheduler, invite: (offer: Invitation) => Goal) {
    this.host = host;
    this.invite = invite;
    this.offers = host.store.get("aid.offers", []);
  }
  view() {
    return this.offers.filter((o) => o.expires > Date.now());
  }
  private live(o: Invitation) {
    return this.host.session
      .players()
      .find(
        (p) =>
          p.uuid === o.owner &&
          p.session === o.session &&
          p.dimension === o.dimension,
      );
  }
  private enabled(o: Invitation, deadline = o.expires) {
    const p = this.host.cfg.patrol;
    return (
      !!p &&
      this.host.session.allowed() &&
      !this.host.stopped &&
      this.host.patrol.mode() === "active" &&
      policyVersion(p) === o.policy &&
      p.assistance?.[o.kind] &&
      (o.kind !== "gift" || this.host.store.ledger.remaining("gifts") > 0) &&
      !!this.live(o) &&
      deadline >= Date.now()
    );
  }
  private stock() {
    const { adapter, goals } = this.host,
      w = adapter.snapshot();
    const counts = foods.map(
      (k) =>
        [
          k,
          Math.max(0, edibleCount(w, k) - reserved(k, [...goals.values()])),
        ] as const,
    );
    return {
      total: counts.reduce((n, [, v]) => n + v, 0),
      item: counts.find(([, v]) => v > 0)?.[0],
    };
  }
  tick() {
    for (const g of this.host.goals.values())
      if (
        g.assistance &&
        !g.assistance.attempted &&
        (!g.receiptAction || g.assistance.kind === "follow") &&
        !terminal(g.state) &&
        !this.enabled(g.assistance)
      )
        this.host.control(g.id, "cancel", "协助授权或玩家会话已失效");
    if (!this.pending)
      this.pending = this.scan()
        .catch((e) => {
          if (!this.controller.signal.aborted)
            this.host.store.log("aid.observation", { reason: String(e) });
        })
        .finally(() => {
          this.pending = undefined;
        });
  }
  async close() {
    this.controller.abort();
    await this.pending;
  }
  private async scan() {
    const { cfg, adapter, session, store } = this.host,
      p = cfg.patrol,
      now = Date.now();
    const prior = this.offers.length;
    this.offers = this.offers.filter(
      (o) =>
        now <= o.expires + understandingGrace &&
        (!session.allowed() || this.enabled(o, o.expires + understandingGrace)),
    );
    if (prior !== this.offers.length) store.set("aid.offers", this.offers);
    for (const [key, expiry] of this.cooldown)
      if (expiry <= now) this.cooldown.delete(key);
    const players = session.players();
    for (const sid of this.previous.keys())
      if (!players.some((p) => p.session === sid)) {
        this.previous.delete(sid);
        this.motion.delete(sid);
      }
    if (
      !p?.assistance ||
      !session.allowed() ||
      this.host.stopped ||
      this.host.patrol.mode() !== "active"
    )
      return;
    const w = adapter.snapshot();
    if (!w.online || w.world !== p.world || w.dimension !== p.zone.dimension)
      return;
    if (cfg.SELF_CARE) {
      const self = this.host.survival.view(w);
      if (self.limited || self.episode || w.danger || w.food <= 16) return;
    }
    for (const player of players) {
      const at = player.at,
        prev = this.previous.get(player.session);
      if (prev && distance(prev, at) > 0)
        this.motion.set(player.session, { from: prev, at, time: now });
      this.previous.set(player.session, at);
      if (player.dimension !== w.dimension || distance(w.at, at) > 24) continue;
      const urgent = w.hazards.some((h) => distance(h, at) <= 7);
      const leaving = prev && inside(prev, p.zone) && !inside(at, p.zone);
      const stock = this.stock();
      const kinds: AidKind[] = [];
      if (
        p.assistance.gift &&
        player.hungry &&
        this.host.store.ledger.remaining("gifts") > 0 &&
        stock.total >
          Math.max(p.assistance.reserve, cfg.SELF_CARE ? p.foodReserve : 0) &&
        distance(w.at, at) <= 4
      )
        kinds.push("gift");
      if (p.assistance.follow && (urgent || leaving)) kinds.push("follow");
      for (const kind of kinds) {
        const key = player.session + "/" + kind;
        if (
          this.cooldown.has(key) ||
          this.offers.some(
            (o) => o.session === player.session && o.kind === kind,
          )
        )
          continue;
        const o: Invitation = {
          id: randomUUID(),
          owner: player.uuid,
          session: player.session,
          player: player.name,
          world: w.world,
          dimension: w.dimension,
          policy: policyVersion(p),
          kind,
          urgent,
          expires: now + 60000,
          reason:
            kind === "gift"
              ? "你可能需要补充口粮"
              : urgent
                ? "你附近有危险"
                : "你正在离开营地",
        };
        this.cooldown.set(key, now + 120000);
        const reply = (await bridge(
          cfg,
          "aid/offer",
          o,
          this.controller.signal,
        )) as { status: string };
        if (reply.status === "sent") {
          this.offers.push(o);
          store.set("aid.offers", this.offers);
        }
        store.log("aid.offer", {
          id: o.id,
          kind,
          reason: o.reason,
          status: reply.status,
        });
      }
    }
  }
  reply(owner: string, session: string, text: string) {
    const match = /^(接受|拒绝|停止)\s+([a-f0-9-]{36})$/iu.exec(text);
    if (!match) return;
    const id = match[2].toLowerCase();
    const active = this.host.goals.get(id),
      o = this.offers.find((o) => o.id === id) ?? active?.assistance;
    if (!o || o.owner !== owner || o.session !== session || !this.enabled(o))
      return "邀请已失效";
    if (match[1] !== "接受") {
      this.offers = this.offers.filter((other) => other.id !== o.id);
      this.host.store.set("aid.offers", this.offers);
      if (active && !terminal(active.state) && !active.assistance?.attempted)
        this.host.control(active.id, "cancel", "玩家本人已结束本次协助");
      return "已结束本次协助";
    }
    if (!active && o.kind === "follow" && !o.urgent && this.host.guide.busy())
      return "我正在带路，这一趟结束后才能随行。";
    if (!active) this.invite(o);
    this.offers = this.offers.filter((other) => other.id !== o.id);
    this.host.store.set("aid.offers", this.offers);
    return "已记下你的同意";
  }
  async respond(
    input: AidReply,
    operation: AidOperation,
    target: AidKind | "unspecified",
  ) {
    const spoken = input.aidOffers ?? [];
    // A generic affirmation cannot select between two offers even if the
    // model guessed one. The player's clarified response has a new message ID.
    const generic =
      /^(好[啊呀的吧嘛]?|嗯[嗯好]?|可以[呀啊]?|行[啊呀吧]?|同意|接受|没问题|ok|yes)[！。.!\s]*$/iu.test(
        input.text.trim(),
      );
    const candidates = spoken.filter(
      (c) => operation !== "accept" || !c.active,
    );
    const matches =
      target === "unspecified" || (operation === "accept" && generic)
        ? candidates
        : candidates.filter((c) => c.kind === target);
    if (matches.length > 1) return "你说的是递一份口粮，还是短程随行？";
    const match = matches[0];
    if (!match || !input.issuedAt) return "当时没有这项有效邀请。";
    const active = this.host.goals.get(match.id);
    const o = this.offers.find((v) => v.id === match.id) ?? active?.assistance;
    if (
      !o ||
      o.kind !== match.kind ||
      o.owner !== input.owner ||
      o.session !== input.session
    )
      return "邀请已失效";
    if (
      operation === "accept" &&
      active?.assistance?.acceptedMessage === input.requestId
    )
      return "已记下你的同意";
    const deadline = active ? o.expires : o.expires + understandingGrace;
    if (input.issuedAt > o.expires || !this.enabled(o, deadline))
      return "邀请已失效";
    if (
      operation === "accept" &&
      o.kind === "follow" &&
      !o.urgent &&
      this.host.guide.busy()
    )
      return "我正在带路，这一趟结束后才能随行。";
    const req = {
      id: o.id,
      kind: o.kind,
      owner: o.owner,
      session: o.session,
      world: o.world,
      dimension: o.dimension,
      requestId: input.requestId,
      issuedAt: input.issuedAt,
      operation,
    };
    const r = (await bridge(
      this.host.cfg,
      "aid/respond",
      req,
      this.controller.signal,
    )) as { status: string };
    if (r.status === "superseded") return "已收到后续回复，先前的回复未执行。";
    if (operation === "accept") {
      if (r.status !== "accepted" || !this.enabled(o, deadline))
        return "邀请已失效";
      if (o.kind === "follow" && !o.urgent && this.host.guide.busy()) {
        this.offers = this.offers.filter((v) => v.id !== o.id);
        this.host.store.set("aid.offers", this.offers);
        return "我已经开始带路，本次随行没有出发。";
      }
      if (!this.host.goals.has(o.id))
        this.invite({
          ...o,
          expires: deadline,
          acceptedMessage: input.requestId,
        });
    } else {
      if (r.status !== "ended") return "邀请已失效";
      if (active && !terminal(active.state) && !active.assistance?.attempted)
        this.host.control(active.id, "cancel", "玩家本人已结束本次协助");
    }
    this.offers = this.offers.filter((v) => v.id !== o.id);
    this.host.store.set("aid.offers", this.offers);
    return operation === "accept" ? "已记下你的同意" : "已结束本次协助";
  }
  nearRoute(at: Pos) {
    const players = this.host.session.players();
    if (!players.length) return { approaching: false, hazard: false };
    const w = this.host.adapter.snapshot();
    const nearby = players.filter(
      (p) => p.dimension === w.dimension && distance(p.at, at) <= 12,
    );
    return {
      approaching: nearby.some((p) => {
        const m = this.motion.get(p.session);
        return (
          m &&
          Date.now() - m.time < 10000 &&
          distance(m.from, at) > distance(m.at, at)
        );
      }),
      hazard: nearby.some((p) => w.hazards.some((h) => distance(h, p.at) <= 7)),
    };
  }
  awaitingReceipt() {
    return [...this.host.goals.values()].some(
      (g) =>
        !terminal(g.state) &&
        ((g.order?.attempted && !g.order.receipt) ||
          g.restock?.attempt !== undefined),
    );
  }
  urgentWaiting() {
    return (
      !this.awaitingReceipt() &&
      [...this.host.goals.values()].some(
        (g) => g.state === "queued" && !g.emergencyHold && this.urgent(g),
      )
    );
  }
  urgent(g: Goal) {
    const o = g.assistance,
      p = o && this.live(o);
    return (
      !!o &&
      this.enabled(o) &&
      !!p &&
      o.urgent &&
      this.host.adapter.snapshot().hazards.some((h) => distance(h, p.at) <= 7)
    );
  }
  async execute(g: Goal, signal: AbortSignal, state: Transition) {
    const o = g.assistance!,
      { cfg, adapter, store, skills } = this.host;
    state(g, "running", "核验本次协助");
    try {
      if (
        !o.attempted &&
        (!this.enabled(o) ||
          distance(adapter.snapshot().at, this.live(o)!.at) > 24)
      )
        throw Error("邀请已失效");
      if (o.kind === "follow") {
        const previous = g.receiptAction;
        if (previous) {
          const target = this.live(o);
          if (!target || distance(adapter.snapshot().at, target.at) > 4)
            throw Error("待核对 · 原随行会话和实际位置");
          store.ledger.finish(previous);
          state(g, "succeeded", "已核对原随行会话与双方实际位置");
          return;
        }
        if (o.acceptedMessage || adapter.mode === "minecraft") {
          const permit = (await bridge(
            cfg,
            "aid/active",
            {
              id: o.id,
              owner: o.owner,
              session: o.session,
              world: o.world,
              dimension: o.dimension,
            },
            signal,
          )) as { status: string };
          if (permit.status !== "accepted" || !this.enabled(o))
            throw Error("随行邀请已失效");
        }
        g.receiptAction = store.ledger.begin(
          g.id,
          "aid.follow",
          {
            session: o.session,
            owner: o.owner,
            from: adapter.snapshot().at,
            expires: o.expires,
          },
          {},
          (id) => store.save({ ...g, receiptAction: id }),
        );
        await skills.run(
          {
            id: "followPlayer",
            args: {
              player: o.player,
              seconds: Math.min(
                15,
                Math.max(1, Math.floor((o.expires - Date.now()) / 1000)),
              ),
            },
          },
          signal,
          true,
          g.id,
        );
        store.ledger.finish(g.receiptAction!);
      } else {
        const reserve = Math.max(
          cfg.patrol?.assistance?.reserve ?? 4,
          cfg.SELF_CARE ? (cfg.patrol?.foodReserve ?? 4) : 0,
        );
        let path = "aid/receipt";
        if (!o.attempted) {
          if (cfg.SELF_CARE) await skills.confirmTransfer(g.id, signal);
          else await this.host.session.confirm(signal);
          if (!this.enabled(o)) throw Error("邀请已失效");
          const stock = this.stock();
          if (
            !stock.item ||
            stock.total <= reserve ||
            distance(adapter.snapshot().at, this.live(o)!.at) > 4
          )
            throw Error("缺少富余口粮或玩家已走远");
          const prepared = { ...o, item: stock.item, attempted: true };
          g.receiptAction = store.ledger.begin(
            g.id,
            "aid.gift",
            { owner: o.owner, session: o.session, item: prepared.item },
            { gifts: 1 },
            (id) =>
              store.save({ ...g, receiptAction: id, assistance: prepared }),
          );
          Object.assign(o, prepared);
          path = "aid/give";
        }
        const request = {
          id: o.id,
          session: o.session,
          owner: o.owner,
          item: o.item,
          world: o.world,
          dimension: o.dimension,
          reserve,
        };
        const call = (endpoint: string) =>
          bridge(cfg, endpoint, request, signal) as Promise<
            Record<string, unknown>
          >;
        const receipt = await call(path).catch(() => {
          signal.throwIfAborted();
          return call("aid/receipt");
        });
        if (path === "aid/give" && receipt.status === "unavailable") {
          store.ledger.atomic(() => {
            if (g.receiptAction) store.ledger.finish(g.receiptAction, 0);
            store.save({
              ...g,
              receiptAction: undefined,
              assistance: { ...o, attempted: false },
            });
          });
          o.attempted = false;
          delete g.receiptAction;
          throw Error("双方位置、余粮或接收空间已变化");
        }
        if (
          receipt.status !== "delivered" ||
          receipt.received !== 1 ||
          receipt.debited !== 1 ||
          !["id", "owner", "session", "item", "world", "dimension"].every(
            (k) => receipt[k] === request[k as keyof typeof request],
          )
        )
          throw Error("待核对 · 赠粮凭证");
        store.ledger.atomic(() => {
          if (g.receiptAction) store.ledger.finish(g.receiptAction, 1);
          store.save({ ...g, assistance: { ...o, received: 1 } });
        });
        o.received = 1;
      }
      signal.throwIfAborted();
      state(
        g,
        "succeeded",
        o.kind === "gift" ? "已核对双方各一份口粮" : "短程随行结束",
      );
    } catch (e) {
      if (g.state === "running")
        state(
          g,
          o.attempted || g.receiptAction ? "paused" : "cancelled",
          String(e),
        );
    }
  }
}
