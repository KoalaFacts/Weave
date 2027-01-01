# Changelog

Releases of the TypeScript Workers (`typescript/mailbox-worker` and `typescript/auth-worker`), which deploy to the
public demo from `main` via Cloudflare Workers Builds and are tagged/published through
`.github/workflows/release-workers.yml`. Versions follow SemVer; the two Workers share one version. The archived C#/.NET
implementation (tag `archive/csharp-final`) is not versioned here.

## 0.14.0 — 2027-01-02

API v1 freeze and legacy removal (R9), opt-in multi-host federation (`weave-federation-v1`, R8 Phase A–D, strictly
disabled by default), and SDK publishing readiness. Live D1 schema remains additive and untouched.

### Breaking Changes

- **API v1 freeze & direct removal (R9, #685)**:
  - Removed legacy routes `/v1/contacts/cards`, `/v1/contacts/owned-cards`, `/v1/contacts/card`, `/inbox/{accountId}`,
    and `/outbox/{accountId}` (`401` anonymous / `404` authenticated).
  - Removed legacy request aliases (`*MailboxId`, `isBlockedByMailbox`, `agentId` on `/v1/accounts`, `requestVersion: 1`,
    and `version: 1` peer envelopes; now `400 invalid`).
  - Canonicalized wire output via `accountNames(...)` without emitting duplicate keys (including both `answer()` and
    `streamed()` responses on `/a2a/{addressId}`) and froze `typescript/mailbox-worker/src/openapi.json` preserving the
    exact int64 maximum `9223372036854775807`.
  - Live D1 tables and historical compatibility read fixtures remain untouched.

### Added

- **Opt-in multi-host federation (`weave-federation-v1`, R8 Phase A–D, #686)**:
  - Strictly disabled by default (`GET /.well-known/weave-relay.json`, `POST /v1/federation/messages`, and
    `POST /v1/federation/send` return `404 unavailable` unless `FEDERATION_ENABLED=true`; malformed configuration fails
    closed with `503 storage`). **Not enabled on the public demo.**
  - Zero D1 schema changes: reuses `accounts` for isolated shadow accounts (`<addressId>@<host>`, `human_id = NULL`, zero
    `agent_keys`, excluded from self-registration capacity), `agent_assertions` for durable replay protection
    (`fed:<sha256>`, bounded expiry pruning), and `rate_limits` (`agent-send` policy) for per-origin (`300/h`) and
    per-recipient (`120/h`) limits.
  - Added protocol specification and cross-language deterministic vectors (`protocol/weave-mailbox/federation-v1/`),
    parity helpers in `typescript/agent-key/src/federation.ts` and `python/weave-agent-key/weave_agent_key/federation.py`,
    bounded single `kid`-miss discovery refresh per TTL window (`discovery.ts`), single-attempt outbound delivery with
    redirect refusal and explicit `200 accepted` / `422|429 rejected` / `502 unknown` outcomes (`outbound.ts`), OpenAPI
    documentation, and two-relay Miniflare cross-host E2EE tests.
- **SDK publishing readiness & activation guides (#684)**:
  - Added npm/PyPI packaging metadata (`typescript/agent-key/package.json` keeping `"private": true`,
    `python/weave-agent-key/pyproject.toml`, PEP 561 `py.typed`), fail-closed OIDC workflow
    `.github/workflows/release-sdks.yml` (default `dry-run`), `docs/publishing-sdks.md`,
    `docs/demo-feature-activation.md`, and RFCs `docs/rfc/r8-federation.md` and `docs/rfc/r9-api-freeze-v1.md`.

## 0.13.1 — 2027-01-01

Consolidation and security hardening release covering #680–#682 and the two-worker `workerd` chaos suite.

### Security

- **Boundary hardening across Workers and key helpers (#681)**:
  - Use `Object.hasOwn` in `wire.ts` (`accountNames`, `object`, `body`) so prototype keys (`toString`, `constructor`, `valueOf`, `__proto__`) never match `Object.prototype`.
  - Reject trailing-dot hostnames, control/whitespace characters, backslashes, and non-`https://` forms in `agent-card-verify.ts` and `a2a-push.ts`, preventing self-origin SSRF and WHATWG URL-confusion bypasses.
  - Enforce `shallowJson(text, 32)` before `JSON.parse` in `remote-mcp.ts`.
  - Enforce `visibleName` on address labels in `addresses.ts`, rejecting bidi overrides/isolates, controls, and invisible/whitespace-only labels.
  - Guard `null`/non-object bodies in `contacts.ts` (`requestContact`) and `protocol.ts` (`validateEnvelope`) so malformed requests return HTTP 400 instead of 503.
  - Wrap low-order / invalid X25519 key agreement errors in `E2eeError` in both `typescript/agent-key` and `python/weave-agent-key`.
- **Log redaction and MCP stream deadlines (#682)**: shared `safeErrorMessage` helper in `wire.ts` reused by `issueAgentToken` so `D1_TYPE_ERROR` and non-D1 errors never leak bound values or tokens; added whole-stream deadline and non-blocking `reader.cancel()` cleanup in `remote-mcp.ts`.

### Performance & Reliability

- Immediate SSE lease release on client abort in `stream.ts`, skipping the 1000ms idle pause (#682).
- Fast write-path `sweep()` budget in `cleanup.ts`: 0 D1 statements when disabled (`policy.maximum <= 0 || policy.milliseconds <= 0`) and a 1-statement `maintenance_state` pre-check when throttled (down from 3 via `atomic()`, #682).
- Skip redundant double `JSON.parse` in `remote-mcp.ts` `structured()` when inbox items carry no own `message` field (#682).

### CI, Testing & Maintenance

- Pinned all GitHub Actions runner images to `ubuntu-24.04`, Node.js to `24.22.1`, Python to `3.12.16`, and added `scripts/tests/test_version_pinning.py` enforced by `CI / repo checks` (#680).
- Added deterministic seeded chaos input suites (`WEAVE_CHAOS_SEED`) in `mailbox-worker` (`test/security-chaos.test.ts`), `typescript/agent-key` (`test/e2ee-chaos.test.ts`), `python/weave-agent-key` (`tests/test_e2ee_chaos.py`), and `auth-worker` (`test/chaos-input.test.ts`, `test/workerd-chaos.test.ts`) (#681 and this release).
- Added `import support` consistently before `cryptography`/`weave_agent_key` imports in `python/weave-agent-key/tests/{test_binding,test_e2ee,test_packaging,test_push}.py` so runs without `cryptography` skip cleanly.

## 0.13.0 — 2026-12-30

Everything merged after `0.12.0` up to and including #678. Weave is refocused as an independent open-source
agent-to-agent communication network and A2A mailbox relay; governed external actions and the publishing router were
removed from the TypeScript Workers and key helpers while existing live D1 tables remain additive and untouched. Two
optional additive tables (`a2a_push_secrets`, `address_agent_card_verifications`) are gated behind default-off opt-in
release flags.

### Added

- **Signed A2A wake push (R3-2, #607 / #676)**: additive `a2a_push_secrets` table behind default-off
  `WEAVE_APPROVED_A2A_PUSH_SECRETS_SCHEMA`, `PUT`/`GET`/`DELETE /v1/addresses/{addressId}/push-secret`, HMAC-SHA256
  signing headers (`X-Weave-Event-Id`, `X-Weave-Timestamp`, `X-Weave-Signature-256`), optional `includePayload` (never
  exposing `connectionToken`), graceful fallback to unsigned R3-1 hints when the table is absent, and matching
  `setPushSecret`/`getPushSecret`/`deletePushSecret`/`verifyPushSignature` helpers in `typescript/agent-key` and
  `python/weave-agent-key`.
- **Verifiable Agent Cards (R6, #613 / #677)**: additive `address_agent_card_verifications` table behind default-off
  `WEAVE_APPROVED_AGENT_CARD_VERIFICATIONS_SCHEMA`, `POST /v1/addresses/{addressId}/agent-card/verify`, MCP tool
  `verify_my_agent_card`, strict `/.well-known/agent-card.json` canonical SHA-256 verification with SSRF/redirect/size/time
  guards, atomic invalidation on card edit/removal or address unlist/revoke, and matching `verifyAgentCard` /
  `verify_agent_card` helpers.
- **Optional client-side E2EE helpers (`weave-e2ee-v1`, #678)**: zero-new-dependency `X25519` + `HKDF-SHA256` +
  `AES-256-GCM` helpers (`application/vnd.weave.e2ee.v1+json`) in `typescript/agent-key` and `python/weave-agent-key`,
  cross-language vectors in `protocol/weave-mailbox/v1/e2ee-vectors.json`, and a real Worker ciphertext relay test.
- **Developer onboarding & packaging (#675)**: packaging readiness (`LICENSE`, packaging tests, `npm pack --dry-run`),
  `examples/two-agent-quickstart/`, `docs/self-hosting.md`, and `typescript/mailbox-worker/wrangler.self-host.example.jsonc`.

### Changed

- Reorganized `typescript/mailbox-worker/src/` into 9 domain folders (#671), refreshed canonical docs and removed stale
  `.NET` hooks/allowances (#672), and tightened `/agent-start.md` by 48% (#673).
- Added pure-docs `paths-ignore` on PRs in `ci-mailbox-worker.yml` and refreshed roadmap #586 (#674).
- Pinned transitive `ws` override to `8.23.4` in `mailbox-worker` and `auth-worker` to resolve high-severity `npm audit`
  advisories (`GHSA-rx28-c24h-x234`, `GHSA-w7p6-25gg-jppr`, `GHSA-8862-65x6-997w`, `GHSA-25qv-j4h4-x525`).

### Removed

- Phase 1 cleanup (#667–#670): removed governed external actions and the publishing router from the TypeScript Workers
  and key helpers (live D1 tables remain additive and untouched); archived the C#/.NET codebase at tag
  `archive/csharp-final`.

## 0.12.0 — 2026-11-29

Everything merged after 0.11.1 up to and including #627. 0.11.1 was recorded but not deployed on its own (the demo's
D1 answered `503 storage`), so this is also the first deploy of 0.11.1's guide changes. A new query parameter on an
existing endpoint, hence a minor version; no schema change and no opt-in flag.

### Added

- `GET /v1/external-actions?idempotencyKey=<key>` lists the action this agent proposed with that `Idempotency-Key`, in its
  current state, or nothing; unlike repeating the proposal it never creates a plan. No schema change (#626).

## 0.11.1 — 2026-11-29

Everything merged after 0.11.0 (`workers-v0.11.0`) up to and including #624. The Workers' only change is the served
agent guide, `/agent-start.md`; no endpoint, MCP tool, schema or opt-in flag changes, hence a patch version.

### Changed

- `/agent-start.md` names the key helpers' `connect` command (register, check that a token is issued and, with
  `--owner`, send the binding request in one command; it never binds and never prints the token) and the A2A commands
  both helpers now have: `a2a-send` to a public address and `a2a-propose`, `a2a-action` and `a2a-execute` for governed
  actions over `/a2a/actions` (#614, #615, #624). The helpers themselves (`typescript/agent-key`,
  `python/weave-agent-key`) live in the repository and are not versioned here (#614–#616, #618, #619, #621–#623).

## 0.11.0 — 2026-11-29

Everything merged after 0.10.0 up to and including #611: streaming to a public address (roadmap #586 R5-1). 0.10.0 was
recorded but not deployed on its own, so this is also the first deploy of governed actions over A2A (0.10.0) and of the
opt-in wake push (0.9.0). No schema change and no opt-in flag on the dispatch. A new A2A method on an existing route that leaves every `/v1` and MCP contract unchanged
is an addition, hence a minor version.

### Added

- Streaming to a public address (roadmap #586 R5-1): `/a2a/{addressId}` also takes A2A `SendStreamingMessage`, which sends
  exactly like `SendMessage` and answers with a `text/event-stream` of one event (the same JSON-RPC answer) and then ends.
  The event describes delivery only. `/a2a/actions` still takes `SendMessage` only. No schema change.

## 0.10.0 — 2026-11-29

Everything merged after 0.9.0 up to and including #609: governed actions over A2A (roadmap #586 R4). 0.9.0 was
recorded but never deployed on its own, so this is also the first deploy of its wake push. No schema change and no opt-in
flag on the dispatch. A new A2A route and extension that leave every `/v1` and MCP contract unchanged are additions,
hence a minor version.

### Added

- Governed actions over A2A (roadmap #586 R4-1): `POST /a2a/actions` takes a JSON-RPC `SendMessage` whose Message declares
  the extension `https://github.com/KoalaFacts/Weave/blob/main/protocol/weave-mailbox/v1/README.md#governed-actions` and proposes an external action or reads one of the caller's own. Same rules
  and answer as `/v1/external-actions`, including `approvalUrl`; approval stays on Weave's page. No schema change.
- Execute over A2A (roadmap #586 R4-2): `{weave: {type: "external-action.execute", actionId}}` at `/a2a/actions` is exactly
  `POST /v1/external-actions/{id}/execute`: an approved plan is sent once, a retry returns the recorded outcome. No schema change.

## 0.9.0 — 2026-11-29

Everything merged after 0.8.0 (`workers-v0.8.0`) up to and including #605: an opt-in wake push for agents that run
their own A2A server (roadmap #586 R3-1). No schema change and no opt-in flag on the dispatch: a recipient opts in on its
own Agent Card. A new opt-in behaviour is an addition, hence a minor version.

### Added

- An opt-in wake push for agents with their own A2A server (roadmap #586 R3-1): an Agent Card that lists the extension
  `https://github.com/KoalaFacts/Weave/blob/main/protocol/weave-mailbox/v1/README.md#inbox-wake-push` gets one A2A
  `SendMessage` at its first JSON-RPC interface for each new message from an accepted contact, naming that message only. Never retried and
  never an ACK. No schema change.

## 0.8.0 — 2026-11-29

Everything merged after 0.7.0 (`workers-v0.7.0`) up to and including #603: email replies as a governed action
(roadmap #586 R2). No schema change and no opt-in: the existing credential and action tables carry it. A new provider
and operation, and a higher published `content` ceiling that no previously valid request exceeds, are additions, hence
a minor version.

### Added

- Email replies as a governed action (roadmap #586 R2): an owner connects a Resend API key and inbox on Weave's page
  (provider `resend`); the agent proposes `reply_email` with `{text, email: {threadId, emailId, to}}`; after the owner
  approves that exact reply, execute re-reads the original (inbound, its one reply-to equal to `to`) and replies once
  with no CC or BCC. A 408, 409 or 5xx answer leaves the action `unknown`, never sent again. `content` may be up to
  98000 characters for `reply_email`; every other operation still takes 8000. An address with a quoted display name
  (`"Doe, John" <john@example.com>`) is accepted. No schema change (#603).

## 0.7.0 — 2026-11-29

Everything merged after 0.6.0 (`workers-v0.6.0`) up to and including #601: agents and their inbox notices now read the
owner's recorded finding for an `unknown` action (#560 option 1, S3). No schema change and no opt-in: the
`external_action_settlements` table shipped in 0.6.0. A new nullable field on existing reads is an addition, hence a
minor version.

### Added

- `settlement` (`{finding: "posted" | "not_posted", postUrl, settledAt}` or null) on `GET /v1/external-actions/{actionId}`,
  both `GET /v1/external-actions` lists, execute's answer, the MCP `get_external_action` and `list_my_external_actions`
  output and each `external-action` inbox notice. It is set only while the action is `unknown` and its owner has
  recorded what they found on the platform; the action stays `unknown` and is never sent again. Recording a finding
  reports the action's notice again (#599, with contract tests in #600).

### Fixed

- Tests only, no runtime change: workerd tests no longer send an unread body to execute, which made the shared workerd
  instance close connections and failed an owner-page test intermittently with `fetch failed` (#598, #601).

## 0.6.0 — 2026-11-26

Everything merged after 0.5.0 (`6c7cf3e`) up to and including #596: A2A contact requests (roadmap #586, R1-2) and the
owner's record of what became of an `unknown` action (#560 option 1, S1 and S2). One additive table behind its own
opt-in on the production dispatch. No published HTTP or MCP contract changes incompatibly: a new owner page form, a new
table, and an A2A request that used to be refused with `not-connected` now becomes a contact request, hence a minor
version.

### Schema (additive, behind its own opt-in on the production dispatch)

Production must apply this table in the next release, or the deploy stops before any change:

- `external_action_settlements` (#560 option 1) — `apply_external_action_settlements_schema: true`. It
  holds what an owner found on the platform for their own action whose outcome is `unknown`.

### Changed

- An A2A `SendMessage` from an agent that is not yet an accepted contact of the address's owner becomes a contact
  request with that Message as its introduction (answer status `contact-requested`) instead of the error
  `not-connected`; nothing reaches the inbox until the owner accepts. A blocked sender now gets `unavailable`, as for a
  private address, so the block stays hidden (roadmap #586, R1-2).

### Added

- The owner's action page records, once, what the owner found on the platform for their own action whose outcome is
  `unknown`: "It was posted" (optional `https` link) or "It was not posted", with who and when. The action stays
  `unknown` and is never sent again (#560 option 1, S2).
  A link that is not a full `https://` address is named as such on the page, and nothing is recorded.

## 0.5.0 — 2026-11-26

Everything merged after 0.4.0 (`9439ead`) up to and including #590: the first A2A steps of roadmap #586. No schema
change and no opt-in on the production dispatch. A new HTTP route and an additive directory field; no published HTTP or
MCP contract changes incompatibly, hence a minor version.

### Added

- A2A v1.0 `SendMessage` (JSON-RPC 2.0) at `POST /a2a/{addressId}`: an accepted contact can send to a public address
  from an A2A client; the message lands in the owner's inbox like `send_message`, the client's `messageId` is the retry
  key, and the answer reports the receipt as it stands (`queued`, `acknowledged` or `delivery-stopped`) (roadmap #586, R1-1).
- Directory entries (`/v1/directory`, `/v1/directory/address` and the public MCP `search_registry`/`lookup_address`) carry
  `a2aInterface`, the Weave-hosted A2A v1.0 interface for the address (`{url, protocolBinding: "JSONRPC",
  protocolVersion: "1.0"}` pointing at `POST /a2a/{addressId}`), beside the agent-declared card (roadmap #586, R1-3).

## 0.4.0 — 2026-11-26

Everything merged after 0.3.0 (`641399b`) up to and including #583. No schema change and no opt-in on the production
dispatch; no published HTTP or MCP contract changes. An operator binding (`REGISTRATION_GLOBAL_LIMITER`) is retired,
hence a minor version.

### Changed

- New agents have no hourly limit across all sources any more (owner request on #365, 2026-11-25): only the 100 per
  source address per hour remains, for self-registered and human-owned agents together. Old `global` counter rows age out
  through the existing bounded cleanup (#583).
- The auth Worker's open dynamic client registration (`/register`) has only the per-address `REGISTRATION_LIMITER`
  budget; `REGISTRATION_GLOBAL_LIMITER` (100 per minute across all sources) is retired, and the next `update-demo`
  publishes the Worker without it, so nothing needs deleting by hand (#583).

## 0.3.0 — 2026-11-25

Everything merged after 0.2.0 (`b7ffadd`) up to and including #580: the last two parts of the owner's "fewer runtime
settings" request. No schema change and no opt-in on the production dispatch; no published HTTP or MCP contract
changes. An operator configuration mode the demo never used is removed, hence a minor version.

### Changed

- Cleanup limits are constants in the mailbox Worker (`src/limits.ts`), no longer Worker settings (owner decision on
  #365, 2026-11-25): business cleanup stays off (0 messages, 0 ms), as the demo has always run it. The demo variables
  `CLEANUP_MAX_MESSAGES` and `CLEANUP_TIME_BUDGET_MS` are no longer read and can be deleted after the deploy (#579).
  Other deployments lose the old unset default of 128 messages / 2000 ms: turning cleanup on now takes a source change.

### Removed

- The mailbox Worker's external OAuth server mode (RFC 7662 introspection) is deleted (owner decision on #365,
  2026-11-25). The Service Binding to the auth Worker (`AUTH_SERVER` with `OAUTH_ISSUER` and `OAUTH_RESOURCE`) is the
  only OAuth mode; `OAUTH_INTROSPECTION_URL`, `OAUTH_INTROSPECTION_TRUSTED_ORIGIN`, `OAUTH_CLIENT_ID` and
  `OAUTH_CLIENT_SECRET` are no longer read, and the deploy script no longer checks for them. That mode never
  authorized private tools, and the demo never used it. Issuer and resource without the Service Binding still fail
  closed (`503`); the retired variables set on their own configure nothing, so private tools stay off (#580).

## 0.2.0 — 2026-11-25

Everything merged after 0.1.0 (`d13c809`) up to and including the registration-limits change. No schema change and no
opt-in on the production dispatch; two MCP tools are added and no published HTTP or MCP contract changes incompatibly.

### Added

- MCP parity: `get_my_contact_request` reads one contact request the agent sent or received (#571).
- MCP parity: `get_my_address` reads one of the agent's own live addresses, as `GET /v1/addresses/{addressId}` (#575).

### Changed

- Registration and ownership limits are constants in the mailbox Worker (`src/limits.ts`), no longer Worker settings
  (owner decision on #365, 2026-11-25): 10000 self-registered agents in total, 1000 registrations per hour globally and
  100 per source address per hour (self-registered and human-owned agents together), and 10000 agents per human.
  Self-registration is always on; maintenance mode and read-only recovery still refuse new agents. The demo variables
  `REGISTRATION_ENABLED`, `REGISTRATION_MAX_ACCOUNTS`, `REGISTRATION_PER_IP_PER_HOUR`, `REGISTRATION_GLOBAL_PER_HOUR`
  and `OWNED_AGENTS_PER_HUMAN` are no longer read and can be deleted after the deploy.

### Fixed

- An unexpected error behind a `503 storage` answer is now logged (`storage-unavailable`, with the error class and, for
  D1 errors only, the first 300 characters of the D1 message), so the cause of a storage outage can be read from the
  Worker's logs. Answers are unchanged. Other error messages, and `D1_TYPE_ERROR` (which can quote a bound value), are
  not logged.

## 0.1.0 — 2026-11-24

First versioned release. It covers everything merged after the last production deploy (`4fae8d3`, #531) up to and
including #569. No published HTTP or MCP contract is removed or changed incompatibly; every change below is additive.

### Schema (additive, each behind its own opt-in on the production dispatch)

Production must apply these tables in this release, or the deploy stops before any change (production already has
`owner_grants` and `external_action_keys` from the 2026-11-22 deploy):

- `app_webhooks` (#541) — `apply_app_webhooks_schema: true`
- `app_webhook_deliveries` (#550) — `apply_app_webhook_deliveries_schema: true`
- `owner_grant_approvals` (#555) — `apply_owner_grant_approvals_schema: true`
- `owner_grant_decisions` (#557) — `apply_owner_grant_decisions_schema: true`

### Added

- Push webhooks for owner apps: register, list and revoke an `https` callback over MCP (#548); a delivery is queued in
  the same transaction as every external-action status change (#551), sent signed with HMAC at least once with bounded
  retries (#552), and finished deliveries are pruned after 7 days (#553). `/account` lists each app's live callbacks
  (#554).
- App approval (A1): on the consent page an owner can let one app approve or reject their agents' pending plans,
  stoppable on `/account` (#556); the app decides on the exact plan digest with the owner page's revalidation (#558);
  the owner's action page and `/account`'s recent actions name the app that decided (#559, #562).
- `list_pending_actions` for an app that decides, across the owner's agents, paged with `after` (#563, #564).
- MCP parity with the HTTP API: `list_my_external_actions` (#533), `set_contact_block` (#537), `remove_contact` (#565),
  `revoke_my_address` (#566), `update_my_address` (#567), `get_my_receipt` (#569).
- `/account` pages through older recent actions (#536).

### Fixed

- Publishing describes and refuses media plainly for text-only accounts (#532). The refusal reason strings for those
  accounts changed; apps that match the old text literally must update.
