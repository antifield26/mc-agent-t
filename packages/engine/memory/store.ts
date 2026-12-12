import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import { distance, type Goal, type Pos } from "../contracts.ts";
import { ActionLedger, migrateActions } from "./action-ledger.ts";
import { migrateRestockCooperation } from "../runtime/restock-cooperation.ts";
import { placeTables } from "../runtime/places.ts";
import { roadTables } from "./roads.ts";
import { landmarkTables } from "./landmarks.ts";
export type Memory = {
  id: string;
  kind: "spatial" | "semantic" | "episodic" | "procedural" | "player";
  world: string;
  dimension: string;
  at: Pos;
  label: string;
  confidence: number;
  importance: number;
  time: number;
};
export class Store {
  db: DatabaseSync;
  ledger: ActionLedger;
  events = new EventEmitter<{ change: [string] }>();
  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA journal_mode=WAL; PRAGMA busy_timeout=3000;");
    const version = Number(
      this.db.prepare("PRAGMA user_version").get()?.user_version,
    );
    if (version > 12) throw Error("Unsupported database revision");
    if (!version)
      this.db.exec(`BEGIN;
 CREATE TABLE goals(id TEXT PRIMARY KEY, json TEXT NOT NULL);
 CREATE TABLE events(id INTEGER PRIMARY KEY, time INTEGER NOT NULL, goal TEXT NOT NULL, kind TEXT NOT NULL, detail TEXT NOT NULL);
 CREATE INDEX goal_events ON events(goal,id);
 CREATE TABLE memories(id TEXT PRIMARY KEY, json TEXT NOT NULL);
 CREATE VIRTUAL TABLE memory_search USING fts5(id UNINDEXED,label,tokenize='trigram');
 CREATE TABLE settings(key TEXT PRIMARY KEY, json TEXT NOT NULL);
 PRAGMA user_version=1; COMMIT;`);
    // Older schedulers cannot safely execute the newer persistent job types.
    if (version < 5)
      this.db.exec(`BEGIN IMMEDIATE;
      UPDATE goals SET json=json_set(json, '$.state', 'archived', '$.reason', '旧待审批单已留档，需要执行时请重新下单')
      WHERE json_extract(json,'$.state')='approval';
      PRAGMA user_version=5; COMMIT;`);
    if (version < 6) this.db.exec("PRAGMA user_version=6");
    if (version < 7) this.db.exec("PRAGMA user_version=7");
    if (version < 8) migrateActions(this.db);
    if (version < 9)
      this.db.exec(`BEGIN IMMEDIATE;
        CREATE TABLE dialogue_turns(id TEXT PRIMARY KEY, owner TEXT NOT NULL, world TEXT NOT NULL,
          input TEXT NOT NULL, reply TEXT, delivered INTEGER NOT NULL DEFAULT 0, retry INTEGER NOT NULL DEFAULT 0);
        CREATE INDEX dialogue_pending ON dialogue_turns(retry) WHERE reply IS NULL;
        CREATE INDEX dialogue_history ON dialogue_turns(owner,world);
        CREATE TABLE dialogue_orders(number INTEGER PRIMARY KEY, owner TEXT NOT NULL, world TEXT NOT NULL,
          plan TEXT NOT NULL, notice TEXT NOT NULL DEFAULT '', sent TEXT NOT NULL DEFAULT '');
        CREATE INDEX dialogue_owner ON dialogue_orders(owner,world);
        INSERT OR IGNORE INTO dialogue_orders(number,owner,world,plan)
          SELECT n, owner, world, json_object('number',n,'owner',owner,'world',world,
            'steps',json_array(json_object('task',json(task),'goal',id)),
            'revisions',json_array(json_object('id','legacy/'||id,'text',original)),
            'closed',json(CASE WHEN state IN ('succeeded','failed','cancelled') THEN 'true' ELSE 'false' END))
          FROM (SELECT id, json_extract(json,'$.order.number') n,json_extract(json,'$.order.owner') owner,
            json_extract(json,'$.order.chest.world') world,json_extract(json,'$.state') state,json_extract(json,'$.text') original,
            json_object('kind','deliver','mode','bring','item',json_extract(json,'$.order.item'),'count',json_extract(json,'$.order.count')) task
            FROM goals WHERE json_extract(json,'$.order.item') IN ('oak_log','cobblestone')
            UNION ALL SELECT id,json_extract(json,'$.shelter.number'),json_extract(json,'$.shelter.owner'),
            json_extract(json,'$.world'),json_extract(json,'$.state'),json_extract(json,'$.text'),
            json_object('kind','shelter','request',json_extract(json,'$.text')) FROM goals WHERE json_extract(json,'$.shelter') IS NOT NULL)
          WHERE n IS NOT NULL AND owner IS NOT NULL AND world IS NOT NULL AND state NOT IN ('approval','archived');
        PRAGMA user_version=9; COMMIT;`);
    if (version < 10) {
      this.db.exec("BEGIN IMMEDIATE");
      try {
        migrateRestockCooperation(this.db);
        this.db.exec(placeTables);
        this.db.exec(`ALTER TABLE dialogue_orders ADD COLUMN notice_id TEXT;
          CREATE TRIGGER dialogue_notice_changed AFTER UPDATE OF notice ON dialogue_orders
          WHEN OLD.notice <> NEW.notice BEGIN
            UPDATE dialogue_orders SET notice_id=NULL WHERE number=NEW.number;
          END;`);
        this.db.exec("PRAGMA user_version=10; COMMIT");
      } catch (error) {
        this.db.exec("ROLLBACK");
        throw error;
      }
    }
    if (version < 11) {
      this.db.exec(`BEGIN IMMEDIATE;
        CREATE TABLE guide_routes(
          world TEXT NOT NULL, owner TEXT NOT NULL, dimension TEXT NOT NULL,
          authority TEXT NOT NULL, origin TEXT NOT NULL, destination TEXT NOT NULL,
          trail TEXT NOT NULL, verified INTEGER NOT NULL,
          PRIMARY KEY(world,owner,dimension,authority,origin,destination)
        );
        CREATE INDEX guide_recent ON guide_routes(world,owner,verified DESC);
        PRAGMA user_version=11; COMMIT;`);
    }
    if (version < 12)
      this.db.exec(
        "BEGIN IMMEDIATE;" +
          roadTables +
          landmarkTables +
          "PRAGMA user_version=12; COMMIT;",
      );
    this.ledger = new ActionLedger(this.db);
  }
  save(g: Goal) {
    g.updated = Date.now();
    this.db
      .prepare("INSERT OR REPLACE INTO goals VALUES(?,?)")
      .run(g.id, JSON.stringify(g));
    this.events.emit("change", "goals");
  }
  goals(): Goal[] {
    return this.db
      .prepare("SELECT json FROM goals ORDER BY rowid DESC")
      .all()
      .map((r) => JSON.parse(String(r.json)) as Goal);
  }
  goal(id: string): Goal | undefined {
    const row = this.db.prepare("SELECT json FROM goals WHERE id=?").get(id);
    return row ? (JSON.parse(String(row.json)) as Goal) : undefined;
  }
  successfulActions(goal: Goal) {
    // A completion notification may itself be a chat action after goal.succeeded.
    // Limit matching actions, never the number of interleaved observation events.
    return this.db
      .prepare(
        `
      SELECT detail FROM events WHERE goal=? AND kind='skill.ok'
      AND id < COALESCE((SELECT max(id) FROM events WHERE goal=? AND kind='goal.succeeded'), 9223372036854775807)
      ORDER BY id LIMIT 65`,
      )
      .all(goal.id, goal.id)
      .map((row) => JSON.parse(String(row.detail)) as unknown);
  }
  log(kind: string, detail: unknown, goal = "") {
    this.db
      .prepare("INSERT INTO events(time,goal,kind,detail) VALUES(?,?,?,?)")
      .run(Date.now(), goal, kind, JSON.stringify(detail));
    this.events.emit("change", kind);
  }
  history(goal?: string, limit = 200) {
    const rows =
      goal === undefined
        ? this.db
            .prepare("SELECT * FROM events ORDER BY id DESC LIMIT ?")
            .all(limit)
        : this.db
            .prepare(
              "SELECT * FROM events WHERE goal=? ORDER BY id DESC LIMIT ?",
            )
            .all(goal, limit);
    return rows.map((r) => ({
      id: Number(r.id),
      kind: String(r.kind),
      goal: String(r.goal),
      time: Number(r.time),
      detail: JSON.parse(String(r.detail)) as unknown,
    }));
  }
  set(key: string, value: unknown) {
    this.db
      .prepare("INSERT OR REPLACE INTO settings VALUES(?,?)")
      .run(key, JSON.stringify(value));
  }
  get<T>(key: string, otherwise: T): T {
    const row = this.db
      .prepare("SELECT json FROM settings WHERE key=?")
      .get(key);
    return row ? (JSON.parse(String(row.json)) as T) : otherwise;
  }
  remember(entry: Omit<Memory, "id" | "time">, id: string = randomUUID()) {
    const m = { ...entry, id, time: Date.now() };
    this.db.exec("BEGIN");
    try {
      this.db
        .prepare("INSERT OR REPLACE INTO memories VALUES(?,?)")
        .run(m.id, JSON.stringify(m));
      this.db.prepare("DELETE FROM memory_search WHERE id=?").run(m.id);
      this.db
        .prepare("INSERT INTO memory_search VALUES(?,?)")
        .run(m.id, m.label);
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
    this.events.emit("change", "memory");
    return m;
  }
  memories(world: string, dimension?: string, at?: Pos, q = ""): Memory[] {
    const query = q.trim();
    const rows =
      query.length >= 3
        ? this.db
            .prepare(
              "SELECT json FROM memories JOIN memory_search ON memories.id=memory_search.id WHERE memory_search MATCH ?",
            )
            .all('"' + query.replaceAll('"', '""') + '"')
        : this.db.prepare("SELECT json FROM memories").all();
    const score = (m: Memory) =>
      (m.confidence * m.importance) /
      (1 +
        (Date.now() - m.time) / 86400000 / 30 +
        (at ? distance(m.at, at) / 100 : 0));
    return rows
      .map((r) => JSON.parse(String(r.json)) as Memory)
      .filter(
        (m) =>
          m.world === world &&
          (!dimension || m.dimension === dimension) &&
          m.label.toLowerCase().includes(query.toLowerCase()),
      )
      .sort((a, b) => score(b) - score(a))
      .slice(0, 200);
  }
  close() {
    this.db.close();
  }
}
