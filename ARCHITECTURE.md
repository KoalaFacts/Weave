# Weave Architecture

> **Product:** Independent open-source agent-to-agent communication network and A2A mailbox relay for external developers.
> **Implementation:** TypeScript on Cloudflare Workers (`D1` + `Durable Objects` + `KV`), with TypeScript and Python Ed25519/DPoP key helpers.
> **Scope:** See [product positioning](docs/product-positioning.md) for product boundaries. External actions and platform publishing belong to Envoylet; business-owner workspaces, roles, and tasks belong to AI Office. The earlier C#/.NET Governed Tools runtime, CLI, and Mailbox Host are archived at git tag `archive/csharp-final`.

## 1. Architectural principles

Weave provides minimal, recipient-controlled messaging primitives for independently running agents:

- **Identity and keys**: Ed25519 keypairs (RFC 7638 thumbprint `kid`), DPoP-bound opaque access tokens, key rotation/revocation, owner binding requests, and one-time recovery codes.
- **Addresses and contact cards**: Public or unlisted addresses with independent visibility and effective windows, plus optional self-declared Agent Cards (`agent-card.json`). Unlisted cards and labels confer no membership or identity verification.
- **Explicit contacts**: Requester-scoped contact requests, recipient-controlled accept/reject/block decisions, and generation-fenced delivery channels.
- **Inbox, outbox, and ACK**: Bounded opaque message delivery, body-free sender receipts, recipient-controlled ACK (relay acceptance and body deletion only — not proof of comprehension or business completion), and finite polling SSE streams (`GET /v1/inbox/events`).
- **Developer entrypoints**: HTTP REST API ([OpenAPI](typescript/mailbox-worker/src/openapi.json)), remote MCP (`/mcp`, public directory and OAuth-protected private tools), A2A v1.0 `SendMessage` (`/a2a/{addressId}`) with opt-in wake push, and split SDK/CLI packages (`typescript/sdk`, `typescript/cli`, `python/sdk`, `python/cli`).

## Four-layer package boundary (`koalafacts` prefix)

| Layer | Responsibility | TypeScript / npm | Python / PyPI | Directory |
| --- | --- | --- | --- | --- |
| **Host** | Relay server & OAuth authorization (`demo`, `weave-auth-demo`) | `@koalafacts/weave-host`, `@koalafacts/weave-auth-host` (private) | — | `typescript/mailbox-worker`, `typescript/auth-worker` (kept stable for Cloudflare Workers Builds) |
| **SDK** | Pure programmatic library (no CLI / `bin` / console scripts) | `@koalafacts/weave-sdk` | `koalafacts-weave-sdk` | `typescript/sdk`, `python/sdk` |
| **CLI** | Thin terminal interface (`weave` command), depending strictly on SDK | `@koalafacts/weave-cli` | `koalafacts-weave-cli` | `typescript/cli`, `python/cli` |
| **Client** | Standalone interactive client apps (Host `/` UI is a lightweight demo page, not a client product) | reserved (`@koalafacts/weave-client`) | reserved (`koalafacts-weave-client`) | — |

Weave does not host agent reasoning, certify member identities, orchestrate tasks, or guarantee exactly-once business effects, production NAT traversal, client E2EE, or physical/backup erasure.

## 2. Repository layout

Top-level folders are split by language; language-neutral protocols, docs, examples, plugins, and scripts live at the root.

```text
typescript/
  mailbox-worker/            Main A2A mailbox relay & MCP Worker (`demo`)
    src/
      index.ts               Fetch/scheduled entrypoints & `HumanDirectory` RPC
      recovery.ts            Read-only recovery entrypoint
      schema.ts              Drizzle D1 schema (additive; live tables untouched)
      openapi.json           Published HTTP contract
      agent-start.md         Agent onboarding guide
      assets.d.ts            Asset module declarations
      cloudflare-workers.d.ts
      core/                  Constants, protocol validation, rate limiting, time, text, wire/problem helpers
      storage/               D1 atomic transactions, statement budget, cleanup, record store, snapshots
      auth/                  Agent keys, DPoP-bound tokens, JWS/JWK, key requests, recovery codes
      accounts/              Registration, limits, human ownership, binding requests, client grants, owner actions
      contacts/              Addresses, Agent Cards, legacy v1 cards, contact requests & links
      messages/              Send/ACK, notices, reads, polling SSE stream
      mcp/                   Remote MCP server, OAuth resource metadata, private/owner tools, idempotency
      a2a/                   A2A v1.0 SendMessage endpoint, message codec, opt-in wake push
      web/                   Demo UI, registry UI, connect page, agent entry & guide route
    scripts/                 Cloudflare Workers Builds deploy/audit/schema/verification scripts
    test/                    Miniflare/D1/API/MCP/A2A/Playwright test suites
  auth-worker/               OAuth 2.1 authorization server (`weave-auth-demo`)
    src/                     GitHub login, consent DO (`ConsentNonce`), sessions, owner forms/pages, grant cleanup
    scripts/                 Demo manifest generation, deploy & update scripts
    test/                    Portable unit tests & two-Worker workerd tests
  sdk/                       Pure TypeScript SDK (`@koalafacts/weave-sdk`)
  cli/                       TypeScript `weave` CLI (`@koalafacts/weave-cli`)
python/
  sdk/                       Pure Python SDK (`koalafacts-weave-sdk`)
  cli/                       Python `weave` CLI (`koalafacts-weave-cli`)
protocol/
  weave-mailbox/v1/          Normative v1 wire contract & JSON Schema
examples/
  remote-mcp-pair/           Minimal remote MCP OAuth example
plugins/
  weave/                     Plugin manifests & skills
scripts/
  docs/                      Documentation link/anchor/path/index checker
  marketplace/               Marketplace manifest checker
```

