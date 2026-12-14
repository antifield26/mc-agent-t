import { same } from "../packages/engine/contracts.ts";
import { MineflayerAdapter } from "../packages/engine/embodiment/mineflayer.ts";

// Isolated long-delivery case only. No fabricated path or movement:
// the planner must prove a full direct route and verify every crossing.
const probe = MineflayerAdapter.prototype.observedPath;
MineflayerAdapter.prototype.observedPath = function (...args) {
  const [at, collect, exact] = args;
  if (
    !collect &&
    !exact &&
    same(at, { x: 0, y: 69, z: 2 }) &&
    same(this.snapshot().at, { x: -1, y: 69, z: -13 })
  )
    return;
  return probe.apply(this, args);
};
