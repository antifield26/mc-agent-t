import mineflayer, { type Bot } from "mineflayer";
import mcData from "minecraft-data";
import protocol from "minecraft-protocol";
import pf from "mineflayer-pathfinder";
import { Vec3 } from "vec3";
import { setTimeout as delay } from "node:timers/promises";
import {
  GameEvents,
  distance,
  foods,
  hungerRestored,
  initialWorld,
  same,
  stationReach,
  inside,
  isAir,
  doorFacing,
  type Action,
  type ActionObservation,
  type BeforeWrite,
  type BerryPickup,
  type DoorObservation,
  type HostileSight,
  type MinecraftAdapter,
  type Pos,
  type World,
  type Zone,
} from "../contracts.ts";
import type { Config } from "../config.ts";
import {
  clearShelterBlock,
  harvestBlock,
  plainFood,
  plainStack,
  placeBlock,
} from "./block-actions.ts";
import { recipes } from "../cognition/recipes.ts";
import { nearbySupply } from "./nearby-supply.ts";
import { leaveCorner } from "./leave-corner.ts";
import { GardenSurvey } from "./garden-survey.ts";
import { trackCraftResult } from "./craft-result.ts";
import { easyAuthLogin } from "./easyauth.ts";
import { burning, hostileMob, careLimits } from "../cognition/survival.ts";
const pos = (p: Pos) => ({
  x: Math.floor(p.x),
  y: Math.floor(p.y),
  z: Math.floor(p.z),
});
const vec = (p: Pos) => new Vec3(p.x, p.y, p.z);

// Mineflayer updates the player's eyeHeight with posture, but only supplies
// the mob's body height. Fabric admits ordinary, size-zero phantoms only.
function phantomVisible(b: Bot, target: Bot["entity"]): boolean | undefined {
  const eye = "eyeHeight" in b.entity && b.entity.eyeHeight;
  if (
    typeof eye !== "number" ||
    !(eye > 0 && eye <= b.entity.height) ||
    target.height !== 0.5
  )
    return;
  const from = b.entity.position.offset(0, Math.fround(eye), 0);
  const to = target.position.offset(0, Math.fround(0.175), 0);
  const length = from.distanceTo(to);
  if (!Number.isFinite(length) || length <= 0) return;
  const game = b.game as Bot["game"] & { minY: number; height: number };
  if (
    !game ||
    !(
      Math.min(from.y, to.y) >= game.minY &&
      Math.max(from.y, to.y) < game.minY + game.height
    )
  )
    return;
  // Prismarine WorldSync.raycast silently skips missing columns. Check the
  // entire bounding rectangle (at most three chunks across) synchronously.
  const cx = Math.floor(Math.min(from.x, to.x) / 16),
    cz = Math.floor(Math.min(from.z, to.z) / 16);
  const width = Math.floor(Math.max(from.x, to.x) / 16) - cx,
    depth = Math.floor(Math.max(from.z, to.z) / 16) - cz;
  try {
    for (let i = 0; i <= width; i++)
      for (let j = 0; j <= depth; j++)
        if (!b.world.getColumn(cx + i, cz + j)) return;
    const hit = b.world.raycast(
      from,
      to.minus(from).scaled(1 / length),
      length,
    );
    if (hit === null) return true;
    if (hit?.intersect) return false;
  } catch {
    // The world can be incomplete on the first login frame.
    return;
  }
}

