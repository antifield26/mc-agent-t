import { wheatAction } from "../cognition/grain.ts";
import { wheatSteps } from "./wheat.ts";
import type { GardenPick } from "../cognition/garden.ts";
import { berryRoute, visibleBerries } from "../cognition/foraging.ts";
import { guideKey } from "../cognition/guide-path.ts";
import {
  dutyBudget,
  foodStock,
  policyVersion,
  survey,
  type Candidate,
} from "../cognition/patrol.ts";
import { assess } from "../cognition/survival.ts";
import {
  inside,
  same,
  terminal,
  type Goal,
  type Pos,
  type World,
} from "../contracts.ts";
import { roadLimits } from "../memory/roads.ts";
import type { RoadView } from "./spatial.ts";
import type { Scheduler } from "./scheduler.ts";

export type FoodChoice = {
  time: number;
  source: "berries" | "garden" | "chest" | "wait";
  reason: string;
  stock: number;
  ripe: number;
  distance?: number;
  chestDistance?: number;
  reused?: boolean;
};

export function forageScope(view: RoadView, name: string) {
  return JSON.stringify([...view.book.scope, name]);
}

// Only observations with an actual pickup on a completed duty count as
// experience. Reading old duty logs cannot add a site to today's candidate set.
export function provenBushes(
  goals: Iterable<Goal>,
  scope: string,
  now: number,
) {
  const sites = new Set<string>();
  for (const g of goals) {
    const m = g.maintenance;
    if (
      g.actor === "patrol" &&
      g.state === "succeeded" &&
      m?.kind === "food" &&
      m.stage === "verified" &&
      m.forage?.scope === scope &&
      m.forage.picked &&
      m.forage.picked > 0 &&
      g.updated <= now &&
      now - g.updated < roadLimits.age
    )
      sites.add(guideKey(m.at));
  }
  return sites;
}

export class Foraging {
  private h: Scheduler;
  private last?: FoodChoice;
  private nextScan = 0;
  private recentOrigin = "";
  constructor(host: Scheduler) {
    this.h = host;
  }

  view() {
    return this.last;
  }
  recent(stock: number | null, now = Date.now()) {
    const c = this.last;
    return c && c.stock === stock && now >= c.time && now - c.time <= 5000
      ? c
      : undefined;
  }
  reset() {
    this.last = undefined;
    this.nextScan = 0;
  }

