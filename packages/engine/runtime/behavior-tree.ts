import type { Action } from "../contracts.ts";

// Each tick uses the current observation. An action yields control to the
// executor, a verified condition succeeds, and an unavailable branch fails.
export type Plan = { action: Action } | { done: string };
export type Behavior = () => Plan | undefined;

export function sequence(children: Behavior[], result: string): Behavior {
  return () => {
    for (const child of children) {
      const outcome = child();
      if (!outcome || "action" in outcome) return outcome;
    }
    return { done: result };
  };
}

export function selector(children: Behavior[]): Behavior {
  return () => {
    for (const child of children) {
      const outcome = child();
      if (outcome) return outcome;
    }
  };
}
