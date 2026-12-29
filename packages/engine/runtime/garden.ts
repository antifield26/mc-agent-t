import { WheatDuty } from "./wheat.ts";
import { wheatAction } from "../cognition/grain.ts";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { protectedSite } from "../cognition/assets.ts";
import { nearCabin } from "../cognition/shelter.ts";
import {
  gardenProof,
  gardenRoute,
  matchesStock,
  rankPlots,
  type GardenPick,
  type GardenRequest,
  type GardenSample,
  type GardenTerms,
  type Plot,
} from "../cognition/garden.ts";
import { neighbours } from "../cognition/inspection.ts";
import { guideCost } from "../cognition/guide-path.ts";
import { assess, careLimits, exposed } from "../cognition/survival.ts";
import {
  distance,
  inside,
  isAir,
  same,
  terminal,
  type Pos,
  type World,
} from "../contracts.ts";
import { defaultGarden } from "../limits.ts";
import { beijingDay } from "../memory/action-ledger.ts";
import { bridge } from "./orders.ts";
import type { FarmShift } from "./farm-shift.ts";
import type { Scheduler } from "./scheduler.ts";
import type { Presence } from "./session.ts";

type Entry = {
  id: string;
  plot: string;
  action: GardenTerms["action"];
  gross: number;
  net: number;
  time: number;
  recovered: boolean;
  wheat?: number;
};
type State = {
  attempt?: number;
  pending?: GardenTerms;
  ticket?: string;
  history: Entry[];
};
type Budget = { spent: number; since: number };

// Only a display projection. Pre-upgrade receipts lack a final grain count.
// Start at a known zero and abandon inconsistent or truncated histories.
function wheatFromReceipts(history: Entry[]) {
  const seen = new Set<string>();
  let count = 0;
  for (const entry of history) {
    if (seen.has(entry.id)) return;
    seen.add(entry.id);
    if (entry.wheat !== undefined) {
      const total = count + entry.wheat;
      return Number.isInteger(entry.wheat) && entry.wheat >= 0 && total <= 3
        ? total
        : undefined;
    }
    if (entry.action === "bread") return count;
    if (entry.action === "reap" && ++count > 3) return;
  }
  if (
    history.length < 8 * 64 + 2 &&
    history.findLast((e) => wheatAction(e.action))?.action === "seed"
  )
    return count;
}
const reason = {
  unloaded: "地块尚未加载",
  disabled: "服务器关闭了方块掉落",
  protected: "靠近保护区或玩家改动",
  changed: "地块已变化",
  covered: "上方被遮挡",
  dry: "附近没有水源",
  occupied: "有人或物占着菜地",
  danger: "附近有危险",
  clear: "",
};
const active = (p: Plot) => p.stage === "bare" || p.stage === "growing";
export class Garden {
  private readonly h: Scheduler;
  private readonly key: string;
  private readonly wheat: WheatDuty;
  private state: State;
  private abort = new AbortController();
  private writing = false;
  private recovering?: Promise<void>;
  private retry = 0;
  private cooldown = 0;
  constructor(h: Scheduler) {
    this.h = h;
    this.wheat = new WheatDuty(h);
    this.key = JSON.stringify(["camp.garden", h.cfg.world, h.cfg.MC_USERNAME]);
    this.state = h.store.get<State>(this.key, { history: [] });
  }
  get committing() {
    return this.writing;
  }
  get pending() {
    return !!this.state.pending;
  }
  private mismatch(g: Presence["garden"]) {
    return !!(
      this.h.cfg.CAMP_GARDEN &&
      g &&
      !g.blocked &&
      (!isDeepStrictEqual(
        g.limits ?? defaultGarden,
        this.h.cfg.limits.garden,
      ) ||
        (this.h.cfg.CAMP_WHEAT &&
          (!g.wheatTable ||
            !g.limits ||
            !this.h.cfg.pilot?.workstations.some(
              (s) => s.block === "crafting_table" && same(s.at, g.wheatTable!),
            ) ||
            !inside(g.wheatTable, this.h.cfg.patrol?.supplyZone, "overworld"))))
    );
  }
  get held() {
    const g = this.h.session.gardenSample()?.garden;
    return (
      this.pending || !!g?.blocked || !!g?.grainMismatch || this.mismatch(g)
    );
  }
  farmAvailable(sample: Presence) {
    const g = sample.garden;
    return !!(
      g &&
      !g.blocked &&
      !g.grainMismatch &&
      !g.visit &&
      !this.mismatch(g) &&
      sample.campHandoff &&
      sample.handoffBlocked === false &&
      g.day === beijingDay(Date.now()) &&
      !this.pending &&
      !this.h.handoffs.pending &&
      !this.h.store.ledger.pending().length &&
      this.free() &&
      ![...this.h.goals.values()].some(
        (job) =>
          !terminal(job.state) &&
          (job.legacyReview ||
            job.state === "running" ||
            job.state === "queued" ||
            job.shelter?.started ||
            job.assistance?.attempted ||
            job.maintenance?.stage === "attempted" ||
            job.maintenance?.plan?.entries.some((e) => e.state === "pending")),
      )
    );
  }
  private permit(sample: Presence | undefined, w: World, farm?: FarmShift) {
    const { cfg, store, skills, session, patrol, handoffs } = this.h;
    const g = sample?.garden;
    if (
      !cfg.CAMP_GARDEN ||
      !sample?.campHandoff ||
      sample.handoffBlocked ||
      !g ||
      g.blocked ||
      g.grainMismatch ||
      this.mismatch(g) ||
      !sample.worker ||
      !sample.workerSession ||
      !sample.workerAt ||
      !same(w.at, sample.workerAt) ||
      sample.workerDimension !== "overworld" ||
      w.dimension !== "overworld" ||
      !w.online ||
      cfg.world !== sample.world ||
      w.world !== cfg.world ||
      (!farm && !sample.players.length) ||
      cfg.pilot?.version !== sample.pilotVersion ||
      sample.spawn?.protectionRadius === undefined ||
      (farm
        ? !farm.accepts(sample)
        : !session.allowed() || !skills.mayDispatch()) ||
      patrol.mode() !== "active" ||
      this.h.stopped ||
      store.ledger.pending().length ||
      !inside(w.at, cfg.zone, w.dimension) ||
      this.pending ||
      handoffs.pending ||
      !matchesStock(w, g) ||
      g.day !== beijingDay(Date.now()) ||
      this.abort.signal.aborted ||
      w.danger ||
      w.health <= 10 ||
      assess(w, 4).threat
    )
      return;
    const care = this.h.survival.view(w);
    if (care.episode || care.rations.pending) return;
    return g;
  }

