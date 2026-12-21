import { isDeepStrictEqual } from "node:util";
import type { Evidence } from "./action-recovery.ts";
import {
  setImmediate as yieldTurn,
  setTimeout as delay,
} from "node:timers/promises";
import {
  drop,
  isAir,
  same,
  type Action,
  type Goal,
  type Status,
  type World,
} from "../contracts.ts";
import { ProtectedSiteError } from "../cognition/assets.ts";
import { recipes } from "../cognition/recipes.ts";
import {
  checkShelterSite,
  exposedCoal,
  nextShelterAction,
  observeShelterMaterials,
  cabinNeeds,
  shelterTable,
  shelterSurvey,
  surveyCounts,
  ShelterBlocked,
  shelterCells,
  type ShelterMaterial,
  type ShelterPlan,
} from "../cognition/shelter.ts";
import {
  insufficientBudget,
  missingCoal,
  missingLogs,
  remaining,
  siteUnavailable,
} from "./camp.ts";
import type { Scheduler } from "./scheduler.ts";
import { ModelRequestError } from "../llm/provider.ts";
import {
  explicitShelterMaterial,
  type ShelterJob,
  type ShelterJournal,
} from "./shelter-job.ts";

type Context = Pick<Scheduler, "cfg" | "adapter" | "store" | "llm" | "skills">;
type WaitReason = NonNullable<ShelterJob["waiting"]>;
class ShelterWait extends Error {
  readonly kind: WaitReason;
  constructor(kind: WaitReason, message: string) {
    super(message);
    this.kind = kind;
  }
}

const progress = (job: ShelterJob) => ({
  built: job.built,
  cleared: job.clearedCells,
  skippedSupply: job.skippedSupply,
  surfaceCoal: job.review?.surfaceCoal,
});

function journal(
  ctx: Context,
  action: Action,
  w: World,
): ShelterJournal | undefined {
  const cells = [];
  switch (action.id) {
    case "placeBlock":
      if (action.args.item === "oak_door")
        cells.push({ ...action.args.at, y: action.args.at.y + 1 });
      // Both halves have to be observed when a door is placed.
      cells.push(action.args.at);
      break;
    case "clearShelterBlock":
    case "collectBlock":
      cells.push(action.args.at);
      break;
    case "craftItem":
      break;
    default:
      return;
  }
  return {
    action,
    cells: cells.map((at) => ({ at, before: ctx.adapter.blockAt(at) })),
    inventory: { ...w.inventory },
  };
}

function effect(ctx: Context, entry: ShelterJournal, w: World) {
  const { action, cells, inventory } = entry;
  const blocks = cells.map(({ at }) => ctx.adapter.blockAt(at));
  const delta = (item: string) =>
    (w.inventory[item] ?? 0) - (inventory[item] ?? 0);
  switch (action.id) {
    case "clearShelterBlock":
      return cells[0].before === action.args.block && isAir(blocks[0]);
    case "collectBlock":
      return (
        cells[0].before === action.args.block &&
        isAir(blocks[0]) &&
        delta(drop[action.args.block] ?? action.args.block) >= 1
      );
    case "craftItem": {
      const recipe = recipes[action.args.item];
      return (
        recipe &&
        delta(action.args.item) === recipe.makes &&
        Object.entries(recipe.needs).every(
          ([item, count]) => delta(item) === -count,
        )
      );
    }
    case "placeBlock": {
      if (
        !cells.every(({ before }) => isAir(before)) ||
        !blocks.every((item) => item === action.args.item) ||
        delta(action.args.item) !== -1
      )
        return false;
      if (!action.args.facing) return true;
      const lower = ctx.adapter.doorAt(action.args.at);
      const upper = ctx.adapter.doorAt({
        ...action.args.at,
        y: action.args.at.y + 1,
      });
      return (
        lower?.facing === action.args.facing &&
        lower.half === "lower" &&
        upper?.facing === action.args.facing &&
        upper.half === "upper" &&
        lower.hinge === upper.hinge &&
        lower.open === upper.open
      );
    }
    default:
      return false;
  }
}

