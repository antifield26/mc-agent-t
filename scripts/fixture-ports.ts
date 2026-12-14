import { randomInt } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:net";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { acquireLease } from "../packages/engine/memory/lease.ts";

// Fabric binds the bridge only after loading a world, and upgrades restart
// the whole server. Keep a shared-workspace lease across these gaps. Use a
// range outside the usual ephemeral client range and still check the OS.
export class FixturePorts {
  private leases = new Map<number, DatabaseSync>();
  private dir: string;
  constructor(dir: string) {
    this.dir = dir;
  }
  async reserve(draw = () => randomInt(16000, 30000)) {
    for (let i = 0; i < 32; i++) {
      const port = draw();
      if (this.leases.has(port)) continue;
      let lease: DatabaseSync;
      try {
        lease = acquireLease(join(this.dir, String(port)));
      } catch (e) {
        const cause =
          e instanceof Error
            ? (e.cause as { errcode?: number } | undefined)
            : undefined;
        if (cause?.errcode === 5) continue; // SQLITE_BUSY
        throw e;
      }
      try {
        const socket = createServer().listen(port, "127.0.0.1");
        await once(socket, "listening");
        await new Promise<void>((done) => socket.close(() => done()));
        this.leases.set(port, lease);
        return port;
      } catch (e) {
        lease.close();
        if (
          ["EADDRINUSE", "EACCES"].includes(
            (e as NodeJS.ErrnoException).code ?? "",
          )
        )
          continue;
        throw e;
      }
    }
    throw Error("No loopback port available for the isolated fixture");
  }
  close() {
    for (const lease of this.leases.values()) lease.close();
    this.leases.clear();
  }
}
