# 架构与本地开发

> 本页覆盖项目架构、功能清单、请求流程与本地开发说明。快速上手请看 [README](../README.md)。

## 功能简介与架构

```text
客户端（虚拟密钥 / 上游 Key）
        │  HTTP（不支持 WebSocket）
        ▼
  proxy.mjs 本地网关（默认 127.0.0.1:8787）
├─ /admin 及 /admin/*  → 控制台 HTML + 管理 API（默认仅回环访问；OPENCODE_ADMIN_ALLOW_LAN=1 可开放私有局域网；不记录调用）
   ├─ 其他路径 → 本地鉴权 → 付费/免费模型策略（后端保留旧版直连兼容）→ OpenCode Go 上游
   └─ data/    → config.json、models.json、free-model-notices.json、model-availability.json、calls.jsonl、token-usage.json、session-id
```

核心能力：

| 能力 | 说明 |
| --- | --- |
| 双虚拟密钥 | `opg_normal_<32位十六进制>` 与 `opg_free_<32位十六进制>`，首次启动自动生成；虚拟密钥只用于本地鉴权，转发前会被剥离，上游只收到生效的上游 Key |
| 付费密钥 | 生成请求只使用已启用模型，未启用时回退到默认模型；非生成请求透明透传；默认模型为空或不可用时返回 `503 normal_model_not_configured` |
| 免费密钥 | 从目录自动发现零成本对话模型，按控制台手动顺序依次尝试；402/403/404/429 冷却并换下一个（403 若明确为地区限制或训练许可问题则持久标记该模型不可用，`auto` 跳过），5xx 换下一个但不长冷却；候选返回 2xx 后连续静默超过首个输出静默超时窗口才会中止当前尝试并进入冷却（任何 `role`/`: keep-alive` 心跳都会重置计时；`auto` 换下一个，直接指定模型返回 `504 upstream_timeout`）；全部冷却返回 429，全部不可用返回 503，全部首个输出超时返回 504，没有可用模型返回 503 |
| 旧版直连（仅后端兼容） | 客户端直接携带当前生效的上游 Key 时，所有路径原样转发、不应用付费/免费模型策略；仅作为旧客户端迁移通道保留，控制台不提供入口、筛选项与“旧版直连”文案，调用记录按付费展示 |
| 会话头 | 每个转发到上游的请求都带非空 `x-opencode-session`；客户端自带合法值会保留，否则按来源回退或使用持久化默认会话 |
| 流式转发 | 响应字节按到达顺序流式转发；免费模式在收到首个有效输出前暂不向客户端提交 2xx 响应头（SSE 的 role-only/空增量/心跳/注释会先缓冲），以便首个输出超时后换路；一旦开始向客户端发送响应头/已缓冲片段，后续不再重试 |
| 调用统计 | 只记录调用元数据（不含请求/响应体、密钥、Authorization、查询串）；Token、费用与缓存命中/写入只取自上游返回的元数据，不按目录价格估算；缓存字段兼容 OpenCode `opencode.tokens` 与各协议原生字段，旧记录缺失时保持 `null` 且不进入命中率分母 |
| 中文控制台 | 概览、Token 用量、调用记录、模型路由、密钥与设置五个页面，深色控制台风格，移动端可用 |
| 本地持久化 | 配置、模型目录缓存（含 `go` 权限标记）、学习到的地区/训练许可不可用标记、调用记录、累计 Token 用量、默认会话 ID 均在数据目录中；调用记录默认全量保存在内存 + JSONL（无保留上限） |

一次网关请求的大致流程：

1. `/admin` 或 `/admin/*` 先按管理端访问控制处理，不经过网关鉴权，也不写入调用记录。
2. 其他请求先做本地鉴权：虚拟密钥 → `normal` / `free`；当前生效的上游 Key → `legacy`；否则 `401 proxy_auth_failed`。
3. 识别是否为受支持的生成端点（见[请求端点与错误响应](api.md#请求端点与错误响应)）。付费/免费密钥的模型生成请求会缓冲并解析 JSON 请求体（上限 64 MiB），再规划模型；付费密钥按付费模型策略选择目标；免费密钥在 `model` 为 `auto` 时按免费队列顺序尝试并故障转移，为已启用的免费模型时只直接调用该模型，其他模型返回 `400 free_model_not_allowed`。
4. 除 Gemini 模型段替换外不改写路径；JSON 请求体只改写 `model`。付费密钥的非生成请求与旧版直连请求透明转发；免费密钥只允许生成端点、只读 `GET /v1/models` 和只读 `GET /openai/v1/models`（后者本地返回当前启用的免费队列模型与 `auto` 自动路由入口，供客户端「获取可用模型」）。
5. 响应状态、响应头（逐跳头除外）和响应体原样流式转发；同时旁路解析 usage 元数据，并在调用完成/失败后写入一条调用记录。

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
| `src/usage.mjs` | JSON/SSE usage、缓存命中/写入、费用与 billing source 旁路提取；输入 Token 按缓存信息归一化为总输入 |
| `src/calls.mjs` | 调用记录（默认全量）、JSONL 追加 / 可选重写、筛选、24h 与累计缓存统计 |
| `src/free-model-notices.mjs` | 新免费模型发现的已见基线与待确认列表持久化（`free-model-notices.json`） |
| `src/admin.mjs` | 管理 API 与单文件控制台托管、状态组装、输入校验 |
| `src/go-usage.mjs` | Go 月度额度周期计算、每小时采样持久化（`go-usage-history.json`）与按当前速度的到期预测 |
| `src/proxy.mjs` | HTTP 服务器：管理端分发、鉴权、路由、上游尝试与故障转移、流式转发、错误响应、调用记录 |
| `src/session.mjs` | `x-opencode-session` 来源解析与默认会话持久化 |
| `public/admin.html` | 自包含中文控制台（内联 CSS/JS/SVG） |
| `docs/` | 配置、API、运维与开发文档；入口见 [README](../README.md) |
| `test/` | 仅本地保留的测试与夹具；不随公开仓库发布 |
