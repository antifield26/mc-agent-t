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
