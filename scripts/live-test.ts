// Disposable, loopback-only Java server. Supply the operator's existing EULA file.
import { parkRemainder } from "./remainder-fixture.ts";
import { fixtureEnv } from "./fixture-env.ts";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, copyFile, writeFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import { tmpdir } from "node:os";
import { createServer } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { once } from "node:events";
import mineflayer from "mineflayer";
import { config } from "../packages/engine/config.ts";
import { MineflayerAdapter } from "../packages/engine/embodiment/mineflayer.ts";
import { Scheduler } from "../packages/engine/runtime/scheduler.ts";
import { Store } from "../packages/engine/memory/store.ts";
import { baseBlocks } from "../packages/engine/cognition/planner.ts";

const jar = resolve(process.env.MC_TEST_JAR ?? "data/live-fixture/server.jar"),
  eula = resolve(process.env.MC_TEST_EULA ?? "data/live-fixture/eula.txt");
const username = process.env.MC_TEST_USERNAME ?? "MCAgentT";
if (
  !/^[A-Za-z0-9_]{3,16}$/.test(username) ||
  username.toLowerCase() === "testowner"
)
  throw Error("Choose a valid, distinct test username");
if (!/^eula=true\s*$/m.test(await readFile(eula, "utf8")))
  throw Error("Supply an existing accepted EULA file with MC_TEST_EULA");
const dir = await mkdtemp(join(tmpdir(), "mc-agent-e2e-"));
await copyFile(eula, join(dir, "eula.txt"));
const probe = createServer();
probe.listen(0, "127.0.0.1");
await once(probe, "listening");
const address = probe.address();
if (!address || typeof address === "string") throw Error("No test port");
const port = address.port;
await new Promise<void>((res) => probe.close(() => res()));
await writeFile(
  join(dir, "server.properties"),
  [
    "server-ip=127.0.0.1",
    "server-port=" + port,
    "online-mode=false",
    "enforce-secure-profile=false",
    "enable-rcon=false",
    "level-type=minecraft:flat",
    "generate-structures=false",
    "spawn-protection=0",
    "difficulty=peaceful",
    "view-distance=4",
    "simulation-distance=3",
    "max-players=3",
    "max-tick-time=90000",
  ].join("\n"),
);
const server = spawn("java", ["-Xms256M", "-Xmx1024M", "-jar", jar, "nogui"], {
  cwd: dir,
  env: fixtureEnv(),
  windowsHide: true,
  stdio: "pipe",
});
let output = "",
  exited = false;
server.on("exit", () => {
  exited = true;
});
server.stdout.on("data", (b) => {
  output = (output + b.toString()).slice(-32000);
});
server.stderr.on("data", (b) => {
  output = (output + b.toString()).slice(-32000);
});
async function until(fn: () => boolean, label: string, ms = 60000) {
  const end = Date.now() + ms;
  while (!fn()) {
    if (exited || Date.now() > end)
      throw Error(label + "\n" + output.slice(-2200));
    await delay(100);
  }
}
const command = (s: string) => server.stdin.write(s + "\n");
const cfg = config({
  ADAPTER: "minecraft",
  MC_HOST: "127.0.0.1",
  MC_PORT: String(port),
  MC_USERNAME: username,
  MC_VERSION: process.env.MC_TEST_VERSION ?? "26.1.2",
  MC_PLAYERS: "TestOwner",
  WORK_ZONE: JSON.stringify({
    dimension: "overworld",
    min: { x: -22, y: 69, z: -22 },
    max: { x: 22, y: 75, z: 22 },
  }),
});
const db = new Store(join(dir, "agent.sqlite"));
const driver = new MineflayerAdapter(cfg),
  engine = new Scheduler(cfg, driver, db);
