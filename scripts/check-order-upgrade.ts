import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { copyFile, mkdtemp, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { tmpdir } from "node:os";
import type { Goal } from "../packages/engine/contracts.ts";
import { Store } from "../packages/engine/memory/store.ts";

// Test actual release readers against independent copies, as during rollback.
const dir = await mkdtemp(join(tmpdir(), "mc-agent-upgrade-"));
async function release(version: string) {
  const source = execFileSync(
    "git",
    ["show", version + ":packages/engine/memory/store.ts"],
    { encoding: "utf8" },
  );
  const path = join(dir, version + ".mts");
  await writeFile(
    path,
    source.replace(
      "../contracts.ts",
      pathToFileURL(resolve("packages/engine/contracts.ts")).href,
    ),
  );
  return (await import(pathToFileURL(path).href)).Store as typeof Store;
}

const [First, Orders, Restock] = await Promise.all([
  release("v0.1.0"),
  release("v0.2.0"),
  release("v0.3.0"),
]);
const v1 = join(dir, "v1.sqlite"),
  v2 = join(dir, "v2.sqlite"),
  v3 = join(dir, "v3.sqlite"),
  v4 = join(dir, "v4.sqlite");
const first = new First(v1);
first.set("agent.profile", { world: "survival" });
first.close();
await copyFile(v1, v2);
const prior = new Orders(v2);
assert.equal(prior.db.prepare("PRAGMA user_version").get()?.user_version, 2);
assert.equal(prior.get("agent.profile", { world: "" }).world, "survival");
const chest = {
  world: "survival",
  dimension: "overworld",
  at: { x: 0, y: 64, z: 2 },
};
const owner = randomUUID();
const pending: Goal = {
  id: randomUUID(),
  actor: "TestOwner",
  text: "采集 1 根橡木原木",
  intent: { kind: "obtain", item: "oak_log", count: 1 },
  priority: 50,
  state: "approval",
  confirmed: false,
  created: 1,
  updated: 1,
  steps: 0,
  elapsed: 0,
  reason: "",
  order: {
    number: 2,
    owner,
    item: "oak_log",
    count: 1,
    chest,
    reserved: false,
    attempted: false,
    progress: 0,
  },
};
const done: Goal = {
  ...pending,
  id: randomUUID(),
  state: "succeeded",
  confirmed: true,
  order: {
    ...pending.order!,
    number: 1,
    attempted: true,
    progress: 1,
    receipt: { id: "prior-delivery", time: 1, debited: 1, deposited: 1 },
  },
};
prior.save(done);
prior.save(pending);
prior.set("orders.lastNumber", 2);
prior.close();
await copyFile(v2, v3);
const upgraded = new Restock(v3);
assert.equal(upgraded.db.prepare("PRAGMA user_version").get()?.user_version, 3);
assert.deepEqual(upgraded.goals(), [pending, done]);
assert.equal(upgraded.get("orders.lastNumber", 0), 2);
assert.equal(upgraded.get("restock.rule", null), null);
const rule = {
  id: randomUUID(),
  phase: "active",
  chest,
  zone: {
    dimension: chest.dimension,
    min: { x: -12, y: 60, z: -12 },
    max: { x: 12, y: 76, z: 12 },
  },
  threshold: 3,
  target: 8,
  limit: 12,
  used: 2,
  replenishing: false,
};
upgraded.set("restock.rule", rule);
upgraded.close();
assert.throws(() => new First(v2), /Unsupported database revision/);
assert.throws(() => new Orders(v3), /Unsupported database revision/);
const rollback = new Orders(v2);
assert.deepEqual(rollback.goals(), [pending, done]);
assert.equal(rollback.get("restock.rule", null), null);
rollback.close();
await copyFile(v3, v4);
const current = new Store(v4);
assert.equal(current.db.prepare("PRAGMA user_version").get()?.user_version, 12);
assert.deepEqual(current.goals(), [
  {
    ...pending,
    state: "archived",
    reason: "旧待审批单已留档，需要执行时请重新下单",
  },
  done,
]);
assert.equal(current.get("orders.lastNumber", 0), 2);
assert.deepEqual(current.get("restock.rule", null), rule);
current.close();
assert.throws(() => new Restock(v4), /Unsupported database revision/);
const preserved = new Restock(v3);
assert.deepEqual(preserved.goals(), [pending, done]);
assert.deepEqual(preserved.get("restock.rule", null), rule);
assert.equal(
  preserved.db.prepare("PRAGMA quick_check").get()?.quick_check,
  "ok",
);
preserved.close();
console.log(
  "Actual v0.1, v0.2 and v0.3 readers checked; v0.5 archives pending orders and the v0.3 restock rule, and the independent v0.3 rollback copy reopens",
);

const V5 = await release("v0.5.0"),
  oldPath = join(dir, "pilot-v5.sqlite"),
  newPath = join(dir, "pilot-v6.sqlite");
const old = new V5(oldPath),
  id = "example-path-v050",
  world = "example-world",
  modeKey = JSON.stringify(["patrol.control", world, id]);
const cell = { x: 12, y: 64, z: 10 },
  walk = { ...cell, z: 11 };
const pilot: Goal = {
  ...done,
  id: randomUUID(),
  actor: "patrol",
  world,
  order: undefined,
  state: "paused",
  emergencyHold: true,
  maintenance: {
    policy: id,
    policyVersion: "legacy",
    key: "light/12,64,10",
    kind: "light",
    item: "torch",
    stage: "attempted",
    before: 1,
    observation: "箱前通路",
    at: cell,
    check: walk,
    walk: [],
  },
};
old.save(done);
old.save(pilot);
old.set(modeKey, "revoked");
old.set("orders.lastNumber", 2);
old.set("emergency", true);
old.close();
await copyFile(oldPath, newPath);
const next = new Store(newPath);
assert.deepEqual(next.goals(), [JSON.parse(JSON.stringify(pilot)), done]);
assert.equal(next.get(modeKey, ""), "revoked");
assert.equal(next.get("emergency", false), true);
assert.equal(next.get("orders.lastNumber", 0), 2);
next.close();
assert.throws(() => new V5(newPath), /Unsupported/);
const previous = new V5(oldPath);
assert.equal(previous.goals()[0].maintenance?.stage, "attempted");
previous.close();
console.log(
  "v0.5 pilot preserved pending allowance, revoked duty, emergency hold, original receipt and order counter",
);