  // Run inside the scheduler's single physical-action loop. A selected bush
  // still goes through an ordinary patrol job, its guards and action ledger.
  choose(w: World, anchor: Pos, chestDistance?: number, crop?: GardenPick) {
    const h = this.h,
      p = h.cfg.patrol;
    const now = Date.now(),
      stock = foodStock(w);
    const result: FoodChoice = {
      time: now,
      stock,
      ripe: 0,
      chestDistance,
      source: chestDistance === undefined ? "wait" : "chest",
      distance: chestDistance,
      reason:
        chestDistance === undefined
          ? "暂无可用的自动补给"
          : "共用箱可领且有安全通路",
    };
    if (
      crop?.action === "harvest" &&
      (chestDistance === undefined || crop.cost <= chestDistance)
    ) {
      result.source = "garden";
      result.distance = crop.cost;
      result.reused = crop.yield > 0;
      result.reason = crop.yield
        ? "按上次实收和近路选了已成熟的胡萝卜"
        : "菜圃的成熟胡萝卜有安全近路，收后留一复种";
    }
    const decide = (reason?: string) => {
      if (result.source === "wait" && crop && wheatAction(crop.action)) {
        result.source = "garden";
        result.reason = "缺少现成口粮，准备" + wheatSteps[crop.action];
        result.distance = crop.cost;
      } else if (reason && result.source === "wait") result.reason = reason;
      this.last = result;
      return result.source === "berries";
    };
    if (!p?.supplyZone || !p.limits.berryBushes || h.patrol.mode() !== "active")
      return decide("未授权采摘浆果");
    const jobs = [...h.goals.values()];
    const view = h.skills.spatial?.view(w, "supply", -1);
    if (
      !view ||
      w.danger ||
      assess(w, p.foodReserve).hurt ||
      !inside(w.at, h.cfg.zone, w.dimension) ||
      !h.skills.mayDispatch()
    )
      return decide("现场暂不适合采摘");
    const scope = forageScope(view, h.cfg.MC_USERNAME);
    const disabled = h.store.get<string[]>("disabled", []);
    const available =
      dutyBudget(p, "food", jobs, h.cfg.limits.patrol?.limits).remaining > 0;
    const allowed =
      !disabled.includes("collectBlock") &&
      (!h.adapter.berryRoom || h.adapter.berryRoom()) &&
      (!h.cfg.pilot || this.hasBudget());
    for (const g of jobs) {
      const m = g.maintenance;
      if (g.actor !== "patrol" || m?.kind !== "food" || terminal(g.state))
        continue;
      if (m.stage !== "planned") return decide("上次采摘仍需核实");
      if (g.state !== "queued" || g.emergencyHold) return decide("采摘已暂停");
      if (
        available &&
        allowed &&
        m.policyVersion === policyVersion(p) &&
        (!m.forage || m.forage.scope === scope) &&
        h.adapter.ripeBerry?.(m.at) &&
        !h.survival.wait(g, w)
      ) {
        result.source = "berries";
        result.distance = m.forage?.distance;
        result.reused = m.forage?.reused;
        result.ripe = 1;
        result.reason = "已选好浆果，出发前再核实";
        return decide();
      }
      if (!h.store.ledger.pending(g.id).length)
        h.control(g.id, "cancel", "采摘条件已变化，重新选择补给");
      else return decide("上次采摘仍需核实");
    }
    if (!allowed) return decide("采摘额度、技能或背包空间不足");
    if (!available) return decide("这次值守的采摘次数已用完");
    if (result.distance === 0) return decide();
    const origin = JSON.stringify([
      scope,
      stock,
      w.at,
      anchor,
      chestDistance,
      crop?.id,
      crop?.action,
      crop?.cost,
    ]);
    if (
      now < this.nextScan &&
      now >= this.nextScan - 2500 &&
      this.recentOrigin === origin &&
      this.last?.source !== "berries"
    )
      return false;
    this.recentOrigin = origin;
    this.nextScan = now + 2500;
    const bushes = visibleBerries(h.adapter, w.at, anchor, p.supplyZone);
    result.ripe = bushes.length;
    if (!bushes.length) return decide("附近没有看见已成熟的授权浆果");
    const choices = survey(
      p,
      h.adapter,
      w,
      jobs,
      new Map(),
      bushes,
      h.cfg.limits.patrol?.limits,
    ).filter(
      (c) =>
        c.kind === "food" &&
        (!h.cfg.pilot || !h.adapter.siteConflict?.(c.at, c.at)),
    );
    const pick = berryRoute(
      view.map,
      h.adapter,
      w,
      anchor,
      choices.map((c) => c.at),
      provenBushes(jobs, scope, now),
    );
    if (!pick || (pick.cost && disabled.includes("moveTo")))
      return decide("附近有成熟浆果，暂未核实可安全采摘");
    if (result.source === "garden" && result.distance! <= pick.cost)
      return decide();
    if (chestDistance !== undefined && chestDistance < pick.cost) {
      result.reason = "共用箱有可领面包，路程更短";
      return decide();
    }
    const selected = choices.find((c) => same(c.at, pick.bush))!;
    const candidate: Candidate = {
      ...selected,
      forage: { scope, distance: pick.cost, reused: pick.reused },
    };
    result.source = "berries";
    result.reused = pick.reused;
    result.distance = pick.cost;
    result.reason = pick.reused
      ? "复查通过，沿近路去曾经采到浆果的地方"
      : chestDistance !== undefined
        ? "浆果不比共用箱远，先采摘"
        : "附近有能安全采到的成熟浆果";
    h.patrol.planForage(candidate, result.reason);
    return decide();
  }
  private hasBudget() {
    const b = this.h.store.ledger.usage("berries");
    return b.daily < b.dailyLimit && b.total < b.totalLimit && b.held === 0;
  }
}
