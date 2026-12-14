import { z } from "zod";
import {
  distance,
  inside,
  position,
  type Goal,
  type World,
} from "../contracts.ts";
import type { Config } from "../config.ts";
import type { Scheduler } from "./scheduler.ts";

export function orderMessage(g: Goal) {
  const o = g.order!;
  const statuses = {
    archived: "旧单已留档",
    approval: "旧单待迁移",
    queued: "已受理",
    running: "已开工",
    paused: "已暂停",
    succeeded: "已完成",
    cancelled: "已取消",
    failed: "失败",
  };
  const qty =
    { oak_log: "橡木原木", cobblestone: "圆石", stone_pickaxe: "石镐" }[
      o.item
    ] +
    " × " +
    o.count;
  let message = "#" + o.number + " " + statuses[g.state] + " · " + qty;
  if (g.state === "succeeded" && o.receipt) {
    const p = o.chest.at;
    message +=
      " · 实存 " +
      o.receipt.deposited +
      " · " +
      o.chest.world +
      "/" +
      o.chest.dimension +
      " (" +
      [p.x, p.y, p.z].join(", ") +
      ")";
  } else if (g.state === "running" || g.state === "paused") {
    message += " · 已备 " + o.progress + "/" + o.count;
  }
  if (["paused", "failed", "cancelled"].includes(g.state) && g.reason)
    message += " · " + g.reason;
  return message;
}
export async function bridge(
  cfg: Config,
  path: string,
  body: unknown,
  signal?: AbortSignal,
) {
  if (!cfg.ORDER_BRIDGE_TOKEN) throw Error("未配置交付服务");
  const timeout = AbortSignal.timeout(15000);
  const response = await fetch(
    "http://127.0.0.1:" + cfg.ORDER_BRIDGE_PORT + "/" + path,
    {
      method: "POST",
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      headers: {
        authorization: "Bearer " + cfg.ORDER_BRIDGE_TOKEN,
        "content-type": "application/json",
      },
      body: JSON.stringify(
        cfg.sessionMode === "dynamic" &&
          (path === "deliver" || path === "restock/deliver")
          ? { ...(body as object), requiresCompany: true }
          : body,
      ),
      redirect: "error",
    },
  );
  if (!response.ok) throw Error("交付服务暂不可用");
  return (await response.json()) as unknown;
}

const receipt = z.object({
  status: z.literal("delivered"),
  id: z.uuid(),
  owner: z.uuid(),
  item: z.enum(["oak_log", "cobblestone", "stone_pickaxe"]),
  world: z.string(),
  dimension: z.string(),
  at: position,
  count: z.int(),
  debited: z.int(),
  deposited: z.int(),
  time: z.int().positive(),
});
function requestFor(g: Goal) {
  const o = g.order!;
  return {
    id: g.id,
    owner: o.owner,
    item: o.item,
    count: o.count,
    ...(o.stockTarget ? { stockTarget: o.stockTarget } : {}),
    ...(o.item === "stone_pickaxe" && g.dialogue && !g.dialogue.fresh
      ? { allowUsedTool: true }
      : {}),
    ...o.chest,
  };
}
function verifyReceipt(g: Goal, raw: unknown) {
  const result = receipt.safeParse(raw);
  if (!result.success) throw Error("待核对 · 没有可验证的完整入箱凭证");
  const r = result.data,
    o = g.order!;
  if (
    r.id !== g.id ||
    r.owner !== o.owner ||
    r.count !== o.count ||
    r.debited !== o.count ||
    r.deposited !== o.count ||
    r.world !== o.chest.world ||
    r.dimension !== o.chest.dimension ||
    distance(r.at, o.chest.at) !== 0 ||
    r.item !== o.item ||
    (o.receipt && o.receipt.time !== r.time)
  )
    throw Error("待核对 · 入箱凭证与原单不符");
  return { id: r.id, deposited: r.deposited, debited: r.debited, time: r.time };
}
export async function queryOrder(s: Scheduler, g: Goal) {
  if (g.state !== "succeeded" || !g.order?.receipt) return orderMessage(g);
  let raw: unknown;
  try {
    raw = await bridge(s.cfg, "receipt", requestFor(g));
  } catch {
    return "#" + g.order.number + " 已留存入箱凭证，交付服务暂不可用";
  }
  try {
    verifyReceipt(g, raw);
    return orderMessage(g);
  } catch {
    s.flagReceiptConflict(g);
    return orderMessage(g);
  }
}
type Context = Pick<Scheduler, "cfg" | "skills" | "store"> &
  Partial<Pick<Scheduler, "dialogue">>;
