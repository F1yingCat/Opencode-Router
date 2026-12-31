# OpenCode Router — OpenCode Go 本地网关与控制台

> 仓库：<https://github.com/F1yingCat/Opencode-Router>

一个零第三方依赖的本地 Node.js 网关：为 OpenCode Go 请求自动补上 `x-opencode-session`，提供双虚拟密钥、付费/免费模型策略、免费队列自动路由与故障转移、调用统计和中文控制台。

- Node.js 22.8+，无第三方依赖、无前端构建步骤。
- 默认监听 `http://127.0.0.1:8787`，控制台位于 `http://127.0.0.1:8787/admin`。
- 默认上游：`https://opencode.ai/inference/go`。
- 代理**不接受匿名请求**：必须使用控制台生成的虚拟密钥（或兼容旧客户端的当前上游 Key）。

## 核心功能

| 功能 | 说明 |
| --- | --- |
| 双虚拟密钥 | 首次启动自动生成 `opg_normal_…`（付费）和 `opg_free_…`（免费）；虚拟密钥只用于本地鉴权，转发前会被剥离 |
| 免费模型队列 | 自动发现零成本对话模型，按控制台中的顺序尝试；遇到限流/错误会冷却并换路；`auto` 自动路由，直接指定模型时不换路 |
| 付费模型策略 | 只使用已启用的付费模型；未启用时回退到默认模型 |
| 排队感知 | SubQ 等免费模型排队时返回的 `role` / `: keep-alive` 心跳会重置静默计时，排队不会因为等待时间长被误判超时或降级 |
| 中文控制台 | 概览、Token 用量、调用记录、模型路由、密钥与设置；单文件 `public/admin.html`，无外部资源 |
| 调用统计 | 只记录调用元数据（不含请求/响应体、密钥、Authorization、查询串），Token 与费用只取上游返回的元数据；同时解析并统计缓存命中 / 写入 Token（OpenCode `opencode.tokens` 及各协议原生缓存字段），旧记录缺少缓存信息时保持 `null` |
| 本地持久化 | 配置、模型目录缓存、不可用标记、调用记录、Token 用量、新免费模型提示状态、月度额度采样历史和默认会话都保存在 `data/` |
| 额度预测 | Go 套餐额度卡片在三个环形进度下展示月度用量历史曲线、按当前速度推算的续费日预测线、100% 月度上限虚线、日均用量与预计达到百分比；预计超出上限时转为警示色。后台每小时最多采样一次上游额度（控制台关闭时也采样），页面每 60 秒读取缓存 |

> 更完整的架构、请求流程和功能清单见 [docs/development.md](docs/development.md)。

## 快速开始

环境要求：Node.js 22.8 或更高版本，不需要安装依赖或构建。

```powershell
git clone https://github.com/F1yingCat/Opencode-Router.git
cd Opencode-Router
node proxy.mjs
```

Windows 也可以直接双击项目里的 `start-proxy.cmd`，或运行 `npm start`。

启动后：

1. 打开控制台：`http://127.0.0.1:8787/admin`
2. 进入「密钥与设置」，填写「上游 API Key」并保存；也可以启动前设置环境变量 `OPENCODE_API_KEY`。
3. 在「模型路由」检查付费模型和免费模型队列（首次刷新目录后自动填充免费模型）。
4. 在「密钥与设置」复制付费/免费虚拟密钥，配置到客户端（见下节）。

首次启动会自动创建 `data/` 目录和以下文件，不需要提前准备：

- `data/config.json`：首次生成的虚拟密钥、上游配置和模型配置（**包含明文密钥，不要提交或公开**）
- `data/session-id`：默认会话 ID
- `data/models.json`：模型目录缓存
- `data/free-model-notices.json`：新免费模型发现状态（已见模型与未读提示，只含模型 ID 和待确认列表）
- `data/go-usage-history.json`：月度额度采样历史（首次成功获取 Go 套餐额度后生成，后台每小时最多追加一条，用于预测图；只含时间戳和已用百分比，不含密钥）

