import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  unlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test, vi } from "vitest";
import { config } from "../../packages/engine/config.ts";
import { acquireLease } from "../../packages/engine/memory/lease.ts";
import { Gateway } from "../../packages/engine/llm/provider.ts";
import { MockAdapter } from "../../packages/engine/embodiment/mock.ts";
import { Scheduler } from "../../packages/engine/runtime/scheduler.ts";
import { Store } from "../../packages/engine/memory/store.ts";
import { createApi } from "../../apps/server/api.ts";
import { fixtureEnv } from "../../scripts/fixture-env.ts";
import { FixturePorts } from "../../scripts/fixture-ports.ts";
import { fixturePair, fixtureUpgrade } from "../../scripts/fixture-upgrade.ts";

test("published upgrade commands select their own paired release", () => {
  const scripts: Record<string, string> = JSON.parse(
    readFileSync("package.json", "utf8"),
  ).scripts;
  const select = (name: string) => {
    const [runtime, script, ...args] = scripts["e2e:" + name].split(" ");
    expect([runtime, script]).toEqual(["node", "scripts/orders-test.ts"]);
    return fixtureUpgrade(args);
  };
  expect(select("upgrade-v0220")).toEqual({
    version: "0.22.0",
    kind: "cooperation",
    revision: 12,
  });
  expect(select("upgrade-v0210")).toEqual({
    version: "0.21.0",
    kind: "cooperation",
    revision: 12,
  });
  expect(select("upgrade-v0200")).toEqual({
    version: "0.20.0",
    kind: "cooperation",
    revision: 12,
  });
  expect(select("upgrade")).toEqual({ version: "0.2.0", kind: "orders" });
  expect(select("garden-upgrade")).toEqual({
    version: "0.17.0",
    kind: "garden",
  });
  for (const name of Object.keys(scripts)) {
    if (!name.startsWith("e2e:upgrade-v")) continue;
    const target = select(name.slice(4));
    expect("e2e:upgrade-v" + target?.version.replaceAll(".", "")).toBe(name);
  }
  expect(fixtureUpgrade([])).toBeUndefined();
  expect(fixtureUpgrade(["--wheat", "--farm"])).toBeUndefined();
});

test("unknown and conflicting upgrade selectors cannot run a different scenario", () => {
  for (const flag of ["--upgrade-v", "--upgrade-v9999", "--upgrade-v0200x"])
    expect(() => fixtureUpgrade([flag])).toThrow("Unknown upgrade fixture");
  for (const other of [
    "--upgrade",
    "--upgrade-v0190",
    "--upgrade-v0210",
    "--upgrade-v0220",
    "--garden-upgrade",
    "--camp",
  ])
    expect(() => fixtureUpgrade([other, "--upgrade-v0200"])).toThrow(
      "one upgrade fixture",
    );
});

