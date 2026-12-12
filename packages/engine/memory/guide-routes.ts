import { guideKey } from "../cognition/guide-path.ts";
import { position, type Goal } from "../contracts.ts";
import type { GuideTrip } from "../runtime/guide.ts";
import type { Store } from "./store.ts";
import { roadLimits } from "./roads.ts";

function routeKey(trip: GuideTrip) {
  return [
    trip.world,
    trip.owner,
    trip.place.dimension,
    trip.authority,
    guideKey(trip.trail[0]),
    guideKey(trip.place.at),
  ];
}

export function lastRoute(
  store: Store,
  trip: GuideTrip,
  goals: Iterable<Goal>,
) {
  const row = store.db
    .prepare(
      `SELECT trail, verified FROM guide_routes
     WHERE world=? AND owner=? AND dimension=? AND authority=? AND origin=? AND destination=?`,
    )
    .get(...routeKey(trip));
  const now = Date.now();
  if (
    !row ||
    Number(row.verified) > now ||
    now - Number(row.verified) >= roadLimits.age
  )
    return;
  try {
    const path = position
      .array()
      .min(2)
      .max(49)
      .parse(JSON.parse(String(row.trail)));
    // v11 did not put the observed spawn radius in the index. The matching
    // completed trip carries it, as well as the original joint arrival.
    for (const g of goals) {
      const t = g.guide;
      if (
        g.state === "succeeded" &&
        t &&
        t.arrival?.at === row.verified &&
        t.spawnProtection === trip.spawnProtection &&
        t.authority === trip.authority &&
        t.world === trip.world &&
        t.owner === trip.owner &&
        t.place.dimension === trip.place.dimension &&
        guideKey(t.place.at) === guideKey(trip.place.at) &&
        JSON.stringify(t.trail) === row.trail
      )
        return path;
    }
  } catch {
    // A broken hint is expendable. Never let it strand a running trip.
    forgetRoute(store, trip);
    return;
  }
}

export function rememberRoute(store: Store, trip: GuideTrip, time: number) {
  if (trip.trail.length < 2 || !trip.arrival) return;
  store.db
    .prepare(
      `INSERT OR REPLACE INTO guide_routes
      (world,owner,dimension,authority,origin,destination,trail,verified)
      VALUES(?,?,?,?,?,?,?,?)`,
    )
    .run(...routeKey(trip), JSON.stringify(trip.trail), time);
  store.db
    .prepare(
      `DELETE FROM guide_routes WHERE rowid IN (
       SELECT rowid FROM guide_routes WHERE world=? AND owner=?
       ORDER BY verified DESC,rowid DESC LIMIT -1 OFFSET 32
     )`,
    )
    .run(trip.world, trip.owner);
}

export function forgetRoute(store: Store, trip: GuideTrip) {
  store.db
    .prepare(
      `DELETE FROM guide_routes
     WHERE world=? AND owner=? AND dimension=? AND authority=? AND origin=? AND destination=?`,
    )
    .run(...routeKey(trip));
}
