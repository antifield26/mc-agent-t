import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import {
  distance,
  same,
  terminal,
  type Action,
  type Goal,
  type Pos,
  type Status,
} from "../contracts.ts";
import {
  GuideMap,
  guideAccess,
  guideCost,
  guideKey,
  guideLimits,
  routeCost,
  type GuideDestination,
} from "../cognition/guide-path.ts";
import {
  forgetRoute,
  lastRoute,
  rememberRoute,
} from "../memory/guide-routes.ts";
import type { PlaceScene } from "../cognition/places.ts";
import type { Place } from "./places.ts";
import { sendPrivateNotice } from "./private-notices.ts";
import { DispatchDeferred } from "./skills.ts";
import type { Scheduler } from "./scheduler.ts";
import type { Presence } from "./session.ts";
import { walkingAuthority, type Crossing } from "../memory/roads.ts";
import { RoadChanged, type RoadView } from "./spatial.ts";

type Speaker = {
  owner: string;
  session: string;
  requestId: string;
  issuedAt?: number;
  text?: string;
  scene?: PlaceScene;
};
type Command = "wait" | "resume" | "stop" | "status" | "history" | "route";
export type GuideTrip = {
  world: string;
  owner: string;
  session: string;
  authority: string;
  spawnProtection?: number;
  requestId: string;
  issuedAt: number;
  place: Place;
  expires: number;
  acknowledged: boolean;
  trail: Pos[];
  walked: number;
  reused: number;
  shared?: number;
  transferred?: number;
  reroutes: number;
  waiting?: { since: number; reason: "asked" | "gap" | "arrival" };
  notice?: { id: string; text: string };
  arrival?: { at: number; player: Pos; worker: Pos };
};

const title = (p: Place) => p.alias ?? p.label;
const destination = (p: Place): GuideDestination => ({
  at: p.at,
  kind: p.key.startsWith("chest/")
    ? "chest"
    : p.key.startsWith("point/") && p.label.startsWith("准星所指")
      ? "block"
      : "feet",
});
const display = (p: Place) =>
  "「" +
  title(p) +
  "」" +
  (!p.alias && p.key.startsWith("point/") ? "" : " (" + guideKey(p.at) + ")");
type Transition = (g: Goal, state: Status, reason: string) => void;
type Guided = Goal & { guide: GuideTrip };

export class Guide {
  private readonly host: Scheduler;
  private readonly enqueue: (trip: GuideTrip) => void;

  constructor(host: Scheduler, enqueue: (trip: GuideTrip) => void) {
    this.host = host;
    this.enqueue = enqueue;
  }
  private get authority() {
    return walkingAuthority(this.host.cfg);
  }

  private active() {
    return [...this.host.goals.values()].find(
      (g): g is Guided => !!g.guide && !terminal(g.state),
    );
  }
  departureSession(requestId: string) {
    const g = this.active();
    if (g?.guide.requestId === requestId) return g.guide.session;
  }
  busy() {
    return !!this.active();
  }
  private map(hazards: Pos[], radius?: number) {
    const { cfg, adapter } = this.host;
    return new GuideMap(
      adapter,
      cfg.patrol!.zone,
      cfg.pilot?.protected ?? [],
      hazards,
      guideAccess(cfg, radius),
    );
  }
  private enabled() {
    const h = this.host;
    return (
      h.cfg.sessionMode === "dynamic" &&
      h.cfg.patrol?.world === h.cfg.world &&
      h.cfg.patrol.assistance?.follow &&
      h.patrol.mode() === "active" &&
      !h.stopped &&
      h.session.allowed()
    );
  }
  private member(trip: GuideTrip, sample: Presence | undefined) {
    if (
      !sample?.worker ||
      !sample.workerAt ||
      !this.enabled() ||
      sample.world !== trip.world ||
      sample.workerDimension !== trip.place.dimension ||
      sample.spawn?.protectionRadius !== trip.spawnProtection ||
      trip.authority !== this.authority ||
      Date.now() >= trip.expires
    )
      return;
    return sample.players.find(
      (p) =>
        p.uuid === trip.owner &&
        p.session === trip.session &&
        p.dimension === trip.place.dimension,
    );
  }

