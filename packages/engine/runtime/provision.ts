import { randomUUID } from "node:crypto";
import {
  distance,
  inside,
  isAir,
  same,
  type Action,
  type Goal,
  type Pos,
} from "../contracts.ts";
import {
  delta,
  feasible,
  invalidStep,
  hasPick,
  harvestUsed,
  localSteps,
  products,
  resources,
  type Ability,
  type Entry,
  type PlanningScene,
} from "../cognition/duty.ts";
import { nearStation } from "../cognition/planner.ts";
import { reserved, policyVersion } from "../cognition/patrol.ts";
import type { Scheduler } from "./scheduler.ts";

export type ProvisionHost = Pick<
  Scheduler,
  "cfg" | "adapter" | "store" | "skills" | "goals" | "stopped"
>;
export function sceneFor(host: ProvisionHost, g: Goal): PlanningScene {
  const p = host.cfg.patrol!,
    policy = p.provision ?? {
      harvest: { oak_log: 0, coal: 0 },
      craftTorch: false,
      prepareTools: false,
      table: undefined,
    },
    adapter = host.adapter,
    w = adapter.snapshot();
  const others = [...host.goals.values()].filter((other) => other !== g);
  const stock = Object.fromEntries(
    resources.map((k) => [
      k,
      Math.max(0, (w.inventory[k] ?? 0) - reserved(k, others)),
    ]),
  );
  const remaining = { oak_log: 0, coal: 0 },
    sources: { oak_log: Pos[]; coal: Pos[] } = { oak_log: [], coal: [] };
  const allowed: Ability[] = ["place_torch"];
  for (const k of ["oak_log", "coal"] as const) {
    const step = k === "coal" ? "harvest_coal" : "harvest_log",
      block = k === "coal" ? "coal_ore" : k;
    remaining[k] = Math.max(
      0,
      (host.cfg.limits.patrol?.harvest?.[k] ?? policy.harvest[k]) -
        harvestUsed(host.goals.values(), p.world, p.id, step),
    );
    if (
      remaining[k] &&
      p.supplyZone &&
      !host.store.get<string[]>("disabled", []).includes("collectBlock")
    ) {
      allowed.push(step);
      for (let n = 0; n < Math.min(remaining[k], k === "coal" ? 1 : 2); n++) {
        const at = adapter.find(
          block,
          p.supplyZone,
          sources[k],
          (pt) => !adapter.observedPath || !!adapter.observedPath(pt, true),
        );
        if (!at) break;
        sources[k].push(at);
      }
    }
  }
  const table =
    policy.table && adapter.blockAt(policy.table) === "crafting_table"
      ? policy.table
      : undefined;
  if (!host.store.get<string[]>("disabled", []).includes("craftItem")) {
    if (policy.craftTorch)
      allowed.push("craft_torch", "craft_sticks", "craft_planks");
    if (policy.prepareTools && table) allowed.push("craft_pick");
  }
  return { stock, remaining, sources, table, allowed };
}
export class DutyYield extends Error {}
class Changed extends Error {}
export async function provisionLight(
  host: ProvisionHost,
  g: Goal,
  signal: AbortSignal,
  charge: () => void,
  site: (signal: AbortSignal) => Promise<void>,
  yieldToPlayer: () => boolean,
  ask: (
    data: unknown,
  ) => Promise<{ steps: Ability[]; reason: string; model: string } | undefined>,
) {
  const { adapter, store, skills, cfg } = host,
    p = cfg.patrol!,
    job = g.maintenance!;
  const plan = (job.plan ??= {
    revision: 0,
    index: 0,
    steps: [],
    source: "local",
    scene: "",
    expected: {},
    entries: [],
  });
  const assertLive = () => {
    signal.throwIfAborted();
    charge();
    const w = adapter.snapshot();
    if (
      host.stopped ||
      g.state !== "running" ||
      !w.online ||
      w.danger ||
      w.world !== p.world ||
      w.dimension !== p.zone.dimension ||
      policyVersion(p) !== job.policyVersion
    )
      throw Error("职责现场或授权已改变");
  };
  const verify = (entry: Entry) => {
    const w = adapter.snapshot(),
      changes = delta(entry.step);
    if (
      !Object.entries(changes).every(
        ([k, n]) => (w.inventory[k] ?? 0) === (entry.before[k] ?? 0) + n,
      ) ||
      (entry.step.startsWith("harvest_") &&
        (!entry.at || !isAir(adapter.blockAt(entry.at))))
    )
      throw Error("待核对 · 采料或合成的现场与库存不符");
    skills.settleObserved(g.id);
    entry.state = "verified";
    plan.index++;
    g.steps++;
    for (const [k, n] of Object.entries(changes))
      plan.expected[k] = (plan.expected[k] ?? 0) + n;
    store.save(g);
  };
  for (let attempts = 0; attempts < 24; attempts++) {
    assertLive();
    const pending = plan.entries.find((e) => e.state === "pending");
    if (pending) verify(pending);
    if (yieldToPlayer()) throw new DutyYield("紧迫协助结束后续办");
    await site(signal);
    const scene = sceneFor(host, g),
      signature = JSON.stringify(scene),
      tail = plan.steps.slice(plan.index);
    if (
      !tail.length ||
      JSON.stringify(scene.stock) !== JSON.stringify(plan.expected) ||
      !feasible(tail, scene)
    ) {
      const observation = {
        goal: g.id,
        objective: "Restore measured block light to " + p.minLight,
        observation: job.observation,
        check: job.check,
        ...scene,
        abilities: scene.allowed.map((step) => {
          const changes = Object.entries(delta(step));
          return {
            step,
            consumes: Object.fromEntries(
              changes.filter(([, n]) => n < 0).map(([item, n]) => [item, -n]),
            ),
            produces: Object.fromEntries(changes.filter(([, n]) => n > 0)),
            requires:
              step === "harvest_coal"
                ? "available pickaxe and observed coal ore"
                : step === "craft_pick"
                  ? "authorized crafting table"
                  : undefined,
          };
        }),
        previous: tail,
        revision: plan.revision + 1,
      };
      let response = await ask(observation);
      const rejection =
        response?.steps.length && invalidStep(response.steps, scene);
      if (response && rejection) {
        store.log(
          "duty.rejected",
          { observation, proposal: response, reason: rejection },
          g.id,
        );
        assertLive();
        await site(signal);
        if (JSON.stringify(sceneFor(host, g)) !== signature) continue;
        response = await ask({
          ...observation,
          rejectedSteps: response.steps,
          validationError: rejection,
        });
      }
      assertLive();
      await site(signal);
      const updated = sceneFor(host, g);
      // A proposal based on stale stock is never dispatched.
      if (JSON.stringify(updated) !== signature) {
        store.log("duty.superseded", { observation, proposal: response }, g.id);
        continue;
      }
      const accepted =
        response && feasible(response.steps, scene) ? response : undefined;
      const steps = accepted?.steps ?? localSteps(scene);
      plan.revision++;
      plan.steps = steps;
      plan.index = 0;
      plan.expected = { ...scene.stock };
      plan.scene = signature;
      plan.source = accepted ? "model" : "local";
      store.log(
        "duty.plan",
        {
          observation,
          proposal: response,
          source: plan.source,
          steps,
          revision: plan.revision,
          model: accepted?.model,
        },
        g.id,
      );
      store.save(g);
      if (!steps.length || !feasible(steps, scene)) {
        plan.retryAt = Date.now() + cfg.PATROL_REVIEW_MS;
        store.save(g);
        throw Error("等待职责资源或复盘");
      }
      delete plan.retryAt;
    }
    await site(signal);
    const boundaryScene = sceneFor(host, g);
    if (
      JSON.stringify(boundaryScene.stock) !== JSON.stringify(plan.expected) ||
      !feasible(plan.steps.slice(plan.index), boundaryScene)
    )
      continue;
    const step = plan.steps[plan.index];
    if (step === "place_torch") {
      if (distance(adapter.snapshot().at, job.at) > 3) {
        await skills.run(
          { id: "moveTo", args: { at: job.check, exact: true } },
          signal,
          true,
          g.id,
        );
        g.steps++;
        store.save(g);
        charge();
      }
      return;
    }
    const raw =
      step === "harvest_log"
        ? "oak_log"
        : step === "harvest_coal"
          ? "coal"
          : undefined;
    const at = raw
      ? scene.sources[raw][0]
      : products[step]
        ? scene.table
        : undefined;
    let action: Action;
    if (raw && at) {
      if (raw === "coal") {
        const pick = hasPick(scene.stock);
        if (!pick) throw Error("缺少可用镐");
        if (adapter.snapshot().equipment.hand !== pick) {
          await skills.run(
            { id: "equipItem", args: { item: pick } },
            signal,
            true,
            g.id,
          );
          g.steps++;
          store.save(g);
          charge();
        }
      }
      action = {
        id: "collectBlock",
        args: { block: raw === "coal" ? "coal_ore" : "oak_log", at },
      };
    } else {
      if (!products[step]) throw Error("当前观察不支持步骤");
      if (at && !nearStation(adapter, adapter.snapshot().at, at)) {
        await skills.run({ id: "moveTo", args: { at } }, signal, true, g.id);
        g.steps++;
        store.save(g);
        charge();
      }
      action = { id: "craftItem", args: { item: products[step]!, table: at } };
    }
    try {
      await skills.run(
        action,
        signal,
        true,
        g.id,
        undefined,
        async (actionSignal) => {
          await site(actionSignal);
          return () => {
            assertLive();
            const fresh = sceneFor(host, g);
            if (
              !feasible(plan.steps.slice(plan.index), fresh) ||
              JSON.stringify(fresh.stock) !== JSON.stringify(plan.expected)
            )
              throw new Changed();
            if (
              raw &&
              (!at ||
                !inside(at, p.supplyZone, p.zone.dimension) ||
                !fresh.sources[raw].some((pt) => same(pt, at)))
            )
              throw new Changed();
            if (at && !raw && (!fresh.table || !same(at, fresh.table)))
              throw new Changed();
            const inventory = adapter.snapshot().inventory;
            const entry: Entry = {
              id: randomUUID(),
              revision: plan.revision,
              step,
              at,
              before: Object.fromEntries(
                Object.keys(delta(step)).map((k) => [k, inventory[k] ?? 0]),
              ),
              state: "pending",
            };
            plan.entries.push(entry);
            store.save(g);
            store.log(
              "duty.dispatch",
              { revision: plan.revision, actionId: entry.id, step, at },
              g.id,
            );
          };
        },
      );
    } catch (e) {
      if (e instanceof Changed) {
        plan.steps = [];
        continue;
      }
      throw e;
    }
    const entry = plan.entries.at(-1);
    if (!entry || entry.state !== "pending")
      throw Error("缺少采料或合成的写入记录");
    verify(entry);
  }
  throw Error("现场反复变化，等待复查");
}
