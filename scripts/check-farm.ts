// Feed the same attempts into the real Java and TypeScript clocks, including
// a previous attempt from before a schedule change. No game or clock changes.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  farmAttempt,
  farmWindow,
  type FarmPolicy,
  type FarmStamp,
} from "../packages/engine/cognition/farm-time.ts";

const p: FarmPolicy = {
  hours: [9, 13, 17, 21],
  minute: 15,
  duration: 20,
  requireSync: true,
};
const day = 86_400_000;
const midnight = Date.parse("2028-02-29T00:00:00+08:00");
const input: string[] = [],
  expected: string[] = [];
function compare(rule: FarmPolicy, now: number, last?: FarmStamp) {
  const hit = farmAttempt(rule, now, last);
  input.push(
    [
      rule.hours,
      rule.minute,
      rule.duration,
      now,
      last?.start ?? 0,
      last?.count ?? 0,
    ].join(" "),
  );
  expected.push(
    hit ? [hit.start, hit.count, farmWindow(rule, now).end].join(" ") : "-",
  );
}
let active = 0,
  eligible = 0;
for (let second = 0; second < 86400; second++) {
  const now = midnight + second * 1000;
  if (farmWindow(p, now).start !== undefined) active++;
  if (farmAttempt(p, now)) eligible++;
  compare(p, now);
}
assert.equal(active, 80 * 60);
assert.equal(eligible, 4 * 5);
for (const rule of [
  p,
  { ...p, hours: [0], minute: 0, duration: 1 },
  { ...p, hours: [0, 1, 22, 23], minute: 40 },
]) {
  for (const origin of [
    midnight,
    midnight + day,
    Date.parse("2026-12-31T00:00:00+08:00"),
    Date.parse("2027-01-01T00:00:00+08:00"),
  ]) {
    for (const hour of rule.hours) {
      const start = origin + (hour * 60 + rule.minute) * 60000;
      for (const ms of [
        -1,
        0,
        1,
        4999,
        5000,
        60000 * rule.duration - 1,
        60000 * rule.duration,
      ]) {
        const now = start + ms;
        compare(rule, now);
        for (const lag of [
          -day,
          -3600000,
          -1800000,
          0,
          1800000,
          3600000,
          day,
        ]) {
          for (let count = 1; count <= 4; count++)
            compare(rule, now, { start: start - lag, count });
        }
      }
    }
  }
}
const result = spawnSync(
  "java",
  ["-cp", process.argv[2], "mcagent.FarmWindowTest", "--compare"],
  {
    input: input.join("\n") + "\n",
    encoding: "utf8",
    maxBuffer: 8 * 1024 * 1024,
    windowsHide: true,
  },
);
if (result.error) throw result.error;
assert.equal(result.status, 0, result.stderr.slice(-500));
const lines = result.stdout.trim().split(/\r?\n/);
assert.equal(lines.length, input.length);
lines.forEach((answer, i) => assert.equal(answer, expected[i], input[i]));
console.log(
  "Matched " +
    lines.length +
    " Java/TypeScript farm clock cases, 4800 scheduled seconds, 20 opening seconds per day",
);
