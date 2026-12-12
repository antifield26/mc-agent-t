# 0001 · 运行环境与边界

以下记录初版的选型和当时的模型输入。后续游戏对话的上下文与校验流程见 [Agent 循环](../architecture/agent-loop.md)。

采用 Node 26、pnpm 10 工作区和内置 node:sqlite，减少 ARM64 原生模块部署成本。核心逻辑共用一个带内部模块的引擎包，命令行、服务入口和 Dashboard 独立。单个 Agent 同时执行一个技能，因此移动、背包和交互共享排他锁。任务中断后从游戏实况重新计算缺口。

选择 TypeScript 5.9 系列以匹配 typescript-eslint 的 peer 范围。依赖的确切版本和跨平台可选包由 pnpm-lock.yaml 锁定。Mineflayer 的动作签名以安装版本的声明和集成测试为准。

参考 [Mineflayer](https://github.com/PrismarineJS/mineflayer/blob/master/docs/api.md)、[Pathfinder](https://github.com/PrismarineJS/mineflayer-pathfinder)、[Node SQLite](https://nodejs.org/api/sqlite.html)、[DeepSeek 工具调用](https://api-docs.deepseek.com/guides/function_calling)。

本次锁定 Mineflayer 4.39.0、Pathfinder 2.4.5、minecraft-data 3.119.0 与 vec3 0.1.10。vec3 与游戏依赖使用同一版本，以保持 Vec3 类型兼容。后端使用 Fastify 5.12.8，前端使用 React 19.3.1 和 Vite 8.4.1。模型工具调用只传递缩减后的背包及状态，并设置输出预算。服务协议见 [DeepSeek Chat Completions](https://api-docs.deepseek.com/api/create-chat-completion/)。