  private stopKey(u: Speaker) {
    return "guide.stop/" + JSON.stringify([this.host.cfg.world, u.owner]);
  }
  superseded(u: Speaker) {
    const stop = this.host.store.get<{ session: string; time: number } | null>(
      this.stopKey(u),
      null,
    );
    return (
      !!stop && stop.session === u.session && stop.time >= (u.issuedAt ?? 0)
    );
  }
  refusal(u: Speaker) {
    const h = this.host;
    if (!this.enabled()) return "现在没有启用营地随行协助。";
    if (h.store.get<string[]>("disabled", []).includes("moveTo"))
      return "管理员已停用移动能力，暂时不能带路。";
    if (this.superseded(u))
      return "已收到你的停止请求，先前的带路请求没有执行。";
    if (
      !u.issuedAt ||
      u.issuedAt > Date.now() + 1000 ||
      Date.now() - u.issuedAt > guideLimits.requestAge ||
      !u.scene ||
      u.scene.world !== h.cfg.world
    )
      return "这次带路请求的现场已过期，请在我身边重新说一次。";
  }
  request(u: Speaker, place: Place) {
    const refusal = this.refusal(u);
    if (refusal) return refusal;
    if (!u.issuedAt || u.scene?.dimension !== place.dimension)
      return "这次带路请求的维度不符。";
    const h = this.host,
      w = h.adapter.snapshot();
    const sample = h.session.placeWitness();
    const player = sample?.players.find(
      (p) =>
        p.uuid === u.owner &&
        p.session === u.session &&
        p.dimension === place.dimension,
    );
    if (
      !sample ||
      !player ||
      sample.dimension !== place.dimension ||
      sample.world !== h.cfg.world ||
      !w.online ||
      w.world !== h.cfg.world ||
      w.dimension !== place.dimension ||
      h.cfg.patrol?.zone.dimension !== place.dimension ||
      !same(w.at, sample.at) ||
      distance(sample.at, player.at) > guideLimits.lead
    )
      return "请在本次登录中靠近我，站到四格以内再叫我带路。";
    if (this.busy()) return "我正在带路。等这一趟结束后再出发吧。";
    if (
      [...h.goals.values()].some(
        (g) => !terminal(g.state) && g.assistance?.kind === "follow",
      )
    )
      return "我正在随行。等这一趟结束后再叫我带路吧。";
    const map = this.map(w.hazards, sample.spawn?.protectionRadius);
    if (
      !map.targetAllowed(destination(place)) ||
      !map.allowed(sample.at) ||
      !map.allowed(player.at)
    )
      return "这个地点或出发位置在可带路的授权范围外。";
    if (
      w.danger ||
      !map.walkable(sample.at) ||
      !map.route(player.at, [sample.at], 6)
    )
      return "脚下或附近还不安全，暂时不能带路。";
    if (
      guideCost(sample.at, place.at) >
      guideLimits.distance + (destination(place).kind === "feet" ? 0 : 1)
    )
      return "这个地点超出单趟 48 格的带路范围。";
    if ([...h.goals.values()].filter((g) => !terminal(g.state)).length >= 64)
      return "手头的待办已满，稍后再来找我吧。";
    const trip: GuideTrip = {
      world: h.cfg.world,
      owner: u.owner,
      session: u.session,
      authority: this.authority,
      spawnProtection: sample.spawn?.protectionRadius,
      requestId: u.requestId,
      issuedAt: u.issuedAt,
      place,
      expires: Date.now() + guideLimits.duration,
      trail: [sample.at],
      acknowledged: false,
      walked: 0,
      reused: 0,
      reroutes: 0,
    };
    this.enqueue(trip);
    return (
      "我来带你去" +
      display(place) +
      "。请跟紧我，落后时我会等你。说「停止带路」就能结束。"
    );
  }

