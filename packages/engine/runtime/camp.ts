import { isDeepStrictEqual } from "node:util";
import { defaultReview } from "../limits.ts";
import {
  cabinNeeds,
  observeShelterMaterials,
  shelterTable,
} from "../cognition/shelter.ts";
import { reserved } from "../cognition/patrol.ts";
import { inside, type Goal, type World } from "../contracts.ts";
import { beijingDay, type Resource } from "../memory/action-ledger.ts";
import { blocksIdleWork } from "./work-selection.ts";
import type { Scheduler } from "./scheduler.ts";
import type { ShelterJob } from "./shelter-job.ts";

export const reviewInterrupted = "上次复勘中断，还未完成场地和材料核对";
export const siteUnavailable = "授权施工区内暂时找不到可用场地";
export const missingLogs = "授权范围内没有核实到可达的橡木原木";
export const missingCoal = "授权范围内没有核实到可达的煤矿石";
export const insufficientBudget = "原单剩余步数或试点额度不足，未开始施工";
export const campOwner = "00000000-0000-4000-8000-000000000000";
const intervals = [30_000, 300_000, 1_800_000];

const cabinPlacements = 57;
const needsLighting = "空闲时复查可达的露天煤，也可等背包有未预留的火把或煤";
const probes = new WeakMap<ShelterJob, number>();
type Host = Pick<
  Scheduler,
  | "store"
  | "cfg"
  | "goals"
  | "session"
  | "stopped"
  | "survival"
  | "handoffs"
  | "patrol"
  | "adapter"
>;
type CampGoal = Goal & { shelter: ShelterJob };

function registered(host: Host): CampGoal | undefined {
  const pilot = host.cfg.pilot;
  if (!pilot) return;
  const id = host.store.get<string | undefined>(
    "pilot.shelter/" + pilot.version,
    undefined,
  );
  const g = id && host.goals.get(id);
  if (
    !g ||
    g.actor !== "autonomy" ||
    g.intent.kind !== "base" ||
    g.shelter?.owner !== campOwner ||
    g.world !== host.cfg.world ||
    g.dimension !== "overworld" ||
    g.request ||
    g.dialogue ||
    g.order ||
    g.maintenance ||
    g.assistance ||
    g.guide ||
    g.restock
  )
    return;
  return g as CampGoal;
}

export function interruptedReview(g: Goal) {
  const j = g.shelter;
  return (
    !!j?.review?.automatic &&
    g.actor === "autonomy" &&
    !j.plan &&
    !j.pending &&
    !j.started &&
    g.steps === 0
  );
}

export function waitingForReview(host: Host, g: Goal) {
  if (g.state !== "paused" || registered(host) !== g) return false;
  const j = g.shelter!;
  if (j.waiting === "site") return g.reason === siteUnavailable;
  if (j.waiting === "review")
    return g.reason === reviewInterrupted && interruptedReview(g);
  // A lighting wait is only created by a previous automatic site review.
  // Never interpret a model reply or a manual pause as a retry condition.
  return (
    j.waiting === "lighting" &&
    g.reason === missingCoal &&
    j.review?.automatic === true &&
    !!j.survey &&
    j.survey.accepted > 0 &&
    Number.isSafeInteger(j.survey.at) &&
    j.survey.at >= j.review.at &&
    j.survey.at <= (j.waitingSince ?? 0)
  );
}

