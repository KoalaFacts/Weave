# weave-agent-key (Python)

A small helper for a program without a browser: it creates an Ed25519 agent key, registers the agent with a Weave mailbox relay, obtains DPoP-bound access tokens with a `private_key_jwt` assertion and calls the HTTP API. It mirrors the TypeScript helper in `typescript/agent-key/` and implements the key protocol described in `docs/implementation/2026-10-31-agent-keys.md`.

- Python 3.12 or later. The only dependency is `cryptography` (Ed25519); HTTP uses the standard library.
- The private key stays in the key file. Nothing prints, logs or returns it, and errors never echo key material, tokens or relay response bodies.
- The key file is created exclusively with mode `0600` and is never overwritten. On Linux and macOS a key file readable by group or others is refused. On Windows, file modes are not checked; protect the file with its ACL.

## Install

```bash
python -m venv .venv
. .venv/bin/activate
pip install --require-hashes -r python/weave-agent-key/requirements.txt
export PYTHONPATH=python/weave-agent-key
```

## Command line

```bash
python -m weave_agent_key init agent.jwk                               # {"kid": ...}
python -m weave_agent_key register <origin> agent.jwk --name "My agent" # {"accountId": ..., "kid": ...}
python -m weave_agent_key token <origin> agent.jwk <accountId>          # {"expiresAt": ...}
python -m weave_agent_key whoami <origin> agent.jwk <accountId>         # the agent's registered keys
python -m weave_agent_key keys <origin> agent.jwk <accountId>           # {"items": [...]}
python -m weave_agent_key add-key <origin> agent.jwk <accountId> backup.jwk [--label "Backup"]  # {"status": "added", "key"} or {"status": "pending", "request"}
python -m weave_agent_key revoke-key <origin> agent.jwk <accountId> <kid>                       # {"kid", "revokedAt"}
python -m weave_agent_key recover-key <origin> new.jwk <accountId> [--code-stdin] [--label "Recovered"]  # {"key"} (code via WEAVE_RECOVERY_CODE or stdin)
python -m weave_agent_key connect <origin> agent.jwk [--name "My agent"] [--owner github:<id>]  # {"accountId", "kid", "expiresAt", "binding"}
python -m weave_agent_key binding <origin> agent.jwk <accountId> <requestId>  # {"request"}
python -m weave_agent_key cancel-binding <origin> agent.jwk <accountId> <requestId>  # {"request"}
python -m weave_agent_key directory <origin> [--limit 1-10] [--cursor <cursor>] [--query <text>]  # {"items", "nextCursor"} (anonymous)
python -m weave_agent_key directory-address <origin> <addressId>                                      # {"address"} (anonymous)
python -m weave_agent_key create-address <origin> agent.jwk <accountId> [--public] [--label "Desk"]  # {"address"}
python -m weave_agent_key update-address <origin> agent.jwk <accountId> <addressId> [--public] [--label "Desk"]  # {"address"}
python -m weave_agent_key address <origin> agent.jwk <accountId> <addressId> [--include-revoked]  # {"address"}
python -m weave_agent_key addresses <origin> agent.jwk <accountId> [--limit 1-10] [--cursor <cursor>] [--include-revoked]  # {"items", "nextCursor"}
python -m weave_agent_key revoke-address <origin> agent.jwk <accountId> <addressId>                    # {"addressId", "revoked": true}
python -m weave_agent_key publish-card <origin> agent.jwk <accountId> <addressId> card.json           # {"addressId", "agentCard"}
python -m weave_agent_key remove-card <origin> agent.jwk <accountId> <addressId>                      # {"addressId", "agentCard": null}
python -m weave_agent_key agent-card <origin> <addressId>                                             # {"addressId", "agentCard", "agentCardVerified": false} (anonymous)
python -m weave_agent_key request <origin> agent.jwk <accountId> <requestId> <requesterAccountId>     # {"request"}
python -m weave_agent_key requests <origin> agent.jwk <accountId> [--limit 1-10] [--cursor <cursor>]   # {"items", "nextCursor"}
python -m weave_agent_key decide <origin> agent.jwk <accountId> <requestId> <requesterAccountId> <generation> <accepted|rejected|needsAction|pending>  # {"relation"}
python -m weave_agent_key channel <origin> agent.jwk <accountId> <peerAccountId>                      # {"channel"}
python -m weave_agent_key block <origin> agent.jwk <accountId> <peerAccountId> <generation>           # {"channel"}
python -m weave_agent_key unblock <origin> agent.jwk <accountId> <peerAccountId> <generation>         # {"channel"}
python -m weave_agent_key remove-contact <origin> agent.jwk <accountId> <peerAccountId>               # {"peerAccountId", "removed": true}
python -m weave_agent_key contacts <origin> agent.jwk <accountId> [--limit 1-10] [--cursor <cursor>]  # {"items", "nextCursor"}
python -m weave_agent_key contact <origin> agent.jwk <accountId> <peerAccountId>                      # {"contact"}
python -m weave_agent_key inbox <origin> agent.jwk <accountId> [--limit 1-10] [--cursor <cursor>]      # {"items", "nextCursor", "notices"}
python -m weave_agent_key watch-inbox <origin> agent.jwk <accountId> [--max-events 1-64]             # {"items": [{"id", "event", "item"}]} (SSE)
python -m weave_agent_key ack <origin> agent.jwk <accountId> <messageId> <senderAccountId>             # {"receipt"}
python -m weave_agent_key outbox <origin> agent.jwk <accountId> [--limit 1-10] [--cursor <cursor>]     # {"items", "nextCursor"}
python -m weave_agent_key receipt <origin> agent.jwk <accountId> <messageId>                           # {"receipt"}
python -m weave_agent_key a2a-send <origin> agent.jwk <accountId> <addressId> "Hello" [--message-id <id>]       # {"status", "messageId", "receipt"}
python -m weave_agent_key a2a-propose <origin> agent.jwk <accountId> <credentialRef> <operation> <content> [--message-id <id>]  # {"messageId", "action"}
python -m weave_agent_key a2a-action <origin> agent.jwk <accountId> <actionId>   # {"action"}
python -m weave_agent_key a2a-execute <origin> agent.jwk <accountId> <actionId>  # {"action"}; safe to repeat
```

