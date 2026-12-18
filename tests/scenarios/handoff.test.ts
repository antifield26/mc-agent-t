import { randomUUID } from "node:crypto";
import { afterEach, expect, test, vi } from "vitest";
import { createApi } from "../../apps/server/api.ts";
import { config } from "../../packages/engine/config.ts";
import { MockAdapter } from "../../packages/engine/embodiment/mock.ts";
import { beijingDay } from "../../packages/engine/memory/action-ledger.ts";
import { Store } from "../../packages/engine/memory/store.ts";
import {
  handoffRequest,
  receivedProof,
  type HandoffRequest,
} from "../../packages/engine/runtime/handoff.ts";
import { Scheduler } from "../../packages/engine/runtime/scheduler.ts";
import type { Presence } from "../../packages/engine/runtime/session.ts";
import {
  breadRequest,
  supplyView,
} from "../../packages/engine/runtime/supplies.ts";

const at = (x: number) => ({ x, y: 64, z: 0 });
const zone = { dimension: "overworld", min: at(-10), max: at(10) };
const env = {
  MC_WORLD: "simulation",
  SESSION_MODE: "dynamic",
  WORK_ZONE: JSON.stringify(zone),
  ORDER_BRIDGE_TOKEN: randomUUID(),
  SELF_CARE: "true",
  CAMP_HANDOFF: "true",
};
function fixture(options: NodeJS.ProcessEnv = {}, db = new Store(":memory:")) {
  const a = new MockAdapter();
  a.start();
  a.world.inventory = { bread: 1, sweet_berries: 1 };
  const s = new Scheduler(config({ ...env, ...options }), a, db);
  const request: HandoffRequest = {
    phase: "offer",
    issuedAt: Date.now(),
    terms: {
      id: randomUUID(),
      owner: randomUUID(),
      session: randomUUID(),
      workerSession: randomUUID(),
      world: "simulation",
      dimension: "overworld",
      donorAt: at(2),
      workerAt: at(0),
      item: "bread",
      count: 2,
      slot: 1,
      held: 6,
      before: 1,
      carried: 2,
    },
  };
  const t = request.terms;
  const sample: Presence = {
    status: "observed",
    worker: true,
    workerAt: at(0),
    workerSession: t.workerSession,
    campHandoff: true,
    workerDimension: "overworld",
    world: t.world,
    players: [
      {
        uuid: t.owner,
        name: "Sender",
        session: t.session,
        at: at(2),
        dimension: "overworld",
        hungry: false,
      },
    ],
  };
  const proof = {
    agent: s.cfg.MC_USERNAME,
    status: "received",
    proof: randomUUID(),
    terms: structuredClone(t),
    time: Date.now(),
    issuedAt: request.issuedAt,
    heldAfter: 4,
    after: 3,
    carriedAfter: 4,
  };
  s.session.allowed = () => true;
  s.session.confirm = async () => sample;
  s.session.handoffsEnabled = () => sample.campHandoff === true;
  s.session.handoffsBlocked = () => sample.handoffBlocked === true;
  return {
    a,
    s,
    db,
    request,
    t,
    sample,
    proof,
    confirm: () => s.requestHandoff({ ...request, phase: "confirm" }),
    async close() {
      await s.close();
      db.close();
    },
  };
}
type Fixture = ReturnType<typeof fixture>;
afterEach(() => {
  vi.restoreAllMocks();
});

test("voluntary handoffs require both an explicit work area and dynamic care", () => {
  expect(config({}).CAMP_HANDOFF).toBe(false);
  for (const override of [
    { WORK_ZONE: undefined },
    { SELF_CARE: "false" },
    { SESSION_MODE: "always" },
    { MC_WORLD: undefined },
  ])
    expect(() => config({ ...env, ...override })).toThrow(/CAMP_HANDOFF/);
});

