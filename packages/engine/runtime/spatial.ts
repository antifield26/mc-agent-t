import {
  GuideMap,
  guideAccess,
  guideCost,
  type Passage,
} from "../cognition/guide-path.ts";
import type { Config } from "../config.ts";
import {
  distance,
  inside,
  same,
  type MinecraftAdapter,
  type Pos,
  type World,
} from "../contracts.ts";
import {
  edgeKey,
  endOf,
  fresh,
  roadLimits,
  RoadBook,
  startOf,
  type Crossing,
  type Duty,
} from "../memory/roads.ts";
import type { Store } from "../memory/store.ts";
import { Landmarks } from "../memory/landmarks.ts";
import { DispatchDeferred } from "./skills.ts";

export class RoadChanged extends DispatchDeferred {}

type Edge = ReturnType<RoadBook["nearby"]>[number];

// A view and its geometry cache belong to just one observation. A hint is
// never used as a substitute for an observed traversable cell.
export class RoadView {
  readonly map: GuideMap;
  readonly book: RoadBook;
  readonly duty: Duty;
  private readonly edges = new Map<string, Edge>();

  constructor(
    map: GuideMap,
    book: RoadBook,
    duty: Duty,
    center: Pos,
    range: number,
  ) {
    this.map = map;
    this.book = book;
    this.duty = duty;
    if (range < 0) return;
    for (const e of book.nearby(center, range))
      this.edges.set(edgeKey(startOf(e), endOf(e)), e);
  }

  check(from: Pos, to: Pos) {
    const passage = this.map.passage(from, to);
    const edge = this.edges.get(edgeKey(from, to));
    if (edge) this.book.observe(edge, passage);
    return { passage, edge };
  }

  // Personal and pre-upgrade hints must also yield to newer evidence.
  intact(cells: Pos[]) {
    return cells.slice(1).every((to, i) => {
      const { passage, edge } = this.check(cells[i], to);
      return passage.state === "clear" && (!edge || fresh(edge));
    });
  }

  hint(from: Pos, to: Pos) {
    const { passage, edge } = this.check(from, to);
    if (
      passage.state === "clear" &&
      edge &&
      fresh(edge) &&
      edge.surface === passage.surface
    )
      return edge.source;
  }

  get preference() {
    if (this.edges.size) return (a: Pos, b: Pos) => !!this.hint(a, b);
  }
}

export type PlannedStep = {
  view: RoadView;
  from: Pos;
  useHint: boolean;
  verified?: Crossing;
};

export class Spatial {
  private readonly store: Store;
  private readonly cfg: Config;
  private readonly adapter: MinecraftAdapter;
  private readonly radius: () => number | undefined;
  private readonly enabled: () => boolean;
  private readonly landmarks: Landmarks;
  private next = 0;
  private cursor = 0;

  constructor(
    store: Store,
    cfg: Config,
    adapter: MinecraftAdapter,
    radius: () => number | undefined,
    enabled = () => true,
  ) {
    this.store = store;
    this.cfg = cfg;
    this.adapter = adapter;
    this.radius = radius;
    this.enabled = enabled;
    this.landmarks = new Landmarks(store, cfg, adapter);
  }

  private book(dimension: string) {
    return new RoadBook(this.store, this.cfg, dimension, this.radius());
  }

  private map(w: World, duty: Duty) {
    const c = this.cfg;
    const zone = duty === "supply" ? c.zone : c.patrol?.zone;
    if (
      !zone ||
      !w.online ||
      w.world !== c.world ||
      w.dimension !== zone.dimension
    )
      return;
    return new GuideMap(
      this.adapter,
      zone,
      c.pilot?.protected ?? [],
      w.hazards,
      guideAccess(c, this.radius()),
    );
  }

  view(w: World, duty: Duty, range: number) {
    const map = this.map(w, duty);
    if (map)
      return new RoadView(
        map,
        this.book(w.dimension),
        duty,
        w.at,
        this.enabled() ? range : -1,
      );
  }

