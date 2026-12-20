# OpenCode Router — OpenCode Go 本地网关与控制台

> 仓库：<https://github.com/F1yingCat/Opencode-Router>

一个零第三方依赖的本地 Node.js 网关：在原有透明转发的基础上，为 OpenCode Go 请求自动补上 `x-opencode-session`，并提供两把虚拟访问密钥、付费/免费模型策略、免费模型故障转移、调用统计与中文控制台。

- 单进程运行，Node.js 22.8+，无第三方依赖、无前端构建步骤。
- 默认监听 `http://127.0.0.1:8787`，默认上游 `https://opencode.ai/inference/go`。
- 控制台位于 `http://127.0.0.1:8787/admin`，单文件 `public/admin.html`（内联 CSS/JS/SVG，无外部资源）。
- **不再接受匿名请求**：缺少凭证或凭证不匹配会返回 `401 proxy_auth_failed`。控制台只展示**免费**与**付费**两种模式；旧客户端仍可携带当前生效的上游 API Key 走后端保留的旧版直连兼容，但控制台不再提供旧版直连入口或筛选项，更推荐改用控制台签发的虚拟密钥；详见[迁移与安全说明](#迁移与安全说明)。

## 功能简介与架构

```text
客户端（虚拟密钥 / 上游 Key）
        │  HTTP（不支持 WebSocket）
        ▼
  proxy.mjs 本地网关（默认 127.0.0.1:8787）
├─ /admin 及 /admin/*  → 控制台 HTML + 管理 API（默认仅回环访问；OPENCODE_ADMIN_ALLOW_LAN=1 可开放私有局域网；不记录调用）
   ├─ 其他路径 → 本地鉴权 → 付费/免费模型策略（后端保留旧版直连兼容）→ OpenCode Go 上游
   └─ data/    → config.json、models.json、model-availability.json、calls.jsonl、token-usage.json、session-id
```

核心能力：

| 能力 | 说明 |
| --- | --- |
| 双虚拟密钥 | `opg_normal_<32位十六进制>` 与 `opg_free_<32位十六进制>`，首次启动自动生成；虚拟密钥只用于本地鉴权，转发前会被剥离，上游只收到生效的上游 Key |
| 付费密钥 | 生成请求只使用已启用模型，未启用时回退到默认模型；非生成请求透明透传；默认模型为空或不可用时返回 `503 normal_model_not_configured` |
| 免费密钥 | 从目录自动发现零成本对话模型，按控制台手动顺序依次尝试；402/403/404/429 冷却并换下一个（403 若明确为地区限制或训练许可问题则持久标记该模型不可用，`auto` 跳过），5xx 换下一个但不长冷却；候选返回 2xx 后首个输出超时内没有有效输出会中止当前尝试并进入冷却（`auto` 换下一个，直接指定模型返回 `504 upstream_timeout`）；全部冷却返回 429，全部不可用返回 503，全部首个输出超时返回 504，没有可用模型返回 503 |
| 旧版直连（仅后端兼容） | 客户端直接携带当前生效的上游 Key 时，所有路径原样转发、不应用付费/免费模型策略；仅作为旧客户端迁移通道保留，控制台不提供入口、筛选项与“旧版直连”文案，调用记录按付费展示 |
| 会话头 | 每个转发到上游的请求都带非空 `x-opencode-session`；客户端自带合法值会保留，否则按来源回退或使用持久化默认会话 |
| 流式转发 | 响应字节按到达顺序流式转发；免费模式在收到首个有效输出前暂不向客户端提交 2xx 响应头（SSE 的 role-only/空增量/心跳/注释会先缓冲），以便首个输出超时后换路；一旦开始向客户端发送响应头/已缓冲片段，后续不再重试 |
| 调用统计 | 只记录调用元数据（不含请求/响应体、密钥、Authorization、查询串）；Token 与费用只取自上游返回的元数据，不按目录价格估算 |
| 中文控制台 | 概览、Token 用量、调用记录、模型路由、密钥与设置五个页面，深色控制台风格，移动端可用 |
| 本地持久化 | 配置、模型目录缓存（含 `go` 权限标记）、学习到的地区/训练许可不可用标记、调用记录、累计 Token 用量、默认会话 ID 均在数据目录中；调用记录默认全量保存在内存 + JSONL（无保留上限） |

一次网关请求的大致流程：

1. `/admin` 或 `/admin/*` 先按管理端访问控制处理，不经过网关鉴权，也不写入调用记录。
2. 其他请求先做本地鉴权：虚拟密钥 → `normal` / `free`；当前生效的上游 Key → `legacy`；否则 `401 proxy_auth_failed`。
3. 识别是否为受支持的生成端点（见[请求端点与错误响应](#请求端点与错误响应)）。付费/免费密钥的模型生成请求会缓冲并解析 JSON 请求体（上限 64 MiB），再规划模型；付费密钥按付费模型策略选择目标；免费密钥在 `model` 为 `auto` 时按免费队列顺序尝试并故障转移，为已启用的免费模型时只直接调用该模型，其他模型返回 `400 free_model_not_allowed`。
4. 除 Gemini 模型段替换外不改写路径；JSON 请求体只改写 `model`。付费密钥的非生成请求与旧版直连请求透明转发；免费密钥只允许生成端点、只读 `GET /v1/models` 和只读 `GET /openai/v1/models`（后者本地返回当前启用的免费队列模型与 `auto` 自动路由入口，供客户端「获取可用模型」）。
5. 响应状态、响应头（逐跳头除外）和响应体原样流式转发；同时旁路解析 usage 元数据，并在调用完成/失败后写入一条调用记录。

## 快速开始

环境要求：Node.js 22.8 或更高版本；不需要安装任何第三方依赖，也不需要构建。

```powershell
git clone https://github.com/F1yingCat/Opencode-Router.git
cd Opencode-Router
node proxy.mjs
```

Windows 也可以直接双击 `start-proxy.cmd`（等价于 `node proxy.mjs`），或运行 `npm start`。

默认值：

| 项目 | 默认值 |
| --- | --- |
| 监听地址 | `http://127.0.0.1:8787` |
| 控制台 | `http://127.0.0.1:8787/admin` |
| 上游根地址 | `https://opencode.ai/inference/go`（运行时规范化为以 `/` 结尾） |
| 数据目录 | `<工具目录>/data`，可用 `OPENCODE_DATA_DIR` 覆盖 |
| 上游 API Key | 未配置（可在控制台填写，或启动前设置 `OPENCODE_API_KEY`） |
| 默认付费模型 | `deepseek-v4.1-flash`（初始启用列表也只包含它） |
| 免费模型冷却 | 600 秒（可在控制台修改为 1–86400 之间的整数） |
| 免费首个输出超时 | auto 首次候选 230 秒、auto 换路候选 50 秒、直接指定免费模型 270 秒（固定值，仅免费模式：收到上游 2xx 响应头后等待首个有效输出；心跳/任何上游数据会重置静默计时，只有连续无数据超过窗口才判定超时；不通过配置或环境变量调整） |

首次运行时，数据目录中会出现以下文件：

- `config.json`：包含首次生成的付费/免费虚拟密钥与默认模型配置；后续启动复用同一对密钥。
- `session-id`：默认会话 ID（形如 `ses_<32位十六进制>`；若设置了合法的 `OPENCODE_SESSION_ID` 则不创建/不依赖该文件）。
- `models.json`：首次成功拉取模型目录后写入。
- `model-availability.json`：首次在免费调用中识别到 403 地区限制或训练许可问题并标记模型不可用时创建；保存模型 ID、原因、HTTP 403 与检测时间；重启后仍生效，手动清除或该模型直接调用成功后才移除对应条目。
- `calls.jsonl`：首次记录到调用后创建。
- `token-usage.json`：首次记录调用（或从旧版本启动且已有调用记录）后创建，保存跨重启累计的免费/付费 Token 用量与按模型明细。

启动日志只输出监听地址、上游地址、控制台地址和上游 Key 是否已配置，不打印任何密钥。首次启动（上游 Key 尚未配置）大致如下：

```text
OpenCode Go gateway listening on http://127.0.0.1:8787
Upstream: https://opencode.ai/inference/go/
Dashboard: http://127.0.0.1:8787/admin
Upstream API key: not configured
```

首次配置建议：

1. 打开 `http://127.0.0.1:8787/admin`，进入「密钥与设置」。
2. 填写「上游 API Key」并保存（或启动前设置 `OPENCODE_API_KEY`；由环境变量覆盖的字段在控制台只读）。可点「测试连接」探测当前已保存配置的 `/v1/models`。
3. 需要时在「模型路由」调整付费模型启用列表/默认模型，以及免费模型队列顺序与启用状态；目录可用「刷新目录」手动刷新。免费模型在目录刷新后会自动追加到队列末尾并默认启用。
4. 在「密钥与设置」复制付费/免费虚拟密钥，把客户端的 Base URL 与 API Key 改为下方[密钥与客户端接入](#密钥与客户端接入)中的值。

在未配置生效上游 Key 时，携带虚拟密钥的网关请求会返回 `503 upstream_key_missing`；旧版直连也无法匹配。配置后立即生效，无需重启。按 `Ctrl+C` 停止进程即可，已写入的数据保留。

如果修改了端口或数据目录，例如：

```powershell
$env:OPENCODE_PROXY_PORT = '8788'
$env:OPENCODE_DATA_DIR = 'C:\opencode-go-data'
node proxy.mjs
```

则控制台地址相应变为 `http://127.0.0.1:8788/admin`。`OPENCODE_DATA_DIR` 的相对路径按 `proxy.mjs` 所在目录解析，而不是当前工作目录。

## 控制台

打开 `http://127.0.0.1:8787/admin`。默认控制台只接受回环连接与回环 `Host`，不要从其他机器访问管理端；若确需从局域网其他设备管理，在启动环境设置 `OPENCODE_ADMIN_ALLOW_LAN=1` 后，可用 `http://<本机局域网IP>:8787/admin` 访问（仅接受私有 IP `Host`，管理端无登录密码，详见[管理 API 与安全边界](#管理-api-与安全边界)）。

> 局域网访问建议：在路由器上为运行网关的设备配置 **DHCP 地址保留**（或在系统里设置静态 IP），让局域网 IP 固定。管理端只接受私有 IP 字面量 `Host`（拒绝域名/主机名），所以固定 IP 后其他设备的 Base URL 与管理端地址都不必随重启调整，也不需要域名或改 hosts。

页面使用 hash 路由，支持刷新、深链和浏览器后退：`#overview`、`#usage`、`#calls`、`#models`、`#keys`（`#settings` 同样打开设置页）；未知或空 hash 回到概览。页面在可见时轮询状态：空闲时每 5 秒，有活跃请求时每 1 秒（检查调用期间的速度），也可用右上角「刷新」立即拉取状态（不会重置冷却或刷新上游额度）；自动轮询不会改动刷新按钮的禁用/忙碌状态或动画，只有点击「刷新」时按钮才显示刷新中。Go 套餐额度约每 60 秒刷新一次。写操作保存后立即生效。

| 页面 | 内容 |
| --- | --- |
| 概览 | 顶部无标题区，直接展示**近 24 个整点小时（中国时间 UTC+8，含当前未满小时）** KPI（调用数、成功率、Token 输入/输出、**实时输出速度**；悬停或点按计数标签可展开活跃调用浮层，空闲/单路/并发均可，逐路显示模型、免费/付费、实时速度或等待状态、输出 Token、已进行时间）、全宽的**红蓝 PK 栏**（累计免费 vs 付费 Token 双方面板、占比、领先差值与红蓝分段条）、同一 24 个整点小时窗口的 **24h Token 趋势**（柱体按免费/付费堆叠；悬停提示与可展开明细表保留调用、成功、失败和输入/输出 Token）、最近 5 条失败调用；右侧栏依次为 **Go 套餐额度**（5h 滚动 / 本周 / 本月三只环形进度饼图，显示剩余百分比与重置日期，≤40% 转琥珀、≤15% 转红）、模型分布 Top 5（同一窗口，含平均 tok/s）、**模型目录**（免费对话 / 付费对话 / 决策模型 / 嵌入模型的堆叠构成条与 2×2 图例，含数量、占比与当前启用数；有目录权限标记时另起「目录标记：」列出需训练许可/部分地区受限数量，不与启用数混排）、运行状态（运行时长、活跃请求、上游地址、掩码后的上游 Key、冷却策略、虚拟密钥摘要） |
| Token 用量 | 累计统计免费与付费调用的 Token（合计 / 输入 / 输出 / 调用次数），下方表格按「模型 + 计费类型」列出调用次数与输入/输出/合计 Token，按合计 Token 降序；免费指免费密钥调用（`mode=free`），付费指付费密钥调用（`mode=normal`；后端保留的旧版直连 `legacy` 也计入付费）；实际模型为空的调用归入「未指定模型」 |
| 调用记录 | 按模式（付费 / 免费；`mode=normal` 在界面显示为“付费”）和结果（成功/失败）筛选，按模型或路径搜索，每页 20/50/100 条，分页与刷新；展开行可查看尝试链、错误详情与平均输出速度；旧版直连 `legacy` 记录不再有单独筛选项，界面按付费展示；只展示元数据，不含请求/响应体 |
| 模型路由 | 模型目录摘要与「刷新目录」；目录权限汇总（来自上游 `go` 元数据的需训练许可/部分地区受限/ZDR 数量与说明，见 `#catalog-permission-note`）；付费模型策略（默认模型下拉、可搜索的启用模型勾选列表，模型名旁显示「需训练许可」「部分地区受限」「ZDR」标签，悬停查看含义；「部分地区受限」只是上游模型级标记，不代表当前地区不可用）；免费模型队列（拖动或上移/下移按钮调整顺序、启用开关、冷却/降级/不可用状态与原因、剩余时间、「清除冷却与不可用」）；「保存模型配置」「放弃更改」、未保存指示与行内校验；有未保存更改时页面标题旁显示“有未保存的更改”徽标，保存/放弃栏固定吸附在视口底部，刷新或关闭页面会触发浏览器离开确认 |

控制台行为要点：

- 虚拟密钥默认以掩码显示，「显示」才展示完整值；「复制」始终复制完整密钥；完整值不写入浏览器存储或 URL。
- 重新生成密钥前会弹出确认对话框（不使用浏览器原生 `confirm`）；确认后旧密钥立即失效，另一把密钥不受影响。
- 「保存冷却策略」只更新冷却秒数，不会清空或改动已保存的付费/免费模型配置：它仍会提交完整的模型配置请求体，但内容取自服务器当前保存的模型配置（不会提交「模型路由」里尚未保存的草稿更改），并且仅当其模型字段与已保存的模型配置完全一致时才会发送。若当前模型目录为空/没有对话模型但已保存了模型配置，或已保存配置与目录不一致（按目录归一化会重排、增删或追加模型条目），保存按钮会被禁用并在表单内显示原因提示；请先配置上游 Key、刷新模型目录，并在「模型路由」中保存模型配置后再保存冷却策略。目录为空且已保存的模型配置也为空时，仍可保存冷却秒数（模型字段保持为空）。若保存前状态或目录发生变化，前端会在发送前重新校验并拒绝会改动模型配置的请求。
- 「保存模型配置」提交 `normalDefault`、`normalEnabled`、`freeModels`、`cooldownSeconds` 四个字段；保存后立即生效。自动轮询不会覆盖未保存的更改。有未保存草稿时，模型路由标题旁显示“有未保存的更改”徽标，保存/放弃栏以 `position: sticky` 固定在视口底部；离开页面（`beforeunload`）会提示确认，保存或放弃后自动解除。上游配置与冷却表单的未保存草稿同样受离开保护。
- 「测试连接」使用已保存的生效配置探测上游 `/v1/models`，不会保存表单中的未保存修改，也不会改动模型目录缓存。
- 概览视觉：额度用三只独立环形进度（不是把三个互不相加的时间窗口硬塞进一张饼），中心显示剩余百分比，下方显示已用比例与重置日期（当天只显示时间，非当天显示月-日；完整重置时间在悬停提示里）；剩余 ≤40% 为琥珀色、≤15% 为红色，否则按窗口使用蓝/紫/绿。模型目录构成按唯一模型 ID 分为免费对话、付费对话（对话模型中非免费）、决策模型、嵌入模型和其他，堆叠条宽度按模型数量比例，图例显示数量与四舍五入百分比；当前启用数取自 `normalEnabled` 与 `freeModels[].enabled`。
- 视觉与动效：卡片、标签栏、弹窗与轻提示采用半透明毛玻璃（`backdrop-filter: blur` 叠在缓慢漂移的蓝/绿/紫极光与淡网格背景上），不支持模糊时自动回退为不透明底；KPI 卡片带状态色调的柔和光晕与顶部光线。动效包括：视图切换时各区块错峰淡入上移（延迟 0/45/90/130ms，只动 `transform` / `opacity`）；24h 趋势柱在进入概览后的首次渲染逐柱生长（每柱 16ms，后续 5 秒轮询不重播）；PK 数据变化时分段条扫光一次；KPI 卡与 PK 卡悬停抬升 2px 并加深描边光晕；表格行悬停高亮；运行状态“运行中”带呼吸绿点；PK 的 VS 徽章带缓慢旋转光晕。悬停抬升仅在 `(hover: hover) and (pointer: fine)` 生效；`prefers-reduced-motion: reduce` 下停用全部入场、漂移、旋转、扫光、呼吸与悬停位移。
- 红蓝 PK 栏（概览）：对比的是 `state.tokenUsage` 中**全部历史累计**的合计 Token（不是上方 KPI 的近 24 个整点小时窗口，卡片内已注明）；蓝方 = 免费密钥调用（`mode=free`），红方 = 付费调用（`mode=normal`；旧版直连 `legacy` 也计入）。两侧显示合计 Token、输入/输出拆分、调用次数与占比；下方分段条按占比展示红蓝对决（一侧为 0 时该段隐藏，另一侧填满），并给出领先方与差值（占总量百分比）。占比用一位小数，非零但不足 0.1% 显示 `<0.1%`、超过 99.9% 显示 `>99.9%`，避免小比例被四舍五入成 0% 或 100%。`Token 用量` 页保留免费/付费两张 KPI 卡与模型明细表，颜色约定与 PK 一致（免费=蓝、付费=红）。
- 实时输出速度与活跃调用（概览）：KPI 数值是当前所有已产出 Token 的流式调用实时速度**合计**（有估算成分时带 `≈`）；标题旁始终有带 `▾` 的计数按钮（空闲显示「空闲」，单路显示「1 路输出中 / 1 路等待中」，多路显示「N 路输出中 · M 路等待」或「N 路等待中」），副标题给出总输出 Token、最长耗时或空闲时的最近平均速度。把鼠标悬停在速度 KPI 卡上时，卡片下方浮出活跃调用浮层（不占布局）；若下方空间不足则自动翻转向上。浮层在空闲、载入、不可用、单路与并发时都可用：有调用时逐路列出模型、免费/付费标签、单路实时速度（或等待首 token / 等待响应）、输出 Token 与已进行时间；空闲时显示最近平均速度与空状态说明；`summarizeLiveCalls` 保留全部并发调用，流式按速度降序、等待按耗时降序排列。触屏或键盘可点按 / 回车 / Space 计数按钮锁定展开（`aria-expanded`），Esc、点击外部或焦点移出关闭；鼠标移出卡片后自动收起。后端状态快照返回完整的 `runtime.activeCalls` 数组，前端不再只展示第一条；浮层动画遵守 `prefers-reduced-motion`。
- 24h Token 趋势（概览）：按**中国时间（UTC+8）整点**分桶，展示近 24 个整点小时（当前小时为部分数据）的 Token 用量，柱体按免费（蓝）/ 付费（红）堆叠；柱高与峰值按 Token 总量计算，零 Token 小时显示为灰色短柱。悬停柱体显示该小时 Token（免费/付费、输入/输出）与调用/成功/失败次数；明细表列出中国时间、Token 用量、免费、付费、调用、成功、失败。数据来自 `stats.hourly` 各桶的 `inputTokens`、`outputTokens`、`totalTokens`、`freeTokens`、`paidTokens`；KPI 的 `stats.last24h` 与趋势使用完全相同的 24 个整点桶，两者数值一致。`Token 用量` 页与红蓝 PK 的累计口径不受影响（免费 = `mode=free`，付费 = `normal`/`legacy`）。
- Token 用量累计值保存在 `<数据目录>/token-usage.json`，独立于调用记录；从旧版本首次启动时若没有该文件（或文件损坏），会从当前调用记录重建并写回。Token 只取上游 usage 元数据（缺失按 0），失败调用也计入调用次数。
- 被环境变量覆盖的上游字段在保存时不会提交；直接调用管理 API 提交被覆盖字段会得到 `400 env_override_active`。
- 「清除冷却与不可用」清除内存中的冷却/降级/最近错误/最近成功状态（包括首个输出超时产生的冷却），并清除持久化的地区/训练许可不可用标记，让下一次 `auto` 请求可提前重试；不修改持久化配置，也不刷新上游额度。冷却到期后会自动恢复，无需手动重置；重启代理会清空内存中的冷却/降级状态，但已持久化的不可用标记会保留到手动清除或该模型直接调用成功。
- 如果打开 `/admin` 返回 `403 admin_forbidden`，默认请通过 `http://127.0.0.1:<端口>/admin`、`http://localhost:<端口>/admin` 或 `http://[::1]:<端口>/admin` 访问；启用 `OPENCODE_ADMIN_ALLOW_LAN=1` 后，也可通过 `http://<本机局域网IP>:<端口>/admin` 访问（`Host` 必须是私有 IP 字面量，不能是域名/主机名；公网 IP 仍会被拒绝）。控制台没有登录密码：本机其他可访问回环端口的进程，以及启用局域网管理后同一可信局域网内可访问该端口的设备，都能读取状态接口中的完整虚拟密钥并修改配置。

## 密钥与客户端接入

### 客户端身份

控制台只展示**免费**与**付费**两种模式；内部 `mode=normal` 在界面上统一显示为“付费”。旧版直连（`legacy`）仅作为后端兼容保留，控制台不再提供入口或筛选项。认证凭证优先级：`Authorization: Bearer <值>` → `x-api-key` → `x-goog-api-key` → `?key=<值>`。空白或格式不合法的载体继续尝试下一个；`Authorization` 只识别 `Bearer <值>`（不区分大小写）。所有凭证都会做首尾空白修剪，且必须只含可见 ASCII 字符。推荐使用请求头，避免把密钥放进 URL（虽然 `?key=` 会被接受，但转发前会从查询串中移除，且控制台不会把查询串写入调用记录）。

| 身份 | 客户端携带的值 | 行为 |
| --- | --- | --- |
| 付费密钥（`mode=normal`） | `opg_normal_<32位十六进制>` | 模型生成请求应用付费模型策略；非生成请求透明透传 |
| 免费密钥 | `opg_free_<32位十六进制>` | 模型生成请求：`auto` 按免费队列尝试与故障转移；已启用的免费模型直接调用该模型；其他模型返回 `400 free_model_not_allowed`。只允许生成端点、`GET /v1/models` 与 `GET /openai/v1/models`（本地免费模型列表，含 `auto`）；其他非生成路径返回 `403 free_mode_unsupported_endpoint` |
| 旧版直连（仅后端兼容） | 当前生效的上游 API Key（环境变量优先于已保存值） | 所有路径原样转发，不应用付费/免费模型策略；用于旧客户端迁移，控制台不展示 |

关于旧版直连：

- 只有“客户端携带的上游 Key 恰好等于当前生效的上游 Key”才会匹配。若同时存在 `OPENCODE_API_KEY` 环境变量，生效值是环境变量值，此前保存在 `config.json` 中的旧 Key 不再匹配。
- 旧版直连仍会剥离客户端凭证载体，并统一设置 `Authorization: Bearer <生效上游 Key>`、补上 `x-opencode-session`、移除 `?key=`；请求路径、查询串（除 `key` 外）、请求体和响应保持原样。
- 旧版直连不做模型改写、不解析请求体、不应用 64 MiB 请求体限制、不重试，也不返回 `x-opencode-proxy-*` 诊断响应头；调用记录中 `mode` 为 `legacy`、`keySource` 为 `legacy-upstream`。
- 新客户端应使用虚拟密钥；使用虚拟密钥才能获得模型策略、免费故障转移、诊断响应头等能力。

### 虚拟密钥

- 首次启动时用 `crypto.randomBytes(16)` 生成，分别以 `opg_normal_` 和 `opg_free_` 为前缀。
- 明文保存在数据目录的 `config.json` 中，因为本地控制台需要查看与复制；网关响应、调用记录和日志均不包含虚拟密钥。
- 完整虚拟密钥只在管理端状态（`state.keys`；即 `GET /admin/api/state` 以及各写操作返回的 `state`）中返回，供控制台显示/复制；控制台默认掩码。
- 重新生成可在控制台「密钥与设置」或管理 API `POST /admin/api/keys/regenerate` 完成：旧密钥立即失效，仍在使用旧密钥的客户端会收到 `401 proxy_auth_failed`；另一把密钥不受影响。
- 转发前会移除客户端的所有凭证载体：`Authorization`、`x-api-key`、`x-goog-api-key`，以及查询串中所有 `key` 参数（包括重复项和百分号编码后等于 `key` 的参数名），然后设置 `Authorization: Bearer <生效上游 Key>`。其他查询参数及其顺序保留。

### 无匿名访问

- 没有任何凭证、或凭证不匹配：`401`，响应体为 `{"error":{"type":"proxy_error","code":"proxy_auth_failed","message":"..."}}`，不会请求上游，也不会记录调用。
- 虚拟密钥通过鉴权但未配置生效上游 Key：`503 upstream_key_missing`，不会请求上游，不记录调用。
- 旧版本中“客户端未发送 `Authorization` 时由 `OPENCODE_API_KEY` 自动补上”的行为已移除；依赖该行为的旧客户端必须改为发送虚拟密钥或生效的上游 Key。

### 会话头规则

网关发给上游的每个请求（生成、非生成透传、旧版直连）都会带非空的 `x-opencode-session`。来源优先级如下：

1. 客户端自带的 `x-opencode-session`
2. `x-deepseek-harness-session-id`
3. `x-session-id`
4. `x-session`
5. `session-id`
6. `x-claude-code-session-id`
7. `x-codex-session-id`
8. `OPENCODE_SESSION_ID` 环境变量
9. 自动生成并持久化在 `<数据目录>/session-id`（默认）中的会话 ID，形如 `ses_<32位十六进制>`

会话值会去掉首尾空白，必须是 1–200 个可见 ASCII 字符；无效值会被跳过并继续尝试下一个来源。客户端自带的合法 `x-opencode-session` 会被采用并作为 `x-opencode-session` 转发给上游（首尾空白会被修剪）。若客户端完全不发送会话信息，所有请求会共用同一个持久化默认会话；需要按对话隔离时，请让客户端发送 `x-session-id` / `x-opencode-session`，或为不同客户端设置不同的 `OPENCODE_SESSION_ID`。`OPENCODE_SESSION_FILE` 可改写持久化默认会话的文件路径。

这个头是会话标识，不是认证凭据，也不会替代 `Authorization`。OpenCode Go 官方文档要求客户端为每个对话发送稳定的 `x-opencode-session`，用于会话识别、路由优化与 prompt caching；本代理不会自动为每个对话生成新 ID，未提供客户端会话头时默认共用同一个持久化值。参考：[Go 文档](https://opencode.ai/docs/console/go/)。

### Base URL 对照

代理不重写客户端拼接的相对路径，只按“上游 Base URL + 请求路径”转发。请按下表把 Base URL 指向本机（以下假设默认端口 8787）：

| 客户端使用的 API | 上游原本的 Base URL | 指向本地网关 |
| --- | --- | --- |
| OpenAI Chat Completions / Responses | `https://opencode.ai/inference/go/openai/v1` | `http://127.0.0.1:8787/openai/v1` |
| Anthropic Messages | `https://opencode.ai/inference/go/anthropic` | `http://127.0.0.1:8787/anthropic` |
| Gemini | `https://opencode.ai/inference/go/google` | `http://127.0.0.1:8787/google` |
| 模型列表 | `https://opencode.ai/inference/go/v1/models` | `http://127.0.0.1:8787/v1/models` |

注意：

- OpenAI 兼容客户端使用 `http://127.0.0.1:8787/openai/v1`：本地路径带一层 `/openai` 前缀且以 `/v1` 结尾（与 `/anthropic`、`/google` 的本地前缀不同，注意不要漏掉 `/openai` 或 `/v1`）；客户端会在其后拼接 `/chat/completions` 或 `/responses`。
- Anthropic 的 Base URL 是 `http://127.0.0.1:8787/anthropic`，消息端点为 `/anthropic/v1/messages`。
- Gemini 的 Base URL 是 `http://127.0.0.1:8787/google`，Beta 路径为 `/google/v1beta/models/<model>:generateContent` 或 `:streamGenerateContent`。
- 模型列表：全量上游目录直接请求 `GET http://127.0.0.1:8787/v1/models`。OpenAI 兼容客户端在自己的 Base URL 下请求 `GET /openai/v1/models` 也可用：付费/旧版直连透传上游列表；免费密钥本地返回当前启用的免费队列模型（OpenAI `{ object: "list", data: [...] }` 格式；所有返回模型（含 `auto`）的 `limit` 固定为 `{ context: 524288, output: 65536 }`，不采用目录中的上游 limit），并在最前面附带一个合成 `auto` 模型（`id: "auto"`，显示名 `Auto（免费队列自动路由）`；没有启用的免费模型时不返回 `auto`，列表为空）。免费密钥请求 `model: "auto"` 时按免费队列顺序自动尝试与故障转移；请求某个已启用的免费模型时只直接调用该模型；其他模型（缺失、未知、付费模型、已禁用的免费模型、大小写不同的 `AUTO` 等）返回 `400 free_model_not_allowed`。代理不会把 `auto` 发给上游，而是由代理改写为当前候选模型。例如 DeepSeek Harness 的 OpenAI 兼容自定义提供商填写 `http://127.0.0.1:8787/openai/v1` 后，点「获取可用模型」会请求 `GET /openai/v1/models`，使用免费密钥即可拿到 `auto` 与免费模型列表。不支持自动获取模型列表的 Agent 应用（例如 WorkBuddy）可把模型配置为 `auto` 或某个已启用的免费模型 ID；代理会按请求透传的 `model` 执行，不会忽略具体的免费模型。注意 `GET /v1/models` 对免费密钥仍是上游完整列表，不做免费过滤。
- `x-opencode-session`、认证头等由代理处理；客户端发送的其他请求头（逐跳头、`Host`、`Expect` 除外）原样转发；模型感知的生成请求会统一设置 `accept-encoding: identity`（见下文）。

### curl 示例

以下 PowerShell 示例使用 `curl.exe`（避免 Windows PowerShell 中 `curl` 别名到 `Invoke-WebRequest`）；在 bash/zsh 中把 `curl.exe` 换成 `curl` 即可。先把虚拟密钥放进变量，避免在命令历史里反复出现完整密钥：

```powershell
$normal = 'opg_normal_<32位十六进制>'
$free   = 'opg_free_<32位十六进制>'
$upstream = '<当前生效的上游 API Key>'
```

模型列表（付费密钥；免费密钥同样允许 `GET /v1/models`；旧版直连也透传）：

```powershell
curl.exe http://127.0.0.1:8787/v1/models `
  -H "Authorization: Bearer $normal"
```

OpenAI 兼容客户端获取免费可用模型（使用免费密钥；返回 `auto` 及当前启用的免费队列模型，免费模型顺序即队列顺序；本地根据目录生成，不请求上游，也不写入调用记录）：

```powershell
curl.exe http://127.0.0.1:8787/openai/v1/models `
  -H "Authorization: Bearer $free"
```

付费密钥 Chat Completions（请求的模型未启用时回退到默认模型）：

```powershell
@'
{"model":"kimi-k3","messages":[{"role":"user","content":"Say hi"}]}
'@ | Set-Content -Encoding ascii body.json

curl.exe http://127.0.0.1:8787/openai/v1/chat/completions `
  -H "Authorization: Bearer $normal" `
  -H "Content-Type: application/json" `
  --data-binary "@body.json"
```

若 `kimi-k3` 不在付费模型的启用列表中，上游实际收到的 `model` 会被改为当前默认模型（初始为 `deepseek-v4.1-flash`）；响应头 `x-opencode-proxy-model` 会显示实际模型。若付费配置为空或默认模型不可用，会返回 `503 normal_model_not_configured`。

免费密钥 Chat Completions（`model` 填 `auto` 时按免费队列自动路由与故障转移；填已启用的免费模型时只直接调用该模型；其他模型返回 `400 free_model_not_allowed`；`-i` 便于查看诊断响应头）：

```powershell
@'
{"model":"auto","messages":[{"role":"user","content":"Say hi"}]}
'@ | Set-Content -Encoding ascii free-body.json

curl.exe -i http://127.0.0.1:8787/openai/v1/chat/completions `
  -H "Authorization: Bearer $free" `
  -H "Content-Type: application/json" `
  --data-binary "@free-body.json"
```

响应头 `x-opencode-proxy-model` 是最终实际使用的免费模型，`x-opencode-proxy-attempts` 是实际向上游尝试的次数。`auto` 模式下若队列首个模型返回 402/403/404/429 或 5xx，会继续尝试下一候选；候选返回 2xx 后若首个输出超时内没有有效输出，也会中止当前尝试并换下一个候选，客户端只会看到最终结果；尝试链可在控制台「调用记录」中展开查看。直接指定单个免费模型时没有故障转移：失败响应原样中继；若返回 2xx 后首个输出超时内没有有效输出，返回 `504 upstream_timeout`（代理错误 JSON）而不切换模型；直接调用不受该模型已有冷却或地区/训练许可不可用标记拦截（本次仍会尝试上游），成功会清除该模型的冷却/降级状态与不可用标记，失败仍会按规则更新状态供后续 `auto` 参考。若 403 响应体明确指向地区限制（如 `RegionError`）或训练许可，代理会把该模型标记为不可用并持久化，后续 `auto` 会跳过它，直到手动清除或直接调用成功。`auto` 模式下：没有启用的免费模型返回 `503 no_free_models`；至少一个启用模型仍在冷却且没有其他可选候选时返回 `429 free_models_cooling`（带 `Retry-After`）；没有冷却候选但存在已标记不可用的启用模型时返回 `503 free_models_unavailable`；全部候选都首个输出超时且没有可中继的错误响应时返回 `504 upstream_timeout`。

Anthropic Messages（`x-api-key` 和 `Authorization: Bearer` 均可）：

```powershell
@'
{"model":"kimi-k3","max_tokens":64,"messages":[{"role":"user","content":"Say hi"}]}
'@ | Set-Content -Encoding ascii anthropic-body.json

curl.exe http://127.0.0.1:8787/anthropic/v1/messages `
  -H "x-api-key: $normal" `
  -H "anthropic-version: 2023-06-01" `
  -H "Content-Type: application/json" `
  --data-binary "@anthropic-body.json"
```

Gemini `generateContent`（`x-goog-api-key` 可用；`Authorization: Bearer` 也可）：

```powershell
@'
{"contents":[{"parts":[{"text":"Say hi"}]}]}
'@ | Set-Content -Encoding ascii gemini-body.json

curl.exe "http://127.0.0.1:8787/google/v1beta/models/deepseek-v4.1-flash:generateContent" `
  -H "x-goog-api-key: $normal" `
  -H "Content-Type: application/json" `
  --data-binary "@gemini-body.json"
```

Gemini 的模型位于路径中：付费密钥下，路径模型已启用则使用它，否则替换为默认模型；免费密钥下，路径模型为 `auto` 时按队列自动路由并替换为当前候选模型，为已启用的免费模型时直接调用该模型，其他模型返回 `400 free_model_not_allowed`（不请求上游）。`streamGenerateContent` 路径同样受支持。

旧版直连示例：把上面任一示例的认证头换成 `Authorization: Bearer $upstream`（或 `x-api-key: $upstream`）。此时 `model` 不会被改写、路径不会被替换、不应用任何模型策略。注意 `$upstream` 必须是当前生效的上游 Key：若设置了 `OPENCODE_API_KEY`，它就是该环境变量的值；否则是控制台保存的值。

在 Windows PowerShell 5.1/7 中，把 JSON 写入文件再用 `--data-binary "@body.json"` 发送，可以避开不同版本对内联引号处理不一致的问题；示例 JSON 均为 ASCII，含中文内容时可用 UTF-8 文件。

## 模型策略

### 付费密钥（normal）

付费密钥的**生成请求**（四个受支持的生成端点）会应用付费模型策略：

- 请求模型来源：OpenAI/Anthropic 取请求体中的非空字符串 `model`（不修剪）；Gemini 取路径模型段（百分号解码）。
- 若请求模型非空且精确存在于 `normalEnabled`：使用请求模型。
- 否则使用 `normalDefault`；若 `normalDefault` 为空或不在 `normalEnabled` 中，返回 `503 normal_model_not_configured`。
- 生成请求没有提供模型（例如 JSON 请求体缺少 `model`）时，同样使用 `normalDefault`。
- 初始配置中 `normalDefault` 与 `normalEnabled` 都只包含 `deepseek-v4.1-flash`。这是初始值，不会在后续刷新时自动填充。
- 空付费配置是合法状态（例如 `normalEnabled: []`、`normalDefault: null`）；付费生成请求会返回 `503 normal_model_not_configured`，且不会被自动重新填充。请在控制台「模型路由」中选择模型。
- 请求体只改写 `model`：目标模型等于请求模型时，原始请求体字节保持不变；否则仅将 `model` 替换为目标模型后重新序列化 JSON。其余请求字段、请求头、查询串保持不变（凭证与 `?key=` 按前述规则处理）。Gemini 只替换路径中的模型段，保留 `:generateContent`/`:streamGenerateContent` 后缀、可选的单个尾部斜杠、查询串和请求体。
- 付费模式不重试：上游返回的非 2xx 状态、响应头与响应体会原样中继（并附加诊断响应头）；未收到 HTTP 响应（连接失败）时合成 `502 upstream_unreachable` JSON 错误；客户端中途断开时，若断开前已转发成功终止 SSE 事件则短暂排空上游尾部并按完成记录（见[错误响应格式](#错误响应格式)），否则中止上游并记录 `499 client_aborted`。
- 付费密钥的**非生成请求**以及未识别的路径/方法：透明透传（上游 Bearer、`x-opencode-session`、剥离客户端凭证载体、移除 `?key=`），不做模型改写、不解析请求体、不缓冲、不重试。

### 免费密钥（free）

免费密钥只允许：

- 四个受支持的生成端点（OpenAI Chat、OpenAI Responses、Anthropic Messages、Gemini generate/streamGenerate）；
- 只读 `GET /v1/models`（透明透传，不按模型策略过滤）；
- 只读 `GET /openai/v1/models`（仅免费密钥：本地返回当前已启用的免费队列模型，按队列顺序，OpenAI `{ object: "list", data: [...] }` 格式；`name` 取自当前目录缓存，缺失时回退为模型 ID；每个模型（含 `auto`）的 `limit.context`/`limit.output` 固定回报为 `524288`/`65536`，不采用目录中的上游 limit。只要至少启用了一个免费模型，列表第一项固定为合成 `auto`（`Auto（免费队列自动路由）`，与免费模型相同的 `limit`），表示按免费队列自动路由；全部禁用时列表为空、不返回 `auto`。不请求上游、不写入调用记录；目录尚未刷新时仍按已保存的免费队列返回。已标记为不可用但仍在启用的模型仍会出现在此列表，客户端可直接调用它，`auto` 会自动跳过）；
- 其他任何路径/方法返回 `403 free_mode_unsupported_endpoint`，不会请求上游，也不会记录调用。

免费密钥生成请求的模型解析（精确匹配，不修剪）：

- `model` 为 `auto`：按免费队列自动路由与故障转移（详见下文）。
- `model` 为某个已启用的免费模型 ID：只直接调用该模型，不切换到其他免费模型，也不按队列顺序调整；返回 2xx 后首个输出超时内没有有效输出时返回 `504 upstream_timeout`，不会切换模型；不受该模型当前冷却状态或地区/训练许可不可用标记拦截（成功会清除标记）。
- 其他值（缺失、空、未知模型、付费模型、已禁用的免费模型、大小写不同的 `AUTO` 等）：返回 `400 free_model_not_allowed`，不请求上游、记录调用。
- 不支持自动获取模型列表的 Agent 应用（例如 WorkBuddy）可把模型配置为 `auto` 或某个已启用的免费模型 ID；代理会按请求透传的 `model` 字段执行，不会忽略具体的免费模型。

免费模型发现与队列：

- **发现规则**：目录中 `type === "chat"` 且 `cost.text.input.price === 0`、`cost.text.output.price === 0` 的模型。零成本但非 `chat` 的模型不会进入队列。
- **顺序整理**：目录刷新时，已有免费条目保持保存顺序；不再是免费对话模型的条目被移除；新发现的免费模型按目录顺序追加到队列末尾，且 `enabled: true`。
- **手动排序**：控制台中的队列顺序就是 `auto` 的尝试顺序（rank 从 1 开始）；可拖动或使用上移/下移按钮调整，可单独禁用/启用。被禁用的条目仍保留在队列配置中，但请求时会被跳过。直接指定某个已启用免费模型时不受队列顺序影响。
- **保存约束**：`PUT /admin/api/models` 要求 `freeModels` 恰好包含当前目录中的每一个免费对话模型一次（顺序即 rank，带布尔 `enabled`）。控制台保存时会自动补齐缺失的当前免费模型并保持顺序；直接调用 API 时若遗漏某个当前免费模型，会返回 `400 free_model_missing`。
- **`auto` 自动路由**：候选为当前启用、未标记不可用且不在冷却中的免费模型，按队列顺序尝试并故障转移。没有启用的免费模型（队列为空或全部禁用）：`503 no_free_models`，不请求上游，记录调用；至少一个启用模型仍在冷却且没有其他可选候选：`429 free_models_cooling`，不请求上游，带 `Retry-After`（最近一个冷却结束的剩余秒数向上取整，至少 1 秒），记录调用；没有冷却中的候选、但所有启用模型都已标记不可用：`503 free_models_unavailable`，不请求上游，记录调用。`auto` 不会被发往上游，而是由代理改写为当前候选模型。
- **指定免费模型直接调用**：只尝试该模型一次，不切换到其他候选；失败响应原样中继（若上游未返回 HTTP 响应则合成 `502 upstream_unreachable`；若返回 2xx 后首个输出超时内没有有效输出则合成 `504 upstream_timeout`）。直接调用不受该模型已有冷却状态或地区/训练许可不可用标记拦截，本次仍会请求上游；成功会清除该模型的冷却/降级状态与不可用标记（含持久化条目），可重试失败仍会按规则更新状态，供后续 `auto` 选择参考。

`auto` 的免费故障转移：

- 以下候选选择与故障转移规则仅用于 `model` 为 `auto` 的请求；直接指定免费模型时只有该模型一个候选，不会切换到其他模型。
- 候选 = 当前启用、未标记不可用且不在冷却中的免费模型，按队列顺序排列。
- 对每个候选发送同样的路径、请求头、会话上下文和请求体；模型字段（JSON 的 `body.model`）或 Gemini 路径模型段会替换为该候选（`Content-Length` 会按改写后的请求体长度调整）。JSON 目标等于客户端请求模型时保留原始字节，否则仅重写 `model`；其余字段不变（`auto` 的 reasoning 回放剥离是唯一例外，见下一条）。
- `auto` 在每次尝试前会剥离 assistant 消息中的模型绑定 reasoning 回放字段（`reasoning_details`、`reasoning_content`、`reasoning_opaque`、`reasoning`），再改写模型名。加密 reasoning 由生成它的模型/提供商绑定；例如旧会话里 SubQ 返回的加密 reasoning 回放给 Iceman 时，Iceman 会以 `400 Invalid request` 拒绝。剥离只影响 `auto`，直接指定单个免费模型时保留该模型自己的回放上下文。
- 免费模式收到 2xx 响应头后不会立刻把响应头提交给客户端，而是先等待首个有效输出；等待期间不会向客户端发送任何字节。对 SSE，只有文本/推理/工具调用增量或终止事件算有效输出；仅 role 标记、空增量、usage/`: keep-alive` 心跳/注释会先缓冲（最多 1 MiB）。**任何上游数据（包括 role 和心跳）都会重置静默计时**：默认连续静默 230 秒才判定超时（auto 首次候选）、auto 换路候选 50 秒、直接指定模型 270 秒，因此 SubQ 排队期间只要有心跳就会继续等待，不会因累计排队时间被换路或判 504。非 `text/event-stream` 响应仍以首个响应体字节为准。流式请求（`stream: true` 或 Gemini `:streamGenerateContent`）同样适用。
- 若首个输出超时内没有收到有效输出，代理中止该候选的上游请求/响应，记为 `timeout`，按 `cooldownSeconds` 进入冷却，并继续尝试下一个候选（`auto`）；直接指定免费模型时没有下一个候选，最终合成 `504 upstream_timeout`。
- 2xx 响应在收到首个有效输出后，才向客户端提交响应头，先转发已缓冲的片段，再流式转发后续字节；此时标记该模型健康（清除冷却/降级/不可用标记与持久化不可用条目、记录最近成功时间）。若上游在没有任何有效输出的情况下直接正常结束（空流，或仅 role/空增量/终止事件后结束），也按 200 完成并转发已缓冲片段，不误判为超时。一旦开始向客户端发送响应头/字节，后续失败不再重试。
- 失败分类与冷却见下表（直接指定免费模型时只有该模型一个候选，始终不会尝试下一个候选；状态更新规则相同）。

| 上游结果 | 是否尝试下一个候选 | 冷却 / 状态 | 说明 |
| --- | --- | --- | --- |
| `2xx` 且收到有效输出（期间 role/心跳等任意上游数据会重置静默计时） | 否，提交响应头并流式转发 | 清除该模型冷却/降级/不可用状态 | 之后流中断也不再重试；空流或仅 role/终止事件后正常结束同样视为已接受（已缓冲片段会转发） |
| `2xx` 但连续静默超过首个输出超时窗口仍没有有效输出 | 是（`auto`）；直接指定时无下一候选 | 冷却 `cooldownSeconds` 秒（`lastError` 为 `Upstream first-output timeout`，尝试结果 `timeout`） | 中止该候选上游；`auto` 换下一个；全部候选都超时且没有可中继的错误响应时返回 `504 upstream_timeout` |
| `402`、`404`、`429`，以及未匹配地区/训练许可的 `403` | 是 | 冷却：`max(cooldownSeconds, Retry-After)` 秒 | 错误体被读取后丢弃（最多保留 1 MiB 用于最终中继） |
| `403` 且响应体匹配地区限制或训练许可（如 `RegionError`、`Allow paid endpoints that train on request data`） | 是 | 持久标记为不可用（`unavailableReason: "region" \| "training"`），不进入冷却 | 后续 `auto` 跳过；显式直接调用仍会尝试；成功或手动清除后恢复；仅保存原因/状态/检测时间，不保存错误体 |
| `500`、`502`、`503`、`504` | 是 | 不进入长冷却；标记为降级（degraded） | 下一次请求仍会尝试该模型 |
| 连接失败（未收到 HTTP 响应） | 是 | 不冷却；标记为降级 | 若所有候选都未收到响应，最终合成 502 |
| `400`、`401` 及其他非 2xx（如 `405`、`408`、`409`、`413`、`415`、`422`、`3xx` 等） | 否 | 不改变冷却状态 | 立即原样中继状态码、响应头（逐跳头除外）和响应体 |
| 所有候选失败/超时，且收到过可中继的非 2xx 错误响应 | — | — | 原样中继最后一次收到的上游错误响应（状态码、关键响应头、响应体） |
| 所有候选失败，至少一个候选首个输出超时，且没有可中继的错误响应 | — | — | 合成 `504 upstream_timeout` JSON；`message` 为首个输出超时说明，带诊断响应头 |
| 所有候选失败，从未收到 HTTP 响应，也没有首个输出超时 | — | — | 合成 `502 upstream_unreachable` JSON，`message` 含尝试次数 |

`auto` 与直接调用的区别：`auto` 按上表尝试后续候选，并可能最终中继最后一个候选的错误或返回 `504 upstream_timeout`；直接调用只有被指定的模型一个候选，其可重试失败仍会更新冷却/降级/不可用状态，但本次不会切换，直接中继该模型的上游错误响应（若未收到 HTTP 响应则合成 `502 upstream_unreachable`；若首个输出超时则合成 `504 upstream_timeout`）。直接调用在请求前不会因已有冷却或不可用标记被拦截。

失败响应处理细节：

- 可重试失败的错误体会被消费以完成分类；`403` 会先解码响应体前 16 KiB 用于识别地区/训练许可错误，较早候选的错误体在分类后丢弃。最终需要中继最后一次错误响应时，最多保留 1 MiB 响应体；超过时截断到 1 MiB，并调整 `Content-Length`、移除 `Content-Encoding`。
- 只要至少收到过一次可中继的非 2xx 上游错误响应，最终就中继最后一次收到的错误响应（即使最后一个候选是连接失败或首个输出超时）；不会用代理合成的 JSON 覆盖上游错误体。只有在没有可中继错误响应、且至少一个候选首个输出超时时才合成 `504 upstream_timeout`；从未收到任何 HTTP 响应且没有首个输出超时时，才合成 `502 upstream_unreachable`。
- 免费模式本地错误（如 `400 free_model_not_allowed`、`503 no_free_models`、`503 free_models_unavailable`、`429 free_models_cooling`、`504 upstream_timeout`）使用代理错误 JSON；不会请求上游。
- 客户端在等待上游响应（含免费模式等待首个有效输出）或流式传输中断开：若尚未转发成功终止 SSE 事件，立即中止上游请求/响应并记录 `499 client_aborted`；即使上游已返回 200 响应头，只要客户端在响应完成前断开，记录仍可能是 499（`attempts` 里的 200 只表示已收到响应头）。
- 客户端关闭前已转发成功终止 SSE 事件（OpenAI Chat 非空 `choices[].finish_reason`、`[DONE]`、Anthropic `message_stop` 或非空 `delta.stop_reason`、OpenAI Responses `response.completed`/`response.incomplete`、Gemini 非空 `candidates[].finishReason` 或 `promptFeedback.blockReason`）：视为响应已完成，不再记 `499`。代理停止向客户端写数据，但继续读取上游尾部最多 1 秒以捕获 usage/EOF，然后按上游状态记录完成（通常 200、`ok: true`，并带已捕获的 usage）；超过 1 秒仍未结束则销毁上游连接并仍按完成记录。
- 响应头已发给客户端后上游流失败：销毁客户端响应，记录 `stream_failed`（`ok: false`）；不会重试，也不会尝试补发错误响应体。

冷却规则：

- 默认冷却时长 600 秒；可在控制台「密钥与设置」或 `PUT /admin/api/models` 的 `cooldownSeconds` 修改，必须是 1–86400 的整数。当前没有对应的环境变量；该值保存在 `config.json` 的 `freePolicy.cooldownSeconds` 中。
- `402`/`404`/`429`、未匹配地区/训练许可的 `403`，以及首个输出超时（2xx 后在超时窗口内无有效输出）触发长冷却；首个输出超时按 `cooldownSeconds` 冷却（不读取 `Retry-After`，因为响应体尚未开始）。上游给出 `Retry-After`（秒数或 HTTP-date）时，若它比配置的冷却时长更长，则采用更长的时长；不会缩短配置的冷却时长。匹配地区限制或训练许可的 `403` 改为持久标记不可用，不进入冷却（即使带了 `Retry-After`）。
- 冷却/降级状态按模型 ID 保存在内存中：成功响应会清除该模型的冷却/降级与不可用标记；冷却到期自动失效；重启进程或控制台「清除冷却与不可用」（`POST /admin/api/free/reset-cooldowns`）会清空所有内存状态（含最近错误/最近成功时间）。该操作同时清空持久化的不可用标记；不会写入配置，也不会影响已保存的 `cooldownSeconds`。
- 修改 `cooldownSeconds` 只影响之后新进入冷却的模型；已经在冷却中的模型按进入时的到期时间继续。
- 控制台状态中的 `freeQueue[].status` 为 `ready`、`cooldown`、`degraded` 或 `unavailable`；`cooldownUntil` 为 ISO 时间或 `null`，`remainingSeconds` 为剩余秒数；`lastError` 是最近一次失败摘要（例如 `Upstream returned HTTP 429`、`Upstream returned HTTP 403`、`Upstream first-output timeout`），`lastSuccessAt` 是最近一次成功时间；`unavailableReason` 为 `region`、`training` 或 `null`，`unavailableAt` 为 ISO 时间或 `null`（仅 `unavailable` 时非空，`unavailable` 优先于冷却/降级显示）。`lastError` 在成功后会保留为历史，直到清除冷却/不可用标记或重启清空。
- 冷却/降级状态不会跨进程重启持久化；地区/训练许可不可用标记持久化在 `<数据目录>/model-availability.json`（仅模型 ID、`reason`、`status: 403`、`detectedAt`，不含错误体/密钥），重启后仍然生效，直到手动清除或该模型直接调用成功。已保存的配置只有 `cooldownSeconds`。

关于 `Retry-After` 与 wait：代理不会主动等待冷却到期；对 `auto`，只有存在冷却中的启用模型且没有其他可选候选时才返回 429，否则立即按顺序尝试下一个可用候选；全部启用模型都标记不可用时返回 503 `free_models_unavailable`。直接指定某个已启用免费模型时不受冷却或不可用标记拦截，仍会直接请求上游。

**冷却与上游额度不是一回事**（以下为 2026-12-18 查阅的 OpenCode 官方文档，规则可能变化，请以官方页面为准）：

- 本地冷却是对 `402`/`403`/`404`/`429` 与首个输出超时的短期故障转移退避（默认 600 秒；限流类可带更长的 `Retry-After`）；冷却到期后，下一次请求会自动重新尝试，不需要手动点「清除冷却与不可用」，该按钮也不会刷新或修改 OpenCode 的额度。地区/训练许可不可用标记不会自动过期：它会持久保存，直到手动清除或该模型直接调用成功。
- Go 付费额度按官方规则重置：5 小时滚动窗口、周限额（每周一 00:00 UTC 重置）、月额度（按账单周期重置）；`GET https://opencode.ai/inference/go/v1/usage` 返回 `rolling`、`weekly`、`monthly` 的 `resetsAt`。达到限额后官方提示可继续使用免费模型。见 [Go 文档](https://opencode.ai/docs/console/go/#usage-limits)。
- Go 额度接口 `GET https://opencode.ai/inference/go/v1/usage` 返回的是三个窗口的**已用百分比**（`percent`）与重置时间（`resetsAt`），不是美元余额；控制台「Go 套餐额度」环形进度把它换算为剩余百分比展示。Console 的美元余额/credits 目前只在 Console 的 Billing 界面可见，Console API v2（`/console/api/v2` 发现文档与 OpenAPI）没有余额查询端点；用量导出 CSV 需要 `usage:read` 且仅 owner/admin 可用。当前推理 Key 为 `oc_sk_...` 的 scoped key，权限只有 `models:read`、`models:request`。
- 免费模型由 OpenCode 控制，多为限时免费。官方目前只明确 `subq-savant-1.4-free` 有独立的每日请求上限，未公布该每日限额的重置时刻；其他免费模型未列出每日限额。官方还提示免费层聊天模型仅限 OpenCode 客户端使用，其他客户端即使带 API Key 也可能收到 HTTP 403，第三方客户端应使用付费模型或 Go 订阅（实际可用性以账户权限为准）。见 [Console 模型文档](https://opencode.ai/docs/console/models/#free-models) 与 [Inference API](https://opencode.ai/docs/console/api/inference/)。
- Go 免费模型还有地区与训练许可限制：上游 `/v1/models` 的 `go` 元数据给出模型级 `training`、`limited_regions`、`zdr`、`monthly_usage` 与 `featured`（目录缓存与 `GET /admin/api/state` 会保留；控制台在模型列表/免费队列显示「需训练许可」「部分地区受限」「ZDR」标签，并在目录卡片汇总数量与悬停说明）。`limited_regions` 只说明部分地区会被拒，不提供具体国家名单或账户地区权限；`training` 只说明模型需要训练许可，账户是否开启「Allow paid endpoints that train on request data」也不在列表中；`monthly_usage` 是各套餐的月额度（如 `go`/`go-plus`/`go-teams`），仅随目录保留，不参与本地限额计算。官方列明 `beam-contributor` 需训练许可且在中国大陆（含香港、澳门）、俄罗斯等部分地区不可用；`iceman-contributor-free` 同样需要该训练许可；`subq-savant-1.4-free` 不需要训练许可但同样标记部分地区受限。**标记 `limited_regions=true` 只是模型级提示，不代表当前地区不可用**；实际是否受限以调用结果为准。地区不可用时上游直接返回 `403`（如 `RegionError: This model is not available in your country`），训练许可缺失同样返回 `403`；代理会识别这些 403 并把该模型持久标记为不可用（`region`/`training`），`auto` 跳过它，控制台「清除冷却与不可用」或直接调用成功后恢复；泛化的 403（如仅 `Forbidden`）仍按付费冷却处理。请求头、User-Agent 或模拟 OpenCode 客户端都不能绕过这些限制。不需要该模型时可在控制台禁用或移出其免费队列。见 [Go 文档](https://opencode.ai/docs/console/go/#enable-restricted-models)。
- Console 免费层模型（如 `deepseek-v4.1-flash-free`、`hy4-flash-free`、`iceman-free` 等）与 Go 免费模型是两套目录：它们不在 Go `/v1/models` 中，官方要求通过 OpenCode 客户端使用；用 API Key 走 Console 端点会被拒（实测 `429 FreeUsageLimitError`），走 Go 端点返回 400。Go 目录里不带 `-free` 的 `deepseek-v4.1-flash`、`hy4-flash` 等是付费模型（按量计价并计入 Go 月额度），因此不会进入免费队列。见 [Console 模型文档](https://opencode.ai/docs/console/models/#free-models)。
- 上游 429 会带上提供方给出的限流信息（`Retry-After`）；代理按 `max(冷却秒数, Retry-After)` 处理。因此额度恢复后，最多等当前冷却剩余时间（或上游给出的 `Retry-After`）下一次请求就会自动重试；若上游仍返回 429/403，则重新进入冷却。页面右上角「刷新」只拉取状态。

### 模型目录刷新与配置整理

- 获取地址：`<生效上游 Base URL>/v1/models`，存在生效上游 Key 时带 `Authorization: Bearer <生效上游 Key>`，否则匿名请求。超时 15 秒。
- 刷新时机：进程启动后立即异步刷新一次；之后每 5 分钟自动刷新（运行时配置 `catalogRefreshMs`，当前固定为 5 分钟，没有对应环境变量）；控制台「刷新目录」或 `POST /admin/api/models/refresh` 可手动触发。刷新不阻塞代理请求。
- 目录顺序保持：如果一次刷新返回的模型 ID 集合与上一次完全相同（只有上游顺序或元数据变化），沿用上一次的模型列表顺序并应用本次新元数据；只有模型 ID 集合发生变化（新增或删除模型）才采用上游返回的新顺序。因此重启或定时刷新不会无故重排模型列表。控制台保存的付费模型启用顺序与免费队列顺序仍分别按 `normalEnabled`、`freeModels` 持久化保持。
- 缓存文件：`<数据目录>/models.json`，内容为 `{ fetchedAt, models }`；`models` 是规范化后的子集，字段为 `id`、`name`、`type`、`free`、`featured`、`training`、`zdr`、`limitedRegions`、`monthlyUsage`、`contextLimit`、`outputLimit`、`inputCost`、`outputCost`。`free` 仅当 `type === "chat"` 且输入、输出文本价格都为 0 时为 `true`。`training`/`zdr`/`limitedRegions` 分别来自上游 `go.training`/`go.zdr`/`go.limited_regions`，仅严格等于 `true` 时为 `true`；`monthlyUsage` 来自 `go.monthly_usage`，保留有限非负的套餐数值（无有效项则为 `null`）。旧版本缓存缺少这些字段时按 `false`/`null` 读取，不报错。缓存原子写入。
- 拉取/HTTP/解析失败：不抛出致命错误，保留上一次的模型列表和 `fetchedAt`，并在状态中设置 `models.catalogError`（`{ message, at }`，如 `Upstream returned HTTP 401`、`Upstream request failed`、`Upstream request timed out`、`Upstream returned invalid JSON`）；旧缓存文件保留。控制台显示错误提示，但继续展示旧目录。缓存写入失败时，内存保留本次成功拉取的新目录，并设置“无法写入缓存”的错误提示。
- `models.json` 缺失时为空的目录状态（不报错）；文件损坏/格式错误时在状态中报告 `Invalid model catalog cache`，不会覆写该文件。
- 只要内存中有可用目录（包括拉取失败后保留的缓存目录），刷新完成后都会对已保存的模型配置做一致性整理：
  - `normalEnabled`：只保留当前目录中存在且 `type === "chat"` 的 ID；保留原顺序、去重。被移除后若列表为空，`normalDefault` 变为 `null`。
  - `normalDefault`：仍属于保留后的 `normalEnabled` 时保持不变；否则回退到 `normalEnabled` 的第一项；若没有启用项则为 `null`。
  - `freeModels`：保留原顺序；移除不再是免费对话模型的条目；把新发现的免费对话模型按目录顺序追加到末尾并设为启用。
  - 空付费配置永远不会从目录自动填充；新配置首次启动时才有默认的 `deepseek-v4.1-flash`。
  - 如果一次刷新后整理结果与已保存配置一致，则不写 `config.json`。
- 因此，如果首次刷新后的目录中不包含 `deepseek-v4.1-flash`，初始付费配置可能被清空；此时需要在控制台重新选择并保存付费模型，或通过 `PUT /admin/api/models` 设置。这是“付费配置只保留目录中现有模型”的预期行为。另外，当模型目录为空（或没有对话模型）且已保存的模型配置非空时，控制台会禁用「保存冷却策略」并显示原因提示，避免冷却保存顺带清空已保存的模型配置（见「控制台」与「限制与注意事项」）。
- `POST /admin/api/models/refresh` 在拉取失败时仍返回 `200 { ok: true, state }`，错误体现在 `state.models.catalogError`；只有配置存储写入失败等内部拒绝才返回 `500 refresh_failed`。
- 「测试连接」调用 `POST /admin/api/upstream/test`，只做只读探测（`/v1/models`，15 秒超时），不保存配置、不写目录缓存、不改变 `catalogError`；返回 `test: { reachable, status, latencyMs, modelCount, message }`。`reachable: false` 时 `message` 为固定清洗后的原因（如 `Upstream returned HTTP 401`），不包含 URL 或密钥。
- 默认模型选择必须属于 `normalEnabled`；控制台和 `PUT /admin/api/models` 都会校验。手改 `config.json` 时，请求阶段仍按上述策略判断：未启用的请求回退默认模型，默认模型为空或不在启用列表中则 503。

### 诊断响应头

仅模型感知的付费/免费生成请求会带以下响应头：

| 响应头 | 值 |
| --- | --- |
| `x-opencode-proxy-attempts` | 实际向上游发起的候选尝试次数。付费模式成功发起上游尝试时为 `1`；免费模式为实际尝试过的候选数（包含连接失败与首个输出超时）；合成的 502/504 也带此头。 |
| `x-opencode-proxy-model` | 最终实际使用的模型：付费模式为目标模型；免费模式为最后一次尝试的候选模型；合成的 502/504 也会带该头。模型 ID 中不可见 ASCII 字符会替换为 `?`。 |

出现范围：

- 付费/免费密钥的生成请求：上游返回 2xx 或原样中继的非 2xx 响应都带；免费模式所有候选失败后中继最后错误响应时也带；未收到任何 HTTP 响应而合成的 502、免费首个输出超时合成的 504 也带。
- **不出现**于：付费/旧版直连的非生成请求、旧版直连生成请求、免费密钥的 `GET /v1/models`、本地校验/策略错误（`400 invalid_json`、`400 invalid_request_body`、`413 request_too_large`、`503 normal_model_not_configured`、`503 no_free_models`、`429 free_models_cooling`、`401`、`403`）以及管理端响应。
- 中继上游响应时，代理会覆盖上游可能返回的同名响应头。

## 环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `OPENCODE_PROXY_HOST` | `127.0.0.1` | 监听地址。设为非回环地址（如 `0.0.0.0`）会允许其他机器使用网关代理路径（明文 HTTP）；管理端默认仍仅回环可访问，需另行设置 `OPENCODE_ADMIN_ALLOW_LAN` 才允许私有局域网访问管理端 |
| `OPENCODE_PROXY_PORT` | `8787` | 监听端口，必须是 1–65535 的整数；非法值导致启动失败 |
| `OPENCODE_ADMIN_ALLOW_LAN` | 未设置（关闭） | 设为 `1`、`true`、`yes` 或 `on`（不区分大小写）后，允许私有/局域网地址访问管理端 `/admin`（仍需 `Host` 为私有 IP 字面量；回环地址始终可用）。默认关闭。管理端无登录密码，开启后同一网络内可访问该端口的设备可以读取完整虚拟密钥并修改配置，仅限可信局域网并配合防火墙限制来源 |
| `OPENCODE_UPSTREAM` | 未设置；默认 `https://opencode.ai/inference/go` | 上游根地址。优先级：`OPENCODE_UPSTREAM` > 已保存的 `upstream.baseUrl` > 默认值。必须是绝对的 `http://` 或 `https://` URL，且只含协议、主机（可带端口）与路径，不得包含用户信息（`user:pass@`）、查询串（`?…`）或片段（`#…`）；缺少结尾 `/` 时会补一个；非法值导致启动失败。保存的值若非法则忽略并回退到默认上游 |
| `OPENCODE_API_KEY` | 未设置 | 上游 API Key。优先级：`OPENCODE_API_KEY` > 已保存的 `upstream.apiKey` > 无。必须只含可见 ASCII 字符（空白表示未设置）；非法值导致启动失败。保存的值若非法则忽略（视为未配置） |
| `OPENCODE_DATA_DIR` | 未设置；默认 `<工具目录>/data` | 数据目录，存放 `config.json`、`models.json`、`model-availability.json`、`calls.jsonl`、`token-usage.json`、`session-id`。相对路径按 `proxy.mjs` 所在目录解析；空值忽略 |
| `OPENCODE_SESSION_ID` | 未设置 | 固定的默认会话 ID。必须为 1–200 个可见 ASCII 字符；非法值被忽略并回退到持久化会话文件 |
| `OPENCODE_SESSION_FILE` | 未设置；默认 `<数据目录>/session-id` | 持久化默认会话 ID 的文件路径。相对路径按 `proxy.mjs` 所在目录解析；空值忽略。设置有效的 `OPENCODE_SESSION_ID` 时不依赖该文件 |

补充说明：

- `OPENCODE_PROXY_HOST`、`OPENCODE_PROXY_PORT`、`OPENCODE_ADMIN_ALLOW_LAN` 仅由环境变量控制，不在控制台编辑。
- `OPENCODE_UPSTREAM` 与 `OPENCODE_API_KEY` 被环境变量覆盖时，控制台对应字段只读并显示来源标签；保存上游配置时不会提交这些字段。直接通过 API 修改被覆盖的字段会返回 `400 env_override_active`（即使提交的值与当前值相同）。
- 非法环境变量在启动时直接失败，进程打印 `Configuration error: ...` 并以退出码 1 退出（例如 `Invalid OPENCODE_UPSTREAM: must be an absolute http(s) URL`、`Invalid OPENCODE_API_KEY: must contain visible ASCII characters only`、`Invalid OPENCODE_PROXY_PORT: ...`）。会检查 `config.json` 是否可读/可解析、上游设置是否合法，再开始监听。
- `config.json` 中手工改坏的上游 URL/Key 不会导致启动失败：URL 回退到默认值，Key 视为未配置。损坏的 `config.json`（非法 JSON 或非对象）则会在启动时失败，不会覆盖原文件。
- 冷却时长没有环境变量，只通过 `config.json` 的 `freePolicy.cooldownSeconds`（控制台/管理 API）配置。
- 模型目录自动刷新间隔固定为 5 分钟（`catalogRefreshMs`），没有环境变量。

PowerShell 示例：

```powershell
$env:OPENCODE_PROXY_PORT = '8788'
$env:OPENCODE_SESSION_ID = 'ses_my_local_proxy'
$env:OPENCODE_API_KEY = '<上游 API Key>'
node proxy.mjs
```

`OPENCODE_API_KEY` 同时承担两个角色：作为上游凭证，以及旧版直连客户端可使用的匹配 Key。它不再为匿名请求自动注入。

## 请求端点与错误响应

### 端点识别

路径匹配忽略单个尾部斜杠；方法是 `POST`（下表前五行）或 `GET`（模型列表）。识别到的生成路由按协议记录在调用记录的 `protocol` 字段中。

| 方法与路径 | 协议 / 类型 | 模型位置 | 免费密钥可用？ |
| --- | --- | --- | --- |
| `POST /openai/v1/chat/completions` | `openai-chat` | 请求体 `model` | 是（故障转移） |
| `POST /openai/v1/responses` | `openai-responses` | 请求体 `model` | 是（故障转移） |
| `POST /anthropic/v1/messages` | `anthropic-messages` | 请求体 `model` | 是（故障转移） |
| `POST /google/v1beta/models/<model>:generateContent` | `gemini` | 路径模型段 | 是（故障转移） |
| `POST /google/v1beta/models/<model>:streamGenerateContent` | `gemini`（流式） | 路径模型段 | 是（故障转移） |
| `GET /v1/models` | 非生成 / 透传 | — | 是（只读透传上游完整列表，不按模型策略过滤） |
| `GET /openai/v1/models` | 非生成 / 模型发现 | — | 是（免费密钥：本地返回 `auto` + 已启用免费队列；付费/旧版直连：透传上游） |
| 其他路径或方法 | 非生成 / 透传 | — | 否，`403 free_mode_unsupported_endpoint` |

- 上游目标地址由“生效上游 Base URL + 请求路径去掉开头斜杠 + 查询串去掉 `key` 参数”组成。例如 Base URL 为 `https://opencode.ai/inference/go/` 时，`/openai/v1/chat/completions` 会转发到 `https://opencode.ai/inference/go/openai/v1/chat/completions`。不会发生其他路径重写。
- JSON 协议的模型字段是 `body.model`；Gemini 的模型是 `:generateContent` / `:streamGenerateContent` 之前的路径段（百分号解码后与配置的模型 ID 比较；重写时对目标模型做 `encodeURIComponent`）。
- 付费/免费密钥的生成请求会缓冲请求体并解析为 JSON：请求体上限 64 MiB（`runtime.maxBodyBytes`，当前不可配置），超过返回 `413 request_too_large`；空体/非法 JSON 返回 `400 invalid_json`；合法 JSON 但不是对象（如数组、字符串、`null`）返回 `400 invalid_request_body`。解析前会去掉 UTF-8 BOM。
- 付费/免费密钥的生成请求会设置 `accept-encoding: identity` 给上游，以便响应 usage 可解析；旧版直连不覆盖客户端原有的 `accept-encoding`。
- 转发时移除逐跳头（`connection`、`keep-alive`、`proxy-authenticate`、`proxy-authorization`、`te`、`trailer`、`transfer-encoding`、`upgrade` 以及 `Connection` 中点名的头），并移除 `host`、`expect`；其余请求头保留（凭证载体另行处理）。响应方向同样移除逐跳头。
- WebSocket 升级请求（`Upgrade`）不转发，任何路径都直接返回原始 `HTTP/1.1 501 Not Implemented`（非 JSON 响应体），不记录调用。
- 请求体/响应头没有上游超时：`http.request` 未设置超时，卡住的上游（包括等待响应头、卡住的可重试错误响应体）会一直占用请求；免费模式仅在收到 2xx 响应头后有首个输出超时（见[限制与注意事项](#限制与注意事项)）。

### 错误响应格式

代理本地生成/合成的网关错误使用 OpenAI 风格 JSON（`Content-Type: application/json; charset=utf-8`，`Cache-Control: no-store`）：

```json
{ "error": { "type": "proxy_error", "code": "<code>", "message": "..." } }
```

管理端错误使用相同结构，但 `type` 为 `"admin_error"`。`message` 为固定的英文说明，不包含密钥、URL、请求体或上游响应体；控制台对常见管理端错误码会映射为中文提示（未知 code 回退到 `message`）。

网关本地错误与响应码：

| HTTP | `code` | 场景 | 是否记录调用 |
| --- | --- | --- | --- |
| 400 | `malformed_request_target` | 请求目标无法解析（`new URL` 失败）；响应带 `Connection: close` | 否 |
| 401 | `proxy_auth_failed` | 缺少凭证或凭证不匹配任何有效 Key | 否 |
| 403 | `free_mode_unsupported_endpoint` | 免费密钥访问生成端点、`GET /v1/models` 与 `GET /openai/v1/models` 之外的路径 | 否 |
| 400 | `invalid_json` | 付费/免费密钥的生成请求体不是合法 JSON | 是 |
| 400 | `invalid_request_body` | 付费/免费密钥的生成请求体是合法 JSON 但不是对象 | 是 |
| 413 | `request_too_large` | 付费/免费密钥的生成请求体超过 64 MiB | 是 |
| 503 | `upstream_key_missing` | 虚拟密钥鉴权通过，但当前没有生效的上游 API Key | 否 |
| 503 | `normal_model_not_configured` | 付费模型策略未配置：请求模型未启用，且 `normalDefault` 为空或不在 `normalEnabled` 中 | 是 |
| 503 | `no_free_models` | 免费队列为空或所有免费模型都被禁用 | 是 |
| 503 | `free_models_unavailable` | 所有启用的免费模型都被标记为地区/训练许可不可用，且没有正在冷却的候选；不带 `Retry-After` | 是 |
| 429 | `free_models_cooling` | 所有启用的免费模型都在冷却；响应带 `Retry-After` | 是 |
| 400 | `free_model_not_allowed` | 免费密钥的请求模型既不是 `auto` 也不是已启用的免费模型（缺失、空、未知、付费模型、已禁用的免费模型、大小写不同等） | 是 |
| 502 | `upstream_unreachable` | 上游连接失败且未收到 HTTP 响应（付费生成/非生成透传（含旧版直连）直接失败；免费模式所有候选都未收到 HTTP 响应且没有首个输出超时）；`message` 包含失败原因或尝试次数 | 是 |
| 504 | `upstream_timeout` | 免费模式收到上游 2xx 响应头后首个输出超时内没有收到有效输出：`auto` 全部候选超时且没有可中继的错误响应，或直接指定的免费模型超时；响应带诊断响应头，`message` 说明首个输出超时 | 是 |
| 500 | `config_unavailable` | 读取/解析当前配置失败 | 否 |
| 500 | `internal_error` | 网关内部未预期异常 | 否 |

其他错误行为：

- 上游返回的非 2xx 响应在付费模式或免费模式的“不重试”分支下，会原样中继状态码、响应头和响应体（不合成 `proxy_error`）；调用记录中 `ok: false`，`error` 记为 `upstream_error: Upstream returned HTTP <状态码>`。这与代理合成的 `502 upstream_unreachable`/`504 upstream_timeout` 不同：前者保留了上游状态码与响应体，后两者状态码固定且响应体为代理 JSON。
- 免费模式所有候选失败/超时后，若至少收到过一个可中继的非 2xx 上游错误响应，则中继最后一次错误响应（状态码、关键响应头、响应体），此时客户端看到的是上游错误体；若没有可中继错误响应但至少一个候选首个输出超时，则合成 `504 upstream_timeout`；只有从未收到任何 HTTP 响应且没有首个输出超时时才合成 `502 upstream_unreachable`。这些规则对 `auto` 的候选链与直接指定免费模型（单候选）都适用。
- 客户端在成功终止 SSE 事件之前中途断开记录 `status: 499`、`ok: false`、`error` 以 `client_aborted` 开头；若关闭前已转发成功终止 SSE 事件，则按完成记录（通常 200、`ok: true`，并带排空期间捕获的 usage），不算客户端中止。响应已开始发送后上游流失败记录原上游状态（或 502）、`ok: false`、`error` 以 `stream_failed` 开头。这些是调用记录状态，不是代理生成的 HTTP 响应。
- `501`（WebSocket Upgrade）是直接写入 socket 的原始响应，不属于上述 JSON 错误格式，也不记录调用。
- 管理端错误的 HTTP 状态与 `code` 见[管理 API 与安全边界](#管理-api-与安全边界)。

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
| `attempts` | 尝试链，元素为 `{ model, status, outcome }`。旧版直连的 `model` 为 `null`；`outcome` 取值：`success`（2xx 且收到有效输出/空响应结束并开始向客户端提交）、`relayed`（原样中继的失败/非 2xx）、`cooldown`（402/404/429 或未匹配地区/训练许可的 403 触发冷却）、`unavailable`（403 地区/训练许可，持久标记该模型不可用）、`transient`（500/502/503/504 不冷却，或 2xx 后尚未发出有效输出上游即断开）、`timeout`（2xx 后在首个输出超时内无有效输出）、`unreachable`（连接失败）、`aborted`（客户端中止） |
| `inputTokens`、`outputTokens`、`totalTokens` | 上游 usage 元数据中的非负整数；缺失为 `null` |
| `costUsd` | 上游返回的费用元数据（非负数字）；缺失为 `null`；绝不由目录价格计算 |
| `billingSource` | 上游 `opencode.billing_source` 字符串；缺失为 `null` |
| `error` | 有界字符串（最多 300 字符），形如 `code: message`；成功时为 `null`。只含清洗后的错误码/消息，不含请求体、响应体或响应头 |

示例（实际为单行 JSON）：

```json
{"id":"00000000-0000-4000-8000-000000000000","ts":"2026-12-17T12:00:00.000Z","mode":"free","keySource":"virtual-free","protocol":"openai-chat","pathname":"/openai/v1/chat/completions","requestedModel":"auto","actualModel":"free-model-b","stream":false,"status":200,"ok":true,"durationMs":842.5,"attempts":[{"model":"subq-savant-1.4-free","status":429,"outcome":"cooldown"},{"model":"free-model-b","status":200,"outcome":"success"}],"inputTokens":20,"outputTokens":7,"totalTokens":27,"costUsd":0,"billingSource":"free","error":null}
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
- 费用取自 `usage.cost`、根级 `cost` 或 usage 容器同级的 `cost`；`billing_source` 取自任意 `opencode.billing_source`。跨事件合并时 token 取已见最大值，费用与 billing source 取最新的非空值。
- 缺失字段在调用记录中保持 `null`；统计汇总时缺失 token/费用按 0 累加。多个 usage 对象/事件中出现不同值时的合并规则以“token 取最大、费用/来源取最新”为准。
- Anthropic 风格响应若没有返回总 token 数，`totalTokens` 保持 `null`；输入/输出 token 仍分别记录与展示，不会用输入+输出推算总数。
- 流式响应可能完全不包含 usage（例如 Chat Completions 流式请求未要求返回 usage）；代理不会注入 `stream_options.include_usage`，也不会修改请求体来强制上游返回 usage。此时调用记录的 token/费用字段为 `null`。
- usage 提取是尽力而为且非阻塞的：它复制响应字节进行旁路解析，不会延迟、修改或缓冲发往客户端的字节；提取失败只表现为 usage 缺失，不会导致调用失败。
- 控制台不再展示「估算费用」：免费模型调用占多数时上游返回的 `costUsd` 恒为 0，参考价值有限。`costUsd` 仍保留在调用记录与统计 API 中（值仍来自上游元数据）；控制台改为展示实时/平均输出速度与 Go 套餐额度百分比。
- 实时输出速度（tok/s）：存在活跃流式调用时显示合计速度；空闲时 KPI 数值为 `—`，副标题给出最近一次成功调用的平均速度（含等待），悬停浮层仍可展开并显示空状态。优先使用流式 usage 中已观察到的输出 token；多数 OpenAI-compatible 上游只在最终 chunk 返回 usage，因此调用期间按 SSE 输出增量估算（约 4 个 ASCII 字符或 1 个非 ASCII 字符计 1 token，覆盖 OpenAI Chat 的 `content`/`reasoning_content`/`reasoning`/工具参数、OpenAI Responses `*.delta`、Anthropic `content_block_delta` 与 Gemini `parts[].text`），并标注 `≈`；最终调用记录的 token 仍只取自上游 usage。速度从首个输出增量到达后开始计算（排除首 token 前的等待），页面每 1 秒刷新，最多允许多路活跃调用合计显示。

### 统计口径

`GET /admin/api/state` 的 `stats` 与 `GET /admin/api/calls` 基于同一份内存中的调用记录（默认全量）：

- `retainedCalls`：当前内存中的记录总数（默认等于全部历史，无上限；仅当显式启用有界模式时小于总数）。
- `last24h`：与 `hourly` **相同的 24 个中国时间（UTC+8）整点小时桶**的合计（含当前未满小时；不是严格滚动 24 小时），因此恒等于 `hourly` 各桶 `calls`/`successes`/`errors`/`inputTokens`/`outputTokens`/`totalTokens` 之和；包含 `calls`、`successes`、`errors`、`successRate`（无调用时为 `null`）、`inputTokens`、`outputTokens`、`totalTokens`、`costUsd`（缺失按 0 累加）。控制台概览 KPI 使用该合计。
- `hourly`：24 个按中国时间（UTC+8）整点对齐的小时桶（最旧在前，最后一个是当前中国时间小时，可能未满），每项 `{ start, calls, successes, errors, inputTokens, outputTokens, totalTokens, freeTokens, paidTokens }`；`start` 仍是桶边界的 UTC ISO 时间戳（UTC+8 为整小时偏移，整点边界与 UTC 整点相同），控制台按固定 UTC+8 显示标签；`totalTokens = freeTokens + paidTokens`（免费 = `mode=free`，付费 = `normal`/`legacy`），口径与 `last24h` / `tokenUsage` 一致（上游 usage 缺失按 0）。控制台 Token 趋势图与明细表使用该数据；调用、成功、失败次数仍在悬停提示和明细表中展示。
- `daily`：7 个按中国时间（UTC+8）自然日对齐的日桶（最旧在前，最后一个是当前中国日期；中国 00:00 = 前一日 16:00 UTC），每项 `{ date: "YYYY-MM-DD", calls, successes, errors }`，其中 `date` 为中国日历日期。
- `byModel`：与 `last24h` 相同的 24 个中国时间整点小时桶内，按调用次数排序的 Top 5 实际模型（`actualModel` 为空的记录忽略；次数相同按模型名排序），含 `calls`、`successes`、`errors`、`successRate`、`inputTokens`、`outputTokens`、`totalTokens`、`costUsd`、`durationMs`（该模型调用耗时总和）。控制台「平均 tok/s」= `outputTokens / (durationMs / 1000)`（含等待首 token 的时间），仅作速度参考。
- `recentErrors`：调用记录中最近的 5 条失败调用（`ok !== true`），新到旧。
- 口径一致：KPI `last24h`、趋势图/`hourly` 24 桶合计与 `byModel` 使用同一组 24 个中国时间整点桶（含当前未满小时），因此 KPI 与趋势、模型分布合计一致；`daily` 按中国自然日单独聚合。时间戳晚于当前时间的记录仍会保留，但不计入时间聚合。
- 调用记录按 `mode` 过滤时只接受 `normal`、`free`、`legacy`（精确匹配；`all` 不是特殊值，会匹配不到）；`status` 只接受 `success` 或 `error`；空值表示不过滤。

`GET /admin/api/state` 顶层另有跨重启累计的 `tokenUsage`（独立于调用记录）：`free` 与 `paid` 各含 `{ calls, inputTokens, outputTokens, totalTokens }`；`byModel` 为 `[{ model, mode, calls, inputTokens, outputTokens, totalTokens }]`，其中 `mode` 为 `free`（仅 `mode=free` 的调用）或 `paid`（`normal` 与 `legacy` 调用），`model` 为实际模型 ID 或 `null`（未指定模型），按 `totalTokens` 降序、再按 `calls` 降序和模型名排序。Token 只取上游 usage 元数据（缺失按 0），失败调用也计调用次数。账本持久化在 `<数据目录>/token-usage.json`，不随调用记录清理或归档丢失；账本缺失或损坏时从当前调用记录重建并写回。

## 管理 API 与安全边界

所有管理接口位于 `/admin` 与 `/admin/api/*`，响应为 JSON（`GET /admin`、`/admin/` 为控制台 HTML）。管理端没有单独的登录密码；访问控制默认依赖回环限制、`Host` 校验与写操作防护，也可通过 `OPENCODE_ADMIN_ALLOW_LAN=1` 显式允许私有局域网访问。状态接口会返回完整虚拟密钥（供控制台复制），上游 Key 只返回掩码。

### 访问控制

- **访问控制（默认仅回环）**：每个 `/admin` 或 `/admin/*` 响应（包括 HTML、404、405、错误）之前，都会检查：
  - 默认情况下，TCP 对端地址必须是 `127.0.0.1`、`::1` 或 `::ffff:127.0.0.1`，且 `Host` 头的主机名必须是 `localhost`、`127.0.0.1` 或 `[::1]`（可带端口）。任一不满足 → `403` `{ error: { type: "admin_error", code: "admin_forbidden", message: "..." } }`，并带 `Connection: close`。
  - **可选局域网管理**：设置 `OPENCODE_ADMIN_ALLOW_LAN=1` 后，TCP 对端为回环或私有/链路本地地址（IPv4 `10/8`、`172.16/12`、`192.168/16`、`169.254/16`；IPv6 `fc00::/7`、`fe80::/10`，含 IPv4-mapped 形式），且 `Host` 为私有 IP 字面量（IPv6 使用方括号，可带端口）时也允许访问。`Host` 为域名/主机名、公网 IP，或局域网对端配回环 `Host` 时仍返回 `403 admin_forbidden`（保留对 DNS rebinding 的防护）。回环地址始终可用。需要同时让 `OPENCODE_PROXY_HOST` 监听可达地址（如 `0.0.0.0`）并在防火墙放行端口，局域网设备才能连接。
  - 启动日志中的 `Dashboard:` 地址始终指向回环地址；局域网管理请使用 `http://<本机局域网IP>:<端口>/admin`。
  - **风险提示**：管理端没有登录密码。开启局域网管理后，同一网络内任何能访问该端口的设备都可以打开控制台，读取完整虚拟密钥、修改上游/模型配置与重新生成密钥。仅限可信局域网使用，并建议用防火墙把来源限制为具体网段/设备；不需要时保持默认关闭。
- **写操作防护**（所有 `PUT`/`POST` 管理路由，包括无请求体的测试/刷新/重置操作）：
  1. 必须有 `X-Requested-With: opencode-go-proxy`，否则 `403 admin_csrf_required`；
  2. `Content-Type` 的媒体类型必须是 `application/json`（允许 `; charset=utf-8` 等参数），否则 `415 admin_json_required`；
  3. 若存在 `Origin` 头，必须是 `http://` 回环来源（局域网管理模式下为与私有 IP `Host` 一致的来源），且主机名与有效端口和 `Host` 一致，否则 `403 admin_origin_mismatch`。没有 `Origin` 时允许（例如本机 `curl`）。
  - 检查顺序：访问控制/Host → 路由与方法 → 上述写操作防护 → 解析请求体与业务校验。防护失败时不会应用任何修改，并返回 `Connection: close`。
  - 管理 GET 接口不校验 `Origin`/CSRF，但仍要求访问控制与 `Host`；管理端不返回 CORS 允许头，因此浏览器跨源页面不能读取状态/调用接口的响应。本机其他可访问回环端口的进程仍可读取状态（含虚拟密钥）；启用局域网管理后，同一可信局域网内可访问该端口的设备也能读取状态并调用管理接口。请把本机用户/进程和可信局域网视为信任边界。
- **无密码、无 TLS**：管理端不做登录、不做 TLS 终止；默认只应在本机使用。启用局域网管理时，仅限可信局域网并配合防火墙限制来源；不要通过端口转发、反向代理或隧道暴露到不可信网络。
- **响应头**：控制台 HTML 带严格 CSP 与安全头：
  - `Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'`
  - `X-Frame-Options: DENY`、`Referrer-Policy: no-referrer`、`X-Content-Type-Options: nosniff`、`Cache-Control: no-store`
  - 管理 JSON 响应带 `Cache-Control: no-store`。
- **请求体上限**：管理端请求体上限 64 KiB；超过返回 `413 request_too_large` 并关闭连接。管理端支持 `GET`/`PUT`/`POST` 指定路由，未知路径 `404 not_found`，方法不匹配 `405 method_not_allowed`（带 `Allow` 响应头）。
- **密钥处理**：上游 API Key 在管理端状态中仅以掩码 `upstream.apiKeyMasked` 返回（`GET /admin/api/state` 及写操作返回的 `state`），并附带 `apiKeySource`（`env` / `config` / `none`）；任何管理响应都不会返回完整上游 Key。「测试连接」只返回可达性、状态码、延迟、模型数和固定清洗后的消息。虚拟密钥在 `state.keys` 中完整返回，因为控制台需要展示/复制；控制台默认掩码、点击「显示」才展示，完整值不会写入浏览器存储或 URL。控制台 HTML/API 不记录请求体；代理不记录逐请求访问日志，启动日志只输出位置与“上游 Key 已配置/未配置”。
- **本地明文存储**：`data/config.json` 以明文保存虚拟密钥和（若通过控制台保存的）上游 API Key；`data/models.json`、`data/model-availability.json`、`data/calls.jsonl`、`data/token-usage.json`、`data/session-id` 同样未加密。文件在支持的系统上以 `0600` 模式创建（Windows 不保证同等权限语义）。不要将数据目录暴露给不受信任的用户/进程，也不要提交 `data/`；可使用 `OPENCODE_API_KEY` 环境变量避免把上游 Key 写入 `config.json`，但虚拟密钥始终在 `config.json` 中。`.gitignore` 已忽略 `data/` 与 `node_modules/`。

### 管理路由

| 方法与路径 | 说明 |
| --- | --- |
| `GET /admin`、`GET /admin/` | 返回单文件控制台 HTML（带上述 CSP/安全头）。HTML 文件缺失时返回 `500 admin_html_unavailable` |
| `GET /admin/api/state` | 返回完整控制台状态（见下）。无需 CSRF/Origin，需通过管理端访问控制与 Host 校验（默认仅回环；启用 `OPENCODE_ADMIN_ALLOW_LAN` 后含私有局域网） |
| `GET /admin/api/go-usage` | 用当前生效的上游 Base URL/Key 只读请求 `{baseUrl}v1/usage`（5 秒超时），返回 `{ usage: { rolling, weekly, monthly } \| null, fetchedAt, error }`；每个窗口含 `{ status, percent, resetsAt }`，`percent` 是已用额度百分比（0–100+）。这是 Go 套餐用量百分比，不是美元余额；失败时返回 HTTP 200 且 `usage: null`、`error: "Go usage unavailable"`，不返回上游错误体或 Key。无需 CSRF/Origin，仅回环+Host |
| `GET /admin/api/calls` | 查询调用记录，返回 `{ calls, total }`，新到旧。查询参数：`mode`（`normal`/`free`/`legacy`，空=全部）、`status`（`success`/`error`，空=全部）、`q`（在 `requestedModel`、`actualModel`、`pathname` 上忽略大小写搜索）、`limit`（默认 50，限制在 1–200）、`offset`（默认 0）。数组按 `offset`/`limit` 分页，`total` 为匹配总数 |
| `PUT /admin/api/upstream` | 保存上游配置。请求体：`{ baseUrl?, apiKey?, clearApiKey? }`。`baseUrl` 必须是绝对 `http(s)` URL，且不得包含用户信息（`user:pass@`）、查询串（`?…`）或片段（`#…`）（缺少结尾 `/` 时会补一个）；`apiKey` 为非空可见 ASCII 时更新；`apiKey` 省略/`null`/空白表示保持原 Key 不变；`clearApiKey: true` 清除已保存 Key；同时提供非空 `apiKey` 与 `clearApiKey: true` → `400 invalid_request_body`。被环境变量覆盖的字段不允许修改：`400 env_override_active`。校验失败：`400 invalid_base_url`、`400 invalid_api_key`。成功返回 `{ ok: true, state }` |
| `POST /admin/api/upstream/test` | 用当前生效的上游 Base URL/Key 只读探测 `/v1/models`（15 秒超时），返回 `{ ok: true, state, test: { reachable, status, latencyMs, modelCount, message } }`。不保存表单、不写缓存、不改变 `catalogError`。探测失败仍为 HTTP 200，`test.reachable` 为 `false` |
| `PUT /admin/api/models` | 保存模型配置。请求体必须同时包含四个字段：`normalDefault`（`null` 或模型 ID）、`normalEnabled`（字符串数组，可为空）、`freeModels`（`[{ id, enabled }]` 数组）、`cooldownSeconds`（1–86400 的整数）。校验：`normalEnabled` 中每个 ID 必须是当前目录的 chat 模型且不重复；`normalDefault` 必须是 `null` 或属于 `normalEnabled`；`freeModels` 中每个 ID 必须是当前目录的免费 chat 模型、不重复，且必须恰好包含当前目录中的每个免费 chat 模型一次（顺序即尝试顺序）；`cooldownSeconds` 必须是范围内的整数。任何一项缺失/非法都返回 `400`，不应用部分修改。成功返回 `{ ok: true, state }` |
| `POST /admin/api/models/refresh` | 立即拉取目录并按目录整理模型配置；成功或上游拉取失败都返回 `200 { ok: true, state }`（失败见 `state.models.catalogError`）；配置存储写入失败时返回 `500 refresh_failed` |
| `POST /admin/api/keys/regenerate` | 重新生成指定虚拟密钥。请求体 `{ mode: "normal" }` 或 `{ mode: "free" }`；`mode` 非法 → `400 invalid_mode`；成功返回 `{ ok: true, state }`，新密钥在 `state.keys` 中，旧密钥立即失效，另一把不变；持久化失败 → `500 key_regeneration_failed` |
| `POST /admin/api/free/reset-cooldowns` | 立即清除内存中的免费模型冷却、降级、最近错误/最近成功状态，并清空持久化的地区/训练许可不可用标记（控制台「清除冷却与不可用」；不修改已保存配置，不刷新上游额度）；返回 `{ ok: true, state }` |

`GET /admin/api/state` 结构概要：

```json
{
  "runtime": {
    "startedAt": "...",
    "uptimeSeconds": 0,
    "activeRequests": 0,
    "activeCalls": [
      {
        "id": "active-1",
        "startedAt": "2026-12-17T12:00:00.000Z",
        "elapsedMs": 1200,
        "mode": "free",
        "keySource": "virtual-free",
        "protocol": "openai-chat",
        "requestedModel": "auto",
        "actualModel": "subq-savant-1.4-free",
        "stream": true,
        "phase": "streaming",
        "outputTokens": 42,
        "estimated": true,
        "outputChars": 168,
        "tokensPerSecond": 35.0
      }
    ]
  },
  "upstream": { "baseUrl": "https://opencode.ai/inference/go/", "baseUrlSource": "config", "apiKeyMasked": "sk-…abcd", "apiKeySource": "config" },
  "keys": { "normal": "opg_normal_...", "free": "opg_free_..." },
  "models": {
    "catalog": [ { "id": "...", "name": "...", "type": "chat", "free": false, "featured": true, "training": false, "zdr": true, "limitedRegions": false, "monthlyUsage": { "go": 100, "go-plus": 200, "go-teams": 105 }, "contextLimit": 1000000, "outputLimit": 384000, "inputCost": 0.15, "outputCost": 0.6 } ],
    "catalogFetchedAt": "2026-12-17T12:00:00.000Z",
    "catalogError": null,
    "normalDefault": "deepseek-v4.1-flash",
    "normalEnabled": ["deepseek-v4.1-flash"],
    "freeModels": [ { "id": "subq-savant-1.4-free", "enabled": true } ]
  },
  "freeQueue": [
    { "id": "subq-savant-1.4-free", "name": "SubQ Savant 1.4 Free", "rank": 1, "enabled": true, "status": "ready", "cooldownUntil": null, "remainingSeconds": 0, "lastError": null, "lastSuccessAt": null, "unavailableReason": null, "unavailableAt": null }
  ],
  "policy": { "cooldownSeconds": 600 },
  "stats": { "retainedCalls": 0, "last24h": {}, "hourly": [], "daily": [], "byModel": [], "recentErrors": [] },
  "tokenUsage": {
    "free": { "calls": 0, "inputTokens": 0, "outputTokens": 0, "totalTokens": 0 },
    "paid": { "calls": 0, "inputTokens": 0, "outputTokens": 0, "totalTokens": 0 },
    "byModel": [
      { "model": "subq-savant-1.4-free", "mode": "free", "calls": 1, "inputTokens": 1200, "outputTokens": 300, "totalTokens": 1500 }
    ]
  },
  "recentCalls": []
}
```

`recentCalls` 为最新的 10 条调用记录。`tokenUsage` 为跨重启累计的免费/付费 Token 账本（见上文「统计口径」）。`runtime.activeRequests` 统计正在处理的网关请求（不含管理端请求）。`runtime.activeCalls` 只列当前活跃的生成类请求（新到旧，不含管理端与付费透传），用于实时 tok/s：`phase` 为 `waiting`（尚未收到上游响应/首 token）或 `streaming`（已开始转发响应）；`outputTokens` 在流式 usage 已出现时取 observed 值，否则为估算值；`estimated` 为 `true` 表示当前 `outputTokens` 包含增量估算；`tokensPerSecond` 从首个输出增量起算（最短按 0.5 秒计，避免首块尖峰），无输出时为 `null`；请求记录完成后该条目立即移除。取值说明：`upstream.baseUrlSource` 为 `env` / `config` / `default`；`upstream.apiKeySource` 为 `env` / `config` / `none`；`freeQueue[].status` 为 `ready` / `cooldown` / `degraded` / `unavailable`；`unavailableReason` 为 `region` / `training` / `null`，`unavailableAt` 为 ISO 时间或 `null`（`unavailable` 条目在重启后由 `model-availability.json` 恢复，`lastError` 为 `Upstream returned HTTP 403`）；`models.catalog[]` 额外含 `training`、`zdr`、`limitedRegions`、`monthlyUsage`（旧缓存缺失时为 `false`/`null`）；`models.catalogError` 为 `null` 或 `{ message, at }`；`models.catalogFetchedAt` 为 ISO 时间或 `null`。

### 管理端错误码

所有管理端错误响应为 `{ "error": { "type": "admin_error", "code": "...", "message": "..." } }`：

| HTTP | `code` | 场景 |
| --- | --- | --- |
| 403 | `admin_forbidden` | 默认非回环对端或非回环/缺失 `Host`；启用 `OPENCODE_ADMIN_ALLOW_LAN` 后，非私有 LAN 对端、域名/公网 IP `Host`、或 LAN 对端配回环 `Host`（所有管理响应） |
| 403 | `admin_csrf_required` | 写操作缺少或错误的 `X-Requested-With: opencode-go-proxy` |
| 415 | `admin_json_required` | 写操作的 `Content-Type` 不是 `application/json` |
| 403 | `admin_origin_mismatch` | 存在 `Origin` 但与 `Host` 不匹配（或 `Origin` 为空/非法） |
| 404 | `not_found` | 未知管理路径 |
| 405 | `method_not_allowed` | 方法不匹配（带 `Allow`） |
| 400 | `invalid_json` / `invalid_request_body` | 请求体不是合法 JSON / 不是 JSON 对象；也用于 `clearApiKey` 非布尔、`apiKey` 与 `clearApiKey` 冲突 |
| 413 | `request_too_large` | 管理端请求体超过 64 KiB |
| 400 | `env_override_active` | 尝试修改由环境变量覆盖的上游字段 |
| 400 | `invalid_base_url` / `invalid_api_key` | 上游 Base URL / API Key 校验失败 |
| 400 | `invalid_mode` | `keys/regenerate` 的 `mode` 不是 `normal` 或 `free` |
| 400 | `invalid_normal_enabled` | `normalEnabled` 缺失/不是数组/含空或非字符串 ID |
| 400 | `duplicate_model_id` | `normalEnabled` 或 `freeModels` 中存在重复 ID |
| 400 | `unknown_normal_model` | `normalEnabled` 含非当前目录 chat 模型 ID |
| 400 | `invalid_normal_default` | `normalDefault` 缺失或不是 `null`/非空字符串 |
| 400 | `normal_default_not_enabled` | `normalDefault` 非 `null` 且不在 `normalEnabled` 中 |
| 400 | `invalid_free_models` | `freeModels` 缺失/不是数组/条目缺 `id` 或 `enabled` 非布尔 |
| 400 | `unknown_free_model` | `freeModels` 含非当前目录 chat 模型 ID |
| 400 | `free_model_not_free` | `freeModels` 含非免费 chat 模型 |
| 400 | `free_model_missing` | `freeModels` 未包含某个当前免费 chat 模型 |
| 400 | `invalid_cooldown` | `cooldownSeconds` 缺失、非整数或不在 1–86400 |
| 500 | `refresh_failed` | 刷新目录时配置存储写入等内部失败 |
| 500 | `key_regeneration_failed` | 生成/持久化新密钥失败 |
| 500 | `admin_html_unavailable` | 读取控制台 HTML 失败 |
| 500 | `internal_error` | 管理端未预期异常（不返回堆栈或密钥） |

管理端错误消息为固定英文清洗字符串，不包含请求体、密钥或上游响应体。

## 限制与注意事项

- **上游超时范围有限，排队与超时分开处理**：免费模式在收到上游 2xx 响应头后等待首个有效输出；SSE 的 role-only/空增量/usage/`: keep-alive` 心跳/注释不计为有效输出，但**任何上游数据都会重置静默计时**。默认连续静默 230 秒才判定超时（auto 首次候选）、auto 换路候选 50 秒、直接指定模型 270 秒（固定值，不通过配置或环境变量调整）；超时会中止该候选（`auto` 换下一个，直接指定返回 `504 upstream_timeout`）。SubQ 排队时会在 200 头之后持续发送 role/心跳数分钟；只要心跳不断，网关会继续等待，不会把排队时间当成超时或把子代理降级到 Iceman。注意客户端自己的空闲超时仍会生效：DSH 的 pi-ai 默认 `streamIdleTimeoutMs` 是 300 秒，且不会因 SSE role/心跳重置；如果排队可能超过客户端空闲上限，需要在客户端/DSH provider 配置中提高 `streamIdleTimeoutMs`。另外，等待上游响应头本身、付费模式与非生成透传、以及可重试错误响应体的读取仍没有超时，卡住时会一直占用连接与并发；只有目录拉取/「测试连接」有 15 秒超时。如果上游可能长期无响应，请在上游侧或客户端侧自行设置超时。
- **流式不缓存完整响应、提交响应头后不重试**：SSE/HTTP 响应字节按到达顺序转发；免费模式会暂存上游 2xx 响应头，并缓冲尚未产生有效输出的初始 SSE 片段，直到收到有效输出（或首个输出超时；正常结束则直接完成）再提交给客户端，因此首个有效输出前可以换路。一旦向客户端提交响应头/字节，后续失败不会重试：上游流中断会销毁客户端连接（记录 `stream_failed`）；客户端断开时，若尚未转发成功终止 SSE 事件则中止上游并记录 `499 client_aborted`，若已转发成功终止 SSE 事件则最多再读上游尾部 1 秒并记录完成（避免把正常收尾误记为 499）。
- **无 TLS、无管理密码**：网关与控制台均为明文 HTTP；管理端没有登录、没有多用户/权限模型、没有限流。默认只监听 `127.0.0.1` 且管理端只允许回环访问；把 `OPENCODE_PROXY_HOST` 设为 `0.0.0.0` 后，局域网客户端可用有效密钥代理请求（明文）。若再设置 `OPENCODE_ADMIN_ALLOW_LAN=1`，私有局域网内使用本机 IP 的请求也可打开管理端（无密码，可读取完整虚拟密钥并修改配置）；仅限可信局域网并配合防火墙限制来源，不要暴露到公网，请自行评估网络风险。
- **本地文件未加密**：虚拟密钥与保存的上游 Key 以明文存在于 `data/config.json`；调用记录、目录缓存、默认会话文件同样未加密且未做完整性保护。请限制数据目录访问权限，不要提交到版本库或分享给不受信任的用户。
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

## 文件与数据目录

数据目录默认是 `<项目目录>/data`（本仓库默认位于 `Opencode-Router/data`；更准确地说是 `proxy.mjs` 所在目录下的 `data`），可用 `OPENCODE_DATA_DIR` 覆盖；相对路径按 `proxy.mjs` 所在目录解析。`OPENCODE_SESSION_FILE` 相对路径同样按该目录解析。

| 路径 | 内容与行为 |
| --- | --- |
| `<数据目录>/config.json` | 持久化配置：`version`、`upstream`、`keys`、`models`、`freePolicy`。首次启动自动创建并生成虚拟密钥；通过同目录临时文件 + 重命名原子写入；支持平台上以 `0600` 模式创建。读取失败/非法 JSON/非对象时启动失败且不覆盖文件；缺失字段会用默认值补齐并写回；缺失虚拟密钥字段时会补生成新密钥 |
| `<数据目录>/models.json` | 规范化模型目录缓存 `{ fetchedAt, models }`；首次成功刷新后创建；原子写入；读取/解析失败不致命，会在状态中报告 `catalogError` 且不覆写；拉取失败保留旧缓存 |
| `<数据目录>/model-availability.json` | 学习到的免费模型地区/训练许可不可用标记：`{ version: 1, unavailable: { "<模型ID>": { reason: "region" \| "training", status: 403, detectedAt } } }`；首次标记时创建，原子写入；只保存原因/状态/时间，不保存错误体或密钥。缺失/损坏按空状态启动（下次写入会覆盖坏文件），写入失败不影响请求与内存状态；手动清除或直接调用成功时同步移除条目 |
| `<数据目录>/calls.jsonl` | 每行一条调用记录 JSON；首次记录调用时创建；追加写入；默认不截断（嵌入方可选 `maxRecords` / `maxBytes` 重写）；启动读取全部合法行，坏行跳过 |
| `<数据目录>/token-usage.json` | 跨重启累计 Token 用量账本：`{ version, free, paid, byModel }`；首次记录调用时创建（或从没有账本的旧数据启动时由当前调用记录初始化）；每次记录后原子写入；写入失败不影响请求与内存累计；账本损坏/缺失时按当前调用记录重建 |
| `<数据目录>/session-id` | 默认会话 ID（`ses_<32位十六进制>`）；启动时若未设置有效的 `OPENCODE_SESSION_ID` 则读取/生成并持久化；已有合法值继续使用；非法内容会被重新生成并覆盖 |

`config.json` 结构示例（首次生成的真实密钥会替换占位符；`freeModels` 初始为空，目录刷新后自动填充）：

```json
{
  "version": 1,
  "upstream": {
    "baseUrl": "",
    "apiKey": ""
  },
  "keys": {
    "normal": "opg_normal_<32位十六进制>",
    "free": "opg_free_<32位十六进制>"
  },
  "models": {
    "normalDefault": "deepseek-v4.1-flash",
    "normalEnabled": ["deepseek-v4.1-flash"],
    "freeModels": []
  },
  "freePolicy": {
    "cooldownSeconds": 600
  }
}
```

说明：

- `upstream.baseUrl` / `upstream.apiKey` 为空表示未保存对应值；生效值仍可由环境变量提供。保存的非法值会被忽略（Base URL 回退默认值，Key 视为未配置）。
- 通过控制台或 `PUT /admin/api/upstream` 保存的 Key 会明文写入 `upstream.apiKey`；使用 `OPENCODE_API_KEY` 环境变量时，保存字段可以保持为空，状态中的 `apiKeySource` 显示 `env`。
- `config.json` 中的 `keys` 是唯一保存虚拟密钥的位置；不要把它们写进其他文件或分享 `data/`。
- 项目 `.gitignore` 忽略 `data/`、`node_modules/`、`test/`、`.uiux-review/`、`.tmp-*`、日志和本地 `.env` 文件，避免把本地配置/密钥或本地测试文件误加入版本控制。
- 删除数据目录会重置为全新状态：下次启动生成新虚拟密钥、重新拉取目录、调用历史清空（默认会话也会重新生成）。
- 调用记录中不会保存请求/响应体、请求头、Authorization 值或查询串；调用记录只含白名单元数据。数据目录中的 `config.json` 仍会保存配置里的虚拟密钥和（若通过控制台保存的）上游 Key。

## 本地开发

环境：Node.js 22.8+；零第三方运行时依赖。前端只有一个文件 `public/admin.html`，没有构建步骤；修改后由网关直接读取并提供。

公开仓库不包含 `test/` 目录；测试文件只保留在开发者本地，并由 `.gitignore` 忽略。如果你本地有 `test/`，可在项目目录运行：

```powershell
node --test --test-isolation=none
```

或通过 npm 脚本 `cmd /c "npm.cmd test"`。在 Windows PowerShell 中直接运行 `npm test` 可能因执行策略阻止 `npm.ps1` 而失败；此时请使用 `cmd /c "npm.cmd test"` 或上面的 `node` 命令。测试使用临时数据目录与本地 mock 上游，不访问外部网络，也不需要真实 API Key。

运行入口：

```powershell
node proxy.mjs
# 或
cmd /c "npm.cmd start"
```

项目结构概览：

| 路径 | 作用 |
| --- | --- |
| `proxy.mjs` | 进程入口：加载运行时配置与数据目录、创建配置存储/目录服务/调用日志/免费池/网关服务器、启动监听与定时目录刷新、处理退出信号 |
| `src/config.mjs` | 运行时环境变量、数据目录与上游设置解析、URL/Key 校验、掩码 |
| `src/config-store.mjs` | 持久化配置、虚拟密钥生成/轮换、默认配置与字段归一化 |
| `src/atomic-file.mjs` | 同目录临时文件 + 重命名的原子写入 |
| `src/availability.mjs` | 地区/训练许可不可用标记的持久化（仅模型 ID、原因、403 状态、检测时间；读取损坏/写入失败均不阻塞请求） |
| `src/auth.mjs` | 凭证提取、常量时间 Key 匹配、凭证剥离、`?key=` 清理、回环/私有 LAN 与 Host 校验、CSRF/Origin 校验 |
| `src/models.mjs` | 模型目录拉取/规范化/缓存、免费判断、配置与目录一致性整理、上游探测 |
| `src/routing.mjs` | 端点识别、模型提取/改写、付费模型策略、免费池与冷却/不可用状态、403 地区/训练许可识别、失败分类、`Retry-After` 解析 |
| `src/usage.mjs` | JSON/SSE usage 与费用/billing source 旁路提取 |
| `src/calls.mjs` | 调用记录（默认全量）、JSONL 追加 / 可选重写、筛选、统计 |
| `src/admin.mjs` | 管理 API 与单文件控制台托管、状态组装、输入校验 |
| `src/proxy.mjs` | HTTP 服务器：管理端分发、鉴权、路由、上游尝试与故障转移、流式转发、错误响应、调用记录 |
| `src/session.mjs` | `x-opencode-session` 来源解析与默认会话持久化 |
| `public/admin.html` | 自包含中文控制台（内联 CSS/JS/SVG） |
| `test/` | 仅本地保留的测试与夹具；不随公开仓库发布 |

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
3. **迁移到虚拟密钥（推荐）**：打开控制台复制付费/免费虚拟密钥，把客户端 API Key 换成 `opg_normal_...` 或 `opg_free_...`，Base URL 按[Base URL 对照](#base-url-对照)设置。之后即可获得模型策略、免费故障转移、冷却、诊断响应头和统一调用记录。
4. **处理旧匿名客户端**：此前依赖“无 Authorization 自动注入”的客户端现在会收到 `401`；必须为其增加虚拟密钥或生效的上游 Key。
5. **检查会话头**：此前依赖代理默认会话的客户端仍可使用持久化默认会话；但多对话共用同一默认会话时路由与提示词缓存无法按会话区分，建议客户端发送 `x-session-id`/`x-opencode-session` 或使用 `OPENCODE_SESSION_ID`。
6. **确认模型策略**：付费密钥初始只启用 `deepseek-v4.1-flash`；若旧客户端请求其他模型，付费密钥会回退到默认模型（不报错）；若目录刷新后默认模型被清空，则会返回 `503 normal_model_not_configured`，需要在控制台重新选择模型。免费密钥：`auto` 按免费队列顺序自动路由与故障转移，指定已启用的免费模型时直接调用该模型，其他模型返回 `400 free_model_not_allowed`；请确认免费队列顺序、启用状态及客户端模型配置（不支持自动获取模型列表的 Agent 应用可填 `auto` 或已启用的免费模型 ID）。
7. **更新数据目录与权限**：首次启动会在 `data/` 生成 `config.json` 等文件；若使用 `OPENCODE_DATA_DIR`，迁移/备份该目录时注意其中包含明文 Key；不要将旧数据目录或新数据目录暴露给不受信任的用户。

### 安全清单

- [ ] 不需要局域网访问时保持 `OPENCODE_PROXY_HOST=127.0.0.1`、不设置 `OPENCODE_ADMIN_ALLOW_LAN`；需要时仅允许可信网段访问，并接受网关/管理端均为明文 HTTP、管理端无密码的风险。
- [ ] 不要通过公网隧道/反向代理暴露 `/admin`；管理端没有密码，也没有 TLS；启用局域网管理后，同一可信局域网内可访问该端口的设备可读取完整虚拟密钥并修改配置。
- [ ] 保护数据目录：`config.json` 含明文虚拟密钥与可能的上游 Key；`calls.jsonl` 含调用元数据，`token-usage.json` 含累计用量统计。
- [ ] 优先用请求头传递密钥；避免把 `?key=` 写进日志、脚本或浏览器历史（代理会移除该参数，但客户端侧仍可能泄露）。
- [ ] 怀疑泄露时，在控制台重新生成对应虚拟密钥；如怀疑上游 Key 泄露，请到上游侧轮换并同步更新 `OPENCODE_API_KEY`/保存值。
- [ ] 使用 `OPENCODE_API_KEY` 环境变量时注意本机其他进程可能读取进程环境；把上游 Key 保存到 `config.json` 则意味着磁盘上明文存储，按本机威胁模型取舍。
- [ ] 不要把 `data/`、虚拟密钥或上游 Key 提交到版本库或粘贴到公开位置。
- [ ] 上游 Key 只在管理状态中以掩码返回；如发现任何响应/日志出现完整 Key，请按安全问题处理并停止暴露。
