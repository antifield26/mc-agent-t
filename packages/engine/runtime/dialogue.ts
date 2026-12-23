import { z } from "zod";
import { randomUUID } from "node:crypto";
import {
  type Decision,
  type DialogueStep,
  type aidOffers,
  careDraft,
  deliveryQuestion,
  itemName,
} from "../cognition/dialogue.ts";
import { type Goal, terminal } from "../contracts.ts";
import { bridge, queryOrder } from "./orders.ts";
import { sendPrivateNotice } from "./private-notices.ts";
import { campView } from "./camp.ts";
import { supplyView } from "./supplies.ts";
import { shelterMessage } from "./shelter-job.ts";
import { recipes, mining } from "../cognition/recipes.ts";
import { reserved } from "../cognition/patrol.ts";
import { canRetryCollection } from "../cognition/collection.ts";
import type { Scheduler } from "./scheduler.ts";
import type { PlaceScene } from "../cognition/places.ts";

type Speaker = {
  owner: string;
  player: string;
  admin: boolean;
  text: string;
  requestId: string;
  session: string;
  issuedAt?: number;
  scene?: PlaceScene;
  aidOffers?: z.infer<typeof aidOffers>;
};
type Step = { task: DialogueStep; goal?: string; result?: string };
type Job = {
  number: number;
  owner: string;
  world: string;
  steps: Step[];
  closed?: boolean;
  revisions: {
    id: string;
    text: string;
    time?: number;
    steps?: DialogueStep[];
  }[];
};
const stockReply = z.object({
  status: z.literal("observed"),
  stock: z.int().nonnegative(),
});
const authority = z.object({
  status: z.literal("observed"),
  admin: z.boolean(),
});
const deliveryLabel = {
  stock: "箱内补至 ",
  make: "新制并送入 ",
  bring: "送入 ",
};
function kindName(s: DialogueStep) {
  switch (s.kind) {
    case "deliver":
      return deliveryLabel[s.mode] + itemName[s.item] + " × " + s.count;
    case "inspect":
      return s.route + "测光";
    case "obtain":
      return (s.fresh ? "新制 " : "备好 ") + s.item + " × " + s.count;
    case "routine":
      return s.name + " v" + s.version;
    case "shelter":
      return "建造庇护所";
  }
}

