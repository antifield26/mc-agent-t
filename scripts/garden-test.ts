import assert from "node:assert/strict";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Vec3 } from "vec3";
import { ask, hold, offer, type SupplyFixture } from "./supply-test.ts";
import { fixturePatrol } from "./patrol-test.ts";
import { wheatTable } from "./wheat-test.ts";
import type { Pos } from "../packages/engine/contracts.ts";

export type GardenFixture = SupplyFixture & {
  env: NodeJS.ProcessEnv;
  care: boolean;
  solo?: (f: GardenFixture) => Promise<void>;
  expanded: boolean;
  upgradeCrops?: () => Promise<void>;
  restartGame: () => Promise<SupplyFixture["owner"]>;
  admin: (path: string) => Promise<unknown>;
};
export async function runGardenTest(f: GardenFixture) {
  const { command, worker, owner, observer, wait, env } = f;
  const cell = new Vec3(9, 69, 0);
  for (const line of [
    "gamerule minecraft:spawn_mobs false",
    "gamerule minecraft:random_tick_speed 0",
    "setworldspawn 0 69 0",
    "fill -22 68 -22 22 68 22 minecraft:dirt",
    "fill -22 69 -22 22 75 22 minecraft:air",
    "setblock 10 68 0 minecraft:water",
    "tp TestOwner 9.5 69 2.5",
    "tp TestOther 7.5 69 3.5",
    f.care ? "tp lofii 8.5 69 0.5" : "tp lofii 0.5 69 0.5",
    "clear lofii",
    "clear TestOwner",
    "clear TestOther",
    "op TestOwner",
    "say garden_ready",
  ])
    command(line);
  await f.until(
    () => worker.messages.some((m) => m.includes("garden_ready")),
    "garden ready",
  );
  worker.bot.quit();
  await delay(650);
  const center = ((await f.send("presence", {})) as { spawn: { at: Pos } })
    .spawn.at;
  delete env.WORK_ZONE;
  env.SPAWN_PILOT = JSON.stringify({
    version: "garden-test",
    world: "fixture",
    center,
    ...(f.upgradeCrops
      ? { workstations: [{ block: "crafting_table", at: wheatTable }] }
      : {}),
  });
  env.PATROL_POLICY = JSON.stringify({
    ...fixturePatrol,
    id: "carrot-site",
    routes: [],
    limits: { torch: 0, cobblestone: 0, berryBushes: 2 },
  });
  await f.start();
  const ready = await wait(
    (s) =>
      s.session.state === "ready" &&
      s.world.online &&
      !!s.supplies.garden.stock,
    "worker authenticated",
  );
  assert.equal(ready.supplies.garden.plots.length, 0);
  assert.equal(ready.supplies.stock, 0);
  await ask(f, observer, "开垦菜地", /只有已认证管理员/);
  const look = async (p: Vec3, bare: boolean) => {
    await owner.bot.lookAt(p.offset(0.5, bare ? -0.05 : 0.05, 0.5), true);
    await delay(280);
  };
  if (f.care) return checkCare(f, cell);
  await look(cell, true);
  await ask(f, owner, "来看菜地", /这次只看地/);
  const meet = await wait(
    (s) => s.world.at.x === 8 && s.world.at.z === 0,
    "approach plot",
    40000,
  );
  assert.equal(meet.supplies.garden.plots.length, 0);
  assert.equal(owner.bot.blockAt(cell.offset(0, -1, 0))?.name, "dirt");
  console.log("G1 visit only", meet.world.at);
  const propose = async (bare = true) => {
    const text = await ask(
      f,
      owner,
      bare ? "开垦菜地" : "托管菜地",
      /确认菜地 [0-9a-f]{8}|保护区外|先用|站稳/,
    );
    const code = text.match(/确认菜地 ([0-9a-f]{8})/)?.[1];
    assert(code, text);
    assert(!observer.messages.some((m) => m.includes(code)));
    return "确认菜地 " + code;
  };
  await look(cell, true);
  const initial = await propose();
  await ask(f, observer, initial, /只有已认证管理员/);
  await ask(f, owner, "取消菜地", /已取消/);
  await ask(f, owner, initial, /已变化/);
  const register = async (bare: boolean) => {
    const confirmation = await propose(bare);
    const result = await ask(
      f,
      owner,
      confirmation,
      /已登记|已变化|没有登记|待核/,
    );
    assert.match(result, /已登记/);
    await ask(f, owner, confirmation, /已变化/);
  };
  await register(true);
  await ask(f, owner, "菜圃", /还缺 1 根/);
  await hold(f, observer, "carrot", 1);
  await ask(f, observer, "递交 种用胡萝卜", /核对缺口/);
  const give = async (name: string, label: string, n: number) => {
    await hold(f, owner, name, n);
    const code = await offer(f, owner, label);
    const reply = await ask(
      f,
      owner,
      "确认递交 " + code,
      /收到了你|递交结果待核|上次递交的凭证待核|没有收取|还在忙/,
    );
    assert.match(reply, /收到了你/);
    assert.equal(owner.bot.heldItem?.count ?? 0, n - 1);
  };
  await give("carrot", "种用胡萝卜", 3);
  const seed = await wait(
    (s) => s.supplies.garden.stock?.seeds === 1,
    "seed reserved",
  );
  assert.equal(seed.world.inventory.carrot, 1);
  assert.equal(seed.supplies.stock, 0);
  assert.equal(seed.supplies.garden.stock?.carrots, 0);
  await ask(f, owner, "递交 种用胡萝卜", /核对缺口/);
  console.log("G2 one seed reserved, no food credit");
  await give("wooden_hoe", "木锄", 1);
  const plant = await wait(
    (s) =>
      s.supplies.garden.last?.action === "plant" &&
      s.supplies.garden.plots[0]?.age === 0,
    "actual planting",
  );
  assert.equal(plant.supplies.garden.stock?.wear, 1);
  assert.equal(plant.supplies.garden.stock?.seeds, 0);
  assert.equal(plant.supplies.stock, 0);
  assert.equal(plant.supplies.garden.used, 0);
  assert.equal(owner.bot.blockAt(cell.offset(0, -1, 0))?.name, "farmland");
  const age = () => Number(owner.bot.blockAt(cell)?.getProperties().age);
  assert.equal(age(), 0);
  console.log("G3 planted one, hoe wear 1, inventory conserved");
  command("setblock 9 69 0 minecraft:carrots[age=6]");
  await wait((s) => s.supplies.garden.plots[0]?.age === 6, "growing");
  await delay(900);
  assert.equal(age(), 6);
  const restart = f.disconnectAfterCommit();
  command("setblock 9 69 0 minecraft:carrots[age=7]");
  await restart();
  const harvest = await wait(
    (s) =>
      s.supplies.garden.harvest?.recovered === true &&
      s.supplies.garden.used === 1 &&
      s.world.online &&
      s.session.state === "ready" &&
      !!s.supplies.garden.stock &&
      s.supplies.stock !== null,
    "read back original harvest",
  );
  const g = harvest.supplies.garden;
  const saved = g.harvest!;
  assert(saved.gross >= 2 && saved.gross <= 5);
  assert.equal(saved.net, saved.gross - 1);
  assert.equal(harvest.supplies.stock, saved.net);
  assert.equal(age(), 0);
  assert.equal(g.stock?.wear, 1);
  assert.equal(g.today, 1);
  assert.equal(g.pending, undefined);
  const readBook = async () =>
    JSON.parse(
      await readFile(
        join(f.dir, "mc-agent-orders", "garden", "ledger.json"),
        "utf8",
      ),
    );
  const book = await readBook();
  assert.equal(book.receipts.length, 2);
  assert.deepEqual(
    await f.send("garden/work", book.receipts[1].terms),
    book.receipts[1],
  );
  assert.deepEqual(
    await f.send("garden/receipt", {
      ...book.receipts[1].terms,
      action: "plant",
    }),
    { status: "review" },
  );
  assert.equal((await readBook()).receipts.length, 2);
  await ask(f, owner, "菜圃", /留 1 根复种/);
  assert(!observer.messages.some((m) => m.includes("净得")));
  console.log(
    "G4 harvested after lost reply",
    JSON.stringify({
      gross: saved.gross,
      net: saved.net,
      recovered: saved.recovered,
      age: age(),
    }),
  );
  if (f.upgradeCrops) return f.upgradeCrops();
  const second = cell.offset(-1, 0, 1);
  await look(second, true);
  await register(true);
  await hold(f, owner, "wooden_hoe", 1);
  await ask(f, owner, "递交 木锄", /核对缺口/);
  await give("carrot", "种用胡萝卜", 1);
  const pair = await wait(
    (s) =>
      s.supplies.garden.plots[1]?.age === 0 &&
      s.supplies.garden.stock?.wear === 2,
    "two planted beds",
  );
  assert.equal(pair.supplies.stock, saved.net);
  assert.equal(pair.supplies.garden.used, 1);
  assert.equal(owner.bot.blockAt(second)?.name, "carrots");
  await look(cell.offset(1, 0, 1), true);
  await ask(f, owner, "开垦菜地", /最多登记两个固定位置/);
  console.log("G5 two beds share one hoe with two uses, third refused");
  await ask(f, owner, "撤销菜地 1", /已撤销/);
  command("setblock 9 69 0 minecraft:carrots[age=7]");
  command("clear lofii minecraft:carrot");
  await wait(
    (s) =>
      s.supplies.stock === 0 && s.supplies.garden.plots[0]?.stage === "revoked",
    "revoked and empty",
  );
  await delay(1200);
  assert.equal(age(), 7);
  assert.equal((await readBook()).receipts.length, 3);
  console.log("G5 revoked grant stayed idle at maturity");
  const marker = join(f.dir, "mc-agent-orders", "garden", "pending.json");
  const fixtureMarker = JSON.stringify({ status: "prepared", fixture: true });
  await writeFile(marker, fixtureMarker, { flag: "wx" });
  try {
    const stopped = await wait(
      (s) => s.supplies.garden.blocked,
      "one-sided server hold",
    );
    assert.equal(stopped.supplies.canMeet, false);
    await ask(f, owner, "菜圃", /菜圃凭证待核/);
    command("setblock 8 69 1 minecraft:carrots[age=7]");
    await delay(1000);
    assert.equal(Number(owner.bot.blockAt(second)?.getProperties().age), 7);
    assert.equal((await readBook()).receipts.length, 3);
    command("setblock 8 69 1 minecraft:carrots[age=0]");
    await f.until(
      () => Number(owner.bot.blockAt(second)?.getProperties().age) === 0,
      "reset isolated test age",
    );
  } finally {
    assert.equal(await readFile(marker, "utf8"), fixtureMarker);
    await unlink(marker);
  }
  await wait(
    (s) => !s.supplies.garden.blocked && s.supplies.garden.used === 1,
    "isolated review finished",
  );
  console.log(
    "G5 server-side prepared marker stopped harvest without an Agent claim",
  );
  const head = join(f.dir, "mc-agent-orders", "garden", "head.json");
  const savedHead = await readFile(head);
  try {
    await writeFile(head, JSON.stringify({ sha256: "0".repeat(64) }));
    await wait((s) => s.supplies.garden.blocked, "live ledger mismatch");
  } finally {
    await writeFile(head, savedHead);
  }
  await ask(f, owner, "撤销菜地 2", /账本待核/);
  assert.equal((await readBook()).plots[1].stage, "growing");
  console.log(
    "G5 changed ledger digest blocked work pending review and reload",
  );
}

