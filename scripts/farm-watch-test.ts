import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import type { GardenFixture } from "./garden-test.ts";
import { farmRecord } from "../packages/engine/cognition/farm-report.ts";
import {
  farmAttempt,
  lastClosedWindow,
  type FarmPolicy,
} from "../packages/engine/cognition/farm-time.ts";
import { gardenProof } from "../packages/engine/cognition/garden.ts";
import { Store } from "../packages/engine/memory/store.ts";
import type { Presence } from "../packages/engine/runtime/session.ts";

const scenario =
  process.argv.find((a) => a.startsWith("--watch-case="))?.split("=")[1] ??
  "resume";
const pair = scenario === "pair" || scenario.startsWith("pair-");
const recovery = scenario === "recovery" || scenario.startsWith("recovery-");
const priorStop = recovery && scenario !== "recovery-unarmed";
const safe = scenario === "recovery-safe";
const startsClear = scenario === "late" || safe;
const obscured = priorStop && !safe && scenario !== "recovery-disabled";
const resumes = ["resume", "pair", "recovery"].includes(scenario);
const checks = resumes || scenario === "return" || scenario === "pair-return";
const initial = [
  "disabled",
  "low",
  "near",
  "two",
  "pair-disabled",
  "pair-low",
  "pair-close",
  "pair-three",
  "recovery-disabled",
  "recovery-unarmed",
];
const interrupted = [
  "timeout",
  "closing",
  "lost",
  "hurt",
  "join",
  "additional",
  "return",
  "pair-closing",
  "pair-missing",
  "pair-return",
  "pair-occluded",
  "pair-timeout",
  "pair-third",
  "pair-hurt",
  "pair-join",
  "recovery-timeout",
  "recovery-closing",
  "recovery-again",
];
const origin = { x: 0, y: 69, z: 0 };
const phantom = "minecraft:phantom";
const screen = "fill -1 71 3 1 75 4 ";
const still = "{NoAI:1b,PersistenceRequired:1b}";
const tagged = (name: "near" | "far") =>
  `{Tags:["${name}"],NoAI:1b,PersistenceRequired:1b}`;

export function watchPolicy() {
  assert(
    [
      ...initial,
      ...interrupted,
      "resume",
      "pair",
      "late",
      "recovery",
      "recovery-safe",
    ].includes(scenario),
    "unknown --watch-case",
  );
  // Keep ordinary retreat enabled to test the separate opt-in.
  return {
    retreat: true,
    ...(pair && scenario !== "pair-disabled" ? { phantomPair: true } : {}),
    ...(scenario === "disabled" ? {} : { phantomWatch: true }),
    ...(recovery && scenario !== "recovery-disabled"
      ? { phantomRecheck: true }
      : {}),
  };
}

async function isolated({ dir, env }: GardenFixture) {
  assert.equal(env.MC_HOST, "127.0.0.1");
  assert.match(
    await readFile(join(dir, "server.properties"), "utf8"),
    /^server-ip=127\.0\.0\.1\s*$/m,
  );
}

// Both processes are stopped. Seed only the previous slot's durable facts
// in a fresh test world. The next attempt runs on the unmodified real clock.
export async function seedWatchHistory(
  f: GardenFixture,
  open: number,
  policy: FarmPolicy,
) {
  if (!priorStop) return;
  await isolated(f);
  const { dir, env } = f;
  const db = join(dir, "agent.sqlite");
  assert.equal(env.DB_PATH, db);
  assert.equal(env.MC_USERNAME, "lofii");
  const { world, version } = JSON.parse(env.SPAWN_PILOT!);
  assert.equal(world, "fixture");
  assert.equal(version, "garden-test");
  const stamp = farmAttempt(policy, lastClosedWindow(policy, open));
  assert(stamp && stamp.start < Date.now());
  const record = farmRecord.parse({
    paused: false,
    last: {
      ...stamp,
      until: stamp.start + policy.duration * 60000,
      finished: stamp.start + 3000,
      exit: "watchOccluded",
      reason: "幻翼被遮挡，已收工",
      steps: 0,
      meals: 0,
      cleared: 0,
      planted: 0,
      harvested: 0,
      bread: 0,
    },
  });
  const agent = env.MC_USERNAME;
  await writeFile(db, "", { flag: "wx" });
  const store = new Store(db);
  try {
    store.set(JSON.stringify(["camp.farm", world, agent]), record);
  } finally {
    store.close();
  }
  await writeFile(
    join(dir, "mc-agent-orders", "farm-shift.json"),
    JSON.stringify({ id: randomUUID(), world, agent, version, policy, stamp }),
    { flag: "wx" },
  );
  return stamp;
}

