import React, { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import type { overview } from "../server/api.ts";
import type { Goal } from "../../packages/engine/contracts.ts";
import { canRetryCollection } from "../../packages/engine/cognition/collection.ts";
import "./style.css";
type Data = ReturnType<typeof overview>;
const sections = ["Agent", "任务", "补货", "记忆", "技能", "系统"];
const states: Record<string, string> = {
  queued: "排队中",
  running: "运行中",
  paused: "已暂停",
  archived: "旧单已留档",
  succeeded: "已完成",
  failed: "失败",
  cancelled: "已取消",
};
const coord = (v: { x: number; y: number; z: number }) =>
  [v.x, v.y, v.z].join(" / ");
const changes: Record<string, string> = {
  support: "支撑不足",
  clearance: "净空不足",
  obstruction: "路面受阻",
  restored: "障碍已消失，待复走",
  changed: "路面已变，待复走",
  rewalked: "已重新走通",
};
const sighting = {
  present: "在位",
  missing: "未见原设施",
  clear: "路面与净空符合要求",
  blocked: "通路受阻",
};
const time = (n: number) =>
  new Date(n).toLocaleTimeString("zh-CN", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
const resourceNames: Record<string, string> = {
  logs: "原木",
  stone: "石料",
  coal: "煤",
  iron: "铁",
  berries: "浆果",
  clearing: "整地",
  placement: "放置",
  torches: "火把",
  road: "修路",
  deposits: "入箱",
  gifts: "赠与",
};
function Allowances({ data }: { data: Data["pilot"] }) {
  return (
    <section>
      <div className="sectionHead">
        <h2>试点额度</h2>
        <small>{data.day} · 北京时间</small>
      </div>
      <table className="quotas" aria-label="试点额度使用情况">
        <thead>
          <tr>
            <th scope="col">项目</th>
            <th scope="col">今日</th>
            <th scope="col">累计</th>
            <th scope="col">预留</th>
          </tr>
        </thead>
        <tbody>
          {Object.entries(data.resources).map(([key, u]) => (
            <tr key={key}>
              <th scope="row" title={key}>
                {resourceNames[key] ?? key}
              </th>
              <td>
                {u.daily}/{u.dailyLimit}
              </td>
              <td>
                {u.total}/{u.totalLimit}
              </td>
              <td>{u.held || "—"}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {data.pending.map((row) => (
        <Field
          key={row.id}
          title={row.kind}
          value={row.goal + " · " + row.id}
        />
      ))}
    </section>
  );
}
function Camp({
  data: c,
  busy,
  pause,
}: {
  data: Data["camp"];
  busy: boolean;
  pause: (id: string) => void;
}) {
  const { review: r, survey: s, goalId } = c;
  const stamp = (n: number) =>
    new Date(n).toLocaleString("zh-CN", {
      timeZone: "Asia/Shanghai",
      hour12: false,
    });
  if (!goalId || !r) return null;
  return (
    <section className="camp">
      <div className="sectionHead">
        <h2>营地木屋 · #{c.number}</h2>
        <small className="pill">
          {c.canPause ? "待复勘" : (states[c.state] ?? c.state)}
        </small>
      </div>
      <strong>{c.reason}</strong>
      <p>{c.observation}</p>
      <div className="row">
        <small>已核实放置</small>
        <b>
          {c.built} / {c.placements}
        </b>
      </div>
      <progress aria-label="已核实放置" max={c.placements} value={c.built} />
      <Field
        title="自动复勘"
        value={
          c.enabled
            ? "今日 " +
              r.today +
              "/" +
              r.daily +
              " · 累计 " +
              r.total +
              "/" +
              r.limit
            : "未启用"
        }
      />
      {r.nextAt && (
        <Field title="最早复勘 · 北京时间" value={stamp(r.nextAt)} />
      )}
      {c.canPause && (
        <button type="button" disabled={busy} onClick={() => pause(goalId)}>
          暂停自动复勘
        </button>
      )}
      {s && (
        <details>
          <summary>上次勘察明细</summary>
          <Field title="勘察时间 · 北京时间" value={stamp(s.at)} />
          <Field
            title="检查范围"
            value={
              s.checked.toLocaleString("zh-CN") +
              " 个起点 · " +
              s.footprints +
              " 处占地合格"
            }
          />
          <Field
            title="入口与避让"
            value={s.entrances + " 个入口 · " + s.protected + " 个未通过"}
          />
          <Field
            title="探路结果"
            value={s.probes + " 次探路 · " + s.accepted + " 处候选"}
          />
        </details>
      )}
    </section>
  );
}
const inBeijing = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});
function Supplies({
  data,
  reason,
}: {
  data: Data["supplies"];
  reason: string;
}) {
  const { stock, target, short, torch, decision, handoff, last } = data;
  const pending = handoff.pending || handoff.blocked;
  const receipt = last?.source === "handoff" && handoff.last?.recovered;
  return (
    <>
      <div className="supply">
        <div className="sectionHead">
          <strong>随身口粮</strong>
          <span>
            {stock === null ? "未实测" : stock + " / " + target + " 份"}
          </span>
        </div>
        {stock !== null && (
          <progress
            aria-label="口粮储备"
            max={target}
            value={Math.min(target, stock)}
          />
        )}
        {stock !== null && (
          <p>
            {short ? "距储备目标还差 " + short + " 份" : "已达到储备目标"}
            {torch ? " · 木屋还缺 1 支普通火把" : ""}
          </p>
        )}
        {pending && <strong role="status">递交凭证待核，暂停收取</strong>}
      </div>
      {decision && decision.reason !== reason && (
        <Field title="补给选择" value={decision.reason} />
      )}
      {decision && decision.distance !== undefined && (
        <Field
          title={
            decision.source === "garden"
              ? "到菜圃路程"
              : decision.source === "berries"
                ? "采摘路程"
                : "到箱路程"
          }
          value={
            decision.distance === 0
              ? "已在可操作位置"
              : decision.distance + " 格（含升降）"
          }
        />
      )}
      {!!data.breadToAdd && decision?.source === "wait" && !pending && (
        <Field
          title="按近期箱存和额度"
          value={"箱内再补 " + data.breadToAdd + " 个普通面包"}
        />
      )}
      <Field
        title="当面递交"
        value={
          pending
            ? "等待核对"
            : !handoff.enabled
              ? "未开启"
              : !handoff.connected
                ? "等待服务端确认"
                : !data.canMeet
                  ? "暂不接收"
                  : short || torch || data.garden.seeds || data.garden.hoe
                    ? "需要本人逐次确认"
                    : "暂无需求"
        }
      />
      {handoff.pending && (
        <Field title="待核编号" value={<code>{handoff.pending}</code>} />
      )}
      {last && (
        <div className="lastSupply">
          <small>上次补给 · 北京时间 {inBeijing.format(last.at)}</small>
          <p>
            {last.text}
            {receipt && <span className="receiptNote"> · 已核回执</span>}
          </p>
        </div>
      )}
    </>
  );
}
function Garden({
  data: g,
  busy,
  pause,
}: {
  data: Data["supplies"]["garden"];
  busy: boolean;
  pause: (paused: boolean) => void;
}) {
  if (!g.enabled && !g.pending && !g.blocked) return null;
  const held = g.pending || g.blocked;
  const harvest = g.harvest;
  return (
    <section className="garden">
      <div className="sectionHead">
        <h2>营地菜圃</h2>
        <small>
          {held
            ? "暂停作业"
            : !g.connected
              ? "等待核实"
              : g.visiting
                ? "看地中"
                : g.wheatEnabled
                  ? "小麦自给 · 两格共用"
                  : "胡萝卜"}
        </small>
      </div>
      {held && (
        <div className="review" role="status">
          菜圃凭证待核，暂停作业和递交
          {g.pending && <code>{g.pending}</code>}
        </div>
      )}
      {(g.farm.enabled || g.farm.mismatch) && (
        <div className="farmShift">
          <div className="sectionHead">
            <h3>空服农务</h3>
            <small>
              {g.farm.blocked
                ? "等待核对"
                : g.farm.paused
                  ? "已暂停"
                  : g.farm.active
                    ? "本次作业中"
                    : "按时段尝试"}
            </small>
          </div>
          {g.farm.policy && (
            <Field
              title="北京时间"
              value={g.farm.policy.hours
                .map((h) =>
                  [h, g.farm.policy!.minute]
                    .map((n) => String(n).padStart(2, "0"))
                    .join(":"),
                )
                .join(" · ")}
            />
          )}
          {g.farm.policy && (
            <>
              <Field
                title="单次上限"
                value={g.farm.policy.duration + " 分钟"}
              />
              <Field
                title="遇到苦力怕"
                value={
                  g.farm.policy.retreat ? "符合条件时短撤一次" : "立即收工"
                }
              />
              <Field
                title="登录遇到幻翼"
                value={
                  g.farm.policy.phantomPair
                    ? "可同时观察一近一远两只幻翼，和短撤共用一次机会"
                    : g.farm.policy.phantomWatch
                      ? "符合条件时原地观察，和短撤共用一次机会"
                      : "立即收工"
                }
              />
              {g.farm.policy.canopyWait && (
                <Field
                  title="安全等麦"
                  value="两端核实后可平移到相邻橡树叶下，每窗至多一步，遇险收工"
                />
              )}
              {g.farm.policy.phantomRecheck && (
                <Field
                  title="遮挡复查策略"
                  value="若上次因遮挡未开工，再次登录遇到符合条件的单只幻翼时，原地等视线恢复，最多 3 秒"
                />
              )}
            </>
          )}
          <p role="status">{g.farm.summary}</p>
          {g.farm.enabled && (
            <button
              disabled={busy || (g.farm.paused && g.farm.blocked)}
              onClick={() => pause(!g.farm.paused)}
            >
              {g.farm.paused ? "恢复下个窗口" : "暂停空服农务"}
            </button>
          )}
        </div>
      )}
      {g.connected && !held ? (
        <>
          {g.wheatEnabled && g.wheatReason && <p>{g.wheatReason}</p>}
          {g.plots.length === 0 ? (
            <p>
              {g.wheatEnabled
                ? "还没有固定地块，缺粮时可自选水边空地。"
                : "还没有登记菜地。"}
              管理员可在水边瞄准地块，用 <code>/lofii 来看菜地</code>{" "}
              邀请我到场。
            </p>
          ) : (
            <div className="beds">
              {g.plots.map((p) => (
                <div key={p.slot}>
                  <small>
                    第 {p.slot} 格 · {p.crop ? "小麦" : "胡萝卜"}
                  </small>
                  <strong>{p.note}</strong>
                  {p.stage === "growing" && p.age >= 0 && (
                    <progress
                      aria-label={`第 ${p.slot} 格生长阶段`}
                      max={7}
                      value={p.age}
                    />
                  )}
                </div>
              ))}
            </div>
          )}
          <Field
            title={"收获 · " + g.day + " 北京时间"}
            value={`当日 ${g.today}/${g.limits.daily} 株 · 累计 ${g.used}/${g.limits.total} 株`}
          />
          {g.wheatEnabled && g.stock?.grain && (
            <Field
              title="自种小麦"
              value={`${g.stock.grain.wheat}/3 份 · 种子 ${g.stock.grain.seeds} 粒 · ${g.stock.grain.hoe >= 0 ? "木锄已用 " + g.stock.grain.hoe + " 次" : g.stock.grain.timber ? "已备橡木" : "待备木锄"}`}
            />
          )}
          {g.stock &&
            (!g.wheatEnabled ||
              g.plots.some((p) => !p.crop) ||
              g.stock.wear >= 0 ||
              !!g.stock.seeds) && (
              <Field
                title="胡萝卜专用物资"
                value={`种用胡萝卜 ${g.stock.seeds} 根 · ${g.stock.wear < 0 ? "无木锄" : "木锄已用 " + g.stock.wear + " 次"}`}
              />
            )}
          {(g.hoe || !!g.seeds) && (
            <Field
              title="等待管理员当面递交"
              value={[
                g.hoe ? "全新木锄 1 把" : "",
                g.seeds ? `种用胡萝卜 ${g.seeds} 根` : "",
              ]
                .filter(Boolean)
                .join(" · ")}
            />
          )}
        </>
      ) : (
        !held && <p>等待游戏服确认菜圃状态。</p>
      )}
      {harvest && (
        <div className="lastSupply">
          <small>
            上次收胡萝卜 · 北京时间 {inBeijing.format(harvest.time)}
          </small>
          <p>
            收 {harvest.gross} 根，留 1 根复种，净得 {harvest.net} 根
            {harvest.recovered && (
              <span className="receiptNote"> · 已核回执</span>
            )}
          </p>
        </div>
      )}
    </section>
  );
}
function SelfCare({
  data: s,
  supplies,
}: {
  data: Data["survival"];
  supplies: Data["supplies"];
}) {
  const { rations: r } = s;
  const recent = s.episode ?? s.lastRetreat;
  return (
    <section>
      <div className="sectionHead">
        <h2>生存与补给</h2>
        <small>{s.online ? "现场" : "离线"}</small>
      </div>
      <Field title="当前安排" value={s.reason} />
      <Supplies data={supplies} reason={s.reason} />
      {r.policy && (
        <Field
          title="指定共用箱"
          value={"只领普通面包，留 " + r.policy.floor + " 个"}
        />
      )}
      {r.policy && r.balance && (
        <Field
          title={"用量 · " + r.balance.day + " 北京时间"}
          value={
            "当日 " +
            r.balance.today +
            "/" +
            r.policy.daily +
            " · 累计 " +
            r.balance.used +
            "/" +
            r.policy.total
          }
        />
      )}
      {r.pending && <Field title="领取待核" value={r.pending} />}
      {r.last && (
        <Field
          title="最近领取"
          value={
            r.last.count +
            " 个，领取后箱存 " +
            r.last.stockAfter +
            " 个" +
            (r.last.recovered ? " · 已核回执" : "")
          }
        />
      )}
      {s.lastMeal && (
        <Field
          title="最近进食"
          value={"饱食度 " + s.lastMeal.before + " → " + s.lastMeal.after}
        />
      )}
      {recent && (
        <Field
          title={s.episode ? "当前避险" : "最近避险"}
          value={recent.cause + " · 实撤 " + recent.moved + " 格"}
        />
      )}
      {s.interrupted > 0 && (
        <Field title="等待复核" value={s.interrupted + " 项工作"} />
      )}
    </section>
  );
}
function Field({ title, value }: { title: string; value: React.ReactNode }) {
  return (
    <div className="field">
      <small>{title}</small>
      <b>{value}</b>
    </div>
  );
}
const ruleStates = {
  draft: "待授权",
  authorizing: "等待服务端确认",
  active: "已授权",
  exhausted: "额度用尽",
  revoking: "撤回待确认",
  revoked: "已撤回",
};
function RestockPanel({
  data,
  busy,
  post,
}: {
  data: Data["restock"];
  busy: boolean;
  post: (path: string, body?: unknown) => Promise<unknown>;
}) {
  const [threshold, setThreshold] = useState(4);
  const [target, setTarget] = useState(8);
  const [limit, setLimit] = useState(12);
  const { rule, batch } = data;
  const canCreate =
    data.configured &&
    !data.batch &&
    (!rule || ["draft", "exhausted", "revoked"].includes(rule.status));
  return (
    <div className="grid">
      <section>
        <h2>共用箱 · 橡木原木</h2>
        {!data.configured && <p>请先配置 Fabric 交付箱和作业区。</p>}
        {rule && (
          <>
            <Field
              title="交付箱"
              value={rule.chest.dimension + " · " + coord(rule.chest.at)}
            />
            <Field title="规则状态" value={ruleStates[rule.status]} />
            <Field title="实际库存" value={data.stock ?? "等待读取"} />
            <Field
              title="触发线 / 目标"
              value={rule.threshold + " / " + rule.target}
            />
            <Field
              title="已入箱 / 剩余额度"
              value={rule.used + " / " + rule.remaining}
            />
            <Field
              title="累计上限 · 本地 / Fabric"
              value={rule.limit + " / " + (rule.serverLimit ?? "待核实")}
            />
            {data.note && <p role="status">{data.note}</p>}
            {data.batch && (
              <p>{data.batch.reason || states[data.batch.state]}</p>
            )}
            <div className="actions">
              {batch?.canResume && (
                <button
                  disabled={busy}
                  onClick={() => void post("goals/" + batch.id + "/resume")}
                >
                  恢复当前批次
                </button>
              )}
              {["active", "authorizing", "exhausted"].includes(rule.status) && (
                <button
                  disabled={busy}
                  onClick={() => void post("restock/" + rule.id + "/revoke")}
                >
                  撤回授权
                </button>
              )}
            </div>
          </>
        )}
        {!rule && data.configured && <p>暂无补货规则。</p>}
      </section>
      {canCreate && (
        <section>
          <h2>设置补货规则</h2>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void post("restock", { threshold, target, limit });
            }}
          >
            <label>
              低于此数量开工
              <input
                required
                type="number"
                min={1}
                max={1727}
                value={threshold}
                onChange={(e) => setThreshold(e.target.valueAsNumber || 0)}
              />
            </label>
            <label>
              目标库存
              <input
                required
                type="number"
                min={threshold + 1}
                max={1728}
                value={target}
                onChange={(e) => setTarget(e.target.valueAsNumber || 0)}
              />
            </label>
            <label>
              累计授权上限
              <input
                required
                type="number"
                min={1}
                max={2147483647}
                value={limit}
                onChange={(e) => setLimit(e.target.valueAsNumber || 0)}
              />
            </label>
            <button disabled={busy}>设置并启用规则</button>
          </form>
        </section>
      )}
    </div>
  );
}
function App() {
  const [token, setToken] = useState(""),
    [draft, setDraft] = useState(""),
    [data, setData] = useState<Data>(),
    [tab, setTab] = useState("Agent"),
    [error, setError] = useState(""),
    [command, setCommand] = useState(""),
    [selected, select] = useState(""),
    [filter, setFilter] = useState(""),
    [busy, setBusy] = useState(false),
    [history, setHistory] = useState<Data["events"]>([]);
  async function api(path: string, body?: unknown) {
    const send = () =>
      fetch("/api/" + path, {
        method: body === undefined ? "GET" : "POST",
        headers: {
          authorization: "Bearer " + token,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(45000),
      });
    const r = await send().catch((error) => {
      if (path === "goals" && body) return send();
      throw error;
    });
    const v = await r.json();
    if (!r.ok) throw Error(v.error ?? String(r.status));
    return v;
  }
  useEffect(() => {
    if (!token) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let reading = false;
    let socket: WebSocket | undefined;
    const refresh = async () => {
      if (!live || reading) return;
      reading = true;
      try {
        const r = await fetch("/api/state", {
          headers: { authorization: "Bearer " + token },
          signal: AbortSignal.timeout(10000),
        });
        if (!live) return;
        if (r.status === 401) {
          setToken("");
          setData(undefined);
          throw Error("令牌无效");
        }
        if (!r.ok) throw Error("服务暂时不可用");
        const value = (await r.json()) as Data;
        if (live) setData(value);
      } catch (e) {
        if (live) setError(String(e));
      } finally {
        reading = false;
      }
    };
    const connect = () => {
      if (!live) return;
      socket = new WebSocket(
        (location.protocol === "https:" ? "wss://" : "ws://") +
          location.host +
          "/events",
      );
      socket.onopen = () => socket?.send(JSON.stringify(token));
      socket.onmessage = () => {
        clearTimeout(timer);
        timer = setTimeout(refresh, 180);
      };
      socket.onclose = () => {
        if (live) timer = setTimeout(connect, 3000);
      };
    };
    void refresh();
    connect();
    const poll = setInterval(refresh, 3000);
    return () => {
      live = false;
      clearInterval(poll);
      clearTimeout(timer);
      if (socket) {
        socket.onclose = null;
        socket.close();
      }
    };
  }, [token]);
  useEffect(() => {
    if (!token || !selected) return;
    let live = true;
    void api("goals/" + selected)
      .then((v) => {
        if (live) setHistory(v.events);
      })
      .catch((e) => {
        if (live) setError(String(e));
      });
    return () => {
      live = false;
    };
  }, [selected, data?.events[0]?.id, token]);
  async function post(path: string, body: unknown = {}) {
    setBusy(true);
    setError("");
    try {
      const out = await api(path, body);
      setData(await api("state"));
      return out;
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }
  if (!data)
    return (
      <main className="login">
        <div className="loginbox">
          <div className="brand">
            <i>▦</i> MC-Agent-T
          </div>
          <h1>连接控制台</h1>
          <p>输入服务的管理令牌。默认保存在本地 data/admin-token 文件中。</p>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              setError("");
              setToken(draft.trim());
            }}
          >
            <label>
              管理令牌
              <input
                autoFocus
                type="password"
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                required
              />
            </label>
            <button>连接</button>
          </form>
          {error && <p role="alert">{error}</p>}
        </div>
      </main>
    );
  const w = data.world;
  const goal = data.goals.find((g) => g.id === selected);
  function taskRow(g: Goal) {
    return (
      <button
        className={"row selectable " + (selected === g.id ? "chosen" : "")}
        key={g.id}
        onClick={() => {
          select(g.id);
          setTab("任务");
        }}
      >
        <span>
          <strong>
            {g.order && "#" + g.order.number + " · "}
            {g.text}
          </strong>
          <small>
            {g.actor} · {time(g.created)}
          </small>
        </span>
        <span className="pill">{states[g.state]}</span>
      </button>
    );
  }
  function logs(rows: Data["events"]) {
    return (
      <div className="logs">
        {rows.slice(0, 50).map((e) => (
          <details key={e.id}>
            <summary>
              <time>{time(e.time)}</time> {e.kind}
            </summary>
            <pre>{JSON.stringify(e.detail, null, 2)}</pre>
          </details>
        ))}
        {!rows.length && <p>暂无事件</p>}
      </div>
    );
  }
  const infoPage = (
    <>
      <div className="metrics">
        <Field title="生命值" value={w.online ? w.health + " / 20" : "—"} />
        <Field title="饱食度" value={w.online ? w.food + " / 20" : "—"} />
        <Field
          title="已启用技能"
          value={data.skills.filter((v) => v.enabled).length}
        />
        <Field
          title="运行时间"
          value={Math.floor(data.uptime / 60000) + " min"}
        />
      </div>
      <div className="grid">
        <section>
          <div className="sectionHead">
            <h2>世界观测</h2>
            <small>{w.online ? w.dimension : "离线"}</small>
          </div>
          <div className="map">
            {w.online ? (
              <>
                <div className="axis">N ↑</div>
                {w.blocks
                  .filter(
                    (b) =>
                      Math.abs(b.at.x - w.at.x) <= 16 &&
                      Math.abs(b.at.z - w.at.z) <= 16,
                  )
                  .map((b, i) => (
                    <span
                      key={i}
                      title={b.name + " " + coord(b.at)}
                      className="point"
                      style={{
                        left: 50 + (b.at.x - w.at.x) * 2.8 + "%",
                        top: 50 + (b.at.z - w.at.z) * 2.8 + "%",
                      }}
                    />
                  ))}
                <span className="agentPoint" title="Agent">
                  ◆
                </span>
              </>
            ) : (
              <small>等待服务器</small>
            )}
          </div>
          <div className="row">
            <span>当前坐标</span>
            <code>{w.online ? coord(w.at) : "—"}</code>
          </div>
          <div className="row">
            <span>感知到的实体</span>
            <code>{w.online ? w.entities.length : "—"}</code>
          </div>
        </section>
        {data.survival.enabled && (
          <SelfCare data={data.survival} supplies={data.supplies} />
        )}
        <Garden
          data={data.supplies.garden}
          busy={busy}
          pause={(paused) => void post("farm/" + (paused ? "pause" : "resume"))}
        />
        <Camp
          data={data.camp}
          busy={busy}
          pause={(id) => void post("goals/" + id + "/pause")}
        />
        {data.pilot.scope && <Allowances data={data.pilot} />}
        {data.spatial && (
          <section>
            <h2>公共路段与地标{data.spatial.historical && " · 离线记录"}</h2>
            <Field
              title="同向路段"
              value={`近 7 天走通 ${data.spatial.recent} · 受阻 ${data.spatial.blocked} · 待复走 ${data.spatial.recheck} · 过期 ${data.spatial.stale}`}
            />
            <Field
              title="保留的实走记录"
              value={`${data.spatial.walks} 步 · 复用 ${data.spatial.reused} 步，其中跨任务 ${data.spatial.transferred} 步`}
            />
            {data.spatial.landmarks.map(({ label, key, at, reading }) => (
              <Field
                key={key}
                title={label + " · " + coord(at)}
                value={
                  reading
                    ? (reading.prior ? sighting[reading.prior] + " → " : "") +
                      sighting[reading.state] +
                      " · 记录于 " +
                      new Date(reading.checked).toLocaleString("zh-CN")
                    : "未实测"
                }
              />
            ))}
            {data.spatial.changes.map((c) => (
              <Field
                key={coord(c.from) + ">" + coord(c.to)}
                title={coord(c.from) + " → " + coord(c.to)}
                value={
                  (changes[c.reason] ?? c.state) +
                  " · " +
                  new Date(c.changed).toLocaleString("zh-CN")
                }
              />
            ))}
          </section>
        )}
        {(data.work.waiting.length > 0 || data.routes.length > 0) && (
          <section>
            <h2>等待与探路</h2>
            {data.work.waiting.map((g) => (
              <Field key={g.id} title={g.id} value={g.reason} />
            ))}
            {data.routes.map((r) => (
              <Field
                key={JSON.stringify(r.target)}
                title={`(${r.origin.x}, ${r.origin.z}) → (${r.target.x}, ${r.target.z})`}
                value={
                  r.trip
                    ? `本趟累计 ${r.trip.walked} 格 / ${r.trip.ms} 毫秒`
                    : `已实走路线 ${r.paths.length} 条`
                }
              />
            ))}
          </section>
        )}
        {data.decision && (
          <section>
            <h2>工作取舍</h2>
            <Field title={data.decision.source} value={data.decision.reason} />
            {data.decision.candidates.map((c) => (
              <Field
                key={c.key}
                title={c.duty}
                value={
                  (c.key === data.decision?.selected ? "选中 · " : "等待 · ") +
                  c.key
                }
              />
            ))}
          </section>
        )}
        {data.patrol.policy && (
          <section>
            <h2>营地值守</h2>
            {data.patrol.mode !== "revoked" && (
              <div className="actions">
                <button
                  disabled={busy}
                  onClick={() =>
                    post(
                      "patrol/" +
                        (data.patrol.mode === "active" ? "pause" : "resume"),
                    )
                  }
                >
                  {data.patrol.mode === "active" ? "暂停值守" : "恢复值守"}
                </button>
                <button disabled={busy} onClick={() => post("patrol/revoke")}>
                  撤回值守授权
                </button>
              </div>
            )}
            <Field title="值守状态" value={data.patrol.mode} />
            <Field title="值守范围" value={data.patrol.policy.id} />
            {data.patrol.policy.provision && (
              <Field
                title="采集已占 / 上限"
                value={`木 ${data.patrol.harvest.oak_log}/${data.patrol.limits?.harvest?.oak_log} · 煤 ${data.patrol.harvest.coal}/${data.patrol.limits?.harvest?.coal}`}
              />
            )}
            <Field title="当前判断" value={data.patrol.note} />
            {data.patrol.routeIssues.map((issue) => (
              <Field
                key={issue.id}
                title={issue.route + " · 待复测"}
                value={
                  issue.cells
                    .map(
                      (c) => `(${c.at.x},${c.at.y},${c.at.z}) 光照 ${c.light}`,
                    )
                    .join("、") + (issue.reason ? " · " + issue.reason : "")
                }
              />
            ))}
            <Field
              title="值守已占 / 上限"
              value={`补路 ${data.patrol.used.road}/${data.patrol.limits?.limits.cobblestone} · 补光 ${data.patrol.used.light}/${data.patrol.limits?.limits.torch} · 采食 ${data.patrol.used.food}/${data.patrol.limits?.limits.berryBushes}`}
            />
            <Field
              title="今日模型调用（UTC）"
              value={
                data.patrol.budget.calls + " / " + data.patrol.modelLimits.calls
              }
            />
            <Field
              title="今日 token（含预留）"
              value={
                data.patrol.budget.tokens +
                " / " +
                data.patrol.modelLimits.tokens
              }
            />
            {data.patrol.budget.blocked && (
              <p role="status">{data.patrol.budget.blocked}</p>
            )}
            {data.patrol.outstanding.map((g) => (
              <p key={g.id}>
                {states[g.state]} · {g.reason}
              </p>
            ))}
          </section>
        )}
        <section>
          <h2>下达任务</h2>
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              const g = await post("goals", {
                text: command,
                requestId: crypto.randomUUID(),
              });
              if (g) {
                setCommand("");
                select(g.id);
                setTab("任务");
              }
            }}
          >
            <label>
              目标
              <textarea
                placeholder="帮我收集 8 个橡木原木。"
                maxLength={256}
                required
                value={command}
                onChange={(e) => setCommand(e.target.value)}
              />
            </label>
            <button disabled={busy || data.stopped}>提交任务</button>
          </form>
          <Field
            title="游戏会话"
            value={
              {
                unknown: "认证状态未知",
                empty: "等待玩家",
                farming: "空服农务 · 其他任务暂停",
                grace: "等待重连",
                connecting: "连接与认证中",
                ready: "已就绪",
                always: "常驻",
              }[data.session.state]
            }
          />
          {data.session.count !== null && (
            <Field title="已认证玩家" value={data.session.count} />
          )}
          <h3>当前任务</h3>
          {data.active ? taskRow(data.active) : <p>暂无运行中的任务</p>}
        </section>
      </div>
      <section>
        <h2>最近任务</h2>
        {data.goals.length ? (
          data.goals.slice(0, 4).map(taskRow)
        ) : (
          <p>尚无任务记录</p>
        )}
      </section>
    </>
  );
  return (
    <div className="shell">
      <aside>
        <div className="brand">
          <i>▦</i> MC-Agent-T
        </div>
        <nav>
          {sections.map((v, i) => (
            <button
              key={v}
              className={tab === v ? "active" : ""}
              onClick={() => setTab(v)}
            >
              <span aria-hidden>{["◈", "☷", "⌖", "◇", "⚙"][i]}</span>
              {v}
            </button>
          ))}
        </nav>
        <div className="asidefoot">
          <span className={"dot " + (w.online ? "on" : "")} />
          {w.online ? "已连接" : "已断开"} · {data.mode}
        </div>
      </aside>
      <main>
        <header>
          <span>
            控制台 <em>/</em> {tab}
          </span>
          <button
            className="stop"
            onClick={() => post(data.stopped ? "reset" : "stop")}
          >
            {data.stopped ? "解除急停" : "紧急停止"}
          </button>
        </header>
        <div className="content">
          <div className="title">
            <div>
              <small>MC-AGENT-T</small>
              <h1>{tab === "Agent" ? "Agent 概览" : tab}</h1>
            </div>
            <code>
              {data.stopped
                ? "急停已锁定"
                : data.mode === "mock"
                  ? "Mock 模拟世界"
                  : w.world}
            </code>
          </div>
          {error && (
            <p className="error" role="alert">
              {error}
            </p>
          )}
          {tab === "Agent" && infoPage}
          {tab === "补货" && (
            <RestockPanel data={data.restock} busy={busy} post={post} />
          )}
          {tab === "任务" && (
            <div className="grid">
              <section>
                <h2>任务队列</h2>
                {data.goals.map(taskRow)}
                {!data.goals.length && <p>暂无任务</p>}
              </section>
              <section>
                <h2>任务详情</h2>
                {goal ? (
                  <>
                    <h3>{goal.text}</h3>
                    <p>
                      {states[goal.state]} · 优先级 {goal.priority} · 已完成{" "}
                      {goal.steps} 步
                    </p>
                    <p>{goal.reason}</p>
                    {goal.guide ? (
                      <>
                        <Field
                          title="带路目的地"
                          value={coord(goal.guide.place.at)}
                        />
                        <Field
                          title="已走 / 复用旧路 / 改道"
                          value={
                            goal.guide.walked +
                            " 格 / " +
                            goal.guide.reused +
                            " 步 / " +
                            goal.guide.reroutes +
                            " 次"
                          }
                        />
                        {!!goal.guide.shared && (
                          <Field
                            title="公共路段"
                            value={`复用 ${goal.guide.shared} 步，其中跨任务 ${goal.guide.transferred ?? 0} 步`}
                          />
                        )}
                        {goal.guide.waiting && (
                          <Field
                            title="停等原因"
                            value={
                              {
                                asked: "等本人说继续带路",
                                gap: "等同行者跟上",
                                arrival: "已到目的地，等同行者抵达",
                              }[goal.guide.waiting.reason]
                            }
                          />
                        )}
                        {goal.guide.arrival && (
                          <Field
                            title="同时到达时的站位 · lofii / 同行者"
                            value={
                              coord(goal.guide.arrival.worker) +
                              " · " +
                              coord(goal.guide.arrival.player)
                            }
                          />
                        )}
                      </>
                    ) : (
                      <pre>{JSON.stringify(goal.intent, null, 2)}</pre>
                    )}
                    <div className="actions">
                      {(goal.restock
                        ? []
                        : goal.state === "paused"
                          ? ["resume", "cancel"]
                          : canRetryCollection(goal)
                            ? ["resume"]
                            : ["queued", "running"].includes(goal.state)
                              ? goal.guide
                                ? ["cancel"]
                                : ["pause", "cancel"]
                              : []
                      ).map((op) => (
                        <button
                          key={op}
                          disabled={busy}
                          onClick={() => post("goals/" + goal.id + "/" + op)}
                        >
                          {
                            {
                              pause: "暂停",
                              resume: "恢复",
                              cancel: "取消",
                            }[op]
                          }
                        </button>
                      ))}
                    </div>
                    {logs(history)}
                  </>
                ) : (
                  <p>选择任务查看执行记录</p>
                )}
              </section>
            </div>
          )}
          {tab === "记忆" && (
            <section>
              <h2>记忆与地标</h2>
              <input
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
                placeholder="按名称筛选"
              />
              {data.memories
                .filter((m) => m.label.includes(filter))
                .map((m) => (
                  <div className="row" key={m.id}>
                    <span>
                      <strong>{m.label}</strong>
                      <small>
                        {m.kind} · {m.dimension} · {time(m.time)}
                      </small>
                    </span>
                    <code>{coord(m.at)}</code>
                  </div>
                ))}
              {!data.memories.length && <p>暂无记忆</p>}
            </section>
          )}
          {tab === "技能" && (
            <section>
              <h2>技能注册表</h2>
              {data.skills.map((v) => (
                <details key={v.id}>
                  <summary>
                    {v.id}{" "}
                    <small>
                      v{v.version} · {v.enabled ? "启用" : "禁用"}
                    </small>
                  </summary>
                  <p>
                    {v.description} · 成功 {v.success} 次 · 失败 {v.failed} 次 ·
                    成功率{" "}
                    {v.success + v.failed
                      ? Math.round((100 * v.success) / (v.success + v.failed)) +
                        "%"
                      : "—"}
                  </p>
                  <pre>{JSON.stringify(v.parameters, null, 2)}</pre>
                  {v.id !== "stopAllActions" && (
                    <button
                      disabled={busy}
                      onClick={() =>
                        post("skills/" + v.id, { enabled: !v.enabled })
                      }
                    >
                      {v.enabled ? "禁用" : "启用"}
                    </button>
                  )}
                  {logs(
                    data.events.filter(
                      (e) =>
                        e.kind.startsWith("skill.") &&
                        (e.detail as { id?: string })?.id === v.id,
                    ),
                  )}
                </details>
              ))}
            </section>
          )}
          {tab === "系统" && (
            <>
              <div className="metrics">
                <Field
                  title="模型连接"
                  value={
                    data.model.configured
                      ? data.model.verified
                        ? "DeepSeek · 最近验证 " +
                          time(data.model.verified.verifiedAt)
                        : "DeepSeek · 待验证"
                      : "Mock"
                  }
                />
                <Field
                  title="输入 Token"
                  value={Number(data.model.usage?.input ?? 0)}
                />
                <Field
                  title="输出 Token"
                  value={Number(data.model.usage?.output ?? 0)}
                />
                <Field title="游戏版本" value={data.settings.gameVersion} />
                <Field
                  title="单任务上限"
                  value={
                    data.settings.maxSteps +
                    " 步 · " +
                    data.settings.goalTimeout / 1000 +
                    " 秒"
                  }
                />
              </div>
              <section>
                <h2>连接与安全</h2>
                <pre>
                  {JSON.stringify(
                    {
                      ...data.settings,
                      model: data.model.name ?? "Mock",
                      world: w.world,
                      online: w.online,
                      stopped: data.stopped,
                    },
                    null,
                    2,
                  )}
                </pre>
              </section>
              <section>
                <h2>事件日志</h2>
                {logs(data.events)}
              </section>
            </>
          )}
        </div>
      </main>
    </div>
  );
}
createRoot(document.getElementById("root")!).render(<App />);