  // Check configured claims independently of the server-side spawn and
  // placement journals. A grant only exempts its own crop and farmland.
  private suitable(
    at: Pos,
    stage: "bare" | "growing" | "wild" | "wheat",
    sample: Presence,
    g: GardenSample,
  ) {
    const { cfg, adapter, goals } = this.h;
    const soil = { ...at, y: at.y - 1 },
      pilot = cfg.pilot,
      spawn = sample.spawn;
    if (
      !pilot ||
      !cfg.zone ||
      !spawn ||
      spawn.protectionRadius === undefined ||
      !inside(at, cfg.patrol?.supplyZone, "overworld") ||
      !inside(soil, cfg.patrol?.supplyZone, "overworld") ||
      (spawn.protectionRadius > 0 &&
        Math.max(Math.abs(at.x - spawn.at.x), Math.abs(at.z - spawn.at.z)) <=
          spawn.protectionRadius + 4)
    )
      return false;
    const ground = adapter.blockAt(soil),
      crop = adapter.blockAt(at);
    if (
      stage === "bare"
        ? !isAir(crop) || (ground !== "dirt" && ground !== "grass_block")
        : stage === "wild"
          ? crop !== "short_grass" && crop !== "oak_log"
          : ground !== "farmland" ||
            crop !== (stage === "wheat" ? "wheat" : "carrots")
    )
      return false;
    const close = (p: Pos) =>
      Math.max(Math.abs(at.x - p.x), Math.abs(at.z - p.z)) <= 4;
    if (
      (cfg.chest && close(cfg.chest.at)) ||
      pilot.workstations.some((s) => close(s.at)) ||
      cfg.patrol?.routes.some((r) =>
        r.points.some((p) => p.x === at.x && p.z === at.z),
      )
    )
      return false;
    for (const job of goals.values()) {
      const a = job.shelter?.plan?.site?.anchor;
      if (a && !terminal(job.state) && nearCabin(at, a)) return false;
    }
    const registered = [
      ...(stage === "growing" ? [{ at, crop: undefined }] : []),
      ...g.plots.filter((p) => p.stage === "growing"),
    ];
    return !protectedSite(
      adapter,
      cfg.zone,
      pilot.protected,
      at,
      at,
      (p, name) =>
        registered.some(
          ({ at: q, crop }) =>
            p.x === q.x &&
            p.z === q.z &&
            ((name === (crop ?? "carrots") && p.y === q.y) ||
              (name === "farmland" && p.y === q.y - 1)),
        ),
    );
  }

