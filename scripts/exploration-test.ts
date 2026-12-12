import assert from "node:assert/strict";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { config } from "../packages/engine/config.ts";
import { MineflayerAdapter } from "../packages/engine/embodiment/mineflayer.ts";
import { Exploration } from "../packages/engine/runtime/exploration.ts";
import { Registry } from "../packages/engine/runtime/skills.ts";
import { Store } from "../packages/engine/memory/store.ts";
import { same } from "../packages/engine/contracts.ts";
export async function runExploration(
  env: NodeJS.ProcessEnv,
  dbPath: string,
  command: (line: string) => unknown,
) {
  const start = { x: 0, y: 69, z: 0 },
    target = { x: 2, y: 69, z: 0 };
  const corridor = [
    [0, 0],
    [-1, 0],
    [-1, 1],
    [-1, 2],
    [0, 2],
    [1, 2],
    [2, 2],
    [2, 1],
    [2, 0],
  ];
  command("fill -3 69 -2 4 72 4 stone");
  for (const [x, z] of corridor) command(`fill ${x} 69 ${z} ${x} 70 ${z} air`);
  const cfg = config({
    ...env,
    SESSION_MODE: "always",
    WORK_ZONE: JSON.stringify({
      dimension: "overworld",
      min: { x: -3, y: 69, z: -2 },
      max: { x: 4, y: 69, z: 4 },
    }),
  });
  for (const cargo of [false, true]) {
    const adapter = new MineflayerAdapter(cfg),
      store = new Store(dbPath);
    try {
      const ready = once(adapter.events, "ready", {
        signal: AbortSignal.timeout(30000),
      });
      adapter.start();
      await ready;
      command("tp lofii 0.5 69 0.5");
      if (cargo) command("give lofii oak_log 1");
      for (
        let i = 0;
        i < 40 &&
        (!same(adapter.snapshot().at, start) ||
          (cargo && !adapter.snapshot().inventory.oak_log));
        i++
      )
        await delay(100);
      assert(same(adapter.snapshot().at, start));
      const travel = new Exploration(
        store,
        adapter,
        new Registry(adapter, store, cfg.zone),
        cfg.zone!,
        "u-route",
      );
      if (cargo) {
        assert.equal(travel.known(target)?.paths.length, 1);
        assert.equal(travel.known(start), null);
      }
      await travel.approach(
        cargo ? "loaded-route" : "empty-route",
        target,
        cargo,
        true,
        AbortSignal.timeout(45000),
      );
      const route = travel.known(target)!;
      assert.equal(route.paths.length, 1);
      assert(route.paths[0].cells[1].x < 0);
      assert(same(adapter.snapshot().at, { x: 2, y: 69, z: 1 }));
      console.log(
        "Fabric U-route",
        JSON.stringify({
          cargo,
          path: route.paths[0].cells,
          arrival: adapter.snapshot().at,
          receipt: store
            .history(cargo ? "loaded-route" : "empty-route")
            .find((e) => e.kind === "route.arrived")?.detail,
        }),
      );
    } finally {
      adapter.close();
      store.close();
      await delay(500);
    }
  }
}
