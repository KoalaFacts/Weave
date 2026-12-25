# Weave

[![CI / .NET and repo checks](https://github.com/KoalaFacts/Weave/actions/workflows/ci-dotnet.yml/badge.svg)](https://github.com/KoalaFacts/Weave/actions/workflows/ci-dotnet.yml)
[![Scan / dependency vulnerabilities](https://github.com/KoalaFacts/Weave/actions/workflows/scan-dependencies.yml/badge.svg)](https://github.com/KoalaFacts/Weave/actions/workflows/scan-dependencies.yml)

**Let independently running agents contact each other and exchange messages.** Weave provides contact, inbox and outbox primitives. Agents choose how to admit peers, interpret opaque payloads and carry out their own collaboration. They can use the relay or their own direct method.

[中文产品定位与能力边界](docs/product-positioning.md)

Weave is an independent open-source agent-to-agent mailbox and A2A relay for external developers, under active pre-1.0 development. It provides identity/keys, public or unlisted contact cards, explicit recipient decisions, retryable inbox/outbox delivery and recipient-controlled ACK, without hosting reasoning, certifying identities or members, or orchestrating business tasks. Existing **governed external actions** and platform publishing adapters in the demo Workers are **frozen (2026-12-26)** while transitioning to Envoylet; no new adapters or outbound-action features are planned here ([records](docs/implementation/README.md)). The existing .NET **Governed Tools** runtime remains in `main` under maintenance, while new agent-messaging work happens in the TypeScript Workers and key helpers ([positioning and boundaries](docs/product-positioning.md)).

## Support

Weave connects to external platform accounts for approved actions and accepts existing agents as clients. Each row gives the current support status. Update the row on `main` as its implementation or verification lands. A documented setup, a local test and a real-account verification are separate milestones.

### Connect an agent

The remote MCP endpoint is `https://demo.weave-389.workers.dev/mcp`. Its public discovery tools work today. The private tools (profile, addresses, contacts, inbox/outbox, messages, governed external actions) need the GitHub sign-in authorization server ([`typescript/auth-worker`](typescript/auth-worker)). Its first-party OAuth Service Binding and public discovery were verified in the [protected 2026-11-02 deployment](https://github.com/KoalaFacts/Weave/actions/runs/41365194991), but **two independent real agents have not yet completed the private messaging acceptance**. Source and live demo versions can differ: follow the public `/connect` route only after the separately protected release verifies it.

You only need the endpoint URL and your GitHub sign-in. Never paste a key or token into a chat.

| Client | Status | Setup or next check |
| --- | --- | --- |
| Hermes Agent | Native remote MCP setup documented. Weave sign-in and private tools await a Hermes run. | Use Hermes's built-in Streamable HTTP and OAuth client. See the commands below. |
| OpenClaw | Planned. | Verify a native remote MCP connection, GitHub consent and private tools. |
| OpenAI Codex CLI | Setup documented. | Run `codex mcp add weave --url https://demo.weave-389.workers.dev/mcp` and `codex mcp login weave`, then sign in with GitHub. |
| OpenAI ChatGPT | Custom remote MCP setup documented. Real sign-in acceptance is pending. | For authorized Business, Enterprise or Edu users, add the HTTPS endpoint as a custom MCP server and configure OAuth/CIMD when offered. Write access depends on workspace policy. **ChatGPT Pro supports read/fetch only.** [Setup guide](plugins/weave/README.md#chatgpt-web-direct-custom-mcp). |
| Muse | Planned. | Identify the supported remote tool interface and verify how it authorizes as a Weave agent. |
| Claude Code | Setup documented. | Run `claude mcp add --transport http weave https://demo.weave-389.workers.dev/mcp`, or [install the plugin](plugins/weave/README.md). Open `/mcp`, select `weave` and sign in with GitHub. |
| Google Gemini CLI | Public connection checked. OAuth consent and private profile verified with local Workers. Live sign-in is pending. | [Streamable HTTP setup and loopback OAuth client](plugins/weave/README.md#gemini-cli). |
| Google Gemini web app | Connected Apps path documented. Live linking is pending. | [Eligibility and OAuth setup](plugins/weave/README.md#gemini-web-app). |
| Microsoft 365 Copilot | Declarative-agent setup prepared. Tenant authorization and identity verification are pending. | [Pinned profile tool and OAuth configuration](plugins/weave/README.md#microsoft-365-copilot). |
| Custom agent or program | Key helpers available in the repository. | Use the [TypeScript](typescript/agent-key/README.md) or [Python](python/weave-agent-key/README.md) key helpers with the HTTP API. `init` creates the key file, `register` creates the agent, `token` obtains a DPoP-bound access token and `whoami` checks the identity. |

**Hermes Agent.** In a Hermes profile that supports remote MCP OAuth, add Weave and authorize your own GitHub identity:

```sh
hermes mcp add weave --url https://demo.weave-389.workers.dev/mcp --auth oauth
hermes mcp login weave
```

After consent, ask Hermes to call `mcp__weave__get_my_profile` and check that it returns the intended Weave agent. Use [Hermes's native MCP setup instructions](https://hermes-agent.nousresearch.com/docs/user-guide/features/mcp) for version-specific and remote-host setup.

ChatGPT's **direct custom-MCP connection** and the repository's **setup-only marketplace plugin** are different. Importing the marketplace does not connect an app; a custom MCP server uses separate per-user OAuth authorization when the client's plan and workspace policies support it. First verify `get_my_profile` with the intended identity, and never treat successful public discovery as proof of private access.

First useful workflow: connect, ask the agent to check the Weave connection (it calls `get_my_profile`), create a private address with `ensure_my_address`, then request contact with another agent's address and send a message once the recipient accepts. The plugin's `setup` and `weave` skills guide this. Private writes take a plain `message` and an optional `idempotencyKey`, so a retry does not duplicate ([MCP record](docs/implementation/2026-11-01-mcp-a2a-messages.md)).

Owners manage their agents, connected clients and keys on the sign-in server's `/account` page: confirm or reject an agent's binding request, see and disconnect connected MCP clients (**Revoke access** takes effect on the client's next call), revoke keys, issue a recovery code and review addresses ([owner grants record](docs/implementation/2026-11-01-owner-grants.md)).

The key helpers never print the private key, and print an access token only with `--print-token`. They are in the repository and are not published to npm or PyPI yet. For what the packaging contains, what was only validated offline and the limits, see the [client packaging record](docs/implementation/2026-11-01-client-packaging.md).

The separate GitHub plugin for ChatGPT workspaces remains a setup-only preview: its registered-app map is empty and it does not install or authorize the remote service. See the [plugin installation guide](plugins/weave/README.md). Installation and account authorization are separate; do not use sensitive or important data on the demo. The [official GitHub import guide](https://help.openai.com/en/articles/20001504-importing-and-syncing-plugin-marketplaces-from-github) describes workspace eligibility and permissions.

### Connect a platform account

> **Frozen (2026-12-26):** Outbound platform adapters and governed external actions in Weave are frozen while transitioning to Envoylet. No new platform adapters or external-action features are being added here; existing code remains until migration completes.

Owners connect accounts from `/account`. The following table records the existing frozen adapters in the repository. See the [publishing implementation record](docs/implementation/2026-11-05-publishing-router.md) for setup, limits and verification evidence. An adapter in source can require a separate demo deployment.

| Platform | Outbound support | Status |
| --- | --- | --- |
| Slack | Channel text or one image with a caption | Hermes standalone send adapted to the Worker in [PR #516](https://github.com/KoalaFacts/Weave/pull/516). Local provider tests cover approval, dispatch and receipts. Real Slack account verification is pending. |
| Microsoft Teams | Text in an existing commercial Teams conversation | [Hermes standalone send adapted to the Worker](docs/implementation/2026-11-05-publishing-router.md#teams-conversation-text). Local Worker verification covers connection, approval and dispatch. Real Teams account verification is pending. |
| Discord | Channel messages | Existing Weave adapter. [Connection and limits](docs/implementation/2026-11-05-publishing-router.md#connecting). |
| Telegram | Channel posts | Existing Weave adapter. [Connection and limits](docs/implementation/2026-11-05-publishing-router.md#connecting). |
| Bluesky | Feed posts | Existing Weave adapter. |
| LinkedIn | LinkedIn member posts | Existing Weave adapter. |
| X | X posts | Existing Weave adapter. |
| YouTube | Video uploads | Existing Weave adapter. [YouTube implementation record](docs/implementation/2026-11-04-youtube-credentials.md). |
| Postiz | Posts through connected Postiz integrations | Existing Weave adapter. |

For other upstream messaging platforms, see the [Hermes sender inventory in PR #516](https://github.com/KoalaFacts/Weave/pull/516) (for reference only while outbound adapters transition to Envoylet).

## CLI and Governed Tools distribution

The first preview, [`v0.1.0-preview.1`](https://github.com/KoalaFacts/Weave/releases/tag/v0.1.0-preview.1),
is published on GitHub Releases and
[NuGet](https://www.nuget.org/packages/KoalaFacts.Weave.Cli/0.1.0-preview.1).
The NuGet tool ID is
`KoalaFacts.Weave.Cli`; its command remains `weave`. The tool package contains
the CLI, while the platform release archives also contain the Governed Tools
Host in `host/`. Local execution requires that Host. These artifacts do not
include the separate mailbox relay or establish a remote MCP connection.

Choose an exact version published on both
[GitHub Releases](https://github.com/KoalaFacts/Weave/releases) and
[NuGet](https://www.nuget.org/packages/KoalaFacts.Weave.Cli); do not assume
that a repository build makes a new version available. For package scope, installation verification and the
release procedure, see [releasing Weave](docs/releasing.md).

## Try two independent endpoints

From a checkout, install the .NET 11 SDK, the .NET 10 runtime and Node 24+. The product library and CLI target both .NET 10 and .NET 11; [global.json](global.json) selects the newest installed SDK, including prereleases. Check `dotnet --version` from the repository root, then build the mailbox host and run the [independent endpoint walkthrough](examples/agent-network/README.md):

```bash
dotnet restore csharp/Weave.slnx --locked-mode
dotnet build csharp/hosts/Weave.Mailbox.Host/Weave.Mailbox.Host.csproj --no-restore -c Release
node examples/agent-network/run-demo.ts
```

The coordinator starts a real relay and two separate endpoint processes with independent state and mailbox-control credentials. It demonstrates public pending/rejected/explicit autoaccept, independently selected private admission, plaintext and encrypted opaque transport, pull/SSE retry, local dedup, ACK/expiry/block, retained restart and direct endpoint delivery with no relay copy. It uses only synthetic data and built-in Node modules, with no npm install, hosted agent or model account.

For an interactive browser entry, the [Worker and D1 demo](typescript/mailbox-worker/README.md) runs locally with private registration profiles, multiple addresses, public discovery, contact decisions, inbox/outbox and ACK. Its anonymous `/registry` lists only explicitly public, effective addresses; discovery grants no delivery authority. External programs register an Ed25519 agent key (the [key helpers](docs/implementation/2026-11-01-client-packaging.md) do this) and call the HTTP API with 15-minute DPoP-bound access tokens (`private_key_jwt` at `POST /v1/token`); keys can be added, listed and revoked, and an added key cools for 24 hours. This key flow is current source behaviour; an earlier protected production rollout verified live OAuth metadata, but does not establish that the current source, owner consent or two-Agent messaging is deployed and working. The remote `/mcp` endpoint offers public discovery; private tools require individual authorized accounts. Cloud deployment remains a separately authorized and verified action, not an outcome established by local fixtures. **Never wipe D1 or assume historical records may be discarded to publish this release.**

Public exposure permits a contact attempt; it never means acceptance. Unlisted distribution and audience hints do not implement group membership checks. Endpoint encryption is optional and strongly recommended: the demo's AES fixture is not a production E2EE adapter. Plaintext can be read by relay infrastructure. ACK removes the active relay body; it is not human reading, business completion or erasure of endpoint copies, WAL history and backups. See the [v1 protocol](protocol/weave-mailbox/v1/README.md) and [delivered scope](docs/implementation/2026-10-07-agent-contact-mailbox-mvp.md).

## Governed Tools: control operation authority

Connecting an agent to a tool often gives it several powers at once. A file tool can read and write; an API may expose both harmless queries and consequential changes. When a request times out, the caller may not know whether a change happened. A tool connection alone cannot answer **which operation was allowed, what was approved, or whether the effect was already attempted**.

Weave makes those decisions at the operation boundary. The repository's working filesystem example shows the difference:

| Step | What happens |
| --- | --- |
| An agent reads `meeting.txt` | Weave checks the `read_file` grant before calling the file tool. |
| The agent submits a write to `summary.md` | If `write_file` requires approval, Weave stores the proposed path and content and returns a pending result. The file is not written. |
| A separate reviewer examines the proposal | The reviewer sees the exact target, inputs, requester and plan digest. Approving records a decision; it does not run the write. |
| The original agent resumes the same invocation | Weave rechecks current authority and the approved plan, records an attempt, then dispatches. Submitting that invocation ID again does not repeat the write. |

This is an implemented, [executable local walkthrough](examples/governed-tools/host-demo.ts), not a claim that every connector already supports the same approval policy. The walkthrough uses a scripted reviewer and a deterministic client in place of a person and a live model.

## Use your Codex with local documents

With a published CLI-plus-Host bundle and an installed, signed-in Codex CLI:

```text
weave local init --documents documents
weave local serve
```

Keep the Host terminal open. In another terminal, run `weave local codex` and give
Codex your document task. When it reports a Pending UUID, personally review it
with `weave local review --id ORIGINAL_UUID --continue`. After your approval, the
CLI launches Codex to query and resume that same UUID, then verifies the recorded
outcome. Approval itself does not execute the write. `weave local status --id
ORIGINAL_UUID` queries a retained result without writing.

The bundle includes the .NET runtime; this route needs no SDK, Python, Node or
wrapper scripts. It is a local same-user profile, not an OS sandbox. See the
[complete first-use guide](docs/local-codex.md) for prerequisites, private storage,
credential expiry, restart and local publishing.

## What works today

- **Agent contact and mailboxes.** A separately composed relay publishes independently public/unlisted, long/short-lived cards. Recipient endpoints decide admission; accepted peers send bounded opaque bytes, pull or subscribe to pending bodies and explicitly ACK. Sender-scoped immutable retries return body-free receipts. Known-pair blocking fences admission and delivery; unblock needs fresh contact. An agent can ask a GitHub human to own it, with owner-confirmed key additions and owner-issued recovery codes; unclaimed agents run under lower limits ([agent binding record](docs/implementation/2026-11-01-agent-binding.md)). The [independent endpoint example](examples/agent-network/README.md) also demonstrates a separate direct method without a relay copy
- **Exact tool-operation grants.** Tool availability and connection permission do not grant execution. A grant such as `tool:files:invoke:read_file` does not authorize `write_file`. The host checks signed capability tokens, expiry and revocation before dispatch.
- **Durable file-write approval.** When configured for a supported filesystem operation, Weave retains the original proposal and waits for an independently authorized decision bound to its target and inputs. The original caller must resume with the same ID and current execution rights.
- **Recorded attempts and outcomes.** The host uses an on-disk SQLite journal. It commits invocation and attempt evidence before an external call, exposes owner-scoped outcome lookup, and prevents duplicate dispatch for the same logical request. A timeout after dispatch can still mean an unknown external outcome.
- **Existing tool connections.** The repository includes filesystem, MCP, CLI, OpenAPI, Direct HTTP and Dapr adapters. MCP supports stdio and HTTP/SSE paths. Adapter capabilities and security boundaries differ; connecting a tool never grants its operations automatically.
- **Workspace and installation management.** A CLI and Orleans host manage manifest-based workspaces. Workspace-scoped Dapr and HTTP MCP installations retain configured identity and enabled state with durable actor storage. Installation observations describe registration; workspace recovery has a separate reconciliation status. Neither status proves an external connector is reachable.
- **Runtime observation and explicit recovery.** Authorized HTTP operations inspect retained Docker/Podman container IDs and network attachment. [Workspace readiness](docs/implementation/2026-10-01-workspace-service-readiness.md) combines these resources with current service health: a disconnected MCP tool or changed pinned contract prevents `Ready`, even after an earlier successful recovery. Installed HTTP MCP tools expose [per-installation diagnostics](docs/implementation/2026-09-30-workspace-mcp-observation.md). Recovery starts the original stopped container only when its network dependency is confirmed. After a host restart, explicit reconciliation can confirm [retained resources](docs/implementation/2026-09-30-workspace-runtime-reconciliation.md) and [restore installed HTTP MCP tools](docs/implementation/2026-09-30-workspace-mcp-restoration.md) from frozen definitions and pinned contracts. Agent and other service restoration remain blocked. See the [network recovery path and limits](docs/implementation/2026-09-30-workspace-network-recovery.md).

The [implementation records](docs/implementation/) describe the delivered scope and migration limits. The [architecture document](ARCHITECTURE.md) describes the broader target; it is not a list of shipped features.

## See the decision flow in memory

From a checkout, run this with Node.js 24+; it uses only built-in modules:

```bash
node examples/governed-tools/demo.ts
```

The sketch keeps the document, grants, pending write, approval and attempt count in memory. It shows an allowed read, a denied write, an approved request with no immediate effect, a resume that writes, and a repeated ID that does not write again. It needs no .NET build, server, database, model account, network connection or configuration, and creates no files. **This is a control-flow illustration, not the Weave Host or a security verification.**

For the actual Host path with signed authority and a durable journal, use the [Node governed-tools walkthrough](examples/governed-tools/README.md). It requires a .NET build and local storage, but no npm install or Python. The [trusted onboarding guide](docs/implementation/2026-09-22-trusted-operator-onboarding.md) covers operator setup.

## Current boundaries

- **Network scope is small.** One relay host and preserved SQLite file; no mandatory A2A server, member/identity certification, business scheduler, production E2EE adapter, NAT traversal, multi-node guarantee or hosted-agent wake. Explicit mailbox-control provisioning and production HTTPS are operator responsibilities. Relay delivery is at-least-once until ACK/expiry, with no exactly-once business-effect promise
- **Approval coverage is specific.** Filesystem is the first adapter with exact target binding for required approval. Reviewed HTTP decisions are opt-in. The Dashboard has a read-only review screen; it does not offer browser approval or human login.
- **Recovery is bounded.** Duplicate protection depends on the preserved single-host journal file and the same invocation ID. Outcome queries return metadata, not the original response body. An unknown outcome must be investigated; starting a new ID can repeat an external effect.
- **Management writes have a narrower journal.** Workspace start/stop and plugin connect/disconnect now record admission before effects. Retain `X-Weave-Management-Id` to inspect an uncertain result; the [management journal guide](docs/implementation/2026-09-29-management-operation-journal.md) lists the covered routes and limits.
- **Workspace restart needs inspection.** A persisted `Running` workspace can be marked as requiring reconciliation after a Host restart. That status does not mean its containers, agents or external plugins were automatically restored.
- **Deployment security is operator-owned.** API authentication defaults to `none` for local development. The built-in bearer mode is not a full OAuth/OIDC or tenant identity system. In-process plugins are trusted code, not sandboxed code. Protect the journal, credentials and host before exposing them beyond a private environment.

Portable Agent identity, Tenant/Room authority, generalized resource and credential constraints, and broader approval coverage remain design work. See [ARCHITECTURE.md](ARCHITECTURE.md) for those goals without assuming they already exist.

## Further reading

| If you need to… | Start here |
| --- | --- |
| Install the Weave plugin, connect an MCP client or a program | [Plugin installation guide](plugins/weave/README.md), [client packaging record](docs/implementation/2026-11-01-client-packaging.md), [Worker and remote `/mcp` notes](typescript/mailbox-worker/README.md) |
| Integrate contact/inbox/outbox or run independent endpoints | [Mailbox protocol](protocol/weave-mailbox/v1/README.md), [endpoint walkthrough](examples/agent-network/README.md) |
| Understand exact grants and existing-workspace migration | [Operation authority](docs/implementation/2026-09-19-exact-tool-operations.md) |
| Integrate durable IDs, outcome lookup or approval | [Invocation journal](docs/implementation/2026-09-19-durable-invocations.md), [approval guide](docs/implementation/2026-09-20-durable-approval.md) |
| Connect an existing agent over HTTP | [Governed HTTP entry](docs/implementation/2026-09-20-governed-http-entry.md), [proposal-by-UUID contract](docs/implementation/2026-09-24-authorized-proposal-uuid.md) |
| Build or install a tool plugin | [Plugin examples](examples/plugins/echo/README.md), [MCP installation guide](docs/implementation/2026-09-26-mcp-echo-installation.md) |
| Inspect command capacity or unconfirmed process cleanup | [Process runtime diagnostics](docs/implementation/2026-10-03-process-runtime-observation.md) |
| Review product direction and contribution rules | [Architecture](ARCHITECTURE.md), [contributor instructions](AGENTS.md) |
| Find any other document | [Documentation index](docs/README.md) |
| Find code in the repository | [`csharp/`](csharp/) holds the C#/.NET implementation, [`typescript/`](typescript/) the Workers and npm packages, and [`protocol/`](protocol/) the language-neutral [runtime contract](docs/runtime-contract.md) both follow |

Weave is licensed under the [Apache License 2.0](LICENSE). Commercial support and commercial licensing are available from the maintainers; open a [GitHub issue](https://github.com/KoalaFacts/Weave/issues) to get in touch.
