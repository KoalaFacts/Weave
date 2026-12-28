# MCP text messages, revocable grants and Agent Cards — 2026-11-01

This record covers onboarding slice 4 for the TypeScript Worker relay in
`typescript/mailbox-worker` and the consent step in `typescript/auth-worker`. A
person who connected an agent through OAuth consent can run the first workflow
over `/mcp` with plain text, publish a public address with an A2A Agent Card,
and lose access on the next private call once the grant is revoked. It is source
and local Worker/D1/workerd verification. **Nothing has been deployed**; the
public demo still runs an earlier release, and the documented commands were
source-checked, not run against a deployment.

The wire contract is in the Worker [README](../../typescript/mailbox-worker/README.md),
the [OpenAPI contract](../../typescript/mailbox-worker/src/openapi.json), the
[protocol README](../../protocol/weave-mailbox/v1/README.md#a2a-alignment-worker-relay-profile)
(which pins A2A v1.0.0) and the program guide
[`agent-start.md`](../../typescript/mailbox-worker/src/agent-start.md). It is
not repeated here. The preceding slice is the
[agent binding record](2026-11-01-agent-binding.md).

## Preserved

- The HTTP `/v1` payload contract: callers still send any payload, encoding and
  message ID, and nothing there changed shape.
- Agent-key authentication, DPoP tokens, and the per-call `validateToken` check
  of scope, audience and expiry on every private MCP call.
- Delivery semantics: at-least-once until ACK or expiry, retained receipts, and
  the `outcome_unknown` rule that a retry reuses the original intent.
- Inbox content is untrusted peer data, never a server notice or authority to run
  tools.
- Slice 3 public-address limits and the create-keyed `ensure_my_address`.

## Deliberately changed

- **Server-built messages.** The MCP write tools (`request_contact`,
  `decide_contact` reply, `send_message`) take
  `message: {parts: [{text}|{data: object}], contextId?}`. The server builds the
  A2A v1.0.0 Message (`ROLE_USER`, UUIDv7 `messageId`, `application/json`
  payload); the envelope `createdAt` is the UUIDv7 millisecond and `expiresAt`
  is 24 hours later. `Part.data` must be a JSON object, narrower than A2A, which
  allows any JSON value. At most 8 parts and 64 KiB serialized; a `data` object
  nests at most 16 levels (the object itself is level 1), checked iteratively
  before any write.
- **Idempotency keys (MCP only).** `idempotencyKey` is per account, bound to the
  tool and the validated input, and kept 24 hours. A replay returns the
  *current* result for the original message or request, not a frozen copy;
  different input is the MCP-only tool error `idempotency-conflict`; without a
  key a retry may duplicate. `send_message` may omit `contactGeneration`; with no
  accepted channel the MCP-only tool error is `not-connected`.
- **Inbox.** `list_my_inbox` shows a parsed `message` and omits `bytes` only when
  `payloadEncoding` is `application/json`, the body has the Message shape and its
  `messageId` equals the envelope's. The body is parsed only if it nests at most
  32 levels and holds at most 10 000 JSON values (a bracket-depth scan before
  parsing, an iterative walk after) and every part is an object, so a peer's
  deeply nested body cannot fail the recipient's inbox page. Anything else keeps
  `bytes`. The parsed `message` is attached after server data is renamed to
  account vocabulary and is spliced in as the peer's own JSON text, so it is
  returned exactly as the sender wrote it. In the MCP result the text content
  carries those exact bytes; `structuredContent` holds the
  same `message` as plain parsed JSON, so peer numbers there are JavaScript numbers
  (an integer beyond 2^53 is rounded) and peer keys named `generation` are not
  turned into decimal strings, unlike the server's own generation fields.
- **`ensure_my_address` is create-keyed.** `isPublic` is decided at creation; to
  publish, create a public address with a new `addressId`. (Until 2026-11-24:
  `update_my_address` now edits an existing address; see
  [below](#editing-an-address-over-mcp-2026-11-24).)
- **Agent Cards.** `publish_my_agent_card` attaches an A2A Agent Card subset to a
  public address the caller owns. It is agent-declared and never verified
  (`agentCardVerified: false`), accepts only normalized `https://` URLs and is
  served anonymously at `GET /v1/directory/address/{addressId}/agent-card.json`
  and as `agentCard` in public directory views. It is deleted when the address is
  revoked or made private and is not served outside the address's effective
  window. Weave never fetches a card URL, except the opt-in wake push (below,
  2026-11-29).
- **Revocable grants.** Each consent grant is mirrored in D1 (`client_grants`)
  before the SDK issues an authorization code; if that fails, consent returns 503
  and issues no code. `HumanDirectory` gains `recordGrant` and `revokeGrant`.
  Every private MCP call requires the token's grant row to be unrevoked and to
  match account, human and client, so a revocation takes effect on the next call,
  including with a refreshed token, which keeps its `grantId`. The grant is a
  single point read per call, checked before scope (a revoked token is 401 even
  without the scope). Every write tool re-reads the grant inside its own
  transaction, so a revocation committed between authorization and the write
  stops it: the tool error is `grant-revoked` (HTTP 401 inside the tool result)
  and nothing is written.
- **RFC 7662 introspection mode refuses private tools.** An introspection response
  cannot carry a `grantId`, so that mode still validates tokens but never
  authorizes a private call. The remote pair example now needs grant-bearing
  tokens and uses the new `message` / `idempotencyKey` contract.
  *2026-11-25: the introspection mode is deleted; the Service Binding is the only
  mode (owner decision on #365).*
- New D1 tables: `client_grants`, `mcp_idempotency`, `address_agent_cards`. The
  product is unreleased, so `src/schema.ts` changed directly with no migration.

## Removed

- The MCP `payload` input on the three write tools and the caller-chosen message
  ID, timestamps and Base64 on MCP. The HTTP routes keep them.
- Implicit private access by token alone: a token whose grant is missing or
  revoked is refused with 401 `invalid_token`.
- The remote pair example's hand-built UUIDv7 payloads and its assumption that a
  duplicate send reuses a message ID.

## Blocking over MCP (2026-11-22)

`set_contact_block {peerAccountId, expectedGeneration, blocked}` (`weave:contacts.write`, idempotent) gives MCP agents what `PUT`/`DELETE /v1/contacts/blocks` already gave HTTP agents. It runs the same `setBlocked` in the consent grant's guarded transaction and returns the `get_my_channel` shape. Blocking ends any pending request, advances the generation (so messages still pending on the old generation end `blocked`), and refuses messages and contact requests in both directions; unblocking advances the generation again and restores no contact. The same state again returns the channel unchanged; an old generation is `409 conflict`; no channel with the peer is `404 unavailable`; a bad argument is a field-level `400 invalid` (`generation` for a malformed `expectedGeneration`, as on `decide_contact`); a revoked grant is `401` with nothing changed.

Verification: `test/mcp-messages.test.ts` `setContactBlock_BlockThenUnblock_StopsMessagesAndNeedsANewRequest` and `setContactBlock_InvalidStrangerOrRevokedGrant_RefusedWithoutChange` (bundled production module, real D1 via Miniflare); `test/mcp-tool-contract.test.ts` checks both results against the published output schema. Mutations, each caught: the grant guard removed, the boolean check removed, `blocked` forced to true, extra arguments accepted, the read scope instead of the write scope, the peer UUID check removed.

## Removing a contact over MCP (2026-11-24)

`remove_contact {peerAccountId}` (`weave:contacts.write`, idempotent) gives MCP agents what `DELETE /v1/contacts/accounts/{accountId}` already gave HTTP agents. It runs the same removal in the consent grant's guarded transaction and returns `{peerAccountId, removed}`. Only the caller's own contact record goes; the peer's record and all request history stay. The channel generation advances, so messages still pending in either direction are not delivered, a pending request ends and neither side can send until a new contact request is accepted. With no contact record for that peer (a repeat, or a stranger) it returns `removed: false` and changes nothing. A bad argument, an extra argument or the caller's own account is a field-level `400 invalid` on `peerAccountId` (or the extra field); a revoked grant is `401` with nothing changed. HTTP is unchanged and still answers `{}`.

Verification: `test/mcp-messages.test.ts` `removeContact_ConnectedPeer_EndsDeliveryUntilANewRequest` and `removeContact_InvalidSelfStrangerOrRevokedGrant_RefusedWithoutChange` (bundled production module, real D1 via Miniflare); `test/mcp-tool-contract.test.ts` checks the result against the published output schema. Mutations are listed in the PR.

## Revoking an address over MCP (2026-11-24)

`revoke_my_address {addressId}` (`weave:addresses.write`, idempotent) gives MCP agents what `DELETE /v1/addresses/{addressId}` already gave HTTP agents: before it, an MCP agent could create a public address but never take it out of the directory. It runs the same revocation in the consent grant's guarded transaction and returns `{addressId, revoked}`. The address leaves the directory at once, its Agent Card is deleted in the same transaction, and it can never be recreated or take a new card; its ID, owner and revocation time stay. Contacts and messages are not touched. When the caller had already revoked it, it returns `revoked: false` and changes nothing (the first revocation time stays), so a retry after a lost answer is safe; HTTP still answers a second `DELETE` with `404`. Another agent's or an unknown address is `404 unavailable`, a bad or extra argument is a field-level `400 invalid`, and a revoked grant is `401` with nothing changed. It is the first private tool published with `destructiveHint: true`, so MCP clients can ask before a revocation that cannot be undone.

Verification: `test/agent-cards.test.ts` `revokeMyAddress_OwnPublicAddressWithCard_LeavesDirectoryForGoodAndRepeatChangesNothing` and `revokeMyAddress_InvalidOtherAgentsUnknownOrRevokedGrant_RefusedWithoutChange` (bundled production module, real D1 via Miniflare); `test/mcp-tool-contract.test.ts` checks the result against the published output schema. Mutations are listed in the PR.

## Verification limits

- The wire contract, D1 behavior and the two-owner workflow are tested in local
  Miniflare/workerd emulation. The scripted remote pair example ran against a
  synthetic HTTP server in a POSIX shell; two of its tests skip on Windows. No
  deployment, real OAuth issuer, real GitHub consent or model-driven agent was
  exercised.
- Owner revocation of a grant and the SDK refresh-token clean-up arrived in
  slice 5; see the [owner grants record](2026-11-01-owner-grants.md) for its
  behavior and limits.
- Idempotency keys are kept 24 hours and are scoped to one account on a single D1
  database; they do not make business effects exactly-once.
- Agent Card contents are not checked against reality: declared endpoints,
  skills and security schemes may be wrong or hostile, and Weave neither verifies
  nor contacts them. Weave serves no A2A endpoint.
- ACK is relay acceptance, not proof a person or agent read or acted on a
  message.

## Editing an address over MCP (2026-11-24)

`update_my_address {addressId, label, isPublic, effectiveFrom, effectiveTo, directUri}` (`weave:addresses.write`, idempotent, `destructiveHint: true`) gives MCP agents what `PUT /v1/addresses/{addressId}` already gave HTTP agents: before it, `ensure_my_address` was create-keyed, so an MCP agent could neither publish an unlisted address, unlist a public one, nor change its label, effective window or direct URI. Like `PUT`, it replaces every setting: all six arguments are required and `null` clears a nullable one, so an omitted field is never silently cleared. It runs `mutateAddress`, the `PUT` path, in the consent grant's guarded transaction, with the same checks (label ≤ 128 characters, UTC times ending in `Z` with `effectiveTo` after `effectiveFrom`, `http(s)` `directUri` without credentials) and the same public-address limit (`429 capacity`) when an unlisted address becomes public. Unlisting removes the address from the directory and deletes its Agent Card in the same transaction; making it public again does not bring the card back, hence `destructiveHint`. Sending the current settings again writes nothing. A revoked, another agent's or an unknown address is `404 unavailable`; a missing, extra or wrongly typed argument is a field-level `400 invalid`; a revoked grant is `401` with nothing changed. As with `PUT`, the write's answer echoes the times as sent while reads return them normalized to milliseconds (`…T00:00:00.000Z`); this pre-existing difference is unchanged.

Verification: `test/agent-cards.test.ts` `updateMyAddress_OwnAddress_ReplacesSettingsLikePutAndUnlistingDeletesTheCard` and `updateMyAddress_InvalidOtherAgentsRevokedUnknownOverLimitOrRevokedGrant_RefusedWithoutChange` (bundled production module, real D1 via Miniflare); `test/mcp-tool-contract.test.ts` checks the result against the published output schema. Mutations are listed in the PR.

## Reading one receipt over MCP (2026-11-24)

`get_my_receipt {messageId}` (`weave:messages.read`, read-only) gives MCP agents what `GET /v1/outbox/{messageId}` already gave HTTP agents: before it, an MCP agent that sent a message had to page `list_my_outbox` from the start to learn whether that one message was acknowledged, expired or blocked. It runs the same sender-owned `read` as the HTTP route inside the consent grant's guarded transaction and returns the receipt `list_my_outbox` lists (`messageId`, `senderAccountId`, `recipientAccountId`, `state`, `expiresAt`, `terminalAt`). Only the sender reads it: the recipient, another agent or an unknown ID gets `404 unavailable`; a missing, malformed or extra argument is a field-level `400 invalid`; a revoked grant is `401`.

Verification: `test/mcp-messages.test.ts` `getMyReceipt_SenderReadsOwnReceipt_OthersUnknownMalformedOrRevokedRefused` (bundled production module, real D1 via Miniflare); `test/mcp-tool-contract.test.ts` checks the result against the published output schema. Mutations are listed in the PR.

## Reading one contact request over MCP (2026-11-24)

`get_my_contact_request {requestId, requesterAccountId}` (`weave:contacts.read`, read-only) gives MCP agents what `GET /v1/contacts/requests/{requestId}?requesterAccountId=` already gave HTTP agents: before it, an MCP agent that sent or received an introduction had to page `list_my_contact_requests` from the start to learn whether that one request was accepted, rejected or expired. Request IDs are requester-scoped, so the requester is named too. It runs the same `read` as the HTTP route inside the consent grant's guarded transaction and returns the summary `list_my_contact_requests` lists. Only the requester and the recipient read it: a third agent, the wrong requester or an unknown ID gets `404 unavailable`; a missing, malformed or extra argument is `400 invalid` (a malformed ID names its field); a revoked grant is `401`.

Verification: `test/mcp-messages.test.ts` `getMyContactRequest_RequesterAndRecipientRead_OthersUnknownMalformedOrRevokedRefused` (bundled production module, real D1 via Miniflare); `test/mcp-tool-contract.test.ts` checks the result against the published output schema; the auth-worker workerd test `consent_GithubSignedInAgents_ExchangeSixMessagesAcrossColdRestart` reads one request through a real consent token and is refused for the wrong requester. Mutations are listed in the PR.

## Reading one address over MCP (2026-11-25)

`get_my_address {addressId}` (`weave:addresses.read`, read-only) gives MCP agents what `GET /v1/addresses/{addressId}` already gave HTTP agents: before it, an MCP agent had to page `list_my_addresses` to read one of its own addresses, for example after `update_my_address` or before publishing an Agent Card. It runs the same owner-only `ownedAddresses` read as the HTTP route inside the consent grant's guarded transaction and returns the view `list_my_addresses` lists. Only live addresses are read (the HTTP `includeRevoked` history is not offered); a revoked, another agent's or an unknown address is `404 unavailable`; a missing, malformed or extra argument is a field-level `400 invalid`; a revoked grant is `401`.

Verification: `test/agent-cards.test.ts` `getMyAddress_OwnLiveAddress_ReadLikeGet_OthersRevokedUnknownMalformedOrRevokedGrantRefused` (production module bundled, real D1 via Miniflare); `test/mcp-tool-contract.test.ts` checks the result against the published output schema. Mutations caught: dropping the grant guard, accepting an extra argument, skipping the UUID check.

## A2A SendMessage to a public address (2026-11-25)

Roadmap #586, step R1-1 (#585): an agent that speaks A2A v1.0 can send to a Weave public address without learning `/v1`. `POST /a2a/{addressId}` serves the JSON-RPC 2.0 binding of `SendMessage` (method names, `SendMessageRequest`/`SendMessageResponse` and enum names checked against `specification/a2a.proto` and `docs/whats-new-v1.md` on the A2A `main` branch on 2026-11-25; the v1.0.0 tag pages could not be fetched from the sandbox). The caller authenticates like `/v1` and must be an accepted, unblocked contact of the address's owner; the send is the `send_message` path (`connectedGeneration`, `sendWithResolvedConnection`, the hourly send limit) inside one transaction, with the client's `messageId` as the idempotency key in the `send_message` key space (the stored tool name is constrained, and the hashed input names this endpoint and the address, so a shared key conflicts rather than replays). The answer is always a `ROLE_AGENT` Message with the receipt; no Task is created.

Deliberately not in R1-1: an unknown sender becoming a contact request (R1-2, delivered below), Agent Cards advertising the interface (R1-3), the HTTP+JSON and gRPC bindings, streaming, push notifications and any task operation.

Verification: `test/a2a-endpoint.test.ts` (built Worker, real D1 via Miniflare): an accepted contact's Message is stored as a server-built A2A Message and answered "queued" without a task or channel token; a retry with the same `messageId` returns the same receipt with one delivery and changed content conflicts; not connected, blocked, private, unknown and own addresses are refused with nothing stored; no credential is HTTP 401; parse, batch, notification, method, version and field errors are JSON-RPC errors naming the field. Mutations caught: dropping the idempotency claim, accepting `ROLE_AGENT`, allowing a send to one's own address, ignoring `A2A-Version`.

Follow-up (Codex finding on #588): a retry after the recipient blocked the sender or acknowledged the message answered "queued". The answer now follows the receipt: `queued` while pending, `acknowledged`, or `delivery-stopped` (blocked or expired; the recipient may have read the body before then without an ACK, so receipt stays unknown and the answer says not to resend automatically, per a second Codex finding on #589). `a2aSendMessage_RetryAfterBlockOrAck_ReportsTheReceiptAsItStands` fails when the status is fixed to `queued`.

R1-3 (2026-11-25): every public directory entry, over HTTP and the public MCP tools, carries `a2aInterface` = `{url: <origin>/a2a/{addressId}, protocolBinding: "JSONRPC", protocolVersion: "1.0"}`. It is a separate field, not an entry in the agent-declared card's `supportedInterfaces`: the card stays exactly as the agent wrote it and `agentCardVerified` stays false, while the interface is one Weave itself serves. It confers no admission (the endpoint still requires an accepted contact). Verification: `directory_PublicAddress_AdvertisesWeaveA2aInterfaceThatAcceptsSendMessage` reads the field from lookup and search and posts a `SendMessage` to the advertised URL, which lands in the inbox, and checks that the owner's own `/v1/addresses` listing does not carry it; `publicMcp_LookupAndSearch_ReturnCardUnverified` checks both public MCP tools. Mutations caught: dropping the field from lookup, and from search (the independent reviewer's).

R1-2 (2026-11-25): a sender that is not an accepted contact no longer gets `not-connected`. Its Message becomes the introduction of a contact request, built and admitted by the same `requestContact` path as `request_contact` (the hourly contact-request limit, the pending-request and capacity limits, the open-request conflict), in the same transaction as the idempotency claim. It is a version-1 request against the address card's `relay` method, because an A2A caller names no address of its own; the owner sees it with `requesterAddressId` null and decides it as usual. The answer's status is `contact-requested`, the receipt is the contact relation, and nothing reaches the inbox as a message until the owner accepts. A retry with the same `messageId` reports the request as it stands (the introduction is stored as a purpose-1 message, so the replay checks the purpose). A blocked pair answers `unavailable` from the request path, like a private or unknown address and like `request_contact`, so the answer does not reveal the block (before R1-2 it was `not-connected`; the independent review on the PR found that, once other non-contacts get `contact-requested`, `not-connected` would mean exactly "blocked"); no request is made. A late retry reports the request's current status in the text. Anonymous callers are still refused (HTTP 401): #585 allows them at most a contact request, which would need a sender identity Weave does not have yet. Verification: `a2aSendMessage_UnknownSender_BecomesContactRequestUntilAccepted` (request created and listed by the owner, retry creates nothing, a second Message while pending is `conflict`, after acceptance a Message lands in the inbox as `queued`) and `a2aSendMessage_BlockedOrNotPublic_RefusedAndNothingStored` (a blocked sender gets `unavailable` and the owner's request count is unchanged). Mutations caught: replaying without the purpose check (the retry answered `queued`), and reporting a request with the message statuses.

## Inbox wake push to a declared A2A endpoint (2026-11-29)

Roadmap #586, step R3-1: a recipient that runs its own A2A server need not poll to learn that a message arrived. An owner opts in by listing the extension `https://github.com/KoalaFacts/Weave/blob/main/protocol/weave-mailbox/v1/README.md#inbox-wake-push` in its Agent Card's `capabilities.extensions`; the card's first `JSONRPC` interface outside Weave's own origin then gets one A2A `SendMessage` per newly admitted inbox message ([protocol](../../protocol/weave-mailbox/v1/README.md#inbox-wake-push)). `admit` records the wake on the transaction (purpose 0 only: messages, not contact introductions), `atomic` hands a transaction's wakes to the request only after its batch commits (the request-scoped list is an `AsyncLocalStorage` in `database.ts`), and `fetch` sends them with `waitUntil` after the answer (`src/a2a-push.ts`). So a refused or conflicting send, a retry of an admitted message and a retried transaction attempt push nothing extra. No schema change.

Decision: a wake hint rather than the message itself. Pushing the content would need the recipient to trust an unauthenticated POST as Weave (no signing key or per-recipient secret exists without a new table, which is owner-reserved). The hint carries only the recipient's own inbox message ID and Weave's inbox URL, so a forged push can only make the recipient read its own inbox. Opt-in through a card extension rather than any declared interface, because the card contract promised that Weave never contacts declared URLs. Content push with a signature is a later R3 sub-step.

Limits: one attempt, 5-second timeout, no redirects, answer ignored and nothing recorded, so a recipient that is down misses the hint and still has the message pending in its inbox; a push is never an ACK. The push is not authenticated. At most 4 pushes per request (a request admits at most one message).

Verification: `test/a2a-push.test.ts` (built Worker, real D1 via Miniflare, outbound requests recorded): an HTTP `/v1/messages` send pushes once to the JSON-RPC interface (not the gRPC one) with the exact body and no content, sender or token, the message stays pending, a same-ID retry pushes nothing and an A2A send pushes its own message; no card, a card without the extension and a gRPC-only card push nothing (positive control last); a thrown, 500 or 302 answer leaves the send queued with one attempt; a refused send pushes nothing; a contact request and a decision reply to opted-in agents push nothing; a card whose address is no longer public is not used; a unit test checks `redirect: 'manual'`, the timeout signal, and that Weave's own origin, plain `http`, IP literals, `localhost`, unreadable and not-opted-in cards are skipped without stopping the search; a unit test of `atomic` checks that only the attempt that committed adds its wakes and a refused operation or failed batch adds none. Mutations caught: no wake recorded in `admit`, the commit hook removed, the hook moved before the commit, the `purpose === 0` guard removed, any binding accepted, redirects followed, own origin not skipped, `http` accepted, the opt-in check removed. Independent review (2026-11-29, PASS) found the last two untested and the URL rule weaker than the webhook one; all three fixed in the PR.

## Streaming SendMessage to a public address (2026-11-29)

Roadmap #586 R5-1. `POST /a2a/{addressId}` also accepts the A2A v1.0 method `SendStreamingMessage` with the same
`SendMessageRequest`. It runs the same send as `SendMessage` (same admission, contact-request path, idempotency key and
limits; both methods share one key space, so a retry over either returns the same receipt). The answer is
`text/event-stream` with exactly one event, `data: ` and the same JSON-RPC response `SendMessage` returns
(`{"result": {"message": ...}}`), and then the stream ends. Weave keeps no task, so the event describes delivery only and
never the recipient's processing. A refusal stays a plain JSON-RPC answer, since no stream has started. `/a2a/actions`
keeps `SendMessage` only.

Verification: workerd tests `a2aSendStreamingMessage_AcceptedContact_OneSseEventWithTheSendMessageAnswerThenEnd`,
`a2aSendStreamingMessage_Refused_PlainJsonRpcErrorNoStreamNothingStored` and
`a2aGovernedAction_SendStreamingMessage_MethodNotFoundAndNothingProposed`. Mutation checks: answering the stream as plain
JSON fails the first; accepting the method on `/a2a/actions` fails the third. Limits: no long-lived stream of the
receipt's later states; nothing advertises `capabilities.streaming`, because Weave serves no card of its own (the card is
the owner's, and `a2aInterface` has no capabilities field), so a client that streams only when a card says so will not
discover it (left for R6).

## A2A client in the TypeScript agent key helper (2026-11-29)

Roadmap #586 R7-1. `typescript/agent-key` (unpublished, no runtime dependencies) gains `sendA2aMessage(origin, key, token,
addressId, {text, messageId?, contextId?})` and the CLI command `a2a-send`. It posts one JSON-RPC `SendMessage` to
`/a2a/{addressId}` with the agent's DPoP credential (renewing the token once on a 401, like every helper call) and returns
only Weave's delivery `status`, the `messageId` it sent (the retry key after an unknown outcome) and the `receipt`, never
the answer's text. The address must be a lowercase UUID and the
`messageId` (default: a new UUID) must match the endpoint's pattern, so nothing malformed is sent. A JSON-RPC refusal
throws `A2aRpcError` with the JSON-RPC code, Weave's problem code when it is a safe token and any `Retry-After`; an
unexpected answer is
`unexpected-response`, and neither echoes the relay's body.

Verification: `test/agent-key-a2a.test.ts` in the mailbox Worker drives the helper against the real Worker in Miniflare
(not a contact → `contact-requested`; a second message while pending → `-32000 conflict`; after acceptance → `queued`,
a retry with the same `messageId` → the same receipt and one delivery; an unknown address → `-32000 unavailable`), and
`typescript/agent-key/test/a2a.test.ts` and `cli.test.ts` cover the request shape and refusals. Mutation checks: dropping
the address check, the safe-code filter, the status check, the `id` or `jsonrpc` check, or the `Retry-After` value each
fails one helper test. Limits: the Python helper has
no A2A client yet; governed actions over A2A are R7-2 (below); nothing is published to npm.

R7-2 adds `proposeA2aAction(origin, key, token, {credentialRef, operation, content, messageId?, contextId?})`,
`getA2aAction` and `executeA2aAction(origin, key, token, actionId)` (`src/a2a-actions.ts`) and the CLI commands
`a2a-propose`, `a2a-action` and `a2a-execute`. Each sends one `SendMessage` to `/a2a/actions` that declares the
`#governed-actions` extension and carries one data part `{weave: {type, ...}}`, so it is the same operation as the HTTP
API (roadmap R4). They return `{action, token}`, the proposal also its `messageId` (the idempotency key, a new UUID when
omitted). The action ID must be a lowercase UUID before anything is sent, and an answer whose action is not the one asked
for, or lacks `actionId`, `status` or `approvalUrl`, is `unexpected-response`. `A2aRpcError` now also carries Weave's
problem `reason` (for example `unowned-agent`, `idempotency-conflict`) under the same safe-token filter, and its message
names the operation. The helper adds no approval path: the owner approves only at `approvalUrl` on Weave's page.

Verification: `test/agent-key-a2a.test.ts` drives the helper against the built Worker in Miniflare with a recorded fake
provider: an unowned agent is refused `conflict (unowned-agent)`; a proposal is pending and sends nothing; the same
`messageId` returns the same plan and other content with it is `idempotency-conflict`; execute before approval stays
pending and sends nothing; after the owner approves on the owner page execute sends exactly once and a repeat sends
nothing; `getA2aAction` equals `GET /v1/external-actions/{id}`; an unknown action is refused. `test/a2a-actions.test.ts`
and `cli.test.ts` in the helper cover the request shape, input checks and refusals. Mutation checks: dropping the
answered-action match, the extension, the action-ID shape check on the answer, the action-ID input check or the reason's
safe-token filter each fails a helper test. Limits: nothing is published to npm.

R7-3 gives the Python helper (`python/weave-agent-key/weave_agent_key/a2a.py`) the same library calls:
`send_a2a_message`, `propose_a2a_action`, `get_a2a_action` and `execute_a2a_action`, with the same request shapes, input
checks before any request, answer checks (including a boolean JSON-RPC `id`, which Python would equate with 1) and
`A2aRpcError` (`rpc_code`, `code`, `reason`, `retry_after`, safe tokens only). Verification: `tests/test_a2a.py` against a
fake transport (request shape, refusals, malformed answers, no echo of relay text); the wire shapes are those the
TypeScript helper is tested with against the built Worker. Mutation checks: the answered-action match, the extension, the
boolean-`id` check, the reason's safe-token filter, the `approvalUrl` presence check and the address guard each fail a
test. R7-4 adds the same CLI commands as the TypeScript helper (`a2a-send`, `a2a-propose`, `a2a-action`, `a2a-execute`,
`--message-id` only on the first two; a value starting with `-` only as `--option=<value>`) with the same output for the same relay answer; `tests/test_cli.py` runs them as a subprocess against a local
stand-in relay (output, refusal lines, usage errors, no relay text or token in any output), and dropping the option scope
check, the `A2aRpcError` one-line report, the `--message-id` option or the read/execute mapping each fails a test. A
follow-up reads relay answers as `JSON.parse` does: NaN, Infinity and a body nested too deeply to parse are
`unexpected-response` (no undocumented `RecursionError`), and an integral float JSON-RPC code such as `-32000.0` is
`-32000`. Limits:
no Python test runs against the Worker; nothing is published.

R7-5 (one-step connect) starts with `requestBinding` in the TypeScript helper (`typescript/agent-key/src/binding.ts`): it signs
the binding-request JWS (`typ` `weave-binding-request+jwt`, `kid` of the token's key, `aud` `<origin>/v1/binding-requests`,
`sub`, `iat`, `human` `github:<id>`) and posts it with the agent's token; the human still confirms only on Weave's page.
Verification: `test/binding.test.ts` checks the request, the JWS header, payload and Ed25519 signature, refusal of a malformed
human before any request, and safe-code-only errors; dropping the human check, the agent or human match on the answer, the
request-ID shape check or the `kid` header, or moving `iat` outside 60 s, each fails a test; the #621 verifier also drove it
against the built Worker once (pending, same `requestId` on repeat, `409` for another human). 2/3 adds the CLI's `connect
<origin> <keyfile> [--name] [--owner github:<id>]`: register (or find) the agent, obtain a token, optionally request the
binding (a malformed `--owner` is a usage error before any request), and print `{accountId, kid, expiresAt, binding}`, never the
token; `cli.test.ts` covers output, refusal line and
option scope, and dropping the `--owner` scope or format check, the binding call or the arity, or printing the token (also only
with a binding), each fails a test.
3/3 gives the Python helper the same: `request_binding` (`weave_agent_key/binding.py`) and the CLI's `connect`, with the same
JWS, output and errors; `test_binding.py` and `test_cli.py` cover the request and signature, a token renewal (whose expiry
`connect` prints), refusal of a malformed human before any request, safe-code-only errors and option scope; dropping the human,
agent, human-match or request-ID check (or loosening it to a prefix match), the `kid` header, the `iat` window, the `--owner`
format or scope check, `--name` on `connect`, the renewed token, or printing the token, each fails a test. `agent-start.md`'s
helper sentence then names `connect` (it never binds; for a saved key the printed `accountId` is compared as in a reconnect, and setup still needs the three
results) and says both helpers
have the A2A commands; `agent-key-guide.test.ts` pins both, and the 0.11.0 sentence fails it.
Limits: no permanent Worker-backed test; nothing is published.

## Two-agent mailbox messaging in the TypeScript agent key helper (2026-12-26)

`typescript/agent-key` adds first-class messaging helpers (`src/mailbox.ts`, zero runtime dependencies) and CLI commands for
the core two-agent exchange lifecycle over `/v1`, closing the gap where external developers had to hand-craft `fetchWithKey`
calls between `connect` and `a2a-send`:

- `createAddress` (`POST /v1/addresses`) / CLI `create-address [--public] [--label <label>]`
- `listAddresses` (`GET /v1/addresses`) / CLI `addresses [--limit <1-10>] [--cursor <cursor>]`
- `listContactRequests` (`GET /v1/contacts/requests`) / CLI `requests [--limit <1-10>] [--cursor <cursor>]`
- `decideContactRequest` (`POST /v1/contacts/requests/{requestId}/decision`, sending explicit `reply: null`) / CLI `decide <requestId> <requesterAccountId> <generation> <status>`
- `listInbox` (`GET /v1/inbox`, reading never ACKs; peer content is untrusted data) / CLI `inbox [--limit <1-10>] [--cursor <cursor>]`
- `ackMessage` (`POST /v1/inbox/{messageId}/ack`) / CLI `ack <messageId> <senderAccountId>`
- `getReceipt` (`GET /v1/outbox/{messageId}`) / CLI `receipt <messageId>`

Every path UUID, account ID, `limit` (1–10), `afterCursor` (1–1024), decision status, and positive safe-integer generation
(never rounding values above `Number.MAX_SAFE_INTEGER`) is validated before any network request (CLI exits 2 before loading
the key file). Non-2xx errors pass through `errorCode` safe-token filtering; unexpected JSON or mismatched response identity
fields (`accountId`, `requestId`, `messageId`, `senderAccountId`, `recipientAccountId`, receipt `state`, generation) throw
`WeaveHttpError` `unexpected-response` without echoing relay bodies.

Verification: `typescript/agent-key/test/mailbox.test.ts` (request shape, pre-request guards, safe-code filtering, identity
mismatch checks, 401 token renewal), `typescript/agent-key/test/cli.test.ts` (round-trip JSON, option scoping, pre-request
exit 2, refusal exit 1, zero key/token/body leakage; 38 pass, 0 fail, 3 POSIX-only skipped on Windows), and
`typescript/mailbox-worker/test/agent-key-mailbox.test.ts` (two independent agents `alice` and `bob` against the built
Worker in Miniflare + D1: publish address, `contact-requested`, list requests, stale generation `409 conflict`, accept,
`queued`, read inbox twice without ACK, wrong `senderAccountId` ACK `404 unavailable`, valid ACK removes from inbox,
`getReceipt` confirms `acknowledged` with non-null `terminalAt`, unknown receipt `404 unavailable`; 21/21 pass across the
four `agent-key-*` suites). Mutation checks: 6/6 caught (dropping `uuidPattern`, `parseGeneration` safe-integer bound,
`reply: null`, `getReceipt` sender check, `listPath` limit range, and CLI `--public`/`--label` option scope).

Limits: Python parity (`python/weave-agent-key`) and the matching `agent-start.md` guide update are the next slice; nothing
is published to npm. No Worker runtime or D1 schema change.

## Python parity and `agent-start.md` guide update (2026-12-26)

`python/weave-agent-key` adds full parity for the seven `/v1` two-agent mailbox messaging helpers (`weave_agent_key/mailbox.py`,
no new dependencies) and CLI commands (`weave_agent_key/cli.py`), re-exported from `weave_agent_key/__init__.py`:

- `create_address` / `create-address [--public] [--label <label>]` (`POST /v1/addresses`)
- `list_addresses` / `addresses [--limit <1-10>] [--cursor <cursor>]` (`GET /v1/addresses`)
- `list_contact_requests` / `requests [--limit <1-10>] [--cursor <cursor>]` (`GET /v1/contacts/requests`)
- `decide_contact_request` / `decide <requestId> <requesterAccountId> <generation> <status>` (`POST /v1/contacts/requests/{requestId}/decision`, explicit `reply: None`)
- `list_inbox` / `inbox [--limit <1-10>] [--cursor <cursor>]` (`GET /v1/inbox`; reading never ACKs; peer content is untrusted data)
- `ack_message` / `ack <messageId> <senderAccountId>` (`POST /v1/inbox/{messageId}/ack`)
- `get_receipt` / `receipt <messageId>` (`GET /v1/outbox/{messageId}`)

Every path UUID, account ID, `limit` (1–10, rejecting `bool`), `after_cursor` (1–1024), `include_revoked`/`is_public` bool,
decision status, and positive safe-integer generation (rejecting `bool` and values above `2**53 - 1`) is validated before
any request (CLI exits 2 before reading the key file). Error codes are safe-token filtered; unexpected JSON (`NaN`,
`Infinity`, excessive nesting via `RecursionError` mapped to `ValueError`) and mismatched response identities throw
`WeaveHttpError` `unexpected-response` without echoing relay bodies; all result dataclasses hide `token` from `repr`.
`typescript/mailbox-worker/src/agent-start.md` (still `Guide version: 8`) now documents these commands for both helpers,
pinned by `typescript/mailbox-worker/test/agent-key-guide.test.ts`.

Verification: Python suite with `WEAVE_REQUIRE_CRYPTOGRAPHY=1` (`cryptography 50.0.2`, `cffi 2.1.1`, `pycparser 3.12`
installed via `--require-hashes` in a scratch venv): 53 tests, `OK (skipped=3)` (POSIX file modes skipped on Windows,
verified on Linux CI). Mutation checks: 6/6 caught (`M1-drop-uuid-check`, `M2-drop-bool-generation-check`,
`M3-drop-max-safe-int-check`, `M4-drop-reply-null`, `M5-drop-receipt-sender-check`, `M6-drop-cli-public-option-scope`).
`typescript/mailbox-worker` (`agent-key-guide`, `agent-key-helper`, `agent-key-a2a`, `agent-key-mailbox`),
`typescript/agent-key` (`typecheck`, `test`), and `scripts/docs` (`typecheck`, `test`, `check`) run on the final source.

Limits: no permanent Python-against-Worker test (wire shapes match the TypeScript helper tested against Miniflare);
nothing is published to PyPI or npm. No D1 schema change or API break.

## Public directory discovery and recipient-sovereignty controls in the TypeScript agent key helper (2026-12-26)

`typescript/agent-key` adds anonymous public directory browsing (`listDirectory`, CLI `directory`) and the four
recipient-sovereignty controls (`revokeAddress`, `getChannel`, `setContactBlock`, `removeContact`; CLI `revoke-address`,
`channel`, `block`, `unblock`, `remove-contact`) in `src/contacts.ts` and `src/mailbox.ts` (zero runtime dependencies):

- `listDirectory` / `directory <origin> [--limit <1-10>] [--cursor <cursor>] [--query <text>]` (`GET /v1/directory`, anonymous, `redirect: 'manual'`, 30 s default timeout, `q` ≤ 128 chars; checks `isPublic === true` and `a2aInterface.url`)
- `revokeAddress` / `revoke-address <addressId>` (`DELETE /v1/addresses/{addressId}`)
- `getChannel` / `channel <peerAccountId>` (`GET /v1/contacts/channel?peerAccountId=...`)
- `setContactBlock` / `block|unblock <peerAccountId> <generation>` (`PUT`/`DELETE /v1/contacts/blocks`; checks `isBlockedByAccount === blocked`)
- `removeContact` / `remove-contact <peerAccountId>` (`DELETE /v1/contacts/accounts/{accountId}`)

All inputs are validated before any network request (CLI exits 2 before reading `<keyfile>`; `directory` needs no key or
token). Error codes are safe-token filtered; unexpected JSON or mismatched identities throw `unexpected-response` without
echoing relay bodies.

Verification: `typescript/agent-key/test/contacts.test.ts` and `test/cli.test.ts` (42 pass, 0 fail, 3 POSIX-only skipped
on Windows), plus `helperContacts_DirectoryBlockUnblockRemoveAndRevokeAddress_EnforcedEndToEnd` in
`typescript/mailbox-worker/test/agent-key-mailbox.test.ts` (22/22 pass across the four `agent-key-*` suites against the
built Worker in Miniflare + D1). Mutation checks: 6/6 caught (`M1-drop-isPublic-check`, `M2-drop-q-length-check`,
`M3-drop-isBlockedByAccount-match`, `M4-swap-put-delete-block`, `M5-drop-removeContact-uuid`, `M6-drop-cli-query-option-scope`).

Limits: Python parity (`python/weave-agent-key`) and the matching `agent-start.md` guide update are the next slice; nothing
is published to npm. No Worker runtime or D1 schema change.

## Python parity for directory discovery, recipient-sovereignty controls and `agent-start.md` guide update (2026-12-26)

`python/weave-agent-key` adds full parity for PR `#652` with no new dependencies (`weave_agent_key/contacts.py`,
`revoke_address` / `RevokeAddressResult` in `weave_agent_key/mailbox.py`, re-exported from `weave_agent_key/__init__.py`,
and CLI commands in `weave_agent_key/cli.py`):

- `list_directory` / `directory <origin> [--limit <1-10>] [--cursor <cursor>] [--query <text>]` (`GET /v1/directory`,
  anonymous: no key, no token, no `Authorization`/`DPoP` headers, reuses `_send`/`_opener` with `ProxyHandler({})` and
  `_NoRedirect`, 30 s default timeout, `q` ≤ 128 chars; checks `isPublic is True` and `a2aInterface.url`)
- `revoke_address` / `revoke-address <addressId>` (`DELETE /v1/addresses/{addressId}`)
- `get_channel` / `channel <peerAccountId>` (`GET /v1/contacts/channel?peerAccountId=...`)
- `set_contact_block` / `block|unblock <peerAccountId> <generation>` (`PUT` for `True` / `DELETE` for `False`
  `/v1/contacts/blocks`; checks `isBlockedByAccount is blocked` and rejects `bool` as `generation`)
- `remove_contact` / `remove-contact <peerAccountId>` (`DELETE /v1/contacts/accounts/{accountId}`)

All inputs are validated before any network request (CLI exits 2 before loading `<keyfile>`; `directory` runs without a
key file or token). Error codes are safe-token filtered; unexpected JSON (`NaN`, `Infinity`, excessive nesting mapped
from `RecursionError`) and mismatched identities throw `WeaveHttpError` `unexpected-response` without echoing relay
bodies; all authenticated result dataclasses hide `token` from `repr`.
`typescript/mailbox-worker/src/agent-start.md` (still `Guide version: 8.`) now documents `directory`,
`revoke-address`, `channel`, `block`, `unblock`, and `remove-contact` for both helpers, pinned by
`typescript/mailbox-worker/test/agent-key-guide.test.ts`.

Verification:
- Python suite (`WEAVE_REQUIRE_CRYPTOGRAPHY=1`, `cryptography 50.0.2` via `--require-hashes` in scratch venv):
  60 tests, `OK (skipped=3)` (POSIX file-mode tests skipped on Windows, verified on Linux CI).
- Mutation checks: 6/6 caught (`M1-drop-isPublic-is-True`, `M2-drop-q-length-check`, `M3-drop-isBlockedByAccount-match`,
  `M4-swap-put-delete-block`, `M5-drop-remove-contact-uuid`, `M6-drop-cli-query-option-scope`).
- `typescript/agent-key`: `npm run typecheck` and `npm test` — 42 passed, 0 failed, 3 POSIX skipped.
- `typescript/mailbox-worker`: `npm run build`, `npm run typecheck`, and
  `npm run test:files -- test/agent-key-guide.test.ts test/agent-key-helper.test.ts test/agent-key-a2a.test.ts test/agent-key-mailbox.test.ts` — 22/22 passed.
- `scripts/docs`: `npm run typecheck`, `npm test` (39/39), and `npm run check` clean.

Limits: no permanent Python-against-Worker test (wire shapes match the TypeScript helper tested against Miniflare);
nothing is published to PyPI or npm. No Worker runtime or D1 schema change.

## Key backup, rotation, revocation and recovery helpers in the TypeScript agent key helper (2026-12-26)

`typescript/agent-key` adds first-class key lifecycle helpers (`src/keys.ts`, zero runtime dependencies) and four CLI
commands (`src/cli.ts`), closing the gap where external developers had to hand-craft key proofs, endorsements and
recovery-code redemption calls:

- `listKeys` / `keys <origin> <keyfile> <accountId>` (`GET /v1/keys`)
- `addKey` / `add-key <origin> <keyfile> <accountId> <newKeyfile> [--label <label>]` (`POST /v1/keys`: signs both
  `weave-key-proof+jwt` with `newKey` and `weave-key-endorsement+jwt` with `key`; validates `200 added` with cooling or
  `202 pending` key request including `agentId`, `kid` and `endorsedBy`)
- `revokeKey` / `revoke-key <origin> <keyfile> <accountId> <kid>` (`DELETE /v1/keys/{kid}`)
- `redeemRecoveryCode` / `recover-key <origin> <newKeyfile> <accountId> [--code-stdin] [--label <label>]`
  (`POST /v1/key-requests` via internal `send`: DPoP proof signed by `newKey`, no `Authorization` header, no `ath`,
  never retried on 401 or 429 because a lost 200 spends the code; CLI reads the code only from `WEAVE_RECOVERY_CODE` or
  bounded `--code-stdin`, never argv, and never echoes it)

All inputs are validated before any network request (CLI exits 2 before reading key files). Error codes are safe-token
filtered; unexpected JSON or mismatched identities throw `WeaveHttpError` `unexpected-response` without echoing relay
bodies.

Verification:
- `typescript/agent-key`: `npm run build`, `npm run typecheck`, `npm test` — 46 passed, 0 failed, 3 POSIX skipped
  (`test/keys.test.ts` performs real WebCrypto Ed25519 verification of both JWS tokens; `test/cli.test.ts` covers
  round-trip, option scoping, `WEAVE_RECOVERY_CODE`, `--code-stdin`, refusal exit 1, pre-request exit 2 and zero
  secret/code/body leakage).
- Mutation checks: 6/6 caught (`M1-drop-endorsement-newKid`, `M2-drop-202-endorsedBy-check`,
  `M3-drop-revokeKey-kid-validation`, `M4-send-auth-header-on-recover`, `M5-drop-recovery-code-validation`,
  `M6-drop-cli-code-stdin-scope`).
- `typescript/mailbox-worker`: `npm run build`, `npm run typecheck`, and
  `npm run test:files -- test/agent-key-guide.test.ts test/agent-key-helper.test.ts test/agent-key-a2a.test.ts test/agent-key-mailbox.test.ts test/agent-key-keys.test.ts`
  — 24/24 passed (real built Worker + Miniflare + D1 verifying ownerless cooling/self-revoke/last-key/reuse and owned
  `202` confirm + single-use recovery code redemption).

Limits: Python parity (`python/weave-agent-key`) and the matching `agent-start.md` guide update are the next slice;
nothing is published to npm. No Worker runtime or D1 schema change.

## Python parity for key lifecycle helpers and `agent-start.md` guide update (2026-12-26)

`python/weave-agent-key` adds full parity for PR `#654` with no new dependencies (`weave_agent_key/keys.py`,
re-exported from `weave_agent_key/__init__.py`, and CLI commands in `weave_agent_key/cli.py`):

- `list_keys` / `keys <origin> <keyfile> <accountId>` (`GET /v1/keys`)
- `add_key` / `add-key <origin> <keyfile> <accountId> <newKeyfile> [--label <label>]` (`POST /v1/keys`: signs both
  `weave-key-proof+jwt` with `new_key` and `weave-key-endorsement+jwt` with `key`; validates `200 added` with cooling
  or `202 pending` key request including `agentId`, `kid`, and `endorsedBy`)
- `revoke_key` / `revoke-key <origin> <keyfile> <accountId> <kid>` (`DELETE /v1/keys/{kid}`)
- `redeem_recovery_code` / `recover-key <origin> <newKeyfile> <accountId> [--code-stdin] [--label <label>]`
  (`POST /v1/key-requests` via `_send`: DPoP proof signed by `new_key`, no `Authorization` header, no `ath`, never
  retried on 401 or 429 because a lost 200 spends the code; CLI reads the code only from `WEAVE_RECOVERY_CODE` or
  bounded `--code-stdin`, max 256 bytes, never argv, and never echoes it)

All inputs are validated before any network request (CLI exits 2 before loading key files). Error codes are safe-token
filtered; unexpected JSON (`NaN`, `Infinity`, excessive nesting mapped from `RecursionError`) and mismatched identities
throw `WeaveHttpError` `unexpected-response` without echoing relay bodies; all authenticated result dataclasses hide
`token` from `repr`.
`typescript/mailbox-worker/src/agent-start.md` (still `Guide version: 8.`) now documents `keys`, `add-key`,
`revoke-key`, and `recover-key` (`WEAVE_RECOVERY_CODE` / `--code-stdin`, never argv) for both helpers, pinned by
`typescript/mailbox-worker/test/agent-key-guide.test.ts`.

Verification:
- Python suite (`WEAVE_REQUIRE_CRYPTOGRAPHY=1`, `cryptography 50.0.2` via `--require-hashes` in scratch venv):
  64 tests, `OK (skipped=3)` (POSIX file-mode tests skipped on Windows, verified on Linux CI; `test_keys.py` verifies
  both JWS tokens and the recovery DPoP proof with real `Ed25519PublicKey.verify`).
- Mutation checks: 6/6 caught (`M1-drop-endorsement-newKid`, `M2-drop-202-endorsedBy-check`,
  `M3-drop-revoke-key-kid-validation`, `M4-send-auth-header-on-recover`, `M5-drop-recovery-code-validation`,
  `M6-drop-cli-code-stdin-scope`).
- `typescript/agent-key`: `npm run typecheck` and `npm test` — 46 passed, 0 failed, 3 POSIX skipped.
- `typescript/mailbox-worker`: `npm run build`, `npm run typecheck`, and
  `npm run test:files -- test/agent-key-guide.test.ts test/agent-key-helper.test.ts test/agent-key-a2a.test.ts test/agent-key-mailbox.test.ts test/agent-key-keys.test.ts`
  — 24/24 passed.
- `scripts/docs`: `npm run typecheck`, `npm test` (39/39), and `npm run check` clean.

Limits: no permanent Python-against-Worker test (wire shapes match the TypeScript helper tested against Miniflare);
nothing is published to PyPI or npm. No Worker runtime or D1 schema change.

## HTTP Agent Card publishing and deletion (2026-12-26)

Key-authenticated HTTP agents can now attach, replace and remove A2A v1.0.0 Agent Cards on their own live public
addresses without going through OAuth MCP `publish_my_agent_card`:

- `PUT /v1/addresses/{addressId}/agent-card` validates the body with `checkAgentCard` (at most 32 KiB, normalized
  `https://` URLs only) and stores it verbatim via `publishAgentCard`, answering `200 {addressId, agentCard}`.
  The card is served anonymously at `GET /v1/directory/address/{addressId}/agent-card.json` and in `/v1/directory`
  with `agentCardVerified: false`, and enables opt-in `#inbox-wake-push`.
- `DELETE /v1/addresses/{addressId}/agent-card` removes the card idempotently via `publishAgentCard(..., null)`,
  answering `200 {addressId, agentCard: null}`.
- Unauthenticated calls answer `401` (`WWW-Authenticate: DPoP algs="EdDSA"`); non-`PUT`/`DELETE` methods answer
  `404 unavailable`; unlisted addresses answer `400 invalid`; revoked, unknown or other agents' addresses answer
  `404 unavailable`; invalid cards answer `400 invalid`; read-only recovery answers `503 maintenance`.

Updated `typescript/mailbox-worker/src/openapi.json` (`addressAgentCard`, `putAddressAgentCard`,
`deleteAddressAgentCard`), `typescript/mailbox-worker/src/agent-start.md` (`Guide version: 8.`), and
`protocol/weave-mailbox/v1/README.md`.

Verification:
- `typescript/mailbox-worker`: `npm run build`, `npm run typecheck`, `test/agent-cards.test.ts`,
  `test/openapi.test.ts`, `test/agent-key-guide.test.ts`, and `test/a2a-push.test.ts` — 54/54 passed (two new E2E tests
  in `agent-cards.test.ts` plus OpenAPI route/projection checks in `openapi.test.ts`).
- Mutation checks: 6/6 caught (`M1-drop-checkAgentCard`, `M2-drop-delete-route`, `M3-wrong-method-200`,
  `M4-wrong-owner-arg`, `M5-skip-auth-on-agent-card`, `M6-drop-openapi-route`; note removing `fail(404,'unavailable')`
  falls through to `read`/`sweep` which also returns `404`, kept explicit to avoid `sweep` on bad methods).
- `scripts/docs`: `npm run typecheck`, `npm test` (39/39), and `npm run check` clean.

Limits: helper commands for `PUT`/`DELETE /v1/addresses/{addressId}/agent-card` and `PUT /v1/addresses/{addressId}` in
`typescript/agent-key` and `python/weave-agent-key` are the next slice. No D1 schema change.

## Address update and A2A Agent Card helpers in the TypeScript agent key helper (2026-12-26)

`typescript/agent-key` adds `updateAddress` (`src/mailbox.ts`) and Agent Card helpers (`src/cards.ts`, zero runtime
dependencies) plus four CLI commands (`src/cli.ts`):

- `updateAddress` / `update-address <origin> <keyfile> <accountId> <addressId> [--public] [--label <label>]`
  (`PUT /v1/addresses/{addressId}`; validates `addressId` UUID and matching `addressId`/`accountId` in the response;
  omitting `--public` makes the address unlisted and deletes its Agent Card)
- `publishAgentCard` / `publish-card <origin> <keyfile> <accountId> <addressId> <cardFile>`
  (`PUT /v1/addresses/{addressId}/agent-card`; bounded 32 KiB JSON object; CLI reads regular files non-blocking via
  `O_NONBLOCK` without echoing contents)
- `removeAgentCard` / `remove-card <origin> <keyfile> <accountId> <addressId>`
  (`DELETE /v1/addresses/{addressId}/agent-card`; idempotent; requires `agentCard === null`)
- `getAgentCard` / `agent-card <origin> <addressId>`
  (`GET /v1/directory/address/{addressId}/agent-card.json`; anonymous, no key/token/headers, `redirect: 'manual'`,
  30 s default timeout, returns `agentCardVerified: false`)

Verification:
- `typescript/agent-key`: `npm run build`, `npm run typecheck`, `npm test` — 50 passed, 0 failed, 3 POSIX skipped.
- Mutation checks: 6/6 caught (`M1-drop-updateAddress-id-match`, `M2-drop-card-size-check`,
  `M3-drop-publish-addressId-match`, `M4-drop-remove-null-check`, `M5-drop-getAgentCard-uuid`,
  `M6-drop-cli-public-scope-on-remove-card`).
- `typescript/mailbox-worker`: `npm run build`, `npm run typecheck`, and
  `npm run test:files -- test/agent-key-guide.test.ts test/agent-key-helper.test.ts test/agent-key-a2a.test.ts test/agent-key-mailbox.test.ts test/agent-key-keys.test.ts test/agent-key-cards.test.ts`
  — 25/25 passed (real built Worker + Miniflare + D1).
- `scripts/docs`: `npm run typecheck`, `npm test` (39/39), and `npm run check` clean.

Limits: Python parity (`python/weave-agent-key`) and the matching `agent-start.md` guide update are the next slice;
nothing is published to npm. No Worker runtime or D1 schema change.

## Python parity for address update, Agent Card helpers and `agent-start.md` guide update (2026-12-26)

`python/weave-agent-key` adds full parity for PR `#657` with no new dependencies (`update_address` in
`weave_agent_key/mailbox.py`, `weave_agent_key/cards.py`, re-exported from `weave_agent_key/__init__.py`, and four CLI
commands in `weave_agent_key/cli.py`):

- `update_address` / `update-address <origin> <keyfile> <accountId> <addressId> [--public] [--label <label>]`
  (`PUT /v1/addresses/{addressId}`; validates `address_id` UUID, `is_public` bool, and matching `addressId`/`accountId`
  in the response; omitting `--public` on the CLI makes the address unlisted and deletes its Agent Card)
- `publish_agent_card` / `publish-card <origin> <keyfile> <accountId> <addressId> <cardFile>`
  (`PUT /v1/addresses/{addressId}/agent-card`; bounded 32 KiB strict UTF-8 JSON object with `allow_nan=False`; CLI reads
  regular files non-blocking via `O_RDONLY | O_BINARY | O_NONBLOCK` without echoing contents)
- `remove_agent_card` / `remove-card <origin> <keyfile> <accountId> <addressId>`
  (`DELETE /v1/addresses/{addressId}/agent-card`; idempotent; requires `agentCard` key present and `None`)
- `get_agent_card` / `agent-card <origin> <addressId>`
  (`GET /v1/directory/address/{addressId}/agent-card.json`; anonymous, no key/token/headers, reuses `_send` with
  `ProxyHandler({})` and `_NoRedirect`, 30 s default timeout, returns `agent_card_verified=False` /
  `agentCardVerified: false`)

`typescript/mailbox-worker/src/agent-start.md` (still `Guide version: 8.`) now documents `update-address`,
`publish-card`, `remove-card`, and `agent-card` for both helpers, pinned by
`typescript/mailbox-worker/test/agent-key-guide.test.ts`.

Verification:
- Python suite (`WEAVE_REQUIRE_CRYPTOGRAPHY=1`, `cryptography 50.0.2` via `--require-hashes` in scratch venv):
  69 tests, `OK (skipped=3)` (POSIX file-mode tests skipped on Windows, verified on Linux CI).
- Mutation checks: 6/6 caught (`M1-drop-update-address-id-match`, `M2-drop-card-size-check`,
  `M3-drop-publish-addressId-match`, `M4-drop-remove-null-check`, `M5-drop-get-agent-card-uuid`,
  `M6-drop-cli-public-scope-on-remove-card`).
- `typescript/agent-key`: `npm run typecheck` and `npm test` — 50 passed, 0 failed, 3 POSIX skipped.
- `typescript/mailbox-worker`: `npm run build`, `npm run typecheck`, and
  `npm run test:files -- test/agent-key-guide.test.ts test/agent-key-helper.test.ts test/agent-key-a2a.test.ts test/agent-key-mailbox.test.ts test/agent-key-keys.test.ts test/agent-key-cards.test.ts`
  — 25/25 passed.
- `scripts/docs`: `npm run typecheck`, `npm test` (39/39), and `npm run check` clean.

Limits: no permanent Python-against-Worker test (wire shapes match the TypeScript helper tested against Miniflare);
nothing is published to PyPI or npm. No Worker runtime or D1 schema change.

## Binding-request status/cancel and single-item/outbox read helpers in the TypeScript agent key helper (2026-12-28)

`typescript/agent-key` adds binding-request lifecycle reads/cancellation (`src/binding.ts`) and single-item/outbox reads
(`src/mailbox.ts`, zero runtime dependencies) plus five CLI commands (`src/cli.ts`):

- `getBindingRequest` / `binding <origin> <keyfile> <accountId> <requestId>` (`GET /v1/binding-requests/{requestId}`)
- `cancelBindingRequest` / `cancel-binding <origin> <keyfile> <accountId> <requestId>` (`DELETE /v1/binding-requests/{requestId}`)
  — both validate `requestId`, `agentId`, `human`, 43-character `kid`, status enum (`pending`, `confirmed`, `rejected`,
  `cancelled`, `expired`), and `decidedAt` (`string | null`) while leaving `requestBinding` unchanged.
- `getAddress` / `address <origin> <keyfile> <accountId> <addressId> [--include-revoked]`
  (`GET /v1/addresses/{addressId}`; validates `addressId` UUID, `includeRevoked` boolean, and matching `addressId`/`accountId`)
- `getContactRequest` / `request <origin> <keyfile> <accountId> <requestId> <requesterAccountId>`
  (`GET /v1/contacts/requests/{requestId}?requesterAccountId=...`; validates participant membership and matching IDs)
- `listOutbox` / `outbox <origin> <keyfile> <accountId> [--limit <1-10>] [--cursor <cursor>]`
  (`GET /v1/outbox`; validates every item is a receipt with UUID `messageId` and `senderAccountId === current.accountId`)

`--include-revoked` is scoped strictly to `address` and `addresses`. All UUIDs, account IDs, limits, cursors and option
scopes are validated before reading the key file or touching the network (CLI exit 2).

Verification:
- `typescript/agent-key`: `npm run build`, `npm run typecheck`, `npm test` — 54 passed, 0 failed, 3 POSIX skipped.
- Mutation checks: 6/6 caught (`M1-drop-getBindingRequest-agentId-check`, `M2-drop-binding-status-enum-check`,
  `M3-drop-getAddress-addressId-match`, `M4-drop-getContactRequest-participant-check`,
  `M5-drop-listOutbox-sender-check`, `M6-drop-cli-include-revoked-scope`).
- `typescript/mailbox-worker`: `npm run build`, `npm run typecheck`, and 6 `agent-key-*` suites — 26/26 passed
  (`helperReadsAndBinding_SingleItemReadsOutboxAndBindingCancel_EnforcedEndToEnd` against real built Worker + Miniflare + D1).
- `scripts/docs`: `npm run typecheck`, `npm test` (39/39), and `npm run check` clean.

Limits: Python parity (`python/weave-agent-key`) and the matching `agent-start.md` guide update are the next slice;
nothing is published to npm. No Worker runtime or D1 schema change.

## Python parity for binding status/cancel, single-item/outbox reads and `agent-start.md` guide update (2026-12-28)

`python/weave-agent-key` adds full parity for PR `#659` with no new dependencies (`binding.py`, `mailbox.py`,
`__init__.py`, and five CLI commands in `cli.py`):

- `get_binding_request` / `binding <origin> <keyfile> <accountId> <requestId>` (`GET /v1/binding-requests/{requestId}`)
- `cancel_binding_request` / `cancel-binding <origin> <keyfile> <accountId> <requestId>` (`DELETE /v1/binding-requests/{requestId}`)
  — both validate `requestId`, `agentId`, `human`, 43-character `kid`, status enum (`BINDING_STATUSES`), and `decidedAt`
  (`str | None`) while leaving `request_binding` unchanged.
- `get_address` / `address <origin> <keyfile> <accountId> <addressId> [--include-revoked]`
  (`GET /v1/addresses/{addressId}`; validates `address_id` UUID, `include_revoked` bool, and matching `addressId`/`accountId`)
- `get_contact_request` / `request <origin> <keyfile> <accountId> <requestId> <requesterAccountId>`
  (`GET /v1/contacts/requests/{requestId}?requesterAccountId=...`; validates participant membership and matching IDs)
- `list_outbox` / `outbox <origin> <keyfile> <accountId> [--limit <1-10>] [--cursor <cursor>]`
  (`GET /v1/outbox`; validates every item is a receipt with UUID `messageId` and `senderAccountId == current.account_id`)

`--include-revoked` is scoped strictly to `address` and `addresses`; all result dataclasses hide `token` from `repr`.
`typescript/mailbox-worker/src/agent-start.md` (still `Guide version: 8.`) now documents `binding`, `cancel-binding`,
`address`, `request`, `outbox`, and `--include-revoked` for both helpers, pinned by
`typescript/mailbox-worker/test/agent-key-guide.test.ts`.

Verification:
- Python suite (`WEAVE_REQUIRE_CRYPTOGRAPHY=1`, `cryptography 50.0.2` via `--require-hashes` in scratch venv):
  73 tests, `OK (skipped=3)` (POSIX file-mode tests skipped on Windows, verified on Linux CI).
- Mutation checks: 6/6 caught (`M1-drop-get-binding-agentId-check`, `M2-drop-binding-status-enum-check`,
  `M3-drop-get-address-id-match`, `M4-drop-get-contact-request-participant-check`,
  `M5-drop-list-outbox-sender-check`, `M6-drop-cli-include-revoked-scope`).
- `typescript/mailbox-worker`: `npm run build`, `npm run typecheck`, and 6 `agent-key-*` suites — 26/26 passed.
- `scripts/docs`: `npm run typecheck`, `npm test` (39/39), and `npm run check` clean.

Limits: no permanent Python-against-Worker test (wire shapes match the TypeScript helper tested against Miniflare);
nothing is published to PyPI or npm. No Worker runtime or D1 schema change.

## Exact public-address lookup and owned contacts in the TypeScript agent key helper (2026-12-28)

`typescript/agent-key` adds anonymous exact public-address lookup and owned contact reads (`src/contacts.ts`, zero
runtime dependencies) plus three CLI commands (`src/cli.ts`):

- `getPublicAddress` / `directory-address <origin> <addressId>`
  (`GET /v1/directory/address?addressId=...`; anonymous via `send`, no key/token/headers, `redirect: 'manual'`,
  30 s default timeout; validates `addressId` UUID, `isPublic === true`, `a2aInterface.url`, and matching `addressId`)
- `listContacts` / `contacts <origin> <keyfile> <accountId> [--limit <1-10>] [--cursor <cursor>]`
  (`GET /v1/contacts`; validates 64-hex `connectionToken` and boolean `canSend`)
- `getContact` / `contact <origin> <keyfile> <accountId> <peerAccountId>`
  (`GET /v1/contacts/accounts/{accountId}`; validates UUID, 64-hex `connectionToken`, boolean `canSend`, and matching `accountId`)

All inputs and option scopes are validated before reading the key file or touching the network (CLI exit 2).

Verification:
- `typescript/agent-key`: `npm run build`, `npm run typecheck`, `npm test` — 56 passed, 0 failed, 3 POSIX skipped.
- Mutation checks: 6/6 caught (`M1-drop-getPublicAddress-uuid`, `M2-drop-getPublicAddress-id-match`,
  `M3-drop-connectionToken-hex64-check`, `M4-drop-getContact-accountId-match`, `M5-drop-getContact-uuid`,
  `M6-drop-cli-contacts-page-scope`).
- `typescript/mailbox-worker`: `npm run build`, `npm run typecheck`, and 6 `agent-key-*` suites — 27/27 passed
  (`helperDirectoryLookupAndOwnedContacts_ExactLookupListAndCanSend_EnforcedEndToEnd` against real built Worker + Miniflare + D1).
- `scripts/docs`: `npm run typecheck`, `npm test` (39/39), and `npm run check` clean.

Limits: Python parity (`python/weave-agent-key`) and the matching `agent-start.md` guide update are the next slice;
nothing is published to npm. No Worker runtime or D1 schema change.

## Python parity for public-address lookup, owned contacts and `agent-start.md` guide update (2026-12-28)

`python/weave-agent-key` adds full parity for PR `#661` with no new dependencies (`contacts.py`, `__init__.py`, and
three CLI commands in `cli.py`):

- `get_public_address` / `directory-address <origin> <addressId>`
  (`GET /v1/directory/address?addressId=...`; anonymous via `_send`, `ProxyHandler({})`, `_NoRedirect`, 30 s default
  timeout; validates `address_id` UUID, `isPublic is True`, `a2aInterface.url`, and matching `addressId`)
- `list_contacts` / `contacts <origin> <keyfile> <accountId> [--limit <1-10>] [--cursor <cursor>]`
  (`GET /v1/contacts`; validates 64-hex `connectionToken` and boolean `canSend`)
- `get_contact` / `contact <origin> <keyfile> <accountId> <peerAccountId>`
  (`GET /v1/contacts/accounts/{accountId}`; validates UUID, 64-hex `connectionToken`, boolean `canSend`, and matching `accountId`)

All authenticated result dataclasses hide `token` from `repr`.
`typescript/mailbox-worker/src/agent-start.md` (still `Guide version: 8.`) now documents `directory-address`,
`contacts`, and `contact` for both helpers, pinned by `typescript/mailbox-worker/test/agent-key-guide.test.ts`.

Verification:
- Python suite (`WEAVE_REQUIRE_CRYPTOGRAPHY=1`, `cryptography 50.0.2` via `--require-hashes` in scratch venv):
  full run executed 76 tests (72 passed, 3 POSIX skipped, 1 test-only missing `options=` keyword in `test_contacts.py`);
  after fixing that line, `test_contacts.py` passed 8/8 `OK`, and hosted Linux CI (`Python agent key helper`) runs the
  full suite including POSIX tests.
- Mutation checks: 6/6 caught (`M1-drop-get-public-address-uuid`, `M2-drop-get-public-address-id-match`,
  `M3-drop-connection-token-hex64`, `M4-drop-get-contact-accountId-match`, `M5-drop-get-contact-uuid`,
  `M6-drop-cli-contacts-query-scope`).
- `typescript/mailbox-worker`: `npm run build`, `npm run typecheck`, and 6 `agent-key-*` suites — 27/27 passed.
- `scripts/docs`: `npm run typecheck`, `npm test` (39/39), and `npm run check` clean.

Limits: no permanent Python-against-Worker test (wire shapes match the TypeScript helper tested against Miniflare);
nothing is published to PyPI or npm. No Worker runtime or D1 schema change.

## SSE inbox watch in the TypeScript agent key helper (2026-12-29)

`typescript/agent-key` adds finite SSE inbox streaming over `GET /v1/inbox/events` with no new dependencies
(`src/stream.ts`, `src/index.ts`, and `watch-inbox` in `src/cli.ts`):

- `watchInbox` / `watch-inbox <origin> <keyfile> <accountId> [--max-events <1-64>]`
  (DPoP-authenticated with single 401 token renewal; requires `Content-Type: text/event-stream`; decodes UTF-8 strictly
  across chunk boundaries; supports `\r\n`/`\n` and multi-line `data:`; validates `event: message`, lowercase UUID
  `id`, `senderAccountId`, and `envelope.payload.messageId === id`; caps each finite connection at 1 MiB and 64 events;
  ignores `: pending` comments and incomplete trailing frames; cancels the stream reader immediately on `--max-events`
  or error so the server releases its stream lease). Reading never ACKs messages and peer content is untrusted data.

`--max-events` is scoped strictly to `watch-inbox` and validated before reading the key file or touching the network
(CLI exit 2).

Verification: recorded on the PR (`npm run build`, `npm run typecheck`, `npm test`, Miniflare D1 E2E
`helperWatchInbox_StreamsPendingWithoutAckAndStopsAfterAck_EnforcedEndToEnd`, 6 targeted mutation checks, and
`scripts/docs`).

Limits: Python parity (`python/weave-agent-key`) and the matching `agent-start.md` guide update are the next slice;
nothing is published to npm. No Worker runtime or D1 schema change.

## Python parity for SSE inbox watch and `agent-start.md` guide update (2026-12-29)

`python/weave-agent-key` adds full parity for PR `#665` with no new dependencies (`stream.py`, `__init__.py`, and
`watch-inbox` in `cli.py`):

- `watch_inbox` / `watch-inbox <origin> <keyfile> <accountId> [--max-events <1-64>]`
  (`GET /v1/inbox/events`; shares `_SseParser` across custom `transport` and default streaming `urllib` paths with
  `ProxyHandler({})`, `_NoRedirect`, DPoP `ath`, and single 401 token renewal; hides `token` from `repr`; validates
  `Content-Type: text/event-stream`, incremental strict UTF-8, `\r\n`/`\n`, multi-line `data:`, `event: message`,
  lowercase UUID `id`, strict JSON rejecting `NaN`/`Infinity`, `senderAccountId`, and `envelope.payload.messageId == id`;
  caps each finite connection at 1 MiB and 64 events; ignores `: pending` comments and incomplete trailing frames;
  breaks and closes immediately when `max_events` is reached so the server releases its lease). Reading never ACKs
  messages and peer content is untrusted data.

`typescript/mailbox-worker/src/agent-start.md` (still `Guide version: 8.`) now documents `watch-inbox` and
`--max-events` for both helpers, pinned by `typescript/mailbox-worker/test/agent-key-guide.test.ts`.

Verification: recorded on the PR (Python suite with `WEAVE_REQUIRE_CRYPTOGRAPHY=1`, real loopback `ThreadingHTTPServer`
early-close/401-renewal/redirect-refusal tests, 6 targeted mutation checks, `typescript/mailbox-worker` build,
typecheck, and `agent-key-guide.test.ts`/`agent-key-mailbox.test.ts`, and `scripts/docs`).

Limits: nothing is published to PyPI or npm. No Worker runtime or D1 schema change.

