// Compare the SQLite ledger with an independent list of issued tickets.
// Advance past Beijing midnight, roll the clock back, replay responses and
// reconfigure a running scope without discarding the outstanding tickets.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Store } from "../packages/engine/memory/store.ts";
import {
  ActionLedger,
  type Charges,
} from "../packages/engine/memory/action-ledger.ts";
import {
  type Budget,
  type Resource,
  resources,
} from "../packages/engine/limits.ts";

const seed = 170019;
let state = seed;
function draw(size: number) {
  state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
  return Math.floor((state / 4294967296) * size);
}
const keys = resources.options;
type Ticket = { id: string; day: number; quantities: Charges; actual?: number };
const now = Date.now;
const base = Date.parse("2026-02-27T00:00:00+08:00");
let checked = 0,
  denied = 0,
  rolledBack = 0,
  settled = 0,
  held = 0;
function simulate(scope: string) {
  const db = new Store(":memory:"),
    tickets: Ticket[] = [],
    extra: Charges = {};
  let ledger = new ActionLedger(db.db),
    day = 0;
  let policy: Record<Resource, Budget>;
  Date.now = () => base + day * 86400000;
  function configure() {
    policy = Object.fromEntries(
      keys.map((k) => {
        const daily = 1 + draw(8);
        return [k, { daily, total: daily + draw(14) }];
      }),
    ) as Record<Resource, Budget>;
    ledger = new ActionLedger(db.db);
    ledger.activate(scope, { scope }, policy);
  }
  function reference(name: Resource) {
    const { daily: dailyLimit, total: baseLimit } = policy[name];
    let daily = 0,
      total = 0,
      held = 0;
    for (const t of tickets) {
      const amount = t.quantities[name];
      if (amount === undefined) continue;
      const count = t.actual ?? amount;
      total += count;
      if (t.actual === undefined) held += count;
      if (t.day >= day || t.actual === undefined) daily += count;
    }
    return {
      daily,
      total,
      held,
      dailyLimit,
      totalLimit: baseLimit + (extra[name] ?? 0),
    };
  }
  try {
    configure();
    for (let step = 0; step < 125; step++) {
      const first = keys[draw(keys.length)],
        op = draw(20);
      if (op === 0 || op === 1) day += op === 0 ? 1 : -1;
      else if (op === 2) configure();
      else if (op === 3) {
        const amount = 1 + draw(4),
          id = randomUUID();
        assert.equal(ledger.topUp(first, amount, id), true);
        assert.equal(ledger.topUp(first, amount, id), false);
        extra[first] = (extra[first] ?? 0) + amount;
      } else if (op <= 9 && tickets.some((t) => t.actual === undefined)) {
        const open = tickets.filter((t) => t.actual === undefined);
        const t = open[draw(open.length)];
        const n = Math.min(...Object.values(t.quantities));
        assert.throws(() => ledger.finish(t.id, n + 1));
        t.actual = draw(n + 1);
        ledger.finish(t.id, t.actual);
        ledger.finish(t.id, t.actual);
        settled++;
      } else {
        const quantities: Charges = { [first]: 1 + draw(5) };
        if (op % 2 === 0) quantities[keys[draw(keys.length)]] = 1 + draw(4);
        const allowed = keys.every((k) => {
          const n = quantities[k];
          if (!n) return true;
          const r = reference(k);
          return r.daily + n <= r.dailyLimit && r.total + n <= r.totalLimit;
        });
        const issue = (save?: () => void) =>
          ledger.begin("check", "test", {}, quantities, save);
        if (!allowed) {
          ledger.atomic(() => assert.throws(() => issue(), /额度不足/));
          denied++;
        } else if (draw(6) === 0) {
          ledger.atomic(() =>
            assert.throws(
              () =>
                issue(() => {
                  throw Error("interrupted");
                }),
              /interrupted/,
            ),
          );
          rolledBack++;
        } else tickets.push({ id: issue(), day, quantities });
      }
      const open = tickets.filter((t) => t.actual === undefined);
      assert.equal(ledger.pendingCount(), open.length);
      if (open.some((t) => t.day < day)) held++;
      // Verify touched and unrelated resources after every transition.
      const rows = ledger.balances().resources;
      for (const name of keys)
        assert.deepEqual(
          rows[name],
          reference(name),
          scope + " step " + step + " " + name,
        );
      checked++;
    }
  } finally {
    Date.now = now;
    db.close();
  }
}
for (let i = 0; i < 48; i++) simulate("test-" + i);
assert(denied && rolledBack && settled && held);
console.log(
  JSON.stringify({
    seed,
    resources: keys.length,
    transitions: checked,
    denied,
    rolledBack,
    settled,
    withPriorDayHolds: held,
  }),
);
