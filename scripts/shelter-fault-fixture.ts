import { existsSync, unlinkSync } from "node:fs";
import { Store } from "../packages/engine/memory/store.ts";

// Stop on the first real body placement. Store.log runs inside the same
// synchronous SQLite transaction as the journal update. Exiting here rolls
// it back. A microtask runs only after the transaction has committed.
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
  if (!this.db.isTransaction) throw Error("Missing shelter transaction");
  if (process.env.MC_TEST_INTERRUPT_COMMIT === "true") process.exit(85);
  queueMicrotask(() => {
    if (this.db.isTransaction) throw Error("Unfinished shelter transaction");
    process.exit(86);
  });
};
