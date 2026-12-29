import { z } from "zod";
import { farmPresence } from "../cognition/farm-time.ts";
import type { FarmShift } from "./farm-shift.ts";
import { gardenSnapshot } from "../cognition/garden.ts";
import { position, type MinecraftAdapter } from "../contracts.ts";
import type { Config } from "../config.ts";
import { bridge } from "./orders.ts";

const snapshot = z.object({
  status: z.literal("observed"),
  world: z.string(),
  worker: z.boolean(),
  workerSession: z.uuid().optional(),
  campHandoff: z.boolean().optional(),
  garden: gardenSnapshot.optional(),
  farm: farmPresence.optional(),
  handoffBlocked: z.boolean().optional(),
  workerDimension: z.string().optional(),
  workerAt: position.optional(),
  pilotVersion: z.string().optional(),
  spawn: z
    .object({
      at: position,
      dimension: z.string(),
      protectionRadius: z.int().nonnegative().optional(),
    })
    .optional(),
  players: z
    .array(
      z.object({
        uuid: z.uuid(),
        session: z.uuid(),
        name: z.string().regex(/^\w{1,16}$/),
        dimension: z.string(),
        at: position,
        hungry: z.boolean(),
        admin: z.boolean().optional(),
      }),
    )
    .max(1000),
});
export type PresentPlayer = z.infer<typeof snapshot>["players"][number];
export type Presence = z.infer<typeof snapshot>;

