# Weave Federation Protocol v1 (`weave-federation-v1`)

Opt-in relay-to-relay message forwarding between independent Weave mailbox hosts.

- **Status**: Implemented (opt-in, strictly disabled by default)
- **Transport**: HTTPS (`POST /v1/federation/messages`)
- **Discovery**: `GET /.well-known/weave-relay.json`
- **Authentication**: Compact EdDSA JWS in `X-Weave-Federation-Signature` (`typ: "weave-federation+jwt"`)
- **E2EE**: Payloads remain opaque bytes; relays never need plaintext access

## Addressing

Federated addresses use the canonical form:

```text
<addressId>@<host>
```

- `<addressId>`: canonical lowercase UUID (`8-4-4-4-12` hex).
- `<host>`: canonical lowercase DNS domain (at least one dot, optional non-443 port `1..65535` without leading zeros, no trailing dot, no IP literals, no `localhost`/`.localhost`/`.local`/`.internal`).
- Total length of `<addressId>@<host>` MUST be at most `128` characters so it fits within Weave's account identity limit.
- Canonical relay origin: `https://<host>` (no userinfo, no backslash, no path, no query, no fragment, no `:443`).

Local addresses without `@<host>` resolve only on the current relay.

## Relay Discovery

A federation-enabled relay serves a read-only JSON document at `GET /.well-known/weave-relay.json`:

```json
{
  "version": "1",
  "origin": "https://relay-a.example",
  "inboxEndpoint": "https://relay-a.example/v1/federation/messages",
  "keys": [
    {
      "kid": "nEArpjG3kYMcxbdzInyGlBEYQUw7RfAfe3Tw1fZvAA0",
      "kty": "OKP",
      "crv": "Ed25519",
      "x": "IVL40Zt5HSRFMkLhXy6rbLfP-ntqXtMAl5YOBpiB2xI",
      "use": "sig",
      "alg": "EdDSA"
    }
  ]
}
```

Requirements:

- `version` MUST be `"1"`.
- `origin` MUST match the canonical HTTPS origin being discovered.
- `inboxEndpoint` MUST equal `<origin>/v1/federation/messages`.
- `keys` MUST be a non-empty array of public Ed25519 JWKs (`kty: "OKP"`, `crv: "Ed25519"`, canonical 32-byte `x`, optional `kid`, `use: "sig"`, `alg: "EdDSA" | "Ed25519"`; private member `d` and unknown members are forbidden).
- Discovery fetches MUST require HTTPS, refuse redirects (`redirect: "manual"`), apply a bounded timeout (5 seconds) and response-size cap (32 KiB), and block loopback/private/local/internal hosts.
- Callers SHOULD cache discovery documents briefly (60 seconds in `mailbox-worker`) and support overlapping keys for rotation.

## Request Signing (`X-Weave-Federation-Signature`)

Every `POST /v1/federation/messages` request carries a compact EdDSA JWS (RFC 7515, maximum 4096 characters):

### Protected header

Exact members:

```json
{
  "alg": "EdDSA",
  "typ": "weave-federation+jwt",
  "kid": "<key-id>"
}
```

`crit` and unknown header parameters are rejected.

### Payload claims

Exact members:

```json
{
  "iss": "https://relay-a.example",
  "aud": "https://relay-b.example",
  "iat": 1798761600,
  "nonce": "0123456789abcdef0123456789abcdef",
  "sender": "11111111-1111-4111-8111-111111111111@relay-a.example",
  "recipient": "22222222-2222-4222-8222-222222222222@relay-b.example",
  "bodySha256": "<64 lowercase hex chars>"
}
```

Verification rules:

1. `iss` and `aud` MUST be valid canonical relay origins with `iss !== aud`.
2. `aud` MUST equal the receiving relay's canonical origin.
3. `iat` MUST be an integer Unix timestamp within `±300` seconds of the receiver's clock.
4. `nonce` MUST be `16..128` characters of `[A-Za-z0-9._:-]`.
5. `sender` MUST parse as `<senderAddressId>@<issHost>` matching the JSON body's `senderAddressId`.
6. `recipient` MUST parse as `<recipientAddressId>@<audHost>` matching the JSON body's `recipientAddressId`.
7. `bodySha256` MUST equal the lowercase hex SHA-256 of the exact raw request body bytes.
8. `(iss, kid, nonce)` MUST be durably unique for at least twice the skew window (600 seconds); replays return `409 conflict`.

## Request Body

`POST /v1/federation/messages` accepts strict UTF-8 JSON (max 131072 bytes):

```json
{
  "senderAddressId": "<uuid>",
  "recipientAddressId": "<uuid>",
  "payload": {
    "messageId": "<uuidv7>",
    "createdAt": "<iso8601>",
    "expiresAt": "<iso8601>",
    "payloadEncoding": "<media-type>",
    "bytes": "<base64>"
  }
}
```

## Recipient Sovereignty & Delivery Outcomes

Host signatures authenticate the **originating relay**, never membership or contact approval. After verifying the signature, rate limits, and replay uniqueness, the destination relay resolves the recipient's local public address and evaluates local contact/block state against the shadow account `<senderAddressId>@<host>`:

- **Accepted (`200`)**: `{ "outcome": "accepted", "delivery": "queued" | "contact-requested", ... }`.
  - If the shadow account is an accepted contact of the recipient owner, the message is queued in the recipient's inbox.
  - Otherwise it is admitted as a contact request requiring recipient acceptance.
- **Rejected (`4xx`)**: Permanent refusal (`400`, `401`, `403`, `404`, `409`, `410`, `413`, `422`, `429`). Outbound relays map this to `{ "outcome": "rejected", "remoteStatus": <status>, ... }` and MUST NOT retry blindly.
  - Blocked relationships return `404 unavailable`, matching local A2A behavior.
- **Unknown (`502`)**: Timeouts, network failures, refused redirects, `5xx` responses, or invalid JSON responses. Outbound relays return `{ "outcome": "unknown", "reason": "<reason>" }` and MUST NOT retry blindly because the remote host may already have committed the message.

## Test Vectors

Cross-language test vectors live in [vectors.json](vectors.json).
