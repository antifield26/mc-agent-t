# MC-Agent-T

[![CI](https://github.com/antifield26/mc-agent-t/actions/workflows/ci.yml/badge.svg)](https://github.com/antifield26/mc-agent-t/actions/workflows/ci.yml) · [MIT](LICENSE) · [English quick start](docs/quickstart.en.md)

MC-Agent-T 是一个用 TypeScript 和 Java 开发的 Minecraft Java Edition 生存协作 Agent。它通过 Mineflayer 扮演普通玩家 **lofii**，通过配套的 Fabric 服务端模组核实玩家身份和交付结果。可先在本地模拟世界试用。

## 在本机运行模拟世界

在新检出的目录中使用 Node.js 26 和 pnpm 10.34.9。默认的 Mock 世界可离线执行示例任务，无需 Minecraft 账号或模型密钥。已有 `.env` 的工作区请先核对 `ADAPTER=mock`、端口和数据路径。

```sh
git clone https://github.com/antifield26/mc-agent-t.git
cd mc-agent-t
pnpm install --frozen-lockfile
pnpm build
pnpm start
```

保持服务运行，在同一目录另开终端执行以下命令。`goal` 返回任务编号，用 `pnpm cli task <id>` 查看这张单的状态和逐步结果。

```sh
pnpm cli health
pnpm cli goal "帮我收集 8 个橡木原木。"
pnpm cli tasks
```

浏览器打开 <http://127.0.0.1:3180> 可查看同一批任务。默认管理令牌在本机 `data/admin-token`。用 Ctrl+C 关闭前台进程。`pnpm cli stop` 会锁存全局急停。

## 连接真实世界

在隔离世界中准备 Minecraft Java 26.1.2、JDK 25、Fabric Loader 0.20.1、Fabric API 和 EasyAuth 3.5.2。编译模组还需 Python 3.11+ 和官方服务端 JAR。按[安装与操作](docs/development/setup.md)配置专用账号、作业区和服务端桥。请勿公开管理端口或提交私有配置、游戏存档和玩家对话。

玩家通过 EasyAuth 后，可以用以下命令查询或协作。具体操作取决于本服授权。自由文本需要配置 DeepSeek。模型提出计划后，本地核对权限、物资和地形，执行后再查背包、箱存、方块或服务端回执。

| 游戏内对话 | lofii 会怎样做 |
| --- | --- |
| `/lofii 空服农务` | 私查上次作业结果、连续遇险记录、最近收成和下次上线机会。 |
| `/lofii 菜圃` | 私查两格作物的长势、现有种子和小麦、收获额度及下一步。 |
| `/lofii 补给` | 查看随身口粮、能否自行取得补给、还缺什么，以及最近一次实际收到了什么。 |
| `/lofii 递交 面包 2` | 开启当面递交后，先向本人核对普通面包的数量，再等本人逐次确认。 |
| `/lofii 营地进度` | 私下说明木屋建到哪一步、上次选址看到了什么，以及何时能再看。 |
| `/lofii 刚才怎么跑开了？还够吃吗？` | 开启自我照料后，私下说明身体状况、随身口粮、最近一次避险和续办情况。 |
| `/lofii 请你带我去营地共用箱` | 检查授权和路面，等同行者跟上。走过的公共路段可以用于下一次补货。 |
| `/lofii 上次你带我走的那条路现在还能走吗？` | 私下回答本人，区分路面受阻、已修复待复走和当前无法核实。 |
| `/lofii 我先放两根，剩下的你补` | 在已有补货职责内约定分工，交付前重新核对箱内实数。 |

## 空服农务

配置了 Fabric 桥的 Minecraft 实例默认使用动态会话。首位玩家认证后 lofii 上线，最后一人离开后暂停常规作业，等候重连后退服。

运营者可在两端[单独开启空服农务](docs/reference/configuration.md#空服农务)。每天最多四个时段，每段最多 20 分钟，每段只试一次。lofii 可以从空背包开始找种子、制锄、种麦和做面包，也可以吃随身口粮。无人在线时不开箱、不施工、不调用模型。有人进入、口粮够四份或即将到点就结束。上线会推动世界时间和生物活动，仍有受伤风险。

遇险默认收工。按[双端设置](docs/reference/configuration.md#空服农务)，运营者可单独允许苦力怕短撤、登录时原地观察幻翼，以及同时追踪两只幻翼。三种情况共用每个时段一次机会，含复查最多 15 秒。

- 苦力怕短撤只允许一只未点燃且未蓄爆的普通苦力怕，相距 7 至 9 格，退路为核实过的平路，最多走 12 格。
- 原地观察要求一只普通幻翼相距 8 至 9 格且高出至少 5 格。另行授权后，可同时观察第二只相距 12 至 17 格且高出至少 8 格的普通幻翼。观察时不移动。所有目标都至少相距 12 格才开始复查。

两端连续确认安全至少 4 秒后才重新评估农务。幻翼靠近、受伤、失去观察或再次遇险立即退出。用 `pnpm cli farm` 或[游戏内私查](docs/player-guide.md#没人在线时会做什么)了解收工原因。

## 额度管理

用 `pnpm cli limits` 核对上限、已用量与待核占用。[分项额度](docs/reference/configuration.md#分项额度)只调整已有授权，保留原单、已支出额度和人工补额。菜圃、领粮和补货的配置须与 Fabric 核对。

## 营地菜圃与留种复种

[菜圃](docs/player-guide.md#营地菜圃)默认关闭。管理员可以当面指定胡萝卜地块，另行授权后 lofii 可自选空地种麦。两种作物共用两个固定位置，默认每天最多收 4 株、累计 16 株。每株留种复种，三份自种小麦做一个面包。一株成熟麦暂时够不到时，若另一株只差成熟即可安全收获，lofii 会在剩余时段内等它长大。

## 自主觅食与当面补给

缺粮时，lofii 会检查成熟胡萝卜、浆果和共用箱的授权与安全路程。启用[当面递交](docs/player-guide.md#当面递交物资)后，玩家可以逐笔确认，用普通面包补足四份口粮，或为复勘确认缺照明的木屋递交一支普通火把。

## 营地木屋与现场复勘

[自动复勘](docs/reference/configuration.md#营地木屋复勘)默认关闭。启用后，因无场地暂停的原单可在玩家在线、身体状况允许且空闲时重新选址。默认每天最多 3 次、原单累计 9 次。用 `pnpm cli camp` 查看原单状态和最近一次勘察结果。空服农务不会恢复暂停的木屋单。

## 仓库结构

| 路径 | 职责 |
| --- | --- |
| `apps/agent/`、`apps/cli/` | 服务入口、生命周期与管理命令 |
| `apps/server/`、`apps/dashboard/` | 管理 API、WebSocket 与控制台 |
| `packages/engine/` | 现场感知、对话、规划、调度、技能、记忆和学习 |
| `packages/fabric/` | 游戏指令、认证身份、现场读数、私信与交付回执 |
| `scripts/`、`tests/`、`deploy/` | 隔离服夹具、工程与运维测试、发布和部署脚本 |

[完整文档索引](docs/README.md) · [变更记录](CHANGELOG.md)

## 参与开发

请先阅读[贡献指南](CONTRIBUTING.md)。提交修复时附上最小复现步骤和验证结果。项目代码和文档采用 [MIT 许可证](LICENSE)。第三方依赖、游戏客户端、服务端及其资产遵循各自的许可。本项目与 Mojang 或 Microsoft 无隶属关系。

[玩家指南](docs/player-guide.md) · [生产运维](docs/deployment/production.md) · [安全报告](SECURITY.md) · [项目愿景](PROJECT.md) · [版本与验收索引](docs/validation.md)
