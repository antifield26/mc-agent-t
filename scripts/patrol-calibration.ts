import { setTimeout as delay } from "node:timers/promises";
import assert from "node:assert/strict";
import { config } from "../packages/engine/config.ts";
import { Store } from "../packages/engine/memory/store.ts";
import { Scheduler } from "../packages/engine/runtime/scheduler.ts";
import { MockAdapter } from "../packages/engine/embodiment/mock.ts";

const at = (x: number, z: number, y = 64) => ({ x, y, z });
const points = [at(0, 0), at(1, 0), at(2, 0)];
const zone = { dimension: "overworld", min: at(-4, -4, 60), max: at(4, 4, 66) };
const policy = {
  id: "calibration",
  world: "simulation",
  zone,
  limits: { torch: 0, cobblestone: 1 },
  routes: [{ name: "补给路", repairs: ["road"], points }],
};
const realNow = Date.now.bind(Date);
for (const review of [false, true]) {
  const db = new Store(":memory:"),
    adapter = new MockAdapter();
  const cfg = config({
    WORK_ZONE: JSON.stringify(zone),
    PATROL_POLICY: JSON.stringify(policy),
    PATROL_REVIEW_MS: review ? "300000" : "86400000",
    DEEPSEEK_API_KEY: process.env.DEEPSEEK_API_KEY ?? process.env.API_KEY,
    DEEPSEEK_MODEL: process.env.DEEPSEEK_MODEL ?? process.env.MODEL,
  });
  if (!cfg.API_KEY)
    throw Error("A real model credential is required for calibration");
  const s = new Scheduler(cfg, adapter, db);
  let offset = 0;
  try {
    Date.now = () => realNow() + offset;
    adapter.start();
    adapter.world.inventory.cobblestone = 1;
    adapter.set(at(1, 0, 63), "air");
    for (const [i, cell] of [
      points[0],
      at(1, 1),
      points[2],
      at(1, 1),
      points[0],
    ].entries()) {
      offset = i * 30000;
      adapter.events.emit("walked", cell, "overworld");
      s.patrol.tick();
      await delay(25);
    }
    offset = 300001;
    s.patrol.tick();
    const start = realNow();
    while (
      review &&
      ![...s.goals.values()].some((g) => g.state === "succeeded") &&
      realNow() - start < 20000
    )
      await delay(50);
    const completed = [...s.goals.values()].filter(
      (g) => g.state === "succeeded",
    ).length;
    assert.equal(completed, review ? 1 : 0);
    const decisions = db.history().filter((x) => x.kind === "patrol.decision");
    assert.equal(decisions.length, review ? 1 : 0);
    console.log(
      JSON.stringify({
        model: cfg.MODEL,
        periodic: review,
        windowSeconds: 300,
        secondDetourAtSeconds: 120,
        discoverySeconds: completed ? 300 : null,
        modelAndVerificationMs: realNow() - start,
        completed,
        commands: 0,
        calls: s.patrol.view().budget.calls,
        tokens: s.patrol.view().budget.tokens,
      }),
    );
  } finally {
    Date.now = realNow;
    await s.close();
    db.close();
  }
}
