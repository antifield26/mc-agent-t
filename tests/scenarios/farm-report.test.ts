import { expect, test } from "vitest";
import {
  farmRecord,
  farmView,
  rememberFarm,
  type FarmRecord,
  type FarmReport,
} from "../../packages/engine/cognition/farm-report.ts";
import { farmExit } from "../../packages/engine/cognition/farm-time.ts";

const policy = {
  hours: [9, 13, 17, 21],
  minute: 15,
  duration: 20,
  requireSync: false,
};
const start = Date.parse("2028-03-01T09:15:00+08:00");
const hour = 3_600_000;
const shift = (
  hoursAgo: number,
  change: Partial<FarmReport> = {},
): FarmReport => {
  const at = start - hoursAgo * hour;
  return {
    start: at,
    count: 1,
    until: at + 1_200_000,
    finished: at + 15_000,
    steps: 0,
    cleared: 0,
    planted: 0,
    harvested: 0,
    bread: 0,
    meals: 0,
    reason: "已收工",
    ...change,
  };
};
const view = (state: FarmRecord) =>
  farmView(state, {
    now: start + 16_000,
    policy,
    server: {
      policy,
      time: start + 16_000,
      occupied: false,
      busy: false,
      account: false,
      blocked: false,
    },
    active: !!state.last && !state.last.finished,
    invalid: false,
    mismatch: false,
    clockReady: true,
    configured: true,
  });

test("older receipts and retreat summaries survive a round trip unchanged", () => {
  const state = {
    paused: true,
    last: shift(0, {
      steps: 4,
      retreat: { since: start, moved: 3, status: "stopped" },
    }),
  };
  const restored = farmRecord.parse(state);
  expect(restored).toEqual(state);
  expect(view(restored).recent).toEqual([]);
  expect(view(restored).summary).toContain("短撤已核实 3 格");
});

test.each([
  [undefined, 2, true],
  [undefined, 1, false],
  [1, 1, true],
  [1, 2, false],
  [4, 4, true],
] as const)(
  "a missed opening uses the expected Fabric stamp %#",
  (serverCount, count, missing) => {
    const last = shift(12, { count: 2, serverCount });
    const now = start + hour;
    const result = farmView(farmRecord.parse({ paused: false, last }), {
      now,
      policy,
      server: {
        policy,
        time: now,
        last: { start: last.start, count },
        occupied: false,
        busy: false,
        account: false,
        blocked: false,
      },
      active: false,
      invalid: false,
      mismatch: false,
      clockReady: true,
      configured: true,
    });
    expect(result.unrecorded).toBe(missing ? start : undefined);
    expect(result.last?.count).toBe(2);
  },
);

test.each([0, 5, 1.2, true, null, "2"])(
  "invalid server count: %s",
  (serverCount) => {
    const last = { ...shift(0), serverCount };
    expect(farmRecord.safeParse({ paused: false, last }).success).toBe(false);
  },
);

test("only closed attempts enter the last three slots, once and by value", () => {
  const state: FarmRecord = { paused: false };
  rememberFarm(state);
  expect(state.recent).toBeUndefined();
  const first = shift(24, { finished: undefined });
  state.last = first;
  rememberFarm(state);
  expect(state.recent).toBeUndefined();
  first.finished = first.start + 5_000;
  for (const h of [20, 16, 12, 0]) {
    rememberFarm(state);
    rememberFarm(state);
    state.last = shift(h);
    expect(farmRecord.parse(state)).toEqual(state);
  }
  expect(state.recent).toEqual([shift(12), shift(16), shift(20)]);
});

test("a recovered result is kept across the next login and cannot be changed by readers", () => {
  const old = shift(12, {
    harvested: 1,
    recovered: 1,
    watch: { since: start - 12 * hour, status: "clear" },
  });
  const state: FarmRecord = { paused: false, last: old };
  rememberFarm(state);
  state.last = shift(0, { finished: undefined, reason: "核实库存" });
  old.harvested++;
  old.watch!.status = "stopped";
  const live = view(farmRecord.parse(state));
  expect(live.summary).toContain("核实库存");
  expect(live.summary).toContain("收麦 1 株");
  expect(live.summary).toContain("已核实原回执");
  expect(live.summary).toContain("观察幻翼后通过连续安全复查");
  live.recent[0].watch!.status = "stopped";
  live.recent.length = 0;
  expect(state.recent?.[0].watch?.status).toBe("clear");
  expect(view(state).recent).toHaveLength(1);
});

test.each([
  [shift(0)],
  [shift(12, { finished: undefined })],
  [shift(12), shift(12)],
  [shift(16), shift(12)],
  [shift(12), shift(16), shift(20), shift(24)],
])("invalid history cannot suppress or repeat an attempt %#", (...recent) => {
  expect(
    farmRecord.safeParse({ paused: false, last: shift(0), recent }).success,
  ).toBe(false);
});

