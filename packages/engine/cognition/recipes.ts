export type Recipe = {
  makes: number;
  needs: Record<string, number>;
  table?: boolean;
};
export const recipes: Record<string, Recipe> = {
  oak_planks: { makes: 4, needs: { oak_log: 1 } },
  stick: { makes: 4, needs: { oak_planks: 2 } },
  torch: { makes: 4, needs: { coal: 1, stick: 1 } },
  crafting_table: { makes: 1, needs: { oak_planks: 4 } },
  chest: { makes: 1, needs: { oak_planks: 8 }, table: true },
  oak_door: { makes: 3, needs: { oak_planks: 6 }, table: true },
  wooden_pickaxe: { makes: 1, needs: { oak_planks: 3, stick: 2 }, table: true },
  stone_pickaxe: { makes: 1, needs: { cobblestone: 3, stick: 2 }, table: true },
  stone_axe: { makes: 1, needs: { cobblestone: 3, stick: 2 }, table: true },
  stone_hoe: { makes: 1, needs: { cobblestone: 2, stick: 2 }, table: true },
  stone_sword: { makes: 1, needs: { cobblestone: 2, stick: 1 }, table: true },
  stone_shovel: { makes: 1, needs: { cobblestone: 1, stick: 2 }, table: true },
  furnace: { makes: 1, needs: { cobblestone: 8 }, table: true },
  iron_pickaxe: { makes: 1, needs: { iron_ingot: 3, stick: 2 }, table: true },
};
export const mining = {
  oak_log: ["oak_log"],
  cobblestone: ["stone", "cobblestone"],
  raw_iron: ["iron_ore"],
  coal: ["coal_ore"],
  sweet_berries: ["sweet_berry_bush"],
} as const;
export const placeable = new Set([
  "oak_planks",
  "oak_door",
  "crafting_table",
  "chest",
  "furnace",
  "cobblestone",
  "torch",
]);
