import { test, expect, vi } from "vitest";
import { config } from "../../packages/engine/config.ts";
import { Store } from "../../packages/engine/memory/store.ts";
import { MockAdapter } from "../../packages/engine/embodiment/mock.ts";
import { Scheduler } from "../../packages/engine/runtime/scheduler.ts";
import { Gateway } from "../../packages/engine/llm/provider.ts";
import { createApi } from "../../apps/server/api.ts";
import { setTimeout as delay } from "node:timers/promises";
test("authenticated REST and WebSocket, direct dispatch and safety latch", async () => {
  const a = new MockAdapter(),
    db = new Store(":memory:"),
    s = new Scheduler(config({}), a, db);
  s.start();
  const token = "test-only-long-local-api-token",
    h = { authorization: "Bearer " + token };
  const api = await createApi(s, token);
  await api.ready();
  try {
    expect((await api.inject({ url: "/api/state" })).statusCode).toBe(401);
    const socket = await api.injectWS("/events");
    const connected = new Promise<string>((r) =>
      socket.once("message", (d) => r(String(d))),
    );
    socket.send(JSON.stringify(token));
    expect(JSON.parse(await connected).kind).toBe("connected");
    socket.close();
    const submitted = await api.inject({
      method: "POST",
      url: "/api/goals",
      headers: h,
      payload: { text: "收集8个橡木原木" },
    });
    expect(submitted.statusCode).toBe(201);
    const goal = submitted.json();
    expect(goal.confirmed).toBe(true);
    await vi.waitFor(() =>
      expect(s.goals.get(goal.id)?.state).toBe("succeeded"),
    );
    const state = (await api.inject({ url: "/api/state", headers: h })).json();
    expect(state.world.inventory.oak_log).toBe(8);
    expect(
      state.skills.find((v: { id: string }) => v.id === "collectBlock").success,
    ).toBe(8);
    await api.inject({ method: "POST", url: "/api/stop", headers: h });
    expect(s.stopped).toBe(true);
    expect(
      (
        await api.inject({
          method: "POST",
          url: "/api/goals",
          headers: h,
          payload: { text: "status" },
        })
      ).statusCode,
    ).toBe(409);
  } finally {
    await api.close();
    await s.close();
    db.close();
  }
});
test("provider retries HTTP 503 and rejects invalid tool arguments before execution", async () => {
  const logs: string[] = [];
  const gw = new Gateway("test-only", "test-model", (k) => logs.push(k));
  const a = new MockAdapter();
  a.start();
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce(new Response("", { status: 503 }))
    .mockResolvedValueOnce(
      Response.json({
        choices: [
          {
            message: {
              tool_calls: [
                {
                  function: {
                    name: "submit_goal",
                    arguments: JSON.stringify({
                      goal: {
                        kind: "single",
                        skill: "chat",
                        args: { text: "/op fake" },
                      },
                    }),
                  },
                },
              ],
            },
          },
        ],
        usage: { prompt_tokens: 12, completion_tokens: 8 },
      }),
    );
  vi.stubGlobal("fetch", fetcher);
  try {
    await expect(
      gw.plan("unrecognized request", a.snapshot(), AbortSignal.timeout(5000)),
    ).rejects.toThrow();
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(logs).toEqual(["llm.error", "llm.usage", "llm.error"]);
  } finally {
    vi.unstubAllGlobals();
  }
});
test("validated DSL revisions can be reused and rolled back", async () => {
  const a = new MockAdapter(),
    db = new Store(":memory:"),
    s = new Scheduler(config({}), a, db);
  s.start();
  try {
    const g = await s.submit("背包");
    await vi.waitFor(() => expect(g.state).toBe("succeeded"));
    expect(await s.library.learn("inspect", g.id, config({}).zone)).toBe(1);
    expect(await s.library.learn("inspect", g.id, config({}).zone)).toBe(2);
    s.library.select("inspect", 1);
    expect(() => s.library.load("inspect", 2)).toThrow("Inactive");
    const run = await s.submit("例行检查", {
      confirmed: true,
      intent: { kind: "routine", name: "inspect", version: 1 },
    });
    await vi.waitFor(() => expect(run.state).toBe("succeeded"));
    expect(run.steps).toBe(1);
  } finally {
    await s.close();
    db.close();
  }
});
test("restart preserves queued goals and pauses in-flight tasks", async () => {
  const a = new MockAdapter(),
    db = new Store(":memory:"),
    s = new Scheduler(config({}), a, db);
  const g = await s.submit("制作木镐", { confirmed: true }),
    p = await s.submit("收集8个橡木原木");
  await delay(0);
  g.state = "running";
  db.save(g);
  const resumed = new Scheduler(config({}), new MockAdapter(), db);
  expect(resumed.goals.get(g.id)?.state).toBe("paused");
  expect(resumed.goals.get(p.id)?.state).toBe("queued");
  await resumed.close();
  await s.close();
  db.close();
});
