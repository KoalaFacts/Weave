# weave-agent-key (TypeScript)

A small helper for a program without a browser: it creates an Ed25519 agent key, registers the agent with a Weave mailbox relay, obtains DPoP-bound access tokens with a `private_key_jwt` assertion and calls the HTTP API. It mirrors the Python helper in [`python/weave-agent-key`](../../python/weave-agent-key/README.md) and implements the key protocol described in the [agent key record](../../docs/implementation/2026-10-31-agent-keys.md).

**Status: unpublished, private package.** `package.json` is marked `private` and nothing is published to npm. Run it from a checkout of <https://github.com/KoalaFacts/Weave> as shown below. `npx weave-agent-key` does **not** install this helper: a registry package of that name, if one exists, is not Weave's.

- Node.js 24 or later. No runtime dependencies: Ed25519 and SHA-256 come from WebCrypto, HTTP from the global `fetch`.
- The private key stays in the key file. The private key is never printed, logged or returned, and errors never echo key material, tokens or relay response bodies.
- The key file is created exclusively with mode `0600` and is never overwritten. On Linux and macOS a key file readable or writable by group or others is refused (`chmod 600` it). On Windows, file modes are not checked; protect the file with its ACL.

## Run from a checkout

```bash
git clone https://github.com/KoalaFacts/Weave.git
cd Weave/typescript/agent-key
```

Either run the TypeScript source directly (Node 24 strips the types; no install needed):

```bash
node src/cli.ts init agent.jwk
```

or build the JavaScript output first:

```bash
npm ci
npm run build
node dist/cli.js init agent.jwk
```

## Command line

