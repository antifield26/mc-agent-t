import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { config } from "../../packages/engine/config.ts";
import { MockAdapter } from "../../packages/engine/embodiment/mock.ts";
import { Store } from "../../packages/engine/memory/store.ts";
import { Scheduler } from "../../packages/engine/runtime/scheduler.ts";
import type {
  PlaceDecision,
  PlaceScene,
} from "../../packages/engine/cognition/places.ts";

const at = (x: number, y = 69, z = 1) => ({ x, y, z });
const policy = {
  id: "camp",
  world: "simulation",
  zone: { dimension: "overworld", min: at(-20, 55, -20), max: at(20, 99, 20) },
  limits: { torch: 0, cobblestone: 0 },
  routes: [
    { name: "箱前小路", points: [at(-1), at(-2)], repairs: ["light"] },
    { name: "桥头", points: [at(1), at(2)], repairs: ["light"] },
  ],
};
const cfg = config({
  ADAPTER: "mock",
  ORDER_BRIDGE_TOKEN: "private-orders-token-for-place-tests",
  MC_WORLD: "simulation",
  WORK_ZONE: JSON.stringify(policy.zone),
  PATROL_POLICY: JSON.stringify(policy),
});
const scene: PlaceScene = {
  world: cfg.world,
  dimension: "overworld",
  at: at(-1),
  hit: at(1, 68),
};
const owner = randomUUID(),
  session = randomUUID(),
  second = randomUUID();
const clean: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const dispose of clean.splice(0).reverse()) await dispose();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
function harness(path = ":memory:") {
  const store = new Store(path),
    adapter = new MockAdapter(),
    host = new Scheduler(cfg, adapter, store);
  const signal = new AbortController().signal;
  let closed = false;
  const close = async () => {
    if (!closed) {
      closed = true;
      await host.close();
      store.close();
    }
  };
  clean.push(close);
  const send = (
    d: Omit<PlaceDecision, "kind">,
    overrides: Partial<{
      owner: string;
      session: string;
      issuedAt: number;
      scene: PlaceScene;
      text: string;
    }> = {},
  ) =>
    host.places.apply(
      {
        owner,
        session,
        scene,
        requestId: randomUUID(),
        text: "玩家原话",
        ...overrides,
      },
      { kind: "place", ...d },
    );
  return { host, store, adapter, signal, send, close };
}
function testDb() {
  const dir = mkdtempSync(join(tmpdir(), "mc-place-"));
  clean.push(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, "agent.sqlite");
}

test("the utterance scene is frozen through clarification and login; the selected player's report remains distinct from measurement", async () => {
  const path = testDb(),
    f = harness(path);
  const question = f.send(
    { action: "report", reference: "here" },
    { text: "我觉得这里又暗了" },
  );
  expect(question).toContain("箱前小路");
  expect(question).toContain("桥头");
  expect(
    f.send(
      { action: "choose", reference: "named", name: "桥头" },
      { owner: second },
    ),
  ).toContain("没有待确认");
  await f.close();
  const g = harness(path);
  expect(
    g.send(
      { action: "choose", reference: "named", name: "桥头" },
      { scene: { ...scene, at: at(14), hit: at(17) } },
    ),
  ).toContain("(1, 69, 1)");
  const newLogin = randomUUID();
  expect(
    g.send({ action: "where", reference: "previous" }, { session: newLogin }),
  ).toContain("你之前指认的是「桥头」");
  expect(
    g.host.places.context({
      owner,
      session: newLogin,
      text: "",
      requestId: randomUUID(),
      scene,
    }).remembered[0].playerReport?.text,
  ).toBe("我觉得这里又暗了");
  expect(
    g.send({ action: "where", reference: "previous" }, { owner: second }),
  ).toContain("还没有");
  expect(
    g.send({ action: "where", reference: "previous", source: "together" }),
  ).toContain("还没有");
});

test("a clarification and the model's private place context stay in the speaker's dimension", () => {
  const f = harness();
  f.send({ action: "identify", reference: "pointed" });
  f.send({ action: "report", reference: "here" });
  const other = { ...scene, dimension: "the_nether" };
  for (const snapshot of [other, undefined]) {
    const context = f.host.places.context({
      owner,
      session,
      text: "桥头",
      requestId: randomUUID(),
      scene: snapshot,
    });
    expect(context.choice).toBeUndefined();
    expect(context.remembered).toEqual([]);
    expect(
      f.send(
        { action: "choose", reference: "named", name: "桥头" },
        { scene: snapshot },
      ),
    ).toContain("没有待确认");
    expect(
      f.send({ action: "where", reference: "previous" }, { scene: snapshot }),
    ).toContain("还没有");
  }
  expect(
    f.send({ action: "choose", reference: "named", name: "桥头" }),
  ).toContain("你报告的地点");
});

