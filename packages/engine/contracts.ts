import { z } from "zod";
import { EventEmitter } from "node:events";
import type { DutyPlan } from "./cognition/duty.ts";
import type { GuideTrip } from "./runtime/guide.ts";
import type { ShelterJob } from "./runtime/shelter-job.ts";

export const position = z.strictObject({
  x: z.int().min(-30000000).max(30000000),
  y: z.int().min(-2048).max(2048),
  z: z.int().min(-30000000).max(30000000),
});
export type Pos = z.infer<typeof position>;
export const name = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/);
export const doorFacing = z.enum(["north", "east", "south", "west"]);
export type DoorFacing = z.infer<typeof doorFacing>;
export const clearingBlock = z.enum(["short_grass", "dirt"]);
export type ClearingBlock = z.infer<typeof clearingBlock>;
export type DoorObservation = {
  facing: DoorFacing;
  half: "lower" | "upper";
  open: boolean;
  hinge: "left" | "right";
};
export const isAir = (block: string | null) =>
  block === "air" || block === "cave_air" || block === "void_air";
const empty = z.strictObject({});
const safeText = z
  .string()
  .trim()
  .min(1)
  .max(180)
  .refine(
    (s) => !s.startsWith("/") && !/[\r\n\x00-\x1f]/u.test(s),
    "Plain chat only",
  );
export const schemas = {
  getStatus: empty,
  getInventory: empty,
  observeWorld: empty,
  moveTo: z.strictObject({
    at: position,
    exact: z.boolean().optional(),
    adjacentOnly: z.boolean().optional(),
  }),
  followPlayer: z.strictObject({
    player: z.string().regex(/^\w{1,16}$/),
    seconds: z.int().min(1).max(30),
  }),
  findBlock: z.strictObject({ block: name }),
  collectBlock: z.strictObject({
    block: z.enum([
      "oak_log",
      "stone",
      "cobblestone",
      "iron_ore",
      "coal_ore",
      "sweet_berry_bush",
    ]),
    at: position,
  }),
  clearShelterBlock: z.strictObject({
    block: clearingBlock,
    at: position,
  }),
  smeltIron: empty,
  craftItem: z.strictObject({ item: name, table: position.optional() }),
  equipItem: z.strictObject({ item: name }),
  eatFood: empty,
  placeBlock: z.strictObject({
    item: name,
    at: position,
    facing: doorFacing.optional(),
  }),
  chat: z.strictObject({ text: safeText }),
  stopAllActions: empty,
};
export type SkillId = keyof typeof schemas;
export type Action = {
  [K in SkillId]: { id: K; args: z.infer<(typeof schemas)[K]> };
}[SkillId];
export function parseAction(id: string, args: unknown): Action {
  if (!Object.hasOwn(schemas, id)) throw Error("Unknown skill");
  const key = id as SkillId;
  return { id: key, args: schemas[key].parse(args) } as Action;
}
export const intent = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("obtain"),
    item: name,
    count: z.int().min(1).max(64),
  }),
  z.strictObject({ kind: z.literal("base") }),
  z.strictObject({ kind: z.literal("stone_kit") }),
  z.strictObject({
    kind: z.literal("mark"),
    label: z.string().trim().min(1).max(64),
  }),
  z.strictObject({
    kind: z.literal("routine"),
    name: name,
    version: z.int().positive(),
  }),
  z.strictObject({
    kind: z.literal("prefer_tool"),
    item: z.enum(["wooden_pickaxe", "stone_pickaxe", "iron_pickaxe"]),
  }),
  z.strictObject({
    kind: z.literal("single"),
    skill: z.enum(Object.keys(schemas) as [SkillId, ...SkillId[]]),
    args: z.record(z.string(), z.unknown()),
  }),
]);
export type Intent = z.infer<typeof intent>;
export type Block = { name: string; at: Pos };
export type Entity = { name: string; at: Pos; kind: string };
export type World = {
  online: boolean;
  username?: string;
  world: string;
  dimension: string;
  version: number;
  time: number;
  rain: boolean;
  at: Pos;
  health: number;
  food: number;
  inventory: Record<string, number>;
  // Plain, unmodified food stacks only. Inventory still shows every item.
  edible?: Record<string, number>;
  equipment: Record<string, string>;
  blocks: Block[];
  entities: Entity[];
  danger: boolean;
  hazards: Pos[];
  // Independent of display-name aliases and the bounded list of visible entities.
  hostiles?: Pos[];
  observedAt: number;
};
export type Zone = {
  dimension: string;
  min: Pos;
  max: Pos;
  circle?: { x: number; z: number; radius: number };
};
export function inside(p: Pos, zone?: Zone, dimension?: string) {
  return (
    !!zone &&
    (!zone.circle ||
      (p.x - zone.circle.x) ** 2 + (p.z - zone.circle.z) ** 2 <=
        zone.circle.radius ** 2) &&
    (!dimension || zone.dimension === dimension) &&
    (["x", "y", "z"] as const).every(
      (k) => p[k] >= zone.min[k] && p[k] <= zone.max[k],
    )
  );
}
export const same = (a: Pos, b: Pos) =>
  a.x === b.x && a.y === b.y && a.z === b.z;