async function checkCare(f: GardenFixture, cell: Vec3) {
  const { command, wait } = f;
  let player = f.owner;
  const message = (text: string, reply: RegExp) => ask(f, player, text, reply);
  const aim = async (at: Vec3, bare = false) => {
    await player.bot.lookAt(at.offset(0.5, bare ? -0.05 : 0.15, 0.5), true);
    await delay(300);
  };
  async function consent() {
    await aim(cell);
    const s = await message(
      "托管菜地",
      /确认菜地 [a-f0-9]{8}|保护区外|先用|站稳/,
    );
    const code = s.match(/确认菜地 ([a-f0-9]{8})/)?.[1];
    assert(code, s);
    return "确认菜地 " + code;
  }
  const register = async () => {
    const result = await message(
      await consent(),
      /已登记|没有登记|已变化|待核/,
    );
    assert.match(result, /已登记/);
  };
  const stage = (age: number) =>
    command(`setblock 9 69 0 minecraft:carrots[age=${age}]`);
  command("setblock 9 68 0 minecraft:farmland[moisture=7]");
  stage(5);
  await delay(400);
  const old = await consent();
  player.bot.quit();
  await delay(800);
  player = await f.rejoin();
  await aim(cell);
  await message(old, /已变化/);
  await register();
  const g = await wait(
    (s) => s.supplies.garden.plots[0]?.age === 5,
    "adopt carrots",
  );
  assert.equal(g.supplies.garden.stock?.wear, -1);
  assert.equal(g.supplies.garden.seeds, 0);
  command("setblock 9 69 0 minecraft:air");
  await wait(
    (s) => s.supplies.garden.plots[0]?.stage === "paused",
    "withdraw on player change",
  );
  stage(7);
  await delay(1200);
  assert.equal(Number(player.bot.blockAt(cell)?.getProperties().age), 7);
  console.log(
    "G6 cross-login proposal refused, removed crop invalidated consent",
  );
  command("give lofii minecraft:bread 4");
  await wait((s) => s.supplies.stock === 4, "full reserve");
  await register();
  await delay(1000);
  assert.equal(Number(player.bot.blockAt(cell)?.getProperties().age), 7);
  command("gamerule minecraft:block_drops false");
  command("clear lofii minecraft:bread");
  await wait(
    (s) =>
      s.supplies.stock === 0 &&
      s.supplies.garden.plots[0]?.condition === "disabled",
    "block drops disabled",
  );
  command("setblock 10 68 0 minecraft:dirt");
  command("gamerule minecraft:block_drops true");
  await wait(
    (s) =>
      s.supplies.stock === 0 && s.supplies.garden.plots[0]?.condition === "dry",
    "withhold while dry",
  );
  command("tp TestOther 9.5 69 0.5");
  command("setblock 10 68 0 minecraft:water");
  await wait(
    (s) => s.supplies.garden.plots[0]?.condition === "occupied",
    "withhold while occupied",
  );
  assert.equal(Number(player.bot.blockAt(cell)?.getProperties().age), 7);
  command("tp TestOther 6.5 69 4.5");
  const first = await wait(
    (s) =>
      s.supplies.garden.used === 1 && s.supplies.garden.plots[0]?.age === 0,
    "harvest after departure",
  );
  const yieldList = [first.supplies.garden.harvest!.gross];
  console.log("G7 full reserve, missing water and occupied field waited");
  if (f.realModel) {
    await message(
      "营地菜圃里的胡萝卜长到哪个阶段了？上次收获留下几根复种？",
      /留 1 根复种/,
    );
    assert(!f.observer.messages.some((s) => s.includes("留 1 根复种")));
    console.log("G8 garden_status private read-only model answer");
  }
  for (let n = 2; n <= 4; ++n) {
    command("clear lofii minecraft:carrot");
    stage(7);
    const next = await wait(
      (s) =>
        s.supplies.garden.today === n &&
        s.supplies.garden.plots[0]?.age === 0 &&
        !!s.supplies.stock,
      "harvest " + n,
    );
    const r = next.supplies.garden.harvest!;
    assert.equal(r.net, next.supplies.stock);
    assert.equal(r.gross, r.net + 1);
    yieldList.push(r.gross);
  }
  command("clear lofii minecraft:carrot");
  stage(7);
  await wait(
    (s) => s.supplies.stock === 0 && s.supplies.garden.plots[0]?.age === 7,
    "cap reached",
  );
  player = await f.restartGame();
  const cap = await wait(
    (s) =>
      s.session.state === "ready" &&
      s.supplies.garden.today === 4 &&
      s.supplies.stock === 0,
    "re-open garden ledger",
  );
  assert.equal(cap.supplies.garden.used, 4);
  assert.equal(cap.supplies.garden.stock?.wear, -1);
  await message("菜圃", /今天已收 4\/4 株/);
  assert.equal(Number(player.bot.blockAt(cell)?.getProperties().age), 7);
  const saved = JSON.parse(
    await readFile(
      join(f.dir, "mc-agent-orders", "garden", "ledger.json"),
      "utf8",
    ),
  );
  assert.equal(saved.receipts.length, 4);
  console.log(
    "G9 daily limit and both restarts",
    JSON.stringify({ yieldList, used: 4, age: 7 }),
  );
  if (!f.expanded) return;

  const limits = { daily: 8, total: 64 };
  f.env.GAME_LIMITS = JSON.stringify({
    pilot: { version: "garden-test", garden: limits },
  });
  await f.restart();
  await wait(
    (s) => s.supplies.garden.mismatch && s.supplies.garden.blocked,
    "unpaired limits",
  );
  assert.equal(Number(player.bot.blockAt(cell)?.getProperties().age), 7);
  const file = join(f.dir, "config", "mc-agent-orders.json");
  const oldConfig = await readFile(file, "utf8");
  await writeFile(
    file,
    JSON.stringify({ ...JSON.parse(oldConfig), gardenLimits: limits }),
  );
  player = await f.restartGame();
  for (let n = 5; n <= 8; n++) {
    if (n > 5) {
      command("clear lofii minecraft:carrot");
      stage(7);
    }
    const s = await wait(
      (s) =>
        s.supplies.garden.today === n &&
        s.supplies.garden.plots[0]?.age === 0 &&
        !!s.supplies.stock,
      "expanded harvest " + n,
    );
    const r = s.supplies.garden.harvest!;
    assert.equal(r.net, s.supplies.stock);
    assert.equal(r.gross, r.net + 1);
    yieldList.push(r.gross);
  }
  command("clear lofii minecraft:carrot");
  stage(7);
  await wait(
    (s) => s.supplies.stock === 0 && s.supplies.garden.plots[0]?.age === 7,
    "ninth harvest withheld",
  );
  await message("菜圃", /今天已收 8\/8 株，累计 8\/64 株/);
  const book = JSON.parse(
    await readFile(
      join(f.dir, "mc-agent-orders", "garden", "ledger.json"),
      "utf8",
    ),
  );
  assert.deepEqual(book.receipts.slice(0, 4), saved.receipts);
  assert.equal(book.receipts.length, 8);
  for (const r of book.receipts.slice(4))
    assert.deepEqual(r.terms.limits, limits);
  // Re-lower the cap and reload the world. Reading old receipts stays possible.
  await writeFile(file, oldConfig);
  delete f.env.GAME_LIMITS;
  player = await f.restartGame();
  const lower = await wait(
    (s) =>
      s.supplies.garden.today === 8 &&
      s.supplies.garden.limits.daily === 4 &&
      s.supplies.stock === 0,
    "mixed receipts above reduced cap",
  );
  assert.equal(lower.supplies.garden.used, 8);
  assert.equal(lower.supplies.garden.blocked, false);
  assert.equal(Number(player.bot.blockAt(cell)?.getProperties().age), 7);
  assert.deepEqual(
    JSON.parse(
      await readFile(
        join(f.dir, "mc-agent-orders", "garden", "ledger.json"),
        "utf8",
      ),
    ),
    book,
  );
  console.log(
    "G10 mismatch, 4 + 4 net harvests, ninth withheld and reduced cap",
    JSON.stringify({ yieldList, used: 8, age: 7 }),
  );
}
