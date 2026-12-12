import type { Goal } from "../contracts.ts";

export function pathUnavailable(reason: string) {
  return /^(?:No path to the goal!|Took too? long to decide path to goal!)$/.test(
    reason,
  );
}

export function collectionBlocked(reason: string) {
  return (
    pathUnavailable(reason) ||
    /^No observed (?:oak_log|stone\/cobblestone) in work zone$/.test(reason) ||
    /^Pickup unconfirmed for (?:oak_log|cobblestone);/.test(reason)
  );
}

// Older agents marked these pre-delivery failures terminal. Only an explicit
// operator resume may return one to the queue, using current free inventory.
export function canRetryCollection(g: Goal) {
  return (
    g.state === "failed" &&
    g.confirmed &&
    !!g.order &&
    !g.order.attempted &&
    !g.order.receipt &&
    collectionBlocked(g.reason)
  );
}
