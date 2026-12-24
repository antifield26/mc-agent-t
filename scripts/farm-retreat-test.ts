import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { DatabaseSync } from "node:sqlite";
import type { GardenFixture } from "./garden-test.ts";
import type { Presence } from "../packages/engine/runtime/session.ts";

const scenario =
  process.argv.find((a) => a.startsWith("--retreat-case="))?.split("=")[1] ??
  "resume";
const early = ["near", "powered", "lit", "blast", "pickup", "two", "blocked"];
const late = ["join", "hurt", "closing", "lost", "obstacle", "second"];

export async function prepareRetreat(f: GardenFixture) {
  const { dir, command, env } = f;
  assert.equal(env.MC_HOST, "127.0.0.1");
  assert.match(
    await readFile(join(dir, "server.properties"), "utf8"),
    /^server-ip=127\.0\.0\.1\s*$/m,
  );
  assert([...early, ...late, "resume", "further"].includes(scenario));
  command("difficulty easy");
  command("forceload add -16 -16 16 16");
  await delay(1300);
  const flags =
    scenario === "powered"
      ? ",powered:1b"
      : scenario === "lit"
        ? ",ignited:1b,Fuse:30000s"
        : scenario === "blast"
          ? ",ExplosionRadius:8b"
          : "";
  command(
    "summon minecraft:creeper 0.5 69 " +
      (scenario === "near" ? "6.5" : "8.5") +
      " {NoAI:1b,PersistenceRequired:1b" +
      flags +
      "}",
  );
  if (scenario === "pickup") {
    for (const x of [-1, 1]) command(`setblock ${x} 69 0 minecraft:stone`);
    command(
      'summon minecraft:item 1.5 69 -1.5 {Item:{id:"minecraft:stick",count:1},PickupDelay:32000s,NoGravity:1b}',
    );
  }
  if (scenario === "two")
    command(
      "summon minecraft:skeleton -8.5 69 -2.5 {NoAI:1b,Invulnerable:1b,PersistenceRequired:1b}",
    );
  if (scenario === "blocked")
    for (const [x, z] of [
      [1, 0],
      [-1, 0],
      [0, 1],
      [0, -1],
    ])
      command(`setblock ${x} 69 ${z} minecraft:stone`);
  await delay(900);
}

export async function observeRetreat(
  f: GardenFixture,
  open: number,
  enter: () => Promise<GardenFixture["owner"]>,
) {
  const { wait, dir, command } = f;
  const further = scenario === "further";
  if (!further && scenario !== "resume") return observeExit(f, open, enter);
  let trace = "",
    seen = false;
  if (further) {
    await wait(
      (s) => {
        const r = s.supplies.garden.farm.last;
        if (r?.start !== open) return false;
        if (r.finished) throw Error("unexpected departure " + r.reason);
        return r.retreat?.status === "checking";
      },
      "safe landing before creeper moves away",
      35000,
    );
    seen = true;
    // Let the same mob leave the danger scan while both sides still track it.
    for (let z = 9; z <= 15; z++) {
      command(`tp @e[type=minecraft:creeper,limit=1] 0.5 69 ${z}.5`);
      await delay(380);
    }
  }
  const done = await wait(
    (s) => {
      const sh = s.supplies.garden.farm,
        last = sh.last;
      if (!last || last.start !== open) return false;
      const state = JSON.stringify([
        last.reason,
        last.steps,
        last.retreat?.moved,
        s.world.online && s.world.at,
        last.cleared,
      ]);
      if (state !== trace)
        console.log("retreat", Date.now() - open, (trace = state));
      if (last.finished) throw Error("unexpected departure " + trace);
      assert(
        !last.reason.includes("现场或会话有变化"),
        "server declined a worksite",
      );
      assert(!s.active && s.session.count === 0);
      if (last.retreat?.status === "checking") seen = true;
      if (last.retreat?.status !== "clear") {
        assert(
          !last.cleared &&
            !last.planted &&
            !last.meals &&
            !s.pilot.resources.clearing.total,
        );
      }
      return last.cleared >= 1;
    },
    "resume after safe withdrawal",
    60000,
  );
  const record = done.supplies.garden.farm.last!;
  assert(seen && record.retreat?.status === "clear");
  assert.equal(record.retreat.moved, 4);
  assert(record.steps > record.retreat.moved);
  assert.equal(done.world.health, 20);
  const other = (await f.send("presence", {})) as Presence;
  assert(other.farm?.busy && !other.farm.retreat && !other.farm.active);
  if (process.argv.includes("--join")) {
    const guest = await enter();
    await wait(
      (s) => !s.world.online && !s.supplies.garden.farm.active,
      "arrival ends permit",
    );
    guest.bot.quit();
  } else {
    command(
      "execute at lofii run summon minecraft:creeper ~ ~ ~8 {NoAI:1b,PersistenceRequired:1b}",
    );
    await wait(
      (s) => !s.world.online && !s.supplies.garden.farm.active,
      "no second withdrawal",
    );
  }
  const db = new DatabaseSync(join(dir, "agent.sqlite"), { readOnly: true });
  try {
    const events = (name: string) =>
      db
        .prepare("select time from events where kind=? order by id")
        .all(name)
        .map((x) => Number(x.time));
    const since = events("farm.retreatCheck"),
      clear = events("farm.retreatClear");
    assert.equal(events("farm.retreat").length, 1);
    assert.equal(events("farm.retreatStep").length, 4);
    assert.equal(since.length, 1);
    assert.equal(clear.length, 1);
    assert(
      clear[0] - since[0] >= 4000 && clear[0] - record.retreat.since < 15000,
    );
    assert.equal(
      db.prepare("select count(*) n from actions where created<?").get(clear[0])
        ?.n,
      0,
    );
    const first = db
      .prepare("select evidence from actions order by rowid limit 1")
      .get();
    assert(first);
    const picked = JSON.parse(String(first.evidence));
    assert.equal(picked.action, "seed");
    assert.equal(
      picked.at.x,
      further ? 6 : 11,
      "reassess the work area after withdrawal",
    );
    console.log(
      "Retreat passed",
      JSON.stringify({
        moved: record.retreat.moved,
        interval: clear[0] - since[0],
        resumed: true,
      }),
    );
  } finally {
    db.close();
  }
}

