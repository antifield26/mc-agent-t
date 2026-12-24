import { setTimeout as delay } from "node:timers/promises";
import {
  GameEvents,
  initialWorld,
  stationReach,
  inside,
  distance,
  foods,
  drop,
  isAir,
  type Action,
  type BeforeWrite,
  type DoorObservation,
  type MinecraftAdapter,
  type Pos,
  type Zone,
} from "../contracts.ts";
import { recipes } from "../cognition/recipes.ts";
export class MockAdapter implements MinecraftAdapter {
  readonly mode = "mock";
  events = new GameEvents();
  world = initialWorld("simulation");
  terrain = new Map<string, string>();
  private doors = new Map<string, DoorObservation>();
  private pickedBerries = new Set<string>();
  messages: string[] = [];
  latency = 1;
  constructor(world = "simulation") {
    Object.assign(this.world, {
      world,
      dimension: "overworld",
      at: { x: 0, y: 64, z: 0 },
      health: 20,
      food: 20,
      time: 1000,
    });
    for (let i = 0; i < 36; i++) {
      this.set(
        { x: (i % 12) - 6, y: 64 + Math.floor(i / 12), z: 9 },
        "oak_log",
      );
      this.set({ x: (i % 12) - 6, y: 64 + Math.floor(i / 12), z: 12 }, "stone");
    }
    for (const [i, kind] of [
      "coal_ore",
      "coal_ore",
      "coal_ore",
      "iron_ore",
      "iron_ore",
      "iron_ore",
      "sweet_berry_bush",
    ].entries())
      this.set({ x: i, y: 64, z: 14 }, kind);
  }
  stationInReach(at: Pos) {
    return this.world.online && distance(at, this.world.at) <= stationReach;
  }
  set(p: Pos, block: string) {
    const key = JSON.stringify([p.x, p.y, p.z]);
    this.terrain.set(key, block);
    this.doors.delete(key);
    this.pickedBerries.delete(key);
    this.world.version++;
  }
  blockAt(p: Pos) {
    return (
      this.terrain.get(JSON.stringify([p.x, p.y, p.z])) ??
      (p.y < 64 ? "dirt" : "air")
    );
  }
  ripeBerry(at: Pos) {
    return (
      this.blockAt(at) === "sweet_berry_bush" &&
      !this.pickedBerries.has(JSON.stringify([at.x, at.y, at.z]))
    );
  }
  doorAt(at: Pos) {
    return this.doors.get(JSON.stringify([at.x, at.y, at.z])) ?? null;
  }
  lightAt(at: Pos) {
    return this.snapshot().blocks.reduce((light, b) => {
      if (b.name !== "torch") return light;
      const gap =
        Math.abs(at.x - b.at.x) +
        Math.abs(at.y - b.at.y) +
        Math.abs(at.z - b.at.z);
      return Math.max(light, 14 - gap);
    }, 0);
  }
  start() {
    this.world.online = true;
    this.world.version++;
    this.events.emit("ready");
  }
  close() {
    this.world.online = false;
    this.events.emit("disconnect", "Mock disconnected");
  }
  stop() {
    /* Mock operations use their AbortSignal; no continuous controls. */
  }
  snapshot() {
    const w = structuredClone(this.world);
    w.observedAt = Date.now();
    w.blocks = [...this.terrain.entries()]
      .filter(([, n]) => n !== "air")
      .map(([key, name]) => {
        const [x, y, z] = JSON.parse(key) as number[];
        return { name, at: { x, y, z } };
      });
    return w;
  }
  find(
    block: string,
    zone?: Zone,
    skip: Pos[] = [],
    accept?: (at: Pos) => boolean,
  ) {
    return this.snapshot()
      .blocks.filter(
        (b) =>
          b.name === block &&
          (!zone || inside(b.at, zone, this.world.dimension)) &&
          !skip.some((p) => distance(p, b.at) === 0) &&
          (!accept || accept(b.at)),
      )
      .sort(
        (a, b) => distance(this.world.at, a.at) - distance(this.world.at, b.at),
      )[0]?.at;
  }
  async act(
    a: Action,
    signal: AbortSignal,
    _shelter?: boolean,
    beforeWrite?: BeforeWrite,
  ) {
    await delay(this.latency, undefined, { signal });
    if (!this.world.online) throw Error("Disconnected");
    const w = this.world,
      inv = w.inventory;
    const add = (name: string, n: number) => {
      inv[name] = (inv[name] ?? 0) + n;
    };
    switch (a.id) {
      case "collectBlock": {
        const { at, block } = a.args;
        if (this.blockAt(at) !== block) throw Error("Resource changed");
        if (
          ["stone", "cobblestone", "iron_ore", "coal_ore"].includes(block) &&
          !w.equipment.hand?.endsWith("_pickaxe")
        )
          throw Error("Pickaxe required");
        if (block === "sweet_berry_bush" && !this.ripeBerry(at))
          throw Error("Berry bush is not ripe");
        if (beforeWrite) (await beforeWrite(signal))();
        if (block === "sweet_berry_bush")
          this.pickedBerries.add(JSON.stringify([at.x, at.y, at.z]));
        else this.set(at, "air");
        add(drop[block] ?? block, 1);
        break;
      }
      case "clearShelterBlock":
        if (this.blockAt(a.args.at) !== a.args.block)
          throw Error("Clearing target changed");
        if (beforeWrite) (await beforeWrite(signal))();
        this.set(a.args.at, "air");
        break;
      case "craftItem": {
        const r = recipes[a.args.item];
        if (
          !r ||
          Object.entries(r.needs).some(([k, v]) => (inv[k] ?? 0) < v) ||
          (r.table && !this.find("crafting_table"))
        )
          throw Error("Recipe unavailable");
        if (beforeWrite) (await beforeWrite(signal))();
        for (const [k, v] of Object.entries(r.needs)) add(k, -v);
        add(a.args.item, r.makes);
        break;
      }
      case "smeltIron":
        if (!this.find("furnace") || !inv.raw_iron || !inv.coal)
          throw Error("Missing furnace materials");
        if (beforeWrite) (await beforeWrite(signal))();
        add("raw_iron", -1);
        add("coal", -1);
        add("iron_ingot", 1);
        break;
      case "placeBlock":
        if (!inv[a.args.item] || !isAir(this.blockAt(a.args.at)))
          throw Error("Placement unavailable");
        if (beforeWrite) (await beforeWrite(signal))();
        this.set(a.args.at, a.args.item);
        if (a.args.item === "oak_door") {
          const at = a.args.at;
          const top = { ...at, y: at.y + 1 };
          this.set(top, "oak_door");
          const state = {
            facing: a.args.facing ?? "north",
            open: false,
            hinge: "left",
          } as const;
          this.doors.set(JSON.stringify([at.x, at.y, at.z]), {
            ...state,
            half: "lower",
          });
          this.doors.set(JSON.stringify([top.x, top.y, top.z]), {
            ...state,
            half: "upper",
          });
        }
        add(a.args.item, -1);
        break;
      case "equipItem":
        if (!inv[a.args.item]) throw Error("Missing equipment");
        w.equipment.hand = a.args.item;
        break;
      case "eatFood": {
        const item = foods.find((f) => inv[f] > 0);
        if (!item || w.food >= 20) throw Error("Cannot eat");
        if (beforeWrite) (await beforeWrite(signal))();
        add(item, -1);
        w.food = Math.min(20, w.food + 4);
        break;
      }
      case "moveTo":
        w.at = { ...a.args.at };
        break;
      case "followPlayer": {
        const player = w.entities.find((e) => e.name === a.args.player);
        if (!player) throw Error("Player out of sight");
        w.at = { ...player.at };
        break;
      }
      case "chat":
        this.messages.push(a.args.text);
        break;
    }
    w.version++;
  }
}
