import { terminal, type Goal, type World } from "../contracts.ts";
import { foodStock } from "../cognition/patrol.ts";
type Rules = {
  urgentWaiting: boolean;
  awaitingReceipt: boolean;
  urgent: (goal: Goal) => boolean;
  priority: (goal: Goal) => number;
  awaitingDecision?: (goal: Goal) => boolean;
  safetyWait?: (goal: Goal) => string | undefined;
};
// Completed orders keep their reservation flag as part of the audit record.
// Only outstanding work can reserve stock from future idle tasks.
export function blocksIdleWork(g: Goal) {
  return (
    !terminal(g.state) &&
    !!(
      g.state === "queued" ||
      g.state === "running" ||
      g.order?.reserved ||
      g.order?.attempted ||
      (g.restock &&
        (g.restock.allocated > 0 || g.restock.attempt !== undefined)) ||
      g.shelter?.pending ||
      g.shelter?.started ||
      g.actionCheckpoint ||
      g.maintenance?.stage === "attempted" ||
      g.maintenance?.plan?.entries.some((e) => e.state === "pending") ||
      (g.assistance?.attempted && !g.assistance.received)
    )
  );
}
export function duty(goal: Goal) {
  if (goal.guide) return "guide";
  return goal.shelter
    ? "shelter"
    : goal.order
      ? "order"
      : goal.restock
        ? "restock"
        : (goal.assistance?.kind ??
          goal.maintenance?.kind ??
          (goal.actor === "route-inspection"
            ? "inspection"
            : goal.intent.kind));
}
// Gathering spare berries moves the worker away from its loaded trail.
// Eating in place and gathering food when it is actually needed still take priority.
export function deferFoodTopUp(job: Goal, carrier: Goal, w: World) {
  return (
    job.maintenance?.kind === "food" &&
    job.maintenance.stage === "planned" &&
    !!carrier.restock &&
    carrier.restock.allocated > 0 &&
    carrier.restock.attempt === undefined &&
    (carrier.state === "queued" || carrier.state === "running") &&
    !carrier.emergencyHold &&
    carrier.world === w.world &&
    carrier.dimension === w.dimension &&
    !w.danger &&
    (w.food === 20 || (w.food >= 14 && foodStock(w) > 0))
  );
}
export function selectWork(goals: Goal[], w: World, rules: Rules) {
  const open = goals.filter((g) => !terminal(g.state));
  const interpreting = new Set(
    open.filter(
      (g) =>
        g.state === "queued" &&
        !g.actionCheckpoint &&
        rules.awaitingDecision?.(g),
    ),
  );
  const holder = open.find(
    (g) =>
      g.order?.reserved ||
      (g.restock &&
        (g.restock.allocated > 0 || g.restock.attempt !== undefined)),
  );
  const administrative = open.some(
    (g) =>
      (g.order || g.restock || g.shelter) &&
      ["queued", "running"].includes(g.state) &&
      !interpreting.has(g),
  );
  function waiting(g: Goal) {
    if (g.emergencyHold || g.state !== "queued") return g.reason || g.state;
    if (interpreting.has(g)) return "等待核对下单人新消息";
    const unsafe = rules.safetyWait?.(g);
    if (unsafe) return unsafe;
    const skill = g.intent.kind === "single" ? g.intent.skill : undefined;
    const eating = skill === "eatFood";
    if (w.danger && g.guide) return "现场有危险";
    if (
      w.danger &&
      !eating &&
      !["getStatus", "getInventory", "observeWorld", "stopAllActions"].includes(
        skill ?? "",
      )
    )
      return "现场有危险";
    if (
      holder &&
      deferFoodTopUp(g, holder, w) &&
      !interpreting.has(holder) &&
      !rules.safetyWait?.(holder)
    )
      return "带货途中，待本批交付后补足口粮";
    if (g.order && !g.order.attempted && rules.urgentWaiting)
      return "等待紧迫协助";
    if ((g.assistance || g.guide) && rules.awaitingReceipt)
      return "等待原交付回执";
    if ((g.assistance || g.guide) && !rules.urgent(g) && administrative)
      return "管理员工作优先";
    if (g.guide && !g.guide.acknowledged) return "等待本人收到带路目的地";
    if (g.guide && rules.urgentWaiting) return "等待紧迫协助";
    if (
      holder &&
      holder !== g &&
      !eating &&
      !g.maintenance &&
      !(
        g.assistance &&
        (holder.state === "paused" ||
          interpreting.has(holder) ||
          rules.urgent(g))
      )
    )
      return "物资已预留给 " + holder.id;
  }
  const waits: { id: string; reason: string }[] = [],
    queue: Goal[] = [];
  for (const g of open) {
    const reason = waiting(g);
    if (reason) waits.push({ id: g.id, reason });
    else queue.push(g);
  }
  queue.sort(
    (a, b) => rules.priority(b) - rules.priority(a) || a.created - b.created,
  );
  return { queue, waits };
}