  async review(input: GardenRequest) {
    if (!this.h.cfg.CAMP_GARDEN) return { status: "disabled" };
    const sample = await this.h.session
      .confirm(AbortSignal.timeout(3000))
      .catch(() => undefined);
    const w = this.h.adapter.snapshot(),
      g = this.permit(sample, w);
    const owner = sample?.players.find(
      (p) => p.uuid === input.owner && p.session === input.session && p.admin,
    );
    const elapsed = Date.now() - input.issuedAt;
    const map = this.h.skills.spatial?.view(w, "supply", -1)?.map;
    const supply = this.h.cfg.patrol?.supplyZone;
    return {
      status:
        g &&
        sample &&
        owner &&
        owner.dimension === w.dimension &&
        input.workerSession === sample.workerSession &&
        input.world === w.world &&
        elapsed >= 0 &&
        elapsed <= 4000 &&
        distance(owner.at, w.at) <= 4 &&
        distance(owner.at, input.at) <= 5 &&
        g.used < this.h.cfg.limits.garden.total &&
        this.suitable(input.at, input.stage, sample, g) &&
        map &&
        supply &&
        gardenRoute(map, w, supply, input.at, careLimits.nearby, [
          input.at,
          ...g.plots.filter(active).map((p) => p.at),
        ])
          ? "allowed"
          : "changed",
    };
  }

  material(
    sample: Presence,
    w: World,
    item: "wooden_hoe" | "carrot",
    id: string,
    before: number,
  ) {
    const g = this.permit(sample, w),
      s = g?.stock;
    if (!g || !s || g.used >= this.h.cfg.limits.garden.total) return false;
    const needed = g.plots.filter((b) => b.stage === "bare");
    const p = needed.find(
      (b) => b.condition === "clear" && distance(w.at, b.at) <= 4,
    );
    return (
      !!p &&
      p.id === id &&
      (item === "carrot"
        ? before === s.seeds && s.seeds < needed.length
        : s.wear === -1 && before === 0) &&
      this.suitable(p.at, "bare", sample, g)
    );
  }

  canopySpot(w: World, sample: Presence, farm: FarmShift, now: number) {
    const { cfg, adapter, skills, store, goals } = this.h;
    const g = this.permit(sample, w, farm);
    const risk = assess(w, 4);
    if (
      !cfg.farmShift?.canopyWait ||
      !this.waitingForGrowth ||
      !this.free() ||
      !g?.stock?.grain ||
      g.stock.grain.wheat >= 3 ||
      g.stock.food >= 4 ||
      !risk.short ||
      risk.needsFood ||
      w.health < 18 ||
      store.get<string[]>("disabled", []).includes("moveTo") ||
      !adapter.hostileSight?.()?.every((e) => e.range > 17) ||
      !isAir(adapter.blockAt({ ...w.at, y: w.at.y + 2 })) ||
      g.plots.length !== 2 ||
      g.plots.some(
        (p) =>
          p.crop !== "wheat" ||
          p.stage !== "growing" ||
          p.condition !== "clear" ||
          p.age < 0 ||
          p.age >= 7,
      )
    )
      return;
    const view = skills.spatial?.view(w, "supply", careLimits.supply);
    if (!view) return;
    const clear = (at: Pos) => {
      const foot = adapter.blockAt(at);
      const floor = adapter.blockAt({ ...at, y: at.y - 1 });
      return (
        inside(at, cfg.patrol?.supplyZone, w.dimension) &&
        (floor === "grass_block" || floor === "dirt" || floor === "stone") &&
        (isAir(foot) || foot === "leaf_litter") &&
        isAir(adapter.blockAt({ ...at, y: at.y + 1 })) &&
        !g.plots.some((p) => same(p.at, at)) &&
        !exposed(at, risk.hazards) &&
        !w.entities.some((e) => distance(at, e.at) <= 2) &&
        ![...goals.values()].some((job) => {
          const anchor = job.shelter?.plan?.site?.anchor;
          return anchor && !terminal(job.state) && nearCabin(at, anchor);
        })
      );
    };
    if (!clear(w.at)) return;
    let best: { at: Pos; cost: number } | undefined;
    for (const at of neighbours(w.at)) {
      if (
        adapter.blockAt({ ...at, y: at.y + 2 }) !== "oak_leaves" ||
        !clear(at) ||
        !view.map.step(w.at, at)
      )
        continue;
      const route = this.wheat.growthRoute(
        { ...w, at },
        g,
        view,
        careLimits.supply - 1,
        (p, kind) => this.suitable(p, kind, sample, g),
        now,
      );
      if (route && (!best || best.cost > route.total))
        best = { at, cost: route.total };
    }
    return best?.at;
  }

