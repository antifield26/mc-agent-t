import type { Scheduler } from "./scheduler.ts";
import type { World } from "../contracts.ts";
import { protectedSite, ProtectedSiteError } from "../cognition/assets.ts";
import { entrance, siteConflict } from "../cognition/shelter.ts";
import { recipes } from "../cognition/recipes.ts";
import { reserved } from "../cognition/patrol.ts";
import { bridge } from "./orders.ts";
export function configurePilot(
  host: Pick<
    Scheduler,
    "cfg" | "skills" | "goals" | "store" | "adapter" | "session"
  >,
) {
  const { cfg, store, adapter } = host;
  if (cfg.pilot && cfg.zone) {
    const pilot = cfg.pilot,
      zone = cfg.zone,
      owned = store.db
        .prepare(`SELECT 1 FROM actions WHERE state='verified' AND scope=? AND kind='skill'
        AND json_extract(evidence,'$.action.id')='placeBlock' AND json_extract(evidence,'$.action.args.item')=?
        AND json_extract(evidence,'$.action.args.at.x')=? AND json_extract(evidence,'$.action.args.at.y')=? AND json_extract(evidence,'$.action.args.at.z')=? LIMIT 1`);
    adapter.siteConflict = (min, max) =>
      protectedSite(
        adapter,
        zone,
        pilot.protected,
        min,
        max,
        (p, name) =>
          !!owned.get(
            pilot.version,
            name,
            p.x,
            name === "oak_door" && adapter.doorAt(p)?.half === "upper"
              ? p.y - 1
              : p.y,
            p.z,
          ),
      );
    const station = (p: World["at"], name: string) =>
      pilot.workstations.some(
        (s) =>
          s.block === name &&
          s.at.x === p.x &&
          s.at.y === p.y &&
          s.at.z === p.z,
      ) || !!owned.get(pilot.version, name, p.x, p.y, p.z);
    adapter.approvedTable = (at) => station(at, "crafting_table");
    host.skills.requestPermit = async (a, signal, goalId) => {
      let kind: string, item: string, at: World["at"] | undefined;
      if (a.id === "placeBlock") {
        kind = "place";
        item = a.args.item;
        at = a.args.at;
      } else if (a.id === "collectBlock" || a.id === "clearShelterBlock") {
        item = a.args.block;
        kind = item === "sweet_berry_bush" ? "use" : "break";
        at = a.args.at;
      } else if (a.id === "craftItem" && a.args.table) {
        kind = "use";
        item = "crafting_table";
        at = a.args.table;
      } else if (a.id === "smeltIron") {
        kind = "use";
        item = "furnace";
        at = adapter.find("furnace", zone);
      } else return;
      if (!at) throw Error("缺少授权工位");
      const site = host.goals?.get(goalId)?.shelter?.plan?.site;
      const footprint =
        site && a.id !== "collectBlock"
          ? { anchor: site.anchor, door: entrance(site) }
          : undefined;
      const permit = (await bridge(
        cfg,
        "pilot/permit",
        { version: pilot.version, at, item, action: kind, footprint },
        signal,
      )) as { status?: string };
      if (permit.status === "protected")
        throw new ProtectedSiteError("施工范围内有玩家改动，需重新选址");
      if (permit.status !== "permitted")
        throw Error("Fabric 未确认本次动作许可");
    };
    host.skills.authorize = (action, id) => {
      const goal = host.goals?.get(id);
      const w = adapter.snapshot();
      if (
        action.id === "followPlayer" &&
        (!goal?.assistance ||
          goal.assistance.kind !== "follow" ||
          goal.assistance.expires <= Date.now() ||
          !host.session
            .players()
            .some(
              (p) =>
                p.session === goal.assistance!.session &&
                p.uuid === goal.assistance!.owner &&
                p.name === action.args.player,
            ))
      )
        throw Error("随行需要本次玩家会话的有效同意");
      const inputs =
        action.id === "placeBlock"
          ? { [action.args.item]: 1 }
          : action.id === "craftItem"
            ? recipes[action.args.item]?.needs
            : action.id === "smeltIron"
              ? { raw_iron: 1, coal: 1 }
              : undefined;
      if (inputs && host.goals) {
        const others = [...host.goals.values()].filter((g) => g.id !== id);
        for (const [item, n] of Object.entries(inputs))
          if ((w.inventory[item] ?? 0) - reserved(item, others) < n)
            throw Error("库存或其他职责预留不足 · " + item);
      }
      if (action.id === "smeltIron") {
        const at = adapter.find("furnace", zone);
        if (!at || !station(at, "furnace")) throw Error("熔炉归属未经核实");
      }
      if (
        action.id === "craftItem" &&
        action.args.table &&
        !station(action.args.table, "crafting_table")
      )
        throw Error("工位归属未经核实");
      if (
        action.id === "placeBlock" ||
        action.id === "clearShelterBlock" ||
        action.id === "collectBlock"
      ) {
        const conflict =
          adapter.siteConflict!(action.args.at, action.args.at) ||
          (goal?.shelter?.plan &&
            siteConflict(adapter, goal.shelter.plan.site));
        if (conflict) throw new ProtectedSiteError(conflict);
      }
    };
  }
}
