import { randomUUID } from "node:crypto";
import { expect, test, vi } from "vitest";
import {
  shelterCells,
  type ShelterMaterial,
  type ShelterPlan,
} from "../../packages/engine/cognition/shelter.ts";
import { config } from "../../packages/engine/config.ts";
import { same, type Goal } from "../../packages/engine/contracts.ts";
import { MockAdapter } from "../../packages/engine/embodiment/mock.ts";
import {
  Gateway,
  ModelRequestError,
} from "../../packages/engine/llm/provider.ts";
import { Store } from "../../packages/engine/memory/store.ts";
import { executeShelter } from "../../packages/engine/runtime/shelter-runner.ts";
import { Scheduler } from "../../packages/engine/runtime/scheduler.ts";
import { Registry } from "../../packages/engine/runtime/skills.ts";

function fixtureConfig() {
  return config({
    WORK_ZONE: JSON.stringify({
      dimension: "overworld",
      min: { x: -20, y: 60, z: -20 },
      max: { x: 20, y: 75, z: 20 },
    }),
    SHELTER_POLICY: JSON.stringify({
      buildZone: {
        dimension: "overworld",
        min: { x: -11, y: 63, z: -16 },
        max: { x: 11, y: 68, z: -3 },
      },
      supplyZone: {
        dimension: "overworld",
        min: { x: -10, y: 63, z: 5 },
        max: { x: 10, y: 70, z: 17 },
      },
      clearingLimit: 2,
      clearingBlocks: ["short_grass", "dirt"],
    }),
  });
}

test.each([
  "applied",
  "not applied",
  "ambiguous",
  "grass indistinguishable after replacement",
  "blocked after starting",
] as const)(
  "shelter resumes a persisted world change only when observation is conclusive: %s",
  async (prior) => {
    const cfg = fixtureConfig();
    const plan: ShelterPlan = {
      site: {
        id: "original-shelter",
        anchor: { x: -5, y: 64, z: -10 },
        facing: "north",
        clearing: [],
        distance: 9,
      },
      material: "oak_planks",
    };
    const first = shelterCells(plan)[0];
    const grass = prior === "grass indistinguishable after replacement";
    const blocked = prior === "blocked after starting";
    const obstacle = shelterCells(plan)[2].at;
    const clearing = { at: first.at, block: "short_grass" as const };
    if (grass) plan.site.clearing.push(clearing);
    const store = new Store(":memory:");
    const adapter = new MockAdapter(cfg.world);
    const inventory: Record<string, number> = {
      oak_planks: 64,
      torch: 1,
      oak_door: 1,
    };
    adapter.world.inventory = { ...inventory };
    if (grass) adapter.set(first.at, clearing.block);
    else if (prior !== "not applied") adapter.set(first.at, first.item);
    if (prior === "applied" || blocked) adapter.world.inventory[first.item]--;
    if (blocked) adapter.set(obstacle, "bedrock");
    adapter.start();
    const ctx = {
      adapter,
      cfg,
      store,
      llm: new Gateway(undefined, undefined, (kind, info) =>
        store.log(kind, info),
      ),
      skills: new Registry(adapter, store, cfg.zone),
    };
    const original: Goal = {
      id: randomUUID(),
      text: "建造小屋",
      intent: { kind: "base" },
      actor: "TestOwner",
      priority: 50,
      state: "running",
      created: 1,
      updated: 1,
      steps: 0,
      elapsed: 0,
      reason: "",
      confirmed: true,
      world: cfg.world,
      dimension: "overworld",
      anchor: plan.site.anchor,
      shelter: {
        number: 1,
        owner: randomUUID(),
        policy: cfg.shelter!,
        revision: 1,
        clarifications: [],
        requirements: { kind: "build", summary: "建造小屋" },
        requirementsRevision: 1,
        plan,
        planRevision: 1,
        planSequence: 1,
        cleared: 0,
        clearedCells: [],
        built: blocked ? [first] : [],
        started: blocked,
        rejectedSites: [],
        pending: blocked
          ? undefined
          : {
              action: grass
                ? { id: "clearShelterBlock", args: clearing }
                : { id: "placeBlock", args: first },
              cells: [{ at: first.at, before: grass ? clearing.block : "air" }],
              inventory,
            },
      },
    };
    try {
      store.save(original);
      const [goal] = store.goals();
      await executeShelter(
        ctx,
        goal,
        new AbortController().signal,
        (state, reason) => {
          goal.state = state;
          goal.reason = reason;
        },
      );
      const actions = store.history(goal.id).flatMap((event) => {
        if (event.kind !== "shelter.action") return [];
        const value = event.detail as {
          action: { id: string; args: { at?: typeof first.at } };
          recovered: boolean;
        };
        return value.action.id === "placeBlock" &&
          value.action.args.at &&
          same(value.action.args.at, first.at)
          ? [value.recovered]
          : [];
      });
      if (blocked) {
        expect(goal.state, goal.reason).toBe("paused");
        expect(goal.shelter?.waiting).toBe("site");
        expect(goal.shelter?.planSequence).toBe(1);
        expect(goal.shelter?.built).toEqual([first]);
        expect(adapter.blockAt(first.at)).toBe(first.item);
        expect(adapter.blockAt(obstacle)).toBe("bedrock");
        expect(actions).toEqual([]);
      } else if (prior === "ambiguous" || grass) {
        expect(goal.state, goal.reason).toBe("paused");
        expect(goal.shelter?.waiting).toBe("verify");
        expect(goal.shelter?.pending).toBeDefined();
        expect(goal.shelter?.built).toEqual([]);
        expect(actions).toEqual([]);
        expect(goal.shelter?.cleared).toBe(0);
        expect(adapter.blockAt(first.at)).toBe(
          grass ? clearing.block : first.item,
        );
        expect(adapter.world.inventory[first.item]).toBe(inventory[first.item]);
      } else {
        expect(goal.state, goal.reason).toBe("succeeded");
        expect(
          goal.shelter?.built.filter(({ at }) => same(at, first.at)),
        ).toHaveLength(1);
        expect(goal.shelter?.pending).toBeUndefined();
        expect(actions).toEqual([prior === "applied"]);
      }
    } finally {
      adapter.close();
      store.close();
    }
  },
);