function unchanged(ctx: Context, entry: ShelterJournal, w: World) {
  const items = new Set([
    ...Object.keys(entry.inventory),
    ...Object.keys(w.inventory),
  ]);
  return (
    entry.cells.every(
      ({ at, before }) => before !== null && before === ctx.adapter.blockAt(at),
    ) &&
    [...items].every(
      (item) => (entry.inventory[item] ?? 0) === (w.inventory[item] ?? 0),
    )
  );
}

async function waitForEffect(
  ctx: Context,
  entry: ShelterJournal,
  signal: AbortSignal,
) {
  // Minecraft can deliver the block update before updating the inventory slot.
  for (let attempt = 0; attempt <= 15; attempt++) {
    signal.throwIfAborted();
    const w = ctx.adapter.snapshot();
    if (!w.online) return false;
    if (effect(ctx, entry, w)) return true;
    if (attempt < 15) await delay(100, undefined, { signal });
  }
  return false;
}

function commit(ctx: Context, g: Goal, action: Action, recovered = false) {
  ctx.store.ledger.atomic(() => {
    ctx.skills.settleObserved(g.id);
    const job = g.shelter!;
    if (action.id === "clearShelterBlock") {
      job.cleared++;
      job.clearedCells.push(action.args.at);
    }
    if (action.id === "placeBlock" && action.args.item !== "crafting_table") {
      job.started = true;
      job.built.push({ at: action.args.at, item: action.args.item });
    }
    job.pending = undefined;
    g.steps++;
    ctx.store.save(g);
    ctx.store.log(
      "shelter.action",
      { action, planVersion: job.planSequence, recovered },
      g.id,
    );
  });
}

function assertWorld(ctx: Context, g: Goal, w: World) {
  const job = g.shelter!;
  if (
    !w.online ||
    JSON.stringify(ctx.cfg.shelter) !== JSON.stringify(job.policy) ||
    g.world !== w.world ||
    w.dimension !== job.policy.buildZone.dimension ||
    (g.dimension !== undefined && g.dimension !== w.dimension)
  )
    throw new ShelterWait("verify", "世界、维度或施工授权与原单不符");
  if (w.danger || w.health <= 6)
    throw new ShelterWait("site", "lofii 处于危险或生命值过低");
  if (w.food <= 6) throw new ShelterWait("site", "lofii 饥饿值过低");
  g.dimension ??= w.dimension;
}

async function modelDecision<T>(
  signal: AbortSignal,
  request: () => Promise<T>,
) {
  try {
    return await request();
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof ModelRequestError && !error.retryable)
      throw new ShelterWait(
        "verify",
        "模型请求被拒绝，需检查模型配置 · " + error.message,
      );
    throw new ShelterWait("model", "模型暂不可用，等恢复后重试决策");
  }
}

async function survey(ctx: Context, g: Goal, w: World, signal: AbortSignal) {
  const job = g.shelter!;
  const stats = surveyCounts();
  const search = shelterSurvey(
    ctx.adapter,
    w,
    {
      ...job.policy,
      clearingLimit: job.policy.clearingLimit - job.cleared,
    },
    stats,
    job.rejectedSites,
  );
  let until = performance.now() + 12;
  for (;;) {
    signal.throwIfAborted();
    const step = search.next();
    if (step.done) {
      signal.throwIfAborted();
      assertWorld(ctx, g, ctx.adapter.snapshot());
      if (!ctx.skills.mayDispatch())
        throw new ShelterWait("verify", "等待重新核实认证会话");
      job.survey = { ...stats, at: Date.now() };
      ctx.store.save(g);
      ctx.store.log("shelter.survey", job.survey, g.id);
      return step.value;
    }
    if (performance.now() >= until) {
      await yieldTurn(undefined, { signal });
      if (!ctx.skills.mayDispatch())
        throw new ShelterWait("verify", "等待重新核实认证会话");
      until = performance.now() + 12;
    }
  }
}