// A partial path is centred in-place by mineflayer-pathfinder. The next
// slice tests that same node again. Accept only the original cell or its
// exact centre. Actual arrival still needs a separate position check.
class AdjacentGoal extends pf.goals.GoalBlock {
  override isEnd(node: Pos) {
    return (
      node.y === this.y &&
      ((node.x === this.x && node.z === this.z) ||
        (node.x === this.x + 0.5 && node.z === this.z + 0.5))
    );
  }
}
function cardinalOnly(careful: boolean, zone?: Zone) {
  return careful || !!zone?.circle;
}
function walkingRules(bot: mineflayer.Bot, careful = false, zone?: Zone) {
  const moves = new pf.Movements(bot);
  moves.canDig = false;
  moves.allow1by1towers = false;
  moves.canOpenDoors = false;
  moves.scafoldingBlocks = [];
  moves.allowParkour = false;
  if (careful) moves.allowSprinting = false;
  // With digging disabled, safeOrBreak rejects a descent through any
  // non-passable floor. Check that first, before the pathfinder scans for
  // a landing all the way through a cave (or the void) below the floor.
  const drop = moves.getMoveDropDown.bind(moves);
  moves.getMoveDropDown = (node, dir, neighbors) => {
    if (moves.canDig || moves.getBlock(vec(node), dir.x, -1, dir.z).safe)
      drop(node, dir, neighbors);
  };
  const down = moves.getMoveDown.bind(moves);
  moves.getMoveDown = (node, neighbors) => {
    if (moves.canDig || moves.getBlock(vec(node), 0, -1, 0).safe)
      down(node, neighbors);
  };
  // Cardinal paths avoid clipping a workstation or chest corner on the return trip.
  if (cardinalOnly(careful, zone)) moves.getMoveDiagonal = () => {};
  else {
    // The library permits a diagonal if either side is open. With a solid
    // side at foot level this can steer the player straight into its edge.
    const diagonal = moves.getMoveDiagonal.bind(moves);
    moves.getMoveDiagonal = (node, dir, neighbors) => {
      if (
        moves.getBlock(vec(node), dir.x, 0, 0).safe &&
        moves.getBlock(vec(node), 0, 0, dir.z).safe
      )
        diagonal(node, dir, neighbors);
    };
  }
  if (zone?.circle) {
    const neighbours = moves.getNeighbors.bind(moves);
    moves.getNeighbors = (node) =>
      neighbours(node).filter((n) =>
        inside(n, zone, String(bot.game.dimension)),
      );
  }
  return moves;
}
const tracked = [
  "oak_log",
  "stone",
  "coal_ore",
  "iron_ore",
  "crafting_table",
  "furnace",
  "lava",
  "fire",
  "soul_fire",
  "sweet_berry_bush",
];
// Compile Mineflayer's packet formats before a timed login. No client, socket,
// credentials or world state are involved. The protocol cache is per version.
function prepareFarmProtocol(version: string) {
  const { HANDSHAKING, LOGIN, CONFIGURATION, PLAY } = protocol.states;
  const phases = [HANDSHAKING, LOGIN, PLAY];
  if (mcData(version).supportFeature("hasConfigurationState"))
    phases.push(CONFIGURATION);
  for (const state of phases) {
    const options = { version, state, customPackets: undefined };
    protocol.createSerializer(options).destroy();
    protocol.createDeserializer(options).destroy();
  }
}

