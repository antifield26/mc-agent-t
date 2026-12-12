import pino from "pino";
import { config } from "../../packages/engine/config.ts";
import { MockAdapter } from "../../packages/engine/embodiment/mock.ts";
import { MineflayerAdapter } from "../../packages/engine/embodiment/mineflayer.ts";
import { Scheduler } from "../../packages/engine/runtime/scheduler.ts";
import { Store } from "../../packages/engine/memory/store.ts";
import { acquireLease } from "../../packages/engine/memory/lease.ts";
import { createApi } from "../server/api.ts";
import { resolveToken, tokenFile } from "../server/auth.ts";
const cfg = config(process.env);
const log = pino({
  redact: [
    "API_KEY",
    "DEEPSEEK_API_KEY",
    "MC_LOGIN_PASSWORD",
    "ADMIN_TOKEN",
    "ORDER_BRIDGE_TOKEN",
    "authorization",
  ],
});
const lease = acquireLease(cfg.DB_PATH);
const db = new Store(cfg.DB_PATH);
const adapter =
  cfg.ADAPTER === "mock"
    ? new MockAdapter(cfg.world)
    : new MineflayerAdapter(cfg);
const engine = new Scheduler(cfg, adapter, db);
const backend = await createApi(
  engine,
  resolveToken(cfg.DB_PATH, cfg.ADMIN_TOKEN),
);
await backend.listen({ host: cfg.HTTP_HOST, port: cfg.HTTP_PORT });
engine.start();
log.info(
  {
    mode: cfg.ADAPTER,
    port: cfg.HTTP_PORT,
    tokenSource: cfg.ADMIN_TOKEN ? "environment" : tokenFile(cfg.DB_PATH),
  },
  "Agent ready",
);
db.events.on("change", (kind) => log.debug({ kind }, "Agent event"));
let closing = false;
async function close() {
  if (closing) return;
  closing = true;
  await Promise.all([engine.close(), backend.close()]);
  db.close();
  lease.close();
}
process.once("SIGINT", () => void close());
process.once("SIGTERM", () => void close());
