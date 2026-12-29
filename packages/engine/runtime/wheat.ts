import { planHarvest } from "../cognition/bread-plan.ts";
import {
  gardenRoute,
  type GardenPick,
  type GardenSample,
  type Plot,
} from "../cognition/garden.ts";
import { grainReady, type GrainAction } from "../cognition/grain.ts";
import { guideCost, guideKey } from "../cognition/guide-path.ts";
import { gardenCabinSpace, nearCabin } from "../cognition/shelter.ts";
import { assess, careLimits } from "../cognition/survival.ts";
import {
  inside,
  isAir,
  same,
  terminal,
  type Pos,
  type World,
} from "../contracts.ts";
import type { Scheduler } from "./scheduler.ts";
import type { RoadView } from "./spatial.ts";

type Source = "seed" | "timber" | "sow";
export type SiteCheck = (at: Pos, kind: "bare" | "wild" | "wheat") => boolean;
const up = (p: Pos, y = 1) => ({ ...p, y: p.y + y });
export const wheatSteps: Record<GrainAction, string> = {
  seed: "打短草找种子",
  timber: "采一段天然橡木",
  hoe: "到登记工作台做木锄",
  sow: "开垦一格种小麦",
  reap: "收成熟小麦并留种复种",
  bread: "用自种小麦做面包",
};

// Only hints survive a step. Each new observation must still pass all the
// authority, supply, terrain and routing checks, including at the final fence.
export class WheatDuty {
  private readonly host: Scheduler;
  private hints: Partial<Record<Source, Pos>> = {};
  private rejected = new Map<string, number>();
  private next = 0;
  private scanning = false;
  waitingForGrowth = false;
  private note?: { text: string; time: number };
  constructor(host: Scheduler) {
    this.host = host;
  }

  reason(now = Date.now()) {
    if (this.note && this.note.time <= now && now - this.note.time < 30_000)
      return this.note.text;
  }
  changed(pick: GardenPick) {
    this.rejected.set(guideKey(pick.at), Date.now() + 10_000);
    this.hints = {};
    this.record("现场或会话有变化，稍后重新核实");
  }
  private record(text: string) {
    this.note = { text, time: Date.now() };
  }
  verified(action: GrainAction, gross: number) {
    this.next = 0;
    delete this.note;
    if (action === "seed" || action === "timber" || action === "sow")
      delete this.hints[action];
    if (action === "seed" && !gross)
      this.record("这次打草没有掉种子，仍计一次清障");
  }

  private suitable(at: Pos, kind: Source, check: SiteCheck) {
    const adapter = this.host.adapter;
    const read = (p: Pos) => adapter.blockAt(p);
    const name = read(at);
    if (
      kind === "seed"
        ? name !== "short_grass"
        : kind === "timber"
          ? name !== "oak_log"
          : !isAir(name)
    )
      return false;
    const soil = up(at, -1);
    if (
      !["dirt", "grass_block"].includes(read(soil) ?? "") ||
      !check(at, kind === "sow" ? "bare" : "wild")
    )
      return false;
    if (kind === "timber") {
      if (read(up(at)) !== "oak_log") return false;
      for (let h = 2; h <= 10; h++) {
        const above = read(up(at, h));
        if (above !== "oak_log") return above === "oak_leaves";
      }
      return false;
    }
    if (kind === "sow") {
      let wet = false;
      for (let x = -4; x <= 4 && !wet; x++)
        for (let z = -4; z <= 4 && !wet; z++)
          wet = read({ x: soil.x + x, z: soil.z + z, y: soil.y }) === "water";
      if (!wet) return false;
    }
    for (let y = at.y + 1; y <= 319; y++)
      if (!isAir(read({ ...at, y }))) return false;
    return true;
  }

