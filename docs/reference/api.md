# 管理协议

Fastify 在同一监听地址提供 REST、WebSocket 和构建后的 Dashboard。REST 请求使用 `Authorization: Bearer <管理令牌>`，带请求体时使用 `application/json`。默认在本机打开控制台即可操作，CLI 从环境或数据库旁的 admin-token 读取令牌。

| 操作 | HTTP | 数据或返回值 |
| --- | --- | --- |
| 轻量验收 | GET /api/health | version、mode、session、online、username、configuredUsername、auth、world、dimension、stopped、model。离线 username 与 dimension 为空 |
| 完整状态 | GET /api/state | 世界观测、目标、技能、记忆、模型、候选工作与等待原因、工作选择记录、路线及试点账本 |
| 营地菜圃 | GET /api/garden | 与状态页的 `supplies.garden` 一致。CLI 使用 `pnpm cli garden` |
| 补给与交接 | GET /api/supplies | 当前缺口、可用来源、上次实收与递交状态。CLI 使用 `pnpm cli supplies` |
| 营地木屋 | GET /api/camp | 当前登记的自主木屋，含上次勘察、原单复勘计数和下一次最早时间。CLI 使用 `pnpm cli camp` |
| 分项额度 | GET /api/limits | 试点、值守、复勘、菜圃、领粮、补货、值守模型和目标预算。CLI 使用 `pnpm cli limits` |
| 试点账本 | GET /api/pilot | 授权版本、北京时间账期、各资源每日与累计用量、原动作及待核预留 |
| 补充试点总额 | POST /api/pilot/allowance | `resource`、正整数 `amount`、UUID `requestId`。重试复用同一编号 |
| 探测模型 | POST /api/model/check | 强制只读工具调用，返回 model 与 verifiedAt（Unix 毫秒） |
| 列出或查询目标 | GET /api/goals 或 /api/goals/:id | 当前世界的目标列表（按更新时间倒序），或单一目标及动作事件 |
| 提交目标 | POST /api/goals | 必填 text（1–256 字符），可选 priority（0–100）、requestId（UUID）、intent。成功返回 201 和完整目标（含 id） |
| 管理目标 | POST /api/goals/:id/:op | op 为 pause、resume、cancel，按当前状态校验。补货批次由规则管理。急停锁存的批次支持单独 resume |
| 带路行程 | GET /api/goals/:id | `goal.guide` 含目的地、路程 `walked`、本人旧路步数 `reused`、公共路段步数 `shared`、其中跨任务步数 `transferred`、改道次数 `reroutes`、停等原因和双方到达站位。后加的步数可能缺省。管理接口只可取消该行程，暂停或继续由同行者本人操作 |
| 读补货状态 | GET /api/restock | 已配置的规则、已用量、余额、实际库存和当前批次 |
| 创建并登记补货授权 | POST /api/restock | 传入整数 threshold、target、limit。触发线须小于目标，目标最多 1728 根 |
| 撤回补货 | POST /api/restock/:id/:op | op 为 revoke。id 为规则 UUID，授权和撤回以状态回读为准 |
| 查看值守 | GET /api/patrol | 授权、观测、路段待办 `routeIssues`、占用额度与当日模型用量 |
| 管理值守 | POST /api/patrol/:op | pause、resume、revoke。撤回后重新授权使用新 id |
| 急停、解除急停 | POST /api/stop、POST /api/reset | 锁存停止状态。解除后用 POST /api/goals/:id/resume 逐个恢复被急停的任务，包括仍获授权的补货批次；补货面板也可恢复当前批次。在途入箱凭证继续只读核对 |
| 检索记忆 | GET /api/memory?q=关键词&dimension=维度 | 当前世界最多 200 项，支持省略筛选条件 |
| 启停技能 | POST /api/skills/:id | 传入 {"enabled":false} 或 true |
| 发布学习结果 | POST /api/library | 传入 name 与成功目标的 UUID（goal），返回 version |
| 切换技能版本 | POST /api/library/select | 传入 name、version；用 CLI use 或 routine 意图执行 |

每条路段待办包含稳定的 `id`、通路名 `route`、尚待解决的逐格观测 `cells`、连续受阻次数 `failures` 和可再次专程复查的时间戳 `nextCheck`。执行中的 `trip.walked` 按格记录，`trip.elapsed` 按毫秒记录已结算时长，`trip.activeAt` 表示本次计时开始时间。补光单通过 `maintenance.routeIssueId` 关联待办。

