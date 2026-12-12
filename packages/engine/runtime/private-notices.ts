import type { Config } from "../config.ts";
import type { Store } from "../memory/store.ts";
import { bridge } from "./orders.ts";
import { z } from "zod";

const result = z.object({ status: z.enum(["sent", "offline", "review"]) });

export async function sendPrivateNotice(
  host: { cfg: Config; store: Store },
  owner: string,
  message: string,
  deliveryKind: "turn" | "order" | "place" | "guide",
  deliveryId: string,
  signal: AbortSignal,
  session?: string,
) {
  const reply = result.safeParse(
    await bridge(
      host.cfg,
      "notify",
      { owner, message, deliveryId, deliveryKind, session },
      signal,
    ),
  );
  if (reply.success && reply.data.status === "review") {
    const key = deliveryKind + "/" + deliveryId;
    const prior = host.store.db
      .prepare(
        "SELECT 1 FROM events WHERE goal=? AND kind='notification.review' LIMIT 1",
      )
      .get(key);
    if (!prior)
      host.store.log(
        "notification.review",
        { owner, deliveryId, deliveryKind },
        key,
      );
  }
  return reply.success && reply.data.status === "sent";
}
