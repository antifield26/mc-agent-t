import { performance } from "node:perf_hooks";
import { Store } from "../packages/engine/memory/store.ts";
import { Scheduler } from "../packages/engine/runtime/scheduler.ts";
import { config } from "../packages/engine/config.ts";
import { MockAdapter } from "../packages/engine/embodiment/mock.ts";
import { overview } from "../apps/server/api.ts";
const db = new Store(":memory:"),
  agent = new Scheduler(config({}), new MockAdapter(), db);
function median(run: () => unknown) {
  run();
  const samples = [];
  for (let i = 0; i < 51; i++) {
    const t = performance.now();
    run();
    samples.push(performance.now() - t);
  }
  return Number(samples.sort((a, b) => a - b)[25].toFixed(3));
}
try {
  let total = 0;
  for (const size of [1000, 10000, 100000]) {
    db.ledger.atomic(() => {
      while (total < size) {
        db.log(
          "skill.ok",
          { id: "getInventory", result: {} },
          String(total++ % 1000),
        );
      }
    });
    console.log(
      JSON.stringify({
        arch: process.arch,
        node: process.version,
        events: size,
        selectionMedianMs: median(() => agent.workView()),
        overviewMedianMs: median(() => overview(agent)),
      }),
    );
  }
} finally {
  await agent.close();
  db.close();
}
