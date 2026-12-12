# 树莓派原生部署与恢复

本手册使用普通运营账户的 systemd 用户服务。先确认目标 Java 版本和端口、Agent 专用身份的白名单资格、Node.js 26 和 pnpm 10.34.9。用 `loginctl show-user "$USER" -p Linger` 核对用户服务是否可在登出后运行。首次上线前确认同名玩家没有占用会话。

最近一次成套升级的脱敏核验摘要见 [v0.12.0 生产切换](../releases/v0.12.0.md#生产切换)。发行件校验在持有标签及发行件的工作区执行，下文的服务管理命令在树莓派执行。

## 准备版本目录

> 下面使用历史版本演示配套校验。GitHub 初始快照不含这些旧标签与发行件，直接在新克隆中校验旧版会失败。首次试用请先按[开发约定](../../CONTRIBUTING.md#隔离服验收)构建和验证。部署自建版本时使用自己验收过的提交、标签和发行清单，回退目录与校验记录保存在私有环境。

本手册以 v0.11.1 升级至 v0.12.0 为例。先在有正式标签和验收记录的工作区运行 `python scripts/verify-release.py 0.12.0`（Python 3.11+）。它将本地标签、已提交的验收记录、发行清单和两份发行件的 SHA-256 逐一比对。把输出的两行以 UTF-8 无 BOM、LF 换行保存为 `accepted.sha256`，把 `git rev-parse 'v0.12.0^{commit}'` 的输出以相同格式保存为 `accepted.commit`。通过已核验指纹的 SSH，将两份校验文件、源码包、Fabric JAR、发行清单和配套的 `deploy/backup-production.sh` 送到目标账户的 `incoming/v0.12.0-<提交前七位>/`。以后的升级使用相应版本的标签和验收记录。升级使用主机已有的凭据。

以下命令从树莓派的 incoming 版本目录运行。首次安装可先用 `npm install --prefix "$HOME/.local/share/mc-agent-t/tools" --no-save --ignore-scripts pnpm@10.34.9` 准备 pnpm。生产主机已缓存锁文件依赖时可离线构建；首次填充缓存时运行 `pnpm install --frozen-lockfile --prod=false`。

```bash
set -euo pipefail
umask 077
root="$HOME/.local/share/mc-agent-t"
version=0.12.0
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

1. 按前文构建新版本目录，在旧服务仍运行时核对发行件和生产数据链接。
2. 进入空服维护窗口，执行[备份、回退与恢复](#备份回退与恢复)中的停服备份，确认两份校验清单通过，记录快照路径。
3. 在两项服务均已停止时，将旧 `mc-agent-orders` JAR 移出 `mods/`，安装 `$incoming/$mod`，保留其余模组。比对已安装 JAR 与发行件的 SHA-256，再按上文的 `current.next` 和 `mv -Tf` 两步切换程序目录。如有 unit 更新，安装后执行 `systemctl --user daemon-reload`。
4. 先启动 Minecraft，等状态握手成功后启动 Agent，按下节验收。`shared/data` 保存 SQLite、管理令牌及可选的 Microsoft 缓存。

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
agentctl patrol
journalctl --user -u mc-agent-t.service -n 40 --no-pager
```

显式设置 `ADMIN_TOKEN` 时，CLI 必须使用与服务相同的配置。通过 `ssh -N -L 3180:127.0.0.1:3180 <运营账户>@<树莓派地址>` 转发端口后，在本机浏览器打开回环 3180，使用管理令牌登录。核对外网 Minecraft 状态、服务端玩家加入记录、Agent 版本和实际用户名，并在 EasyAuth 的认证超时窗口结束后复查。升级后核对同一批旧订单凭证及补货用量、余额和实际库存。用 `agentctl stop` 紧急停止任务，用 `systemctl --user stop mc-agent-t` 让 Bot 下线。

从 v0.11.1 切换至 v0.12.0 时，SQLite 从修订 11 升至 12。首次启动时，`road_edges` 和 `landmark_observations` 都从空表开始。若已有玩家上线，按上线后的实测和行动记录复核新增行。离线时 `spatial.historical` 为 `true`。对照停服快照核对旧订单与目标的关联、个人路线、待发私信、补货余额及 Fabric 回执。检查箱前通路时，先核实通行权限，再用快照检查路面、脚下支撑和头顶净空。实际步行还须在游戏内复查危险和两人位置。用只读方式检查共用箱实物和模型连通性。空服时 `dynamic / empty` 且 lofii 离线是预期状态。多次认证登录和同行实测来自隔离服，生产观察单独记录。

| 症状 | 检查与处理 |
| --- | --- |
| 服务 active 且 online=false | 先查 health.session。empty 表示等待玩家，unknown 需核对 Fabric 回环桥及认证快照。有人已认证且仍无法上线时，查系统页 connection.error、游戏版本、网络端口和服务端日志；白名单、封禁或重复会话导致暂停重连，处理后重启 Agent |
| configured=true、verified=null | 当前进程尚无成功探测。执行 model-check，检查错误码、模型 ID、账号额度和出站 HTTPS |
| API 返回 401 | 确认操作的端口、数据库路径与 ADMIN_TOKEN 来源是同一服务 |
| 数据库锁被占用 | 检查是否已有进程管理同一路径。停止重复实例后启动目标服务，保留数据库与锁文件 |
| 世界切换或任务暂停 | 核对 MC_WORLD、维度与目标检查点。确认可以继续后，用 CLI resume 恢复对应目标 |

## 备份、回退与恢复

在空服维护窗口，从对应版本的上传目录运行配套脚本。下面的命令沿用“准备版本目录”中设定的 `incoming` 和 `version`。它检查动态会话、游戏端口连接、未决任务和回执。停止 Agent 后，Minecraft 在同一条控制台指令中确认全服无人并正常停服。若复核时有人进服，或备份失败，脚本会重新启动原服务。脚本成功时两项服务都已停止。备份含凭据，目录权限为 700。[备份脚本](../../deploy/backup-production.sh)

```bash
set -eu
umask 077
root="$HOME/.local/share/mc-agent-t"
cd "$incoming"
backup=$(bash ./backup-production.sh "$version")
(cd "$backup" && sha256sum --check --status backup.sha256 && sha256sum --check --status shared.sha256)
```

停服检查未通过时，恢复旧 Agent 并等下一次维护窗口。备份完成后可按升级流程切换，或依次启动原 Minecraft 和原 Agent。

从 v0.12.0 回退时，使用此次停服产生的 `pre-v0.12.0-*` 快照，恢复其中记录的 v0.11.1 Agent、Fabric 模组、修订号 11 的 SQLite 及其授权配置。旧版不能直接打开修订 12 的数据库。先在空服窗口停稳两项服务，另存切换后的世界、账本及数据库，核对快照之后的玩家进度。校验上述两份摘要后，整体替换 `shared`、世界、模组、EasyAuth、配置和账本，防止升级后新增的数据库或收据混入旧快照。还原备份的 systemd 用户单元并执行 `daemon-reload`，将 `current` 原子指向 `release-path` 记录的旧目录。先启动 Minecraft，再启动 Agent。复查 `health`、`tasks`、`model-check`、旧凭证和共用箱实物。恢复旧世界会撤销快照后的游戏进度，如已有玩家活动，应先确定需保留的进度。

切换记录应保存本次回退快照路径、世界归档摘要、目标提交和旧版本目录。历次回退点可从[版本与验收索引](../validation.md)进入对应生产切换记录查阅。清理历史备份前，先核对保留快照的归档摘要和数据库完整性，并确认其 `release-path` 对应的程序仍可用。