// A deadline only authorizes a fresh observation. It never grants any skill,
// placement, inventory or server-side write permission.
export function reviewWindow(
  job: ShelterJob,
  now: number,
  { daily, total: limit } = defaultReview,
) {
  const last = job.review,
    day = beijingDay(now);
  const total = last?.total ?? 0,
    today = last?.day === day ? last.today : 0;
  const counts = { total, today, daily, limit };
  const since = job.waitingSince;
  if (
    !Number.isSafeInteger(since) ||
    !since ||
    since < 0 ||
    since > now ||
    (last &&
      (!Number.isSafeInteger(last.at) ||
        last.at < 1 ||
        last.at > since ||
        last.day !== beijingDay(last.at) ||
        !Number.isSafeInteger(last.total) ||
        total < 1 ||
        !Number.isSafeInteger(last.today) ||
        last.today < 1 ||
        last.today > 64 ||
        last.total > 4096 ||
        last.today > total))
  )
    return { ...counts, reason: "复勘记录或时间待核对" };
  if (total >= limit) return { ...counts, reason: "原单复勘次数已用完" };
  const midnight = Date.parse(day + "T00:00:00+08:00") + 86400000;
  const nextAt = Math.max(
    since + intervals[Math.min(total, intervals.length - 1)],
    today >= daily ? midnight : 0,
  );
  return {
    ...counts,
    nextAt,
    reason: now < nextAt ? "等待下次复勘时间" : undefined,
  };
}

export function reviewAuthorized(host: Host, g: Goal) {
  const { cfg, store } = host,
    j = g.shelter;
  return (
    cfg.PILOT_SITE_REVIEW &&
    cfg.sessionMode === "dynamic" &&
    cfg.pilot &&
    registered(host) === g &&
    g.confirmed &&
    !g.legacyReview &&
    !g.emergencyHold &&
    j &&
    j.revision === 1 &&
    j.clarifications.length === 0 &&
    j.requirementsRevision === 1 &&
    j.requirements?.kind === "build" &&
    j.requirements.material === "oak_planks" &&
    isDeepStrictEqual(cfg.shelter, j.policy) &&
    store.ledger.scope === cfg.pilot.version &&
    (!j.review || j.review.version === cfg.pilot.version) &&
    (!cfg.patrol || host.patrol.mode() === "active")
  );
}

export function remaining(host: Pick<Host, "store">, name: Resource) {
  return host.store.ledger.remaining(name);
}

function eligible(host: Host, g: CampGoal) {
  const j = g.shelter;
  if (!waitingForReview(host, g)) return "仅符合条件的无场地原单可以自动复勘";
  if (!host.cfg.PILOT_SITE_REVIEW) return "未启用自动复勘";
  if (!reviewAuthorized(host, g)) return "原单授权或值守状态待核对";
  if (
    j.started !== false ||
    j.plan ||
    j.planRevision !== undefined ||
    j.planSequence !== 0 ||
    j.cleared !== 0 ||
    j.clearedCells.length ||
    j.built.length ||
    j.pending ||
    j.recheckTool ||
    j.rejectedSites.length ||
    j.skippedSupply?.length ||
    g.anchor ||
    g.steps !== 0 ||
    g.actionCheckpoint ||
    g.receiptAction ||
    host.store.db
      .prepare("SELECT 1 FROM actions WHERE goal=? LIMIT 1")
      .get(g.id)
  )
    return "已有施工、选址或动作记录，等待人工核对";
  if (
    g.elapsed < 0 ||
    !Number.isFinite(g.elapsed) ||
    g.elapsed >= host.cfg.GOAL_TIMEOUT_MS ||
    host.cfg.MAX_STEPS <= cabinPlacements
  )
    return "原单时间或步数预算不足";
}

function unavailable(host: Host, g: Goal, w: World) {
  if (host.stopped) return "已急停";
  if (host.handoffs.pending || host.session.handoffsBlocked())
    return "递交凭证待核";
  if (!host.session.allowed() || !w.online) return "等待玩家认证在线和角色就绪";
  if (w.world !== g.world || !inside(w.at, host.cfg.zone, w.dimension))
    return "等待回到授权范围";
  if (
    w.danger ||
    w.health <= 6 ||
    w.food <= 6 ||
    host.survival.wait(g, w) ||
    (host.cfg.SELF_CARE && host.survival.view(w).limited)
  )
    return "先避险或补给";
  if (
    [...host.goals.values()].some(
      (other) => other !== g && blocksIdleWork(other),
    ) ||
    host.store.ledger.pending().length
  )
    return "先处理其他任务或待核动作";
  if (
    host.store
      .get<string[]>("disabled", [])
      .some((id) =>
        ["placeBlock", "collectBlock", "moveTo", "craftItem"].includes(id),
      )
  )
    return "施工技能已停用";
  if (
    remaining(host, "placement") < cabinPlacements ||
    remaining(host, "torches") < 1
  )
    return "现有放置或照明额度不足";
  if (g.shelter?.waiting === "lighting") {
    const others = [...host.goals.values()].filter((other) => other !== g);
    if (
      !["torch", "coal"].some(
        (item) => (w.inventory[item] ?? 0) > reserved(item, others),
      )
    )
      return needsLighting;
  }
}

