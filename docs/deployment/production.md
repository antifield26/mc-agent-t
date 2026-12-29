# 树莓派原生部署与恢复

本手册使用普通运营账户的 systemd 用户服务。先确认目标 Java 版本和端口、Agent 专用身份的白名单资格、Node.js 26 和 pnpm 10.34.9。用 `loginctl show-user "$USER" -p Linger` 核对用户服务是否可在登出后运行。首次上线前确认同名玩家没有占用会话。

## 准备版本目录

在含有[验收记录](../validation.md)及附注标签的主分支检出中核验发行件。以下以部署 v0.24.0 为例。

1. 从 Release 下载命名的源码包、模组、各自的 `.sha256` 和 JSON 清单共五个附件，放入 `artifacts/`。GitHub 自动生成的源码归档格式不同。
2. 运行 `python scripts/verify-release.py 0.24.0`（Python 3.11+）。核验通过后，把输出的两行保存为 `accepted.sha256`，把 `git rev-parse 'v0.24.0^{commit}'` 的输出保存为 `accepted.commit`。两者均使用 UTF-8 无 BOM、LF 换行。
3. 先核对 SSH 主机指纹，再把上述两份校验依据、五个附件和同版 [backup-production.sh](../../deploy/backup-production.sh) 上传到树莓派的 `~/.local/share/mc-agent-t/incoming/v0.24.0-<提交前七位>/`。保留原版本的上传目录和程序，备份脚本会读取其中的回退件。

以下命令从树莓派的 incoming 版本目录运行。首次安装可用 `npm install --prefix "$HOME/.local/share/mc-agent-t/tools" --no-save --ignore-scripts pnpm@10.34.9` 准备 pnpm。生产主机已缓存锁文件依赖时可离线构建。首次填充缓存时改用 `pnpm install --frozen-lockfile --prod=false`。

```bash
set -euo pipefail
umask 077
root="$HOME/.local/share/mc-agent-t"
version=0.24.0
mkdir -p "$root"/{releases,shared/data,incoming,tools} "$HOME/.config/systemd/user"
export PATH="/usr/local/bin:$root/tools/node_modules/.bin:$PATH"
archive="mc-agent-t-$version.tar.gz"
mod="mc-agent-orders-$version.jar"
sha256sum -c accepted.sha256
commit=$(cat accepted.commit)
[[ "$commit" =~ ^[0-9a-f]{40}$ ]]
incoming="$root/incoming/v$version-${commit:0:7}"
test "$(pwd -P)" = "$incoming"
test "$(node -p "require('./mc-agent-t-$version.json').commit")" = "$commit"
release="$root/releases/v$version-${commit:0:7}"
mkdir "$release"
tar -xzf "$archive" -C "$release" --strip-components=1
cd "$release"
test "$(node -p 'require("./package.json").version')" = "$version"
pnpm install --offline --frozen-lockfile --prod=false
pnpm typecheck
pnpm lint
pnpm test
pnpm test:escape
pnpm test:foraging
pnpm test:garden
pnpm test:limits
python3 scripts/check-rations.py
pnpm build
python3 -m unittest discover -s tests/ops
# 构建或测试可能创建本地 data 目录。先将其保留在本次 incoming 中，再接入生产数据。
if test -d data; then test ! -L data; mv -T data "$incoming/data-from-build"; fi
ln -sT "$root/shared/data" "$release/data"
```

## 首次安装