`GET /events` 升级为 WebSocket。连接后五秒内用 `JSON.stringify(token)` 将令牌作为首帧发送。服务端返回带 kind 与 time 的通知，客户端按需重新读取状态。常见状态码有 400（参数）、401（认证）、409（状态冲突、当前配置或上游调用失败）。可根据返回的 error 和事件时间线定位失败原因。

例如用 `pnpm cli goal "背包"` 提交只读任务，再用 `pnpm cli task <id>` 查看终态及技能结果。同一来源用相同请求标识和内容重发会得到原任务。复用标识但更改内容返回 409。管理接口的 `id` 是任务 UUID。

## 分项额度

`GET /api/limits` 只读本地账本和最近观测，使用管理令牌，不会启动玩家连接或发起模型调用。按[配置参考](configuration.md#分项额度)调整上限。

- `day` 为北京日期。`pilot.resources` 按资源返回 `daily/dailyLimit`、`total/totalLimit`。用量中已含 `held`，累计上限等于配置值 `configured` 加人工补额 `extra`。未启用时资源表为空，`pilot.pending` 为全部未结动作数，详情按 `GET /api/pilot` 的前 200 项排查。
- `review.job` 为空表示没有相应木屋原单。`garden.limits` 是本端配置，`connected`、`mismatch`、`blocked` 和 `pending` 用于判断能否工作。未确认的实时用量为 `null`。`rations.lastObserved` 是上次领粮观测，检查日期与 `observedAt` 后再使用。
- `restock` 包含当前编号、`baseLimit`、生效的 `limit`、最近收到的 `serverLimit`、`used` 和 `remaining`。无规则时为空，尚未收到服务端上限时 `serverLimit` 为空。待核批次只查原回执。
- `patrol.limits.limits` 为补路、补光和采食的累计上限，分别对应 `used.road/light/food`。`patrol.limits.harvest` 为分项备料上限，`patrol.harvest` 为原木和煤的已用量。管理端仍保留 `GET /api/patrol` 的原始 `policy`。
- `model.usage` 含 UTC 日期、调用数和 token 用量，含预占，待核时附带 `blocked`。`model.limits` 仅指值守判断。`task.maxSteps` 和 `task.timeoutMs` 指单目标执行预算。

`POST /api/pilot/allowance` 的数量范围为 1–10,000。相同授权、编号、资源和数量只能成功补入一次，不会重复记事件。编号已被其他动作占用或参数不同时拒绝请求。

## 游戏内委托

通过 EasyAuth 的玩家可用 `/lofii <原话>` 提问。普通玩家的采料提醒触发对既有职责和库存的核实。管理员可以创建跨职责订单，按总量修改原单，或替换尚未开始的后续步骤。输入 `/lofii 查单 12` 查询本人委托。庇护所等待补充要求时可用 `/lofii 补充 12 墙可以改用圆石`。游戏内的数字单号用于私密回执和查单。

Fabric 使用独立桥接令牌通过回环地址调用 `/bridge/command` 和 `/bridge/ack`，由真实会话提供玩家 UUID。管理接口可按任务 UUID 查看对应的采集委托或庇护所状态与进展事件。协议实现见 [api.ts](../../apps/server/api.ts)，CLI 映射见 [main.ts](../../apps/cli/main.ts)。

Fabric 自由文本请求带有 `dialogue: true`、消息 `requestId`、认证会话 `session`、玩家 UUID、权限、原话和发话时间 `issuedAt`。随请求冻结发话现场 `scene`，其中 `at` 是玩家站位、`world` 和 `dimension` 标明所在世界与维度；`hit` 是准星在 32 格内实际命中的已加载方块，未命中时省略。引擎将现场与已登记地标和本人的私人地点对照。「这里」对应多处时，玩家在同一认证会话、世界和维度选定当时的候选。缺少发话现场时，私人地点不会参与匹配。私人别名用于定位，行动仍需核对现行授权。

初次回复表示原话已经写入待办。模型完成理解后，引擎向 Fabric 的 `/speaker` 核对权限，经 `/notify` 私下发送受理、澄清或结果。相同身份、世界和内容复用消息 UUID 可安全重试。询问授权路段照度时，缺少当前实测会登记待答；后续巡查取得对应格的新读数后，确认原答复已派发，再私下告知提问人。历史问题读取原单和入箱凭证，实时库存问题通过 `/capacity` 重新读指定箱子。读取暂时失败时，共同补货的历史回顾仍可给出已保存的分工、交付和结案库存。

有待回应邀请时，请求还携带现场的 `aidOffers`。玩家可以自然表示接受或拒绝；口粮与随行都有效且回应含糊时，lofii 请本人择一。有效期内发出的回应有 15 秒理解宽限，执行前仍复核会话、邀请和现场。共同补货每轮与一人约定，各自可同时准备。在线交接默认为 2 分钟，掉线等候为 60 秒；接手量取决于当时的箱内实数和授权余额。其他人可直接补箱。回顾会区分约定、lofii 有凭证的交付和实际库存，无法归属的入箱量保留未知。

私有 `POST /notify` 的凭证请求带 `owner`、`message`、`deliveryKind`（`turn`、`order`、`place` 或 `guide`）和 UUID `deliveryId`。对同一类型和编号重试时，Fabric 校验原世界、收件人和消息。服务端已完成派发则返回 `sent`，内容冲突或上一次派发结果待核返回 `review`。本人未认证在线，或新通知指定的 `session` 与当前登录不符，返回 `offline`。客户端实际阅读状态未知。

带路请求由模型返回 `kind=place`、`action=guide` 与地点指代。路线、权限和到达判定由引擎负责。出发前等待 `turn` 派发成功，途中等候与结案用 `guide`。出发与等候携带原认证会话，结案只绑定本人。自然语言的等候、继续、停止、状态和上次行程结果使用 `guide_control`。明确的「停止带路」会在收件时本地处理，阻止模型随后执行更早的请求。

独立服务端的私有 `POST /presence` 在 `spawn.protectionRadius` 中给出当前出生施工保护半径。引擎核对授权版本、出生点、维度和实际保护范围，单趟途中半径变化会结束带路。没有半径读数时保留全部保护区限制。

## 营地木屋

管理令牌可读取 `GET /api/camp` 或 `GET /api/state` 中的 `camp`。未登记时只有 `enabled` 与 `summary`。登记后返回原任务 `goalId`、单号 `number`、`state`、已放置数 `built`、总数 `placements`、安排 `reason` 和 `canPause`。

- `survey` 是上次完整勘察的汇总，含结束时间 `at`、检查起点数 `checked`、合格占地数 `footprints`、考察过的入口数 `entrances`、未通过避让的数量 `protected`、探路次数 `probes` 与候选数 `accepted`。旧单暂无明细时省略。计数只覆盖本轮实际搜索范围。
- `review` 包含当日用量与上限 `today/daily`、整单用量与上限 `total/limit`，有记录时包含 `lastAt`，允许继续等待时包含 `nextAt`。时间是 Unix 毫秒数。已到期仍须检查 `reason` 与实时条件。
- `canPause` 为真时，调用现有的 `POST /api/goals/<goalId>/pause` 可暂停尚在等候的原单。恢复和取消使用同一任务的操作接口。
- `/lofii 营地进度` 直接读取面向玩家的摘要。自然语言识别为 `camp_status` 后重新读取摘要。两种方式都只私信本人，均不返回任务 UUID、玩家身份、坐标或原始日志。

## 自我照料

持管理令牌读取 `GET /api/state` 的 `survival`。`enabled` 表示策略是否启用，`online` 表示角色现场是否可用。离线时 `health`、`food`、`stock` 为 `null`。`target` 是随身目标，`limited` 表示近程限制，`reason` 给出当前原因。`episode`、`lastRetreat`、`lastMeal` 和 `lastResume` 分别表示本次预警、最近完成的撤离、已核验的进食与恢复派发时间。`interrupted` 为仍保留中断信息的任务数。时间戳以毫秒为单位。

`survival.rations` 包含开关、额度策略、待核凭证号 `pending`、最近一笔 `last`、上次核实的箱存与当日及累计用量 `balance`，以及原因和下次检查时间。按 `balance.observedAt` 和 `balance.day` 判断时效。`pending` 存在时先核对旧凭证，禁止重新领取。余额是上次观测值，其他玩家仍可存取箱内物品。

Fabric 的 `/rations/status`、`/rations/claim` 和 `/rations/receipt` 仅供回环桥使用。管理端不提供绕过现场判断的直接领粮、移动或改账接口。`/lofii` 查询只返回可告知玩家的状态摘要。

## 营地菜圃

`GET /api/garden` 只读，使用管理令牌。Agent 不通过管理接口接收种植坐标或确认码。`GET /api/state` 的 `supplies.garden` 和 `GET /api/supplies` 的 `garden` 返回相同结构。

| 字段 | 含义 |
| --- | --- |
| `enabled`、`connected`、`blocked`、`pending` | Agent 开关、近期服务端应答、服务端待核、本地未结请求编号。连接正常仍需检查两端待核状态 |
| `plots` | 最多两格的编号、阶段、年龄与当前条件。阶段为 `bare`、`growing`、`paused` 或 `revoked`，年龄 7 才算成熟，-1 表示未见作物 |
| `limits`、`mismatch` | 当前上限及与服务端是否不一致。出现差异时暂停菜圃作业 |
| `day`、`today`、`used` | 北京日期、当日及累计已收株数。缺少服务端观测时不推算余额 |
| `stock`、`hoe`、`seeds` | 在线核实的库存、是否需要木锄与尚缺种用胡萝卜数。`stock.wear` 为专用木锄的已用耐久，-1 表示没有。`stock.seeds` 不计入口粮 |
| `visiting`、`last`、`harvest`、`summary` | 看地邀请、最近确认的作业、最近胡萝卜收获和玩家可读摘要。收获保留毛数、净数与是否通过补查恢复 |
| `wheatEnabled`、`wheatReason`、`bread` | 小麦自给开关、缺粮时最近 30 秒的作业说明和上次做成面包的凭证摘要 |
| `breadPlan` | 能核实的自种麦数 `wheat`、距一份面包还差的麦数 `missing`、来源 `source` 和下一步 `next`。来源 `live` 为在线库存，`receipts` 为离线时从已核回执得到的上次结余。`harvest` 表示还需收麦，`table` 表示已收齐、须复查工作台和背包。证据不足或账目待核时省略 |
| `plots[].crop` | 小麦格为 `wheat`，缺省表示原胡萝卜格。两者共用固定位置、`today` 和 `used` |
| `stock.grain` | 角色上线后可见。专用种子 `seeds`、自种小麦 `wheat`、专用原木 `timber`、木锄损耗 `hoe`（-1 表示没有）、普通木棍 `sticks`、普通面包 `bread` 与空格数 `slots` |

小麦流程依次使用 `seed`、`timber`、`hoe`、`sow`、`reap` 和 `bread`。其中 `seed.gross` 可为零，仍计一次清障。`reap` 的 `gross` 表示含复种在内的种子数，每次另收一份小麦。`net` 只计入可食用口粮变化。已确认作业会使旧盘点失效，等待新观测期间不显示随身数。

`POST /bridge/garden` 只供本机 Fabric 在玩家确认时核对范围、会话和落脚点。确认码和登记操作留在游戏线程。游戏服只接受受认证的私有 `/garden/work` 请求，按地块授权号、角色登录、位置、库存、当前用量与时限复查。`/garden/receipt` 只按完整原请求查凭证。玩家私信和模型分类 `garden_status` 只能查询，均不包含地块坐标或交付者身份。

## 空服农务

沿用管理令牌。玩家通过 `/lofii 空服农务` 私查，不可启动或修改时间表。

| 接口 | CLI | 语义 |
| --- | --- | --- |
| `GET /api/farm` | `pnpm cli farm` | 查看能力、时段与成果。与 `/api/garden` 的 `farm` 和 `/api/state` 的 `supplies.garden.farm` 一致 |
| `POST /api/farm/pause` | `pnpm cli farm-pause` | 结束当前农务并持久暂停，原凭证仍可恢复 |
| `POST /api/farm/resume` | `pnpm cli farm-resume` | 允许下个窗口尝试，不发起即时登录 |

- `enabled` 表示本端有配置，`connected` 表示可见服务端农务观察。再检查 `mismatch`、`blocked`、`paused` 和 `summary`。时间表见[配置](configuration.md#空服农务)。
- `active` 包含申请许可和登录过程。服务端可能尚在释放许可，见 `serverBusy`。时间戳为 Unix 毫秒。当前窗口内有 `windowEnds`，`next` 是下次计划开始，`skipped` 记录上次未尝试的时间与原因。
- 双端最近一次尝试吻合、时钟及观察有效时，`unrecorded` 可标出按当前时间表最近一个已结束但没有尝试或跳过记录的窗口起点。它不写账、不归因，也不触发重试。
- `last` 记录最近的尝试。含 `start`、当日尝试序号 `count`、最晚结束 `until`、实际结束 `finished`、步数 `steps`、进食 `meals`、清障 `cleared`、播种 `planted`、收麦 `harvested`、面包 `bread` 和 `reason`。`last.growthMs` 为等待麦株成熟的实测累计毫秒数，缺省时没有可报告的时长。补查成功时 `recovered` 给出补查回执数。短撤和移到树下的步数在派发前记录，其余步数在进食、凭证结算或收工时落盘。
- `last.recovery` 表示本次因上次未开工遇险而安排复查。`from` 为上次尝试的起点，`cause` 取自上次 `exit`。`status` 分为 `planned`（待复查）、`checking`（复查中）、`ready`（通过）和 `stopped`（未通过即收工）。`ready` 后仍须核实地块、物资和权限。实际成果看本次计数和回执。它与回执补查数 `last.recovered` 分开记录。
- `policy.canopyWait` 允许空服等麦时移到相邻橡树叶下。可选的 `last.canopy` 包含开始时间 `since` 和状态 `status`。`planned` 表示已预留一步，`sheltered` 表示双端确认抵达，`stopped` 表示确认前结束。仅凭步数无法判断是否抵达。它不产生菜圃回执，不能据此推断作物成熟。
- `policy.retreat` 为真仅表示本端允许尝试。实际开始后可见 `last.retreat`，含首次警报时间 `since`、双端已核实格数 `moved` 和 `status`。状态依次为 `moving`、`checking`、`clear`，中途退出为 `stopped`。复查通过后仍看 `last.reason` 和实际成果。路线与生物位置不会写入这份报告。
- `policy.phantomWatch` 允许登录时原地观察幻翼。`policy.phantomPair` 和 `policy.phantomRecheck` 均依赖前者，分别允许同时观察两只和因前次遮挡等待单只恢复可见。客户端认齐目标后，`last.watch` 包含开始时间 `since` 和 `status`。同时观察两只时另有 `targets: 2`，使用遮挡等待时另有 `recheck: true`。初始观测未完成时可能只有 `last.reason` 或 `last.exit`。
- `last.watch.status` 的 `watching` 表示观察中，`checking` 表示连续复查中，`clear` 表示通过，`stopped` 表示中断。桥接许可内的 `watch.phase` 另有 `occluded`，表示仍在等待视线恢复，这段时间不计入连续安全时间。报告不含实体编号或位置。同一次尝试最多有 `watch` 和 `retreat` 中的一项。
- `last.count` 为本地当日尝试序号。若此前预约未送达或被拒，`last.serverCount` 记录这次提交给服务端的不同序号。补记收工原因时，须核对时间表、时段和对应的服务端序号。服务端只确认连接或认证中断时，仍保留客户端先观测到的具体原因。
- `last.exit` 是与本次尝试匹配的服务端收工原因。断线时可能晚于 `finished` 出现。无匹配证据时省略，保留本地 `reason`。完整取值见[协议定义](../../packages/engine/cognition/farm-time.ts)。
- `recent` 按开始时间从新到旧列出最多三次更早且已结束的尝试，字段同 `last`。跳过的时段单列在 `skipped`。私信和管理页的 `summary` 可提示连续安全收工次数及最近一次收麦或做面包的记录。
- `session.state=farming` 表示控制权仅用于空服农务，即使 `world.online=true` 也不会开放普通任务。认证人数只计算真实玩家。没有即时强制上线接口。

Fabric 私有回环桥的 `POST /farm/canopy` 核对本次许可 `farm`、起点 `from` 和目标 `to`。`reserved` 表示已预留一步。移动结果要结合双方位置和本次许可内的 `canopy.phase`（`moving` 或 `sheltered`）核实。管理接口不会返回许可和这两个坐标。

| `exit` 取值 | 含义 |
| --- | --- |
| `arrival` | 有玩家进入 |
| `hurt`、`environment`、`unsafe` | 分别为受伤或生命异常、身体或环境不安全、其他安全条件不满足 |
| `hostile`、`hostiles`、`phantom` | 其他敌对生物、多只敌对生物、幻翼不符合观察条件 |
| `approaching`、`watchTimeout` | 任一幻翼靠近或飞低、观察超时 |
| `watchOccluded` | 目标被遮挡且不允许等待、等待超时或再次被挡住 |
| `watchMissing` | 有目标消失、状态异常、所在区块卸载或超出跟踪范围 |
| `watchStale` | 观测时间倒退、采样间隔过长、心跳或时钟失效 |
| `watchLost` | 观察期间断线或失去认证。不能据此推断视线遮挡 |
| `noRoute`、`interrupted`、`targetLost`、`deviation`、`corridor` | 短撤条件不足、观察中断或超时、无法确认原目标、落点或距离异常、退路受阻 |
| `additional`、`again` | 避险期间出现其他敌怪、避险后再次遇险 |

## 补给与交接

管理端读取 `GET /api/supplies` 或 `GET /api/state` 的 `supplies`。本接口只读，口粮以件计数。时间戳是 Unix 毫秒。

| 字段 | 含义 |
| --- | --- |
| `stock`、`target`、`short` | 已核实的普通食物、目标和缺口。离线时实数和缺口为 `null` |
| `decision` | 5 秒内且库存相符时的补给选择。含 `source`（`garden`、`berries`、`chest` 或 `wait`）、原因、观测时间和可用的路程或经验信息 |
| `breadToAdd` | 使用同一北京日内最近 30 秒的箱存、箱底、剩余额度和可用空间计算补箱数量。已有足够余粮时为 0，缺少新鲜观测、容量不足以领取或额度用尽时省略 |
| `torch`、`canMeet` | 原木屋是否符合请求火把的条件、当前是否具备接洽条件。游戏线程还要逐次核对双方、主手和确认码 |
| `last` | 本次可查的最近一次实际补给，含来源、时间、件数和说明。没有交出者身份和位置 |
| `handoff` | Agent 开关 `enabled`、近期确认的服务端开关 `connected`、服务端待核标记 `blocked`、本地待核编号 `pending` 以及最近实收物品、数量、时间和是否经重查恢复 |

管理端状态中的 `survival.rations.space` 记录最近一次查询时的普通面包容量。字段 `chest` 和 `bag` 分别表示箱子和背包还能容纳的个数，`carried` 是当时的随身口粮总数。用 `balance.observedAt` 查看采样时间。重启后需要重新测量，领粮凭证不携带这些字段。

玩家通过游戏私信查 `/lofii 补给` 或 `/lofii 我的递交`。后一项按世界、角色和交出者 UUID 查询，保留最近 256 位交出者各自的最后一笔。完整的服务端凭证在 `mc-agent-orders/handoffs/` 下。

`/bridge/handoff` 只接受经桥令牌认证的本地 Fabric 请求。游戏线程持有短时确认码，绑定双方登录、位置、主手和需求。Agent 分别检查提议和确认，确认后才可调用私有 `/handoff/receive`。超时或凭证不完整时仅允许通过 `/handoff/receipt` 查询原编号。管理令牌、普通对话、模型和查询接口均无法代玩家确认。[实现](../../packages/fabric/src/mcagent/CampHandoff.java)

## 公共路段与地标

`GET /api/state` 和 `pnpm cli status` 中的 `spatial` 在没有配置值守或试点时为 `null`。离线时 `historical=true`，只用于回查。下列计数只含当前显示范围内仍保留的记录。

| 字段 | 含义 |
| --- | --- |
| `total`、`recent`、`blocked`、`recheck`、`stale` | 同向路段总数及近期实走、受阻、待复走、过期的数量 |
| `walks`、`reused`、`transferred` | 已登记实走步数、其中复用的步数、其中与前次实走职责不同的步数。一格台阶的动作算一步，路程另计高差 |
| `changes` | 最多五条近期变更，含两端坐标、状态、原因、最近变化和实走时间、最近实走职责 |
| `landmarks` | 登记地标及路段，`reading` 为 `null` 表示暂无实测。已有记录包含状态、前一状态、变化和核对时间，时间均为 Unix 毫秒 |

游戏私信中，模型用 `guide_control` 的 `route` 询问本人上次行程的通行条件，用 `place.where` 查询已登记的地点。两种问题均不发起移动或施工。

`state.session` 与 `health.session` 返回模式、阶段、认证人数、最近采样时间和空服起点。人数未知时为 null。`state.invitations` 展示有效邀请，任务详情中的 `maintenance.plan` 包含方案版本、物资检查点和步骤进度。`patrol.harvest` 包含已确认和待核对的采料占用。本人使用 `/lofii 接受 <邀请 UUID>`、拒绝或停止回应私信。

合成前的私有 Fabric 读接口 `POST /inventory` 接收 `world` 和 `dimension`，在游戏线程上核实 lofii 的认证身份和当前维度，汇总其背包与快捷栏的 36 格。引擎对照配方的原料和成品读数后才派发合成。读数不一致时重新同步角色背包。