test("remember binds an explicit spoken alias before clarification, even if the model omits alias", () => {
  const f = harness();
  const d = { action: "remember", reference: "feet" } as const;
  expect(
    f.send({ ...d, name: "西坡" }, { text: "请把我脚下的位置记作西坡。" }),
  ).toContain("给你记下了「西坡」");
  expect(f.send(d, { text: "把脚下记作什么好？" })).toContain("什么名字");
  expect(f.send({ ...d, name: "别处" }, { text: "记作西坡。" })).toContain(
    "什么名字",
  );
  expect(
    f.send({ ...d, reference: "here" }, { text: "请把这里记为「北 门」。" }),
  ).toContain("你指的是哪一处");
  expect(
    f.send(
      { action: "choose", reference: "named", name: "2" },
      { text: "第二处" },
    ),
  ).toContain("给你记下了「北 门」");
});

test("each player owns the coordinates behind a private alias and pointing at air supplies no block", () => {
  const f = harness();
  const d = {
    action: "remember",
    reference: "pointed",
    alias: "西洞口",
  } as const;
  expect(f.send(d, { scene: { ...scene, hit: undefined } })).toContain(
    "没看清",
  );
  for (const [who, x] of [
    [owner, 13],
    [second, -11],
  ] as const) {
    expect(
      f.send(d, { owner: who, scene: { ...scene, hit: at(x) } }),
    ).toContain("西洞口");
  }
  const ask = { action: "where", reference: "named", name: "西洞口" } as const;
  expect(f.send(ask)).toContain("(13, 69, 1)");
  expect(f.send(ask, { owner: second })).toContain("(-11, 69, 1)");
  expect(f.send({ ...ask, action: "light" })).toContain("没有启用的授权测光");
  expect(
    f.send(ask, { scene: { ...scene, dimension: "the_nether" } }),
  ).toContain("还没有");
  expect(f.host.goals.size).toBe(0);
});

test("one joint arrival needs two simultaneous same-dimension positions, not a past dialogue or a different player", async () => {
  const f = harness();
  let dimension = "the_nether",
    t = 1,
    position = at(14);
  vi.spyOn(f.host.session, "placeWitness").mockImplementation(() => ({
    time: t++,
    world: cfg.world,
    dimension: "overworld",
    at: position,
    players: [
      {
        uuid: owner,
        session,
        name: "First",
        at: at(1),
        dimension,
        hungry: false,
      },
    ],
  }));
  const recall = {
    action: "where",
    reference: "previous",
    source: "together",
  } as const;
  await f.host.places.flush(f.signal);
  expect(f.send(recall)).toContain("还没有");
  dimension = "overworld";
  await f.host.places.flush(f.signal);
  expect(f.send(recall)).toContain("还没有");
  position = at(2);
  await f.host.places.flush(f.signal);
  expect(f.send(recall)).toContain("我们一起到过「桥头」");
  expect(f.send({ ...recall, action: "light" })).toContain(
    "按我们上次共同到访的记录，「桥头」",
  );
  expect(f.send(recall, { owner: second })).toContain("还没有");
});

async function visit(f: ReturnType<typeof harness>, x: number, time = 1) {
  const sample = vi.spyOn(f.host.session, "placeWitness").mockReturnValue({
    time,
    world: cfg.world,
    dimension: "overworld",
    at: at(x),
    players: [
      {
        uuid: owner,
        session,
        name: "First",
        at: at(x),
        dimension: "overworld",
        hungry: false,
      },
    ],
  });
  await f.host.places.flush(f.signal);
  sample.mockRestore();
}

test("explicit recall distinguishes a pointed cell from a joint visit on the same route", async () => {
  const f = harness();
  f.send({ action: "identify", reference: "pointed" });
  await visit(f, 2);
  const light = f.send(
    {
      action: "light",
      reference: "previous",
      source: "together",
      name: "桥头",
    },
    { text: "上次我指的那儿，现在还暗吗？", session: randomUUID() },
  );
  expect(light).toContain("按你上次亲自指认的位置，「桥头」");
  expect(
    f.store.db.prepare("SELECT cell FROM place_questions").get()?.cell,
  ).toBe("1/69/1");
  const together = f.send(
    { action: "where", reference: "previous", source: "identified" },
    { text: "上次咱俩一起到过的是哪里？" },
  );
  expect(together).toContain("我们一起到过「桥头」 overworld (2, 69, 1)");
  expect(f.host.goals.size).toBe(0);
});

test("an explicit source never falls back to another player's memory, another kind of evidence or a public name", async () => {
  const f = harness();
  await visit(f, 2);
  f.send({ action: "identify", reference: "pointed" }, { owner: second });
  for (const reference of ["previous", "named"] as const) {
    expect(
      f.send(
        { action: "light", reference, name: "桥头", source: "together" },
        { text: "我之前给你指过的桥头还暗吗？" },
      ),
    ).toContain("还没有能确定的地点");
    expect(
      f.send(
        { action: "where", reference, name: "桥头", source: "identified" },
        { text: "我们上回一起去过的桥头在哪？", owner: second },
      ),
    ).toContain("还没有能确定的地点");
  }
  expect(
    f.store.db.prepare("SELECT count(*) n FROM place_questions").get()?.n,
  ).toBe(0);
  expect(f.host.goals.size).toBe(0);
});