export async function prepareWatch(f: GardenFixture) {
  await isolated(f);
  const { command } = f;
  command("difficulty easy");
  command("forceload add -16 -16 16 16");
  // Daylight ignites phantoms. Keep the ordinary size and physics intact.
  command("time set midnight");
  await delay(1300);
  if (startsClear) return;
  if (recovery) command(screen + "stone");
  // Worker at (0.5,69,0.5). The low case stays inside the 8–9 distance band.
  const target =
    scenario === "low" ? "73 7.5" : scenario === "near" ? "75 5.5" : "75 6.5";
  // Spawn the farther target first to exercise order-independent identity.
  if (pair) {
    const second =
      scenario === "pair-low"
        ? "76 -11.5"
        : scenario === "pair-close"
          ? "78 -5.5"
          : "81 -8.5";
    command(`summon ${phantom} 0.5 ${second} ${tagged("far")}`);
    if (scenario === "pair-three")
      command(`summon ${phantom} 11.5 79 0.5 ${still}`);
  }
  command(`summon ${phantom} 0.5 ${target} ${tagged("near")}`);
  if (scenario === "two") command(`summon ${phantom} 0.5 75 -5.5 ${still}`);
  await delay(900);
}

async function sample(f: GardenFixture, farm?: string) {
  return (await f.send("presence", farm ? { farm } : {})) as Presence;
}

type State = Awaited<ReturnType<GardenFixture["wait"]>>;

function resting(s: State) {
  const last = s.supplies.garden.farm.last!;
  assert(!s.active && s.session.count === 0 && !last.retreat);
  assert.deepEqual(s.world.at, origin);
  assert.equal(last.steps, 0);
  assert.equal(
    last.meals + last.cleared + last.planted + last.harvested + last.bread,
    0,
  );
  assert(!s.pilot.resources.clearing.total && !s.pilot.resources.logs.total);
}

async function phase(
  f: GardenFixture,
  open: number,
  status: "occluded" | "watching" | "checking",
) {
  const state = await f.wait(
    (s) => {
      const r = s.supplies.garden.farm.last;
      if (r?.start !== open) return false;
      if (r.finished) throw Error("left before " + status + ": " + r.reason);
      if (!r.watch) return false;
      resting(s);
      if (status === "occluded")
        return r.watch.status === "watching" && r.watch.recheck === true;
      return r.watch.status === status;
    },
    "observe " + status,
    status === "checking" ? 3500 : 35000,
  );
  const report = state.supplies.garden.farm.last!.watch!;
  assert.deepEqual(
    Object.keys(report).sort(),
    pair
      ? ["since", "status", "targets"]
      : obscured
        ? ["recheck", "since", "status"]
        : ["since", "status"],
  );
  if (obscured) assert.equal(report.recheck, true);
  assert.equal(report.targets, pair ? 2 : undefined);
  // The public report stays "watching" on both sides of the transition.
  // Wait for the client's acknowledgement before changing the terrain again.
  if (obscured && status === "watching") {
    const db = new DatabaseSync(join(f.dir, "agent.sqlite"), {
      readOnly: true,
    });
    try {
      const restored = db.prepare(
        "SELECT 1 FROM events WHERE kind='farm.visibilityRestored'",
      );
      await f.until(
        () => !!restored.get(),
        "client saw the same phantom again",
        3000,
      );
    } finally {
      db.close();
    }
  }
  const anonymous = await sample(f);
  assert(
    anonymous.farm?.busy && !anonymous.farm.watch && !anonymous.farm.active,
  );
  const marker = JSON.parse(
    await readFile(join(f.dir, "mc-agent-orders", "farm-shift.json"), "utf8"),
  );
  const privateView = await sample(f, marker.id);
  assert(privateView.farm?.watch && privateView.farm.active === marker.id);
  assert(!privateView.farm.retreat);
  assert.deepEqual(privateView.workerAt, origin);
  assert.equal(privateView.farm.watch.since, report.since);
  assert.equal(privateView.farm.watch.phase, status);
  if (pair) {
    assert(Number.isInteger(privateView.farm.watch.second));
    assert.notEqual(
      privateView.farm.watch.second,
      privateView.farm.watch.entity,
    );
  } else assert.equal(privateView.farm.watch.second, undefined);
  return privateView.farm.watch.entity;
}