  // Refresh only when the scheduler is awake. Rotate a bounded window even
  // in dense areas. Unknown terrain and mobs cannot prove a structural change.
  refresh(sample?: World, now = Date.now()) {
    if (now < this.next || !this.enabled()) return;
    this.next = now + 2000;
    const w = sample ?? this.adapter.snapshot();
    if (w.danger) return;
    const map = this.map(w, "supply");
    if (!map || !map.allowed(w.at)) return;
    const book = this.book(w.dimension);
    const rows = book.nearby(
      w.at,
      roadLimits.radius,
      this.cursor,
      roadLimits.batch,
    );
    this.cursor = rows.length === roadLimits.batch ? rows.at(-1)!.rowid : 0;
    this.store.ledger.atomic(() => {
      this.landmarks.sample(
        book,
        w,
        this.map(w, "inspection") ?? map,
        roadLimits.radius,
        now,
      );
      for (const e of rows)
        book.observe(e, map.passage(startOf(e), endOf(e)), now);
    });
  }

  private current(book: RoadBook, w: World) {
    return (
      w.online &&
      !w.danger &&
      w.world === book.scope[0] &&
      w.dimension === book.scope[1] &&
      this.book(w.dimension).matches(book)
    );
  }

  // Called under the skill lock, after the session check. Require the exact
  // planned origin and re-read both cells instead of trusting the search.
  before(plan: PlannedStep, w: World, to: Pos) {
    const { view, from } = plan;
    const actual = this.map(w, view.duty)?.passage(from, to);
    if (
      !same(w.at, from) ||
      !this.current(view.book, w) ||
      actual?.state !== "clear"
    ) {
      if (actual && same(w.at, from) && this.current(view.book, w)) {
        this.observeStep(view.book, from, to, actual);
        throw new RoadChanged("移动前路面已变化");
      }
      throw Error("移动前路面、位置或授权已变化");
    }
    const planned = view.map.passage(from, to);
    const edge = this.observeStep(view.book, from, to, actual);
    const hint =
      plan.useHint &&
      planned.state === "clear" &&
      planned.surface === actual.surface &&
      edge &&
      fresh(edge) &&
      edge.surface === actual.surface &&
      view.hint(from, to) === edge.source
        ? edge.source
        : undefined;
    return { surface: actual.surface, hint };
  }

  private observeStep(book: RoadBook, from: Pos, to: Pos, actual: Passage) {
    if (!this.enabled()) return;
    const edge = book.nearby(from, 0).find((e) => same(endOf(e), to));
    if (edge) book.observe(edge, actual);
    return edge;
  }

  after(
    plan: PlannedStep,
    w: World,
    to: Pos,
    before: { surface: string; hint?: Duty },
  ) {
    const { view, from } = plan;
    if (!this.current(view.book, w) || !same(w.at, to))
      throw Error("移动后现场与原计划不符");
    const actual = this.map(w, view.duty)?.passage(from, to);
    if (actual?.state === "clear" && before.surface === actual.surface)
      plan.verified = { from, to, time: Date.now(), ...before };
    else if (actual) this.observeStep(view.book, from, to, actual);
  }

  publish(view: RoadView, crossings: Crossing[]) {
    const w = this.adapter.snapshot();
    if (!crossings.length || !this.enabled() || !this.current(view.book, w))
      return;
    const map = this.map(w, view.duty);
    if (!map) return;
    // A trailing player can take time to arrive. Do not endorse a bridge
    // that disappeared after the leader walked over it.
    const valid = crossings.filter(({ from, to, surface }) => {
      const now = map.passage(from, to);
      return now.state === "clear" && now.surface === surface;
    });
    view.book.record(view.duty, valid);
  }

  publicOrigin(at: Pos) {
    const c = this.cfg;
    return (
      inside(at, c.patrol?.zone) &&
      ((c.pilot && same(at, c.pilot.center)) ||
        !!c.patrol?.routes.some((r) => r.points.some((p) => same(p, at))))
    );
  }