function settleDelivery(
  ctx: Context,
  g: Goal,
  receipt?: NonNullable<Goal["order"]>["receipt"],
) {
  const settled: Goal = {
    ...g,
    receiptAction: receipt ? g.receiptAction : undefined,
    order: receipt
      ? { ...g.order!, receipt, progress: g.order!.count }
      : { ...g.order!, attempted: false },
  };
  ctx.store.ledger.atomic(() => {
    if (g.receiptAction)
      ctx.store.ledger.finish(g.receiptAction, receipt?.deposited ?? 0);
    if (receipt) ctx.skills.exploration?.settleDelivery(g.id, g.order!.chest);
    ctx.store.save(settled);
  });
  Object.assign(g, settled);
}
// A persisted attempt is read-only on recovery, including after the chest is emptied.
export async function deliver(
  ctx: Context,
  g: Goal,
  w: World,
  signal: AbortSignal,
) {
  const o = g.order!;
  const request = requestFor(g);
  if (
    !g.confirmed ||
    !ctx.cfg.chest ||
    w.world !== o.chest.world ||
    w.dimension !== o.chest.dimension ||
    !inside(o.chest.at, ctx.cfg.zone, w.dimension) ||
    ctx.cfg.chest.world !== o.chest.world ||
    ctx.cfg.chest.dimension !== o.chest.dimension ||
    distance(ctx.cfg.chest.at, o.chest.at) !== 0
  )
    throw Error("待核对 · 交付箱或作业区配置已变更");
  let path = "receipt";
  if (!o.attempted) {
    if (
      distance(w.at, o.chest.at) > 3 &&
      ctx.skills.exploration &&
      ctx.skills.exploration.needsSurvey(o.chest.at, false)
    )
      await ctx.skills.exploration.approach(
        g.id,
        o.chest.at,
        true,
        ctx.skills.idleFor(g.id),
        signal,
      );
    else if (distance(w.at, o.chest.at) > 3)
      await ctx.skills.run(
        { id: "moveTo", args: { at: o.chest.at } },
        signal,
        true,
        g.id,
      );
    signal.throwIfAborted();
    if (o.count !== request.count || ctx.dialogue?.awaitingDecision(g))
      throw Error("重新核对订单修订");
    if (ctx.dialogue?.stockReserved(g))
      throw Error("待交付 · 现货已由其他任务占用");
    if (ctx.cfg.SELF_CARE) {
      await ctx.skills.confirmTransfer(g.id, signal);
      if (
        o.count !== request.count ||
        ctx.dialogue?.awaitingDecision(g) ||
        ctx.dialogue?.stockReserved(g)
      )
        throw Error("重新核对订单修订");
    }
    const prepared: Goal = { ...g, order: { ...o, attempted: true } };
    ctx.store.ledger.begin(
      g.id,
      "order.deposit",
      request,
      { deposits: o.count },
      (id) => {
        prepared.receiptAction = id;
        ctx.store.save(prepared);
      },
    );
    Object.assign(g, prepared);
    path = "deliver";
  }
  const raw = await bridge(ctx.cfg, path, request, signal);
  signal.throwIfAborted();
  const { status } = z.object({ status: z.string() }).parse(raw);
  if (
    path === "deliver" &&
    ["full", "unavailable", "short", "stock_changed"].includes(status)
  ) {
    settleDelivery(ctx, g);
    if (status === "stock_changed") throw Error("重新核对订单修订");
    throw Error(
      status === "full"
        ? "待交付 · 请腾出交付箱后恢复"
        : "待交付 · 请检查箱子、距离和背包后恢复",
    );
  }
  settleDelivery(ctx, g, verifyReceipt(g, raw));
}