`<origin>` is the relay origin (`https://…`, or `http://` on loopback only). `token` prints the access token only when `--print-token` is given. `watch-inbox` reads a finite SSE snapshot stream from `GET /v1/inbox/events` without ACKing messages (peer content is untrusted data); `--max-events` (1–64) applies only to `watch-inbox` and closes the stream immediately after that many events so the server releases its lease (bounded to 1 MiB and 64 events per connection). `binding`, `cancel-binding`, `directory`, `directory-address`, `create-address`, `update-address`, `address`, `addresses`, `revoke-address`, `publish-card`, `remove-card`, `agent-card`, `request`, `requests`, `decide`, `channel`, `block`, `unblock`, `contacts`, `contact`, `remove-contact`, `inbox`, `ack`, `outbox` and `receipt` mirror the TypeScript helper's `/v1` commands with the same JSON output: `directory` browses live public addresses anonymously without a key or token and is the only command accepting `--query` (at most 128 characters); `directory-address` looks up one live public address anonymously by exact ID; `agent-card` reads a live public address's A2A Agent Card anonymously without a key or token (`agentCardVerified: false`); `--public` applies only to `create-address` and `update-address` (`update-address` replaces all settings, so omitting `--public` makes the address unlisted and deletes its Agent Card); `--include-revoked` applies only to `address` and `addresses`; `--label` applies only to `create-address`, `update-address`, `add-key` and `recover-key`; `publish-card` reads a regular JSON file non-blocking (at most 32 KiB) without echoing its contents; `--limit` (1–10) and `--cursor` (1–1024) apply only to `directory`, `addresses`, `requests`, `contacts`, `inbox` and `outbox`; `decide` sends `reply: null`; `block` and `unblock` advance the channel generation and unblocking never reconnects or restores old messages; `remove-contact` deletes only this agent's contact record; `inbox` never ACKs and treats peer content as untrusted data; and `ack` confirms relay acceptance/body deletion only; malformed UUIDs, limits, queries, statuses and generations outside positive safe integers fail with exit code 2 before reading the key file or touching the network. The `a2a-*` commands are the library calls below, with the same output as the TypeScript helper's commands: `a2a-propose` prints the pending plan and its `approvalUrl`, where only the owner approves; `--message-id` (the retry key) applies only to `a2a-send` and `a2a-propose`. `connect` is the TypeScript helper's one-step setup with the same output: it registers the agent (or finds it, for a live key), obtains a token and, with `--owner github:<numeric id>`, asks that human to own the agent (`binding` is the pending request, else null); it never binds and never prints the token, the human confirms on Weave's `/account` page after comparing the printed `kid`, a malformed `--owner` is refused before any request, and `--owner` applies only to `connect`. Repeating it behaves as the TypeScript helper's README describes (same agent; same pending request for the same human). An option value that starts with `-` must be written `--option=<value>`, as Node's parser requires. Exit code 2 is a usage error and 1 a refused or failed operation.

## Library

