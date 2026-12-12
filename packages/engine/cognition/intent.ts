import { intent, parseAction, type Intent } from "../contracts.ts";
const nouns: Record<string, string> = {
  橡木原木: "oak_log",
  木板: "oak_planks",
  工作台: "crafting_table",
  木镐: "wooden_pickaxe",
  圆石: "cobblestone",
  石镐: "stone_pickaxe",
  石斧: "stone_axe",
  石锄: "stone_hoe",
  石剑: "stone_sword",
  石锹: "stone_shovel",
  铁镐: "iron_pickaxe",
  铁锭: "iron_ingot",
  箱子: "chest",
  木棍: "stick",
  甜浆果: "sweet_berries",
};
export function normalize(raw: unknown) {
  const i = intent.parse(raw);
  if (i.kind === "single") parseAction(i.skill, i.args);
  return i;
}
export function interpret(text: string): Intent | undefined {
  const t = text
    .trim()
    .replace(/[。.!！]$/, "")
    .replace(/^(?:请|帮我|请帮我|please)\s*/i, "")
    .replace(/^帮我/, "");
  if (
    /^(?:建立|建造|搭建)(?:一个)?(?:生存基地|庇护所)$|^build (?:a )?(?:survival base|shelter)$/i.test(
      t,
    )
  )
    return { kind: "base" };
  if (/^(?:制作|合成)(?:完整的|全套)?石制工具$|^craft stone tools$/i.test(t))
    return { kind: "stone_kit" };
  if (/^(?:收集|寻找)食物$/.test(t))
    return { kind: "obtain", item: "sweet_berries", count: 2 };
  const move =
    /^(?:前往|移动到|move to)\s*(-?\d+)[ ,，]+(-?\d+)[ ,，]+(-?\d+)$/i.exec(t);
  if (move)
    return normalize({
      kind: "single",
      skill: "moveTo",
      args: {
        at: { x: Number(move[1]), y: Number(move[2]), z: Number(move[3]) },
      },
    });
  const follow = /^(?:跟随|follow)\s*(\w{1,16})$/i.exec(t);
  if (follow)
    return {
      kind: "single",
      skill: "followPlayer",
      args: { player: follow[1], seconds: 15 },
    };
  if (
    /^(?:状态|status|背包|inventory|观察|observe|吃东西|进食|eat|停止|stop)$/i.test(
      t,
    )
  ) {
    const k = /^(状态|status)$/i.test(t)
      ? "getStatus"
      : /^(背包|inventory)$/i.test(t)
        ? "getInventory"
        : /^(观察|observe)$/i.test(t)
          ? "observeWorld"
          : /^(停止|stop)$/i.test(t)
            ? "stopAllActions"
            : "eatFood";
    return { kind: "single", skill: k, args: {} };
  }
  const mark = /^(?:标记|mark)\s*(.{1,64})$/iu.exec(t);
  if (mark) return { kind: "mark", label: mark[1] };
  const pref = /^优先使用(木镐|石镐|铁镐)$/.exec(t);
  if (pref) return normalize({ kind: "prefer_tool", item: nouns[pref[1]] });
  const m =
    /^(?:采集|收集|获取|合成|制作|craft |collect |obtain )\s*(\d+|一)?\s*(?:个|把|块|根)?\s*([\p{Script=Han}a-z_ ]+)$/iu.exec(
      t,
    );
  if (m) {
    const item =
      nouns[m[2]] ??
      m[2]
        .trim()
        .toLowerCase()
        .replaceAll(" ", "_")
        .replace(/_logs$/, "_log");
    return normalize({
      kind: "obtain",
      item,
      count: m[1] && m[1] !== "一" ? Number(m[1]) : 1,
    });
  }
  return;
}
