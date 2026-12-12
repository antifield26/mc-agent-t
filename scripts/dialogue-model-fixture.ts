// Only preloaded in the isolated agent spawned by orders-test.
import { existsSync, unlinkSync } from "node:fs";
import { MineflayerAdapter } from "../packages/engine/embodiment/mineflayer.ts";
import type { Decision } from "../packages/engine/cognition/dialogue.ts";
const fetchOriginal = globalThis.fetch;
globalThis.fetch = async (resource, init) => {
  if (String(resource) !== "https://api.deepseek.com/chat/completions")
    return fetchOriginal(resource, init);
  const request = JSON.parse(String(init?.body));
  const tool = request.tools?.[0].function.name;
  if (tool !== "understand_dialogue")
    return request.model === "dialogue-fixture"
      ? new Response(null, { status: 503 })
      : fetchOriginal(resource, init);
  const {
    request: text,
    admin,
    orders,
  } = JSON.parse(request.messages[1].content);
  const collect = /采集\s*(\d+)\s*(?:根|块)\s*(橡木原木|圆石)/u.exec(text);
  let decision: Decision;
  if (text === "把脚下记作老营门") {
    decision = {
      kind: "place",
      action: "remember",
      reference: "feet",
      alias: "老营门",
    };
  } else if (text === "请带我去老营门") {
    decision = {
      kind: "place",
      action: "guide",
      reference: "named",
      name: "老营门",
    };
  } else if (text === "到这里就行，先别跟着我了") {
    await new Promise((done) => setTimeout(done, 500));
    decision = { kind: "aid", operation: "stop", target: "follow" };
  } else if (!admin)
    decision = {
      kind: "clarify",
      message: "当前没有可处理这项请求的已授权职责。",
    };
  else if (collect)
    decision = {
      kind: "create",
      steps: [
        {
          kind: "deliver",
          mode: "bring",
          item: collect[2] === "圆石" ? "cobblestone" : "oak_log",
          count: Number(collect[1]),
        },
      ],
    };
  else if (text.includes("小屋"))
    decision = { kind: "create", steps: [{ kind: "shelter", request: text }] };
  else if (text === "双镐")
    decision = {
      kind: "create",
      steps: [
        { kind: "deliver", mode: "make", item: "stone_pickaxe", count: 2 },
      ],
    };
  else if (text === "箱里备把镐")
    decision = {
      kind: "create",
      steps: [
        { kind: "deliver", mode: "stock", item: "stone_pickaxe", count: 1 },
      ],
    };
  else if (text === "改一把")
    decision = { kind: "revise", number: orders[0].number, step: 1, count: 1 };
  else if (text === "放哪儿")
    decision = { kind: "history", number: orders[0].number };
  else if (text === "还剩多少")
    decision = { kind: "stock", item: "stone_pickaxe" };
  else decision = { kind: "clarify", message: "请说明需要哪种物品和数量。" };
  return Response.json({
    model: request.model,
    choices: [
      {
        message: {
          tool_calls: [
            {
              function: { name: tool, arguments: JSON.stringify({ decision }) },
            },
          ],
        },
      },
    ],
  });
};
const marker = process.env.MC_TEST_DIALOGUE_CRAFT_EXIT;
if (marker) {
  const act = MineflayerAdapter.prototype.act;
  MineflayerAdapter.prototype.act = async function (...args) {
    const result = await act.apply(this, args);
    if (
      args[0].id === "craftItem" &&
      args[0].args.item === "stone_pickaxe" &&
      existsSync(marker)
    ) {
      unlinkSync(marker);
      process.exit(86);
    }
    return result;
  };
}