test("upgrade and rollback use the original tag and the accepted Fabric bytes", () => {
  const cwd = mkdtempSync(join(tmpdir(), "mc-upgrade-pair-"));
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
  try {
    const upgrade = fixtureUpgrade(["--upgrade-v0220"])!;
    const tag = "v" + upgrade.version;
    const name = `mc-agent-orders-${upgrade.version}.jar`;
    const env = { MC_V0220_FABRIC_JAR: "older.jar" };
    const source = join(cwd, env.MC_V0220_FABRIC_JAR);
    const jar = Buffer.from("accepted mod");
    const sha256 = createHash("sha256").update(jar).digest("hex");
    const evidence = join(cwd, `docs/releases/${tag}-evidence.json`);
    git("init", "--quiet");
    git("config", "user.name", "fixture");
    git("config", "user.email", "fixture@example.invalid");
    git("config", "commit.gpgsign", "false");
    git("commit", "--allow-empty", "-qm", "previous");
    const commit = git("rev-parse", "HEAD");
    git("tag", "-a", tag, "-m", "previous");
    mkdirSync(join(cwd, "docs/releases"), { recursive: true });
    writeFileSync(
      evidence,
      JSON.stringify({
        version: upgrade.version,
        candidate: commit,
        artifacts: [{ file: name, sha256 }],
      }),
    );
    git("add", "docs");
    git("commit", "-qm", "acceptance");
    writeFileSync(evidence, "{}");
    writeFileSync(source, jar);
    const pair = fixturePair(upgrade, cwd, env);
    writeFileSync(source, "different mod");
    expect(pair).toEqual({ commit, name, jar });
    expect(() => fixturePair(upgrade, cwd, env)).toThrow("JAR differs");
    writeFileSync(source, jar);
    git("tag", "-f", tag, commit);
    expect(() => fixturePair(upgrade, cwd, env)).toThrow("annotated");
    git("tag", "-fa", tag, "-m", "different commit");
    expect(() => fixturePair(upgrade, cwd, env)).toThrow("tag differs");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("isolated processes inherit tooling without parent credentials or production policies", () => {
  expect(
    fixtureEnv({
      Path: "bin",
      HOME: "fixture",
      MC_TEST_JAR: "test.jar",
      MC_LOGIN_PASSWORD: "private",
      DEEPSEEK_API_KEY: "private",
      ADMIN_TOKEN: "private",
      GH_TOKEN: "private",
      SPAWN_PILOT: "live",
      DB_PATH: "live",
      NODE_OPTIONS: "unexpected",
    }),
  ).toEqual({ Path: "bin", HOME: "fixture", MC_TEST_JAR: "test.jar" });
});

test("a second fixture cannot take a reserved port while the first server restarts", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mc-fixture-ports-"));
  const first = new FixturePorts(dir),
    second = new FixturePorts(dir);
  try {
    const port = await first.reserve();
    await expect(second.reserve(() => port)).rejects.toThrow(
      "No loopback port",
    );
    first.close();
    await expect(second.reserve(() => port)).resolves.toBe(port);
  } finally {
    first.close();
    second.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("database ownership is exclusive until the process releases its handle", () => {
  const dir = mkdtempSync(join(tmpdir(), "mc-agent-lease-"));
  try {
    const path = join(dir, "agent.sqlite");
    const first = acquireLease(path);
    try {
      expect(() => acquireLease(path)).toThrow("lease");
    } finally {
      first.close();
    }
    acquireLease(path).close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("canonical DeepSeek configuration wins and older names remain supported", () => {
  expect(
    config({
      API_KEY: "old",
      MODEL: "old",
      DEEPSEEK_API_KEY: " new ",
      DEEPSEEK_MODEL: " new-model ",
    }),
  ).toMatchObject({ API_KEY: "new", MODEL: "new-model" });
  expect(config({ API_KEY: "old", MODEL: "legacy" }).MODEL).toBe("legacy");
  expect(() => config({ DEEPSEEK_API_KEY: "key" })).toThrow("both");
});

test("invalid world IDs and unusable or shared administration credentials are rejected at startup", () => {
  for (const MC_WORLD of ["", "   ", " example "])
    expect(() => config({ MC_WORLD })).toThrow();
  for (const ADMIN_TOKEN of [
    " ".repeat(32),
    "token with spaces".repeat(2),
    "x".repeat(1025),
  ])
    expect(() => config({ ADMIN_TOKEN })).toThrow();
  const same = "shared-credential-used-for-testing-123";
  expect(() =>
    config({ ORDER_BRIDGE_TOKEN: same, ADMIN_TOKEN: same }),
  ).toThrow();
});

function toolResponse(skill: string) {
  return Response.json({
    model: "returned-model",
    choices: [
      {
        message: {
          tool_calls: [
            {
              function: {
                name: "submit_goal",
                arguments: JSON.stringify({
                  goal: { kind: "single", skill, args: {} },
                }),
              },
            },
          ],
        },
      },
    ],
  });
}
test("health uses actual identity and the probe verifies a real provider response without creating a goal", async () => {
  const db = new Store(":memory:");
  const s = new Scheduler(
    config({
      DEEPSEEK_API_KEY: "private-test-key",
      DEEPSEEK_MODEL: "configured-model",
      MC_USERNAME: "lofii",
    }),
    new MockAdapter(),
    db,
  );
  const token = "operator-private-test-token";
  const headers = { authorization: "Bearer " + token };
  const api = await createApi(s, token);
  const fetcher = vi.fn().mockResolvedValueOnce(toolResponse("getStatus"));
  vi.stubGlobal("fetch", fetcher);
  try {
    for (const url of ["/api/health", "/api/model/check"]) {
      expect(
        (
          await api.inject({
            method: url.endsWith("check") ? "POST" : "GET",
            url,
            headers: { authorization: token },
          })
        ).statusCode,
      ).toBe(401);
    }
    const before = (await api.inject({ url: "/api/health", headers })).json();
    expect(before).toMatchObject({
      mode: "mock",
      username: null,
      configuredUsername: "lofii",
      model: { configured: true, verified: null },
    });
    const checked = await api.inject({
      url: "/api/model/check",
      method: "POST",
      headers,
    });
    expect(checked.statusCode).toBe(200);
    expect(checked.json()).toMatchObject({
      model: "returned-model",
      verifiedAt: expect.any(Number),
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
    const after = await api.inject({ url: "/api/health", headers });
    expect(after.json().model.verified).toEqual(checked.json());
    expect(after.body).not.toContain("private-test-key");
    expect(s.goals.size).toBe(0);
  } finally {
    vi.unstubAllGlobals();
    await api.close();
    await s.close();
    db.close();
  }
});

test("concurrent probes share one request and an unexpected tool cannot verify the connection", async () => {
  const gateway = new Gateway("test-key", "model", () => {});
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce(toolResponse("getInventory"))
    .mockResolvedValueOnce(toolResponse("getStatus"));
  vi.stubGlobal("fetch", fetcher);
  try {
    const signal = AbortSignal.timeout(1000);
    const result = await Promise.allSettled([
      gateway.check(signal),
      gateway.check(signal),
    ]);
    expect(result.map((r) => r.status)).toEqual(["rejected", "rejected"]);
    expect(gateway.status().verified).toBeNull();
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect((await gateway.check(signal)).model).toBe("returned-model");
  } finally {
    vi.unstubAllGlobals();
  }
});

test("an offline player cannot approve a goal through a signed chat event", async () => {
  const db = new Store(":memory:"),
    adapter = new MockAdapter();
  const s = new Scheduler(
    config({
      MC_AUTH: "offline",
      MC_PLAYERS: "TestOwner",
      MC_PLAYER_UUIDS: "fixture",
    }),
    adapter,
    db,
  );
  try {
    s.start();
    adapter.events.emit("chat", {
      player: "TestOwner",
      uuid: "fixture",
      verified: true,
      text: "背包",
    });
    expect(s.goals.size).toBe(0);
    expect(s.stopped).toBe(false);
  } finally {
    await s.close();
    db.close();
  }
});

// Real archive attempts spawn Git, Node, tar and Python. Bound each
// subprocess as well as the test, including on slower Windows/ARM hosts.
test("release sources and builder come from the archived commit", () => {
  const cwd = mkdtempSync(join(tmpdir(), "mc-release-test-"));
  const run = (command: string, args: string[]) =>
    execFileSync(command, args, {
      cwd,
      encoding: "utf8",
      stdio: "pipe",
      timeout: 20000,
    });
  try {
    mkdirSync(join(cwd, "scripts"));
    writeFileSync(
      join(cwd, "package.json"),
      JSON.stringify({ name: "mc-agent-t", version: "0.5.0" }),
    );
    const source = join(cwd, "Main.java");
    const builder = join(cwd, "scripts/fabric.py");
    writeFileSync(source, "committed");
    writeFileSync(
      builder,
      [
        "from pathlib import Path",
        "Path('artifacts').mkdir()",
        "Path('artifacts/mc-agent-orders-0.5.0.jar').write_bytes(b''.join(p.read_bytes() for p in sorted(Path('.').rglob('*.java'))))",
      ].join("\n"),
    );
    run("git", ["init", "--quiet"]);
    run("git", ["add", "package.json", "scripts/fabric.py", "Main.java"]);
    run("git", [
      "-c",
      "user.name=fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-qm",
      "fixture",
    ]);
    writeFileSync(
      join(cwd, "package.json"),
      JSON.stringify({ name: "mc-agent-t", version: "0.6.0" }),
    );
    writeFileSync(source, "dirty");
    writeFileSync(join(cwd, "Extra.java"), "untracked");
    writeFileSync(
      builder,
      "raise Exception('working copy builder was invoked')",
    );
    run(process.execPath, [resolve("scripts/release.ts"), "HEAD"]);
    expect(
      readFileSync(join(cwd, "artifacts/mc-agent-orders-0.5.0.jar"), "utf8"),
    ).toBe("committed");
    const manifest = JSON.parse(
      readFileSync(join(cwd, "artifacts/mc-agent-t-0.5.0.json"), "utf8"),
    );
    expect(manifest.commit).toBe(run("git", ["rev-parse", "HEAD"]).trim());
    run("git", ["tag", "v0.5.0"]);
    run(process.execPath, [resolve("scripts/release.ts"), "v0.5.0"]);
    mkdirSync(join(cwd, "docs/releases"), { recursive: true });
    writeFileSync(
      join(cwd, "docs/releases/v0.5.0-evidence.json"),
      JSON.stringify({
        ...manifest,
        candidate: manifest.commit,
        platform: { minecraft: manifest.minecraft },
      }),
    );
    run("git", ["add", "Main.java", "docs/releases"]);
    run("git", [
      "-c",
      "user.name=fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-qm",
      "different source with the same version",
    ]);
    const verify = () =>
      run("python", [resolve("scripts/verify-release.py"), "0.5.0"]);
    expect(verify()).toContain(manifest.artifacts[0].sha256);
    const manifestPath = join(cwd, "artifacts/mc-agent-t-0.5.0.json");
    writeFileSync(
      manifestPath,
      JSON.stringify({ ...manifest, minecraft: "different" }),
    );
    expect(verify).toThrow("platform differs");
    writeFileSync(manifestPath, JSON.stringify(manifest));
    const checksum = join(cwd, "artifacts/mc-agent-orders-0.5.0.jar.sha256");
    unlinkSync(checksum);
    expect(verify).toThrow("missing or non-regular");
    writeFileSync(checksum, "wrong");
    expect(verify).toThrow("checksum file differs");
    expect(() =>
      run(process.execPath, [resolve("scripts/release.ts"), "v0.5.0"]),
    ).toThrow("Tagged release differs");
    expect(readFileSync(checksum, "utf8")).toBe("wrong");
    expect(() =>
      run(process.execPath, [resolve("scripts/release.ts"), "HEAD"]),
    ).toThrow("Release version already tagged at");
    expect(
      JSON.parse(
        readFileSync(join(cwd, "artifacts/mc-agent-t-0.5.0.json"), "utf8"),
      ),
    ).toEqual(manifest);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}, 60000);
