import { z } from "zod";
import { position } from "../contracts.ts";
import { retreatSample } from "./farm-retreat.ts";

// Beijing uses UTC+8 throughout the supported operating dates. Epoch times
// also make a wall-clock reversal or a changed schedule easy to detect.
const hour = 3_600_000,
  day = 24 * hour,
  offset = 8 * hour;
export const farmPolicy = z
  .strictObject({
    hours: z.array(z.int().min(0).max(23)).min(1).max(4),
    minute: z.int().min(0).max(59),
    duration: z.int().min(1).max(20),
    requireSync: z.boolean(),
    retreat: z.boolean().optional(),
    phantomWatch: z.boolean().optional(),
    phantomPair: z.boolean().optional(),
    phantomRecheck: z.boolean().optional(),
    canopyWait: z.boolean().optional(),
  })
  .refine(
    (p) => (!p.phantomRecheck && !p.phantomPair) || p.phantomWatch === true,
    "Extended observation requires phantomWatch",
  )
  .refine(
    (p) =>
      p.minute + p.duration <= 60 &&
      p.hours.every((v, i) => i === 0 || p.hours[i - 1] < v),
    "Farm hours must increase and each shift must end in its own hour",
  );
export type FarmPolicy = z.infer<typeof farmPolicy>;

export const farmStamp = z.strictObject({
  start: z.int().positive().multipleOf(60_000),
  count: z.int().min(1).max(4),
});
export type FarmStamp = z.infer<typeof farmStamp>;
export const farmExit = z.enum([
  "arrival",
  "unsafe",
  "hurt",
  "environment",
  "hostile",
  "hostiles",
  "phantom",
  "approaching",
  "watchLost",
  "watchOccluded",
  "watchMissing",
  "watchStale",
  "watchTimeout",
  "noRoute",
  "interrupted",
  "targetLost",
  "additional",
  "deviation",
  "corridor",
  "again",
]);
export const watchSample = z
  .strictObject({
    since: z.int().positive(),
    entity: z.int().nonnegative(),
    second: z.int().nonnegative().optional(),
    recheck: z.literal(true).optional(),
    phase: z.enum(["occluded", "watching", "checking", "clear"]),
  })
  .refine(
    (s) =>
      (!s.recheck || s.second === undefined) &&
      (s.phase !== "occluded" || s.recheck),
  )
  .refine((s) => s.entity !== s.second, "Distinct phantom targets required");
export type WatchSample = z.infer<typeof watchSample>;
export const farmPresence = z.strictObject({
  policy: farmPolicy,
  time: z.int().positive(),
  occupied: z.boolean(),
  busy: z.boolean(),
  account: z.boolean(),
  blocked: z.boolean(),
  last: farmStamp.optional(),
  ended: farmExit.optional(),
  watch: watchSample.optional(),
  canopy: z
    .strictObject({
      from: position,
      to: position,
      phase: z.enum(["moving", "sheltered"]),
    })
    .refine(
      ({ from, to }) =>
        from.y === to.y &&
        Math.abs(from.x - to.x) + Math.abs(from.z - to.z) === 1,
    )
    .optional(),
  retreat: retreatSample.optional(),
  active: z.uuid().optional(),
});

export function farmWindow(p: FarmPolicy, now: number) {
  const midnight = Math.floor((now + offset) / day) * day - offset;
  const slots = p.hours.map((h) => midnight + h * hour + p.minute * 60_000);
  const start = slots.find((t) => now >= t && now < t + p.duration * 60_000);
  return {
    start,
    end: start === undefined ? undefined : start + p.duration * 60_000,
    next: slots.find((t) => t > now) ?? slots[0] + day,
  };
}

// A powered-off host cannot record a skip. This projection is for display
// only. Never synthesize a persisted attempt or guess why a slot is missing.
export function lastClosedWindow(p: FarmPolicy, now: number) {
  const cutoff = now - p.duration * 60_000;
  const midnight = Math.floor((cutoff + offset) / day) * day - offset;
  const slots = p.hours.map((h) => midnight + h * hour + p.minute * 60_000);
  return slots.findLast((t) => t <= cutoff) ?? slots.at(-1)! - day;
}

// Even a changed timetable cannot reopen the same hour or grant a fifth
// attempt. Record the attempt before asking for permission to connect.
export function farmAttempt(
  p: FarmPolicy,
  now: number,
  last?: FarmStamp,
): FarmStamp | undefined {
  const { start } = farmWindow(p, now);
  if (start === undefined || now - start >= 5000) return;
  if (last && Math.floor(last.start / hour) >= Math.floor(start / hour)) return;
  const count =
    last &&
    Math.floor((last.start + offset) / day) ===
      Math.floor((start + offset) / day)
      ? last.count + 1
      : 1;
  if (count <= p.hours.length) return { start, count };
}

export function farmTime(time: number) {
  return new Date(time + offset).toISOString().slice(5, 16).replace("T", " ");
}
