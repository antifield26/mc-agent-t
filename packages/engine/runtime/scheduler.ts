import {
  beginReview,
  interruptedReview,
  campOwner,
  reviewAuthorized,
  waitingForReview,
  reviewInterrupted,
} from "./camp.ts";
import { setImmediate as yieldTurn } from "node:timers/promises";
import {
  blocksIdleWork,
  deferFoodTopUp,
  selectWork,
} from "./work-selection.ts";
import { configurePilot } from "./pilot.ts";
import { Exploration } from "./exploration.ts";
import { Spatial } from "./spatial.ts";
import { Survival } from "./survival.ts";
import { FarmShift } from "./farm-shift.ts";
import { Garden } from "./garden.ts";
import { Handoffs, busy, type HandoffRequest } from "./handoff.ts";
import { Assistance } from "./assistance.ts";
import { Guide } from "./guide.ts";
import { GameSession } from "./session.ts";
import { Dialogue } from "./dialogue.ts";
import { PlaceMemory } from "./places.ts";
import { randomUUID } from "node:crypto";
import {
  terminal,
  foods,
  edibleCount,
  type Goal,
  type Intent,
  type MinecraftAdapter,
  type Status,
  type World,
} from "../contracts.ts";
import { chooseAutonomy } from "../cognition/autonomy.ts";
import type { Config } from "../config.ts";
import { Store } from "../memory/store.ts";
import { Registry } from "./skills.ts";
import { executeGoal } from "./executor.ts";
import { normalize } from "../cognition/intent.ts";
import { canRetryCollection } from "../cognition/collection.ts";
import { Gateway } from "../llm/provider.ts";
import { Library } from "../learning/library.ts";
import { bridge, orderMessage } from "./orders.ts";
import { Patrol } from "./patrol.ts";
import { orderCollectionSource } from "../cognition/planner.ts";
import { Restocking } from "./restock.ts";
import { ShelterCommandError, shelterMessage } from "./shelter-job.ts";
import { executeShelter } from "./shelter-runner.ts";

const reason = (e: unknown) =>
  e instanceof Error ? e.message : "Execution failed";
function observationToRetry(g: Goal) {
  if (g.reason === "Danger detected") return "danger";
  if (g.order && !g.order.attempted) {
    if (g.reason.startsWith("待交付")) return "capacity";
    if (g.reason.startsWith("待采集")) return "materials";
  }
}

export class Scheduler {
  dialogue: Dialogue;
  places: PlaceMemory;
  session: GameSession;
  assistance: Assistance;
  guide: Guide;
  cfg: Config;
  adapter: MinecraftAdapter;
  store: Store;
  skills: Registry;
  llm: Gateway;
  library: Library;
  restock: Restocking;
  patrol: Patrol;
  survival: Survival;
  garden: Garden;
  farm: FarmShift;
  handoffs: Handoffs;
  private checkingOrders?: Promise<void>;
  private nextOrderCheck = 0;
  goals: Map<string, Goal>;
  started = Date.now();
  stopped: boolean;
  private active?: {
    goal: Goal;
    controller: AbortController;
    deferredMeal?: Goal;
  };
  private timer?: NodeJS.Timeout;
  private pending?: Promise<void>;
  private wakeAgain = false;
  private restockLight?: Goal;
  private closed = false;
  private requests = new AbortController();
  private lastUtility = 0;
  private legacyReview?: Promise<void>;

