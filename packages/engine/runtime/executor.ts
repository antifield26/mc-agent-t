import { setTimeout as delay } from "node:timers/promises";
import {
  parseAction,
  type Action,
  type Goal,
  type Status,
  type World,
} from "../contracts.ts";
import { next, site } from "../cognition/planner.ts";
import { recipes } from "../cognition/recipes.ts";
import { collectionBlocked, pathUnavailable } from "../cognition/collection.ts";
import type { Scheduler } from "./scheduler.ts";
import { bridge, deliver } from "./orders.ts";
type ExecutionContext = Pick<
  Scheduler,
  | "cfg"
  | "adapter"
  | "store"
  | "skills"
  | "library"
  | "emergency"
  | "dialogue"
  | "patrol"
> & {
  state: (g: Goal, state: Status, reason: string) => void;
  yieldOrder?: () => boolean;
  mayReport: () => boolean;
};
const reason = (e: unknown) =>
  e instanceof Error ? e.message : "Execution failed";
export async function executeGoal(
  ctx: ExecutionContext,
  g: Goal,
  initial: World,
  parent: AbortSignal,
) {
  let tick = Date.now();
  const charge = () => {
    const now = Date.now();
    g.elapsed += now - tick;
    tick = now;
  };
  const signal = AbortSignal.any([
    parent,
    AbortSignal.timeout(Math.max(1, ctx.cfg.GOAL_TIMEOUT_MS - g.elapsed)),
  ]);
  ctx.state(g, "running", "");
  let failures = 0;
  let feedback = "";
  const skip: World["at"][] = [];
  if (initial.online) {
    for (const block of initial.blocks
      .filter((b) =>
        [
          "oak_log",
          "stone",
          "iron_ore",
          "coal_ore",
          "sweet_berry_bush",
        ].includes(b.name),
      )
      .slice(0, 8)) {
      const id = JSON.stringify([
        initial.world,
        initial.dimension,
        block.name,
        block.at,
      ]);
      ctx.store.remember(
        {
          world: initial.world,
          dimension: initial.dimension,
          at: block.at,
          label: block.name,
          kind: "semantic",
          confidence: 0.95,
          importance: 0.5,
        },
        id,
      );
    }
  }
  try {
    if (
      g.world !== initial.world ||
      (g.dimension && g.dimension !== initial.dimension)
    )
      throw Error("World or dimension changed");
    g.dimension = initial.dimension;
    if (!g.order && !g.steps && !ctx.store.get("replay/" + g.id, false)) {
      ctx.store.set("replay/" + g.id, {
        at: initial.at,
        world: initial.world,
        dimension: initial.dimension,
        health: initial.health,
        food: initial.food,
        inventory: initial.inventory,
        equipment: initial.equipment,
        blocks: initial.blocks,
        entities: initial.entities,
      });
    }
    if (!g.dialogue && !g.steps && !g.learned) {
      const revision = ctx.library.applicable(g, initial);
      if (revision) {
        g.learned = { name: revision.name, version: revision.version };
        ctx.store.log("library.applied", g.learned, g.id);
      }
    }
    if (g.intent.kind === "base" && !g.anchor)
      g.anchor = site(ctx.adapter, initial, ctx.cfg.zone);
    ctx.store.save(g);
    while (true) {
      signal.throwIfAborted();
      ctx.skills.recover(g);
      const w = ctx.adapter.snapshot();
      if (w.online) g.lastAt = w.at;
      if (!w.online || w.dimension !== g.dimension)
        throw Error("World session changed");
      const i = g.intent;
      if (ctx.dialogue.awaitingDecision(g)) {
        ctx.state(g, "queued", "等待核对下单人新消息");
        break;
      }
      if (g.order?.stockTarget && !g.order.attempted && i.kind === "obtain") {
        const target = g.order.stockTarget;
        const seen = (await bridge(
          ctx.cfg,
          "capacity",
          { ...g.order.chest, item: g.order.item },
          signal,
        )) as { status?: string; stock?: number };
        signal.throwIfAborted();
        if (target !== g.order.stockTarget || ctx.dialogue.awaitingDecision(g))
          continue;
        if (
          seen.status !== "observed" ||
          typeof seen.stock !== "number" ||
          !Number.isSafeInteger(seen.stock) ||
          seen.stock < 0
        )
          throw Error("待核对 · 共用箱库存未知");
        g.order.stockObserved = seen.stock;
        if (seen.stock >= target) {
          ctx.state(
            g,
            "succeeded",
            "已实测共用箱库存 " + seen.stock + "，备货目标已满足",
          );
          break;
        }
        g.order.count = i.count = target - seen.stock;
        ctx.store.save(g);
      }
      if (g.inspectRoute) {
        const route = ctx.cfg.patrol?.routes.find(
          (r) => r.name === g.inspectRoute!.name,
        );
        if (
          !route ||
          ctx.patrol.mode() !== "active" ||
          ctx.cfg.patrol?.zone.dimension !== w.dimension
        )
          throw Error("待核对 · 路段职责已变更");
        const at = route.points[g.inspectRoute.readings.length];
        if (!at) {
          const dark = g.inspectRoute.readings.filter(
            (x) => x.light < ctx.cfg.patrol!.minLight,
          );
          ctx.state(
            g,
            "succeeded",
            route.name +
              " 已测 " +
              route.points.length +
              " 格，偏暗 " +
              dark.length +
              " 处",
          );
          break;
        }
        if (Math.hypot(w.at.x - at.x, w.at.y - at.y, w.at.z - at.z) > 4) {
          if (!ctx.adapter.observedPath?.(at, true))
            throw Error("待核对 · 未确认到测光点的通路");
          await ctx.skills.run(
            { id: "moveTo", args: { at } },
            signal,
            true,
            g.id,
          );
        }
        const observation = (await bridge(
          ctx.cfg,
          "light",
          { world: w.world, dimension: w.dimension, at },
          signal,
        )) as { status: string; light: number };
        signal.throwIfAborted();
        if (
          observation.status !== "observed" ||
          !Number.isInteger(observation.light) ||
          observation.light < 0 ||
          observation.light > 15
        )
          throw Error("待核对 · 路段照度未知");
        g.inspectRoute.readings.push({ at, light: observation.light });
        ctx.store.save(g);
        continue;
      }
      const crafted =
        g.dialogue?.fresh && i.kind === "obtain"
          ? Number(
              ctx.store.db
                .prepare(
                  "SELECT count(*) AS n FROM actions WHERE goal=? AND kind='skill' AND state='verified' AND json_extract(evidence,'$.action.id')='craftItem' AND json_extract(evidence,'$.action.args.item')=?",
                )
                .get(g.id, i.item)?.n,
            ) * (recipes[i.item]?.makes ?? 1)
          : undefined;
      if (g.order && !g.order.attempted) {
        const available = Math.min(
          g.order.count,
          w.inventory[g.order.item] ?? 0,
          crafted ?? Infinity,
        );
        if (available !== g.order.progress) {
          g.order.progress = available;
          ctx.store.save(g);
        }
      }
      if (g.order && !g.order.attempted && ctx.yieldOrder?.()) {
        ctx.state(g, "queued", "紧迫协助结束后续办");
        break;
      }
      if (
        g.order &&
        (g.order.attempted || g.order.progress === g.order.count)
      ) {
        try {
          await deliver(ctx, g, w, signal);
        } catch (error) {
          signal.throwIfAborted();
          if (reason(error) === "重新核对订单修订") continue;
          if (!g.order.attempted || /待核对/.test(reason(error))) throw error;
          await deliver(ctx, g, w, signal);
        }
        ctx.state(g, "succeeded", "已核实整单入箱");
        break;
      }
      const routine =
        i.kind === "routine"
          ? ctx.library.load(i.name, i.version, g.pinnedRoutine)
          : g.learned
            ? ctx.library.load(g.learned.name, g.learned.version, true)
            : undefined;
      const preferenceKey = JSON.stringify([
        "preferred-tool",
        w.world,
        g.actor,
      ]);
      const original = g.learned
        ? next(g, w, ctx.adapter, ctx.cfg.zone)
        : undefined;
      const plan =
        original && ("done" in original || !routine?.[g.steps])
          ? original
          : routine
            ? routine[g.steps]
              ? { action: routine[g.steps] }
              : { done: "Routine verified" }
            : next(
                g,
                w,
                ctx.adapter,
                ctx.cfg.zone,
                ctx.store.get<string | undefined>(preferenceKey, undefined),
                skip,
                g.dialogue
                  ? {
                      craft:
                        crafted !== undefined &&
                        i.kind === "obtain" &&
                        crafted < i.count,
                      requireStation:
                        !!ctx.cfg.pilot || !!ctx.cfg.patrol?.provision?.table,
                      table:
                        ctx.cfg.pilot?.workstations.find(
                          (x) =>
                            x.block === "crafting_table" &&
                            ctx.adapter.blockAt(x.at) === "crafting_table",
                        )?.at ?? ctx.cfg.patrol?.provision?.table,
                    }
                  : undefined,
              );
      if ("done" in plan) {
        feedback = feedback || plan.done;
        const at = g.anchor ?? w.at;
        if (i.kind === "prefer_tool") ctx.store.set(preferenceKey, i.item);
        ctx.store.remember(
          {
            kind:
              i.kind === "prefer_tool"
                ? "player"
                : i.kind === "base" || i.kind === "mark"
                  ? "spatial"
                  : "episodic",
            label:
              i.kind === "base" ? "基地" : i.kind === "mark" ? i.label : g.text,
            dimension: w.dimension,
            world: w.world,
            at,
            confidence: 1,
            importance: i.kind === "base" ? 1 : 0.65,
          },
          i.kind === "prefer_tool" ? preferenceKey : undefined,
        );
        if (g.actor !== "operator" && g.actor !== "autonomy")
          ctx.store.remember({
            kind: "player",
            label: g.actor + " · " + g.text,
            world: w.world,
            dimension: w.dimension,
            at: w.at,
            confidence: 1,
            importance: 0.55,
          });
        ctx.state(g, "succeeded", feedback);
        break;
      }
      if (g.steps >= ctx.cfg.MAX_STEPS || g.elapsed >= ctx.cfg.GOAL_TIMEOUT_MS)
        throw Error("Task budget reached");
      const plannedCount = i.kind === "obtain" ? i.count : undefined;
      const action = plan.action as Action;
      if (action.id === "stopAllActions") {
        await ctx.skills.run(action, signal, g.confirmed, g.id);
        g.steps++;
        ctx.state(g, "succeeded", "Stopped");
        ctx.emergency();
        break;
      }
      try {
        if (
          g.order &&
          action.id === "collectBlock" &&
          ctx.skills.exploration?.needsSurvey(
            action.args.at,
            true,
            g.order.progress > 0,
          )
        ) {
          g.surveyTarget = action.args.at;
          ctx.store.save(g);
          await ctx.skills.exploration.approach(
            g.id,
            action.args.at,
            g.order.progress > 0,
            ctx.skills.idleFor(g.id),
            signal,
          );
          delete g.surveyTarget;
        }
        const result = await ctx.skills.run(
          action,
          signal,
          g.confirmed,
          g.id,
          undefined,
          g.dialogue || g.order
            ? async () => {
                if (g.dialogue && action.id === "craftItem")
                  await ctx.dialogue.confirmCraftInventory(
                    action.args.item,
                    signal,
                  );
                return () => {
                  if (
                    (g.intent.kind === "obtain" &&
                      g.intent.count !== plannedCount) ||
                    ctx.dialogue.awaitingDecision(g)
                  )
                    throw Error("重新核对订单修订");
                };
              }
            : undefined,
        );
        signal.throwIfAborted();
        g.steps++;
        delete g.actionCheckpoint;
        failures = 0;
        charge();
        if (i.kind === "single")
          feedback = JSON.stringify(result).slice(0, 164);
        ctx.store.save(g);
      } catch (e) {
        signal.throwIfAborted();
        if (reason(e) === "重新核对订单修订") continue;
        if (
          g.actionCheckpoint ||
          ctx.store.ledger.pending(g.id).some((r) => r.kind === "skill")
        )
          throw Error("待核对 · 原动作尚未核实");
        if (g.learned) {
          delete g.learned;
          ctx.store.save(g);
          continue;
        }
        const replan =
          ["collectBlock", "moveTo", "findBlock"].includes(action.id) ||
          ((i.kind === "obtain" || i.kind === "base") &&
            ["craftItem", "placeBlock"].includes(action.id));
        if (++failures > 2 || !replan) throw e;
        if (
          action.id === "collectBlock" &&
          (pathUnavailable(reason(e)) || /no path/i.test(reason(e)))
        )
          skip.push(action.args.at);
        ctx.store.log(
          "goal.replan",
          { reason: reason(e), attempt: failures },
          g.id,
        );
        await delay(250, undefined, { signal });
      }
    }
  } catch (e) {
    if (g.state === "running") {
      const blocked =
        g.order && !g.order.attempted && collectionBlocked(reason(e));
      ctx.state(
        g,
        g.actionCheckpoint ||
          /待核对|探路|原路口/.test(reason(e)) ||
          (g.order &&
            (blocked || g.order.attempted || /待交付|待核对/.test(reason(e))))
          ? "paused"
          : "failed",
        blocked ? "待采集 · 请在作业区备好可接近的原料，再恢复原单" : reason(e),
      );
      ctx.store.remember({
        world: initial.world,
        dimension: initial.dimension,
        at: initial.at,
        label: g.text + " · " + reason(e),
        kind: "episodic",
        confidence: 1,
        importance: 0.65,
      });
    }
  } finally {
    charge();
    ctx.store.save(g);
    if (
      (g.state === "succeeded" || g.state === "failed") &&
      !g.order &&
      !g.dialogue &&
      ctx.mayReport() &&
      ctx.adapter.snapshot().online
    ) {
      const msg = (g.state === "succeeded" ? "完成 · " : "失败 · ") + g.reason;
      try {
        await ctx.skills.run(
          parseAction("chat", {
            text: msg.slice(0, 178).replace(/[\r\n]/g, " "),
          }),
          signal,
          false,
          g.id,
        );
      } catch {
        ctx.store.log("feedback.undelivered", { state: g.state }, g.id);
      }
    }
  }
}