  get waitingForGrowth() {
    return this.wheat.waitingForGrowth;
  }
  wheatReason() {
    return this.wheat.reason();
  }

  wanted() {
    const g = this.h.session.gardenSample()?.garden;
    return !!(
      this.h.cfg.CAMP_GARDEN &&
      g &&
      !g.blocked &&
      (g.visit ||
        (g.plots.some((p) => p.stage === "bare") &&
          g.stock?.seeds &&
          g.stock.wear >= 0))
    );
  }

  private free() {
    for (const job of this.h.goals.values()) {
      if (terminal(job.state)) continue;
      if (
        job.actionCheckpoint ||
        job.order?.reserved ||
        job.order?.attempted ||
        (job.restock &&
          (job.restock.allocated > 0 || job.restock.attempt !== undefined)) ||
        job.shelter?.pending ||
        job.maintenance?.kind === "food" ||
        ((job.assistance || job.guide) &&
          ["queued", "running"].includes(job.state))
      )
        return false;
    }
    return true;
  }
  choose(
    w: World,
    b: Budget,
    sample = this.h.session.gardenSample(),
    now = Date.now(),
    allowWheat = true,
    farm?: FarmShift,
  ): GardenPick | undefined {
    this.wheat.waitingForGrowth = false;
    if (
      !sample?.garden ||
      !this.h.cfg.CAMP_GARDEN ||
      now < this.cooldown ||
      now < b.since ||
      now - b.since >= careLimits.supplyMs
    )
      return;
    const { skills, cfg, store } = this.h,
      supply = cfg.patrol?.supplyZone;
    const g = this.permit(sample, w, farm);
    if (
      !g?.stock ||
      !supply ||
      (!g.visit && !g.plots.some(active) && !(cfg.CAMP_WHEAT && allowWheat)) ||
      !this.free()
    )
      return;
    const view = skills.spatial?.view(w, "supply", careLimits.supply);
    if (!view) return;
    const risk = assess(w, 4);
    const room =
      (risk.hungry ? careLimits.nearby : careLimits.supply) - b.spent;
    const disabled = store.get<string[]>("disabled", []);
    const avoid = g.plots.filter(active).map((p) => p.at);
    const route = (at: Pos, meet?: Pos) => {
      const pick = gardenRoute(
        view.map,
        w,
        supply,
        at,
        room,
        [...avoid, at],
        view.preference,
        meet,
      );
      if (pick && (!pick.cost || !disabled.includes("moveTo"))) return pick;
    };
    const v = g.visit;
    if (
      !farm &&
      v &&
      v.expires > now &&
      v.expires - now <= 90000 &&
      v.workerSession === sample.workerSession &&
      this.suitable(v.at, v.stage, sample, g)
    ) {
      const owner = sample.players.find(
        (p) =>
          p.uuid === v.owner &&
          p.session === v.session &&
          p.admin &&
          p.dimension === w.dimension,
      );
      if (owner && distance(owner.at, v.at) <= 5) {
        const pick = route(v.at, owner.at);
        if (pick)
          return {
            ...pick,
            id: v.session,
            at: v.at,
            action: "visit",
            yield: 0,
          };
      }
    }
    const grain = () =>
      allowWheat && risk.short
        ? this.wheat.choose(
            w,
            g,
            view,
            room,
            (at, kind) => this.suitable(at, kind, sample, g),
            now,
            farm?.waitingUnderCover,
          )
        : undefined;
    if (
      farm ||
      disabled.includes("placeBlock") ||
      g.used >= this.h.cfg.limits.garden.total
    )
      return grain();
    const mature: GardenPick[] = [],
      fresh: GardenPick[] = [];
    for (const p of g.plots) {
      if (
        p.crop ||
        (p.stage !== "bare" && p.stage !== "growing") ||
        p.condition !== "clear"
      )
        continue;
      const bare = p.stage === "bare";
      if (
        bare
          ? !g.stock.seeds ||
            g.stock.wear < 0 ||
            g.stock.wear >= 2 ||
            p.age !== -1
          : p.age !== 7 ||
            !risk.short ||
            g.stock.room < 4 ||
            g.today >= this.h.cfg.limits.garden.daily ||
            disabled.includes("collectBlock")
      )
        continue;
      if (!this.suitable(p.at, p.stage, sample, g)) continue;
      const pick = route(p.at);
      if (!pick) continue;
      const previous = this.state.history.find(
        (e) =>
          e.plot === p.id &&
          e.action === "harvest" &&
          now >= e.time &&
          now - e.time < 7 * 86400000,
      );
      (bare ? fresh : mature).push({
        ...pick,
        id: p.id,
        at: p.at,
        action: bare ? "plant" : "harvest",
        yield: previous?.net ?? 0,
      });
    }
    return rankPlots(mature) ?? rankPlots(fresh) ?? grain();
  }

