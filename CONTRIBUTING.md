# 开发与发布约定

## 提交改动

从 GitHub 的 `main` 创建主题分支。每个 Pull Request 聚焦一个可验证的行为，说明问题、变更、复现步骤和测试结果。涉及玩家权限、账本迁移或任务恢复的改动，请同时说明失败时的处理和回退路径。文档修正可以直接提交 PR。

普通问题请附提交号、运行环境和最小复现。使用虚构账户与世界，不要上传原始日志、令牌、存档或生产证据。安全问题走[私密渠道](SECURITY.md)。本项目采用 [MIT 许可证](LICENSE)。

在仓库根目录使用 Node.js 26 和 `package.json` 锁定的 pnpm 10.34.9。应用与引擎共享根锁文件，内部包保持私有。发布时配套构建 Agent、CLI、Dashboard 和 Fabric 服务端模组。

| 目录 | 修改边界 |
| --- | --- |
| apps/agent、apps/server | 生命周期、HTTP、WebSocket 与认证 |
| apps/cli、apps/dashboard | 用户交互，经管理接口访问运行时 |
| packages/engine | 公共契约、适配器、规划、调度、技能、记忆与模型 |
| packages/fabric | EasyAuth 身份核验、私密回执、交付与补货账本 |
| tests、scripts | 回归测试、隔离 Java 验收与版本归档 |
| deploy、docs | 服务模板、配置契约、架构决定、发布与恢复说明 |

变更技能时同步更新参数契约、注册表、授权规则、执行后验证和针对性用例。协议相关代码放在 embodiment；认知层通过适配器观察世界。改变 API、配置默认值或恢复语义时更新相应参考页。新增依赖必须进入 pnpm-lock.yaml；共享接口保持 TypeScript strict。源码、测试和文档均使用 UTF-8。

## 本地检查

从新检出目录执行以下检查。Vitest 使用 Mock、接口注入及临时 Git 仓库，发布回归用例需要 Git、tar 和 Python，涉及游戏动作的验收使用隔离 Java 世界。生产复验使用只读接口。

```sh
pnpm install --frozen-lockfile
pnpm docs:check
pnpm typecheck
pnpm lint
pnpm test
pnpm test:rations
pnpm test:escape
pnpm test:foraging
pnpm test:garden
pnpm test:limits
pnpm build
```

文档检查和发布测试使用 Python 3.11+，请保证 `python` 命令可用。`test:rations` 用 JDK 17 或更高版本离线核对口粮、菜圃用量、小麦处理、6,000 组短撤地形和幻翼观察的距离与时限，再用 Node.js 逐项对照 93,708 组 Java 与 TypeScript 时段判断。Linux 还需运行 `python -m unittest discover -s tests/ops`。GitHub 上的[自动检查](.github/workflows/ci.yml)在 Ubuntu 环境运行这些步骤，无需游戏账号、服务端文件或模型密钥。

`test:limits` 固定种子执行 6,000 次额度状态变更，逐项核对 11 类资源。覆盖分项调额、嵌套事务回滚、待核跨日、降额、重复结算和时钟倒退。

`test:escape` 在固定种子的 6,000 组小型地形上，将短撤决策与独立的最短路搜索逐例比较。它在本地运行，覆盖台阶、未知格、多处威胁、着火起点和熟路偏好。`test:foraging` 另对照 3,000 组有多处候选、绕行和经验偏好的采摘路径。`test:garden` 用独立的逐边松弛算法对照 4,000 组看地及作业路线，包含占用、升降、补给区边界与不得踩踏的种植格。实际角色移动另由隔离服验证。

## 隔离服验收

升级与回退测试需要旧标签及配套发行件。[验收索引](docs/validation.md)标明公开仓库可复现的范围。真实模型测试会向供应商发送测试对话并消耗 API 额度。请只在独立世界使用虚构测试身份和数据。

