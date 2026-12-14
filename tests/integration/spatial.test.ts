import { afterEach, expect, test, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { config } from "../../packages/engine/config.ts";
import {
  type Pos,
  type MinecraftAdapter,
} from "../../packages/engine/contracts.ts";
import {
  GuideMap,
  routeCost,
} from "../../packages/engine/cognition/guide-path.ts";
import { MockAdapter } from "../../packages/engine/embodiment/mock.ts";
import {
  RoadBook,
  roadLimits,
  type Duty,
} from "../../packages/engine/memory/roads.ts";
import { Store } from "../../packages/engine/memory/store.ts";
import { Spatial } from "../../packages/engine/runtime/spatial.ts";
import { Registry } from "../../packages/engine/runtime/skills.ts";
import { Exploration } from "../../packages/engine/runtime/exploration.ts";

const cleanup: (() => void)[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const fn of cleanup.splice(0).reverse()) fn();
});
const at = (x: number, z = 0, y = 64) => ({ x, y, z });
const zone = {
  dimension: "overworld",
  min: at(-12, -12, 60),
  max: at(90, 12, 72),
};
const cfg = () =>
  config({
    WORK_ZONE: JSON.stringify(zone),
    PATROL_POLICY: JSON.stringify({
      id: "camp",
      world: "simulation",
      zone,
      limits: { torch: 0, cobblestone: 0 },
      routes: [{ name: "南路", points: [at(0), at(1)], repairs: ["light"] }],
    }),
  });
const signal = new AbortController().signal;
function setup(path = ":memory:") {
  const store = new Store(path),
    config = cfg(),
    a = new MockAdapter();
  a.start();
  const close = () => {
    if (store.db.isOpen) store.close();
  };
  cleanup.push(close);
  const spatial = new Spatial(store, config, a, () => 16);
  const skills = new Registry(a, store, zone);
  skills.spatial = spatial;
  const book = new RoadBook(store, config, "overworld", 16);
  const view = (duty: Duty = "guide") => spatial.view(a.snapshot(), duty, 48)!;
  const share = (duty: Duty, points: Pos[], time = Date.now()) => {
    const map = view(duty).map;
    book.record(
      duty,
      points.slice(1).map((p, i) => {
        const passage = map.passage(points[i], p);
        if (passage.state !== "clear") throw Error("invalid test path");
        return { from: points[i], to: p, surface: passage.surface, time };
      }),
    );
  };
  const trips = new Exploration(store, a, skills, zone, "camp");
  return { a, config, store, book, view, share, spatial, skills, trips, close };
}
const west = [at(0), at(-1), at(-1, 1), at(-1, 2), at(0, 2)];
const east = [at(0), at(1), at(1, 1), at(1, 2), at(0, 2)];
function wall(a: MockAdapter) {
  a.set(at(0, 1), "stone");
  a.set(at(0, 1, 65), "stone");
}