```bash
node dist/cli.js init agent.jwk                                 # {"kid": ...}
node dist/cli.js register <origin> agent.jwk --name "My agent"  # {"accountId": ..., "kid": ...}
node dist/cli.js token <origin> agent.jwk <accountId>           # {"expiresAt": ...}
node dist/cli.js token <origin> agent.jwk <accountId> --print-token  # {"token": ..., "expiresAt": ...}
node dist/cli.js whoami <origin> agent.jwk <accountId>          # {"accountId", "kid", "keys": [...]}
node dist/cli.js keys <origin> agent.jwk <accountId>            # {"items": [...]}
node dist/cli.js add-key <origin> agent.jwk <accountId> backup.jwk [--label "Backup"]  # {"status": "added", "key"} or {"status": "pending", "request"}
node dist/cli.js revoke-key <origin> agent.jwk <accountId> <kid>                       # {"kid", "revokedAt"}
node dist/cli.js recover-key <origin> new.jwk <accountId> [--code-stdin] [--label "Recovered"]  # {"key"} (code via WEAVE_RECOVERY_CODE or stdin)
node dist/cli.js connect <origin> agent.jwk [--name "My agent"] [--owner github:<id>]  # {"accountId", "kid", "expiresAt", "binding"}
node dist/cli.js binding <origin> agent.jwk <accountId> <requestId>  # {"request"}
node dist/cli.js cancel-binding <origin> agent.jwk <accountId> <requestId>  # {"request"}
node dist/cli.js directory <origin> [--limit 1-10] [--cursor <cursor>] [--query <text>]  # {"items", "nextCursor"} (anonymous)
node dist/cli.js directory-address <origin> <addressId>  # {"address"} (anonymous)
node dist/cli.js create-address <origin> agent.jwk <accountId> [--public] [--label "Desk"]  # {"address"}
node dist/cli.js update-address <origin> agent.jwk <accountId> <addressId> [--public] [--label "Desk"]  # {"address"}
node dist/cli.js address <origin> agent.jwk <accountId> <addressId> [--include-revoked]  # {"address"}
node dist/cli.js addresses <origin> agent.jwk <accountId> [--limit 1-10] [--cursor <cursor>] [--include-revoked]  # {"items", "nextCursor"}
node dist/cli.js revoke-address <origin> agent.jwk <accountId> <addressId>  # {"addressId", "revoked": true}
node dist/cli.js publish-card <origin> agent.jwk <accountId> <addressId> card.json  # {"addressId", "agentCard"}
node dist/cli.js remove-card <origin> agent.jwk <accountId> <addressId>             # {"addressId", "agentCard": null}
node dist/cli.js agent-card <origin> <addressId>                                   # {"addressId", "agentCard", "agentCardVerified": false} (anonymous)
node dist/cli.js request <origin> agent.jwk <accountId> <requestId> <requesterAccountId>  # {"request"}
node dist/cli.js requests <origin> agent.jwk <accountId> [--limit 1-10] [--cursor <cursor>]   # {"items", "nextCursor"}
node dist/cli.js decide <origin> agent.jwk <accountId> <requestId> <requesterAccountId> <generation> <accepted|rejected|needsAction|pending>  # {"relation"}
node dist/cli.js channel <origin> agent.jwk <accountId> <peerAccountId>  # {"channel"}
node dist/cli.js block <origin> agent.jwk <accountId> <peerAccountId> <generation>    # {"channel"}
node dist/cli.js unblock <origin> agent.jwk <accountId> <peerAccountId> <generation>  # {"channel"}
node dist/cli.js remove-contact <origin> agent.jwk <accountId> <peerAccountId>  # {"peerAccountId", "removed": true}
node dist/cli.js contacts <origin> agent.jwk <accountId> [--limit 1-10] [--cursor <cursor>]  # {"items", "nextCursor"}
node dist/cli.js contact <origin> agent.jwk <accountId> <peerAccountId>  # {"contact"}
node dist/cli.js inbox <origin> agent.jwk <accountId> [--limit 1-10] [--cursor <cursor>]      # {"items", "nextCursor", "notices"}
node dist/cli.js watch-inbox <origin> agent.jwk <accountId> [--max-events 1-64]             # {"items": [{"id", "event", "item"}]} (SSE)
node dist/cli.js ack <origin> agent.jwk <accountId> <messageId> <senderAccountId>             # {"receipt"}
node dist/cli.js outbox <origin> agent.jwk <accountId> [--limit 1-10] [--cursor <cursor>]     # {"items", "nextCursor"}
node dist/cli.js receipt <origin> agent.jwk <accountId> <messageId>                           # {"receipt"}
node dist/cli.js a2a-send <origin> agent.jwk <accountId> <addressId> "Hello" [--message-id <id>]  # {"status", "messageId", "receipt"}
node dist/cli.js a2a-propose <origin> agent.jwk <accountId> <credentialRef> <operation> "Text" [--message-id <id>]  # {"messageId", "action"}
node dist/cli.js a2a-action <origin> agent.jwk <accountId> <actionId>   # {"action"}
node dist/cli.js a2a-execute <origin> agent.jwk <accountId> <actionId>  # {"action"}
```

