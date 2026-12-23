import { createHash } from "node:crypto";
import Fastify from "fastify";
import websocket from "@fastify/websocket";
import serveStatic from "@fastify/static";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";
import { limits, resources } from "../../packages/engine/limits.ts";
import { authorized } from "./auth.ts";
import {
  name,
  schemas,
  type Goal,
  type SkillId,
} from "../../packages/engine/contracts.ts";
import type { Scheduler } from "../../packages/engine/runtime/scheduler.ts";
import {
  orderMessage,
  queryOrder,
} from "../../packages/engine/runtime/orders.ts";
import { interpret } from "../../packages/engine/cognition/intent.ts";
import { restockSettings } from "../../packages/engine/runtime/restock.ts";
import { aidOffers } from "../../packages/engine/cognition/dialogue.ts";
import { placeScene } from "../../packages/engine/cognition/places.ts";
import {
  ShelterCommandError,
  shelterMessage,
} from "../../packages/engine/runtime/shelter-job.ts";
const idParam = z.object({ id: z.uuid() });
const { version } = z
  .object({ version: z.string() })
  .parse(JSON.parse(readFileSync(resolve("package.json"), "utf8")));
import { campView } from "../../packages/engine/runtime/camp.ts";
import { supplyView } from "../../packages/engine/runtime/supplies.ts";
import { gardenRequest } from "../../packages/engine/cognition/garden.ts";
import { handoffRequest } from "../../packages/engine/runtime/handoff.ts";
export function overview(s: Scheduler) {
  const w = s.adapter.snapshot(),
    db = s.store;
  const counts = db.db
    .prepare(
      "SELECT skill,kind,n FROM activity WHERE kind IN ('skill.ok','skill.fail')",
    )
    .all();
  const usage = db.db
    .prepare(
      "SELECT coalesce(sum(input),0) AS input,coalesce(sum(output),0) AS output FROM activity WHERE kind='llm.usage'",
    )
    .get();
  const tasks = [...s.goals.values()].sort((a, b) => b.created - a.created);
  return {
    work: s.workView(),
    pilot: db.ledger.view(),
    routes: s.skills.exploration?.view() ?? [],
    spatial: s.skills.spatial?.summary(w.online) ?? null,
    survival: s.survival.view(w),
    supplies: supplyView(s, w),
    camp: campView(s, w),
    decision: db.get(
      "work.lastDecision",
      null as null | {
        local: string;
        selected: string;
        source: string;
        reason: string;
        candidates: { key: string; duty: string }[];
      },
    ),
    mode: s.adapter.mode,
    world: w,
    session: s.session.view(),
    invitations: s.assistance.view(),
    goals: tasks.slice(0, 100),
    active: tasks.find((g) => g.state === "running") ?? null,
    stopped: s.stopped,
    uptime: Date.now() - s.started,
    skills: s.skills.list().map((skill) => {
      const rows = counts.filter((v) => v.skill === skill.id);
      return {
        ...skill,
        success: Number(rows.find((v) => v.kind === "skill.ok")?.n ?? 0),
        failed: Number(rows.find((v) => v.kind === "skill.fail")?.n ?? 0),
      };
    }),
    memories: db.memories(s.cfg.world),
    events: db.history(undefined, 80),
    model: {
      ...s.llm.status(),
      provider: s.cfg.API_KEY ? "DeepSeek" : "Mock",
      name: s.cfg.MODEL,
      usage,
    },
    settings: {
      zone: s.cfg.zone ?? null,
      autonomy: s.cfg.AUTONOMY,
      maxSteps: s.cfg.MAX_STEPS,
      goalTimeout: s.cfg.GOAL_TIMEOUT_MS,
      gameVersion: s.cfg.MC_VERSION,
      auth: s.cfg.MC_AUTH,
    },
    library: s.library.list(),
    activeVersions: s.library.active(),
    restock: s.restock.view(),
    patrol: s.patrol.view(),
  };
}
// Expose counters without leaking chest coordinates, action evidence or sessions.
// This view is observational and must never wake the worker to obtain stock.
export function limitView(s: Scheduler) {
  const pilot = s.store.ledger.balances(),
    patrol = s.patrol.view(),
    camp = campView(s),
    garden = s.garden.view(),
    { rule, note, batch } = s.restock.view(),
    rations = s.survival.view().rations,
    policy = s.cfg.limits;
  return {
    day: pilot.day,
    pilot: {
      enabled: !!pilot.scope,
      version: pilot.scope || null,
      resources: pilot.scope
        ? Object.fromEntries(
            resources.options.map((name) => {
              const row = pilot.resources[name],
                configured = policy.resources[name]?.total ?? limits[name][1];
              return [
                name,
                { ...row, configured, extra: row.totalLimit - configured },
              ];
            }),
          )
        : {},
      pending: s.store.ledger.pendingCount(),
    },
    review: {
      enabled: camp.enabled,
      limits: policy.review,
      job: camp.review ?? null,
    },
    garden: {
      enabled: garden.enabled,
      limits: garden.limits,
      connected: garden.connected,
      mismatch: garden.mismatch,
      blocked: garden.blocked,
      pending: !!garden.pending,
      day: garden.day ?? null,
      today: garden.today ?? null,
      used: garden.used ?? null,
    },
    rations: {
      enabled: rations.enabled,
      policy: rations.policy ?? null,
      pending: !!rations.pending,
      lastObserved: rations.balance ?? null,
    },
    restock: rule
      ? {
          id: rule.id,
          status: rule.status,
          baseLimit: rule.baseLimit,
          limit: rule.limit,
          serverLimit: rule.serverLimit,
          used: rule.used,
          remaining: rule.remaining,
          pending: !!batch?.checking,
          note,
        }
      : null,
    patrol: {
      id: patrol.policy?.id ?? null,
      mode: patrol.mode,
      limits: patrol.limits ?? null,
      used: patrol.used,
      harvest: patrol.harvest,
    },
    model: { utc: true, limits: patrol.modelLimits, usage: patrol.budget },
    task: { maxSteps: s.cfg.MAX_STEPS, timeoutMs: s.cfg.GOAL_TIMEOUT_MS },
  };
}

