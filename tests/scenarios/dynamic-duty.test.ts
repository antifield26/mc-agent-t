import { randomUUID } from "node:crypto";
import { expect, test, vi } from "vitest";
import { MockAdapter } from "../../packages/engine/embodiment/mock.ts";
import { policyVersion } from "../../packages/engine/cognition/patrol.ts";
import { type Invitation, type Goal } from "../../packages/engine/contracts.ts";
import { config } from "../../packages/engine/config.ts";
import { Store } from "../../packages/engine/memory/store.ts";
import { Scheduler } from "../../packages/engine/runtime/scheduler.ts";
import { GameSession } from "../../packages/engine/runtime/session.ts";
import {
  feasible,
  localSteps,
  abilities,
  type PlanningScene,
} from "../../packages/engine/cognition/duty.ts";

const pt = (x: number, z = 0) => ({ x, y: 64, z });
const zone = { dimension: "overworld", min: pt(-6, -6), max: pt(6, 6) };
const policy = {
  id: "test-duty",
  world: "simulation",
  zone,
  supplyZone: zone,
  limits: { torch: 1, cobblestone: 0 },
  routes: [{ name: "walk", repairs: ["light"], points: [pt(0), pt(1)] }],
  provision: {
    harvest: { oak_log: 2, coal: 1 },
    prepareTools: true,
    craftTorch: true,
    table: pt(2, -3),
  },
};
const cfg = () =>
  config({
    PATROL_POLICY: JSON.stringify(policy),
    WORK_ZONE: JSON.stringify(zone),
  });
function ground() {
  const a = new MockAdapter();
  a.set(pt(3), "oak_log");
  a.set(pt(4), "oak_log");
  a.set(pt(5), "coal_ore");
  a.set(pt(2, -3), "crafting_table");
  a.start();
  return a;
}
test("a composed duty spends the original quota and accounts for every batch", async () => {
  const a = ground(),
    db = new Store(":memory:"),
    s = new Scheduler(cfg(), a, db);
  try {
    s.patrol.tick();
    await vi.waitFor(() => expect(db.goals()[0]?.state).toBe("succeeded"), {
      timeout: 5000,
    });
    const g = db.goals()[0],
      rows = g.maintenance!.plan!.entries;
    expect(rows).toHaveLength(8);
    expect(rows.every((r) => r.state === "verified")).toBe(true);
    expect(new Set(rows.map((r) => r.id)).size).toBe(8);
    expect(s.patrol.view().harvest).toEqual({ oak_log: 2, coal: 1 });
    expect(a.world.inventory.torch).toBe(3);
    expect(a.lightAt(g.maintenance!.check)).toBeGreaterThanOrEqual(8);
  } finally {
    await s.close();
    db.close();
  }
});
test("a coal pickup at the far edge of the fourth cell requires approaching the authorized table first", async () => {
  const a = ground(),
    db = new Store(":memory:"),
    s = new Scheduler(cfg(), a, db);
  const act = a.act.bind(a);
  let outside = false,
    approached = 0,
    crafted = 0;
  const reach = a.stationInReach.bind(a);
  a.stationInReach = (at) => !outside && reach(at);
  a.act = async (action, ...rest) => {
    if (action.id === "craftItem" && action.args.item === "torch") {
      expect(approached).toBe(1);
      expect(action.args.table).toEqual(policy.provision.table);
      crafted++;
    }
    await act(action, ...rest);
    if (action.id === "collectBlock" && action.args.block === "coal_ore") {
      a.world.at = pt(6, -3);
      outside = true;
    } else if (outside && action.id === "moveTo") {
      expect(action.args.at).toEqual(policy.provision.table);
      outside = false;
      approached++;
    }
  };
  try {
    s.patrol.tick();
    await vi.waitFor(() => expect(db.goals()[0]?.state).toBe("succeeded"), {
      timeout: 5000,
    });
    expect(crafted).toBe(1);
    expect(s.patrol.view().harvest).toEqual({ oak_log: 2, coal: 1 });
    expect(a.world.inventory.torch).toBe(3);
  } finally {
    await s.close();
    db.close();
  }
});