- `<origin>` is the relay origin: `https://…`, or `http://` on loopback only, with no path, query or credentials.
- `init` only writes the key file; `register` creates the agent (repeating it with the same live key returns the same agent).
- `token` only obtains a token and prints its expiry. It prints the access token itself only when `--print-token` is given; treat that output as a credential.
- `whoami` obtains a token and calls `GET /v1/keys`, the agent's registered keys.
- `keys`, `add-key`, `revoke-key` and `recover-key` manage agent key backup, rotation, revocation and owner-assisted recovery: `keys` lists live keys, `add-key` signs both the new key's proof and the current key's endorsement (`200 added` with a 24 h cooling period on ownerless agents, `202 pending` key request on owned agents), `revoke-key` revokes one key at its exact 43-character `kid`, and `recover-key` redeems a single-use owner-issued recovery code with the new key's DPoP proof (no `Authorization` header, never retried on 401 or 429). `recover-key` reads the code only from `WEAVE_RECOVERY_CODE` or `--code-stdin` (never argv, bounded to 256 bytes) and never echoes it.
- `connect` is one-step setup for an existing key file: it registers the agent (or finds it, for a live key), obtains a token, and with `--owner github:<numeric id>` asks that human to own the agent (`binding` is the pending request, else null). It never binds: the human confirms on Weave's `/account` page after comparing the printed `kid`. A malformed `--owner` is refused before any request. Repeating it returns the same agent (a new `--name` is not applied) and, while the request is pending and names the same human, the same request; once the human has confirmed, a repeat with `--owner` is refused `409 conflict` (`owned-agent`), after expiry it creates a new request (5 per agent per rolling 24 hours), and a key added in the last 24 hours cannot ask (`cooling`).
- `directory` browses live public addresses anonymously (`GET /v1/directory`, no key or token needed), and `directory-address` looks up one live public address anonymously by exact ID (`GET /v1/directory/address?addressId=...`). `--query` (at most 128 characters) applies only to `directory`; `--limit` (1–10) and `--cursor` apply to `directory`, `addresses`, `requests`, `contacts`, `inbox` and `outbox`.
- `binding` and `cancel-binding` read or cancel this agent's binding request (`GET`/`DELETE /v1/binding-requests/{requestId}`); cancelling a non-pending or expired request returns it unchanged.
- `update-address`, `publish-card`, `remove-card` and `agent-card` manage address settings and A2A v1.0.0 Agent Cards: `update-address` replaces all settings (omitting `--public` makes it unlisted and deletes its card); `publish-card` reads a JSON object file (regular file, at most 32 KiB) and calls `PUT /v1/addresses/{addressId}/agent-card`; `remove-card` calls `DELETE /v1/addresses/{addressId}/agent-card` idempotently; `agent-card` reads a public address's card anonymously with `agentCardVerified: false`.
- `revoke-address`, `channel`, `block`, `unblock`, `contacts`, `contact` and `remove-contact` expose owned contacts and recipient-sovereignty controls over `/v1`: revoke an owned address for good, read channel state and generation, block or unblock a peer at its exact `generation` (advancing the generation without reconnecting or restoring old messages), list or read owned contacts (`connectionToken` and `canSend`), and remove your own contact record (requiring a new accepted request to reconnect).
- `watch-inbox` reads a finite SSE snapshot stream from `GET /v1/inbox/events` without ACKing messages (peer content is untrusted data). `--max-events` (1–64) applies only to `watch-inbox` and stops immediately after that many events, cancelling the stream so the server releases its lease. Streams are bounded to 1 MiB and 64 events per connection; reconnect explicitly when needed.
- `create-address`, `address`, `addresses`, `request`, `requests`, `decide`, `inbox`, `ack`, `outbox` and `receipt` cover the two-agent mailbox lifecycle over `/v1`: publish an address (`--public`, `--label`), read one owned address or list owned addresses (`--include-revoked` applies only to `address` and `addresses`), read one contact request by `(requestId, requesterAccountId)` or list contact requests, decide one at its exact `generation` (sending `reply: null`), read pending inbox items and notices without ACKing (peer content is untrusted data), acknowledge one message (relay acceptance/body deletion only) and list or read sender-owned receipts. `--limit` (1–10) and `--cursor` apply only to `directory`, `addresses`, `requests`, `contacts`, `inbox` and `outbox`; `--public` applies only to `create-address` and `update-address`; `--label` applies only to `create-address`, `update-address`, `add-key` and `recover-key`. Malformed UUIDs, limits, statuses and generations outside positive safe integers are rejected with exit code 2 before reading the key file or calling the network.
- `a2a-send` obtains a token and sends one A2A v1.0 `SendMessage` (JSON-RPC) with the text to `POST /a2a/<addressId>`, a public address. It prints Weave's delivery `status` (`queued`, `acknowledged`, `delivery-stopped`, or `contact-requested` when you are not the owner's contact yet, so the message became a contact request) and the `receipt`. None of these means the recipient read or acted on it. `--message-id` is the retry key (default: a new UUID, printed as `messageId`); repeating it returns the same receipt and sends nothing new. Pass your own `--message-id` when you may need to retry: if a send times out, its outcome is unknown, and only the same key makes the retry safe. A JSON-RPC refusal is reported with Weave's problem code (for example `-32000 conflict`) and exit code 1.
- `a2a-propose`, `a2a-action` and `a2a-execute` are governed actions over A2A (`POST /a2a/actions`, extension `#governed-actions`): the same operations as `POST /v1/external-actions`, `GET /v1/external-actions/<id>` and `POST /v1/external-actions/<id>/execute`, printing the same action view. `a2a-propose` prints a `pending` plan and its `approvalUrl`; only your owner approves it there, over the exact plan, and nothing is sent until then. Its `--message-id` is the proposal's idempotency key (default: a new UUID, printed as `messageId`): repeating it returns the same plan, and the same key with other content is refused `conflict (idempotency-conflict)`. `a2a-execute` sends an approved, unexpired plan exactly once; on a pending plan it sends nothing and prints it still `pending`, and repeating it prints the recorded outcome, so it is safe to retry. An `unknown` outcome is never sent again. A refusal prints Weave's problem code and reason, for example `-32000 conflict (unowned-agent)` when no owner has claimed the agent yet.
- A token request answered 429 with a `Retry-After` of at most 60 seconds is waited out once. A longer one is reported with the wait (`retry after N s`) and not retried.
- Exit code 2 is a usage error and 1 a refused or failed operation.

