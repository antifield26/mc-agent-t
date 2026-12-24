import { setTimeout as delay } from "node:timers/promises";
import {
  schemas,
  parseAction,
  inside,
  distance,
  drop,
  foods,
  edibleCount,
  isAir,
  same,
  type Action,
  type ActionObservation,
  type BeforeWrite,
  type BerryPickup,
  type ClearingBlock,
  type MinecraftAdapter,
  type Pos,
  type World,
  type Zone,
  type SkillId,
} from "../contracts.ts";
import { routeCost } from "../cognition/guide-path.ts";
import { charges } from "../memory/action-ledger.ts";
import {
  baseline,
  mealConfirmed,
  observedCancelledDig,
  observedEffect,
  type Evidence,
} from "./action-recovery.ts";
import { placeable, recipes } from "../cognition/recipes.ts";
import { near } from "../cognition/planner.ts";
import type { FarmShift } from "./farm-shift.ts";
import type { Store } from "../memory/store.ts";
import type { PlannedStep, RoadView, Spatial } from "./spatial.ts";

// The caller can resample the world before dispatch. Once a ticket exists,
// any failure still needs the normal failure record and reconciliation.
export class DispatchDeferred extends Error {}
export class StepOriginChanged extends DispatchDeferred {}

export const edits = new Set<SkillId>([
  "collectBlock",
  "clearShelterBlock",
  "placeBlock",
  "smeltIron",
]);
const descriptions: Record<SkillId, string> = {
  getStatus: "读取生命、位置与饥饿值",
  getInventory: "读取最新库存",
  observeWorld: "观察已加载的方块与实体",
  moveTo: "寻路至指定坐标附近",
  followPlayer: "在限定时间内跟随可见玩家",
  findBlock: "在已加载区域查找方块",
  collectBlock: "采集指定方块并拾取掉落物",
  clearShelterBlock: "按庇护所委托授权清理施工格",
  craftItem: "根据配方合成一批物品",
  equipItem: "将背包中的物品装备到主手",
  eatFood: "食用可用食物",
  placeBlock: "在空位放置允许的方块",
  smeltIron: "使用空熔炉冶炼一份铁锭",
  chat: "发送普通聊天文本",
  stopAllActions: "中止进行中的动作",
};
export type ShelterWork = {
  buildZone: Zone;
  supplyZone: Zone;
  clearingRemaining: number;
  clearingBlocks: readonly ClearingBlock[];
};
export class Registry {
  adapter: MinecraftAdapter;
  store: Store;
  zone?: Zone;
  confirmSession?: (
    signal: AbortSignal,
    goal?: string,
    action?: Action,
  ) => Promise<void | import("./session.ts").Presence>;
  mayDispatch: () => boolean = () => true;
  getGoal?: (id: string) => import("../contracts.ts").Goal | undefined;
  exploration?: import("./exploration.ts").Exploration;
  spatial?: Spatial;
  idleFor: (goal: string) => boolean = () => true;
  requestPermit?: (
    a: Action,
    signal: AbortSignal,
    goal: string,
  ) => Promise<void>;
  authorize?: (action: Action, goal: string) => void;
  beforeAction?: (
    action: Action | undefined,
    world: World,
    goal: string,
  ) => void;
  shortPath?: (action: Action, world: World, goal: string) => Pos[] | undefined;
  pickupPath?: (
    world: World,
    goal: string,
    drop: Pos,
    spent: number,
  ) => Pos[] | undefined;
  // Transfers do not go through adapter.act. Use the same post-await
  // safety fence before creating a new deposit or gift ticket.
  async confirmTransfer(id: string, signal: AbortSignal) {
    await this.confirmSession?.(signal, id);
    signal.throwIfAborted();
    const live = this.adapter.snapshot();
    if (!live.online || !this.mayDispatch())
      throw Error("等待已认证玩家与角色就绪");
    this.beforeAction?.(undefined, live, id);
    signal.throwIfAborted();
  }
  // Stock polls may close a batch without a dispatch. Apply the same
  // evidence rule there as when the scheduler resumes an interrupted goal.
  reviewInterrupted(goal: string) {
    for (const row of this.store.ledger.pending(goal)) {
      if (row.kind !== "skill") continue;
      const e = row.evidence as Evidence;
      if (this.mayDispatch()) {
        if (observedEffect(this.adapter, e)) {
          this.store.ledger.finish(row.id);
          continue;
        }
        if (observedCancelledDig(this.adapter, e)) {
          this.store.ledger.finish(row.id, 0);
          continue;
        }
      }
      return "待核对 · 缺少原动作的现场及物资证据 " + row.id;
    }
  }
  settleObserved(goal: string) {
    for (const record of this.store.ledger
      .pending(goal)
      .filter((r) => r.kind === "skill")) {
      if (!observedEffect(this.adapter, record.evidence as Evidence))
        throw Error("待核对 · 未确认原动作 " + record.id);
      this.store.ledger.finish(record.id);
    }
  }
  recover(goal: import("../contracts.ts").Goal) {
    const checkpoint = goal.actionCheckpoint;
    if (!checkpoint) return;
    const row = this.store.db
      .prepare("SELECT kind,state,evidence FROM actions WHERE id=? AND goal=?")
      .get(checkpoint.id, goal.id);
    if (!row) throw Error("待核对 · 缺少原动作记录");
    if (row.state === "pending") {
      const evidence = JSON.parse(String(row.evidence)) as Evidence;
      if (observedCancelledDig(this.adapter, evidence)) {
        this.store.ledger.atomic(() => {
          this.store.ledger.finish(checkpoint.id, 0);
          delete goal.actionCheckpoint;
          this.store.save(goal);
        });
        return;
      }
      if (!observedEffect(this.adapter, evidence))
        throw Error("待核对 · 原动作缺少现场或物资证据 " + checkpoint.id);
      this.store.ledger.atomic(() => {
        this.store.ledger.finish(checkpoint.id);
        this.store.log(
          "skill.ok",
          { ...evidence.action, recovered: true, action: checkpoint.id },
          goal.id,
        );
      });
    }
    if (goal.steps === checkpoint.step) goal.steps++;
    delete goal.actionCheckpoint;
    this.store.save(goal);
  }
  private locked = false;
  // The dispatch ticket opens immediately before the dig and closes only once
  // both the changed block and the inventory gain have been verified.
  isCollecting(goal: string) {
    return (
      this.locked &&
      this.store.ledger
        .pending(goal)
        .some(
          (p) =>
            p.kind === "skill" &&
            (p.evidence as Evidence).action?.id === "collectBlock",
        )
    );
  }
  constructor(adapter: MinecraftAdapter, store: Store, zone?: Zone) {
    this.adapter = adapter;
    this.store = store;
    this.zone = zone;
  }
  list() {
    const off = this.store.get<SkillId[]>("disabled", []);
    return (Object.keys(schemas) as SkillId[]).map((id) => ({
      id,
      version: 1,
      description: descriptions[id],
      timeoutMs: id === "followPlayer" ? 35000 : 45000,
      enabled: !off.includes(id),
      parameters: schemas[id].toJSONSchema(),
    }));
  }
  enable(id: SkillId, on: boolean) {
    if (!(id in schemas) || id === "stopAllActions")
      throw Error("Protected or unknown skill");
    const off = new Set(this.store.get<SkillId[]>("disabled", []));
    if (on) off.delete(id);
    else off.add(id);
    this.store.set("disabled", [...off]);
    this.store.events.emit("change", "skills");
  }
  async walk(
    from: Pos,
    to: Pos,
    signal: AbortSignal,
    goal: string,
    view?: RoadView,
    useHint = true,
  ) {
    if (this.spatial && !view) throw Error("缺少本次相邻移动的现场与授权");
    const plan: PlannedStep | undefined = view && { from, view, useHint };
    await this.run(
      { id: "moveTo", args: { at: to, exact: true, adjacentOnly: true } },
      signal,
      true,
      goal,
      undefined,
      undefined,
      plan,
    );
    return plan?.verified;
  }
  async run(
    raw: Action,
    parent: AbortSignal,
    confirmed: boolean,
    goal = "",
    shelter?: ShelterWork,
    beforeWrite?: BeforeWrite,
    step?: PlannedStep,
  ) {
    return this.perform(
      raw,
      parent,
      confirmed,
      goal,
      shelter,
      beforeWrite,
      step,
    );
  }
  // The sole exception to the ordinary danger veto is an internal,
  // one-cell step checked again after the async presence fence. No request
  // field, model output or serialized skill can opt in to this path.
  async careStep(
    at: Pos,
    signal: AbortSignal,
    check: (w: World, sample?: import("./session.ts").Presence) => void,
  ) {
    return this.perform(
      { id: "moveTo", args: { at, exact: true, adjacentOnly: true } },
      signal,
      true,
      "",
      undefined,
      undefined,
      undefined,
      check,
    );
  }
  // This internal entry point deliberately accepts no skill, goal, recipe,
  // item or movement mode from a caller. A farm permit cannot authorize run().
  async farmCare(
    farm: FarmShift,
    at: Pos | undefined,
    signal: AbortSignal,
    check: (w: World, sample?: import("./session.ts").Presence) => void,
  ) {
    const action: Action = at
      ? { id: "moveTo", args: { at, exact: true, adjacentOnly: true } }
      : { id: "eatFood", args: {} };
    return this.perform(
      action,
      signal,
      true,
      "",
      undefined,
      undefined,
      undefined,
      check,
      farm,
    );
  }
  // Only the controller can request this one observed edge. The second
  // check runs inside the skill lock after a fresh server observation.
  async retreatStep(farm: FarmShift, at: Pos, signal: AbortSignal) {
    return this.perform(
      { id: "moveTo", args: { at, exact: true, adjacentOnly: true } },
      signal,
      true,
      "",
      undefined,
      undefined,
      undefined,
      (w, s) => farm.authorizeRetreat(at, w, s),
      farm,
      true,
    );
  }
  private async perform(
    raw: Action,
    parent: AbortSignal,
    confirmed: boolean,
    goal: string,
    shelter?: ShelterWork,
    beforeWrite?: BeforeWrite,
    step?: PlannedStep,
    care?: (w: World, sample?: import("./session.ts").Presence) => void,
    farm?: FarmShift,
    retreat = false,
  ) {
    const allowed = () => (farm ? farm.allowed() : this.mayDispatch());
    const a = parseAction(raw.id, raw.args);
    parent.throwIfAborted();
    if (!allowed()) throw Error("等待已认证玩家与角色就绪");
    if (this.locked) throw Error("Game controls are locked");
    if (this.store.get<string[]>("disabled", []).includes(a.id))
      throw Error("Skill disabled");
    this.locked = true;
    const signal = AbortSignal.any([
      parent,
      AbortSignal.timeout(a.id === "followPlayer" ? 35000 : 45000),
    ]);
    const owner = this.getGoal?.(goal);
    const ordinary =
      owner &&
      !owner.order &&
      !owner.restock &&
      !owner.maintenance &&
      !owner.shelter &&
      !owner.guide &&
      !owner.assistance;
    let ticket: string | undefined, evidence: Evidence | undefined;
    let interrupt: (() => void) | undefined;
    let delivery: ReturnType<Spatial["trackDelivery"]>;
    try {
      const presence = farm
        ? retreat
          ? await farm.confirmRetreat(signal)
          : await farm.confirm(signal)
        : await this.confirmSession?.(signal, goal, a);
      signal.throwIfAborted();
      const w = this.adapter.snapshot();
      if (!w.online) throw Error("Offline");
      if (!allowed()) throw Error("等待已认证玩家与角色就绪");
      if (this.store.get<string[]>("disabled", []).includes(a.id))
        throw Error("Skill disabled");
      if (care) care(w, presence ?? undefined);
      else this.beforeAction?.(a, w, goal);
      signal.throwIfAborted();
      if (step && !same(step.from, w.at))
        throw new StepOriginChanged("待核对 · 移动前起点已变化");
      this.pre(a, w, confirmed, shelter, !!care);
      this.authorize?.(a, goal);
      const route = !care && goal ? this.shortPath?.(a, w, goal) : undefined;
      const ground =
        step && a.id === "moveTo"
          ? this.spatial?.before(step, w, a.args.at)
          : undefined;
      const book = (live: World, dispatch?: () => void) => {
        if (ticket || !goal) {
          dispatch?.();
          return;
        }
        for (const p of this.store.ledger
          .pending(goal)
          .filter((p) => p.kind === "skill")) {
          if (observedEffect(this.adapter, p.evidence as Evidence))
            this.store.ledger.finish(p.id);
          else throw Error("待核对 · 上一动作尚未取得现场证据");
        }
        evidence = baseline(this.adapter, a, live);
        ticket = this.store.ledger.begin(
          goal,
          owner?.guide ? "guide.move" : "skill",
          evidence,
          charges(a, owner?.maintenance?.kind === "road"),
          (id) => {
            dispatch?.();
            // Shelter writes already have their own two-sided journal and
            // never pass through the ordinary executioner's recover().
            if (ordinary || (owner?.dialogue && !owner.shelter)) {
              owner.actionCheckpoint = { id, step: owner.steps };
              this.store.save(owner);
            }
          },
        );
      };
      const aborted = new Promise<never>((_, reject) => {
        interrupt = () => reject(Error("Action interrupted or timed out"));
        signal.addEventListener("abort", interrupt, { once: true });
      });
      const read = [
        "getInventory",
        "getStatus",
        "observeWorld",
        "findBlock",
      ].includes(a.id);
      const guard: BeforeWrite | undefined =
        beforeWrite || this.confirmSession || goal.length > 0 || farm
          ? async () => {
              const current = farm
                ? await farm.confirm(signal)
                : await this.confirmSession?.(signal);
              const commit = await beforeWrite?.(signal);
              await this.requestPermit?.(a, signal, goal);
              return () => {
                signal.throwIfAborted();
                if (!allowed()) throw Error("等待已认证玩家与角色就绪");
                const live = this.adapter.snapshot();
                if (!live.online) throw Error("Offline");
                if (this.store.get<string[]>("disabled", []).includes(a.id))
                  throw Error("Skill disabled");
                if (farm && a.id === "eatFood")
                  care!(live, current ?? undefined);
                else this.beforeAction?.(a, live, goal);
                signal.throwIfAborted();
                this.pre(a, live, confirmed, shelter);
                this.authorize?.(a, goal);
                book(live, commit);
              };
            }
          : undefined;
      if (owner?.guide && a.id === "moveTo") book(w);
      if (
        ordinary &&
        ["eatFood", "equipItem", "followPlayer", "moveTo"].includes(a.id)
      )
        book(w);
      if (
        a.id === "moveTo" &&
        !a.args.adjacentOnly &&
        (owner?.order || owner?.restock)
      )
        delivery = this.spatial?.trackDelivery(w, a.args.at);
      let pickup: BerryPickup | undefined;
      if (route) {
        // Normal pathfinding may take a long detour to a nearby target.
        // Stay inside the measured short path while rations are low.
        const follow = async (path: Pos[], locate?: () => Pos | undefined) => {
          for (let i = 1; i < path.length; i++) {
            const at = path[i],
              move: Action = {
                id: "moveTo",
                args: { at, exact: true, adjacentOnly: true },
              };
            await this.confirmSession?.(signal, goal, move);
            signal.throwIfAborted();
            if (locate && !locate()) return;
            const live = this.adapter.snapshot();
            if (
              !live.online ||
              !this.mayDispatch() ||
              !same(live.at, path[i - 1]) ||
              (locate &&
                live.entities.some(
                  (e) =>
                    same(e.at, at) &&
                    !(e.name === "item" && e.kind === "other"),
                )) ||
              this.store.get<string[]>("disabled", []).includes("moveTo") ||
              !this.spatial?.view(live, "supply", 0)?.map.step(live.at, at)
            )
              throw Error("近程通路已变化");
            this.beforeAction?.(move, live, goal);
            this.pre(move, live, confirmed);
            this.authorize?.(move, goal);
            await Promise.race([this.adapter.act(move, signal), aborted]);
            signal.throwIfAborted();
            this.verify(move, live, this.adapter.snapshot());
          }
        };
        await follow(route);
        if (
          a.id === "collectBlock" &&
          a.args.block === "sweet_berry_bush" &&
          owner?.maintenance?.forage
        ) {
          pickup = async (locate) => {
            if (!ticket || !evidence) return;
            const live = this.adapter.snapshot(),
              point = locate();
            if (!point || !same(live.at, route[route.length - 1])) return;
            const path = this.pickupPath?.(live, goal, point, routeCost(route));
            if (path) await follow(path, locate);
          };
        }
      }
      const observation =
        !read && !(route && a.id === "moveTo")
          ? await Promise.race([
              this.adapter.act(a, signal, !!shelter, guard, !!route, pickup),
              aborted,
            ])
          : undefined;
      signal.throwIfAborted();
      const after = read ? w : this.adapter.snapshot();
      if (!after.online) throw Error("Session ended");
      const result = this.verify(a, w, after, observation?.meal);
      if (step && ground && a.id === "moveTo")
        this.spatial?.after(step, after, a.args.at, ground);
      // A block update can arrive before the hotbar debit. Starting
      // another recipe in that gap can leave materials on the cursor.
      if (ticket && evidence && (edits.has(a.id) || a.id === "craftItem")) {
        for (
          let ticks = 0;
          ticks < 15 && !observedEffect(this.adapter, evidence);
          ticks++
        )
          await delay(100, undefined, { signal });
        if (!observedEffect(this.adapter, evidence))
          throw Error("待核对 · 动作后的现场与物资变化不一致");
      }
      this.store.ledger.atomic(() => {
        delivery?.finish(after);
        if (ticket) this.store.ledger.finish(ticket);
        this.store.log(
          "skill.ok",
          {
            id: a.id,
            args: a.args,
            result,
            action: ticket,
            meal: observation?.meal,
          },
          goal,
        );
      });
      return result;
    } catch (e) {
      if (ticket && signal.aborted && ordinary && a.id === "moveTo") {
        // A movement has no inventory or world write to reconcile. Replan
        // from the next measured position, without crediting a completed step.
        this.store.ledger.atomic(() => {
          this.store.ledger.finish(ticket!, 0);
          if (owner.actionCheckpoint?.id === ticket) {
            delete owner.actionCheckpoint;
            this.store.save(owner);
          }
        });
      }
      if (ticket && signal.aborted && a.id === "collectBlock") {
        this.store.db
          .prepare(
            "UPDATE actions SET evidence=json_set(evidence,'$.cancelledDigAt',?) WHERE id=? AND state='pending'",
          )
          .run(Date.now(), ticket);
      }
      this.store.log(
        !ticket && e instanceof DispatchDeferred
          ? "skill.deferred"
          : "skill.fail",
        {
          id: a.id,
          args: a.args,
          at: this.adapter.snapshot().at,
          reason: e instanceof Error ? e.message : "Skill failed",
        },
        goal,
      );
      throw e;
    } finally {
      delivery?.close();
      if (interrupt) signal.removeEventListener("abort", interrupt);
      this.locked = false;
    }
  }
  private pre(
    a: Action,
    w: World,
    confirmed: boolean,
    shelter?: ShelterWork,
    care = false,
  ) {
    if (
      w.danger &&
      !(care && a.id === "moveTo" && a.args.adjacentOnly && a.args.exact) &&
      ![
        "stopAllActions",
        "getInventory",
        "observeWorld",
        "getStatus",
        "chat",
        "eatFood",
      ].includes(a.id)
    )
      throw Error("Danger near agent");
    if (
      this.zone?.circle &&
      (!inside(w.at, this.zone, w.dimension) ||
        ("at" in a.args && !inside(a.args.at, this.zone, w.dimension)))
    )
      throw Error("超出出生圈授权");
    if (
      edits.has(a.id) &&
      (!confirmed || !this.zone || w.dimension !== this.zone.dimension)
    )
      throw Error("Confirmed work zone required");
    if (
      (a.id === "placeBlock" ||
        a.id === "collectBlock" ||
        a.id === "clearShelterBlock") &&
      !inside(a.args.at, this.zone, w.dimension)
    )
      throw Error("Outside work zone");
    if (
      shelter &&
      (a.id === "collectBlock" || a.id === "placeBlock") &&
      !inside(
        a.args.at,
        a.id === "collectBlock" ? shelter.supplyZone : shelter.buildZone,
        w.dimension,
      )
    )
      throw Error("Outside authorized shelter area");
    if (
      a.id === "clearShelterBlock" &&
      (!shelter ||
        shelter.clearingRemaining <= 0 ||
        !shelter.clearingBlocks.includes(a.args.block) ||
        !inside(a.args.at, shelter.buildZone, w.dimension) ||
        this.adapter.blockAt(a.args.at) !== a.args.block)
    )
      throw Error("Clearing not authorized or target changed");
    if (
      a.id === "placeBlock" &&
      (!placeable.has(a.args.item) ||
        (a.args.facing && (a.args.item !== "oak_door" || !shelter)) ||
        !w.inventory[a.args.item] ||
        !isAir(this.adapter.blockAt(a.args.at)))
    )
      throw Error("Placement unavailable");
    if (a.id === "placeBlock" && a.args.item === "oak_door") {
      const top = { ...a.args.at, y: a.args.at.y + 1 };
      if (
        !inside(top, this.zone, w.dimension) ||
        (shelter && !inside(top, shelter.buildZone, w.dimension)) ||
        !isAir(this.adapter.blockAt(top))
      )
        throw Error("Door requires two authorized empty blocks");
    }
    if (
      a.id === "collectBlock" &&
      this.adapter.blockAt(a.args.at) !== a.args.block
    )
      throw Error("Resource no longer observed");
    if (
      a.id === "craftItem" &&
      a.args.table &&
      (!inside(a.args.table, this.zone, w.dimension) ||
        this.adapter.blockAt(a.args.table) !== "crafting_table")
    )
      throw Error("Workstation unavailable");
    if (a.id === "craftItem" && !Object.hasOwn(recipes, a.args.item))
      throw Error("Recipe outside allowlist");
    if (
      a.id === "eatFood" &&
      (w.food >= 20 || !foods.some((k) => edibleCount(w, k) > 0))
    )
      throw Error("Cannot eat");
    if (
      a.id === "moveTo" &&
      a.args.adjacentOnly &&
      (!a.args.exact ||
        Math.abs(w.at.y - a.args.at.y) > 1 ||
        Math.abs(w.at.x - a.args.at.x) + Math.abs(w.at.z - a.args.at.z) !== 1)
    )
      throw Error("复查移动必须是相邻的一格");
    if (
      a.id === "moveTo" &&
      (distance(w.at, a.args.at) > 64 ||
        this.adapter.blockAt(a.args.at) === null)
    )
      throw Error("Unobserved or distant destination");
  }
  private verify(
    a: Action,
    b: World,
    w: World,
    meal?: ActionObservation["meal"],
  ): unknown {
    const gained = (k: string) => (w.inventory[k] ?? 0) > (b.inventory[k] ?? 0);
    switch (a.id) {
      case "getStatus":
        return {
          at: w.at,
          health: w.health,
          food: w.food,
          dimension: w.dimension,
        };
      case "getInventory":
        return w.inventory;
      case "observeWorld":
        return w;
      case "findBlock": {
        const at = this.adapter.find(a.args.block);
        if (!at) throw Error("No observed " + a.args.block);
        return at;
      }
      case "equipItem":
        if (w.equipment.hand === a.args.item) return a.args.item;
        break;
      case "eatFood":
        if (mealConfirmed(b, w, meal)) return w.food;
        break;
      case "collectBlock":
        if (gained(drop[a.args.block] ?? a.args.block))
          return w.inventory[drop[a.args.block] ?? a.args.block];
        break;
      case "clearShelterBlock":
        if (isAir(this.adapter.blockAt(a.args.at))) return a.args.at;
        break;
      case "placeBlock":
        if (
          this.adapter.blockAt(a.args.at) === a.args.item &&
          (a.args.item !== "oak_door" ||
            this.adapter.blockAt({ ...a.args.at, y: a.args.at.y + 1 }) ===
              "oak_door")
        ) {
          if (a.args.facing) {
            const at = a.args.at;
            const lower = this.adapter.doorAt(at);
            const upper = this.adapter.doorAt({ ...at, y: at.y + 1 });
            if (
              lower?.facing !== a.args.facing ||
              lower.half !== "lower" ||
              upper?.facing !== a.args.facing ||
              upper.half !== "upper" ||
              lower.hinge !== upper.hinge ||
              lower.open !== upper.open
            )
              break;
          }
          return a.args.at;
        }
        break;
      case "craftItem":
        if (gained(a.args.item)) return w.inventory[a.args.item];
        break;
      case "smeltIron":
        if (gained("iron_ingot")) return w.inventory.iron_ingot;
        break;
      case "moveTo":
        if (
          a.args.exact ? distance(w.at, a.args.at) === 0 : near(w.at, a.args.at)
        )
          return w.at;
        break;
      case "followPlayer":
        if (
          w.entities.some(
            (e) => e.name === a.args.player && distance(e.at, w.at) <= 4,
          )
        )
          return w.at;
        break;
      case "chat":
        return "sent";
      case "stopAllActions":
        return "stopped";
    }
    throw Error("Postcondition failed for " + a.id);
  }
}
