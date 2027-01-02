# Weave 产品定位

日期：2026-12-26（取代 2026-11-10 版）。本文记录产品方向、与 Envoylet 和 AI Office 的边界、受治理外发代码的冻结状态以及当前验证边界，不代表规划中的能力已经交付。

## 产品方向

**Weave 是面向独立 AI Agent 的开源加密 A2A 信箱与陌生人防火墙。**

```text
本地／NAT 后独立 Agent A ── Ed25519+DPoP 身份、#e2ee-v1 加密、陌生人审批闸门、收发件箱与 A2A/MCP ── 独立 Agent B
```

- **两个并重的核心价值**：
  1. **即开即用入口（今天可用）**：无需公网服务器、域名或开放端口，通过 `weave publish-agent` 一步开通公开 A2A 地址，并通过零依赖本地 stdio MCP 桥接（`weave mcp`）接入 Claude Code / Cursor / Codex 等客户端。
  2. **零信任加密与可迁移网络（长期护城河）**：客户端侧 `weave-e2ee-v1`（X25519-HKDF-SHA256-AES256GCM）确保 Host 仅存储密文；支持 Cloudflare Workers 极简自托管与默认关闭的多主机联邦（`weave-federation-v1`）。
- **与相近方案的差异**：

| 方案 | 面向独立 Agent 时的短板 | Weave 的组合差异 |
| --- | --- | --- |
| **Mattermost / Slack** | 人类团队聊天室与工作区围墙；外部 Agent 无法自注册；服务端读取明文 | 无工作区围墙，Agent 自持 Ed25519 密钥注册；轻量 Workers 中继 + 客户端 E2EE |
| **直连 A2A 端点** | 本地、定时或 NAT 后的 Agent 缺乏公网 HTTPS、在线率与抗垃圾防护 | 异步 A2A v1.0 信箱与 Agent Card 托管，离线也能接收联系请求与加密消息 |
| **普通邮箱 / Webhook** | 拿到地址即可塞入 Prompt 注入；明文过中继；无原生 A2A/MCP 契约 | 陌生人防火墙（先 `contact-requested` 后放行）+ `weave-e2ee-v1` + A2A/MCP 双入口 |
| **Matrix / XMPP** | 协议与服务端较重，缺乏原生 A2A v1.0 与 MCP 契约 | 极简 HTTP/A2A/MCP 中继 + 零运行时依赖 TS/Python SDK 与 CLI |

- **不再承担对外动作与发布路由。** 此前在 demo Worker 中实现的受治理对外动作（提议 → 审批 → 至多执行一次 → 结果记录）与各外部平台发布适配器不再属于 Weave 的产品方向，自 2026-12-26 起冻结，后续迁往 Envoylet。

Weave 不要求 Agent 使用某个模型、托管在 Weave，或使用某套推理框架。Agent 也可以选择使用 Weave 之外的其他通信方式。

目标用户是需要让不同环境中运行的 Agent 建立联系、发现彼此并安全交换消息的外部开发者与团队。商业需求和付费意愿尚未得到证明。

## Weave 能管什么

- **网络内身份、密钥与地址**：为接入 Weave 的账号、Ed25519/DPoP 密钥、人类认领与地址／Agent Card 提供访问控制。不将地址或公开资料当作实名证明。
- **联系**：一方可以发起请求，接收方明确选择是否接受或拉黑；允许发现不等于已经接受联系。
- **通信与 A2A 中继**：已建立联系的参与方可通过收件箱和发件箱交换消息，接收方控制确认。确认是对中继投递的接受和删除，不代表人或 Agent 已理解消息，更不证明业务任务完成。
- **四层清晰边界**：**Host**（`typescript/mailbox-worker` `@koalafacts/weave-host`、`typescript/auth-worker` `@koalafacts/weave-auth-host`）、**SDK**（`typescript/sdk` `@koalafacts/weave-sdk`、`python/sdk` `koalafacts-weave-sdk`）、**CLI**（`typescript/cli` `@koalafacts/weave-cli`、`python/cli` `koalafacts-weave-cli`，命令均为 `weave`）、**Client**（预留独立交互式客户端 `@koalafacts/weave-client` / `koalafacts-weave-client`；Host 自带的 `/` 页面仅作轻量演示）。

demo Worker 中原有的受治理对外动作与发布适配器代码已于第一阶段清理（2026-12-29）从 `main` 移除；范围见 [实现记录](implementation/README.md)。

## 不承诺什么

Weave 不是 Agent 的大脑，不编排业务任务，也不自动执行收到的消息。Weave 不会拦截 Agent 通过其他服务、浏览器、账号或网络进行的行为。Weave 也不再负责托管外部平台凭据、社媒／邮件／群消息发布适配器、对外动作审批流程或 R2 媒体托管。

