import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { config } from "../../packages/engine/config.ts";
import {
  isAir,
  same,
  type MinecraftAdapter,
  type Pos,
} from "../../packages/engine/contracts.ts";
import { MockAdapter } from "../../packages/engine/embodiment/mock.ts";
import { Store } from "../../packages/engine/memory/store.ts";
import { Scheduler } from "../../packages/engine/runtime/scheduler.ts";
import type { PlaceDecision } from "../../packages/engine/cognition/places.ts";
import type { Presence } from "../../packages/engine/runtime/session.ts";
import {
  GuideMap,
  guideAccess,
  routeCost,
} from "../../packages/engine/cognition/guide-path.ts";

const at = (x: number, z = 0, y = 64) => ({ x, y, z });
const dimension = "overworld",
  world = "simulation",
  owner = randomUUID(),
  other = randomUUID();
const zone = { dimension, min: at(-60, -20, 60), max: at(60, 20, 100) };
test("only the exact observed spawn square permits walking, retaining nested protected structures", () => {
  const center = at(0, 24, 69);
  const square = { dimension, min: at(-16, 8, -64), max: at(16, 40, 319) };
  const asset = { dimension, min: at(2, 24), max: at(2, 24) };
  const cfg = config({
    ADAPTER: "mock",
    SESSION_MODE: "dynamic",
    ORDER_BRIDGE_TOKEN: "private-orders-token-for-guide-tests",
    MC_WORLD: world,
    SPAWN_PILOT: JSON.stringify({
      version: "camp",
      world,
      center,
      protected: [square, asset],
    }),
  });
  const map = (radius?: number) =>
    new GuideMap(
      new MockAdapter(),
      cfg.zone!,
      cfg.pilot!.protected,
      [],
      guideAccess(cfg, radius),
    );
  expect(map().allowed(center)).toBe(false);
  expect(map(15).allowed(center)).toBe(false);
  expect(map(16).walkable(at(0, 24))).toBe(true);
  expect(map(16).walkable(at(2, 24))).toBe(false);
  expect(map(16).walkable(at(97, 24))).toBe(false);
  expect(cfg.pilot!.protected).toEqual([square, asset]);
});

test("a protected chest is a target only; use its registered entrance and leave the other protected cells untouched", () => {
  const chest = at(3, 45, 65),
    front = at(3, 44, 65),
    other = at(4, 44, 65);
  const claim = { dimension, min: front, max: at(4, 45, 65) };
  const cfg = config({
    ADAPTER: "mock",
    SESSION_MODE: "dynamic",
    ORDER_BRIDGE_TOKEN: "private-orders-token-for-guide-tests",
    MC_WORLD: world,
    ORDER_CHEST: JSON.stringify({ world, dimension, at: chest }),
    SPAWN_PILOT: JSON.stringify({
      version: "camp",
      world,
      center: at(0, 24, 69),
      protected: [claim],
    }),
    PATROL_POLICY: JSON.stringify({
      id: "test",
      world,
      zone: { ...zone, max: at(60, 60, 100) },
      limits: { torch: 0, cobblestone: 0 },
      routes: [
        { name: "箱前", points: [front, at(3, 43, 65)], repairs: ["light"] },
      ],
    }),
  });
  const a = new MockAdapter();
  a.set(chest, "chest");
  a.set(at(3, 44), "stone");
  a.set(at(4, 44), "stone");
  a.set(front, "leaf_litter");
  a.set(other, "leaf_litter");
  const map = new GuideMap(
    a,
    cfg.patrol!.zone,
    [claim],
    [],
    guideAccess(cfg, 16),
  );
  expect(map.allowed(chest)).toBe(false);
  expect(map.targetAllowed({ kind: "feet", at: chest })).toBe(false);
  expect(map.landings({ kind: "chest", at: chest })).toEqual([front]);
  expect(map.walkable(other)).toBe(false);
  a.set(chest, "air");
  expect(map.landings({ kind: "chest", at: chest })).toEqual([]);
});

