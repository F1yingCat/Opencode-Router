# 控制台、运维与安全

> 本页覆盖控制台、调用记录与统计口径、限制与注意事项、迁移与安全说明。快速上手请看 [README](../README.md)。

## 控制台

打开 `http://127.0.0.1:8787/admin`。默认控制台只接受回环连接与回环 `Host`，不要从其他机器访问管理端；若确需从局域网其他设备管理，在启动环境设置 `OPENCODE_ADMIN_ALLOW_LAN=1` 后，可用 `http://<本机局域网IP>:8787/admin` 访问（仅接受私有 IP `Host`，管理端无登录密码，详见[管理 API 与安全边界](api.md#管理-api-与安全边界)）。

> 局域网访问建议：在路由器上为运行网关的设备配置 **DHCP 地址保留**（或在系统里设置静态 IP），让局域网 IP 固定。管理端只接受私有 IP 字面量 `Host`（拒绝域名/主机名），所以固定 IP 后其他设备的 Base URL 与管理端地址都不必随重启调整，也不需要域名或改 hosts。

页面使用 hash 路由，支持刷新、深链和浏览器后退：`#overview`、`#usage`、`#calls`、`#models`、`#keys`（`#settings` 同样打开设置页）；未知或空 hash 回到概览。页面在可见时轮询状态：空闲时每 5 秒，有活跃请求时每 1 秒（检查调用期间的速度），也可用右上角「刷新」立即拉取状态（不会重置冷却或刷新上游额度）；自动轮询不会改动刷新按钮的禁用/忙碌状态或动画，只有点击「刷新」时按钮才显示刷新中。Go 套餐额度最多每小时请求一次上游：后台定时采样（控制台关闭也继续），控制台打开时每 60 秒刷新只读取内存缓存；保存上游设置会清空额度缓存，使下一次请求立即按新配置采样。写操作保存后立即生效。控制台「密钥与设置 → 客户端接入」会自动检测运行网关设备的私有 IPv4 局域网 IP 与网卡，生成对应的局域网 Base URL；打开页面和轮询状态时自动更新，不写死任何 IP。

| 页面 | 内容 |
| --- | --- |
| 概览 | 顶部无标题区，直接展示**近 24 个整点小时（中国时间 UTC+8，含当前未满小时）** KPI（调用数、成功率、Token 输入/输出、**实时输出速度**；悬停或点按计数标签可展开活跃调用浮层，空闲/单路/并发均可，逐路显示模型、免费/付费、实时速度或等待状态、输出 Token、已进行时间）、全宽的**红蓝 PK 栏**（累计免费 vs 付费 Token 双方面板、占比、领先差值与红蓝分段条）、同一 24 个整点小时窗口的 **24h Token 趋势**（柱体按免费/付费堆叠；悬停提示与可展开明细表保留调用、成功、失败和输入/输出 Token）、最近 5 条失败调用；右侧栏依次为 **Go 套餐额度**（5h 滚动 / 本周 / 本月三只环形进度饼图，显示剩余百分比与重置日期，≤40% 转琥珀、≤15% 转红；下方是月度额度预测图（后台每小时采样，页面读取缓存）：绿色历史用量线/面积、琥珀色到期预测线/面积、100% 月度上限虚线、当前/到期圆点、日均用量、预计达到百分比与「用量/预测/月度上限」图例，预计超过 100% 时预测线和标注转红）、模型分布 Top 5（同一窗口，含平均 tok/s）、**模型目录**（免费对话 / 付费对话 / 决策模型 / 嵌入模型的堆叠构成条与 2×2 图例，含数量、占比与当前启用数；有目录权限标记时另起「目录标记：」列出需训练许可/部分地区受限数量，不与启用数混排）、运行状态（运行时长、活跃请求、上游地址、掩码后的上游 Key、冷却策略、虚拟密钥摘要） |
| Token 用量 | 累计统计免费与付费调用的 Token（合计 / 输入 / 输出 / 调用次数）与缓存命中，下方表格按「模型 + 计费类型」列出调用次数、输入/输出/合计 Token、缓存命中 Token 与命中率，按合计 Token 降序；免费指免费密钥调用（`mode=free`），付费指付费密钥调用（`mode=normal`；后端保留的旧版直连 `legacy` 也计入付费）；实际模型为空的调用归入「未指定模型」 |
| 调用记录 | 按模式（付费 / 免费；`mode=normal` 在界面显示为“付费”）和结果（成功/失败）筛选，按模型或路径搜索，每页 20/50/100 条，分页与刷新；表格「缓存命中」列显示命中 Token、命中率与写入量（无缓存信息显示「未上报」），展开行可查看尝试链、错误详情、平均输出速度与缓存命中/写入/命中率；旧版直连 `legacy` 记录不再有单独筛选项，界面按付费展示；只展示元数据，不含请求/响应体 |
| 模型路由 | 模型目录摘要与「刷新目录」；新免费模型提示（页内提示条 + 标签小圆点 + 免费队列「新」标记，仅 admin 网页内提示，不弹 toast、不发站外通知）；目录权限汇总（来自上游 `go` 元数据的需训练许可/部分地区受限/ZDR 数量与说明，见 `#catalog-permission-note`）；付费模型策略（默认模型下拉、可搜索的启用模型勾选列表，模型名旁显示「需训练许可」「部分地区受限」「ZDR」标签，悬停查看含义；「部分地区受限」只是上游模型级标记，不代表当前地区不可用）；免费模型队列（拖动或上移/下移按钮调整顺序、启用开关、冷却/降级/不可用状态与原因、剩余时间、「清除冷却与不可用」）；「保存模型配置」「放弃更改」、未保存指示与行内校验；有未保存更改时页面标题旁显示“有未保存的更改”徽标，保存/放弃栏固定吸附在视口底部，刷新或关闭页面会触发浏览器离开确认 |

控制台行为要点：

- 虚拟密钥默认以掩码显示，「显示」才展示完整值；「复制」始终复制完整密钥；完整值不写入浏览器存储或 URL。
- 重新生成密钥前会弹出确认对话框（不使用浏览器原生 `confirm`）；确认后旧密钥立即失效，另一把密钥不受影响。
- 「保存冷却策略」只更新冷却秒数，不会清空或改动已保存的付费/免费模型配置：它仍会提交完整的模型配置请求体，但内容取自服务器当前保存的模型配置（不会提交「模型路由」里尚未保存的草稿更改），并且仅当其模型字段与已保存的模型配置完全一致时才会发送。若当前模型目录为空/没有对话模型但已保存了模型配置，或已保存配置与目录不一致（按目录归一化会重排、增删或追加模型条目），保存按钮会被禁用并在表单内显示原因提示；请先配置上游 Key、刷新模型目录，并在「模型路由」中保存模型配置后再保存冷却策略。目录为空且已保存的模型配置也为空时，仍可保存冷却秒数（模型字段保持为空）。若保存前状态或目录发生变化，前端会在发送前重新校验并拒绝会改动模型配置的请求。
- 「保存模型配置」提交 `normalDefault`、`normalEnabled`、`freeModels`、`cooldownSeconds` 四个字段；保存后立即生效。自动轮询不会覆盖未保存的更改。有未保存草稿时，模型路由标题旁显示“有未保存的更改”徽标，保存/放弃栏以 `position: sticky` 固定在视口底部；离开页面（`beforeunload`）会提示确认，保存或放弃后自动解除。上游配置与冷却表单的未保存草稿同样受离开保护。
- 新免费模型提示：目录刷新发现新的免费对话模型时（每 5 分钟自动刷新或点击「刷新目录」），只在「模型路由」页用页内提示条（「发现 N 个新的免费模型：…（已自动加入免费队列并启用）」）+ 标签小圆点 + 免费队列「新」标记提示；发现事件不弹 toast，也不发送任何站外通知。首次成功扫描只建立已见基线，不把已有免费模型当作新模型；已见过（含已禁用、从目录移除后重新出现）的模型不重复提示；一次发现多个合并为一条，名称最多列 3 个。待确认列表持久化在 `data/free-model-notices.json`（后台刷新与控制台关闭时也会记录）；进入模型路由页或点「查看队列」后清除标签圆点并向网关确认，点「知道了」移除提示条与「新」标记；确认后同一批模型不会再次提示。若发现时存在未保存的模型草稿，提示条会说明保存或放弃后才会显示新模型。
- 「测试连接」使用已保存的生效配置探测上游 `/v1/models`，不会保存表单中的未保存修改，也不会改动模型目录缓存。
- 概览视觉：额度用三只独立环形进度（不是把三个互不相加的时间窗口硬塞进一张饼），中心显示剩余百分比，下方显示已用比例与重置日期（当天只显示时间，非当天显示月-日；完整重置时间在悬停提示里）；剩余 ≤40% 为琥珀色、≤15% 为红色，否则按窗口使用蓝/紫/绿。模型目录构成按唯一模型 ID 分为免费对话、付费对话（对话模型中非免费）、决策模型、嵌入模型和其他，堆叠条宽度按模型数量比例，图例显示数量与四舍五入百分比；当前启用数取自 `normalEnabled` 与 `freeModels[].enabled`。
- 月度额度预测图：以月度周期起点（`resetsAt` 前一个月的同一 UTC 时间）0% 为锚点，历史用量来自 `data/go-usage-history.json` 的每小时采样（后台定时轮询，控制台关闭也继续）并实时并入当前点，采样点之间以直线连接；预测线从当前点直线连接到续费日，预计百分比按「当前已用 × 总周期 / 已过时间」计算，日均按「当前已用 / 已过天数」计算。标题显示已用比例与续费日期，右上角徽标和末端标注显示预计值；Y 轴按预测值延伸到 50% 的倍数（最低 150%，上限 300%，超出显示 `>300%` 而正文仍给出实际预计值）；X 轴标出起点、约 1/3、约 2/3 和续费日（本地日期）。图表使用静态 SVG 骨架，脚本只更新属性与文本，不创建 DOM、不加载外部资源；没有可用月度数据或到期时间时显示占位说明，不影响三个环形进度。
- 视觉与动效：卡片、标签栏、弹窗与轻提示采用半透明毛玻璃（`backdrop-filter: blur` 叠在缓慢漂移的蓝/绿/紫极光与淡网格背景上），不支持模糊时自动回退为不透明底；KPI 卡片带状态色调的柔和光晕与顶部光线。动效包括：视图切换时各区块错峰淡入上移（延迟 0/45/90/130ms，只动 `transform` / `opacity`）；24h 趋势柱在进入概览后的首次渲染逐柱生长（每柱 16ms，后续 5 秒轮询不重播）；PK 数据变化时分段条扫光一次；KPI 卡与 PK 卡悬停抬升 2px 并加深描边光晕；表格行悬停高亮；运行状态“运行中”带呼吸绿点；PK 的 VS 徽章带缓慢旋转光晕。悬停抬升仅在 `(hover: hover) and (pointer: fine)` 生效；`prefers-reduced-motion: reduce` 下停用全部入场、漂移、旋转、扫光、呼吸与悬停位移。滚动性能模式：滚轮、触摸或滚动事件期间（约 160ms 无滚动后结束），卡片、标签栏与底部粘性表单栏临时关闭大面积实时 `backdrop-filter`（卡片/标签栏保留原有半透明底与高光，表单栏改用不透明底）并暂停卡片/标签的悬停过渡，手势停止后立即恢复完整毛玻璃；小浮层、轻提示和对话框始终保留模糊。监听器均为 `passive`，不阻塞原生滚动；静止时画质与原特效版本一致。
- 红蓝 PK 栏（概览）：对比的是 `state.tokenUsage` 中**全部历史累计**的合计 Token（不是上方 KPI 的近 24 个整点小时窗口，卡片内已注明）；蓝方 = 免费密钥调用（`mode=free`），红方 = 付费调用（`mode=normal`；旧版直连 `legacy` 也计入）。两侧显示合计 Token、输入/输出拆分、调用次数与占比；下方分段条按占比展示红蓝对决（一侧为 0 时该段隐藏，另一侧填满），并给出领先方与差值（占总量百分比）。占比用一位小数，非零但不足 0.1% 显示 `<0.1%`、超过 99.9% 显示 `>99.9%`，避免小比例被四舍五入成 0% 或 100%。`Token 用量` 页保留免费/付费两张 KPI 卡与模型明细表，颜色约定与 PK 一致（免费=蓝、付费=红）。
- 缓存命中（Token 用量 / 调用记录）：输入 Token 统一为总输入（含缓存命中与缓存写入）；概览 KPI 不展示缓存数据，保留原有调用数、成功率、输入/输出 Token 与速度；调用记录新增「缓存命中」列（命中 Token、命中率、写入量）与展开详情；Token 用量页展示累计缓存命中、命中率与覆盖调用数（模型行悬停提示说明命中率所基于的覆盖次数）。无缓存信息的旧记录显示「未上报」，不按 0% 计入命中率分母。
- 实时输出速度与活跃调用（概览）：KPI 数值是当前所有已产出 Token 的流式调用实时速度**合计**（有估算成分时带 `≈`）；标题旁始终有带 `▾` 的计数按钮（空闲显示「空闲」，单路显示「1 路输出中 / 1 路等待中」，多路显示「N 路输出中 · M 路等待」或「N 路等待中」），副标题给出总输出 Token、最长耗时或空闲时的最近平均速度。把鼠标悬停在速度 KPI 卡上时，卡片下方浮出活跃调用浮层（不占布局）；若下方空间不足则自动翻转向上。浮层在空闲、载入、不可用、单路与并发时都可用：有调用时逐路列出模型、免费/付费标签、单路实时速度（或等待首 token / 等待响应）、输出 Token 与已进行时间；空闲时显示最近平均速度与空状态说明；`summarizeLiveCalls` 保留全部并发调用，流式按速度降序、等待按耗时降序排列。触屏或键盘可点按 / 回车 / Space 计数按钮锁定展开（`aria-expanded`），Esc、点击外部或焦点移出关闭；鼠标移出卡片后自动收起。后端状态快照返回完整的 `runtime.activeCalls` 数组，前端不再只展示第一条；浮层动画遵守 `prefers-reduced-motion`。
- 24h Token 趋势（概览）：按**中国时间（UTC+8）整点**分桶，展示近 24 个整点小时（当前小时为部分数据）的 Token 用量，柱体按免费（蓝）/ 付费（红）堆叠；柱高与峰值按 Token 总量计算，零 Token 小时显示为灰色短柱。悬停柱体显示该小时 Token（免费/付费、输入/输出）与调用/成功/失败次数；明细表列出中国时间、Token 用量、免费、付费、调用、成功、失败。数据来自 `stats.hourly` 各桶的 `inputTokens`、`outputTokens`、`totalTokens`、`freeTokens`、`paidTokens`；KPI 的 `stats.last24h` 与趋势使用完全相同的 24 个整点桶，两者数值一致。`Token 用量` 页与红蓝 PK 的累计口径不受影响（免费 = `mode=free`，付费 = `normal`/`legacy`）。
- Token 用量累计值保存在 `<数据目录>/token-usage.json`，独立于调用记录；从旧版本首次启动时若没有该文件（或文件损坏），会从当前调用记录重建并写回。Token 只取上游 usage 元数据（缺失按 0），失败调用也计入调用次数；账本同时累计缓存命中/写入、缓存覆盖调用数与覆盖输入总量，旧版账本缺少这些字段时按 0 载入，不会拉低后续命中率。
- 被环境变量覆盖的上游字段在保存时不会提交；直接调用管理 API 提交被覆盖字段会得到 `400 env_override_active`。
- 「清除冷却与不可用」清除内存中的冷却/降级/最近错误/最近成功状态（包括首个输出超时产生的冷却），并清除持久化的地区/训练许可不可用标记，让下一次 `auto` 请求可提前重试；不修改持久化配置，也不刷新上游额度。冷却到期后会自动恢复，无需手动重置；重启代理会清空内存中的冷却/降级状态，但已持久化的不可用标记会保留到手动清除或该模型直接调用成功。
- 如果打开 `/admin` 返回 `403 admin_forbidden`，默认请通过 `http://127.0.0.1:<端口>/admin`、`http://localhost:<端口>/admin` 或 `http://[::1]:<端口>/admin` 访问；启用 `OPENCODE_ADMIN_ALLOW_LAN=1` 后，也可通过 `http://<本机局域网IP>:<端口>/admin` 访问（`Host` 必须是私有 IP 字面量，不能是域名/主机名；公网 IP 仍会被拒绝）。控制台没有登录密码：本机其他可访问回环端口的进程，以及启用局域网管理后同一可信局域网内可访问该端口的设备，都能读取状态接口中的完整虚拟密钥并修改配置。

## 调用记录与统计口径

### 哪些请求会被记录

通过本地鉴权并进入路由处理的网关请求会被记录，包括：

- 付费/免费密钥的模型生成请求（成功、上游非 2xx 中继、免费 `auto` 故障转移成功或全部失败、首个输出超时/合成的 `504 upstream_timeout`、免费直接调用失败、连接失败、客户端中止、流中断）；
- 付费/免费/旧版直连的非生成透传请求（包括免费密钥的 `GET /v1/models`）；
- 本地路由后产生的失败结果：`400 invalid_json`、`400 invalid_request_body`、`413 request_too_large`、`503 normal_model_not_configured`、`400 free_model_not_allowed`、`503 no_free_models`、`503 free_models_unavailable`、`429 free_models_cooling`；
- 旧版直连的生成请求（记录 `mode: "legacy"`，不解析请求体）。

不会记录：

- `401 proxy_auth_failed`（本地鉴权失败）；
- `403 free_mode_unsupported_endpoint`（免费密钥不支持的非生成端点）；
- `503 upstream_key_missing`（未配置上游 Key）；
- `400 malformed_request_target`（请求目标无法解析）；
- `500 config_unavailable` 与 `500 internal_error`；
- 管理端页面与 API（`/admin` 及 `/admin/*`）；
- WebSocket Upgrade（直接 501）。
- 免费密钥的本地 `GET /openai/v1/models` 模型发现（不请求上游，也不写入调用记录）。

注意：上游返回的 `401` 与本地鉴权失败不同——上游 `401` 会被中继并记录为 `upstream_error`；上述“不记录”指网关本地返回的 `401 proxy_auth_failed`。

### 调用记录字段

`calls.jsonl` 每行一条 JSON 对象，API 返回相同字段。只保存白名单内的元数据；请求/响应体、请求头、`Authorization`、虚拟密钥、上游 Key 和查询串不会写入记录（`pathname` 只保留路径，不含 `?` 查询串和 `#` 片段）。

| 字段 | 说明 |
| --- | --- |
| `id` | UUID 字符串 |
| `ts` | ISO-8601 UTC 时间戳 |
| `mode` | `normal`、`free` 或 `legacy` |
| `keySource` | `virtual-normal`、`virtual-free` 或 `legacy-upstream` |
| `protocol` | 识别到的生成协议 `openai-chat`、`openai-responses`、`anthropic-messages`、`gemini`（旧版直连的 JSON 生成也记录识别到的协议）；其他非生成路径为 `passthrough` |
| `pathname` | 请求路径，不含查询串/片段；有长度上限 |
| `requestedModel` | 解析到的客户端请求模型（JSON 取 `body.model`，Gemini 取路径模型段）；旧版直连的 JSON 请求不解析请求体，为 `null`；旧版直连 Gemini 会记录路径中的请求模型 |
| `actualModel` | 实际发往上游的模型；仅付费/免费密钥的生成请求记录（含失败前的最后候选）；旧版直连为 `null` |
| `stream` | 是否识别为流式请求：付费/免费 JSON 生成看 `body.stream === true`；Gemini 看路径是否为 `:streamGenerateContent`。旧版直连不解析请求体，通常为 `false`；旧版直连的 Gemini 流式路径会记为 `true`，旧版直连的 OpenAI/Anthropic 流式请求会记为 `false`（不影响实际流式转发） |
| `status` | 最终 HTTP 状态码；客户端在成功终止 SSE 事件前中止为 `499`；首个输出超时合成的错误为 `504`；流中断为已发送的上游状态（或 `502`） |
| `ok` | 仅当最终状态为 2xx 且响应完整结束（含客户端在成功终止 SSE 事件之后关闭、代理已排空上游尾部的完成情况）时为 `true` |
| `durationMs` | 从收到请求到记录完成的耗时（毫秒，非负） |
| `attempts` | 尝试链，元素为 `{ model, status, outcome }`。旧版直连的 `model` 为 `null`；`outcome` 取值：`success`（2xx 且收到有效输出/空响应结束并开始向客户端提交）、`relayed`（原样中继的失败/非 2xx）、`cooldown`（402/404/429 或未匹配地区/训练许可的 403 触发冷却）、`unavailable`（403 地区/训练许可，持久标记该模型不可用）、`transient`（500/502/503/504 不冷却，或 2xx 后尚未发出有效输出上游即断开）、`timeout`（2xx 后连续静默超过首个输出静默超时窗口仍无有效输出）、`unreachable`（连接失败）、`aborted`（客户端中止） |
| `inputTokens`、`outputTokens`、`totalTokens` | 上游 usage 元数据中的非负整数；缺失为 `null`。识别到缓存信息时，`inputTokens` 归一化为**总输入**（含缓存命中与缓存写入，见「Token 与费用提取」）；若缓存使输入总量高于上游原始输入，`totalTokens` 会提升到至少 `inputTokens + outputTokens`（上游未报告总量时仍为 `null`） |
| `cacheReadTokens` | 缓存命中的输入 Token（非负整数）；上游未返回任何缓存信息时为 `null`；只有写入信息而无命中信息时按 `0` 记录 |
| `cacheWriteTokens` | 写入缓存的输入 Token（非负整数；OpenCode `cache_write_5m + cache_write_1h` 或 Anthropic `cache_creation_input_tokens` / `cache_creation` 合计）；上游未返回写入信息时为 `null`，包括只报告命中字段的 OpenAI / Gemini 响应 |
| `costUsd` | 上游返回的费用元数据（非负数字）；缺失为 `null`；绝不由目录价格计算 |
| `billingSource` | 上游 `opencode.billing_source` 字符串；缺失为 `null` |
| `error` | 有界字符串（最多 300 字符），形如 `code: message`；成功时为 `null`。只含清洗后的错误码/消息，不含请求体、响应体或响应头 |

示例（实际为单行 JSON）：

```json
{"id":"00000000-0000-4000-8000-000000000000","ts":"2026-12-17T12:00:00.000Z","mode":"free","keySource":"virtual-free","protocol":"openai-chat","pathname":"/openai/v1/chat/completions","requestedModel":"auto","actualModel":"free-model-b","stream":false,"status":200,"ok":true,"durationMs":842.5,"attempts":[{"model":"subq-savant-1.4-free","status":429,"outcome":"cooldown"},{"model":"free-model-b","status":200,"outcome":"success"}],"inputTokens":20,"outputTokens":7,"totalTokens":27,"cacheReadTokens":null,"cacheWriteTokens":null,"costUsd":0,"billingSource":"free","error":null}
```

`error` 在调用记录和 `GET /admin/api/calls` 中是字符串（如 `upstream_error: Upstream returned HTTP 429`、`free_models_cooling: ...`、`invalid_json: ...`）；代理/管理端的错误响应体中 `error` 才是 `{ type, code, message }` 对象。

### 保留与持久化

- 默认不设保留上限：全部调用记录保留在内存与 `calls.jsonl`，近 24 个整点小时 KPI、`hourly` 与明细均覆盖完整历史。早期版本默认截断为 2000 条 / 5 MiB；升级后首次启动会读取 `calls.jsonl` 中仍然存在的全部记录（此前已被旧版重写淘汰的记录无法恢复）。
- 启动时读取 `calls.jsonl` 的全部合法行，非法 JSON / 非对象 / 无可用 `ts` 的行会被跳过。
- 每次记录向 `calls.jsonl` 追加一行；默认不重写文件。嵌入方可选传入 `maxRecords` / `maxBytes` 启用有界模式（仅保留最新 N 条；文件超过指定字节数时用内存记录原子重写，同目录临时文件 + 重命名）；控制台不启用这些上限。
- 调用记录是尽力而为的：磁盘写入失败不会影响请求/响应，内存记录仍会更新；此时重启可能丢失未落盘的记录。
- 记录会随调用量线性增长（内存与磁盘）；统计基于内存中的全部记录，如需长期运行可自行轮转或归档 `calls.jsonl`。

### Token 与费用提取

- 只从上游响应元数据提取，不做本地估算，也不按模型目录价格计算费用。
- JSON 响应（`application/json` 或 `*+json`）：最多检查 1 MiB 字节，在响应结束时解析一次；超限、解析失败或非 JSON 内容类型不提取。
- SSE（`text/event-stream`）：增量解析 `data:` 事件（支持 LF、CRLF、CR 与跨块切分），单行/单事件超过 256 KiB 会被丢弃；`[DONE]`、注释行、畸形事件被忽略；按事件合并 usage。
- 识别的 token 形状：OpenAI Chat `usage.prompt_tokens` / `completion_tokens` / `total_tokens`；OpenAI Responses `usage.input_tokens` / `output_tokens` / `total_tokens`；Anthropic `message.usage` 或 `usage` 中的 `input_tokens` / `output_tokens`；Gemini `usageMetadata.promptTokenCount` / `candidatesTokenCount` / `totalTokenCount`。
- 缓存字段：读取 OpenCode `opencode.tokens`（`cache_read` 为命中、`cache_write_5m + cache_write_1h` 为写入，`input` 为不含缓存读写的输入）；同时兼容 OpenAI `prompt_tokens_details.cached_tokens` / `input_tokens_details.cached_tokens`、Anthropic `cache_read_input_tokens` / `cache_creation_input_tokens` / `cache_creation.ephemeral_5m_input_tokens` + `ephemeral_1h_input_tokens`、Gemini `cachedContentTokenCount`、DeepSeek `prompt_cache_hit_tokens`。多种来源同时出现时命中/写入各取最大值，避免重复计数；跨 SSE 事件时命中、写入、输入、输出、总量均取最大值。
- 缓存口径归一化：OpenCode 的 `opencode.tokens.input` 与 Anthropic 的 `input_tokens` 不含缓存，故 `inputTokens = 非缓存输入 + 缓存命中 + 缓存写入`；OpenAI / Gemini 的原生输入通常已包含缓存 Token，`inputTokens` 保持不变（若原生输入意外小于缓存总量，则按 `输入 + 缓存命中 + 缓存写入` 兜底）。缓存字段缺失时为 `null`，不会把旧记录当成 0 缓存或拉低命中率；`cacheReadTokens / inputTokens` 即缓存命中率。开启缓存归一化且上游报告了 `totalTokens` 时，`totalTokens` 至少提升到 `inputTokens + outputTokens`，避免总量小于输入；上游未报告总量时仍保持 `null`。
- 费用取自 `usage.cost`、根级 `cost` 或 usage 容器同级的 `cost`；`billing_source` 取自任意 `opencode.billing_source`。跨事件合并时 token 取已见最大值，费用与 billing source 取最新的非空值。
- 缺失字段在调用记录中保持 `null`；统计汇总时缺失 token/费用按 0 累加；但缓存命中率只统计带缓存信息的调用：旧记录或未返回缓存字段的响应不会进入命中率分母，也不会显示为 0% 命中。多个 usage 对象/事件中出现不同值时的合并规则以“token 取最大、费用/来源取最新”为准，缓存字段同样取最大。
- Anthropic 风格响应若没有返回总 token 数，`totalTokens` 保持 `null`；输入/输出 token 仍分别记录与展示，不会用输入+输出推算总数。若响应带有缓存字段，`inputTokens` 已按总输入归一化（非缓存输入 + 缓存命中 + 缓存写入）。
- 流式响应可能完全不包含 usage（例如 Chat Completions 流式请求未要求返回 usage）；代理不会注入 `stream_options.include_usage`，也不会修改请求体来强制上游返回 usage。此时调用记录的 token/费用字段为 `null`。
- usage 提取是尽力而为且非阻塞的：它复制响应字节进行旁路解析，不会延迟、修改或缓冲发往客户端的字节；提取失败只表现为 usage 缺失，不会导致调用失败。
- 控制台不再展示「估算费用」：免费模型调用占多数时上游返回的 `costUsd` 恒为 0，参考价值有限。`costUsd` 仍保留在调用记录与统计 API 中（值仍来自上游元数据）；控制台改为展示实时/平均输出速度、Go 套餐额度百分比与月度额度预测（历史/预测曲线、日均、预计达到百分比）。
- 实时输出速度（tok/s）：存在活跃流式调用时显示合计速度；空闲时 KPI 数值为 `—`，副标题给出最近一次成功调用的平均速度（含等待），悬停浮层仍可展开并显示空状态。优先使用流式 usage 中已观察到的输出 token；多数 OpenAI-compatible 上游只在最终 chunk 返回 usage，因此调用期间按 SSE 输出增量估算（约 4 个 ASCII 字符或 1 个非 ASCII 字符计 1 token，覆盖 OpenAI Chat 的 `content`/`reasoning_content`/`reasoning`/工具参数、OpenAI Responses `*.delta`、Anthropic `content_block_delta` 与 Gemini `parts[].text`），并标注 `≈`；最终调用记录的 token 仍只取自上游 usage。速度从首个输出增量到达后开始计算（排除首 token 前的等待），页面每 1 秒刷新，最多允许多路活跃调用合计显示。

### 统计口径

`GET /admin/api/state` 的 `stats` 与 `GET /admin/api/calls` 基于同一份内存中的调用记录（默认全量）：

- `retainedCalls`：当前内存中的记录总数（默认等于全部历史，无上限；仅当显式启用有界模式时小于总数）。
- `last24h`：与 `hourly` **相同的 24 个中国时间（UTC+8）整点小时桶**的合计（含当前未满小时；不是严格滚动 24 小时），因此恒等于 `hourly` 各桶 `calls`/`successes`/`errors`/`inputTokens`/`outputTokens`/`totalTokens` 之和；包含 `calls`、`successes`、`errors`、`successRate`（无调用时为 `null`）、`inputTokens`、`outputTokens`、`totalTokens`、`costUsd`（缺失按 0 累加），以及缓存字段 `cacheReadTokens`、`cacheWriteTokens`、`cacheInputTokens`、`cacheCalls`：`cacheCalls` 是窗口内带缓存信息的调用数，`cacheInputTokens` 是这些调用的总输入（含缓存），命中率 = `cacheReadTokens / cacheInputTokens`；无缓存信息的调用不进入分母。缓存字段仅在 `last24h` 与累计账本聚合，`hourly` 桶不含缓存字段。控制台概览 KPI 使用该合计；`last24h` 的缓存字段当前仅通过 API 提供，不在概览页展示。
- `hourly`：24 个按中国时间（UTC+8）整点对齐的小时桶（最旧在前，最后一个是当前中国时间小时，可能未满），每项 `{ start, calls, successes, errors, inputTokens, outputTokens, totalTokens, freeTokens, paidTokens }`；`start` 仍是桶边界的 UTC ISO 时间戳（UTC+8 为整小时偏移，整点边界与 UTC 整点相同），控制台按固定 UTC+8 显示标签；`totalTokens = freeTokens + paidTokens`（免费 = `mode=free`，付费 = `normal`/`legacy`），口径与 `last24h` / `tokenUsage` 一致（上游 usage 缺失按 0）。控制台 Token 趋势图与明细表使用该数据；调用、成功、失败次数仍在悬停提示和明细表中展示。
- `daily`：7 个按中国时间（UTC+8）自然日对齐的日桶（最旧在前，最后一个是当前中国日期；中国 00:00 = 前一日 16:00 UTC），每项 `{ date: "YYYY-MM-DD", calls, successes, errors }`，其中 `date` 为中国日历日期。
- `byModel`：与 `last24h` 相同的 24 个中国时间整点小时桶内，按调用次数排序的 Top 5 实际模型（`actualModel` 为空的记录忽略；次数相同按模型名排序），含 `calls`、`successes`、`errors`、`successRate`、`inputTokens`、`outputTokens`、`totalTokens`、`costUsd`、`durationMs`（该模型调用耗时总和）。控制台「平均 tok/s」= `outputTokens / (durationMs / 1000)`（含等待首 token 的时间），仅作速度参考。
- `recentErrors`：调用记录中最近的 5 条失败调用（`ok !== true`），新到旧。
- 口径一致：KPI `last24h`、趋势图/`hourly` 24 桶合计与 `byModel` 使用同一组 24 个中国时间整点桶（含当前未满小时），因此 KPI 与趋势、模型分布合计一致；`daily` 按中国自然日单独聚合。时间戳晚于当前时间的记录仍会保留，但不计入时间聚合。
- 调用记录按 `mode` 过滤时只接受 `normal`、`free`、`legacy`（精确匹配；`all` 不是特殊值，会匹配不到）；`status` 只接受 `success` 或 `error`；空值表示不过滤。

`GET /admin/api/state` 顶层另有跨重启累计的 `tokenUsage`（独立于调用记录）：`free` 与 `paid` 各含 `{ calls, inputTokens, outputTokens, totalTokens, cacheReadTokens, cacheWriteTokens, cacheInputTokens, cacheCalls }`；`byModel` 为 `[{ model, mode, calls, inputTokens, outputTokens, totalTokens, cacheReadTokens, cacheWriteTokens, cacheInputTokens, cacheCalls }]`，其中 `mode` 为 `free`（仅 `mode=free` 的调用）或 `paid`（`normal` 与 `legacy` 调用），`model` 为实际模型 ID 或 `null`（未指定模型），按 `totalTokens` 降序、再按 `calls` 降序和模型名排序。Token 只取上游 usage 元数据（缺失按 0），失败调用也计调用次数；累计命中率 = 该桶 `cacheReadTokens / cacheInputTokens`，同样只统计带缓存信息的调用。旧版账本文件缺少缓存字段时以 0 载入（`cacheCalls` 为 0，因此不会把历史调用当成 0% 命中）。账本持久化在 `<数据目录>/token-usage.json`，不随调用记录清理或归档丢失；账本缺失或损坏时从当前调用记录重建并写回。

## 限制与注意事项

- **上游超时范围有限，排队与超时分开处理**：免费模式在收到上游 2xx 响应头后等待首个有效输出；SSE 的 role-only/空增量/usage/`: keep-alive` 心跳/注释不计为有效输出，但**任何上游数据都会重置静默计时**。默认连续静默 230 秒才判定超时（auto 首次候选）、auto 换路候选 50 秒、直接指定模型 270 秒（固定值，不通过配置或环境变量调整）；超时会中止该候选（`auto` 换下一个，直接指定返回 `504 upstream_timeout`）。SubQ 排队时会在 200 头之后持续发送 role/心跳数分钟；只要心跳不断，网关会继续等待，不会把排队时间当成超时或把子代理降级到 Iceman。注意客户端自己的空闲超时仍会生效：DSH 的 pi-ai 默认 `streamIdleTimeoutMs` 是 300 秒，且不会因 SSE role/心跳重置；如果排队可能超过客户端空闲上限，需要在客户端/DSH provider 配置中提高 `streamIdleTimeoutMs`。另外，等待上游响应头本身、付费模式与非生成透传、以及可重试错误响应体的读取仍没有超时，卡住时会一直占用连接与并发；只有目录拉取/「测试连接」有 15 秒超时。如果上游可能长期无响应，请在上游侧或客户端侧自行设置超时。
- **流式不缓存完整响应、提交响应头后不重试**：SSE/HTTP 响应字节按到达顺序转发；免费模式会暂存上游 2xx 响应头，并缓冲尚未产生有效输出的初始 SSE 片段，直到收到有效输出（或首个输出超时；正常结束则直接完成）再提交给客户端，因此首个有效输出前可以换路。一旦向客户端提交响应头/字节，后续失败不会重试：上游流中断会销毁客户端连接（记录 `stream_failed`）；客户端断开时，若尚未转发成功终止 SSE 事件则中止上游并记录 `499 client_aborted`，若已转发成功终止 SSE 事件则最多再读上游尾部 1 秒并记录完成（避免把正常收尾误记为 499）。
- **无 TLS、无管理密码**：网关与控制台均为明文 HTTP；管理端没有登录、没有多用户/权限模型、没有限流。默认只监听 `127.0.0.1` 且管理端只允许回环访问；把 `OPENCODE_PROXY_HOST` 设为 `0.0.0.0` 后，局域网客户端可用有效密钥代理请求（明文）。若再设置 `OPENCODE_ADMIN_ALLOW_LAN=1`，私有局域网内使用本机 IP 的请求也可打开管理端（无密码，可读取完整虚拟密钥并修改配置）；仅限可信局域网并配合防火墙限制来源，不要暴露到公网，请自行评估网络风险。
- **本地文件未加密**：虚拟密钥与保存的上游 Key 以明文存在于 `data/config.json`；调用记录、目录缓存、新免费模型提示状态、默认会话文件同样未加密且未做完整性保护。请限制数据目录访问权限，不要提交到版本库或分享给不受信任的用户。
- **无匿名访问**：没有隐式的上游 Key 注入；缺少/错误凭证返回 401。旧版直连是唯一兼容通道，且只匹配当前生效的上游 Key。
- **请求体限制只适用于付费/免费生成**：付费/免费密钥的模型生成请求会把请求体缓存在内存中（上限 64 MiB，超限 `413`），请求体会被解析为 JSON 对象；旧版直连不缓冲、不解析，也不受 64 MiB 限制（由上游或客户端自身约束）。64 MiB 的请求体缓冲会占用进程内存，请勿发送超大生成请求。
- **免费失败重试会消费错误体**：可重试失败的错误体会被读取以完成分类；最后一次中继时最多保留 1 MiB，超出截断并移除 `Content-Encoding`。首个输出超时只在收到 2xx 响应头后开始，不覆盖错误响应体的读取；若可重试响应体一直不结束且没有超时，故障转移会被卡住（见第一条）。
- **免费冷却只在内存中，地区/训练许可不可用标记会持久化**：重启进程或「清除冷却与不可用」会清空内存中的冷却/降级/最近错误状态；冷却到期也会自动恢复，无需手动重置；`cooldownSeconds` 持久化。地区/训练许可不可用标记保存在 `model-availability.json`，重启后仍生效，只有手动清除或该模型直接调用成功才会移除；因此重启不会让已确认被 403 拒绝的模型重新进入 `auto` 候选。`lastError` 在成功后会保留为历史，直到清除冷却/不可用标记或重启清空。修改 `cooldownSeconds` 不会重算已在冷却中的模型。
- **免费队列是手动顺序**：不按模型能力或智能排名；`auto` 按此顺序尝试；直接指定已启用的免费模型时只调用该模型，不使用此顺序做故障转移。目录刷新会移除不再免费的模型并追加新免费模型；若控制台草稿期间目录发生变化，保存时以当前目录为准：若后台轮询已同步到新目录，保存会按新目录归一化草稿（移除已不在目录中的模型、追加新免费模型）并直接成功；若保存请求先到达服务器而前端尚未同步，则会返回校验错误并提示刷新后重试。
- **`GET /v1/models` 对免费密钥不做过滤**：它只是原样透传上游模型列表；免费密钥仍只能调用免费队列中的模型。需要只含免费模型的 OpenAI 发现列表时使用 `GET /openai/v1/models`：免费密钥本地生成（当前启用的免费队列模型 + 有启用模型时的合成 `auto` 入口，不请求上游、不写调用记录），付费/旧版直连则透传上游列表。
- **usage/费用是尽力而为**：只从上游元数据提取；JSON 最多检查 1 MiB、SSE 单行/单事件上限 256 KiB，超限或解析失败只会导致 usage 缺失。流式响应可能没有 usage（代理不注入 `stream_options.include_usage`）；Anthropic 风格响应缺少总量时 `totalTokens` 为 `null`。控制台不再展示估算费用，但调用记录/API 仍保留来自上游 `cost` 的 `costUsd`（不是本地按目录价格计算；缺失时按 0 参与汇总）。实时 tok/s 在调用期间可能使用输出增量估算（界面以 `≈` 标注），仅用于观察速度，不影响调用记录中的 token 与费用。
- **统计范围**：默认保留全部调用记录，KPI / 趋势 / 明细都是全量历史（升级前已被旧版 2000 条 / 5 MiB 上限淘汰的记录无法恢复）；记录随使用量增长。KPI、趋势与模型分布 Top 5 统一使用近 24 个中国时间（UTC+8）整点小时桶（含当前未满小时，故实际覆盖 23 小时 + 当前分钟，而非严格滚动 24 小时），三者合计一致；`daily` 按中国自然日聚合；晚于当前时间的记录不计入时间聚合。`calls.jsonl` 写入失败不影响请求，但可能导致重启后记录缺失。Token 用量页的累计值保存在独立的 `token-usage.json`，不受调用记录归档影响。
- **调用记录的 `stream` 字段在旧版直连上有局限**：旧版直连不解析请求体，因此旧版直连的 OpenAI/Anthropic 流式请求会被记为 `stream: false`（实际仍流式转发）；旧版直连 Gemini 流式路径可正确识别。付费/免费生成则按 `body.stream`/Gemini 路径准确识别。
- **不支持的协议/特性**：不转发 WebSocket（501）；不做 TLS 终止；不做多上游 Key 池、Provider 路由或自动模型排名；不存储提示词/响应内容，不支持回放；不实现账号体系。
- **启动与目录**：首次刷新若上游不可达或未配置 Key，目录可能为空并显示 `catalogError`；在配置好上游 Key 并成功刷新前，付费/免费模型配置可能无法在控制台保存（校验依赖目录）。已在 `config.json` 中的付费配置在目录不可用时仍按请求时策略使用，但控制台保存需要可用目录。此时「保存冷却策略」也会被禁用并显示原因提示：空目录下完整的模型配置请求体会把已保存的 `normalEnabled`/`normalDefault`/`freeModels` 清空，控制台不会发送这种保存；只有目录为空且已保存的模型配置也为空时，才允许保存冷却秒数（模型字段保持为空）。请先配置上游 Key 并刷新模型目录（或先保存模型配置）再修改冷却秒数。
- **模型目录与免费发现依赖上游 `/v1/models` 的返回格式**（`data` 数组或裸数组，`cost.text.input.price`/`output.price`、`type` 等字段）。上游格式变化可能需要调整发现规则；当前免费判定只认 `type === "chat"` 且输入、输出文本价格都为 0。
- **虚拟密钥的完整值存在于管理状态接口**：能访问管理端的本机进程/用户可读取它们；启用局域网管理后，同一可信局域网内可访问该端口的设备也可读取。控制台默认掩码只是界面保护，不是访问控制。

## 迁移与安全说明

### 从旧版透明代理迁移

旧版本是纯透明代理：自动补 `x-opencode-session`；客户端未带 `Authorization` 时用 `OPENCODE_API_KEY` 注入；客户端自带 `Authorization` 则原样转发。当前版本的行为变化与兼容性如下：

| 项目 | 旧版 | 当前版本 |
| --- | --- | --- |
| 无凭证请求 | 若设置 `OPENCODE_API_KEY` 则自动补上游 Key | `401 proxy_auth_failed`；不再匿名注入 |
| 客户端自带任意 Key | 原样转发给上游 | 先本地鉴权：虚拟密钥或当前生效上游 Key；否则 `401`；认证后统一替换为生效上游 Key |
| 客户端自带生效上游 Key | 透明转发 | 旧版直连（`legacy`，仅后端兼容；控制台不展示）：仍透明转发、不改模型/路径，但不应用付费/免费策略、不做免费故障转移、不返回诊断头，也不解析请求体 |
| 旧版 `OPENCODE_PROXY_*`、`OPENCODE_UPSTREAM`、`OPENCODE_API_KEY`、`OPENCODE_SESSION_ID`、`OPENCODE_SESSION_FILE` | 有效 | 全部继续有效（`OPENCODE_API_KEY` 不再用于匿名注入，改为上游凭证 + 直连匹配 Key） |
| 现有 `data/session-id` | 默认会话 | 继续有效；默认位置改为 `<数据目录>/session-id`（默认仍是 `data/session-id`） |
| 代理路径 | `/openai/v1/...`、`/anthropic/...`、`/google/...`、`/v1/...` | 路径保持不变，无需改动客户端 Base URL 的路径部分 |
| 新功能 | — | `/admin` 控制台、双虚拟密钥、付费/免费模型策略、免费队列/冷却、调用统计、`data/` 持久化 |

迁移步骤：

1. **继续使用环境变量**：已有 `OPENCODE_PROXY_HOST`、`OPENCODE_PROXY_PORT`、`OPENCODE_UPSTREAM`、`OPENCODE_API_KEY`、`OPENCODE_SESSION_ID`、`OPENCODE_SESSION_FILE` 的设置无需改动。若客户端此前直接发送当前生效的上游 Key（包括 `OPENCODE_API_KEY` 的值），升级后无需修改即可继续走后端保留的旧版直连兼容。
2. **配置上游 Key（如尚未配置）**：控制台「密钥与设置」填写并保存，或启动前设置 `OPENCODE_API_KEY`。未配置时虚拟密钥请求返回 `503 upstream_key_missing`。
3. **迁移到虚拟密钥（推荐）**：打开控制台复制付费/免费虚拟密钥，把客户端 API Key 换成 `opg_normal_...` 或 `opg_free_...`，Base URL 按[Base URL 对照](api.md#base-url-对照)设置。之后即可获得模型策略、免费故障转移、冷却、诊断响应头和统一调用记录。
4. **处理旧匿名客户端**：此前依赖“无 Authorization 自动注入”的客户端现在会收到 `401`；必须为其增加虚拟密钥或生效的上游 Key。
5. **检查会话头**：此前依赖代理默认会话的客户端仍可使用持久化默认会话；但多对话共用同一默认会话时路由与提示词缓存无法按会话区分，建议客户端发送 `x-session-id`/`x-opencode-session` 或使用 `OPENCODE_SESSION_ID`。
6. **确认模型策略**：付费密钥初始只启用 `deepseek-v4.1-flash`；若旧客户端请求其他模型，付费密钥会回退到默认模型（不报错）；若目录刷新后默认模型被清空，则会返回 `503 normal_model_not_configured`，需要在控制台重新选择模型。免费密钥：`auto` 按免费队列顺序自动路由与故障转移，指定已启用的免费模型时直接调用该模型，其他模型返回 `400 free_model_not_allowed`；请确认免费队列顺序、启用状态及客户端模型配置（不支持自动获取模型列表的 Agent 应用可填 `auto` 或已启用的免费模型 ID）。
7. **更新数据目录与权限**：首次启动会在 `data/` 生成 `config.json` 等文件；若使用 `OPENCODE_DATA_DIR`，迁移/备份该目录时注意其中包含明文 Key；不要将旧数据目录或新数据目录暴露给不受信任的用户。

### 安全清单

- [ ] 不需要局域网访问时保持 `OPENCODE_PROXY_HOST=127.0.0.1`、不设置 `OPENCODE_ADMIN_ALLOW_LAN`；需要时仅允许可信网段访问，并接受网关/管理端均为明文 HTTP、管理端无密码的风险。
- [ ] 不要通过公网隧道/反向代理暴露 `/admin`；管理端没有密码，也没有 TLS；启用局域网管理后，同一可信局域网内可访问该端口的设备可读取完整虚拟密钥并修改配置。
- [ ] 保护数据目录：`config.json` 含明文虚拟密钥与可能的上游 Key；`calls.jsonl` 含调用元数据，`token-usage.json` 含累计用量统计，`free-model-notices.json` 只含免费模型 ID 与待确认列表。
- [ ] 优先用请求头传递密钥；避免把 `?key=` 写进日志、脚本或浏览器历史（代理会移除该参数，但客户端侧仍可能泄露）。
- [ ] 怀疑泄露时，在控制台重新生成对应虚拟密钥；如怀疑上游 Key 泄露，请到上游侧轮换并同步更新 `OPENCODE_API_KEY`/保存值。
- [ ] 使用 `OPENCODE_API_KEY` 环境变量时注意本机其他进程可能读取进程环境；把上游 Key 保存到 `config.json` 则意味着磁盘上明文存储，按本机威胁模型取舍。
- [ ] 不要把 `data/`、虚拟密钥或上游 Key 提交到版本库或粘贴到公开位置。
- [ ] 上游 Key 只在管理状态中以掩码返回；如发现任何响应/日志出现完整 Key，请按安全问题处理并停止暴露。