// A handoff may supply an already documented lighting shortage. An unstarted
// survey, a generic lack of tools or a manual pause is never such a request.
export function campNeedsTorch(host: Host, w: World) {
  return !!torchOrder(host, w);
}
export function torchOrder(host: Host, w: World) {
  const g = registered(host);
  return g &&
    g.shelter.waiting === "lighting" &&
    !host.stopped &&
    host.session.allowed() &&
    !host.session.handoffsBlocked() &&
    !host.handoffs.pending &&
    !host.store.ledger.pending().length &&
    !w.danger &&
    !eligible(host, g) &&
    "nextAt" in reviewWindow(g.shelter, Date.now(), host.cfg.limits.review) &&
    remaining(host, "placement") >= cabinPlacements &&
    remaining(host, "torches") >= 1 &&
    !host.store
      .get<string[]>("disabled", [])
      .some((id) =>
        ["placeBlock", "collectBlock", "moveTo", "craftItem"].includes(id),
      ) &&
    w.online &&
    w.world === g.world &&
    inside(w.at, host.cfg.zone, w.dimension) &&
    !w.inventory.torch &&
    !w.inventory.coal &&
    !reserved("torch", [...host.goals.values()])
    ? g.id
    : undefined;
}

// Never run pathfinding in a status, dialogue or handoff request. A failed
// read spends no review and cannot be replayed as positive evidence.
function lightingReady(host: Host, g: CampGoal, w: World, now: number) {
  const job = g.shelter,
    { adapter } = host;
  if (
    !adapter.observedPath ||
    !adapter.siteConflict ||
    !remaining(host, "coal")
  )
    return false;
  const last = probes.get(job);
  if (last !== undefined && now - last < 30_000) return false;
  probes.set(job, now);
  const budget = cabinNeeds(w.inventory, !!shelterTable(adapter, job.policy));
  if (
    budget.logs > remaining(host, "logs") ||
    budget.placement > remaining(host, "placement") ||
    budget.placement + budget.crafts + budget.logs + budget.coal >=
      host.cfg.MAX_STEPS
  )
    return false;
  const read = (block: string) =>
    observeShelterMaterials(adapter, w, job.policy, [], [block], true).sources;
  return (
    !!read("coal_ore").coal_ore && (!budget.logs || !!read("oak_log").oak_log)
  );
}

// Called only from the idle branch of the serialized scheduler. The caller
// persists the new counters and queued state together before dispatch.
export function beginReview(host: Host, w: World, now = Date.now()) {
  if (!host.cfg.PILOT_SITE_REVIEW) return;
  const g = registered(host);
  if (!g || !waitingForReview(host, g)) return;
  const time = reviewWindow(g.shelter, now, host.cfg.limits.review);
  if (time.reason || eligible(host, g)) return;
  const reason = unavailable(host, g, w);
  if (reason && (reason !== needsLighting || !lightingReady(host, g, w, now)))
    return;
  // A slow read-only probe can outlive the last authenticated sample.
  // Don't consume a review on a stale session.
  if (!host.session.allowed()) return;
  g.shelter.review = {
    version: host.cfg.pilot!.version,
    at: now,
    day: beijingDay(now),
    today: time.today + 1,
    total: time.total + 1,
    automatic: true,
    // The first survey after a site wait may also discover a lighting
    // shortage. Keep the same bound through re-planning and manual resume.
    surfaceCoal: true,
  };
  return g;
}

