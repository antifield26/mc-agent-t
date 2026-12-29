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

以下命令从仓库根目录单独运行。先检查 [package.json](package.json) 中的脚本。带 `--real-model` 的用例需要 `DEEPSEEK_API_KEY` 和 `DEEPSEEK_MODEL`，会向供应商发送测试对话并消耗 API 额度。只在独立世界使用虚构身份和数据。

Java 验收需要 JDK 25、Minecraft 26.1.2 官方服务端 JAR 和运营者已接受的 EULA 文件。默认路径为 `data/live-fixture/server.jar` 和 `data/live-fixture/eula.txt`，可用 `MC_TEST_JAR` 和 `MC_TEST_EULA` 指定。Fabric 验收另外需要 Python 3.11 或更新版本，并先运行 `pnpm build:fabric`。

| 变更 | 隔离验收 |
| --- | --- |
| 树下等麦 | `pnpm e2e:farm --canopy-case=resume` 核对移到树下、等麦、收获复种、做面包和重启。改用 `disabled`、`blocked` 检查未授权或通路受阻时不多走一步，`danger` 检查到达后遇险即收工。 |
| 遇险后的下一窗 | `pnpm e2e:farm-watch --watch-case=recovery` 从上次零作业遇险的记录启动，核对视线恢复、连续复查、采种回执和再次遇险。`recovery-safe` 验证无威胁时先复查。用 `recovery-disabled`、`recovery-unarmed`、`recovery-timeout`、`recovery-closing`、`recovery-again` 检查拒绝与中断。 |
| 登录时遇到幻翼 | `pnpm e2e:farm-watch` 验证原地观察、安全复查后采种与再次遇险退出。追加 `--watch-case=pair` 检查同时追踪两只，`pair-closing`、`pair-disabled` 分别核对接近和未授权。其余场景见[幻翼夹具](scripts/farm-watch-test.ts)。 |
| 空服短撤 | `pnpm e2e:farm-retreat` 验证逐格远离、复查后采种和再次遇险退出。追加 `--retreat-case=near` 验证近敌退出。其他可选值为 `powered`、`lit`、`blast`、`pickup`、`two`、`blocked`、`obstacle`、`join`、`hurt`、`closing`、`lost`、`second`、`further`。 |
| 空服农务 | `pnpm e2e:farm` 验证空背包到面包。另跑 `pnpm e2e:farm-join`、`pnpm e2e:farm-danger`、`pnpm e2e:farm-deadline`、`pnpm e2e:farm-loss`、`pnpm e2e:farm-watchdog`、`pnpm e2e:farm-logout`，分别验证玩家进入、受伤、进食与到点退服、提交后断线、服务端心跳保护和角色主动注销。夹具只在独立服设置时间表、地形、掉落序列与作物年龄。使用真实时钟，接近整点时可能等到下一个小时。 |
| 小麦自给与木屋续办 | `pnpm e2e:wheat` 检查空背包起步、两格共用、复种、回执恢复、做面包、撤销和重启。`pnpm e2e:wheat-duty` 调高随机刻，验证实际成熟、做面包和同单复勘。追加 `--natural-first` 可等待首个面包按正常随机刻产出，耗时可能数小时。`pnpm e2e:garden-upgrade` 从 v0.17.0 胡萝卜地升级，混种小麦、核对额度并回退。 |
| 额度与恢复 | `pnpm e2e:limits` 在同一隔离菜圃验证 4 株停手、单端改额拒绝、配对调额至 8 株、原收据与降额重启。`pnpm e2e:restock` 核对真实入箱、回包丢失、同规则配对增额、历史收据不一致和后继规则。 |
| 自主觅食 | `pnpm e2e:foraging` 核实近处受阻、掉落滚到灌木另一侧、重新成熟、重启记忆和次数用尽。`pnpm e2e:food-choice` 让口粮箱和多处浆果同时可用，检查先采后领和最终箱存。 |
| 营地菜圃 | `pnpm e2e:garden` 复现当面看地、两格开垦、专用物资、实际掉落、复种、撤权与丢回包。`pnpm e2e:garden-care` 用真实模型核验托管问答，复测换登录、作物变化、缺水、占用、跨整服重启的日限。隔离服固定随机刻并设置作物年龄，收获采用游戏掉落表。 |
| 当面递交 | `pnpm e2e:handoff` 核实认证、逐次确认、拒收、真实超时、重连、双方库存和回包丢失。`pnpm e2e:handoff-model` 增加两次真实模型问答。`pnpm e2e:camp-handoff` 在原单等候复勘时由玩家递交一支火把，重启核对预留和原时限，再实测完工。 |
| 营地木屋与复勘 | `pnpm e2e:camp` 验证重新选址至完工。用 `pnpm e2e:camp-supply` 核对工具与照明自给。其余分支用 `e2e:camp-tool`、`e2e:camp-cursor`、`e2e:camp-light`、`e2e:camp-coal`、`e2e:camp-occupied`，分别覆盖工具丢失、合成光标更新延迟、缺照明、发现可达煤和施工中有人进入。 |
| 生存与自我照料 | `pnpm e2e:survival` 核实领粮、丢失回执、进食、避险、原单交付与追问。另开两轮，分别加 `--with-pilot` 和 `--refill` 验证出生保护与缺货后分批领取。 |
| 地标、路线与带路 | `pnpm e2e:spatial`、`pnpm e2e:spatial-steps`、`pnpm e2e:guide-terrain`、`pnpm e2e:guide` 核实断路复走、逐格直送、地形、双人停等和抵达。 |
| 跨登录协作和订单 | `pnpm e2e:cooperation`、`pnpm e2e:dialogue`、`pnpm e2e:dialogue-recovery` 核实分工、地点、改单及制作交付中断。真实对话另需提供 `MC_DIALOGUE_ORDER`、`MC_DIALOGUE_REVISE`、`MC_DIALOGUE_HISTORY`、`MC_DIALOGUE_STOCK`，分别用自己的话要求新制两把石镐入箱、改为一把、追问交付位置、核对当前库存。 |
| 拐角移动 | `pnpm e2e:corner` 复演贴着原木墙角拾物后前往工作台。核对直接出发、逐格移动和从木墙下折返三条路线的终点、原木与工作台。 |
| 基础采集、合成和放置 | `pnpm e2e --base` 或 `pnpm e2e --placement`。另用 `pnpm e2e:remainder` 在放下工作台、第二批木板合成完成后核对服务器窗口，模拟余料留在服务器光标上。核实 6 根原木归位、制镐后剩 5 根、合成批数和连接连续性。 |
| Fabric 身份、委托、补货和入箱凭证 | `pnpm e2e:session`、`pnpm e2e:orders`、`pnpm e2e:restock` |
| 庇护所、重新选址与断线续建 | `pnpm e2e:shelter` 与 `pnpm e2e:shelter-rollback` 分别在第一处放置的施工事务提交后和提交前中断，复核原火把只结算一次。真实模型复验用 `node --env-file-if-exists=.env scripts/orders-test.ts --shelter --real-model`。 |
| 出生圈自主建造 | `pnpm e2e:pilot` 读取 `MC_TRIAL_WORLD` 指定的停服世界副本。可用 `MC_TRIAL_OFFSET` 指定相对出生点的整数数组 `[dx,dy,dz]`，各轴偏移至多 16 格。夹具检查落点支撑和净空，只在临时副本调整背包，核实选址、合成和用料。 |
| 值守、探路、工作选择和恢复 | `pnpm e2e:patrol`、`pnpm e2e:duty`、`pnpm e2e:duty --station-edge`（采煤后站在第四格远端）、`pnpm e2e:duty-reconnect`、`pnpm e2e:exploration`、`pnpm e2e:route-memory`、`pnpm e2e:work-choice`。真实模型另跑 `pnpm e2e:duty-model` 和 `pnpm e2e:work-model`。 |
| 升级与回退 | `pnpm e2e:upgrade-v0230` 从 `v0.23.0` 的 Agent 与 Fabric 模组启动，在独立副本中升级、重启和回退。核对 SQLite、原单、地点、路线、待发私信、箱存和服务端回执。 |