export class GameSession {
  farm?: FarmShift;
  private last?: z.infer<typeof snapshot>;
  private checked = 0;
  private generation = 0;
  private gardenRevision = 0;
  private emptySince?: number;
  private wanted = false;
  private worldReady = false;
  private timer?: NodeJS.Timeout;
  private pending?: Promise<void>;
  private controller = new AbortController();
  private cfg: Config;
  private adapter: MinecraftAdapter;
  private change: (ready: boolean) => void;
  constructor(
    cfg: Config,
    adapter: MinecraftAdapter,
    change: (ready: boolean) => void,
  ) {
    this.cfg = cfg;
    this.adapter = adapter;
    this.change = change;
    const invalidate = (ready: boolean) => {
      this.worldReady = ready;
      this.generation++;
      if (this.last) this.last.worker = false;
    };
    adapter.events.on("disconnect", () => {
      invalidate(false);
      this.farm?.stop("角色断线，本时段不重连");
    });
    adapter.events.on("ready", () => invalidate(true));
    adapter.mayReconnect = () =>
      cfg.sessionMode === "always" ||
      (!this.farm?.exclusive && this.players().length > 0);
  }
  private verifyWorld(data: z.infer<typeof snapshot>) {
    const pilot = this.cfg.pilot;
    if (
      data.pilotVersion !== pilot?.version ||
      data.world !== this.cfg.world ||
      (pilot &&
        (data.spawn?.dimension !== "overworld" ||
          data.spawn.at.x !== pilot.center.x ||
          data.spawn.at.y !== pilot.center.y ||
          data.spawn.at.z !== pilot.center.z))
    )
      throw Error("世界或实测出生点与试点授权不符");
  }
  private fresh() {
    const age = Date.now() - this.checked;
    return !!this.last && age >= 0 && age < 3000;
  }
  players() {
    return this.fresh() ? this.last!.players : [];
  }
  // An acknowledged write invalidates even a presence request already
  // in flight. Keep session identity intact while waiting for fresh stock.
  invalidateGarden() {
    this.gardenRevision++;
    if (this.last) delete this.last.garden;
  }
  farmSample() {
    return this.fresh() ? this.last : undefined;
  }
  releaseFarm() {
    this.worldReady = false;
    this.generation++;
    if (this.last) this.last.worker = false;
    this.adapter.close();
  }
  async farmPresence(id: string, signal: AbortSignal) {
    const generation = this.generation;
    const data = snapshot.parse(
      await bridge(
        this.cfg,
        "presence",
        { farm: id },
        AbortSignal.any([signal, AbortSignal.timeout(1500)]),
      ),
    );
    signal.throwIfAborted();
    this.verifyWorld(data);
    if (
      generation !== this.generation ||
      !data.farm?.busy ||
      data.farm.active !== id
    )
      throw Error("空服农务许可已经变化");
    return data;
  }
  async confirmFarm(id: string, signal: AbortSignal) {
    const data = await this.farmPresence(id, signal);
    if (!this.worldReady || !this.farm?.accepts(data))
      throw Error("空服农务会话已经变化");
    return data;
  }
  gardenSample() {
    return this.fresh() && this.last?.garden ? this.last : undefined;
  }
  handoffsEnabled() {
    return this.fresh() && this.last?.campHandoff === true;
  }
  handoffsBlocked() {
    return this.fresh() && this.last?.handoffBlocked === true;
  }
  placeWitness() {
    const sample = this.last;
    if (
      !sample?.worker ||
      !sample.workerAt ||
      !sample.workerDimension ||
      !this.fresh()
    )
      return;
    return {
      time: this.checked,
      world: sample.world,
      dimension: sample.workerDimension,
      at: sample.workerAt,
      players: sample.players,
      ...(sample.spawn ? { spawn: sample.spawn } : {}),
    };
  }
  allowed() {
    return (
      this.cfg.sessionMode === "always" ||
      (!this.farm?.exclusive &&
        this.worldReady &&
        !!this.last?.worker &&
        this.players().length > 0)
    );
  }
  async confirm(signal: AbortSignal) {
    if (this.cfg.sessionMode === "always") return;
    if (!this.allowed()) throw Error("等待已认证玩家与角色就绪");
    const generation = this.generation;
    try {
      const data = snapshot.parse(
        await bridge(
          this.cfg,
          "presence",
          {},
          AbortSignal.any([signal, AbortSignal.timeout(1500)]),
        ),
      );
      signal.throwIfAborted();
      this.verifyWorld(data);
      if (
        generation !== this.generation ||
        data.world !== this.cfg.world ||
        !data.worker ||
        !data.players.length ||
        !this.allowed()
      )
        throw Error("等待已认证玩家与角色就绪");
      return data;
    } catch (error) {
      signal.throwIfAborted();
      this.last = undefined;
      this.generation++;
      this.emptySince = undefined;
      this.change(false);
      throw error;
    }
  }
  view() {
    const fresh = this.fresh();
    let state:
      | "always"
      | "unknown"
      | "grace"
      | "empty"
      | "ready"
      | "connecting"
      | "farming";
    if (this.cfg.sessionMode === "always") state = "always";
    else if (this.farm?.exclusive) state = "farming";
    else if (!fresh) state = "unknown";
    else if (!this.players().length) state = this.wanted ? "grace" : "empty";
    else state = this.allowed() ? "ready" : "connecting";
    return {
      mode: this.cfg.sessionMode,
      state,
      count: fresh ? this.players().length : null,
      checked: this.checked,
      emptySince: this.emptySince,
    };
  }
  start() {
    if (this.cfg.sessionMode === "always") {
      this.adapter.start();
      return;
    }
    const poll = () => {
      this.farm?.watch();
      if (!this.allowed()) this.change(false);
      if (!this.pending)
        this.pending = this.poll().finally(() => {
          this.pending = undefined;
        });
    };
    this.timer = setInterval(poll, 500);
    poll();
  }
  private async poll() {
    try {
      const generation = this.generation,
        gardenRevision = this.gardenRevision;
      const signal = AbortSignal.any([
        this.controller.signal,
        // Unpausing an empty server can take several seconds on cold chunks.
        // No farm operation is allowed until a fresh, verified sample arrives.
        AbortSignal.timeout(this.farm?.connecting ? 12000 : 1500),
      ]);
      const data = snapshot.parse(
        await bridge(
          this.cfg,
          "presence",
          this.farm?.token
            ? { farm: this.farm.token, watchReady: this.farm.watchReady() }
            : {},
          signal,
        ),
      );
      signal.throwIfAborted();
      this.verifyWorld(data);
      if (generation !== this.generation) data.worker = false;
      // A response issued before a confirmed receipt still proves identity
      // and occupancy. Its inventory cannot authorize the next action.
      const stale = gardenRevision !== this.gardenRevision;
      const superseded = !!(
        stale &&
        data.garden &&
        !data.garden.blocked &&
        !data.garden.grainMismatch
      );
      if (stale) delete data.garden;
      this.last = data;
      this.checked = Date.now();
      if (this.farm?.observe(data, !this.wanted, this.worldReady, superseded)) {
        this.emptySince = undefined;
      } else if (data.players.length) {
        this.emptySince = undefined;
        if (!this.wanted) {
          this.wanted = true;
          this.adapter.start();
        }
      } else {
        this.emptySince ??= this.checked;
        if (
          this.wanted &&
          this.checked - this.emptySince >= this.cfg.SESSION_GRACE_MS
        ) {
          this.wanted = false;
          this.worldReady = false;
          this.adapter.close();
        }
      }
    } catch (e) {
      this.farm?.stop(
        e instanceof Error && e.name === "TimeoutError"
          ? "服务器状态查询超时，已收工"
          : "无法确认空服或服务器状态",
      );
      this.last = undefined;
      this.emptySince = undefined;
    }
    if (!this.controller.signal.aborted) this.change(this.allowed());
  }
  async close() {
    clearInterval(this.timer);
    this.controller.abort();
    this.farm?.stop("服务关闭，本时段不补跑");
    await this.pending;
    await this.farm?.settled();
  }
}