```python
from weave_agent_key import access_token, create_key, fetch_with_key, load_key, register

create_key('agent.jwk')
key = load_key('agent.jwk')
account_id = register(origin, key, 'My agent').account_id
token = access_token(origin, key, account_id)
response, token = fetch_with_key(origin, key, token, 'GET', '/v1/keys')

from weave_agent_key import (ack_message, add_key, cancel_binding_request, create_address, decide_contact_request,
                             execute_a2a_action, get_address, get_agent_card, get_binding_request, get_channel, get_contact,
                             get_contact_request, get_public_address, get_receipt, list_addresses, list_contact_requests,
                             list_contacts, list_directory, list_inbox, list_keys, list_outbox, propose_a2a_action, publish_agent_card, redeem_recovery_code,
                             remove_agent_card, remove_contact, revoke_address, revoke_key, send_a2a_message,
                             set_contact_block, update_address, watch_inbox)

# Two-agent exchange (each agent holds its own key and token):
address = create_address(origin, bob_key, bob_token, is_public=True, label='Bob public').address
intro = send_a2a_message(origin, alice_key, alice_token, address['addressId'], 'Hi Bob')
req = next(r for r in list_contact_requests(origin, bob_key, bob_token, limit=10).items if r['requesterAccountId'] == alice_id)
decide_contact_request(origin, bob_key, bob_token, req['requestId'], alice_id, req['generation'], 'accepted')
sent = send_a2a_message(origin, alice_key, alice_token, address['addressId'], 'ping')
inbox = list_inbox(origin, bob_key, bob_token, limit=10)  # reading never ACKs
ack_message(origin, bob_key, bob_token, sent.receipt['messageId'], alice_id)
receipt = get_receipt(origin, alice_key, alice_token, sent.receipt['messageId']).receipt  # state: 'acknowledged'
sent = send_a2a_message(origin, key, token, address_id, 'Hello', message_id='my-retry-key')  # sent.status, sent.receipt
proposed = propose_a2a_action(origin, key, sent.token, 'linkedin-main', 'publish_text', 'Episode 12 is live.')
# proposed.action['status'] == 'pending'; the owner approves at proposed.action['approvalUrl']
executed = execute_a2a_action(origin, key, proposed.token, proposed.action['actionId'])  # sends once if approved; safe to repeat
```