async function seed(f: GardenFixture, open: number) {
  let checked = false;
  await f.wait(
    (s) => {
      const r = s.supplies.garden.farm.last;
      if (r?.start !== open) return false;
      if (r.finished) throw Error("left before harvesting seed: " + r.reason);
      assert(!s.active && s.session.count === 0 && !r.retreat);
      if (startsClear) assert(!r.watch);
      if (safe && r.recovery?.status === "checking") checked = true;
      if (!startsClear && r.watch?.status !== "clear") {
        resting(s);
        return false;
      }
      if (priorStop && r.recovery?.status !== "ready") {
        if (checked) resting(s);
        return false;
      }
      return r.cleared > 0;
    },
    "first seed action",
    60000,
  );
  if (safe) assert(checked, "missed the safe-login recheck");
}

async function auditRecovery(
  f: GardenFixture,
  state: State,
  db: DatabaseSync,
  events: (kind: string) => number[],
) {
  const farm = state.supplies.garden.farm;
  const r = farm.last!;
  const worked = safe || scenario === "recovery";
  if (priorStop) {
    assert.equal(farm.recent.length, 1);
    const prior = farm.recent[0];
    assert.equal(prior.exit, "watchOccluded");
    assert.equal(prior.start, lastClosedWindow(farm.policy!, r.start));
    assert.deepEqual(r.recovery, {
      from: prior.start,
      cause: prior.exit,
      status: worked ? "ready" : "stopped",
    });
  } else {
    assert.equal(farm.recent.length, 0);
    assert(!r.recovery);
  }
  const checking = events("farm.recoveryCheck");
  const ready = events("farm.recoveryReady");
  assert.equal(checking.length, safe ? 1 : 0);
  assert.equal(ready.length, worked ? 1 : 0);
  if (safe) assert(ready[0] - checking[0] >= 3950);
  const waiting = events("farm.visibilityWait");
  const restored = events("farm.visibilityRestored");
  assert.equal(waiting.length, obscured ? 1 : 0);
  assert.equal(
    restored.length,
    scenario === "recovery" || scenario === "recovery-again" ? 1 : 0,
  );
  if (restored.length) {
    assert(restored[0] >= waiting[0]);
    assert(restored[0] - r.watch!.since < 3050);
  }
  if (scenario === "recovery") {
    assert(events("farm.watchCheck")[0] >= restored[0]);
    assert(ready[0] >= events("farm.watchClear")[0]);
  }
  if (scenario === "recovery-timeout") {
    const elapsed = r.finished! - r.watch!.since;
    assert(
      elapsed >= 2950 && elapsed < 4000,
      "expected the 3-second visibility deadline",
    );
  }
  const { receipts }: { receipts: unknown[] } = JSON.parse(
    await readFile(
      join(f.dir, "mc-agent-orders", "garden", "ledger.json"),
      "utf8",
    ),
  );
  const tickets = db
    .prepare("SELECT evidence,created,state FROM actions ORDER BY rowid")
    .all();
  assert.equal(receipts.length, tickets.length);
  assert.equal(receipts.length, r.cleared);
  assert.equal(events("garden.verified").length, receipts.length);
  assert.equal(events("farm.progress").length, receipts.length);
  assert.equal(
    db
      .prepare(
        "SELECT count(*) n FROM charges WHERE resource='clearing' AND state='spent' AND amount=1",
      )
      .get()?.n,
    receipts.length,
  );
  for (const [i, ticket] of tickets.entries()) {
    const terms = JSON.parse(String(ticket.evidence));
    assert.equal(terms.action, "seed");
    assert.equal(ticket.state, "verified");
    assert(Number(ticket.created) >= ready[0] && terms.issuedAt >= ready[0]);
    assert(gardenProof(terms, receipts[i], "lofii"));
  }
  return {
    interval: safe ? ready[0] - checking[0] : undefined,
    recovery: r.recovery?.status,
    receipts: receipts.length,
  };
}