export class Dialogue {
  private host: Scheduler;
  private running?: Promise<void>;
  private controller = new AbortController();
  private nextDispatch = 0;
  constructor(host: Scheduler) {
    this.host = host;
  }
  private get db() {
    return this.host.store.db;
  }
  private get signal() {
    return this.controller.signal;
  }
  stockReserved(g: Goal) {
    const o = g.order;
    if (!o?.stockTarget) return false;
    const claims = [...this.host.goals.values()].filter(
      (other) => other.id !== g.id && (!other.order || other.order.reserved),
    );
    const held = reserved(o.item, claims);
    const stock = this.host.adapter.snapshot().inventory[o.item] ?? 0;
    return held > 0 && stock - held < o.count;
  }
  async confirmCraftInventory(item: string, signal: AbortSignal) {
    const h = this.host;
    if (h.adapter.mode !== "minecraft") return;
    const w = h.adapter.snapshot();
    const raw = await bridge(
      h.cfg,
      "inventory",
      { world: w.world, dimension: w.dimension },
      signal,
    );
    const reply = z
      .object({
        status: z.literal("observed"),
        items: z.record(z.string(), z.int().nonnegative()),
      })
      .safeParse(raw);
    if (!reply.success) throw Error("待核对 · 服务端背包读数不可用");
    const live = h.adapter.snapshot();
    if (!live.online || live.dimension !== w.dimension)
      throw Error("等待复核现场");
    if (
      [item, ...Object.keys(recipes[item].needs)].some(
        (k) => (reply.data.items[k] ?? 0) !== (live.inventory[k] ?? 0),
      )
    ) {
      h.adapter.reconcileInventory?.();
      throw Error("待核对 · 合成前背包与服务端不一致");
    }
  }
  receive(input: Speaker) {
    const prior = this.db
      .prepare("SELECT input,world,reply FROM dialogue_turns WHERE id=?")
      .get(input.requestId);
    if (prior) {
      const previous = JSON.parse(String(prior.input)) as Speaker;
      if (
        previous.owner !== input.owner ||
        previous.text !== input.text ||
        previous.admin !== input.admin ||
        previous.session !== input.session ||
        prior.world !== this.host.cfg.world
      )
        throw Error("消息编号已用于另一条请求");
      // The outbox owns delivery of the substantive reply, even if Fabric
      // retries the original command after losing its HTTP acknowledgement.
      return {
        message: prior.reply ? "已收到这条消息。" : "已记下，等待理解。",
      };
    }
    input = { ...input, issuedAt: input.issuedAt ?? Date.now() };
    const handled = this.host.store.ledger.atomic(() => {
      this.db
        .prepare(
          "INSERT INTO dialogue_turns(id,owner,world,input) VALUES(?,?,?,?)",
        )
        .run(
          input.requestId,
          input.owner,
          this.host.cfg.world,
          JSON.stringify(input),
        );
      if (input.text === "补给" || input.text === "我的递交") {
        const history = input.text === "我的递交";
        this.finish(
          input,
          "local",
          history ? "handoff_history" : "supply_status",
          history
            ? this.host.handoffs.ownerReport(input.owner)
            : supplyView(this.host).summary,
        );
        return true;
      }
      if (input.text === "空服农务") {
        this.finish(
          input,
          "local",
          "garden_status",
          this.host.farm.view().summary,
        );
        return true;
      }
      if (input.text === "菜圃") {
        this.finish(
          input,
          "local",
          "garden_status",
          this.host.garden.view().summary,
        );
        return true;
      }
      if (input.text === "营地进度") {
        this.finish(input, "local", "camp_status", campView(this.host).summary);
        return true;
      }
      const direct = this.host.guide.quickControl(input);
      if (direct) this.finish(input, "local", "guide_control", direct);
      return !!direct;
    });
    this.tick();
    return {
      message: handled
        ? input.text === "菜圃" || input.text === "空服农务"
          ? "已收到菜圃查询。"
          : input.text === "营地进度"
            ? "已收到营地查询。"
            : input.text === "补给" || input.text === "我的递交"
              ? "已收到补给查询。"
              : "已收到带路操作。"
        : "已记下，等待理解。",
    };
  }
  awaitingDecision(g: Goal) {
    // A dispatched deposit is reconciled by reading the existing receipt.
    // Existing shelter, route and routine children cannot be revised in place.
    if (g.order?.attempted || g.intent.kind !== "obtain") return false;
    const owner =
      g.order?.owner ??
      (g.dialogue
        ? this.db
            .prepare("SELECT owner FROM dialogue_orders WHERE number=?")
            .get(g.dialogue.number)?.owner
        : undefined);
    return typeof owner === "string" && this.pendingFor(owner);
  }
  private pendingFor(owner: string) {
    return !!this.db
      .prepare(
        "SELECT 1 FROM dialogue_turns WHERE owner=? AND world=? AND reply IS NULL AND json_extract(input,'$.admin')=1 LIMIT 1",
      )
      .get(owner, this.host.cfg.world);
  }
  tick() {
    if (
      this.running ||
      this.signal.aborted ||
      !this.host.session.allowed() ||
      !this.host.adapter.snapshot().online
    )
      return this.running;
    this.running = this.cycle()
      .catch((e) => {
        if (!this.signal.aborted)
          this.host.store.log("dialogue.wait", String(e));
      })
      .finally(() => {
        this.running = undefined;
      });
    return this.running;
  }
  async close() {
    this.controller.abort();
    await this.running;
  }
  private jobs(owner?: string): Job[] {
    const world = this.host.cfg.world;
    const rows = owner
      ? this.db
          .prepare(
            "SELECT plan FROM dialogue_orders WHERE world=? AND owner=? ORDER BY number DESC LIMIT 24",
          )
          .all(world, owner)
      : this.db
          .prepare(
            "SELECT plan FROM dialogue_orders WHERE world=? AND json_extract(plan,'$.closed') IS NOT 1 ORDER BY number",
          )
          .all(world);
    return rows.map((r) => JSON.parse(String(r.plan)) as Job);
  }
  private save(j: Job) {
    this.db
      .prepare("UPDATE dialogue_orders SET plan=? WHERE number=?")
      .run(JSON.stringify(j), j.number);
  }
  private child(j: Job, step: number) {
    const id = j.steps[step].goal;
    if (id) return this.host.goals.get(id);
    // enqueue() persists the child before advance() links it to its parent.
    return [...this.host.goals.values()].find(
      (g) => g.dialogue?.number === j.number && g.dialogue.step === step,
    );
  }
  private findJob(owner: string, number: number) {
    const row = this.db
      .prepare(
        "SELECT plan FROM dialogue_orders WHERE world=? AND owner=? AND number=?",
      )
      .get(this.host.cfg.world, owner, number);
    return row ? (JSON.parse(String(row.plan)) as Job) : undefined;
  }
  summary(owner: string, number: number) {
    const job = this.findJob(owner, number);
    return job && this.describe(job);
  }
  ownsGoal(g: Goal) {
    if (g.dialogue) return true;
    const old = g.order ?? g.shelter;
    return (
      !!old &&
      !!this.findJob(old.owner, old.number)?.steps.some(
        (step) => step.goal === g.id,
      )
    );
  }
  async lookup(owner: string, number: number, legacyFormat = false) {
    const j = this.findJob(owner, number);
    if (!j) return;
    for (const s of j.steps) {
      const g = s.goal && this.host.goals.get(s.goal);
      if (g && g.shelter && legacyFormat && j.steps.length === 1)
        return shelterMessage(g);
      if (!g || !g.order) continue;
      const evidence = await queryOrder(this.host, g);
      if (g.state === "paused" && g.order.receipt) {
        // A direct 查单 can overlap interpretation of a new revision.
        const current = this.findJob(owner, number);
        const step = current?.steps.find((x) => x.goal === g.id);
        if (current && step) {
          delete step.result;
          current.closed = false;
          this.save(current);
        }
        return evidence;
      }
      if (legacyFormat && j.steps.length === 1) return evidence;
    }
    return this.describe(j);
  }
  private describe(j: Job, notice = false) {
    return (
      "#" +
      j.number +
      " " +
      j.steps
        .map((s) => {
          const g = s.goal && this.host.goals.get(s.goal);
          if (s.result) return s.result;
          if (g && g.state === "succeeded" && g.order?.receipt) {
            const p = g.order.chest.at;
            return (
              "已" +
              (g.dialogue?.fresh ? "新制并" : "") +
              "交付 " +
              itemName[g.order.item] +
              " × " +
              g.order.receipt.deposited +
              " 到营地共用箱 (" +
              [p.x, p.y, p.z].join(", ") +
              ")"
            );
          }
          if (g && (g.state === "paused" || terminal(g.state))) {
            const inspection = g.inspectRoute;
            const point =
              inspection &&
              this.host.cfg.patrol?.routes.find(
                (r) => r.name === inspection.name,
              )?.points[inspection.readings.length];
            return (
              kindName(s.task) +
              " · " +
              (g.reason || g.state) +
              (point
                ? "，待测 (" + [point.x, point.y, point.z].join(", ") + ")"
                : "")
            );
          }
          return (
            kindName(s.task) +
            (!notice && g && g.state === "running" ? " 进行中" : " 待办")
          );
        })
        .join("。")
    );
  }
  private async stock(item: keyof typeof itemName) {
    const chest = this.host.cfg.chest;
    if (!chest) throw Error("尚未配置营地共用箱");
    return stockReply.parse(
      await bridge(this.host.cfg, "capacity", { ...chest, item }, this.signal),
    ).stock;
  }
  private async currentAdmin(input: Speaker) {
    if (!input.admin) return false;
    return authority.parse(
      await bridge(
        this.host.cfg,
        "speaker",
        { owner: input.owner, player: input.player },
        this.signal,
      ),
    ).admin;
  }
  private async cycle() {
    const world = this.host.cfg.world;
    const turn = this.db
      .prepare(
        `SELECT id,input FROM dialogue_turns t WHERE world=? AND reply IS NULL AND retry<=?
      AND NOT EXISTS (SELECT 1 FROM dialogue_turns p WHERE p.world=t.world AND p.owner=t.owner AND p.reply IS NULL AND p.rowid<t.rowid)
      ORDER BY rowid LIMIT 1`,
      )
      .get(world, Date.now());
    if (turn) {
      const u = JSON.parse(String(turn.input)) as Speaker;
      try {
        await this.process(u);
      } catch (e) {
        if (this.signal.aborted) return;
        this.db
          .prepare("UPDATE dialogue_turns SET retry=? WHERE id=?")
          .run(Date.now() + 15000, u.requestId);
        this.host.store.log("dialogue.retry", {
          id: u.requestId,
          reason: e instanceof Error ? e.message : "暂不可用",
        });
      }
    }
    if (this.signal.aborted) return;
    if (Date.now() >= this.nextDispatch) {
      this.nextDispatch = Date.now() + 800;
      for (const j of this.jobs()) {
        try {
          await this.advance(j);
        } catch (e) {
          if (this.signal.aborted) return;
          const reason = e instanceof Error ? e.message : "暂不可用";
          this.db
            .prepare("UPDATE dialogue_orders SET notice=? WHERE number=?")
            .run("#" + j.number + " 受阻 · " + reason, j.number);
        }
      }
      await this.flush();
    }
  }
  private async process(u: Speaker) {
    const h = this.host,
      w = h.adapter.snapshot(),
      jobs = this.jobs(u.owner);
    const history = this.db
      .prepare(
        "SELECT input,reply FROM dialogue_turns WHERE owner=? AND world=? AND reply IS NOT NULL AND delivered<>-1 ORDER BY rowid DESC LIMIT 10",
      )
      .all(u.owner, h.cfg.world)
      .reverse()
      .map((r) => {
        const earlier = JSON.parse(String(r.input)) as Speaker;
        return { text: earlier.text, at: earlier.issuedAt, reply: r.reply };
      });
    const context = {
      request: u.text,
      requestedAt: u.issuedAt,
      admin: u.admin,
      recentConversation: history,
      aidOffers: u.aidOffers ?? [],
      guide: h.guide.context(u),
      camp: h.cfg.pilot ? campView(h, w).summary : undefined,
      selfCare: h.cfg.SELF_CARE ? h.survival.facts() : undefined,
      cooperation: h.restock.cooperationContext(u.owner),
      places: h.places.context(u),
      routines: h.library.active(),
      orders: jobs.map((j) => ({
        number: j.number,
        steps: j.steps.map((s) => s.task),
        result: this.describe(j),
        request: j.revisions.at(-1)?.text,
        updatedAt: j.revisions.at(-1)?.time,
      })),
      world: {
        online: w.online,
        health: w.health,
        food: w.food,
        at: w.at,
        dimension: w.dimension,
        inventory: w.inventory,
        blocks: w.blocks.slice(0, 12),
        danger: w.danger,
      },
      chest: h.cfg.chest,
      routes: h.cfg.patrol?.routes.map((r) => r.name) ?? [],
      shelter: !!h.cfg.shelter,
    };
    const campQuestion =
      /(?:营地|自主|出生圈).{0,12}(?:木屋|小屋|选址|复勘|勘察)/u.test(u.text) &&
      /[?？]|进度|如何|怎么|哪里|为什么|什么时候|何时|了吗|怎么样|上次|能否/u.test(
        u.text,
      );
    const model = await h.llm
      .understandDialogue(context, this.signal)
      .catch((error) => {
        if (!campQuestion) throw error;
        return {
          model: "local",
          value: { decision: { kind: "camp_status" as const } },
        };
      });
    this.signal.throwIfAborted();
    const d = model.value.decision;
    const admin = await this.currentAdmin(u);
    this.signal.throwIfAborted();
    if (!h.session.allowed() || !h.adapter.snapshot().online)
      throw Error("等待复核现场");
    if (d.kind === "garden_status") {
      this.finish(u, model.model, d.kind, h.garden.view().summary);
      return;
    }
    if (d.kind === "supply_status" || d.kind === "handoff_history") {
      this.finish(
        u,
        model.model,
        d.kind,
        d.kind === "supply_status"
          ? supplyView(h).summary
          : h.handoffs.ownerReport(u.owner),
      );
      return;
    }
    if (d.kind === "camp_status" || campQuestion) {
      this.finish(
        u,
        d.kind === "camp_status" ? model.model : "local",
        "camp_status",
        campView(h).summary,
      );
      return;
    }
    let reply: string;
    if (d.kind === "self_care") {
      const reply = h.survival.answer(careDraft(context.selfCare, d));
      this.finish(u, model.model, d.kind, reply.message, reply.fromModel);
      return;
    }
    if (d.kind === "guide_control") {
      h.store.ledger.atomic(() => {
        this.finish(
          u,
          model.model,
          d.kind,
          h.guide.control(u, d.operation, d.destination),
        );
      });
      return;
    }
    if (d.kind === "aid")
      reply = await h.assistance.respond(u, d.operation, d.target);
    else if (d.kind === "cooperate") reply = await h.restock.claim(u, d.count);
    else if (d.kind === "cooperation_history")
      reply = await h.restock.cooperationHistory(u.owner, d.currentStock);
    else if (d.kind === "place") {
      h.store.ledger.atomic(() => {
        this.finish(u, model.model, d.kind, h.places.apply(u, d));
      });
      return;
    } else if (d.kind === "stock")
      reply =
        "营地共用箱当前实有 " +
        itemName[d.item] +
        " × " +
        (await this.stock(d.item)) +
        "。";
    else if (d.kind === "history")
      reply =
        (await this.lookup(u.owner, d.number)) ??
        "找不到你所指的订单，请说明是哪一张。";
    else if (
      d.kind === "need" ||
      (!u.admin &&
        d.kind === "create" &&
        d.steps.every((s) => s.kind === "deliver" || s.kind === "obtain"))
    ) {
      const item =
        d.kind === "need"
          ? d.item
          : d.steps.find((s) => s.kind === "deliver" || s.kind === "obtain")
              ?.item;
      const rule = h.restock.view().rule;
      if (item === "oak_log" && rule?.status === "active") {
        const n = await this.stock(item);
        h.restock.tick();
        const needed =
          n < rule.threshold || (rule.replenishing && n < rule.target);
        reply =
          "已核实共用箱有 " +
          n +
          " 根橡木原木。" +
          (needed
            ? "补货职责将按优先级复核，最多补 " +
              Math.min(rule.target - n, rule.remaining) +
              " 根。"
            : "目前无需补货，触发线是 " + rule.threshold + " 根。");
      } else reply = "当前没有可处理这项补料的已授权补货职责。";
    } else {
      h.store.ledger.atomic(() => {
        const message = this.apply(u, d, admin);
        this.finish(u, model.model, d.kind, message);
      });
      return;
    }
    this.finish(u, model.model, d.kind, reply);
  }
  private finish(
    u: Speaker,
    model: string,
    kind: string,
    message: string,
    modelReply?: boolean,
  ) {
    this.db
      .prepare("UPDATE dialogue_turns SET reply=? WHERE id=?")
      .run(message, u.requestId);
    this.host.store.log("dialogue.understood", {
      id: u.requestId,
      model,
      kind,
      modelReply,
    });
  }
  private apply(u: Speaker, d: Decision, admin: boolean) {
    if (d.kind === "answer" || d.kind === "clarify") return d.message;
    const h = this.host;
    const j = "number" in d ? this.findJob(u.owner, d.number) : undefined;
    if (!admin || h.stopped) return "当前权限或急停状态不允许执行这项操作。";
    if (
      (d.kind === "create" || d.kind === "replace_remaining") &&
      d.steps.length === 1
    ) {
      const question = deliveryQuestion(u.text, d.steps[0]);
      if (question) return question;
    }
    if (d.kind === "create") {
      if (
        this.jobs().filter((j) => j.steps.some((s) => !s.result)).length >= 64
      )
        return "待办已满。";
      const invalid = this.invalid(d.steps);
      if (invalid) return invalid;
      const number = h.store.get("orders.lastNumber", 0) + 1;
      const job: Job = {
        number,
        owner: u.owner,
        world: h.cfg.world,
        steps: d.steps.map((task) => ({ task })),
        revisions: [
          { id: u.requestId, text: u.text, time: u.issuedAt, steps: d.steps },
        ],
      };
      h.store.set("orders.lastNumber", number);
      this.db
        .prepare(
          "INSERT INTO dialogue_orders(number,owner,world,plan) VALUES(?,?,?,?)",
        )
        .run(number, u.owner, job.world, JSON.stringify(job));
      return "已受理 " + this.describe(job);
    }
    if (!j) return "请说明要修改哪张订单。";
    if (d.kind === "replace_remaining") {
      const index = d.fromStep - 1;
      if (
        index > j.steps.length ||
        j.steps
          .slice(index)
          .some((s, i) => s.goal || s.result || this.child(j, index + i)) ||
        index + d.steps.length > 8
      )
        return "这部分已有执行记录，请明确要改的项目和数量。";
      const invalid = this.invalid(d.steps);
      if (invalid) return invalid;
      j.steps.splice(
        index,
        j.steps.length - index,
        ...d.steps.map((task) => ({ task })),
      );
    } else if (d.kind === "revise") {
      const s = j.steps[d.step - 1];
      if (
        !s ||
        (s.task.kind !== "deliver" && s.task.kind !== "obtain") ||
        s.result
      )
        return "这一项无法修改数量，请核对原单。";
      const question = deliveryQuestion(u.text, s.task);
      if (question) return question;
      const g = this.child(j, d.step - 1);
      if (s.goal && !g) return "待核对 · 找不到原单记录的子任务";
      if (
        g &&
        (g.order?.attempted || terminal(g.state) || g.intent.kind !== "obtain")
      )
        return "动作正在核对或任务已结束，请核对原单结果。";
      if (g && g.intent.kind === "obtain") {
        s.goal = g.id;
        g.dialogue ??= { number: j.number, step: d.step - 1 };
        g.intent.count = d.count;
        if (g.order) {
          g.order.count = d.count;
          g.order.progress = Math.min(g.order.progress, d.count);
          if (s.task.kind === "deliver" && s.task.mode === "stock")
            g.order.stockTarget = d.count;
        }
        h.store.save(g);
        if (
          g.state === "paused" &&
          !g.emergencyHold &&
          !g.actionCheckpoint &&
          !h.store.ledger.pending(g.id).length
        )
          h.control(g.id, "resume");
      }
      s.task.count = d.count;
    } else return "请再说明你的请求。";
    j.closed = false;
    j.revisions.push({
      id: u.requestId,
      text: u.text,
      time: u.issuedAt,
      steps: j.steps.map((s) => s.task),
    });
    this.save(j);
    return "已修改原单 " + this.describe(j);
  }
  private invalid(steps: DialogueStep[]) {
    const h = this.host;
    for (const s of steps) {
      if (
        s.kind === "deliver" &&
        (!h.cfg.chest ||
          !h.cfg.zone ||
          (s.mode === "make" && s.item !== "stone_pickaxe"))
      )
        return "这项制作或交付缺少已授权的能力或交付箱。";
      if (
        s.kind === "obtain" &&
        (!h.cfg.zone ||
          !(
            Object.hasOwn(recipes, s.item) ||
            (!s.fresh && Object.hasOwn(mining, s.item))
          ))
      )
        return "当前无法核实这种物品的取得方式。";
      if (s.kind === "routine") {
        try {
          h.library.load(s.name, s.version);
        } catch {
          return "组合技能尚未启用或版本不匹配。";
        }
      }
      if (s.kind === "shelter" && !h.cfg.shelter) return "尚未授权庇护所施工。";
      if (
        s.kind === "inspect" &&
        (!h.cfg.patrol?.routes.some((r) => r.name === s.route) ||
          h.patrol.mode() !== "active")
      )
        return "请指定已授权并启用的通路。";
    }
  }
  private async advance(j: Job) {
    const h = this.host;
    let blocked = false;
    let terminated = false;
    for (const [index, s] of j.steps.entries()) {
      if (s.result) continue;
      let g = this.child(j, index);
      if (g) {
        if (s.goal !== g.id) {
          s.goal = g.id;
          this.save(j);
        }
        if (g.state === "succeeded") {
          s.result = g.order
            ? this.describe({ ...j, steps: [s] }).replace(/^#\d+ /, "")
            : g.shelter
              ? shelterMessage(g).replace(/^#\d+ /, "")
              : kindName(s.task) + " · " + g.reason;
          this.save(j);
          continue;
        }
        blocked = g.state === "paused" || terminal(g.state);
        terminated = terminal(g.state) && !canRetryCollection(g);
        break;
      }
      if (s.goal) throw Error("待核对 · 找不到原单记录的子任务");
      if (h.stopped || this.pendingFor(j.owner)) break;
      const ref = { number: j.number, step: index };
      const task = s.task;
      if (task.kind === "deliver") {
        let n = task.count;
        if (task.mode === "stock") {
          const stock = await this.stock(task.item);
          if (h.stopped || this.pendingFor(j.owner)) break;
          if (stock >= n) {
            s.result =
              "共用箱已有 " +
              itemName[task.item] +
              " × " +
              stock +
              "，备货目标已满足";
            this.save(j);
            continue;
          }
          n -= stock;
        }
        g = await h.submit(kindName(task), {
          owner: j.owner,
          actor: "game-admin",
          intent: { kind: "obtain", item: task.item, count: n },
          stockTarget: task.mode === "stock" ? task.count : undefined,
          dialogue: { ...ref, fresh: task.mode === "make" },
        });
      } else if (task.kind === "inspect") {
        g = await h.submit(task.route + "测光", {
          actor: "game-admin",
          intent: { kind: "single", skill: "observeWorld", args: {} },
          dialogue: ref,
          inspectRoute: { name: task.route, readings: [] },
        });
      } else if (task.kind === "shelter")
        g = h.submitShelter(
          task.request,
          j.owner,
          "game-admin",
          undefined,
          ref,
        );
      else if (task.kind === "routine")
        g = await h.submit(kindName(task), {
          actor: "game-admin",
          dialogue: ref,
          intent: task,
        });
      else
        g = await h.submit(kindName(task), {
          actor: "game-admin",
          dialogue: { ...ref, fresh: task.fresh },
          intent: { kind: "obtain", item: task.item, count: task.count },
        });
      s.goal = g.id;
      this.save(j);
      break;
    }
    const previous = this.db
      .prepare("SELECT notice FROM dialogue_orders WHERE number=?")
      .get(j.number)?.notice;
    if (blocked || j.steps.some((s) => !!s.result)) {
      const closed = terminated || j.steps.every((s) => !!s.result);
      this.db
        .prepare("UPDATE dialogue_orders SET plan=?,notice=? WHERE number=?")
        .run(
          JSON.stringify({ ...j, closed }),
          this.describe(j, true),
          j.number,
        );
    } else if (previous) {
      // A temporary obstruction cleared while the owner was away. A later
      // login must not emit the old obstruction as a current outcome.
      this.db
        .prepare("UPDATE dialogue_orders SET notice='',sent='' WHERE number=?")
        .run(j.number);
    }
  }
  private async flush() {
    const cfg = this.host.cfg,
      online = new Set(this.host.session.players().map((p) => p.uuid));
    const canSend = (owner: string) =>
      cfg.sessionMode === "always" || online.has(owner);
    const notices = this.db
      .prepare(
        "SELECT number,owner,notice,notice_id,plan FROM dialogue_orders WHERE world=? AND sent<>notice",
      )
      .all(cfg.world);
    const summarized = new Set(
      notices.flatMap((n) =>
        (JSON.parse(String(n.plan)) as Job).revisions.map((r) => r.id),
      ),
    );
    const turns = this.db
      .prepare(
        "SELECT id,owner,reply,input FROM dialogue_turns WHERE world=? AND delivered=0 AND reply IS NOT NULL ORDER BY rowid",
      )
      .all(cfg.world);
    for (const t of turns) {
      if (!canSend(String(t.owner))) continue;
      if (
        this.db
          .prepare("SELECT delivered FROM dialogue_turns WHERE id=?")
          .get(t.id)?.delivered !== 0
      )
        continue;
      if (
        summarized.has(String(t.id)) &&
        cfg.sessionMode === "dynamic" &&
        !this.host.session
          .players()
          .some(
            (p) =>
              p.uuid === t.owner &&
              p.session === (JSON.parse(String(t.input)) as Speaker).session,
          )
      )
        continue;
      if (
        await sendPrivateNotice(
          this.host,
          String(t.owner),
          String(t.reply),
          "turn",
          String(t.id),
          this.signal,
          this.host.guide.departureSession(String(t.id)),
        )
      )
        this.db
          .prepare("UPDATE dialogue_turns SET delivered=1 WHERE id=?")
          .run(t.id);
    }
    await this.host.places.flush(this.signal);
    await this.host.guide.flush(this.signal);
    for (const j of notices) {
      if (!canSend(String(j.owner))) continue;
      const noticeId = j.notice_id ? String(j.notice_id) : randomUUID();
      if (
        !j.notice_id &&
        !this.db
          .prepare(
            "UPDATE dialogue_orders SET notice_id=? WHERE number=? AND notice=? AND notice_id IS NULL",
          )
          .run(noticeId, j.number, j.notice).changes
      )
        continue;
      if (
        await sendPrivateNotice(
          this.host,
          String(j.owner),
          String(j.notice),
          "order",
          noticeId,
          this.signal,
        )
      ) {
        this.host.store.ledger.atomic(() => {
          if (
            !this.db
              .prepare(
                "UPDATE dialogue_orders SET sent=? WHERE number=? AND notice_id=?",
              )
              .run(j.notice, j.number, noticeId).changes
          )
            return;
          for (const r of (JSON.parse(String(j.plan)) as Job).revisions)
            this.db
              .prepare("UPDATE dialogue_turns SET delivered=1 WHERE id=?")
              .run(r.id);
        });
      }
    }
  }
}
