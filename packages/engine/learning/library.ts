import type { Intent } from "../contracts.ts";
import { z } from "zod";
import { isDeepStrictEqual } from "node:util";
import {
  name,
  parseAction,
  type Action,
  type Goal,
  type World,
  type Zone,
} from "../contracts.ts";
import { next } from "../cognition/planner.ts";
import { Store } from "../memory/store.ts";
import { Registry } from "../runtime/skills.ts";
import { MockAdapter } from "../embodiment/mock.ts";
type Revision = {
  name: string;
  version: number;
  source: string;
  steps: Action[];
  time: number;
  verified?: true;
  world?: string;
  dimension?: string;
  authority?: string;
  objective?: Intent;
  review?: string;
};
export class Library {
  store: Store;
  constructor(store: Store) {
    this.store = store;
  }
  list() {
    return this.store.get<Revision[]>("procedures", []);
  }
  active() {
    return this.store.get<Record<string, number>>("activeProcedures", {});
  }
  select(key: string, version: number) {
    if (
      !this.list().some(
        (v) =>
          v.name === key &&
          v.version === version &&
          v.verified &&
          v.authority === this.store.ledger.scope,
      )
    )
      throw Error("Unknown or unverified revision");
    this.store.set("activeProcedures", { ...this.active(), [key]: version });
    this.store.events.emit("change", "library");
  }
  applicable(g: Goal, w: World) {
    if (
      g.intent.kind === "routine" ||
      g.guide ||
      g.shelter ||
      g.maintenance ||
      g.assistance ||
      g.restock ||
      g.order
    )
      return;
    const active = this.active();
    return this.list().findLast(
      (r) =>
        r.verified &&
        active[r.name] === r.version &&
        r.world === w.world &&
        r.dimension === w.dimension &&
        r.authority === this.store.ledger.scope &&
        isDeepStrictEqual(r.objective, g.intent),
    );
  }
  load(key: string, version: number, pinned = false) {
    const r = this.list().find((v) => v.name === key && v.version === version);
    if (
      !r?.verified ||
      (r.authority !== undefined && r.authority !== this.store.ledger.scope) ||
      (!pinned && this.active()[key] !== version)
    )
      throw Error("Inactive skill revision");
    return r.steps;
  }
  private async verifySource(g: Goal | undefined, zone?: Zone) {
    if (!g || g.state !== "succeeded")
      throw Error("Select a successful source task");
    // These duties depend on server receipts, consent or a specific blueprint.
    // An ordinary action sequence cannot reproduce their completion contract.
    if (
      g.order ||
      g.guide ||
      g.assistance ||
      g.shelter ||
      g.restock ||
      g.maintenance ||
      ["routine", "mark", "prefer_tool"].includes(g.intent.kind)
    )
      throw Error("Original duty result cannot be verified by skill replay");
    const steps = this.store.successfulActions(g).map((detail) => {
      const v = z.object({ id: z.string(), args: z.unknown() }).parse(detail);
      return parseAction(v.id, v.args);
    });
    if (!steps.length || steps.length > 64 || steps.length !== g.steps)
      throw Error("Routine requires a complete trace of 1–64 actions");
    if (steps.some((s) => s.id === "chat" || s.id === "stopAllActions"))
      throw Error("Chat and emergency controls cannot be replayed");
    if (
      g.intent.kind === "single" &&
      (steps.length !== 1 ||
        !isDeepStrictEqual(
          steps[0],
          parseAction(g.intent.skill, g.intent.args),
        ))
    )
      throw Error("Trace does not match original goal");
    const sandbox = new MockAdapter(),
      db = new Store(":memory:");
    const scene = this.store.get<Pick<
      World,
      | "at"
      | "world"
      | "dimension"
      | "food"
      | "health"
      | "inventory"
      | "equipment"
      | "blocks"
      | "entities"
    > | null>("replay/" + g.id, null);
    if (scene) {
      sandbox.terrain.clear();
      Object.assign(sandbox.world, scene);
      for (const b of scene.blocks) sandbox.set(b.at, b.name);
      const rows = this.store.db
        .prepare(
          "SELECT evidence FROM actions WHERE goal=? AND kind='skill' ORDER BY created,rowid",
        )
        .all(g.id);
      const seeded = new Set<string>();
      for (const row of rows) {
        const e = JSON.parse(
          String(row.evidence),
        ) as import("../runtime/action-recovery.ts").Evidence;
        if ("at" in e.action.args && e.block != null) {
          const p = e.action.args.at,
            k = JSON.stringify(p);
          if (!seeded.has(k)) {
            sandbox.set(p, e.block);
            seeded.add(k);
          }
        }
      }
    }
    sandbox.start();
    try {
      db.set("disabled", this.store.get<string[]>("disabled", []));
      const registry = new Registry(sandbox, db, zone);
      for (const step of steps)
        await registry.run(step, AbortSignal.timeout(45000), g.confirmed);
      if (!("done" in next(g, sandbox.snapshot(), sandbox, zone)))
        throw Error("Replay did not achieve original goal");
    } finally {
      sandbox.close();
      db.close();
    }
    return steps;
  }
  async reviewLegacy(zone?: Zone) {
    for (const prior of this.list().filter((r) => !r.verified && !r.review)) {
      let review: string | undefined;
      try {
        const steps = await this.verifySource(
          this.store.goal(prior.source),
          zone,
        );
        if (!isDeepStrictEqual(steps, prior.steps))
          throw Error("Stored steps differ from full trace");
      } catch (e) {
        review = e instanceof Error ? e.message : "Missing replay evidence";
      }
      const all = this.list();
      const row = all.find(
        (r) => r.name === prior.name && r.version === prior.version,
      );
      if (!row) continue;
      if (review) row.review = review;
      else {
        const source = this.store.goal(prior.source);
        Object.assign(row, {
          verified: true,
          authority: this.store.ledger.scope,
          world: source?.world,
          dimension: source?.dimension,
          objective: source?.intent,
        });
      }
      this.store.set("procedures", all);
    }
  }
  async learn(key: string, source: string, zone?: Zone) {
    name.parse(key);
    if (["__proto__", "constructor", "prototype"].includes(key))
      throw Error("Reserved name");
    const g = this.store.goal(source);
    if (!g) throw Error("Unknown source task");
    const steps = await this.verifySource(g, zone);
    const all = this.list(),
      version =
        1 +
        Math.max(0, ...all.filter((r) => r.name === key).map((r) => r.version));
    all.push({
      name: key,
      version,
      source,
      steps,
      time: Date.now(),
      verified: true,
      world: g.world,
      dimension: g.dimension,
      objective: g.intent,
      authority: this.store.ledger.scope,
    });
    this.store.db.exec("BEGIN IMMEDIATE");
    try {
      this.store.set("procedures", all);
      this.store.set("activeProcedures", { ...this.active(), [key]: version });
      this.store.db.exec("COMMIT");
    } catch (error) {
      this.store.db.exec("ROLLBACK");
      throw error;
    }
    this.store.events.emit("change", "library");
    if (g.lastAt && g.world && g.dimension)
      this.store.remember({
        kind: "procedural",
        label: key + " v" + version,
        world: g.world,
        dimension: g.dimension,
        at: g.lastAt,
        confidence: 0.65,
        importance: 0.8,
      });
    return version;
  }
}
