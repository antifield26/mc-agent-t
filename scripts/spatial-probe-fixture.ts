import { same } from "../packages/engine/contracts.ts";
import { MineflayerAdapter } from "../packages/engine/embodiment/mineflayer.ts";

// Isolated delivery cases only. Interrupt the last move of a short
// delivery. The worker is already within reach of the real chest, so a
// valid server receipt can still settle the batch. No movement is faked.
const act = MineflayerAdapter.prototype.act;
let interruption: "waiting" | "armed" | "done" = "waiting";
MineflayerAdapter.prototype.act = async function (...args) {
  const [action] = args;
  if (
    interruption !== "done" &&
    action.id === "moveTo" &&
    action.args.adjacentOnly
  ) {
    const from = this.snapshot().at;
    if (
      same(from, { x: -1, y: 69, z: -5 }) &&
      same(action.args.at, { x: -1, y: 69, z: -4 })
    )
      interruption = "armed";
    if (
      interruption === "armed" &&
      same(from, { x: 0, y: 69, z: 0 }) &&
      same(action.args.at, { x: 0, y: 69, z: 1 })
    ) {
      interruption = "done";
      throw Error("fixture: interrupted last delivery step");
    }
  }
  return act.apply(this, args);
};

// Suppress only the native probe for the next, longer delivery.
// The planner must prove a full direct route and verify every crossing.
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