  private notifications: Promise<void> = Promise.resolve();
  constructor(cfg: Config, adapter: MinecraftAdapter, store: Store) {
    this.cfg = cfg;
    this.adapter = adapter;
    this.store = store;
    this.places = new PlaceMemory(this);
    this.dialogue = new Dialogue(this);
    let lastSession = "";
    this.session = new GameSession(cfg, adapter, (allowed) => {
      const view = this.session.view(),
        key = view.state + "/" + view.count;
      if (lastSession !== key) {
        lastSession = key;
        store.log("connection.presence", view);
      }
      if (allowed) this.wake();
      else {
        this.survival.cancel();
        this.patrol.invalidate();
        this.interrupt("queued", "等待已认证玩家与角色就绪");
      }
    });
    if (cfg.pilot)
      store.ledger.activate(cfg.pilot.version, cfg.pilot, cfg.limits.resources);
    this.skills = new Registry(adapter, store, cfg.zone);
    if (cfg.zone && (cfg.pilot || cfg.patrol || cfg.SELF_CARE)) {
      this.skills.spatial = new Spatial(
        store,
        cfg,
        adapter,
        () => this.session.placeWitness()?.spawn?.protectionRadius,
        () => !cfg.patrol || this.patrol.mode() === "active",
      );
      this.skills.exploration = new Exploration(
        store,
        adapter,
        this.skills,
        cfg.zone,
        cfg.pilot?.version ?? JSON.stringify(cfg.patrol),
      );
      this.skills.idleFor = (id) =>
        ![...this.goals.values()].some(
          (g) => g.id !== id && (g.state === "queued" || g.state === "running"),
        );
    }
    this.skills.getGoal = (id) => this.goals?.get(id);
    if (cfg.sessionMode === "dynamic")
      this.skills.confirmSession = async (signal, id, action) => {
        const sample = await this.session.confirm(signal);
        if (
          action?.id === "moveTo" &&
          action.args.adjacentOnly &&
          this.cfg.pilot &&
          this.session.placeWitness()?.spawn?.protectionRadius !==
            sample?.spawn?.protectionRadius
        )
          throw Error("实测出生保护范围已变化");
        const g = id && this.goals.get(id);
        if (g && g.guide && action) this.guide.checkStep(g, action, sample);
        return sample;
      };
    this.skills.mayDispatch = () =>
      this.session.allowed() && !this.closed && !this.stopped;
    configurePilot(this);
    this.llm = new Gateway(cfg.API_KEY, cfg.MODEL, (k, v) => store.log(k, v));
    this.library = new Library(store);
    this.stopped = store.get("emergency", false);
    // A DB may outlive a save. Foreign work must neither reserve current
    // inventory nor enter recovery, notification or dispatch on this server.
    this.goals = new Map(
      store
        .goals()
        .filter((g) =>
          [
            g.world,
            g.order?.chest.world,
            g.guide?.world,
            g.assistance?.world,
          ].every((world) => world === undefined || world === cfg.world),
        )
        .map((g) => [g.id, g]),
    );
    // Before the shelter journal became the only checkpoint, dialogue
    // builds could retain a redundant reference after their step committed.
    for (const g of this.goals.values()) {
      const checkpoint = g.actionCheckpoint;
      if (
        g.shelter &&
        g.dialogue &&
        !g.shelter.pending &&
        checkpoint &&
        g.steps > checkpoint.step &&
        !store.ledger.pending(g.id).length &&
        store.db
          .prepare(
            "SELECT 1 FROM actions WHERE id=? AND goal=? AND kind='skill' AND state='verified'",
          )
          .get(checkpoint.id, g.id)
      ) {
        delete g.actionCheckpoint;
        store.save(g);
      }
    }
    this.survival = new Survival(this);
    this.handoffs = new Handoffs(this);
    this.garden = new Garden(this);
    this.farm = new FarmShift(this);
    this.session.farm = this.farm;
    this.llm.inhibit = () => this.farm.exclusive;
    if (cfg.SELF_CARE) {
      this.skills.shortPath = (action, w, id) =>
        this.survival.shortPath(action, w, this.goals.get(id));
      this.skills.pickupPath = (w, id, drop, spent) =>
        this.survival.pickupPath(w, id, drop, spent);
      this.skills.beforeAction = (action, w, id) => {
        const g = this.active?.goal;
        if (
          !g ||
          g.id !== id ||
          (g.state !== "running" && g.actor !== "route-inspection")
        )
          return;
        const why = this.survival.before(g, w, action);
        if (why) {
          this.survival.sense(w);
          this.survival.interrupt(
            g,
            w,
            why,
            action && "at" in action.args ? action.args.at : undefined,
          );
          this.interrupt("queued", why);
          throw Error(why);
        }
      };
    }
    this.restock = new Restocking(
      this,
      (g, state, why) => this.state(g, state, why),
      (g, state, why) => {
        if (this.active?.goal === g) this.interrupt(state, why);
        else this.state(g, state, why);
      },
    );
    this.patrol = new Patrol(this, (candidate, why) => {
      const goal = this.newGoal(
        "值守 · " + candidate.observation,
        { kind: "single", skill: "observeWorld", args: {} },
        "patrol",
        candidate.kind === "food" ? 75 : 15,
        true,
        "queued",
        this.adapter.snapshot(),
      );
      goal.maintenance = candidate;
      goal.reason = why;
      return this.enqueue(goal);
    });
    this.assistance = new Assistance(this, (o) => {
      const g = this.newGoal(
        o.reason,
        { kind: "single", skill: "observeWorld", args: {} },
        "assistance",
        o.urgent ? 80 : 25,
        true,
        "queued",
        adapter.snapshot(),
      );
      g.id = o.id;
      g.assistance = { ...o };
      return this.enqueue(g);
    });
    this.guide = new Guide(this, (trip) => {
      const g = this.newGoal(
        "带路 · " + (trip.place.alias ?? trip.place.label),
        { kind: "single", skill: "observeWorld", args: {} },
        "guide",
        25,
        true,
        "queued",
        adapter.snapshot(),
      );
      g.guide = trip;
      this.enqueue(g);
    });
    for (const g of this.goals.values())
      if (g.guide && !terminal(g.state)) {
        this.state(g, "cancelled", "服务已重启，需要你重新发起带路");
      } else if (
        !this.stopped &&
        (g.state === "running" || g.state === "queued") &&
        interruptedReview(g)
      ) {
        // The ticket already reached disk. A crash before the observation
        // finishes must not bypass its backoff, even after repeated starts.
        g.shelter!.waiting = "review";
        this.state(g, "paused", reviewInterrupted);
      } else if (!this.stopped && g.state === "running")
        this.state(
          g,
          (g.executionVersion === 8 ||
            g.actionCheckpoint ||
            g.shelter ||
            g.maintenance ||
            g.assistance ||
            g.order ||
            g.restock ||
            (g.intent.kind === "single" &&
              [
                "getStatus",
                "getInventory",
                "observeWorld",
                "findBlock",
              ].includes(g.intent.skill))) &&
            !g.legacyReview
            ? "queued"
            : "paused",
          "重启后检查执行进度",
        );
    // A stop may have been persisted immediately before the process exited.
    for (const g of this.goals.values()) {
      if (
        !this.stopped &&
        !g.emergencyHold &&
        g.state === "paused" &&
        g.receiptAction &&
        store.ledger.pending(g.id).some((row) => row.id === g.receiptAction) &&
        /待核对|重启后|Graceful shutdown|^Waiting for reconnection/.test(
          g.reason,
        )
      ) {
        this.state(g, "queued", "核验原服务端回执");
      }
      if (
        g.state === "paused" &&
        !g.emergencyHold &&
        g.reason === "Emergency stop"
      ) {
        g.emergencyHold = true;
        store.save(g);
      }
      if (
        g.state === "paused" &&
        g.reason === "Skill disabled" &&
        g.maintenance?.stage === "attempted"
      ) {
        // v0.5.0 marked attempts before Registry rejected a disabled skill.
        g.maintenance.stage = "planned";
        delete g.maintenance.before;
        store.save(g);
      }
    }
    if (this.stopped) this.holdExistingWork();
    store.set("agent.profile", {
      world: cfg.world,
      mode: cfg.ADAPTER,
      version: cfg.MC_VERSION,
      auth: cfg.MC_AUTH,
      zone: cfg.zone,
      autonomy: cfg.AUTONOMY,
      maxSteps: cfg.MAX_STEPS,
      timeout: cfg.GOAL_TIMEOUT_MS,
    });
    adapter.events.on("disconnect", (msg) => {
      this.survival.cancel();
      this.patrol.invalidate();
      this.store.log("connection.lost", msg);
      if (this.active && this.active.goal.state === "running")
        this.interrupt("queued", "Waiting for reconnection");
    });
    adapter.events.on("ready", () => {
      store.log("connection.ready", { mode: adapter.mode });
      this.wake();
    });
    adapter.events.on("fault", (msg) => store.log("connection.error", msg));
    adapter.events.on("authentication", (state) =>
      store.log("connection.authentication", { state }),
    );
    adapter.events.on("hazard", () => {
      if (this.farm.exclusive) return this.farm.stop("遇险，已结束空服农务");
      this.patrol.invalidate();
      const w = adapter.snapshot();
      if (
        cfg.SELF_CARE &&
        w.online &&
        w.dimension === cfg.zone?.dimension &&
        w.world === cfg.world &&
        w.health > 0
      ) {
        this.monitor(w);
        this.wake();
      } else {
        this.interrupt("paused", "Danger detected");
        this.adapter.stop();
      }
      if (w.online && w.hazards.length)
        store.remember({
          world: w.world,
          dimension: w.dimension,
          at: w.at,
          kind: "spatial",
          label: "危险区域",
          confidence: 0.9,
          importance: 0.9,
        });
      store.log("safety.danger", {});
    });
  }
  farmIdle() {
    return (
      !this.closed &&
      !this.stopped &&
      !this.active &&
      !this.checkingOrders &&
      !this.pending &&
      !this.legacyReview &&
      !this.llm.busy
    );
  }
  private monitor(w: World) {
    if (this.closed || this.stopped || !this.session.allowed()) return;
    this.survival.sense(w);
    if (!this.active) return;
    const g = this.active.goal;
    if (g.state !== "running" && g.actor !== "route-inspection") return;
    const reason = this.survival.wait(g, w);
    if (!reason) return;
    this.survival.interrupt(g, w, reason);
    this.interrupt("queued", reason);
  }
  start() {
    this.legacyReview = this.library
      .reviewLegacy(this.cfg.zone)
      .catch((e) => this.store.log("library.reviewFailed", reason(e)))
      .finally(() => {
        this.legacyReview = undefined;
        this.wake();
      });
    this.session.start();
    this.timer = setInterval(() => {
      try {
        this.garden.tick();
        if (this.farm.exclusive) return;
        this.handoffs.tick();
        this.assistance.tick();
        this.guide.tick();
        if (!this.session.allowed()) return;
        if (this.cfg.SELF_CARE && !this.stopped) {
          const live = this.adapter.snapshot();
          this.monitor(live);
          this.survival.tick(live);
        }
        if (!this.stopped) this.skills.spatial?.refresh();
        this.dialogue.tick();
        this.restock.tick();
        this.patrol.tick();
        if (
          !this.checkingOrders &&
          !this.stopped &&
          Date.now() >= this.nextOrderCheck
        ) {
          this.nextOrderCheck = Date.now() + 4000;
          this.checkingOrders = this.recheckOrders()
            .catch((e) => this.store.log("order.observation", reason(e)))
            .finally(() => {
              this.checkingOrders = undefined;
            });
        }
        for (const g of this.goals.values()) {
          if (
            !this.stopped &&
            g.state === "paused" &&
            !g.emergencyHold &&
            g.shelter?.waiting === "model" &&
            g.shelter.retryAt !== undefined &&
            Date.now() >= g.shelter.retryAt &&
            this.adapter.snapshot().online
          ) {
            this.state(g, "queued", "重新检查模型连接");
          }
        }
        this.autonomy();
        this.wake();
      } catch (e) {
        this.store.log("loop.error", reason(e));
      }
    }, 1000);
    this.wake();
  }
  async close() {
    this.closed = true;
    this.survival.cancel();
    await this.legacyReview;
    clearInterval(this.timer);
    this.requests.abort();
    this.interrupt(
      this.active?.goal.executionVersion === 8 ||
        this.active?.goal.assistance ||
        this.active?.goal.maintenance ||
        this.active?.goal.shelter ||
        this.active?.goal.order?.attempted
        ? "queued"
        : "paused",
      "Graceful shutdown",
    );
    await Promise.all([
      this.pending,
      this.handoffs.close(),
      this.garden.close(),
      this.survival.close(),
      this.assistance.close(),
      this.session.close(),
      this.restock.close(),
      this.patrol.close(),
      this.checkingOrders,
      this.dialogue.close(),
    ]);
    await this.notifications;
    this.adapter.close();
    this.adapter.events.removeAllListeners();
  }
  checkModel() {
    return this.llm.check(this.requests.signal);
  }
  async submit(
    text: string,
    opts: {
      actor?: string;
      confirmed?: boolean;
      priority?: number;
      request?: Goal["request"];
      intent?: unknown;
      owner?: string;
      dialogue?: Goal["dialogue"];
      stockTarget?: number;
      inspectRoute?: Goal["inspectRoute"];
    } = {},
  ) {
    if (this.closed || this.stopped) throw Error("Agent stopped");
    if (!text.trim() || text.length > 256)
      throw Error("Command length must be 1–256");
    const signal = this.requests.signal,
      w = this.adapter.snapshot();
    const i = opts.intent
      ? normalize(opts.intent)
      : await this.llm.plan(text, w, signal);
    signal.throwIfAborted();
    if (!i) throw Error("Unknown command");
    if (this.closed || this.stopped) throw Error("Agent stopped");
    if (i.kind === "single" && String(i.skill) === "clearShelterBlock")
      throw Error("Shelter clearing is only available through a shelter plan");
    const g = this.newGoal(
      text,
      i,
      opts.actor ?? "operator",
      Math.max(0, Math.min(100, opts.priority ?? 50)),
      true,
      "queued",
      w,
    );
    if (i.kind === "routine") {
      this.library.load(i.name, i.version);
      g.pinnedRoutine = true;
    }
    g.request = opts.request;
    g.dialogue = opts.dialogue;
    g.inspectRoute = opts.inspectRoute;
    if (opts.owner) {
      if (
        !this.cfg.chest ||
        i.kind !== "obtain" ||
        !["oak_log", "cobblestone", "stone_pickaxe"].includes(i.item)
      )
        throw Error("交付支持 1 至 64 件橡木原木、圆石或石镐");
      g.order = {
        number:
          opts.dialogue?.number ?? this.store.get("orders.lastNumber", 0) + 1,
        owner: opts.owner,
        item: i.item as NonNullable<Goal["order"]>["item"],
        count: i.count,
        chest: this.cfg.chest,
        reserved: false,
        attempted: false,
        progress: 0,
        ...(opts.stockTarget ? { stockTarget: opts.stockTarget } : {}),
      };
      if (!opts.dialogue) this.store.set("orders.lastNumber", g.order.number);
    }
    return this.enqueue(g);
  }
  submitShelter(
    text: string,
    owner: string,
    actor: string,
    request?: Goal["request"],
    dialogue?: Goal["dialogue"],
  ) {
    const policy = this.cfg.shelter;
    if (!policy) throw new ShelterCommandError("尚未配置庇护所施工区和采集点");
    if (this.closed || this.stopped)
      throw new ShelterCommandError("lofii 已停止");
    text = text.trim();
    if (!text || text.length > 256)
      throw new ShelterCommandError("委托须为 1 至 256 个字符");
    const g = this.newGoal(
      text,
      { kind: "base" },
      actor,
      actor === "autonomy" ? 15 : 50,
      true,
      "queued",
      this.adapter.snapshot(),
    );
    const number =
      dialogue?.number ?? this.store.get("orders.lastNumber", 0) + 1;
    g.request = request;
    g.shelter = {
      number,
      owner,
      policy,
      revision: 1,
      clarifications: [],
      planSequence: 0,
      cleared: 0,
      clearedCells: [],
      built: [],
      started: false,
      rejectedSites: [],
    };
    if (actor === "autonomy" && this.cfg.pilot) {
      g.shelter.requirements = {
        kind: "build",
        material: "oak_planks",
        summary: "授权出生圈内的木屋",
      };
      g.shelter.requirementsRevision = g.shelter.revision;
    }
    g.dialogue = dialogue;
    if (!dialogue) this.store.set("orders.lastNumber", number);
    return this.enqueue(g);
  }
  shelterOrder(number: number, owner: string) {
    return [...this.goals.values()].find(
      (g) =>
        g.world === this.cfg.world &&
        g.shelter?.number === number &&
        g.shelter.owner === owner,
    );
  }
  clarifyShelter(
    number: number,
    text: string,
    owner: string,
    issuedAt?: number,
  ) {
    const g = this.shelterOrder(number, owner);
    if (!g?.shelter) throw new ShelterCommandError("找不到可补充的委托");
    const job = g.shelter;
    text = text.trim();
    if (!text || text.length > 256)
      throw new ShelterCommandError("补充要求须为 1 至 256 个字符");
    if (job.clarifications.at(-1) === text) return g;
    if (this.closed || this.stopped)
      throw new ShelterCommandError("lofii 已停止");
    if (g.state !== "paused" || !["input", "site"].includes(job.waiting ?? ""))
      throw new ShelterCommandError("原单当前不在等待补充要求");
    if (
      issuedAt !== undefined &&
      job.waitingSince !== undefined &&
      issuedAt < job.waitingSince
    )
      throw new ShelterCommandError("原单已更新，请查单后再补充要求");
    if (job.clarifications.length >= 12)
      throw new ShelterCommandError("原单补充次数已达上限");
    job.revision++;
    job.clarifications.push(text);
    job.rejectedSites = [];
    job.skippedSupply = [];
    job.waiting = undefined;
    job.lastNotice = undefined;
    this.state(g, "queued", "已记录补充要求，等待重新核对");
    this.wake();
    return g;
  }
  private newGoal(
    text: string,
    intent: Intent,
    actor: string,
    priority: number,
    confirmed: boolean,
    state: Status,
    w: World,
  ): Goal {
    if ([...this.goals.values()].filter((g) => !terminal(g.state)).length >= 64)
      throw new ShelterCommandError("Queue full");
    const now = Date.now();
    return {
      id: randomUUID(),
      intent,
      text,
      actor,
      priority,
      confirmed,
      state,
      created: now,
      updated: now,
      steps: 0,
      elapsed: 0,
      reason: "",
      world: this.cfg.world,
      dimension: w.online ? w.dimension : undefined,
    };
  }
  private preemptFor(g: Goal) {
    if (this.active?.goal.restock && g.maintenance?.kind === "food") {
      const w = this.adapter.snapshot();
      if (
        deferFoodTopUp(g, this.active.goal, w) &&
        !this.survival.wait(this.active.goal, w)
      )
        return;
    }
    // Legacy autonomy queues meals as goals. Yield at the pickup boundary
    // instead of stranding the drop. Stops and danger interrupt independently.
    if (
      (this.active?.goal.restock ||
        this.active?.goal.maintenance?.kind === "food") &&
      g.actor === "autonomy" &&
      g.intent.kind === "single" &&
      g.intent.skill === "eatFood" &&
      this.skills.isCollecting(this.active.goal.id)
    ) {
      this.active.deferredMeal = g;
      return;
    }
    this.interrupt("queued", "Preempted by higher priority");
  }
  private enqueue(g: Goal) {
    this.patrol.interruptInspection();
    if (g.actor !== "patrol") this.patrol.invalidate();
    this.goals.set(g.id, g);
    this.store.save(g);
    if (
      g.state === "queued" &&
      this.active &&
      !g.assistance &&
      !g.guide &&
      (!this.cfg.SELF_CARE ||
        !this.survival.wait(g, this.adapter.snapshot())) &&
      g.priority > this.active.goal.priority
    )
      this.preemptFor(g);
    this.wake();
    return g;
  }
  control(id: string, op: "pause" | "resume" | "cancel", reason?: string) {
    const g = this.goals.get(id);
    if (!g) throw Error("No active goal");
    if (g.guide && op !== "cancel")
      throw Error("带路只允许同行者本人暂停或继续，管理员可以取消行程");
    if (op === "resume" && g.legacyReview) throw Error(g.reason);
    if (op === "resume" && this.stopped) throw Error("Emergency stop latched");
    this.patrol.invalidate();
    if (g.maintenance && op === "resume" && this.patrol.mode() !== "active")
      throw Error("值守职责未启用");
    if (g.restock) {
      if (op !== "resume" || !this.restock.canResume(g))
        throw Error("请在补货规则中管理此批次");
      delete g.emergencyHold;
      this.state(g, "paused", "管理员已恢复，等待复查库存");
      this.restock.tick();
      return g;
    }
    const retry = op === "resume" && canRetryCollection(g);
    if (terminal(g.state) && !retry) throw Error("No active goal");
    if (
      (op === "cancel" &&
        (g.actionCheckpoint ||
          g.shelter?.pending ||
          this.store.ledger
            .pending(g.id)
            .some(
              (a) =>
                !(g.assistance?.kind === "follow" && a.kind === "aid.follow") &&
                !(g.guide && a.kind === "guide.move"),
            ) ||
          g.order?.attempted ||
          g.assistance?.attempted ||
          g.maintenance?.stage === "attempted" ||
          g.maintenance?.plan?.entries.some((e) => e.state === "pending"))) ||
      (op === "resume" && g.state !== "paused" && !retry) ||
      (op === "pause" &&
        !["running", "queued"].includes(g.state) &&
        !(g.state === "paused" && g.shelter?.waiting === "model") &&
        !waitingForReview(this, g))
    )
      throw Error("Invalid transition");
    if (op === "resume") delete g.emergencyHold;
    if (g.shelter?.review) g.shelter.review.automatic = false;
    if (retry && g.order) g.order.reserved = false;
    if (op === "pause" && g.shelter) {
      g.shelter.waiting = undefined;
      g.shelter.retryAt = undefined;
    }
    const state =
      op === "pause" ? "paused" : op === "cancel" ? "cancelled" : "queued";
    const why =
      reason ??
      {
        cancel: "管理员已取消",
        resume: "管理员已恢复",
        pause: "管理员已暂停",
      }[op];
    this.store.ledger.atomic(() => {
      if (op === "cancel" && g.assistance?.kind === "follow")
        this.store.ledger.interruptFollow(g.id);
      if (this.active?.goal === g && g.state === "running")
        this.interrupt(state, why);
      else this.state(g, state, why);
    });
    if (
      state === "queued" &&
      this.active &&
      !this.survival.wait(g, this.adapter.snapshot()) &&
      g.priority > this.active.goal.priority
    )
      this.preemptFor(g);
    this.wake();
    return g;
  }
  controlPatrol(op: "pause" | "resume" | "revoke") {
    if (this.stopped && op === "resume") throw Error("Emergency stop latched");
    this.patrol.setMode(op);
    if (op !== "resume") {
      this.farm.stop("值守职责已暂停或撤回");
      this.survival.cancel();
      for (const g of this.goals.values()) {
        if (
          g.shelter?.review?.automatic &&
          (g.state === "running" || g.state === "queued")
        ) {
          this.control(g.id, "pause", "值守授权已暂停或撤回，需人工恢复木屋");
        }
      }
    }
    this.guide.tick();
    for (const g of this.goals.values()) {
      if (
        !g.maintenance ||
        terminal(g.state) ||
        g.maintenance.policy !== this.cfg.patrol?.id
      )
        continue;
      if (op === "resume") {
        if (
          !g.emergencyHold &&
          g.state === "paused" &&
          g.reason === "值守职责已暂停"
        )
          this.state(g, "queued", "重新核验值守现场");
      } else if (op === "revoke" || g.state !== "paused") {
        const state =
          op === "revoke" &&
          g.maintenance.stage === "planned" &&
          !g.maintenance.plan?.entries.some((e) => e.state === "pending")
            ? "cancelled"
            : "paused";
        const why = op === "revoke" ? "值守授权已撤回" : "值守职责已暂停";
        if (this.active?.goal === g) this.interrupt(state, why);
        else this.state(g, state, why);
      }
    }
    this.wake();
    return this.patrol.view();
  }
  emergency() {
    this.stopped = true;
    this.farm.stop("全局急停");
    this.survival.cancel();
    this.patrol.invalidate();
    this.requests.abort();
    this.requests = new AbortController();
    this.store.set("emergency", true);
    this.holdExistingWork();
    this.adapter.stop();
    this.store.log("safety.stop", {});
  }
  private holdExistingWork() {
    for (const g of this.goals.values()) {
      if (terminal(g.state) || g.emergencyHold) continue;
      const canWake =
        g.restock ||
        waitingForReview(this, g) ||
        g.shelter?.waiting === "model" ||
        g.maintenance?.plan?.retryAt ||
        observationToRetry(g) ||
        g.reason === "Emergency stop" ||
        (g.maintenance && g.reason === "值守职责已暂停");
      if (g.state !== "queued" && g.state !== "running" && !canWake) continue;
      g.emergencyHold = true;
      if (this.active?.goal === g && g.state === "running")
        this.interrupt("paused", "Emergency stop");
      else this.state(g, "paused", "Emergency stop");
    }
  }
  reset() {
    this.stopped = false;
    this.lastUtility = Date.now();
    this.store.set("emergency", false);
    this.store.log("safety.reset", {});
    this.wake();
  }
  flagReceiptConflict(g: Goal) {
    if (!g.order?.receipt || g.state !== "succeeded") return;
    g.order.reserved = false;
    this.state(g, "paused", "待核对 · 入箱凭证与当前世界不一致");
  }
  private state(g: Goal, state: Status, why: string) {
    if (g.guide && (state === "queued" || state === "paused")) {
      // Consent is tied to one short joint outing. Never automatically walk
      // away from the player after a preemption, stop, or reconnect.
      state = "cancelled";
      why =
        why === "Danger detected"
          ? "附近有危险，已停下"
          : why === "Preempted by higher priority"
            ? "先处理更紧迫的工作，请稍后重新叫我带路"
            : "行程中断，需要你重新发起带路";
    }
    if (state === "queued") this.patrol.interruptInspection();
    if (state === "running") g.executionVersion = 8;
    g.state = state;
    g.reason = why;
    if (g.guide && terminal(state)) this.guide.ended(g);
    if (state === "paused" && g.shelter?.waiting)
      g.shelter.waitingSince = Date.now();
    this.store.save(g);
    this.store.log("goal." + state, { reason: why, steps: g.steps }, g.id);
    const shelterNotice =
      g.shelter &&
      ["paused", "succeeded", "cancelled", "failed"].includes(state)
        ? g.shelter
        : undefined;
    const noticeKey = state + ":" + why;
    if (shelterNotice?.lastNotice === noticeKey) return;
    if (shelterNotice) {
      shelterNotice.lastNotice = noticeKey;
      this.store.save(g);
    }
    if (
      (g.order || shelterNotice) &&
      !this.dialogue.ownsGoal(g) &&
      g.actor !== "autonomy"
    ) {
      const body = g.order
        ? { owner: g.order.owner, message: orderMessage(g) }
        : { owner: shelterNotice!.owner, message: shelterMessage(g) };
      const event = g.order ? "order.notification" : "shelter.notification";
      this.notifications = this.notifications
        .then(async () => {
          const result = await bridge(this.cfg, "notify", body);
          this.store.log(event, result, g.id);
        })
        .catch(() => {
          this.store.log(event, { status: "unavailable" }, g.id);
        });
    }
  }
  private interrupt(state: Status, msg: string) {
    const a = this.active;
    if (a?.goal.actor === "route-inspection") {
      a.controller.abort();
      this.patrol.interruptInspection();
      return;
    }
    if (a && a.goal.state === "running") {
      const j = a.goal.shelter;
      if (state === "queued" && j && interruptedReview(a.goal)) {
        // An interrupted scan still counts. A reconnect must not spin up
        // the same broad search over and over under one review ticket.
        j.waiting = "review";
        this.state(a.goal, "paused", reviewInterrupted);
      } else this.state(a.goal, state, msg);
      a.controller.abort();
      this.adapter.stop();
    }
  }
  private async recheckOrders() {
    const w = this.adapter.snapshot();
    if (!w.online || w.danger) return;
    for (const g of this.goals.values()) {
      if (
        this.stopped ||
        this.closed ||
        g.state !== "paused" ||
        g.emergencyHold ||
        g.world !== w.world ||
        (g.dimension && g.dimension !== w.dimension)
      )
        continue;
      const previous = g.reason;
      if (
        g.order &&
        previous.startsWith("等待原路口") &&
        this.skills.exploration &&
        this.skills.exploration.eligible(g.surveyTarget ?? g.order.chest.at) &&
        this.skills.idleFor(g.id)
      ) {
        this.state(g, "queued", "复查原补给路线");
        continue;
      }
      const retry = observationToRetry(g);
      let ready = retry === "danger";
      if (g.order && !g.order.attempted) {
        const o = g.order;
        let space: number | undefined;
        let needed = o.count;
        if (retry === "capacity" || (o.stockTarget && retry === "materials")) {
          const result = (await bridge(
            this.cfg,
            "capacity",
            { item: o.item, ...o.chest },
            this.requests.signal,
          )) as { status?: string; space?: number; stock?: number };
          space = result.space;
          if (o.stockTarget) {
            if (
              result.status !== "observed" ||
              typeof result.stock !== "number" ||
              !Number.isSafeInteger(result.stock) ||
              result.stock < 0
            )
              continue;
            needed = Math.max(0, o.stockTarget - result.stock);
          }
        }
        if (needed === 0) {
          ready = true;
        } else if (previous === "待交付 · 现货已由其他任务占用") {
          ready = needed !== o.count || !this.dialogue.stockReserved(g);
        } else if (retry === "capacity") {
          ready =
            typeof space === "number" &&
            space >= needed &&
            (w.inventory[o.item] ?? 0) >= needed;
        } else if (retry === "materials") {
          ready =
            (!g.dialogue?.fresh && (w.inventory[o.item] ?? 0) >= needed) ||
            (o.item === "stone_pickaxe"
              ? (w.inventory.cobblestone ?? 0) >= 3 ||
                !!orderCollectionSource(
                  this.adapter,
                  "cobblestone",
                  this.cfg.zone,
                  [],
                  (at) =>
                    !this.adapter.observedPath ||
                    !!this.adapter.observedPath(at, true),
                )
              : !!orderCollectionSource(
                  this.adapter,
                  o.item,
                  this.cfg.zone,
                  [],
                  (at) =>
                    !this.adapter.observedPath ||
                    !!this.adapter.observedPath(at, true),
                ));
        }
      }
      if (
        ready &&
        !this.closed &&
        !this.stopped &&
        g.state === "paused" &&
        !g.emergencyHold &&
        this.session.allowed() &&
        g.reason === previous &&
        this.adapter.snapshot().online
      )
        this.state(g, "queued", "现场条件已恢复，复查原任务");
    }
  }
  private candidates() {
    const w = this.adapter.snapshot();
    const all = [...this.goals.values()];
    const effectivePriority = (g: Goal) => {
      if (
        this.cfg.EXPERIMENT_RESTOCK_LIGHT &&
        g.maintenance?.kind === "light" &&
        all.some((other) => other.state === "queued" && other.restock)
      ) {
        return this.restockLight === g ? 26 : 15;
      }
      if (
        g.maintenance?.kind === "light" &&
        this.assistance.nearRoute(g.maintenance.check).approaching
      )
        return Math.max(g.priority, 30);
      return g.priority;
    };
    const { queue, waits } = selectWork(all, w, {
      urgentWaiting: this.assistance.urgentWaiting(),
      awaitingReceipt: this.assistance.awaitingReceipt(),
      urgent: (g) => !!this.assistance.urgent(g),
      priority: effectivePriority,
      awaitingDecision: (g) => this.dialogue.awaitingDecision(g),
      safetyWait: (g) => this.survival.wait(g, w),
    });
    if (!queue.length) {
      const issue = this.patrol.idleCandidate();
      if (issue) {
        const inspection: Goal = {
          id: issue.id,
          actor: "route-inspection",
          intent: { kind: "single", skill: "observeWorld", args: {} },
          text: issue.route,
          priority: -1,
          confirmed: true,
          state: "queued",
          steps: 0,
          elapsed: 0,
          created: issue.nextCheck,
          updated: issue.nextCheck,
          reason: issue.reason ?? "空闲复查原路段",
          world: w.world,
          dimension: w.dimension,
        };
        if (!this.survival.wait(inspection, w)) queue.push(inspection);
      }
    }
    const peers = queue.filter(
      (g) => effectivePriority(g) === effectivePriority(queue[0]),
    );
    const fingerprint = JSON.stringify([
      w.world,
      w.dimension,
      w.at,
      w.food,
      w.health,
      w.danger,
      w.inventory,
      w.hazards,
      w.entities.filter((e) =>
        peers.some((g) => g.assistance?.player === e.name),
      ),
      this.session.players().map((p) => [p.uuid, p.session]),
      this.stopped,
      this.patrol.mode(),
      this.store.ledger.scope,
      w.blocks.filter((b) =>
        peers.some(
          (g) =>
            g.order?.item === b.name ||
            (g.restock && b.name === "oak_log") ||
            ((g.maintenance || g.shelter || g.intent.kind === "obtain") &&
              b.name !== "air"),
        ),
      ),
      this.store.get("disabled", []),
      peers.map((g) => [
        g.id,
        g.updated,
        g.state,
        g.order?.reserved,
        g.maintenance?.stage,
        g.restock?.allocated,
      ]),
    ]);
    return { queue, peers, fingerprint, waits };
  }
  workView() {
    const { queue, waits } = this.candidates();
    return {
      eligible: queue.map((g) => ({
        id: g.id,
        priority: g.priority,
        actor: g.actor,
      })),
      waiting: waits,
    };
  }
  // The bridge owns no game controls. A handoff uses the same exclusive slot
  // as eating, claiming from the chest and normal duty dispatch.
  async requestHandoff(input: HandoffRequest) {
    if (
      this.farm.exclusive ||
      this.pending ||
      this.active ||
      this.legacyReview ||
      this.closed ||
      this.stopped
    )
      return busy;
    const exchange = this.handoffs.handle(input);
    this.pending = exchange.then(
      () => {},
      () => {},
    );
    try {
      return await exchange;
    } finally {
      this.pending = undefined;
      if (this.wakeAgain || input.phase === "confirm") {
        this.wakeAgain = false;
        this.wake();
      }
    }
  }
  private wake() {
    if (
      this.legacyReview ||
      this.closed ||
      this.stopped ||
      !this.session.allowed()
    )
      return;
    if (this.pending) {
      this.wakeAgain = true;
      return;
    }
    this.pending = Promise.resolve()
      .then(async () => {
        while (!this.closed && !this.stopped && this.session.allowed()) {
          const w = this.adapter.snapshot();
          if (!w.online) break;
          if (this.cfg.SELF_CARE && (await this.survival.advance(w))) continue;
          if (
            this.closed ||
            this.stopped ||
            !this.session.allowed() ||
            this.garden.held
          )
            break;
          if (this.cfg.EXPERIMENT_RESTOCK_LIGHT)
            await this.restock.syncForDispatch();
          const choice = this.candidates(),
            queue = choice.queue;
          if (!queue.length && !this.stopped && !this.closed) {
            const review = beginReview(this, this.adapter.snapshot());
            if (review) {
              this.state(review, "queued", "原单限次复勘");
              this.store.log("camp.review", review.shelter.review, review.id);
              // Let presence checks and player input run between the wake-up
              // probe and the next dispatch. The queue is rebuilt on return.
              await yieldTurn();
              continue;
            }
          }
          const g = await this.patrol.chooseWork(queue, choice.peers, () =>
            this.candidates(),
          );

          if (
            !g ||
            g.state !== "queued" ||
            g.emergencyHold ||
            this.survival.wait(g, this.adapter.snapshot()) ||
            this.closed ||
            this.stopped ||
            !this.session.allowed() ||
            !this.adapter.snapshot().online
          )
            break;
          this.store.log(
            "work.dispatch",
            {
              actor: g.actor,
              selected: g.id,
              eligible: queue.map((v) => v.id),
              waiting: choice.waits,
            },
            g.id,
          );
          if (g.order) g.order.reserved = true;
          this.survival.resume(g);
          this.restockLight = undefined;
          await this.execute(g, this.adapter.snapshot());
        }
      })
      .catch((e) => this.store.log("scheduler.error", reason(e)))
      .finally(() => {
        this.pending = undefined;
        if (this.wakeAgain) {
          this.wakeAgain = false;
          this.wake();
        }
      });
  }
  private async execute(g: Goal, w: World) {
    const controller = new AbortController();
    this.active = { goal: g, controller };
    try {
      if (g.guide) {
        await this.guide.execute(g, controller.signal, (goal, status, why) =>
          this.state(goal, status, why),
        );
        return;
      }
      if (g.actor === "route-inspection") {
        await this.patrol.inspectIdle(controller.signal, g.id);
        return;
      }
      if (!g.actionCheckpoint && !g.maintenance && !g.shelter) {
        const review = this.skills.reviewInterrupted(g.id);
        if (review) {
          this.state(g, "paused", review);
          return;
        }
      }
      if (g.assistance) {
        await this.assistance.execute(
          g,
          controller.signal,
          (goal, status, why) => this.state(goal, status, why),
        );
        return;
      }
      if (g.maintenance) {
        await this.patrol.execute(g, controller.signal, (goal, status, why) =>
          this.state(goal, status, why),
        );
        return;
      }
      if (g.restock) {
        await this.restock.execute(
          g,
          controller.signal,
          this.cfg.EXPERIMENT_RESTOCK_LIGHT
            ? async (stock, signal) => {
                const light = await this.patrol.lightBeforeRestock(
                  stock,
                  signal,
                );
                signal.throwIfAborted();
                if (light) this.restockLight = light;
                if (light || stock === 0)
                  this.store.log(
                    "patrol.restockChoice",
                    {
                      stock,
                      first: light ? "light" : "restock",
                      light: light?.id,
                    },
                    g.id,
                  );
                return !!light;
              }
            : undefined,
          () => this.active?.deferredMeal?.state === "queued",
        );
        return;
      }
      if (g.shelter) {
        if (g.shelter.review?.automatic && !reviewAuthorized(this, g)) {
          this.state(g, "paused", "复勘授权已变化，需人工恢复木屋");
          return;
        }
        await executeShelter(this, g, controller.signal, (state, why) =>
          this.state(g, state, why),
        );
        return;
      }
      await executeGoal(
        {
          dialogue: this.dialogue,
          patrol: this.patrol,
          cfg: this.cfg,
          adapter: this.adapter,
          store: this.store,
          skills: this.skills,
          library: this.library,
          emergency: () => this.emergency(),
          state: (goal, state, why) => this.state(goal, state, why),
          yieldOrder: () => this.assistance.urgentWaiting(),
        },
        g,
        w,
        controller.signal,
      );
    } finally {
      this.active = undefined;
    }
  }
  private autonomy() {
    if (
      (!this.cfg.AUTONOMY &&
        !this.cfg.pilot &&
        (!this.cfg.patrol || this.patrol.mode() !== "active")) ||
      this.stopped ||
      this.closed
    )
      return;
    const w = this.adapter.snapshot();
    if (!w.online) return;
    const all = [...this.goals.values()];
    const eat =
      !this.cfg.SELF_CARE &&
      w.food < 20 &&
      (w.food < 14 || w.health < 16) &&
      foods.some((k) => edibleCount(w, k) > 0);
    if (
      eat &&
      !all.some(
        (g) =>
          !terminal(g.state) &&
          g.intent.kind === "single" &&
          g.intent.skill === "eatFood",
      )
    ) {
      void this.submit("值守 · 进食恢复", {
        actor: "autonomy",
        intent: { kind: "single", skill: "eatFood", args: {} },
        priority: 100,
      }).catch((e) => this.store.log("autonomy.rejected", reason(e)));
      return;
    }
    if (
      this.cfg.pilot &&
      this.cfg.shelter &&
      !w.danger &&
      !all.some((g) => !terminal(g.state)) &&
      !all.some(
        (g) => g.shelter && g.actor === "autonomy" && g.state === "succeeded",
      )
    ) {
      const key = "pilot.shelter/" + this.cfg.pilot.version;
      if (!this.store.get(key, false)) {
        this.store.ledger.atomic(() => {
          const shelter = this.submitShelter(
            "在授权出生圈内自主选址建一座安全木屋",
            campOwner,
            "autonomy",
          );
          this.store.set(key, shelter.id);
        });
      }
      return;
    }
    if (
      this.cfg.patrol ||
      !this.cfg.AUTONOMY ||
      Date.now() - this.lastUtility < 30000
    )
      return;
    const busy = all.some(blocksIdleWork);
    const candidate = chooseAutonomy(
      w,
      this.adapter,
      this.cfg.zone,
      this.store.memories(w.world, w.dimension, w.at),
      busy,
    );
    if (candidate) {
      this.lastUtility = Date.now();
      const target = candidate.intent;
      void this.submit(
        "自主任务 " + (target.kind === "single" ? target.skill : target.kind),
        {
          intent: target,
          actor: "autonomy",
          confirmed: !!this.cfg.zone,
          priority: candidate.priority,
        },
      ).catch((e) => this.store.log("autonomy.rejected", reason(e)));
    }
  }
}
