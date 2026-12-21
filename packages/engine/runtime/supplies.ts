import { describe } from "./handoff.ts";
import { assess } from "../cognition/survival.ts";
import { inside } from "../contracts.ts";
import { beijingDay } from "../memory/action-ledger.ts";
import { forageScope } from "./foraging.ts";
import { campNeedsTorch } from "./camp.ts";
import type { Scheduler } from "./scheduler.ts";

type BreadState = {
  online: boolean;
  stock: number | null;
  target: number;
  rations: ReturnType<import("./rations.ts").Rations["view"]>;
};

function currentSpace(care: BreadState, now: number) {
  const { balance: b, policy: p, pending, space } = care.rations;
  if (
    !b ||
    !p ||
    !space ||
    space.carried !== care.stock ||
    pending ||
    !care.online ||
    care.stock === null ||
    b.day !== beijingDay(now) ||
    now < b.observedAt ||
    now - b.observedAt > 30000
  )
    return;
  return { b, p, space, stock: care.stock };
}

// Recommend only a usable addition under both inventory and withdrawal limits.
export function breadRequest(care: BreadState, now = Date.now()) {
  const sample = currentSpace(care, now);
  if (!sample) return;
  const { b, p, space, stock } = sample;
  const canTake = Math.min(
    care.target - stock,
    p.daily - b.today,
    p.total - b.used,
    space.bag,
    b.stock + space.chest - p.floor,
  );
  if (canTake <= 0) return;
  return Math.max(0, p.floor + canTake - b.stock);
}

export function supplyView(
  h: Scheduler,
  w = h.adapter.snapshot(),
  now = Date.now(),
) {
  const care = h.survival.view(w),
    garden = h.garden.view(),
    handoff = h.handoffs.view();
  const stock = care.stock,
    short = stock === null ? null : Math.max(0, care.target - stock);
  const decision =
    short &&
    !h.garden.held &&
    !handoff.pending &&
    !handoff.blocked &&
    !care.rations.pending &&
    !care.episode &&
    !h.stopped &&
    !w.danger
      ? h.survival.foraging.recent(stock, now)
      : undefined;
  const torch = care.online && campNeedsTorch(h, w);
  const need = breadRequest(care, now);
  const capacity = currentSpace(care, now);
  const canMeet =
    !h.garden.held &&
    handoff.enabled &&
    handoff.connected &&
    capacity?.space.bag !== 0 &&
    care.online &&
    !h.stopped &&
    (!h.cfg.patrol || h.patrol.mode() === "active") &&
    !care.rations.pending &&
    !handoff.pending &&
    !handoff.blocked &&
    !h.store.ledger.pending().length &&
    inside(w.at, h.cfg.zone, w.dimension) &&
    !care.episode &&
    !w.danger &&
    !assess(w, 4).threat;
  const sources = [];
  const roads = h.skills.spatial?.view(w, "supply", -1);
  const scope = roads && forageScope(roads, h.cfg.MC_USERNAME);
  for (const g of h.goals.values()) {
    const m = g.maintenance;
    if (
      g.world === h.cfg.world &&
      g.actor === "patrol" &&
      g.state === "succeeded" &&
      m?.kind === "food" &&
      m.stage === "verified" &&
      m.forage?.picked &&
      m.forage.scope === scope &&
      g.updated <= now
    )
      sources.push({
        source: "berries",
        at: g.updated,
        count: m.forage.picked,
        reused: m.forage.reused,
        text:
          "采到 " +
          m.forage.picked +
          " 份普通甜浆果" +
          (m.forage.reused ? "，这处以前也采到过" : ""),
      });
  }
  const meal = care.rations.last;
  if (meal && meal.at <= now)
    sources.push({
      source: "chest",
      count: meal.count,
      at: meal.at,
      text: "从共用箱领了 " + meal.count + " 个普通面包",
    });
  const crop = garden.harvest;
  if (crop && crop.time <= now)
    sources.push({
      source: "garden",
      count: crop.net,
      at: crop.time,
      text: `从菜圃收了 ${crop.gross} 根胡萝卜，复种后净得 ${crop.net} 根`,
    });
  if (garden.bread && garden.bread.time <= now)
    sources.push({
      source: "garden",
      count: 1,
      at: garden.bread.time,
      text: "用三份自种小麦做了一个普通面包",
    });
  const given = handoff.last;
  if (given && given.at <= now)
    sources.push({
      source: "handoff",
      count: given.count,
      at: given.at,
      text: "当面收到了 " + describe(given),
    });
  const last = sources.sort((a, b) => b.at - a.at)[0];
  const parts: string[] = [];
  if (stock === null || h.stopped) parts.push(care.reason + "。");
  else {
    parts.push(
      "我随身有 " +
        stock +
        "/" +
        care.target +
        " 份口粮，饱食度 " +
        care.food +
        "/20。",
    );
    if (h.garden.held) parts.push("菜圃凭证待核，先别再交。");
    else if (handoff.pending || handoff.blocked)
      parts.push("有一笔递交待核，先别再交。");
    else if (care.rations.pending) parts.push("领粮凭证待核，先别再交。");
    else if (w.danger || care.episode) parts.push("先等现场安全。");
    else {
      if (short) {
        if (decision) parts.push(decision.reason + "。");
        if (garden.wheatReason && decision?.source === "wait")
          parts.push(garden.wheatReason + "。");
        if (need && decision?.source === "wait")
          parts.push(
            "共用箱需要补充普通面包，按刚才的箱存和额度还差 " + need + " 个。",
          );
        else if (capacity && decision?.source === "wait" && care.rations.reason)
          parts.push(care.rations.reason + "。");
        if (
          canMeet &&
          decision?.source !== "berries" &&
          decision?.source !== "garden" &&
          decision?.source !== "chest"
        )
          parts.push(
            "也可以靠近我，主手拿普通面包，用 /lofii 递交 面包 " +
              Math.min(short, capacity?.space.bag ?? short) +
              "，等我核实后再确认。",
          );
      }
      if (torch)
        parts.push(
          "木屋上次没找到可达的煤矿石，还缺一支普通火把。" +
            (canMeet ? "可以主手拿火把，在我身边用 /lofii 递交 火把。" : ""),
        );
      if (!short && !torch) parts.push("目前不需要再给我补这两样。");
    }
  }
  if (
    garden.enabled &&
    !h.garden.held &&
    (garden.wheatEnabled || garden.hoe || garden.seeds || garden.plots.length)
  )
    parts.push("用 /lofii 菜圃 查看作物和种用物资。");
  if (last && care.enabled) parts.push("最近一次补给，我" + last.text + "。");
  return {
    stock,
    target: care.target,
    short,
    torch,
    decision,
    last,
    canMeet,
    handoff,
    garden,
    breadToAdd: need,
    summary: parts.join(""),
  };
}