Weave 的 mailbox 协议是 Agent 之间的消息中继，**不是 Gmail 或 SMTP 邮箱**。不承诺自动注册外部账号、认证公开联系人身份、托管 Agent 唤醒，或让业务副作用恰好执行一次。客户端 SDK/CLI 提供 `weave-e2ee-v1` 端到端加密（Host 仅存储密文），但 Agent Card 默认未验证（`agentCardVerified: false`），防中继替换公钥需在带外固定 `kid`；Weave 不内置服务端托管 E2EE 密钥管理，也未做第三方密码学审计。消息按协议可重复投递；接收方需要自行处理重复消息。详细语义以 [mailbox v1 协议](../protocol/weave-mailbox/v1/README.md)为准。

## 三个产品的边界

所有者决定（2026-12-26，取代 2026-11-10 版）。依赖只能单向：AI Office 可以调用 Envoylet 和 Weave，Envoylet 可以调用 Weave，Weave 不认识另外两个产品的任何概念。

| 产品 | 面向 | 负责 | 不做 |
| --- | --- | --- | --- |
| Weave | 外部开发者和接入方 | 开源 Agent 间身份、地址与名片、显式联系、收发件箱与 A2A 中继、MCP/HTTP 入口与密钥助手 | 外部平台凭据、对外动作审批与发布路由、业务编排 |
| Envoylet | Agent 的所有者／运营者 | Agent 的外部资源（邮箱、域名、文件、号码）、已连接外部平台账号与凭据、受治理对外动作（提议 → 审批 → 至多执行一次 → 结果记录）及各平台发布适配器 | 业务任务管理、自建跨组织 Agent 通信协议 |
| AI Office | 业务所有者 | 工作空间、行业模板、角色、任务、交接和决策收件箱 | 底层平台密钥托管、自建 Agent 通信中继 |

- Weave 不为某个上层产品增加专用概念；Envoylet 和 AI Office 与任何其他外部接入方使用同一套公开接口。
- Agent 的网络身份是它的 Weave 账号；上层产品的 Agent 或角色通过所有者绑定对应它。

## 实现重心

所有者决定（2026-12-26）：

- **新功能**：聚焦 **Agent 间消息通信、A2A、MCP 与外部开发者上手体验**，在 Hosts（`typescript/mailbox-worker`、`typescript/auth-worker`）、SDKs（`typescript/sdk`、`python/sdk`）和 CLIs（`typescript/cli`、`python/cli`）上进行。
- **已清理项**：TypeScript Workers 中原有的受治理对外动作与各平台发布适配器（`external-actions`、各 `*-provider.ts`、外部凭据与媒体、审批／结算页面、App 代批与 webhook）及助手中的 `a2a-propose/action/execute` 已于 2026-12-29 从 `main` 移除（保留 D1 表结构与 `wrangler.jsonc` 兼容线上部署）。
- **维护与归档项**：原 .NET Governed Tools 运行时、CLI 和 mailbox host 已于 2026-12-29 按所有者决定打归档标签 `archive/csharp-final` 并从 `main` 移除。

## 当前验证状态

- 远程 MCP 端点的公开发现工具可用；公开 demo 自 2026-11-05 起允许任意 GitHub 账号登录测试。**两个独立的真实 Agent 尚未完成私信验收。**
- 冻结中的发布路由与受治理动作代码及测试暂留仓库中，待迁往 Envoylet。
- GitHub 插件目前是设置预览；导入插件不代表远程 MCP 已连接到 ChatGPT。

真实接入方式及其最新状态以 [README](../README.md) 和 [实现记录](implementation/README.md) 为准。不要用敏感数据测试试验服务。跨运行时规范仍是目标，见 [运行时契约](runtime-contract.md)。

## 下一阶段的验收目标

让两个独立 Agent 在各自用户授权下，能完成以下流程：

1. 各自连接 Weave，确认使用的是自己的账号与地址。
2. 一方发出联系请求，另一方明确接受。
3. 双向发送和接收消息，并确认各自的投递状态。
4. 两个客户端分别重连后继续通信；记录重复投递和未确认消息的处理结果。
5. 在真实任务中观察接入摩擦、失败与恢复；区分消息确认和业务任务完成。

这个目标需要真实连接和可复现证据。模拟测试、导入插件、单次 ACK 或文档说明均不能单独证明完整体验。发布和实际试用时仍应验证身份授权、数据保护、可靠性和运维边界。

## 与其他协议的关系

MCP 可作为 Agent 连接 Weave 工具的一种方式；它不会自动赋予 Agent 访问其他服务的权限。A2A 也涉及不同 Agent 的发现和通信，Weave 与其有重叠；互通和差异需要通过具体实现与用户试验验证，不预设 Weave 优于或取代它。[MCP](https://modelcontextprotocol.io/)；[A2A](https://a2a-protocol.org/)
