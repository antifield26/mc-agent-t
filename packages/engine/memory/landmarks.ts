import { guideKey, type GuideMap } from "../cognition/guide-path.ts";
import type { Config } from "../config.ts";
import {
  distance,
  inside,
  type MinecraftAdapter,
  type Pos,
  type World,
} from "../contracts.ts";
import type { Store } from "./store.ts";
import { scopeSQL, type RoadBook } from "./roads.ts";

export const landmarkTables = `
  CREATE TABLE landmark_observations(
    world TEXT NOT NULL, dimension TEXT NOT NULL, authority TEXT NOT NULL, radius INTEGER NOT NULL,
    key TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('present','missing','clear','blocked')),
    prior TEXT, changed INTEGER NOT NULL, checked INTEGER NOT NULL,
    PRIMARY KEY(world,dimension,authority,radius,key)
  ) STRICT;
  CREATE INDEX landmark_checked ON landmark_observations(checked);
`;
type Site = {
  key: string;
  label: string;
  at: Pos;
} & ({ block: "chest" | "crafting_table" | "furnace" } | { points: Pos[] });
type State = "present" | "missing" | "clear" | "blocked";
type Reading = {
  key: string;
  state: State;
  prior: State | null;
  checked: number;
  changed: number;
};
const maxSites = 512;
const heartbeat = 60000;

function sites(c: Config, dimension: string): Site[] {
  const result: Site[] = [];
  const add = (s: Site) => {
    if (inside(s.at, c.zone, dimension) && !result.some((o) => o.key === s.key))
      result.push(s);
  };
  if (c.chest?.world === c.world && c.chest.dimension === dimension)
    add({ key: "chest", label: "营地共用箱", at: c.chest.at, block: "chest" });
  if (c.patrol?.world === c.world && c.patrol.zone.dimension === dimension) {
    for (const r of c.patrol.routes)
      add({
        key: "route/" + r.name,
        label: r.name,
        at: r.points[0],
        points: r.points,
      });
    const table = c.patrol.provision?.table;
    if (table)
      add({
        key: "crafting_table/" + guideKey(table),
        label: "工作台",
        at: table,
        block: "crafting_table",
      });
  }
  for (const s of c.pilot?.workstations ?? [])
    add({
      key: s.block + "/" + guideKey(s.at),
      label: s.block === "furnace" ? "熔炉" : "工作台",
      at: s.at,
      block: s.block,
    });
  return result;
}

// Landmarks are read-only observations of the current policy's public
// catalog. A clear route has visible geometry, but has no walking credit.
export class Landmarks {
  private readonly store: Store;
  private readonly cfg: Config;
  private readonly adapter: MinecraftAdapter;
  constructor(store: Store, cfg: Config, adapter: MinecraftAdapter) {
    this.store = store;
    this.cfg = cfg;
    this.adapter = adapter;
  }

  private past(book: RoadBook) {
    const records = this.store.db
      .prepare(
        `SELECT key,state,prior,changed,checked FROM landmark_observations
      WHERE ${scopeSQL}`,
      )
      .all(...book.scope) as Reading[];
    return new Map(records.map((r) => [r.key, r]));
  }

  summary(book: RoadBook) {
    const last = this.past(book);
    return sites(this.cfg, book.scope[1]).map(({ key, label, at }) => ({
      label,
      at,
      key,
      reading: last.get(key) ?? null,
    }));
  }

  private observe(site: Site, w: World, map: GuideMap, range: number) {
    if ("block" in site) {
      if (distance(w.at, site.at) > range) return;
      const here = this.adapter.blockAt(site.at);
      if (here === null) return;
      return here === site.block ? "present" : "missing";
    }
    if (site.points.some((p) => distance(w.at, p) > range)) return;
    let unknown = false;
    for (let i = 1; i < site.points.length; i++) {
      const p = map.passage(site.points[i - 1], site.points[i]);
      if (p.state === "danger") return "danger";
      if (p.state === "restricted" || p.state === "unknown") unknown = true;
      else if (p.state !== "clear") return "blocked";
    }
    return unknown ? undefined : "clear";
  }

  sample(
    book: RoadBook,
    w: World,
    map: GuideMap,
    range: number,
    now: number,
    key?: string,
  ) {
    const records = this.past(book);
    let wrote = false;
    let response: string | undefined;
    for (const site of sites(this.cfg, w.dimension)) {
      if (key && site.key !== key) continue;
      const past = records.get(site.key);
      const seen = this.observe(site, w, map, range);
      if (key) response = this.reply(seen, past);
      if (!seen || seen === "danger" || (past && past.checked > now)) continue;
      if (past && past.state === seen && now - past.checked < heartbeat)
        continue;
      const changed = past?.state !== seen;
      this.store.db
        .prepare(
          `INSERT OR REPLACE INTO landmark_observations
        (world,dimension,authority,radius,key,state,prior,changed,checked)
        VALUES(?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          ...book.scope,
          site.key,
          seen,
          changed ? (past?.state ?? null) : past.prior,
          changed ? now : past.changed,
          now,
        );
      wrote = true;
    }
    if (wrote) {
      this.store.db
        .prepare(
          `DELETE FROM landmark_observations WHERE rowid IN
        (SELECT rowid FROM landmark_observations ORDER BY checked DESC,rowid DESC LIMIT -1 OFFSET ?)`,
        )
        .run(maxSites);
      this.store.events.emit("change", "spatial");
    }
    return response;
  }

  private reply(seen: State | "danger" | undefined, past?: Reading) {
    if (seen === "danger") return "附近有危险，先别走。";
    if (seen === "present") return "刚看到登记位置有箱子，箱里有什么还要另查。";
    if (seen === "missing") return "刚看过，登记位置没有找到共用箱。";
    if (seen === "blocked") return "刚看过，登记路段有一处不符合通行条件。";
    if (seen === "clear") return "刚看过，登记路段的路面和净空符合通行条件。";
    if (!past) return "现在看不全，还不能确认现况。";
    const last = {
      present: "见到箱子",
      missing: "没有看到箱子",
      blocked: "看到通路受阻",
      clear: "看到路面和净空符合通行条件",
    }[past.state];
    return (
      "现在看不全。上次在 " +
      new Date(past.checked).toLocaleString("zh-CN", {
        timeZone: "Asia/Shanghai",
      }) +
      "（北京时间）" +
      last +
      "。"
    );
  }
}