export const distance = (a: Pos, b: Pos) =>
  Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
export const stationReach = 4.5;
export const drop: Record<string, string> = {
  stone: "cobblestone",
  iron_ore: "raw_iron",
  coal_ore: "coal",
  sweet_berry_bush: "sweet_berries",
};
export const foods = [
  "bread",
  "cooked_beef",
  "cooked_porkchop",
  "baked_potato",
  "apple",
  "sweet_berries",
  "carrot",
];
export const edibleCount = (
  w: Pick<World, "inventory" | "edible">,
  item: string,
) => (w.edible ?? w.inventory)[item] ?? 0;
// Valid only for the in-flight action. A later snapshot cannot re-create
// the hunger levels spanning the server's finish-use and inventory updates.
export type ActionObservation = {
  meal: { item: string; foodAtFinish: number; peak: number };
};
export const hungerRestored = (
  before: number,
  now: number,
  meal?: ActionObservation["meal"],
) =>
  now > before ||
  (meal !== undefined &&
    meal.foodAtFinish >= 0 &&
    meal.peak > meal.foodAtFinish &&
    meal.peak <= 20);
export type ChatInput = {
  player: string;
  text: string;
  uuid?: string;
  verified: boolean;
};
export class GameEvents extends EventEmitter<{
  authentication: ["submitted" | "accepted" | "rejected"];
  chat: [ChatInput];
  disconnect: [string];
  ready: [];
  hazard: [];
  walked: [Pos, string];
  fault: [string];
}> {}
// A frame includes *all* nearby hostiles, without rounding their positions.
// A missing frame must never be confused with an empty area.
export type HostileSight = {
  entity: number;
  phantom: boolean;
  range: number;
  height: number;
  // A wall can hide a tracked entity. A missing observation means unknown.
  visible?: boolean;
};
export interface MinecraftAdapter {
  events: GameEvents;
  mode: "mock" | "minecraft";
  mayReconnect?: () => boolean;
  start(): void;
  close(): void;
  stop(): void;
  settled?(): boolean;
  // Live network entity identity for solo withdrawal only. Never persist it as a landmark.
  tracksCreeper?(id: number, at: Pos): boolean;
  hostileSight?(): HostileSight[] | undefined;
  reconcileInventory?(): void;
  snapshot(): World;
  blockAt(at: Pos): string | null;
  siteConflict?(min: Pos, max: Pos): string | undefined;
  // A block snapshot alone cannot establish interaction reach at a cell edge.
  stationInReach(at: Pos): boolean;
  approvedTable?(at: Pos): boolean;
  gardenSources?(
    block: "short_grass" | "oak_log" | "water",
    zone: Zone,
  ): Pos[] | undefined;
  ripeBerry?(at: Pos): boolean;
  berryRoom?(): boolean;
  lightAt(at: Pos): number | null;
  doorAt(at: Pos): DoorObservation | null;
  find(
    block: string,
    zone?: Zone,
    skip?: Pos[],
    accept?: (at: Pos) => boolean,
  ): Pos | undefined;
  observedPath?(
    at: Pos,
    collect: boolean,
    exact?: boolean,
    timeoutMs?: number,
  ): string | undefined;
  act(
    action: Action,
    signal: AbortSignal,
    shelterPlacement?: boolean,
    beforeWrite?: BeforeWrite,
    approached?: boolean,
    pickup?: BerryPickup,
  ): Promise<void | ActionObservation>;
}
export function initialWorld(world: string): World {
  return {
    online: false,
    world,
    dimension: "unknown",
    version: 0,
    time: 0,
    rain: false,
    at: { x: 0, y: 0, z: 0 },
    health: 0,
    food: 0,
    inventory: {},
    equipment: {},
    blocks: [],
    entities: [],
    danger: false,
    hazards: [],
    observedAt: 0,
  };
}
export type Status =
  | "queued"
  | "running"
  | "paused"
  | "archived"
  | "approval"
  | "succeeded"
  | "cancelled"
  | "failed";
