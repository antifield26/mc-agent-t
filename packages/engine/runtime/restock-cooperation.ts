import type { DatabaseSync } from "node:sqlite";
import type { Pos } from "../contracts.ts";

// The store's revision-10 transaction owns this migration.
export function migrateRestockCooperation(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE restock_cooperations(
      id TEXT PRIMARY KEY, rule TEXT NOT NULL, owner TEXT NOT NULL, world TEXT NOT NULL,
      dimension TEXT NOT NULL, at TEXT NOT NULL, pledged INTEGER NOT NULL,
      agentShare INTEGER NOT NULL, target INTEGER NOT NULL, deadline INTEGER NOT NULL,
      leftAt INTEGER, handedOver INTEGER NOT NULL DEFAULT 0, outcome TEXT,
      closingStock INTEGER, closedAt INTEGER
    );
    CREATE UNIQUE INDEX restock_active_cooperation ON restock_cooperations(rule) WHERE outcome IS NULL;
    CREATE INDEX restock_participant ON restock_cooperations(owner,world);
    CREATE TABLE restock_cooperation_batches(
      batch TEXT PRIMARY KEY, cooperation TEXT NOT NULL, deposited INTEGER, receiptTime INTEGER
    );
    CREATE INDEX restock_cooperation_receipts ON restock_cooperation_batches(cooperation);
  `);
}

type Round = {
  id: string;
  rule: string;
  owner: string;
  world: string;
  dimension: string;
  at: string;
  pledged: number;
  agentShare: number;
  target: number;
  deadline: number;
  leftAt: number | null;
  handedOver: number;
  outcome: string | null;
  closingStock: number | null;
  closedAt: number | null;
  deposited: number;
  pending: number;
};
type Chest = { world: string; dimension: string; at: Pos };
const select = `SELECT c.*, COALESCE((SELECT sum(b.deposited) FROM restock_cooperation_batches b
  WHERE b.cooperation=c.id),0) AS deposited, (SELECT count(*) FROM restock_cooperation_batches b
  WHERE b.cooperation=c.id AND b.deposited IS NULL) AS pending FROM restock_cooperations c`;

/** One agreement per physical replenishment round. Only matching Fabric receipts count as our contribution. */
export class RestockCooperations {
  private db: DatabaseSync;
  constructor(db: DatabaseSync) {
    this.db = db;
  }
  active(rule: string) {
    return this.db
      .prepare(select + " WHERE c.rule=? AND c.outcome IS NULL")
      .get(rule) as Round | undefined;
  }
  latest(owner: string, world: string) {
    return this.db
      .prepare(
        select + " WHERE c.owner=? AND c.world=? ORDER BY c.rowid DESC LIMIT 1",
      )
      .get(owner, world) as Round | undefined;
  }
  original(requestId: string, owner: string, world: string) {
    return this.db
      .prepare(select + " WHERE c.id=? AND c.owner=? AND c.world=?")
      .get(requestId, owner, world) as Round | undefined;
  }
  start(
    id: string,
    rule: string,
    owner: string,
    chest: Chest,
    pledged: number,
    share: number,
    target: number,
    now: number,
  ) {
    this.db
      .prepare(
        `INSERT INTO restock_cooperations
      (id,rule,owner,world,dimension,at,pledged,agentShare,target,deadline) VALUES(?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        id,
        rule,
        owner,
        chest.world,
        chest.dimension,
        JSON.stringify(chest.at),
        pledged,
        share,
        target,
        now + 120_000,
      );
  }
  // Unavailable presence cannot establish a departure. With an empty server the scheduler pauses world work.
  presence(round: Round, players: readonly { uuid: string }[], now: number) {
    if (round.handedOver || !players.length) return;
    const online = players.some((player) => player.uuid === round.owner);
    const since = round.leftAt;
    // A return after expiry cannot reclaim a share already due for handover.
    if (
      (since !== null && now >= since + 60_000) ||
      (online && now >= round.deadline)
    ) {
      this.db
        .prepare(
          "UPDATE restock_cooperations SET handedOver=1 WHERE id=? AND outcome IS NULL",
        )
        .run(round.id);
    } else if (!online && since === null) {
      this.db
        .prepare(
          "UPDATE restock_cooperations SET leftAt=? WHERE id=? AND outcome IS NULL AND handedOver=0 AND leftAt IS NULL",
        )
        .run(now, round.id);
    } else if (online && since !== null) {
      this.db
        .prepare(
          "UPDATE restock_cooperations SET leftAt=NULL WHERE id=? AND outcome IS NULL AND handedOver=0",
        )
        .run(round.id);
    }
  }
  reserveBatch(rule: string, batch: string) {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO restock_cooperation_batches(batch,cooperation)
        SELECT ?,id FROM restock_cooperations WHERE rule=? AND outcome IS NULL`,
      )
      .run(batch, rule);
  }
  receipt(batch: string, deposited: number, receiptTime: number) {
    this.db
      .prepare(
        "UPDATE restock_cooperation_batches SET deposited=?,receiptTime=? WHERE batch=? AND deposited IS NULL",
      )
      .run(deposited, receiptTime, batch);
  }
  noEffect(batch: string) {
    this.db
      .prepare(
        "DELETE FROM restock_cooperation_batches WHERE batch=? AND deposited IS NULL",
      )
      .run(batch);
  }
  finish(rule: string, outcome: string, stock: number | null, at = Date.now()) {
    this.db
      .prepare(
        "UPDATE restock_cooperations SET outcome=?,closingStock=?,closedAt=? WHERE rule=? AND outcome IS NULL",
      )
      .run(outcome, stock, at, rule);
  }
  agreement(round: Round) {
    const time = new Intl.DateTimeFormat("zh-CN", {
      timeZone: "Asia/Shanghai",
      timeStyle: "medium",
      hour12: false,
    }).format(round.deadline);
    return `这轮约好你准备 ${round.pledged} 根橡木原木，我先备 ${round.agentShare} 根。分工起两分钟（北京时间 ${time}）交接，到时按箱内实数补差。`;
  }
  describe(round: Round) {
    const stock =
      round.closingStock === null
        ? ""
        : `，结案时箱里有 ${round.closingStock} 根`;
    const state = round.outcome
      ? `本轮${round.outcome}${stock}。`
      : "本轮还在进行。";
    const receipt = round.pending
      ? `已核实交付 ${round.deposited} 根，另有入箱动作尚待回执核对。`
      : `已核实我实际交付 ${round.deposited} 根。`;
    return `约好你准备 ${round.pledged} 根橡木原木，我先备 ${round.agentShare} 根。${receipt}${state}其他存取的归属未知。`;
  }
}
