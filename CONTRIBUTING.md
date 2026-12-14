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
pnpm build
```

文档检查和发布测试使用 Python 3.11+，请保证 `python` 命令可用。`test:rations` 用 JDK 的 `javac` 和 `java` 离线核对生产模组使用的口粮额度算法。Linux 还需运行 `python -m unittest discover -s tests/ops`。GitHub 上的[自动检查](.github/workflows/ci.yml)在 Ubuntu 环境运行这些步骤，无需游戏账号、服务端文件或模型密钥。

`test:escape` 在固定种子的 6,000 组小型地形上，将短撤决策与独立的最短路搜索逐例比较。它在本地运行，覆盖台阶、未知格、多处威胁、着火起点和熟路偏好。实际角色移动另由隔离服验证。

## 隔离服验收

公开历史始于 v0.12.0 源码快照。旧标签、旧版配套 JAR 及生产世界副本不会随克隆提供。升级回退测试需单独持有对应发行件。真实模型测试会发送测试对话并消耗 API 额度。首次贡献可先运行上方离线检查。

Java 验收需要 JDK 25、Minecraft 26.1.2 官方服务端 JAR 和运营者已接受的 EULA 文件。默认路径为 `data/live-fixture/server.jar` 和 `data/live-fixture/eula.txt`，可用 `MC_TEST_JAR` 和 `MC_TEST_EULA` 指定。Fabric 验收另外需要 Python 3.11 或更新版本，并先运行 `pnpm build:fabric`。

| 变更 | 隔离验收 |
| --- | --- |
| 生存与自我照料 | `pnpm e2e:survival` 实测登录、领粮后中断、进食、撤离、原单交付、真实 DeepSeek 问答与重启复核。`pnpm e2e:survival --with-pilot` 加上出生圈、原版出生保护和已登记的共用箱入口。`pnpm e2e:survival --refill` 从普通面包缺货开始，核实私信、分两次补货和当天累计。三轮使用独立的隔离世界。`pnpm e2e:upgrade-v0120` 核验旧版成套升级、重启和回退。[发布门槛](docs/releases/v0.13.0.md#发布门槛) |
| 地标与跨任务路线 | `pnpm e2e:spatial` 使用真实 DeepSeek 验证岔路、重启、带货、断路、复走和路况私信。`pnpm e2e:upgrade-v0111` 核对真实旧版私人行程、订单、私信、升级、重启和回退。[发布门槛](docs/releases/v0.12.0.md#发布门槛) |
| 实际路面与旧版带路 | `pnpm e2e:guide-terrain` 用真实 DeepSeek 验证落叶、三层沙地、台阶和公共入口共享范围。`pnpm e2e:upgrade-v0110` 复验 v0.11.0 升级、重启及回退。[地形场景](docs/releases/v0.11.1.md) |
| 记忆带路、改道、停等和到达核验 | `pnpm e2e:guide` 使用真实 DeepSeek 与两名普通测试玩家。`pnpm e2e:upgrade-v0101` 检查 v0.10.1 地点、订单、箱存和私信的升级、重启与成套回退。[v0.11.0 验收说明](docs/releases/v0.11.0.md#如何验收) |
| 普通玩家邀请、共同补货与地点回忆 | `pnpm e2e:cooperation` 用真实 DeepSeek 在同一世界完成双登录，`pnpm e2e:upgrade-v091` 验证从 v0.9.1 升级、重启与成套回退。见 [v0.10.0 验收说明](docs/releases/v0.10.0.md)。 |
| 自然语言下单、改案及跨登录通知 | `pnpm e2e:dialogue` 使用真实 DeepSeek 和四句现场措辞。`pnpm e2e:dialogue-recovery` 复核制作和交付中断。`pnpm e2e:upgrade-v080` 检查配套升级与回退。见 [v0.9.0 验收说明](docs/releases/v0.9.0.md) |
| 基础采集、合成和方块放置 | `pnpm e2e --base` 或 `pnpm e2e --placement` |
| Fabric 身份、委托、补货和入箱凭证 | `pnpm e2e:orders`、`pnpm e2e:restock` |
| 自然语言庇护所、重新选址与断线续建 | `pnpm e2e:shelter`。模型配置及真实模型复验命令见 [v0.4.0 发布说明](docs/releases/v0.4.0.md) |
| 出生圈自主建造 | `pnpm e2e:pilot` 读取 `MC_TRIAL_WORLD` 指定的停服世界副本。可以用 `MC_TRIAL_OFFSET` 重放随机出生落点，值为相对出生点的整数数组 `[dx,dy,dz]`，各轴偏移至多 16 格。夹具在 Agent 启动前确认脚下有支撑、脚部与头部为空气，不平整现场。 |
| 营地值守、低血量接续与中断核对 | `pnpm e2e:patrol`，可加入 `--real-model` 使用真实模型；从 v0.4 的配套回退使用 `pnpm e2e:upgrade-v040` |
| 旧版数据库与 Fabric 配套回退 | `pnpm e2e:upgrade` 从 v0.2.0 验证，`pnpm e2e:upgrade-v030` 从 v0.3.0 验证。需保留对应 Git 标签和旧版 Fabric JAR |

新增生产入口时应验证配置缺失、认证失败、正常响应和关闭流程。修改游戏动作时，在隔离世界核对实际的方块或背包变化。

## 发布

以下流程适用于后续正式发行。已有的验收 JSON 指向开源前的原始发行件，不要给本次快照补打同名旧标签。构建时请使用独立检出目录，避免覆盖原有同版本归档。

发布时先更新根版本与 [CHANGELOG](CHANGELOG.md)，提交候选，并使用 `pnpm release:archive HEAD` 打包该提交。正式发布时为验收通过的同一提交创建 `v<版本>` 标签。随后 `pnpm release:archive` 可从该标签生成源码包、Fabric JAR、发布清单和 SHA-256。打包器在临时目录解开指定提交的归档，从其中的源码与构建脚本编译 Fabric JAR。构建完成后生成两份 SHA-256，最后发布清单。部署凭据、本地数据库和测试世界保存在运行环境。验收证据提交后，在有标签和发行件的工作区运行 `python scripts/verify-release.py <版本>`，示例见[生产手册](docs/deployment/production.md)。

## 工作区与文档维护

| 内容 | 维护位置与方式 |
| --- | --- |
| 长期愿景、当前玩家操作 | [PROJECT.md](PROJECT.md) 记录长期目标。[玩家指南](docs/player-guide.md) 只写现行入口、所需权限和能观察到的结果。 |
| 默认值、协议、故障处理 | 改配置或接口时同步更新 [配置参考](docs/reference/configuration.md) 或 [管理协议](docs/reference/api.md)，排查和恢复步骤维护在[运维手册](docs/deployment/production.md)。其他入口链接到对应说明。 |
| 版本与生产事实 | `CHANGELOG.md` 简述变化，`docs/releases/` 仅放脱敏验收结果和发行件摘要。[验收索引](docs/validation.md) 链接到相应记录。真实账号、设施坐标、连接信息和备份路径仅存于私有运维记录。 |
| 本地文件 | `data/` 存放运行数据、账号缓存和隔离服材料。`artifacts/` 存放发行包、模组 JAR、清单和摘要。临时运行日志放入 `data/logs/`。旧版 JAR 和标签可能被配套升级与回退夹具引用。 |

编辑 Markdown 时用一个一级标题，章节按层次排列。示例标明运行目录、所需环境和成功时可观察到的结果。仓库内使用相对链接。提交前在仓库运行 `python scripts/check-docs.py`，检查根目录及 `docs/` 下 Markdown 的本地行内链接、路径大小写、标题锚点，以及能否从项目主页到达各页。新增操作示例再用 Mock 或对应的隔离夹具核实。