// Revalidate observations asynchronously, then journal synchronously at dispatch.
export type BeforeWrite = (signal: AbortSignal) => Promise<() => void>;
// A live, single-use observation. It cannot be requested by an action or
// reconstructed from a saved job after a reconnect.
export type BerryPickup = (locate: () => Pos | undefined) => Promise<void>;
// Reported only while the newly released stacks can still be accounted for.
export class UncollectedBerries extends Error {
  readonly count: number;
  constructor(count: number) {
    super("浆果仍在地面，未核实入包");
    this.count = count;
  }
}
export type Maintenance = {
  routeIssueId?: string;
  plan?: DutyPlan;
  walkedSteps?: number;
  policy: string;
  policyVersion: string;
  key: string;
  kind: "road" | "light" | "food";
  forage?: {
    scope: string;
    distance: number;
    reused: boolean;
    edibleBefore?: number;
    picked?: number;
  };
  at: Pos;
  check: Pos;
  walk: Pos[];
  item: "cobblestone" | "torch" | "sweet_berries";
  stage: "planned" | "attempted" | "placed" | "verified" | "uncollected";
  before?: number;
  observation: string;
};
export type Invitation = {
  id: string;
  /** Original authenticated message authorizing a natural language reply. */
  acceptedMessage?: string;
  owner: string;
  session: string;
  player: string;
  kind: "gift" | "follow";
  urgent: boolean;
  expires: number;
  dimension: string;
  world: string;
  policy: string;
  reason: string;
};
export type Goal = {
  guide?: GuideTrip;
  dialogue?: { number: number; step: number; fresh?: boolean };
  inspectRoute?: { name: string; readings: { at: Pos; light: number }[] };
  executionVersion?: 8;
  assistance?: Invitation & {
    item?: string;
    attempted?: boolean;
    received?: number;
  };
  receiptAction?: string;
  surveyTarget?: Pos;
  learned?: { name: string; version: number };
  pinnedRoutine?: boolean;
  legacyReview?: boolean;
  actionCheckpoint?: { id: string; step: number };
  emergencyHold?: boolean;
  maintenance?: Maintenance;
  request?: { key: string; signature: string };
  shelter?: ShelterJob;
  restock?: {
    rule: string;
    allocated: number;
    attempt?: number;
    attemptLimit?: number;
    receipt?: { deposited: number; time: number };
    obstacles?: { at: Pos; observation: string; route?: string }[];
    approach?: string;
    approachRoute?: string;
  };
  order?: {
    number: number;
    owner: string;
    item: "oak_log" | "cobblestone" | "stone_pickaxe";
    count: number;
    chest: { world: string; dimension: string; at: Pos };
    reserved: boolean;
    attempted: boolean;
    progress: number;
    stockTarget?: number;
    stockObserved?: number;
    receipt?: { id: string; deposited: number; debited: number; time: number };
  };
  id: string;
  text: string;
  intent: Intent;
  actor: string;
  priority: number;
  state: Status;
  created: number;
  updated: number;
  steps: number;
  elapsed: number;
  reason: string;
  confirmed: boolean;
  anchor?: Pos;
  lastAt?: Pos;
  dimension?: string;
  world?: string;
};
export const terminal = (s: Status) =>
  ["succeeded", "failed", "cancelled", "archived"].includes(s);
