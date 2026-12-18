import type { Config } from "../config.ts";
import { distance, same, type Pos } from "../contracts.ts";
import {
  bindRecallSource,
  bindSpokenAlias,
  type PlaceDecision,
  type PlaceScene,
} from "../cognition/places.ts";
import { policyVersion } from "../cognition/patrol.ts";
import { entrance } from "../cognition/shelter.ts";
import type { Store } from "../memory/store.ts";
import type { Scheduler } from "./scheduler.ts";
import { sendPrivateNotice } from "./private-notices.ts";

export const placeTables = `
  CREATE TABLE player_places (
    world TEXT NOT NULL, owner TEXT NOT NULL, place_key TEXT NOT NULL,
    place TEXT NOT NULL, pointed INTEGER NOT NULL DEFAULT 0, visited INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(world,owner,place_key)
  );
  CREATE TABLE place_choices (
    world TEXT NOT NULL, owner TEXT NOT NULL, session TEXT NOT NULL, choice TEXT NOT NULL,
    PRIMARY KEY(world,owner)
  );
  CREATE TABLE place_questions (
    id TEXT PRIMARY KEY, world TEXT NOT NULL, owner TEXT NOT NULL,
    policy TEXT NOT NULL, dimension TEXT NOT NULL, cell TEXT NOT NULL, label TEXT NOT NULL,
    asked INTEGER NOT NULL, reply TEXT, sent INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX place_waiting ON place_questions(world,policy,dimension,cell,asked) WHERE reply IS NULL;
  CREATE INDEX place_outbox ON place_questions(world,owner) WHERE reply IS NOT NULL AND sent=0;
`;

type Speaker = {
  owner: string;
  session: string;
  requestId: string;
  text: string;
  issuedAt?: number;
  scene?: PlaceScene;
};
export type Place = {
  key: string;
  label: string;
  dimension: string;
  at: Pos;
  route?: string;
  policy?: string;
  alias?: string;
  visitAt?: Pos;
  lastReport?: { text: string; time: number };
};
type Memory = { place: Place; pointed: number; visited: number };
type Choice = {
  decision: PlaceDecision;
  candidates: Place[];
  text: string;
  issuedAt: number;
};
type Host = Pick<
  Scheduler,
  | "cfg"
  | "store"
  | "session"
  | "patrol"
  | "goals"
  | "guide"
  | "skills"
  | "stopped"
>;
const coords = (p: Pos) => [p.x, p.y, p.z].join(", ");
const cell = (p: Pos) => [p.x, p.y, p.z].join("/");
const title = (p: Place) => p.alias ?? p.label;
const unique = (list: Place[]) => [
  ...new Map(list.map((p) => [p.key, p])).values(),
];

function registered(cfg: Config, dimension: string, match?: Pos) {
  const result: Place[] = [];
  const matches = (p: Pos) => !match || same(match, p);
  const chest = cfg.chest;
  if (
    chest?.world === cfg.world &&
    chest.dimension === dimension &&
    matches(chest.at)
  ) {
    result.push({
      key: "chest/" + dimension + "/" + cell(chest.at),
      label: "营地共用箱",
      dimension,
      at: chest.at,
    });
  }
  const policy = cfg.patrol;
  if (policy?.world === cfg.world && policy.zone.dimension === dimension) {
    const version = policyVersion(policy);
    for (const route of policy.routes) {
      // A player stands in a walking cell and normally points at its floor.
      const at = route.points.find(
        (p) => matches(p) || (match && same(match, { ...p, y: p.y - 1 })),
      );
      if (at)
        result.push({
          key: JSON.stringify(["route", version, route.name]),
          label: route.name,
          route: route.name,
          policy: version,
          dimension,
          at,
        });
    }
  }
  return result;
}

function point(dimension: string, at: Pos, description: string): Place {
  return {
    key: "point/" + dimension + "/" + cell(at),
    label: description + " (" + coords(at) + ")",
    dimension,
    at,
  };
}

