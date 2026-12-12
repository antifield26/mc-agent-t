import { test, expect } from "vitest";
import { MockAdapter } from "../../packages/engine/embodiment/mock.ts";
import { Store } from "../../packages/engine/memory/store.ts";
import { Registry } from "../../packages/engine/runtime/skills.ts";
import { interpret } from "../../packages/engine/cognition/intent.ts";
import { config } from "../../packages/engine/config.ts";
import { site } from "../../packages/engine/cognition/planner.ts";
test("base selection skips a plot occupied by a player", () => {
  const a = new MockAdapter();
  a.start();
  const zone = config({}).zone;
  const first = site(a, a.snapshot(), zone);
  a.world.entities.push({ kind: "player", name: "Owner", at: { ...first } });
  expect(site(a, a.snapshot(), zone)).not.toEqual(first);
});
test("Chinese goal grammar checks the full input", () => {
  expect(interpret("帮我收集 8 个橡木原木。")).toEqual({
    kind: "obtain",
    item: "oak_log",
    count: 8,
  });
  expect(interpret("帮我制作一把木镐。")).toMatchObject({
    item: "wooden_pickaxe",
  });
  expect(() => interpret("收集999个原木")).toThrow();
});
test("registry serializes controls and enforces parameters, zone and confirmation", async () => {
  const s = new Store(":memory:");
  const a = new MockAdapter();
  a.start();
  const r = new Registry(a, s, config({}).zone),
    signal = new AbortController().signal;
  const action = {
    id: "collectBlock" as const,
    args: { block: "oak_log" as const, at: a.find("oak_log")! },
  };
  await expect(r.run(action, signal, false)).rejects.toThrow("Confirmed");
  await expect(
    r.run(
      { ...action, args: { ...action.args, at: { x: 99, y: 64, z: 0 } } },
      signal,
      true,
    ),
  ).rejects.toThrow("zone");
  const first = r.run(action, signal, true);
  await expect(r.run(action, signal, true)).rejects.toThrow("locked");
  await first;
  expect(a.world.inventory.oak_log).toBe(1);
  await expect(
    r.run({ id: "chat", args: { text: "/kill" } }, signal, true),
  ).rejects.toThrow();
  s.close();
});