test("choosing among joint visits must not write a new pointed cell into the earlier record", async () => {
  const f = harness();
  f.send({ action: "identify", reference: "pointed" });
  await visit(f, 2);
  await visit(f, -2, 2);
  const rows = () =>
    f.store.db
      .prepare(
        "SELECT place,pointed,visited FROM player_places ORDER BY place_key",
      )
      .all();
  const before = rows();
  const pick = f.send(
    { action: "where", reference: "previous", source: "together" },
    { text: "咱们之前一起去过哪儿？" },
  );
  expect(pick).toContain("哪一处");
  expect(
    f.send({ action: "choose", reference: "named", name: "桥头" }),
  ).toContain("(2, 69, 1)");
  expect(rows()).toEqual(before);
  expect(
    f.send({ action: "where", reference: "previous", source: "identified" }),
  ).toContain("(1, 69, 1)");
});

test("a name inferred by the model cannot skip disambiguation of two distinct designations", async () => {
  const f = harness();
  f.send({ action: "identify", reference: "pointed" });
  f.send({ action: "identify", reference: "feet" });
  const reply = f.send(
    { action: "light", reference: "named", name: "桥头", source: "together" },
    { text: "上次我指着的那个地方是不是还很暗？" },
  );
  expect(reply).toContain("哪一处");
  expect(reply).toContain("桥头");
  expect(reply).toContain("箱前小路");
  expect(
    f.store.db.prepare("SELECT count(*) n FROM place_questions").get()?.n,
  ).toBe(0);
  expect(f.host.goals.size).toBe(0);
});

test("mixed references ask privately instead of assuming which location to measure", async () => {
  const f = harness();
  f.send({ action: "identify", reference: "pointed" });
  await visit(f, -2);
  const reply = f.send(
    { action: "light", reference: "previous", source: "identified" },
    { text: "上次我指过的还是我们一起去过的那儿比较暗？" },
  );
  expect(reply).toContain("想查");
  expect(
    f.store.db.prepare("SELECT count(*) n FROM place_questions").get()?.n,
  ).toBe(0);
  expect(f.host.goals.size).toBe(0);
});

test("a pending light question cannot move the worker and only a new authorized passing reading reaches its owner after restart", async () => {
  const path = testDb(),
    f = harness(path);
  const now = Date.now();
  vi.spyOn(f.host.patrol, "lastReading").mockReturnValue({
    world: cfg.world,
    dimension: "overworld",
    at: at(1),
    light: 3,
    observedAt: now - 86400000,
  });
  f.send({ action: "identify", reference: "pointed" });
  const pending = f.send(
    { action: "light", reference: "previous" },
    { issuedAt: now },
  );
  expect(pending).toContain("按你上次亲自指认的位置，「桥头」");
  expect(pending).toContain("上次方块光 3");
  expect(f.host.goals.size).toBe(0);
  f.send({ action: "light", reference: "previous" });
  expect(
    f.store.db.prepare("SELECT count(*) n FROM place_questions").get()?.n,
  ).toBe(1);
  await f.close();
  const g = harness(path),
    messages: Array<{ message: string; owner: string; deliveryId: string }> =
      [];
  let online = false;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init: RequestInit) => {
      if (!online) return Response.json({ status: "offline" });
      messages.push(JSON.parse(String(init.body)));
      return Response.json({ status: "sent" });
    }),
  );
  g.adapter.start();
  g.adapter.world.at = at(100);
  await g.host.places.flush(g.signal);
  g.host.patrol.tick();
  expect(
    g.store.db.prepare("SELECT reply FROM place_questions").get()?.reply,
  ).toBe(null);
  expect(g.host.goals.size).toBe(0);
  g.adapter.world.at = at(1);
  vi.spyOn(g.adapter, "lightAt").mockReturnValue(9);
  vi.spyOn(g.adapter, "blockAt").mockReturnValue("air");
  await vi.waitFor(
    () => {
      g.host.patrol.tick();
      expect(
        g.store.db.prepare("SELECT reply FROM place_questions").get()?.reply,
      ).toContain("方块光 9");
    },
    { timeout: 4600, interval: 100 },
  );
  await g.host.places.flush(g.signal);
  expect(messages).toHaveLength(0);
  online = true;
  await g.host.places.flush(g.signal);
  await g.host.places.flush(g.signal);
  expect(messages).toHaveLength(1);
  expect(messages[0].owner).toBe(owner);
  expect(messages[0].message).toContain("顺路实测「桥头」 (1, 69, 1)");
});