test.each(["block", "inventory"] as const)(
  "a delayed %s update confirms the original placement exactly once",
  async (late) => {
    const a = ground(),
      db = new Store(":memory:"),
      s = new Scheduler(cfg(), a, db);
    a.world.inventory.torch = 1;
    const act = a.act.bind(a);
    let placements = 0;
    a.act = async (action, signal, shelter, beforeWrite) => {
      await act(action, signal, shelter, beforeWrite);
      if (action.id !== "placeBlock") return;
      placements++;
      const at = action.args.at;
      if (late === "block") a.set(at, "air");
      else a.world.inventory.torch = 1;
      setTimeout(() => {
        if (late === "block") a.set(at, "torch");
        else a.world.inventory.torch = 0;
      }, 1050);
    };
    try {
      s.patrol.tick();
      if (late === "block") {
        await vi.waitFor(() => expect(db.goals()[0]?.state).toBe("paused"));
        s.control(db.goals()[0].id, "resume");
      }
      await vi.waitFor(() => expect(db.goals()[0]?.state).toBe("succeeded"), {
        timeout: 3500,
      });
      expect(placements).toBe(1);
      expect(s.patrol.view().used.light).toBe(1);
    } finally {
      await s.close();
      db.close();
    }
  },
);
test.each(["before", "after", "uncertain"] as const)(
  "recover a harvest interrupted %s its world mutation",
  async (point) => {
    const a = ground(),
      db = new Store(":memory:");
    let s = new Scheduler(cfg(), a, db);
    const run = a.act.bind(a);
    let fault = true;
    a.act = async (action, signal, shelter, beforeWrite) => {
      if (fault && action.id === "collectBlock") {
        fault = false;
        if (point === "before") throw Error("fixture before dispatch");
        if (point === "uncertain") {
          (await beforeWrite!(signal))();
          throw Error("fixture no evidence");
        }
        await run(action, signal, shelter, beforeWrite);
        throw Error("fixture ACK lost");
      }
      return run(action, signal, shelter, beforeWrite);
    };
    try {
      s.patrol.tick();
      await vi.waitFor(() => expect(db.goals()[0]?.state).toBe("paused"));
      const id = db.goals()[0].id;
      expect(s.patrol.view().harvest.oak_log).toBe(point === "before" ? 0 : 1);
      await s.close();
      s = new Scheduler(cfg(), a, db);
      a.start();
      s.control(id, "resume");
      await vi.waitFor(
        () =>
          expect(s.goals.get(id)?.state).toBe(
            point === "uncertain" ? "paused" : "succeeded",
          ),
        { timeout: 4000 },
      );
      if (point === "uncertain") {
        expect(s.goals.get(id)?.reason).toContain("待核对");
        expect(s.patrol.view().harvest.oak_log).toBe(1);
        expect(() => s.control(id, "cancel")).toThrow();
        expect(a.world.inventory.oak_log ?? 0).toBe(0);
      } else {
        expect(s.patrol.view().harvest.oak_log).toBe(2);
        expect(a.world.inventory.torch).toBe(3);
      }
    } finally {
      await s.close();
      db.close();
    }
  },
);
test("coal-only permission cannot supply missing wood or spend stock already sufficient for the need", () => {
  const scene: PlanningScene = {
    stock: {},
    remaining: { oak_log: 0, coal: 1 },
    sources: { oak_log: [], coal: [pt(5)] },
    allowed: [...abilities],
    table: pt(2),
  };
  expect(localSteps(scene)).toEqual([]);
  expect(feasible(["harvest_log", "craft_planks", "place_torch"], scene)).toBe(
    false,
  );
  scene.stock = { torch: 1, wooden_pickaxe: 1, stick: 1 };
  expect(feasible(["harvest_coal", "craft_torch", "place_torch"], scene)).toBe(
    false,
  );
  expect(feasible(["place_torch"], scene)).toBe(true);
});
test("authenticated humans control login, grace cancellation and unknown-state recovery", async () => {
  vi.useFakeTimers();
  const adapter = new MockAdapter(),
    start = vi.spyOn(adapter, "start"),
    close = vi.spyOn(adapter, "close");
  const person = {
    uuid: randomUUID(),
    session: randomUUID(),
    name: "TestHuman",
    dimension: "overworld",
    at: pt(0),
    hungry: false,
  };
  let players: (typeof person)[] = [],
    worker = false,
    unavailable = false;
  vi.stubGlobal("fetch", async () => {
    if (unavailable) throw Error("offline");
    return Response.json({
      status: "observed",
      world: "simulation",
      players,
      worker,
    });
  });
  const events: boolean[] = [];
  const session = new GameSession(
    config({ SESSION_MODE: "dynamic", ORDER_BRIDGE_TOKEN: "x".repeat(32) }),
    adapter,
    (ready) => events.push(ready),
  );
  try {
    session.start();
    await vi.advanceTimersByTimeAsync(1000);
    expect(start).not.toHaveBeenCalled();
    players = [person];
    await vi.advanceTimersByTimeAsync(1000);
    expect(start).toHaveBeenCalledTimes(1);
    expect(session.allowed()).toBe(false);
    worker = true;
    await vi.advanceTimersByTimeAsync(500);
    expect(session.allowed()).toBe(true);
    const now = Date.now();
    vi.setSystemTime(now - 1);
    expect(session.allowed()).toBe(false);
    expect(session.view().state).toBe("unknown");
    vi.setSystemTime(now);
    players = [];
    await vi.advanceTimersByTimeAsync(59500);
    expect(close).not.toHaveBeenCalled();
    expect(session.allowed()).toBe(false);
    players = [person];
    await vi.advanceTimersByTimeAsync(1000);
    expect(start).toHaveBeenCalledTimes(1);
    unavailable = true;
    await vi.advanceTimersByTimeAsync(60500);
    expect(session.view().state).toBe("unknown");
    expect(close).not.toHaveBeenCalled();
    unavailable = false;
    players = [];
    await vi.advanceTimersByTimeAsync(60500);
    expect(close).toHaveBeenCalledTimes(1);
    expect(session.view().state).toBe("empty");
    expect(events).toContain(true);
  } finally {
    await session.close();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});

test.each([false, true])(
  "an accepted escort yields only at a verified order boundary, urgent=%s",
  async (urgent) => {
    const a = ground(),
      db = new Store(":memory:"),
      person = {
        name: "Guest",
        session: randomUUID(),
        uuid: randomUUID(),
        at: pt(2),
        dimension: "overworld",
        hungry: false,
      };
    const chest = { world: "simulation", dimension: "overworld", at: pt(0) },
      p = { ...policy, assistance: { follow: true, gift: false } };
    const c = config({
      WORK_ZONE: JSON.stringify(zone),
      PATROL_POLICY: JSON.stringify(p),
      ORDER_CHEST: JSON.stringify(chest),
      ORDER_BRIDGE_TOKEN: "x".repeat(32),
      MC_WORLD: "simulation",
    });
    const o: Invitation = {
      id: randomUUID(),
      kind: "follow",
      owner: person.uuid,
      session: person.session,
      player: person.name,
      dimension: person.dimension,
      world: "simulation",
      policy: policyVersion(c.patrol!),
      reason: "离营",
      urgent,
      expires: Date.now() + 60000,
    };
    db.set("aid.offers", [o]);
    const s = new Scheduler(c, a, db);
    vi.spyOn(s.session, "players").mockReturnValue([person]);
    a.world.entities = [{ name: person.name, kind: "player", at: person.at }];
    a.world.hazards = urgent ? [pt(2)] : [];
    a.world.inventory.oak_log = 6;
    let received = 0,
      atEscort = -1,
      g: Goal | undefined;
    vi.stubGlobal("fetch", async (url: URL | string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      if (String(url).endsWith("/deliver")) {
        received += body.count;
        a.world.inventory.oak_log -= body.count;
        return Response.json({
          ...body,
          status: "delivered",
          debited: 8,
          deposited: 8,
          time: 1,
        });
      }
      return Response.json({ status: "sent" });
    });
    const act = a.act.bind(a);
    a.act = async (action, ...rest) => {
      if (action.id === "collectBlock" && !s.goals.has(o.id)) {
        expect(g?.order?.progress).toBe(6);
        expect(
          s.assistance.reply(randomUUID(), o.session, "接受 " + o.id),
        ).toBe("邀请已失效");
        expect(s.assistance.reply(o.owner, randomUUID(), "接受 " + o.id)).toBe(
          "邀请已失效",
        );
        expect(
          s.assistance.reply(o.owner, o.session, "接受 " + o.id),
        ).toContain("同意");
      }
      if (action.id === "followPlayer") atEscort = received;
      await act(action, ...rest);
    };
    try {
      g = await s.submit("采集8根橡木原木", { owner: randomUUID() });
      await vi.waitFor(
        () => expect(s.goals.get(o.id)?.state).toBe("succeeded"),
        { timeout: 3000 },
      );
      await vi.waitFor(() => expect(g!.state).toBe("succeeded"));
      expect(received).toBe(8);
      expect(atEscort).toBe(urgent ? 0 : 8);
      expect(g.order?.receipt?.id).toBe(g.id);
      expect(s.goals.size).toBe(2);
    } finally {
      await s.close();
      db.close();
      vi.unstubAllGlobals();
    }
  },
);

test("an old pilot retains only its original one-torch allowance", () => {
  const p = {
    id: "example-path-v050",
    world: "simulation",
    zone,
    limits: { torch: 1, cobblestone: 0, berryBushes: 0 },
    routes: policy.routes,
  };
  const cfg = config({
    WORK_ZONE: JSON.stringify(zone),
    PATROL_POLICY: JSON.stringify(p),
  });
  expect(cfg.patrol?.provision).toBeUndefined();
  expect(cfg.patrol?.assistance).toBeUndefined();
  expect(cfg.patrol?.limits).toEqual(p.limits);
});

test("new stock supersedes the previous model plan before a stale action is dispatched", async () => {
  const a = ground(),
    db = new Store(":memory:");
  a.world.inventory = { stick: 1, wooden_pickaxe: 1 };
  const c = config({
      WORK_ZONE: JSON.stringify(zone),
      PATROL_POLICY: JSON.stringify(policy),
      API_KEY: "fixture",
      MODEL: "fixture",
    }),
    s = new Scheduler(c, a, db);
  const model = vi
    .spyOn(s.llm, "planDuty")
    .mockImplementation(async (input) => {
      const scene = input as PlanningScene;
      return {
        value: {
          steps: localSteps(scene),
          success: "measured_target_light",
          stop: "permission changed",
          reason: "fixture",
        },
        model: "controlled",
        tokens: 65,
      };
    });
  const log = db.log.bind(db);
  vi.spyOn(db, "log").mockImplementation((kind, data, id) => {
    log(kind, data, id);
    if (kind === "duty.plan" && model.mock.calls.length === 1)
      a.world.inventory.torch = 1;
  });
  try {
    s.patrol.tick();
    await vi.waitFor(() => expect(db.goals()[0]?.state).toBe("succeeded"));
    expect(model).toHaveBeenCalledTimes(2);
    expect(s.patrol.view().budget.tokens).toBe(130);
    expect(s.patrol.view().harvest.coal).toBe(0);
    expect(
      db
        .history(db.goals()[0].id)
        .filter((e) => e.kind === "duty.dispatch")
        .map((e) => e.detail),
    ).toEqual([expect.objectContaining({ revision: 2, step: "place_torch" })]);
  } finally {
    await s.close();
    db.close();
  }
});
test("a player lighting the path after crafting preserves all four torches and the original resource charges", async () => {
  const a = ground(),
    db = new Store(":memory:"),
    s = new Scheduler(cfg(), a, db);
  const act = a.act.bind(a);
  a.act = async (action, ...args) => {
    await act(action, ...args);
    if (action.id === "craftItem" && action.args.item === "torch")
      a.set(pt(1, -1), "torch");
  };
  try {
    s.patrol.tick();
    await vi.waitFor(() => expect(db.goals()[0]?.state).toBe("cancelled"));
    expect(a.world.inventory.torch).toBe(4);
    expect(s.patrol.view().used.light).toBe(0);
    expect(s.patrol.view().harvest).toEqual({ oak_log: 2, coal: 1 });
  } finally {
    await s.close();
    db.close();
  }
});
test("same dark route produces different decisions for an approaching player and an exposed player", async () => {
  const a = ground(),
    db = new Store(":memory:"),
    s = new Scheduler(
      config({
        WORK_ZONE: JSON.stringify(zone),
        ORDER_BRIDGE_TOKEN: "x".repeat(32),
        PATROL_POLICY: JSON.stringify({
          ...policy,
          assistance: { follow: true, gift: false },
        }),
      }),
      a,
      db,
    );
  const player = {
    uuid: randomUUID(),
    session: randomUUID(),
    name: "Guest",
    at: pt(5, 1),
    dimension: "overworld",
    hungry: false,
  };
  vi.spyOn(s.session, "players").mockImplementation(() => [player]);
  vi.stubGlobal("fetch", async () => Response.json({ status: "sent" }));
  try {
    s.assistance.tick();
    await Promise.resolve();
    await Promise.resolve();
    player.at = pt(3);
    s.assistance.tick();
    await Promise.resolve();
    await Promise.resolve();
    expect(s.assistance.nearRoute(pt(0))).toEqual({
      approaching: true,
      hazard: false,
    });
    expect(s.assistance.view()).toEqual([]);
    a.world.hazards = [pt(5)];
    player.at = pt(5);
    s.assistance.tick();
    await vi.waitFor(() =>
      expect(s.assistance.view()[0]).toMatchObject({
        kind: "follow",
        urgent: true,
      }),
    );
    expect(s.assistance.nearRoute(pt(0))).toEqual({
      approaching: false,
      hazard: true,
    });
    const o = s.assistance.view()[0];
    expect(
      s.assistance.reply(player.uuid, player.session, "拒绝 " + o.id),
    ).toContain("结束");
    expect(s.goals.size).toBe(0);
  } finally {
    await s.close();
    db.close();
    vi.unstubAllGlobals();
  }
});

test("a dark route with a legacy one-torch grant waits for stock without gaining any harvesting rights", async () => {
  const p = { ...policy, provision: undefined };
  const a = ground(),
    db = new Store(":memory:"),
    s = new Scheduler(
      config({
        PATROL_POLICY: JSON.stringify(p),
        WORK_ZONE: JSON.stringify(zone),
      }),
      a,
      db,
    );
  try {
    s.patrol.tick();
    await vi.waitFor(() =>
      expect(db.goals()[0]?.reason).toBe("等待职责资源或复盘"),
    );
    const id = db.goals()[0].id;
    expect(a.blockAt(pt(3))).toBe("oak_log");
    expect(s.patrol.view().harvest.coal).toBe(0);
    a.world.inventory.torch = 1;
    s.patrol.invalidate();
    s.patrol.tick();
    s.start();
    await vi.waitFor(() => expect(s.goals.get(id)?.state).toBe("succeeded"), {
      timeout: 3500,
    });
    expect(s.patrol.view().used.light).toBe(1);
    expect(s.goals.size).toBe(1);
  } finally {
    await s.close();
    db.close();
  }
});

test("a rejected short plan can be corrected once against the same observation and budget", async () => {
  const a = ground(),
    db = new Store(":memory:"),
    c = config({
      WORK_ZONE: JSON.stringify(zone),
      PATROL_POLICY: JSON.stringify(policy),
      API_KEY: "fixture",
      MODEL: "fixture",
    }),
    s = new Scheduler(c, a, db);
  a.world.inventory = { torch: 1 };
  const model = vi
    .spyOn(s.llm, "planDuty")
    .mockImplementation(async (input) => {
      const corrected = Object.hasOwn(input as object, "validationError");
      return {
        value: {
          steps: corrected ? ["place_torch"] : ["harvest_log", "place_torch"],
          success: "measured_target_light",
          stop: "scope changes",
          reason: "fixture",
        },
        model: "controlled",
        tokens: 10,
      };
    });
  try {
    s.patrol.tick();
    await vi.waitFor(() => expect(db.goals()[0]?.state).toBe("succeeded"));
    expect(model).toHaveBeenCalledTimes(2);
    expect(s.patrol.view().budget.tokens).toBe(20);
    expect(db.goals()[0]?.maintenance?.plan?.source).toBe("model");
    expect(s.patrol.view().harvest.oak_log).toBe(0);
  } finally {
    await s.close();
    db.close();
  }
});