// A passive patrol sample can only answer questions about that same registered
// world, policy, dimension and exact walking cell. This function never schedules movement.
export function answerPlaceQuestions(
  store: Store,
  cfg: Config,
  at: Pos,
  light: number,
  observedAt: number,
) {
  const policy = cfg.patrol;
  if (!policy) return;
  store.db
    .prepare(
      `UPDATE place_questions
    SET reply='顺路实测「' || label || '」 (' || ? || ')，方块光 ' || ? || '，测量时间 ' || ? || '。'
    WHERE world=? AND policy=? AND dimension=? AND cell=? AND asked<=? AND reply IS NULL`,
    )
    .run(
      coords(at),
      light,
      new Date(observedAt).toISOString(),
      cfg.world,
      policyVersion(policy),
      policy.zone.dimension,
      cell(at),
      observedAt,
    );
}

export class PlaceMemory {
  private witnessTime = 0;
  private near = new Set<string>();
  private readonly host: Host;
  constructor(host: Host) {
    this.host = host;
  }
  private get db() {
    return this.host.store.db;
  }
  private get world() {
    return this.host.cfg.world;
  }

  private memories(owner: string, dimension: string): Memory[] {
    return this.db
      .prepare(
        "SELECT place,pointed,visited FROM player_places WHERE world=? AND owner=? AND json_extract(place,'$.dimension')=? ORDER BY max(pointed,visited) DESC,place_key",
      )
      .all(this.world, owner, dimension)
      .map((r) => ({
        place: JSON.parse(String(r.place)),
        pointed: Number(r.pointed),
        visited: Number(r.visited),
      }));
  }
  private save(
    owner: string,
    place: Place,
    kind: "pointed" | "visited",
    time: number,
  ) {
    const previous = this.db
      .prepare(
        "SELECT place,pointed FROM player_places WHERE world=? AND owner=? AND place_key=?",
      )
      .get(this.world, owner, place.key);
    const old =
      previous && (JSON.parse(String(previous.place)) as Place | undefined);
    const recorded = {
      ...place,
      at: kind === "visited" && previous?.pointed && old ? old.at : place.at,
      visitAt: kind === "visited" ? place.at : old?.visitAt,
      alias: place.alias ?? old?.alias,
      lastReport: place.lastReport ?? old?.lastReport,
    };
    this.db
      .prepare(
        `INSERT INTO player_places(world,owner,place_key,place,pointed,visited)
      VALUES(?,?,?,?,?,?) ON CONFLICT(world,owner,place_key) DO UPDATE SET
      place=excluded.place, pointed=max(pointed,excluded.pointed), visited=max(visited,excluded.visited)`,
      )
      .run(
        this.world,
        owner,
        place.key,
        JSON.stringify(recorded),
        kind === "pointed" ? time : 0,
        kind === "visited" ? time : 0,
      );
    return recorded;
  }
  private candidates(
    u: Speaker,
    reference: PlaceDecision["reference"],
    name?: string,
    evidence?: PlaceDecision["source"],
    remembering = false,
  ) {
    const scene = u.scene;
    if (!scene || scene.world !== this.world) return [];
    const memories = this.memories(u.owner, scene.dimension);
    const matchesName = (p: Place) =>
      !!name && (p.alias === name || p.label === name);
    if (reference === "home") {
      const homes = memories
        .filter(
          (m) =>
            m.pointed &&
            ["家", "我家", "家门口", "基地"].includes(m.place.alias ?? ""),
        )
        .map((m) => m.place);
      for (const g of this.host.goals.values()) {
        const job = g.shelter;
        if (
          g.state !== "succeeded" ||
          g.world !== this.world ||
          !job?.plan ||
          job.policy.buildZone.dimension !== scene.dimension ||
          (job.owner !== u.owner && g.actor !== "autonomy")
        )
          continue;
        const at = entrance(job.plan.site);
        if (!homes.some((p) => same(p.at, at)))
          homes.push({
            key: "shelter/" + g.id,
            label: g.actor === "autonomy" ? "营地木屋门口" : "你委托的小屋门口",
            at,
            dimension: scene.dimension,
          });
      }
      return homes;
    }
    if (reference === "previous") {
      const known = memories.filter((m) => !name || matchesName(m.place));
      if (evidence === "together")
        return known
          .filter((m) => m.visited > 0)
          .map((m) => ({ ...m.place, at: m.place.visitAt ?? m.place.at }));
      // Incidental visits to a camp chest need not displace an explicitly
      // identified place in the player's conversation.
      const pointed = known.filter((m) => m.pointed > 0);
      return (
        evidence === "identified" || pointed.length ? pointed : known
      ).map((m) => m.place);
    }
    if (reference === "named") {
      const catalog = registered(this.host.cfg, scene.dimension);
      return unique(
        [
          ...catalog,
          ...memories
            .filter((m) => m.place.dimension === scene.dimension)
            .map((m) => m.place),
        ].filter(matchesName),
      );
    }
    const at = (pos: Pos) =>
      unique([
        ...registered(this.host.cfg, scene.dimension, pos),
        ...memories
          .map((m) => m.place)
          .filter(
            (p) =>
              !p.route &&
              p.alias &&
              p.dimension === scene.dimension &&
              same(p.at, pos),
          ),
      ]);
    const feet = at(scene.at);
    const hit = scene.hit ? at(scene.hit) : [];
    if (reference === "feet")
      return feet.length ? feet : [point(scene.dimension, scene.at, "脚下")];
    if (reference === "pointed")
      return !scene.hit
        ? []
        : hit.length
          ? hit
          : [point(scene.dimension, scene.hit, "准星所指")];
    const origin = point(scene.dimension, scene.at, "脚下");
    if (feet.length || hit.length) {
      if (
        remembering &&
        scene.hit &&
        !same(scene.at, scene.hit) &&
        !same(scene.hit, { ...scene.at, y: scene.at.y - 1 })
      )
        return unique([
          ...(feet.length ? feet : [origin]),
          ...(hit.length
            ? hit
            : [point(scene.dimension, scene.hit, "准星所指")]),
        ]);
      return unique([...feet, ...hit]);
    }
    // When looking at the floor directly underfoot, both readings refer to
    // the same place. A separate visible target requires the player's choice.
    if (
      !scene.hit ||
      same(scene.at, scene.hit) ||
      same(scene.hit, { ...scene.at, y: scene.at.y - 1 })
    )
      return [origin];
    return [origin, point(scene.dimension, scene.hit, "准星所指")];
  }
  private pending(u: Speaker): Choice | undefined {
    if (!u.scene || u.scene.world !== this.world) return;
    const r = this.db
      .prepare(
        "SELECT choice FROM place_choices WHERE world=? AND owner=? AND session=?",
      )
      .get(this.world, u.owner, u.session);
    if (!r) return;
    const choice: Choice = JSON.parse(String(r.choice));
    if (
      choice.decision.action === "guide" &&
      (Date.now() - choice.issuedAt > 120000 ||
        this.host.guide.superseded({ ...u, issuedAt: choice.issuedAt }))
    )
      return;
    if (choice.candidates.every((p) => p.dimension === u.scene!.dimension))
      return choice;
  }
  noteRoute(
    owner: string,
    dimension: string,
    route: string,
    at: Pos,
    text: string,
  ) {
    const place = [
      ...registered(this.host.cfg, dimension, at),
      ...registered(this.host.cfg, dimension),
    ].find((p) => p.route === route);
    if (place)
      this.save(
        owner,
        { ...place, lastReport: { text, time: Date.now() } },
        "pointed",
        Date.now(),
      );
  }
  context(u: Speaker) {
    const saved =
      u.scene?.world === this.world
        ? this.memories(u.owner, u.scene.dimension)
        : [];
    const named = saved.filter((m) =>
      [m.place.alias, m.place.label].some(
        (name) => name && u.text.includes(name),
      ),
    );
    const terms = unique([...named, ...saved].map((m) => m.place)).slice(0, 12);
    return {
      scene: u.scene?.world === this.world ? u.scene : undefined,
      registered:
        u.scene?.world === this.world
          ? registered(this.host.cfg, u.scene.dimension).map((p) => p.label)
          : [],
      choosingFor: this.pending(u)?.decision.action,
      here: this.candidates(u, "here")
        .slice(0, 8)
        .map((p) => ({ name: title(p), at: p.at })),
      choice: this.pending(u)?.candidates.map((p) => ({
        name: title(p),
        at: p.at,
      })),
      remembered: terms.map((p) => {
        const m = saved.find((v) => v.place.key === p.key)!;
        return {
          name: title(p),
          at: p.at,
          dimension: p.dimension,
          identifiedAt: m.pointed || undefined,
          togetherAt: m.visited || undefined,
          playerReport: p.lastReport,
        };
      }),
    };
  }
  private list(candidates: Place[]) {
    return candidates
      .map((p, i) => i + 1 + "、" + title(p) + " (" + coords(p.at) + ")")
      .join("；");
  }
  apply(u: Speaker, decision: PlaceDecision): string {
    if (u.scene && u.scene.world !== this.world)
      return "无法核实发话时的世界。";
    const source = this.pending(u);
    const recall = bindRecallSource(decision, u.text);
    if (!recall)
      return "你想查自己指认的位置，还是我们一起到过的地方？请再说一下。";
    let d = bindSpokenAlias(recall, u.text);
    if (d.action === "guide") {
      const refusal = this.host.guide.refusal(u);
      if (refusal) return refusal;
    }
    if (
      d.action === "guide" &&
      !["home", "named", "previous"].includes(d.reference)
    )
      return "带路需要一个认识的地点。你可以先给这里取个名字。";
    let candidates: Place[];
    const selecting =
      d.action === "choose" ||
      (d.action === "identify" &&
        source?.decision.action !== "guide" &&
        d.reference === "named" &&
        !!d.name &&
        source?.candidates.some(
          (p) => p.label === d.name || p.alias === d.name,
        ));
    if (selecting) {
      if (!source) return "这次登录没有待确认的地点，请再说一下你指哪里。";
      const n = Number(d.name);
      candidates =
        Number.isInteger(n) && n > 0 && n <= source.candidates.length
          ? [source.candidates[n - 1]]
          : source.candidates.filter(
              (p) =>
                d.name &&
                [
                  p.alias,
                  p.label,
                  title(p) + " (" + coords(p.at) + ")",
                ].includes(d.name),
            );
      if (candidates.length !== 1)
        return "你指的是哪一处？" + this.list(source.candidates);
      d = source.decision;
    } else {
      candidates = this.candidates(
        u,
        d.reference,
        d.name,
        d.source,
        d.action === "remember",
      );
      if (!candidates.length)
        return d.reference === "home"
          ? "我还不确定你说的家在哪儿。在门口告诉我「把脚下记作家」就行。"
          : d.reference === "pointed"
            ? "发话时没看清准星指向的方块，请靠近或说出地名。"
            : "还没有能确定的地点，请指出具体位置或地名。";
      if (candidates.length > 1) {
        const options = candidates.slice(0, 8);
        this.db
          .prepare(
            "INSERT OR REPLACE INTO place_choices(world,owner,session,choice) VALUES(?,?,?,?)",
          )
          .run(
            this.world,
            u.owner,
            u.session,
            JSON.stringify({
              decision: d,
              candidates: options,
              text: u.text,
              issuedAt: u.issuedAt ?? Date.now(),
            }),
          );
        return (
          (d.action === "guide" ? "要我带你去哪一处？" : "你指的是哪一处？") +
          this.list(options)
        );
      }
    }
    this.db
      .prepare("DELETE FROM place_choices WHERE world=? AND owner=?")
      .run(this.world, u.owner);
    let place = candidates[0];
    if (d.action === "guide") {
      if (
        place.policy &&
        (!this.host.cfg.patrol ||
          policyVersion(this.host.cfg.patrol) !== place.policy)
      )
        return "这条路的授权已经变化，请重新指认地点。";
      return this.host.guide.request(u, place);
    }
    const before = this.memories(u.owner, place.dimension).find(
      (m) => m.place.key === place.key,
    );
    if (d.action === "remember" && !d.alias)
      return "你希望把这里记成什么名字？";
    const readingMemory =
      d.reference === "previous" &&
      (d.action === "where" || d.action === "light");
    if (
      (selecting && !readingMemory) ||
      d.action === "remember" ||
      (d.reference !== "previous" && d.action !== "where")
    ) {
      place = this.save(
        u.owner,
        {
          ...place,
          alias: d.action === "remember" ? d.alias : place.alias,
          lastReport:
            d.action === "report"
              ? {
                  text: selecting ? source!.text : u.text,
                  time: selecting
                    ? source!.issuedAt
                    : (u.issuedAt ?? Date.now()),
                }
              : place.lastReport,
        },
        "pointed",
        u.issuedAt ?? Date.now(),
      );
    }
    const location =
      "「" +
      title(place) +
      "」 " +
      place.dimension +
      " (" +
      coords(place.at) +
      ")";
    if (d.action === "remember") return "给你记下了" + location + "。";
    if (d.action === "report") {
      if (d.condition && place.route)
        this.host.patrol.report(
          u.owner,
          u.session,
          place.route,
          d.condition,
          false,
        );
      return (
        "已记下你报告的地点" + location + "。路况是你提供的线索，仍需现场复核。"
      );
    }
    if (d.action === "light") {
      const reply = this.light(u, place);
      if (d.reference !== "previous") return reply;
      if (before?.pointed && d.source !== "together")
        return "按你上次亲自指认的位置，" + reply;
      return before?.visited ? "按我们上次共同到访的记录，" + reply : reply;
    }
    let observation = "";
    if (
      d.action === "where" &&
      !this.host.stopped &&
      this.host.session.allowed()
    ) {
      const cfg = this.host.cfg;
      const key =
        place.key.startsWith("chest/") &&
        cfg.chest &&
        same(cfg.chest.at, place.at)
          ? "chest"
          : place.route &&
              cfg.patrol &&
              policyVersion(cfg.patrol) === place.policy
            ? "route/" + place.route
            : undefined;
      if (key)
        observation =
          this.host.skills.spatial?.describe(key, place.dimension) ?? "";
    }
    if (d.action === "where" && before?.pointed && d.source !== "together")
      return "你之前指认的是" + location + "。" + observation;
    if (d.action === "where" && before?.visited)
      return "我们一起到过" + location + "。" + observation;
    return "你指的是" + location + "。" + observation;
  }
  private light(u: Speaker, p: Place) {
    const policy = this.host.cfg.patrol;
    if (
      !policy ||
      p.policy !== policyVersion(policy) ||
      this.host.patrol.mode() !== "active" ||
      !policy.routes.some(
        (r) =>
          r.name === p.route &&
          r.repairs.includes("light") &&
          r.points.some((v) => same(v, p.at)),
      )
    )
      return "记得「" + title(p) + "」，这里没有启用的授权测光通路。";
    const asked = u.issuedAt ?? Date.now();
    const r = this.host.patrol.lastReading(p.at);
    if (r && r.observedAt >= asked && Date.now() - r.observedAt <= 3000)
      return (
        "刚实测「" +
        title(p) +
        "」 (" +
        coords(p.at) +
        ")，方块光 " +
        r.light +
        "，测量时间 " +
        new Date(r.observedAt).toISOString() +
        "。"
      );
    const prior = this.db
      .prepare(
        "SELECT id FROM place_questions WHERE world=? AND owner=? AND policy=? AND dimension=? AND cell=? AND reply IS NULL",
      )
      .get(this.world, u.owner, p.policy, p.dimension, cell(p.at));
    if (!prior)
      this.db
        .prepare(
          "INSERT INTO place_questions(id,world,owner,policy,dimension,cell,label,asked) VALUES(?,?,?,?,?,?,?,?)",
        )
        .run(
          u.requestId,
          this.world,
          u.owner,
          p.policy,
          p.dimension,
          cell(p.at),
          title(p),
          asked,
        );
    const previous = r
      ? "，上次方块光 " +
        r.light +
        "（" +
        new Date(r.observedAt).toISOString() +
        "）"
      : "";
    return (
      "「" +
      title(p) +
      "」现在还没有新的实测" +
      previous +
      "。我下次顺路测过后私下告诉你。"
    );
  }

