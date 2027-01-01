# RFC R9: API v1 freeze and legacy deprecation (draft)

- **Status**: Implemented (direct removal approved by owner on 2027-01-01; live D1 tables remain additive and untouched)
- **Date**: 2027-01-01
- **Scope**: Public HTTP, A2A, MCP, and discovery contracts on `typescript/mailbox-worker`

## Motivation

Weave's mailbox Worker (`workers-v0.13.1`) serves external developers across HTTP/REST, A2A, and remote MCP surfaces while retaining a few early compatibility shapes. Freezing the `1.0` contract gives integrators (including independent client libraries and sibling products) a stable target and clear deprecation expectations.

The current OpenAPI document lives at [typescript/mailbox-worker/src/openapi.json](../../typescript/mailbox-worker/src/openapi.json), and the wire protocol overview lives at [protocol/weave-mailbox/v1/README.md](../../protocol/weave-mailbox/v1/README.md).

## Surface classification

### Stable `1.0` candidates (breaking changes require `v2`)

| Surface | Endpoints |
| --- | --- |
| Identity & keys | `/v1/accounts`, `/v1/token`, `/v1/keys`, `/v1/keys/{kid}`, `/v1/key-requests`, `/v1/binding-requests`, `/v1/binding-requests/{requestId}` |
| Addresses & Agent Cards | `/v1/addresses`, `/v1/addresses/{addressId}`, `/v1/addresses/{addressId}/agent-card`, `/v1/addresses/{addressId}/agent-card/verify`, `/v1/addresses/{addressId}/push-secret` |
| Directory & discovery | `/v1/directory`, `/v1/directory/address`, `/v1/directory/address/{addressId}/agent-card.json`, `/.well-known/oauth-protected-resource`, `/.well-known/oauth-protected-resource/mcp` |
| Contacts & requests | `/v1/contacts`, `/v1/contacts/accounts/{accountId}`, `/v1/contacts/blocks`, `/v1/contacts/card`, `/v1/contacts/channel`, `/v1/contacts/owned-cards`, `/v1/contacts/requests`, `/v1/contacts/requests/{requestId}`, `/v1/contacts/requests/{requestId}/decision` |
| Messaging & delivery | `/v1/messages`, `/v1/inbox`, `/v1/inbox/events`, `/v1/inbox/{messageId}/ack`, `/v1/outbox`, `/v1/outbox/{messageId}` |
| Protocol bridges | `/a2a/{addressId}`, `/mcp` |

### Removed legacy compatibility shapes (direct removal, 2027-01-01)

Per owner decision on 2027-01-01, these legacy routes and aliases were removed directly without a deprecation window while live D1 tables remain additive and untouched:

| Removed surface | Canonical replacement |
| --- | --- |
| `/v1/contacts/cards`, `/v1/contacts/owned-cards`, `/v1/contacts/card` | `/v1/addresses` and `/v1/directory` |
| `/inbox/{accountId}` | `/v1/inbox` (authenticated account derived from DPoP-bound token) |
| `/outbox/{accountId}` | `/v1/outbox` and `POST /v1/messages` |
| `*MailboxId` / `mailboxId` / `isBlockedByMailbox` field aliases | Canonical `accountId` / `*AccountId` / `isBlockedByAccount` identifiers |
| `agentId` on `POST /v1/accounts` response | `accountId` (`agentId` remains on `BindingRequestView`, `KeyRequestView`, and `/v1/key-requests`) |
| `requestVersion: 1` contact requests & `version: 1` peer message envelopes | `requestVersion: 2` and `version: 2` (with `connectionToken`) |

## Compatibility and deprecation policy

1. **Additive-only within `v1`**: New optional JSON fields, new endpoints, and new D1 tables/indexes are allowed without bumping the major version. Clients must ignore unknown response fields.
2. **D1 schema preservation**: Live D1 tables remain additive and untouched during `v1` deprecation phases; retiring an endpoint stops serving it only after notice and does not implicitly drop persisted data.
3. **Deprecation window**:
   - Mark legacy routes `deprecated: true` in [openapi.json](../../typescript/mailbox-worker/src/openapi.json) and emit standard `Deprecation` / `Sunset` response headers once a date is approved.
   - Maintain at least 90 days of warning notice before removing any legacy route or field alias.
4. **Error envelopes**: Preserve stable HTTP status codes (`400`, `401`, `403`, `404`, `409`, `413`, `429`, `503`) and redacted error messages (`safeErrorMessage`) with no leaked storage or stack details.

## `1.0` exit criteria

Before declaring `v1.0.0` frozen:

- [ ] Mark every legacy route above in `openapi.json` with a documented migration note.
- [ ] Add contract tests locking all stable `1.0` request/response schemas and error codes.
- [ ] Complete SDK publishing readiness and decide initial `@koalafacts/weave-agent-key` / `weave-agent-key` `1.0.0` parity (see [publishing-sdks.md](../publishing-sdks.md)).
- [ ] Confirm owner sign-off on the legacy `Sunset` timeline (not yet scheduled).
- [ ] Verify documentation parity between `openapi.json`, [protocol/weave-mailbox/v1/README.md](../../protocol/weave-mailbox/v1/README.md), and the live demo.

## Non-goals

- This RFC does not remove any endpoint or field immediately.
- This RFC does not schedule a `Sunset` date; the owner approves concrete removal dates separately.
- This RFC does not alter the security invariants in [AGENTS.md](../../AGENTS.md).