async function choosePlan(
  ctx: Context,
  g: Goal,
  w: World,
  failedMaterials: ReadonlySet<ShelterMaterial>,
  issue: string | undefined,
  signal: AbortSignal,
) {
  const job = g.shelter!;
  const required = job.requirements?.material;
  if (
    required &&
    job.started &&
    job.built.some(
      ({ item }) =>
        (item === "oak_planks" || item === "cobblestone") && item !== required,
    )
  )
    throw new ShelterWait(
      "input",
      "新材料要求与已建部分不一致，请补充能保留已建部分的要求",
    );
  const priorPlan = job.plan;
  const sites =
    job.started && priorPlan
      ? [priorPlan.site]
      : await survey(ctx, g, w, signal);
  signal.throwIfAborted();
  if (!sites.length) throw new ShelterWait("site", siteUnavailable);
  w = ctx.adapter.snapshot();
  assertWorld(ctx, g, w);
  const budget =
    !job.started &&
    g.actor === "autonomy" &&
    ctx.cfg.pilot &&
    required === "oak_planks"
      ? cabinNeeds(w.inventory, !!shelterTable(ctx.adapter, job.policy))
      : undefined;
  if (budget) {
    const clearing = remaining(ctx, "clearing");
    const affordable = sites.filter(
      (s) =>
        s.clearing.length <= clearing &&
        g.steps +
          budget.placement +
          budget.logs +
          budget.coal +
          budget.crafts +
          s.clearing.length <
          ctx.cfg.MAX_STEPS,
    );
    if (
      !affordable.length ||
      (["placement", "torches", "logs", "coal"] as const).some(
        (resource) => budget[resource] > remaining(ctx, resource),
      )
    )
      throw new ShelterWait("verify", insufficientBudget);
    sites.splice(0, sites.length, ...affordable);
  }
  if (job.review?.automatic) await yieldTurn(undefined, { signal });
  const { inventory, sources } = observeShelterMaterials(
    ctx.adapter,
    w,
    job.policy,
    job.skippedSupply,
    budget
      ? [
          ...(budget.logs ? ["oak_log"] : []),
          ...(budget.coal ? ["coal_ore"] : []),
        ]
      : undefined,
    job.review?.surfaceCoal,
  );
  if (job.review?.automatic) {
    await yieldTurn(undefined, { signal });
    signal.throwIfAborted();
    if (!ctx.skills.mayDispatch())
      throw new ShelterWait("verify", "等待重新核实认证会话");
  }
  if (budget?.logs && !sources.oak_log)
    throw new ShelterWait("input", missingLogs);
  if (budget?.coal && !sources.coal_ore)
    throw new ShelterWait(
      job.review?.automatic && !job.plan && !g.steps ? "lighting" : "input",
      missingCoal,
    );
  signal.throwIfAborted();
  const approved = (["oak_planks", "cobblestone"] as const).filter(
    (item) => (!required || required === item) && !failedMaterials.has(item),
  );
  const candidates = sites
    .filter(
      (site) =>
        job.started ||
        !sites.some((v) => v.clearing.length === 0) ||
        site.clearing.length === 0,
    )
    .map((site) => ({
      ...site,
      alternatives: approved.filter((material) => {
        const remaining = shelterCells({ site, material }).filter(
          (cell) =>
            cell.item === material &&
            !job.built.some(({ at }) => same(at, cell.at)),
        ).length;
        const available =
          material === "oak_planks"
            ? (inventory.oak_planks ?? 0) + 4 * (inventory.oak_log ?? 0)
            : (inventory.cobblestone ?? 0);
        return (
          available >= remaining ||
          !!(material === "oak_planks"
            ? sources.oak_log
            : (sources.stone ?? sources.cobblestone))
        );
      }),
    }))
    .filter((site) => site.alternatives.length);
  if (!candidates.length)
    throw new ShelterWait(
      "input",
      required
        ? "授权采集点暂时无法备齐指定的建材。可按原单补充要求"
        : "授权采集点暂时无法备齐建材",
    );
  const observation = {
    requirements: job.requirements,
    revision: job.revision,
    world: w.world,
    dimension: w.dimension,
    sites: candidates,
    inventory,
    sources,
    cabinPreparation: budget?.preparation,
    currentPlan: priorPlan,
    issue,
  };
  ctx.store.log("shelter.observation", observation, g.id);
  const { value: decision, model } = await modelDecision(signal, () =>
    ctx.llm.chooseShelter(observation, signal),
  ).catch((error) => {
    signal.throwIfAborted();
    if (g.actor !== "autonomy" || !ctx.cfg.pilot) throw error;
    const first = candidates[0];
    return {
      model: "local",
      value: {
        kind: "plan" as const,
        siteId: first.id,
        material: first.alternatives[0],
      },
    };
  });
  signal.throwIfAborted();
  if (decision.kind === "blocked") {
    ctx.store.log(
      "shelter.decision",
      { model, decision, accepted: false },
      g.id,
    );
    throw new ShelterWait("input", decision.reason);
  }
  const candidate = candidates.find((v) => v.id === decision.siteId);
  const chosen = sites.find((v) => v.id === decision.siteId);
  if (!candidate?.alternatives.includes(decision.material) || !chosen) {
    ctx.store.log(
      "shelter.decision",
      { model, decision, accepted: false },
      g.id,
    );
    throw new ShelterWait("input", "模型返回的施工方案不符合授权，请补充目标");
  }
  const next: ShelterPlan = { site: chosen, material: decision.material };
  const latest = ctx.adapter.snapshot();
  assertWorld(ctx, g, latest);
  const conflict = checkShelterSite(
    next,
    ctx.adapter,
    latest,
    job.policy,
    progress(job),
  );
  if (conflict) {
    ctx.store.log(
      "shelter.decision",
      { model, decision, accepted: false, conflict },
      g.id,
    );
    if (job.started) throw new ShelterWait("site", conflict);
    job.rejectedSites.push(chosen.id);
    ctx.store.save(g);
    return;
  }
  job.plan = next;
  job.planRevision = job.revision;
  job.planSequence++;
  g.anchor = chosen.anchor;
  ctx.store.save(g);
  ctx.store.log(
    "shelter.plan",
    {
      revision: job.revision,
      planVersion: job.planSequence,
      model,
      decision,
      site: chosen,
      material: decision.material,
    },
    g.id,
  );
  return next;
}

