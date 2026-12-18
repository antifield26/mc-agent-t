import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import type { overview } from "../apps/server/api.ts";

type Session = { bot: Bot; messages: string[] };
type State = ReturnType<typeof overview>;
type Scene = {
  owner: Session;
  observer: Session;
  command: (line: string) => unknown;
  until: (check: () => boolean, label: string, ms?: number) => Promise<void>;
  wait: (
    check: (s: State) => boolean,
    label: string,
    ms?: number,
  ) => Promise<State>;
};
export type SupplyFixture = Scene & {
  dir: string;
  worker: Session;
  foraging: boolean;
  compare: boolean;
  realModel: boolean;
  start: () => Promise<void>;
  restart: () => Promise<void>;
  rejoin: () => Promise<Session>;
  disconnectAfterCommit: () => () => Promise<void>;
  send: (path: string, body: unknown) => Promise<unknown>;
};

type Fixture = SupplyFixture;
export function ask(f: Scene, who: Session, text: string, result: RegExp) {
  const offset = who.messages.length;
  who.bot.chat("/lofii " + text);
  const line = () => who.messages.slice(offset).find((s) => result.test(s));
  return (
    f
      .until(() => !!line(), "expected private reply " + result.source, 30000)
      // Exercise the normal non-op command rate limit, including one double submission.
      .then(async () => {
        await delay(1100);
        return line()!;
      })
  );
}
export async function offer(f: Scene, who: Session, item: string) {
  for (let n = 0; n < 5; n++) {
    const answer = await ask(
      f,
      who,
      "递交 " + item,
      /确认递交 [a-f0-9]{8}|我还在忙|递交条件已变化|没有收取|核对缺口|递交结果待核|暂时无法核实/,
    );
    if (answer.includes("我还在忙")) {
      await delay(350);
      continue;
    }
    const code = answer.match(/确认递交 ([a-f0-9]{8})/)?.[1];
    if (!code) throw Error("Unexpected response to a valid offer: " + answer);
    assert(!f.observer.messages.some((s) => s.includes(code)));
    return code;
  }
  throw Error("Worker did not become idle");
}
export async function hold(
  f: Scene,
  who: Session,
  item: string,
  count: number,
) {
  f.command(
    "item replace entity " +
      who.bot.username +
      " weapon.mainhand with minecraft:" +
      item +
      " " +
      count,
  );
  await f.until(
    () => who.bot.heldItem?.name === item && who.bot.heldItem.count === count,
    "main hand ready",
  );
}
export async function supplyTorch(f: Scene) {
  const { owner, command } = f;
  command("tp TestOwner -1.5 69 0.5");
  await hold(f, owner, "torch", 2);
  await ask(f, owner, "递交 火把 2", /核对缺口/);
  const code = await offer(f, owner, "火把");
  await ask(f, owner, "确认递交 " + code, /收到了你递交的1 支普通火把/);
  await f.until(
    () => owner.bot.heldItem?.count === 1,
    "exactly one torch debited",
  );
  const received = await f.wait(
    (s) => s.supplies.handoff.last?.item === "torch",
    "torch receipt",
  );
  assert.equal(received.supplies.handoff.last?.count, 1);
  assert(!received.supplies.handoff.pending && !received.supplies.torch);
  assert(!f.observer.messages.some((s) => s.includes("收到了你递交的")));
  command("tp TestOwner -2.5 69 5.5");
  console.log(
    "Owner confirmed one ordinary torch for the paused cabin. Receipt and hand verified.",
  );
}