export class MineflayerAdapter implements MinecraftAdapter {
  mode = "minecraft" as const;
  events = new GameEvents();
  private bot?: Bot;
  private cfg: Config;
  private live = false;
  private closing = true;
  private timer?: NodeJS.Timeout;
  private backoff = 1000;
  private stamp = 0;
  mayReconnect?: () => boolean;
  private lastDanger = false;
  private lastInventoryReconnect = 0;
  private readonly gardenSurvey = new GardenSurvey();
  reconcileInventory() {
    const b = this.bot;
    if (!b || !this.live || Date.now() - this.lastInventoryReconnect <= 60000)
      return;
    this.lastInventoryReconnect = Date.now();
    this.live = false;
    this.events.emit("disconnect", "Reconciling inventory with the server");
    b.end("Inventory reconciliation");
  }
  constructor(cfg: Config) {
    const versions = mcData.versions.pc,
      selected = versions.find((v) => v.minecraftVersion === cfg.MC_VERSION);
    if (
      !selected ||
      !versions.some(
        (v) =>
          v.version === selected.version &&
          mineflayer.testedVersions.includes(v.minecraftVersion),
      )
    )
      throw Error("Unsupported Java protocol version " + cfg.MC_VERSION);
    if (cfg.farmShift) prepareFarmProtocol(cfg.MC_VERSION);
    this.cfg = cfg;
  }
  start() {
    if (!this.closing) return;
    this.closing = false;
    this.connect();
  }
  private connect() {
    const c = this.cfg,
      b = mineflayer.createBot({
        host: c.MC_HOST,
        port: c.MC_PORT,
        username: c.MC_USERNAME,
        version: c.MC_VERSION,
        auth: c.MC_AUTH,
        profilesFolder: "data/auth",
        onMsaCode: ({ verification_uri, user_code }) => {
          if (!process.stderr.isTTY) {
            this.events.emit(
              "fault",
              "Microsoft sign-in requires an interactive terminal for the first login",
            );
            return;
          }
          process.stderr.write(
            "Microsoft sign-in: " + verification_uri + "  " + user_code + "\n",
          );
        },
        hideErrors: true,
        logErrors: false,
      });
    this.bot = b;
    const current = () => this.bot === b && !this.closing;
    const authenticate =
      c.MC_LOGIN_PASSWORD &&
      easyAuthLogin(
        c.MC_LOGIN_PASSWORD,
        (command) => b.chat(command),
        (state) => {
          if (!current()) return;
          this.events.emit("authentication", state);
          if (state === "rejected") {
            this.closing = true;
            b.end("EasyAuth rejected login");
          }
        },
      );
    b.loadPlugin(pf.pathfinder);
    let generation = 0;
    b.on("spawn", async () => {
      if (!current()) return;
      const session = ++generation;
      try {
        await b.waitForChunksToLoad();
      } catch {
        if (this.bot !== b || this.closing || session !== generation) return;
        if (!b.blockAt(b.entity.position, false)) {
          b.end("Spawn chunk unavailable");
          return;
        }
        this.events.emit(
          "fault",
          "Partial chunk load; using available observations",
        );
      }
      if (this.bot !== b || this.closing || session !== generation) return;
      b.pathfinder.setMovements(
        walkingRules(b, c.sessionMode === "dynamic", c.zone),
      );
      this.lastDanger = false;
      this.live = true;
      this.backoff = 1000;
      this.stamp++;
      this.events.emit("ready");
    });
    b.on("death", () => {
      if (!current()) return;
      this.live = false;
      this.events.emit("hazard");
    });
    b.on("respawn", () => {
      if (!current()) return;
      generation++;
      this.live = false;
      this.stamp++;
      this.events.emit("disconnect", "Dimension or respawn transition");
    });
    let lastCell: Pos | undefined;
    b.on("physicsTick", () => {
      if (!current()) return;
      if (this.live && c.patrol) {
        const at = pos(b.entity.position);
        if (!lastCell || distance(lastCell, at) > 0) {
          lastCell = at;
          this.events.emit("walked", at, b.game.dimension);
        }
      }
      this.stamp++;
      if (!this.live || this.stamp % 5) return;
      const danger =
        this.risk(b) ||
        (c.SELF_CARE &&
          Object.values(b.entities).some(
            (e) =>
              hostileMob(e.type, e.name) &&
              distance(pos(e.position), pos(b.entity.position)) <=
                careLimits.warning,
          ));
      if (danger && !this.lastDanger) this.events.emit("hazard");
      this.lastDanger = danger;
    });
    b.on(
      "messagestr",
      (line, kind, _json, uuid?: string, verified?: boolean) => {
        if (!current()) return;
        if (authenticate) authenticate(line, kind, _json.json);
        if (kind !== "chat") return;
        const parts = /^<([A-Za-z0-9_]{1,16})> (.{1,256})$/u.exec(line);
        if (!parts || parts[1] === b.username) return;
        const matches = !!uuid && b.players[parts[1]]?.uuid === uuid;
        this.events.emit("chat", {
          player: parts[1],
          text: parts[2],
          uuid,
          verified: verified === true && matches,
        });
      },
    );
    b.on("kicked", (reason) => {
      if (!current()) return;
      // Some protocol versions send a JSON string, others send an NBT component.
      const detail =
        typeof reason === "string"
          ? reason
          : JSON.stringify(reason, (_, value) =>
              typeof value === "bigint" ? value.toString() : value,
            );
      const denied =
        /not_whitelisted|not whitelisted|banned|duplicate_login|logged in from another location|unverified_username|invalid session|authentication time has expired|easyauth\.(?:timeExpired|loginTriesExceeded|wrongPassword)|too many login attempts|incorrect password/i.test(
          detail ?? "",
        );
      if (denied) this.closing = true;
      this.events.emit(
        "fault",
        denied
          ? "Login refused by server policy or duplicate session; reconnect suspended until restart"
          : "Server ended the session",
      );
    });
    b.on("error", (e) => {
      if (!current()) return;
      this.events.emit("fault", "Minecraft connection error (" + e.name + ")");
    });
    b.once("end", () => {
      if (this.bot !== b) return;
      this.live = false;
      this.bot = undefined;
      this.events.emit("disconnect", "Minecraft disconnected");
      if (!this.closing) {
        const retry = () => {
          if (this.closing) return;
          if (this.mayReconnect?.() ?? true) this.connect();
          else this.timer = setTimeout(retry, 500);
        };
        this.timer = setTimeout(retry, this.backoff);
        this.backoff = Math.min(30000, this.backoff * 2);
      }
    });
  }
  close() {
    this.closing = true;
    clearTimeout(this.timer);
    this.stop();
    this.bot?.end("Agent shutdown");
    this.bot = undefined;
    this.live = false;
  }
  stop() {
    this.gardenSurvey.clear();
    const b = this.bot;
    if (!b || !this.live) return;
    b.pathfinder.setGoal(null);
    b.clearControlStates();
    if (b.targetDigBlock) b.stopDigging();
    if (b.usingHeldItem) b.deactivateItem();
  }
  stationInReach(at: Pos) {
    const feet = this.bot?.entity?.position;
    return !!(this.live && feet && distance(at, feet) <= stationReach);
  }
  tracksCreeper(id: number, at: Pos) {
    const e = this.bot?.entities[id];
    return !!(
      this.live &&
      e &&
      e.id === id &&
      e.type !== "player" &&
      e.name === "creeper" &&
      distance(pos(e.position), at) === 0
    );
  }
  hostileSight(): HostileSight[] | undefined {
    const b = this.bot;
    if (!this.live || !b?.entity) return;
    const origin = b.entity.position;
    return Object.values(b.entities)
      .filter((e) => hostileMob(e.type, e.name))
      .map((e) => {
        const sight: HostileSight = {
          entity: e.id,
          phantom: e.name === "phantom",
          range: distance(origin, e.position),
          height: e.position.y - origin.y,
        };
        if (
          this.cfg.farmShift?.phantomRecheck &&
          sight.phantom &&
          sight.range <= 32
        )
          sight.visible = phantomVisible(b, e);
        return sight;
      })
      .filter((e) => !(e.range > 32));
  }
  settled() {
    const entity = this.bot?.entity;
    return (
      !!entity &&
      !!entity.onGround &&
      Math.hypot(entity.velocity.x, entity.velocity.z) < 0.015
    );
  }
  private risk(b: Bot) {
    return (
      b.health <= 6 ||
      Object.values(b.entities).some(
        (e) =>
          hostileMob(e.type, e.name) &&
          distance(e.position, b.entity.position) < 7,
      ) ||
      burning.has(b.blockAt(b.entity.position)?.name ?? "")
    );
  }
  blockAt(at: Pos) {
    return this.live ? (this.bot?.blockAt(vec(at), false)?.name ?? null) : null;
  }
  gardenSources(block: "short_grass" | "oak_log" | "water", zone: Zone) {
    return this.live && this.bot
      ? this.gardenSurvey.read(this.bot, zone, block)
      : [];
  }
  ripeBerry(at: Pos) {
    const block = this.live ? this.bot?.blockAt(vec(at), false) : null;
    return (
      block?.name === "sweet_berry_bush" &&
      Number(block.getProperties().age) >= 2
    );
  }
  berryRoom() {
    const bag = this.bot?.inventory;
    return (
      !!this.live &&
      !!bag &&
      (bag.emptySlotCount() > 0 ||
        bag
          .items()
          .some(
            (i) =>
              i.name === "sweet_berries" &&
              plainFood(i) &&
              i.count < i.stackSize,
          ))
    );
  }
  lightAt(at: Pos) {
    const bot = this.bot;
    const block = this.live ? bot?.blockAt(vec(at), false) : undefined;
    if (!block || !bot) return null;
    // A newly placed source can precede propagated light in the client chunk.
    return Math.max(
      block.light ?? 0,
      bot.registry.blocks[block.type]?.emitLight ?? 0,
    );
  }
  doorAt(at: Pos): DoorObservation | null {
    const block = this.live ? this.bot?.blockAt(vec(at), false) : undefined;
    if (block?.name !== "oak_door") return null;
    const { facing, half, open, hinge } = block.getProperties();
    const parsedFacing = doorFacing.safeParse(facing);
    if (
      !parsedFacing.success ||
      (half !== "lower" && half !== "upper") ||
      typeof open !== "boolean" ||
      (hinge !== "left" && hinge !== "right")
    )
      return null;
    return { facing: parsedFacing.data, half, open, hinge };
  }
  observedPath(at: Pos, collect: boolean, exact = false, timeoutMs = 55) {
    const bot = this.bot;
    if (!bot || !this.live) return;
    const target = vec(at);
    const goal = collect
      ? new pf.goals.GoalLookAtBlock(target, bot.world, { reach: 4 })
      : exact
        ? new pf.goals.GoalBlock(at.x, at.y, at.z)
        : new pf.goals.GoalNear(at.x, at.y, at.z, 1);
    const careful = this.cfg.sessionMode === "dynamic";
    if (cardinalOnly(careful, this.cfg.zone)) {
      // Diagonal distance makes A* expand most of a rectangle on an open
      // field. We need a witness, not a shortest path. Prefer nearer nodes
      // on ties, without overriding isEnd (including reach and raycast).
      goal.heuristic = (node) => {
        const dy = node.y - target.y;
        const d =
          Math.abs(node.x - target.x) +
          Math.abs(node.z - target.z) +
          Math.abs(collect && dy < 0 ? dy + 1 : dy);
        return d + d / (4 * (1 + d));
      };
    }
    // A separate movement instance keeps this probe from changing the live path.
    const search = bot.pathfinder.getPathFromTo(
      walkingRules(bot, careful, this.cfg.zone),
      bot.entity.position,
      goal,
      {
        timeout: timeoutMs,
        tickTimeout: 25,
        optimizePath: false,
      },
    );
    for (const { result } of search) {
      if (result.status === "success")
        return JSON.stringify(result.path.map(pos));
    }
  }
  find(
    block: string,
    zone?: Zone,
    skip: Pos[] = [],
    accept?: (at: Pos) => boolean,
  ) {
    const b = this.bot;
    if (!this.live || !b) return;
    const t = b.registry.blocksByName[block];
    if (!t) return;
    if (
      this.cfg.pilot &&
      zone &&
      accept &&
      (block === "oak_log" ||
        block === "coal_ore" ||
        block === "crafting_table")
    )
      return nearbySupply(b, t.id, zone, skip, accept);
    const found = b.findBlock({
      matching: t.id,
      maxDistance: 32,
      useExtraInfo:
        zone || skip.length || accept
          ? (bl) =>
              !!bl &&
              (!zone || inside(bl.position, zone, b.game.dimension)) &&
              !skip.some((p) => distance(p, bl.position) === 0) &&
              (!accept || accept(bl.position))
          : false,
    });
    return found ? pos(found.position) : undefined;
  }
  snapshot(): World {
    const w = initialWorld(this.cfg.world),
      b = this.bot;
    if (!this.live || !b) return w;
    const blocks: World["blocks"] = [];
    const heat: Pos[] = [];
    const seen = new Set<string>();
    const origin = b.entity.position.floored();
    for (let radius = 0; radius <= 5; radius++)
      for (let x = -radius; x <= radius; x++)
        for (let z = -radius; z <= radius; z++) {
          if (Math.max(Math.abs(x), Math.abs(z)) !== radius) continue;
          for (let y = -2; y <= 3; y++) {
            const at = origin.offset(x, y, z),
              block = b.blockAt(at, false);
            if (block && burning.has(block.name)) heat.push(pos(at));
            if (
              block &&
              tracked.includes(block.name) &&
              !seen.has(block.name)
            ) {
              seen.add(block.name);
              blocks.push({ name: block.name, at: pos(at) });
            }
          }
        }
    const nearby = Object.values(b.entities)
      .filter(
        (e) => e !== b.entity && distance(e.position, b.entity.position) <= 32,
      )
      .sort(
        (a, c) =>
          distance(a.position, b.entity.position) -
          distance(c.position, b.entity.position),
      );
    const hostiles = nearby
      .filter((e) => hostileMob(e.type, e.name))
      .map((e) => pos(e.position));
    const entities = nearby.slice(0, 64).map((e) => ({
      name: e.username ?? e.name ?? "unknown",
      at: pos(e.position),
      kind: e.type,
    }));
    const inventory: Record<string, number> = {};
    const edible: Record<string, number> = {};
    for (const item of b.inventory.items()) {
      inventory[item.name] = (inventory[item.name] ?? 0) + item.count;
      if (plainFood(item))
        edible[item.name] = (edible[item.name] ?? 0) + item.count;
    }
    const equipment: Record<string, string> = {};
    for (const slot of ["head", "torso", "legs", "feet", "off-hand"]) {
      const item = b.inventory.slots[b.getEquipmentDestSlot(slot)];
      if (item) equipment[slot] = item.name;
    }
    if (b.heldItem) equipment.hand = b.heldItem.name;
    return {
      ...w,
      online: true,
      username: b.username,
      at: pos(b.entity.position),
      dimension: b.game.dimension,
      health: b.health,
      food: b.food,
      time: b.time.timeOfDay,
      rain: b.isRaining,
      entities,
      inventory,
      edible,
      equipment,
      blocks,
      danger: this.risk(b),
      hostiles,
      hazards: [...heat, ...hostiles],
      version: this.stamp,
      observedAt: Date.now(),
    };
  }
  async act(
    a: Action,
    signal: AbortSignal,
    shelterPlacement = false,
    beforeWrite?: BeforeWrite,
    approached = false,
    pickup?: BerryPickup,
  ) {
    const b = this.bot;
    if (!b || !this.live) throw Error("Offline");
    signal.throwIfAborted();
    // Mineflayer inventory/window operations cannot all be interrupted. Disconnect the
    // session on abort so late acknowledgements cannot act on the next goal.
    const abort = () => {
      this.stop();
      if (
        ![
          "followPlayer",
          "moveTo",
          "collectBlock",
          "placeBlock",
          "clearShelterBlock",
        ].includes(a.id)
      ) {
        this.live = false;
        b.end("Action interrupted");
      }
    };
    signal.addEventListener("abort", abort, { once: true });
    const go = async (at: Pos, r: number) => {
      await b.pathfinder.goto(new pf.goals.GoalNear(at.x, at.y, at.z, r));
      signal.throwIfAborted();
    };
    const carriedBefore = new Set(b.inventory.items().map((item) => item.name));
    const equip = async (item: string) => {
      if (b.heldItem?.name === item) return;
      const stack = b.inventory.items().find((i) => i.name === item);
      if (!stack) {
        // A table close or hotbar swap can leave the client with an old slot map.
        // Reconnect for a fresh server inventory before the journal decides to retry.
        if (carriedBefore.has(item)) this.reconcileInventory();
        throw Error("Missing " + item);
      }
      await b.equip(stack, "hand");
      signal.throwIfAborted();
      await until(() => b.heldItem?.name === item, 1000);
    };
    const count = (item: string) =>
      b.inventory
        .items()
        .filter((i) => i.name === item)
        .reduce((n, i) => n + i.count, 0);
    const until = async (ok: () => boolean, ms: number) => {
      const end = Date.now() + ms;
      while (!ok()) {
        signal.throwIfAborted();
        if (!this.live || this.bot !== b || Date.now() > end)
          throw Error("Server state did not confirm " + a.id);
        await delay(75, undefined, { signal });
      }
    };
    try {
      switch (a.id) {
        case "moveTo": {
          const start = pos(b.entity.position),
            target = a.args.at;
          if (
            a.args.adjacentOnly &&
            (Math.abs(start.y - target.y) > 1 ||
              Math.abs(start.x - target.x) + Math.abs(start.z - target.z) !== 1)
          )
            throw Error("复查步超出已确认路段");
          const entity = b.entity,
            dimensionAtStart = b.game.dimension;
          const current = () =>
            this.live &&
            this.bot === b &&
            b.entity === entity &&
            b.game.dimension === dimensionAtStart;
          const adjustment = leaveCorner(b, this.cfg.zone, signal, current);
          if (adjustment) {
            await adjustment;
            signal.throwIfAborted();
            if (!current()) throw Error("Session ended");
          }
          if (!a.args.adjacentOnly) {
            // A workbench is solid. A diagonal neighbour is already within
            // both the move postcondition and crafting reach. Do not keep
            // steering around its corner. Exact doorway targets stay exact.
            const table =
              shelterPlacement &&
              !a.args.exact &&
              this.blockAt(a.args.at) === "crafting_table";
            await go(a.args.at, a.args.exact ? 0 : table ? Math.SQRT2 : 1);
            break;
          }
          const previous = b.pathfinder.movements;
          const reached = () =>
            !signal.aborted &&
            current() &&
            distance(pos(b.entity.position), target) === 0;
          const rules = walkingRules(b, true, this.cfg.zone);
          const neighbours = rules.getNeighbors.bind(rules);
          rules.getNeighbors = (node) =>
            neighbours(node).filter(
              (n) => n.x === target.x && n.y === target.y && n.z === target.z,
            );
          b.pathfinder.setMovements(rules);
          try {
            await b.pathfinder.goto(
              new AdjacentGoal(target.x, target.y, target.z),
            );
            signal.throwIfAborted();
            // Path updates can complete before the final position packet
            // after a stop. Never release the controls to the next step early.
            await until(reached, 900);
          } catch (error) {
            if (!signal.aborted && this.bot === b) this.stop();
            // A late path recalculation can report NoPath after the final
            // position update. Only accept an exact, stationary landing in
            // the same session. Do not retry or credit a cancelled step.
            if (
              !(error instanceof Error) ||
              error.name !== "NoPath" ||
              !reached()
            )
              throw error;
            // A single 150 ms snapshot can still show residual velocity
            // under load. Stop immediately if we leave the target cell.
            let still = 0;
            for (let i = 0; i < 8 && still < 2; i++) {
              await delay(75, undefined, { signal });
              if (!reached()) throw error;
              still = this.settled() ? still + 1 : 0;
            }
            if (still < 2) throw error;
          } finally {
            b.pathfinder.setMovements(previous);
          }
          break;
        }
        case "followPlayer": {
          const end = Date.now() + 1000 * a.args.seconds;
          const entity = b.players[a.args.player]?.entity;
          if (!entity) throw Error("Player not visible");
          b.pathfinder.setGoal(new pf.goals.GoalFollow(entity, 2), true);
          try {
            while (Date.now() < end) {
              if (
                b.players[a.args.player]?.entity !== entity ||
                (this.cfg.pilot &&
                  !inside(
                    pos(entity.position),
                    this.cfg.zone,
                    String(b.game.dimension),
                  )) ||
                distance(entity.position, b.entity.position) > 24
              )
                throw Error("Player left view");
              await delay(200, undefined, { signal });
            }
          } finally {
            b.pathfinder.setGoal(null);
          }
          break;
        }
        case "collectBlock":
          await harvestBlock(
            b,
            a.args,
            signal,
            count,
            go,
            beforeWrite,
            !!this.cfg.pilot || this.cfg.SELF_CARE,
            approached,
            pickup,
          );
          break;
        case "clearShelterBlock":
          await clearShelterBlock(b, a.args, signal, beforeWrite);
          await until(() => isAir(this.blockAt(a.args.at)), 1500);
          break;
        case "equipItem":
          await equip(a.args.item);
          break;
        case "eatFood": {
          const plain = b.inventory.items().filter(plainFood);
          const item = foods
            .map((k) => plain.find((i) => i.name === k))
            .find((i) => !!i);
          if (!item) throw Error("No food");
          const name = item.name;
          const plainCount = () =>
            b.inventory
              .items()
              .filter((i) => i.name === name && plainFood(i))
              .reduce((n, i) => n + i.count, 0);
          const prior = b.food,
            held = count(name),
            edible = plainCount();
          if (b.heldItem?.name !== item.name || !plainFood(b.heldItem))
            await b.equip(item, "hand");
          const commit = await beforeWrite?.(signal);
          signal.throwIfAborted();
          if (
            !plainFood(b.heldItem) ||
            b.heldItem?.name !== item.name ||
            count(name) !== held ||
            plainCount() !== edible
          )
            throw Error("Food stack changed");
          commit?.();
          // Regeneration can spend hunger while chewing. The local
          // finish-use event (9) precedes the meal's health and slot updates.
          // A slot update alone also resolves consume(), so it is insufficient.
          const entity = b.entity;
          let meal: ActionObservation["meal"] | undefined;
          const onFinish = (packet: {
            entityId: number;
            entityStatus: number;
          }) => {
            if (packet.entityId === entity.id && packet.entityStatus === 9)
              meal ??= { item: name, foodAtFinish: b.food, peak: b.food };
          };
          // Regeneration can spend the restored point again in the same
          // tick as the slot debit, before the next inventory poll.
          const onHealth = () => {
            if (meal) meal.peak = Math.max(meal.peak, b.food);
          };
          b._client.on("entity_status", onFinish);
          b.on("health", onHealth);
          try {
            await b.consume();
            await until(
              () =>
                hungerRestored(prior, b.food, meal) &&
                count(name) === held - 1 &&
                plainCount() === edible - 1,
              1800,
            );
            if (!this.live || this.bot !== b || b.entity !== entity)
              throw Error("Session ended");
            if (meal) return { meal };
          } finally {
            b._client.off("entity_status", onFinish);
            b.off("health", onHealth);
          }
          break;
        }
        case "placeBlock": {
          const previous = b.pathfinder.movements;
          if (shelterPlacement) {
            const placement = walkingRules(b, false, this.cfg.zone);
            placement.allowSprinting = false;
            // Diagonal movement can clip into partially built corners and loop.
            placement.getMoveDiagonal = () => {};
            b.pathfinder.setMovements(placement);
          }
          try {
            await placeBlock(b, a.args, signal, equip, until, beforeWrite);
            if (a.args.item === "oak_door") {
              const top = { ...a.args.at, y: a.args.at.y + 1 };
              await until(() => this.blockAt(top) === "oak_door", 1500);
            }
          } finally {
            if (shelterPlacement) b.pathfinder.setMovements(previous);
          }
          break;
        }
        case "craftItem": {
          const id = b.registry.itemsByName[a.args.item]?.id;
          if (id == null) throw Error("Unknown item");
          const at =
            a.args.table ??
            (this.cfg.pilot
              ? undefined
              : this.find("crafting_table", this.cfg.zone));
          const inReach = at && this.stationInReach(at);
          if (a.args.table && !inReach)
            throw Error("Crafting table out of reach");
          const table = at && inReach ? b.blockAt(vec(at)) : null;
          const expected = recipes[a.args.item];
          // Mineflayer chooses ingredients by item ID. Never let an ordinary
          // recipe consume a marked log, even when spare plain logs exist.
          const checkInputs = () => {
            if (
              expected.needs.oak_log &&
              b.inventory
                .items()
                .some((i) => i.name === "oak_log" && !plainStack(i))
            )
              throw Error("背包有专用或改名原木，暂不合成木板");
          };
          checkInputs();
          const r = b.recipesFor(id, null, 1, table).find((recipe) => {
            if (recipe.requiresTable && !table) return false;
            if (!beforeWrite) return true;
            const inputs = recipe.delta.filter((slot) => slot.count < 0);
            return (
              recipe.result.count === expected.makes &&
              inputs.length === Object.keys(expected.needs).length &&
              inputs.every(
                (slot) =>
                  expected.needs[b.registry.items[slot.id]?.name] ===
                  -slot.count,
              )
            );
          });
          if (!r) throw Error("Recipe unavailable");
          const dispatch = await beforeWrite?.(signal);
          signal.throwIfAborted();
          // Presence and permit checks can span inventory or session updates.
          if (!this.live || this.bot !== b)
            throw Error("Crafting session changed");
          checkInputs();
          const prior = count(a.args.item);
          const needsTable = r.requiresTable || !!a.args.table;
          if (needsTable && table && !this.stationInReach(table.position))
            throw Error("Crafting table out of reach");
          const workbench =
            needsTable && table ? b.blockAt(table.position) : null;
          if (needsTable && workbench?.name !== "crafting_table")
            throw Error("Crafting table changed");
          const finish = trackCraftResult(b, a.args.item, !!workbench);
          dispatch?.();
          try {
            await b.craft(r, 1, workbench ?? undefined);
            await b.waitForTicks(5);
            signal.throwIfAborted();
            const complete = () =>
              !b.inventory.selectedItem &&
              count(a.args.item) === prior + expected.makes;
            // The predicted output can be correct even when the server
            // still holds the unused ingredients on the cursor.
            await finish?.(signal, () => this.live && this.bot === b);
            await until(complete, 3500);
          } catch (err) {
            // Re-read the authoritative inventory before another recipe can consume anything.
            if (!signal.aborted && this.bot === b) this.reconcileInventory();
            throw err;
          }
          break;
        }
        case "smeltIron": {
          const at = this.find("furnace", this.cfg.zone);
          if (!at || !this.stationInReach(at))
            throw Error("Furnace out of reach");
          const dispatch = await beforeWrite?.(signal);
          signal.throwIfAborted();
          if (!this.live || this.bot !== b)
            throw Error("Furnace session changed");
          if (!this.stationInReach(at)) throw Error("Furnace out of reach");
          const current = this.find("furnace", this.cfg.zone);
          const block = b.blockAt(vec(at));
          if (!current || !same(at, current) || block?.name !== "furnace")
            throw Error("Furnace changed");
          dispatch?.();
          const f = await b.openFurnace(block);
          try {
            signal.throwIfAborted();
            if (f.inputItem() || f.outputItem() || f.fuelItem())
              throw Error("Furnace occupied");
            await f.putInput(b.registry.itemsByName.raw_iron.id, null, 1);
            signal.throwIfAborted();
            let supplied = false;
            const deadline = Date.now() + 20000;
            while (f.outputItem()?.name !== "iron_ingot") {
              if (Date.now() > deadline) throw Error("Furnace output timeout");
              await delay(250, undefined, { signal });
              if (!f.fuel && !f.fuelItem() && !supplied) {
                await f.putFuel(b.registry.itemsByName.coal.id, null, 1);
                supplied = true;
              }
            }
            signal.throwIfAborted();
            await f.takeOutput();
          } finally {
            await f.close();
          }
          break;
        }
        case "chat":
          b.chat(a.args.text);
          break;
        case "stopAllActions":
          this.stop();
          break;
      }
    } finally {
      signal.removeEventListener("abort", abort);
    }
  }
}