  private own(u: Speaker) {
    const g = this.active();
    return g &&
      g.guide.owner === u.owner &&
      g.guide.session === u.session &&
      g.guide.world === u.scene?.world &&
      g.guide.place.dimension === u.scene.dimension
      ? g
      : undefined;
  }
  context(u: Speaker) {
    const g = this.own(u);
    return (
      g && {
        destination: title(g.guide.place),
        walked: g.guide.walked,
        waiting: g.guide.waiting?.reason,
        state: g.state,
      }
    );
  }
  quickControl(u: Speaker & { text: string }) {
    const key = u.text.trim().replace(/[。！!]+$/u, "");
    if (key === "停止带路" || key === "不用带路了") {
      return this.control(u, "stop");
    }
    if (!this.own(u)) return;
    if (/^(等我|等我一下|暂停带路)$/u.test(key)) return this.control(u, "wait");
    if (key === "继续带路") return this.control(u, "resume");
  }
  control(u: Speaker, operation: Command, name?: string) {
    const h = this.host;
    if (operation === "history" || operation === "route") {
      const trips = [...h.goals.values()]
        .filter(
          (g): g is Guided =>
            !!g.guide &&
            terminal(g.state) &&
            g.guide.owner === u.owner &&
            g.guide.world === u.scene?.world &&
            g.guide.place.dimension === u.scene.dimension,
        )
        .sort((a, b) => b.created - a.created);
      // A local, exact reference to one of this player's past destinations
      // still works when the model only classified the question as history.
      const mentions = new Set(
        trips
          .map((g) => title(g.guide.place))
          .filter((label) => u.text?.includes(label)),
      );
      const policy = h.cfg.patrol;
      const named =
        operation === "route" &&
        policy?.world === u.scene?.world &&
        policy &&
        policy.zone.dimension === u.scene?.dimension
          ? policy.routes.filter((r) => u.text?.includes(r.name))
          : [];
      if (named.length > 1) return "你指的是哪一段通路？请说一个路名。";
      if (named.length === 1) mentions.add(named[0].name);
      if (!name && mentions.size > 1)
        return "你想问哪一次带路？请说一个目的地。";
      const requested = name ?? [...mentions][0];
      const last = trips.find(
        (g) =>
          !requested ||
          title(g.guide.place) === requested ||
          g.guide.place.label === requested ||
          (requested === "共用箱" && g.guide.place.key.startsWith("chest/")),
      );
      if (
        !last &&
        named.length === 1 &&
        named[0].name === requested &&
        !h.stopped &&
        h.session.allowed() &&
        u.scene
      ) {
        // A model can classify a named public path as a question about a
        // previous walk. Only use a literal name in the speaker's utterance.
        const finding = h.skills.spatial?.describe(
          "route/" + requested,
          u.scene.dimension,
        );
        if (finding)
          return "没有找到我带你去「" + requested + "」的记录。" + finding;
      }
      if (!last)
        return name
          ? "没有找到我带你去这处地点的记录。"
          : "在这里还没有我给你带路的记录。";
      if (operation === "route")
        return last.state === "succeeded" && last.guide.arrival
          ? this.conditions(u, last.guide)
          : "上次去「" +
              title(last.guide.place) +
              "」没有核实双方到达，不能确认全程。";
      return "上次去" + display(last.guide.place) + "，" + this.summary(last);
    }
    const g = this.own(u);
    if (g && u.issuedAt !== undefined && u.issuedAt < g.guide.issuedAt)
      return "这条消息早于当前行程，没有改动这次带路。";
    if (operation === "stop" && !this.superseded(u)) {
      h.store.set(this.stopKey(u), {
        session: u.session,
        time: u.issuedAt ?? Date.now(),
      });
      h.store.db
        .prepare(
          "DELETE FROM place_choices WHERE world=? AND owner=? AND session=? AND json_extract(choice,'$.decision.action')='guide'",
        )
        .run(h.cfg.world, u.owner, u.session);
    }
    if (!g) return "本次登录里没有正在给你带路的行程。";
    const t = g.guide;
    if (
      operation !== "stop" &&
      (Date.now() >= t.expires ||
        (t.waiting && Date.now() - t.waiting.since >= guideLimits.wait))
    ) {
      this.tick();
      return "这一趟已经超时，请重新叫我带路。";
    }
    if (operation === "status")
      return (
        "目的地是" +
        display(t.place) +
        "，已走 " +
        t.walked +
        " 格。" +
        (t.waiting
          ? "我在等你。"
          : g.state === "running"
            ? "正在带路。"
            : "正在等候出发。")
      );
    if (operation === "stop") {
      h.control(g.id, "cancel", "你叫停了这一趟");
      delete t.notice;
      h.store.save(g);
      return "已停止带路。";
    }
    if (operation === "wait") {
      t.waiting = { reason: "asked", since: t.waiting?.since ?? Date.now() };
      delete t.notice;
      h.store.save(g);
      const left =
        Math.min(t.expires, t.waiting.since + guideLimits.wait) - Date.now();
      return (
        "好，我在这里等你。请在 " +
        Math.max(0, Math.floor(left / 1000)) +
        " 秒内说「继续带路」。"
      );
    }
    if (t.waiting?.reason === "asked") {
      delete t.waiting;
      h.store.save(g);
    }
    return "等你跟上，我就继续带你去" + display(t.place) + "。";
  }

