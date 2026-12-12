# 技能与学习

注册表列出技能 ID、说明、版本、参数结构、超时和启用状态。支持 getStatus、getInventory、observeWorld、moveTo、followPlayer、findBlock、collectBlock、craftItem、equipItem、eatFood、placeBlock、smeltIron、chat 和 stopAllActions。`clearShelterBlock` 只由持有施工授权的庇护所执行器调用。查询直接读取适配器。聊天技能只接受普通文本。进食、挖掘、合成和放置都验证状态变化。聊天成功表示已向协议客户端提交发送。

原子操作由适配器实现，采集和冶炼封装了接近、交互与取回结果，配方、工具套装和基地是规划器展开的复合目标。庇护所执行器核对橡木门上下半格的朝向、合页和一致的开合状态。验收还会核对主体布局及室内照明。物品与地形范围见 [普通配方](../../packages/engine/cognition/recipes.ts) 和 [庇护所规划](../../packages/engine/cognition/shelter.ts)。技能取消通过 AbortSignal，真实适配器取消正在执行的游戏动作时也结束该连接，以隔离迟到的窗口和移动事件。

带路可复用本人走过的同方向路线，也能拼接补给和暗路复查实走过的公共路段。每个相邻格仍经 `moveTo` 核验。带路依赖同行者会话和双方到达证据，不能用 `learn` 把轨迹发布为通用技能。[路线存储](memory.md)

`pnpm cli learn inspect <成功任务ID>` 从实际的成功轨迹提取候选，按任务读取全部成功动作。含聊天、停止指令、步骤缺失或超过 64 步的轨迹无法发布。每步重新解析，在隔离 Mock 中以原始库存、位置和地形证据回放，直到核实原任务的成功条件。回放成功后保存新版本并立即将其设为该名称的活动版本。普通目标在意图、世界、维度和授权一致时可自动选用。依赖服务端回执、玩家同意或现场蓝图的职责保留各自的执行与核验流程。用 `pnpm cli use inspect 1` 以管理员身份直接创建并排队执行目标，或用 `pnpm cli rollback inspect 1` 切换可用版本。复用时仍经过相同权限和状态验证。[版本选择与适用条件](../../packages/engine/learning/library.ts)