async function observeExit(
  f: GardenFixture,
  open: number,
  enter: () => Promise<GardenFixture["owner"]>,
) {
  const { dir, command, wait } = f;
  const before = early.includes(scenario);
  const moving = scenario === "obstacle";
  let guest: GardenFixture["owner"] | undefined;
  if (!before) {
    await wait(
      (s) => {
        const last = s.supplies.garden.farm.last;
        if (!last || last.start !== open) return false;
        if (last.finished)
          throw Error("left before " + scenario + ": " + last.reason);
        return moving
          ? last.retreat?.status === "moving" && last.steps >= 1
          : last.retreat?.status === "checking";
      },
      "observe withdrawal before " + scenario,
      35000,
    );
    switch (scenario) {
      case "join":
        guest = await enter();
        break;
      case "hurt":
        command("damage lofii 1 minecraft:generic");
        break;
      case "closing":
        command("tp @e[type=minecraft:creeper,limit=1] 0.5 69 2.5");
        break;
      case "lost":
        command("kill @e[type=minecraft:creeper]");
        break;
      case "obstacle":
        command("setblock 0 69 -4 minecraft:stone");
        break;
      case "second":
        command(
          "summon minecraft:creeper 0.5 69 -14.5 {NoAI:1b,PersistenceRequired:1b}",
        );
        break;
    }
  }
  try {
    const state = await wait(
      (s) => {
        const sh = s.supplies.garden.farm;
        return (
          sh.last?.start === open &&
          !!sh.last.finished &&
          !sh.active &&
          !s.world.online
        );
      },
      "leave during " + scenario,
      before ? 35000 : 9000,
    );
    const r = state.supplies.garden.farm.last!;
    if (before) {
      assert.equal(r.steps, 0);
      assert(!r.retreat);
    } else {
      assert.equal(r.retreat?.status, "stopped");
      assert(moving ? r.steps > 0 && r.steps < 4 : r.steps === 4);
    }
    await delay(1600);
    const p = (await f.send("presence", {})) as Presence;
    assert(!p.worker && !p.farm?.busy && !p.farm?.account);
    assert.equal(p.farm?.last?.start, open);
    assert.equal(p.farm?.last?.count, 1);
    if (before)
      assert(
        ["interrupted", "noRoute", "unsafe", "additional"].includes(
          p.farm?.ended ?? "",
        ),
      );
    if (guest) assert.equal(p.farm?.ended, "arrival");
    if (scenario === "second") assert.equal(p.farm?.ended, "additional");
    if (scenario === "obstacle") assert.equal(p.farm?.ended, "corridor");
    const db = new DatabaseSync(join(dir, "agent.sqlite"), { readOnly: true });
    try {
      for (const q of [
        "charges",
        "actions",
        "events where kind='farm.retreatClear'",
      ])
        assert.equal(db.prepare("select count(*) n from " + q).get()?.n, 0);
      assert.equal(
        db
          .prepare("select count(*) n from events where kind='farm.retreat'")
          .get()?.n,
        before ? 0 : 1,
      );
    } finally {
      db.close();
    }
    console.log(
      "Retreat exit passed",
      scenario,
      JSON.stringify({
        steps: r.steps,
        reason: r.reason,
        server: p.farm?.ended,
      }),
    );
  } finally {
    guest?.bot.quit();
  }
}