  private conditions(u: Speaker, t: GuideTrip) {
    const h = this.host,
      w = h.adapter.snapshot(),
      sample = h.session.placeWitness();
    const view = h.skills.spatial?.view(w, "guide", guideLimits.distance);
    if (
      !view ||
      !sample ||
      !this.enabled() ||
      t.authority !== this.authority ||
      t.spawnProtection !== sample.spawn?.protectionRadius ||
      w.world !== t.world ||
      w.dimension !== t.place.dimension ||
      !sample.players.some(
        (p) =>
          p.uuid === u.owner &&
          p.session === u.session &&
          p.dimension === w.dimension,
      )
    )
      return "现场或授权已变化，暂时不能核实上次那条路。";
    if (t.trail.length < 2) return "上次已经在目的地附近，没有实走路段。";
    const prefix = "上次去「" + title(t.place) + "」的路，";
    if (w.danger) return prefix + "附近有危险，现在先别走。";
    let unknown = false,
      recheck = false,
      oldBlock = false;
    for (let i = 1; i < t.trail.length; i++) {
      const from = t.trail[i - 1],
        to = t.trail[i];
      if (distance(w.at, from) > 48 || distance(w.at, to) > 48) {
        unknown = true;
        continue;
      }
      const { edge, passage } = view.check(from, to);
      switch (passage.state) {
        case "unknown":
          unknown = true;
          if (edge?.state === "blocked") oldBlock = true;
          break;
        case "restricted":
          return prefix + "现在超出了通行范围。";
        case "danger":
          return prefix + "附近有危险，现在先别走。";
        case "support":
          return prefix + "现在有一段脚下缺少可靠支撑，不能按原路走。";
        case "clearance":
          return prefix + "现在有一段头顶空间不足，不能按原路走。";
        case "obstruction":
          return prefix + "现在有一段被挡住了，不能按原路走。";
        case "clear":
          if (edge?.state === "recheck") recheck = true;
      }
    }
    if (unknown)
      return (
        prefix +
        (oldBlock ? "上回看到有一段不通，" : "上次我们走通过，") +
        "现在看不全，无法确认全程。"
      );
    if (
      !view.map
        .landings(destination(t.place))
        .some((p) => same(p, t.trail.at(-1)!))
    )
      return prefix + "现在还不能确认原来的落脚点。";
    if (recheck) return prefix + "路面有过变化，现在看起来能走，还没重新走通。";
    return (
      prefix + "现在逐段看过，路面和净空都符合通行条件。出发后我会每步再查。"
    );
  }

  private summary(g: Guided) {
    const t = g.guide;
    const result =
      t.arrival && g.state === "succeeded" ? "我们都到了" : g.reason;
    return (
      result +
      "。这趟走了 " +
      t.walked +
      " 格" +
      (t.reused ? "，沿上次走通的路走了 " + t.reused + " 步" : "") +
      (t.shared ? "，沿熟悉的公共路段走了 " + t.shared + " 步" : "") +
      (t.reroutes ? "，途中改道 " + t.reroutes + " 次" : "") +
      "。"
    );
  }

