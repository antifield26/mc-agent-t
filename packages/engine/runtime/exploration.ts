import { setTimeout as delay } from "node:timers/promises";
import {
  distance,
  inside,
  isAir,
  same,
  type MinecraftAdapter,
  type Pos,
  type Zone,
  type World,
} from "../contracts.ts";
import { neighbours } from "../cognition/inspection.ts";
import { supportsWalking } from "../cognition/patrol.ts";
import { roadLimits, type Crossing } from "../memory/roads.ts";
import { RoadChanged, type RoadView } from "./spatial.ts";
import type { Store } from "../memory/store.ts";
import { StepOriginChanged, type Registry } from "./skills.ts";

type Trip = {
  cargo: boolean;
  delivery?: string;
  trail: Pos[];
  walked: number;
  ms: number;
  returning: boolean;
  continuous?: boolean;
  active?: number;
  pending?: Pos;
  maxStepMs?: number;
  pendingWalk?: number;
};
function positionWait(trip: Trip, at: Pos) {
  if (trip.pending) {
    if (!same(at, trip.pending) && !same(at, trip.trail.at(-1)!))
      return "待核对 · 探路实走位置不明";
  } else if (trip.cargo && !trip.trail.some((p) => same(p, at))) {
    return "待核对 · 已离开原探路位置";
  }
}
type Route = {
  origin: Pos;
  target: Pos;
  seen: string[];
  next: number;
  failures: number;
  trip?: Trip;
  obstacle?: { at: Pos; name: string };
  paths: { from: Pos; to: Pos; cells: Pos[]; time: number }[];
};
const key = (p: Pos) => [p.x, p.y, p.z].join(",");
const cost = (a: Pos, b: Pos) =>
  Math.abs(a.x - b.x) + Math.abs(a.y - b.y) + Math.abs(a.z - b.z);
export function walkable(adapter: MinecraftAdapter, zone: Zone, at: Pos) {
  return (
    inside(at, zone) &&
    isAir(adapter.blockAt(at)) &&
    isAir(adapter.blockAt({ ...at, y: at.y + 1 })) &&
    supportsWalking(adapter.blockAt({ ...at, y: at.y - 1 }))
  );
}
// Search observed adjacent cells, including detours that initially increase the gap.
// If the destination is still hidden, choose an unexplored reachable frontier.
export function branch(
  adapter: MinecraftAdapter,
  zone: Zone,
  from: Pos,
  to: Pos,
  seen: Set<string>,
  budget: number,
  hazards: Pos[],
  view?: RoadView,
) {
  const queue = [{ at: from, first: from, depth: 0 }],
    visited = new Set([key(from)]);
  let frontier: (typeof queue)[number] | undefined;
  for (let n = 0; n < queue.length && n < 2048; n++) {
    const cur = queue[n];
    if (cur.depth >= budget) continue;
    for (const side of neighbours(cur.at))
      for (const dy of [0, 1, -1]) {
        const at = { ...side, y: side.y + dy },
          id = key(at);
        if (
          visited.has(id) ||
          (view
            ? view.check(cur.at, at).passage.state !== "clear"
            : !walkable(adapter, zone, at)) ||
          hazards.some((h) => distance(h, at) < 4) ||
          (!view &&
            dy !== 0 &&
            !isAir(
              adapter.blockAt({ ...cur.at, y: Math.max(at.y, cur.at.y) + 1 }),
            ))
        )
          continue;
        const next = {
          at,
          depth: cur.depth + 1 + Math.abs(dy),
          first: n === 0 ? at : cur.first,
        };
        if (next.depth > budget) continue;
        visited.add(id);
        if (distance(at, to) <= 1) return next.first;
        if (
          !seen.has(id) &&
          (!frontier || distance(at, to) < distance(frontier.at, to))
        )
          frontier = next;
        queue.push(next);
      }
  }
  if (frontier && view?.preference)
    return (
      view.map.route(from, [frontier.at], budget, view.preference)?.[1] ??
      frontier.first
    );
  return frontier?.first;
}

