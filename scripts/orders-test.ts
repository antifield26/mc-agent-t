import { fixtureEnv } from "./fixture-env.ts";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { randomBytes, randomUUID } from "node:crypto";
import { FixturePorts } from "./fixture-ports.ts";
import {
  copyFile,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { resolve, join } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { DatabaseSync } from "node:sqlite";
import mineflayer from "mineflayer";
import { createServer as httpServer } from "node:http";
import { Vec3 } from "vec3";
import type { Goal } from "../packages/engine/contracts.ts";
import {
  runWheatTest,
  wheatTable,
  wheatLimits,
  testMixedGarden,
} from "./wheat-test.ts";
import { runFarmTest } from "./farm-test.ts";
import { runGardenTest } from "./garden-test.ts";
import { runSupplyTest } from "./supply-test.ts";
import { runCamp, pilotVersion, verifyCabinPlan } from "./camp-test.ts";
import { runExploration } from "./exploration-test.ts";
import { runGuide } from "./guide-test.ts";
import { prepareTerrain, runGuideTerrain } from "./guide-terrain-test.ts";
import { runSpatial } from "./spatial-test.ts";
import { runSurvival, rationPolicy } from "./survival-test.ts";
import { runPatrol, fixturePatrol } from "./patrol-test.ts";
import { runShelter, verifyActualRoom } from "./shelter-test.ts";
import {
  runCooperation,
  cooperationPolicy,
  runCooperationUpgrade,
} from "./cooperation-test.ts";

const dir = await mkdtemp(resolve("data/fabric/fixture-"));
const camp = process.argv.includes("--camp");
const wheat = process.argv.includes("--wheat");
const farm = wheat && process.argv.includes("--farm");
const mixed = process.argv.includes("--garden-upgrade");
const garden = mixed || wheat || process.argv.includes("--garden");
const handoff = garden || process.argv.includes("--handoff");
const foraging = process.argv.includes("--foraging");
const compare = foraging && process.argv.includes("--with-rations");
const shelter = process.argv.includes("--shelter");
const interruptCommit = shelter && process.argv.includes("--interrupt-commit");
const dialogueRecovery = process.argv.includes("--dialogue-recovery");
const dialogue = dialogueRecovery || process.argv.includes("--dialogue");
const survival = process.argv.includes("--survival");
const refill = survival && process.argv.includes("--refill");
const survivalPilot =
  refill || (survival && process.argv.includes("--with-pilot"));
const guideTerrain = survivalPilot || process.argv.includes("--guide-terrain");
const spatial = process.argv.includes("--spatial");
const guidance = spatial || guideTerrain || process.argv.includes("--guide");
const cooperation =
  survival || guidance || process.argv.includes("--cooperation");
const pilotWorld = process.argv.includes("--pilot-world"),
  workChoice = process.argv.includes("--work-choice");
if (pilotWorld) {
  const source = process.env.MC_TRIAL_WORLD;
  if (!source)
    throw Error("MC_TRIAL_WORLD must name an extracted world directory");
  await cp(resolve(source), join(dir, "world"), { recursive: true });
}
const patrol = process.argv.includes("--patrol");
const dutyReconnect = process.argv.includes("--duty-reconnect");
const duty = dutyReconnect || process.argv.includes("--duty");
const stationEdge = process.argv.includes("--station-edge");
const dynamic = process.argv.includes("--session");
const routeMemory = process.argv.includes("--route-memory");
const upgradeV7 = process.argv.includes("--upgrade-v070");
const upgradeV8 = process.argv.includes("--upgrade-v080");
const cooperativeUpgrade = (
  [
    { version: "0.19.0", revision: 12 },
    { version: "0.18.0", revision: 12 },
    { version: "0.17.0", revision: 12 },
    { version: "0.16.0", revision: 12 },
    { version: "0.15.0", revision: 12 },
    { version: "0.14.0", revision: 12 },
    { version: "0.13.0", revision: 12 },
    { version: "0.12.0", revision: 12 },
    { version: "0.11.1", revision: 11 },
    { version: "0.11.0", revision: 11 },
    { version: "0.10.1", revision: 10 },
    { version: "0.9.1", revision: 9 },
  ] as const
).find(({ version }) =>
  process.argv.includes("--upgrade-v" + version.replaceAll(".", "")),
);
const upgradeV6 = process.argv.includes("--upgrade-v060");
const upgradeV5 = process.argv.includes("--upgrade-v050");
const upgradePatrol = upgradeV5 || upgradeV6 || upgradeV7 || upgradeV8;
const realModel =
  (cooperation ||
    handoff ||
    camp ||
    dialogue ||
    shelter ||
    patrol ||
    duty ||
    workChoice ||
    pilotWorld) &&
  process.argv.includes("--real-model");
if (stationEdge) assert(duty && !dutyReconnect && !realModel);
const modelKey = process.env.DEEPSEEK_API_KEY || process.env.API_KEY;
const modelId = process.env.DEEPSEEK_MODEL || process.env.MODEL;
const modelOutage = join(dir, "shelter-model-outage");
const stopAfterBlock = join(dir, "shelter-stop-after-block");
if (realModel && (!modelKey || !modelId))
  throw Error(
    "--real-model requires DEEPSEEK_API_KEY and DEEPSEEK_MODEL in the process environment",
  );
if (shelter || patrol) await writeFile(stopAfterBlock, "armed\n");
const upgradeShelter = process.argv.includes("--upgrade-v040");
const upgradeRestock =
  upgradeShelter || process.argv.includes("--upgrade-v030");
const upgrade =
  mixed ||
  !!cooperativeUpgrade ||
  upgradePatrol ||
  upgradeRestock ||
  process.argv.includes("--upgrade");
const currentRoot = resolve(".");
const legacyVersion = mixed
  ? "0.17.0"
  : (cooperativeUpgrade?.version ??
    (upgradeV8
      ? "0.8.0"
      : upgradeV7
        ? "0.7.0"
        : upgradeV6
          ? "0.6.0"
          : upgradeV5
            ? "0.5.0"
            : upgradeShelter
              ? "0.4.0"
              : upgradeRestock
                ? "0.3.0"
                : "0.2.0"));
const currentVersion = JSON.parse(await readFile("package.json", "utf8"))
  .version as string;
const legacyJar = resolve(
  process.env["MC_V" + legacyVersion.replaceAll(".", "") + "_FABRIC_JAR"] ??
    `artifacts/mc-agent-orders-${legacyVersion}.jar`,
);
const legacyRoot = join(dir, "legacy-agent");
let agentRoot = currentRoot;
let fixture = dir;
if (upgrade) {
  await mkdir(legacyRoot);
  const archive = join(dir, "previous.tar");
  execFileSync("git", [
    "archive",
    "--format=tar",
    "--output=" + archive,
    upgradeShelter ? "17d7e85" : "v" + legacyVersion,
    "package.json",
    "apps/agent",
    "apps/server",
    "packages/engine",
  ]);
  execFileSync("tar", ["-xf", archive, "-C", legacyRoot]);
  agentRoot = legacyRoot;
}
const eula = resolve(process.env.MC_TEST_EULA ?? "data/live-fixture/eula.txt");
assert.match(await readFile(eula, "utf8"), /^eula=true\s*$/m);
await copyFile(eula, join(dir, "eula.txt"));
await mkdir(join(dir, "config", "EasyAuth"), { recursive: true });
await writeFile(
  join(dir, "config", "EasyAuth", "main.conf"),
  "premium-auto-login=false\nsession-timeout=0\n",
);
const ports = new FixturePorts(resolve("data/fabric/ports"));
process.once("exit", () => ports.close());
const port = await ports.reserve();
const agentPort = await ports.reserve();
const bridgePort = await ports.reserve();
const token = randomBytes(32).toString("hex");
const adminToken = randomBytes(32).toString("hex");
const rationAnchor = randomUUID();
const chest = {
  world: "fixture",
  dimension: "overworld",
  at: pilotWorld ? { x: 3, y: 65, z: 45 } : { x: 0, y: 69, z: compare ? 6 : 2 },
};
await writeFile(
  join(dir, "config", "mc-agent-orders.json"),
  JSON.stringify({
    token,
    agentPort,
    bridgePort,
    agent: "lofii",
    ...chest,
    ...(survival ? { rations: rationPolicy, rationAnchor } : {}),
    ...(compare ? { rations: rationPolicy } : {}),
    ...(garden ? { pilotVersion: "garden-test", campGarden: true } : {}),
    ...(wheat ? { wheatTable, gardenLimits: wheatLimits } : {}),
    ...(camp ? { pilotVersion } : {}),
    ...(handoff ? { campHandoff: true } : {}),
    ...(pilotWorld ? { pilotVersion: "replica-v080" } : {}),
    ...(guidance ? { pilotVersion: "guided-public-walk" } : {}),
  }),
);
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
    "spawn-protection=" + (guidance ? 16 : 0),
    "difficulty=peaceful",
    "view-distance=4",
    "simulation-distance=3",
    "max-players=4",
  ].join("\n"),
);
let output = "";
function startFabric(location: string, jar?: string) {
  const process = spawn(
    "python",
    [
      "scripts/fabric.py",
      "run",
      "--dir",
      location,
      ...(jar ? ["--mod-jar", jar] : []),
    ],
    { windowsHide: true, cwd: currentRoot, env: fixtureEnv() },
  );
  for (const stream of [process.stdout, process.stderr])
    stream.on("data", (data) => {
      output = (output + data.toString()).slice(-18000);
    });
  return process;
}
let server = startFabric(dir, upgrade ? legacyJar : undefined);
let end = once(server, "exit");
const command = (line: string) => server.stdin.write(line + "\n");
async function until(predicate: () => boolean, label: string, ms = 30000) {
  const deadline = Date.now() + ms;
  while (!predicate()) {
    if (server.exitCode !== null || Date.now() >= deadline)
      throw Error(label + "\n" + output.slice(-4500));
    await delay(100);
  }
}
const clients = new Set<mineflayer.Bot>();
const credentials = new Map<string, string>();
let cut:
  | "/deliver"
  | "/restock/deliver"
  | "/aid/give"
  | "/rations/claim"
  | "/garden/work"
  | "/garden/shift"
  | "/handoff/receive"
  | undefined;