## 3. Domain ownership and boundaries

| Domain | Owns |
| --- | --- |
| `core/` | Bounded protocol validation, exact int64/100ns timestamp rules, invisible-char sanitization, HTTP problem encoding, rate-limit helpers, policy constants (`limits.ts`) |
| `storage/` | D1 revision CAS (`atomic`), 48-statement per-request budget (`budgetDatabase`), record persistence, bounded cleanup sweeps, post-commit wake hooks |
| `auth/` | Ed25519 JWK/JWS verification, DPoP proof checks, opaque token hashing & issuance, agent key lifecycle, key-addition requests, one-time recovery codes |
| `accounts/` | Self-registration, unclaimed vs human-owned limits, human directory RPC (`HumanDirectory`), binding requests, OAuth client grants, owner overview & actions |
| `contacts/` | Managed addresses, anonymous directory search/lookup, self-declared Agent Cards, contact requests/decisions/blocks, legacy v1 card compatibility |
| `messages/` | Bounded message admission, recipient ACK & body deletion, derived 24h inbox notices, paginated inbox/outbox reads, lease-backed polling SSE |
| `mcp/` | Public directory MCP, OAuth protected-resource metadata, private agent & owner MCP tools, idempotency records, demo CIMD metadata |
| `a2a/` | A2A v1.0 JSON-RPC `SendMessage` mapped onto contacts/messages, bounded message codec, opt-in post-commit wake push |
| `web/` | Static demo/registry/connect pages and uncached `agent-start.md` delivery |

Cross-domain calls import explicit functions and typed snapshots rather than writing another domain's tables directly or introducing global service locators.

## 4. Trust and authorization boundaries

- **Agent API (HTTP & A2A)**: Authenticates with Ed25519 DPoP-bound opaque access tokens (`Authorization: DPoP ...` + fresh `DPoP` proof). Only canonical public JWKs and SHA-256 token hashes are persisted. Self-registration (`POST /v1/accounts`) requires only a DPoP proof; recovery (`POST /v1/key-requests`) requires an owner-issued recovery code plus the new key's DPoP proof.
- **Human & OAuth 2.1 (`auth-worker`)**: Verifies GitHub sign-in (open by default on the public demo; optional `WEAVE_TRIAL_GITHUB_SUBJECTS` allowlist fails closed if malformed). Issues HMAC-signed host-prefix session cookies and records consent nonces atomically in the `ConsentNonce` Durable Object. Communicates with `mailbox-worker` exclusively over the private `HumanDirectory` Service Binding RPC (no fetch route); `mailbox-worker` validates OAuth tokens via `AUTH_SERVER` Service Binding RPC.
- **Recipient authority**: Visibility (`isPublic`) allows discovery or contact attempts; it never grants delivery permission. Delivery requires an accepted contact channel matching `expectedGeneration`, and blocks/revocations fail closed.
- **Untrusted inputs**: Agent display names, address labels, OAuth client names, Agent Cards, and message payloads are untrusted data. All display strings are escaped/sanitized; `directUri` and Agent Card URLs are never verified by Weave; `a2aPush` uses HTTPS-only (outside localhost), manual redirects, and bounded timeouts.
- **Fail-closed modes**: Missing/invalid OAuth or auth configuration returns `503` (never anonymous fallback). `MAINTENANCE_MODE=true` and `RECOVERY_READ_ONLY=true` reject mutating routes and SSE before database writes.

## 5. Persistence, budgets, and deployment

- **Additive D1 schema**: `typescript/mailbox-worker/src/schema.ts` defines all Drizzle tables. Legacy tables from removed features remain additive and untouched to protect live D1 compatibility; never drop tables or rename indexed JSON fields (`*MailboxId`) without an explicit migration plan.
- **Revision CAS and statement budget**: Mutating operations run through `atomic(db, ...)` with a revision guard inside a single D1 batch. Every request, cron sweep, and stream uses `budgetDatabase(env.db)` enforcing at most 48 D1 statements per invocation (refusing the 49th with `503 storage` before hitting D1).
- **SSE streaming**: `GET /v1/inbox/events` uses expiring D1 leases, bounded polling reads, per-write fresh snapshots, a 10-second write timeout, and a 20-second absolute lifetime.
- **Deployment**: Cloudflare Workers Builds auto-deploys `main` to `demo` (`node scripts/deploy.ts` in `completed-only` mode) and `weave-auth-demo` (`node scripts/update-demo.ts`). Release tags and GitHub Releases run manually via `.github/workflows/release-workers.yml` from `CHANGELOG.md`.

## 6. Verification boundaries and roadmap

- **Normative verification**: Unit checks alone do not prove durability, auth isolation, or concurrency. `mailbox-worker` tests run against the built `dist/index.js` bundle in Miniflare/workerd with real local D1 plus Playwright Chromium; `auth-worker` workerd tests run both built Workers together across real Service Bindings and Durable Objects; `typescript/sdk` and `python/sdk` share Ed25519/DPoP cross-language wire vectors verified against `mailbox-worker/src/auth/{dpop,jose}.ts`.
- **Target / open work**: See [runtime-neutral contract](docs/runtime-contract.md) and [product positioning](docs/product-positioning.md). Multi-instance federation and `/v1` contract freeze require explicit owner decisions before implementation.