  publicApproach(origin: Pos, target: Pos, steps: Crossing[]) {
    if (this.publicOrigin(origin)) return steps;
    // Unregistered departures can contribute only a contiguous suffix
    // immediately around a public destination. Omit the departure area even
    // when the route loops back near it.
    const local = (p: Pos) =>
      guideCost(p, target) <= roadLimits.approach &&
      distance(p, origin) > roadLimits.privateDeparture;
    const cut = steps.findLastIndex((s) => !local(s.from) || !local(s.to));
    return steps.slice(cut + 1);
  }

  // Delivery privacy follows the destination, regardless of which
  // movement strategy reached it. Collection trips use their existing scope.
  publishSupply(view: RoadView, origin: Pos, target: Pos, steps: Crossing[]) {
    const destination = this.cfg.chest;
    const delivery =
      (destination && same(destination.at, target)) ||
      this.adapter.blockAt(target) === "chest";
    this.publish(
      view,
      delivery ? this.publicApproach(origin, target, steps) : steps,
    );
  }

  // Long direct deliveries keep their existing movement and time budget.
  // Record only adjacent physics samples between dispatch and a confirmed
  // arrival at the communal chest. A pathfinder proposal is never evidence.
  trackDelivery(w: World, target: Pos) {
    const chest = this.cfg.chest;
    if (
      !this.enabled() ||
      !chest ||
      chest.world !== w.world ||
      chest.dimension !== w.dimension ||
      !same(chest.at, target) ||
      this.adapter.blockAt(target) !== "chest"
    )
      return;
    const view = this.view(w, "supply", 0);
    if (!view) return;
    let last = w.at,
      valid = true,
      count = 0;
    const steps: Crossing[] = [];
    const walked = (to: Pos, dim: string) => {
      if (
        !valid ||
        dim !== w.dimension ||
        ++count > 128 ||
        Math.abs(last.x - to.x) + Math.abs(last.z - to.z) > 1 ||
        Math.abs(last.y - to.y) > 1
      ) {
        valid = false;
        return;
      }
      const from = last;
      last = to;
      if (same(from, to)) return;
      const observed = this.map(w, "supply")?.passage(from, to);
      if (observed?.state === "clear")
        steps.push({ from, to, surface: observed.surface, time: Date.now() });
    };
    this.adapter.events.on("walked", walked);
    return {
      close: () => this.adapter.events.off("walked", walked),
      finish: (after: World) => {
        if (
          valid &&
          this.current(view.book, after) &&
          same(last, after.at) &&
          distance(last, target) <= 1 &&
          this.adapter.blockAt(target) === "chest"
        )
          this.publishSupply(view, w.at, target, steps);
      },
    };
  }

  describe(key: string, dimension: string) {
    const w = this.adapter.snapshot(),
      map = this.map(w, "supply");
    if (
      !this.enabled() ||
      !map ||
      w.dimension !== dimension ||
      w.danger ||
      !map.allowed(w.at)
    )
      return;
    return this.store.ledger.atomic(() =>
      this.landmarks.sample(
        this.book(dimension),
        w,
        this.map(w, "inspection") ?? map,
        48,
        Date.now(),
        key,
      ),
    );
  }

  summary(online = true) {
    let book = this.book(this.cfg.zone!.dimension);
    // For operator visibility only. A sleeping bot cannot retrieve a live
    // protection radius. Do not use this retrospective scope for planning.
    if (!online && this.cfg.pilot && book.scope[3] === -1) {
      const args = book.scope.slice(0, 3);
      const last = this.store.db
        .prepare(
          `SELECT radius FROM (
        SELECT radius,checked AS stamp FROM landmark_observations WHERE world=? AND dimension=? AND authority=?
        UNION ALL SELECT radius,verified FROM road_edges WHERE world=? AND dimension=? AND authority=?
      ) ORDER BY stamp DESC LIMIT 1`,
        )
        .get(...args, ...args);
      if (last)
        book = new RoadBook(
          this.store,
          this.cfg,
          this.cfg.zone!.dimension,
          Number(last.radius),
        );
    }
    return {
      ...book.summary(),
      historical: !online,
      landmarks: this.landmarks.summary(book),
    };
  }
}