export async function createApi(s: Scheduler, token: string) {
  if (s.cfg.ORDER_BRIDGE_TOKEN === token)
    throw Error("Admin and Fabric bridge tokens must be different");
  const api = Fastify({ bodyLimit: 8192, logger: false });
  await api.register(websocket, { options: { maxPayload: 2048 } });
  api.setErrorHandler((e, req, reply) => {
    if (
      req.routeOptions.url === "/bridge/command" &&
      e instanceof ShelterCommandError
    ) {
      return reply.code(200).send({ message: e.message });
    }
    const code =
      e instanceof z.ZodError
        ? 400
        : ((e as { statusCode?: number }).statusCode ?? 409);
    reply.code(code).send({
      error:
        e instanceof z.ZodError
          ? "Invalid request parameters"
          : e instanceof Error
            ? e.message
            : "Request failed",
    });
  });
  api.addHook("onRequest", async (req, reply) => {
    if (req.routeOptions.url?.startsWith("/bridge/")) {
      const key = s.cfg.ORDER_BRIDGE_TOKEN;
      if (
        !key ||
        !["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.ip) ||
        !authorized(
          /^Bearer (\S+)$/.exec(req.headers.authorization ?? "")?.[1],
          key,
        )
      )
        await reply.code(403).send({ error: "Forbidden" });
      return;
    }
    if (!req.routeOptions.url?.startsWith("/api/")) return;
    if (
      !authorized(
        /^Bearer ([^\s]+)$/i.exec(req.headers.authorization ?? "")?.[1],
        token,
      )
    ) {
      await reply.code(401).send({ error: "Admin token required" });
    }
  });
  const submitting = new Map<
    string,
    { signature: string; result: Promise<Goal> }
  >();
  async function once(
    source: string,
    id: string | undefined,
    payload: unknown,
    make: (request?: Goal["request"]) => Promise<Goal> | Goal,
  ) {
    if (!id) return make();
    const key = source + "/" + id;
    const signature = createHash("sha256")
      .update(JSON.stringify(payload))
      .digest("hex");
    const prior = [...s.goals.values()].find((g) => g.request?.key === key);
    const active = submitting.get(key);
    if (prior || active) {
      if (signature !== (prior?.request?.signature ?? active?.signature))
        throw Error("请求标识已用于另一条命令");
      return prior ?? active!.result;
    }
    const result = Promise.resolve().then(() => make({ key, signature }));
    submitting.set(key, { signature, result });
    try {
      return await result;
    } finally {
      submitting.delete(key);
    }
  }
  api.get("/api/limits", () => limitView(s));
  api.get("/api/pilot", async () => s.store.ledger.view());
  api.post("/api/pilot/allowance", async (req) => {
    const { resource, amount, requestId } = z
      .strictObject({
        resource: resources,
        amount: z.int().positive().max(10000),
        requestId: z.uuid(),
      })
      .parse(req.body);
    s.store.ledger.atomic(() => {
      if (s.store.ledger.topUp(resource, amount, requestId))
        s.store.log("pilot.allowance", { resource, amount, requestId });
    });
    return s.store.ledger.view();
  });
  api.post("/bridge/garden", async (req) =>
    s.garden.review(gardenRequest.parse(req.body)),
  );
  api.post("/bridge/handoff", async (req) =>
    s.requestHandoff(handoffRequest.parse(req.body)),
  );
  api.post("/bridge/command", async (req) => {
    const {
      owner,
      player,
      text,
      admin,
      session,
      issuedAt,
      requestId,
      dialogue,
      scene,
      aidOffers: offers,
    } = z
      .strictObject({
        owner: z.uuid(),
        player: z.string().regex(/^\w{1,16}$/),
        text: z.string().trim().min(1).max(256),
        requestId: z.uuid().optional(),
        admin: z.boolean().optional(),
        dialogue: z.boolean().optional(),
        session: z.uuid().optional(),
        issuedAt: z.int().positive().optional(),
        scene: placeScene.optional(),
        aidOffers: aidOffers.optional(),
      })
      .refine(
        (v) => !v.dialogue || (!!v.session && !!v.requestId),
        "对话消息须包含认证会话与消息编号",
      )
      .parse(req.body);
    const missing = { message: "找不到可查看的委托" };
    const denied = { message: "无法使用委托服务" };
    if (scene && scene.world !== s.cfg.world) return denied;
    const query = /^查单\s*#?(\d{1,12})$/.exec(text);
    if (query) {
      const number = Number(query[1]);
      const summary = await s.dialogue.lookup(owner, number, true);
      if (summary) return { message: summary };
      const goal = [...s.goals.values()].find(
        (g) =>
          g.order?.owner === owner &&
          g.order.number === number &&
          g.order.chest.world === s.cfg.world &&
          (g.world ?? s.cfg.world) === s.cfg.world,
      );
      if (goal) return { message: await queryOrder(s, goal) };
      const shelter = s.shelterOrder(number, owner);
      return shelter ? { message: shelterMessage(shelter) } : missing;
    }
    if (session) {
      const report = /^路况\s+(.{1,48})\s+(通畅|受阻|不确定)$/u.exec(text);
      if (report)
        return {
          message: s.patrol.report(owner, session, report[1], report[2]),
        };
      const message = s.assistance.reply(owner, session, text);
      if (message) return { message };
    }
    if (
      dialogue &&
      session &&
      requestId &&
      !["暂停值守", "恢复值守", "撤回值守", "值守状态"].includes(text) &&
      !/^补充\s*#?\d+\s/u.test(text)
    )
      return s.dialogue.receive({
        owner,
        player,
        text,
        admin: admin === true,
        session,
        requestId,
        issuedAt,
        scene,
        aidOffers: offers,
      });
    if (admin !== true) return denied;
    const patrolCommands = {
      暂停值守: "pause",
      恢复值守: "resume",
      撤回值守: "revoke",
    } as const;
    if (Object.hasOwn(patrolCommands, text)) {
      const view = s.controlPatrol(
        patrolCommands[text as keyof typeof patrolCommands],
      );
      return { message: "值守 · " + view.mode };
    }
    if (text === "值守状态") {
      const view = s.patrol.view();
      return {
        message: view.policy ? view.mode + " · " + view.note : "未配置值守职责",
      };
    }
    if (text.startsWith("查单")) return { message: "请输入「查单 #12」。" };
    if (text.startsWith("补充")) {
      if (admin !== true) return denied;
      const match = /^补充\s*#?(\d{1,12})\s+(.+)$/u.exec(text);
      if (!match) return { message: "请输入「补充 #12 原委托要补充的要求」。" };
      const number = Number(match[1]);
      if (!s.shelterOrder(number, owner)) return missing;
      return {
        message: shelterMessage(
          s.clarifyShelter(number, match[2], owner, issuedAt),
        ),
      };
    }
    const help = {
      message:
        "每单可采集 1 至 64 个同类物品。请输入「采集 1 根橡木原木」或「采集 1 块圆石」。例如，查询第一单请输入「查单 1」。" +
        (s.cfg.shelter
          ? "建造庇护所可直接描述要求。"
          : "当前未配置庇护所施工范围。"),
    };
    // Keep malformed collection orders out of the free-form building queue.
    const collection =
      /^(?:请\s*(?:帮我\s*)?|帮我\s*|please\s*)?(?:采集|收集|获取|collect\b|obtain\b)/iu.test(
        text,
      );
    let parsed: ReturnType<typeof interpret>;
    try {
      parsed = interpret(text);
    } catch (error) {
      if (!(error instanceof z.ZodError)) throw error;
      // A phrase such as “制作一个能过夜的小屋” can look like an unknown crafting item.
      if (!error.issues.every((issue) => issue.path[0] === "item")) return help;
    }
    let g: Goal;
    if (
      parsed?.kind === "obtain" &&
      ["oak_log", "cobblestone"].includes(parsed.item)
    ) {
      g = await once(owner, requestId, text, (request) =>
        s.submit(text, {
          intent: parsed,
          owner,
          actor: player,
          request,
        }),
      );
    } else {
      if (collection || (parsed && parsed.kind !== "base") || !s.cfg.shelter)
        return help;
      if (admin !== true) return denied;
      g = await once(owner, requestId, text, (request) =>
        s.submitShelter(text, owner, player, request),
      );
    }
    s.store.log(
      g.shelter ? "shelter.notification" : "order.notification",
      { status: "pending", event: "accepted" },
      g.id,
    );
    return {
      message: g.shelter ? shelterMessage(g) : orderMessage(g),
      ack: g.id,
    };
  });
  api.post("/bridge/ack", (req) => {
    const { id, owner, status } = z
      .strictObject({
        id: z.uuid(),
        owner: z.uuid(),
        status: z.enum(["sent", "offline"]),
      })
      .parse(req.body);
    const g = s.goals.get(id);
    if (
      (g?.world ?? g?.order?.chest.world) === s.cfg.world &&
      ((g?.order?.owner === owner && g.order.chest.world === s.cfg.world) ||
        g?.shelter?.owner === owner)
    )
      s.store.log(
        g.shelter ? "shelter.notification" : "order.notification",
        { status, event: "accepted" },
        id,
      );
    return { ok: true };
  });
  api.get("/api/state", () => overview(s));
  api.get("/api/camp", () => campView(s));
  api.get("/api/garden", () => s.garden.view());
  api.get("/api/farm", () => s.farm.view());
  api.post("/api/farm/:op", (req) => {
    const { op } = z
      .object({ op: z.enum(["pause", "resume"]) })
      .parse(req.params);
    return s.farm.pause(op === "pause");
  });
  api.get("/api/supplies", () => supplyView(s));
  api.get("/api/patrol", () => s.patrol.view());
  api.post("/api/patrol/:op", (req) =>
    s.controlPatrol(
      z.object({ op: z.enum(["pause", "resume", "revoke"]) }).parse(req.params)
        .op,
    ),
  );
  api.get("/api/restock", () => s.restock.view());
  api.post("/api/restock", (req) =>
    s.restock.create(restockSettings.parse(req.body)),
  );
  api.post("/api/restock/:id/:op", (req) => {
    const p = idParam.extend({ op: z.literal("revoke") }).parse(req.params);
    return s.restock[p.op](p.id);
  });
  api.get("/api/health", () => {
    const w = s.adapter.snapshot();
    return {
      version,
      mode: s.adapter.mode,
      online: w.online,
      username: w.username ?? null,
      session: s.session.view(),
      configuredUsername: s.cfg.MC_USERNAME,
      auth: s.cfg.MC_AUTH,
      world: s.cfg.world,
      dimension: w.online ? w.dimension : null,
      stopped: s.stopped,
      model: s.llm.status(),
    };
  });
  api.post("/api/model/check", () => s.checkModel());
  api.get("/api/goals", () =>
    [...s.goals.values()].sort((a, b) => b.updated - a.updated),
  );
  api.get("/api/goals/:id", (req) => {
    const { id } = idParam.parse(req.params);
    const goal = s.goals.get(id);
    if (!goal) throw Error("Unknown goal");
    return { goal, events: s.store.history(id) };
  });
  api.post("/api/goals", async (req, reply) => {
    const data = z
      .strictObject({
        text: z.string().min(1).max(256),
        priority: z.int().min(0).max(100).optional(),
        confirmed: z.boolean().optional(), // accepted from older control clients
        requestId: z.uuid().optional(),
        intent: z.unknown().optional(),
      })
      .parse(req.body);
    const consoleOwner = "00000000-0000-4000-8000-000000000000";
    const g = await once(
      "console",
      data.requestId,
      [data.text, data.priority, data.intent],
      (request) => {
        if (!data.intent && s.cfg.chest) {
          const parsed = (() => {
            try {
              return interpret(data.text);
            } catch {
              return undefined;
            }
          })();
          if (
            parsed?.kind === "obtain" &&
            ["oak_log", "cobblestone"].includes(parsed.item)
          )
            return s.submit(data.text, {
              ...data,
              intent: parsed,
              owner: consoleOwner,
              request,
            });
          if (s.cfg.shelter && /小屋|庇护所|shelter/i.test(data.text))
            return s.submitShelter(
              data.text,
              consoleOwner,
              "operator",
              request,
            );
        }
        return s.submit(data.text, { ...data, request });
      },
    );
    return reply.code(201).send(g);
  });
  api.post("/api/goals/:id/:op", (req) => {
    const p = idParam
      .extend({
        op: z.enum(["pause", "resume", "cancel"]),
      })
      .parse(req.params);
    return s.control(p.id, p.op);
  });
  api.post("/api/stop", () => {
    s.emergency();
    return { stopped: true };
  });
  api.post("/api/reset", () => {
    s.reset();
    return { stopped: false };
  });
  api.get("/api/memory", (req) => {
    const { q, dimension } = z
      .object({
        q: z.string().max(128).default(""),
        dimension: z.string().optional(),
      })
      .parse(req.query);
    const w = s.adapter.snapshot();
    return s.store.memories(
      s.cfg.world,
      dimension,
      w.online ? w.at : undefined,
      q,
    );
  });
  api.post("/api/skills/:id", (req) => {
    const { id } = z
      .object({ id: z.enum(Object.keys(schemas) as [SkillId, ...SkillId[]]) })
      .parse(req.params);
    const { enabled } = z
      .strictObject({ enabled: z.boolean() })
      .parse(req.body);
    s.skills.enable(id, enabled);
    return { id, enabled };
  });
  api.post("/api/library", async (req) => {
    const v = z.strictObject({ name, goal: z.uuid() }).parse(req.body);
    return { version: await s.library.learn(v.name, v.goal, s.cfg.zone) };
  });
  api.post("/api/library/select", (req) => {
    const v = z
      .strictObject({ name, version: z.int().positive() })
      .parse(req.body);
    s.library.select(v.name, v.version);
    return v;
  });
  api.get("/events", { websocket: true }, (socket) => {
    let ready = false;
    const deadline = setTimeout(() => socket.close(1008, "Authenticate"), 5000);
    const send = (kind: string) => {
      if (ready && socket.readyState === 1)
        socket.send(JSON.stringify({ kind, time: Date.now() }));
    };
    socket.once("message", (raw) => {
      let data: unknown;
      try {
        data = JSON.parse(raw.toString());
      } catch {
        socket.close(1008);
        return;
      }
      if (!authorized(data, token)) {
        socket.close(1008);
        return;
      }
      clearTimeout(deadline);
      ready = true;
      send("connected");
      s.store.events.on("change", send);
    });
    socket.on("close", () => {
      clearTimeout(deadline);
      s.store.events.off("change", send);
    });
  });
  const root = resolve("apps/dashboard/dist");
  if (existsSync(root)) await api.register(serveStatic, { root });
  return api;
}