test("only authenticated loopback bridge terms reach the scheduler, never an admin instruction", async () => {
  const f = fixture(),
    admin = randomUUID(),
    api = await createApi(f.s, admin);
  const send = (key: string, request: object, remoteAddress = "127.0.0.1") =>
    api.inject({
      method: "POST",
      url: "/bridge/handoff",
      remoteAddress,
      headers: { authorization: "Bearer " + key },
      payload: request,
    });
  const key = env.ORDER_BRIDGE_TOKEN;
  const spy = vi
    .spyOn(globalThis, "fetch")
    .mockRejectedValue(new Error("unexpected network"));
  try {
    expect((await send(admin, f.request)).statusCode).toBe(403);
    expect((await send(key, f.request, "203.0.113.9")).statusCode).toBe(403);
    expect(
      (await send(key, { ...f.request, code: "abcd1234" })).statusCode,
    ).toBe(400);
    for (const change of [
      { item: "coal" },
      { item: "torch", before: 0 },
      { count: 0 },
      { count: 3 },
      { count: 1.2 },
      { held: 1 },
      { slot: 9 },
      { id: "../a" },
      { owner: "player" },
      { before: 3 },
      { fromChest: true },
    ])
      expect(
        handoffRequest.safeParse({ ...f.request, terms: { ...f.t, ...change } })
          .success,
      ).toBe(false);
    expect((await send(key, f.request)).json()).toEqual({ status: "offer" });
    const read = (key: string) =>
      api.inject({
        url: "/api/supplies",
        headers: { authorization: "Bearer " + key },
      });
    expect((await read(key)).statusCode).toBe(401);
    expect((await read(admin)).json()).toMatchObject({
      stock: 2,
      target: 4,
      short: 2,
      canMeet: true,
    });
    expect(spy).not.toHaveBeenCalled();
    expect(f.s.handoffs.pending).toBe(false);
  } finally {
    await api.close();
    await f.close();
  }
});

const invalid: Record<string, (f: Fixture) => void> = {
  "second player": ({ sample }) => (sample.players[0].uuid = randomUUID()),
  "new donor login": ({ sample }) => (sample.players[0].session = randomUUID()),
  "new worker login": ({ sample }) => (sample.workerSession = randomUUID()),
  "old Fabric": ({ sample }) => delete sample.campHandoff,
  "uncertain game journal": ({ sample }) => (sample.handoffBlocked = true),
  "offline worker": ({ sample }) => (sample.worker = false),
  "empty server": ({ sample }) => (sample.players = []),
  "different worker dimension": ({ sample }) =>
    (sample.workerDimension = "the_nether"),
  "different donor dimension": ({ sample }) =>
    (sample.players[0].dimension = "the_end"),
  "different world": ({ sample }) => (sample.world = "another"),
  "separated players": ({ sample, t }) =>
    (sample.players[0].at = t.donorAt = at(5)),
  "donor changed position": ({ sample }) => (sample.players[0].at = at(1)),
  "worker changed position": ({ a }) => (a.world.at = at(-1)),
  "more berries in bag": ({ a }) => (a.world.inventory.sweet_berries = 2),
  "changed mix of foods": ({ a }) => (a.world.inventory = { bread: 2 }),
  unsafe: ({ a }) => (a.world.danger = true),
  dead: ({ a }) => (a.world.health = 0),
  "old request": ({ request }) => (request.issuedAt -= 5000),
  "future request": ({ request }) => (request.issuedAt += 1000),
  "lighting not requested": ({ t }) =>
    Object.assign(t, { item: "torch", count: 1, before: 0 }),
  "confirmation times out": ({ s }) =>
    (s.session.confirm = async () => {
      throw Error("timeout");
    }),
};
test.each(Object.keys(invalid))(
  "a change after proposal prevents any debit: %s",
  async (name) => {
    const f = fixture(),
      send = vi
        .spyOn(globalThis, "fetch")
        .mockRejectedValue(new Error("unexpected"));
    try {
      expect(await f.s.requestHandoff(f.request)).toEqual({ status: "offer" });
      invalid[name](f);
      expect(await f.confirm()).toMatchObject({ status: "changed" });
      expect(send).not.toHaveBeenCalled();
      expect(f.s.handoffs.pending).toBe(false);
    } finally {
      await f.close();
    }
  },
);