function toTarget(view: RoadView, from: Pos, target: Pos, budget: number) {
  const ends = [
    ...neighbours(target),
    { ...target, y: target.y - 1 },
    { ...target, y: target.y + 1 },
  ].filter((at) => view.map.walkable(at));
  return view.map.route(from, ends, budget, view.preference);
}
export class Exploration {
  store: Store;
  adapter: MinecraftAdapter;
  skills: Registry;
  zone: Zone;
  scope: string;
  constructor(
    store: Store,
    adapter: MinecraftAdapter,
    skills: Registry,
    zone: Zone,
    scope: string,
  ) {
    this.store = store;
    this.adapter = adapter;
    this.skills = skills;
    this.zone = zone;
    this.scope = scope;
  }
  private routeKey(
    target: Pos,
    w: Pick<World, "world" | "dimension"> = this.adapter.snapshot(),
  ) {
    return JSON.stringify([
      "exploration",
      this.scope,
      w.world,
      w.dimension,
      target.x,
      target.y,
      target.z,
    ]);
  }
  view() {
    const prefix =
      JSON.stringify(["exploration", this.scope]).slice(0, -1) + ",";
    return this.store.db
      .prepare(
        "SELECT json FROM settings WHERE substr(key,1,?)=? ORDER BY rowid DESC LIMIT 64",
      )
      .all(prefix.length, prefix)
      .map((row) => JSON.parse(String(row.json)) as Route);
  }
  known(target: Pos) {
    return this.store.get<Route | null>(this.routeKey(target), null);
  }
  deliveryWait(goal: string, target: Pos, w: World) {
    const route = this.store.get<Route | null>(this.routeKey(target, w), null);
    const trip = route?.trip;
    if (trip?.cargo && trip.delivery === goal && trip.active === undefined)
      return positionWait(trip, w.at);
  }
  // A server receipt can settle a batch from within reach even when the
  // last step failed. Retire that trip in the receipt transaction without
  // claiming arrival, teaching a road or touching another delivery.
  settleDelivery(
    goal: string,
    chest: Pick<World, "world" | "dimension" | "at">,
  ) {
    const k = this.routeKey(chest.at, chest);
    const route = this.store.get<Route | null>(k, null);
    if (!route?.trip?.cargo || route.trip.delivery !== goal) return;
    delete route.trip;
    this.store.set(k, route);
  }
  needsSurvey(target: Pos, collect: boolean, cargo = !collect) {
    const known = this.known(target);
    if (known?.trip || known?.failures) return true;
    const probe = this.adapter.observedPath;
    if (!probe) return !!known;
    const path = probe.call(this.adapter, target, collect);
    if (!path) return true;
    const w = this.adapter.snapshot(),
      from = w.at;
    const first = (JSON.parse(path) as Pos[])[0];
    if (!first || distance(from, target) <= 1) return false;
    if (distance(first, target) > distance(from, target)) return true;
    // Ordinary short supplies can learn as well, including when the native
    // probe has already found a direct route. Never divert a longer clear
    // delivery into a trip that cannot fit the round-trip reservation.
    const budget = cargo ? 9 : 36;
    if (cost(from, target) > budget + 1) return false;
    const view = this.skills.spatial?.view(w, "supply", budget);
    return view ? !!toTarget(view, from, target, budget) : !!known;
  }
  eligible(target: Pos) {
    const route = this.known(target);
    if (!route || Date.now() >= route.next) return true;
    return (
      !!route.obstacle &&
      distance(this.adapter.snapshot().at, route.obstacle.at) <= 48 &&
      this.adapter.blockAt(route.obstacle.at) !== route.obstacle.name &&
      (this.skills.spatial
        ?.view(this.adapter.snapshot(), "supply", 0)
        ?.map.walkable(route.obstacle.at) ??
        walkable(this.adapter, this.zone, route.obstacle.at))
    );
  }
  async approach(
    goal: string,
    target: Pos,
    cargo: boolean,
    idle: boolean,
    signal: AbortSignal,
  ) {
    // Picking up a drop can finish before the final movement tick. Establish
    // the start only after the player has stopped, before reserving a trail.
    signal.throwIfAborted();
    if (this.adapter.settled) {
      if (!this.adapter.settled()) this.adapter.stop();
      let stable = false;
      for (let i = 0; i < 20; i++) {
        const before = this.adapter.settled();
        await delay(50, undefined, { signal });
        if (before && this.adapter.settled()) {
          stable = true;
          break;
        }
      }
      if (!stable) throw Error("探路前尚未停稳，等待复核起点");
    }
    const w = this.adapter.snapshot(),
      k = this.routeKey(target);
    const initial = this.skills.spatial?.view(w, "supply", cargo ? 24 : 48);
    if (
      !w.online ||
      w.danger ||
      !inside(target, this.zone, w.dimension) ||
      !(initial
        ? initial.map.walkable(w.at)
        : walkable(this.adapter, this.zone, w.at))
    )
      throw Error("探路缺少安全起点");
    const r: Route = this.known(target) ?? {
      origin: w.at,
      target,
      seen: [],
      next: 0,
      failures: 0,
      paths: [],
    };
    const save = () => this.store.set(k, r);
    if (!r.obstacle) {
      const front = neighbours(w.at).sort(
          (a, b) => distance(a, target) - distance(b, target),
        )[0],
        name = this.adapter.blockAt(front);
      if (name && !isAir(name)) r.obstacle = { at: front, name };
    }
    if (!r.trip && (!this.eligible(target) || (r.failures > 0 && !idle)))
      throw Error("等待原路口探路间隔与空闲机会");
    // A time-limited native probe can miss an unobstructed delivery after
    // a retreat. A complete path with no extra distance isn't exploration.
    // Never apply this to an outstanding trip, a detour or a partial view.
    const owner = this.skills.getGoal?.(goal);
    const direct = cost(w.at, target) - 1;
    if (
      cargo &&
      !r.trip &&
      initial &&
      (owner?.order || owner?.restock) &&
      direct > 9 &&
      direct <= 24 &&
      this.adapter.blockAt(target) === "chest"
    ) {
      const path = initial.map.route(
        w.at,
        initial.map.landings({ kind: "chest", at: target }),
        direct,
        initial.preference,
      );
      if (path) {
        const steps: Crossing[] = [];
        const deadline = AbortSignal.any([signal, AbortSignal.timeout(20000)]);
        for (let i = 1; i < path.length; i++) {
          const verified = await this.skills.walk(
            path[i - 1],
            path[i],
            deadline,
            goal,
            initial,
          );
          if (!verified) throw Error("待核对 · 直达箱子的路面已变");
          steps.push(verified);
        }
        this.skills.spatial?.publishSupply(initial, w.at, target, steps);
        if (r.failures) {
          r.next = 0;
          r.failures = 0;
          save();
        }
        this.store.log(
          "route.direct",
          { walked: direct, steps: steps.length },
          goal,
        );
        return;
      }
    }
    const trip = (r.trip ??= {
      cargo,
      trail: [w.at],
      walked: 0,
      ms: 0,
      returning: false,
    });
    const max = trip.cargo ? 24 : 48,
      deadline = trip.cargo ? 20000 : 40000;
    if (trip.cargo !== cargo) throw Error("待核对 · 原探路负载已变化");
    if (trip.active !== undefined) {
      trip.ms += Math.max(0, Date.now() - trip.active);
      delete trip.active;
    }
    // Polling from a third position cannot settle a pending step. Only
    // charge the remaining distance once an endpoint can be established.
    const hold = positionWait(trip, w.at);
    if (hold) {
      save();
      throw Error(hold);
    }
    if (trip.pending) {
      const from = trip.trail.at(-1)!;
      trip.walked += Math.max(
        0,
        cost(from, trip.pending) - (trip.pendingWalk ?? 0),
      );
      if (same(w.at, trip.pending)) {
        if (trip.returning) trip.trail.pop();
        else trip.trail.push(w.at);
      }
      delete trip.pending;
      delete trip.pendingWalk;
    }
    if (!same(trip.trail.at(-1)!, w.at)) {
      const known = trip.trail.findLastIndex((at) => same(at, w.at));
      if (known >= 0) trip.trail = trip.trail.slice(0, known + 1);
      else if (!cargo) {
        trip.trail = [w.at];
        trip.continuous = false;
      } else {
        save();
        throw Error("待核对 · 已离开原探路位置");
      }
    }
    if (cargo && (owner?.order || owner?.restock)) trip.delivery = goal;
    const start = (trip.active = Date.now());
    save();
    let last = w.at;
    const walked = (at: Pos, dim: string) => {
      if (!trip.pending || dim !== w.dimension) return;
      const n = distance(at, last);
      last = at;
      trip.walked += n;
      trip.pendingWalk = (trip.pendingWalk ?? 0) + n;
      save();
    };
    this.adapter.events.on("walked", walked);
    const expired = () => trip.ms + Date.now() - start;
    const defer = () => {
      if (cargo && trip.trail.length > 1) {
        trip.returning = true;
        save();
        throw Error("待核对 · 已确认回程受阻或额度不足");
      }
      r.failures++;
      r.next =
        Date.now() +
        Math.min(1800000, 30000 * 2 ** Math.min(6, r.failures - 1));
      delete r.trip;
      save();
      throw Error("等待原路口探路间隔与空闲机会");
    };
    const memo = r.paths.find(
      (p) =>
        same(p.from, w.at) &&
        same(p.to, target) &&
        p.time <= start &&
        start - p.time < roadLimits.age,
    );
    const crossings: Crossing[] = [];
    let vetoes = 0;
    const limit = AbortSignal.timeout(Math.max(1, deadline - trip.ms)),
      combined = AbortSignal.any([signal, limit]);
    try {
      while (true) {
        combined.throwIfAborted();
        if (expired() >= deadline) return defer();
        const live = this.adapter.snapshot(),
          at = live.at;
        const view = this.skills.spatial?.view(
          live,
          "supply",
          max - trip.walked,
        );
        if (
          !live.online ||
          live.danger ||
          live.world !== w.world ||
          live.dimension !== w.dimension ||
          !(view
            ? view.map.walkable(at)
            : walkable(this.adapter, this.zone, at)) ||
          (initial && (!view || !initial.book.matches(view.book)))
        )
          throw Error("探路现场发生变化");
        if (distance(at, target) <= 1 && !trip.returning) {
          if (
            view &&
            trip.continuous !== false &&
            crossings.length === trip.trail.length - 1
          )
            this.skills.spatial?.publishSupply(
              view,
              trip.trail[0],
              target,
              crossings,
            );
          if (!cargo && trip.continuous !== false) {
            r.paths = r.paths
              .filter((p) => !same(p.from, trip.trail[0]))
              .slice(-15);
            r.paths.push({
              from: trip.trail[0],
              to: target,
              cells: [...trip.trail],
              time: Date.now(),
            });
          }
          r.next = 0;
          r.failures = 0;
          delete r.trip;
          save();
          this.store.log(
            "route.arrived",
            {
              origin: trip.trail[0],
              target,
              cargo,
              walked: trip.walked,
              ms: expired(),
              reused: crossings.filter((c) => c.hint).length,
              transferred: crossings.filter(
                (c) => c.hint && c.hint !== "supply",
              ).length,
            },
            goal,
          );
          return;
        }
        const left = max - trip.walked;
        let step: Pos | undefined;
        let planned = false;
        if (!trip.returning && left > 0) {
          const route = view && toTarget(view, at, target, left);
          const candidate = !view ? memo?.cells[trip.trail.length] : undefined;
          planned = !!route;
          step =
            route?.[1] ??
            (candidate &&
            cost(at, candidate) === 1 &&
            walkable(this.adapter, this.zone, candidate)
              ? candidate
              : branch(
                  this.adapter,
                  this.zone,
                  at,
                  target,
                  new Set(r.seen),
                  left,
                  live.hazards,
                  view,
                ));
          const returnCost = trip.trail
            .slice(1)
            .reduce((n, p, i) => n + cost(p, trip.trail[i]), 0);
          if (
            step &&
            cargo &&
            (cost(at, step) * 2 + returnCost > left ||
              (returnCost + cost(at, step) * 2) *
                Math.max(1100, trip.maxStepMs ?? 0) >
                deadline - expired() ||
              !(view
                ? trip.trail.every(
                    (p, i) => !i || view.map.step(p, trip.trail[i - 1]),
                  )
                : trip.trail.every((p) =>
                    walkable(this.adapter, this.zone, p),
                  )))
          )
            step = undefined;
          if (!step) trip.returning = cargo;
        }
        if (trip.returning) step = trip.trail.at(-2);
        if (
          !step ||
          cost(at, step) > left ||
          live.hazards.some((h) => distance(h, step!) < 4) ||
          !(view
            ? view.check(at, step).passage.state === "clear"
            : walkable(this.adapter, this.zone, step))
        )
          return defer();
        trip.pending = step;
        trip.pendingWalk = 0;
        last = at;
        const stepTime = Date.now();
        save();
        let verified;
        try {
          verified = await this.skills.walk(
            at,
            step,
            combined,
            goal,
            view,
            planned && !trip.returning,
          );
        } catch (e) {
          if (!(e instanceof RoadChanged || e instanceof StepOriginChanged))
            throw e;
          // The skill lock refused a changed surface before movement.
          // Keep elapsed time but do not invent distance after a restart.
          delete trip.pending;
          delete trip.pendingWalk;
          save();
          if (e instanceof StepOriginChanged) {
            const now = this.adapter.snapshot();
            // A single drift during the first presence check is not a
            // verified walk. Keep the clock and distance, never publish it.
            if (
              !view ||
              !now.online ||
              now.danger ||
              now.world !== w.world ||
              now.dimension !== w.dimension ||
              trip.continuous === false ||
              trip.returning ||
              trip.trail.length !== 1 ||
              trip.walked > 1 ||
              cost(at, now.at) !== 1 ||
              !view.map.step(at, now.at)
            )
              throw e;
            trip.walked = Math.max(1, trip.walked);
            trip.trail = [now.at];
            trip.continuous = false;
            save();
          }
          if (++vetoes <= 3) continue;
          return defer();
        }
        vetoes = 0;
        combined.throwIfAborted();
        if (verified && !trip.returning) crossings.push(verified);
        const actual = this.adapter.snapshot().at;
        if (!same(actual, step)) throw Error("待核对 · 探路未到达实测路格");
        if (!same(actual, last)) walked(actual, live.dimension);
        trip.walked += Math.max(0, cost(at, actual) - (trip.pendingWalk ?? 0));
        trip.maxStepMs = Math.max(
          trip.maxStepMs ?? 0,
          Date.now() - stepTime + 100,
        );
        delete trip.pending;
        delete trip.pendingWalk;
        if (trip.returning) trip.trail.pop();
        else trip.trail.push(actual);
        if (!r.seen.includes(key(actual))) r.seen.push(key(actual));
        save();
      }
    } finally {
      this.adapter.events.off("walked", walked);
      if (r.trip) {
        trip.ms = expired();
        delete trip.active;
        if (
          !signal.aborted &&
          (trip.ms >= deadline || trip.walked >= max) &&
          !trip.pending &&
          (!cargo || trip.trail.length === 1)
        ) {
          r.failures++;
          r.next =
            Date.now() +
            Math.min(1800000, 30000 * 2 ** Math.min(6, r.failures - 1));
          delete r.trip;
        }
        save();
      }
    }
  }
}
