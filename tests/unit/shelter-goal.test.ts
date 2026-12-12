import { expect, test } from "vitest";
import { explicitShelterMaterial } from "../../packages/engine/runtime/shelter-job.ts";

test("explicit shelter materials survive classifier omissions and change only with a material clarification", () => {
  const request = "建座庇护所，墙和屋顶必须用圆石，不能用木板";
  expect(explicitShelterMaterial([request])).toBe("cobblestone");
  expect(explicitShelterMaterial([request, "入口朝着那条路"])).toBe(
    "cobblestone",
  );
  expect(explicitShelterMaterial([request, "现在墙和屋顶可以改用木板"])).toBe(
    "oak_planks",
  );
  expect(explicitShelterMaterial([request, "材料不限"])).toBeUndefined();
  expect(
    explicitShelterMaterial(["搭个小屋，用木板或圆石都行"]),
  ).toBeUndefined();
  expect(explicitShelterMaterial(["搭个小屋，背包里有圆石"])).toBeUndefined();
  expect(
    explicitShelterMaterial([
      "Please build the shelter out of cobblestone, without oak planks",
    ]),
  ).toBe("cobblestone");
  expect(explicitShelterMaterial(["墙必须用木板，屋顶必须用圆石"])).toBe(
    "conflict",
  );
});
