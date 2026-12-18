import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { createApi } from "../../apps/server/api.ts";
import { config } from "../../packages/engine/config.ts";
import type { Decision } from "../../packages/engine/cognition/dialogue.ts";
import { MockAdapter } from "../../packages/engine/embodiment/mock.ts";
import { Store } from "../../packages/engine/memory/store.ts";
import { Scheduler } from "../../packages/engine/runtime/scheduler.ts";
import { baseline } from "../../packages/engine/runtime/action-recovery.ts";
import type { Goal } from "../../packages/engine/contracts.ts";

const chest = {
  world: "simulation",
  dimension: "overworld",
  at: { x: 0, y: 64, z: 0 },
};
const zone = {
  dimension: chest.dimension,
  min: { x: -5, y: 61, z: -5 },
  max: { x: 5, y: 70, z: 5 },
};
const token = "private-bridge-token-for-dialogue-tests";
const cfg = config({
  ORDER_CHEST: JSON.stringify(chest),
  WORK_ZONE: JSON.stringify(zone),
  MC_WORLD: chest.world,
  ORDER_BRIDGE_TOKEN: token,
  PATROL_POLICY: JSON.stringify({
    id: "camp",
    world: chest.world,
    zone,
    limits: { torch: 0, cobblestone: 0 },
    routes: [
      {
        name: "箱前路",
        points: [chest.at, { ...chest.at, x: 1 }],
        repairs: ["light"],
      },
    ],
  }),
});
const speaker = {
  owner: randomUUID(),
  player: "Owner",
  admin: true,
  session: randomUUID(),
};
const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
function harness(path = ":memory:", configuration = cfg) {
  const store = new Store(path),
    adapter = new MockAdapter(),
    host = new Scheduler(configuration, adapter, store);
  const world = { admin: true, stock: 0, deposits: 0, online: true, light: 6 };
  const notices: string[] = [];
  const receipts = new Map<string, unknown>();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (raw: string, options: RequestInit) => {
      const req = JSON.parse(String(options.body));
      switch (new URL(raw).pathname) {
        case "/speaker":
          return Response.json({ status: "observed", admin: world.admin });
        case "/capacity":
          return Response.json({
            status: "observed",
            stock: world.stock,
            space: 27,
          });
        case "/notify":
          if (world.online) notices.push(req.message);
          return Response.json({ status: world.online ? "sent" : "offline" });
        case "/light":
          return Response.json({ status: "observed", light: world.light });
        case "/deliver": {
          if (
            req.stockTarget !== undefined &&
            req.stockTarget - world.stock !== req.count
          )
            return Response.json({ status: "stock_changed" });
          world.stock += req.count;
          world.deposits++;
          adapter.world.inventory[req.item] -= req.count;
          const receipt = {
            ...req,
            status: "delivered",
            time: Date.now(),
            deposited: req.count,
            debited: req.count,
          };
          receipts.set(req.id, receipt);
          return Response.json(receipt);
        }
        case "/receipt":
          return Response.json(receipts.get(req.id) ?? { status: "review" });
        default:
          throw Error("Unexpected bridge endpoint");
      }
    }),
  );
  const model = vi.spyOn(host.llm, "understandDialogue");
  const decide = (decision: Decision) =>
    model.mockResolvedValueOnce({ value: { decision }, model: "controlled" });
  const send = (text: string, id: string = randomUUID(), admin = true) =>
    host.dialogue.receive({ ...speaker, admin, requestId: id, text });
  let closed = false;
  const close = async () => {
    if (!closed) {
      closed = true;
      await host.close();
      store.close();
    }
  };
  cleanup.push(close);
  adapter.start();
  return { host, store, adapter, world, notices, model, decide, send, close };
}
const order = (
  count: number,
  mode: "make" | "stock" | "bring" = "make",
): Decision => ({
  kind: "create",
  steps: [{ kind: "deliver", item: "stone_pickaxe", count, mode }],
});
function tempDB() {
  const dir = mkdtempSync(join(tmpdir(), "mc-dialogue-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, "db.sqlite");
}
test("offline text and identity survive restart; recovery checks current stock and deduplicates retries", async () => {
  const path = tempDB(),
    first = harness(path),
    id = randomUUID();
  first.model.mockRejectedValueOnce(Error("model timeout"));
  expect(first.send("给箱里备把石镐", id).message).toContain("已记下");
  await first.host.dialogue.tick();
  expect(
    first.store.db.prepare("SELECT reply FROM dialogue_turns").get()?.reply,
  ).toBeNull();
  await first.close();
  const second = harness(path);
  second.world.stock = 1;
  second.store.db.exec("UPDATE dialogue_turns SET retry=0");
  second.decide(order(1, "stock"));
  await second.host.dialogue.tick();
  expect(second.host.dialogue.summary(speaker.owner, 1)).toContain(
    "备货目标已满足",
  );
  second.send("给箱里备把石镐", id);
  expect(second.model).toHaveBeenCalledTimes(1);
  expect(second.world.deposits).toBe(0);
  expect(second.host.goals.size).toBe(0);
  expect(() => second.send("改成五把", id)).toThrow();
});
test.each([
  ["请把你背包里已有的两根橡木原木送到共用箱。", "stock"],
  ["从你身上拿两根橡木原木，放进营地箱。", "stock"],
  ["把共用箱的橡木原木补到 2 根。", "bring"],
  ["请确保箱子里一共有两根橡木原木", "bring"],
] as const)(
  "a disputed delivery quantity is clarified before opening a job: %s",
  async (text, mode) => {
    const f = harness();
    f.adapter.world.inventory = { oak_log: 2 };
    f.world.stock = 2;
    f.decide({
      kind: "create",
      steps: [{ kind: "deliver", item: "oak_log", count: 2, mode }],
    });
    f.send(text);
    await f.host.dialogue.tick();
    expect(
      f.store.db.prepare("SELECT reply FROM dialogue_turns").get()?.reply,
    ).toContain("箱内总数");
    expect(
      f.store.db.prepare("SELECT count(*) AS n FROM dialogue_orders").get()?.n,
    ).toBe(0);
    expect(f.host.goals.size).toBe(0);
    expect(f.world.deposits).toBe(0);
    expect(f.world.stock).toBe(2);
  },
);

test.each([
  ["把背包里的两根橡木原木送进共用箱", "bring", 4],
  ["将共用箱里的橡木原木补至两根", "stock", 2],
] as const)(
  "two logs in the chest satisfy only an explicit chest target: %s",
  async (text, mode, finalStock) => {
    const f = harness();
    f.adapter.world.inventory = { oak_log: 2 };
    f.world.stock = 2;
    f.decide({
      kind: "create",
      steps: [{ kind: "deliver", item: "oak_log", count: 2, mode }],
    });
    f.send(text);
    await vi.waitFor(async () => {
      await f.host.dialogue.tick();
      expect(f.world.stock).toBe(finalStock);
      expect(f.host.dialogue.summary(speaker.owner, 1)).toContain(
        mode === "bring" ? "交付" : "备货目标已满足",
      );
    });
    expect(f.world.deposits).toBe(mode === "bring" ? 1 : 0);
    expect(
      f.store.db.prepare("SELECT reply FROM dialogue_turns").get()?.reply,
    ).toContain(
      mode === "bring" ? "送入 橡木原木 × 2" : "箱内补至 橡木原木 × 2",
    );
  },
);

test.each(["revise", "replace_remaining"] as const)(
  "an ambiguous %s cannot switch the original delivery to a chest target",
  async (kind) => {
    const f = harness();
    f.adapter.world.inventory = { stone_pickaxe: 2 };
    f.decide(order(2, "bring"));
    f.send("把背包里的两把石镐放进共用箱");
    f.decide(
      kind === "revise"
        ? { kind, number: 1, step: 1, count: 1 }
        : {
            kind,
            number: 1,
            fromStep: 1,
            steps: [
              {
                kind: "deliver",
                mode: "bring",
                item: "stone_pickaxe",
                count: 1,
              },
            ],
          },
    );
    f.send("把上一单改成让共用箱里的石镐补到一把。");
    await f.host.dialogue.tick();
    await f.host.dialogue.tick();
    expect(
      f.store.db
        .prepare("SELECT reply FROM dialogue_turns ORDER BY rowid DESC LIMIT 1")
        .get()?.reply,
    ).toContain("箱内总数");
    const plan = JSON.parse(
      String(
        f.store.db
          .prepare("SELECT plan FROM dialogue_orders WHERE number=1")
          .get()?.plan,
      ),
    );
    expect(plan.revisions).toHaveLength(1);
    expect(plan.steps[0].task).toMatchObject({ mode: "bring", count: 2 });
  },
);

test("an ambiguous edit is answered privately; a queued revision supersedes a late two-pickaxe plan before any craft", async () => {
  const f = harness();
  f.adapter.world.inventory = { stone_pickaxe: 1, cobblestone: 6, stick: 4 };
  f.adapter.set({ x: 1, y: 64, z: 0 }, "crafting_table");
  let release!: (r: { value: { decision: Decision }; model: string }) => void;
  f.model.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        release = resolve;
      }),
  );
  f.send("做两把进箱");
  f.decide({ kind: "revise", number: 1, step: 1, count: 1 });
  f.send("总共一把就好");
  release({ value: { decision: order(2) }, model: "controlled" });
  await f.host.dialogue.tick();
  expect(f.host.goals.size).toBe(0);
  await f.host.dialogue.tick();
  await vi.waitFor(
    async () => {
      await f.host.dialogue.tick();
      expect(f.world.stock).toBe(1);
    },
    { timeout: 3500 },
  );
  expect(f.world.deposits).toBe(1);
  expect(
    f.store.db
      .prepare(
        "SELECT count(*) n FROM actions WHERE state='verified' AND json_extract(evidence,'$.action.id')='craftItem'",
      )
      .get()?.n,
  ).toBe(1);
  f.decide({ kind: "clarify", message: "你指的是哪一张单？" });
  f.send("那个再改一改");
  await f.host.dialogue.tick();
  expect(
    f.store.db
      .prepare("SELECT reply FROM dialogue_turns ORDER BY rowid DESC LIMIT 1")
      .get()?.reply,
  ).toContain("哪一张");
  expect(f.host.dialogue.summary(randomUUID(), 1)).toBeUndefined();
});
test("current roles bound model decisions at the actual game bridge", async () => {
  const f = harness(),
    api = await createApi(f.host, "test-administrator-token");
  cleanup.push(() => api.close());
  f.world.admin = false;
  f.decide(order(4));
  const response = await api.inject({
    method: "POST",
    url: "/bridge/command",
    headers: { authorization: "Bearer " + token },
    payload: {
      ...speaker,
      dialogue: true,
      text: "箱子快空了",
      requestId: randomUUID(),
    },
  });
  expect(response.json().message).toContain("已记下");
  await f.host.dialogue.tick();
  expect(f.host.goals.size).toBe(0);
  expect(
    f.store.db.prepare("SELECT count(*) AS n FROM dialogue_orders").get()?.n,
  ).toBe(0);
});
test("an admin revision holds the original quantity throughout model backoff while other work can run", async () => {
  const f = harness();
  f.adapter.world.inventory = { stone_pickaxe: 2 };
  let understand!: (r: {
    value: { decision: Decision };
    model: string;
  }) => void;
  f.model.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        understand = resolve;
      }),
  );
  f.send("给箱里送两把石镐");
  f.send("原单减为一把");
  f.model.mockRejectedValueOnce(Error("model timeout"));
  understand({ value: { decision: order(2, "bring") }, model: "controlled" });
  await f.host.dialogue.tick();
  await f.host.dialogue.tick();
  // Expire the dispatch cadence without making the unavailable model eligible.
  await new Promise((resolve) => setTimeout(resolve, 850));
  await f.host.dialogue.tick();
  expect(f.world.deposits).toBe(0);
  expect(f.host.goals.size).toBe(0);
  const independent = await f.host.submit("查看背包", {
    intent: { kind: "single", skill: "getInventory", args: {} },
  });
  await vi.waitFor(() => expect(independent.state).toBe("succeeded"));
  f.store.db.exec("UPDATE dialogue_turns SET retry=0");
  f.decide({ kind: "revise", number: 1, step: 1, count: 1 });
  await f.host.dialogue.tick();
  await vi.waitFor(
    async () => {
      await f.host.dialogue.tick();
      expect(f.world.stock).toBe(1);
    },
    { timeout: 3500 },
  );
  expect(f.world.deposits).toBe(1);
});
test("a repeated bridge request after interpretation acknowledges receipt without redelivering the reply", async () => {
  const f = harness(),
    id = randomUUID();
  f.decide({ kind: "answer", message: "营地有一张工作台。" });
  f.send("营地有什么", id);
  await f.host.dialogue.tick();
  expect(f.notices).toEqual(["营地有一张工作台。"]);
  expect(f.send("营地有什么", id).message).not.toContain("工作台");
  expect(f.model).toHaveBeenCalledOnce();
});
test("an edit recovers a persisted child even if the parent link write was interrupted", async () => {
  const path = tempDB(),
    first = harness(path);
  first.decide(order(2));
  first.send("做两把镐");
  await first.host.dialogue.tick();
  const child = [...first.host.goals.values()][0];
  expect(child.order?.count).toBe(2);
  await first.close();
  const next = harness(path);
  next.store.db.exec(
    "UPDATE dialogue_orders SET plan=json_remove(plan,'$.steps[0].goal')",
  );
  next.decide({
    kind: "replace_remaining",
    number: 1,
    fromStep: 1,
    steps: [{ kind: "inspect", route: "箱前路" }],
  });
  next.send("第一步改去测光");
  await next.host.dialogue.tick();
  expect(
    next.store.db
      .prepare("SELECT reply FROM dialogue_turns ORDER BY rowid DESC LIMIT 1")
      .get()?.reply,
  ).toContain("已有执行记录");
  next.store.db.exec(
    "UPDATE dialogue_orders SET plan=json_remove(plan,'$.steps[0].goal')",
  );
  next.decide({ kind: "revise", number: 1, step: 1, count: 1 });
  next.send("那改为一把");
  await next.host.dialogue.tick();
  expect(next.host.goals.size).toBe(1);
  expect(next.host.goals.get(child.id)?.order?.count).toBe(1);
  expect(
    next.store.db
      .prepare(
        "SELECT json_extract(plan,'$.steps[0].goal') AS child FROM dialogue_orders",
      )
      .get()?.child,
  ).toBe(child.id);
});
test("a cancelled child closes its order and delivers the final summary when the recipient returns", async () => {
  const f = harness();
  f.world.online = false;
  f.decide(order(2));
  f.send("做两把镐");
  await f.host.dialogue.tick();
  const child = [...f.host.goals.values()][0];
  await vi.waitFor(() => expect(child.state).toBe("paused"));
  f.host.control(child.id, "cancel");
  await vi.waitFor(
    async () => {
      await f.host.dialogue.tick();
      expect(
        f.store.db
          .prepare(
            "SELECT json_extract(plan,'$.closed') AS closed FROM dialogue_orders",
          )
          .get()?.closed,
      ).toBe(1);
    },
    { timeout: 2000 },
  );
  f.world.online = true;
  await vi.waitFor(
    async () => {
      await f.host.dialogue.tick();
      expect(f.notices.some((x) => x.includes("管理员已取消"))).toBe(true);
    },
    { timeout: 2000 },
  );
  expect(f.notices.filter((x) => x.includes("管理员已取消"))).toHaveLength(1);
});
test("a malformed v0.9.0 bridge envelope cannot fall through to legacy dispatch", async () => {
  const f = harness(),
    api = await createApi(f.host, "test-administrator-token");
  cleanup.push(() => api.close());
  const response = await api.inject({
    method: "POST",
    url: "/bridge/command",
    headers: { authorization: "Bearer " + token },
    payload: {
      owner: speaker.owner,
      player: speaker.player,
      admin: true,
      dialogue: true,
      text: "采集 1 根橡木原木",
    },
  });
  expect(response.statusCode).toBe(400);
  expect(f.host.goals.size).toBe(0);
});
test("a stale client inventory cannot authorize another craft", async () => {
  const f = harness();
  const reconcile = vi.fn();
  Object.assign(f.adapter, {
    mode: "minecraft",
    reconcileInventory: reconcile,
  });
  f.adapter.world.inventory = { stick: 2, oak_planks: 3 };
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      Response.json({
        status: "observed",
        items: { ...f.adapter.world.inventory, wooden_pickaxe: 1 },
      }),
    ),
  );
  const signal = new AbortController().signal;
  await expect(
    f.host.dialogue.confirmCraftInventory("wooden_pickaxe", signal),
  ).rejects.toThrow("背包与服务端不一致");
  expect(reconcile).toHaveBeenCalledOnce();
  expect(f.store.db.prepare("SELECT count(*) n FROM actions").get()?.n).toBe(0);
  f.adapter.world.inventory.wooden_pickaxe = 1;
  await expect(
    f.host.dialogue.confirmCraftInventory("wooden_pickaxe", signal),
  ).resolves.toBeUndefined();
});
test("one job links a stock delivery and a separately verified route inspection", async () => {
  const f = harness();
  f.adapter.world.inventory = { stone_pickaxe: 1 };
  f.decide({
    kind: "create",
    steps: [
      { kind: "deliver", count: 1, item: "stone_pickaxe", mode: "stock" },
      { kind: "inspect", route: "箱前路" },
    ],
  });
  f.send("备把镐再看看路暗不暗");
  await f.host.dialogue.tick();
  await vi.waitFor(
    async () => {
      await f.host.dialogue.tick();
      expect(f.host.dialogue.summary(speaker.owner, 1)).toContain("偏暗 2 处");
    },
    { timeout: 6000 },
  );
  expect(f.world.deposits).toBe(1);
  expect(
    f.store.db
      .prepare(
        "SELECT count(*) n FROM actions WHERE json_extract(evidence,'$.action.id')='craftItem'",
      )
      .get()?.n,
  ).toBe(0);
  expect(
    [...f.host.goals.values()].every((g) => g.dialogue?.number === 1),
  ).toBe(true);
});
test("clarifying two matching orders preserves the other order and its revisions", async () => {
  const f = harness();
  for (const count of [4, 6]) {
    f.decide(order(count));
    f.send("新制" + count + "把");
    await f.host.dialogue.tick();
  }
  f.decide({ kind: "clarify", message: "是四把的单，还是六把的单？" });
  f.send("那单改成两把");
  await f.host.dialogue.tick();
  f.decide({ kind: "revise", number: 2, step: 1, count: 2 });
  f.send("六把的那张");
  await f.host.dialogue.tick();
  expect(f.host.dialogue.summary(speaker.owner, 1)).toContain("× 4");
  expect(f.host.dialogue.summary(speaker.owner, 2)).toContain("× 2");
  const rows = f.store.db
    .prepare("SELECT plan FROM dialogue_orders ORDER BY number")
    .all();
  expect(
    rows.map((row) => JSON.parse(String(row.plan)).revisions.length),
  ).toEqual([1, 2]);
});
test("an ordinary reminder uses the observed chest, rule target and remaining allowance", async () => {
  const f = harness(":memory:", { ...cfg, ADAPTER: "minecraft" });
  const rule = f.host.restock.create({
    threshold: 3,
    target: 7,
    limit: 2,
  }).rule!;
  vi.spyOn(f.host.restock, "view").mockReturnValue({
    ...f.host.restock.view(),
    rule: { ...rule, status: "active" },
  });
  const poll = vi.spyOn(f.host.restock, "tick").mockImplementation(() => {});
  for (const [stock, expected] of [
    [5, "无需补货"],
    [1, "最多补 2 根"],
  ] as const) {
    f.world.stock = stock;
    f.decide({ kind: "need", item: "oak_log" });
    f.send("帮忙采四十根原木", randomUUID(), false);
    await f.host.dialogue.tick();
    expect(
      f.store.db
        .prepare("SELECT reply FROM dialogue_turns ORDER BY rowid DESC LIMIT 1")
        .get()?.reply,
    ).toContain(expected);
  }
  expect(poll).toHaveBeenCalled();
  expect(
    f.store.db.prepare("SELECT count(*) AS n FROM dialogue_orders").get()?.n,
  ).toBe(0);
});
test("a route obstruction preserves the delivered item and identifies the unmeasured point", async () => {
  const f = harness();
  f.adapter.world.inventory = { stone_pickaxe: 1 };
  f.decide({
    kind: "create",
    steps: [
      { kind: "deliver", count: 1, item: "stone_pickaxe", mode: "stock" },
      { kind: "inspect", route: "箱前路" },
    ],
  });
  f.send("备把镐再看看路");
  await f.host.dialogue.tick();
  await vi.waitFor(() => expect(f.world.deposits).toBe(1));
  f.adapter.world.at = { x: 12, y: 64, z: 0 };
  await vi.waitFor(
    async () => {
      await f.host.dialogue.tick();
      const report = f.host.dialogue.summary(speaker.owner, 1);
      expect(report).toContain("交付 石镐 × 1");
      expect(report).toContain("待测 (0, 64, 0)");
    },
    { timeout: 4500 },
  );
  expect(f.world.deposits).toBe(1);
});
test.each([true, false])(
  "restart uses original crafting evidence, observed=%s",
  async (observed) => {
    const path = tempDB(),
      first = harness(path);
    // Checkpoint exactly between dispatch and acknowledgement, as in a process loss.
    const id = randomUUID(),
      g: Goal = {
        id,
        actor: "Owner",
        world: chest.world,
        dimension: chest.dimension,
        text: "做把石镐入箱",
        created: 1,
        updated: 1,
        state: "running",
        executionVersion: 8,
        reason: "",
        steps: 0,
        elapsed: 0,
        priority: 50,
        confirmed: true,
        intent: { kind: "obtain", item: "stone_pickaxe", count: 1 },
        dialogue: { number: 1, step: 0, fresh: true },
        order: {
          number: 1,
          item: "stone_pickaxe",
          owner: speaker.owner,
          chest,
          count: 1,
          progress: 0,
          attempted: false,
          reserved: true,
        },
      };
    first.adapter.world.inventory = {
      stone_pickaxe: 1,
      cobblestone: 3,
      stick: 2,
    };
    const proof = baseline(
      first.adapter,
      { id: "craftItem", args: { item: "stone_pickaxe" } },
      first.adapter.snapshot(),
    );
    first.store.ledger.begin(id, "skill", proof, {}, (ticket) => {
      g.actionCheckpoint = { id: ticket, step: 0 };
      first.store.save(g);
    });
    await first.close();
    const second = harness(path);
    second.adapter.world.inventory = observed
      ? { stone_pickaxe: 2, cobblestone: 0, stick: 0 }
      : { stone_pickaxe: 1, cobblestone: 3, stick: 2 };
    await vi.waitFor(
      () =>
        expect(second.host.goals.get(id)?.state).toBe(
          observed ? "succeeded" : "paused",
        ),
      { timeout: 2000 },
    );
    expect(second.world.deposits).toBe(observed ? 1 : 0);
    expect(
      second.store.db
        .prepare("SELECT count(*) n FROM actions WHERE goal=? AND kind='skill'")
        .get(id)?.n,
    ).toBe(1);
  },
);
