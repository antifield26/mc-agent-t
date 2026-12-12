import { Gateway } from "../packages/engine/llm/provider.ts";
Gateway.prototype.chooseDuty = async function (input, signal) {
  signal.throwIfAborted();
  const data = input as { trigger: string; candidates: { key: string }[] };
  if (data.trigger !== "work_selection" || data.candidates.length !== 2)
    throw Error("Unexpected choice fixture");
  return {
    value: { key: data.candidates[1].key, reason: "选择第二项已授权职责" },
    model: "controlled",
    tokens: 0,
  };
};