test("a shelter with an unresolved write cannot be cancelled even without a ledger row", async () => {
  const cfg = fixtureConfig(),
    store = new Store(":memory:");
  const s = new Scheduler(cfg, new MockAdapter(), store);
  try {
    const g = s.submitShelter("木屋", randomUUID(), "TestOwner", undefined, {
      number: 5,
      step: 0,
    });
    g.state = "paused";
    g.shelter!.pending = {
      action: {
        id: "placeBlock",
        args: { at: { x: 0, y: 64, z: -10 }, item: "torch" },
      },
      cells: [],
      inventory: {},
    };
    store.save(g);
    expect(() => s.control(g.id, "cancel")).toThrow("Invalid transition");
    expect(store.goal(g.id)?.state).toBe("paused");
  } finally {
    await s.close();
    store.close();
  }
});

test.each([false, true])(
  "a meal during the last permit check resumes the same shelter without a phantom write (dialogue %s)",
  async (dialogue) => {
    const cfg = { ...fixtureConfig(), SELF_CARE: true };
    const adapter = new MockAdapter(cfg.world);
    adapter.terrain.clear();
    adapter.world.inventory = {
      oak_planks: 64,
      torch: 1,
      oak_door: 1,
      bread: 5,
    };
    const store = new Store(":memory:");
    const scheduler = new Scheduler(cfg, adapter, store);
    vi.spyOn(scheduler.llm, "understandShelter").mockResolvedValue({
      model: "fixture",
      value: { kind: "build", material: "oak_planks", summary: "建造带灯小屋" },
    });
    vi.spyOn(scheduler.llm, "chooseShelter").mockImplementation(
      async (view) => ({
        model: "fixture",
        value: {
          kind: "plan",
          siteId: (view as { sites: { id: string }[] }).sites[0].id,
          material: "oak_planks",
        },
      }),
    );
    let interrupted = false;
    scheduler.skills.requestPermit = async (action) => {
      if (action.id !== "placeBlock" || interrupted) return;
      interrupted = true;
      adapter.world.food = 16;
    };
    const pendingWhenEating: boolean[] = [];
    store.events.on("change", (kind) => {
      if (kind === "survival.eat") {
        const [goal] = store.goals();
        pendingWhenEating.push(
          !!goal.shelter?.pending || !!store.ledger.pending(goal.id).length,
        );
      }
    });
    const set = adapter.set.bind(adapter);
    let firstWrite;
    vi.spyOn(adapter, "set").mockImplementationOnce((at, block) => {
      const [saved] = store.goals();
      firstWrite = {
        action: saved.shelter?.pending?.action.id,
        bread: saved.shelter?.pending?.inventory.bread,
        tickets: store.ledger.pending(saved.id).map((s) => s.kind),
      };
      set(at, block);
    });
    scheduler.start();
    try {
      const g = scheduler.submitShelter(
        "建一座带灯木屋",
        randomUUID(),
        "TestOwner",
        undefined,
        dialogue ? { number: 1, step: 0 } : undefined,
      );
      await expect
        .poll(() => ["succeeded", "paused", "failed"].includes(g.state), {
          timeout: 5000,
        })
        .toBe(true);
      expect(interrupted).toBe(true);
      expect(pendingWhenEating).toEqual([false]);
      expect(firstWrite).toEqual({
        action: "placeBlock",
        bread: 4,
        tickets: ["skill"],
      });
      expect(g.state, g.reason).toBe("succeeded");
      expect(adapter.world.inventory.bread).toBe(4);
      expect(store.goals().map((saved) => saved.id)).toEqual([g.id]);
      expect(
        store.history(g.id, 500).filter((e) => e.kind === "survival.resume"),
      ).toHaveLength(1);
      expect(g.shelter!.built).toHaveLength(57);
      expect(g.shelter!.pending).toBeUndefined();
      expect(store.goal(g.id)?.actionCheckpoint).toBeUndefined();
      expect(store.ledger.pending(g.id)).toEqual([]);
      if (dialogue) {
        const last = store.db
          .prepare(
            "SELECT id FROM actions WHERE goal=? AND state='verified' ORDER BY rowid DESC LIMIT 1",
          )
          .get(g.id)!;
        g.actionCheckpoint = { id: String(last.id), step: g.steps - 1 };
        store.save(g);
        const unknown = { ...g, id: randomUUID() };
        store.save(unknown);
        await scheduler.close();
        const restarted = new Scheduler(cfg, new MockAdapter(cfg.world), store);
        try {
          expect(store.goal(g.id)?.actionCheckpoint).toBeUndefined();
          expect(store.goal(unknown.id)?.actionCheckpoint).toEqual(
            unknown.actionCheckpoint,
          );
        } finally {
          await restarted.close();
        }
      }
    } finally {
      await scheduler.close();
      store.close();
    }
  },
);