test("leaf litter can be walked on without authorizing removal, placement or passage through other blocks", () => {
  const a = new MockAdapter();
  const map = () => new GuideMap(a, zone, [], []);
  a.set(at(0), "leaf_litter");
  a.set(at(1), "leaf_litter");
  expect(map().step(at(0), at(1))).toBe(true);
  expect(a.blockAt(at(1))).toBe("leaf_litter");
  expect(isAir(a.blockAt(at(1)))).toBe(false);
  a.set(at(1, 0, 65), "leaf_litter");
  expect(map().walkable(at(1))).toBe(false);
  a.set(at(1, 0, 65), "air");
  for (const blocked of [
    "oak_leaves",
    "water",
    "lava",
    "powder_snow",
    "sweet_berry_bush",
    "chest",
    "fire",
  ]) {
    a.set(at(1), blocked);
    expect(map().walkable(at(1)), blocked).toBe(false);
  }
});

test("sand needs an observed, unprotected foundation within three layers on every observation", () => {
  const a = new MockAdapter();
  const map = () => new GuideMap(a, zone, [], []);
  const floor = (depth: number) => at(1, 0, 64 - depth);
  a.set(at(1), "leaf_litter");
  for (let depth = 1; depth <= 3; depth++) {
    a.set(floor(depth), "sand");
    expect(map().step(at(0), at(1))).toBe(true);
  }
  const base = floor(4);
  expect(
    new GuideMap(a, zone, [{ dimension, min: base, max: base }], []).walkable(
      at(1),
    ),
  ).toBe(false);
  for (const block of [
    "air",
    "water",
    "lava",
    "gravel",
    "sand",
    "birch_leaves",
  ]) {
    a.set(base, block);
    expect(map().step(at(0), at(1)), block).toBe(false);
  }
  a.set(base, "stone");
  expect(map().walkable(at(1))).toBe(true);
  const read = a.blockAt.bind(a);
  vi.spyOn(a, "blockAt").mockImplementation((p) =>
    same(p, base) ? (null as unknown as string) : read(p),
  );
  expect(map().walkable(at(1))).toBe(false);
});
const cleanup: Array<() => void | Promise<void>> = [];
const request: PlaceDecision = {
  kind: "place",
  action: "guide",
  reference: "previous",
  source: "identified",
};
const signal = new AbortController().signal;
const wait = (check: () => unknown) =>
  vi.waitFor(() => expect(check()).toBeTruthy(), {
    timeout: 3000,
    interval: 15,
  });
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function tempDB() {
  const dir = mkdtempSync(join(tmpdir(), "mc-guide-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, "db.sqlite");
}
function harness(path = ":memory:", follow = true) {
  const cfg = config({
    ADAPTER: "mock",
    SESSION_MODE: "dynamic",
    ORDER_BRIDGE_TOKEN: "private-orders-token-for-guide-tests",
    MC_WORLD: world,
    WORK_ZONE: JSON.stringify(zone),
    PATROL_POLICY: JSON.stringify({
      id: "trail",
      world,
      zone,
      routes: [],
      limits: { torch: 0, cobblestone: 0 },
      assistance: { gift: false, follow },
    }),
  });
  const store = new Store(path),
    adapter = new MockAdapter(),
    host = new Scheduler(cfg, adapter, store);
  const session = randomUUID();
  const player = {
    uuid: owner,
    name: "Walker",
    session,
    dimension,
    at: at(0),
    hungry: false,
  };
  const witness = {
    ...player,
    uuid: other,
    name: "Witness",
    session: randomUUID(),
  };
  const players = [player, witness];
  const sample = (): Presence => ({
    status: "observed",
    world,
    worker: true,
    workerDimension: dimension,
    workerAt: { ...adapter.world.at },
    players,
  });
  vi.spyOn(host.session, "allowed").mockReturnValue(true);
  vi.spyOn(host.session, "players").mockReturnValue(players);
  vi.spyOn(host.session, "placeWitness").mockImplementation(() => ({
    world,
    dimension,
    players,
    time: Date.now(),
    at: { ...adapter.world.at },
  }));
  const confirm = vi
    .spyOn(host.session, "confirm")
    .mockImplementation(async () => sample());
  const notices: Array<{ owner: string; message: string; deliveryId: string }> =
    [];
  const notify = vi.fn(async (_url: unknown, opts?: RequestInit) => {
    notices.push(JSON.parse(String(opts?.body)));
    return Response.json({ status: "sent" });
  });
  vi.stubGlobal("fetch", notify);
  const model = vi
    .spyOn(host.llm, "understandDialogue")
    .mockResolvedValue({ model: "controlled", value: { decision: request } });
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await host.close();
    store.close();
  };
  cleanup.push(close);
  adapter.start();
  const u = (text = "请带我去上次那儿", pos = at(0)) => ({
    owner,
    session,
    player: player.name,
    admin: false,
    requestId: randomUUID(),
    text,
    issuedAt: Date.now(),
    scene: { world, dimension, at: pos },
  });
  const remember = (pos: Pos, alias = "西坡") =>
    host.places.apply(u("记住这里", pos), {
      kind: "place",
      action: "remember",
      reference: "feet",
      alias,
    });
  const begin = async () => {
    const input = u();
    host.dialogue.receive(input);
    await host.dialogue.tick();
    const g = [...host.goals.values()].find(
      (g) => g.guide?.requestId === input.requestId,
    );
    expect(g).toBeDefined();
    host.reset();
    return g!;
  };
  const routes = () => store.db.prepare("SELECT * FROM guide_routes").all();
  return {
    host,
    adapter,
    store,
    player,
    witness,
    players,
    notices,
    notify,
    model,
    confirm,
    sample,
    u,
    remember,
    begin,
    routes,
    close,
  };
}

test("an acknowledged natural-language request waits, confirms both players, then learns a private route and adapts it after restart", async () => {
  const path = tempDB(),
    f = harness(path);
  f.remember(at(6));
  const g = await f.begin();
  await wait(() => g.guide?.waiting?.reason === "gap");
  expect(g.steps).toBe(4);
  expect(f.routes()).toHaveLength(0);
  await f.host.guide.flush(signal);
  expect(f.notices.at(-1)?.message).toContain("等你");
  f.player.at = at(4);
  await wait(() => g.state === "succeeded");
  expect(g.guide!.arrival).toMatchObject({ worker: at(6), player: at(4) });
  expect(f.routes()).toHaveLength(1);
  expect(f.host.skills.spatial!.summary().total).toBe(0);
  await f.host.guide.flush(signal);
  await f.host.guide.flush(signal);
  expect(
    f.notices.filter((r) => r.message.includes("我们都到了")),
  ).toHaveLength(1);
  expect(f.notices.every((r) => r.owner === owner)).toBe(true);
  expect(f.store.ledger.pending()).toHaveLength(0);
  await expect(
    f.host.library.learn("private_path", g.id, zone),
  ).rejects.toThrow("skill replay");
  await f.close();
  const again = harness(path);
  expect(again.host.guide.control(again.u(), "route")).toContain("路面和净空");
  expect(
    again.host.guide.control({ ...again.u(), owner: other }, "route"),
  ).not.toContain("西坡");
  expect(
    again.host.guide.control({ ...again.u(), session: randomUUID() }, "route"),
  ).toContain("暂时不能核实");
  again.adapter.world.hazards = [at(3)];
  expect(again.host.guide.control(again.u(), "route")).toContain("危险");
  again.adapter.world.hazards = [];
  const invisible = vi
    .spyOn(again.adapter as MinecraftAdapter, "blockAt")
    .mockReturnValue(null);
  expect(again.host.guide.control(again.u(), "route")).toContain("看不全");
  invisible.mockRestore();
  expect(again.host.skills.spatial!.summary().total).toBe(0);
  expect(again.host.guide.control(again.u(), "history", "西坡")).toContain(
    "我们都到了",
  );
  expect(
    again.host.guide.control(again.u(), "history", "未去过的桥"),
  ).toContain("没有找到");
  expect(again.host.guide.control(again.u(), "history")).toContain(
    "我们都到了",
  );
  expect(
    again.host.guide.control({ ...again.u(), owner: other }, "history"),
  ).not.toContain("西坡");
  expect(
    again.host.places.apply({ ...again.u(), owner: other }, request),
  ).not.toContain("西坡");
  const next = await again.begin();
  await wait(() => next.guide?.waiting?.reason === "gap");
  expect(next.guide!.reused).toBe(4);
  again.adapter.set(at(5), "stone");
  again.adapter.set(at(5, 0, 65), "stone");
  expect(again.host.guide.control(again.u(), "route")).toContain("被挡住");
  again.player.at = at(4, -1);
  await wait(() => next.state === "succeeded");
  expect(next.guide!.reroutes).toBe(1);
  expect(next.guide!.walked).toBe(8);
  expect(next.guide!.trail.some((p) => same(at(5), p))).toBe(false);
  expect(again.routes()).toHaveLength(1);
  expect(JSON.parse(String(again.routes()[0].trail))).toEqual(
    next.guide!.trail,
  );
});

test("a named public road can be checked without a guided walk even if the model chose guide_control", () => {
  const f = harness();
  f.host.cfg.patrol!.routes.push({
    name: "北栈桥",
    points: [at(0), at(1)],
    repairs: ["light"],
  });
  const u = f.u("登记的北栈桥现在通不通？");
  expect(f.host.guide.control(u, "route", "北栈桥")).toContain(
    "净空符合通行条件",
  );
  f.adapter.set(at(1), "stone");
  expect(f.host.guide.control(u, "route")).toContain("不符合通行条件");
  expect(
    f.host.guide.control(f.u("上次的路呢"), "route", "北栈桥"),
  ).not.toContain("不符合通行条件");
  expect(
    f.host.guide.control(
      { ...u, scene: { ...u.scene, world: "other" } },
      "route",
    ),
  ).not.toContain("不符合通行条件");
  expect(f.host.skills.spatial!.summary().total).toBe(0);
  expect(f.host.goals.size).toBe(0);
});

test("a shorter safe route wins after the obstruction on a private trip is removed", async () => {
  const f = harness();
  f.remember(at(4));
  f.adapter.set(at(1), "stone");
  f.adapter.set(at(1, 0, 65), "stone");
  const detour = await f.begin();
  await wait(() => !!detour.guide?.waiting);
  f.player.at = at(3);
  await wait(() => detour.state === "succeeded");
  expect(detour.guide?.walked).toBe(6);
  await f.host.guide.flush(signal);
  f.adapter.world.at = at(0);
  f.player.at = at(0);
  f.adapter.set(at(1), "air");
  f.adapter.set(at(1, 0, 65), "air");
  const direct = await f.begin();
  // The fixture has no periodic scheduler. Dispatch the second departure
  // only when the normal notification interval has elapsed.
  await vi.waitFor(
    async () => {
      await f.host.dialogue.tick();
      expect(direct.guide?.acknowledged).toBe(true);
    },
    { timeout: 3000 },
  );
  f.host.reset();
  await wait(() => direct.guide?.waiting?.reason === "arrival");
  f.player.at = at(3);
  await wait(() => direct.state === "succeeded");
  expect(direct.guide).toMatchObject({ walked: 4, reused: 0 });
  expect(
    f.store.history(direct.id).some((e) => e.kind === "guide.shorter"),
  ).toBe(true);
  expect(f.host.skills.spatial?.summary().total).toBe(0);
});

test("a timely stop defeats an earlier unresolved model answer, including an ambiguous destination", async () => {
  const f = harness();
  f.remember(at(4));
  f.remember(at(7), "桥头");
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  f.model.mockImplementationOnce(async () => {
    await pending;
    return { model: "controlled", value: { decision: request } };
  });
  const input = f.u();
  f.host.dialogue.receive(input);
  const stop = f.u("停止带路");
  f.host.dialogue.receive(stop);
  f.host.dialogue.receive(stop);
  release();
  await f.host.dialogue.tick();
  expect(f.model).toHaveBeenCalledTimes(1);
  expect(f.host.goals.size).toBe(0);
  expect(f.host.places.context(f.u()).choice).toBeUndefined();
  expect(
    f.store.db
      .prepare("SELECT reply FROM dialogue_turns WHERE id=?")
      .get(input.requestId)?.reply,
  ).toContain("停止请求");
});

test("a missed departure is never dispatched or replayed after cancellation", async () => {
  const f = harness();
  f.remember(at(5));
  f.notify.mockResolvedValueOnce(Response.json({ status: "offline" }));
  const g = await f.begin();
  expect(g.guide!.acknowledged).toBe(false);
  expect(g.steps).toBe(0);
  f.host.dialogue.receive(f.u("不用带路了"));
  expect(g.state).toBe("cancelled");
  expect(
    f.store.db
      .prepare("SELECT delivered FROM dialogue_turns WHERE id=?")
      .get(g.guide!.requestId)?.delivered,
  ).toBe(-1);
  expect(f.store.ledger.pending()).toHaveLength(0);
  expect(f.routes()).toHaveLength(0);
});

test("identity and dimension bind ambiguous choices; a plain location query cannot accept a trip", () => {
  const f = harness();
  f.remember(at(5), "家");
  f.remember(at(-2), "基地");
  const home = { ...request, reference: "home" as const };
  const pick: PlaceDecision = {
    kind: "place",
    action: "choose",
    reference: "named",
    name: "1",
  };
  expect(f.host.places.apply(f.u(), home)).toContain("去哪一处");
  expect(
    f.host.places.apply({ ...f.u(), session: randomUUID() }, pick),
  ).toContain("没有待确认");
  expect(
    f.host.places.apply(
      { ...f.u(), scene: { ...f.u().scene, dimension: "the_nether" } },
      pick,
    ),
  ).toContain("没有待确认");
  expect(
    f.host.places.apply(f.u(), { ...pick, name: "家", action: "identify" }),
  ).toContain("你指的是");
  expect(f.host.goals.size).toBe(0);
  expect(f.host.places.apply(f.u(), home)).toContain("去哪一处");
  expect(f.host.places.apply(f.u(), pick)).toContain("我来带你去");
});

test("a player's active pause, resume and stop stay local, without granting control to bystanders", async () => {
  const f = harness();
  f.remember(at(9));
  const g = await f.begin();
  await wait(() => g.guide?.waiting);
  expect(
    f.host.guide.control(
      { ...f.u(), owner: other, session: f.witness.session },
      "stop",
    ),
  ).toContain("没有正在");
  f.host.dialogue.receive(f.u("等我一下！"));
  expect(g.guide!.waiting?.reason).toBe("asked");
  f.player.at = at(4);
  f.host.dialogue.receive(f.u("继续带路"));
  await wait(() => g.steps > 4);
  f.host.dialogue.receive(f.u("停止带路"));
  expect(g.state).toBe("cancelled");
  expect(f.model).toHaveBeenCalledTimes(1);
  expect(f.store.ledger.pending()).toHaveLength(0);
  expect(f.routes()).toHaveLength(0);
});

test.each([
  "relogin",
  "dimension",
  "revocation",
  "policy",
  "deadline",
  "wait",
  "danger",
  "emergency",
  "urgent",
  "disable",
] as const)(
  "guide stops on %s, even if a bystander keeps the server awake",
  async (reason) => {
    const f = harness();
    f.remember(at(9));
    const g = await f.begin();
    await wait(() => g.guide?.waiting);
    switch (reason) {
      case "relogin":
        f.player.session = randomUUID();
        break;
      case "dimension":
        f.player.dimension = "the_nether";
        break;
      case "revocation":
        f.host.controlPatrol("revoke");
        break;
      case "policy":
        f.host.cfg.patrol!.id = "replaced";
        break;
      case "urgent":
        vi.spyOn(f.host.assistance, "urgentWaiting").mockReturnValue(true);
        break;
      case "disable":
        f.host.skills.enable("moveTo", false);
        break;
      case "deadline":
        g.guide!.expires = Date.now();
        break;
      case "wait":
        g.guide!.waiting!.since -= 30001;
        break;
      case "danger":
        f.adapter.world.danger = true;
        break;
      case "emergency":
        f.host.emergency();
        f.host.reset();
        break;
    }
    f.host.guide.tick();
    expect(g.state).toBe("cancelled");
    expect(g.guide!.arrival).toBeUndefined();
    expect(f.routes()).toHaveLength(0);
    expect(f.store.ledger.pending()).toHaveLength(0);
    expect(() => f.host.control(g.id, "resume")).toThrow();
  },
);

test("preemption cancels a live trip without carrying old consent into the next dispatch", async () => {
  const f = harness();
  f.remember(at(6));
  const g = await f.begin();
  await wait(() => g.guide?.waiting);
  expect(() => f.host.control(g.id, "pause")).toThrow("同行者");
  const job = await f.host.submit("检查库存", {
    intent: { kind: "single", skill: "getInventory", args: {} },
  });
  await wait(() => job.state === "succeeded");
  expect(g.state).toBe("cancelled");
  expect(g.reason).toContain("更紧迫");
  expect(f.routes()).toHaveLength(0);
  expect(f.adapter.world.at).toEqual(at(4));
});

test("crash recovery interrupts only the guide dispatch and never resumes a trip from the old login", async () => {
  const path = tempDB(),
    f = harness(path);
  f.remember(at(8));
  f.notify.mockResolvedValueOnce(Response.json({ status: "offline" }));
  const g = await f.begin();
  g.state = "running";
  f.store.save(g);
  const id = f.store.ledger.begin(g.id, "guide.move", { at: at(1) }, {});
  await f.close();
  const second = harness(path);
  const recovered = second.host.goals.get(g.id)!;
  expect(recovered.state).toBe("cancelled");
  expect(recovered.reason).toContain("重启");
  expect(
    second.store.db.prepare("SELECT state FROM actions WHERE id=?").get(id)
      ?.state,
  ).toBe("interrupted");
  expect(second.routes()).toHaveLength(0);
  await second.host.dialogue.tick();
  expect(second.notices.map((n) => n.message)).toEqual([
    expect.stringContaining("重启"),
  ]);
});

test("a wall that exceeds the remaining path allowance never causes a partial departure", async () => {
  const f = harness();
  f.remember(at(48));
  f.adapter.set(at(2), "stone");
  f.adapter.set(at(2, 0, 65), "stone");
  const g = await f.begin();
  await wait(() => g.state === "cancelled");
  expect(g.reason).toContain("找不到");
  expect(g.steps).toBe(0);
  expect(f.routes()).toHaveLength(0);
});

test("a stop in flight interrupts the motion ticket without spending materials or learning a result", async () => {
  const f = harness();
  f.remember(at(6));
  f.adapter.latency = 900;
  const g = await f.begin();
  await wait(() => f.store.ledger.pending(g.id).length);
  f.host.dialogue.receive(f.u("停止带路"));
  expect(g.state).toBe("cancelled");
  expect(f.store.ledger.pending()).toHaveLength(0);
  expect(
    f.store.db.prepare("SELECT state FROM actions WHERE goal=?").get(g.id)
      ?.state,
  ).toBe("interrupted");
  expect(f.store.db.prepare("SELECT count(*) AS n FROM charges").get()?.n).toBe(
    0,
  );
  expect(f.routes()).toHaveLength(0);
});

test("a blockage at dispatch replans before any motion ticket is issued", async () => {
  const f = harness();
  f.remember(at(2));
  f.confirm
    .mockResolvedValueOnce(f.sample())
    .mockImplementationOnce(async () => {
      f.adapter.set(at(1), "stone");
      f.adapter.set(at(1, 0, 65), "stone");
      return f.sample();
    });
  const g = await f.begin();
  await wait(() => g.guide?.waiting?.reason === "arrival");
  f.player.at = at(2, 1);
  await wait(() => g.state === "succeeded");
  expect(g.guide!.reroutes).toBe(1);
  expect(g.steps).toBe(4);
  expect(
    f.store.db
      .prepare("SELECT count(*) AS n FROM events WHERE kind='skill.deferred'")
      .get()?.n,
  ).toBe(1);
  expect(
    f.store.db
      .prepare("SELECT count(*) AS n FROM activity WHERE kind='skill.fail'")
      .get()?.n,
  ).toBe(0);
  expect(
    f.store.db
      .prepare("SELECT count(*) AS n FROM actions WHERE goal=?")
      .get(g.id)?.n,
  ).toBe(4);
  expect(g.guide!.trail).not.toContainEqual(at(1));
});

test("an airborne companion at dispatch causes a wait until a grounded sample, with no movement ticket issued", async () => {
  const f = harness();
  f.remember(at(2));
  f.confirm
    .mockResolvedValueOnce(f.sample())
    .mockImplementationOnce(async () => {
      f.player.at = at(0, 0, 65);
      return f.sample();
    });
  const g = await f.begin();
  await wait(() => g.guide?.waiting?.reason === "gap");
  expect(g.steps).toBe(0);
  expect(
    f.store.db
      .prepare("SELECT count(*) AS n FROM actions WHERE goal=?")
      .get(g.id)?.n,
  ).toBe(0);
  f.player.at = at(0);
  await wait(() => g.state === "succeeded");
  expect(g.steps).toBe(2);
  expect(
    f.store.db
      .prepare(
        "SELECT json_extract(detail,'$.reason') AS reason FROM events WHERE kind='skill.deferred'",
      )
      .get()?.reason,
  ).toContain("等待同行者");
  expect(
    f.store.db
      .prepare(
        "SELECT n FROM activity WHERE skill='moveTo' AND kind='skill.ok'",
      )
      .get()?.n,
  ).toBe(2);
  expect(
    f.store.db
      .prepare(
        "SELECT n FROM activity WHERE skill='moveTo' AND kind='skill.fail'",
      )
      .get(),
  ).toBeUndefined();
});

test("the dispatch-time observer can veto a step approved by the earlier snapshot", async () => {
  const f = harness();
  f.remember(at(8));
  f.confirm
    .mockResolvedValueOnce(f.sample())
    .mockResolvedValueOnce({ ...f.sample(), players: [f.witness] });
  const g = await f.begin();
  await wait(() => g.state === "cancelled");
  expect(g.steps).toBe(0);
  expect(f.adapter.world.at).toEqual(at(0));
  expect(
    f.store.db
      .prepare(
        "SELECT n FROM activity WHERE skill='moveTo' AND kind='skill.fail'",
      )
      .get()?.n,
  ).toBe(1);
  expect(f.routes()).toHaveLength(0);
});

test("no false joint arrival across a wall and no recorded route when the traveller never arrives", async () => {
  const f = harness();
  f.remember(at(4));
  const g = await f.begin();
  await wait(() => g.guide?.waiting?.reason === "arrival");
  expect(g.state).toBe("running");
  f.adapter.set(at(3), "stone");
  f.adapter.set(at(3, 0, 65), "stone");
  f.player.at = at(2);
  await f.host.guide.flush(signal);
  await new Promise((done) => setTimeout(done, 400));
  expect(g.guide!.arrival).toBeUndefined();
  expect(f.routes()).toHaveLength(0);
  f.player.at = at(4, 1);
  await wait(() => g.state === "succeeded");
});

test("a stale, distant, unauthorized or unnamed goal does not dispatch movement", () => {
  const f = harness();
  expect(
    f.host.places.apply(f.u(), { ...request, reference: "home" }),
  ).toContain("还不确定");
  expect(
    f.host.places.apply(f.u(), { ...request, reference: "here" }),
  ).toContain("认识的地点");
  f.remember(at(6));
  expect(
    f.host.places.apply({ ...f.u(), issuedAt: Date.now() - 31000 }, request),
  ).toContain("已过期");
  f.player.at = at(-5);
  expect(f.host.places.apply(f.u(), request)).toContain("靠近我");
  f.player.at = at(0);
  f.remember(at(61), "越界");
  expect(f.host.places.apply(f.u(), { ...request, name: "越界" })).toContain(
    "授权范围外",
  );
  f.remember(at(53), "太远");
  expect(f.host.places.apply(f.u(), { ...request, name: "太远" })).toContain(
    "48 格",
  );
  expect(f.host.goals.size).toBe(0);
  const no = harness(":memory:", false);
  no.remember(at(1));
  expect(no.host.places.apply(no.u(), request)).toContain("没有启用");
});

test("authority, unknown cells, hazards, head clearance, slopes and path budget are hard constraints", () => {
  const a = new MockAdapter();
  const map = () => new GuideMap(a, zone, [], []);
  const blocked = new GuideMap(
    a,
    zone,
    [{ dimension, min: at(1, 0, 63), max: at(1, 0, 63) }],
    [],
  );
  expect(blocked.walkable(at(1))).toBe(false);
  expect(blocked.route(at(0), [at(2)], 3)).toBeUndefined();
  expect(routeCost(blocked.route(at(0), [at(2)], 4)!)).toBe(4);
  expect(new GuideMap(a, zone, [], [at(3)]).walkable(at(0))).toBe(false);
  expect(
    new GuideMap(
      a,
      { ...zone, circle: { x: 0, z: 0, radius: 2 } },
      [],
      [],
    ).walkable(at(2, 1)),
  ).toBe(false);
  a.set(at(1), "stone");
  expect(map().step(at(0), at(1, 0, 65))).toBe(true);
  expect(routeCost(map().route(at(0), [at(2)], 4)!)).toBe(4);
  a.set(at(0, 0, 66), "stone");
  expect(map().step(at(0), at(1, 0, 65))).toBe(false);
  a.set(at(2), "chest");
  expect(map().landings({ kind: "chest", at: at(2) })).not.toContainEqual(
    at(2),
  );
  expect(map().landings({ kind: "block", at: at(-1, 0, 63) })).toEqual([
    at(-1),
  ]);
  const read = vi.spyOn(a, "blockAt");
  read.mockImplementationOnce(() => null as unknown as string);
  expect(map().walkable(at(0))).toBe(false);
});