test("opt out and emergency stop apply before any request to Fabric", async () => {
  const f = fixture({ CAMP_HANDOFF: "false" }),
    check = vi.spyOn(f.s.session, "confirm");
  try {
    expect(await f.confirm()).toMatchObject({ status: "disabled" });
    f.s.stopped = true;
    expect(await f.confirm()).toMatchObject({ status: "busy" });
    expect(check).not.toHaveBeenCalled();
  } finally {
    await f.close();
  }
});

test("both counts and exact claim are required evidence", async () => {
  const f = fixture();
  try {
    expect(
      receivedProof(f.request, f.proof, f.s.cfg.MC_USERNAME),
    ).toBeDefined();
    for (const change of [
      { agent: "Other" },
      { heldAfter: 3 },
      { after: 2 },
      { carriedAfter: 3 },
      { issuedAt: f.request.issuedAt - 1 },
      { time: Date.now() + 2000 },
      { time: f.request.issuedAt - 1 },
      { proof: "invalid" },
      { terms: { ...f.t, owner: randomUUID() } },
      { terms: { ...f.t, slot: 2 } },
      { terms: { ...f.t, id: randomUUID() } },
      { status: "prepared" },
    ])
      expect(
        receivedProof(
          f.request,
          { ...f.proof, ...change },
          f.s.cfg.MC_USERNAME,
        ),
      ).toBeUndefined();
  } finally {
    await f.close();
  }
});

test("confirmed receipt, serialized request, read-only private history and no replay", async () => {
  const f = fixture(),
    { s, t, db } = f;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const send = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async (url, init) => {
      expect(String(url)).toMatch(/\/handoff\/receive$/);
      expect(JSON.parse(String(init?.body))).toEqual({
        issuedAt: f.request.issuedAt,
        terms: t,
      });
      expect(s.handoffs.pending).toBe(true);
      await gate;
      return Response.json(f.proof);
    });
  try {
    expect(await s.requestHandoff(f.request)).toEqual({ status: "offer" });
    const first = f.confirm();
    expect(await f.confirm()).toMatchObject({ status: "busy" });
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(supplyView(s).summary).toContain("递交待核");
    s.handoffs.tick();
    release();
    expect(await first).toMatchObject({
      status: "received",
      message: expect.stringContaining("主手剩 4"),
    });
    expect(s.handoffs.pending).toBe(false);
    await vi.waitFor(async () =>
      expect(await f.confirm()).toMatchObject({ status: "changed" }),
    );
    expect(send).toHaveBeenCalledTimes(1);
    f.a.world.inventory.bread = 3;
    expect(supplyView(s)).toMatchObject({
      stock: 4,
      short: 0,
      last: { source: "handoff", count: 2 },
    });
    const other = randomUUID();
    const read = (owner: string, text = "我的递交") => {
      const id = randomUUID();
      s.dialogue.receive({
        requestId: id,
        text,
        admin: false,
        session: randomUUID(),
        player: "Sender",
        owner,
      });
      return db.db
        .prepare("SELECT reply FROM dialogue_turns WHERE id=?")
        .get(id)?.reply;
    };
    vi.spyOn(s.dialogue, "tick").mockImplementation(() => undefined);
    expect(read(t.owner)).toContain("主手剩 4");
    expect(read(other)).toContain("还没有");
    const publicReport = read(other, "补给");
    expect(publicReport).toContain("4/4");
    expect(publicReport).not.toContain(t.owner);
    expect(publicReport).not.toContain("主手剩");
    expect(JSON.stringify(s.handoffs.view())).not.toContain(t.owner);
    expect(s.goals.size).toBe(0);
  } finally {
    release();
    await f.close();
  }
});