默认值：

| 项目 | 默认值 |
| --- | --- |
| 监听地址 | `http://127.0.0.1:8787` |
| 控制台 | `http://127.0.0.1:8787/admin` |
| 上游根地址 | `https://opencode.ai/inference/go` |
| 数据目录 | `<项目目录>/data`（可用 `OPENCODE_DATA_DIR` 覆盖） |
| 默认付费模型 | `deepseek-v4.1-flash` |
| 免费模型冷却 | 600 秒 |
| 免费队列首个输出静默超时 | auto 首次 230 秒、auto 换路 50 秒、直接指定 270 秒 |

完整环境变量、数据目录和模型策略见 [docs/configuration.md](docs/configuration.md)。

## 客户端接入

在控制台「密钥与设置」复制虚拟密钥。客户端 Base URL 按使用协议指向运行网关的设备（默认端口 8787）：

| 客户端使用的 API | 本机 Base URL |
| --- | --- |
| OpenAI Chat Completions / Responses | `http://127.0.0.1:8787/openai/v1` |
| Anthropic Messages | `http://127.0.0.1:8787/anthropic` |
| Gemini | `http://127.0.0.1:8787/google` |
| 模型列表 | `http://127.0.0.1:8787/v1/models` |

局域网其他设备访问时，把地址中的 `127.0.0.1` 换成运行网关设备的局域网 IP。控制台「密钥与设置 → 客户端接入」会自动检测并显示本机局域网 IP、网卡和可直接使用的局域网 Base URL，无需手动查询；换网络或重启后以页面显示为准。局域网设备接入需要网关监听 `0.0.0.0`（启动前设置 `OPENCODE_PROXY_HOST=0.0.0.0`），并让系统防火墙放行 8787 端口；如需从局域网访问控制台，再设置 `OPENCODE_ADMIN_ALLOW_LAN=1`。

OpenAI 兼容客户端还可以请求 `GET /openai/v1/models`：使用免费密钥时，网关返回本地免费模型列表和 `auto`，方便支持“获取可用模型”的客户端自动发现。

最小调用示例：

```powershell
$free = 'opg_free_<32位十六进制>'

@'
{"model":"auto","stream":false,"messages":[{"role":"user","content":"Say hi"}]}
'@ | Set-Content -Encoding ascii body.json

curl.exe http://127.0.0.1:8787/openai/v1/chat/completions `
  -H "Authorization: Bearer $free" `
  -H "Content-Type: application/json" `
  --data-binary "@body.json"
```

客户端身份、会话头优先级、完整 curl 示例和旧版直连兼容见 [docs/api.md](docs/api.md)。

## 免费、付费与 auto

- **付费密钥**（`opg_normal_…`）：生成请求使用已启用的付费模型；未启用时回退到默认模型；非生成请求透明透传。
- **免费密钥**（`opg_free_…`）：只允许生成端点、`GET /v1/models` 和 `GET /openai/v1/models`。`model` 填 `auto` 时按免费队列顺序自动尝试与故障转移；填已启用的免费模型 ID 时只直接调用该模型。
- **旧版直连**（仅后端兼容）：客户端直接携带当前生效的上游 API Key 时透明转发，不应用模型策略；新客户端应使用虚拟密钥。

免费模型的冷却、`auto` 故障转移、排队心跳、静默超时和诊断响应头见 [docs/configuration.md](docs/configuration.md)。

## 控制台

打开 `http://127.0.0.1:8787/admin`。默认只允许回环访问；需要在局域网管理时，启动前设置 `OPENCODE_ADMIN_ALLOW_LAN=1`，再用 `http://<本机局域网IP>:8787/admin` 访问。管理端**没有登录密码**，只应在可信环境中使用。

页面包括：

