import { z } from "zod";
import { position } from "../contracts.ts";

export const placeScene = z.strictObject({
  world: z.string().min(1).max(128),
  dimension: z.string().min(1).max(128),
  at: position,
  hit: position.optional(),
});
export type PlaceScene = z.infer<typeof placeScene>;

const label = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[^\x00-\x1f\x7f]+$/u);
export const placeDecision = z.strictObject({
  kind: z.literal("place"),
  action: z.enum([
    "identify",
    "remember",
    "where",
    "light",
    "report",
    "choose",
    "guide",
  ]),
  reference: z.enum(["here", "feet", "pointed", "previous", "named", "home"]),
  name: label.optional(),
  alias: label.optional(),
  source: z.enum(["together", "identified"]).optional(),
  condition: z.enum(["通畅", "受阻", "不确定"]).optional(),
});
export type PlaceDecision = z.infer<typeof placeDecision>;

// A route can contain both a player's marker and a different joint stop.
// Narrow a lookup to the evidence requested by the current speaker. This
// rule never handles movement, naming or reports.
export function bindRecallSource(
  d: PlaceDecision,
  text: string,
): PlaceDecision | undefined {
  if (
    (d.action !== "light" && d.action !== "where") ||
    (d.reference !== "previous" &&
      d.reference !== "named" &&
      d.reference !== "pointed")
  )
    return d;
  const request = text.replace(/\s+/gu, "");
  if (
    d.reference !== "previous" &&
    !/(?:上次|上回|之前|以前|先前|那次|当时|昨天|刚才)/u.test(request)
  )
    return d;
  const indicated =
    /我(?:上次|上回|之前|以前|当时|亲自|给你|曾经|刚才){0,3}指(?:认|过|给|的|出|了|着)/u.test(
      request,
    );
  const shared =
    /(?:我们|咱们|咱俩|你我|我和你|你和我)(?:上次|上回|之前|以前|当时|曾经|刚才)?(?:一起|一块儿?|共同)(?:到|去|来|走|经过|路过|待|停)/u.test(
      request,
    );
  if (!indicated && !shared) return d;
  if (
    (indicated && shared) ||
    /(?:不是|并非|别用|不要查)(?:上回|上次|之前)?(?:我|咱|你)/u.test(request)
  )
    return;
  return {
    ...d,
    reference: "previous",
    source: indicated ? "identified" : "together",
    name: d.name && text.includes(d.name) ? d.name : undefined,
  };
}

// A model can put the new alias in "name" or omit it. Only recover an
// explicit final name from this utterance, never a prior turn or an inferred
// place. Freeze the result before a feet/gaze clarification is persisted.
export function bindSpokenAlias(d: PlaceDecision, text: string): PlaceDecision {
  if (
    d.action !== "remember" ||
    d.alias ||
    !["feet", "pointed", "here"].includes(d.reference)
  )
    return d;
  const match =
    /(?:记作|记为|记成|命名为|叫做|取名为?)\s*(?:「([^」\r\n]{1,64})」|“([^”\r\n]{1,64})”|([\p{L}\p{N}_-]{1,32}))\s*[。！.!]?\s*$/u.exec(
      text,
    );
  const parsed = label.safeParse(match && (match[1] ?? match[2] ?? match[3]));
  if (!parsed.success || (d.name && d.name !== parsed.data)) return d;
  return { ...d, alias: parsed.data };
}
