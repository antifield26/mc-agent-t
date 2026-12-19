import type { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import type { Action } from "../contracts.ts";

import { limits, type Budget, type Resource } from "../limits.ts";
export { limits, type Resource };
export type Charges = Partial<Record<Resource, number>>;
export const beijingDay = (now: number) =>
  new Date(now + 8 * 3600000).toISOString().slice(0, 10);
export function charges(action: Action, road: boolean): Charges {
  if (action.id === "collectBlock") {
    const category = {
      oak_log: "logs",
      stone: "stone",
      cobblestone: "stone",
      coal_ore: "coal",
      iron_ore: "iron",
      sweet_berry_bush: "berries",
    } as const;
    return { [category[action.args.block]]: 1 };
  }
  if (action.id === "clearShelterBlock") return { clearing: 1 };
  if (action.id === "placeBlock")
    return {
      placement: 1,
      ...(action.args.item === "torch" ? { torches: 1 } : {}),
      ...(road ? { road: 1 } : {}),
    };
  return {};
}
export function migrateActions(db: DatabaseSync) {
  db.exec(`BEGIN IMMEDIATE;
    CREATE TABLE actions(id TEXT PRIMARY KEY,goal TEXT NOT NULL,scope TEXT NOT NULL,day TEXT NOT NULL,kind TEXT NOT NULL,evidence TEXT NOT NULL,state TEXT NOT NULL,created INTEGER NOT NULL);
    CREATE INDEX action_goal ON actions(goal,state);
    CREATE TABLE charges(action TEXT NOT NULL,scope TEXT NOT NULL,day TEXT NOT NULL,resource TEXT NOT NULL,amount INTEGER NOT NULL CHECK(amount>=0),state TEXT NOT NULL,PRIMARY KEY(action,resource));
    CREATE INDEX charge_usage ON charges(scope,resource,state,day);
    CREATE TABLE allowances(scope TEXT NOT NULL,resource TEXT NOT NULL,extra INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(scope,resource));
    CREATE TABLE pilot_versions(scope TEXT PRIMARY KEY,authority TEXT NOT NULL,activated INTEGER NOT NULL);
    UPDATE goals SET json=json_set(json,'$.pinnedRoutine',json('true')) WHERE json_extract(json,'$.intent.kind')='routine';
    UPDATE goals SET json=json_set(json,'$.legacyReview',json('true'),'$.state','paused','$.reason','待核对 · 旧通用动作缺少派发结果')
      WHERE json_extract(json,'$.state') IN ('running','queued','paused') AND json_extract(json,'$.order') IS NULL AND json_extract(json,'$.maintenance') IS NULL AND json_extract(json,'$.restock') IS NULL AND json_extract(json,'$.shelter') IS NULL AND json_extract(json,'$.assistance') IS NULL
      AND NOT(json_extract(json,'$.intent.kind')='single' AND json_extract(json,'$.intent.skill') IN ('getStatus','getInventory','observeWorld','findBlock'))
      AND (json_extract(json,'$.state')='running' OR json_extract(json,'$.reason') IN ('Waiting for reconnection','Preempted by higher priority','等待已认证玩家与角色就绪','Graceful shutdown'));
    INSERT INTO actions SELECT 'v7/'||id,id,'','legacy',
      CASE WHEN json_extract(json,'$.order.attempted')=1 THEN 'order.deposit' WHEN json_extract(json,'$.restock.attempt') IS NOT NULL THEN 'restock.deposit' WHEN json_extract(json,'$.assistance.kind')='follow' THEN 'aid.follow' ELSE 'aid.gift' END,
      json,'pending',COALESCE(json_extract(json,'$.updated'),0) FROM goals
      WHERE json_extract(json,'$.state') NOT IN ('succeeded','cancelled','archived','failed')
      AND (json_extract(json,'$.order.attempted')=1 OR json_extract(json,'$.restock.attempt') IS NOT NULL OR json_extract(json,'$.assistance.attempted')=1 OR (json_extract(json,'$.assistance.kind')='follow' AND json_extract(json,'$.state')='running'));
    UPDATE goals SET json=json_set(json,'$.receiptAction','v7/'||id) WHERE EXISTS(SELECT 1 FROM actions WHERE actions.goal=goals.id);
    CREATE INDEX placed_assets ON actions(scope,json_extract(evidence,'$.action.args.at.x'),json_extract(evidence,'$.action.args.at.y'),json_extract(evidence,'$.action.args.at.z')) WHERE kind='skill' AND state='verified';
    CREATE INDEX event_kind ON events(kind,id);
    CREATE TABLE activity(kind TEXT NOT NULL,skill TEXT NOT NULL,n INTEGER NOT NULL,input INTEGER NOT NULL,output INTEGER NOT NULL,PRIMARY KEY(kind,skill));
    INSERT INTO activity SELECT kind,coalesce(json_extract(detail,'$.id'),''),count(*),coalesce(sum(json_extract(detail,'$.prompt_tokens')),0),coalesce(sum(json_extract(detail,'$.completion_tokens')),0)
      FROM events WHERE kind IN ('skill.ok','skill.fail','llm.usage') GROUP BY 1,2;
    CREATE TRIGGER activity_update AFTER INSERT ON events WHEN NEW.kind IN ('skill.ok','skill.fail','llm.usage') BEGIN
      INSERT INTO activity VALUES(NEW.kind,coalesce(json_extract(NEW.detail,'$.id'),''),1,coalesce(json_extract(NEW.detail,'$.prompt_tokens'),0),coalesce(json_extract(NEW.detail,'$.completion_tokens'),0))
      ON CONFLICT(kind,skill) DO UPDATE SET n=n+1,input=input+excluded.input,output=output+excluded.output;
    END;
    PRAGMA user_version=8; COMMIT;`);
}
export class ActionLedger {
  db: DatabaseSync;
  scope = "";
  private budgets: Partial<Record<Resource, Budget>> = {};
  constructor(db: DatabaseSync) {
    this.db = db;
  }
  activate(
    scope: string,
    authority: unknown,
    budgets: Partial<Record<Resource, Budget>> = {},
  ) {
    this.db
      .prepare("INSERT OR IGNORE INTO pilot_versions VALUES(?,?,?)")
      .run(scope, JSON.stringify(authority), Date.now());
    if (
      this.db
        .prepare("SELECT authority FROM pilot_versions WHERE scope=?")
        .get(scope)?.authority !== JSON.stringify(authority)
    )
      throw Error("试点授权版本已绑定不同地块");
    this.scope = scope;
    this.budgets = budgets;
  }
  atomic<T>(fn: () => T): T {
    // A caller may catch a nested failure and commit its own transaction.
    // Roll back just this operation, including any earlier sub-charges.
    const nested = this.db.isTransaction;
    this.db.exec(nested ? "SAVEPOINT ledger_op" : "BEGIN IMMEDIATE");
    try {
      const v = fn();
      this.db.exec(nested ? "RELEASE ledger_op" : "COMMIT");
      return v;
    } catch (e) {
      this.db.exec(
        nested ? "ROLLBACK TO ledger_op; RELEASE ledger_op" : "ROLLBACK",
      );
      throw e;
    }
  }
  usage(resource: Resource, day = beijingDay(Date.now())) {
    const row = this.db
      .prepare(
        `SELECT COALESCE(sum(amount),0) total,
      COALESCE(sum(CASE WHEN day>=? OR state='held' THEN amount ELSE 0 END),0) daily,
      COALESCE(sum(CASE WHEN state='held' THEN amount ELSE 0 END),0) held
      FROM charges WHERE scope=? AND resource=? AND state IN ('held','spent')`,
      )
      .get(day, this.scope, resource)!;
    const extra = this.db
      .prepare("SELECT extra FROM allowances WHERE scope=? AND resource=?")
      .get(this.scope, resource);
    const allowance = this.budgets[resource],
      dailyLimit = allowance?.daily ?? limits[resource][0],
      baseLimit = allowance?.total ?? limits[resource][1],
      added = Number(extra?.extra ?? 0);
    const totalLimit = baseLimit + added;
    if (
      !Number.isSafeInteger(totalLimit) ||
      !Number.isSafeInteger(added) ||
      added < 0
    )
      throw Error("试点额度记录无效");
    return {
      daily: Number(row.daily),
      total: Number(row.total),
      held: Number(row.held),
      dailyLimit,
      totalLimit,
    };
  }
  remaining(resource: Resource) {
    if (!this.scope) return Infinity;
    const u = this.usage(resource);
    return Math.max(
      0,
      Math.min(u.dailyLimit - u.daily, u.totalLimit - u.total),
    );
  }
  topUp(resource: Resource, amount: number, requestId: string = randomUUID()) {
    if (
      !this.scope ||
      !Object.hasOwn(limits, resource) ||
      !Number.isSafeInteger(amount) ||
      amount <= 0 ||
      amount > 10000
    )
      throw Error("无效的试点额度补充");
    return this.atomic(() => {
      const prior = this.db
        .prepare(
          "SELECT scope,evidence,kind,state,goal FROM actions WHERE id=?",
        )
        .get(requestId);
      const evidence = JSON.stringify({ resource, amount });
      if (prior) {
        if (
          prior.scope !== this.scope ||
          prior.kind !== "allowance" ||
          prior.state !== "verified" ||
          prior.goal !== "operator" ||
          prior.evidence !== evidence
        )
          throw Error("请求编号已用于不同的额度补充");
        return false;
      }
      if (!Number.isSafeInteger(this.usage(resource).totalLimit + amount))
        throw Error("补充后超出额度计数范围");
      this.db
        .prepare("INSERT INTO actions VALUES(?,?,?,?,?,?,?,?)")
        .run(
          requestId,
          "operator",
          this.scope,
          beijingDay(Date.now()),
          "allowance",
          evidence,
          "verified",
          Date.now(),
        );
      this.db
        .prepare(
          "INSERT INTO allowances VALUES(?,?,?) ON CONFLICT(scope,resource) DO UPDATE SET extra=extra+excluded.extra",
        )
        .run(this.scope, resource, amount);
      return true;
    });
  }
  begin(
    goal: string,
    kind: string,
    evidence: unknown,
    requested: Charges,
    save?: (id: string) => void,
  ) {
    const id = randomUUID(),
      now = Date.now(),
      day = beijingDay(now);
    return this.atomic(() => {
      this.db
        .prepare("INSERT INTO actions VALUES(?,?,?,?,?,?,?,?)")
        .run(
          id,
          goal,
          this.scope,
          day,
          kind,
          JSON.stringify(evidence),
          "pending",
          now,
        );
      if (this.scope)
        for (const [key, n] of Object.entries(requested)) {
          if (!Object.hasOwn(limits, key)) throw Error("未知的试点资源");
          const resource = key as Resource,
            u = this.usage(resource, day);
          if (
            !Number.isSafeInteger(n) ||
            n < 1 ||
            u.daily + n > u.dailyLimit ||
            u.total + n > u.totalLimit
          )
            throw Error("试点额度不足 · " + key);
          this.db
            .prepare("INSERT INTO charges VALUES(?,?,?,?,?,'held')")
            .run(id, this.scope, day, key, n);
        }
      save?.(id);
      return id;
    });
  }
  finish(id: string, actual?: number) {
    this.atomic(() => {
      const action = this.db
        .prepare("SELECT kind,state FROM actions WHERE id=?")
        .get(id);
      if (
        !action ||
        action.kind === "allowance" ||
        (action.state !== "pending" &&
          action.state !== (actual === 0 ? "no_effect" : "verified"))
      )
        throw Error("动作编号或结算状态不符");
      const rows = this.db
        .prepare("SELECT amount,state FROM charges WHERE action=?")
        .all(id);
      if (
        rows.some(
          (row) =>
            row.state !== (action.state === "pending" ? "held" : "spent"),
        )
      )
        throw Error("动作与额度结算状态不符");
      if (
        actual !== undefined &&
        (!Number.isSafeInteger(actual) ||
          actual < 0 ||
          rows.some((r) =>
            r.state === "held"
              ? actual > Number(r.amount)
              : actual !== Number(r.amount),
          ))
      )
        throw Error("额度凭证超出预留");
      this.db
        .prepare(
          "UPDATE charges SET amount=COALESCE(?,amount),state='spent' WHERE action=? AND state='held'",
        )
        .run(actual ?? null, id);
      this.db
        .prepare("UPDATE actions SET state=? WHERE id=? AND state='pending'")
        .run(actual === 0 ? "no_effect" : "verified", id);
    });
  }
  interruptFollow(goal: string) {
    this.db
      .prepare(
        "UPDATE actions SET state='interrupted' WHERE goal=? AND state='pending' AND kind='aid.follow'",
      )
      .run(goal);
  }
  interruptGuide(goal: string) {
    // An interrupted walk spends no material and must never be replayed.
    this.db
      .prepare(
        "UPDATE actions SET state='interrupted' WHERE goal=? AND state='pending' AND kind='guide.move'",
      )
      .run(goal);
  }
  pending(goal?: string) {
    const select =
      "SELECT id,goal,kind,evidence,scope,day FROM actions WHERE state='pending'";
    const rows =
      goal === undefined
        ? this.db.prepare(select + " ORDER BY created LIMIT 200").all()
        : this.db.prepare(select + " AND goal=? ORDER BY created").all(goal);
    return rows.map((r) => ({
      id: String(r.id),
      goal: String(r.goal),
      kind: String(r.kind),
      scope: String(r.scope),
      day: String(r.day),
      evidence: JSON.parse(String(r.evidence)) as unknown,
    }));
  }
  pendingCount() {
    return Number(
      this.db
        .prepare("SELECT count(*) AS n FROM actions WHERE state='pending'")
        .get()!.n,
    );
  }
  balances() {
    const day = beijingDay(Date.now());
    return {
      scope: this.scope,
      day,
      resources: Object.fromEntries(
        (Object.keys(limits) as Resource[]).map((r) => [r, this.usage(r, day)]),
      ),
    };
  }
  view() {
    return {
      ...this.balances(),
      pending: this.pending().map((r) => ({
        ...r,
        holds: this.db
          .prepare(
            "SELECT resource,amount FROM charges WHERE action=? AND state=\u0027held\u0027",
          )
          .all(r.id),
      })),
    };
  }
}
