# Runtime-neutral contract

> **Status:** Active for the v1 mailbox wire protocol and Ed25519/DPoP cross-language wire vectors. Current behavior is defined by code, tests, and [implementation records](implementation/).

## Decision

Weave's wire contract is language-neutral so independent agents, CLIs, and SDKs in any language can interoperate without coupling to a single runtime.

- The normative mailbox protocol is [`protocol/weave-mailbox/v1`](../protocol/weave-mailbox/v1/README.md) (Markdown semantics plus JSON Schema draft 2020-12).
- Cross-language Ed25519/DPoP authentication vectors live in `python/weave-agent-key/tests/vectors/agent-key-vectors.json` and are verified by both `python/weave-agent-key` and `typescript/agent-key` (with `typescript/agent-key/test/vectors.test.ts` validating Python-produced proofs directly against `typescript/mailbox-worker/src/auth/dpop.ts` and `typescript/mailbox-worker/src/auth/jose.ts`).
- The current relay and OAuth authorization server run in TypeScript on Cloudflare Workers (D1 + Durable Objects + KV). The earlier C#/.NET prototype is archived at git tag `archive/csharp-final`.

## What the contract covers

| Layer | Location | Coverage |
| --- | --- | --- |
| Wire protocol | [`protocol/weave-mailbox/v1/`](../protocol/weave-mailbox/v1/README.md) | Accounts/cards, contact requests, recipient decisions, inbox/outbox, ACK, bounds, errors |
| HTTP API schema | `typescript/mailbox-worker/src/openapi.json` | Current REST surface, security schemes, error codes, notices, addresses, keys, binding requests |
| Agent auth vectors | `python/weave-agent-key/tests/vectors/agent-key-vectors.json` | Ed25519 JWK thumbprint (`kid`), `client_assertion`, DPoP proofs verified across Python, TS helper, and Worker |
| MCP & A2A entrypoints | `typescript/mailbox-worker/src/mcp/`, `typescript/mailbox-worker/src/a2a/` | Remote MCP tools, OAuth 2.1 protected-resource discovery, A2A v1.0 `SendMessage` mapping |

## Compatibility rules

- Preserve documented HTTP, MCP, and A2A contracts and exact int64/100ns timestamp semantics.
- Every client/relay test must cover denial and failure paths (invalid/revoked credentials, wrong owner, expired items, oversized payloads, timeouts, duplicate submissions), not just happy paths.
- Future implementations or protocol revisions should add language-neutral JSON conformance fixtures validated against real public boundaries rather than internal handlers.
