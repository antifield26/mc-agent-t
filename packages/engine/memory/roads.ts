import { createHash } from "node:crypto";
import type { Config } from "../config.ts";
import type { Pos } from "../contracts.ts";
import { guideKey, type Passage } from "../cognition/guide-path.ts";
import type { Store } from "./store.ts";

export const roadLimits = {
  age: 7 * 86400000,
  capacity: 4096,
  radius: 12,
  batch: 128,
  approach: 8,
  privateDeparture: 4,
};
export const roadTables = `
  CREATE TABLE road_edges(
    world TEXT NOT NULL, dimension TEXT NOT NULL, authority TEXT NOT NULL, radius INTEGER NOT NULL,
    x INTEGER NOT NULL, y INTEGER NOT NULL, z INTEGER NOT NULL,
    u INTEGER NOT NULL, v INTEGER NOT NULL, w INTEGER NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('open','blocked','recheck')),
    surface TEXT NOT NULL, reason TEXT NOT NULL, changed INTEGER NOT NULL,
    source TEXT NOT NULL CHECK(source IN ('guide','supply','inspection')),
    verified INTEGER NOT NULL, walks INTEGER NOT NULL, reused INTEGER NOT NULL, transferred INTEGER NOT NULL,
    PRIMARY KEY(world,dimension,authority,radius,x,y,z,u,v,w),
    CHECK(abs(x-u)+abs(z-w)=1 AND abs(y-v)<=1)
  ) STRICT;
  CREATE INDEX road_verified ON road_edges(verified);
`;

// Preserve the v11 personal route key. Public edges additionally bind the
// protection radius from Fabric. A changed policy starts a separate graph.
export function walkingAuthority({ patrol, zone, pilot, chest }: Config) {
  return createHash("sha256")
    .update(JSON.stringify([patrol, zone, pilot, chest]))
    .digest("hex");
}

export type Duty = "guide" | "supply" | "inspection";
type Edge = {
  rowid: number;
  x: number;
  y: number;
  z: number;
  u: number;
  v: number;
  w: number;
  state: "open" | "blocked" | "recheck";
  surface: string;
  reason: string;
  changed: number;
  verified: number;
  source: Duty;
};
export type Crossing = {
  from: Pos;
  to: Pos;
  surface: string;
  time: number;
  hint?: Duty;
};
export const edgeKey = (a: Pos, b: Pos) => guideKey(a) + ">" + guideKey(b);
export const startOf = (e: Edge) => ({ x: e.x, y: e.y, z: e.z });
export const endOf = (e: Edge) => ({ x: e.u, y: e.v, z: e.w });
export const scopeSQL = "world=? AND dimension=? AND authority=? AND radius=?";
const columns =
  "rowid,x,y,z,u,v,w,state,surface,reason,changed,verified,source";
export function fresh(edge: Edge, now = Date.now()) {
  return (
    edge.state === "open" &&
    edge.verified <= now &&
    now - edge.verified < roadLimits.age
  );
}

export class RoadBook {
  private readonly store: Store;
  readonly scope: [string, string, string, number];

  constructor(store: Store, cfg: Config, dimension: string, radius?: number) {
    this.store = store;
    this.scope = [cfg.world, dimension, walkingAuthority(cfg), radius ?? -1];
  }

  matches(other: RoadBook) {
    return this.scope.every((part, i) => part === other.scope[i]);
  }

  // No owner, destination, task ID or itinerary is stored here. Read only
  // the spatial window relevant to this search, once per observation.
  nearby(center: Pos, range: number, after = 0, limit = roadLimits.capacity) {
    return this.store.db
      .prepare(
        `SELECT ${columns} FROM road_edges WHERE ${scopeSQL}
      AND x BETWEEN ? AND ? AND y BETWEEN ? AND ? AND z BETWEEN ? AND ?
      AND rowid>? ORDER BY rowid LIMIT ?`,
      )
      .all(
        ...this.scope,
        center.x - range,
        center.x + range,
        center.y - range,
        center.y + range,
        center.z - range,
        center.z + range,
        after,
        limit,
      ) as Edge[];
  }