  private candidates(kind: Source, origin: Pos, table: Pos) {
    const { adapter, cfg } = this.host;
    const blocks = adapter.gardenSources?.(
      kind === "sow" ? "water" : kind === "seed" ? "short_grass" : "oak_log",
      cfg.patrol!.supplyZone!,
    );
    if (!blocks) {
      this.scanning = !!adapter.gardenSources;
      return [];
    }
    if (kind !== "sow") return blocks;
    // Shoreline samples overlap. Inspect even unsuitable cells at most once
    // while the main thread is deciding whether to dispatch this step.
    const examined = new Set<string>();
    const cells: Pos[] = [];
    for (const water of blocks)
      for (let x = -4; x <= 4; x++)
        for (let z = -4; z <= 4; z++) {
          const p = { x: water.x + x, y: water.y + 1, z: water.z + z };
          const key = guideKey(p);
          if (examined.has(key)) continue;
          examined.add(key);
          if (
            guideCost(p, table) > careLimits.supply + 2 ||
            !inside(p, cfg.patrol!.supplyZone, "overworld")
          )
            continue;
          if (
            isAir(adapter.blockAt(p)) &&
            ["dirt", "grass_block"].includes(adapter.blockAt(up(p, -1)) ?? "")
          )
            cells.push(p);
        }
    const cost = (p: Pos) => guideCost(p, table) + guideCost(p, origin);
    return cells.sort((a, b) => cost(a) - cost(b));
  }

  private routes(
    w: World,
    g: GardenSample,
    view: RoadView,
    room: number,
    check: SiteCheck,
    now: number,
    wait?: (reason: string) => undefined,
  ) {
    const { cfg, store, adapter } = this.host,
      supply = cfg.patrol?.supplyZone;
    const table = g.wheatTable,
      b = g.stock?.grain,
      risk = assess(w, 4);
    if (
      !cfg.CAMP_WHEAT ||
      !g.limits ||
      !supply ||
      !table ||
      !b ||
      !risk.short ||
      !Number.isSafeInteger(room) ||
      room < 0 ||
      room > (risk.hungry ? careLimits.nearby : careLimits.supply) ||
      risk.hurt ||
      risk.threat ||
      g.visit ||
      g.grainMismatch ||
      !inside(w.at, supply, w.dimension) ||
      !store.ledger.scope ||
      store.ledger.scope !== cfg.pilot?.version
    )
      return;
    if (
      [...this.host.goals.values()].some(
        (job) =>
          !terminal(job.state) &&
          (job.shelter?.started ||
            job.assistance?.attempted ||
            job.maintenance?.stage === "attempted" ||
            job.maintenance?.plan?.entries.some((e) => e.state === "pending") ||
            (!["patrol", "autonomy", "route-inspection", "restock"].includes(
              job.actor,
            ) &&
              (job.state === "running" || job.state === "queued") &&
              !this.host.survival.wait(job, w))),
      )
    )
      return wait?.("先处理在途任务");
    const disabled = store.get<string[]>("disabled", []);
    if (disabled.includes("craftItem")) return wait?.("合成技能已停用");
    const beds = g.plots.filter(
      (p) => p.crop === "wheat" && p.stage === "growing",
    );
    const avoid = g.plots.map((p) => p.at);
    // Harvest, gathering and table use check a box around the *target*
    // on the server. A safe walk to its neighbour is insufficient. Cell
    // positions are rounded down, so allow extra room for the hitbox.
    const enemies = risk.hazards.filter((h) => h.cause === "敌对生物");
    const skipped = (at: Pos) => {
      const expires = this.rejected.get(guideKey(at)) ?? 0;
      return (
        (expires > now && expires - now <= 60_000) ||
        enemies.some(
          ({ at: mob }) =>
            Math.abs(at.x - mob.x) <= careLimits.warning + 1 &&
            Math.abs(at.z - mob.z) <= careLimits.warning + 1 &&
            at.y - mob.y <= careLimits.warning + 3 &&
            mob.y - at.y <= careLimits.warning,
        )
      );
    };
    const route = (at: Pos, origin = w.at, budget = room, landing?: Pos) => {
      if (skipped(at)) return;
      const path = gardenRoute(
        view.map,
        { ...w, at: origin },
        supply,
        at,
        budget,
        [...avoid, at],
        view.preference,
        undefined,
        landing,
      );
      if (path && (!path.cost || !disabled.includes("moveTo"))) return path;
    };
    const atTable = (budget = room, origin = w.at) =>
      inside(table, supply, w.dimension) &&
      adapter.blockAt(table) === "crafting_table" &&
      cfg.pilot!.workstations.some(
        (s) => s.block === "crafting_table" && same(s.at, table),
      )
        ? route(table, origin, budget)
        : undefined;
    if (b.wheat < 3) {
      if (g.used >= g.limits.total || g.today >= g.limits.daily)
        return wait?.("等待收获额度");
      if (disabled.includes("collectBlock") || disabled.includes("placeBlock"))
        return wait?.("采集或种植技能已停用");
    }
    const canReap = (p: Plot) =>
      p.condition === "clear" && grainReady("reap", b) && check(p.at, "wheat");
    const plan = (plots: Plot[]) =>
      planHarvest(
        plots.filter(canReap),
        (plot, landing) => route(plot.at, w.at, room, landing),
        b.wheat === 2
          ? (landing) =>
              atTable(
                risk.hungry ? careLimits.nearby : careLimits.supply,
                landing,
              )
          : undefined,
      );
    return {
      b,
      beds,
      supply,
      table,
      disabled,
      avoid,
      skipped,
      route,
      atTable,
      canReap,
      plan,
    };
  }

