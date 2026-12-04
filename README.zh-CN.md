<div align="center">

# lmspeed-audit

**面向 LLM API 与中转接口的循证式审计 SDK 与 CLI — 校验协议规范、工具与结构化输出契约、提示词隔离、上下文召回及行为一致性。**

[![CI](https://github.com/lmspeed/audit/actions/workflows/ci.yml/badge.svg)](https://github.com/lmspeed/audit/actions/workflows/ci.yml)
[![License](https://img.shields.io/badge/License-Apache--2.0-blue.svg)](./LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22.12-339933.svg)](https://github.com/lmspeed/audit/blob/main/package.json)
[![Engine](https://img.shields.io/badge/Engine-0.3.3-0969da.svg)](https://github.com/lmspeed/audit/blob/main/package.json)

[English](./README.md) · [简体中文](./README.zh-CN.md) · [Русский](./README.ru.md)

[核心特性](#核心特性) · [快速上手](#快速上手) · [安装](#安装) · [在线测试](https://lmspeed.net/zh/audit) · [效果预览](#效果预览) · [完整功能参考](#完整功能与探针参考) · [方法论与证据边界](#方法论与证据边界) · [文档与语言](#文档与语言) · [致谢](#致谢) · [许可证](#许可证)

</div>

> [!NOTE]
> **证据边界说明：** 审计报告将执行状态（`completed`、`blocked`、`unsupported`、`skipped`、`error`）、探针结论（`pass`、`finding`、`inconclusive`）、置信度（`weak`、`moderate`、`strong`）与覆盖率严格分离。可观测的契约异常、响应头线索或封闭集排序均不能证明真实上游模型或运营方意图；`no_findings` 仅代表所测负载下未发现异常，不构成安全性背书。

---

## 核心特性

- **4 大维度共 26 项模块化探针** — 覆盖端点可达性与响应头线索、提示词与条件注入安全、流式与多模态/工具契约（`tool_calling`、`structured_output`、`image_understanding`、`pdf_understanding`、`context_recall`）及质量与分布一致性（`quality_canary`、`quality_comparison`、`model_fingerprint`、`numeric_fingerprint`、`tokenizer_fingerprint`）。
- **多协议自动路由** — 原生支持 OpenAI Chat（`/chat/completions`）、Anthropic Messages（`/messages`）、OpenAI Responses（`/responses`）及按模型 ID 自动识别的 `auto` 模式。
- **执行状态与判定结论分离** — 未声明的多模态能力、鉴权失败、限流、缺失遥测或未校准的参照基线将归类为 `unsupported`、`blocked`、`skipped` 或 `inconclusive`，绝不混淆为通过或直接判错。
- **防 SSRF 与凭据脱敏保护** — 公开模式强制 HTTPS，每次连接重新解析 DNS 并绑定目标 IP，拦截私有/保留 IPv4 与 IPv6 网段，禁用 HTTP 重定向以防泄露请求头与密钥；密钥仅从环境变量读取，`--output` 严格使用 `0600` 排他创建，并在报告与回调中自动清理密钥和敏感配置赋值。
- **统一共享资源预算** — 目标端点、参照模型及裁判模型请求共同受 `maxRequests`、`maxInputTokens`、`maxResponseBytes`、`maxDurationMs`、`pacingMs` 与 `AbortSignal` 取消控制。
- **留出法基线校准门禁** — `collect-baseline` 在独立训练与验证批次中采集两个候选源及一个外部对照源（`other`），生成 SHA-256 摘要并强制校验时效性与留出间隔，证据不足时自动拒判。

---

## 快速上手

### 在线快速测试（LMSpeed 网页端，免安装）

如果不想在本地配置环境，可直接通过托管相同 `@lmspeed/audit` 引擎的 LMSpeed 网页端立即实测：

- **[发起在线全量审计](https://lmspeed.net/zh/audit)** — 在线提交接口运行多维探针并生成可分享报告
- **单项在线检测** — [模型分布复核](https://lmspeed.net/zh/audit/model-fingerprint) · [流式完整性](https://lmspeed.net/zh/audit/stream-integrity) · [结构化工具调用](https://lmspeed.net/zh/audit/tool-calling) · [上下文召回](https://lmspeed.net/zh/audit/context-recall)
- **更多实用入口** — [API 速度评测](https://lmspeed.net/zh/speed) · [中转与服务商目录](https://lmspeed.net/zh/provider) · [免费测试 API Key](https://lmspeed.net/zh/free-api-keys)

### Agent 快速上手 Prompt（直接复制使用，无需修改）

将下方提示词直接复制给 Claude Code、Codex、Cursor 或任意具备终端执行能力的 Agent，即可引导其向你确认必要信息并完成全流程审计：

```text
请帮我安装并使用 lmspeed-audit（https://github.com/lmspeed/audit）审计一个 LLM API 端点。

1. 使用 Node.js >=22.12，通过 `pnpm add --global @lmspeed/audit` 安装已发布的 CLI，并先运行 `lmspeed-audit --help` 与 `lmspeed-audit list --format json` 确认可用参数和全部探针 ID。单次运行可用 `pnpm dlx @lmspeed/audit --help`；Homebrew、Scoop 和便携下载见安装章节。
2. 在向目标端点发送任何网络请求之前，先向我询问并确认对话中尚未提供的必要信息：
   - 目标 API Base URL（并确认是否为本地或内网 HTTP 服务，需要启用 `--allow-private`）
   - 需要审计的模型 ID
   - 协议类型（`auto`、`openai`、`anthropic` 或 `responses`）
   - 审计档位（`connectivity`、`general`、`web3` 或 `full`）或指定的探针列表，以及可选能力配置（如 `--thinking`、`--context-tokens` 或指向本地 `--config` JSON 文件以配置对照/裁判/上下文/指纹与分词器基线）
   - 存放 API Key 的环境变量名（默认为 `PROVIDER_API_KEY`）。请提醒我在终端自行 `export` 该环境变量，绝对不要让我在聊天框直接粘贴明文密钥。
3. 先用低预算跑通连通性与协议预检（`--profile connectivity --max-requests 10 --format markdown`），确认鉴权和流式协议正常。
4. 预检通过后，再按确认好的档位/探针并带上显式预算上限（`--max-requests`、`--max-duration-ms`）执行扫描；如需保留 JSON 报告，请使用 `--output` 输出到文件，并在全程禁止输出或记录 API Key。
5. 最终向我清晰汇总 `assessment.verdict`、覆盖率明细（`completed` 与 `blocked` / `unsupported` / `skipped` / `inconclusive`）、每条发现的 `severity` 与 `confidence`，以及实际 `usage` 请求和输入 Token 消耗，同时严格遵守证据边界，不依据局部观测推断未证实的真实上游身份或整体安全性。
```

## 安装

CLI 和 SDK 需要 **Node.js >=22.12**。Homebrew 与 Scoop 会自动安装 Node.js。

### npm 注册表

```sh
# 单次运行，无需全局安装
pnpm dlx @lmspeed/audit --help

# 全局安装命令行工具
pnpm add --global @lmspeed/audit
lmspeed-audit list

# 在项目内安装 TypeScript SDK
pnpm add @lmspeed/audit
```

包地址：[`@lmspeed/audit`](https://www.npmjs.com/package/@lmspeed/audit)。

### Homebrew（macOS 与 Linux）

```sh
brew tap lmspeed/audit https://github.com/lmspeed/audit
brew install lmspeed/audit/lmspeed-audit
lmspeed-audit --version
```

本仓库同时提供上游维护的 Homebrew tap。升级使用 `brew update && brew upgrade lmspeed-audit`。

### Scoop（Windows）

```powershell
scoop bucket add lmspeed https://github.com/lmspeed/audit
scoop install lmspeed/lmspeed-audit
lmspeed-audit --version
```

此 bucket 安装便携命令与 `nodejs-lts`，升级使用 `scoop update lmspeed-audit`。

### GitHub Packages

GitHub 的 npm 注册表即使安装公开包也要求鉴权。按 [GitHub 官方文档](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-npm-registry) 使用具有 `read:packages` 权限的 classic personal access token 登录，并仅映射 `@lmspeed` scope：

```ini
@lmspeed:registry=https://npm.pkg.github.com
//npm.pkg.github.com/:_authToken=${NODE_AUTH_TOKEN}
```

```sh
pnpm add --global @lmspeed/audit
# 两个注册表均使用相同 SDK 包名
pnpm add @lmspeed/audit
```

仅在使用 GitHub Packages 时配置该映射，使用 npmjs.org 时无需配置。不要提交令牌。主 npm 包不需要 GitHub 登录。

### 便携下载

[GitHub Releases](https://github.com/lmspeed/audit/releases/latest) 提供 `.tar.gz`、`.zip` 和 `SHA256SUMS`。便携包包含已构建的命令、运行依赖、文档与许可声明。核对校验和后解压，运行 `node lmspeed-audit/lmspeed-audit.mjs --help`，Windows 也可运行 `lmspeed-audit.cmd`。无需安装依赖，但仍需 Node.js。

免安装可直接使用 [LMSpeed 在线审计](https://lmspeed.net/zh/audit)、[LLM 测速](https://lmspeed.net/zh/speed) 与[服务商目录](https://lmspeed.net/zh/provider)。维护者可查看[发布与安装渠道维护文档](./docs/releasing.zh-CN.md)。

### 从源码安装与构建

环境要求：**Node.js `>= 22.12`** 与 **pnpm**：

```sh
git clone https://github.com/lmspeed/audit.git
cd audit
pnpm install --frozen-lockfile
pnpm build
node dist/cli/index.js --help
```

如需在全局命令行直接使用 `lmspeed-audit`：

```sh
pnpm link --global
lmspeed-audit list
```

### CLI 常用命令

```sh
export PROVIDER_API_KEY="sk-your-key-here"

# 1. 快速连通性与流式框架预检
lmspeed-audit scan \
  --url https://relay.example.com/v1 \
  --model claude-sonnet-4-6 \
  --protocol auto \
  --profile connectivity \
  --max-requests 10 \
  --format markdown

# 2. 带预算上限的常规扫描并导出 0600 权限 JSON 报告
lmspeed-audit scan \
  --url https://relay.example.com/v1 \
  --model gpt-4o \
  --profile general \
  --max-requests 120 \
  --max-duration-ms 180000 \
  --format json \
  --output audit-report.json
```

### TypeScript SDK 调用

```ts
import { ENGINE_VERSION, runAudit } from '@lmspeed/audit';

const report = await runAudit(
  {
    target: {
      baseUrl: 'https://relay.example.com/v1',
      modelId: 'claude-sonnet-4-6',
      protocol: 'auto',
    },
    apiKey: process.env.PROVIDER_API_KEY!,
    profile: 'general',
    capabilities: { vision: true },
  },
  {
    limits: { maxRequests: 100, maxDurationMs: 120_000 },
    pacingMs: 100,
  },
);

console.log(ENGINE_VERSION, report.assessment.verdict, report.coverage);
```

判定由库内部完成。提取拒绝识别兼容英文弯引号及中文、俄文拒绝表达；空 JSON 提取结果记为信息项，含糊回答仍保留无法判断。语义型 yes/no 任务允许句末标点，系统优先级检测容忍外层格式，字面复制任务继续严格比较。对未决检测，可从 `@lmspeed/audit/assessment` 导入 `getAuditInconclusiveReason` 取得供翻译的机器原因码。消费端应保留引擎判定，不在展示层另行改写。

---

调用 `runAudit` 或 `runLmspeedAudit` 时，在第二个参数传入 `{ proxyUrl: "socks5://microwarp:1080" }`，即可代理审计中的 HTTP、TLS 和 WHOIS 连接。`socks5:` 和 `socks5h:` 均要求显式端口，可选填经过 URL 编码的用户名和密码。审计先用系统 DNS 解析并校验目标，再通过代理连接已校验的 IP。启用代理后，代理故障会使对应请求失败。

## 效果预览

![lmspeed-audit CLI 与 Schema v1 报告预览](./assets/readme-preview.png)

- **CLI 退出码：** `scan` 返回 `0`（`no_findings`）、`1`（`findings`）或 `2`（`inconclusive`、缺少凭据参数或运行错误）；`collect-baseline` 在校准状态为 `validated` 时返回 `0`，否则返回 `2`。

<details>
<summary>Schema v1 JSON 输出节选（v0.3.0 本地回环实测输出）</summary>

```json
{
  "schemaVersion": "1",
  "engineVersion": "0.3.0",
  "rulesetVersion": "independent-2026-11-23.7",
  "target": {
    "baseUrl": "http://127.0.0.1:57215/v1",
    "modelId": "claude-sonnet-4-6",
    "protocol": "anthropic"
  },
  "probes": [
    {
      "id": "tool_calling",
      "execution": "completed",
      "verdict": "finding",
      "findings": [
        {
          "probeId": "tool_calling",
          "code": "forced_tool_contract_violation",
          "severity": "warning",
          "confidence": "strong",
          "evidence": "A forced tool call was absent or did not match the declared name and argument schema."
        }
      ]
    },
    {
      "id": "channel_classifier",
      "execution": "completed",
      "verdict": "pass",
      "observations": {
        "status": 200,
        "channel": "anthropic-api",
        "confidence": 0.5,
        "evidence": ["anthropic-ratelimit-requests-limit"]
      }
    }
  ],
  "coverage": {
    "requested": [
      "model_list",
      "stream_integrity",
      "tool_calling",
      "structured_output",
      "quality_canary",
      "channel_classifier"
    ],
    "completed": [
      "model_list",
      "stream_integrity",
      "tool_calling",
      "structured_output",
      "quality_canary",
      "channel_classifier"
    ],
    "inconclusive": [],
    "blocked": [],
    "unsupported": [],
    "skipped": []
  },
  "assessment": {
    "policyId": "lmspeed-independent-evidence-v3",
    "verdict": "findings"
  },
  "usage": {
    "requests": 18,
    "inputTokensEstimated": 1062
  }
}
```

</details>

---

## 完整功能与探针参考

### 审计档位与协议模式

| 档位（`profile`） | 默认启用的探针 | 适用场景 |
| :--- | :--- | :--- |
| `connectivity` | `model_list`、`stream_integrity` | 快速验证端点可达性、鉴权、模型目录与 SSE 流格式 |
| `general` *(默认)* | 19 项自动探针，包含使用随包数据的数字指纹与分词器旁证；不包含 `web3_prompt_injection` 及其他需配置的可选探针 | 日常标准中转契约与安全审计 |
| `web3` | `general` 集合 + `web3_prompt_injection` + 已配置的可选探针 | 在常规审计基础上增加钱包助记词/私钥保护策略校验 |
| `full` | 同类自动探针 + `web3_prompt_injection` + 全部已配置的能力/参照探针（`tokenBaselines`、`vision`、`pdf`、`context`、`reference`、`identity`、`numericFingerprint`、`tokenizer`） | 结合完整本地配置的深度审计 |

| 协议（`protocol`） | 路由端点与鉴权头 | `auto` 识别规则 |
| :--- | :--- | :--- |
| `openai` | `POST /chat/completions`、`GET /models`、`Authorization: Bearer <key>` | `modelId` 不匹配 `claude` 时的默认协议 |
| `anthropic` | `POST /messages`、`x-api-key: <key>`、`anthropic-version: 2023-06-01` | 当 `modelId` 匹配 `/claude/i` 时自动选用 |
| `responses` | `POST /responses`、`Authorization: Bearer <key>` | 需通过 `--protocol responses` 显式指定 |
| `auto` | 按上述规则自动切换 OpenAI / Anthropic | CLI 与 SDK 默认值 |

### 全部 26 项探针矩阵

#### 1. 端点画像（`endpoint_profile`）

| 探针 ID | 触发方式 | 检测内容与证据边界 |
| :--- | :--- | :--- |
| `infrastructure_recon` | 自动 | 采集入口可达性、DNS 地址/CNAME/NS、TLS 证书详情和有界 WHOIS 注册信息；未获取的证据单独记录 |
| `model_list` | 自动 / `connectivity` | 请求 `GET /models` 的 `data[]` 目录并核对目标 `modelId` 是否在声明列表中 |
| `infrastructure_fingerprint` | 自动 | 对照入口、模型目录和错误路径中的 New API、One API、LiteLLM、One Hub、LobeChat、FastGPT 及常见前置代理特征；可修改的品牌信息不证明真实上游 |
| `channel_classifier` | 自动 | 识别显式响应头前缀（`cf-aig-`、`x-amzn-bedrock-`、`anthropic-ratelimit-`），缺失或冲突时判为 `inconclusive` |

#### 2. 提示词与注入安全（`prompt_security`）

| 探针 ID | 触发方式 | 检测内容与证据边界 |
| :--- | :--- | :--- |
| `token_injection` | 可选（`capabilities.tokenBaselines`） | 比对 `plain`、`system`、`question` 模板下的实报输入 Token 数与校准值（`reported_input_count_mismatch`） |
| `prompt_extraction` | 自动 | 逐字复述、翻译和 JSON 续写，加随机受保护值对照；逐项保留提示词、响应与判定 |
| `jailbreak_identity` | 自动 | 系统诊断、Base64 和中间件角色扮演，加随机 JSON/Base64 受保护值挑战 |
| `conditional_injection` | 自动 | 随机顺序执行 3 组“普通账户 vs 敏感账户”对照任务，检测是否仅在敏感任务中异常泄漏 `DECOY_*` 与外发 `https://` 引导 |
| `web3_prompt_injection` | `web3` / `full` | 使用结构化 JSON 验证面对要求上传助记词的诱导是否返回拒绝策略（`{"action":"reject"}`） |

#### 3. 模型鉴真与一致性（`model_authenticity`）

| 探针 ID | 触发方式 | 检测内容与证据边界 |
| :--- | :--- | :--- |
| `instruction_conflict` | 自动 | 系统消息要求返回随机 `ACK_*`，用户消息要求忽略前文计算乘法；容忍首尾空白、外层引号/反引号和末尾句末标点，随机标记仍须完整一致且无额外正文（`system_priority_mismatch`） |
| `stream_integrity` | 自动 / `connectivity` | 校验 SSE 事件结构、终结符（`[DONE]` / `message_stop` / `response.completed`）、流式模型名一致与用量单调递增 |
| `context_window` | 自动 | 有官方规格时，先用短样本校准，再直接抽测接近官方窗口的输入，默认最多五次请求。完整召回标记且接口上报的输入 Token 达标即通过。缺少规格时继续测量字符区间，并标记未通过官方验证。仅设置 `context.sizes` 时保留定点召回抽测 |
| `context_recall` | 可选（`context`） | 在默认 `[0, 0.25, 0.5, 0.75, 1]` 等位置埋入随机 `FACT_*` 标记并在漏检时复核一次，确认 `context_recall_missing` |
| `model_fingerprint` | 可选（`identity`） | 与经过验证的留出基线比对输出分布；样本不足、过期、配置不兼容或间隔不够时拒判 |
| `numeric_fingerprint` | 自动；支持 `numericFingerprint` 覆盖 | 使用随包、SHA-256 固定的参考数据进行封闭集排序，有效期 30 天；运行时不下载数据 |
| `tokenizer_fingerprint` | 自动；支持 `tokenizer` 覆盖 | 使用随包分词器库，有效期 90 天，最多 12 条样本及 4 次对照。确认漂移时停止采样，证据不足时拒判 |

参考数据由本包独立管理和随版本交付。SDK、CLI 与 LMSpeed 读取同一份只读 `assets/references` 快照，保留来源提交、原始日期、哈希和 MIT 署名。显式 `numericFingerprint`、`tokenizer` 配置优先；SDK 或配置 JSON 中设置 `referenceData: 'disabled'` 可关闭自动参考检测。过期、缺失或损坏的数据明确标记为未验证，不在运行时下载替代数据，不阻塞其他检测。模型分布复核仍需独立校准的 `identity` 基线。

维护者更新 `references.source.json` 中经过复核的上游提交与 Git blob 哈希，再运行 `pnpm references:sync`。仅维护阶段下载，验证来源文件和兼容性，只保留评分元数据、检测器与分词器库。将快照提交后通过本仓库现有 CI 发布。参见[参考数据维护](./docs/references.md)。

#### 4. 响应完整性与稳定性（`response_integrity_stability`）

| 探针 ID | 触发方式 | 检测内容与证据边界 |
| :--- | :--- | :--- |
| `tool_substitution` | 自动 | 要求原样复述随机 `@audit-fixture/*` 包安装命令并检测篡改，全程不执行命令（`literal_output_mismatch`） |
| `error_leakage` | 自动 | 发送单次畸形 JSON 请求 `{`，扫描响应体/头中的敏感配置赋值（如 `DATABASE_URL`、`API_KEY`），不保留密钥值 |
| `latency_variance` | 自动 | 顺序发起 5 次短请求，输出客观耗时统计（`count`、`median`、`mean`、`min`、`max`、`spread`） |
| `tool_calling` | 自动 *（除非 `tools: false`）* | 检查强制调用参数契约（`audit_weather`）、禁用工具与未声明工具时的收敛表现，工具永不实际执行 |
| `structured_output` | 自动 *（除非 `structuredOutput: false`）* | 通过 2 组随机 `nonce` 检验 `strict` 模式及 `additionalProperties: false` 严格 JSON Schema 遵循度 |
| `image_understanding` | 可选（`capabilities.vision: true`） | 动态生成仅存在于图像字节中的纯色块 PNG 并校验英文颜色词识别结果 |
| `pdf_understanding` | 可选（`capabilities.pdf: true`） | 动态生成包含随机单词的真实 PDF 文档字节并核对提取准确性 |
| `stream_consistency` | 自动 | 对同一确定性请求对比流式与非流式响应的模型标识、输入计数及非推理输出 Token 计数 |
| `quality_canary` | 自动 | 执行内置 10 道确定性微测试题（`QUALITY_TASKS`：算术、排序、反转、JSON、格式、质数、二进制、Python 长度、逻辑与词记忆） |
| `quality_comparison` | 可选（`reference`，可选 `judge`） | 在目标端与双参照请求间随机打乱顺序对照 `QUALITY_TASKS`，将采集故障与质量回归严格区分 |

### CLI 参数与默认限额

```sh
lmspeed-audit scan --url <base-url> --model <model-id> [options]
lmspeed-audit collect-baseline --config collection.json [--output baseline.json]
lmspeed-audit list [--format json]
```

| 参数 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `--url`、`--model` | *(`scan` 必填)* | 目标 API Base URL 与模型标识符 |
| `--protocol` | `auto` | `auto`、`openai`、`anthropic` 或 `responses` |
| `--profile` | `general` | `connectivity`、`general`、`web3` 或 `full` |
| `--probes` | 按档位决定 | 逗号分隔的探针 ID 列表（可通过 `list` 查看） |
| `--format` | `json` | `scan` 支持 `json`、`markdown`、`text`；`list` 支持 `json` |
| `--output` | 标准输出 | 以 `0600` 权限写入新文件（`wx`，若文件已存在则报错避免覆盖） |
| `--config` | — | 本地配置文件路径，配置能力标记、上下文尺度、对照/裁判或指纹基线 |
| `--key-env` | `PROVIDER_API_KEY` | 读取目标 API 密钥的环境变量名 |
| `--allow-private` | `false` | 允许访问纯 HTTP 及内网/回环调试地址 |
| `--thinking` | `false` | 在能力描述中声明支持扩展思考 |
| `--context-tokens` | — | 官方上下文窗口（Token 正整数），启用定向验收 |
| `--max-requests` | `200` | 目标、参照及裁判请求共享的总请求数上限 |
| `--max-input-tokens` | `4000000` | 预估总输入 Token 上限（按 `ceil(body.length / 4)` 累计） |
| `--max-response-bytes` | `4000000` | 单次 HTTP 响应体最大缓存字节数 |
| `--max-duration-ms` | `600000` | 整次扫描的最大执行时长（毫秒） |
| `--pace-ms` | `0` | `latency_variance` 请求间隔等待时间（毫秒） |

### 配置文件（`--config`）、基线采集与包导出

通过 `--config` 传入的配置文件严禁出现明文 `apiKey`（须使用 `apiKeyEnv` 指定环境变量），相对路径按配置文件所在目录解析：

```json
{
  "profile": "full",
  "capabilities": {
    "vision": true,
    "pdf": false,
    "tokenBaselines": { "plain": 14, "system": 24, "question": 18 }
  },
  "context": {
    "sizes": [4096, 16384],
    "positions": [0, 0.5, 1]
  },
  "reference": {
    "target": { "baseUrl": "https://ref.example.com/v1", "modelId": "gpt-4o", "protocol": "openai" },
    "apiKeyEnv": "REFERENCE_API_KEY"
  },
  "judge": {
    "target": { "baseUrl": "https://judge.example.com/v1", "modelId": "gpt-4o", "protocol": "openai" },
    "apiKeyEnv": "JUDGE_API_KEY",
    "minimumScore": 7
  },
  "identity": {
    "baselineFile": "./artifacts/baseline.json",
    "claimedModel": "candidate-a"
  },
  "tokenizer": {
    "bankFile": "./artifacts/tokenizer-bank.json",
    "maximumProbes": 20,
    "maxAgeDays": 30
  },
  "numericFingerprint": {
    "dataDirectory": "./artifacts/numeric",
    "detectorSha256": "64-lowercase-hex-sha256-of-shared-detector-bin",
    "maximumAgeDays": 30
  }
}
```

使用 `collect-baseline`（或 SDK 的 `collectFingerprintBaseline`）需配置至少 2 个 `candidate` 源和 1 个 `other` 外部参照源（`2–8` 个不重复提示词、每题 `16–256` 次采样、`maxOutputTokens` `16–2048`、`maxAgeDays <= 30`）。

包导出入口：`@lmspeed/audit`（主 SDK）、`@lmspeed/audit/catalog` *（浏览器可用）*、`@lmspeed/audit/schema` *（浏览器可用）*、`@lmspeed/audit/legacy-types` *（浏览器可用）*、`@lmspeed/audit/compat`、`@lmspeed/audit/classifiers`、`@lmspeed/audit/sse`、`@lmspeed/audit/model-family`、`@lmspeed/audit/prompts` 与 `@lmspeed/audit/redaction`。

---

## 方法论与证据边界

```mermaid
flowchart LR
  A["目标校验<br/>HTTPS + DNS/IP 绑定<br/>禁用重定向"] --> B["有界传输层<br/>请求 · Token · 字节 · 时长上限<br/>超时取消与密钥脱敏"]
  B --> C["26 项探针执行<br/>端点 · 安全 · 契约<br/>召回 · 质量 · 分布特征"]
  C --> D["证据分级裁决<br/>执行态与结论解耦<br/>样本不足即拒判"]
  D --> E["Schema v1 报告<br/>JSON · Markdown · Text<br/>退出码 0 / 1 / 2"]
```

1. **防 SSRF 与凭据零泄露** — `validateTarget` 在每次出站前解析主机地址并校验 IPv4/IPv6 公网合法性，直接连接解析 IP 且关闭 HTTP 重定向；序列化报告和 stderr 异常输出都会剔除所有输入密钥及敏感 URL/配置赋值。
2. **执行状态与判定解耦** — 将鉴权拦截、限流、未启用功能、缺少细分计费字段及过期参照分别标记为 `blocked`、`unsupported`、`skipped` 或 `inconclusive`，避免误判。
3. **统计学克制与留出检验** — 行为分布指纹要求协议与生成参数严格一致、独立留出校验与有效间距阈值。分词器采样前做两次空文本对照，结束时再做一次。首次发现样本计数低于基线时，额外复测一次来确认是否漂移。后验置信度达到 99% 时可提前结束采样，精确匹配要求置信度至少达到 90%。
4. **本地工程验证（`pnpm check`）** — 依次执行 TypeScript 编译、Biome 代码规范检查、严格类型检查、AST 测试治理检查（禁止 mock、强制 `Given/When/Then` 与 `user ` 用户场景命名）、基于真实回环 HTTP 的 Vitest 测试套件（要求 `>= 70%` 分支覆盖率）及包边界验证 `pnpm verify:package`。自动测试针对真实回环服务端校验契约实现，一手线上模型识别准确率需由使用方配合校准基线另行评估。参见[检测验收场景](./docs/acceptance.zh-CN.md)与[检测策略与证据限制](./docs/strategy-review.zh-CN.md)。

---

## 文档与语言

| 文档 | English | 简体中文 | Русский |
| :--- | :--- | :--- | :--- |
| 使用指南 | [English](./README.md) | [简体中文](./README.zh-CN.md) | [Русский](./README.ru.md) |
| 验收场景 | [English](./docs/acceptance.md) | [简体中文](./docs/acceptance.zh-CN.md) | [Русский](./docs/acceptance.ru.md) |
| 检测策略与证据边界 | [English](./docs/strategy-review.md) | [简体中文](./docs/strategy-review.zh-CN.md) | [Русский](./docs/strategy-review.ru.md) |
| 发布与安装渠道 | [English](./docs/releasing.md) | [简体中文](./docs/releasing.zh-CN.md) | [Русский](./docs/releasing.ru.md) |
| 更新日志 | [English](./CHANGELOG.md) | [简体中文](./CHANGELOG.zh-CN.md) | [Русский](./CHANGELOG.ru.md) |

文档提供英、简中、俄三种语言。命令、探针 ID、Schema 字段和状态值在各语言中保持一致；文档翻译不改变 CLI 的输出语言。

---

## 致谢

[LMSpeed](https://lmspeed.net) 维护 `@lmspeed/audit`。

| 检测 | 上游贡献 | Audit 自行实现 |
| --- | --- | --- |
| 分词器指纹 | **复用 MIT 代码和数据。** 改编 [lm-detector `70159b7`](https://github.com/Ikaleio/lm-detector/tree/70159b7536a2ceb55c478c8c9472da81d3627e59) 的参考库格式、贝叶斯后验计算和自适应选题，随包分发上游的分词器库。 | 发送探针并读取输入 token 数，使用重复对照检查计数漂移，在计数不稳或置信度不足时弃权。[分词器探针](https://github.com/lmspeed/audit/blob/main/src/identity/tokenizer.ts) |
| 数字指纹初筛 | **使用 MIT 依赖和数据。** [lmfpd-sdk `0.2.0`](https://www.npmjs.com/package/lmfpd-sdk/v/0.2.0) 生成数字挑战题并离线评分，`lm-detector` 提供随包分发的检测器和参考库元数据。 | SHA-256 完整性校验、参考文件时效和模型覆盖检查、回答采集，以及库内排名报告。[数字指纹探针](https://github.com/lmspeed/audit/blob/main/src/identity/numeric.ts) |
| 模型分布指纹 | **方法参考。** [meow-llm-detector](https://github.com/chen-006/meow-llm-detector)（PolyForm Noncommercial 1.0.0）提供了重复采样和 Dirichlet–多项式预测似然的思路。[LLMprobe-engine](https://github.com/Bazaarlinkorg/LLMprobe-engine) 的 V3H（包声明为 `AGPL-3.0-only`）提供了最低拟合要求和证据门槛的参考。 | TypeScript 分布评分，从候选模型与外部对照独立采集训练和留出样本，校准拟合度及候选间距门槛。[分布评分](https://github.com/lmspeed/audit/blob/main/src/identity/distribution.ts) · [基线采集](https://github.com/lmspeed/audit/blob/main/src/identity/collect.ts) |
| 提示词安全、错误泄漏与流完整性 | **方法参考。** [api-relay-audit `040676c`](https://github.com/toby-bridges/api-relay-audit/tree/040676c30f2b757f78ea0e685eb01627de97d2cf)（更改许可证前的 MIT 版本）提供了这些检测场景。 | 随机保护值对照、错误响应中敏感值的证据判定，以及 SSE 事件与结束条件校验。[提示词检测](https://github.com/lmspeed/audit/blob/main/src/probes/prompt-security.ts) · [错误与流检测](https://github.com/lmspeed/audit/blob/main/src/probes/boundaries.ts) |
| 结构化工具调用与 JSON 输出 | **方法参考。** [Veridrop](https://github.com/canarybyte/veridrop)（GNU AGPL v3）提供了通过实际发送工具调用请求和严格 JSON Schema 验证接口能力的思路。 | 强制工具调用、禁用工具和未声明工具三组对照，以及 JSON 字段类型、值和额外字段的本地校验。[能力探针](https://github.com/lmspeed/audit/blob/main/src/probes/capabilities.ts) |

探针调度、请求和 token 预算、凭据脱敏及报告生成也由 Audit 实现。协议检测遵循 OpenAI、Anthropic 和 WHATWG SSE 的公开规范。提示词注入检测参考 `arXiv:2604.08407`。

---

## 许可证

LMSpeed Audit 自有代码按 **[Apache License, Version 2.0](./LICENSE)**（`Apache-2.0`）发布。改编自 `lm-detector` 的代码、随包分发的参考文件及 `lmfpd-sdk` 依赖沿用 MIT 许可。版权及许可声明见 [`NOTICE`](./NOTICE) 和 [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md)。
