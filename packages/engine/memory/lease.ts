import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

/** OS-backed exclusion across agent processes; a crashed process releases the lock. */
export function acquireLease(databasePath: string): DatabaseSync {
  mkdirSync(dirname(databasePath), { recursive: true });
  const lock = new DatabaseSync(
    databasePath === ":memory:" ? ":memory:" : databasePath + ".owner.sqlite",
  );
  try {
    lock.exec("PRAGMA busy_timeout=0; BEGIN EXCLUSIVE");
    return lock;
  } catch (error) {
    lock.close();
    throw new Error(
      "Cannot acquire the agent database lease. Check for another running instance and verify filesystem access.",
      { cause: error },
    );
  }
}
