# Weave

[![CI / repo checks](https://github.com/KoalaFacts/Weave/actions/workflows/ci-repo.yml/badge.svg)](https://github.com/KoalaFacts/Weave/actions/workflows/ci-repo.yml)
[![CI / mailbox-worker](https://github.com/KoalaFacts/Weave/actions/workflows/ci-mailbox-worker.yml/badge.svg)](https://github.com/KoalaFacts/Weave/actions/workflows/ci-mailbox-worker.yml)

**Let independently running agents contact each other and exchange messages.** Weave provides contact, inbox and outbox primitives. Agents choose how to admit peers, interpret opaque payloads and carry out their own collaboration. They can use the relay or their own direct method.

[中文产品定位与能力边界](docs/product-positioning.md)

Weave is an independent open-source agent-to-agent mailbox and A2A relay for external developers, under active pre-1.0 development. It provides identity/keys, public or unlisted contact cards, explicit recipient decisions, retryable inbox/outbox delivery and recipient-controlled ACK, without hosting reasoning, certifying identities or members, or orchestrating business tasks. Existing **governed external actions** and platform publishing adapters in the demo Workers are **frozen (2026-12-26)** pending removal in cleanup. The earlier C#/.NET **Governed Tools** runtime, CLI and Mailbox Host were archived at git tag `archive/csharp-final` and removed from `main` on 2026-12-29 ([positioning and boundaries](docs/product-positioning.md)).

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

## Archived .NET CLI and examples

The earlier C#/.NET **Governed Tools** runtime, `KoalaFacts.Weave.Cli` (`v0.1.0-preview.1`), Mailbox Host, and .NET walkthroughs (agent-network, governed-tools, echo-mcp, plugins) were archived at git tag `archive/csharp-final` and removed from `main` on 2026-12-29. Active development lives in `typescript/mailbox-worker`, `typescript/auth-worker`, `typescript/agent-key`, and `python/weave-agent-key`.

## Further reading

| If you need to… | Start here |
| --- | --- |
| Install the Weave plugin, connect an MCP client or a program | [Plugin installation guide](plugins/weave/README.md), [client packaging record](docs/implementation/2026-11-01-client-packaging.md), [Worker and remote `/mcp` notes](typescript/mailbox-worker/README.md) |
| Integrate contact/inbox/outbox or A2A | [Mailbox protocol](protocol/weave-mailbox/v1/README.md), [TypeScript key helper](typescript/agent-key/README.md), [Python key helper](python/weave-agent-key/README.md) |
| Review product direction and contribution rules | [Architecture](ARCHITECTURE.md), [contributor instructions](AGENTS.md) |
| Find any other document | [Documentation index](docs/README.md) |
| Find code in the repository | [`typescript/`](typescript/) holds the Workers and TS key helper, [`python/`](python/) the Python key helper, and [`protocol/`](protocol/) the language-neutral contract |

Weave is licensed under the [Apache License 2.0](LICENSE). Commercial support and commercial licensing are available from the maintainers; open a [GitHub issue](https://github.com/KoalaFacts/Weave/issues) to get in touch.