  // The final fence supplies the actual session and terrain for this one
  // step. Re-plan if any grant, the next cell, or the worker changed.
  async dispatch(
    pick: GardenPick,
    origin: Pos,
    b: Budget,
    signal: AbortSignal,
    debit: (cost: number) => void,
    farm?: FarmShift,
  ) {
    const { skills, adapter, cfg, session } = this.h;
    if (farm && !wheatAction(pick.action)) return false;
    const confirm = (w: World, sample?: Presence) => {
      signal.throwIfAborted();
      const choice =
        sample && this.choose(w, b, sample, Date.now(), true, farm);
      if (
        !choice ||
        choice.id !== pick.id ||
        choice.action !== pick.action ||
        !same(w.at, origin) ||
        !same(pick.at, choice.at) ||
        !same(pick.path[1] ?? origin, choice.path[1] ?? origin) ||
        sample?.spawn?.protectionRadius !==
          session.placeWitness()?.spawn?.protectionRadius
      )
        throw Error("菜圃现场、会话或通路已变化");
    };
    try {
      const next = pick.path[1];
      if (next) {
        const step = (w: World, sample?: Presence) => {
          confirm(w, sample);
          debit(guideCost(origin, next));
        };
        if (farm) await skills.farmCare(farm, next, signal, step);
        else await skills.careStep(next, signal, step);
        return true;
      }
      if (pick.action === "visit") return false;
      const sample = farm
        ? await farm.confirm(signal)
        : await session.confirm(signal);
      confirm(adapter.snapshot(), sample);
      const g = sample?.garden;
      if (!sample?.workerSession || !g || g.blocked || !g.stock || this.pending)
        return false;
      const id = randomUUID();
      const t: GardenTerms = {
        id,
        plot:
          pick.action === "sow"
            ? randomUUID()
            : wheatAction(pick.action) && pick.action !== "reap"
              ? id
              : pick.id,
        at: pick.at,
        workerAt: origin,
        workerSession: sample.workerSession,
        world: cfg.world,
        version: cfg.pilot!.version,
        action: pick.action,
        before: g.stock,
        day: g.day,
        today: g.today,
        used: g.used,
        ...(g.limits ? { limits: g.limits } : {}),
        issuedAt: Date.now(),
      };
      this.begin(t, farm?.attempt);
      this.writing = true;
      const raw = farm
        ? await bridge(
            cfg,
            "garden/shift",
            { shift: farm.token, terms: t },
            signal,
          )
        : await bridge(cfg, "garden/work", t, signal);
      if (isDeepStrictEqual(raw, { status: "changed" })) {
        this.save({ history: this.state.history });
        if (wheatAction(pick.action)) this.wheat.changed(pick);
        this.cooldown = Date.now() + 3000;
        return false;
      }
      if (this.finish(t, raw, false)) return true;
    } catch {
      this.cooldown = Date.now() + 2000;
    } finally {
      this.writing = false;
    }
    if (this.pending) this.retry = Date.now() + 2000;
    return false;
  }
  private begin(t: GardenTerms, attempt?: number) {
    const { store } = this.h;
    if (!wheatAction(t.action)) {
      this.save({ ...this.state, pending: t });
      return;
    }
    // Reserve the same clearing/log limits as construction. Commit both
    // the action ticket and the recovery query before sending any request.
    const requested =
      t.action === "seed"
        ? { clearing: 1 }
        : t.action === "timber"
          ? { logs: 1 }
          : {};
    const state: State = { history: this.state.history, pending: t, attempt };
    store.ledger.begin(
      this.key,
      "garden." + t.action,
      t,
      requested,
      (ticket) => {
        if (
          t.day !== beijingDay(Date.now()) ||
          store.ledger.scope !== t.version
        )
          throw Error("菜圃授权或日期变化");
        state.ticket = ticket;
        store.set(this.key, state);
      },
    );
    this.state = state;
  }
  private save(state: State, entry?: Entry) {
    let publish: (() => void) | undefined;
    this.h.store.ledger.atomic(() => {
      const { pending, ticket, attempt } = this.state;
      if (pending && wheatAction(pending.action)) {
        const ledger = this.h.store.ledger;
        const [row, ...others] = ledger.pending(this.key);
        if (
          !ticket ||
          !row ||
          others.length ||
          row.id !== ticket ||
          row.kind !== "garden." + pending.action ||
          row.scope !== pending.version ||
          row.day !== pending.day ||
          !isDeepStrictEqual(row.evidence, pending)
        )
          throw Error("菜圃预留与回执不符");
        ledger.finish(ticket, entry ? undefined : 0);
      }
      this.h.store.set(this.key, state);
      if (entry) {
        this.h.store.log("garden.verified", entry);
        if (attempt)
          publish = this.h.farm.credit(attempt, entry.action, entry.recovered);
      }
    });
    publish?.();
    this.state = state;
  }
  private finish(t: GardenTerms, raw: unknown, recovered: boolean) {
    const r = gardenProof(t, raw, this.h.cfg.MC_USERNAME);
    if (!r || this.state.pending !== t) return false;
    const entry = {
      id: t.id,
      plot: t.plot,
      action: t.action,
      gross: r.gross,
      ...(r.after.grain && { wheat: r.after.grain.wheat }),
      net: r.after.food - t.before.food,
      time: r.time,
      recovered,
    };
    this.save(
      { history: [entry, ...this.state.history].slice(0, 8 * 64 + 2) },
      entry,
    );
    this.h.session.invalidateGarden();
    if (wheatAction(t.action)) this.wheat.verified(t.action, r.gross);
    return true;
  }
  tick() {
    const t = this.state.pending;
    if (
      !t ||
      this.writing ||
      this.recovering ||
      !this.h.cfg.ORDER_BRIDGE_TOKEN ||
      Date.now() < this.retry ||
      this.abort.signal.aborted
    )
      return;
    this.retry = Date.now() + 30000;
    this.recovering = bridge(this.h.cfg, "garden/receipt", t, this.abort.signal)
      .then((raw) => {
        this.finish(t, raw, true);
      })
      .catch(() => {})
      .finally(() => {
        this.recovering = undefined;
      });
  }
  async close() {
    this.abort.abort();
    await this.recovering;
  }