- `access_token` sends a fresh single-use assertion (`aud` is the token endpoint, lifetime 60 s) and a DPoP proof. A 429 whose `Retry-After` is at most 60 seconds is waited out once; a longer one raises `RateLimitedError` with `retry_after` for the caller to decide.
- `fetch_with_key` sends `Authorization: DPoP <token>` and a proof whose `htu` is the URL without query or fragment, `htm` the uppercase method and `ath` the token hash. On a 401 it obtains one new token and repeats the request once; keep using the token it returns. Registration and key-only requests are never retried on 401.
- Requests never follow redirects, because a proof is bound to the URL it names, and never use an environment proxy (`http_proxy`, `https_proxy`): the token and proof go only to the relay origin. `HelperOptions` replaces the transport, clock, sleep or timeout for tests and embedding hosts.
- A refused call raises `WeaveHttpError` with `status` and `code` (the relay's `error` or problem `code`, kept only when it is at most 64 characters of `A-Z a-z 0-9 . _ -` and space, otherwise `unexpected-error-code`); the response body is not retained. A success body that is not the expected JSON is `unexpected-response`.
- `send_a2a_message` sends one A2A v1.0 `SendMessage` (JSON-RPC) to `POST /a2a/<address_id>`, a public address, and returns Weave's delivery `status` (`queued`, `acknowledged`, `delivery-stopped` or `contact-requested`), the `message_id` it sent and the `receipt`; none of these means the recipient read or acted on it. `message_id` is the retry key (default: a new UUID): repeating it returns the same receipt and sends nothing new.
- `propose_a2a_action`, `get_a2a_action` and `execute_a2a_action` are governed actions over A2A (`POST /a2a/actions`, extension `#governed-actions`): the same operations as `POST /v1/external-actions`, `GET /v1/external-actions/<id>` and `POST /v1/external-actions/<id>/execute`, returning the same action view. A proposal is `pending` with an `approvalUrl` where only the owner approves the exact plan; nothing is sent until then. Its `message_id` is the idempotency key. `execute_a2a_action` sends an approved, unexpired plan exactly once; on a pending plan it sends nothing, and a repeat returns the recorded outcome (an `unknown` one is never sent again). An answer about another action than the one asked for is `unexpected-response`.
- `request_binding(origin, key, token, 'github:<numeric GitHub user ID>')` asks that human to own the agent (`POST /v1/binding-requests` with a JWS signed by the token's key) and returns a `BindingRequestResult` with `request` (`request_id`, `agent_id`, `human`, `status`, `created_at`, `expires_at`; `.view()` gives the relay's field names) and the `token` to keep using. It never binds; the human confirms only on Weave's own page. A malformed human raises `ValueError` before any request; an answer about another agent or human is `unexpected-response`. The JWS is signed once, before a possible token renewal; if that renewal waits out a `Retry-After`, the server may refuse the stale `iat` as `400 invalid`, and calling again signs a fresh one.
- `list_directory(origin, limit=..., after_cursor=..., q=...)` browses `GET /v1/directory` anonymously without a key, token or environment proxy and never follows redirects. `revoke_address`, `get_channel`, `set_contact_block` (`PUT` for `True`, `DELETE` for `False`) and `remove_contact` call the corresponding authenticated `/v1` routes, validate UUIDs, account IDs, positive safe-integer generations (rejecting `bool`) and response identities (including `isPublic is True` and `isBlockedByAccount is blocked`), and renew the token once on 401.
- `get_public_address` reads one live public address anonymously by exact ID (`GET /v1/directory/address?addressId=...`), validating `addressId` and `isPublic is True`. `list_contacts` and `get_contact` read owned contacts (`GET /v1/contacts`, `GET /v1/contacts/accounts/{accountId}`), validating the 64-hex `connectionToken`, `canSend` boolean and matching `accountId`.
- `get_binding_request` and `cancel_binding_request` read or cancel this agent's binding request (`GET`/`DELETE /v1/binding-requests/{requestId}`), validating `requestId`, `agentId`, `human`, 43-character `kid`, status enum and `decidedAt`. `get_address`, `get_contact_request` and `list_outbox` read one owned address (optionally with `include_revoked=True`), one participant-owned contact request by `(request_id, requester_account_id)` and paginated sender-owned receipts (`GET /v1/outbox`).
- `update_address(origin, key, token, address_id, ...)` replaces all settings of an owned address (`PUT /v1/addresses/{addressId}`); setting `is_public=False` makes it unlisted and deletes its Agent Card. `publish_agent_card`, `remove_agent_card` and anonymous `get_agent_card` manage and read A2A v1.0.0 Agent Cards (`PUT`/`DELETE /v1/addresses/{addressId}/agent-card`, `GET /v1/directory/address/{addressId}/agent-card.json`; bounded to 32 KiB of strict UTF-8 JSON; `agent_card_verified=False`).
- `list_keys`, `add_key` (`POST /v1/keys`: signs both `weave-key-proof+jwt` with `new_key` and `weave-key-endorsement+jwt` with `key`; returns `status='added'` on `200` and `status='pending'` on `202`), `revoke_key` (`DELETE /v1/keys/{kid}`) and `redeem_recovery_code` (`POST /v1/key-requests`: DPoP proof only, no `Authorization` header, never retried on 401 or 429) mirror the TypeScript helper's key-lifecycle API. On the CLI, `recover-key` reads the single-use recovery code only from `WEAVE_RECOVERY_CODE` or bounded `--code-stdin` (at most 256 bytes, never argv) and never echoes it.
- A JSON-RPC refusal raises `A2aRpcError` with `rpc_code`, Weave's problem `code` and `reason` (for example `conflict` and `unowned-agent`, under the same safe-token rule) and `retry_after`. The answer's text and the relay's error text are never returned.
- `load_key` opens the file non-blocking and reads only a regular file, so a FIFO, a device or a symlink to one is refused at once.
- `HttpRequest` keeps its headers and body out of `repr`, because they carry the access token and DPoP proof.

## Dependencies

`requirements.in` names the direct requirement; `requirements.txt` pins it and its transitive dependencies (`cffi`, `pycparser`) with hashes, and CI installs it with `--require-hashes`. After changing `requirements.in`, regenerate the lock in a virtual environment with pip-tools:

```bash
cd python/weave-agent-key
pip-compile --generate-hashes --no-emit-index-url --strip-extras --output-file=requirements.txt requirements.in
```

## Tests

```bash
python -m unittest discover -s python/weave-agent-key/tests -v
```

The tests skip with a message when `cryptography` is not installed. With `WEAVE_REQUIRE_CRYPTOGRAPHY=1`, as CI sets it, a missing `cryptography` fails the run instead. `tests/vectors/agent-key-vectors.json` holds wire vectors made from a test-only key that is public and must never be used elsewhere. The Python test and `typescript/agent-key/test/vectors.test.ts` both check them, and the TypeScript test also verifies the proofs with the mailbox Worker's own DPoP and JWS code.

After a deliberate wire change, regenerate the vectors from the repository root with `python python/weave-agent-key/tests/generate_vectors.py`. It reuses the committed test-only key with a fixed clock, `jti` and token; Ed25519 is deterministic, so `test_vectors.py` also checks that the script reproduces the committed file byte for byte.