  private jointVisits() {
    const sample = this.host.session.placeWitness();
    if (!sample || sample.world !== this.world) {
      this.near.clear();
      return;
    }
    if (this.witnessTime === sample.time) return;
    this.witnessTime = sample.time;
    const near = new Set<string>();
    for (const player of sample.players) {
      if (
        player.dimension !== sample.dimension ||
        distance(player.at, sample.at) > 4
      )
        continue;
      const nearby = registered(this.host.cfg, sample.dimension, player.at);
      // Beside a known chest or private marker the players need not stand
      // inside its solid block. Both positions come from one Fabric sample.
      const chest = this.host.cfg.chest;
      if (
        chest?.dimension === sample.dimension &&
        distance(player.at, chest.at) <= 2
      )
        nearby.push(
          ...registered(this.host.cfg, sample.dimension, chest.at).filter((p) =>
            p.key.startsWith("chest/"),
          ),
        );
      for (const { place } of this.memories(player.uuid, sample.dimension))
        if (
          place.alias &&
          place.dimension === sample.dimension &&
          distance(player.at, place.at) <= 2
        )
          nearby.push(place);
      // The current stop in an accepted outing is meaningful even outside
      // the registered camp. Retain its latest witnessed position per outing.
      if (!nearby.length && distance(player.at, sample.at) <= 3) {
        const follow = [...this.host.goals.values()].find(
          (g) =>
            g.state === "running" &&
            g.assistance?.kind === "follow" &&
            g.assistance.owner === player.uuid &&
            g.assistance.session === player.session,
        );
        if (follow)
          nearby.push({
            key: "outing/" + sample.dimension + "/" + follow.id,
            label: "上次随行停留处",
            at: player.at,
            dimension: sample.dimension,
          });
      }
      for (const place of unique(nearby)) {
        if (distance(place.at, sample.at) > 3) continue;
        const key = JSON.stringify([
          player.uuid,
          player.session,
          place.key,
          cell(place.at),
        ]);
        near.add(key);
        if (!this.near.has(key))
          this.save(player.uuid, place, "visited", sample.time);
      }
    }
    this.near = near;
  }
  recordGuidedVisit(owner: string, place: Place, time: number) {
    this.save(owner, place, "visited", time);
  }
  async flush(signal: AbortSignal) {
    this.jointVisits();
    const replies = this.db
      .prepare(
        `SELECT q.id,q.owner,q.reply FROM place_questions q
         WHERE q.world=? AND q.reply IS NOT NULL AND q.sent=0
         AND NOT EXISTS(SELECT 1 FROM dialogue_turns t WHERE t.id=q.id AND t.delivered=0)
         ORDER BY q.asked,q.rowid`,
      )
      .all(this.world);
    for (const r of replies) {
      if (
        this.host.cfg.sessionMode !== "always" &&
        !this.host.session.players().some((p) => p.uuid === r.owner)
      )
        continue;
      if (
        await sendPrivateNotice(
          this.host,
          String(r.owner),
          String(r.reply),
          "place",
          String(r.id),
          signal,
        )
      )
        this.db
          .prepare("UPDATE place_questions SET sent=1 WHERE id=?")
          .run(r.id);
    }
  }
}
