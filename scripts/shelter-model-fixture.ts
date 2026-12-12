import assert from "node:assert/strict";
import { existsSync } from "node:fs";

const endpoint = "https://api.deepseek.com/chat/completions";
const originalFetch = globalThis.fetch;
const name = "shelter-fixture";

// Loaded only by the isolated Agent child process, before it imports Gateway.
globalThis.fetch = async (input, init) => {
  const url = input instanceof Request ? input.url : String(input);
  if (url !== endpoint) return originalFetch(input, init);
  const outage = process.env.MC_TEST_SHELTER_MODEL_OUTAGE;
  if (outage && existsSync(outage)) return new Response(null, { status: 503 });
  assert.equal(init?.method, "POST");
  assert(typeof init?.body === "string");
  const body = JSON.parse(init.body) as {
    model: string;
    messages: { role: string; content: string }[];
    tools: { function: { name: string } }[];
  };
  assert.equal(body.model, name);
  const tool = body.tools[0]?.function.name;
  const content = body.messages.find(
    (message) => message.role === "user",
  )?.content;
  assert(content);
  let answer: unknown;
  if (tool === "understand_shelter") {
    answer = { kind: "build", summary: "建一间可以进出且有室内照明的小屋" };
  } else if (tool === "choose_shelter") {
    const observation = JSON.parse(content) as {
      sites: { id: string; alternatives: ("oak_planks" | "cobblestone")[] }[];
      requirements: { material?: "oak_planks" | "cobblestone" };
    };
    const requested = observation.requirements.material;
    const site = observation.sites.find((candidate) =>
      requested
        ? candidate.alternatives.includes(requested)
        : candidate.alternatives.length > 0,
    );
    answer = site
      ? {
          kind: "plan",
          siteId: site.id,
          material: requested ?? site.alternatives[0],
        }
      : { kind: "blocked", reason: "现场没有符合采料和施工要求的候选方案" };
  } else {
    throw Error("Unknown shelter fixture tool: " + tool);
  }
  return Response.json({
    model: name,
    choices: [
      {
        message: {
          tool_calls: [
            {
              type: "function",
              function: { name: tool, arguments: JSON.stringify(answer) },
            },
          ],
        },
      },
    ],
  });
};
