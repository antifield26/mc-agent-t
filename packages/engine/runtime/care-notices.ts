import { randomUUID } from "node:crypto";
import { terminal, type Goal } from "../contracts.ts";
import type { Scheduler } from "./scheduler.ts";
import { bridge } from "./orders.ts";

type Notice = { id: string; message: string; goal?: string; time: number };
type Mail = {
  owners: Record<string, Notice>;
  admins?: Notice & { recipients?: Record<string, string> };
  sent: Record<string, { time: number; id: string; message: string }>;
};

// A pending owner's message follows that authenticated UUID only. Admin
// notices are tied to current privileges and never include an order or place.
export class CareNotices {
  private h: Scheduler;
  private key: string;
  private mail: Mail;
  private controller = new AbortController();
  private pending?: Promise<void>;
  private retry = 0;
  constructor(host: Scheduler) {
    this.h = host;
    this.key = JSON.stringify(["survival.notices", host.cfg.world]);
    this.mail = host.store.get<Mail>(this.key, { owners: {}, sent: {} });
  }
  private save() {
    this.h.store.set(this.key, this.mail);
  }
  private owner(g: Goal) {
    const account =
      g.order?.owner ??
      g.shelter?.owner ??
      (g.dialogue &&
        this.h.store.db
          .prepare(
            "SELECT owner FROM dialogue_orders WHERE number=? AND world=?",
          )
          .get(g.dialogue.number, this.h.cfg.world)?.owner);
    if (
      typeof account === "string" &&
      account !== "00000000-0000-4000-8000-000000000000"
    )
      return account;
  }
  report(message: string, affected: Goal[]) {
    if (!this.h.cfg.ORDER_BRIDGE_TOKEN) return;
    const time = Date.now();
    const current = this.mail.admins;
    if (current?.message !== message || time - current.time > 300000)
      this.mail.admins = { time, id: randomUUID(), message };
    for (const g of affected) {
      const uuid = this.owner(g);
      if (!uuid) continue;
      const n = g.dialogue?.number ?? g.order?.number;
      const text = (n ? "#" + n + " · " : "") + message;
      if (this.mail.owners[uuid]?.message !== text)
        this.mail.owners[uuid] = {
          id: randomUUID(),
          time,
          message: text,
          goal: g.id,
        };
    }
    this.save();
    this.tick();
  }
  tick() {
    if (
      this.pending ||
      Date.now() < this.retry ||
      this.controller.signal.aborted ||
      this.h.stopped ||
      !this.h.session.allowed() ||
      (!this.mail.admins && !Object.keys(this.mail.owners).length)
    )
      return;
    this.pending = this.send()
      .catch(() => {
        this.retry = Date.now() + 10000;
      })
      .finally(() => {
        this.pending = undefined;
      });
  }
  private async send() {
    for (const p of this.h.session.players()) {
      if (this.h.stopped || !this.h.session.allowed()) break;
      const personal = this.mail.owners[p.uuid],
        shared = this.mail.admins;
      const notice = personal ?? (p.admin && shared);
      if (!notice) continue;
      const last = this.mail.sent[p.uuid];
      if (
        last &&
        (last.id === notice.id ||
          Date.now() - last.time <
            (last.message === notice.message ? 60000 : 5000))
      )
        continue;
      let deliveryId = notice.id;
      if (!personal && shared) {
        const recipients = (shared.recipients ??= {});
        if (!recipients[p.uuid]) {
          recipients[p.uuid] = randomUUID();
          this.save();
        }
        deliveryId = recipients[p.uuid];
      }
      const delivered = (await bridge(
        this.h.cfg,
        "notify",
        {
          owner: p.uuid,
          session: p.session,
          adminOnly: !personal,
          message: "lofii · " + notice.message,
          deliveryKind: "survival",
          deliveryId,
        },
        this.controller.signal,
      )) as { status?: string };
      if (delivered.status !== "sent") {
        this.retry = Date.now() + 10000;
        if (delivered.status === "review")
          this.h.store.log("survival.noticeReview", { deliveryId });
        continue;
      }
      if (this.mail.owners[p.uuid] === notice) delete this.mail.owners[p.uuid];
      this.mail.sent[p.uuid] = {
        id: shared?.id ?? notice.id,
        message: notice.message,
        time: Date.now(),
      };
      this.save();
    }
  }
  clear() {
    if (this.mail.admins || Object.keys(this.mail.owners).length) {
      delete this.mail.admins;
      this.mail.owners = {};
      this.save();
    }
  }
  prune() {
    const now = Date.now();
    let changed = false;
    for (const [uuid, n] of Object.entries(this.mail.owners)) {
      const g = n.goal && this.h.goals.get(n.goal);
      if (!g || terminal(g.state) || now - n.time > 86400000) {
        delete this.mail.owners[uuid];
        changed = true;
      }
    }
    if (this.mail.admins && now - this.mail.admins.time > 60000) {
      delete this.mail.admins;
      changed = true;
    }
    for (const [uuid, last] of Object.entries(this.mail.sent))
      if (now - last.time > 300000) {
        delete this.mail.sent[uuid];
        changed = true;
      }
    if (changed) this.save();
  }
  async close() {
    this.controller.abort();
    await this.pending;
  }
}