  observe(e: Edge, observation: Passage, now = Date.now()) {
    const s = observation.state;
    if (s === "danger" || s === "restricted" || s === "unknown") return;
    const state = s === "clear" ? "recheck" : "blocked";
    if (
      observation.state === "clear" &&
      e.state !== "blocked" &&
      (e.state === "recheck" || observation.surface === e.surface)
    )
      return;
    const reason =
      s !== "clear" ? s : e.state === "blocked" ? "restored" : "changed";
    if (e.state === state && e.reason === reason) return;
    // Old reads, including reads from a route planned before a yield, may
    // not replace a newer verified crossing.
    const result = this.store.db
      .prepare(
        `UPDATE road_edges SET state=?,reason=?,changed=?
      WHERE ${scopeSQL} AND rowid=? AND verified=? AND changed=? AND state=?`,
      )
      .run(
        state,
        reason,
        now,
        ...this.scope,
        e.rowid,
        e.verified,
        e.changed,
        e.state,
      );
    if (result.changes) {
      Object.assign(e, { state, reason, changed: now });
      this.store.events.emit("change", "spatial");
    }
  }

  record(duty: Duty, crossings: Crossing[]) {
    if (!crossings.length) return;
    this.store.ledger.atomic(() => {
      const add = this.store.db.prepare(`INSERT INTO road_edges
        (world,dimension,authority,radius,x,y,z,u,v,w,state,surface,reason,changed,source,verified,walks,reused,transferred)
        VALUES(?,?,?,?,?,?,?,?,?,?,'open',?,'walked',?,?,?,1,?,?)
        ON CONFLICT DO UPDATE SET state='open', surface=excluded.surface,
        reason=CASE WHEN state='open' THEN reason ELSE 'rewalked' END,
        changed=CASE WHEN state='open' THEN changed ELSE excluded.changed END,
        source=excluded.source, verified=excluded.verified, walks=walks+1,
        reused=reused+excluded.reused, transferred=transferred+excluded.transferred
        WHERE verified<=excluded.verified AND changed<=excluded.verified`);
      for (const { from: a, to: b, surface, time, hint } of crossings)
        add.run(
          ...this.scope,
          a.x,
          a.y,
          a.z,
          b.x,
          b.y,
          b.z,
          surface,
          time,
          duty,
          time,
          Number(!!hint),
          Number(!!hint && hint !== duty),
        );
      this.store.db
        .prepare(
          `DELETE FROM road_edges WHERE rowid IN
        (SELECT rowid FROM road_edges ORDER BY verified DESC,rowid DESC LIMIT -1 OFFSET ?)`,
        )
        .run(roadLimits.capacity);
    });
    this.store.events.emit("change", "spatial");
  }

  summary(now = Date.now()) {
    const row = this.store.db
      .prepare(
        `SELECT count(*) AS total,
      count(*) FILTER (WHERE state='open' AND verified>? AND verified<=?) AS recent,
      count(*) FILTER (WHERE state='blocked') AS blocked,
      count(*) FILTER (WHERE state='recheck') AS recheck,
      coalesce(sum(walks),0) AS walks,coalesce(sum(reused),0) AS reused,
      coalesce(sum(transferred),0) AS transferred
      FROM road_edges WHERE ${scopeSQL}`,
      )
      .get(now - roadLimits.age, now, ...this.scope)!;
    const changes = this.store.db
      .prepare(
        `SELECT ${columns} FROM road_edges
      WHERE ${scopeSQL} AND reason!='walked' ORDER BY changed DESC,rowid DESC LIMIT 5`,
      )
      .all(...this.scope) as Edge[];
    return {
      total: Number(row.total),
      recent: Number(row.recent),
      blocked: Number(row.blocked),
      recheck: Number(row.recheck),
      stale:
        Number(row.total) -
        Number(row.recent) -
        Number(row.blocked) -
        Number(row.recheck),
      walks: Number(row.walks),
      reused: Number(row.reused),
      transferred: Number(row.transferred),
      changes: changes.map((e) => ({
        from: startOf(e),
        to: endOf(e),
        state: e.state,
        reason: e.reason,
        changed: e.changed,
        verified: e.verified,
        source: e.source,
      })),
    };
  }
}
