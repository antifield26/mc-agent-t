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
    mode: z.enum(["make", "bring", "stock"]),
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
const steps = z.array(dialogueStep).min(1).max(8);
export const dialogueDecision = z.strictObject({
  decision: z.discriminatedUnion("kind", [
    placeDecision,
    z.strictObject({
      kind: z.literal("self_care"),
      sentences: z.array(phrase).min(1).max(5).optional(),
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
export const itemName = {
  stone_pickaxe: "石镐",
  oak_log: "橡木原木",
  cobblestone: "圆石",
};