let originalClaim: unknown;
let lost = false;
let delayDelivery: Promise<void> | undefined;
let delayReceipt: Promise<void> | undefined;
let forwarded: string | undefined;
let holdPrivateReplies = false;
let intercepted = false;
let stonePickaxeStockReads = 0;
let child: ReturnType<typeof spawn> | undefined;
let afterStep: (() => Promise<void>) | undefined;
let stationEdgeObserved = false;
let replanInjected = false;
const proxy = httpServer(async (req, res) => {
  try {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    if (holdPrivateReplies && req.url === "/notify") {
      res
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify({ status: "offline" }));
      return;
    }
    if (req.url === "/restock/deliver" && delayDelivery) {
      intercepted = true;
      await delayDelivery;
    }
    if (req.url === "/restock/receipt" && delayReceipt) await delayReceipt;
    if (afterStep && req.url === "/light") {
      const state = await admin("state");
      const entries = state.goals.find((g: Goal) => g.maintenance)?.maintenance
        ?.plan?.entries;
      if (
        afterStep &&
        entries?.some(
          (e: { step: string; state: string }) =>
            e.step === (stationEdge ? "harvest_coal" : "craft_torch") &&
            e.state === "verified",
        )
      ) {
        const advance = afterStep;
        afterStep = undefined;
        await advance();
      }
    }
    if (duty && realModel && req.url === "/light" && !replanInjected) {
      const db = new DatabaseSync(join(dir, "agent.sqlite"), {
        readOnly: true,
      });
      const first = db
        .prepare("SELECT detail FROM events WHERE kind='duty.plan' LIMIT 1")
        .get();
      db.close();
      if (first) {
        replanInjected = true;
        command("give lofii torch 1");
        for (
          let n = 0;
          n < 50 && !(await admin("state")).world.inventory.torch;
          n++
        )
          await delay(60);
        assert.equal((await admin("state")).world.inventory.torch, 1);
      }
    }
    const response = await fetch("http://127.0.0.1:" + bridgePort + req.url, {
      method: "POST",
      headers: {
        authorization: String(req.headers.authorization),
        "content-type": "application/json",
      },
      body: Buffer.concat(chunks),
    });
    const result = await response.text();
    if (
      dialogue &&
      req.url === "/capacity" &&
      JSON.parse(Buffer.concat(chunks).toString()).item === "stone_pickaxe" &&
      JSON.parse(result).status === "observed"
    )
      stonePickaxeStockReads++;
    if (req.url === "/restock/deliver") forwarded = JSON.parse(result).status;
    if (
      cut &&
      req.url === cut &&
      JSON.parse(result).status ===
        (cut === "/rations/claim"
          ? "claimed"
          : cut === "/garden/work" || cut === "/garden/shift"
            ? "verified"
            : cut === "/handoff/receive"
              ? "received"
              : "delivered")
    ) {
      if (cut === "/rations/claim")
        originalClaim = JSON.parse(Buffer.concat(chunks).toString());
      cut = undefined;
      lost = true;
      child?.kill();
      res.destroy();
      return;
    }
    res
      .writeHead(response.status, { "content-type": "application/json" })
      .end(result);
  } catch {
    res.destroy();
  }
});
proxy.listen(0, "127.0.0.1");
await once(proxy, "listening");
const proxyAddress = proxy.address();
assert(proxyAddress && typeof proxyAddress === "object");
const proxyPort = proxyAddress.port;
const agentEnv: NodeJS.ProcessEnv = {
  ...fixtureEnv(),
  ADAPTER: "minecraft",
  SESSION_MODE:
    handoff ||
    foraging ||
    camp ||
    cooperation ||
    (cooperativeUpgrade?.revision ?? 0) >= 11 ||
    dialogue ||
    duty ||
    dynamic ||
    routeMemory ||
    workChoice ||
    pilotWorld
      ? "dynamic"
      : "always",
  EXPERIMENT_RESTOCK_LIGHT: String(routeMemory),
  SESSION_GRACE_MS: "6000",
  MC_HOST: "127.0.0.1",
  MC_PORT: String(port),
  MC_WORLD: chest.world,
  WORK_ZONE: JSON.stringify({
    dimension: "overworld",
    min: { x: -22, y: survival ? 60 : 68, z: -22 },
    max: { x: cooperation ? 70 : 22, y: 75, z: 22 },
  }),
  MC_USERNAME: "lofii",
  MC_VERSION: "26.1.2",
  MC_AUTH: "offline",
  AUTONOMY: "false",
  SELF_CARE: String(survival || handoff || foraging),
  CAMP_HANDOFF: String(handoff),
  CAMP_GARDEN: String(garden),
  RATION_POLICY: survival || compare ? JSON.stringify(rationPolicy) : "",
  PATROL_POLICY: foraging
    ? JSON.stringify({
        ...fixturePatrol,
        id: "food-site",
        routes: [],
        limits: { torch: 0, cobblestone: 0, berryBushes: compare ? 3 : 2 },
      })
    : cooperation || (cooperativeUpgrade?.revision ?? 0) >= 11
      ? JSON.stringify(cooperationPolicy)
      : dialogue
        ? JSON.stringify({
            ...fixturePatrol,
            limits: { torch: 0, cobblestone: 0, berryBushes: 0 },
            routes: [fixturePatrol.routes[1]],
            provision: {
              harvest: { oak_log: 0, coal: 0 },
              craftTorch: false,
              prepareTools: true,
              table: { x: 1, y: 69, z: -1 },
            },
          })
        : duty || dynamic
          ? JSON.stringify({
              ...fixturePatrol,
              id: "v060-fixture",
              limits: { torch: duty ? 1 : 0, cobblestone: 0, berryBushes: 0 },
              routes: [fixturePatrol.routes[1]],
              supplyZone: {
                dimension: "overworld",
                min: { x: 3, y: 69, z: -1 },
                max: { x: 6, y: 69, z: 1 },
              },
              provision: {
                harvest: { oak_log: 2, coal: 1 },
                craftTorch: true,
                prepareTools: true,
                table: { x: 1, y: 69, z: -1 },
              },
              assistance: { follow: true, gift: true, reserve: 4 },
            })
          : upgradePatrol || routeMemory
            ? JSON.stringify({
                ...fixturePatrol,
                limits: {
                  torch: upgradeV8 ? 0 : 1,
                  cobblestone: 0,
                  berryBushes: 0,
                },
                routes: [fixturePatrol.routes[1]],
              })
            : patrol
              ? JSON.stringify(fixturePatrol)
              : "",
  PATROL_REVIEW_MS: "3000",
  MC_TEST_PATROL_FAULT: patrol ? stopAfterBlock : undefined,
  ADMIN_TOKEN: adminToken,
  ORDER_CHEST: JSON.stringify(chest),
  ORDER_BRIDGE_TOKEN: token,
  ORDER_BRIDGE_PORT: String(proxyPort),
  HTTP_PORT: String(agentPort),
  HTTP_HOST: "127.0.0.1",
  DB_PATH: join(dir, "agent.sqlite"),
  DEEPSEEK_API_KEY:
    (camp ||
      handoff ||
      cooperation ||
      dialogue ||
      patrol ||
      duty ||
      workChoice ||
      pilotWorld) &&
    realModel
      ? modelKey
      : shelter
        ? realModel
          ? modelKey
          : "fixture-only"
        : "",
  DEEPSEEK_MODEL:
    (camp ||
      handoff ||
      cooperation ||
      dialogue ||
      patrol ||
      duty ||
      workChoice ||
      pilotWorld) &&
    realModel
      ? modelId
      : shelter
        ? realModel
          ? modelId
          : "shelter-fixture"
        : "",
  API_KEY: "",
  MODEL: "",
  MC_TEST_SHELTER_MODEL_OUTAGE: shelter && !realModel ? modelOutage : undefined,
  MC_TEST_SHELTER_STOP_AFTER_BLOCK: shelter ? stopAfterBlock : undefined,
  MC_TEST_INTERRUPT_COMMIT: String(interruptCommit),
  SHELTER_POLICY: shelter
    ? JSON.stringify({
        buildZone: {
          dimension: "overworld",
          min: { x: -18, y: 68, z: -18 },
          max: { x: 18, y: 75, z: -3 },
        },
        supplyZone: {
          dimension: "overworld",
          min: { x: -20, y: 68, z: 4 },
          max: { x: 20, y: 75, z: 20 },
        },
        clearingLimit: 4,
        clearingBlocks: ["short_grass", "dirt"],
      })
    : "",
};
async function admin(path: string, method = "GET", payload?: unknown) {
  const result = await fetch("http://127.0.0.1:" + agentPort + "/api/" + path, {
    method,
    headers: {
      authorization: "Bearer " + adminToken,
      ...(payload === undefined ? {} : { "content-type": "application/json" }),
    },
    body: payload === undefined ? undefined : JSON.stringify(payload),
  });
  assert.equal(
    result.status,
    path === "goals" && method === "POST" ? 201 : 200,
    await result.clone().text(),
  );
  return result.json();
}
let restockOffline = false;
async function startAgent() {
  const awaitingCut = !!cut && !lost;
  const preload = patrol
    ? ["--import", "./scripts/patrol-fault-fixture.ts"]
    : shelter
      ? ["--import", "./scripts/shelter-fault-fixture.ts"]
      : [];
  if (spatial && process.argv.includes("--miss-probe"))
    preload.push("--import", "./scripts/spatial-probe-fixture.ts");
  if (camp && process.argv.includes("--cursor-drift"))
    preload.push("--import", "./scripts/camp-cursor-fixture.ts");
  if (camp && process.argv.includes("--tool-drift"))
    preload.push("--import", "./scripts/camp-tool-fixture.ts");
  if (workChoice && !realModel) {
    agentEnv.DEEPSEEK_API_KEY = "fixture-only";
    agentEnv.DEEPSEEK_MODEL = "controlled";
    preload.push("--import", "./scripts/work-choice-fixture.ts");
  }
  if (shelter && !realModel)
    preload.push("--import", "./scripts/shelter-model-fixture.ts");
  if (cooperativeUpgrade) {
    agentEnv.DEEPSEEK_API_KEY = "fixture-only";
    agentEnv.DEEPSEEK_MODEL = "dialogue-fixture";
    preload.push(
      "--import",
      pathToFileURL(join(currentRoot, "scripts/dialogue-model-fixture.ts"))
        .href,
    );
  }
  if (
    !realModel &&
    agentRoot === currentRoot &&
    (shelter ||
      dynamic ||
      dialogueRecovery ||
      process.argv.length === 2 ||
      (process.argv.includes("--restock") && !restockOffline))
  ) {
    if (!agentEnv.DEEPSEEK_API_KEY) {
      agentEnv.DEEPSEEK_API_KEY = "fixture-only";
      agentEnv.DEEPSEEK_MODEL = "dialogue-fixture";
    }
    preload.push("--import", "./scripts/dialogue-model-fixture.ts");
  }
  child = spawn(process.execPath, [...preload, "apps/agent/main.ts"], {
    windowsHide: true,
    cwd: agentRoot,
    env: {
      ...agentEnv,
      DB_PATH: join(fixture, "agent.sqlite"),
      MC_LOGIN_PASSWORD: credentials.get("lofii")!,
    },
  });
  child.stderr?.on("data", (d) => {
    output += d.toString();
  });
  child.stdout?.resume();
  for (let n = 0; n < 200; n++) {
    const health = await admin("health").catch(() => undefined);
    // A restored order can deposit before the first health poll returns.
    // The fault proxy only sets lost on an actual server commit. The caller
    // still verifies the exit, original receipt and resulting inventory.
    if (awaitingCut && lost) return;
    if (
      health?.online ||
      (agentEnv.SESSION_MODE === "dynamic" &&
        health?.session?.state === "empty")
    )
      return;
    if (child.exitCode !== null || child.signalCode !== null)
      throw Error("Agent stopped: " + output.slice(-1200));
    await delay(200);
  }
  throw Error("Agent connection timed out: " + output.slice(-1200));
}
async function waitState(
  test: (state: Awaited<ReturnType<typeof admin>>) => boolean,
  label: string,
  timeout = 28000,
) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const s = await admin("state");
    if (test(s)) return s;
    await delay(200);
  }
  throw Error(label);
}
async function waitGoal(id: string, state: string, allowConditionWait = false) {
  for (let n = 0; n < 650; n++) {
    const result = await admin("goals/" + id);
    if (result.goal.state === state) return result.goal as Goal;
    if (
      ["failed", "cancelled"].includes(result.goal.state) ||
      (result.goal.state === "paused" &&
        !(allowConditionWait && result.goal.reason.startsWith("待采集")))
    )
      throw Error(JSON.stringify(result));
    await delay(200);
  }
  throw Error("Timed out " + id);
}
async function joinGame(username: string) {
  const bot = mineflayer.createBot({
    host: "127.0.0.1",
    port,
    username,
    auth: "offline",
    version: "26.1.2",
    hideErrors: true,
  });
  clients.add(bot);
  const messages: string[] = [];
  bot.on("messagestr", (line) => {
    messages.push(line);
  });
  bot.on("message", (message) => {
    const keys =
      JSON.stringify(message.json).match(/text\.easyauth\.\w+/g) ?? [];
    messages.push(...keys);
  });
  let spawned = false;
  bot.once("spawn", () => {
    spawned = true;
  });
  bot.once("kicked", (why) =>
    console.error("Test client disconnected", username, why),
  );
  await until(
    () => spawned || messages.some((s) => /register|login|登录|注册/i.test(s)),
    "Session " + username,
    45000,
  );
  return { bot, messages };
}
async function authenticate(session: Awaited<ReturnType<typeof joinGame>>) {
  const { bot, messages } = session;
  const pass = credentials.get(bot.username) ?? randomBytes(18).toString("hex");
  const offset = messages.length;
  // EasyAuth can restore a valid recent session without emitting a login prompt.
  bot.chat("/lofii");
  await until(
    () =>
      messages.slice(offset).some((s) => s.includes("已认证账户")) ||
      messages.some((s) =>
        /text\.easyauth\.(registerRequired|loginRequired)|Use \/(?:register|login)/i.test(
          s,
        ),
      ),
    "EasyAuth challenge " + bot.username,
  );
  if (!messages.slice(offset).some((s) => s.includes("已认证账户"))) {
    const register = messages.some((s) =>
      /registerRequired|Use \/register/i.test(s),
    );
    bot.chat(register ? "/register " + pass + " " + pass : "/login " + pass);
    credentials.set(bot.username, pass);
    await until(
      () =>
        messages.some((s) => /success|alreadyAuthenticated|成功/i.test(s)) ||
        messages.slice(offset).some((s) => s.includes("已认证账户")),
      "authenticate " + bot.username,
      20000,
    );
  }
}
fixtureTest: try {
  console.log("Isolated Fabric fixture", dir);
  await until(() => output.includes("Done ("), "Fabric startup", 150000);
  const a = await joinGame("TestOwner");
  let b = await joinGame("TestOther");
  const worker = await joinGame("lofii");
  a.bot.chat("/lofii");
  if (handoff) a.bot.chat("/lofii 递交 面包 1");
  await delay(400);
  assert(!a.messages.some((s) => s.includes("确认递交")));
  assert(!a.messages.some((s) => s.includes("已认证账户")));
  for (const session of [a, b, worker]) await authenticate(session);
  console.log("Three test accounts authenticated");
  a.bot.chat("/lofii");
  await until(
    () => a.messages.some((s) => s.includes("已认证账户")),
    "private reply",
  );
  const identity = a.messages.find((s) => s.includes("已认证账户"))!;
  assert(!b.messages.some((s) => s.includes("已认证账户")));
  let again = a;
  if (!cooperation) {
    let left = false;
    a.bot.once("end", () => {
      left = true;
    });
    a.bot.chat("/logout");
    await delay(400);
    if (!left) a.bot.quit();
    await until(() => left, "Owner disconnected");
    again = await joinGame("TestOwner");
    await authenticate(again);
    again.bot.chat("/lofii");
    await until(
      () => again.messages.includes(identity),
      "authenticated identity after reconnect",
    );
    assert(!b.messages.includes(identity));
    console.log(
      "M1 passed: EasyAuth, private response, stable account after relog",
    );
  }
  if (!camp && (handoff || foraging)) {
    const run = wheat ? runWheatTest : garden ? runGardenTest : runSupplyTest;
    await run({
      env: agentEnv,
      care: process.argv.includes("--garden-care"),
      solo: farm
        ? async (ctx) => {
            await stopFixture();
            await runFarmTest(ctx, {
              boot: async (serverOnly) => {
                output = "";
                server = startFabric(dir);
                end = once(server, "exit");
                await until(
                  () => output.includes("Done ("),
                  "farm server",
                  150000,
                );
                if (!serverOnly) await startAgent();
              },
              stop: stopFixture,
              enter: (name = "TestOwner") => joinGame(name),
              authenticate,
              control: (op) => admin("farm/" + op, "POST", {}),
            });
          }
        : undefined,
      upgradeCrops: mixed
        ? async () => {
            await stopFixture();
            await testMixedGarden(
              dir,
              waitState,
              command,
              sendDelivery,
              async (previous) => {
                fixture = join(dir, previous ? "rollback" : "upgrade");
                await copyFixtureState(dir, fixture);
                agentRoot = previous ? legacyRoot : currentRoot;
                agentEnv.CAMP_WHEAT = String(!previous);
                const file = join(fixture, "config", "mc-agent-orders.json");
                if (!previous)
                  await writeFile(
                    file,
                    JSON.stringify({
                      ...JSON.parse(await readFile(file, "utf8")),
                      wheatTable,
                    }),
                  );
                output = "";
                server = startFabric(fixture, previous ? legacyJar : undefined);
                end = once(server, "exit");
                await until(
                  () => output.includes("Done ("),
                  "start mixed garden copy",
                  150000,
                );
                const owner = await joinGame("TestOwner");
                await authenticate(owner);
                command("tp TestOwner 1.5 69 3.5");
                if (!previous) {
                  const observed = (x: number, z: number) =>
                    owner.bot.blockAt(new Vec3(x, 69, z))?.name;
                  await until(
                    () =>
                      !!observed(-3, -4) &&
                      !!observed(7, -7) &&
                      !!observed(-7, 7),
                    "load garden chunks",
                  );
                  for (const line of [
                    "random reset minecraft:blocks/short_grass 14 false false",
                    "setblock -3 69 -4 minecraft:crafting_table",
                    "fill -7 69 7 0 69 7 minecraft:short_grass",
                    "fill 7 69 -7 7 72 -7 minecraft:oak_log",
                    "setblock 7 73 -7 minecraft:oak_leaves[distance=1,persistent=false]",
                  ])
                    command(line);
                  await until(
                    () =>
                      observed(-3, -4) === "crafting_table" &&
                      observed(7, -7) === "oak_log" &&
                      observed(-7, 7) === "short_grass",
                    "load garden materials",
                  );
                }
                await startAgent();
                assert.equal(
                  (await admin("health")).version,
                  previous ? legacyVersion : currentVersion,
                );
                return stopFixture;
              },
            );
          }
        : undefined,
      expanded: process.argv.includes("--limits"),
      restartGame: async () => {
        await stopFixture();
        output = "";
        server = startFabric(fixture);
        end = once(server, "exit");
        await until(
          () => output.includes("Done ("),
          "restart saved garden",
          150000,
        );
        const owner = await joinGame("TestOwner");
        await authenticate(owner);
        await startAgent();
        return owner;
      },
      admin,
      dir,
      owner: again,
      observer: b,
      worker,
      command,
      until,
      wait: waitState,
      start: startAgent,
      foraging,
      compare,
      realModel,
      rejoin: async () => {
        const returned = await joinGame("TestOwner");
        await authenticate(returned);
        return returned;
      },
      restart: async () => {
        const ended = once(child!, "exit");
        child!.kill();
        await ended;
        await delay(700);
        await startAgent();
      },
      disconnectAfterCommit: () => {
        cut = farm
          ? "/garden/shift"
          : garden
            ? "/garden/work"
            : "/handoff/receive";
        const ended = once(child!, "exit");
        return async () => {
          await until(() => lost, "acknowledgment cut after verified receipt");
          await ended;
          await delay(1000);
          await startAgent();
        };
      },
      send: sendDelivery,
    });
    break fixtureTest;
  }
  if (camp) {
    assert(realModel, "camp requires --real-model");
    await runCamp({
      dir,
      occupied: process.argv.includes("--occupied"),
      gather: process.argv.includes("--gather"),
      drift: process.argv.includes("--tool-drift"),
      cursor: process.argv.includes("--cursor-drift"),
      lighting: process.argv.includes("--lighting"),
      handoff,
      resume: async (id) => {
        await admin("goals/" + id + "/resume", "POST", {});
      },
      owner: again,
      observer: b,
      worker,
      command,
      until,
      env: agentEnv,
      admin,
      wait: waitState,
      center: async () => (await sendDelivery("presence", {})).spawn.at,
      start: startAgent,
      restart: async () => {
        const ended = once(child!, "exit");
        child!.kill();
        await ended;
        await delay(650);
        await startAgent();
      },
    });
    break fixtureTest;
  }
  if (pilotWorld) {
    const presence = await sendDelivery("presence", {});
    assert.equal(presence.spawn.dimension, "overworld");
    const center = presence.spawn.at;
    delete agentEnv.WORK_ZONE;
    agentEnv.SPAWN_PILOT = JSON.stringify({
      version: "replica-v080",
      world: "fixture",
      center,
      protected: [],
    });
    // Optionally replay a randomized spawn on a disposable copy. The
    // fixture must already have clear standing room and solid ground there.
    if (process.env.MC_TRIAL_OFFSET) {
      const offset = JSON.parse(process.env.MC_TRIAL_OFFSET) as number[];
      assert(
        Array.isArray(offset) &&
          offset.length === 3 &&
          offset.every((n) => Number.isSafeInteger(n) && Math.abs(n) <= 16),
      );
      const start = new Vec3(
        center.x + offset[0],
        center.y + offset[1],
        center.z + offset[2],
      );
      const block = (dy: number) => worker.bot.blockAt(start.offset(0, dy, 0));
      await until(() => !!block(0), "load replica starting point");
      assert.equal(block(-1)?.boundingBox, "block");
      assert.equal(block(0)?.name, "air");
      assert.equal(block(1)?.name, "air");
      command(`tp lofii ${start.x + 0.5} ${start.y} ${start.z + 0.5}`);
      await until(
        () => worker.bot.entity.position.floored().equals(start),
        "replay original starting point",
      );
    }
    // Normalize only the disposable replica, regardless of saved player data.
    command("clear lofii");
    command("give lofii oak_log 16");
    command("give lofii torch 1");
    command("give lofii oak_door 1");
    await delay(700);
    worker.bot.quit();
    await delay(300);
    await startAgent();
    const result = await waitState(
      (s) =>
        s.goals.some(
          (g: Goal) =>
            g.shelter && ["paused", "succeeded", "failed"].includes(g.state),
        ),
      "自主施工与验房",
      360000,
    );
    const g = result.goals.find((g: Goal) => g.shelter);
    console.log(
      "Replica result",
      JSON.stringify({
        center,
        id: g.id,
        state: g.state,
        reason: g.reason,
        site: g.shelter.plan?.site,
        placed: g.shelter.built.length,
        usage: result.pilot.resources,
      }),
    );
    assert.equal(g.state, "succeeded", g.reason);
    assert.equal(g.actor, "autonomy");
    assert.equal(g.shelter.built.length, 57);
    assert.equal(result.pilot.resources.logs.total, 0);
    assert.equal(result.pilot.resources.coal.total, 0);
    assert.equal(result.world.inventory.oak_log, 2);
    assert.equal(result.world.inventory.oak_planks, 1);
    const db = new DatabaseSync(join(dir, "agent.sqlite"), { readOnly: true });
    try {
      verifyCabinPlan(
        db,
        g.id,
        { requiredPlanks: 55, plankBatches: 14, logs: 0, coal: 0 },
        realModel,
      );
    } finally {
      db.close();
    }
    const inspection = await joinGame("Inspector");
    await authenticate(inspection);
    command(
      "tp Inspector " +
        [
          g.shelter.plan.site.anchor.x + 6,
          g.shelter.plan.site.anchor.y,
          g.shelter.plan.site.anchor.z + 6,
        ].join(" "),
    );
    await verifyActualRoom(
      inspection.bot,
      g.shelter.plan.site.anchor,
      command,
      until,
    );
    assert.equal(result.pilot.resources.placement.total, 57);
    assert.equal(result.pilot.resources.torches.total, 1);
    // Use the completed roof as a known support for a player change after site selection.
    const anchor = g.shelter.plan.site.anchor;
    const roof = new Vec3(anchor.x + 2, anchor.y + 2, anchor.z + 1);
    const fence = roof.offset(0, 1, 0);
    command("tp lofii " + [roof.x + 2.5, roof.y + 1, roof.z + 0.5].join(" "));
    command(
      "tp Inspector " + [roof.x + 0.5, roof.y + 1, roof.z + 2.5].join(" "),
    );
    command("give Inspector oak_fence 1");
    await until(
      () =>
        inspection.bot.inventory.items().some((i) => i.name === "oak_fence") &&
        inspection.bot.entity.position.distanceTo(fence) < 4,
      "independent player is ready to place a fence",
    );
    const probe = {
      version: "replica-v080",
      at: { x: fence.x, y: fence.y, z: fence.z },
      action: "place",
      item: "oak_planks",
    };
    assert.equal(
      (await sendDelivery("pilot/permit", probe)).status,
      "permitted",
    );
    await inspection.bot.equip(
      inspection.bot.inventory.items().find((i) => i.name === "oak_fence")!,
      "hand",
    );
    await inspection.bot.placeBlock(
      inspection.bot.blockAt(roof)!,
      new Vec3(0, 1, 0),
    );
    await until(
      () => inspection.bot.blockAt(fence)?.name === "oak_fence",
      "new player fence",
    );
    assert.equal(
      (await sendDelivery("pilot/permit", probe)).status,
      "protected",
    );
    assert.equal((await admin("pilot")).resources.placement.total, 57);
    console.log(
      "New player fence invalidated the selected site's permit with no Agent charge",
    );
    console.log(
      "Verified autonomous replica shelter, independent entry/exit and midnight light >= 10",
    );
    break fixtureTest;
  }
  if (!cooperation || survival) command("op TestOwner");
  command("forceload add -32 -32 31 31");
  await delay(1000);
  command("fill -22 68 -22 22 68 22 minecraft:dirt");
  // A non-OP can walk through spawn protection, but the designated chest
  // for the survival pilot must lie beyond its vanilla interaction limit.
  const spawnZ = survivalPilot ? -20 : 0;
  command(`setworldspawn 0 69 ${spawnZ}`);
  command("setblock 0 69 2 minecraft:chest");
  command("item replace block 0 69 2 container.0 with minecraft:oak_log 2");
  command("fill 3 69 2 7 69 2 minecraft:oak_log");
  command("tp TestOther 0.5 69 1.5");
  command("tp TestOwner -3.5 69 0.5");
  if (cooperation || cooperativeUpgrade) command("tp lofii 0.5 69 0.5");
  if (survival) {
    command("item replace block 0 69 2 container.0 with minecraft:oak_log 1");
    command("give lofii oak_log 1");
    command('give lofii minecraft:bread[minecraft:custom_name="keepsake"] 1');
    await delay(500);
    // Match the production upgrade: bind the first withdrawal to a
    // delivery proof already held by this exact block entity.
    const anchor = await sendDelivery("deliver", {
      ...chest,
      id: rationAnchor,
      owner: again.bot.player.uuid,
      item: "oak_log",
      count: 1,
    });
    assert.equal(anchor.status, "delivered");
    command("tp TestOwner 2.5 69 4.5");
    command("tp TestOther 2.5 69 1.5");
    command("tp lofii 3.5 69 4.5");
    const start = prepareTerrain(command);
    await delay(700);
    command(`tp lofii ${start.x + 0.5} ${start.y} ${start.z + 0.5}`);
    command("item replace block 0 69 2 container.1 with minecraft:bread 8");
    command(
      'item replace block 0 69 2 container.2 with minecraft:bread[minecraft:custom_name="keepsake"] 2',
    );
    command("gamerule minecraft:spawn_mobs false");
    agentEnv.PATROL_POLICY = JSON.stringify({
      ...cooperationPolicy,
      routes: [],
      assistance: undefined,
    });
    if (!refill) cut = "/rations/claim";
    await delay(800);
    const quote = await sendDelivery("rations/status", {
      ...chest,
      policy: rationPolicy,
    });
    assert.equal(quote.count, 4);
    assert(!("space" in quote));
    assert.equal(
      (
        await sendDelivery("rations/claim", {
          ...chest,
          policy: rationPolicy,
          quote,
          id: randomUUID(),
          issuedAt: Date.now(),
        })
      ).status,
      "unavailable",
    );
    if (refill) {
      // Leave the delivery and the named bread intact. Neither can merge
      // with plain loaves, even when their stacks have room.
      const fillBreadSlots = (stack: string) => {
        for (let slot = 1; slot < 27; slot++)
          if (slot !== 2)
            command(
              `item replace block 0 69 2 container.${slot} with ${stack}`,
            );
      };
      fillBreadSlots("minecraft:cobblestone 64");
      await delay(500);
      const full = await sendDelivery("rations/status", {
        ...chest,
        policy: rationPolicy,
        includeSpace: true,
      });
      assert.equal(full.stock, 0);
      assert.equal(full.count, 0);
      assert.equal(full.space.chest, 0);
      assert(full.space.bag > 0 && full.space.bag <= 35 * 64);
      fillBreadSlots("air");
      await delay(500);
      const cleared = await sendDelivery("rations/status", {
        ...chest,
        policy: rationPolicy,
        includeSpace: true,
      });
      assert.equal(cleared.stock, 0);
      assert.equal(cleared.space.chest, 25 * 64);
      assert.equal(cleared.space.bag, full.space.bag);
      console.log(
        "Plain bread capacity verified",
        JSON.stringify({
          full: full.space.chest,
          cleared: cleared.space.chest,
          bag: cleared.space.bag,
        }),
      );
    }
  }
  if (duty) command("setblock 1 70 3 light[level=15]");
  if (routeMemory || upgradeV6 || upgradeV7 || upgradeV8)
    for (const [x, z] of [
      [-1, 3],
      [0, 4],
      [1, 2],
      [1, 4],
      [2, 3],
    ])
      command("setblock " + x + " 69 " + z + " stone");
  if (workChoice) {
    command("tp lofii 0.5 69 0.5");
    await delay(500);
  }
  if (dialogue) {
    command("tp lofii 0.5 69 0.5");
    if (dialogueRecovery) {
      agentEnv.MC_TEST_DIALOGUE_CRAFT_EXIT = join(dir, "interrupt-craft");
      await writeFile(agentEnv.MC_TEST_DIALOGUE_CRAFT_EXIT, "once");
    }
    command("setblock 1 69 -1 crafting_table");
    command("give lofii stone_pickaxe 1");
    command("give lofii stick 2");
    await delay(500);
  }
  worker.bot.quit();
  await delay(500);
  if (process.argv.includes("--exploration")) {
    await runExploration(
      { ...agentEnv, MC_LOGIN_PASSWORD: credentials.get("lofii") },
      join(dir, "routes.sqlite"),
      command,
    );
    break fixtureTest;
  }
  if (workChoice) {
    again.bot.quit();
    b.bot.quit();
    await delay(500);
  }
  if (guidance) {
    const presence = await sendDelivery("presence", {});
    const center = presence.spawn.at;
    assert.equal(presence.spawn.protectionRadius, 16);
    assert.deepEqual(center, { x: 0, y: 69, z: spawnZ });
    delete agentEnv.WORK_ZONE;
    agentEnv.SPAWN_PILOT = JSON.stringify({
      version: "guided-public-walk",
      world: "fixture",
      center,
      protected: [
        {
          dimension: "overworld",
          min: { x: -16, y: -64, z: spawnZ - 16 },
          max: { x: 16, y: 319, z: spawnZ + 16 },
        },
        { dimension: "overworld", min: chest.at, max: chest.at },
        {
          dimension: "overworld",
          min: { x: 0, y: 69, z: 1 },
          max: { x: 1, y: 69, z: 2 },
        },
        {
          dimension: "overworld",
          min: { x: 6, y: 69, z: 1 },
          max: { x: 6, y: 69, z: 1 },
        },
      ],
    });
    agentEnv.PATROL_POLICY = JSON.stringify({
      ...cooperationPolicy,
      ...(guideTerrain
        ? {
            zone: {
              dimension: "overworld",
              min: { x: -22, y: 60, z: -22 },
              max: { x: 22, y: 75, z: 22 },
            },
          }
        : {}),
      routes: [
        ...(spatial
          ? [
              {
                name: "岔路口",
                repairs: ["light"],
                points: [
                  { x: 0, y: 69, z: -3 },
                  { x: 0, y: 69, z: -4 },
                ],
              },
            ]
          : guideTerrain
            ? []
            : cooperationPolicy.routes),
        {
          name: "共用箱入口",
          repairs: ["light"],
          points:
            guideTerrain || spatial
              ? [
                  { x: 0, y: 69, z: 1 },
                  { x: 1, y: 69, z: 1 },
                ]
              : [
                  { x: 1, y: 69, z: 2 },
                  { x: 2, y: 69, z: 2 },
                ],
        },
      ],
    });
  }
  await startAgent();
  if (cooperation || cooperativeUpgrade) {
    const common = {
      owner: again,
      witness: b,
      command,
      admin,
      until,
      waitState,
      dir,
      countChest,
      sendDelivery,
      login: async (name: string) => {
        const visitor = await joinGame(name);
        await authenticate(visitor);
        return visitor;
      },
    };
    if (cooperation) {
      assert(realModel, "Cooperation acceptance requires real DeepSeek");
      if (survival)
        await runSurvival({
          ...common,
          refill,
          restartAfterClaim: async () => {
            await until(
              () =>
                lost &&
                !!child &&
                (child.exitCode !== null || child.signalCode !== null),
              "Fabric committed a withdrawal before the client lost its reply",
              105000,
            );
            await delay(1400);
            await startAgent();
            return originalClaim;
          },
          restartGame: async () => {
            await stopFixture();
            output = "";
            server = startFabric(fixture);
            end = once(server, "exit");
            await until(
              () => output.includes("Done ("),
              "restart a saved world",
              150000,
            );
          },
        });
      else if (spatial)
        await runSpatial({
          ...common,
          missedProbe: process.argv.includes("--miss-probe"),
          restart: async () => {
            const ended = once(child!, "exit");
            child!.kill();
            await ended;
            await delay(1300);
            await startAgent();
          },
        });
      else if (guideTerrain) await runGuideTerrain(common);
      else if (guidance) await runGuide(common);
      else await runCooperation(common);
    } else {
      assert(cooperativeUpgrade);
      await runCooperationUpgrade({
        ...common,
        legacyRevision: cooperativeUpgrade.revision,
        legacyVersion: cooperativeUpgrade.version,
        holdReplies: (value: boolean) => {
          holdPrivateReplies = value;
        },
        snapshot: async () => {
          await stopFixture();
          holdPrivateReplies = false;
        },
        bootCopy: async (previous: boolean) => {
          fixture = join(dir, previous ? "rollback" : "upgrade");
          await copyFixtureState(dir, fixture);
          agentRoot = previous ? legacyRoot : currentRoot;
          agentEnv.SESSION_MODE = "dynamic";
          output = "";
          server = startFabric(fixture, previous ? legacyJar : undefined);
          end = once(server, "exit");
          await until(
            () => output.includes("Done ("),
            "start paired copy",
            150000,
          );
          await startAgent();
          const firstBoot = new DatabaseSync(join(fixture, "agent.sqlite"), {
            readOnly: true,
          });
          try {
            assert.equal(
              firstBoot.prepare("PRAGMA user_version").get()?.user_version,
              previous ? cooperativeUpgrade.revision : 12,
            );
          } finally {
            firstBoot.close();
          }
          assert.equal(
            (await admin("health")).version,
            previous ? legacyVersion : currentVersion,
          );
          if (!previous) {
            const exited = once(child!, "exit");
            child!.kill();
            await exited;
            await startAgent();
          }
          return fixture;
        },
      });
    }
    break fixtureTest;
  }
  if (dialogue) {
    assert(
      realModel || dialogueRecovery,
      "Release acceptance requires real DeepSeek",
    );
    const say = (key: string) => {
      const words = dialogueRecovery
        ? (
            {
              ORDER: "双镐",
              REVISE: "改一把",
              HISTORY: "放哪儿",
              STOCK: "还剩多少",
            } as Record<string, string>
          )[key]
        : process.env["MC_DIALOGUE_" + key];
      assert(words, "Provide field wording in MC_DIALOGUE_" + key);
      again.bot.chat("/lofii " + words);
    };
    await waitState(
      (s) =>
        s.session.state === "ready" && s.world.inventory.stone_pickaxe === 1,
      "初始富余石镐",
    );
    say("ORDER");
    const state = await waitState(
      (s) =>
        s.goals.some((g: Goal) => g.dialogue?.fresh && g.order?.count === 2),
      "理解两把新制石镐",
      100000,
    );
    const original: Goal = state.goals.find((g: Goal) => g.dialogue?.fresh);
    say("REVISE");
    await until(
      () =>
        again.messages.some((m) =>
          m.includes("已修改原单 #" + original.order!.number),
        ),
      "改量私信",
      90000,
    );
    assert.equal((await admin("goals/" + original.id)).goal.order.count, 1);
    again.bot.quit();
    await waitState((s) => s.session.count === 1, "交付前下单人离线");
    command("give lofii cobblestone 3");
    if (dialogueRecovery) {
      await until(() => child?.exitCode === 86, "合成生效后 Agent 退出", 45000);
      cut = "/deliver";
      await startAgent();
      await until(
        () =>
          lost &&
          !!child &&
          (child.exitCode !== null || child.signalCode !== null),
        "交付生效后回执丢失",
        45000,
      );
      await startAgent();
    }
    await waitState(
      (s) =>
        s.goals.some(
          (g: Goal) =>
            g.id === original.id && g.order?.receipt?.deposited === 1,
        ),
      "原单交付",
      90000,
    );
    const window = await b.bot.openContainer(
      b.bot.blockAt(new Vec3(0, 69, 2))!,
    );
    const picks = window
      .containerItems()
      .filter((i) => i.name === "stone_pickaxe");
    assert.equal(
      picks.reduce((n, i) => n + i.count, 0),
      1,
    );
    await window.withdraw(picks[0].type, null, 1);
    window.close();
    await delay(1400);
    again = await joinGame("TestOwner");
    await authenticate(again);
    await until(
      () =>
        again.messages.some(
          (m) =>
            m.includes("新制并交付") &&
            m.includes("#" + original.order!.number),
        ),
      "本人重连收到原单摘要",
      30000,
    );
    const offset = again.messages.length;
    say("HISTORY");
    await until(
      () =>
        again.messages
          .slice(offset)
          .some(
            (m) =>
              /0\s*[,，]\s*69\s*[,，]\s*2/u.test(m) &&
              m.includes("石镐") &&
              /[×x]\s*1\b|[一1]\s*(?:把|柄|个)/u.test(m),
          ),
      "从原单回忆箱址",
      90000,
    );
    const readsBeforeQuestion = stonePickaxeStockReads;
    say("STOCK");
    await until(
      () => again.messages.slice(offset).some((m) => m.includes("石镐 × 0")),
      "实测移走后的当前库存",
      90000,
    );
    assert(
      stonePickaxeStockReads > readsBeforeQuestion,
      "current-stock answer requires a new Fabric chest observation",
    );
    const db = new DatabaseSync(join(dir, "agent.sqlite"), { readOnly: true });
    try {
      const decisions = db
        .prepare(
          "SELECT detail FROM events WHERE kind='dialogue.understood' ORDER BY id",
        )
        .all()
        .map((r) => JSON.parse(String(r.detail)));
      assert.equal(decisions.length, 4);
      assert(decisions.every((r) => r.model === decisions[0].model));
      assert.equal(
        db.prepare("SELECT count(*) AS n FROM dialogue_orders").get()?.n,
        1,
      );
      assert.equal(
        db
          .prepare(
            "SELECT json_extract(plan,'$.closed') AS closed FROM dialogue_orders",
          )
          .get()?.closed,
        1,
        "the revised delivery must close the whole order without an outstanding surplus task",
      );
      if (dialogueRecovery)
        assert.deepEqual(
          decisions.map((r) => r.kind),
          ["create", "revise", "history", "stock"],
        );
      const crafts = db
        .prepare(
          "SELECT count(*) AS n FROM actions WHERE goal=? AND state='verified' AND json_extract(evidence,'$.action.id')='craftItem' AND json_extract(evidence,'$.action.args.item')='stone_pickaxe'",
        )
        .get(original.id);
      assert.equal(crafts?.n, 1);
      assert(!b.messages.some((m) => m.includes("新制并交付")));
      assert.equal(
        again.messages
          .slice(0, offset)
          .filter(
            (m) =>
              m.includes("新制并交付") &&
              m.includes("#" + original.order!.number),
          ).length,
        1,
      );
      console.log(
        JSON.stringify({
          model: decisions[0].model,
          decisions: decisions.map((r) => r.kind),
          order: original.id,
          verifiedCrafts: crafts.n,
          chestBeforeWithdrawal: 1,
          chestAfterWithdrawal: 0,
          summary: again.messages.find((m) => m.includes("新制并交付")),
        }),
      );
    } finally {
      db.close();
    }
    if (dialogueRecovery) {
      command("clear lofii minecraft:stone_pickaxe");
      command("give lofii minecraft:stone_pickaxe[minecraft:damage=7] 1");
      command("say used_pickaxe_ready");
      await until(
        () => b.messages.some((m) => m.includes("used_pickaxe_ready")),
        "服端已准备使用过的富余石镐",
      );
      again.bot.chat("/lofii 箱里备把镐");
      const stocked = await waitState(
        (s) =>
          s.goals.some(
            (g: Goal) => g.order?.stockTarget === 1 && g.state === "succeeded",
          ),
        "用现有富余石镐完成备货",
      );
      const goal: Goal = stocked.goals.find(
        (g: Goal) => g.order?.stockTarget === 1,
      );
      assert.equal(goal.order?.receipt?.deposited, 1);
      const proof = new DatabaseSync(join(dir, "agent.sqlite"), {
        readOnly: true,
      });
      try {
        assert.equal(
          proof
            .prepare(
              "SELECT count(*) AS n FROM actions WHERE goal=? AND json_extract(evidence,'$.action.id')='craftItem'",
            )
            .get(goal.id)?.n,
          0,
        );
      } finally {
        proof.close();
      }
      const box = await b.bot.openContainer(b.bot.blockAt(new Vec3(0, 69, 2))!);
      const deliveredTools = box
        .containerItems()
        .filter((i) => i.name === "stone_pickaxe");
      assert.equal(deliveredTools.length, 1);
      assert.equal(deliveredTools[0].count, 1);
      assert.equal(deliveredTools[0].durabilityUsed, 7, "备货保留石镐原有耐久");
      box.close();
      const beforeQuery = again.messages.length;
      say("STOCK");
      await until(
        () =>
          again.messages.slice(beforeQuery).some((m) => m.includes("石镐 × 1")),
        "实测箱内已有的可用石镐",
      );
      console.log(
        "Stock request fulfilled with the existing used pickaxe, one deposited, seven damage retained, zero crafts; stock read confirmed one",
        goal.id,
      );
    }
    break fixtureTest;
  }
  if (workChoice) {
    const first = await admin("goals", "POST", {
      text: "背包",
      intent: { kind: "single", skill: "getInventory", args: {} },
    });
    const other = await admin("goals", "POST", { text: "采集 1 根橡木原木" });
    const human = await joinGame("TestOther");
    await authenticate(human);
    await waitGoal(first.id, "succeeded");
    await waitGoal(other.id, "succeeded");
    const choice = (await admin("state")).decision;
    const traces = [
      ...(await admin("goals/" + first.id)).events,
      ...(await admin("goals/" + other.id)).events,
    ]
      .filter((e) => e.kind === "skill.ok")
      .sort((a, b) => a.id - b.id);
    console.log(
      "Cross-duty evidence",
      JSON.stringify({
        choice,
        firstAction: traces[0],
        model: (await admin("state")).model.name,
      }),
    );
    assert.equal(choice.source, "model");
    assert.equal(choice.proposed, choice.selected);
    assert.equal(choice.selected, traces[0].goal);
    if (!realModel) assert.notEqual(choice.selected, choice.local);
    break fixtureTest;
  }
  if (routeMemory) {
    command("tp lofii 0.5 69 0.5");
    command("give lofii torch 1");
    command("give lofii oak_log 1");
    await admin("restock", "POST", { threshold: 2, target: 3, limit: 1 });
    const baseline = await waitState(
      (s) =>
        s.patrol.routeIssues[0]?.cells.length === 2 &&
        s.restock.rule?.phase === "active" &&
        s.world.inventory.torch === 1 &&
        s.world.inventory.oak_log === 1,
      "dark route and active restock rule",
    );
    const issueId = baseline.patrol.routeIssues[0].id;
    assert.equal(baseline.goals.length, 0);
    again.bot.quit();
    b.bot.quit();
    await waitState(
      (s) => !s.world.online && s.session.state === "empty",
      "empty session",
    );
    await stopFixture();
    const database = new DatabaseSync(join(dir, "agent.sqlite"));
    database.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    database.close();
    for (const stock of [1, 0]) {
      fixture = join(dir, "stock-" + stock);
      await copyFixtureState(dir, fixture);
      output = "";
      server = startFabric(fixture);
      end = once(server, "exit");
      await until(() => output.includes("Done ("), "restored Fabric", 150000);
      command(
        "item replace block 0 69 2 container.0 with " +
          (stock ? "oak_log 1" : "air"),
      );
      command("setblock -1 69 3 air");
      command("setblock 1 69 4 light[level=9]");
      await startAgent();
      const sleeping = await admin("state");
      assert.equal(sleeping.patrol.routeIssues[0].id, issueId);
      assert.equal(sleeping.patrol.routeIssues[0].cells.length, 2);
      assert(!sleeping.world.online);
      const viewer = await joinGame("TestOther");
      await authenticate(viewer);
      const result = await waitState(
        (s) =>
          s.restock.rule?.used === 1 &&
          s.patrol.used.light === 1 &&
          !s.patrol.routeIssues.length &&
          s.goals.some((g: Goal) => g.maintenance?.stage === "verified"),
        "two verified actions: stock " + stock,
        90000,
      );
      const lightGoal = result.goals.find((g: Goal) => g.maintenance);
      const batch = result.goals.find((g: Goal) => g.restock);
      assert(lightGoal && batch?.restock.receipt?.deposited === 1);
      assert.equal(lightGoal.maintenance.routeIssueId, issueId);
      const db = new DatabaseSync(join(fixture, "agent.sqlite"), {
        readOnly: true,
      });
      try {
        const measuredCells = db
          .prepare(
            "SELECT detail FROM events WHERE kind='patrol.cellResolved' ORDER BY id",
          )
          .all()
          .map((row) => JSON.parse(String(row.detail)));
        assert.deepEqual(
          measuredCells.map((c) => [c.issueId, c.at.x]),
          [
            [issueId, 1],
            [issueId, 0],
          ],
        );
        assert.equal(measuredCells[0].light, 8);
        const actions = db
          .prepare(
            "SELECT goal FROM events WHERE goal IN (?,?) AND kind='goal.succeeded' ORDER BY id",
          )
          .all(lightGoal.id, batch.id);
        assert.deepEqual(
          actions.map((a) => a.goal),
          stock ? [lightGoal.id, batch.id] : [batch.id, lightGoal.id],
        );
      } finally {
        db.close();
      }
      command("tp TestOther 0.5 69 1.5");
      await delay(500);
      const box = await viewer.bot.openContainer(
        viewer.bot.blockAt(new Vec3(0, 69, 2))!,
      );
      const actual = box
        .containerItems()
        .filter((i) => i.name === "oak_log")
        .reduce((n, i) => n + i.count, 0);
      box.close();
      assert.equal(actual, stock + 1);
      assert.equal(viewer.bot.blockAt(new Vec3(-1, 69, 3))?.name, "torch");
      const measured = await sendDelivery("light", {
        world: "fixture",
        dimension: "overworld",
        at: { x: 0, y: 69, z: 3 },
      });
      assert(measured.light >= 8);
      assert.equal(result.world.inventory.torch ?? 0, 0);
      assert.equal(result.world.inventory.oak_log ?? 0, 0);
      console.log(
        "Offline route/stock",
        JSON.stringify({
          issueId,
          stock,
          first: stock ? "light" : "restock",
          actual,
          light: measured.light,
          receipt: batch.id,
        }),
      );
      await stopFixture();
    }
    break fixtureTest;
  }
  if (dynamic) {
    await waitState(
      (s) => s.session.state === "ready",
      "ready authenticated session for road report",
    );
    const route = fixturePatrol.routes[1].name;
    b.bot.chat("/lofii 路况 " + route + " 受阻");
    await until(
      () => b.messages.some((m) => m.includes("已收悉")),
      "authenticated private road report",
    );
    assert(!again.messages.some((m) => m.includes("已收悉")));
    assert.equal(
      (await admin("patrol")).playerReports[route].condition,
      "受阻",
    );
    command("tp lofii 0.5 69 0.5");
    command("difficulty normal");
    command("give lofii bread 4");
    command("effect give TestOther minecraft:hunger 20 255 true");
    await waitState((s) => s.world.inventory.bread === 4, "4 existing food");
    await delay(2000);
    assert(
      !(await admin("state")).invitations.some(
        (o: { kind: string }) => o.kind === "gift",
      ),
    );
    command("give lofii bread 1");
    const offer = await waitState(
      (s) => s.invitations.some((o: { kind: string }) => o.kind === "gift"),
      "gift offer after observed hunger",
    );
    const gift = offer.invitations.find(
      (o: { kind: string }) => o.kind === "gift",
    );
    again.bot.chat("/lofii 接受 " + gift.id);
    await delay(400);
    assert.equal(
      b.bot.inventory.items().filter((i) => i.name === "bread").length,
      0,
    );
    cut = "/aid/give";
    b.bot.chat("/lofii 接受 " + gift.id);
    await until(
      () =>
        lost &&
        !!child &&
        (child.exitCode !== null || child.signalCode !== null),
      "gift committed before lost ACK",
    );
    await startAgent();
    await waitState(
      (s) =>
        s.goals.some(
          (g: Goal) => g.id === gift.id && g.assistance?.received === 1,
        ),
      "gift receipt",
    );
    b.bot.chat("/lofii 接受 " + gift.id);
    await delay(300);
    assert.equal(
      b.bot.inventory
        .items()
        .filter((i) => i.name === "bread")
        .reduce((n, i) => n + i.count, 0),
      1,
    );
    assert.equal((await admin("state")).world.inventory.bread, 4);
    await delay(1200);
    assert(
      !(await admin("state")).invitations.some(
        (o: { kind: string }) => o.kind === "gift",
      ),
    );
    // A separate accepted offer cannot debit the worker if the recipient has no room.
    command("tp TestOwner -1.5 69 1.5");
    command("give TestOwner dirt 2304");
    command("effect give TestOwner minecraft:hunger 25 255 true");
    command("give lofii bread 1");
    const full = (
      await waitState(
        (s) =>
          s.invitations.some(
            (o: { kind: string; player: string }) =>
              o.kind === "gift" && o.player === "TestOwner",
          ),
        "full recipient invitation",
      )
    ).invitations.find(
      (o: { kind: string; player: string }) =>
        o.kind === "gift" && o.player === "TestOwner",
    );
    await until(
      () => again.messages.some((m) => m.includes(full.id)),
      "recipient saw private invitation",
    );
    again.bot.chat("/lofii 接受 " + full.id);
    await waitState(
      (s) =>
        s.goals.some((g: Goal) => g.id === full.id && g.state === "cancelled"),
      "full recipient declined",
    );
    assert.equal((await admin("state")).world.inventory.bread, 5);
    assert.equal(
      again.bot.inventory.items().filter((i) => i.name === "bread").length,
      0,
    );
    command("clear lofii bread 1");
    command("tp TestOther 11.5 69 1.5");
    const follow = (
      await waitState(
        (s) => s.invitations.some((o: { kind: string }) => o.kind === "follow"),
        "leave camp offer",
      )
    ).invitations.find((o: { kind: string }) => o.kind === "follow");
    await until(
      () => b.messages.some((m) => m.includes(follow.id)),
      "player saw follow invitation",
    );
    b.bot.chat("/lofii 拒绝 " + follow.id);
    await delay(400);
    assert(!(await admin("goals")).some((g: Goal) => g.id === follow.id));
    command("tp TestOwner 0.5 69 1.5");
    await delay(1400);
    command("tp TestOwner 11.5 69 1.5");
    const escorted = (
      await waitState(
        (s) =>
          s.invitations.some(
            (o: { kind: string; player: string }) =>
              o.kind === "follow" && o.player === "TestOwner",
          ),
        "second player follow offer",
      )
    ).invitations.find(
      (o: { kind: string; player: string }) =>
        o.kind === "follow" && o.player === "TestOwner",
    );
    await until(
      () => again.messages.some((m) => m.includes(escorted.id)),
      "second player saw follow invitation",
    );
    again.bot.chat("/lofii 接受 " + escorted.id.toUpperCase());
    await waitState(
      (s) =>
        s.goals.some(
          (g: Goal) =>
            g.id === escorted.id && g.state === "running" && !!g.receiptAction,
        ),
      "accepted follow",
    );
    again.bot.chat("/lofii 还剩多少");
    await until(
      () => again.messages.some((m) => m.includes("营地共用箱当前实有")),
      "unrelated natural question answered during follow",
    );
    assert.equal(
      (await sendDelivery("aid/active", escorted)).status,
      "accepted",
    );
    const stopFollow = "到这里就行，先别跟着我了";
    again.bot.chat("/lofii " + stopFollow);
    again.bot.chat("/lofii 接受 " + escorted.id);
    await until(
      () => again.messages.some((m) => m.includes("先前的回复未执行")),
      "new numbered affirmation supersedes a previous pending withdrawal",
    );
    assert.equal(
      (await sendDelivery("aid/active", escorted)).status,
      "accepted",
    );
    again.bot.chat("/lofii " + stopFollow);
    again.bot.chat("/lofii 还剩多少");
    await waitState(
      (s) =>
        s.goals.some(
          (g: Goal) =>
            g.id === escorted.id &&
            g.state === "cancelled" &&
            g.reason === "玩家本人已结束本次协助",
        ) && s.world.online,
      "explicit natural stop survives a later unrelated question",
    );
    assert.equal(
      (await sendDelivery("aid/active", escorted)).status,
      "unavailable",
    );
    console.log(
      "Verified a started follow survives stock questions, a numbered reaffirmation wins over an older reply, and an explicit natural stop still ends it",
    );
    // Park before logout. Teleporting after the next login can interrupt the
    // queued order between breaking its first block and collecting the drop.
    command("tp lofii 0.5 69 0.5");
    await waitState(
      (s) => s.world.at.x === 0 && s.world.at.y === 69 && s.world.at.z === 0,
      "worker parked before empty-server order",
    );
    again.bot.quit();
    b.bot.quit();
    await waitState((s) => s.session.state === "grace", "last player left");
    const returned = await joinGame("TestOther");
    await authenticate(returned);
    const reclaimed = await waitState(
      (s) => s.session.state === "ready",
      "return during grace",
    );
    assert.equal(reclaimed.world.username, "lofii");
    returned.bot.quit();
    await waitState(
      (s) => s.session.state === "grace",
      "waiting after second departure",
    );
    const queued = await admin("goals", "POST", {
      text: "采集 2 根橡木原木",
      requestId: crypto.randomUUID(),
    });
    await waitState(
      (s) => s.session.state === "empty" && !s.world.online,
      "grace expires",
    );
    assert.equal((await admin("goals/" + queued.id)).goal.state, "queued");
    // A first login picks a random spawn. Keep the guest clear of the
    // harvest before authentication can wake the worker and break a log.
    command("setworldspawn -11 69 -11");
    command("say guest_spawn_ready");
    await until(
      () => output.includes("[Server] guest_spawn_ready"),
      "guest spawn moved clear of harvest",
    );
    const guest = await joinGame("FreshGuest");
    await delay(800);
    assert.equal((await admin("health")).online, false);
    await authenticate(guest);
    assert(
      guest.bot.entity.position.x < 0 && guest.bot.entity.position.z < 0,
      "Guest must spawn clear of the queued harvest",
    );
    await waitState(
      (s) => s.session.state === "ready" && s.world.online,
      "authenticated wake",
    );
    assert.equal(
      (await waitGoal(queued.id, "succeeded")).order?.receipt?.deposited,
      2,
    );
    console.log(
      "Verified session idle, authenticated wake, queued order, separate gift consent, recipient and reserve",
    );
    break fixtureTest;
  }
  if (duty) {
    command("tp lofii 0.5 69 0.5");
    // Remove the initial temporary light only after the equipment and nodes are visible.
    command("setblock 1 69 -1 crafting_table");
    command("setblock 3 69 0 oak_log");
    command("setblock 4 69 0 oak_log");
    command("setblock 5 69 0 coal_ore");
    if (realModel) {
      command("give lofii wooden_pickaxe 1");
      command("give lofii stick 1");
    }
    await delay(1000);
    if (stationEdge) {
      // Freeze the observed pickup position at the far edge of the fourth
      // cell. The floored distance is 4, the actual distance exceeds 4.5.
      afterStep = async () => {
        const edge = new Vec3(5.85, 69, -0.8);
        command("tp lofii 5.85 69 -0.8");
        await until(
          () => {
            const pos = b.bot.players.lofii?.entity?.position;
            return !!pos && pos.distanceTo(edge) < 0.08;
          },
          "worker at far cell edge",
          2000,
        );
        await delay(150);
        assert.deepEqual((await admin("state")).world.at, {
          x: 5,
          y: 69,
          z: -1,
        });
        assert.equal(
          b.bot.blockAt(new Vec3(1, 69, -1))?.name,
          "crafting_table",
        );
        stationEdgeObserved = true;
      };
    }
    if (dutyReconnect) {
      afterStep = async () => {
        again.bot.quit();
        b.bot.quit();
        await waitState(
          (s) => s.session.state === "grace",
          "pause while the placement is still unissued",
        );
      };
    }
    command("setblock 1 70 3 air");
    if (dutyReconnect) {
      const empty = await waitState(
        (s) => s.session.state === "empty",
        "logout after crafting",
        120000,
      );
      const original = empty.goals.find((g: Goal) => g.maintenance);
      assert(original && original.state === "queued" && !empty.world.online);
      const at = original.maintenance.check;
      command("setblock 1 69 3 torch");
      const witness = await joinGame("TestOther");
      await authenticate(witness);
      const finished = await waitState(
        (s) =>
          s.session.state === "ready" &&
          s.goals.some(
            (g: Goal) =>
              g.id === original.id &&
              g.state === "cancelled" &&
              g.reason?.includes("亮度已达标"),
          ),
        "recheck original duty after reconnect",
      );
      const events = (await admin("goals/" + original.id)).events;
      assert.equal(
        events.filter(
          (e: { kind: string; detail: { step?: string } }) =>
            e.kind === "duty.dispatch" && e.detail.step === "place_torch",
        ).length,
        0,
      );
      assert.equal(finished.world.inventory.torch, 4);
      assert.equal(finished.patrol.used.light, 0);
      assert.deepEqual(finished.patrol.harvest, { oak_log: 2, coal: 1 });
      assert.equal(witness.bot.blockAt(new Vec3(1, 69, 3))?.name, "torch");
      const measured = await sendDelivery("light", {
        world: "fixture",
        dimension: "overworld",
        at,
      });
      assert(measured.light >= 8);
      console.log(
        "Verified logout after crafting, original duty",
        original.id,
        "four torches retained, zero placements, measured light",
        measured.light,
      );
      break fixtureTest;
    }
    let result;
    for (let n = 0; n < 400; n++) {
      result = await admin("state");
      if (
        result.goals.some(
          (g: Goal) =>
            g.maintenance &&
            ["succeeded", "paused", "failed"].includes(g.state),
        )
      )
        break;
      await delay(250);
    }
    const g = result.goals.find((g: Goal) => g.maintenance);
    const details = g && (await admin("goals/" + g.id));
    const plans = details?.events
      .filter((e: { kind: string }) => e.kind === "duty.plan")
      .reverse();
    console.log(
      "Duty evidence",
      JSON.stringify({
        id: g?.id,
        state: g?.state,
        reason: g?.reason,
        plans,
        actions: details?.events
          .filter((e: { kind: string }) => e.kind === "duty.dispatch")
          .reverse(),
        inventory: result.world.inventory,
        usage: result.model.usage,
        harvest: result.patrol.harvest,
      }),
    );
    assert.equal(g?.state, "succeeded");
    const target = g.maintenance.check;
    const measured = await sendDelivery("light", {
      world: "fixture",
      dimension: "overworld",
      at: target,
    });
    assert(measured.light >= 8);
    assert.equal(
      b.bot.blockAt(
        new Vec3(g.maintenance.at.x, g.maintenance.at.y, g.maintenance.at.z),
      )?.name,
      "torch",
    );
    if (realModel) {
      assert(
        replanInjected &&
          plans.length >= 2 &&
          plans[0].detail.source === "model" &&
          plans.at(-1).detail.source === "model",
      );
      assert(
        plans[0].detail.steps.length > 1 &&
          plans[0].detail.steps.includes("harvest_coal"),
      );
      assert.equal(result.patrol.harvest.coal, 0);
      assert.equal(result.world.inventory.stick, 1);
      assert.equal(g.maintenance.plan.entries.length, 0);
      assert.equal(b.bot.blockAt(new Vec3(5, 69, 0))?.name, "coal_ore");
    } else {
      assert.equal(result.patrol.harvest.oak_log, 2);
      assert.equal(result.patrol.harvest.coal, 1);
      assert.equal(result.world.inventory.torch, 3);
    }
    if (stationEdge) {
      assert(stationEdgeObserved);
      const trace: {
        kind: string;
        detail: { step?: string; id?: string; args?: { at?: unknown } };
      }[] = details.events.slice().reverse();
      const actions = trace.filter(
        (e) => e.kind === "duty.dispatch" && e.detail.step === "craft_torch",
      );
      assert.equal(actions.length, 1);
      const pickup = trace.findIndex(
        (e) => e.kind === "duty.dispatch" && e.detail.step === "harvest_coal",
      );
      assert(pickup >= 0);
      const approaches = trace
        .slice(pickup + 1, trace.indexOf(actions[0]))
        .filter((e) => e.kind === "skill.ok" && e.detail.id === "moveTo");
      assert.deepEqual(
        approaches.map((e) => e.detail.args?.at),
        [{ x: 1, y: 69, z: -1 }],
      );
      console.log("Verified station edge, one approach before crafting");
    }
    console.log("Verified duty in Fabric, measured light", measured.light);
    break fixtureTest;
  }
  if (process.argv.includes("--console-order") || upgradePatrol) {
    command("tp lofii 0.5 69 0.5");
    for (let i = 0; i < 50 && (await admin("state")).world.at.y !== 69; i++)
      await delay(100);
    assert.equal((await admin("state")).world.at.y, 69);
    if (upgradePatrol) {
      await delay(3500);
      const baseline = await admin("state");
      assert.equal(baseline.world.inventory.torch ?? 0, 0);
      assert(!baseline.goals.some((g: Goal) => g.maintenance));
      const illumination = await sendDelivery("light", {
        world: "fixture",
        dimension: "overworld",
        at: { x: 0, y: 69, z: 3 },
      });
      assert(illumination.light < 8);
      if (upgradeV6 || upgradeV7 || upgradeV8) {
        command("give lofii oak_log 2");
        await waitState(
          (s) => s.world.inventory.oak_log === 2,
          "legacy delivery stock ready",
        );
      }
      console.log(
        "Legacy baseline dark cell, no torch, maintenance goals",
        0,
        "light",
        illumination.light,
      );
    }
    const cliReply = execFileSync(
      process.execPath,
      ["apps/cli/main.ts", "goal", "采集 2 根橡木原木"],
      {
        encoding: "utf8",
        env: {
          ...fixtureEnv(),
          HTTP_PORT: String(agentPort),
          ADMIN_TOKEN: adminToken,
        },
      },
    );
    const submitted: Goal = JSON.parse(cliReply);
    assert(
      submitted.order &&
        submitted.request &&
        submitted.request.key.startsWith("console/"),
    );
    const goal = await waitGoal(submitted.id, "succeeded");
    assert.equal(goal.order?.receipt?.deposited, 2);
    const repeated = await admin("goals", "POST", {
      text: submitted.text,
      requestId: submitted.request.key.slice("console/".length),
    });
    assert.equal(repeated.id, submitted.id);
    assert.equal(await countChest("oak_log"), 4);
    assert.equal((await admin("goals")).filter((g: Goal) => g.order).length, 1);
    console.log(
      "Console CLI delivered two logs, one authenticated order, one receipt, four logs observed in chest",
    );
    if (upgradePatrol) {
      const restoreStarted = Date.now(),
        req = {
          id: goal.id,
          owner: goal.order!.owner,
          item: "oak_log",
          count: 2,
          ...chest,
        };
      await admin("stop", "POST");
      await stopFixture();
      const source = new DatabaseSync(join(dir, "agent.sqlite"));
      source.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      assert.equal(
        source.prepare("PRAGMA user_version").get()?.user_version,
        upgradeV8 ? 8 : upgradeV7 ? 7 : upgradeV6 ? 6 : 5,
      );
      const heldIds: string[] = [];
      const ledgerRows = (db: DatabaseSync) =>
        ["actions", "charges", "allowances", "pilot_versions"].map((table) =>
          db.prepare("SELECT * FROM " + table + " ORDER BY rowid").all(),
        );
      let expectedLedger: ReturnType<typeof ledgerRows> | undefined;
      if (upgradeV8) {
        const { ActionLedger } = (await import(
          pathToFileURL(
            join(legacyRoot, "packages/engine/memory/action-ledger.ts"),
          ).href
        )) as typeof import("../packages/engine/memory/action-ledger.ts");
        const ledger = new ActionLedger(source);
        ledger.activate("isolated-upgrade", { world: "fixture", version: 1 });
        ledger.topUp("deposits", 3);
        ledger.finish(
          ledger.begin(
            goal.id,
            "fixture.settled",
            { count: 1 },
            { deposits: 1 },
          ),
          1,
        );
        for (const state of ["running", "paused"] as const) {
          const copy: Goal = structuredClone(goal);
          copy.id = randomUUID();
          copy.state = state;
          copy.reason =
            state === "paused" ? "待核对 · 原入箱结果不明" : "准备采集";
          copy.order!.number = state === "running" ? 2 : 3;
          copy.order!.attempted = state === "paused";
          copy.order!.reserved = true;
          delete copy.order!.receipt;
          delete copy.request;
          delete copy.receiptAction;
          if (state === "paused")
            copy.receiptAction = ledger.begin(
              copy.id,
              "order.deposit",
              { id: copy.id, count: copy.order!.count },
              { deposits: copy.order!.count },
            );
          source
            .prepare("INSERT INTO goals VALUES(?,?)")
            .run(copy.id, JSON.stringify(copy));
          heldIds.push(copy.id);
        }
        source
          .prepare("UPDATE settings SET json='3' WHERE key='orders.lastNumber'")
          .run();
        expectedLedger = ledgerRows(source);
      }
      source.close();
      for (const previous of [false, true]) {
        fixture = join(dir, previous ? "rollback" : "upgrade");
        await copyFixtureState(dir, fixture);
        agentRoot = previous ? legacyRoot : currentRoot;
        agentEnv.SESSION_MODE = previous ? "always" : "dynamic";
        output = "";
        server = startFabric(fixture, previous ? legacyJar : undefined);
        end = once(server, "exit");
        await until(() => output.includes("Done ("), "copied server", 150000);
        await startAgent();
        if (upgradeV8 && !previous) {
          // Reopen the already migrated database with the same server world.
          const exited = once(child!, "exit");
          child!.kill();
          await exited;
          await startAgent();
        }
        const health = await admin("health");
        assert.equal(health.version, previous ? legacyVersion : currentVersion);
        assert(health.stopped);
        if (expectedLedger) {
          const db = new DatabaseSync(join(fixture, "agent.sqlite"), {
            readOnly: true,
          });
          try {
            assert.equal(
              db.prepare("PRAGMA user_version").get()?.user_version,
              previous ? 8 : 12,
            );
            assert.equal(
              db.prepare("PRAGMA quick_check").get()?.quick_check,
              "ok",
            );
            assert.deepEqual(ledgerRows(db), expectedLedger);
            if (!previous)
              assert.deepEqual(
                db
                  .prepare(
                    "SELECT json_extract(plan,'$.steps[0].goal') AS goal FROM dialogue_orders ORDER BY number",
                  )
                  .all()
                  .map((r) => r.goal),
                [goal.id, ...heldIds],
              );
          } finally {
            db.close();
          }
        }
        if (upgradeV6 && !previous) {
          const imported = (await admin("patrol")).routeIssues;
          assert.equal(imported.length, 1);
          assert.equal(imported[0].cells.length, 2);
          assert.equal(imported[0].failures, 0);
        }
        if (!previous) assert(!health.online);
        const restored = (await admin("goals/" + goal.id)).goal;
        assert.deepEqual(restored.order.receipt, goal.order!.receipt);
        for (const [i, id] of heldIds.entries()) {
          const held = (await admin("goals/" + id)).goal;
          assert.equal(held.order.reserved, true);
          assert.equal(held.order.attempted, i === 1);
          assert(!held.order.receipt);
        }
        assert.equal((await sendDelivery("receipt", req)).deposited, 2);
        const viewer = await joinGame("TestOther");
        viewer.bot.chat("/lofii");
        await delay(450);
        if (!viewer.messages.some((s) => s.includes("已认证账户")))
          await authenticate(viewer);
        command("tp TestOther 0.5 69 1.5");
        await delay(800);
        const box = await viewer.bot.openContainer(
          viewer.bot.blockAt(new Vec3(0, 69, 2))!,
        );
        assert.equal(
          box
            .containerItems()
            .filter((i) => i.name === "oak_log")
            .reduce((n, i) => n + i.count, 0),
          4,
        );
        box.close();
        if (!previous) {
          await admin("reset", "POST");
          command("item replace block 0 69 2 container.0 with dirt 1");
        }
        await stopFixture();
      }
      console.log(
        "Verified paired " + legacyVersion + " upgrade and rollback",
        goal.id,
        Date.now() - restoreStarted,
        "ms",
      );
    }
    break fixtureTest;
  }
  if (patrol) {
    await runPatrol({
      admin,
      command,
      realModel,
      observer: b.bot,
      until,
      countChest,
      waitFault: async () => {
        await until(
          () => child?.exitCode === 86,
          "maintenance process fault",
          90000,
        );
      },
      restart: startAgent,
    });
    break fixtureTest;
  }
  if (shelter) {
    await runShelter({
      interruptCommit,
      owner: again,
      observer: b,
      command,
      until,
      admin,
      realModel,
      setModelOffline: realModel
        ? undefined
        : async (offline) => {
            if (offline) await writeFile(modelOutage, "503\n");
            else await rm(modelOutage, { force: true });
          },
      reconnectObserver: async () => {
        const ended = new Promise<void>((done) =>
          b.bot.once("end", () => done()),
        );
        b.bot.quit();
        await ended;
        const session = await joinGame(b.bot.username);
        session.bot.chat("/lofii");
        await until(
          () =>
            session.messages.some(
              (line) =>
                line.includes("已认证账户") ||
                /register|login|登录|注册/i.test(line),
            ),
          "EasyAuth authenticated the independent verifier",
        );
        if (!session.messages.some((line) => line.includes("已认证账户")))
          await authenticate(session);
        return session;
      },
      waitCheckpointExit: async (id) => {
        await until(
          () =>
            Boolean(
              child && (child.exitCode !== null || child.signalCode !== null),
            ),
          "Agent fault at the first shelter placement transaction",
          100_000,
        );
        assert.equal(child?.exitCode, interruptCommit ? 85 : 86);
        const db = new DatabaseSync(join(dir, "agent.sqlite"), {
          readOnly: true,
        });
        try {
          const row = db.prepare("SELECT json FROM goals WHERE id=?").get(id);
          assert(row);
          const events = db
            .prepare(
              "SELECT id,kind,detail FROM events WHERE goal=? ORDER BY id DESC",
            )
            .all(id);
          return {
            goal: JSON.parse(String(row.json)) as Goal,
            events: events.map((event) => ({
              id: Number(event.id),
              kind: String(event.kind),
              detail: JSON.parse(String(event.detail)) as unknown,
            })),
          };
        } finally {
          db.close();
        }
      },
      restartAgent: startAgent,
    });
    break fixtureTest;
  }
  command("tp lofii 0.5 69 0.5");
  command("give lofii oak_log 3");
  await delay(500);
  b.bot.chat("/lofii 采集 2 块圆石");
  await until(
    () =>
      b.messages.some(
        (m) => m === "无法使用委托服务" || m.includes("已授权职责"),
      ),
    "ordinary player denied",
  );
  command("op TestOther");
  await delay(350);
  async function submit(text: string) {
    const before: Goal[] = await admin("goals");
    again.bot.chat("/lofii " + text);
    for (let n = 0; n < 50; n++) {
      const goals: Goal[] = await admin("goals");
      const g = goals.find((x) => !before.some((y) => y.id === x.id));
      if (g) {
        await until(
          () =>
            again.messages.some((s) =>
              s.includes("#" + g.order!.number + (upgrade ? " 待审批" : " ")),
            ),
          "private acknowledgement",
        );
        return g;
      }
      await delay(150);
    }
    throw Error("Chat order missing: " + again.messages.slice(-3));
  }
  async function box() {
    const block = b.bot.blockAt(new Vec3(0, 69, 2));
    assert(block && block.name === "chest");
    return b.bot.openContainer(block);
  }
  async function countChest(name: string) {
    const window = await box();
    try {
      return window
        .containerItems()
        .filter((i) => i.name === name)
        .reduce((n, i) => n + i.count, 0);
    } finally {
      window.close();
    }
  }
  const oak = await submit("采集 8 根橡木原木");
  b.bot.chat("/lofii 查单 " + oak.order!.number);
  await until(
    () => b.messages.includes("找不到可查看的委托"),
    "another administrator cannot query",
  );
  if (upgrade) {
    assert.equal((await admin("state")).world.inventory.oak_log, 3);
    assert.equal(await countChest("oak_log"), 2);
    again.bot.chat("/lofii 采集1块石头");
    await until(
      () =>
        again.messages.some((s) => s.includes("1 至 64") && s.includes("圆石")),
      "private correction for an unsupported material",
    );
    assert(!b.messages.some((s) => s.includes("1 至 64")));
    assert.equal((await admin("goals")).length, 1);
    const refused = await submit("采集 1 块圆石");
    assert.equal(refused.order!.number, oak.order!.number + 1);
    await admin("goals/" + refused.id + "/reject", "POST");
    await until(
      () => again.messages.some((s) => s.includes("管理员已拒绝")),
      "rejection notice",
    );
    const cancelled = await submit("采集 2 块圆石");
    again.bot.chat("/logout");
    await delay(400);
    again.bot.quit();
    await delay(300);
    await admin("goals/" + cancelled.id + "/cancel", "POST");
    await delay(300);
    assert(
      (await admin("goals/" + cancelled.id)).events.some(
        (e: { kind: string; detail: { status?: string } }) =>
          e.kind === "order.notification" && e.detail.status === "offline",
      ),
    );
    again = await joinGame("TestOwner");
    await authenticate(again);
    again.bot.chat("/lofii 查单 " + cancelled.order!.number);
    await until(
      () => again.messages.some((s) => s.includes("管理员已取消")),
      "offline cancellation queried on fresh session",
    );
    console.log(
      "M2 passed: scoped lookup, administrator approval, rejection and cancellation",
    );
    await admin("goals/" + oak.id + "/confirm", "POST");
  } else {
    assert(oak.confirmed);
    assert.equal(
      (await admin("goals")).filter((g: Goal) => g.state === "approval").length,
      0,
    );
  }
  const delivered = await waitGoal(oak.id, "succeeded");
  assert.equal(delivered.order?.receipt?.debited, 8);
  assert.equal(await countChest("oak_log"), 10);
  for (let x = 3; x <= 7; x++)
    assert.equal(b.bot.blockAt(new Vec3(x, 69, 2))?.name, "air");
  await until(
    () =>
      again.messages.filter(
        (s) =>
          s.includes("#" + oak.order!.number + " 已完成") ||
          s.startsWith("#" + oak.order!.number + " 已交付"),
      ).length === 1,
    "completion notice",
  );
  const request = {
    id: oak.id,
    owner: oak.order!.owner,
    item: "oak_log",
    count: 8,
    ...chest,
  };
  async function sendDelivery(path: string, body: unknown) {
    return (
      await fetch("http://127.0.0.1:" + bridgePort + "/" + path, {
        method: "POST",
        headers: {
          authorization: "Bearer " + token,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      })
    ).json();
  }
  assert.equal(
    (await sendDelivery("deliver", request)).time,
    delivered.order?.receipt?.time,
  );
  assert.equal(await countChest("oak_log"), 10);
  console.log(
    "M3 oak: 3 carried, 5 harvested, 8 deposited over 2 existing, retry verified",
  );
  let hold: Goal;
  if (upgrade) hold = await submit("采集 1 根橡木原木");
  command("give lofii oak_log 1");
  for (let i = 0; i < 27; i++)
    command(
      "item replace block 0 69 2 container." + i + " with minecraft:dirt 64",
    );
  await delay(500);
  if (upgrade) await admin("goals/" + hold!.id + "/confirm", "POST");
  else hold = await submit("采集 1 根橡木原木");
  await waitGoal(hold!.id, "paused");
  assert((await admin("goals/" + hold!.id)).goal.reason.includes("待交付"));
  assert.equal((await admin("state")).world.inventory.oak_log, 1);
  const stone = await submit("采集 2 块圆石");
  if (upgrade) await admin("goals/" + stone.id + "/confirm", "POST");
  await delay(500);
  assert.equal((await admin("goals/" + stone.id)).goal.state, "queued");
  if (!upgrade) cut = "/deliver";
  command("item replace block 0 69 2 container.0 with air");
  command("fill 3 69 2 8 69 2 minecraft:oak_log");
  command("fill 6 69 7 8 71 9 minecraft:dirt");
  command("setblock 7 70 8 minecraft:stone");
  command("setblock 0 69 -2 minecraft:crafting_table");
  command("say fixture_ready_for_delivery");
  await until(
    () => output.includes("[Server] fixture_ready_for_delivery"),
    "Chest slot available",
  );
  cut = "/deliver";
  if (upgrade) await admin("goals/" + hold!.id + "/resume", "POST");
  await until(() => lost, "Committed deposit before Agent lost response");
  await until(
    () => !!child && (child.exitCode !== null || child.signalCode !== null),
    "Agent disconnected",
  );
  const window = await box();
  const cargo = window.containerItems().find((i) => i.name === "oak_log");
  assert.equal(cargo?.count, 1);
  await window.withdraw(cargo!.type, null, 1);
  window.close();
  assert.equal(await countChest("oak_log"), 0);
  console.log(
    "M4: another player collected the committed delivery while the Agent was offline",
  );
  await startAgent();
  await waitGoal(hold!.id, "succeeded");
  const receipt = (await admin("goals/" + hold!.id)).goal.order.receipt;
  assert.equal(receipt.deposited, 1);
  assert.equal(await countChest("oak_log"), 0);
  again.bot.chat("/lofii 查单 " + hold!.order!.number);
  await until(
    () =>
      again.messages.some(
        (s) =>
          s.includes("#" + hold!.order!.number + " 已完成") &&
          s.includes("实存 1"),
      ),
    "lookup after restart",
  );
  const blocked = await waitGoal(stone.id, "paused");
  assert(blocked.reason.includes("待采集"));
  assert.equal(b.bot.blockAt(new Vec3(7, 70, 8))?.name, "stone");
  command("fill 3 69 3 6 69 3 minecraft:stone");
  await until(
    () => b.bot.blockAt(new Vec3(3, 69, 3))?.name === "stone",
    "Exposed stone available",
  );
  if (upgrade) await admin("goals/" + stone.id + "/resume", "POST");
  const done = await waitGoal(stone.id, "succeeded", !upgrade);
  assert.equal(done.order?.receipt?.deposited, 2);
  assert.equal(await countChest("cobblestone"), 2);
  assert((await admin("state")).world.inventory.wooden_pickaxe >= 1);
  assert(!b.messages.some((s) => /^#\d+ /.test(s)));
  if (upgrade) {
    const waiting = await submit("采集 4 根橡木原木");
    let legacyRestock: { id: string; ledger: string } | undefined;
    const restockLedger = "mc-agent-orders/restock/current.json";
    if (upgradeRestock) {
      command("item replace block 0 69 2 container.1 with minecraft:oak_log 1");
      command("give lofii minecraft:oak_log 2");
      await delay(600);
      const { rule } = await admin("restock", "POST", {
        threshold: 2,
        target: 3,
        limit: 5,
      });
      await admin("restock/" + rule.id + "/approve", "POST");
      for (let i = 0; i < 100; i++) {
        const status = await admin("restock");
        if (status.rule?.used === 2 && !status.batch) break;
        await delay(250);
      }
      const settled = await admin("restock");
      assert.equal(settled.rule.status, "active", JSON.stringify(settled));
      assert.equal(settled.rule.used, 2, JSON.stringify(settled));
      assert.equal(settled.rule.remaining, 3);
      assert.equal(await countChest("oak_log"), 3);
      legacyRestock = {
        id: rule.id,
        ledger: await readFile(join(dir, restockLedger), "utf8"),
      };
    }
    await stopFixture();
    const source = new DatabaseSync(join(dir, "agent.sqlite"));
    const legacyRevision = upgradeShelter ? 4 : upgradeRestock ? 3 : 2;
    assert.equal(
      source.prepare("pragma user_version").get()?.user_version,
      legacyRevision,
    );
    source.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    source.close();
    const snapshots = ["upgraded", "rollback"].map((name) => join(dir, name));
    for (const copy of snapshots) {
      await mkdir(copy);
      for (const item of [
        "server.properties",
        "eula.txt",
        "config",
        "EasyAuth",
        "world",
        "mc-agent-orders",
        "ops.json",
        "agent.sqlite",
      ]) {
        await cp(join(dir, item), join(copy, item), { recursive: true });
      }
    }
    for (const [index, copy] of snapshots.entries()) {
      const previous = index === 1;
      fixture = copy;
      agentRoot = previous ? legacyRoot : currentRoot;
      output = "";
      server = startFabric(copy, previous ? legacyJar : undefined);
      end = once(server, "exit");
      await until(
        () => output.includes("Done ("),
        "Start isolated " + (previous ? "rollback" : "upgrade"),
        150000,
      );
      await startAgent();
      const health = await admin("health");
      assert.equal(health.version, previous ? legacyVersion : currentVersion);
      const db = new DatabaseSync(join(copy, "agent.sqlite"), {
        readOnly: true,
      });
      assert.equal(
        db.prepare("pragma user_version").get()?.user_version,
        previous ? legacyRevision : 12,
      );
      db.close();
      assert.equal(
        (await admin("goals/" + waiting.id)).goal.state,
        previous ? "approval" : "archived",
      );
      assert.equal(
        (await admin("goals/" + waiting.id)).goal.order.owner,
        waiting.order?.owner,
      );
      assert.equal((await sendDelivery("receipt", request)).deposited, 8);
      const session = await joinGame("TestOwner");
      session.bot.chat("/lofii");
      await until(
        () =>
          session.messages.some(
            (line) =>
              line.includes("已认证账户") ||
              /register|login|登录|注册/i.test(line),
          ),
        "EasyAuth on copied fixture",
      );
      if (!session.messages.some((line) => line.includes("已认证账户")))
        await authenticate(session);
      session.bot.chat("/lofii 查单 " + oak.order!.number);
      await until(
        () =>
          session.messages.some(
            (line) =>
              line.includes("#" + oak.order!.number + " 已完成") &&
              line.includes("实存 8"),
          ),
        "legacy private receipt on " + health.version,
      );
      if (legacyRestock) {
        const saved = await admin("restock");
        assert.equal(saved.rule?.id, legacyRestock.id);
        assert.equal(saved.rule?.status, "active");
        assert.equal(saved.rule?.used, 2);
        assert.equal(saved.rule?.remaining, 3);
        assert.deepEqual(
          JSON.parse(await readFile(join(copy, restockLedger), "utf8")),
          JSON.parse(legacyRestock.ledger),
          "Opening an upgrade or rollback copy cannot issue an extra deposit",
        );
      } else if (!previous) assert.equal((await admin("restock")).rule, null);
      console.log(
        "Version " +
          health.version +
          " reopened copied world and account, legacy proof and pending order verified",
      );
      await stopFixture();
    }
  } else {
    command("setblock 0 69 2 air");
    command("setblock 0 69 2 minecraft:chest");
    await delay(400);
    assert.equal((await sendDelivery("receipt", request)).status, "review");
    again.bot.chat("/lofii 查单 " + oak.order!.number);
    await until(
      () =>
        again.messages.some(
          (s) =>
            s.startsWith("#" + oak.order!.number + " ") && s.includes("待核对"),
        ),
      "Conflicting evidence visible to owner",
    );
    assert.equal((await admin("goals/" + oak.id)).goal.state, "paused");
    console.log(
      "M4 passed: recovery, changed chest flagged, fresh wooden pickaxe and independent stone delivery",
    );
    if (process.argv.includes("--restock")) {
      // Exercise autonomous restocking with no model configured, including after restarts.
      restockOffline = true;
      delete agentEnv.DEEPSEEK_API_KEY;
      delete agentEnv.DEEPSEEK_MODEL;
      const exited = once(child!, "exit");
      child!.kill();
      await exited;
      await startAgent();
      async function verify<T>(
        read: () => Promise<T>,
        accept: (v: T) => boolean,
        label: string,
        ms = 60000,
      ) {
        const deadline = Date.now() + ms;
        for (;;) {
          const value = await read();
          if (accept(value)) return value;
          if (Date.now() >= deadline)
            throw Error(label + ": " + JSON.stringify(value));
          await delay(250);
        }
      }
      const read = () => admin("restock");
      const wait = (
        predicate: (v: Awaited<ReturnType<typeof read>>) => boolean,
        label: string,
      ) => verify(read, predicate, label);
      const grant = (threshold: number, target: number, limit: number) =>
        admin("restock", "POST", { threshold, target, limit });

      const revoke = (id: string) => admin("restock/" + id + "/revoke", "POST");
      const ledger = async () =>
        JSON.parse(
          await readFile(
            join(dir, "mc-agent-orders/restock/current.json"),
            "utf8",
          ),
        ) as {
          id: string;
          used: number;
          revoked: boolean;
          receipts: Record<
            string,
            {
              status: string;
              deposited: number;
              debited: number;
              batch: string;
            }
          >;
        };
      async function take(n: number) {
        const window = await box();
        try {
          const log = window.containerItems().find((i) => i.name === "oak_log");
          assert(
            log && log.count >= n,
            "Expected original actor to collect actual oak logs",
          );
          await window.withdraw(log.type, null, n);
        } finally {
          window.close();
        }
      }
      async function arrange(commands: string[], name: string) {
        for (const line of commands) command(line);
        command("say " + name);
        await until(() => output.includes("[Server] " + name), name, 10000);
        await delay(250);
      }
      assert.equal((await admin("health")).model.configured, false);
      await arrange(
        ["item replace block 0 69 2 container.0 with minecraft:oak_log 8"],
        "oak_box_ready",
      );
      const original = (await grant(4, 8, 12)).rule.id;
      await wait(
        (v) => v.rule.status === "active" && v.stock === 8,
        "original box authorized",
      );
      await arrange(
        ["setblock 0 69 2 air", "setblock 0 69 2 minecraft:chest"],
        "box_replaced_same_location",
      );
      await wait(
        (v) => String(v.note).includes("待核对"),
        "different chest at same position",
      );
      assert.equal(await countChest("oak_log"), 0);
      assert.equal(Object.keys((await ledger()).receipts).length, 0);
      await revoke(original);
      await wait(
        (v) => v.rule.status === "revoked",
        "original box grant revoked",
      );
      console.log(
        "v0.3 M1: same-position replacement halted before first batch",
      );

      await arrange(
        [
          "clear lofii oak_log",
          "give lofii oak_log 2",
          "item replace block 0 69 2 container.0 with minecraft:oak_log 3",
          "fill 3 69 5 10 69 5 minecraft:oak_log",
          "fill 3 69 7 10 69 7 minecraft:oak_log",
        ],
        "seeded_oak_resources",
      );
      const rule = (await grant(4, 8, 12)).rule.id;
      await wait(
        (v) => v.rule.used === 5 && !v.batch,
        "five verified on initial authorization",
      );
      assert.equal(await countChest("oak_log"), 8);
      const first: Goal[] = await admin("goals");
      const firstBatch = first.find((g) => g.restock?.rule === rule)!;
      assert.equal(
        (await admin("goals/" + firstBatch.id)).events.filter(
          (event: { kind: string; detail: { id?: string } }) =>
            event.kind === "skill.ok" && event.detail.id === "collectBlock",
        ).length,
        3,
      );
      assert.equal(Object.values((await ledger()).receipts)[0].debited, 5);
      console.log(
        "v0.3 M1: 2 carried, 3 collected, 5 verified inside original chest",
      );

      cut = "/restock/deliver";
      lost = false;
      await take(5);
      await until(
        () => lost,
        "Restock committed before Agent lost the response",
        90000,
      );
      await until(
        () => !!child && (child.exitCode !== null || child.signalCode !== null),
        "Restock Agent stopped",
      );
      assert.equal(await countChest("oak_log"), 8);
      await take(5);
      assert.equal(await countChest("oak_log"), 3);
      await startAgent();
      await wait(
        (v) => v.rule.status === "exhausted" && !v.batch,
        "last two authorized logs after restarting",
      );
      assert.equal(await countChest("oak_log"), 5);
      assert.deepEqual(
        Object.values((await ledger()).receipts).map((r) => r.deposited),
        [5, 5, 2],
      );
      assert.equal((await ledger()).used, 12);
      await take(3);
      await delay(2800);
      assert.equal(await countChest("oak_log"), 2);
      assert.equal(Object.keys((await ledger()).receipts).length, 3);
      console.log(
        "v0.3 M2/M4: 5, 5, 2 with a lost acknowledgement, real pickup and restart",
      );

      await arrange(
        [
          "item replace block 0 69 2 container.0 with minecraft:oak_log 3",
          "give lofii oak_log 5",
        ],
        "concurrent_oak_ready",
      );
      const shared = (await grant(4, 8, 5)).rule.id;
      let proceed!: () => void;
      delayDelivery = new Promise<void>((resolve) => {
        proceed = resolve;
      });
      intercepted = false;
      try {
        await until(
          () => intercepted,
          "Box stock changed after Agent prepared the transfer",
        );
        const window = await box();
        try {
          const cargo = b.bot.inventory
            .items()
            .find((item) => item.name === "oak_log");
          assert(cargo && cargo.count >= 4);
          await window.deposit(cargo.type, null, 4);
        } finally {
          window.close();
        }
        assert.equal(await countChest("oak_log"), 7);
      } finally {
        delayDelivery = undefined;
        proceed();
      }
      await wait(
        (v) => v.rule.used === 1 && !v.batch,
        "Fabric credited only the remaining actual gap",
      );
      assert.equal(await countChest("oak_log"), 8);
      assert.equal(Object.values((await ledger()).receipts)[0].deposited, 1);
      await revoke(shared);
      await wait((v) => v.rule.status === "revoked", "shared rule closed");
      console.log("v0.3 M2: concurrent player deposit left a gap of one");

      await arrange(
        [
          "clear lofii oak_log",
          "fill -15 69 -15 15 74 15 air replace oak_log",
          ...Array.from(
            { length: 27 },
            (_, slot) =>
              "item replace block 0 69 2 container." +
              slot +
              " with minecraft:dirt 64",
          ),
        ],
        "blocked_restock_chest",
      );
      await grant(1, 2, 1);
      const full = await wait(
        (v) => v.batch?.reason.includes("容量"),
        "all slots full",
      );
      await delay(2800);
      assert.equal((await read()).batch.id, full.batch.id);
      assert.equal(Object.keys((await ledger()).receipts).length, 0);
      await arrange(
        [
          "item replace block 0 69 2 container.0 with air",
          "item replace block 0 69 2 container.1 with air",
        ],
        "restock_storage_freed",
      );
      await wait(
        (v) => v.batch?.reason.includes("可达"),
        "awaiting real resources",
      );
      assert.equal((await read()).batch.id, full.batch.id);
      await arrange(["give lofii cobblestone 1"], "manual_order_supply");
      const later = await admin("goals", "POST", {
        text: "采集 1 块圆石",
        requestId: randomUUID(),
      });
      assert.equal(later.confirmed, true);
      await waitGoal(later.id, "succeeded");
      assert.equal(await countChest("cobblestone"), 1);
      await arrange(
        ["setblock 3 69 5 minecraft:oak_log"],
        "restock_oak_observed",
      );
      await wait(
        (v) => v.rule.status === "exhausted" && !v.batch,
        "automatic resume of original batch",
      );
      assert.equal(
        Object.values((await ledger()).receipts)[0].batch,
        full.batch.id,
      );
      assert.equal(await countChest("oak_log"), 1);
      console.log(
        "v0.3 M3: auto-resume after chest and resource changes, direct administrator order completed",
      );

      await take(1);
      await arrange(["give lofii oak_log 5"], "full_prepared_restock");
      const stopped = (await grant(1, 5, 5)).rule.id;
      let release!: () => void;
      delayDelivery = new Promise<void>((resolve) => {
        release = resolve;
      });
      intercepted = false;
      forwarded = undefined;
      try {
        await until(
          () => intercepted,
          "hold request before Fabric processes it",
        );
        await revoke(stopped);
        await wait(
          (v) => v.rule.status === "revoked",
          "Fabric persisted revocation before arrival",
        );
      } finally {
        delayDelivery = undefined;
        release();
      }
      await until(
        () => forwarded === "revoked",
        "delayed request declined after revocation",
      );
      assert.equal(await countChest("oak_log"), 0);
      assert.equal((await admin("state")).world.inventory.oak_log, 5);
      assert.equal((await ledger()).used, 0);
      await wait(
        (v) => v.rule.status === "revoked" && !v.batch,
        "no outstanding batch after revocation",
      );
      console.log("v0.3 M4: delayed deposit declined, prepared logs retained");

      const committed = (await grant(1, 5, 10)).rule.id;
      let unblockReceipt!: () => void;
      delayReceipt = new Promise<void>((resolve) => {
        unblockReceipt = resolve;
      });
      cut = "/restock/deliver";
      lost = false;
      try {
        await until(() => lost, "Fabric committed before the Agent stopped");
        await until(
          () =>
            !!child && (child.exitCode !== null || child.signalCode !== null),
          "Agent exited before revocation",
        );
        assert.equal(await countChest("oak_log"), 5);
        await take(5);
        await startAgent();
        await revoke(committed);
        await wait(
          (v) => v.rule.status === "revoked",
          "revoked while the original receipt was unavailable",
        );
      } finally {
        delayReceipt = undefined;
        unblockReceipt();
      }
      await wait(
        (v) => v.rule.used === 5 && !v.batch,
        "old delivery retained despite revocation",
      );
      assert.equal(await countChest("oak_log"), 0);
      assert.equal(Object.keys((await ledger()).receipts).length, 1);
      assert.equal((await ledger()).used, 5);
      assert.equal((await ledger()).revoked, true);
      console.log(
        "v0.3 M4: committed delivery reconciled once across restart and revocation",
      );

      await arrange(["give lofii oak_log 5"], "increase_original_rule");
      const id = (await grant(1, 5, 1)).rule.id;
      await wait(
        (v) => v.rule.status === "exhausted" && v.rule.used === 1 && !v.batch,
        "registered cap reached",
      );
      const before = await ledger();
      assert.equal(before.id, id);
      assert.equal(await countChest("oak_log"), 1);
      await take(1);
      const increase = { rule: id, base: 1, total: 4 };
      const drained = once(child!, "exit");
      child!.kill();
      await drained;
      agentEnv.GAME_LIMITS = JSON.stringify({ restock: increase });
      await startAgent();
      await wait(
        (v) => v.rule.serverLimit === 1 && String(v.note).includes("额度"),
        "unpaired rule",
      );
      assert.equal(await countChest("oak_log"), 0);
      assert.deepEqual(await ledger(), before);
      await stopFixture();
      const file = join(dir, "config", "mc-agent-orders.json");
      const config = JSON.parse(await readFile(file, "utf8"));
      await writeFile(
        file,
        JSON.stringify({ ...config, restockLimit: increase }),
      );
      output = "";
      server = startFabric(fixture);
      end = once(server, "exit");
      await until(
        () => output.includes("Done ("),
        "restart paired restock",
        150000,
      );
      b = await joinGame("TestOther");
      await authenticate(b);
      await arrange(["tp TestOther 0.5 69 1.5"], "confirmed_box_owner");
      const sample = { rule: id, batch: randomUUID(), maximum: 3 };
      for (const wrong of [
        undefined,
        { ...increase, base: 2 },
        { ...increase, total: 5 },
      ])
        assert.equal(
          (
            await sendDelivery("restock/deliver", {
              ...sample,
              increase: wrong,
            })
          ).status,
          "review",
        );
      assert.deepEqual(await ledger(), before);
      await startAgent();
      await wait(
        (v) => v.rule.used === 4 && v.rule.status === "exhausted" && !v.batch,
        "paired increase retained prior spend",
      );
      // Settlement can precede the next Fabric observation. Require the
      // original rule and refreshed stock as well as the local receipt.
      const confirmed = await wait(
        (v) =>
          v.rule.id === id &&
          v.rule.used === 4 &&
          v.rule.serverLimit !== null &&
          v.stock === 3 &&
          !v.batch,
        "same rule and stock after the second delivery",
      );
      assert.equal(confirmed.rule.serverLimit, 4);
      const limits = await verify(
        async () => (await admin("limits")).restock,
        (v) => v.serverLimit !== null,
        "observed server limit",
      );
      assert.equal(limits.id, id);
      assert.equal(limits.baseLimit, 1);
      assert.equal(limits.limit, 4);
      assert.equal(limits.serverLimit, 4);
      assert.equal(limits.remaining, 0);
      const after = await ledger();
      assert.deepEqual(
        Object.values(after.receipts).map((r) => r.deposited),
        [1, 3],
      );
      assert.deepEqual(
        Object.values(after.receipts)[0],
        Object.values(before.receipts)[0],
      );
      assert.equal(after.used, 4);
      assert.equal(await countChest("oak_log"), 3);
      await take(3);
      await delay(2600);
      assert.equal(await countChest("oak_log"), 0);
      assert.deepEqual(await ledger(), after);
      const ledgerPath = join(dir, "mc-agent-orders/restock/current.json");
      const raw = await readFile(ledgerPath, "utf8");
      try {
        const altered = structuredClone(after);
        Object.values(altered.receipts)[0].debited++;
        await writeFile(ledgerPath, JSON.stringify(altered));
        assert.equal(
          (await sendDelivery("restock/observe", { rule: id, increase }))
            .status,
          "review",
        );
      } finally {
        await writeFile(ledgerPath, raw);
      }
      assert.equal(
        (await sendDelivery("restock/observe", { rule: id, increase })).status,
        "active",
      );
      const successor = (await grant(1, 5, 1)).rule;
      assert.notEqual(successor.id, id);
      assert.equal(successor.limit, 1);
      await wait(
        (v) => v.rule.id === successor.id && v.rule.used === 1 && !v.batch,
        "no inherited increase",
      );
      assert.equal(await countChest("oak_log"), 1);
      console.log(
        "v0.17 R1: original rule 1 + 3, mismatches and receipt drift blocked, successor limited to 1",
      );
    }
  }
} finally {
  proxy.close();
  await stopFixture();
}
async function stopFixture() {
  if (child && child.exitCode === null && child.signalCode === null) {
    const exited = once(child, "exit");
    child.kill();
    await exited;
  }
  for (const client of clients) client.quit();
  clients.clear();
  if (server.exitCode === null) command("stop");
  await end;
}
async function copyFixtureState(from: string, to: string) {
  await mkdir(to);
  for (const name of [
    "server.properties",
    "eula.txt",
    "config",
    "EasyAuth",
    "world",
    "mc-agent-orders",
    "ops.json",
    "agent.sqlite",
  ])
    await cp(join(from, name), join(to, name), { recursive: true });
}
process.exit(0);