async function audit(f: GardenFixture, state: State) {
  const r = state.supplies.garden.farm.last!;
  const db = new DatabaseSync(join(f.dir, "agent.sqlite"), { readOnly: true });
  try {
    const events = (kind: string) =>
      db
        .prepare("select time from events where kind=? order by id")
        .all(kind)
        .map((row) => Number(row.time));
    const began = events("farm.watch"),
      checked = events("farm.watchCheck"),
      clear = events("farm.watchClear");
    assert.equal(events("farm.retreat").length, 0);
    assert.equal(events("farm.retreatStep").length, 0);
    assert(!r.retreat);
    assert.equal(
      began.length,
      initial.includes(scenario) || startsClear ? 0 : 1,
    );
    assert.equal(checked.length, checks ? 1 : 0);
    assert.equal(clear.length, resumes ? 1 : 0);
    if (!began.length) assert(!r.watch);
    else assert.equal(r.watch?.status, clear.length ? "clear" : "stopped");
    if (clear.length) {
      assert(
        checked[0] >= began[0] &&
          clear[0] - checked[0] >= (recovery ? 3950 : 4000),
      );
      assert(clear[0] - r.watch!.since < 15000);
    }
    if (scenario.endsWith("timeout") && !recovery) {
      const elapsed = r.finished! - r.watch!.since;
      assert(
        elapsed >= 14500 && elapsed < 17000,
        "expected the 15-second deadline",
      );
    }
    const first = db
      .prepare("select evidence,created from actions order by rowid limit 1")
      .get();
    if (resumes || startsClear) {
      assert(first && r.cleared >= 1);
      if (pair) assert.equal(r.watch?.targets, 2);
      assert.equal(JSON.parse(String(first.evidence)).action, "seed");
      if (clear.length) assert(Number(first.created) >= clear[0]);
    } else {
      assert.equal(
        r.steps + r.meals + r.cleared + r.planted + r.harvested + r.bread,
        0,
      );
      assert(!first);
      assert.equal(db.prepare("select count(*) n from charges").get()?.n, 0);
    }
    const detail = recovery
      ? await auditRecovery(f, state, db, events)
      : undefined;
    return {
      ...detail,
      interval: clear.length ? clear[0] - checked[0] : detail?.interval,
    };
  } finally {
    db.close();
  }
}