将 [agent.env.example](../../deploy/systemd/agent.env.example) 复制为 `$root/shared/agent.env`，核对游戏地址、身份和世界标识。示例使用 `lofii`、离线认证、回环连接及关闭自主作业。使用外部模型时，将 `DEEPSEEK_API_KEY` 和 `DEEPSEEK_MODEL` 存入 `$root/shared/credentials.env`。使用 EasyAuth 的服务器还需在该文件提供已登记游戏账号的 `MC_LOGIN_PASSWORD`。Bot 在游戏连接中使用固定的登录命令，服务端随后开放玩家状态和游戏动作。[EasyAuth 3.5.2](https://github.com/NikitaCartes/EasyAuth/tree/3.5.2)

启用游戏内 `/lofii` 时，把配套 Fabric JAR 安装到服务器的 `mods/`。在 `config/mc-agent-orders.json` 中将 `agent` 和 `world` 分别设为 Agent 的 `MC_USERNAME` 和 `MC_WORLD`，`agentPort` 对应 `HTTP_PORT`，`bridgePort` 对应 `ORDER_BRIDGE_PORT`，`token` 与桥令牌一致。需要交付时再配置相同的单箱维度与坐标。重启 Minecraft 加载模组后启动 Agent。[服务端配置读取](../../packages/fabric/src/mcagent/OrdersMod.java)

无外部凭据时创建空的 `credentials.env`。两个配置文件权限均设为 600，父目录权限设为 700。升级沿用已有凭据。首次启用庇护所时，独立地块需用 `SHELTER_POLICY` 划分施工区与采集区。出生圈试点可使用默认范围。两种模式都要确认有可达的空地、原料和照明物资。配置格式见[配置参考](../reference/configuration.md)。

```sh
chmod 600 "$root/shared/agent.env" "$root/shared/credentials.env"
ln -s "$release" "$root/current.next"
mv -Tf "$root/current.next" "$root/current"
install -m 644 "$release/deploy/systemd/mc-agent-t.service" "$HOME/.config/systemd/user/"
systemctl --user daemon-reload
systemctl --user enable --now mc-agent-t.service
systemctl --user status mc-agent-t.service --no-pager
```

## 升级已有服务

1. 按前文构建新版本目录，在旧服务仍运行时核对发行件和生产数据链接。核对 `timedatectl status` 的时间同步状态、当前北京日、可用磁盘和备份任务。时钟跳变会影响每日额度、复勘时间、登录确认和定时器。与同机云备份错开停服窗口。
2. 进入空服维护窗口，避开已授权和即将启用的[空服农务](../reference/configuration.md#空服农务)时段。执行[备份、回退与恢复](#备份回退与恢复)中的停服备份，确认两份校验清单通过，记录快照路径。
3. 停稳后逐字段对照 Agent 的 `shared/agent.env` 和 Fabric 的 `config/mc-agent-orders.json`。默认保留原配置，包括身份、世界、试点版本、作业范围、额度、原单和凭据。仅在获准时配对修改[额度](../reference/configuration.md#分项额度)或[农务开关](../reference/configuration.md#空服农务)。若获准到树下等麦，向两端已有的时间表加入 `"canopyWait":true`。保留原有时段及其他开关。
4. 将旧 `mc-agent-orders` JAR 移出 `mods/`，安装 `$incoming/$mod`，保留其余模组。比对已安装 JAR 与发行件的 SHA-256，再按上文的 `current.next` 和 `mv -Tf` 两步切换程序目录。如有 unit 更新，安装后执行 `systemctl --user daemon-reload`。
5. 先启动 Minecraft，等状态握手成功后启动 Agent，按下节验收。`shared/data` 保存 SQLite、管理令牌及可选的 Microsoft 缓存。

## 值班与验收

```sh
root="$HOME/.local/share/mc-agent-t"
cd "$root/current"
agentctl() { node --env-file="$root/shared/agent.env" --env-file="$root/shared/credentials.env" dist/apps/cli/main.js "$@"; }
agentctl health
agentctl model-check
agentctl health
agentctl tasks
agentctl restock
agentctl limits
agentctl patrol
agentctl camp
agentctl supplies
agentctl garden
agentctl farm
journalctl --user -u mc-agent-t.service -n 40 --no-pager
```

显式设置 `ADMIN_TOKEN` 时，CLI 和服务须使用同一配置。远程访问可用 `ssh -N -L 3180:127.0.0.1:3180 <运营账户>@<树莓派地址>` 转发端口，再用管理令牌登录本机回环 3180。用 `agentctl stop` 急停任务，用 `systemctl --user stop mc-agent-t` 让角色下线。

| 验收时机 | 要核实的状态 |
| --- | --- |
| 启动后 | 核对 Minecraft 对外状态、当前进程实际加载的模组版本、Agent 版本、游戏身份及模型探测结果。确认桥接和时钟同步有效。动态空服且不在农务窗口时应为 `dynamic / empty`，角色离线，体力和口粮读数未知，不能承诺递交。 |
| 升级后 | 从 v0.23.0 升级时，SQLite 仍为修订 12。比对原单、私信、个人路线、公共路段、地标、复勘次数、原箱凭证、补货规则及余额。用 `limits` 逐项核对日限、累计上限、已用、补额与预占。用 `supplies`、`garden` 核实双端开关、既有地块、用量和待核请求。 |
| 首位玩家认证后 | 对照游戏进退服日志、实际用户名、随身物资和箱存。在 EasyAuth 认证超时窗口结束后复查。按自我照料和领粮授权核对 `survival.enabled`、`rations.policy` 及领粮凭证。 |
| 自然农务窗口 | 用 `agentctl farm` 核实时间表、下一窗口和最新尝试。`dynamic / farming` 仅允许小麦自给。检查真实连接、时段标记、进食、动作和菜圃回执。其他任务和模型用量应无变化，退出后空服应恢复 `dynamic / empty`。 |

**核对等麦位置**　对照 `agentctl farm` 的 `policy.canopyWait` 和 `last.canopy`。每个时段最多一条 `farm.canopyPlan`，申请前先计一步。只有双端确认到达才有 `farm.canopySheltered`。收工后查看 `status`，`stopped` 说明没有确认到达。无合适树冠或有威胁时不会为等麦而移动。不要在生产服制造地形或危险来触发验证。

**遇险后的复查**　用 `agentctl farm` 对照 `policy`、`recent` 和 [`last`](../reference/api.md#空服农务)。`last.recovery.from` 应与上次尝试起点相同，`cause` 应与上次服务端退出码相同。若有 `last.watch.recheck`，确认只观察一只幻翼、等待期间没有移动、视线恢复后才开始连续安全计时。对照 `farm.visibilityWait` 和 `farm.visibilityRestored`。3 秒上限自 `last.watch.since` 起算，不能用退出记录的落盘时刻替代。短撤时比对 `last.retreat` 和步数。复查通过前不得进食、采收、合成或扣账。

**核实成果**　用 `agentctl garden` 查看 `breadPlan`。来源为 `receipts` 时只代表已核回执能证明的麦数，物资仍须上线核实。核对作业时间、回执及 `last.harvested`、`last.bread`。`last.growthMs` 只计等麦时间。`ready` 后仍可能再次遇险。核实同一时段没有重复登录。上次尝试标记可能保留当时的时间表。不要为触发复测而更改标记、时钟、游戏时间或掉落。

**停用**　执行 `agentctl farm-pause`，待角色离线、账目核清后停服。两端同步移除 `canopyWait` 可停用树下等麦。移除 `phantomRecheck` 可停用遮挡等待，移除 `phantomPair` 可停用双目标观察。停用所有幻翼观察时移除上述两项和 `phantomWatch`。启动并对照两端配置后，用 `agentctl farm-resume` 恢复后续授权窗口。

| 症状 | 检查与处理 |
| --- | --- |
| 服务 active 且 online=false | 先查 health.session。empty 表示等待玩家或后续农务窗口，unknown 需核对 Fabric 回环桥及认证快照。有人已认证且仍无法上线时，查系统页 connection.error、游戏版本、网络端口和服务端日志；白名单、封禁或重复会话导致暂停重连，处理后重启 Agent |
| 已配置农务却未上线 | 查看 `agentctl farm` 中的 `summary`、`blocked`、`skipped`、`last` 和服务端日志。检查双端时钟、同步标志、工作台、授权、待核记录、玩家或同名账号占用。不要删记录后重试 |
| configured=true、verified=null | 当前进程尚无成功探测。执行 model-check，检查错误码、模型 ID、账号额度和出站 HTTPS |
| API 返回 401 | 确认操作的端口、数据库路径与 ADMIN_TOKEN 来源是同一服务 |
| 数据库锁被占用 | 检查是否已有进程管理同一路径。停止重复实例后启动目标服务，保留数据库与锁文件 |
| 世界切换或任务暂停 | 核对 MC_WORLD、维度与目标检查点。确认可以继续后，用 CLI resume 恢复对应目标 |
| 两端额度不一致 | 保留相同的授权与原账本，对照 `agentctl limits`、Agent 配置和 Fabric 配置。核对当前补货规则编号与原累计上限，勿用新规则覆盖旧回执。停稳后修正两端配置并重启 |
| 菜圃一直待核 | 比对 `supplies.garden.pending`、游戏服 `mc-agent-orders/garden/pending.json`、`ledger.json` 和 `head.json`，核对旧快照、作物、专用物资、普通食物、木锄耐久及交接回执。证据不足时暂停并保留文件。避免清除标记、手动重发或单独回退账本。 |
| 递交一直待核 | 先查 `supplies.handoff.pending` 和 `blocked`。核对原编号、服务端 `mc-agent-orders/handoffs/pending.json` 与同编号凭证、双方存档和时间。停用递交并保留原始证据，禁止重放扣取、手动删除待核标记或单边恢复。若只有准备记录而无完整实收凭证，需要人工核账。 |
| 领粮一直待核 | 查看 `survival.rations.pending`，核对对应的 Fabric 凭证、原箱标记、箱存与背包。保留原编号，暂停领粮并人工查明异常，勿删账或重发新领取 |
| 口粮不足但不去箱子 | 检查认证会话、值守授权、箱前通路、剩余额度及 `rations.balance` 的观测日期。确认两端使用同一单箱，普通面包数量高于保留量 |

## 备份、回退与恢复

使用“准备版本目录”中的 `incoming` 和 `version`。按[脚本](../../deploy/backup-production.sh)核对机器布局，包括 `minecraft.service`、控制台管道 `/run/minecraft-console/input` 和游戏目录 `/srv/minecraft`。备份包含凭据，目录权限为 700，禁止公开。`shared` 必须是独立普通目录，游戏归档不接受链接或特殊文件。

- 脚本在检查 Fabric 账本前后核实动态会话和游戏端口。存在玩家、作业、未结凭证或账本差异时拒绝备份。未暂停的农务窗口尚未结束或距下一次不超过两分钟时，等待下一个维护机会。
- Agent 停稳后检查 SQLite 目标、动作、预占和补给检查点。游戏端再次确认无人后才正常停服。离线复核游戏归档中的世界元数据、模组、农务标记、菜圃摘要、交付和补货等账本。

```bash
set -eu
umask 077
root="$HOME/.local/share/mc-agent-t"
cd "$incoming"
backup=$(bash ./backup-production.sh "$version")
(cd "$backup" && sha256sum --check --status backup.sha256 && sha256sum --check --status shared.sha256)
```

脚本成功时两项服务均已停止。后续校验不通过时不要切换，先启动旧 Minecraft，再启动原 Agent。若备份过程中失败，脚本会尝试恢复已停止的服务，仍须确认旧服务运行正常。

### 成套回退

1. 先确认切换后有无玩家或角色进度。恢复旧世界会撤销该时点之后的变更。空服时停稳两项服务，另存当前世界、角色存档、配置、账本与数据库，核对需保留的进度。
2. 找到本次升级前的 `pre-v0.24.0-*` 快照并核实两份校验清单和 `release-path` 指向的旧程序。即使 SQLite 修订号相同，旧程序也可能无法读取 `canopyWait`、树下等候记录或菜圃回执中的麦数。
3. 成套替换 `shared`、世界、模组、EasyAuth、游戏配置和账本，避免混入新收据或新数据库。恢复同一时点的玩家与角色背包、种植格、交付和领粮凭据。
4. 还原快照中的 systemd 用户单元，执行 `systemctl --user daemon-reload`，将 `current` 原子指向 `release-path` 记录的旧目录。先启动 Minecraft，再启动 Agent，按[值班与验收](#值班与验收)核对旧版本、实物、凭据和服务状态。

在私有交接记录中保存快照路径、世界归档摘要、目标提交和旧版本目录。清理历史备份前，先核对保留快照的归档摘要和数据库完整性，并确认其 `release-path` 对应的程序仍可用。