Java 验收需要 JDK 25、Minecraft 26.1.2 官方服务端 JAR 和运营者已接受的 EULA 文件。默认路径为 `data/live-fixture/server.jar` 和 `data/live-fixture/eula.txt`，可用 `MC_TEST_JAR` 和 `MC_TEST_EULA` 指定。Fabric 验收另外需要 Python 3.11 或更新版本，并先运行 `pnpm build:fabric`。

| 变更 | 隔离验收 |
| --- | --- |
| 登录时遇到幻翼 | `pnpm e2e:farm-watch` 验证原地观察、连续安全 4 秒后采种，以及再遇苦力怕时直接收工。用 `pnpm e2e:farm-watch --watch-case=timeout` 实测 15 秒上限。将 `timeout` 换成 `disabled`、`low`、`near`、`two`、`late` 核对启动条件，换成 `closing`、`return`、`lost`、`hurt`、`join`、`additional` 核对中止和未动用物资。 |
| 空服短撤 | `pnpm e2e:farm-retreat` 在临时地图验证逐格远离、复查后采种与二次威胁。用 `pnpm e2e:farm-retreat --retreat-case=near` 验证近敌退出。将 `near` 换成 `powered`、`lit`、`blast`、`pickup`、`two`、`blocked`、`obstacle`、`join`、`hurt`、`closing`、`lost`、`second` 逐项复验。`further` 检查原目标走远但仍可观测时继续复查。 |
| 空服农务 | `pnpm e2e:farm` 验证空背包到面包。另跑 `pnpm e2e:farm-join`、`pnpm e2e:farm-danger`、`pnpm e2e:farm-deadline`、`pnpm e2e:farm-loss`、`pnpm e2e:farm-watchdog`、`pnpm e2e:farm-logout`，分别验证玩家进入、受伤、进食与到点退服、提交后断线、服务端心跳保护和角色主动注销。夹具只在独立服设置时间表、地形、掉落序列与作物年龄。使用真实时钟，接近整点时可能等到下一个小时。 |
| 小麦自给与木屋续办 | `pnpm e2e:wheat` 用隔离服固定的掉落序列与作物年龄检查空背包、两格共用、复种、回执恢复、做面包、撤销和重启。`pnpm e2e:wheat-duty` 在测试专用的 13 株日限内调高随机刻，验证 12 次实际成熟、四个面包和同单复勘。追加 `--natural-first` 可等首个面包按正常随机刻产出，再加速其余作物，耗时可能数小时。`pnpm e2e:camp-coal` 用真实模型和五分钟等待期验证照明暂停后发现可达煤并按原单完工。`pnpm e2e:garden-upgrade` 固定从 v0.17.0 的胡萝卜地升级，混种小麦并核对共用额度，再恢复旧版快照重查回执。 |
| 额度与恢复 | `pnpm e2e:limits` 在同一隔离菜圃验证 4 株停手、单端改额拒绝、配对调额至 8 株、原收据与降额重启。`pnpm e2e:restock` 核对真实入箱、回包丢失、同规则配对增额、历史收据不一致和后继规则。 |
| 自主觅食 | `pnpm e2e:foraging` 核实近处受阻、掉落滚到灌木另一侧、重新成熟、重启记忆和次数用尽。`pnpm e2e:food-choice` 让口粮箱和多处浆果同时可用，检查先采后领和最终箱存。 |
| 营地菜圃 | `pnpm e2e:garden` 复现当面看地、两格开垦、专用物资、实际掉落、复种、撤权与丢回包。`pnpm e2e:garden-care` 用真实模型核验托管问答，复测换登录、作物变化、缺水、占用、跨整服重启的日限。隔离服固定随机刻并设置作物年龄，收获采用游戏掉落表。 |
| 当面递交 | `pnpm e2e:handoff` 核实认证、逐次确认、拒收、真实超时、重连、双方库存和回包丢失。`pnpm e2e:handoff-model` 增加两次真实模型问答。`pnpm e2e:camp-handoff` 在原单等候复勘时由玩家递交一支火把，重启核对预留和原时限，再实测完工。 |
| 营地木屋与复勘 | `pnpm e2e:camp` 用真实模型验证无场地、重启、原单复勘、采木、工位制门、入户与夜间照明。`pnpm e2e:camp-supply` 从仅携口粮起步，实测采木、制镐、采煤和制作照明。`pnpm e2e:camp-tool` 在采煤前模拟客户端丢失工具，核对重连、原镐和唯一一次采煤。`pnpm e2e:camp-cursor` 模拟合成木板时客户端漏收光标更新，核对原批次入包、无断线和无重复合成。`pnpm e2e:camp-light` 实测缺照明材料时跨重启等待，超过退避时间仍保持零步，夹具补入一支火把后继续。另跑 `pnpm e2e:camp-occupied`，让玩家在复勘及开工后两次进入占地，实等五分钟并验证人工接管。 |
| 生存与自我照料 | `pnpm e2e:survival` 核实领粮、丢失回执、进食、避险、原单交付与追问。另开两轮，分别加 `--with-pilot` 和 `--refill` 验证出生保护与缺货后分批领取。 |
| 地标、路线与带路 | `pnpm e2e:spatial`、`pnpm e2e:spatial-steps`（中断箱前最后一步，核实凭证与后续补货，再模拟长途原生探路未找到路线，核实逐格直送及公共末段）、`pnpm e2e:guide-terrain`、`pnpm e2e:guide` 核实断路复走、地形、双人停等和抵达。 |
| 跨登录协作和订单 | `pnpm e2e:cooperation`、`pnpm e2e:dialogue`、`pnpm e2e:dialogue-recovery` 核实分工、地点、改单及制作交付中断。真实对话另需提供 `MC_DIALOGUE_ORDER`、`MC_DIALOGUE_REVISE`、`MC_DIALOGUE_HISTORY`、`MC_DIALOGUE_STOCK`，分别用自己的话要求新制两把石镐入箱、改为一把、追问交付位置、核对当前库存。 |
| 拐角移动 | `pnpm e2e:corner` 复演贴着原木墙角拾物后前往工作台。核对直接出发、逐格移动和从木墙下折返三条路线的终点、原木与工作台。 |
| 基础采集、合成和放置 | `pnpm e2e --base` 或 `pnpm e2e --placement`。另用 `pnpm e2e:remainder` 在放下工作台、第二批木板合成完成后核对服务器窗口，模拟余料留在服务器光标上。核实 6 根原木归位、制镐后剩 5 根、合成批数和连接连续性。 |
| Fabric 身份、委托、补货和入箱凭证 | `pnpm e2e:session`、`pnpm e2e:orders`、`pnpm e2e:restock` |
| 庇护所、重新选址与断线续建 | `pnpm e2e:shelter` 与 `pnpm e2e:shelter-rollback` 分别在第一处放置的施工事务提交后和提交前中断，复核原火把只结算一次。真实模型配置见[庇护所复验](docs/releases/v0.4.0.md)。 |
| 出生圈自主建造 | `pnpm e2e:pilot` 读取 `MC_TRIAL_WORLD` 指定的停服世界副本。可以用 `MC_TRIAL_OFFSET` 重放随机出生落点，值为相对出生点的整数数组 `[dx,dy,dz]`，各轴偏移至多 16 格。夹具在 Agent 启动前确认指定落点脚下有支撑、脚部与头部为空气，不平整现场。只在临时副本里清空角色背包并发放 16 根橡木原木、1 扇橡木门和 1 支火把。核实真实模型选址、14 批木板合成、零采集和完工余料。 |
| 值守、探路、工作选择和恢复 | `pnpm e2e:patrol`、`pnpm e2e:duty`、`pnpm e2e:duty --station-edge`（采煤后站在第四格远端）、`pnpm e2e:duty-reconnect`、`pnpm e2e:exploration`、`pnpm e2e:route-memory`、`pnpm e2e:work-choice`。真实模型另跑 `pnpm e2e:duty-model` 和 `pnpm e2e:work-model`。 |
| 升级与回退 | `pnpm e2e:upgrade-v0200` 用 `v0.20.0` 标签和 `artifacts/mc-agent-orders-0.20.0.jar` 建立旧世界。在独立副本上分别升级后重启、恢复旧版，核对 SQLite、原单、地点、路线、待发私信、箱存和服务端回执。 |

