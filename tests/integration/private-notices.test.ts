import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, test, vi } from "vitest";
import { config } from "../../packages/engine/config.ts";
import { MockAdapter } from "../../packages/engine/embodiment/mock.ts";
import { Store } from "../../packages/engine/memory/store.ts";
import { Scheduler } from "../../packages/engine/runtime/scheduler.ts";

const world = "simulation",
  owner = randomUUID();
const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
function databasePath() {
  const dir = mkdtempSync(join(tmpdir(), "mc-private-notice-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, "agent.sqlite");
}
function start(path: string) {
  const adapter = new MockAdapter();
  const store = new Store(path);
  const host = new Scheduler(
    config({
      ADAPTER: "mock",
      MC_WORLD: world,
      ORDER_BRIDGE_TOKEN: "private-bridge-token-for-notice-tests",
    }),
    adapter,
    store,
  );
  adapter.start();
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await host.close();
    store.close();
  };
  cleanup.push(close);
  return { host, store, close };
}
test("a lost Fabric response and an engine restart preserve each private dispatch identity; a new order summary gets a new id", async () => {
  const path = databasePath();
  let f = start(path);
  const id = randomUUID();
  const plan = JSON.stringify({
    number: 1,
    world,
    owner,
    closed: true,
    steps: [],
    revisions: [],
  });
  f.store.db
    .prepare(
      "INSERT INTO dialogue_turns(id,owner,world,input,reply) VALUES(?,?,?,'{}','已记下')",
    )
    .run(id, owner, world);
  f.store.db
    .prepare(
      "INSERT INTO place_questions(id,world,owner,policy,dimension,cell,label,asked,reply) VALUES(?,?,?,'p','overworld','0/64/0','桥头',1,'实测亮度 8')",
    )
    .run(id, world, owner);
  f.store.db
    .prepare(
      "INSERT INTO dialogue_orders(number,owner,world,plan,notice) VALUES(1,?,?,?,'已交付')",
    )
    .run(owner, world, plan);

  const visible = new Map<string, string>();
  const attempts: string[] = [];
  const lose = new Set(["place", "turn", "order"]);
  const refused = new Set<string>();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      expect(new URL(url).pathname).toBe("/notify");
      const n = JSON.parse(String(init.body));
      expect(n.owner).toBe(owner);
      expect(n.deliveryId).toMatch(/^[a-f0-9-]{36}$/);
      const key = n.deliveryKind + "/" + n.deliveryId;
      attempts.push(key);
      if (refused.has(key)) return Response.json({ status: "review" });
      if (visible.has(key)) expect(visible.get(key)).toBe(n.message);
      else visible.set(key, n.message);
      // Commit the server dispatch, then simulate losing its HTTP response.
      if (lose.delete(n.deliveryKind))
        throw Error("connection lost after dispatch");
      return Response.json({ status: "sent" });
    }),
  );
  for (let attempt = 0; attempt < 3; attempt++) {
    await f.host.dialogue.tick();
    await f.close();
    f = start(path);
  }
  const notice = () =>
    f.store.db
      .prepare("SELECT sent,notice_id FROM dialogue_orders WHERE number=1")
      .get()!;
  const original = String(notice().notice_id);
  expect(original).toMatch(/^[a-f0-9-]{36}$/);
  expect(notice().sent).toBe("");
  await f.host.dialogue.tick();
  expect(notice().sent).toBe("已交付");
  expect(attempts).toEqual([
    "turn/" + id,
    "turn/" + id,
    "place/" + id,
    "place/" + id,
    "order/" + original,
    "order/" + original,
  ]);
  expect(
    f.store.db.prepare("SELECT sent FROM place_questions").get()?.sent,
  ).toBe(1);
  expect(
    f.store.db.prepare("SELECT delivered FROM dialogue_turns").get()?.delivered,
  ).toBe(1);

  f.store.db.exec(
    "UPDATE dialogue_orders SET notice='现已结案' WHERE number=1",
  );
  expect(notice().notice_id).toBeNull();
  const held = randomUUID(),
    ready = randomUUID();
  const turn = f.store.db.prepare(
    "INSERT INTO dialogue_turns(id,owner,world,input,reply) VALUES(?,?,?,'{}',?)",
  );
  turn.run(held, owner, world, "等待核查");
  turn.run(ready, owner, world, "可以发送");
  refused.add("turn/" + held);
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now + 1000);
  await f.host.dialogue.tick();
  expect(notice().sent).toBe("现已结案");
  expect(notice().notice_id).not.toBe(original);
  expect(visible.size).toBe(5);
  clock.mockReturnValue(now + 2000);
  await f.host.dialogue.tick();
  expect(
    f.store.db
      .prepare("SELECT delivered FROM dialogue_turns WHERE id=?")
      .get(held)?.delivered,
  ).toBe(0);
  expect(
    f.store.db
      .prepare(
        "SELECT count(*) n FROM events WHERE kind='notification.review' AND goal=?",
      )
      .get("turn/" + held)?.n,
  ).toBe(1);
  expect(visible.size).toBe(5);
});

test("revision nine summaries retain their pending or sent state and start without an invented dispatch receipt", () => {
  const path = databasePath(),
    legacy = new DatabaseSync(path);
  legacy.exec(`CREATE TABLE dialogue_orders(number INTEGER PRIMARY KEY, owner TEXT NOT NULL, world TEXT NOT NULL,
    plan TEXT NOT NULL, notice TEXT NOT NULL DEFAULT '', sent TEXT NOT NULL DEFAULT '');
    INSERT INTO dialogue_orders VALUES(1,'u','w','{}','等待送达',''),(2,'u','w','{}','已经送达','已经送达');
    PRAGMA user_version=9;`);
  legacy.close();
  const store = new Store(path);
  cleanup.push(() => store.close());
  expect(store.db.prepare("PRAGMA user_version").get()?.user_version).toBe(12);
  const all = () =>
    store.db
      .prepare("SELECT sent,notice_id FROM dialogue_orders ORDER BY number")
      .all();
  expect(all()).toEqual([
    { sent: "", notice_id: null },
    { sent: "已经送达", notice_id: null },
  ]);
  const id = randomUUID();
  store.db
    .prepare("UPDATE dialogue_orders SET notice_id=? WHERE number=1")
    .run(id);
  store.db.exec("UPDATE dialogue_orders SET notice=notice WHERE number=1");
  expect(all()[0].notice_id).toBe(id);
  store.db.exec("UPDATE dialogue_orders SET notice='新的结果' WHERE number=1");
  expect(all()[0].notice_id).toBeNull();
});
