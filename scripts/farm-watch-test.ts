import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import type { GardenFixture } from "./garden-test.ts";
import type { Presence } from "../packages/engine/runtime/session.ts";

const scenario =
  process.argv.find((a) => a.startsWith("--watch-case="))?.split("=")[1] ??
  "resume";
const pair = scenario === "pair" || scenario.startsWith("pair-");
const resumes = scenario === "resume" || scenario === "pair";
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
];
const origin = { x: 0, y: 69, z: 0 };
const phantom = "minecraft:phantom";
const still = "{NoAI:1b,PersistenceRequired:1b}";
const tagged = (name: "near" | "far") =>
  `{Tags:["${name}"],NoAI:1b,PersistenceRequired:1b}`;

export function watchPolicy() {
  assert(
    [...initial, ...interrupted, "resume", "pair", "late"].includes(scenario),
    "unknown --watch-case",
  );
  // Keep ordinary retreat enabled to test the separate opt-in.
  return {
    retreat: true,
    ...(pair && scenario !== "pair-disabled" ? { phantomPair: true } : {}),
    ...(scenario === "disabled" ? {} : { phantomWatch: true }),
  };
}

export async function prepareWatch(f: GardenFixture) {
  const { dir, command, env } = f;
  assert.equal(env.MC_HOST, "127.0.0.1");
  assert.match(
    await readFile(join(dir, "server.properties"), "utf8"),
    /^server-ip=127\.0\.0\.1\s*$/m,
  );
  command("difficulty easy");
  command("forceload add -16 -16 16 16");
  // Daylight ignites phantoms. Keep the ordinary size and physics intact.
  command("time set midnight");
  await delay(1300);
  if (scenario === "late") return;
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
  status: "watching" | "checking",
) {
  const state = await f.wait(
    (s) => {
      const r = s.supplies.garden.farm.last;
      if (r?.start !== open) return false;
      if (r.finished) throw Error("left before " + status + ": " + r.reason);
      if (!r.watch) return false;
      resting(s);
      return r.watch.status === status;
    },
    "observe " + status,
    status === "watching" ? 35000 : 3500,
  );
  const report = state.supplies.garden.farm.last!.watch!;
  assert.deepEqual(
    Object.keys(report).sort(),
    pair ? ["since", "status", "targets"] : ["since", "status"],
  );
  assert.equal(report.targets, pair ? 2 : undefined);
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
}

async function seed(f: GardenFixture, open: number) {
  await f.wait(
    (s) => {
      const r = s.supplies.garden.farm.last;
      if (r?.start !== open) return false;
      if (r.finished) throw Error("left before harvesting seed: " + r.reason);
      assert(!s.active && s.session.count === 0 && !r.retreat);
      if (scenario === "late") assert(!r.watch);
      else if (r.watch?.status !== "clear") {
        resting(s);
        return false;
      }
      return r.cleared > 0;
    },
    "first seed action",
    60000,
  );
}

function audit(f: GardenFixture, state: State) {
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
      initial.includes(scenario) || scenario === "late" ? 0 : 1,
    );
    assert.equal(checked.length, checks ? 1 : 0);
    assert.equal(clear.length, resumes ? 1 : 0);
    if (!began.length) assert(!r.watch);
    else assert.equal(r.watch?.status, clear.length ? "clear" : "stopped");
    if (clear.length) {
      assert(checked[0] >= began[0] && clear[0] - checked[0] >= 4000);
      assert(clear[0] - r.watch!.since < 15000);
    }
    if (scenario.endsWith("timeout")) {
      const elapsed = r.finished! - r.watch!.since;
      assert(
        elapsed >= 14500 && elapsed < 17000,
        "expected the 15-second deadline",
      );
    }
    const first = db
      .prepare("select evidence,created from actions order by rowid limit 1")
      .get();
    if (resumes || scenario === "late") {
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
    return clear.length ? clear[0] - checked[0] : undefined;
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
    if (!before && scenario !== "late") {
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
        await seed(f, open);
        // A valid creeper retreat would normally be available here.
        command(
          `execute at lofii run summon minecraft:creeper ~ ~ ~8 ${still}`,
        );
        break;
      case "late":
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
        command(`tp ${target} 0.5 75 6.0`);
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
    };
    if (expected[scenario]) assert.equal(final.farm?.ended, expected[scenario]);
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
    const interval = audit(f, state);
    console.log(
      "Phantom watch passed",
      scenario,
      JSON.stringify({
        interval,
        server: final.farm?.ended,
        reason: state.supplies.garden.farm.last!.reason,
      }),
    );
  } finally {
    guest?.bot.quit();
  }
}