export async function executeShelter(
  ctx: Context,
  g: Goal,
  parent: AbortSignal,
  state: (state: Status, reason: string) => void,
) {
  const job = g.shelter!;
  const signal = AbortSignal.any([
    parent,
    AbortSignal.timeout(Math.max(1, ctx.cfg.GOAL_TIMEOUT_MS - g.elapsed)),
  ]);
  let startedAt = Date.now();
  const checkpoint = () => {
    const now = Date.now();
    g.elapsed += Math.max(0, now - startedAt);
    startedAt = now;
    ctx.store.save(g);
  };
  const failedMaterials = new Set<ShelterMaterial>();
  let issue: string | undefined;
  let verifyAttempts = 0;
  let failedActions = 0;
  state("running", "");
  try {
    if (g.elapsed >= ctx.cfg.GOAL_TIMEOUT_MS)
      throw new ShelterWait("verify", "施工时间已达到本单预算");
    if (job.review?.automatic) {
      await ctx.skills.confirmSession?.(signal, g.id);
      signal.throwIfAborted();
    }
    const world = ctx.adapter.snapshot();
    assertWorld(ctx, g, world);
    if (job.recheckTool) {
      if (!(world.inventory[job.recheckTool] > 0))
        throw new ShelterWait("verify", "重读背包后仍未核实原工具，暂停备料");
      job.recheckTool = undefined;
      checkpoint();
    }
    if (job.pending) {
      const entry = job.pending;
      const receipts = ctx.store.ledger
        .pending(g.id)
        .filter((p) => p.kind === "skill");
      if (
        effect(ctx, entry, world) ||
        (receipts.length && (await waitForEffect(ctx, entry, signal)))
      ) {
        commit(ctx, g, job.pending.action, true);
      } else if (
        entry.action.id !== "clearShelterBlock" &&
        unchanged(ctx, entry, ctx.adapter.snapshot())
      ) {
        const current = ctx.adapter.snapshot();
        assertWorld(ctx, g, current);
        ctx.store.ledger.atomic(() => {
          for (const receipt of receipts) {
            const e = receipt.evidence as Evidence;
            if (
              !isDeepStrictEqual(e.action, entry.action) ||
              e.world !== current.world ||
              e.dimension !== current.dimension ||
              !isDeepStrictEqual(e.inventory, current.inventory) ||
              ("at" in e.action.args &&
                (e.block == null ||
                  ctx.adapter.blockAt(e.action.args.at) !== e.block))
            )
              throw new ShelterWait("verify", "原动作和重新观测的基线不一致");
            ctx.store.ledger.finish(receipt.id, 0);
          }
          job.pending = undefined;
          checkpoint();
        });
      } else {
        throw new ShelterWait("verify", "中断前的动作结果和用量无法核实");
      }
    }
    if (job.requirementsRevision !== job.revision) {
      const explicitMaterial = explicitShelterMaterial([
        g.text,
        ...job.clarifications,
      ]);
      if (explicitMaterial === "conflict")
        throw new ShelterWait(
          "input",
          "目前的小屋方案需要一种主体建材，请说明墙和屋顶使用哪种材料",
        );
      const { value, model } = await modelDecision(signal, () =>
        ctx.llm.understandShelter(g.text, job.clarifications, signal),
      );
      signal.throwIfAborted();
      ctx.store.log(
        "shelter.requirements",
        { revision: job.revision, model, decision: value, explicitMaterial },
        g.id,
      );
      if (value.kind === "clarify")
        throw new ShelterWait("input", value.question);
      job.requirements = explicitMaterial
        ? { ...value, material: explicitMaterial }
        : value;
      job.requirementsRevision = job.revision;
      checkpoint();
    }
    job.waiting = undefined;
    job.retryAt = undefined;
    while (g.steps < ctx.cfg.MAX_STEPS) {
      signal.throwIfAborted();
      const w = ctx.adapter.snapshot();
      assertWorld(ctx, g, w);
      const plan = job.plan;
      if (!plan || job.planRevision !== job.revision || issue) {
        if (await choosePlan(ctx, g, w, failedMaterials, issue, signal))
          issue = undefined;
        else issue = "模型调用期间现场发生变化";
        continue;
      }
      let next;
      try {
        next = nextShelterAction(
          plan,
          ctx.adapter,
          w,
          job.policy,
          progress(job),
        );
      } catch (err) {
        if (!(err instanceof ShelterBlocked)) throw err;
        if (err.kind === "verify") {
          if (++verifyAttempts > 3)
            throw new ShelterWait("verify", err.message);
          await delay(500, undefined, { signal });
          continue;
        }
        if (err.kind === "site") {
          if (job.started) throw new ShelterWait("site", err.message);
          job.rejectedSites.push(plan.site.id);
        } else {
          failedMaterials.add(plan.material);
        }
        issue = err.message;
        checkpoint();
        continue;
      }
      if ("done" in next) {
        state("succeeded", next.done);
        return;
      }
      const { action } = next;
      try {
        await ctx.skills.run(
          action,
          signal,
          g.confirmed,
          g.id,
          {
            ...job.policy,
            clearingRemaining: job.policy.clearingLimit - job.cleared,
          },
          // Persist the baseline with the action ticket, after all async
          // checks. An earlier interruption can change inventory (a meal)
          // without having issued any construction action.
          async () => () => {
            const live = ctx.adapter.snapshot();
            assertWorld(ctx, g, live);
            if (
              job.review?.surfaceCoal &&
              action.id === "collectBlock" &&
              action.args.block === "coal_ore" &&
              !exposedCoal(ctx.adapter, action.args.at)
            )
              throw new ProtectedSiteError("露天煤现场已变化");
            const conflict = checkShelterSite(
              plan,
              ctx.adapter,
              live,
              job.policy,
              progress(job),
            );
            if (conflict) throw new ProtectedSiteError(conflict);
            job.pending = journal(ctx, action, live);
            if (job.pending) checkpoint();
          },
        );
        signal.throwIfAborted();
      } catch (error) {
        signal.throwIfAborted();
        const after = ctx.adapter.snapshot();
        assertWorld(ctx, g, after);
        if (
          error instanceof ProtectedSiteError &&
          !ctx.store.ledger.pending(g.id).some((p) => p.kind === "skill")
        ) {
          job.pending = undefined;
          if (job.started) throw new ShelterWait("site", error.message);
          job.rejectedSites.push(plan.site.id);
          issue = error.message;
          checkpoint();
          continue;
        }
        // A late hotbar update can hide a freshly crafted pick during the
        // approach. If no write was issued, re-read the server inventory
        // before excluding the ore or deciding to craft another tool.
        const tool =
          action.id === "equipItem"
            ? action.args.item
            : action.id === "collectBlock"
              ? w.equipment.hand
              : undefined;
        if (
          !job.pending &&
          tool?.endsWith("_pickaxe") &&
          w.inventory[tool] > 0 &&
          (!after.inventory[tool] ||
            (action.id === "collectBlock" && after.equipment.hand !== tool))
        ) {
          job.recheckTool = tool;
          checkpoint();
          ctx.adapter.reconcileInventory?.();
          throw new ShelterWait("verify", "工具状态变化，需重读背包后再备料");
        }
        if (job.pending && (await waitForEffect(ctx, job.pending, signal))) {
          commit(ctx, g, action);
          checkpoint();
          continue;
        }
        if (
          job.pending &&
          (job.pending.action.id === "clearShelterBlock" ||
            !unchanged(ctx, job.pending, ctx.adapter.snapshot()))
        )
          throw new ShelterWait(
            "verify",
            "动作改变了现场，但结果和用量无法核实",
          );
        job.pending = undefined;
        checkpoint();
        const why = error instanceof Error ? error.message : "施工步骤失败";
        if (action.id === "collectBlock" && ++failedActions <= 4) {
          (job.skippedSupply ??= []).push(action.args.at);
          continue;
        }
        if (
          !job.started &&
          checkShelterSite(plan, ctx.adapter, after, job.policy, progress(job))
        ) {
          job.rejectedSites.push(plan.site.id);
          issue = why;
          continue;
        }
        throw new ShelterWait("site", why);
      }
      if (action.id !== "moveTo" && action.id !== "equipItem" && !job.pending)
        throw new ShelterWait("verify", "缺少施工动作派发记录");
      if (job.pending && !(await waitForEffect(ctx, job.pending, signal)))
        throw new ShelterWait("verify", "动作结果或资源用量无法核实");
      commit(ctx, g, action);
      failedActions = 0;
      checkpoint();
    }
    throw new ShelterWait("verify", "施工步数已达到本单预算");
  } catch (error) {
    if (!parent.aborted) {
      const waiting = error instanceof ShelterWait ? error.kind : "verify";
      job.waiting = waiting;
      job.retryAt = waiting === "model" ? Date.now() + 20000 : undefined;
      state(
        "paused",
        error instanceof Error ? error.message : "施工暂停，等待核对",
      );
    }
  } finally {
    checkpoint();
  }
}