  ended(goal: Goal) {
    const t = goal.guide;
    if (!t) return;
    this.host.store.ledger.interruptGuide(goal.id);
    // A cancelled departure cannot be replayed on another login. Keep the
    // original text for audit, distinguish superseded (-1) from delivered (1).
    if (!t.acknowledged)
      this.host.store.db
        .prepare(
          "UPDATE dialogue_turns SET delivered=-1 WHERE id=? AND owner=? AND world=? AND delivered=0",
        )
        .run(t.requestId, t.owner, t.world);
    t.notice = {
      id: randomUUID(),
      text:
        "去" +
        display(t.place) +
        "的带路已结束。" +
        this.summary(goal as Guided),
    };
    delete t.waiting;
  }

  tick() {
    const g = this.active();
    if (!g) return;
    const t = g.guide,
      h = this.host;
    const w = h.adapter.snapshot();
    let reason: string | undefined;
    if (Date.now() >= t.expires) reason = "这一趟已到 90 秒上限";
    else if (t.waiting && Date.now() - t.waiting.since >= guideLimits.wait)
      reason = "等了三十秒，先停在这里";
    else if (
      !this.enabled() ||
      t.authority !== this.authority ||
      !w.online ||
      w.world !== t.world ||
      w.dimension !== t.place.dimension ||
      !h.session
        .players()
        .some(
          (p) =>
            p.uuid === t.owner &&
            p.session === t.session &&
            p.dimension === t.place.dimension,
        )
    )
      reason = "原登录会话、现场或协助授权已失效";
    else if (w.danger) reason = "附近有危险，已停下";
    else if (h.assistance.urgentWaiting())
      reason = "先处理紧迫协助，请稍后重新叫我带路";
    else if (h.store.get<string[]>("disabled", []).includes("moveTo"))
      reason = "管理员已停用移动能力";
    if (reason) h.control(g.id, "cancel", reason);
  }

  // Validate against the fresh reply obtained inside the skill lock, immediately
  // before dispatch. A bystander keeping the server awake cannot replace the owner.
  checkStep(g: Goal, action: Action, sample: Presence | undefined) {
    const t = g.guide!;
    const player = this.member(t, sample);
    const w = this.host.adapter.snapshot();
    const map = this.map(w.hazards, sample?.spawn?.protectionRadius);
    if (
      !player ||
      !sample?.workerAt ||
      g.state !== "running" ||
      !t.acknowledged ||
      !w.online ||
      w.danger ||
      w.world !== t.world ||
      w.dimension !== t.place.dimension ||
      this.host.assistance.urgentWaiting() ||
      this.host.store.get<string[]>("disabled", []).includes("moveTo") ||
      !map.targetAllowed(destination(t.place)) ||
      !map.allowed(player.at) ||
      !same(sample.workerAt, w.at) ||
      !same(w.at, t.trail.at(-1)!) ||
      action.id !== "moveTo" ||
      !action.args.exact ||
      !action.args.adjacentOnly ||
      guideCost(w.at, action.args.at) + t.walked > guideLimits.distance
    )
      throw Error("带路现场已变化");
    if (!map.step(w.at, action.args.at))
      throw new RoadChanged("下一格通行条件已变化");
    // route() checks the companion's footing too. A player jumping up a
    // step may briefly be airborne. Hold the motion ticket until they land.
    if (
      t.waiting ||
      distance(action.args.at, player.at) > guideLimits.lead ||
      !map.route(player.at, [action.args.at], 6)
    )
      throw new WaitForPlayer("等待同行者落稳并跟上");
  }

