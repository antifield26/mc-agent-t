# 文档索引

| 读者与任务 | 文档 |
| --- | --- |
| 玩家希望接续邀请、分工补货、指认地点或请 lofii 带路 | [游戏内使用指南](player-guide.md) |
| 开发者首次启动、配置账号或排查动态上线 | [本机启动](../README.md#在本机运行模拟世界) · [安装与操作](development/setup.md) |
| 运营者选择作业区、配置职责或对接管理接口 | [配置参考](reference/configuration.md) · [管理协议](reference/api.md) |
| 值班人员部署、诊断、备份和回退 | [树莓派原生部署](deployment/production.md) · [Docker 与 Compose](deployment/docker.md) |
| 维护者修改引擎、复现验收或整理工作区 | [架构](architecture/overview.md) · [开发与发布约定](../CONTRIBUTING.md) |
| 查找已交付的能力、现场证据和生产版本 | [变更记录](../CHANGELOG.md) · [验收记录](validation.md) · [v0.19.0 空服农务](releases/v0.19.0.md) |
| 配置空服时段或单独暂停农务 | [配置与停用](reference/configuration.md#空服农务) · [玩家查询](player-guide.md#没人在线时会做什么) |
| 了解长期设计目标 | [项目愿景](../PROJECT.md) |

架构按运行路径阅读。从[对话、调度与执行](architecture/agent-loop.md)进入，按问题查阅[技能与学习](architecture/skills.md)、[记忆与恢复](architecture/memory.md)或[权限与急停](architecture/security.md)。关键取舍及其背景保存在三份决策记录中。[运行环境](adr/0001-runtime.md) · [动作验证](adr/0002-world-verification.md) · [生产进程与模型探测](adr/0003-production.md)

配置默认值以 [config.ts](../packages/engine/config.ts) 为准，接口和授权检查见 [api.ts](../apps/server/api.ts)，可派发的技能参数见 [contracts.ts](../packages/engine/contracts.ts)。版本页记录当次实测的环境和结果，查询正在运行的服务使用 `pnpm cli health`。