const ripe = "minecraft:sweet_berry_bush[age=3]";
function bushAge(who: Session, x: number) {
  return Number(who.bot.blockAt(new Vec3(x, 69, 0))?.getProperties().age);
}
async function checkHarvest(f: Fixture) {
  const { command, wait, observer } = f;
  const attempts = (s: State) =>
    s.goals.filter((g) => g.maintenance?.kind === "food");
  for (const n of [1, 2]) {
    if (n === 2) {
      command("tp lofii 0.5 69 0.5");
      // A partial pickup leaves loose items at the original bush. Isolate
      // the memory tie-break by making both sites unoccupied again.
      command(
        'kill @e[type=minecraft:item,x=4,y=69,z=0,distance=..3,nbt={Item:{id:"minecraft:sweet_berries"}}]',
      );
      command("setblock 4 69 0 " + ripe);
      command("setblock 0 69 -4 " + ripe);
      await f.until(
        () =>
          bushAge(observer, 4) === 3 &&
          !Object.values(observer.bot.entities).some(
            (e) =>
              e.name === "item" &&
              e.getDroppedItem()?.name === "sweet_berries" &&
              e.position.distanceTo(new Vec3(4, 69, 0)) <= 3,
          ),
        "documented site ripe again",
      );
      await f.restart();
      await wait(
        (s) =>
          s.session.state === "ready" &&
          s.world.at.x === 0 &&
          s.supplies.stock! >= 4,
        "prior stock after restart",
      );
      command("clear lofii minecraft:sweet_berries");
    }
    const state = await wait(
      (s) => attempts(s).filter((g) => g.state === "succeeded").length === n,
      "verified harvest " + n,
      45000,
    );
    assert.equal(attempts(state).length, n);
    const m = attempts(state)[0].maintenance!;
    assert.deepEqual(m.at, { x: 4, y: 69, z: 0 });
    assert.equal(m.stage, "verified");
    assert.equal(m.forage?.reused, n === 2);
    assert.equal(m.forage?.picked, state.world.inventory.sweet_berries);
    // A natural harvest can split into separately moving stacks. Credit
    // exactly what reached the bag, even if only one of the berries did.
    const picked = m.forage?.picked ?? 0;
    assert(picked >= 1 && picked <= 3);
    assert.equal(state.supplies.last?.source, "berries");
    assert.equal(state.supplies.short, 0);
    assert.equal(bushAge(observer, -2), 3);
    assert(bushAge(observer, 4) < 2);
    if (!f.compare && n === 1) {
      assert(picked >= 2);
      assert.notDeepEqual(state.world.at, { x: 3, y: 69, z: 0 });
      assert.notDeepEqual(state.world.at, m.at);
      assert.equal(state.world.at.x, 4);
      assert.equal(Math.abs(state.world.at.z), 1);
      console.log("Verified pickup beyond the bush without a second harvest.");
    }
    await ask(
      f,
      f.owner,
      "补给",
      n === 1 ? /采到 .*普通甜浆果/ : /以前也采到过/,
    );
    console.log(
      "Verified harvest",
      n,
      "picked",
      m.forage?.picked,
      "cost",
      m.forage?.distance,
      "reused",
      m.forage?.reused,
    );
  }
  if (f.compare) {
    const before = await wait((s) => s.supplies.short === 0, "adequate stock");
    assert.equal(before.survival.rations.balance?.stock, 8);
    assert.equal(before.survival.rations.balance?.used, 0);
    command("tp lofii 0.5 69 4.5");
    await wait(
      (s) => s.world.at.z === 4 && s.world.at.x === 0,
      "closer to the chest",
    );
    command("clear lofii minecraft:sweet_berries");
    const after = await wait(
      (s) => s.supplies.last?.source === "chest" && s.supplies.stock === 4,
      "choose a closer eligible loaf",
    );
    assert.equal(attempts(after).length, 2);
    assert.equal(after.survival.rations.last?.count, 1);
    assert.equal(after.survival.rations.last?.stockAfter, 7);
    assert.equal(after.survival.rations.balance?.used, 1);
    assert.equal(after.world.inventory.bread, 4);
    assert.equal(
      Number(observer.bot.blockAt(new Vec3(0, 69, -4))?.getProperties().age),
      3,
    );
    console.log(
      "Both sources verified: two shorter berry trips, then one closer authorized loaf, 7 left in chest.",
    );
    return;
  }
  command("clear lofii minecraft:sweet_berries");
  await wait(
    (s) => s.supplies.stock === 3 && s.supplies.decision?.source === "wait",
    "quota-bound shortage",
  );
  await delay(4000);
  const held = await wait((s) => s.world.online, "online after budget");
  assert.equal(attempts(held).length, 2);
  assert.equal(held.supplies.stock, 3);
  assert.equal(
    Number(observer.bot.blockAt(new Vec3(0, 69, -4))?.getProperties().age),
    3,
  );
  console.log(
    "Foraging verified: obstructed first bush skipped, same-cost memory reused across restart, no third harvest.",
  );
}

