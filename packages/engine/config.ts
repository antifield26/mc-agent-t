import { z } from "zod";
import { farmPolicy } from "./cognition/farm-time.ts";
import { resolveLimits } from "./limits.ts";
import {
  clearingBlock,
  inside,
  position,
  same,
  type Zone,
} from "./contracts.ts";
const flag = z
  .enum(["true", "false"])
  .default("false")
  .transform((v) => v === "true");
const zoneSchema = z
  .strictObject({ dimension: z.string().min(1), min: position, max: position })
  .refine((v) => inside(v.min, v));
const shelterSchema = z.strictObject({
  buildZone: zoneSchema,
  supplyZone: zoneSchema,
  clearingLimit: z.int().min(0).max(32),
  clearingBlocks: z.array(clearingBlock).max(clearingBlock.options.length),
});
const patrolSchema = z.strictObject({
  id: z.string().regex(/^[a-zA-Z0-9_-]{1,48}$/),
  world: z.string().min(1),
  zone: zoneSchema,
  supplyZone: zoneSchema.optional(),
  foodReserve: z.int().min(0).max(32).default(4),
  limits: z.strictObject({
    cobblestone: z.int().min(0).max(1024),
    torch: z.int().min(0).max(1024),
    berryBushes: z.int().min(0).max(1024).default(0),
  }),
  provision: z
    .strictObject({
      harvest: z.strictObject({
        oak_log: z.int().min(0).max(1024),
        coal: z.int().min(0).max(1024),
      }),
      craftTorch: z.boolean(),
      prepareTools: z.boolean(),
      table: position.optional(),
    })
    .optional(),
  assistance: z
    .strictObject({
      follow: z.boolean(),
      gift: z.boolean(),
      reserve: z.int().min(0).max(64).default(4),
    })
    .optional(),
  minLight: z.int().min(1).max(12).default(8),
  routes: z
    .array(
      z.strictObject({
        name: z.string().min(1).max(48),
        repairs: z
          .array(z.enum(["road", "light"]))
          .min(1)
          .max(2),
        points: z.array(position).min(2).max(16),
      }),
    )
    .max(8),
});
export type PatrolPolicy = z.infer<typeof patrolSchema>;
export function config(env: NodeJS.ProcessEnv) {
  const parsed = z
    .object({
      ADAPTER: z.enum(["mock", "minecraft"]).default("mock"),
      SESSION_MODE: z.enum(["dynamic", "always"]).optional(),
      SESSION_GRACE_MS: z.coerce
        .number()
        .int()
        .min(0)
        .max(600000)
        .default(60000),
      MC_HOST: z.string().default("127.0.0.1"),
      MC_PORT: z.coerce.number().int().min(1).max(65535).default(25565),
      MC_VERSION: z.string().default("26.1.2"),
      MC_AUTH: z.enum(["offline", "microsoft"]).default("offline"),
      MC_USERNAME: z.string().default("MCAgentT"),
      MC_LOGIN_PASSWORD: z
        .string()
        .min(1)
        .max(200)
        .regex(/^[^\p{Cc}\p{Zl}\p{Zp}]+$/u)
        .optional(),
      MC_WORLD: z
        .string()
        .min(1)
        .refine((s) => s === s.trim())
        .optional(),
      MC_PLAYERS: z.string().default(""),
      MC_PLAYER_UUIDS: z.string().default(""),
      GAME_LIMITS: z.string().optional(),
      SPAWN_PILOT: z.string().optional(),
      PILOT_SITE_REVIEW: flag,
      WORK_ZONE: z.string().optional(),
      PATROL_POLICY: z.string().optional(),
      PATROL_REVIEW_MS: z.coerce
        .number()
        .int()
        .min(1000)
        .max(86400000)
        .default(300000),
      PATROL_MODEL_CALLS: z.coerce.number().int().min(0).max(10000).default(48),
      PATROL_MODEL_TOKENS: z.coerce
        .number()
        .int()
        .min(0)
        .max(10000000)
        .default(100000),
      SHELTER_POLICY: z.string().optional(),
      ORDER_CHEST: z.string().optional(),
      ORDER_BRIDGE_TOKEN: z
        .string()
        .min(32)
        .max(128)
        .regex(/^[A-Za-z0-9_-]+$/)
        .optional(),
      ORDER_BRIDGE_PORT: z.coerce
        .number()
        .int()
        .min(1)
        .max(65535)
        .default(3181),
      AUTONOMY: flag,
      SELF_CARE: flag,
      CAMP_HANDOFF: flag,
      CAMP_GARDEN: flag,
      CAMP_WHEAT: flag,
      CAMP_FARM_SHIFT: z.string().min(1).optional(),
      RATION_POLICY: z.string().optional(),
      EXPERIMENT_RESTOCK_LIGHT: flag,
      DB_PATH: z.string().default("data/agent.sqlite"),
      API_KEY: z.string().optional(),
      MODEL: z.string().optional(),
      ADMIN_TOKEN: z
        .string()
        .min(24)
        .max(1024)
        .regex(/^[!-~]+$/)
        .optional(),
      HTTP_HOST: z.string().default("127.0.0.1"),
      HTTP_PORT: z.coerce.number().int().min(1).max(65535).default(3180),
      MAX_STEPS: z.coerce.number().int().min(1).max(2000).default(400),
      GOAL_TIMEOUT_MS: z.coerce
        .number()
        .int()
        .min(1000)
        .max(7200000)
        .default(900000),
    })
    .parse({
      ...env,
      API_KEY: env.DEEPSEEK_API_KEY?.trim() || env.API_KEY?.trim() || undefined,
      MODEL: env.DEEPSEEK_MODEL?.trim() || env.MODEL?.trim() || undefined,
    });
  if (parsed.ADMIN_TOKEN && parsed.ADMIN_TOKEN === parsed.ORDER_BRIDGE_TOKEN)
    throw Error("Admin and Fabric bridge tokens must be different");
  if (!!parsed.API_KEY !== !!parsed.MODEL)
    throw Error("Configure both DEEPSEEK_API_KEY and DEEPSEEK_MODEL");
  if (parsed.MC_AUTH === "microsoft" && parsed.MC_LOGIN_PASSWORD)
    throw Error("MC_LOGIN_PASSWORD requires offline Minecraft authentication");
  if (
    !["127.0.0.1", "localhost", "::1"].includes(parsed.HTTP_HOST) &&
    !parsed.ADMIN_TOKEN
  )
    throw Error("Set ADMIN_TOKEN for a network listener");
  const chest = parsed.ORDER_CHEST
    ? z
        .strictObject({
          world: z.string().min(1),
          dimension: z.string().min(1),
          at: position,
        })
        .parse(JSON.parse(parsed.ORDER_CHEST))
    : undefined;
  const pilot = parsed.SPAWN_PILOT
    ? z
        .strictObject({
          version: z.string().regex(/^[a-zA-Z0-9_-]{1,48}$/),
          world: z.string().min(1),
          center: position,
          workstations: z
            .array(
              z.strictObject({
                at: position,
                block: z.enum(["crafting_table", "furnace"]),
              }),
            )
            .max(32)
            .default([]),
          protected: z.array(zoneSchema).max(256).default([]),
        })
        .parse(JSON.parse(parsed.SPAWN_PILOT))
    : undefined;
  if (
    pilot &&
    (pilot.world !== parsed.MC_WORLD ||
      !parsed.ORDER_BRIDGE_TOKEN ||
      parsed.SESSION_MODE === "always" ||
      parsed.WORK_ZONE)
  )
    throw Error("出生圈要求绑定 MC_WORLD、动态认证会话与唯一授权范围");
  const circleZone: Zone | undefined = pilot && {
    dimension: "overworld",
    circle: { x: pilot.center.x, z: pilot.center.z, radius: 96 },
    min: { x: pilot.center.x - 96, y: -64, z: pilot.center.z - 96 },
    max: { x: pilot.center.x + 96, y: 319, z: pilot.center.z + 96 },
  };
  const zone =
    circleZone ??
    (parsed.WORK_ZONE
      ? zoneSchema.parse(JSON.parse(parsed.WORK_ZONE))
      : undefined);
  const patrol = parsed.PATROL_POLICY
    ? patrolSchema.parse(JSON.parse(parsed.PATROL_POLICY))
    : undefined;
  if (patrol) {
    const containing = zone && { ...zone, circle: undefined };
    if (circleZone)
      for (const area of [patrol.zone, patrol.supplyZone])
        if (area) Object.assign(area, { circle: circleZone.circle });
    if (
      patrol.world !==
        (parsed.MC_WORLD ??
          (parsed.ADAPTER === "mock"
            ? "simulation"
            : parsed.MC_HOST + ":" + parsed.MC_PORT)) ||
      ![patrol.zone, ...(patrol.supplyZone ? [patrol.supplyZone] : [])].every(
        (area) =>
          inside(area.min, containing, area.dimension) &&
          inside(area.max, containing, area.dimension),
      ) ||
      new Set(patrol.routes.map((r) => r.name)).size !== patrol.routes.length
    )
      throw Error(
        "Patrol policy requires unique routes in the authorized world and work zone",
      );
    if (
      patrol.provision &&
      ((Object.values(patrol.provision.harvest).some((n) => n > 0) &&
        !patrol.supplyZone) ||
        (patrol.provision.table &&
          ![patrol.zone, patrol.supplyZone].some((area) =>
            inside(patrol.provision!.table!, area, patrol.zone.dimension),
          )))
    )
      throw Error("Provisioning needs authorized sources and workstation");
    for (const route of patrol.routes) {
      for (const [index, at] of route.points.entries()) {
        const prior = route.points[index - 1];
        if (
          !inside(at, patrol.zone) ||
          (prior &&
            (Math.abs(prior.x - at.x) + Math.abs(prior.z - at.z) !== 1 ||
              Math.abs(prior.y - at.y) > 1)) ||
          route.points.slice(0, index).some((p) => same(p, at))
        )
          throw Error(
            "Patrol route requires adjacent authorized walking cells",
          );
      }
    }
  }
  const shelter = parsed.SHELTER_POLICY
    ? shelterSchema.parse(JSON.parse(parsed.SHELTER_POLICY))
    : undefined;
  if (shelter) {
    const { buildZone, supplyZone } = shelter;
    const withinWorkZone = [buildZone, supplyZone].every(
      (area) =>
        inside(area.min, zone, area.dimension) &&
        inside(area.max, zone, area.dimension),
    );
    const overlaps = (["x", "y", "z"] as const).every(
      (axis) =>
        buildZone.min[axis] <= supplyZone.max[axis] &&
        supplyZone.min[axis] <= buildZone.max[axis],
    );
    if (!withinWorkZone || (!pilot && overlaps))
      throw Error(
        "Shelter build and supply zones must be separate areas within WORK_ZONE",
      );
  }
  if (
    (chest && !parsed.ORDER_BRIDGE_TOKEN) ||
    (chest &&
      (chest.world !== parsed.MC_WORLD ||
        !inside(chest.at, zone, chest.dimension)))
  )
    throw Error(
      "Order bridge requires a fixed chest in the configured world and work zone",
    );
  const sessionMode =
    parsed.SESSION_MODE ??
    (parsed.ADAPTER === "minecraft" && parsed.ORDER_BRIDGE_TOKEN
      ? "dynamic"
      : "always");
  if (sessionMode === "dynamic" && !parsed.ORDER_BRIDGE_TOKEN)
    throw Error("Dynamic sessions require a Fabric bridge");
  if (parsed.PILOT_SITE_REVIEW && (!pilot || sessionMode !== "dynamic"))
    throw Error("PILOT_SITE_REVIEW requires SPAWN_PILOT and dynamic sessions");
  if (
    parsed.CAMP_HANDOFF &&
    (!parsed.SELF_CARE ||
      sessionMode !== "dynamic" ||
      !zone ||
      !parsed.MC_WORLD ||
      (patrol && patrol.foodReserve !== 4))
  )
    throw Error(
      "CAMP_HANDOFF requires self care, a dynamic session, a fixed world and zone, and a reserve of four",
    );
  if (
    parsed.CAMP_GARDEN &&
    (!parsed.CAMP_HANDOFF || !pilot || !patrol?.supplyZone)
  )
    throw Error(
      "CAMP_GARDEN requires CAMP_HANDOFF, SPAWN_PILOT and a patrol supply zone",
    );
  if (
    parsed.CAMP_WHEAT &&
    (!parsed.CAMP_GARDEN ||
      !pilot?.workstations.some(
        (s) =>
          s.block === "crafting_table" &&
          inside(s.at, patrol?.supplyZone, "overworld"),
      ))
  )
    throw Error(
      "CAMP_WHEAT requires CAMP_GARDEN and a registered crafting table in the supply zone",
    );
  const farmShift = parsed.CAMP_FARM_SHIFT
    ? farmPolicy.parse(JSON.parse(parsed.CAMP_FARM_SHIFT))
    : undefined;
  if (
    farmShift &&
    (!parsed.CAMP_WHEAT || !parsed.AUTONOMY || sessionMode !== "dynamic")
  )
    throw Error(
      "CAMP_FARM_SHIFT requires CAMP_WHEAT, AUTONOMY and dynamic sessions",
    );
  const rations = parsed.RATION_POLICY
    ? z
        .strictObject({
          floor: z.int().min(1).max(1728),
          daily: z.int().min(1).max(64),
          total: z.int().min(1).max(4096),
        })
        .parse(JSON.parse(parsed.RATION_POLICY))
    : undefined;
  if (
    parsed.SELF_CARE &&
    parsed.ADAPTER === "minecraft" &&
    (!zone || !parsed.MC_WORLD)
  )
    throw Error("Self care requires an authorized zone and a fixed world");
  if (
    rations &&
    (!parsed.SELF_CARE ||
      !chest ||
      sessionMode !== "dynamic" ||
      (patrol && patrol.foodReserve !== 4) ||
      rations.total < rations.daily)
  )
    throw Error(
      "Bread allowances require self care, a dynamic session, the registered chest, a reserve of four and a valid lifetime limit",
    );
  return {
    ...parsed,
    limits: resolveLimits(parsed.GAME_LIMITS, {
      pilot,
      patrol,
      chest: !!chest,
      garden: parsed.CAMP_GARDEN,
      review: parsed.PILOT_SITE_REVIEW,
    }),
    sessionMode,
    farmShift,
    rations,
    chest,
    pilot,
    shelter:
      shelter ??
      (circleZone && {
        buildZone: circleZone,
        supplyZone: circleZone,
        clearingLimit: 4,
        clearingBlocks: ["short_grass", "dirt"] as ("short_grass" | "dirt")[],
      }),
    patrol,
    zone:
      zone ??
      (parsed.ADAPTER === "mock"
        ? {
            dimension: "overworld",
            min: { x: -40, y: 55, z: -40 },
            max: { x: 40, y: 85, z: 40 },
          }
        : undefined),
    world:
      parsed.MC_WORLD ??
      (parsed.ADAPTER === "mock"
        ? "simulation"
        : parsed.MC_HOST + ":" + parsed.MC_PORT),
    players: parsed.MC_PLAYERS.split(",")
      .map((x) => x.trim())
      .filter(Boolean),
    uuids: parsed.MC_PLAYER_UUIDS.toLowerCase()
      .split(",")
      .map((x) => x.trim())
      .filter(Boolean),
  };
}
export type Config = ReturnType<typeof config>;
