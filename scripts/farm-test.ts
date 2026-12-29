import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import type { GardenFixture } from "./garden-test.ts";
import { ask } from "./supply-test.ts";
import { canopyCase, observeCanopy } from "./farm-canopy-test.ts";
import { prepareRetreat, observeRetreat } from "./farm-retreat-test.ts";
import {
  prepareWatch,
  observeWatch,
  seedWatchHistory,
  watchPolicy,
} from "./farm-watch-test.ts";
import type { GardenTerms } from "../packages/engine/cognition/garden.ts";
import type { Presence } from "../packages/engine/runtime/session.ts";

type Session = GardenFixture["owner"];
type Hooks = {
  boot: (serverOnly?: boolean) => Promise<void>;
  stop: () => Promise<void>;
  enter: (name?: string) => Promise<Session>;
  authenticate: (s: Session) => Promise<void>;
  control: (op: "pause" | "resume") => Promise<unknown>;
  confirmTerrain: () => Promise<void>;
};

// The fixture runs the unmodified clock, agent and mod on loopback. Only its
// own policy, terrain and test accounts differ from a normal installation.
export async function runFarmTest(f: GardenFixture, h: Hooks) {
  const { dir, env, wait, command } = f;
  const deadline = process.argv.includes("--deadline"),
    visitor = process.argv.includes("--join"),
    hazard = process.argv.includes("--danger"),
    lost = process.argv.includes("--loss");
  const retreat = process.argv.includes("--retreat");
  const watch = process.argv.includes("--watch");
  const canopy = canopyCase();
  if (canopy)
    assert(
      !retreat &&
        !watch &&
        !deadline &&
        !visitor &&
        !hazard &&
        !lost &&
        !process.argv.includes("--watchdog") &&
        !process.argv.includes("--logout"),
    );
  if (watch)
    assert(
      !retreat &&
        !process.argv.includes("--watchdog") &&
        !process.argv.includes("--logout"),
    );
  const duration = deadline ? 2 : 5;
  let open =
    Math.ceil(
      (Date.now() + (process.arch === "arm64" ? 95000 : 40000)) / 60000,
    ) * 60000;
  if (new Date(open).getUTCMinutes() + duration > 60)
    open = Math.ceil(open / 3600000) * 3600000;
  const policy = {
    hours: [(new Date(open).getUTCHours() + 8) % 24],
    minute: new Date(open).getUTCMinutes(),
    duration,
    requireSync: false,
    ...(retreat ? { retreat: true } : {}),
    ...(watch ? watchPolicy() : {}),
    ...(canopy ? { canopyWait: canopy !== "disabled" } : {}),
  };
  const file = join(dir, "config", "mc-agent-orders.json");
  const cfg = JSON.parse(await readFile(file, "utf8"));
  await writeFile(file, JSON.stringify({ ...cfg, farmShift: policy }));
  env.CAMP_FARM_SHIFT = JSON.stringify(policy);
  env.AUTONOMY = "true";
  env.SESSION_GRACE_MS = "2000";
  const book = async () =>
    JSON.parse(
      await readFile(
        join(dir, "mc-agent-orders", "garden", "ledger.json"),
        "utf8",
      ),
    ) as {
      receipts: { terms: GardenTerms; gross: number }[];
    };
  const check = () => {
    const db = new DatabaseSync(join(dir, "agent.sqlite"), { readOnly: true });
    try {
      assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
      const count = (sql: string) => db.prepare(sql).get()?.n;
      assert.equal(count("SELECT count(*) n FROM goals"), 0);
      assert.equal(
        count(
          "SELECT count(*) n FROM actions WHERE kind NOT LIKE 'garden.%' OR state='pending'",
        ),
        0,
      );
      assert.equal(
        count("SELECT count(*) n FROM events WHERE kind LIKE 'llm.%'"),
        0,
      );
      assert.equal(
        count("SELECT count(*) n FROM events WHERE kind='farm.attempt'"),
        1,
      );
    } finally {
      db.close();
    }
  };
  console.log("Farm setup", new Date(open).toISOString(), duration, "minutes");
  const logout = process.argv.includes("--logout");
  if (process.argv.includes("--watchdog") || logout) {
    // Only the server half is running. Use a normal test client without an
    // agent heartbeat to exercise the server's independent cut-off.
    await h.boot(true);
    const presence = async () => (await f.send("presence", {})) as Presence;
    while (Date.now() < open - 2000) {
      const sample = await presence().catch(() => undefined);
      if (sample?.farm) break;
      await delay(200);
    }
    const request = {
      id: randomUUID(),
      world: "fixture",
      agent: "lofii",
      version: "garden-test",
      stamp: { start: open, count: 1 },
      policy,
    };
    assert(Date.now() < open - 2000, "fixture missed the scheduled minute");
    assert.deepEqual(await f.send("farm/start", request), {
      status: "changed",
    });
    await delay(Math.max(0, open - Date.now() + 150));
    assert.deepEqual(
      await f.send("farm/start", {
        ...request,
        policy: { ...policy, duration: 20 },
      }),
      { status: "changed" },
    );
    assert.deepEqual(await f.send("farm/start", request), {
      status: "reserved",
      id: request.id,
    });
    assert.deepEqual(await f.send("farm/start", request), {
      status: "changed",
    });
    const client = await h.enter("lofii");
    await h.authenticate(client);
    const bound = await presence();
    assert(bound.worker && bound.farm?.busy && !bound.farm.active);
    const seen = Date.now();
    if (logout) client.bot.chat("/logout");
    let after = bound;
    while (after.farm?.account && Date.now() - seen < 8000) {
      await delay(250);
      after = await presence();
    }
    assert(!after.worker && !after.farm?.account && !after.farm?.busy);
    assert.equal(after.farm?.last?.start, open);
    if (logout) {
      const elapsed = Date.now() - seen;
      assert(
        elapsed < 3500,
        "Logout must release the account before heartbeat expiry",
      );
      assert.deepEqual(await f.send("farm/start", request), {
        status: "changed",
      });
      console.log(
        "F10 worker logout ended the shift before heartbeat expiry",
        elapsed,
      );
      return;
    }
    console.log(
      "F9 no agent process, wrong schedule and replay rejected, server withdrew the worker on heartbeat loss",
      Date.now() - seen,
    );
    return;
  }
  const prior = watch ? await seedWatchHistory(f, open, policy) : undefined;
  await h.boot();
  // Server reload recreates loot streams. Reset them on this boot, before the first worker arrives.
  command("random reset minecraft:blocks/short_grass 14 false false");
  command("random reset minecraft:blocks/wheat 42 false false");
  if (retreat) await prepareRetreat(f);
  if (watch) await prepareWatch(f);
  const standby = await wait(
    (s) => s.session.state === "empty" && s.supplies.garden.farm.connected,
    "empty server before shift",
  );
  assert(!standby.world.online && !standby.supplies.garden.farm.mismatch);
  assert.equal(standby.supplies.garden.farm.next, open);
  if (prior) {
    const previous = standby.supplies.garden.farm.last;
    assert.equal(previous?.start, prior.start);
    assert.equal(previous?.count, prior.count);
    assert.equal(previous?.exit, "watchOccluded");
  }
  assert(Date.now() < open - 2000, "fixture missed the scheduled minute");
  await h.control("pause");
  assert(
    (await wait((s) => s.supplies.garden.farm.paused, "persistent pause"))
      .supplies.garden.farm.paused,
  );
  await h.control("resume");
  await delay(Math.max(0, open - Date.now() - 1000));
  const noLease = (await f.send("presence", {})) as Presence;
  assert(!noLease.worker && !noLease.farm?.occupied && !noLease.farm?.active);
  if (prior) assert.deepEqual(noLease.farm?.last, prior);
  if (retreat || watch) {
    await (watch ? observeWatch : observeRetreat)(f, open, h.enter);
    check();
    return;
  }
  const ready = await wait(
    (s) => s.session.state === "farming" && s.world.online,
    "solo login",
    35000,
  );
  assert.equal(ready.session.count, 0);
  assert.equal(ready.supplies.garden.farm.last?.start, open);
  assert(!ready.active);
  let trace = "";
  const pending = await wait(
    (s) => {
      const g = s.supplies.garden,
        sh = g.farm;
      const next = JSON.stringify([
        sh.last?.reason,
        g.last?.action,
        g.wheatReason,
        g.used,
        g.plots.length,
        sh.last?.steps,
      ]);
      if (next !== trace) console.log("farm", (trace = next));
      if (sh.last?.finished) throw Error("unexpected departure " + next);
      return (
        g.plots.length === 1 &&
        g.plots[0].age === 0 &&
        g.stock?.grain?.hoe === 1
      );
    },
    "worker planted the first plot without a player",
    100000,
  );
  assert.equal(pending.session.count, 0);
  assert.equal(pending.pilot.resources.clearing.total, 2);
  assert.equal(pending.pilot.resources.logs.total, 1);
  const snapshot = await book(),
    initial = snapshot.receipts[0];
  assert.deepEqual(
    snapshot.receipts.map((x) => x.terms.action),
    ["seed", "seed", "timber", "hoe", "sow"],
  );
  const { x, y, z } = snapshot.receipts.at(-1)!.terms.at;
  const mature = () =>
    command("setblock " + x + " " + y + " " + z + " minecraft:wheat[age=7]");
  const anonymous = (await f.send("presence", {})) as Presence;
  assert(anonymous.farm?.busy && !anonymous.farm.active);
  const marker = JSON.parse(
    await readFile(join(dir, "mc-agent-orders", "farm-shift.json"), "utf8"),
  );
  const sample = (await f.send("presence", { farm: marker.id })) as Presence;
  assert(
    sample.farm?.active &&
      !sample.farm.occupied &&
      sample.worker &&
      sample.players.length === 0,
  );
  for (const path of [
    "pilot/permit",
    "handoff/receive",
    "deliver",
    "aid/give",
    "rations/claim",
    "restock/deliver",
    "inventory",
    "capacity",
    "light",
  ])
    assert.deepEqual(await f.send(path, {}), { status: "unavailable" });
  const forged = { ...initial.terms, id: randomUUID(), issuedAt: Date.now() };
  assert.deepEqual(
    await f.send("garden/shift", {
      shift: sample.farm.active,
      terms: { ...forged, version: null },
    }),
    { status: "review" },
  );
  assert.deepEqual(await f.send("garden/work", forged), { status: "changed" });
  assert.deepEqual(
    await f.send("garden/shift", { shift: randomUUID(), terms: forged }),
    { status: "changed" },
  );
  assert.deepEqual(
    await f.send("garden/shift", {
      shift: sample.farm.active,
      terms: { ...forged, action: "plant" },
    }),
    { status: "changed" },
  );
  assert.deepEqual(await book(), snapshot);
  console.log(
    "F1 solo bootstrap, two charged seed attempts, one log, one tool, one plot and permit isolation passed",
  );
  if (visitor) {
    const player = await h.enter();
    const empty = await wait(
      (s) =>
        !s.world.online &&
        !s.supplies.garden.farm.active &&
        !!s.supplies.garden.farm.last?.reason.includes("玩家"),
      "leave for a player before authentication",
    );
    assert.equal(empty.session.count, 0);
    check();
    await delay(1200);
    assert.deepEqual(await book(), snapshot);
    await h.authenticate(player);
    await wait(
      (s) =>
        s.session.state === "ready" && s.session.count === 1 && s.world.online,
      "normal session after visitor authentication",
      40000,
    );
    await ask(f, player, "空服农务", /上次打草 2 次.*播种 1 格/);
    assert.deepEqual(
      await f.send("garden/shift", {
        shift: sample.farm.active,
        terms: { ...forged, issuedAt: Date.now() },
      }),
      { status: "changed" },
    );
    console.log(
      "F2 unauthenticated arrival stopped farming; authenticated player resumed the ordinary session and read the report",
    );
    return;
  }
  if (lost) {
    const restart = f.disconnectAfterCommit();
    mature();
    await restart();
    const state = await wait(
      (s) =>
        s.session.state === "empty" &&
        !s.supplies.garden.pending &&
        !!s.supplies.garden.last?.recovered &&
        s.supplies.garden.used !== undefined,
      "receipt after process loss",
    );
    assert.equal(state.supplies.garden.used, 1);
    assert.equal(state.supplies.garden.farm.last?.harvested, 1);
    assert.equal(state.supplies.garden.farm.last?.recovered, 1);
    assert.equal((await book()).receipts.length, snapshot.receipts.length + 1);
    console.log(
      "F3 interrupted reap recovered exactly once without a second login",
    );
  } else if (hazard) {
    command("damage lofii 1 minecraft:generic");
    await wait(
      (s) =>
        !s.world.online &&
        !s.supplies.garden.farm.active &&
        /受伤|身体|遇险|安全/.test(s.supplies.garden.farm.last?.reason ?? ""),
      "leaving on injury",
      10000,
    );
    assert.deepEqual(await book(), snapshot);
    console.log("F4 injury ended the shift, without any additional spending");
  } else if (deadline) {
    // Use a plain held loaf while the crop grows. A custom-named stack is
    // deliberately kept beside it to check that it never counts as rations.
    command("difficulty easy");
    command('give lofii minecraft:bread[custom_name="Keepsake"] 1');
    command("give lofii minecraft:bread 1");
    await wait(
      (s) =>
        s.world.inventory.bread === 2 && s.supplies.garden.stock?.food === 1,
      "one plain loaf",
    );
    command("effect give lofii minecraft:hunger 30 220 true");
    await wait((s) => s.world.food <= 16, "real hunger before meal");
    command("effect clear lofii minecraft:hunger");
    const fed = await wait(
      (s) =>
        s.world.inventory.bread === 1 &&
        s.supplies.garden.farm.last?.meals === 1 &&
        s.supplies.garden.stock?.food === 0,
      "ordinary loaf eaten",
      20000,
    );
    assert(fed.world.food > 16);
    console.log("F8 ate one ordinary loaf while waiting, custom food kept");
    const end = open + duration * 60000;
    await delay(Math.max(0, end - Date.now() - 10000));
    assert(((await f.admin("farm")) as { active: boolean }).active);
    await wait(
      (s) => !s.world.online && !s.supplies.garden.farm.active,
      "bounded departure",
      15000,
    );
    const gap = end - Date.now();
    assert(gap >= -900 && gap < 5500);
    assert.deepEqual(await book(), snapshot);
    console.log("F5 deadline, empty session and no extra work verified", gap);
  } else {
    for (let n = 1; n <= 3; n++) {
      mature();
      const active = await wait(
        (s) => s.supplies.garden.used === n && !s.supplies.garden.pending,
        "reap " + n,
        45000,
      );
      assert.equal(active.session.count, 0);
      if (n === 1)
        await wait(
          (s) => s.supplies.garden.plots.length === 2,
          "sow the second plot",
          45000,
        );
      if (n === 2 && canopy) {
        await observeCanopy(f, canopy, marker.id, h.confirmTerrain);
        if (canopy === "danger") break;
      }
    }
    if (canopy === "danger") {
      const receipts = (await book()).receipts;
      assert.equal(receipts.filter((x) => x.terms.action === "reap").length, 2);
      assert(!receipts.some((x) => x.terms.action === "bread"));
    } else {
      const done = await wait(
        (s) => !s.world.online && s.supplies.garden.farm.last?.bread === 1,
        "one loaf and withdrawal at quota",
        60000,
      );
      assert.equal(done.supplies.garden.farm.last?.harvested, 3);
      assert.equal(done.supplies.garden.farm.last?.planted, 2);
      const proofs = (await book()).receipts;
      const last = proofs.at(-1)!;
      assert.equal(last.terms.action, "bread");
      assert.equal(proofs.filter((x) => x.terms.action === "reap").length, 3);
      assert.equal(proofs.length, 10);
      assert.equal(
        (
          (await f.send("garden/receipt", last.terms)) as {
            after: { food: number };
          }
        ).after.food,
        1,
      );
      console.log(
        "F6 two plots, three harvests, one loaf, ten proofs, stopped at the original limit",
      );
    }
  }
  check();
  const after = await book();
  await h.stop();
  await h.boot();
  await delay(2500);
  const idle = await wait(
    (s) =>
      s.session.state === "empty" &&
      !s.world.online &&
      s.supplies.garden.farm.connected,
    "unchanged empty state after paired restart",
  );
  assert.equal(idle.supplies.garden.farm.last?.start, open);
  assert(idle.supplies.garden.farm.last?.finished);
  assert(!idle.supplies.garden.pending && !idle.supplies.garden.blocked);
  assert.deepEqual(await book(), after);
  const final = (await f.send("presence", {})) as Presence;
  assert(!final.farm?.active && !final.farm?.account);
  assert.equal(final.farm?.last?.start, open);
  check();
  console.log(
    "F7 both services restarted, same attempt and receipts, no extra login, model usage or unrelated jobs",
  );
  if (canopy) {
    const r = idle.supplies.garden.farm.last;
    const status = r.canopy?.status ?? "none";
    assert.deepEqual(idle.supplies.garden.breadPlan, {
      wheat: canopy === "danger" ? 2 : 0,
      missing: canopy === "danger" ? 1 : 3,
      source: "receipts",
      next: "harvest",
    });
    assert.equal(
      status,
      canopy === "resume" || canopy === "danger" ? "sheltered" : "none",
    );
    assert.equal(r.harvested, canopy === "danger" ? 2 : 3);
    assert.equal(r.bread, canopy === "danger" ? 0 : 1);
    console.log(
      "Canopy passed",
      canopy,
      JSON.stringify({
        steps: r.steps,
        harvested: r.harvested,
        bread: r.bread,
        canopy: status,
      }),
    );
  }
}
