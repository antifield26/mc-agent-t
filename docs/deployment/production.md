# 树莓派原生部署与恢复

本手册使用普通运营账户的 systemd 用户服务。先确认目标 Java 版本和端口、Agent 专用身份的白名单资格、Node.js 26 和 pnpm 10.34.9。用 `loginctl show-user "$USER" -p Linger` 核对用户服务是否可在登出后运行。首次上线前确认同名玩家没有占用会话。

各次成套升级的脱敏核验摘要见[验收记录](../validation.md)。发行件校验在持有标签及发行件的工作区执行，下文的服务管理命令在树莓派执行。

## 准备版本目录

> 请从含有验收记录的主分支核验发布标签。将 Release 中的源码包、模组、各自的 `.sha256` 和 JSON 清单共五个附件下载到 `artifacts/`。GitHub 自动生成的源代码压缩包与发布清单中的归档格式不同。旧版安装需自行保留原版成套发行件和回退点。

本手册以 v0.20.0 升级至 v0.21.0 为例。先在有正式标签和验收记录的工作区运行 `python scripts/verify-release.py 0.21.0`（Python 3.11+）。它将本地附注标签、已提交的验收记录、发行清单摘要、两份发行件及校验文件逐一比对。把输出的两行以 UTF-8 无 BOM、LF 换行保存为 `accepted.sha256`，把 `git rev-parse 'v0.21.0^{commit}'` 的输出以相同格式保存为 `accepted.commit`。通过已核验指纹的 SSH，将 `accepted.sha256`、`accepted.commit`、五个发行附件和配套的 `deploy/backup-production.sh` 送到目标账户的 `incoming/v0.21.0-<提交前七位>/`。以后的升级使用相应版本的标签和验收记录。升级使用主机已有的凭据。

以下命令从树莓派的 incoming 版本目录运行。首次安装可先用 `npm install --prefix "$HOME/.local/share/mc-agent-t/tools" --no-save --ignore-scripts pnpm@10.34.9` 准备 pnpm。生产主机已缓存锁文件依赖时可离线构建；首次填充缓存时运行 `pnpm install --frozen-lockfile --prod=false`。