test.each(["flexible", "specified"] as const)(
  "a material shortage is resolved under the original shelter order: %s",
  async (preference) => {
    const cfg = fixtureConfig();
    const adapter = new MockAdapter(cfg.world);
    adapter.terrain.clear();
    const owner = randomUUID();
    adapter.world.inventory = {
      oak_planks: preference === "flexible" ? 64 : 0,
      cobblestone: 64,
      torch: 1,
      oak_door: 1,
    };
    const store = new Store(":memory:");
    const scheduler = new Scheduler(cfg, adapter, store);
    vi.spyOn(scheduler.llm, "understandShelter").mockImplementation(
      async (_original, clarifications) => ({
        model: "fixture",
        value: {
          kind: "build",
          material: clarifications.length ? "cobblestone" : undefined,
          summary: "建造带灯小屋",
        },
      }),
    );
    const choose = vi
      .spyOn(scheduler.llm, "chooseShelter")
      .mockImplementation(async (observed) => {
        const { sites } = observed as {
          sites: { id: string; alternatives: ShelterMaterial[] }[];
        };
        const site = sites[0];
        expect(site.alternatives.length).toBeGreaterThan(0);
        return {
          model: "fixture",
          value: {
            kind: "plan",
            siteId: site.id,
            material: site.alternatives[0],
          },
        };
      });
    if (preference === "flexible") {
      store.events.on("change", (key) => {
        if (key === "shelter.plan") adapter.world.inventory.oak_planks = 0;
      });
    }
    scheduler.start();
    try {
      const goal = scheduler.submitShelter(
        preference === "flexible" ? "帮我建个小屋" : "帮我用橡木木板建个小屋",
        owner,
        "TestOwner",
      );
      const id = goal.id;
      const number = goal.shelter!.number;
      if (preference === "specified") {
        await expect
          .poll(() => goal.shelter?.waiting, { timeout: 3000 })
          .toBe("input");
        expect(goal.state).toBe("paused");
        expect(goal.shelter?.built).toEqual([]);
        expect(choose).not.toHaveBeenCalled();
        expect(
          scheduler.clarifyShelter(number, "墙可以改用圆石", owner).id,
        ).toBe(id);
      }
      await expect.poll(() => goal.state, { timeout: 4000 }).toBe("succeeded");
      expect(goal.shelter?.plan?.material).toBe("cobblestone");
      expect(goal.shelter?.number).toBe(number);
      expect(store.goals().map((saved) => saved.id)).toEqual([id]);
      expect(choose).toHaveBeenCalledTimes(preference === "flexible" ? 2 : 1);
    } finally {
      await scheduler.close();
      store.close();
    }
  },
);

test.each([true, false])(
  "model failures only schedule retry when recoverable, and a manual pause stops retry: %s",
  async (retryable) => {
    const cfg = fixtureConfig();
    const adapter = new MockAdapter(cfg.world);
    const store = new Store(":memory:");
    const scheduler = new Scheduler(cfg, adapter, store);
    vi.spyOn(scheduler.llm, "understandShelter").mockRejectedValue(
      new ModelRequestError(
        retryable ? "Model HTTP 503" : "Model HTTP 401",
        retryable,
      ),
    );
    scheduler.start();
    try {
      const goal = scheduler.submitShelter(
        "建个小屋",
        randomUUID(),
        "TestOwner",
      );
      await expect.poll(() => goal.state, { timeout: 3000 }).toBe("paused");
      expect(goal.shelter?.waiting).toBe(retryable ? "model" : "verify");
      if (retryable) {
        expect(goal.shelter?.retryAt).toBeGreaterThan(Date.now());
        scheduler.control(goal.id, "pause");
        expect(goal.reason).toBe("管理员已暂停");
      }
      expect(goal.shelter?.retryAt).toBeUndefined();
    } finally {
      await scheduler.close();
      store.close();
    }
  },
);
