# MC-Agent-T

[![CI](https://github.com/antifield26/mc-agent-t/actions/workflows/ci.yml/badge.svg)](https://github.com/antifield26/mc-agent-t/actions/workflows/ci.yml) · [MIT](LICENSE) · [English quick start](docs/quickstart.en.md)

MC-Agent-T 是一个用 TypeScript 和 Java 开发的 Minecraft Java Edition 生存协作 Agent。它通过 Mineflayer 扮演普通玩家 **lofii**，通过配套的 Fabric 服务端模组核实玩家身份和交付结果。可先在本地模拟世界试用。

在配置了 EasyAuth、DeepSeek 和营地职责的服务器上，玩家可以这样与 lofii 合作。

| 游戏内对话 | lofii 会怎样做 |
| --- | --- |
| `/lofii 空服农务` | 私查上一次收麦、做面包或收工的原因，以及下一次可能上线的时间。 |
| `/lofii 菜圃` | 私查两格作物的长势、现有种子和小麦、收获额度及下一步。 |
| `/lofii 补给` | 查看随身口粮、能否自行取得补给、还缺什么，以及最近一次实际收到了什么。 |
| `/lofii 递交 面包 2` | 开启当面递交后，先向本人核对普通面包的数量，再等本人逐次确认。 |
| `/lofii 营地进度` | 私下说明木屋建到哪一步、上次选址看到了什么，以及何时能再看。 |
| `/lofii 刚才怎么跑开了？还够吃吗？` | 开启自我照料后，私下说明身体状况、随身口粮、最近一次避险和续办情况。 |
| `/lofii 请你带我去营地共用箱` | 检查授权和路面，等同行者跟上。走过的公共路段可以用于下一次补货。 |
| `/lofii 上次你带我走的那条路现在还能走吗？` | 私下回答本人，区分路面受阻、已修复待复走和当前无法核实。 |
| `/lofii 我先放两根，剩下的你补` | 在已有补货职责内约定分工，交付前重新核对箱内实数。 |

模型提出计划，本地检查权限、物资和地形，执行后再查背包、箱存、方块或服务端回执。默认动态会话下，首位玩家认证后 lofii 上线，空服时暂停工作并在等候重连后退服。运营者可另外授权下面的空服农务。可用能力和长期愿景分别见[玩家指南](docs/player-guide.md)和[项目愿景](PROJECT.md)。

| 想做什么 | 入口 |
| --- | --- |
| 让 lofii 带路回家、查询路况、共同补货或修改管理员订单 | [游戏内使用指南](docs/player-guide.md) |
| 在树莓派安装、升级、检查服务或恢复备份 | [生产运维手册](docs/deployment/production.md) |
| 修改代码或复现隔离服验收 | [开发与发布约定](CONTRIBUTING.md) |
| 了解长期开发目标和本版交付情况 | [项目愿景](PROJECT.md) · [版本与验收索引](docs/validation.md) |

## v0.20.0 空服短撤

没人进服时，lofii 也可以按时照料自己的小麦。先在两端[启用空服农务](docs/reference/configuration.md#空服农务)，为每天选定最多四个时段，每段最多 20 分钟。到点先查是否空服，有人进入、口粮够四份或即将到点就结束。遗漏的时段不会补跑。

遇险时默认收工。如果登录点旁一直有苦力怕，运营者可在双方的农务时间表里加上 `"retreat":true`。只遇到一只相距 7 至 9 格、未点燃也未蓄爆的普通苦力怕时，lofii 会先确认身体状况和整条平路，再尝试走远。每个窗口只试一次，最多走 12 格，连同复查最多 15 秒。连续安全至少 4 秒后才会重新评估农务。受伤、出现其他危险、失去观察或退路被挡时立即退出。

从空背包出发，lofii 可以打短草找种子、采一段天然橡木制锄，在授权的水边空地种麦。成熟后留种复种，三份自种小麦做一个面包。小麦和胡萝卜仍共用两格和收获额度。落空也计清障，作物需要自然生长，一个窗口未必能吃上面包。空服期间不开箱、不施工、不调用模型。角色上线会推动世界时间和生物活动，仍有受伤风险。

[玩家指南](docs/player-guide.md#没人在线时会做什么) · [本版计划与验收](docs/releases/v0.20.0.md) · [升级与回退](docs/deployment/production.md)

## 额度管理

运营者可用 `pnpm cli limits` 核对当前上限、已用量和待核占用。通过 `GAME_LIMITS` 分项调整已有授权，保留原单、已支出额度和人工补额。部署示例把现有游戏日限调为两倍、累计限额调为四倍，值守模型和单任务预算调为两倍。未配置时沿用原值。

补货按原规则的入箱回执逐笔核账，备料前先检查额度。菜圃和领粮会复核双端策略。停服备份在生产服务运行时和归档后各检查一次游戏账本。

[配置与双端核对](docs/reference/configuration.md#分项额度)

## 营地菜圃与留种复种

在找不到野果、箱里又没余粮的营地，管理员可以请 lofii 照料最多两格胡萝卜。先在水边瞄准地块，输入 `/lofii 来看菜地`。见面后逐格确认托管现有作物，或指定空地，再分别交付普通木锄和种用胡萝卜。两端默认关闭，胡萝卜地块只能由游戏内管理员当面指定。

有认证玩家在线、现场安全且口粮不足时，lofii 会比较成熟胡萝卜、浆果和共用箱的实际路程。每次只收一株，按游戏掉落实数留一根复种，剩余带回背包。两格默认每天最多收 4 株，累计 16 株。用 `/lofii 菜圃` 或管理页查看结果。

[开始种菜](docs/player-guide.md#营地菜圃) · [启用与停用](docs/reference/configuration.md#营地菜圃) · [管理接口](docs/reference/api.md#营地菜圃)

## 自主觅食与当面补给

缺粮时，lofii 会在已有授权内比较成熟浆果和可以领粮的共用箱。隔墙的灌木不再挡住其他选择。路程相同的两处浆果，它会先去最近确实采到过的地方。旧经验只能用于排序，每次出发和采摘仍需检查现场。

管理员可以单独开启当面递交。拿着普通面包靠近 lofii，按私信确认，最多补到随身 4 份口粮。木屋原单复勘确认缺照明时，也可以递交 1 支普通火把。每笔都需要本人确认，`/lofii 我的递交` 可私查最近一次交接结果。领粮、值守、施工和复勘额度保持不变。

[玩家操作](docs/player-guide.md#当面递交物资) · [双端配置](docs/reference/configuration.md#自主觅食与当面递交) · [管理接口](docs/reference/api.md#补给与交接)

## 营地木屋与现场复勘

如果营地木屋因为找不到场地而尚未动工，lofii 可以记住原单，等玩家在线、身体状况允许且手头空闲时再看一次。它会重新检查地面、入口、设施和通路，核算木材、照明和工位，再决定能否施工。复勘找到地块却无法取得煤时，原单会等背包有可用的火把、煤，或重新看到可安全到达的露天煤矿石，再按原时限复查。重启保留次数，管理员可以随时暂停。

在已授权的出生圈内单独开启 `PILOT_SITE_REVIEW=true`。默认关闭。启用后默认每个北京时间自然日最多 3 次，原单累计 9 次。查看控制台「营地木屋」或运行 `pnpm cli camp`。[配置与停用](docs/reference/configuration.md#营地木屋复勘) · [生存与领粮](docs/reference/configuration.md#生存与领粮)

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

浏览器打开 <http://127.0.0.1:3180> 可查看同一批任务。默认管理令牌在本机 `data/admin-token`。前台进程可用 Ctrl+C 关闭，`pnpm cli stop` 则会锁存全局急停。连接真实服务器的账号、世界和地块准备见[安装与操作](docs/development/setup.md)。

## 连接真实世界

本版联测环境为 Minecraft Java 26.1.2、JDK 25、Fabric Loader 0.20.1、Fabric API 和 EasyAuth 3.5.2。编译模组还需 Python 3.11+ 和自行准备的官方服务端 JAR。自由文本理解需单独配置 DeepSeek。先在独立世界验证，确认授权范围和备份后再启用自动作业。

请勿公开管理端口或提交私有配置、游戏存档和玩家对话。[安装与配置](docs/development/setup.md) · [安全报告](SECURITY.md)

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