```bash
set -euo pipefail
umask 077
root="$HOME/.local/share/mc-agent-t"
version=0.21.0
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

首次安装将 `deploy/systemd/agent.env.example` 复制为 `$root/shared/agent.env`，核对游戏地址、身份和世界标识。示例使用 `lofii`、离线认证、回环连接及关闭自主作业。将 `DEEPSEEK_API_KEY` 和 `DEEPSEEK_MODEL` 存入 `$root/shared/credentials.env`，本版使用 `deepseek-flash`。使用 EasyAuth 的服务器还需在该文件提供已登记游戏账号的 `MC_LOGIN_PASSWORD`。Bot 在游戏连接中使用固定的登录命令，服务端随后开放玩家状态和游戏动作。[EasyAuth 3.5.2](https://github.com/NikitaCartes/EasyAuth/tree/3.5.2)

启用游戏内 `/lofii` 时，把配套 Fabric JAR 安装到服务器的 `mods/`。在 `config/mc-agent-orders.json` 中将 `agent` 和 `world` 分别设为 Agent 的 `MC_USERNAME` 和 `MC_WORLD`，`agentPort` 对应 `HTTP_PORT`，`bridgePort` 对应 `ORDER_BRIDGE_PORT`，`token` 与桥令牌一致。需要交付时再配置相同的单箱维度与坐标。重启 Minecraft 加载模组后启动 Agent。[服务端配置读取](../../packages/fabric/src/mcagent/OrdersMod.java)

无外部凭据时可创建空的 credentials.env。两个配置文件权限均设为 600，父目录权限设为 700。升级沿用已有凭据。首次启用庇护所时，独立地块需用 `SHELTER_POLICY` 划分施工区与采集区。出生圈试点可使用默认范围。两种模式都要确认有可达的空地、原料和照明物资。配置格式见[配置参考](../reference/configuration.md)。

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
3. 两项服务均停止后，按[分项额度](../reference/configuration.md#分项额度)在 `shared/agent.env` 和 Fabric 的 `config/mc-agent-orders.json` 同步应用获准的上限。逐字段比较修改前后的配置，只保留计划中的差异。保留试点版本、值守标识、作业范围、能力开关、复勘原单、补货原规则、领粮箱底和授权凭证。保持既有[当面递交](../reference/configuration.md#自主觅食与当面递交)与[菜圃](../reference/configuration.md#营地菜圃)的玩家确认流程。无调额需求时保持原配置。要启用登录点幻翼观察，须另获授权。将 `"phantomWatch":true` 加到既有的 `CAMP_FARM_SHIFT` 和 `farmShift` 里。两端用同一对象，启用校时要求时检查两项服务都能看到同步标志。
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

显式设置 `ADMIN_TOKEN` 时，CLI 必须使用与服务相同的配置。通过 `ssh -N -L 3180:127.0.0.1:3180 <运营账户>@<树莓派地址>` 转发端口后，在本机浏览器打开回环 3180，使用管理令牌登录。核对外网 Minecraft 状态、服务端玩家加入记录、Agent 版本和实际用户名，并在 EasyAuth 的认证超时窗口结束后复查。升级后核对同一批旧订单凭证及补货用量、余额和实际库存。用 `agentctl stop` 紧急停止任务，用 `systemctl --user stop mc-agent-t` 让 Bot 下线。

小麦自给需要在停服窗口按[配置说明](../reference/configuration.md#小麦自给)单独开启，核对两端的工作台、有效范围与原有地块。不要改动原授权编号、额度、已有位置或用量。未启用时保留原菜圃行为。

从 v0.20.0 升至 v0.21.0 时，SQLite 保持修订 12。用 `agentctl limits` 逐项对照变更前后的日限、累计限额、人工补额、已用及待核占用。复核补货编号、原上限、触发线、目标、已用及新余额，按 Fabric 的原登记确认匹配。空服时尚无新观测的项目保留未知。用 `agentctl camp` 核实原单、状态和自动复勘开关。用 `agentctl supplies` 检查双端开关和待核记录。用 `agentctl garden` 检查双端菜圃开关和账本，曾经启用过的地块和用量须与升级前一致。在农务窗口外，空服不应提供实时口粮数或可递交承诺。未进入农务时原单的勘察次数、动作和用量应保持不变。核对订单关联、待发私信、个人路线、公共路段、地标、补货余额及 Fabric 原箱回执。空服时预期为 `dynamic / empty` 且 lofii 离线。确认管理端 `survival.enabled` 和 `rations.policy` 与实际授权一致，此时体力和随身食物读数为空。首位玩家认证后再看实时状态，按领粮记录与箱存核对实际发生的领取。检查模型连通性和对外状态握手时无需让角色上线。

核对 `policy.retreat`、`policy.phantomWatch` 和服务端时间表。自然窗口内发生幻翼观察时，核对 `last.watch` 和事件时间，观察中不应发生移动。自然窗口内发生短撤时比对 `last.retreat`、`last.steps` 和事件时间。核实复查通过前没有采收、合成、用餐或物资记账，也没有模型调用、其他任务或再次登录。旧时间表仍留在服务端上次尝试标记里是正常现象。不要修改标记来触发复测。

授权空服农务后，在 `agentctl farm` 核对双端连接、时间表、下一窗口和最近一次尝试。到时只观察，不调整主机时钟、游戏时间或生产掉落。`dynamic / farming` 只允许空服农务。核对真实连接、进退服日志、服务端时段标记、动作及菜圃回执、模型用量和其他原单。结束后无玩家时应恢复 `dynamic / empty`。临时停用可执行 `agentctl farm-pause`，解除用 `agentctl farm-resume`。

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

在空服维护窗口，从对应版本的上传目录运行配套脚本。下面的命令沿用“准备版本目录”中设定的 `incoming` 和 `version`。它在检查 Fabric 账本前后两次核对动态会话和游戏端口。农务仍在运行、许可未释放、时段尚未结束或两分钟内即将开始时等待。另查未结案的农务记录和服务端尝试标记。停服前先检查 Fabric，离线归档完成后复查。未结的交付、补货、赠送、领粮、菜圃或当面递交记录，以及菜圃摘要不符或补货实收与累计数不一致，都会阻止升级。Agent 停稳后还会复查 SQLite 的全部目标、待核动作、预占和补给检查点。停止 Agent 后，Minecraft 在同一条控制台指令中确认全服无人并正常停服。若复核时有人进服，或备份失败，脚本会重新启动原服务。脚本成功时两项服务都已停止。备份含凭据，目录权限为 700。shared 必须是独立的普通目录，保留普通文件和目录。游戏归档不接受符号链接、硬链接或特殊条目，脚本会核对非空的世界元数据及归档中模组与回退件的一致性。[备份脚本](../../deploy/backup-production.sh)

```bash
set -eu
umask 077
root="$HOME/.local/share/mc-agent-t"
cd "$incoming"
backup=$(bash ./backup-production.sh "$version")
(cd "$backup" && sha256sum --check --status backup.sha256 && sha256sum --check --status shared.sha256)
```

停服检查未通过时，恢复旧 Agent 并等下一次维护窗口。备份完成后可按升级流程切换，或依次启动原 Minecraft 和原 Agent。

v0.20.0 的时间表、尝试标记和农务记录可直接升级。要停用幻翼观察，先暂停空服农务，在停服窗口移除两端的 `phantomWatch`，重启并确认一致后再恢复后续窗口。保留所有已写的尝试标记。v0.20.0 无法直接读取含新开关的标记或带 `recent` 的跨窗记录，降级须成套恢复。

从 v0.21.0 回退时，使用此次停服产生的 `pre-v0.21.0-*` 快照，恢复其中记录的 v0.20.0 Agent、Fabric 模组、修订号 12 的 SQLite 及其授权配置。即使修订号相同，世界、双方背包、菜圃账本、递交凭证、领粮与交付账本仍须成套恢复。先在空服窗口停稳两项服务，另存切换后的世界、账本及数据库，核对快照之后的玩家进度。校验上述两份摘要后，整体替换 `shared`、世界、模组、EasyAuth、配置和账本，防止升级后新增的数据库或收据混入旧快照。还原备份的 systemd 用户单元并执行 `daemon-reload`，将 `current` 原子指向 `release-path` 记录的旧目录。先启动 Minecraft，再启动 Agent。复查 `health`、`tasks`、`model-check`、旧凭证和共用箱实物。恢复旧世界会撤销快照后的游戏进度，如已有玩家活动，应先确定需保留的进度。

切换记录应保存本次回退快照路径、世界归档摘要、目标提交和旧版本目录。历次回退点可从[版本与验收索引](../validation.md)进入对应生产切换记录查阅。清理历史备份前，先核对保留快照的归档摘要和数据库完整性，并确认其 `release-path` 对应的程序仍可用。