export async function runSupplyTest(f: Fixture) {
  const { command, worker, wait } = f;
  for (const line of [
    "gamerule minecraft:spawn_mobs false",
    "gamerule minecraft:random_tick_speed 0",
    "setworldspawn 0 69 0",
    "fill -22 68 -22 22 68 22 minecraft:dirt",
    "fill -22 69 -22 22 75 22 minecraft:air",
    "tp TestOwner 0.5 69 2.5",
    "tp TestOther -4.5 69 5.5",
    "tp lofii 0.5 69 0.5",
    "clear lofii",
    "clear TestOwner",
    "clear TestOther",
    ...(f.compare
      ? [
          "setblock 0 69 6 minecraft:chest",
          "item replace block 0 69 6 container.1 with minecraft:bread 8",
        ]
      : []),
    ...(f.foraging
      ? [
          "fill -3 69 -1 -1 71 1 minecraft:stone",
          "fill -2 69 0 -2 71 0 minecraft:air",
          "setblock -2 69 0 " + ripe,
          "setblock 4 69 0 " + ripe,
          "give lofii minecraft:bread 3",
        ]
      : ["give lofii minecraft:sweet_berries 1"]),
    "say supply_ready",
  ])
    command(line);
  await f.until(
    () =>
      worker.messages.some((m) => m.includes("supply_ready")) &&
      worker.bot.inventory
        .items()
        .some((i) => i.name === (f.foraging ? "bread" : "sweet_berries")),
    "ready",
  );
  worker.bot.quit();
  await delay(650);
  // Reproduce a real drop which rolled past the far edge of the bush.
  // Move the existing stack before its pickup delay ends. Never add food.
  const drift = f.foraging && !f.compare;
  let moved = false;
  const scatter = (entity: Bot["entity"]) => {
    if (moved || entity.getDroppedItem()?.name !== "sweet_berries") return;
    moved = true;
    command(
      'execute as @e[type=minecraft:item,nbt={Item:{id:"minecraft:sweet_berries"}}] run data merge entity @s {Pos:[5.162d,69.0d,0.733d],Motion:[0.0d,0.0d,0.0d]}',
    );
  };
  if (drift) f.observer.bot.on("itemDrop", scatter);
  try {
    await f.start();
    await wait(
      (s) => s.session.state === "ready" && s.world.online,
      "worker authenticated",
    );
    if (drift)
      await f.until(
        () =>
          moved &&
          Object.values(f.observer.bot.entities).some(
            (e) =>
              e.name === "item" &&
              e.getDroppedItem()?.name === "sweet_berries" &&
              e.position.x > 5.1,
          ),
        "berry drop past the bush",
      );
  } finally {
    f.observer.bot.off("itemDrop", scatter);
  }
  if (f.foraging) await checkHarvest(f);
  else await checkHandoff(f);
}

