import { randomUUID } from "node:crypto";
import { afterEach, expect, test, vi } from "vitest";
import { config } from "../../packages/engine/config.ts";
import { policyVersion } from "../../packages/engine/cognition/patrol.ts";
import { type Invitation } from "../../packages/engine/contracts.ts";
import { MockAdapter } from "../../packages/engine/embodiment/mock.ts";
import { Store } from "../../packages/engine/memory/store.ts";
import { Scheduler } from "../../packages/engine/runtime/scheduler.ts";

let close: (() => Promise<void>) | undefined;
afterEach(async () => {
  await close?.();
  close = undefined;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function setup() {
  const a = new MockAdapter();
  a.start();
  a.world.inventory.bread = 5;
  const db = new Store(":memory:");
  const at = a.world.at;
  const zone = { dimension: "overworld", min: at, max: { ...at, x: at.x + 4 } };
  const cfg = config({
    WORK_ZONE: JSON.stringify(zone),
    MC_WORLD: a.world.world,
    ORDER_BRIDGE_TOKEN: "x".repeat(32),
    PATROL_POLICY: JSON.stringify({
      id: "natural-aid",
      world: a.world.world,
      zone,
      limits: { torch: 1, cobblestone: 0 },
      assistance: { gift: true, follow: true, reserve: 4 },
      routes: [
        {
          name: "walk",
          repairs: ["light"],
          points: [at, { ...at, x: at.x + 1 }],
        },
      ],
    }),
  });
  const person = {
    name: "Guest",
    uuid: randomUUID(),
    session: randomUUID(),
    at,
    dimension: zone.dimension,
    hungry: true,
  };
  let time = Date.now();
  const expiry = time + 60000;
  vi.spyOn(Date, "now").mockImplementation(() => time);
  const offers: Invitation[] = (["gift", "follow"] as const).map((kind) => ({
    id: randomUUID(),
    kind,
    owner: person.uuid,
    session: person.session,
    player: person.name,
    world: a.world.world,
    dimension: person.dimension,
    policy: policyVersion(cfg.patrol!),
    reason: kind,
    urgent: false,
    expires: expiry,
  }));
  db.set("aid.offers", offers);
  const s = new Scheduler(cfg, a, db);
  const present = vi.spyOn(s.session, "players").mockReturnValue([person]);
  close = async () => {
    await s.close();
    db.close();
  };
  const input = {
    owner: person.uuid,
    session: person.session,
    requestId: randomUUID(),
    issuedAt: expiry - 1,
    text: "给我一份",
    aidOffers: offers.map((o) => ({ id: o.id, kind: o.kind, active: false })),
  };
  const calls: string[] = [];
  let beforeReply: (() => void) | undefined;
  let serverReply = "accepted";
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname;
    const body = JSON.parse(String(init.body));
    calls.push(path);
    if (path === "/aid/respond") {
      beforeReply?.();
      return Response.json({ status: serverReply });
    }
    if (path === "/aid/give") {
      a.world.inventory.bread--;
      return Response.json({
        ...body,
        status: "delivered",
        received: 1,
        debited: 1,
      });
    }
    return Response.json({ status: "unavailable" });
  });
  return {
    s,
    a,
    offers,
    person,
    input,
    calls,
    expiry,
    present,
    advanceTo(v: number) {
      time = v;
    },
    beforeReply(cb: () => void) {
      beforeReply = cb;
    },
    bridgeReply(value: string) {
      serverReply = value;
    },
  };
}

test("two current invitations require clarification before either can act", async () => {
  const f = setup();
  for (const target of ["unspecified", "gift"] as const)
    expect(
      await f.s.assistance.respond(
        { ...f.input, text: "好" },
        "accept",
        target,
      ),
    ).toContain("还是");
  expect(f.calls).toEqual([]);
  expect(f.s.goals.size).toBe(0);
  expect(f.a.world.inventory.bread).toBe(5);

  f.advanceTo(f.expiry + 1000);
  expect(await f.s.assistance.respond(f.input, "accept", "gift")).toContain(
    "同意",
  );
  const id = f.offers[0].id;
  await vi.waitFor(() =>
    expect(f.s.goals.get(id)?.assistance?.received).toBe(1),
  );
  expect(f.s.goals.has(f.offers[1].id)).toBe(false);
  expect(await f.s.assistance.respond(f.input, "accept", "gift")).toContain(
    "同意",
  );
  expect(f.calls.filter((path) => path === "/aid/give")).toHaveLength(1);
  expect(f.a.world.inventory.bread).toBe(4);
});

test("only the original owner, session and timely message can use the fixed grace", async () => {
  const f = setup();
  f.advanceTo(f.expiry + 1000);
  for (const change of [
    { owner: randomUUID() },
    { session: randomUUID() },
    { issuedAt: f.expiry + 1 },
    { aidOffers: undefined },
  ]) {
    await f.s.assistance.respond({ ...f.input, ...change }, "accept", "gift");
    expect(f.s.goals.size).toBe(0);
  }
  expect(f.calls).toEqual([]);
  f.advanceTo(f.expiry + 15001);
  expect(await f.s.assistance.respond(f.input, "accept", "gift")).toContain(
    "失效",
  );
  expect(f.calls).toEqual([]);
});

test.each(["expired", "reauthenticated", "withdrawn"] as const)(
  "server confirmation is rechecked before enqueue: %s",
  async (change) => {
    const f = setup();
    f.advanceTo(f.expiry + 14000);
    if (change === "expired")
      f.beforeReply(() => f.advanceTo(f.expiry + 15001));
    if (change === "reauthenticated")
      f.beforeReply(() => {
        f.present.mockReturnValue([{ ...f.person, session: randomUUID() }]);
      });
    if (change === "withdrawn") f.bridgeReply("superseded");
    await f.s.assistance.respond(f.input, "accept", "gift");
    expect(f.s.goals.size).toBe(0);
    expect(f.calls).toEqual(["/aid/respond"]);
  },
);

test("an exhausted gift budget cannot be spent by accepting an earlier invitation", async () => {
  const f = setup(),
    ledger = f.s.store.ledger;
  ledger.activate("example", {}, { gifts: { daily: 4, total: 24 } });
  ledger.finish(ledger.begin("earlier", "aid.gift", {}, { gifts: 4 }));
  await f.s.assistance.respond(f.input, "accept", "gift");
  expect(f.s.goals.size).toBe(0);
  expect(f.calls).not.toContain("/aid/give");
  expect(f.a.world.inventory.bread).toBe(5);
  expect(ledger.usage("gifts")).toMatchObject({ daily: 4, total: 4, held: 0 });
});
test("one confirmed gift can spend the third daily unit under an expanded policy, while preserving four portions", async () => {
  const f = setup(),
    ledger = f.s.store.ledger;
  ledger.activate("example", {}, { gifts: { daily: 4, total: 24 } });
  ledger.finish(ledger.begin("earlier", "aid.gift", {}, { gifts: 2 }));
  await f.s.assistance.respond(f.input, "accept", "gift");
  await vi.waitFor(() =>
    expect(f.s.goals.get(f.offers[0].id)?.assistance?.received).toBe(1),
  );
  expect(f.a.world.inventory.bread).toBe(4);
  expect(ledger.usage("gifts")).toMatchObject({ daily: 3, total: 3, held: 0 });
});
