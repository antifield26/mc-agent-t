import { existsSync, unlinkSync } from "node:fs";
import { Store } from "../packages/engine/memory/store.ts";
// Isolated process exit after Minecraft accepted the placement, before the job can settle its material.
const original = Store.prototype.log;
Store.prototype.log = function (kind, detail, goal) {
  original.call(this, kind, detail, goal);
  const file = process.env.MC_TEST_PATROL_FAULT;
  if (
    file &&
    existsSync(file) &&
    kind === "skill.ok" &&
    (detail as { id?: string }).id === "placeBlock" &&
    this.goals().some(
      (g) => g.id === goal && g.maintenance?.stage === "attempted",
    )
  ) {
    unlinkSync(file);
    process.exit(86);
  }
};
