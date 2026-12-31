# 配置与模型策略

> 本页是完整配置参考，覆盖环境变量、模型策略、免费队列与数据目录。快速上手请看 [README](../README.md)。

## 环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `OPENCODE_PROXY_HOST` | `127.0.0.1` | 监听地址。设为非回环地址（如 `0.0.0.0`）会允许其他机器使用网关代理路径（明文 HTTP）；管理端默认仍仅回环可访问，需另行设置 `OPENCODE_ADMIN_ALLOW_LAN` 才允许私有局域网访问管理端 |
| `OPENCODE_PROXY_PORT` | `8787` | 监听端口，必须是 1–65535 的整数；非法值导致启动失败 |
| `OPENCODE_ADMIN_ALLOW_LAN` | 未设置（关闭） | 设为 `1`、`true`、`yes` 或 `on`（不区分大小写）后，允许私有/局域网地址访问管理端 `/admin`（仍需 `Host` 为私有 IP 字面量；回环地址始终可用）。默认关闭。管理端无登录密码，开启后同一网络内可访问该端口的设备可以读取完整虚拟密钥并修改配置，仅限可信局域网并配合防火墙限制来源 |
| `OPENCODE_UPSTREAM` | 未设置；默认 `https://opencode.ai/inference/go` | 上游根地址。优先级：`OPENCODE_UPSTREAM` > 已保存的 `upstream.baseUrl` > 默认值。必须是绝对的 `http://` 或 `https://` URL，且只含协议、主机（可带端口）与路径，不得包含用户信息（`user:pass@`）、查询串（`?…`）或片段（`#…`）；缺少结尾 `/` 时会补一个；非法值导致启动失败。保存的值若非法则忽略并回退到默认上游 |
| `OPENCODE_API_KEY` | 未设置 | 上游 API Key。优先级：`OPENCODE_API_KEY` > 已保存的 `upstream.apiKey` > 无。必须只含可见 ASCII 字符（空白表示未设置）；非法值导致启动失败。保存的值若非法则忽略（视为未配置） |
| `OPENCODE_DATA_DIR` | 未设置；默认 `<工具目录>/data` | 数据目录，存放 `config.json`、`models.json`、`free-model-notices.json`、`model-availability.json`、`calls.jsonl`、`token-usage.json`、`go-usage-history.json`、`session-id`。相对路径按 `proxy.mjs` 所在目录解析；空值忽略 |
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
- 付费模式不重试：上游返回的非 2xx 状态、响应头与响应体会原样中继（并附加诊断响应头）；未收到 HTTP 响应（连接失败）时合成 `502 upstream_unreachable` JSON 错误；客户端中途断开时，若断开前已转发成功终止 SSE 事件则短暂排空上游尾部并按完成记录（见[错误响应格式](api.md#错误响应格式)），否则中止上游并记录 `499 client_aborted`。
- 付费密钥的**非生成请求**以及未识别的路径/方法：透明透传（上游 Bearer、`x-opencode-session`、剥离客户端凭证载体、移除 `?key=`），不做模型改写、不解析请求体、不缓冲、不重试。

### 免费密钥（free）

免费密钥只允许：

- 四个受支持的生成端点（OpenAI Chat、OpenAI Responses、Anthropic Messages、Gemini generate/streamGenerate）；
- 只读 `GET /v1/models`（透明透传，不按模型策略过滤）；
- 只读 `GET /openai/v1/models`（仅免费密钥：本地返回当前已启用的免费队列模型，按队列顺序，OpenAI `{ object: "list", data: [...] }` 格式；`name` 取自当前目录缓存，缺失时回退为模型 ID；每个模型（含 `auto`）的 `limit.context`/`limit.output` 固定回报为 `524288`/`65536`，不采用目录中的上游 limit。只要至少启用了一个免费模型，列表第一项固定为合成 `auto`（`Auto（免费队列自动路由）`，与免费模型相同的 `limit`），表示按免费队列自动路由；全部禁用时列表为空、不返回 `auto`。不请求上游、不写入调用记录；目录尚未刷新时仍按已保存的免费队列返回。已标记为不可用但仍在启用的模型仍会出现在此列表，客户端可直接调用它，`auto` 会自动跳过）；
- 其他任何路径/方法返回 `403 free_mode_unsupported_endpoint`，不会请求上游，也不会记录调用。

免费密钥生成请求的模型解析（精确匹配，不修剪）：

- `model` 为 `auto`：按免费队列自动路由与故障转移（详见下文）。
- `model` 为某个已启用的免费模型 ID：只直接调用该模型，不切换到其他免费模型，也不按队列顺序调整；返回 2xx 后连续静默超过首个输出静默超时窗口仍没有有效输出时返回 `504 upstream_timeout`，不会切换模型；不受该模型当前冷却状态或地区/训练许可不可用标记拦截（成功会清除标记）。
- 其他值（缺失、空、未知模型、付费模型、已禁用的免费模型、大小写不同的 `AUTO` 等）：返回 `400 free_model_not_allowed`，不请求上游、记录调用。
- 不支持自动获取模型列表的 Agent 应用（例如 WorkBuddy）可把模型配置为 `auto` 或某个已启用的免费模型 ID；代理会按请求透传的 `model` 字段执行，不会忽略具体的免费模型。

免费模型发现与队列：

- **发现规则**：目录中 `type === "chat"` 且 `cost.text.input.price === 0`、`cost.text.output.price === 0` 的模型。零成本但非 `chat` 的模型不会进入队列。
- **顺序整理**：目录刷新时，已有免费条目保持保存顺序；不再是免费对话模型的条目被移除；新发现的免费模型按目录顺序追加到队列末尾，且 `enabled: true`。
- **手动排序**：控制台中的队列顺序就是 `auto` 的尝试顺序（rank 从 1 开始）；可拖动或使用上移/下移按钮调整，可单独禁用/启用。被禁用的条目仍保留在队列配置中，但请求时会被跳过。直接指定某个已启用免费模型时不受队列顺序影响。
- **保存约束**：`PUT /admin/api/models` 要求 `freeModels` 恰好包含当前目录中的每一个免费对话模型一次（顺序即 rank，带布尔 `enabled`）。控制台保存时会自动补齐缺失的当前免费模型并保持顺序；直接调用 API 时若遗漏某个当前免费模型，会返回 `400 free_model_missing`。
- **`auto` 自动路由**：候选为当前启用、未标记不可用且不在冷却中的免费模型，按队列顺序尝试并故障转移。没有启用的免费模型（队列为空或全部禁用）：`503 no_free_models`，不请求上游，记录调用；至少一个启用模型仍在冷却且没有其他可选候选：`429 free_models_cooling`，不请求上游，带 `Retry-After`（最近一个冷却结束的剩余秒数向上取整，至少 1 秒），记录调用；没有冷却中的候选、但所有启用模型都已标记不可用：`503 free_models_unavailable`，不请求上游，记录调用。`auto` 不会被发往上游，而是由代理改写为当前候选模型。
- **指定免费模型直接调用**：只尝试该模型一次，不切换到其他候选；失败响应原样中继（若上游未返回 HTTP 响应则合成 `502 upstream_unreachable`；若返回 2xx 后连续静默超过首个输出静默超时窗口仍没有有效输出则合成 `504 upstream_timeout`）。直接调用不受该模型已有冷却状态或地区/训练许可不可用标记拦截，本次仍会请求上游；成功会清除该模型的冷却/降级状态与不可用标记（含持久化条目），可重试失败仍会按规则更新状态，供后续 `auto` 选择参考。

`auto` 的免费故障转移：

- 以下候选选择与故障转移规则仅用于 `model` 为 `auto` 的请求；直接指定免费模型时只有该模型一个候选，不会切换到其他模型。
- 候选 = 当前启用、未标记不可用且不在冷却中的免费模型，按队列顺序排列。
- 对每个候选发送同样的路径、请求头、会话上下文和请求体；模型字段（JSON 的 `body.model`）或 Gemini 路径模型段会替换为该候选（`Content-Length` 会按改写后的请求体长度调整）。JSON 目标等于客户端请求模型时保留原始字节，否则仅重写 `model`；其余字段不变（`auto` 的 reasoning 回放剥离是唯一例外，见下一条）。
- `auto` 在每次尝试前会剥离 assistant 消息中的模型绑定 reasoning 回放字段（`reasoning_details`、`reasoning_content`、`reasoning_opaque`、`reasoning`），再改写模型名。加密 reasoning 由生成它的模型/提供商绑定；例如旧会话里 SubQ 返回的加密 reasoning 回放给 Iceman 时，Iceman 会以 `400 Invalid request` 拒绝。剥离只影响 `auto`，直接指定单个免费模型时保留该模型自己的回放上下文。
- 免费模式收到 2xx 响应头后不会立刻把响应头提交给客户端，而是先等待首个有效输出；等待期间不会向客户端发送任何字节。对 SSE，只有文本/推理/工具调用增量或终止事件算有效输出；仅 role 标记、空增量、usage/`: keep-alive` 心跳/注释会先缓冲（最多 1 MiB）。**任何上游数据（包括 role 和心跳）都会重置静默计时**：默认连续静默 230 秒才判定超时（auto 首次候选）、auto 换路候选 50 秒、直接指定模型 270 秒，因此 SubQ 排队期间只要有心跳就会继续等待，不会因累计排队时间被换路或判 504。非 `text/event-stream` 响应仍以首个响应体字节为准。流式请求（`stream: true` 或 Gemini `:streamGenerateContent`）同样适用。
- 若连续静默超过首个输出静默超时窗口仍没有收到有效输出，代理中止该候选的上游请求/响应，记为 `timeout`，按 `cooldownSeconds` 进入冷却，并继续尝试下一个候选（`auto`）；直接指定免费模型时没有下一个候选，最终合成 `504 upstream_timeout`。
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
- Go 额度接口 `GET https://opencode.ai/inference/go/v1/usage` 返回的是三个窗口的**已用百分比**（`percent`）与重置时间（`resetsAt`），不是美元余额；控制台「Go 套餐额度」环形进度把它换算为剩余百分比展示。上游不提供历史曲线：代理最多每小时请求一次上游额度（后台定时轮询，控制台关闭时也采样；控制台页面的 60 秒刷新只读内存缓存，不重复请求上游），每次成功获取时把月度已用百分比采样到 `data/go-usage-history.json`（每小时最多追加一条、只保留当前重置周期）。控制台据此绘制绿色历史用量线与日均用量，并从周期起点按“当前已用百分比 × 总周期 / 已过时间”线性推算到 `resetsAt`，得到琥珀色预测线、预计达到百分比和是否超过 100% 月度上限（超出后转红）。预测只是按当前速度的简单外推，不是官方承诺；时间过短或缺少有效 `resetsAt` 时接口返回 `forecast: null`，控制台显示不可用提示。上游请求失败的结果也缓存到下一次小时重试；保存上游设置（`PUT /admin/api/upstream`）会清空缓存，使下一次请求立即使用新配置。Console 的美元余额/credits 目前只在 Console 的 Billing 界面可见，Console API v2（`/console/api/v2` 发现文档与 OpenAPI）没有余额查询端点；用量导出 CSV 需要 `usage:read` 且仅 owner/admin 可用。当前推理 Key 为 `oc_sk_...` 的 scoped key，权限只有 `models:read`、`models:request`。
- 免费模型由 OpenCode 控制，多为限时免费。官方目前只明确 `subq-savant-1.4-free` 有独立的每日请求上限，未公布该每日限额的重置时刻；其他免费模型未列出每日限额。官方还提示免费层聊天模型仅限 OpenCode 客户端使用，其他客户端即使带 API Key 也可能收到 HTTP 403，第三方客户端应使用付费模型或 Go 订阅（实际可用性以账户权限为准）。见 [Console 模型文档](https://opencode.ai/docs/console/models/#free-models) 与 [Inference API](https://opencode.ai/docs/console/api/inference/)。
- Go 免费模型还有地区与训练许可限制：上游 `/v1/models` 的 `go` 元数据给出模型级 `training`、`limited_regions`、`zdr`、`monthly_usage` 与 `featured`（目录缓存与 `GET /admin/api/state` 会保留；控制台在模型列表/免费队列显示「需训练许可」「部分地区受限」「ZDR」标签，并在目录卡片汇总数量与悬停说明）。`limited_regions` 只说明部分地区会被拒，不提供具体国家名单或账户地区权限；`training` 只说明模型需要训练许可，账户是否开启「Allow paid endpoints that train on request data」也不在列表中；`monthly_usage` 是各套餐的月额度（如 `go`/`go-plus`/`go-teams`），仅随目录保留，不参与本地限额计算。官方列明 `beam-contributor` 需训练许可且在中国大陆（含香港、澳门）、俄罗斯等部分地区不可用；`iceman-contributor-free` 同样需要该训练许可；`subq-savant-1.4-free` 不需要训练许可但同样标记部分地区受限。**标记 `limited_regions=true` 只是模型级提示，不代表当前地区不可用**；实际是否受限以调用结果为准。地区不可用时上游直接返回 `403`（如 `RegionError: This model is not available in your country`），训练许可缺失同样返回 `403`；代理会识别这些 403 并把该模型持久标记为不可用（`region`/`training`），`auto` 跳过它，控制台「清除冷却与不可用」或直接调用成功后恢复；泛化的 403（如仅 `Forbidden`）仍按付费冷却处理。请求头、User-Agent 或模拟 OpenCode 客户端都不能绕过这些限制。不需要该模型时可在控制台禁用或移出其免费队列。见 [Go 文档](https://opencode.ai/docs/console/go/#enable-restricted-models)。
- Console 免费层模型（如 `deepseek-v4.1-flash-free`、`hy4-flash-free`、`iceman-free` 等）与 Go 免费模型是两套目录：它们不在 Go `/v1/models` 中，官方要求通过 OpenCode 客户端使用；用 API Key 走 Console 端点会被拒（实测 `429 FreeUsageLimitError`），走 Go 端点返回 400。Go 目录里不带 `-free` 的 `deepseek-v4.1-flash`、`hy4-flash` 等是付费模型（按量计价并计入 Go 月额度），因此不会进入免费队列。见 [Console 模型文档](https://opencode.ai/docs/console/models/#free-models)。
- 上游 429 会带上提供方给出的限流信息（`Retry-After`）；代理按 `max(冷却秒数, Retry-After)` 处理。因此额度恢复后，最多等当前冷却剩余时间（或上游给出的 `Retry-After`）下一次请求就会自动重试；若上游仍返回 429/403，则重新进入冷却。页面右上角「刷新」只拉取状态。

### 模型目录刷新与配置整理

- 获取地址：`<生效上游 Base URL>/v1/models`，存在生效上游 Key 时带 `Authorization: Bearer <生效上游 Key>`，否则匿名请求。超时 15 秒。
- 刷新时机：进程启动后立即异步刷新一次；之后每 5 分钟自动刷新（运行时配置 `catalogRefreshMs`，当前固定为 5 分钟，没有对应环境变量）；控制台「刷新目录」或 `POST /admin/api/models/refresh` 可手动触发。刷新不阻塞代理请求。
- 目录顺序保持：如果一次刷新返回的模型 ID 集合与上一次完全相同（只有上游顺序或元数据变化），沿用上一次的模型列表顺序并应用本次新元数据；只有模型 ID 集合发生变化（新增或删除模型）才采用上游返回的新顺序。因此重启或定时刷新不会无故重排模型列表。控制台保存的付费模型启用顺序与免费队列顺序仍分别按 `normalEnabled`、`freeModels` 持久化保持。
- 缓存文件：`<数据目录>/models.json`，内容为 `{ fetchedAt, models }`；`models` 是规范化后的子集，字段为 `id`、`name`、`type`、`free`、`featured`、`training`、`zdr`、`limitedRegions`、`monthlyUsage`、`contextLimit`、`outputLimit`、`inputCost`、`outputCost`。`free` 仅当 `type === "chat"` 且输入、输出文本价格都为 0 时为 `true`。`training`/`zdr`/`limitedRegions` 分别来自上游 `go.training`/`go.zdr`/`go.limited_regions`，仅严格等于 `true` 时为 `true`；`monthlyUsage` 来自 `go.monthly_usage`，保留有限非负的套餐数值（无有效项则为 `null`）。旧版本缓存缺少这些字段时按 `false`/`null` 读取，不报错。缓存原子写入。
- 新免费模型提示：每次成功刷新都会把当前免费对话模型 ID 交给 `<数据目录>/free-model-notices.json`。首次成功刷新只建立已见基线，不提示已有模型；之后新出现的免费对话模型进入待确认列表，通过 `state.models.newFreeModels` 提供给控制台，并在模型路由页以页内提示条、标签小圆点和免费队列「新」标记展示（不发 toast、不发送站外通知、不使用浏览器本地存储）。已出现过或被禁用的模型不会重复提示；从目录移除后重新出现也因仍在已见基线内而不提示。确认后调用 `POST /admin/api/models/new-free-models/ack` 清空待确认列表；后台刷新和控制台关闭期间同样记录。该文件缺失或损坏时按未初始化处理（下一次成功刷新重新建立基线），写入失败不影响目录刷新与模型配置。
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

## 文件与数据目录

数据目录默认是 `<项目目录>/data`（本仓库默认位于 `Opencode-Router/data`；更准确地说是 `proxy.mjs` 所在目录下的 `data`），可用 `OPENCODE_DATA_DIR` 覆盖；相对路径按 `proxy.mjs` 所在目录解析。`OPENCODE_SESSION_FILE` 相对路径同样按该目录解析。

| 路径 | 内容与行为 |
| --- | --- |
| `<数据目录>/config.json` | 持久化配置：`version`、`upstream`、`keys`、`models`、`freePolicy`。首次启动自动创建并生成虚拟密钥；通过同目录临时文件 + 重命名原子写入；支持平台上以 `0600` 模式创建。读取失败/非法 JSON/非对象时启动失败且不覆盖文件；缺失字段会用默认值补齐并写回；缺失虚拟密钥字段时会补生成新密钥 |
| `<数据目录>/models.json` | 规范化模型目录缓存 `{ fetchedAt, models }`；首次成功刷新后创建；原子写入；读取/解析失败不致命，会在状态中报告 `catalogError` 且不覆写；拉取失败保留旧缓存 |
| `<数据目录>/free-model-notices.json` | 新免费模型发现状态 `{ version: 1, initialized, seen: [模型ID], pending: [模型ID] }`；首次成功刷新后创建；原子写入；只保存模型 ID，不保存请求/响应内容或密钥；损坏/写入失败按未初始化/尽力而为处理 |
| `<数据目录>/model-availability.json` | 学习到的免费模型地区/训练许可不可用标记：`{ version: 1, unavailable: { "<模型ID>": { reason: "region" \| "training", status: 403, detectedAt } } }`；首次标记时创建，原子写入；只保存原因/状态/时间，不保存错误体或密钥。缺失/损坏按空状态启动（下次写入会覆盖坏文件），写入失败不影响请求与内存状态；手动清除或直接调用成功时同步移除条目 |
| `<数据目录>/calls.jsonl` | 每行一条调用记录 JSON；首次记录调用时创建；追加写入；默认不截断（嵌入方可选 `maxRecords` / `maxBytes` 重写）；启动读取全部合法行，坏行跳过 |
| `<数据目录>/token-usage.json` | 跨重启累计 Token 用量账本：`{ version, free, paid, byModel }`，桶与模型行含 `calls`、`inputTokens`、`outputTokens`、`totalTokens` 以及缓存字段 `cacheReadTokens`、`cacheWriteTokens`、`cacheInputTokens`、`cacheCalls`（旧版账本缺少缓存字段时按 0 载入，不进入命中率分母）；首次记录调用时创建（或从没有账本的旧数据启动时由当前调用记录初始化）；每次记录后原子写入；写入失败不影响请求与内存累计；账本损坏/缺失时按当前调用记录重建 |
| `<数据目录>/go-usage-history.json` | 月度 Go 套餐额度采样历史：`{ version: 1, resetsAt, samples: [{ at, percent }] }`；首次成功获取 Go 额度时创建，后台按小时轮询（控制台关闭也采样），每个当前周期每小时最多追加一条、最多保留 3200 条，`resetsAt` 变化（新周期）时清空旧周期；API 响应会把历史下采样到最多 240 个点并并入当前实时点。只含时间戳与已用百分比，不含密钥或请求内容；原子写入（支持平台 `0600`），损坏/缺失按空历史处理，写入失败不影响额度接口与预测 |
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
- `go-usage-history.json` 只保存月度额度百分比和时间戳，不保存上游 Key、虚拟密钥、请求/响应内容；它仍位于 `data/` 下，请与整个数据目录一起保护，不要提交。
- 项目 `.gitignore` 忽略 `data/`、`node_modules/`、`test/`、`.uiux-review/`、`.tmp-*`、日志和本地 `.env` 文件，避免把本地配置/密钥或本地测试文件误加入版本控制。
- 删除数据目录会重置为全新状态：下次启动生成新虚拟密钥、重新拉取目录、调用历史与月度额度采样历史清空（默认会话也会重新生成）。
- 调用记录中不会保存请求/响应体、请求头、Authorization 值或查询串；调用记录只含白名单元数据。数据目录中的 `config.json` 仍会保存配置里的虚拟密钥和（若通过控制台保存的）上游 Key。