test.each(["lost", "invalid", "uncertain"])(
  "after %s acknowledgment restart can only read the original receipt",
  async (mode) => {
    const f = fixture(),
      { s, db, t } = f;
    const send = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      if (mode === "lost") throw Error("connection lost");
      return Response.json(
        mode === "invalid"
          ? { ...f.proof, carriedAfter: 2 }
          : { status: "review" },
      );
    });
    expect(await s.requestHandoff(f.request)).toEqual({ status: "offer" });
    expect(await f.confirm()).toMatchObject({ status: "review" });
    expect(s.handoffs.pending).toBe(true);
    expect(s.handoffs.ownerReport(t.owner)).toContain("待核");
    expect(s.handoffs.ownerReport(randomUUID())).toContain("还没有");
    await s.close();
    const later = fixture({ CAMP_HANDOFF: "false" }, db);
    try {
      later.s.session.allowed = () => false;
      later.a.close();
      expect(later.s.handoffs.pending).toBe(true);
      send.mockImplementation(async (url, init) => {
        expect(String(url)).toMatch(/\/handoff\/receipt$/);
        expect(JSON.parse(String(init?.body))).toEqual({
          issuedAt: f.request.issuedAt,
          terms: t,
        });
        return Response.json(f.proof);
      });
      later.s.handoffs.tick();
      later.s.handoffs.tick();
      await vi.waitFor(() => expect(later.s.handoffs.pending).toBe(false));
      later.s.handoffs.tick();
      expect(send).toHaveBeenCalledTimes(2);
      expect(later.s.handoffs.view().last).toMatchObject({
        recovered: true,
        count: 2,
      });
      expect(later.s.handoffs.ownerReport(t.owner)).toContain("主手剩 4");
    } finally {
      await later.close();
    }
  },
);

test("a refusal before the journal is created does not fabricate history or block the next gift", async () => {
  const f = fixture();
  vi.spyOn(globalThis, "fetch").mockResolvedValue(
    Response.json({ status: "changed" }),
  );
  try {
    expect(await f.s.requestHandoff(f.request)).toEqual({ status: "offer" });
    expect(await f.confirm()).toMatchObject({ status: "changed" });
    expect(f.s.handoffs.view()).toMatchObject({
      pending: undefined,
      last: undefined,
    });
  } finally {
    await f.close();
  }
});

test("a missing proof or pending game journal blocks new work, including when the bag is short", async () => {
  const f = fixture(),
    { s } = f;
  const ask = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValue(Response.json({ status: "review" }));
  try {
    expect(await s.requestHandoff(f.request)).toEqual({ status: "offer" });
    expect(await f.confirm()).toMatchObject({ status: "review" });
    await vi.waitFor(async () =>
      expect(await f.confirm()).toMatchObject({ status: "review" }),
    );
    expect(supplyView(s).canMeet).toBe(false);
    expect(ask).toHaveBeenCalledTimes(1);
    expect(s.handoffs.view().last).toBeUndefined();
  } finally {
    await f.close();
  }
});

test("chest advice honors the fresh Beijing-day balance, floor, remaining limits and actual shortage", async () => {
  const f = fixture(),
    now = Date.now(),
    care = f.s.survival.view();
  try {
    const b = {
      stock: 1,
      today: 0,
      used: 8,
      day: beijingDay(now),
      observedAt: now,
    };
    care.rations = {
      ...care.rations,
      enabled: true,
      policy: { floor: 4, daily: 4, total: 12 },
      balance: b,
      space: { bag: 64, chest: 64, carried: 2 },
    };
    expect(breadRequest(care, now)).toBe(5);
    b.stock = 4;
    expect(breadRequest(care, now)).toBe(2);
    b.today = 3;
    expect(breadRequest(care, now)).toBe(1);
    b.today = 4;
    expect(breadRequest(care, now)).toBeUndefined();
    b.today = 0;
    b.used = 11;
    expect(breadRequest(care, now)).toBe(1);
    b.used = 12;
    expect(breadRequest(care, now)).toBeUndefined();
    b.used = 5;
    expect(breadRequest(care, now - 1)).toBeUndefined();
    expect(breadRequest(care, now + 30001)).toBeUndefined();
    const next = Date.parse(b.day + "T00:00:00+08:00") + 86400000;
    b.observedAt = next - 1;
    expect(breadRequest(care, next)).toBeUndefined();
    care.rations.pending = randomUUID();
    expect(breadRequest(care, next - 1)).toBeUndefined();
  } finally {
    await f.close();
  }
});