- **概览**：近 24 小时 KPI、免费/付费 Token 对比、趋势、Go 套餐额度（含月度用量与预测曲线）、模型分布和运行状态。
- **Token 用量**：免费/付费累计用量与按模型明细，含累计缓存命中 Token 与命中率。
- **调用记录**：按模式、结果、模型和路径筛选，查看尝试链与错误详情（仅元数据）；「缓存命中」列显示命中 Token、命中率与写入量，展开详情可查看命中 / 写入 / 命中率，旧记录显示「未上报」。
- **模型路由**：刷新目录、配置付费模型、调整免费队列顺序和启用状态、冷却状态；扫描发现新的免费对话模型时，仅在本页提示（顶部细提示条 + 标签小圆点 + 免费队列「新」标记），不会弹 toast 或发送站外通知。
- **密钥与设置**：管理上游 Key、虚拟密钥、冷却时长，测试连接；「客户端接入」自动检测并显示本机局域网 IP 与局域网 Base URL。

完整行为说明见 [docs/operations.md](docs/operations.md)。

## 常用环境变量

| 变量 | 默认值 | 作用 |
| --- | --- | --- |
| `OPENCODE_PROXY_HOST` | `127.0.0.1` | 监听地址；设为 `0.0.0.0` 允许局域网使用代理 |
| `OPENCODE_PROXY_PORT` | `8787` | 监听端口 |
| `OPENCODE_ADMIN_ALLOW_LAN` | 未设置 | 设为 `1` 允许私有局域网访问管理端（无密码，谨慎使用） |
| `OPENCODE_UPSTREAM` | `https://opencode.ai/inference/go/` | 上游根地址 |
| `OPENCODE_API_KEY` | 未设置 | 上游 API Key，优先级高于控制台保存的值 |
| `OPENCODE_DATA_DIR` | `<项目目录>/data` | 数据目录（配置、日志、缓存） |
| `OPENCODE_SESSION_ID` | 未设置 | 默认 `x-opencode-session`，不设置则使用 `data/session-id` |

完整变量说明和 PowerShell 示例见 [docs/configuration.md](docs/configuration.md)。

## 安全提示

- 默认只监听回环地址；开启 `OPENCODE_PROXY_HOST=0.0.0.0` 或 `OPENCODE_ADMIN_ALLOW_LAN=1` 前，确认所在网络可信。
- 管理端无登录、无 TLS、无限流；启用局域网管理后，同网段设备可读取完整虚拟密钥并修改配置。
- `data/` 中的 `config.json` 包含虚拟密钥和可能的上游 Key；`calls.jsonl` 包含调用元数据。不要提交、公开或共享 `data/`。
- 怀疑虚拟密钥泄露时，在控制台重新生成；怀疑上游 Key 泄露时，到上游控制台轮换并更新配置。
- 更多边界、迁移和安全清单见 [docs/operations.md](docs/operations.md)。

## 文档

| 文档 | 内容 |
| --- | --- |
| [docs/configuration.md](docs/configuration.md) | 环境变量、付费/免费模型策略、免费队列与故障转移、数据目录和 `config.json` |
| [docs/api.md](docs/api.md) | 客户端身份、虚拟密钥、会话头、Base URL、curl 示例、请求端点、错误响应、诊断头、管理 API |
| [docs/operations.md](docs/operations.md) | 控制台行为、调用记录与统计、限制与注意事项、迁移、安全边界与清单 |
| [docs/development.md](docs/development.md) | 功能与架构、请求流程、项目结构、本地开发说明 |

## 本地开发

公开仓库不包含 `test/` 目录；测试文件和夹具只保留在开发者本地，并由 `.gitignore` 忽略。如果你本地有 `test/`，可在项目目录运行：

```powershell
node --test --test-isolation=none
```

测试使用临时数据目录和本地 mock 上游，不访问外部网络，也不需要真实 API Key。详见 [docs/development.md](docs/development.md)。