export async function observeWatch(
  f: GardenFixture,
  open: number,
  enter: () => Promise<GardenFixture["owner"]>,
) {
  const { wait, command } = f;
  const before = initial.includes(scenario);
  let guest: GardenFixture["owner"] | undefined;
  try {
    if (obscured) {
      const entity = await phase(f, open, "occluded");
      if (scenario === "recovery" || scenario === "recovery-again") {
        command(screen + "air");
        // Keep the target close until both sides see it again. A restored
        // sightline alone must not start the 4-second safe interval.
        assert.equal(await phase(f, open, "watching"), entity);
      }
    } else if (!before && !startsClear) {
      await phase(f, open, "watching");
      await delay(750);
    }
    const target = `@e[type=${phantom},tag=near,limit=1]`;
    const other = `@e[type=${phantom},tag=far,limit=1]`;
    if (checks) {
      command(`tp ${target} 0.5 75 12.5`);
      await phase(f, open, "checking");
    }
    switch (scenario) {
      case "pair":
      case "resume":
      case "recovery":
        await seed(f, open);
        // A valid creeper retreat would normally be available here.
        command(
          `execute at lofii run summon minecraft:creeper ~ ~ ~8 ${still}`,
        );
        break;
      case "late":
      case "recovery-safe":
        await seed(f, open);
        command(`execute at lofii run summon ${phantom} ~ ~6 ~6 ${still}`);
        break;
      case "return":
        await delay(1800);
        command(`tp ${target} 0.5 75 9.5`);
        break;
      case "pair-return":
        await delay(1900);
        // The second is still >12 blocks away and high, but closing.
        command(`tp ${other} 0.5 81 -6.5`);
        break;
      case "pair-closing":
        command(`tp ${other} 0.5 81 -7.5`);
        break;
      case "pair-missing":
        command(`kill ${other}`);
        break;
      case "pair-occluded":
        command("fill -1 74 -4 1 78 -3 stone");
        break;
      case "pair-third":
        command(`summon ${phantom} 11.5 79 0.5 ${still}`);
        break;
      case "closing":
      case "recovery-closing":
        command(`tp ${target} 0.5 75 6.0`);
        break;
      case "recovery-again":
        command(screen + "stone");
        break;
      case "lost":
        command(`kill ${target}`);
        break;
      case "additional":
        command(`summon minecraft:creeper 0.5 69 -11.5 ${still}`);
        break;
      case "pair-hurt":
      case "hurt":
        command("damage lofii 1 minecraft:generic");
        break;
      case "pair-join":
      case "join":
        guest = await enter();
        break;
    }
    await wait(
      (s) => {
        const farm = s.supplies.garden.farm;
        if (farm.last?.start !== open) return false;
        if (
          farm.last.watch &&
          !farm.last.finished &&
          farm.last.watch.status !== "clear" &&
          s.world.online
        )
          resting(s);
        return !!farm.last.finished && !farm.active && !s.world.online;
      },
      "leave after " + scenario,
      before ? 35000 : scenario.endsWith("timeout") ? 19000 : 9000,
    );
    await delay(1200);
    const final = await sample(f);
    assert(!final.worker && !final.farm?.busy && !final.farm?.account);
    assert.deepEqual(final.farm?.last, { start: open, count: 1 });
    const expected: Record<string, string> = {
      resume: "again",
      disabled: "phantom",
      late: "phantom",
      low: "phantom",
      near: "phantom",
      two: "hostiles",
      closing: "approaching",
      return: "approaching",
      lost: "watchMissing",
      pair: "again",
      "pair-closing": "approaching",
      "pair-return": "approaching",
      "pair-disabled": "additional",
      "pair-low": "additional",
      "pair-close": "additional",
      "pair-three": "additional",
      "pair-third": "additional",
      "pair-missing": "watchMissing",
      "pair-occluded": "watchOccluded",
      "pair-hurt": "hurt",
      "pair-join": "arrival",
      additional: "additional",
      hurt: "hurt",
      join: "arrival",
      recovery: "again",
      "recovery-safe": "phantom",
      "recovery-disabled": "watchOccluded",
      "recovery-unarmed": "watchOccluded",
      "recovery-closing": "approaching",
      "recovery-again": "watchOccluded",
    };
    if (expected[scenario]) assert.equal(final.farm?.ended, expected[scenario]);
    if (scenario === "recovery-timeout")
      assert(["watchOccluded", "watchLost"].includes(final.farm?.ended ?? ""));
    // The client's disconnect may arrive before the server's matching exit.
    const state = await wait(
      (s) => {
        const report = s.supplies.garden.farm.last;
        return (
          report?.start === open &&
          !!report.finished &&
          report.exit === final.farm?.ended
        );
      },
      "confirm the server exit for the same attempt",
      4000,
    );
    const detail = await audit(f, state);
    console.log(
      "Phantom watch passed",
      scenario,
      JSON.stringify({
        ...detail,
        server: final.farm?.ended,
        reason: state.supplies.garden.farm.last!.reason,
      }),
    );
  } finally {
    guest?.bot.quit();
  }
}
