# 配置参考

开发与本地启动从项目根目录读取 `.env`。原生服务从私有的 `shared/agent.env` 和 `shared/credentials.env` 读取配置。修改后重启 Agent 生效。CLI 连接本机指定的管理端口，从 `ADMIN_TOKEN` 或同一数据库目录的令牌文件认证。[解析与交叉检查](../../packages/engine/config.ts)

| 参数 | 默认值 | 作用 |
| --- | --- | --- |
| SPAWN_PILOT | 未启用 | JSON，包含 `version`、`world`、服务器实测 `center`、可选的 `protected` 地块列表和 `workstations`（`at`、`block`）。Agent 与 Fabric 使用相同授权版本，启用时使用动态会话并移除 `WORK_ZONE`。原有通路、入箱、协助等职责仍从各自配置读取。详见 [v0.8.0](../releases/v0.8.0.md) |
| GAME_LIMITS | 不覆盖 | 已有试点、值守与补货上限的分项 JSON。见[分项额度](#分项额度) |
| PILOT_SITE_REVIEW | false | 出生圈自主木屋无场地时启用限次复勘。须绑定 `SPAWN_PILOT` 和动态会话。见[营地木屋复勘](#营地木屋复勘) |
| ADAPTER | mock | minecraft 连接 Java 服务器；mock 运行内置世界 |
| MC_HOST、MC_PORT | 127.0.0.1、25565 | 游戏服务端地址和端口 |
| MC_VERSION | 26.1.2 | 客户端协议版本，启动时检查已安装适配器的支持范围 |
| MC_AUTH、MC_USERNAME | offline、MCAgentT | 离线使用专用白名单名；microsoft 首次使用交互终端完成设备登录 |
| MC_LOGIN_PASSWORD | 未设置 | 使用 EasyAuth 的离线服可提供已登记游戏账号的密码。每次建立会话只发送一次固定登录命令，凭据保存在 Agent 所在主机 |
| MC_WORLD | 真实模式 host:port，模拟模式 simulation | 记忆与目标引用的存档身份。显式值不能为空或含首尾空白。重新生成存档后更换标识 |
| MC_PLAYERS、MC_PLAYER_UUIDS | 已停用 | 旧配置可保留。游戏命令使用 Fabric 管理员入口 |
| WORK_ZONE | 真实模式无；模拟模式有测试区 | 含端点的长方体，须包含授权施工及资源位置 |
| ORDER_CHEST | 未设置 | Fabric 共用单箱的 world、dimension 与 at。需显式设置相同的 `MC_WORLD` 和桥令牌，箱子坐标及维度须在有效作业区内 |
| CAMP_GARDEN | false | 管理员当面指定的两格胡萝卜。需 Fabric 同时开启 `campGarden`，见[营地菜圃](#营地菜圃) |
| CAMP_HANDOFF | false | 允许玩家当面逐笔确认递交。Fabric 同时需要 `campHandoff`，见[自主觅食与当面递交](#自主觅食与当面递交) |
| SELF_CARE | false | 启用预警、进食、短撤和原任务复核。真实客户端须有固定世界及授权区域 |
| RATION_POLICY | 未设置 | 单独授权从共用单箱领取普通面包。需要动态会话、已启用的自我照料和模组端的对应配置 |
| ORDER_BRIDGE_TOKEN、ORDER_BRIDGE_PORT | 无令牌、3181 | 同机 Fabric 桥的凭据与回环端口。令牌长 32–128 字符，仅含 ASCII 字母、数字、下划线和短横线。补货规则由管理员在管理端创建并登记额度 |
| SHELTER_POLICY | 未启用 | 庇护所施工授权 JSON。设定 `buildZone`、`supplyZone`、每单 `clearingLimit`（0 至 32）和必填数组 `clearingBlocks`（允许 `short_grass`、`dirt`）。独立地块下两区须在 `WORK_ZONE` 内且互不重叠。出生圈可使用默认范围，见下文 |
| AUTONOMY | false | true 开启自主目标评分。生产首次登录保持 false |
| PATROL_POLICY | 未启用 | 持续职责配置，包含 id、world、zone、routes、limits，可选 supplyZone、foodReserve、minLight。通路、采集区与登记的工位须符合当前授权及相应职责的范围 |
| PATROL_REVIEW_MS | 300000 | 复盘间隔（毫秒）。仅在有新观察或模型待恢复时判断 |
| PATROL_MODEL_CALLS、PATROL_MODEL_TOKENS | 48、100000 | 每 UTC 日的值守判断调用数与 token 预算。常规复盘保留最后一次调用给事件 |
| MAX_STEPS、GOAL_TIMEOUT_MS | 400、900000 | 单个目标的步数与活跃执行毫秒预算；范围分别为 1–2000 和 1000–7200000 |
| SESSION_MODE | 按适配器选择 | 配置 Fabric 桥的 Minecraft 实例默认 dynamic，其他实例默认 always。dynamic 需要回环桥令牌及一致的世界标识。交付箱可单独配置 |
| SESSION_GRACE_MS | 60000 | 确认空服后保留连接的毫秒数，范围 0–600000 |
| DB_PATH | data/agent.sqlite | SQLite 位置，父目录同时保存管理令牌；应位于支持 SQLite 文件锁的本地卷 |
| HTTP_HOST、HTTP_PORT | 127.0.0.1、3180 | 管理接口与 Dashboard 监听地址 |
| ADMIN_TOKEN | 自动生成 | 24–1024 个可见 ASCII 字符，不含空格，不能与桥令牌相同。监听非回环地址时必须显式提供；生成的令牌保存在数据库旁的 admin-token |
| DEEPSEEK_API_KEY、DEEPSEEK_MODEL | 未设置 | 成对提供。旧名 API_KEY、MODEL 仍可用，同项优先取非空规范名 |

## 分项额度

用 `pnpm cli limits` 查看当前生效的上限、已用量和待核占用。默认值见[额度定义](../../packages/engine/limits.ts)。升级不会自动调额。准备调整时保留原区域、开关、工作台、箱子、规则编号和账本，先停服备份，再把新上限写入配置。配置值是绝对数，不能填倍数或差额。

### 出生圈和值守

`GAME_LIMITS` 接受一个 JSON 对象，以下示例使用虚构标识。仅保留已授权且要修改的分项。省略字段沿用原值。出生圈的 `version` 来自 `SPAWN_PILOT`，值守的 `id` 来自 `PATROL_POLICY`。未知字段、错误标识、未启用的复勘或菜圃、原上限为零的值守来源都会使配置检查失败。

```dotenv
GAME_LIMITS='{"pilot":{"version":"spawn-trial-1","resources":{"logs":{"daily":48,"total":192},"deposits":{"daily":16,"total":96}},"review":{"daily":6,"total":36},"garden":{"daily":8,"total":64}},"patrol":{"id":"camp-duty","limits":{"torch":48,"cobblestone":48,"berryBushes":32},"harvest":{"oak_log":192,"coal":64}}}'
```

| `pilot.resources` 键 | 计量单位 | 默认每日 / 累计 | 本版部署示例 |
| --- | --- | --- | --- |
| `logs` | 原木 | 24 / 48 | 48 / 192 |
| `stone` | 石料 | 32 / 96 | 64 / 384 |
| `coal` | 煤矿 | 8 / 16 | 16 / 64 |
| `iron` | 铁矿 | 4 / 8 | 8 / 32 |
| `berries` | 浆果灌木 | 4 / 8 | 8 / 32 |
| `clearing` | 清理格 | 4 / 12 | 8 / 48 |
| `placement` | 放置格 | 64 / 128 | 128 / 512 |
| `torches` | 放置火把 | 4 / 12 | 8 / 48 |
| `road` | 修补路面 | 4 / 12 | 8 / 48 |
| `deposits` | 入箱物品 | 8 / 24 | 16 / 96 |
| `gifts` | 对玩家赠粮 | 2 / 6 | 4 / 24 |

- 每项同时指定正整数 `daily` 和 `total`，累计不少于每日。上述资源每日最多配置 10,000，累计最多 1,000,000。复勘 `pilot.review` 和收获 `pilot.garden` 每日最多配置 64，累计最多 4,096。每日按北京时间零点换日。未结清的预占继续计入日限和累计限额。已支出和额外补额不会随配置清零。降额后已超出上限时停止新增支出。
- `patrol.limits` 和 `patrol.harvest` 仅有累计限额，单项可配置 1–1,024。前者按补光、补路、采食次数计，后者按备料采木、采煤计。原计划与路段记忆沿用原值守标识。一个动作可能同时受多项额度约束，例如放火把同时检查值守补光、火把和总放置额度。
- `pnpm cli pilot-add logs 3` 为当前试点原木增加 3 个**累计**额度。重试同一请求时，在数量后附上原请求 UUID。只有首次请求也指定了该编号才可据此重试。更改上限不需要执行补额命令。
- 值守模型按 UTC 日预占，返回有效用量后结算，异常调用保留预占。若用量记录损坏或日期晚于系统时间，先核对时钟与数据库。模型和任务执行预算独立配置。本次部署示例为 `PATROL_MODEL_CALLS=96`、`PATROL_MODEL_TOKENS=200000`、`MAX_STEPS=800`、`GOAL_TIMEOUT_MS=1800000`。原目标步数和已用时间继续保留。

### 双端核对

| 职责 | Agent | Fabric 的 `mc-agent-orders.json` |
| --- | --- | --- |
| 菜圃 | `GAME_LIMITS.pilot.garden` | 同值的 `"gardenLimits":{"daily":8,"total":64}` |
| 领粮 | `RATION_POLICY='{"floor":4,"daily":8,"total":48}'` | 同值的 `"rations":{"floor":4,"daily":8,"total":48}`，保留 `rationAnchor` |
| 补货 | `GAME_LIMITS.restock` | 同值的 `restockLimit` |

补货先用 `pnpm cli restock` 读取当前 `rule.id` 和登记的 `rule.baseLimit`。例如原上限为 24 时，把 `{"rule":"原规则的完整 UUID","base":24,"total":96}` 中的占位符替换成实值，分别写入上述两个字段。`total` 为大于 `base` 且不超过 2,147,483,647 的整数。只匹配原登记，撤回和后继规则均不继承该增量。两端移除覆盖项即可恢复原上限，已用量仍按实际入箱数核算。不得重写原规则或 `current.json`。

两端额度不一致时暂停相关写入。菜圃历史收据按当时上限验证，旧版无上限字段时按 4 / 16 核对。领粮和补货发生未决请求时保留原编号查回执。关闭菜圃或复勘时同时移除对应覆盖项，停用领粮或更换补货规则前先核对存量及凭证。[切换与恢复](../deployment/production.md#升级已有服务)

## 作业区与出生圈

独立地块使用 `WORK_ZONE`，出生圈使用 `SPAWN_PILOT`，两者互斥。出生圈绑定 `MC_WORLD`、桥令牌及实际出生点，水平半径为 96 格。配置中省略 `SHELTER_POLICY` 时，试点使用出生圈作为施工与供料范围，默认每单最多清理 4 格草或泥土。开工仍需通过设施避让、保护区、现场与额度检查。[出生圈授权与额度](../releases/v0.8.0.md#出生圈和额度)

独立地块示例为 `WORK_ZONE={"dimension":"overworld","min":{"x":0,"y":60,"z":0},"max":{"x":32,"y":85,"z":32}}`。先从状态页核实世界、维度、坐标及地块归属，然后再开放采集或放置。

## 营地木屋复勘

已有 `SPAWN_PILOT` 的服务器可在 Agent 环境文件中设置 `PILOT_SITE_REVIEW=true`，重启后用 `pnpm cli camp` 查看。保留现有的授权版本、范围、工作台登记和额度。此选项仅控制无场地后的自动复勘。出生圈本身已有首次自主选址能力，`AUTONOMY` 独立控制其他自主目标。

- 只接受当前试点登记的原始自主木屋单。要求同一世界、主世界维度、相同施工政策、尚未派发动作且最初因找不到可用场地暂停。分配过方案、改过要求、人工暂停、曾驳回候选地或有待核写入时均不自动重试。
- 如果一次自动复勘找到地块，却没能核实可达的煤矿石，零步原单会等随身背包有一支未预留的火把或一份煤。仅在其他条件和时限也满足时重新勘察。缺少材料时不空耗次数，补给不会重置计数。共用箱里的火把不会自动转入背包。其他缺料、模型答复和手动暂停不会触发这项续查。
- 从上次因无场地或上述照明材料暂停起，首次至少等 30 秒，第二次至少等 5 分钟，之后至少等 30 分钟。默认按北京时间每天至多 3 次，整单至多 9 次，可在 `pilot.review` 调整。等待不计入活跃施工耗时。空服、手头有工作、值守暂停、危险、缺粮受限或基本放置额度不足时不启动。原单累计步数、执行时间、采料和放置额度继续有效。
- 在控制台点击「暂停自动复勘」，或用 `pnpm cli pause <任务 UUID>` 挂起原单。急停后仅解除急停不会恢复原单。核实情况后用 `pnpm cli resume <任务 UUID>` 明确恢复。人工恢复会立即排队，仍须通过现场和授权检查。要关闭后续自动复勘，将开关改回 `false` 并重启。需要永久终止且无待核动作时可取消原单。

## 生存与领粮

游戏内启用前，先核对 `MC_WORLD` 和 `WORK_ZONE` 或出生圈授权。开启 `SELF_CARE=true` 即可在本地判断危险、进食和续办。若配置了值守，暂停或撤回值守也会停止主动照料动作。采甜浆果继续使用 `PATROL_POLICY.supplyZone` 和 `limits.berryBushes`。单独开启自我照料不会授予取箱或采集权限。

需要领粮时，确认 `SESSION_MODE=dynamic`、`ORDER_BRIDGE_TOKEN` 和 `ORDER_CHEST` 已配好。值守的 `foodReserve` 应为 4 或留空。将以下两行放在 Agent 的私有环境文件中。

```dotenv
SELF_CARE=true
RATION_POLICY='{"floor":4,"daily":4,"total":12}'
```

在 Fabric 的 `config/mc-agent-orders.json` 中保留原有身份、世界、桥、单箱及试点设置，增加同值的 `"rations":{"floor":4,"daily":4,"total":12}`。有交付历史时，建议另加 `"rationAnchor":"已核实的交付回执 UUID"`，用原箱保存的交付标记验证首次领粮。没有锚点时，首次以登记位置的单箱为准。完成首次领取后，原箱还要与最新的领粮凭证匹配。两端停止并备份后一起更新，先启动游戏服，再启动 Agent。

| 字段 | 范围 | 含义 |
| --- | --- | --- |
| `floor` | 1–1728 | 领取后至少保留的普通面包数 |
| `daily` | 1–64 | 每个北京时间自然日的领取上限，零点换日 |
| `total` | 1–4096，至少等于 `daily` | 整个试点累计上限。补充额度时在两端提高到新的**累计**上限 |

补箱建议只用本次连接中最近 30 秒的实测结果。箱内和背包中的空格、普通面包可合并的余量都会计入。即使补满也无法超过箱底，或背包装不下时，不建议玩家继续往箱子里加面包。例如把 `floor` 设为单箱上限 1,728，角色就领不到面包。容量只用于提示，每次领粮仍由游戏服重新核对。

每个物品算一份。随身普通面包、牛排、熟猪排、烤马铃薯、苹果、甜浆果和胡萝卜合计到 4 份即停。箱内其他食物、改名或带附加组件的面包不参与领取或箱底计数。箱存达到保留量或更低时不会继续扣减。撤销领粮授权时在两端移除额度配置并保留账本。不要通过删除 `mc-agent-orders/rations.json`、替换箱子或改动 SQLite 来重置额度。[异常处理与备份](../deployment/production.md#备份回退与恢复)

领粮只沿完整可见且经复核的安全通路出发，路程累计上下台阶的高差，最多 48 格或 90 秒。生命不高于 10 或饱食度不高于 6 时最多 8 格。途中会根据认证会话、箱存、通行条件和身体状况重新判断是否继续。[短撤与工作限制](../releases/v0.13.0.md#运行边界)

## 自主觅食与当面递交

`SELF_CARE=true` 且值守有效时，角色在已有的采摘授权内比较多株成熟甜浆果。近程上限为 8 格，按水平移动加升降计费。一次缺粮不会因连续采摘而逐步放宽活动半径。需要确认灌木成熟、落脚处可站立、途中没有已知威胁、现场未被占用且有背包空间。采摘后核对灌木变为未成熟和普通甜浆果入包。相同范围内过去 7 天的成功记录只在路程相同时用于优先排序。

浆果有时会滚到灌木另一侧。没有入包时，只有本次新掉落的普通浆果总数和落点可核实，且仍在灌木底面中心 1.5 格内，角色才会在原 8 格预算内选一侧绕行最多两步。每步复查现场和认证会话，不穿过灌木，不重复采摘。

核对遗留在地面的浆果时可以看至 2.5 格。新旧掉落物合堆时，只有原先观察到的实体和合计数量能对应，才能核清本次留在地上的数量。混合物品堆和超出原拾取范围的物品都不能成为绕行目标。

部分入包只记实得数量。如果灌木已采下、背包数量未变且本次观测到的掉落实物仍能全部核对，任务记为失败，阶段为 `uncollected`。这次采摘照常占用额度，地点不计入成功经验。证据不全时保留原动作待核。关闭自我照料的旧值守也采用这项核对，普通进食会等已发出的采摘核完，遇险与急停仍可立即中断。

如果同时允许领粮，角色先核实余额。已经在可领粮的箱旁时直接领粮。两边都有已核实的通路时优先走较短的一条，同程先采浆果。没有安全来源时保留原任务的等待约束。查询 `pnpm cli supplies` 或在游戏内输入 `/lofii 补给`。领粮与递交可分别配置。

启用当面递交需要相同版本的两端，使用 `SESSION_MODE=dynamic`、`SELF_CARE=true`、固定的 `MC_WORLD`、桥令牌和作业区或出生圈。已有值守的 `foodReserve` 须为 4 或留空。在停服备份之后修改两处。

1. 在 Agent 的私有环境文件中设置 `CAMP_HANDOFF=true`。
2. 在 Fabric 的 `config/mc-agent-orders.json` 原对象中加入 `"campHandoff": true`。保留其他字段、所有权和文件权限。
3. 先启动 Minecraft，再启动 Agent。用 `pnpm cli supplies` 核实 `handoff.enabled` 和 `handoff.connected`。两者都为真表示两端支持，实际收取还要核实[玩家、物品和当前现场](../player-guide.md#当面递交物资)。

未开菜圃时，只接受能补足 4 份以内的普通面包，或已有自动复勘记录且仍有权限和预算的未开工木屋缺少的 1 支普通火把。火把只预留给该原单，不能代拿箱内火把。手持物品不合格或数量过多时拒收整笔。普通玩家无需管理员权限。主动停用时关闭两端开关并重启，保留交接凭证和原单预留。遇到待核记录时按[运维手册](../deployment/production.md#值班与验收)处置。

## 营地菜圃

启用前保留完整停服快照。需要同版本 Agent 和 Fabric、动态认证、同一出生圈版本和世界、`SPAWN_PILOT`、`SELF_CARE=true`、[当面递交](#自主觅食与当面递交)及含 `supplyZone` 的 `PATROL_POLICY`。口粮储备目标固定为 4。无需开启领粮或增加采摘、放置与施工额度。

1. 在 Agent 私有环境中设置 `CAMP_GARDEN=true`。在 Fabric 原有配置对象中增加 `"campGarden": true`，保留 `"campHandoff": true`、原出生圈版本及其他字段。两个菜圃开关默认关闭。
2. 先启动游戏服，再启动 Agent。用 `pnpm cli garden` 确认 `enabled` 和 `connected` 为真、`blocked` 为假且没有 `pending`。空服时不报告随身物资。首次启用时 `plots` 为空。管理员需另行[当面逐格指定](../player-guide.md#营地菜圃)。
3. 保持值守为启用状态。角色用原补给行程预算，每趟最多 48 格、90 秒，升降另计，严重饥饿时最多 8 格。受伤较重、危险、没有认证玩家、急停、值守暂停或凭证待核时不作业。停用 `moveTo` 阻止前往，停用 `placeBlock` 阻止开垦和复种，停用 `collectBlock` 阻止收获。
4. 停用单格请在游戏内撤销。关闭整个功能时先核对凭证和物资，停服后把两端菜圃开关改为假，保留 `mc-agent-orders/garden/`、双方背包、交接凭证与 Agent 数据库。不得用删除目录、重建授权或改时钟的方式恢复额度。

空地和作物必须在主世界原补给区内。地面与作物格均要在授权内，避开实测出生保护及其四格缓冲区、登记设施、占用、既有施工范围和归属不明的方块。土壤同层横纵各四格内要有静水源，地块须露天。每次操作复核背包、落脚点、视线和真实方块。收获时需有至少四根普通胡萝卜的剩余容量。两格共享收获额度，默认按北京时间每天 4 株、累计 16 株，可在两端同步调整。路程相同时先收成熟胡萝卜，再考虑浆果和面包。两格成熟胡萝卜同程时，优先上次净收获更多的一格，记录有效期七天。

## 验证 DeepSeek

项目通过固定 HTTPS 服务地址调用 DeepSeek。游戏里的 `/lofii` 自由文本交由模型理解，再由本地核对身份、地点、库存及权限。使用管理控制台时，常规目标先匹配本地语法，其他文本可用 `submit_goal` 校验模型建议。庇护所用 `understand_shelter` 核对目标，再用 `choose_shelter` 比较已测量的场地和用料。完成“背包”只验证游戏连接和本地指令。

`pnpm cli model-check` 强制执行只读 `getStatus` 模型探测。它不传游戏快照，也不创建任务。同一时刻的探测会合并，调用可能产生模型费用。成功后用 `pnpm cli health` 查看实际模型和验证时间。验证时间属于当前进程，重启后需重新探测。

本版部署选择 `deepseek-flash`。运营者可以按账号可用列表更换模型，要求支持指定的函数调用。密钥放入私有配置文件。日志和健康检查只返回运行状态与用量。接口格式见 [模型列表](https://api-docs.deepseek.com/api/list-models/) 与 [Chat Completions](https://api-docs.deepseek.com/api/create-chat-completion/)。

新增的采料、制具和玩家协助授权示例见 [v0.6.0 操作说明](../releases/v0.6.0.md)。

v0.11.0 带路沿用 `PATROL_POLICY.assistance.follow=true`，还需要动态认证会话、启用中的值守和可用的 `moveTo`。同一授权也允许原有的短程随行。带路范围受 `PATROL_POLICY.zone`、出生圈及保护区约束。单趟 48 格或 90 秒、单次等候 30 秒是[代码中的固定上限](../../packages/engine/cognition/guide-path.ts)，没有新增环境变量。停用随行或暂停值守也会停用带路。

配置值守或出生圈试点后，空间观察随在线调度启用，无新增令牌或环境变量。暂停或撤回已配置的值守会暂停公共经验的采纳与写入。旧的个人行程和已实走的公共路段都不能替代当前授权。[地标、范围、保留和选路](../releases/v0.12.0.md#运行边界)

启用已有补光通路后，跨会话复查自动生效。`EXPERIMENT_RESTOCK_LIGHT` 默认 `false`，隔离服用 `true` 验证补货过程中对已登记暗点的顺路取舍。该开关不授予补货、采集或施工权限。[v0.7.0 验收场景](../releases/v0.7.0.md)
