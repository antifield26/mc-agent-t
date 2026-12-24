import { z } from "zod";
import {
  farmStamp,
  farmWindow,
  farmTime,
  lastClosedWindow,
  type FarmPolicy,
  type farmPresence,
} from "./farm-time.ts";
import { retreatReport } from "./farm-retreat.ts";

const total = z.int().nonnegative();
const report = farmStamp
  .extend({
    until: z.int().positive(),
    finished: z.int().positive().optional(),
    steps: total,
    meals: total,
    cleared: total,
    planted: total,
    harvested: total,
    bread: total,
    recovered: total.optional(),
    retreat: retreatReport.optional(),
    reason: z.string().max(160),
  })
  .refine(
    ({ start, until, steps, finished, retreat: r }) =>
      !r ||
      (r.since >= start &&
        r.since < until &&
        r.moved <= steps &&
        ((r.status !== "clear" && r.status !== "checking") || r.moved > 0) &&
        (!finished || r.status === "clear" || r.status === "stopped")),
  );
export type FarmReport = z.infer<typeof report>;
const skip = z.strictObject({
  start: farmStamp.shape.start,
  reason: z.string().max(80),
});
export const farmRecord = z.strictObject({
  paused: z.boolean(),
  last: report.optional(),
  skipped: skip.optional(),
});

export type FarmRecord = z.infer<typeof farmRecord>;
type Context = {
  policy?: FarmPolicy;
  server?: z.infer<typeof farmPresence>;
  now: number;
  active: boolean;
  invalid: boolean;
  mismatch: boolean;
  clockReady: boolean;
  configured: boolean;
};

// Read-only projection shared by the private reply, CLI and dashboard.
// Do not forward the lease, corridor, or any entity coordinates.
export function farmView(
  { last, skipped, paused }: FarmRecord,
  {
    policy,
    server,
    now,
    active,
    invalid,
    mismatch,
    clockReady,
    configured,
  }: Context,
) {
  const enabled = !!policy;
  const blocked = invalid || !!server?.blocked || mismatch || !clockReady;
  const slot = policy ? farmWindow(policy, now) : undefined;
  const closed = policy ? lastClosedWindow(policy, now) : undefined;
  const unrecorded =
    !active &&
    !paused &&
    !blocked &&
    closed &&
    last?.finished &&
    last.start === server?.last?.start &&
    last.count === server.last.count &&
    Math.abs(server.time - now) <= 2000 &&
    closed > Math.max(last.start, skipped?.start ?? 0)
      ? closed
      : undefined;
  const missed = unrecorded
    ? `按当前时间表，北京时间 ${farmTime(unrecorded)} 未见尝试记录，不补跑。`
    : skipped
      ? `北京时间 ${farmTime(skipped.start)} 跳过，${skipped.reason}。`
      : "";
  function status() {
    if (!slot) return "未启用空服农务。";
    if (paused) return "空服农务已暂停。";
    if (invalid) return "空服农务记录待核。";
    if (mismatch) return "空服农务时间表不一致，暂停上线。";
    if (blocked) return "空服农务等待核对时钟或服务端记录。";
    if (!server) return "空服农务等待确认服务器状态。";
    if (!configured) return "空服农务等待恢复值守授权。";
    if (active && last)
      return `空服农务进行中，${last.reason}，最晚北京时间 ${farmTime(last.until)} 收工。`;
    return `下次空服农务窗口为北京时间 ${farmTime(slot.next)}。`;
  }
  const retreat = last?.retreat;
  const result = retreat
    ? `短撤已核实 ${retreat.moved} 格，` +
      (retreat.status === "clear" ? "通过连续安全复查。" : "未恢复农务。")
    : "";
  const past = last?.finished
    ? `上次打草 ${last.cleared} 次，播种 ${last.planted} 格，收麦 ${last.harvested} 株，做了 ${last.bread} 个面包。` +
      result +
      last.reason +
      "。" +
      (last.recovered ? "收工后已核实原回执。" : "")
    : "";
  return {
    enabled,
    paused,
    active,
    blocked,
    mismatch,
    connected: !!server,
    serverBusy: server?.busy,
    windowEnds: slot?.end,
    policy,
    next: slot?.next,
    unrecorded,
    skipped: skipped && { ...skipped },
    last: last && structuredClone(last),
    summary: status() + missed + past,
  };
}