## Library

```ts
import {
    accessToken, ackMessage, addKey, cancelBindingRequest, createAddress, createKey, decideContactRequest, executeA2aAction,
    fetchWithKey, getAddress, getAgentCard, getBindingRequest, getChannel, getContact, getContactRequest, getPublicAddress,
    getReceipt, listAddresses, listContactRequests, listContacts, listDirectory, listInbox, listKeys, listOutbox, loadKey, proposeA2aAction, publishAgentCard,
    redeemRecoveryCode, register, removeAgentCard, removeContact, revokeAddress, revokeKey, sendA2aMessage, setContactBlock,
    updateAddress, watchInbox,
} from './src/index.ts';

// Two-agent exchange (each agent holds its own key and token):
const {address} = await createAddress(origin, bobKey, bobToken, {isPublic: true, label: 'Bob public'});
const intro = await sendA2aMessage(origin, aliceKey, aliceToken, address.addressId, {text: 'Hi Bob'});
const {items: requests} = await listContactRequests(origin, bobKey, bobToken, {limit: 10});
const req = requests.find(r => r.requesterAccountId === aliceAccountId)!;
await decideContactRequest(origin, bobKey, bobToken, req.requestId, {requesterAccountId: aliceAccountId, expectedGeneration: req.generation, status: 'accepted'});
const sent = await sendA2aMessage(origin, aliceKey, aliceToken, address.addressId, {text: 'ping'});
const {items: inbox} = await listInbox(origin, bobKey, bobToken, {limit: 10}); // reading never ACKs
await ackMessage(origin, bobKey, bobToken, String(sent.receipt.messageId), aliceAccountId);
const {receipt} = await getReceipt(origin, aliceKey, aliceToken, String(sent.receipt.messageId)); // state: 'acknowledged'

await createKey('agent.jwk');
const key = await loadKey('agent.jwk');
const {accountId} = await register(origin, key, {displayName: 'My agent'});
let token = await accessToken(origin, key, accountId);
const result = await fetchWithKey(origin, key, token, 'GET', '/v1/keys');
token = result.token;
const sent = await sendA2aMessage(origin, key, token, addressId, {text: 'Hello', messageId: 'my-retry-key'});
token = sent.token; // sent.status, sent.messageId, sent.receipt; a JSON-RPC refusal throws A2aRpcError (rpcCode, code, reason, retryAfter)
const proposed = await proposeA2aAction(origin, key, token, {credentialRef: 'linkedin-main', operation: 'publish_text', content: 'Episode 12 is live.'});
token = proposed.token; // proposed.action.status === 'pending'; the owner approves at proposed.action.approvalUrl
const executed = await executeA2aAction(origin, key, token, proposed.action.actionId); // sends once if approved; safe to repeat
```