let player: mineflayer.Bot | undefined;
const placementOnly = process.argv.includes("--placement");
const buildBase = placementOnly || process.argv.includes("--base");
try {
  console.log("Isolated Java server", dir, port);
  await until(() => output.includes("Done ("), "Server startup", 120000);
  command("forceload add -32 -32 31 31");
  await delay(1500);
  command("fill -22 68 -22 22 68 22 minecraft:dirt");
  await until(
    () => output.includes("2025 block"),
    "Loaded test platform",
    10000,
  );
  command("setworldspawn 0 69 0");
  command("fill 3 69 2 6 70 2 minecraft:oak_log");
  engine.start();
  await until(() => driver.snapshot().online, "Agent spawn");
  if (driver.snapshot().username !== username)
    throw Error("Unexpected session identity");
  player = mineflayer.createBot({
    host: "127.0.0.1",
    port,
    username: "TestOwner",
    version: cfg.MC_VERSION,
    auth: "offline",
    hideErrors: true,
  });
  let playerReady = false;
  const replies: string[] = [];
  player.on("messagestr", (line) => {
    if (line.startsWith("<" + username + "> ")) replies.push(line);
  });
  player.once("spawn", () => {
    playerReady = true;
  });
  await until(() => playerReady, "Player spawn", 30000);
  command("tp " + username + " 0.5 69 0.5");
  command("tp TestOwner -3.5 69 0.5");
  await until(
    () => driver.snapshot().at.y === 69 && !!driver.find("oak_log", cfg.zone),
    "Fixture observed",
  );
  await delay(500);
  const checkRemainder = process.argv.includes("--remainder")
    ? parkRemainder(driver)
    : undefined;
  command("scoreboard objectives add inventory_count dummy");
  for (const [text, item, n] of [
    ["帮我收集 8 个橡木原木。", "oak_log", 8],
    ["帮我制作一把木镐。", "wooden_pickaxe", 1],
  ] as const) {
    if (placementOnly) break;
    player.chat(text);
    await delay(350);
    if ([...engine.goals.values()].some((g) => g.text === text))
      throw Error("Ordinary game chat created a task");
    const g = await engine.submit(text);
    await until(
      () => ["succeeded", "failed", "paused"].includes(g.state),
      "Goal timeout " + text,
      180000,
    );
    if (
      engine.goals.get(g.id)?.state !== "succeeded" ||
      (driver.snapshot().inventory[item] ?? 0) < n
    )
      throw Error(
        "Goal " + JSON.stringify(g) + " " + JSON.stringify(db.history(g.id, 6)),
      );
    const marker = "verified_" + item;
    command(
      `execute store result score ${username} inventory_count run clear ${username} minecraft:` +
        item +
        " 0",
    );
    command(
      `execute if score ${username} inventory_count matches ` +
        n +
        ".. run say " +
        marker,
    );
    await until(
      () => output.includes("[Server] " + marker),
      "Server inventory check " + item,
      5000,
    );
    console.log(text, g.state, driver.snapshot().inventory);
  }
  if (checkRemainder) {
    checkRemainder();
    command(
      `execute store result score ${username} inventory_count run clear ${username} minecraft:oak_log 0`,
    );
    command(
      `execute if score ${username} inventory_count matches 5 run say verified_remainder`,
    );
    await until(
      () => output.includes("[Server] verified_remainder"),
      "Server remainder",
      5000,
    );
    const row = db.db
      .prepare(
        "SELECT count(*) n FROM events WHERE kind='skill.ok' AND json_extract(detail,'$.id')='craftItem' AND json_extract(detail,'$.args.item')='oak_planks'",
      )
      .get();
    if (row?.n !== 3 || db.ledger.pending().length)
      throw Error("Unverified craft count or pending action");
    console.log(
      "Verified held remainder, 6 returned, 5 left, 3 plank batches and no reconnect",
    );
  }
  if (process.argv.includes("--corner")) {
    // Reproduce a post-pickup position flush against the end of a log wall.
    // Only the fixture establishes the start. All exits use survival movement.
    command("fill -9 69 -6 -2 72 -6 minecraft:oak_log");
    command("fill -6 69 -6 -3 69 -6 minecraft:air");
    command("fill -5 70 -6 -3 70 -6 minecraft:air");
    command("setblock 8 69 2 minecraft:crafting_table");
    const table = { x: 8, y: 69, z: 2 };
    const log = { x: -2, y: 69, z: -6 };
    for (const route of ["direct", "checked", "under"]) {
      const start = "corner_start_" + route;
      command("tp " + username + " -2.3 69 -4.95919039568397 -60.105644 0");
      command(
        "execute if entity @a[name=" +
          username +
          ",x=-2.3,y=69,z=-4.95919,distance=..0.01] run say " +
          start,
      );
      await until(
        () =>
          output.includes("[Server] " + start) &&
          driver.snapshot().at.x === -3 &&
          driver.snapshot().at.z === -5 &&
          driver.blockAt(table) === "crafting_table" &&
          driver.blockAt(log) === "oak_log",
        "Corner start",
        5000,
      );
      await delay(500);
      const signal = AbortSignal.timeout(15000);
      if (route !== "direct") {
        const step = { x: -3, y: 69, z: route === "checked" ? -4 : -6 };
        await driver.act(
          { id: "moveTo", args: { at: step, exact: true, adjacentOnly: true } },
          signal,
        );
        const { x, y, z } = driver.snapshot().at;
        if (x !== step.x || y !== step.y || z !== step.z)
          throw Error("Missed exact step");
      }
      await driver.act({ id: "moveTo", args: { at: table } }, signal);
      const end = "corner_end_" + route;
      command(
        "execute if entity @a[name=" +
          username +
          ",x=8.5,y=69,z=2.5,distance=..1.6] if block -2 69 -6 minecraft:oak_log if block 8 69 2 minecraft:crafting_table run say " +
          end,
      );
      await until(
        () => output.includes("[Server] " + end),
        "Corner release " + route,
        5000,
      );
      console.log("Server verified corner exit", route);
    }
  }
  if (buildBase) {
    if (placementOnly) {
      for (const [item, count] of [
        ["chest", 1],
        ["oak_planks", 40],
        ["cobblestone", 15],
        ["oak_door", 1],
      ])
        command("give " + username + " minecraft:" + item + " " + count);
      await until(
        () => driver.snapshot().inventory.oak_door === 1,
        "Construction fixture inventory",
      );
    }
    command("fill -9 69 -6 -2 72 -6 minecraft:oak_log");
    command("fill -9 69 -8 -2 71 -8 minecraft:stone");
    await until(() => !!driver.find("stone", cfg.zone), "Stone fixture");
    const text = "帮我建立一个生存基地。";
    const g = await engine.submit(text);
    await until(
      () => ["succeeded", "failed", "paused"].includes(g.state),
      "Base timeout",
      700000,
    );
    if (
      g.state !== "succeeded" ||
      !db.memories(cfg.world).some((m) => m.label === "基地")
    )
      throw Error(
        "Base " + JSON.stringify(g) + " " + JSON.stringify(db.history(g.id, 5)),
      );
    if (!g.anchor) throw Error("Base did not save its anchor");
    const cells = baseBlocks(g.anchor);
    const door = cells.find((c) => c.item === "oak_door")!;
    cells.push({ item: "oak_door", at: { ...door.at, y: door.at.y + 1 } });
    command("scoreboard players set verified inventory_count 0");
    for (const { item, at } of cells)
      command(
        "execute if block " +
          at.x +
          " " +
          at.y +
          " " +
          at.z +
          " minecraft:" +
          item +
          " run scoreboard players add verified inventory_count 1",
      );
    command(
      "execute if score verified inventory_count matches " +
        cells.length +
        " run say verified_base",
    );
    await until(
      () => output.includes("[Server] verified_base"),
      "Server blueprint verification",
      6000,
    );
    console.log(
      "Survival base verified",
      g.anchor,
      g.steps,
      cells.length + " server-verified blocks",
    );
  }
  let lost = false;
  driver.events.once("disconnect", () => {
    lost = true;
  });
  command("kick " + username + " reconnect-test");
  await until(() => lost && driver.snapshot().online, "Agent reconnect", 30000);
  if (replies.length) throw Error("A console result leaked to public chat");
  console.log("Reconnected to the same test world");
} finally {
  player?.end("Test complete");
  await engine.close();
  db.close();
  if (!exited) {
    command("stop");
    await until(() => exited, "Server shutdown", 25000).catch(() =>
      server.kill(),
    );
  }
}
const reopened = new Store(join(dir, "agent.sqlite"));
try {
  const expected = placementOnly ? 1 : buildBase ? 3 : 2;
  if (
    reopened.goals().filter((g) => g.state === "succeeded").length !== expected
  )
    throw Error("Persisted goal count mismatch");
  if (
    buildBase &&
    !reopened.memories(cfg.world).some((m) => m.label === "基地")
  )
    throw Error("Base landmark missing on reopen");
  console.log("Reopened SQLite and verified", expected, "completed goals");
} finally {
  reopened.close();
}