升级命令见[夹具版本表](scripts/fixture-upgrade.ts)。每次只选一个版本，未知版本或混用其他场景会报错。旧模组默认从 `artifacts/mc-agent-orders-<版本号>.jar` 读取，可用环境变量指定路径，例如 `MC_V0220_FABRIC_JAR`。夹具在创建世界前按验收记录核对 v0.13.0 起的提交和旧 JAR 的 SHA-256，v0.17.0 起还要求附注标签。旧服和回退副本使用同一份已核实的 JAR。更早版本的复现范围见[验收索引](docs/validation.md)。

新增生产入口时应验证配置缺失、认证失败、正常响应和关闭流程。修改游戏动作时，在隔离世界核对实际的方块或背包变化。

## 发布

1. 同步根版本、[模组版本](packages/fabric/fabric.mod.json)与 [CHANGELOG](CHANGELOG.md)。提交候选，在独立检出目录运行 `pnpm release:archive HEAD`。打包器从归档中的源码和构建脚本编译模组。修改未标记候选后，重新提交再打包。
2. 独立重建并逐字节对照源码包、模组 JAR、各自的 SHA-256 和 JSON 清单。验收通过后，为同一候选提交创建 `v<版本>` 附注标签。验收记录另行提交，包含 `candidate`、`manifestSha256`、平台信息和发行件摘要。
3. 在含验收提交、标签和发行件的目录运行 `python scripts/verify-release.py <版本>`。按[生产手册](docs/deployment/production.md)核验公开附件。已标记版本可用 `pnpm release:archive` 重建，打包器会拒绝覆盖内容不同的同名附件。

## 工作区与文档维护

| 内容 | 维护位置与方式 |
| --- | --- |
| 长期愿景、当前玩家操作 | [PROJECT.md](PROJECT.md) 记录长期目标。[玩家指南](docs/player-guide.md) 只写现行入口、所需权限和能观察到的结果。 |
| 默认值、协议、故障处理 | 改配置或接口时同步更新 [配置参考](docs/reference/configuration.md) 或 [管理协议](docs/reference/api.md)，排查和恢复步骤维护在[运维手册](docs/deployment/production.md)。其他入口链接到对应说明。 |
| 版本与生产事实 | `CHANGELOG.md` 简述变化，`docs/releases/` 仅放脱敏验收结果和发行件摘要。[验收索引](docs/validation.md) 链接到相应记录。真实账号、设施坐标、连接信息和备份路径仅存于私有运维记录。 |
| 本地文件 | `data/` 存放运行数据、账号缓存和隔离服材料。`artifacts/` 存放发行包、模组 JAR、清单和摘要。临时运行日志放入 `data/logs/`。旧版 JAR 和标签可能被配套升级与回退夹具引用。 |

编辑 Markdown 时用一个一级标题，章节按层次排列。示例标明运行目录、所需环境和成功时可观察到的结果。仓库内使用相对链接。提交前在仓库运行 `python scripts/check-docs.py`，检查根目录及 `docs/` 下 Markdown 的本地行内链接、路径大小写、标题锚点，以及能否从项目主页到达各页。新增操作示例再用 Mock 或对应的隔离夹具核实。
