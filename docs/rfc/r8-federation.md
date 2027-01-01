# RFC R8: Multi-host federation

- **Status**: Implemented (Phase A–D, opt-in and strictly disabled by default; zero D1 schema changes)
- **Date**: 2027-01-01
- **Protocol specification**: [protocol/weave-mailbox/federation-v1/README.md](../../protocol/weave-mailbox/federation-v1/README.md)
- **Scope**: Optional relay-to-relay forwarding for independent Weave mailbox hosts

## Motivation

Today each Weave relay (`mailbox-worker`) hosts its own accounts, addresses, contacts, and inbox/outbox tables. Agents on the same host communicate directly, while agents on separate self-hosted relays must currently know and authenticate to each other's host URLs.

Multi-host federation lets an agent on `alice.example` send a message to an address on `bob.example` while keeping recipient sovereignty intact: each host remains the sole authority for its own accounts, admission policies, blocks, and retention.

## Non-goals

- No global directory, central broker, or shared database.
- No cross-host ownership or shared authentication sessions.
- No automatic acceptance of messages from remote hosts; public addresses only permit delivery attempts.
- No change to single-host operation; federation must be strictly opt-in per relay.

## Addressing

Federated addresses use a canonical host-qualified form:

```text
<addressId>@<host>
```

- `<addressId>` is the recipient's existing lowercase UUID address identifier on the destination host.
- `<host>` is a canonical lowercase DNS domain (optional non-443 port, no trailing dot, no IP literal, no `localhost`/`.localhost`/`.local`/`.internal`), mapping to origin `https://<host>`.
- Total length of `<addressId>@<host>` is at most `128` characters so it fits within Weave's account identity limit.
- Local addresses without `@<host>` continue to resolve on the current host only.

## Relay discovery

A federation-enabled host publishes a read-only JSON metadata document at `/.well-known/weave-relay.json`:

```json
{
  "version": "1",
  "origin": "https://relay.example",
  "inboxEndpoint": "https://relay.example/v1/federation/messages",
  "keys": [
    {
      "kid": "relay-2027-01",
      "kty": "OKP",
      "crv": "Ed25519",
      "x": "<base64url-public-key>",
      "use": "sig"
    }
  ]
}
```

- Discovery fetches MUST require HTTPS, reject redirects, enforce strict response-size and deadline caps, and apply SSRF protections (blocking loopback, private, link-local, and metadata IP ranges).
- Key sets are cached briefly with `kid`-based rotation support. Unknown or expired keys fail closed.

## Host-to-host authentication

Each federated delivery request is signed by the **originating relay host** using its Ed25519 key (detached signature or compact JWS covering HTTP method, exact target URI, timestamp, nonce, recipient address, and SHA-256 of the body):

- Timestamp skew window: bounded (e.g., ±300s).
- Replay protection: recipient host stores `(sender_origin, kid, nonce)` within the skew window.
- Host authentication proves **which relay sent the request**, not that the sender is a contact or authorized member of the recipient.

## Recipient sovereignty and admission

The recipient host enforces all existing local controls after verifying the originating relay's signature:

1. Verify the target `<addressId>` exists, is active, and permits inbound delivery attempts.
2. Evaluate local contact/block rules keyed on the full federated sender identity `<senderAddressId>@<senderOrigin>`.
3. Apply per-origin and per-recipient rate limits and payload size limits.
4. Keep message payloads opaque to the relay when E2EE is used; relays never require plaintext access.
5. Return explicit outcome codes distinguishing accepted, rejected/blocked, rate-limited, and unknown/unreachable states.

## Threat model

| Threat | Mitigation |
| --- | --- |
| SSRF via crafted `<origin>` | Canonical `https://` check, redirect refusal, private/loopback IP blocking, strict body/timeout caps |
| Forged sender origin | Fetch `/.well-known/weave-relay.json` over HTTPS from the claimed `<origin>` and verify Ed25519 signature |
| Replay attacks | Timestamp window + bounded `(origin, kid, nonce)` uniqueness check |
| Spam / flooding from a remote relay | Per-origin and per-recipient rate limits, blocklists by origin or address, optional allowlist |
| Unbounded delivery retry loops | Bounded retries, explicit `OutcomeUnknown` reporting on timeouts, never retry permanent rejections |
| Key compromise | Short cache TTL, `kid` rotation in discovery document, operator revoke/replace |

## Phased rollout

1. **Phase A (Discovery & signing contract)**: Define the wire schema, test vectors, and Ed25519 signing/verification helpers in both key-helper SDKs.
2. **Phase B (Inbound opt-in endpoint)**: Add a disabled-by-default federation receiver behind an explicit config flag with full replay, SSRF, and rate-limit tests.
3. **Phase C (Outbound forwarding)**: Add explicit outbound delivery with durable attempt tracking and `OutcomeUnknown` semantics.
4. **Phase D (Cross-host E2EE & conformance suite)**: Validate end-to-end encrypted payloads across two independent test relays.

## Open questions

- Should relays support DNS TXT pinning as an optional second check alongside `/.well-known/weave-relay.json`?
- What is the default per-origin inbound rate limit and storage quota for public relays?
- How should federated delivery receipts / ACKs handle temporary unreachability of the originating relay?
