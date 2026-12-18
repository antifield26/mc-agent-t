import { z } from "zod";
import { name } from "../contracts.ts";
import { placeDecision } from "./places.ts";

export const aidOffers = z
  .array(
    z.strictObject({
      id: z.uuid(),
      kind: z.enum(["gift", "follow"]),
      active: z.boolean(),
    }),
  )
  .max(128);

export const deliveryItem = z.enum(["stone_pickaxe", "oak_log", "cobblestone"]);
const count = z.int().min(1).max(64);
const phrase = z.string().trim().min(1).max(180);
const number = z.int().positive();

export const dialogueStep = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("deliver"),
    item: deliveryItem,
    count,
    mode: z
      .enum(["make", "bring", "stock"])
      .describe(
        "make = craft and deliver count new items. bring = transfer count items, including those already in your bag. stock = reach a final chest total of count.",
      ),
  }),
  z.strictObject({ kind: z.literal("inspect"), route: phrase }),
  z.strictObject({ kind: z.literal("shelter"), request: phrase }),
  z.strictObject({
    kind: z.literal("obtain"),
    item: name,
    count,
    fresh: z.boolean(),
  }),
  z.strictObject({ kind: z.literal("routine"), name, version: number }),
]);
export type DialogueStep = z.infer<typeof dialogueStep>;

// Only veto conflicting interpretations. A text match cannot create a job,
// change its mode or authorize any inventory movement.
export function deliveryQuestion(text: string, task: DialogueStep) {
  if (task.kind !== "deliver") return;
  const request = text.normalize("NFKC").replace(/\s+/gu, "");
  const fromBag =
    /(?:背包|包里|身上|随身|手里).{0,40}(?:送|运|放|存|交|搬|带|装|塞)(?:到|入|进|回).{0,10}箱/u.test(
      request,
    );
  const chestTotal =
    /箱.{0,18}(?:补到|补至|备足|凑够|一共|总共|合计|至少)(?:要有|达到|有|留|要)?[0-9一二两三四五六七八九十]/u.test(
      request,
    );
  if (
    (fromBag && task.mode === "stock") ||
    (chestTotal && task.mode !== "stock")
  )
    return "你说的数量是这次要送的件数，还是补货后的箱内总数？请说明物品和数量。本次没有新建或修改订单。";
}

const steps = z.array(dialogueStep).min(1).max(8);
export const dialogueDecision = z.strictObject({
  decision: z.discriminatedUnion("kind", [
    placeDecision,
    z.strictObject({ kind: z.literal("camp_status") }),
    z.strictObject({ kind: z.literal("garden_status") }),
    z.strictObject({ kind: z.literal("supply_status") }),
    z.strictObject({ kind: z.literal("handoff_history") }),
    z.strictObject({
      kind: z.literal("self_care"),
      lead: z.enum(["vitals", "rations", "work", "retreat", "meal"]),
      vitals: z.enum(["health_first", "hunger_first"]),
      rations: z.enum(["fraction", "count"]),
      retreat: z.enum(["cause_first", "action_first"]),
      includeMeal: z.boolean(),
    }),
    z.strictObject({
      kind: z.literal("guide_control"),
      operation: z.enum([
        "wait",
        "resume",
        "stop",
        "status",
        "history",
        "route",
      ]),
      destination: z.string().trim().min(1).max(64).optional(),
    }),
    z.strictObject({
      kind: z.literal("aid"),
      operation: z.enum(["accept", "decline", "stop"]),
      target: z.enum(["gift", "follow", "unspecified"]),
    }),
    z.strictObject({
      kind: z.literal("cooperate"),
      item: z.literal("oak_log"),
      count,
    }),
    z.strictObject({
      kind: z.literal("cooperation_history"),
      currentStock: z.boolean(),
    }),
    z.strictObject({ kind: z.literal("create"), steps }),
    z.strictObject({ kind: z.literal("revise"), number, step: number, count }),
    z.strictObject({
      kind: z.literal("replace_remaining"),
      number,
      fromStep: number,
      steps,
    }),
    z.strictObject({ kind: z.literal("history"), number }),
    z.strictObject({ kind: z.literal("stock"), item: deliveryItem }),
    z.strictObject({ kind: z.literal("need"), item: deliveryItem }),
    z.strictObject({ kind: z.literal("clarify"), message: phrase }),
    z.strictObject({ kind: z.literal("answer"), message: phrase }),
  ]),
});
export type Decision = z.infer<typeof dialogueDecision>["decision"];
// Let the model compose its answer using stable choices, without requiring
// it to transcribe any measurements or punctuation. Only the original
// observation is used here. The runtime validates it against a fresh one.
export function careDraft(
  facts: { required: string[][]; meal?: string } | undefined,
  d: Extract<Decision, { kind: "self_care" }>,
) {
  if (!facts || facts.required.length < 3) return;
  const [vitals, rations, work, retreat] = facts.required;
  const choices = new Map<string, string>([
    ["vitals", vitals[d.vitals === "health_first" ? 0 : 1]],
    ["rations", rations[d.rations === "fraction" ? 0 : 1]],
    ["work", work[0]],
  ]);
  if (retreat)
    choices.set("retreat", retreat[d.retreat === "cause_first" ? 0 : 1]);
  if (facts.meal && (d.includeMeal || d.lead === "meal"))
    choices.set("meal", facts.meal);
  const first = choices.get(d.lead);
  if (!first) return [...choices.values()];
  choices.delete(d.lead);
  return [first, ...choices.values()];
}
export const itemName = {
  stone_pickaxe: "石镐",
  oak_log: "橡木原木",
  cobblestone: "圆石",
};