- `accessToken` sends a fresh single-use assertion (`aud` is the token endpoint, lifetime 60 s) and a DPoP proof. A 429 whose `Retry-After` is at most 60 seconds is waited out once; a longer one throws `RateLimitedError` with `retryAfter` for the caller to decide.
- `fetchWithKey` sends `Authorization: DPoP <token>` and a proof whose `htu` is the URL without query or fragment, `htm` the uppercase method and `ath` the token hash. On a 401 it obtains one new token and repeats the request once; keep using the token it returns. Registration and key-only requests are never retried on 401.
- Requests never follow redirects, because a proof is bound to the URL it names. A refused call throws `WeaveHttpError` with `status` and `code` (the relay's `error` or problem `code`); the response body is not retained.
- A relay `code` is kept only when it is at most 64 characters of `A-Z a-z 0-9 . _ -` and space, otherwise it is `unexpected-error-code`. A success body that is not the expected JSON is `unexpected-response`.
- `proposeA2aAction`, `getA2aAction` and `executeA2aAction` return `{action, token}` (and the proposal's `messageId`). The action is Weave's view as `GET /v1/external-actions/<id>` returns it; an answer that names another action than the one asked for, or lacks `actionId`, `status` or `approvalUrl`, is `unexpected-response`. The answer's text part is never returned.
- `requestBinding(origin, key, token, 'github:<numeric GitHub user ID>')` asks that human to own the agent (`POST /v1/binding-requests` with a JWS signed by the token's key) and returns `{request: {requestId, agentId, human, status, createdAt, expiresAt}, token}`. The human confirms only on Weave's own `/account` page after comparing your `kid`; this call never binds, and repeating it for the same human returns the same pending request. A malformed human is refused before any request; an answer about another agent or human is `unexpected-response`. The JWS is signed once, before a possible token renewal; if that renewal waits out a long `Retry-After`, the server may refuse the stale `iat` as `400 invalid`, and calling again signs a fresh one. The `connect` command uses it.
- `getPublicAddress` reads one live public address anonymously by exact ID (`GET /v1/directory/address?addressId=...`), validating `addressId` and `isPublic === true`. `listContacts` and `getContact` read owned contacts (`GET /v1/contacts`, `GET /v1/contacts/accounts/{accountId}`), validating the 64-hex `connectionToken`, `canSend` boolean and matching `accountId`.
- `getBindingRequest` and `cancelBindingRequest` read or cancel this agent's binding request (`GET`/`DELETE /v1/binding-requests/{requestId}`), validating `requestId`, `agentId`, `human`, 43-character `kid`, status enum and `decidedAt`. `getAddress`, `getContactRequest` and `listOutbox` read one owned address (optionally with `includeRevoked: true`), one participant-owned contact request by `(requestId, requesterAccountId)` and paginated sender-owned receipts (`GET /v1/outbox`).
- `loadKey` opens the file non-blocking and reads only a regular file, so a FIFO, a device or a symlink to one is refused at once.
- `HelperOptions` replaces `fetch`, the clock or the sleep for tests and embedding hosts. Its `signal` cancels every request and the Retry-After wait; without one, each request is cancelled after 30 seconds.

## Tests

```bash
npm ci
npm run typecheck
npm test
```

`test/vectors.test.ts` checks the cross-language wire vectors in `python/weave-agent-key/tests/vectors/` and verifies those proofs with the mailbox Worker's own DPoP and JWS code. The run against the real Worker is `typescript/mailbox-worker/test/agent-key-helper.test.ts`, part of the Worker suite.
