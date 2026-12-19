import {
  cleared,
  inspectionStep,
  neighbours,
} from "../cognition/inspection.ts";
import { policyVersion } from "../cognition/patrol.ts";
import { survey } from "../cognition/patrol.ts";
import { distance, inside, same, type Pos } from "../contracts.ts";
import type { PatrolPolicy } from "../config.ts";
import type {
  RouteIssues,
  RouteIssue,
  Obstacle,
} from "../memory/route-issues.ts";
import type { Scheduler } from "./scheduler.ts";
import { RoadChanged } from "./spatial.ts";

type Host = Pick<
  Scheduler,
  "adapter" | "session" | "skills" | "stopped" | "goals" | "store" | "cfg"
>;
export class RouteInspection {
  private host: Host;
  private policy: PatrolPolicy;
  private memory: RouteIssues;
  private light: (at: Pos, signal: AbortSignal) => Promise<number | null>;
  private actionable: () => void;
  private inspecting?: AbortController;
  private nextInspection = 0;
  constructor(
    host: Host,
    policy: PatrolPolicy,
    memory: RouteIssues,
    measure: RouteInspection["light"],
    actionable: () => void,
  ) {
    this.host = host;
    this.policy = policy;
    this.memory = memory;
    this.light = measure;
    this.actionable = actionable;
  }
  interrupt() {
    this.inspecting?.abort();
  }
  private visible(at: Pos, from: Pos) {
    const { adapter } = this.host;
    return distance(from, at) <= 48 && adapter.blockAt(at) !== null;
  }
  private siteObstacle(issue: RouteIssue): Obstacle | undefined {
    const p = this.policy;
    const route = p.routes[issue.routeIndex];
    let witness: Obstacle | undefined;
    for (const cell of issue.cells) {
      for (const at of neighbours(cell.at)) {
        if (
          !inside(at, p.zone) ||
          route.points.some((point) => same(point, at))
        )
          continue;
        const checks: Obstacle[] = [
          { at, needs: "air" },
          { at: { ...at, y: at.y - 1 }, needs: "support" },
        ];
        const obstacle = checks.find((c) => !cleared(this.host.adapter, c));
        if (!obstacle) return;
        if (!witness && this.host.adapter.blockAt(obstacle.at) !== null)
          witness = obstacle;
      }
    }
    return witness;
  }
  candidate() {
    const { adapter, session } = this.host;
    const memory = this.memory,
      policy = this.policy,
      now = Date.now();
    if (
      !memory.issues.length ||
      this.inspecting ||
      this.host.stopped ||
      !session.allowed() ||
      now < this.nextInspection
    )
      return;
    const world = adapter.snapshot();
    if (
      !world.online ||
      world.world !== policy.world ||
      world.danger ||
      !inside(world.at, policy.zone, world.dimension) ||
      (session.view().mode === "always" &&
        !world.entities.some(
          (e) => e.kind === "player" && e.name !== world.username,
        ))
    )
      return;
    const hints = this.host.store.get<Record<string, { time: number }>>(
      "route.hints/" + policyVersion(policy),
      {},
    );
    const ranked = [...memory.issues].sort(
      (a, b) => (hints[b.route]?.time ?? 0) - (hints[a.route]?.time ?? 0),
    );
    return (
      memory.issues.find((i) => i.trip) ??
      ranked.find(
        (i) =>
          i.nextCheck <= now ||
          (i.obstacle &&
            this.visible(i.obstacle.at, world.at) &&
            cleared(adapter, i.obstacle)),
      )
    );
  }
  async inspectIdle(parent?: AbortSignal, id?: string) {
    const issue = this.candidate(),
      { adapter, skills, session } = this.host,
      memory = this.memory,
      policy = this.policy,
      world = adapter.snapshot();
    if (!issue || (id && issue.id !== id)) return;
    this.nextInspection = Date.now() + 1000;
    const controller = new AbortController();
    this.inspecting = controller;
    const resuming = !!issue.trip;
    const trip: NonNullable<RouteIssue["trip"]> = (issue.trip ??= {
      walked: 0,
      elapsed: 0,
    });
    const start = (trip.activeAt = Date.now());
    memory.save();
    const left = Math.max(1, 20000 - trip.elapsed);
    const deadline = AbortSignal.timeout(Math.ceil(left));
    const signal = AbortSignal.any([
      controller.signal,
      deadline,
      ...(parent ? [parent] : []),
    ]);
    let last = world.at;
    let vetoes = 0;
    const walked = (at: Pos) => {
      const delta = distance(last, at);
      trip.walked += delta;
      last = at;
      if (trip.pendingStep)
        trip.pendingStep = Math.max(0, trip.pendingStep - delta);
      memory.save();
    };
    adapter.events.on("walked", walked);
    try {
      while (memory.issues.includes(issue)) {
        signal.throwIfAborted();
        if (
          trip.walked >= 24 ||
          trip.elapsed + Math.max(0, Date.now() - start) >= 20000
        ) {
          memory.defer(issue, "本趟复查额度已用尽");
          break;
        }
        const current = adapter.snapshot();
        if (
          !session.allowed() ||
          !current.online ||
          current.danger ||
          current.world !== policy.world ||
          !inside(current.at, policy.zone, current.dimension)
        )
          break;
        const unseen: Pos[] = [];
        let waitingForLight = false;
        const lights = new Map<string, number>();
        for (const { at } of [...issue.cells]) {
          if (!this.visible(at, current.at)) {
            unseen.push(at);
            continue;
          }
          const level = await this.light(at, signal);
          signal.throwIfAborted();
          if (level === null) waitingForLight = true;
          else {
            lights.set(JSON.stringify(at), level);
          }
        }
        if (!memory.issues.includes(issue)) break;
        const candidates = survey(
          policy,
          adapter,
          adapter.snapshot(),
          [...this.host.goals.values()],
          lights,
          undefined,
          this.host.cfg.limits.patrol?.limits,
        );
        if (
          candidates.some(
            (c) =>
              c.kind === "light" &&
              issue.cells.some((cell) => same(cell.at, c.check)),
          )
        ) {
          delete issue.trip;
          issue.nextCheck = Date.now() + 3000;
          memory.save();
          this.actionable();
          break;
        }
        // Recheck accessible cells independently; missing cells remain on this segment.
        const target = unseen.sort(
          (a, b) => distance(current.at, a) - distance(current.at, b),
        )[0];
        if (!target) {
          if (waitingForLight) {
            memory.defer(issue, "等待服务端确认可见格的亮度");
            break;
          }
          memory.defer(
            issue,
            "复测仍暗，等待可用落点、额度或原施工单",
            this.siteObstacle(issue),
          );
          break;
        }
        if (resuming && distance(current.at, target) > 48 + 24 - trip.walked) {
          memory.defer(issue, "从当前位置无法在剩余额度内复测");
          break;
        }
        const left = 24 - trip.walked;
        const view = skills.spatial?.view(current, "inspection", left);
        const { step, obstacle } = inspectionStep(
          adapter,
          policy.zone,
          current.at,
          target,
          left,
          view && {
            allowed: (a, b) => view.check(a, b).passage.state === "clear",
            toward: (ends) =>
              view.preference
                ? view.map.route(current.at, ends, left, view.preference)?.[1]
                : undefined,
          },
        );
        if (!step) {
          memory.defer(issue, "已确认可走的路段到此为止", obstacle);
          break;
        }
        trip.pendingStep = 1 + Math.abs(current.at.y - step.y);
        memory.save();
        let verified;
        try {
          verified = await skills.walk(
            current.at,
            step,
            signal,
            issue.id,
            view,
          );
        } catch (e) {
          if (!(e instanceof RoadChanged)) throw e;
          delete trip.pendingStep;
          memory.save();
          if (++vetoes <= 3) continue;
          throw e;
        }
        vetoes = 0;
        signal.throwIfAborted();
        if (verified && view) skills.spatial?.publish(view, [verified]);
        const arrived = adapter.snapshot().at;
        if (!same(arrived, last)) walked(arrived);
        trip.walked += trip.pendingStep ?? 0;
        delete trip.pendingStep;
      }
    } catch (error) {
      if (!controller.signal.aborted && memory.issues.includes(issue))
        memory.defer(
          issue,
          deadline.aborted
            ? "本趟复查时间已用尽"
            : error instanceof Error
              ? error.message
              : String(error),
        );
    } finally {
      adapter.events.off("walked", walked);
      if (issue.trip) {
        trip.elapsed = Math.min(
          20000,
          trip.elapsed + Math.max(0, Date.now() - start),
        );
        delete trip.activeAt;
        delete trip.pendingStep;
        memory.save();
      }
      this.inspecting = undefined;
    }
  }
}
