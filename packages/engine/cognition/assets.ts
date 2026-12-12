import {
  inside,
  isAir,
  type MinecraftAdapter,
  type Pos,
  type Zone,
} from "../contracts.ts";
export class ProtectedSiteError extends Error {}
const natural =
  /^(?:grass_block|dirt|coarse_dirt|rooted_dirt|stone|deepslate|granite|andesite|diorite|tuff|gravel|sand|clay|water|snow|leaf_litter|wildflowers|bush|firefly_bush|pink_petals|moss_block|moss_carpet|podzol|peony|lilac|rose_bush|sunflower|brown_mushroom|red_mushroom|short_grass|tall_grass|fern|large_fern|dandelion|poppy|sweet_berry_bush|bedrock|[a-z_]+_ore|[a-z_]+_leaves)$/;
export function protectedSite(
  adapter: MinecraftAdapter,
  zone: Zone,
  claims: Zone[],
  a: Pos,
  b: Pos,
  owned: (p: Pos, name: string) => boolean,
) {
  const x0 = Math.min(a.x, b.x),
    x1 = Math.max(a.x, b.x),
    z0 = Math.min(a.z, b.z),
    z1 = Math.max(a.z, b.z);
  if (
    ![x0, x1].every((x) =>
      [z0, z1].every(
        (z) => inside({ x, z, y: a.y }, zone) && inside({ x, z, y: b.y }, zone),
      ),
    )
  )
    return "占地或出入口超出授权范围";
  for (const claim of claims)
    if (
      claim.dimension === zone.dimension &&
      claim.min.x <= x1 + 4 &&
      claim.max.x >= x0 - 4 &&
      claim.min.z <= z1 + 4 &&
      claim.max.z >= z0 - 4
    )
      return "与已登记设施或出入口缓冲区相交";
  for (let x = x0 - 4; x <= x1 + 4; x++)
    for (let z = z0 - 4; z <= z1 + 4; z++)
      for (let y = Math.min(a.y, b.y) - 1; y <= Math.max(a.y, b.y) + 2; y++) {
        const p = { x, y, z },
          name = adapter.blockAt(p);
        if (!name) return "缓冲区尚有未观察地块";
        if (isAir(name) || natural.test(name) || owned(p, name)) continue;
        if (name.endsWith("_log")) {
          let crown = false;
          for (let h = 1; h <= 10; h++) {
            const above = adapter.blockAt({ x, y: y + h, z });
            if (above === name) continue;
            crown = !!above?.endsWith("_leaves");
            break;
          }
          if (crown) continue;
        }
        return (
          "避让设施或归属不明的方块 " + name + " (" + [x, y, z].join(",") + ")"
        );
      }
}