test("a history without an attempt marker cannot authorize a new window", () => {
  expect(
    farmRecord.safeParse({ paused: false, recent: [shift(12)] }).success,
  ).toBe(false);
});

const watch = { since: start, status: "stopped" } as const;
test.each([
  { watch: { ...watch, since: start - 1 } },
  { watch: { ...watch, since: start + 1_200_000 } },
  { watch: { ...watch, status: "watching" } },
  { watch: { ...watch, status: "checking" } },
  { watch: { ...watch, targets: 1 } },
  { watch: { ...watch, targets: 3 } },
  { watch: { ...watch, targets: "2" } },
  { watch: { ...watch, second: 7 } },
  { watch: { ...watch, entity: 7 } },
  { watch: { ...watch, at: { x: 0, y: 64, z: 2 } } },
  { watch, retreat: { since: start, moved: 0, status: "stopped" } },
  { exit: "unknown" },
  { exit: "watchLost", finished: undefined },
])(
  "reports cannot persist a conflicting, unfinished or private outcome %#",
  (invalid) => {
    expect(
      farmRecord.safeParse({ paused: false, last: { ...shift(0), ...invalid } })
        .success,
    ).toBe(false);
  },
);

test.each(["watching", "checking"] as const)(
  "an interrupted %s report is readable for recovery",
  (status) => {
    const last = shift(0, {
      finished: undefined,
      watch: { since: start, status },
    });
    expect(farmRecord.parse({ paused: false, last }).last).toEqual(last);
  },
);

test.each(farmExit.options)(
  "only explicit safety exits count toward a streak: %s",
  (exit) => {
    const state = farmRecord.parse({
      paused: false,
      last: shift(0, { exit }),
      recent: [shift(12, { exit: "unsafe" }), shift(16, { exit: "hostile" })],
    });
    const summary = view(state).summary;
    expect(summary.includes("连续 3 个时段")).toBe(exit !== "arrival");
  },
);

test("no consecutive window claim across a skip or unclassified legacy text", () => {
  const last = shift(0, { exit: "environment" });
  for (const old of [
    shift(12, { reason: "受伤或现场不安全，已收工" }),
    shift(12, { exit: "arrival" }),
    shift(16, { exit: "unsafe" }),
    shift(13, { exit: "unsafe" }),
  ]) {
    expect(view({ paused: false, last, recent: [old] }).summary).not.toContain(
      "个时段因安全检查",
    );
  }
});

test("observed outcomes and earlier verified food production stay distinct from stock", () => {
  const state: FarmRecord = {
    paused: false,
    last: shift(0, {
      watch,
      exit: "watchTimeout",
      reason: "观察幻翼超时",
      meals: 1,
    }),
    recent: [
      shift(12, { exit: "approaching" }),
      shift(16, { bread: 1, harvested: 2 }),
      shift(20, { bread: 3, harvested: 5 }),
    ],
  };
  const { summary } = view(state);
  expect(summary).toContain("原地观察幻翼后未恢复农务");
  expect(summary).toContain("连续 2 个时段");
  expect(summary).toContain("进食 1 次");
  expect(summary).toContain("02-29 17:15 开窗后收麦 2 株，做了 1 个面包");
  expect(summary).not.toMatch(/背包|库存|收麦 5 株/);
});

test("the private summary is bounded even with long persisted messages", () => {
  const state: FarmRecord = {
    paused: false,
    last: shift(0, {
      reason: "观".repeat(31) + "🌾".repeat(64),
      meals: 1,
      recovered: 1,
      watch,
    }),
    skipped: { start: start + 4 * hour, reason: "暂".repeat(80) },
    recent: [shift(12, { harvested: 1, bread: 1 })],
  };
  const { summary } = view(farmRecord.parse(state));
  expect(summary.length).toBeLessThanOrEqual(256);
  expect(summary).not.toMatch(/[\uD800-\uDFFF]/u);
  expect(summary).toContain("已核实原回执");
});

test("only the count and the confirmed outcome survive a two-target observation", () => {
  const state = farmRecord.parse({
    paused: false,
    last: shift(0, {
      watch: { ...watch, targets: 2 },
      exit: "watchOccluded",
      reason: "服务端确认幻翼视线被遮挡，已收工",
    }),
  });
  const result = view(state);
  expect(result.summary).toContain("两只幻翼");
  expect(result.summary).toContain("遮挡");
  expect(result.last?.watch).toEqual({ ...watch, targets: 2 });
  expect(JSON.stringify(result)).not.toMatch(/"entity"|"second"/);
});