其他升级路径见 [package.json](package.json) 和[夹具版本表](scripts/fixture-upgrade.ts)。从仓库根目录单独运行匹配的脚本。每次只选一个版本，未知版本或混用其他场景会在创建测试目录前报错。旧模组默认放在 `artifacts/mc-agent-orders-<版本号>.jar`，也可用相应环境变量指定路径，例如 `MC_V0200_FABRIC_JAR`。

新增生产入口时应验证配置缺失、认证失败、正常响应和关闭流程。修改游戏动作时，在隔离世界核对实际的方块或背包变化。

## 发布

使用独立检出目录构建。打包前确认本地标签和发行件属于同一版本，勿覆盖已验收的制品。

发布时先同步根版本、[模组版本](packages/fabric/fabric.mod.json)与 [CHANGELOG](CHANGELOG.md)，提交候选，并使用 `pnpm release:archive HEAD` 打包该提交。正式发布时为验收通过的同一提交创建 `v<版本>` 附注标签。用独立检出重建并比对五个附件，验收记录包括 `manifestSha256` 和平台信息。随后 `pnpm release:archive` 可从该标签生成源码包、Fabric JAR、发布清单和 SHA-256。打包器在临时目录解开指定提交的归档，从其中的源码与构建脚本编译 Fabric JAR。构建完成后生成两份 SHA-256，最后发布清单。已标记版本若存在内容不同的同名附件，打包器拒绝覆盖。日常模组构建也保留已有校验文件保护的 JAR。需要更新未标记候选时重新提交并运行 `pnpm release:archive HEAD`。部署凭据、本地数据库和测试世界保存在运行环境。验收证据提交后，在有标签和发行件的工作区运行 `python scripts/verify-release.py <版本>`，示例见[生产手册](docs/deployment/production.md)。