  private wait(g: Guided, reason: "arrival" | "gap") {
    const t = g.guide;
    if (t.waiting) return;
    t.waiting = { reason, since: Date.now() };
    t.notice = {
      id: randomUUID(),
      text:
        reason === "arrival"
          ? "我到" + display(t.place) + "附近了，在这里等你跟上。"
          : "我停在 (" + guideKey(t.trail.at(-1)!) + ") 等你，靠近后继续走。",
    };
    this.host.store.save(g);
    this.host.store.log("guide.wait", t.waiting, g.id);
  }

  private arrive(
    g: Guided,
    player: Pos,
    worker: Pos,
    state: Transition,
    view: RoadView | undefined,
    steps: Crossing[],
  ) {
    const t = g.guide,
      h = this.host;
    h.store.ledger.atomic(() => {
      t.arrival = { at: Date.now(), player, worker };
      rememberRoute(h.store, t, t.arrival.at);
      // A player naming a private point "共用箱" is insufficient.
      const publicTarget =
        (t.place.key.startsWith("chest/") &&
          h.cfg.chest &&
          same(t.place.at, h.cfg.chest.at)) ||
        h.cfg.patrol?.routes.some(
          (r) =>
            r.name === t.place.route &&
            r.points.some((p) => same(p, t.place.at)),
        );
      const spatial = h.skills.spatial;
      if (
        spatial &&
        view &&
        publicTarget &&
        !t.place.alias &&
        steps.length === t.trail.length - 1
      )
        spatial.publish(
          view,
          spatial.publicApproach(t.trail[0], t.place.at, steps),
        );
      h.places.recordGuidedVisit(t.owner, t.place, t.arrival.at);
      h.store.log("guide.arrived", t.arrival, g.id);
      state(g, "succeeded", "双方已在同一现场到达");
    });
  }

