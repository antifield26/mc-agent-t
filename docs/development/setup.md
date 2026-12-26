# 安装与操作

首次本地运行请按[模拟世界快速启动](../../README.md#在本机运行模拟世界)安装和构建。在仓库根目录运行 `pnpm dev` 可用 Node 直接执行后端 TypeScript。修改 Dashboard 后运行 `pnpm build` 更新静态资源。

## 连接游戏服务器

需要游戏内对话和交付时，请先准备服务端模组。在仓库根目录用 JDK 25 和 Python 3.11+ 执行 `pnpm build:fabric`。构建脚本会校验官方 Minecraft Java 26.1.2 服务端 JAR，默认从 `data/live-fixture/server.jar` 读取，也可以在终端指定 `MC_TEST_JAR`。首次构建需要联网下载并校验模组依赖。将生成的 `artifacts/mc-agent-orders-<版本号>.jar` 与匹配的 Fabric API、EasyAuth 一同安装到隔离服务器。[构建脚本](../../scripts/fabric.py)使用 [package.json](../../package.json) 中的版本号。确认只加载一份与 Agent 同版的模组。

1. 仅在没有 `.env` 时从 [.env.example](../../.env.example) 复制。Windows 使用 `Copy-Item -LiteralPath .env.example -Destination .env`，Linux 使用 `cp .env.example .env`。已有配置请直接编辑。
2. 设 `ADAPTER=minecraft`，填写服务器地址、端口、协议版本和专用账号。用 `MC_WORLD` 区分不同存档。EasyAuth 离线服使用 `MC_AUTH=offline`，将已登记的专用账号加入白名单并设置 `MC_LOGIN_PASSWORD`。Microsoft 账号使用 `MC_AUTH=microsoft`，首次在终端启动并按设备码提示登录，认证缓存保存在 `data/auth/`。
3. 游戏内对话需要安装配套 Fabric 模组并配置同机回环桥。普通玩家通过 EasyAuth 后可与 lofii 对话。要让它交付、补货或施工，再配置共用箱、作业区域和相应职责。区域可采用独立地块或出生圈试点。[配置参考](../reference/configuration.md) · [Fabric 与原生部署](../deployment/production.md)
4. 自由文本理解需要同时设置 `DEEPSEEK_API_KEY` 和 `DEEPSEEK_MODEL`。服务启动后，运行 `pnpm cli model-check` 核实模型工具调用，运行 `pnpm cli health` 查看版本、会话、游戏身份和已验证时间。

## 查看任务与现场

| 操作 | 到哪里看 |
| --- | --- |
| 在游戏里接受邀请、共同补货、给地点命名或查自己的订单 | [游戏内使用指南](../player-guide.md) |
| 查看控制台任务与执行事件 | `pnpm cli tasks` 列表中的 UUID 可用于 `pnpm cli task <id>`。游戏里的数字单号用于 `/lofii 查单`。 |
| 查看物资和巡查职责 | `pnpm cli restock` 查看规则与批次，`pnpm cli patrol` 查看通路和维修待办，`pnpm cli pilot` 查看出生圈试点额度。 |
| 暂停一张单 | `pnpm cli pause <id>`。恢复用 `pnpm cli resume <id>`，取消用 `pnpm cli cancel <id>`。全局急停和重置见[管理协议](../reference/api.md)。 |

## 常见问题

- 服务已启动但角色离线时，先看 `health.session`。动态模式的 `empty` 表示等待玩家认证或下一个已授权的[农务窗口](../reference/configuration.md#空服农务)，`farming` 表示只在空服照料小麦，`unknown` 时应检查 Fabric 桥和人数快照。如果已有认证玩家，再核对游戏版本、白名单、账号是否被占用和服务端日志。
- 找不到材料时，核对任务详情里的世界、维度、授权区域和目标坐标，再检查区块是否加载、路径是否可达。
- DeepSeek 暂不可用时，游戏自由文本保留原话待处理。模型连通性用 `model-check` 单独核验。开发回归与真实模型隔离服的环境要求见[开发与发布约定](../../CONTRIBUTING.md)。
- 生产数据迁移需要同一停服时点的 Agent 状态、世界和 Fabric 账本，备份与恢复步骤见[生产手册](../deployment/production.md#备份回退与恢复)。