## 工作区与文档维护

| 内容 | 维护位置与方式 |
| --- | --- |
| 长期愿景、当前玩家操作 | [PROJECT.md](PROJECT.md) 记录长期目标。[玩家指南](docs/player-guide.md) 只写现行入口、所需权限和能观察到的结果。 |
| 默认值、协议、故障处理 | 改配置或接口时同步更新 [配置参考](docs/reference/configuration.md) 或 [管理协议](docs/reference/api.md)，排查和恢复步骤维护在[运维手册](docs/deployment/production.md)。其他入口链接到对应说明。 |
| 版本与生产事实 | `CHANGELOG.md` 简述变化，`docs/releases/` 仅放脱敏验收结果和发行件摘要。[验收索引](docs/validation.md) 链接到相应记录。真实账号、设施坐标、连接信息和备份路径仅存于私有运维记录。 |
| 本地文件 | `data/` 存放运行数据、账号缓存和隔离服材料。`artifacts/` 存放发行包、模组 JAR、清单和摘要。临时运行日志放入 `data/logs/`。旧版 JAR 和标签可能被配套升级与回退夹具引用。 |

编辑 Markdown 时用一个一级标题，章节按层次排列。示例标明运行目录、所需环境和成功时可观察到的结果。仓库内使用相对链接。提交前在仓库运行 `python scripts/check-docs.py`，检查根目录及 `docs/` 下 Markdown 的本地行内链接、路径大小写、标题锚点，以及能否从项目主页到达各页。新增操作示例再用 Mock 或对应的隔离夹具核实。