test.each([
  { floor: 1728, stock: 1728, chest: 0, bag: 64, expected: undefined },
  { floor: 1727, stock: 1725, chest: 3, bag: 64, expected: 3 },
  { floor: 4, stock: 1, chest: 3, bag: 64, expected: undefined },
  { floor: 4, stock: 1, chest: 4, bag: 64, expected: 4 },
  { floor: 4, stock: 0, chest: 64, bag: 0, expected: undefined },
  { floor: 4, stock: 4, chest: 64, bag: 1, expected: 1 },
  { floor: 4, stock: 4, chest: 64, bag: 64, expected: 4 },
])(
  "advice with $stock bread, $chest chest space and $bag bag space (floor $floor)",
  async ({ floor, stock, chest, bag, expected }) => {
    const f = fixture(),
      now = Date.now();
    try {
      const rations = {
        ...f.s.survival.view().rations,
        enabled: true,
        balance: {
          stock,
          day: beijingDay(now),
          today: 0,
          used: 0,
          observedAt: now,
        },
        policy: { floor, daily: 4, total: 12 },
        space: { chest, bag, carried: 0 },
      };
      const care = { online: true, stock: 0, target: 4, rations };
      expect(breadRequest(care, now)).toBe(expected);
      expect(breadRequest({ ...care, stock: 1 }, now)).toBeUndefined();
      expect(
        breadRequest(
          { ...care, rations: { ...rations, space: undefined } },
          now,
        ),
      ).toBeUndefined();
    } finally {
      await f.close();
    }
  },
);

test.each(["missing", "switched slot", "superseded", "expired"])(
  "no confirmation without a matching live proposal: %s",
  async (kind) => {
    const f = fixture(),
      send = vi
        .spyOn(globalThis, "fetch")
        .mockRejectedValue(Error("unexpected transfer"));
    const now = f.request.issuedAt;
    try {
      if (kind !== "missing")
        expect(await f.s.requestHandoff(f.request)).toEqual({
          status: "offer",
        });
      if (kind === "switched slot") f.t.slot++;
      if (kind === "superseded")
        expect(
          await f.s.requestHandoff({
            ...f.request,
            terms: { ...f.t, id: randomUUID() },
          }),
        ).toEqual({ status: "offer" });
      if (kind === "expired") {
        vi.spyOn(Date, "now").mockReturnValue(now + 31000);
        f.request.issuedAt = now + 31000;
      }
      expect(await f.confirm()).toMatchObject({ status: "changed" });
      expect(send).not.toHaveBeenCalled();
    } finally {
      await f.close();
    }
  },
);

test("stop and release cannot revive an old offer, including during a presence check", async () => {
  const f = fixture(),
    { s } = f;
  const send = vi
    .spyOn(globalThis, "fetch")
    .mockRejectedValue(Error("unauthorized transfer"));
  const confirm = s.session.confirm;
  try {
    expect(await s.requestHandoff(f.request)).toEqual({ status: "offer" });
    s.emergency();
    s.reset();
    await vi.waitFor(async () =>
      expect(await f.confirm()).toMatchObject({ status: "changed" }),
    );
    await vi.waitFor(async () =>
      expect(await s.requestHandoff(f.request)).toEqual({ status: "offer" }),
    );
    s.session.confirm = async (signal) => {
      s.emergency();
      s.reset();
      return confirm(signal);
    };
    expect(await f.confirm()).toMatchObject({ status: "changed" });
    expect(send).not.toHaveBeenCalled();
  } finally {
    await f.close();
  }
});