function observation(j: ShelterJob) {
  const s = j.survey;
  if (!s) return "还没有留存勘察明细。";
  if (s.accepted) {
    const seen = "上次勘察找到 " + s.accepted + " 处候选地。";
    return j.waiting === "lighting"
      ? seen + "当时没能确认授权范围内有可达的煤矿石。"
      : seen;
  }
  if (!s.checked) return "上次没能检查到授权范围内的地块。";
  if (!s.footprints) return "上次没找到支撑、净空和占用都合适的地块。";
  if (!s.entrances) return "上次没有找到能用的出入口。";
  if (s.protected === s.entrances)
    return "上次候选地或入口没通过设施避让检查。";
  return "上次没能确认到达入口的路线。";
}

function publicProgress(g: CampGoal) {
  switch (g.state) {
    case "succeeded":
      return "完工时已核实门和室内照明";
    case "cancelled":
      return "已取消";
    case "failed":
      return "任务失败，需人工核对";
    case "archived":
      return "已归档";
    case "approval":
      return "等待审批";
    case "queued":
      return "等待调度和现场复核";
    case "running":
      return g.shelter.plan ? "正在备料或施工" : "正在核查场地和用料";
    case "paused":
      // Other reasons can contain model text, coordinates or operator details.
      if ([missingLogs, missingCoal, insufficientBudget].includes(g.reason))
        return g.reason;
      return g.shelter.waiting === "input"
        ? "等待核对施工要求或材料"
        : "已暂停，等待人工核对";
  }
}

export function campView(host: Host, w = host.adapter.snapshot()) {
  const enabled = host.cfg.PILOT_SITE_REVIEW;
  const g = registered(host);
  if (!g) return { enabled, summary: "当前没有登记自主营地木屋。" };
  const j = g.shelter,
    time = reviewWindow(j, Date.now(), host.cfg.limits.review);
  const waiting = waitingForReview(host, g);
  const block = waiting ? eligible(host, g) : undefined;
  const nextAt =
    waiting && !block && "nextAt" in time ? time.nextAt : undefined;
  const reason =
    host.stopped || g.emergencyHold
      ? "已急停，需人工恢复"
      : waiting
        ? (block ?? time.reason ?? unavailable(host, g, w) ?? "空闲时复勘")
        : publicProgress(g);
  const status = j.built.length
    ? "已记录 " + j.built.length + "/" + cabinPlacements + " 处放置"
    : j.cleared
      ? "已开始整地"
      : g.steps
        ? "尚未放置房屋方块"
        : "尚未动工";
  const when =
    nextAt && nextAt > Date.now()
      ? "最早复勘时间为 " +
        new Date(Math.ceil(nextAt / 1000) * 1000 + 8 * 3600000)
          .toISOString()
          .slice(5, 19)
          .replace("T", " ") +
        "（北京时间），还要等玩家在线且现场安全。"
      : "";
  const incomplete = waiting && j.waiting === "review";
  const seen =
    (incomplete ? reviewInterrupted + "。" : observation(j)) +
    (nextAt && j.waiting === "lighting" && reason !== needsLighting
      ? "空闲时会复查可达的露天煤，背包有可用的火把或煤也能继续。"
      : "");
  const summary =
    "营地木屋" +
    status +
    "。" +
    (g.state === "succeeded"
      ? ""
      : waiting && !incomplete && !j.survey
        ? "上次没找到可用场地。"
        : seen) +
    (when || reason + "。");
  return {
    enabled,
    goalId: g.id,
    number: j.number,
    state: g.state,
    built: j.built.length,
    placements: cabinPlacements,
    survey: j.survey,
    observation:
      waiting && !incomplete && !j.survey
        ? "上次没找到可用场地，旧单未记录明细。"
        : seen,
    reason,
    summary,
    canPause: waiting && !!nextAt,
    review: {
      total: time.total,
      today: time.today,
      limit: time.limit,
      daily: time.daily,
      lastAt: j.review?.at,
      nextAt,
    },
  };
}
