# 客户端接入与 API

> 本页覆盖客户端身份与虚拟密钥、Base URL、请求端点、错误响应、诊断响应头和管理 API。快速上手请看 [README](../README.md)。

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

代理不重写客户端拼接的相对路径，只按“上游 Base URL + 请求路径”转发。请按下表把 Base URL 指向运行网关的设备（以下假设默认端口 8787；同一台机器使用 `127.0.0.1`）：

| 客户端使用的 API | 上游原本的 Base URL | 指向本地网关 |
| --- | --- | --- |
| OpenAI Chat Completions / Responses | `https://opencode.ai/inference/go/openai/v1` | `http://127.0.0.1:8787/openai/v1` |
| Anthropic Messages | `https://opencode.ai/inference/go/anthropic` | `http://127.0.0.1:8787/anthropic` |
| Gemini | `https://opencode.ai/inference/go/google` | `http://127.0.0.1:8787/google` |
| 模型列表 | `https://opencode.ai/inference/go/v1/models` | `http://127.0.0.1:8787/v1/models` |

局域网其他设备访问时，把上表「指向本地网关」中的 `127.0.0.1` 换成运行网关设备的局域网 IP。控制台「密钥与设置 → 客户端接入」会自动检测并显示当前局域网 IP、网卡和对应的局域网 Base URL，无需手动查询；换网络或重启后以页面显示为准。局域网设备接入需要网关监听 `0.0.0.0`（`OPENCODE_PROXY_HOST=0.0.0.0`），并让系统防火墙放行 8787 端口；如需从局域网访问控制台，再设置 `OPENCODE_ADMIN_ALLOW_LAN=1`。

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