test("equal length forks use directed subpaths from two tasks with different endpoints after restart", () => {
  const dir = mkdtempSync(join(tmpdir(), "spatial-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "agent.sqlite");
  const f = setup(path);
  f.share("inspection", west.slice(0, 3));
  f.share("supply", west.slice(2));
  f.close();
  const g = setup(path);
  wall(g.a);
  const v = g.view();
  const start = at(0, -1),
    end = at(0, 3);
  expect(v.map.route(start, [end], 6)).toEqual([start, ...east, end]);
  expect(v.map.route(start, [end], 6, v.preference)).toEqual([
    start,
    ...west,
    end,
  ]);
  expect(v.map.route(end, [start], 6, v.preference)).toEqual([
    end,
    ...east.toReversed(),
    start,
  ]);
  expect(v.map.route(start, [end], 5, v.preference)).toBeUndefined();
  expect(g.book.summary()).toMatchObject({
    total: 4,
    recent: 4,
    transferred: 0,
    reused: 0,
  });
  g.a.set(at(0, 1), "air");
  g.a.set(at(0, 1, 65), "air");
  const open = g.view();
  expect(routeCost(open.map.route(start, [end], 6, open.preference)!)).toBe(4);
});

test("world, dimension, authority and observed spawn protection separate learning", () => {
  const { store, book, share, config, spatial, a } = setup();
  share("guide", west);
  expect(book.summary().recent).toBe(4);
  for (const other of [
    new RoadBook(store, { ...config, world: "elsewhere" }, "overworld", 16),
    new RoadBook(store, config, "the_nether", 16),
    new RoadBook(store, config, "overworld", 15),
    new RoadBook(store, config, "overworld"),
    new RoadBook(
      store,
      { ...config, patrol: { ...config.patrol!, id: "another" } },
      "overworld",
      16,
    ),
    new RoadBook(
      store,
      { ...config, zone: { ...zone, max: at(18, 12, 72) } },
      "overworld",
      16,
    ),
  ])
    expect(other.nearby(at(0), 48)).toEqual([]);
  expect(
    spatial.view({ ...a.snapshot(), world: "other" }, "guide", 48),
  ).toBeUndefined();
  expect(
    spatial.view({ ...a.snapshot(), online: false }, "guide", 48),
  ).toBeUndefined();
  expect(spatial.publicOrigin(at(2))).toBe(false);
  expect(spatial.publicOrigin(at(1))).toBe(true);
});

test("physical changes revoke both directions and only a new crossing reopens its own direction", () => {
  const { a, share, view, spatial, book } = setup();
  share("guide", [at(0), at(1), at(0)]);
  let now = Date.now();
  const refresh = () => spatial.refresh(a.snapshot(), (now += 2200));
  a.set(at(1, 0, 63), "air");
  refresh();
  expect(book.summary()).toMatchObject({ blocked: 2, recent: 0 });
  expect(book.summary().changes.every((c) => c.reason === "support")).toBe(
    true,
  );
  a.set(at(1, 0, 63), "stone");
  refresh();
  expect(book.summary()).toMatchObject({ blocked: 0, recheck: 2, recent: 0 });
  expect(view().hint(at(0), at(1))).toBeUndefined();
  expect(view().intact([at(0), at(1)])).toBe(false);
  share("supply", [at(0), at(1)], now + 1);
  expect(book.summary(now + 2)).toMatchObject({
    recent: 1,
    recheck: 1,
    walks: 3,
  });
  a.set(at(1, 0, 63), "oak_planks");
  refresh();
  expect(book.summary(now)).toMatchObject({ recent: 0, recheck: 2 });
  expect(book.summary(now).changes.some((c) => c.reason === "changed")).toBe(
    true,
  );
});

test("a mob, an unloaded block and a report do not certify a change or renew a stale edge", () => {
  const { a, share, view, book, spatial, store } = setup();
  const time = Date.now() - roadLimits.age;
  share("guide", west, time);
  a.world.hazards = [at(-1)];
  expect(view().map.step(at(0), at(-1))).toBe(false);
  spatial.refresh(a.snapshot());
  a.world.hazards = [];
  vi.spyOn(a as MinecraftAdapter, "blockAt").mockReturnValue(null);
  store.set("route.hints", { south: { time: Date.now() } });
  spatial.refresh(a.snapshot(), Date.now() + 3000);
  expect(view().check(at(0), at(-1)).passage.state).toBe("unknown");
  expect(book.summary()).toMatchObject({
    blocked: 0,
    stale: 4,
    recent: 0,
    changes: [],
  });
  vi.restoreAllMocks();
  expect(view().hint(at(0), at(-1))).toBeUndefined();
  expect(book.nearby(at(0), 1)[0].verified).toBe(time);
});

test("a visible obstruction invalidates a path without affecting a remote fork", () => {
  const { a, share, view, spatial, book } = setup();
  share("supply", west);
  share("supply", [at(30), at(31)]);
  a.set(at(-1, 1, 65), "stone");
  a.set(at(30), "stone");
  spatial.refresh(a.snapshot());
  expect(book.summary()).toMatchObject({ blocked: 2, recent: 3 });
  expect(book.summary().changes.every((c) => c.reason === "clearance")).toBe(
    true,
  );
  expect(view().check(at(30), at(31)).passage.state).toBe("obstruction");
  expect(book.summary().blocked).toBe(3);
  expect(view().hint(at(-1, 2), at(0, 2))).toBe("supply");
});

test("a new obstacle after planning vetoes supply under the skill lock and learns no movement", async () => {
  const { a, share, view, skills, book, store } = setup();
  share("guide", west);
  const plan = view("supply");
  expect(plan.hint(at(0), at(-1))).toBe("guide");
  skills.confirmSession = async () => {
    a.set(at(-1), "stone");
  };
  const act = vi.spyOn(a, "act");
  await expect(
    skills.walk(at(0), at(-1), signal, "test", plan),
  ).rejects.toThrow("移动前");
  expect(act).not.toHaveBeenCalled();
  expect(book.summary()).toMatchObject({
    blocked: 1,
    walks: 4,
    transferred: 0,
  });
  expect(store.ledger.pending()).toHaveLength(0);
});

test("a refusal, wrong postcondition, teleport or changed scope cannot create cross-task evidence", async () => {
  const { a, view, config, skills, book } = setup();
  const plan = view("inspection");
  await expect(skills.walk(at(2), at(1), signal, "test", plan)).rejects.toThrow(
    "移动前",
  );
  vi.spyOn(a, "act").mockImplementationOnce(async () => {
    a.world.at = at(2);
  });
  await expect(
    skills.walk(at(0), at(1), signal, "test", plan),
  ).rejects.toThrow();
  a.world.at = at(0);
  config.patrol!.id = "changed";
  await expect(skills.walk(at(0), at(1), signal, "test", plan)).rejects.toThrow(
    "移动前",
  );
  expect(book.summary().total).toBe(0);
});

test("a normal loaded approach takes a verified guide prefix, defers to a blocked bridge and preserves cargo limits", async () => {
  const { a, share, trips, book, store } = setup();
  wall(a);
  share("guide", west);
  (a as MinecraftAdapter).observedPath = () => JSON.stringify(east.slice(1));
  const target = at(0, 3);
  expect(trips.needsSurvey(target, false)).toBe(true);
  const travel = (goal: string) =>
    trips.approach(goal, target, true, true, signal);
  await travel("first");
  expect(book.summary()).toMatchObject({ walks: 8, transferred: 4, reused: 4 });
  const moves = (id: string) =>
    store
      .history(id)
      .toReversed()
      .filter((e) => e.kind === "skill.ok")
      .map((e) => (e.detail as { result: Pos }).result);
  expect(moves("first")).toEqual(west.slice(1));
  a.world.at = at(0);
  a.set(at(-1, 1, 63), "air");
  a.set(at(-1, 1, 62), "air");
  await travel("second");
  expect(moves("second")).toEqual(east.slice(1));
  expect(book.summary().transferred).toBe(4);
  a.world.at = at(0, -10);
  (a as MinecraftAdapter).observedPath = () => JSON.stringify([at(0, -9)]);
  expect(trips.needsSurvey(target, false)).toBe(false);
  await expect(
    trips.approach("too-far", at(45, -10), true, true, signal),
  ).rejects.toThrow("间隔");
  expect(a.world.at).toEqual(at(0, -10));
  expect(book.summary().total).toBe(8);
});

test("an obstacle at the final dispatch check causes a bounded cargo replan with no phantom distance", async () => {
  const { a, book, share, store, trips, skills } = setup();
  wall(a);
  share("guide", west);
  let called = 0;
  skills.confirmSession = async () => {
    if (++called !== 1) return;
    a.set(at(-1), "stone");
    a.set(at(-1, 0, 65), "stone");
  };
  await trips.approach("loaded", at(0, 3), true, true, signal);
  expect(called).toBe(5);
  expect(
    store.history("loaded").filter((e) => e.kind === "skill.deferred"),
  ).toHaveLength(1);
  expect(
    store.history("loaded").filter((e) => e.kind === "skill.fail"),
  ).toHaveLength(0);
  expect(store.history("loaded")[0].detail).toMatchObject({
    walked: 4,
    transferred: 0,
  });
  expect(trips.known(at(0, 3))?.trip).toBeUndefined();
  expect(book.summary()).toMatchObject({
    blocked: 1,
    transferred: 0,
    walks: 8,
  });
});

test("a cap bounds persisted evidence and SQL cannot represent diagonal or duplicate-direction shortcuts", () => {
  const { book } = setup();
  const time = Date.now() - 5000;
  const edges = Array.from({ length: roadLimits.capacity + 1 }, (_, i) => ({
    from: at(i),
    to: at(i + 1),
    surface: "dirt",
    time: time + i,
  }));
  book.record("supply", edges);
  expect(book.summary().total).toBe(roadLimits.capacity);
  expect(book.nearby(at(0), 0)).toEqual([]);
  expect(() => book.record("guide", [{ ...edges[0], to: at(1, 1) }])).toThrow();
  expect(book.summary().total).toBe(roadLimits.capacity);
});

test("a non-public departure can teach only a contiguous approach, never its own neighbourhood", () => {
  const { spatial } = setup();
  const path = Array.from({ length: 16 }, (_, i) => at(i + 2));
  const trace = path
    .slice(1)
    .map((to, i) => ({ from: path[i], to, surface: "dirt", time: Date.now() }));
  const shared = spatial.publicApproach(path[0], at(18), trace);
  expect(shared.map((e) => e.from.x)).toEqual([10, 11, 12, 13, 14, 15, 16]);
  expect(spatial.publicApproach(at(13), at(18), trace)).toHaveLength(0);
});

test("a direct delivery requires a complete physical trace to the specified chest, discarding disconnects and jumps", () => {
  const { a, book, config, store } = setup();
  const target = at(6);
  const c = {
    ...config,
    chest: { at: target, dimension: "overworld", world: "simulation" },
  };
  const spatial = new Spatial(store, c, a, () => 16);
  a.set(target, "chest");
  expect(spatial.trackDelivery(a.snapshot(), at(7))).toBeUndefined();
  const trip = (cells: number[], arrived: number, dim = "overworld") => {
    a.world.at = at(0);
    const record = spatial.trackDelivery(a.snapshot(), target)!;
    for (const x of cells) a.events.emit("walked", at(x), dim);
    a.world.at = at(arrived);
    record.finish(a.snapshot());
    record.close();
    expect(a.events.listenerCount("walked")).toBe(0);
  };
  trip([1, 2, 5], 5);
  trip([1, 2, 3, 4], 5);
  trip([1, 2, 3], 3);
  trip([1, 2, 3, 4, 5], 5, "the_nether");
  expect(spatial.summary().total).toBe(0);
  trip([1, 2, 3, 4, 5], 5);
  expect(spatial.summary()).toMatchObject({ total: 5, recent: 5, reused: 0 });
  expect(book.summary().total).toBe(0);
});

test.each([
  { origin: 2, target: 18, edges: 7, first: 10 },
  { origin: 2, target: 7, edges: 0, first: 0 },
  { origin: 0, target: 18, edges: 17, first: 0 },
])(
  "a native chest delivery from $origin shares only the eligible end of the trace",
  ({ origin, target: dest, edges, first }) => {
    const { a, config, store } = setup();
    const target = at(dest);
    config.chest = { at: target, dimension: "overworld", world: "simulation" };
    const spatial = new Spatial(store, config, a, () => 16);
    a.set(target, "chest");
    a.world.at = at(origin);
    const tracker = spatial.trackDelivery(a.snapshot(), target)!;
    for (let x = origin + 1; x < dest; x++)
      a.events.emit("walked", at(x), "overworld");
    a.world.at = at(dest - 1);
    tracker.finish(a.snapshot());
    tracker.close();
    expect(spatial.summary().walks).toBe(edges);
    expect(
      store.db
        .prepare("SELECT x FROM road_edges ORDER BY x")
        .all()
        .map((r) => r.x),
    ).toEqual(Array.from({ length: edges }, (_, i) => first + i));
  },
);

test.each([0, 2])(
  "a short loaded delivery from %i applies the chest approach boundary",
  async (origin) => {
    const { a, config, trips, store } = setup();
    const target = at(10);
    config.chest = { at: target, dimension: "overworld", world: "simulation" };
    a.set(target, "chest");
    a.world.at = at(origin);
    await trips.approach("private-start", target, true, true, signal);
    expect(a.world.at).toEqual(at(9));
    const xs = store.db
      .prepare("SELECT x FROM road_edges ORDER BY x")
      .all()
      .map((r) => r.x);
    expect(xs).toEqual(origin === 0 ? [0, 1, 2, 3, 4, 5, 6, 7, 8] : [7, 8]);
  },
);

test("a paused sharing policy cannot publish or activate hints and does not rewrite prior evidence", () => {
  const { a, book, config, store, share } = setup();
  share("guide", west);
  const paused = new Spatial(
    store,
    config,
    a,
    () => 16,
    () => false,
  );
  const view = paused.view(a.snapshot(), "supply", 24)!;
  expect(view.hint(at(0), at(-1))).toBeUndefined();
  paused.publish(view, [
    {
      from: at(0),
      to: at(1),
      surface: "air/0/dirt>air/0/dirt",
      time: Date.now(),
    },
  ]);
  a.set(at(-1), "stone");
  paused.refresh(a.snapshot());
  expect(book.summary()).toMatchObject({ total: 4, recent: 4 });
});

test("landmarks persist independently of walked edges, preserve uncertainty and distinguish removal from replacement", () => {
  const dir = mkdtempSync(join(tmpdir(), "spatial-sites-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "agent.sqlite");
  function open() {
    const { a, config, store, close } = setup(path);
    config.chest = { at: at(2), dimension: "overworld", world: "simulation" };
    const spatial = new Spatial(store, config, a, () => 16);
    const reading = (key = "chest") =>
      spatial.summary().landmarks.find((s) => s.key === key)!.reading;
    return { a, close, spatial, reading, store };
  }
  const first = open();
  first.a.set(at(2), "chest");
  first.spatial.refresh(first.a.snapshot());
  expect(first.reading()).toMatchObject({ state: "present", prior: null });
  expect(first.reading("route/南路")).toMatchObject({ state: "clear" });
  const previous = first.reading();
  first.close();
  const next = open(),
    { a, spatial } = next;
  a.world.at = at(70);
  expect(spatial.describe("chest", "overworld")).toContain("上次");
  expect(spatial.describe("chest", "the_nether")).toBeUndefined();
  expect(next.reading()).toEqual(previous);
  a.world.at = at(0);
  const unloaded = vi
    .spyOn(a as MinecraftAdapter, "blockAt")
    .mockReturnValue(null);
  expect(spatial.describe("chest", "overworld")).toContain("看不全");
  expect(next.reading()).toEqual(previous);
  unloaded.mockRestore();
  expect(spatial.describe("chest", "overworld")).toContain("没有找到共用箱");
  expect(next.reading()).toMatchObject({ state: "missing", prior: "present" });
  a.set(at(2), "chest");
  expect(spatial.describe("chest", "overworld")).toContain("还要另查");
  expect(next.reading()).toMatchObject({ state: "present", prior: "missing" });
  a.set(at(1), "stone");
  expect(spatial.describe("route/南路", "overworld")).toContain(
    "不符合通行条件",
  );
  a.set(at(1), "air");
  expect(spatial.describe("route/南路", "overworld")).toContain("净空符合");
  expect(next.reading("route/南路")).toMatchObject({
    state: "clear",
    prior: "blocked",
  });
  expect(spatial.summary().total).toBe(0);
  expect(next.store.ledger.pending()).toHaveLength(0);
});

test("station observations are throttled, constrained to registered cells and do not react to hearsay", () => {
  const { a, store, config } = setup();
  config.pilot = {
    version: "p",
    world: "simulation",
    center: at(0),
    protected: [],
    workstations: [
      { block: "furnace", at: at(2, 3) },
      { block: "crafting_table", at: at(200) },
    ],
  };
  const mesh = new Spatial(store, config, a, () => 16);
  a.set(at(2, 3), "furnace");
  a.set(at(4, 1), "crafting_table");
  const now = Date.now();
  mesh.refresh(a.snapshot(), now);
  const stations = () =>
    mesh.summary().landmarks.filter((l) => !l.key.startsWith("route/"));
  expect(stations()).toHaveLength(1);
  expect(stations()[0].reading).toMatchObject({
    state: "present",
    checked: now,
  });
  store.set("route.hints", [{ condition: "受阻" }]);
  mesh.refresh(a.snapshot(), now + 5000);
  expect(stations()[0].reading?.checked).toBe(now);
  expect(
    mesh.summary().landmarks.find((l) => l.key === "route/南路")?.reading
      ?.state,
  ).toBe("clear");
  a.set(at(2, 3), "air");
  mesh.refresh(a.snapshot(), now + 10000);
  expect(stations()[0].reading).toMatchObject({
    state: "missing",
    prior: "present",
    checked: now + 10000,
  });
});

test("terrain costs account for a step up, a drop and clearance even with a perfect hint", () => {
  const { a } = setup();
  a.set(at(1), "stone");
  const map = () => new GuideMap(a, zone, [], []);
  expect(map().route(at(0), [at(2)], 3, () => true)).toBeUndefined();
  expect(routeCost(map().route(at(0), [at(2)], 4, () => true)!)).toBe(4);
  a.set(at(0, 0, 66), "stone");
  expect(map().passage(at(0), at(1, 0, 65)).state).toBe("clearance");
});
