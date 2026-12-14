import assert from "node:assert/strict";
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { setTimeout as delay } from "node:timers/promises";
import type { Goal, Pos } from "../packages/engine/contracts.ts";

type Session = { bot: Bot; messages: string[] };
type Event = { id: number; kind: string; detail: unknown };
type Order = { goal: Goal; events: Event[] };
type Fixture = {
  owner: Session;
  observer: Session;
  command: (line: string) => unknown;
  until: (ready: () => boolean, label: string, ms?: number) => Promise<void>;
  admin: (path: string) => Promise<unknown>;
  waitCheckpointExit: (id: string) => Promise<Order>;
  restartAgent: () => Promise<void>;
  reconnectObserver: () => Promise<Session>;
  realModel: boolean;
  interruptCommit: boolean;
  setModelOffline?: (offline: boolean) => Promise<void>;
};

const terminal = new Set(["failed", "paused", "cancelled"]);

async function poll<T>(
  sample: () => Promise<T>,
  ready: (value: T) => boolean,
  label: string,
  ms: number,
) {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await sample();
    if (ready(value)) return value;
    if (Date.now() >= deadline)
      throw Error(`${label}: ${JSON.stringify(value).slice(0, 2000)}`);
    await delay(125);
  }
}

export async function runShelter(f: Fixture) {
  const { owner, observer, command, until, admin } = f;
  const goals = () => admin("goals") as Promise<Goal[]>;
  const detail = (id: string) => admin("goals/" + id) as Promise<Order>;
  const request = "给我盖一间能从门口进出、里头有灯的小屋";
  const contents = [
    "clear lofii",
    "tp lofii -2.5 69 9.5",
    "give lofii minecraft:oak_planks 64",
    "give lofii minecraft:cobblestone 64",
    "give lofii minecraft:coal 2",
    "give lofii minecraft:wooden_pickaxe 1",
    "setblock 8 69 -6 minecraft:crafting_table",
    "fill -16 69 10 -10 69 10 minecraft:oak_log",
    "fill -16 69 12 -10 69 12 minecraft:stone",
    "say shelter_fixture_ready",
  ];
  for (const line of contents) command(line);
  await until(
    () => owner.messages.some((line) => line.includes("shelter_fixture_ready")),
    "shelter fixture stocked",
  );
  const observerStart = observer.messages.length;
  observer.bot.chat("/lofii " + request);
  await until(
    () =>
      observer.messages
        .slice(observerStart)
        .some(
          (line) =>
            line.includes("无法使用委托服务") ||
            line.includes("已授权职责") ||
            line.includes("权限"),
        ),
    "non-administrator cannot submit a shelter",
  );
  const before = new Set((await goals()).map((goal) => goal.id));
  const ownerStart = owner.messages.length;
  owner.bot.chat("/lofii " + request);
  const snapshot = await poll(
    goals,
    (list) => list.some((goal) => goal.shelter && !before.has(goal.id)),
    "authenticated administrator shelter accepted",
    15_000,
  );
  const accepted = snapshot.find(
    (goal) => goal.shelter && !before.has(goal.id),
  )!;
  const number = accepted.shelter!.number;
  const tag = "#" + number;
  await until(
    () => owner.messages.slice(ownerStart).some((line) => line.includes(tag)),
    "private shelter acknowledgement",
  );
  assert(
    !observer.messages
      .slice(observerStart)
      .some((line) => line.startsWith(tag + " ")),
  );

  const first = await poll(
    () => detail(accepted.id),
    ({ goal }) => {
      assert(!terminal.has(goal.state), JSON.stringify(goal));
      return Boolean(goal.shelter?.plan);
    },
    "first shelter proposal accepted",
    70_000,
  );
  const initial = first.goal.shelter!.plan!.site.anchor;
  assert.equal(
    first.goal.shelter!.started,
    false,
    "alter the site before the first body write",
  );
  await f.setModelOffline?.(true);
  command(`setblock ${initial.x} ${initial.y} ${initial.z} minecraft:stone`);
  const protectedCell = new Vec3(initial.x, initial.y, initial.z);

  if (f.setModelOffline) {
    const paused = await poll(
      () => detail(accepted.id),
      ({ goal }) =>
        goal.state === "paused" && goal.shelter?.waiting === "model",
      "the outdated plan cannot start building while the model is unavailable",
      25_000,
    );
    assert.equal(paused.goal.shelter!.built.length, 0);
    await f.setModelOffline(false);
  }

  const revivedAt = await f.waitCheckpointExit(accepted.id);
  assert.equal(revivedAt.goal.state, "running");
  const firstBlock = revivedAt.goal.shelter!;
  assert.equal(firstBlock.built.length, f.interruptCommit ? 0 : 1);
  if (f.interruptCommit) {
    assert.equal(firstBlock.pending?.action.id, "placeBlock");
    assert.equal(
      revivedAt.events.filter(
        (event) =>
          event.kind === "shelter.action" &&
          (event.detail as { action: { id: string } }).action.id ===
            "placeBlock",
      ).length,
      0,
    );
  } else assert.equal(firstBlock.pending, undefined);
  assert.equal(revivedAt.goal.shelter!.number, number);
  assert.notDeepEqual(revivedAt.goal.shelter!.plan!.site.anchor, initial);
  assert(
    revivedAt.events.filter((event) => event.kind === "shelter.observation")
      .length >= 2,
  );
  assert(
    revivedAt.events.filter((event) => event.kind === "shelter.plan").length >=
      2,
  );
  for (const event of revivedAt.events.filter(
    (value) => value.kind === "shelter.plan",
  )) {
    const { model } = event.detail as { model?: string };
    assert(
      model &&
        (f.realModel
          ? model !== "shelter-fixture"
          : model === "shelter-fixture"),
    );
  }
  const newSite = revivedAt.goal.shelter!.plan!.site.anchor;

  await f.setModelOffline?.(true);
  await f.restartAgent();
  const preKick = await poll(
    () => detail(accepted.id),
    ({ goal }) =>
      goal.state === "running" && Boolean(goal.shelter?.built.length),
    "Agent resumed from the verified checkpoint before testing game-only disconnect",
    30_000,
  );
  const torches = (events: Event[]) =>
    events.filter((event) => {
      if (event.kind !== "shelter.action") return false;
      const { action } = event.detail as {
        action: { id: string; args: { item?: string } };
      };
      return action.id === "placeBlock" && action.args.item === "torch";
    });
  assert.equal(torches(preKick.events).length, 1);
  assert.equal(
    (torches(preKick.events)[0].detail as { recovered: boolean }).recovered,
    f.interruptCommit,
  );
  assert.equal(
    preKick.goal.shelter?.built.filter((block) => block.item === "torch")
      .length,
    1,
  );
  console.log(
    "First torch reconciled once",
    f.interruptCommit ? "after transaction rollback" : "after commit",
  );
  command("kick lofii shelter_fixture_game_disconnect");
  await poll(
    () => detail(accepted.id),
    ({ events }) =>
      events.some(
        (event) =>
          event.id > (preKick.events[0]?.id ?? 0) &&
          event.kind === "goal.queued" &&
          (event.detail as { reason?: string }).reason ===
            "Waiting for reconnection",
      ),
    "separate game connection loss requeued the original shelter",
    25_000,
  );
  const finished = await poll(
    () => detail(accepted.id),
    ({ goal }) => {
      assert(!terminal.has(goal.state), JSON.stringify(goal));
      return goal.state === "succeeded";
    },
    "verified shelter completed after Agent restart",
    180_000,
  );
  await f.setModelOffline?.(false);
  assert.deepEqual(finished.goal.shelter!.plan!.site.anchor, newSite);
  assert.equal(finished.goal.shelter!.built.length, 57);
  assert.equal(
    finished.goal.shelter!.built.filter((cell) => cell.item === "torch").length,
    1,
  );
  assert(!finished.goal.shelter!.pending && !finished.goal.actionCheckpoint);
  assert.equal(finished.goal.shelter!.number, number);
  assert.equal(
    observer.bot.blockAt(protectedCell)?.name,
    "stone",
    "the discarded site's obstacle remains",
  );
  assert.equal(
    (await goals()).filter((goal) => goal.shelter && !before.has(goal.id))
      .length,
    1,
  );
  await until(
    () =>
      owner.messages
        .slice(ownerStart)
        .some((line) => line.includes(tag) && line.includes("已完成")),
    "private shelter completion",
  );
  const ownerQuery = owner.messages.length;
  owner.bot.chat("/lofii 查单 " + tag);
  const coordinates = `(${newSite.x}, ${newSite.y}, ${newSite.z})`;
  await until(
    () =>
      owner.messages
        .slice(ownerQuery)
        .some(
          (line) =>
            line.includes(tag) &&
            line.includes("已完成") &&
            line.includes(coordinates),
        ),
    "the original owner can query the completed shelter and its position",
  );
  assert(
    !observer.messages
      .slice(observerStart)
      .some((line) => line.startsWith(tag + " ")),
  );

  // Test ownership separately while the observer is also an authenticated admin.
  command("op " + observer.bot.username);
  await delay(250);
  const observerQuery = observer.messages.length;
  observer.bot.chat("/lofii 查单 " + tag);
  await until(
    () =>
      observer.messages
        .slice(observerQuery)
        .some((line) => line.includes("找不到可查看的委托")),
    "another administrator cannot inspect a shelter",
  );
  command("deop " + observer.bot.username);
  // Refresh world data so the independent verifier receives authoritative
  // chunk lighting even if the client missed a dynamic light update.
  const inspection = await f.reconnectObserver();
  await verifyActualRoom(inspection.bot, newSite, command, until);

  console.log(
    `v0.4 shelter ${f.realModel ? "real model" : "controlled model"}: private one-request delivery, changed-site plan, original order resumed after restart, independent player verified doors and artificial light`,
  );
}