响应头 `x-opencode-proxy-model` 是最终实际使用的免费模型，`x-opencode-proxy-attempts` 是实际向上游尝试的次数。`auto` 模式下若队列首个模型返回 402/403/404/429 或 5xx，会继续尝试下一候选；候选返回 2xx 后若连续静默超过首个输出静默超时窗口仍没有有效输出，也会中止当前尝试并换下一个候选，客户端只会看到最终结果；尝试链可在控制台「调用记录」中展开查看。直接指定单个免费模型时没有故障转移：失败响应原样中继；若返回 2xx 后连续静默超过首个输出静默超时窗口仍没有有效输出，返回 `504 upstream_timeout`（代理错误 JSON）而不切换模型；直接调用不受该模型已有冷却或地区/训练许可不可用标记拦截（本次仍会尝试上游），成功会清除该模型的冷却/降级状态与不可用标记，失败仍会按规则更新状态供后续 `auto` 参考。若 403 响应体明确指向地区限制（如 `RegionError`）或训练许可，代理会把该模型标记为不可用并持久化，后续 `auto` 会跳过它，直到手动清除或直接调用成功。`auto` 模式下：没有启用的免费模型返回 `503 no_free_models`；至少一个启用模型仍在冷却且没有其他可选候选时返回 `429 free_models_cooling`（带 `Retry-After`）；没有冷却候选但存在已标记不可用的启用模型时返回 `503 free_models_unavailable`；全部候选都首个输出超时且没有可中继的错误响应时返回 `504 upstream_timeout`。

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
- 请求体/响应头没有上游超时：`http.request` 未设置超时，卡住的上游（包括等待响应头、卡住的可重试错误响应体）会一直占用请求；免费模式仅在收到 2xx 响应头后有首个输出超时（见[限制与注意事项](operations.md#限制与注意事项)）。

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
| 504 | `upstream_timeout` | 免费模式收到上游 2xx 响应头后连续静默超过首个输出静默超时窗口仍没有收到有效输出：`auto` 全部候选超时且没有可中继的错误响应，或直接指定的免费模型超时；响应带诊断响应头，`message` 说明首个输出超时 | 是 |
| 500 | `config_unavailable` | 读取/解析当前配置失败 | 否 |
| 500 | `internal_error` | 网关内部未预期异常 | 否 |

其他错误行为：

- 上游返回的非 2xx 响应在付费模式或免费模式的“不重试”分支下，会原样中继状态码、响应头和响应体（不合成 `proxy_error`）；调用记录中 `ok: false`，`error` 记为 `upstream_error: Upstream returned HTTP <状态码>`。这与代理合成的 `502 upstream_unreachable`/`504 upstream_timeout` 不同：前者保留了上游状态码与响应体，后两者状态码固定且响应体为代理 JSON。
- 免费模式所有候选失败/超时后，若至少收到过一个可中继的非 2xx 上游错误响应，则中继最后一次错误响应（状态码、关键响应头、响应体），此时客户端看到的是上游错误体；若没有可中继错误响应但至少一个候选首个输出超时，则合成 `504 upstream_timeout`；只有从未收到任何 HTTP 响应且没有首个输出超时时才合成 `502 upstream_unreachable`。这些规则对 `auto` 的候选链与直接指定免费模型（单候选）都适用。
- 客户端在成功终止 SSE 事件之前中途断开记录 `status: 499`、`ok: false`、`error` 以 `client_aborted` 开头；若关闭前已转发成功终止 SSE 事件，则按完成记录（通常 200、`ok: true`，并带排空期间捕获的 usage），不算客户端中止。响应已开始发送后上游流失败记录原上游状态（或 502）、`ok: false`、`error` 以 `stream_failed` 开头。这些是调用记录状态，不是代理生成的 HTTP 响应。
- `501`（WebSocket Upgrade）是直接写入 socket 的原始响应，不属于上述 JSON 错误格式，也不记录调用。
- 管理端错误的 HTTP 状态与 `code` 见[管理 API 与安全边界](#管理-api-与安全边界)。

## 诊断响应头

仅模型感知的付费/免费生成请求会带以下响应头：

| 响应头 | 值 |
| --- | --- |
| `x-opencode-proxy-attempts` | 实际向上游发起的候选尝试次数。付费模式成功发起上游尝试时为 `1`；免费模式为实际尝试过的候选数（包含连接失败与首个输出超时）；合成的 502/504 也带此头。 |
| `x-opencode-proxy-model` | 最终实际使用的模型：付费模式为目标模型；免费模式为最后一次尝试的候选模型；合成的 502/504 也会带该头。模型 ID 中不可见 ASCII 字符会替换为 `?`。 |

出现范围：

- 付费/免费密钥的生成请求：上游返回 2xx 或原样中继的非 2xx 响应都带；免费模式所有候选失败后中继最后错误响应时也带；未收到任何 HTTP 响应而合成的 502、免费首个输出超时合成的 504 也带。
- **不出现**于：付费/旧版直连的非生成请求、旧版直连生成请求、免费密钥的 `GET /v1/models`、本地校验/策略错误（`400 invalid_json`、`400 invalid_request_body`、`413 request_too_large`、`503 normal_model_not_configured`、`503 no_free_models`、`429 free_models_cooling`、`401`、`403`）以及管理端响应。
- 中继上游响应时，代理会覆盖上游可能返回的同名响应头。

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
- **本地明文存储**：`data/config.json` 以明文保存虚拟密钥和（若通过控制台保存的）上游 API Key；`data/models.json`、`data/free-model-notices.json`、`data/model-availability.json`、`data/calls.jsonl`、`data/token-usage.json`、`data/go-usage-history.json`、`data/session-id` 同样未加密。文件在支持的系统上以 `0600` 模式创建（Windows 不保证同等权限语义）。`go-usage-history.json` 只含月度额度采样时间戳与百分比，`free-model-notices.json` 只含已见与待确认的免费模型 ID，均不含密钥或请求内容。不要将数据目录暴露给不受信任的用户/进程，也不要提交 `data/`；可使用 `OPENCODE_API_KEY` 环境变量避免把上游 Key 写入 `config.json`，但虚拟密钥始终在 `config.json` 中。`.gitignore` 已忽略 `data/` 与 `node_modules/`。

### 管理路由

| 方法与路径 | 说明 |
| --- | --- |
| `GET /admin`、`GET /admin/` | 返回单文件控制台 HTML（带上述 CSP/安全头）。HTML 文件缺失时返回 `500 admin_html_unavailable` |
| `GET /admin/api/state` | 返回完整控制台状态（见下）。无需 CSRF/Origin，需通过管理端访问控制与 Host 校验（默认仅回环；启用 `OPENCODE_ADMIN_ALLOW_LAN` 后含私有局域网） |
| `GET /admin/api/go-usage` | 返回缓存的 Go 套餐用量与月度预测：`{ usage: { rolling, weekly, monthly } \| null, forecast: object \| null, fetchedAt, error }`。上游 `{baseUrl}v1/usage` 最多每小时请求一次（5 秒超时；后台定时采样，控制台关闭也继续，首次请求或缓存过期后的请求会立即采样）：缓存有效期内（1 小时）的页面轮询只返回缓存结果，不重复请求上游；失败结果同样缓存到下一次小时重试。每次真正请求上游时使用当前生效的 Base URL/Key，成功后按当前周期每小时最多写入一条月度采样到 `data/go-usage-history.json`；`PUT /admin/api/upstream` 保存成功会清空缓存，使下一次请求立即按新配置采样。每个窗口含 `{ status, percent, resetsAt }`，`percent` 是已用额度百分比（0–100+）。`forecast`（仅月度有效时非空）为 `{ window: "monthly", asOf, periodStart, resetsAt, usedPercent, projectedPercent, dailyAveragePercent, willExceed, history: [{ at, percent }] }`：`periodStart` 是 `resetsAt` 前一个月的同一 UTC 时间（短月夹到月末），`projectedPercent = usedPercent × 总周期 / 已过时间`（四舍五入 1 位小数），`dailyAveragePercent = usedPercent / 已过天数`（1 位小数），`willExceed` 表示预计达到 100% 及以上；`history` 来自 `data/go-usage-history.json` 的当前周期每小时采样（响应最多下采样到 240 点并含当前实时点）。数据不足、到期时间无效或当前不在周期内时 `forecast: null`。这是 Go 套餐用量百分比，不是美元余额；失败时返回 HTTP 200 且 `usage: null`、`forecast: null`、`error: "Go usage unavailable"`，不返回上游错误体或 Key。无需 CSRF/Origin，仅回环+Host |
| `GET /admin/api/calls` | 查询调用记录，返回 `{ calls, total }`，新到旧。查询参数：`mode`（`normal`/`free`/`legacy`，空=全部）、`status`（`success`/`error`，空=全部）、`q`（在 `requestedModel`、`actualModel`、`pathname` 上忽略大小写搜索）、`limit`（默认 50，限制在 1–200）、`offset`（默认 0）。数组按 `offset`/`limit` 分页，`total` 为匹配总数。每条记录含 `inputTokens`/`outputTokens`/`totalTokens`、`cacheReadTokens`/`cacheWriteTokens` 等字段，口径见 [operations.md](operations.md#调用记录与统计口径) |
| `PUT /admin/api/upstream` | 保存上游配置。请求体：`{ baseUrl?, apiKey?, clearApiKey? }`。`baseUrl` 必须是绝对 `http(s)` URL，且不得包含用户信息（`user:pass@`）、查询串（`?…`）或片段（`#…`）（缺少结尾 `/` 时会补一个）；`apiKey` 为非空可见 ASCII 时更新；`apiKey` 省略/`null`/空白表示保持原 Key 不变；`clearApiKey: true` 清除已保存 Key；同时提供非空 `apiKey` 与 `clearApiKey: true` → `400 invalid_request_body`。被环境变量覆盖的字段不允许修改：`400 env_override_active`。校验失败：`400 invalid_base_url`、`400 invalid_api_key`。成功返回 `{ ok: true, state }` |
| `POST /admin/api/upstream/test` | 用当前生效的上游 Base URL/Key 只读探测 `/v1/models`（15 秒超时），返回 `{ ok: true, state, test: { reachable, status, latencyMs, modelCount, message } }`。不保存表单、不写缓存、不改变 `catalogError`。探测失败仍为 HTTP 200，`test.reachable` 为 `false` |
| `PUT /admin/api/models` | 保存模型配置。请求体必须同时包含四个字段：`normalDefault`（`null` 或模型 ID）、`normalEnabled`（字符串数组，可为空）、`freeModels`（`[{ id, enabled }]` 数组）、`cooldownSeconds`（1–86400 的整数）。校验：`normalEnabled` 中每个 ID 必须是当前目录的 chat 模型且不重复；`normalDefault` 必须是 `null` 或属于 `normalEnabled`；`freeModels` 中每个 ID 必须是当前目录的免费 chat 模型、不重复，且必须恰好包含当前目录中的每个免费 chat 模型一次（顺序即尝试顺序）；`cooldownSeconds` 必须是范围内的整数。任何一项缺失/非法都返回 `400`，不应用部分修改。成功返回 `{ ok: true, state }` |
| `POST /admin/api/models/refresh` | 立即拉取目录并按目录整理模型配置；成功或上游拉取失败都返回 `200 { ok: true, state }`（失败见 `state.models.catalogError`）；成功刷新还会更新 `free-model-notices.json` 并在 `state.models.newFreeModels` 返回新发现的免费对话模型（首次刷新只建立基线，不提示已有模型）；配置存储写入失败时返回 `500 refresh_failed` |
| `POST /admin/api/models/new-free-models/ack` | 确认并清空 `state.models.newFreeModels` 的待确认列表（请求体可为 `{}`，需 CSRF 头）；返回 `200 { ok: true, state }`（`newFreeModels` 为 `[]`）；内部写入失败返回 `500 notice_ack_failed`。提示只用于控制台模型路由页，不发送任何外部通知 |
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
    "newFreeModels": [],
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
    "free": { "calls": 0, "inputTokens": 0, "outputTokens": 0, "totalTokens": 0, "cacheReadTokens": 0, "cacheWriteTokens": 0, "cacheInputTokens": 0, "cacheCalls": 0 },
    "paid": { "calls": 0, "inputTokens": 0, "outputTokens": 0, "totalTokens": 0, "cacheReadTokens": 0, "cacheWriteTokens": 0, "cacheInputTokens": 0, "cacheCalls": 0 },
    "byModel": [
      { "model": "subq-savant-1.4-free", "mode": "free", "calls": 1, "inputTokens": 1200, "outputTokens": 300, "totalTokens": 1500, "cacheReadTokens": 0, "cacheWriteTokens": 0, "cacheInputTokens": 0, "cacheCalls": 0 }
    ]
  },
  "recentCalls": []
}
```

`recentCalls` 为最新的 10 条调用记录。`tokenUsage` 为跨重启累计的免费/付费 Token 账本（见上文「统计口径」）；每个桶与模型行还含 `cacheReadTokens`、`cacheWriteTokens`、`cacheInputTokens`、`cacheCalls`，命中率按 `cacheReadTokens / cacheInputTokens` 计算，仅统计上游返回缓存信息的调用（`cacheCalls` 为这些调用的数量；旧记录/无缓存字段的调用不进入分母）。`stats.last24h` 同样含这四个缓存字段（`hourly` 桶不含）；概览页不展示缓存数据。`runtime.activeRequests` 统计正在处理的网关请求（不含管理端请求）。`runtime.activeCalls` 只列当前活跃的生成类请求（新到旧，不含管理端与付费透传），用于实时 tok/s：`phase` 为 `waiting`（尚未收到上游响应/首 token）或 `streaming`（已开始转发响应）；`outputTokens` 在流式 usage 已出现时取 observed 值，否则为估算值；`estimated` 为 `true` 表示当前 `outputTokens` 包含增量估算；`tokensPerSecond` 从首个输出增量起算（最短按 0.5 秒计，避免首块尖峰），无输出时为 `null`；请求记录完成后该条目立即移除。取值说明：`upstream.baseUrlSource` 为 `env` / `config` / `default`；`upstream.apiKeySource` 为 `env` / `config` / `none`；`freeQueue[].status` 为 `ready` / `cooldown` / `degraded` / `unavailable`；`unavailableReason` 为 `region` / `training` / `null`，`unavailableAt` 为 ISO 时间或 `null`（`unavailable` 条目在重启后由 `model-availability.json` 恢复，`lastError` 为 `Upstream returned HTTP 403`）；`models.catalog[]` 额外含 `training`、`zdr`、`limitedRegions`、`monthlyUsage`（旧缓存缺失时为 `false`/`null`）；`models.catalogError` 为 `null` 或 `{ message, at }`；`models.catalogFetchedAt` 为 ISO 时间或 `null`；`models.newFreeModels` 为新发现、尚未在模型路由页确认的免费对话模型 ID 数组（首次扫描只建立基线，旧模型不会出现；确认后清空）。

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