async function checkHandoff(f: Fixture) {
  const { command, observer, until, wait } = f;
  let donor = f.owner;
  const history = join(f.dir, "mc-agent-orders", "handoffs");
  const unchanged = async () => {
    const s = await wait(
      (s) => s.session.state === "ready",
      "worker available",
    );
    assert.equal(s.supplies.stock, 1);
    assert.equal(s.world.inventory.bread ?? 0, 0);
    assert(!s.supplies.handoff.pending && !s.supplies.handoff.last);
    assert.deepEqual(await readdir(history), []);
  };
  const confirm = (code: string) => "确认递交 " + code;
  const invalid = async (code: string) =>
    ask(f, donor, confirm(code), /确认无效/);
  await wait(
    (s) => s.supplies.canMeet && s.supplies.short === 3,
    "3 missing servings",
  );
  await ask(f, donor, "补给", /递交 面包 3/);
  if (f.realModel) {
    await ask(
      f,
      donor,
      "我想把手里的普通面包当面交给你补充口粮，该怎么操作？",
      /递交 面包 3/,
    );
    await unchanged();
  }
  await hold(f, donor, "torch", 2);
  await ask(f, donor, "递交 火把", /没有收取/);
  await hold(f, donor, "bread", 6);
  await ask(f, donor, "递交 面包 4", /核对缺口/);
  await ask(f, donor, "递交 面包 0", /手持普通物品/);
  const cancelled = await offer(f, donor, "面包 2");
  await ask(f, donor, "取消递交", /已取消/);
  await invalid(cancelled);
  const wrong = await offer(f, donor, "面包 2");
  await invalid(wrong === "deadbeef" ? "feedface" : "deadbeef");
  await invalid(wrong);
  const swapped = await offer(f, donor, "面包 2");
  await hold(f, donor, "bread", 5);
  await invalid(swapped);
  await hold(f, donor, "bread", 6);
  const decorated = await offer(f, donor, "面包 2");
  command(
    'item replace entity TestOwner weapon.mainhand with minecraft:bread[minecraft:custom_name="Gift"] 6',
  );
  await delay(550);
  await invalid(decorated);
  await ask(f, donor, "递交 面包 2", /核对缺口/);
  command(
    "item replace entity TestOwner weapon.mainhand with minecraft:bread 6",
  );
  command("gamemode creative TestOwner");
  await delay(450);
  await ask(f, donor, "递交 面包 2", /核对缺口/);
  command("gamemode survival TestOwner");
  await delay(400);
  const blind = await offer(f, donor, "面包 2");
  command("fill -1 69 1 1 71 1 stone");
  await until(
    () => donor.bot.blockAt(new Vec3(0, 70, 1))?.name === "stone",
    "wall",
  );
  await invalid(blind);
  command("fill -1 69 1 1 71 1 air");
  await until(
    () => donor.bot.blockAt(new Vec3(0, 70, 1))?.name === "air",
    "wall gone",
  );
  const moved = await offer(f, donor, "面包 2");
  command("tp TestOwner 0.5 69 6.5");
  await until(() => donor.bot.entity.position.z > 6, "moved away");
  await invalid(moved);
  command("tp TestOwner 0.5 69 2.5");
  await until(() => donor.bot.entity.position.z < 3, "back");
  const inventory = await offer(f, donor, "面包 2");
  command("give lofii bread 2");
  await wait((s) => s.supplies.stock === 3, "changed inventory");
  await invalid(inventory);
  command("clear lofii minecraft:bread");
  await wait((s) => s.supplies.stock === 1, "inventory restored");
  const relog = await offer(f, donor, "面包 2");
  const left = new Promise<void>((resolve) =>
    donor.bot.once("end", () => resolve()),
  );
  donor.bot.quit();
  await left;
  await delay(550);
  donor = await f.rejoin();
  await invalid(relog);
  await until(() => donor.bot.heldItem?.count === 6, "donor stock after login");
  const stale = await offer(f, donor, "面包 2");
  await f.restart();
  await wait(
    (s) => s.session.state === "ready" && s.supplies.canMeet,
    "worker rejoined",
  );
  await invalid(stale);
  await unchanged();
  const expired = await offer(f, donor, "面包 2");
  await delay(30200);
  await invalid(expired);
  await unchanged();
  console.log(
    "Handoff refusals verified through relog, restart and real expiry. No debit or receipt.",
  );
  const first = await offer(f, donor, "面包 2");
  await ask(f, observer, confirm(first), /确认无效/);
  await unchanged();
  const receipt = ask(f, donor, confirm(first), /收到了你递交的2 个普通面包/);
  donor.bot.chat("/lofii " + confirm(first));
  await receipt;
  await until(() => donor.bot.heldItem?.count === 4, "only two loaves debited");
  const after = await wait(
    (s) => s.supplies.stock === 3 && !!s.supplies.handoff.last,
    "first receipt",
  );
  assert.equal(after.world.inventory.bread, 2);
  assert.equal(after.supplies.handoff.last?.count, 2);
  assert(!after.supplies.handoff.last?.recovered);
  assert.equal((await readdir(history)).length, 1);
  await ask(f, donor, "我的递交", /主手剩 4/);
  await ask(f, observer, "我的递交", /还没有/);
  await ask(f, donor, "递交 面包 2", /核对缺口/);
  const last = await offer(f, donor, "面包");
  const restore = f.disconnectAfterCommit();
  donor.bot.chat("/lofii " + confirm(last));
  await restore();
  const settled = await wait(
    (s) =>
      s.session.state === "ready" &&
      s.supplies.handoff.last?.recovered === true &&
      s.supplies.stock === 4,
    "receipt recovered after lost acknowledgment",
  );
  assert.equal(settled.supplies.handoff.last?.count, 1);
  assert(
    !settled.supplies.handoff.pending && !settled.supplies.handoff.blocked,
  );
  assert.equal(settled.world.inventory.bread, 3);
  assert.equal(settled.world.inventory.sweet_berries, 1);
  assert.equal(settled.goals.length, 0);
  await until(
    () => donor.bot.heldItem?.count === 3,
    "no duplicate after recovery",
  );
  await ask(f, donor, "我的递交", /主手剩 3/);
  if (f.realModel) {
    await ask(
      f,
      donor,
      "上一次我亲手递交给你的物资是什么？当时我手里还剩几件？",
      /主手剩 3/,
    );
    console.log("Real dialogue model verified both read-only supply intents.");
  }
  await ask(f, observer, "我的递交", /还没有/);
  await ask(f, observer, "补给", /4\/4/);
  await ask(f, donor, "递交 面包", /核对缺口/);
  assert(
    !observer.messages.some((m) =>
      /主手剩|确认递交 [a-f0-9]{8}|收到了你递交的/.test(m),
    ),
  );
  const files = await readdir(history);
  assert.equal(files.length, 2);
  for (const file of files) {
    const saved = JSON.parse(await readFile(join(history, file), "utf8"));
    assert.equal(saved.status, "received");
    const { terms, issuedAt } = saved;
    assert.equal(file, terms.id + ".json");
    assert.equal(saved.heldAfter, terms.held - terms.count);
    assert.equal(saved.after, terms.before + terms.count);
    assert.deepEqual(
      await f.send("handoff/receipt", { terms, issuedAt }),
      saved,
    );
    assert.deepEqual(
      await f.send("handoff/receive", { terms, issuedAt }),
      saved,
    );
    assert.deepEqual(
      await f.send("handoff/receive", { terms, issuedAt: issuedAt + 1 }),
      { status: "review" },
    );
  }
  await delay(700);
  assert.equal(donor.bot.heldItem?.count, 3);
  assert.equal((await readdir(history)).length, 2);
  console.log(
    "Handoff verified: two individual confirmations, 6 -> 3 in donor hand, 1 -> 4 servings, private history, single debit across lost acknowledgment and restart.",
  );
}
