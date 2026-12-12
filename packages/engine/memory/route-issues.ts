import { randomUUID } from "node:crypto";
import { z } from "zod";
import { policyVersion } from "../cognition/patrol.ts";
import { inside, position, same, type Pos } from "../contracts.ts";
import type { PatrolPolicy } from "../config.ts";
import type { Store } from "./store.ts";

const reading = z.object({
  at: position,
  world: z.string(),
  dimension: z.string(),
  light: z.int().min(0).max(15),
  observedAt: z.number().nonnegative(),
});
export type LightReading = z.infer<typeof reading>;
export type Obstacle = { at: Pos; needs: "air" | "support" };
export type RouteIssue = {
  id: string;
  route: string;
  routeIndex: number;
  cells: LightReading[];
  failures: number;
  nextCheck: number;
  reason?: string;
  obstacle?: Obstacle;
  trip?: {
    walked: number;
    elapsed: number;
    activeAt?: number;
    pendingStep?: number;
  };
};

// A single settings row commits the import marker, segment membership and trip together.
export class RouteIssues {
  readonly issues: RouteIssue[];
  private key: string;
  private policy: PatrolPolicy;
  private store: Store;
  constructor(
    store: Store,
    policy: PatrolPolicy,
    legacy: Iterable<LightReading>,
  ) {
    this.policy = policy;
    this.store = store;
    this.key = "patrol.routeIssues/" + policyVersion(policy);
    const saved = store.get<RouteIssue[] | null>(this.key, null);
    this.issues = saved ?? [];
    if (saved === null) {
      for (const value of legacy) {
        const old = reading.safeParse(value);
        if (old.success) this.apply(old.data);
      }
      this.save();
    } else {
      // A killed process never wrote its final elapsed interval or arrival event.
      for (const issue of saved) {
        const t = issue.trip;
        if (t?.activeAt === undefined) continue;
        t.elapsed = Math.min(
          20000,
          t.elapsed + Math.max(0, Date.now() - t.activeAt),
        );
        if (t.pendingStep) t.walked = Math.min(24, t.walked + t.pendingStep);
        delete t.activeAt;
        delete t.pendingStep;
        this.save();
      }
    }
  }
  save() {
    this.store.set(this.key, this.issues);
  }
  observe(value: LightReading) {
    const resolved: string[] = [];
    if (!this.apply(value, resolved)) return;
    this.save();
    for (const issueId of resolved)
      this.store.log("patrol.cellResolved", { issueId, ...value });
  }
  private apply(value: LightReading, resolved?: string[]) {
    const { at, world, dimension, light } = value;
    const p = this.policy;
    if (p.world !== world || !inside(at, p.zone, dimension)) return false;
    let changed = false;
    for (const [routeIndex, route] of p.routes.entries()) {
      const index = route.points.findIndex((point) => same(point, at));
      if (!route.repairs.includes("light") || index < 0) continue;
      const segments = this.issues.filter((i) => i.routeIndex === routeIndex);
      const existing = segments.find((i) =>
        i.cells.some((c) => same(c.at, at)),
      );
      if (light >= p.minLight) {
        if (
          !existing ||
          existing.cells.some(
            (c) => same(c.at, at) && c.observedAt > value.observedAt,
          )
        )
          continue;
        existing.cells = existing.cells.filter((c) => !same(c.at, at));
        resolved?.push(existing.id);
        if (!existing.cells.length)
          this.issues.splice(this.issues.indexOf(existing), 1);
      } else if (existing) {
        const index = existing.cells.findIndex((c) => same(c.at, at));
        if (existing.cells[index].observedAt >= value.observedAt) continue;
        existing.cells[index] = value;
      } else {
        const adjacent = segments.filter((i) =>
          i.cells.some((c) =>
            [route.points[index - 1], route.points[index + 1]].some(
              (neighbour) => neighbour && same(c.at, neighbour),
            ),
          ),
        );
        const segment = adjacent.find((i) => i.trip) ??
          adjacent[0] ?? {
            id: randomUUID(),
            route: route.name,
            routeIndex,
            cells: [],
            failures: 0,
            nextCheck: 0,
          };
        if (!adjacent.length) this.issues.push(segment);
        segment.cells.push(value);
        for (const other of adjacent.filter((i) => i !== segment)) {
          segment.cells.push(...other.cells);
          this.issues.splice(this.issues.indexOf(other), 1);
        }
      }
      changed = true;
    }
    return changed;
  }
  defer(issue: RouteIssue, reason: string, obstacle?: Obstacle) {
    const repeated =
      reason === issue.reason &&
      (obstacle && issue.obstacle
        ? obstacle.needs === issue.obstacle.needs &&
          same(obstacle.at, issue.obstacle.at)
        : obstacle === issue.obstacle);
    issue.failures = repeated ? issue.failures + 1 : 1;
    issue.nextCheck =
      Date.now() +
      Math.min(1800000, 30000 * 2 ** Math.min(6, issue.failures - 1));
    issue.reason = reason;
    issue.obstacle = obstacle;
    delete issue.trip;
    this.save();
  }
}