export async function verifyActualRoom(
  bot: Bot,
  anchor: Pos,
  command: Fixture["command"],
  until: Fixture["until"],
) {
  const start = new Vec3(anchor.x, anchor.y, anchor.z);
  const center = start.offset(2, 0, 2);
  await until(
    () =>
      bot.blockAt(center) !== null &&
      bot.blockAt(start.offset(4, 2, 4)) !== null,
    "the verifier received the shelter chunks",
  );
  const doorways: { at: Vec3; outward: Vec3 }[] = [];
  for (let x = 0; x < 5; x++) {
    for (let z = 0; z < 5; z++) {
      const foot = start.offset(x, 0, z);
      const side = x === 0 || x === 4 || z === 0 || z === 4;
      assert.equal(
        bot.blockAt(foot.offset(0, 2, 0))?.boundingBox,
        "block",
        `roof at ${foot}`,
      );
      if (!side) continue;
      const bottom = bot.blockAt(foot);
      const top = bot.blockAt(foot.offset(0, 1, 0));
      if (bottom?.name === "oak_door") {
        assert.equal(top?.name, "oak_door");
        assert.equal(bottom.getProperties().half, "lower");
        assert.equal(top.getProperties().half, "upper");
        assert(
          x === 2 || z === 2,
          "the entrance must be on one side of the shelter",
        );
        doorways.push({
          at: foot,
          outward: new Vec3(
            x === 0 ? -1 : x === 4 ? 1 : 0,
            0,
            z === 0 ? -1 : z === 4 ? 1 : 0,
          ),
        });
      } else {
        assert.equal(bottom?.boundingBox, "block", `lower wall at ${foot}`);
        assert.equal(top?.boundingBox, "block", `upper wall at ${foot}`);
      }
    }
  }
  assert.equal(doorways.length, 1);
  const { at: door, outward } = doorways[0];
  const outside = door.plus(outward);
  const inside = door.minus(outward);
  assert.equal(
    bot.blockAt(center)?.boundingBox,
    "empty",
    "there is a place for a player to stand inside",
  );
  assert.equal(
    bot.blockAt(center.offset(0, 1, 0))?.boundingBox,
    "empty",
    "interior has headroom",
  );
  // Fabric's light update is not represented in the verifier's Mineflayer
  // chunk cache for this protocol. Read the server's actual light predicate
  // at midnight, when skylight cannot meet the threshold by itself.
  const marker = "shelter_fixture_interior_brightness_verified";
  let lit = false;
  const onMessage = (line: string) => {
    if (line.includes(marker)) lit = true;
  };
  bot.on("messagestr", onMessage);
  try {
    command("time set midnight");
    await delay(200);
    command(
      `execute positioned ${center.x} ${center.y} ${center.z} if predicate {condition:"minecraft:location_check",predicate:{light:{light:{min:10}}}} run say ${marker}`,
    );
    await until(
      () => lit,
      "server verified interior artificial light at midnight",
      10_000,
    );
  } finally {
    bot.removeListener("messagestr", onMessage);
  }

  command(
    `tp ${bot.username} ${outside.x + 0.5} ${outside.y} ${outside.z + 0.5}`,
  );
  await until(
    () => bot.entity.position.floored().equals(outside),
    "observer starts outside the entrance",
  );

  async function setDoor(wanted: boolean) {
    const block = bot.blockAt(door);
    assert(block && block.name === "oak_door");
    if (block.getProperties().open !== wanted) await bot.activateBlock(block);
    await until(
      () => bot.blockAt(door)?.getProperties().open === wanted,
      wanted ? "door opens" : "door closes",
    );
  }
  async function walk(at: Vec3) {
    await bot.lookAt(at.offset(0.5, 1.6, 0.5), true);
    bot.setControlState("forward", true);
    try {
      await until(
        () => bot.entity.position.floored().equals(at),
        `walk to ${at}`,
        10_000,
      );
    } finally {
      bot.setControlState("forward", false);
    }
    await bot.waitForTicks(3);
  }
  await setDoor(false);
  await setDoor(true);
  await walk(inside);
  await setDoor(false);
  await setDoor(true);
  await walk(outside);
  await setDoor(false);
}
