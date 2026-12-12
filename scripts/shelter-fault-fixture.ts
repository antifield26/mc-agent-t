import { existsSync, unlinkSync } from "node:fs";
import { Store } from "../packages/engine/memory/store.ts";

// Isolated process fault. Exit after the first real, persisted body placement.
const log = Store.prototype.log;
Store.prototype.log = function (kind, detail, goal) {
  log.call(this, kind, detail, goal);
  const marker = process.env.MC_TEST_SHELTER_STOP_AFTER_BLOCK;
  if (kind !== "shelter.action" || !marker || !existsSync(marker)) return;
  const action = (
    detail as { action?: { id: string; args: { item?: string } } }
  ).action;
  if (action?.id !== "placeBlock" || action.args.item === "crafting_table")
    return;
  unlinkSync(marker);
  process.exit(86);
};
