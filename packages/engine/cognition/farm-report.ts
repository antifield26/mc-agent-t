import { z } from "zod";
import {
  farmExit,
  farmStamp,
  farmWindow,
  farmTime,
  lastClosedWindow,
  type FarmPolicy,
  type farmPresence,
} from "./farm-time.ts";
import { retreatReport } from "./farm-retreat.ts";

const total = z.int().nonnegative();
export const watchReport = z.strictObject({
  targets: z.literal(2).optional(),
  since: z.int().positive(),
  status: z.enum(["watching", "checking", "clear", "stopped"]),
});
export type WatchReport = z.infer<typeof watchReport>;

const report = farmStamp
  .extend({
    // A failed reservation can consume a local attempt without a server stamp.
    serverCount: farmStamp.shape.count.optional(),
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
    watch: watchReport.optional(),
    exit: farmExit.optional(),
    reason: z.string().max(160),
  })
  .refine(({ start, until, steps, finished, retreat, watch, exit }) => {
    if ((exit && !finished) || (retreat && watch)) return false;
    const response = watch ?? retreat;
    if (!response) return true;
    return (
      response.since >= start &&
      response.since < until &&
      (!finished ||
        response.status === "clear" ||
        response.status === "stopped") &&
      (!retreat ||
        (retreat.moved <= steps &&
          ((retreat.status !== "clear" && retreat.status !== "checking") ||
            retreat.moved > 0)))
    );
  });
export type FarmReport = z.infer<typeof report>;
const skip = z.strictObject({
  start: farmStamp.shape.start,
  reason: z.string().max(80),
});
const historyLimit = 3;
export const farmRecord = z
  .strictObject({
    paused: z.boolean(),
    last: report.optional(),
    recent: z.array(report).max(historyLimit).optional(),
    skipped: skip.optional(),
  })
  .refine(
    ({ last, recent }) =>
      !recent ||
      recent.every(
        (r, i) =>
          !!r.finished &&
          r.start < (i ? recent[i - 1].start : (last?.start ?? 0)),
      ),
  );

export type FarmRecord = z.infer<typeof farmRecord>;

// Called immediately before replacing last in the same attempt write. The
// snapshot includes any receipt recovered after the previous disconnection.
export function rememberFarm(state: FarmRecord): void {
  const last = state.last;
  if (!last?.finished) return;
  const older = new Map<number, FarmReport>();
  for (const r of state.recent ?? [])
    if (r.finished && r.start < last.start) older.set(r.start, r);
  state.recent = [
    structuredClone(last),
    ...[...older.values()].sort((a, b) => b.start - a.start),
  ].slice(0, historyLimit);
}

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

// Never infer a safety incident from the text of an old report. A gap or a
// schedule change also prevents us from asserting consecutive windows.
function consecutiveStops(records: FarmReport[], policy?: FarmPolicy) {
  if (!policy) return 0;
  let count = 0;
  for (const r of records) {
    if (!r.exit || r.exit === "arrival") break;
    const slot = farmWindow(policy, r.start);
    if (
      slot.start !== r.start ||
      (count && slot.next !== records[count - 1].start)
    )
      break;
    count++;
  }
  return count;
}

function outcome(r: FarmReport) {
  if (r.watch) {
    const what = r.watch.targets === 2 ? "原地观察两只幻翼" : "原地观察幻翼";
    return (
      what +
      (r.watch.status === "clear" ? "后通过连续安全复查。" : "后未恢复农务。")
    );
  }
  if (r.retreat)
    return (
      `短撤已核实 ${r.retreat.moved} 格，` +
      (r.retreat.status === "clear" ? "通过连续安全复查。" : "未恢复农务。")
    );
  return "";
}

const brief = (text: string, max: number) =>
  text.length <= max
    ? text
    : text.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/u, "") + "…";

// Read-only projection shared by the private reply, CLI and dashboard.
// Do not forward the lease, corridor, or any entity coordinates.
export function farmView(
  { last, recent = [], skipped, paused }: FarmRecord,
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
    (last.serverCount ?? last.count) === server.last.count &&
    Math.abs(server.time - now) <= 2000 &&
    closed > Math.max(last.start, skipped?.start ?? 0)
      ? closed
      : undefined;
  const missed = unrecorded
    ? `按当前时间表，北京时间 ${farmTime(unrecorded)} 未见尝试记录，不补跑。`
    : skipped
      ? `北京时间 ${farmTime(skipped.start)} 跳过，${brief(skipped.reason, 24)}。`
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
      return `空服农务进行中，${brief(last.reason, 32)}，最晚北京时间 ${farmTime(last.until)} 收工。`;
    return `下次空服农务窗口为北京时间 ${farmTime(slot.next)}。`;
  }
  const completed = last?.finished ? [last, ...recent] : recent;
  const previous = completed[0];
  const past = previous
    ? `上次打草 ${previous.cleared} 次，播种 ${previous.planted} 格，收麦 ${previous.harvested} 株，做了 ${previous.bread} 个面包，进食 ${previous.meals} 次。` +
      outcome(previous) +
      brief(previous.reason, 32) +
      "。" +
      (previous.recovered ? "收工后已核实原回执。" : "")
    : "";
  const stops = consecutiveStops(completed, policy);
  const streak = stops > 1 ? `连续 ${stops} 个时段因安全检查收工。` : "";
  const success = completed.find((r) => r.harvested || r.bread);
  const harvest =
    success && success !== previous
      ? `此前北京时间 ${farmTime(success.start)} 开窗后` +
        [
          success.harvested && `收麦 ${success.harvested} 株`,
          success.bread && `做了 ${success.bread} 个面包`,
        ]
          .filter(Boolean)
          .join("，") +
        "。"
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
    recent: structuredClone(recent),
    summary: brief(status() + missed + past + streak + harvest, 256),
  };
}