  view() {
    const enabled = this.h.cfg.CAMP_GARDEN,
      limits = this.h.cfg.limits.garden;
    const live = this.h.session.gardenSample(),
      sample = live?.garden;
    const mismatch = this.mismatch(sample);
    const g = sample && !sample.blocked && !mismatch ? sample : undefined;
    const plots =
      g?.plots.map((p) => ({
        slot: p.slot,
        stage: p.stage,
        crop: p.crop,
        age: p.age,
        condition: p.condition,
        note:
          p.stage === "revoked"
            ? "已撤销"
            : p.stage === "paused"
              ? p.crop
                ? "地块变化，已停止作业"
                : "地块变化，等管理员重新指定"
              : reason[p.condition] ||
                (p.stage === "bare"
                  ? "待开垦"
                  : p.age === 7
                    ? "已成熟"
                    : `生长 ${p.age}/7`),
      })) ?? [];
    const stock = live?.worker ? g?.stock : undefined;
    const bare =
      g && g.used >= limits.total
        ? 0
        : plots.filter((p) => p.stage === "bare").length;
    const seeds = stock ? Math.max(0, bare - stock.seeds) : undefined;
    const hoe = !!(bare && stock && stock.wear < 0);
    const last = this.state.history[0],
      harvest = this.state.history.find((e) => e.action === "harvest");
    const bread = this.state.history.find((e) => e.action === "bread");
    const wheatEnabled = this.h.cfg.CAMP_WHEAT;
    const wheatReason =
      wheatEnabled && stock && stock.food < 4 ? this.wheat.reason() : undefined;
    const wheat =
      enabled &&
      wheatEnabled &&
      !this.held &&
      !this.h.handoffs.pending &&
      !this.h.store.ledger.pending().length
        ? live?.worker
          ? stock?.grain?.wheat
          : wheatFromReceipts(this.state.history)
        : undefined;
    const breadPlan =
      wheat === undefined
        ? undefined
        : {
            wheat,
            missing: 3 - wheat,
            source: live?.worker ? "live" : "receipts",
            next: wheat === 3 ? "table" : "harvest",
          };
    const parts: string[] = [];
    if (breadPlan?.source === "receipts") {
      parts.push(
        "按已核回执，上次自种小麦 " +
          wheat +
          "/3，" +
          (breadPlan.missing
            ? "还差 " + breadPlan.missing + " 份，等上线核实麦地。"
            : "等上线核实背包和工作台通路后制面包。"),
      );
    }
    if (mismatch)
      parts.push(
        this.h.cfg.CAMP_WHEAT
          ? "菜圃两端额度或工作台不一致，暂停作业和递交。"
          : "菜圃两端额度不一致，暂停作业和递交。",
      );
    else if (g?.grainMismatch)
      parts.push("小麦专用物资与账本不符，暂停作业和递交。");
    else if (this.held) parts.push("菜圃凭证待核，暂停作业和递交。");
    else if (!enabled) parts.push("这个营地没有启用菜圃。");
    else if (!g) parts.push("还没有核实游戏服的菜圃状态。");
    else {
      if (!plots.length && !wheatEnabled)
        parts.push(
          "还没有菜地。管理员可到水边对准空草方块、泥土或已有胡萝卜，用 /lofii 来看菜地。",
        );
      if (wheatEnabled) {
        parts.push("已启用小麦自给，与胡萝卜共用两格。");
        const b = stock?.grain;
        if (b)
          parts.push(
            "自种小麦 " +
              b.wheat +
              "/3，种子 " +
              b.seeds +
              " 粒，" +
              (b.hoe >= 0
                ? "已有专用木锄"
                : b.timber
                  ? "已备一段橡木"
                  : "尚无专用木锄") +
              "。",
          );
        if (wheatReason) parts.push(wheatReason + "。");
        if (
          last?.action === "seed" &&
          !last.gross &&
          !wheatReason?.includes("没有掉种子")
        )
          parts.push("上次打草没有掉种子，已计一次清障。");
      }
      for (const p of plots)
        parts.push(
          "第 " + p.slot + " 格" + (p.crop ? "小麦" : "") + p.note + "。",
        );
      if (bare && stock && (hoe || seeds)) {
        parts.push(
          "请管理员当面逐笔确认" +
            (hoe ? " /lofii 递交 木锄" : "") +
            (seeds
              ? " /lofii 递交 种用胡萝卜（还缺 " + seeds + " 根，每次一根）"
              : "") +
            "。",
        );
      }
      if (bare && !stock) parts.push("等我上线核实木锄和种用胡萝卜。");
      parts.push(
        `今天已收 ${g.today}/${limits.daily} 株，累计 ${g.used}/${limits.total} 株。`,
      );
      if (g.used >= limits.total) parts.push("菜圃累计收获额度已用完。");
      else if (g.today >= limits.daily) parts.push("今日收获额度已用完。");
      if (g.visit) parts.push("正在等当面看地。");
    }
    if (harvest)
      parts.push(
        `上次收了 ${harvest.gross} 根，留 1 根复种，净得 ${harvest.net} 根。`,
      );
    return {
      enabled,
      connected: !!sample,
      limits,
      mismatch,
      blocked: !!sample?.blocked || !!g?.grainMismatch || mismatch,
      wheatEnabled,
      farm: this.h.farm.view(),
      wheatReason,
      breadPlan,
      bread,
      pending: this.state.pending?.id,
      plots,
      day: g?.day,
      today: g?.today,
      used: g?.used,
      stock,
      hoe,
      seeds,
      visiting: !!g?.visit,
      last,
      harvest,
      summary:
        parts.join("") +
        (this.h.cfg.farmShift
          ? "用 /lofii 空服农务 查上次成果和下次时间。"
          : ""),
    };
  }
}