  async execute(goal: Goal, parent: AbortSignal, state: Transition) {
    const g = goal as Guided,
      t = g.guide,
      h = this.host;
    const signal = AbortSignal.any([
      parent,
      AbortSignal.timeout(Math.max(1, t.expires - Date.now())),
    ]);
    state(g, "running", "带路中");
    let route = lastRoute(h.store, t, h.goals.values());
    let learned = !!route;
    let vetoes = 0;
    const steps: Crossing[] = [];
    if (route) route = route.slice(g.steps);
    try {
      while (g.state === "running") {
        signal.throwIfAborted();
        const sample = await h.session.confirm(signal);
        signal.throwIfAborted();
        const player = this.member(t, sample);
        const w = h.adapter.snapshot(),
          from = w.at;
        if (w.danger) return state(g, "cancelled", "附近有危险，已停下");
        if (
          !sample?.workerAt ||
          !player ||
          !w.online ||
          w.world !== t.world ||
          w.dimension !== t.place.dimension ||
          !same(from, t.trail.at(-1)!)
        )
          return state(g, "cancelled", "双方位置、会话或授权发生变化");
        if (!same(sample.workerAt, from)) {
          await delay(180, undefined, { signal });
          continue;
        }
        const view = h.skills.spatial?.view(
          w,
          "guide",
          guideLimits.distance - t.walked,
        );
        const map =
            view?.map ?? this.map(w.hazards, sample.spawn?.protectionRadius),
          ends = map.landings(destination(t.place));
        if (!map.walkable(from) || !map.allowed(player.at))
          return state(g, "cancelled", "已经离开可带路的安全范围");
        if (t.waiting && Date.now() - t.waiting.since >= guideLimits.wait)
          return state(g, "cancelled", "等了三十秒，先停在这里");
        const reached = ends.some((p) => same(from, p));
        const together =
          distance(player.at, from) <= guideLimits.regroup &&
          !!map.route(player.at, [from], 3);
        if (
          reached &&
          together &&
          distance(player.at, t.place.at) <= guideLimits.regroup
        )
          return this.arrive(g, player.at, from, state, view, steps);
        if (
          reached ||
          (t.waiting && (t.waiting.reason === "asked" || !together))
        ) {
          this.wait(g, reached ? "arrival" : "gap");
          await delay(300, undefined, { signal });
          continue;
        }
        if (t.waiting) {
          delete t.waiting;
          delete t.notice;
          h.store.save(g);
        }
        const left = guideLimits.distance - t.walked;
        if (
          route &&
          (route.length < 2 ||
            !same(route[0], from) ||
            !ends.some((end) => same(end, route!.at(-1)!)) ||
            routeCost(route) > left ||
            (view
              ? learned
                ? !view.intact(route)
                : route.some(
                    (p, i) =>
                      i > 0 &&
                      view.check(route![i - 1], p).passage.state !== "clear",
                  )
              : !map.step(from, route[1])))
        ) {
          if (learned) forgetRoute(h.store, t);
          learned = false;
          route = undefined;
          t.reroutes++;
          h.store.log("guide.replan", { at: from, remaining: left }, g.id);
        }
        if (learned && route && !g.steps) {
          const shorter = map.route(
            from,
            ends,
            routeCost(route) - 1,
            view?.preference,
          );
          if (shorter) {
            route = shorter;
            learned = false;
            h.store.log(
              "guide.shorter",
              { at: from, cost: routeCost(shorter) },
              g.id,
            );
          }
        }
        route ??= map.route(from, ends, left, view?.preference);
        if (!route || route.length < 2)
          return state(
            g,
            "cancelled",
            "在剩余额度内找不到已确认可走的路，停在 (" + guideKey(from) + ")",
          );
        const next = route[1];
        if (
          distance(player.at, next) > guideLimits.lead ||
          !map.route(player.at, [next], 6)
        ) {
          this.wait(g, "gap");
          await delay(300, undefined, { signal });
          continue;
        }
        try {
          const verified = await h.skills.walk(
            from,
            next,
            signal,
            g.id,
            view,
            !learned,
          );
          if (verified) {
            steps.push(verified);
            if (verified.hint) {
              t.shared = (t.shared ?? 0) + 1;
              if (verified.hint !== "guide")
                t.transferred = (t.transferred ?? 0) + 1;
            }
          }
        } catch (e) {
          // An obstacle can appear between planning and the last presence
          // read. No motion ticket was issued. Resample before retrying.
          if (e instanceof RoadChanged && ++vetoes <= 3) {
            await delay(100, undefined, { signal });
            continue;
          }
          if (e instanceof WaitForPlayer) {
            this.wait(g, "gap");
            continue;
          }
          throw e;
        }
        signal.throwIfAborted();
        if (!same(h.adapter.snapshot().at, next))
          return state(g, "cancelled", "未能核实上一步的位置");
        t.trail.push(next);
        vetoes = 0;
        t.walked += guideCost(from, next);
        if (learned) t.reused++;
        g.steps++;
        g.elapsed = Date.now() - g.created;
        route.shift();
        h.store.save(g);
      }
    } catch {
      if (g.state === "running")
        state(
          g,
          "cancelled",
          signal.aborted
            ? "这一趟已到时间上限"
            : "带路现场或通行条件变化，已停下",
        );
    }
  }

  async flush(signal: AbortSignal) {
    const h = this.host;
    for (const g of h.goals.values()) {
      const t = g.guide;
      if (!t || t.world !== h.cfg.world) continue;
      if (!t.acknowledged && !terminal(g.state)) {
        if (
          h.store.db
            .prepare(
              "SELECT delivered FROM dialogue_turns WHERE id=? AND owner=? AND world=?",
            )
            .get(t.requestId, t.owner, t.world)?.delivered === 1
        ) {
          t.acknowledged = true;
          h.store.save(g);
        }
      }
      const notice = t.notice;
      if (
        !notice ||
        !h.session
          .players()
          .some(
            (p) =>
              p.uuid === t.owner &&
              (terminal(g.state) ||
                (p.session === t.session && p.dimension === t.place.dimension)),
          )
      )
        continue;
      const sent = await sendPrivateNotice(
        h,
        t.owner,
        notice.text,
        "guide",
        notice.id,
        signal,
        terminal(g.state) ? undefined : t.session,
      );
      if (sent && t.notice === notice) {
        delete t.notice;
        h.store.save(g);
      }
    }
  }
}

class WaitForPlayer extends DispatchDeferred {}