  // A prospective waiting cell may only borrow paths from this observation.
  // It grants no work, makes no reservations and cannot overwrite a reason.
  growthRoute(
    w: World,
    g: GardenSample,
    view: RoadView,
    room: number,
    check: SiteCheck,
    now = Date.now(),
  ) {
    const routes = this.routes(w, g, view, room, check, now);
    if (!routes) return;
    const { b, beds, plan } = routes;
    // A verified reap can consume two slots. Leave one for bread.
    if (b.wheat === 2 && b.slots < 3) return;
    const prospect = plan(beds.filter((p) => p.age >= 0 && p.age < 7));
    if (b.wheat !== 2 || prospect?.bake) return prospect;
  }

  choose(
    w: World,
    g: GardenSample,
    view: RoadView,
    room: number,
    check: SiteCheck,
    now: number,
    reservedCanopyStep = false,
  ) {
    const { cfg, store, adapter } = this.host;
    const wait = (text: string, delay = 0) => {
      this.record(text);
      this.next = now + delay;
      return undefined;
    };
    for (const [key, expires] of this.rejected)
      if (expires <= now || expires - now > 60_000) this.rejected.delete(key);
    const routes = this.routes(w, g, view, room, check, now, wait);
    if (!routes) return;
    const {
      b,
      beds,
      supply,
      table,
      disabled,
      avoid,
      skipped,
      route,
      atTable,
      canReap,
      plan,
    } = routes;
    const choose = (p: GardenPick) => {
      this.next = 0;
      this.record("准备" + wheatSteps[p.action as GrainAction]);
      return p;
    };
    if (b.wheat === 3) {
      if (!beds.length) return wait("没有在管麦地，暂停使用小麦");
      const path = atTable();
      if (!path || !grainReady("bread", b))
        return wait("有三份自种小麦，等工作台通路和背包空间");
      return choose({
        ...path,
        id: "bread",
        action: "bread",
        at: table,
        yield: 1,
      });
    }
    const best = plan(beds.filter((p) => p.age === 7));
    if (best)
      return choose({
        ...best.harvest,
        id: best.plot.id,
        at: best.plot.at,
        action: "reap",
        yield: 1,
      });
    // Waiting is useful only if ripening alone can unlock a harvest. Keep
    // checking the standing route even during a shoreline scan cooldown.
    // A wait alone cannot renew a started trip.
    const waitForBed = (reason: string, delay = 0) => {
      this.waitingForGrowth =
        room === careLimits.supply - Number(reservedCanopyStep) &&
        beds.some(
          (p) => p.age >= 0 && p.age < 7 && canReap(p) && !!route(p.at),
        );
      return wait(this.waitingForGrowth ? "等小麦自然成熟" : reason, delay);
    };
    if (g.plots.length >= 2 || (!b.seeds && beds.length)) {
      if (beds.some((p) => p.age === 7))
        return waitForBed("有成熟小麦，等待安全通路和背包空间");
      return waitForBed(
        beds.length ? "等麦地现场恢复" : "两个固定位置都已登记",
      );
    }
    const action: Source | "hoe" = !b.seeds
      ? "seed"
      : b.hoe >= 0
        ? "sow"
        : b.timber
          ? "hoe"
          : "timber";
    if (!grainReady(action, b)) return wait("等背包有足够空间或核对农具");
    if (b.hoe === -1 && !b.timber && !store.ledger.remaining("logs"))
      return wait("采木额度不足");
    if (
      action === "seed" &&
      (disabled.includes("clearShelterBlock") ||
        !store.ledger.remaining("clearing"))
    )
      return wait("等清障技能和额度恢复");
    if (now < this.next && this.next - now <= 10_000) {
      if (action === "sow" && beds.length)
        return waitForBed("等待复查水边空地", this.next - now);
      return;
    }
    const desk = atTable(action === "hoe" ? room : careLimits.supply);
    if (!desk) return waitForBed("暂未确认到登记工作台的安全通路");
    const landing = desk.path.at(-1)!;
    this.scanning = false;
    const order = store.get<string | undefined>(
      "pilot.shelter/" + cfg.pilot!.version,
      undefined,
    );
    const cabin = order ? this.host.goals.get(order) : undefined;
    // Food can run before the very first cabin ticket is created. Once
    // there is a plan, the normal garden guard already protects its site.
    const keepSpace =
      cfg.PILOT_SITE_REVIEW &&
      (!order ||
        (cabin?.actor === "autonomy" &&
          !terminal(cabin.state) &&
          cabin.shelter &&
          !cabin.shelter.plan &&
          !cabin.shelter.started))
        ? cfg.shelter
        : undefined;
    let kept: Pos | undefined;
    const search = (kind: Source, from: Pos, budget: number, back: boolean) => {
      const seen = new Set<string>();
      let probes = 0;
      const test = (at: Pos) => {
        const key = guideKey(at);
        if (
          seen.has(key) ||
          (kind === "sow" && kept && nearCabin(at, kept)) ||
          skipped(at) ||
          !inside(at, supply, w.dimension) ||
          guideCost(from, at) > budget + 1 ||
          guideCost(table, at) > careLimits.supply + 2 ||
          avoid.some((p) => same(p, at))
        )
          return;
        seen.add(key);
        if (
          kind !== "sow" &&
          avoid.some(
            (p) => Math.max(Math.abs(at.x - p.x), Math.abs(at.z - p.z)) <= 4,
          )
        )
          return;
        if (!this.suitable(at, kind, check)) return;
        ++probes;
        const path = route(at, from, budget);
        if (
          !path ||
          (back && !route(table, path.path.at(-1), careLimits.supply))
        )
          return;
        if (kind === "sow" && keepSpace && !kept) {
          kept = gardenCabinSpace(adapter, w, keepSpace, at);
          if (kept && nearCabin(at, kept)) return;
        }
        this.hints[kind] = at;
        return { ...path, id: kind, at, action: kind, yield: 0 };
      };
      const cached = this.hints[kind];
      if (cached) {
        const pick = test(cached);
        if (pick) return pick;
      }
      for (const at of this.candidates(kind, from, table)) {
        if (probes >= 16) break;
        const pick = test(at);
        if (pick) return pick;
      }
    };
    // Don't spend on wild materials without a usable table and a prospective
    // bed. A hint creates no grant. Only a verified sow fixes a location.
    const bed =
      action === "sow"
        ? search("sow", w.at, room, true)
        : search("sow", landing, careLimits.supply, false);
    if (this.scanning) return waitForBed("正在查看附近水源和材料");
    if (!bed)
      return waitForBed(
        kept
          ? "为木屋和入口留出空地，等待其他水边地块"
          : "暂未核实可安全耕种的水边空地",
        10_000,
      );
    if (action === "sow") return choose(bed);
    if (action === "hoe")
      return choose({ ...desk, id: action, at: table, action, yield: 0 });
    const pick = search(action, w.at, room, true);
    if (this.scanning) return wait("正在查看附近水源和材料");
    if (!pick)
      return wait(
        action === "seed"
          ? "暂未核实可安全采种的短草"
          : "暂未核实可达的天然橡木",
        10_000,
      );
    return choose(pick);
  }
}
