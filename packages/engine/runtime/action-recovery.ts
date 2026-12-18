import {
  distance,
  drop,
  edibleCount,
  foods,
  hungerRestored,
  isAir,
  same,
  type Action,
  type ActionObservation,
  type MinecraftAdapter,
  type World,
} from "../contracts.ts";
import { recipes } from "../cognition/recipes.ts";
export type Evidence = {
  action: Action;
  world: string;
  dimension: string;
  at: World["at"];
  inventory: World["inventory"];
  food: number;
  edible?: World["edible"];
  block?: string | null;
  hand?: string;
  cancelledDigAt?: number;
  berriesBefore?: number;
};
export function baseline(
  adapter: MinecraftAdapter,
  a: Action,
  w: World,
): Evidence {
  return {
    action: a,
    world: w.world,
    dimension: w.dimension,
    at: w.at,
    inventory: { ...w.inventory },
    food: w.food,
    ...(a.id === "eatFood" && w.edible ? { edible: { ...w.edible } } : {}),
    hand: w.equipment.hand,
    block: "at" in a.args ? adapter.blockAt(a.args.at) : undefined,
    ...(a.id === "collectBlock" && a.args.block === "sweet_berry_bush"
      ? { berriesBefore: edibleCount(w, "sweet_berries") }
      : {}),
  };
}
export function observedCancelledDig(
  adapter: MinecraftAdapter,
  e: Evidence,
  now = Date.now(),
) {
  const a = e.action,
    w = adapter.snapshot();
  if (
    a.id !== "collectBlock" ||
    a.args.block === "sweet_berry_bush" ||
    !e.cancelledDigAt ||
    now < e.cancelledDigAt + 1500 ||
    !w.online ||
    w.danger ||
    w.world !== e.world ||
    w.dimension !== e.dimension ||
    distance(w.at, a.args.at) > 8
  )
    return false;
  const item = drop[a.args.block] ?? a.args.block;
  return (
    e.block === a.args.block &&
    adapter.blockAt(a.args.at) === e.block &&
    (w.inventory[item] ?? 0) === (e.inventory[item] ?? 0)
  );
}
export function mealConfirmed(
  before: Pick<World, "food" | "inventory" | "edible" | "world" | "dimension">,
  after: World,
  meal?: ActionObservation["meal"],
) {
  if (after.world !== before.world || after.dimension !== before.dimension)
    return false;
  return (
    hungerRestored(before.food, after.food, meal) &&
    foods.some(
      (item) =>
        (!meal || meal.item === item) &&
        (before.inventory[item] ?? 0) - (after.inventory[item] ?? 0) === 1 &&
        edibleCount(before, item) - edibleCount(after, item) === 1,
    )
  );
}
export function observedEffect(adapter: MinecraftAdapter, e: Evidence) {
  const w = adapter.snapshot(),
    a = e.action;
  if (!w.online || w.world !== e.world || w.dimension !== e.dimension)
    return false;
  const delta = (k: string) => (w.inventory[k] ?? 0) - (e.inventory[k] ?? 0);
  switch (a.id) {
    case "placeBlock": {
      const at = a.args.at;
      if (
        !isAir(e.block ?? null) ||
        adapter.blockAt(at) !== a.args.item ||
        delta(a.args.item) !== -1
      )
        return false;
      if (a.args.item !== "oak_door") return true;
      const lo = adapter.doorAt(at),
        hi = adapter.doorAt({ ...at, y: at.y + 1 });
      return (
        lo?.half === "lower" &&
        hi?.half === "upper" &&
        lo.hinge === hi.hinge &&
        lo.facing === hi.facing &&
        (!a.args.facing || lo.facing === a.args.facing)
      );
    }
    case "collectBlock":
      return (
        e.block === a.args.block &&
        delta(drop[a.args.block] ?? a.args.block) > 0 &&
        (a.args.block === "sweet_berry_bush"
          ? adapter.blockAt(a.args.at) === e.block &&
            adapter.ripeBerry?.(a.args.at) === false &&
            delta("sweet_berries") <= 3 &&
            (e.berriesBefore === undefined ||
              edibleCount(w, "sweet_berries") - e.berriesBefore ===
                delta("sweet_berries"))
          : isAir(adapter.blockAt(a.args.at)))
      );
    case "clearShelterBlock":
      return e.block === a.args.block && isAir(adapter.blockAt(a.args.at));
    case "craftItem": {
      const r = recipes[a.args.item];
      return (
        !!r &&
        delta(a.args.item) === r.makes &&
        Object.entries(r.needs).every(([k, n]) => delta(k) === -n)
      );
    }
    case "smeltIron":
      return delta("iron_ingot") === 1 && delta("raw_iron") === -1;
    case "eatFood":
      return mealConfirmed(e, w);
    case "equipItem":
      return w.equipment.hand === a.args.item;
    case "moveTo":
      return a.args.exact
        ? same(w.at, a.args.at)
        : distance(w.at, a.args.at) <= 2.5;
    default:
      return false;
  }
}
