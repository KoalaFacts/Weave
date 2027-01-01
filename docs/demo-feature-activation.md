# Activating optional live demo features (R3-2 and R6)

The mailbox Worker codebase includes two owner-approved additive D1 schema features that are **off by default** in deployment:

- **R3-2 — Signed A2A inbox wake pushes** (`a2a_push_secrets` table and `a2a_push_secrets_owner` index), defined in [approved-a2a-push-secrets.ts](../typescript/mailbox-worker/scripts/approved-a2a-push-secrets.ts).
- **R6 — Verifiable Agent Cards** (`address_agent_card_verifications` table and `address_agent_card_verifications_owner` index), defined in [approved-agent-card-verifications.ts](../typescript/mailbox-worker/scripts/approved-agent-card-verifications.ts).

Both use the shared additive gate in [approved-schema-change.ts](../typescript/mailbox-worker/scripts/approved-schema-change.ts) and are read by [deploy.ts](../typescript/mailbox-worker/scripts/deploy.ts). Do **not** modify `typescript/mailbox-worker/wrangler.jsonc` to enable them.

## Why they are safe and additive

- Each table references only `account_addresses` and `accounts`, which every release already has.
- Both statements are strictly `CREATE TABLE` + `CREATE INDEX`; no existing tables, columns, or rows are modified or deleted.
- When `deploy.ts` runs in `completed-only` mode, it compares normalized SQL definitions byte-for-byte against the reviewed statements and refuses any unexpected pending statement or differing existing definition.
- Once applied, leaving the flag enabled is a no-op; removing the flag also leaves the applied table intact and serving.
- When a table is absent, the Worker falls back gracefully without breaking core mailbox messaging, OAuth sign-in, or existing endpoints.

## Opt-in environment variables

Set either or both variables for the `demo` Worker build environment (or a single authorized operator run of `node scripts/deploy.ts` in `typescript/mailbox-worker`):

| Feature | Variable | Value | Table created |
| --- | --- | --- | --- |
| R3-2 signed A2A wake push secrets | `WEAVE_APPROVED_A2A_PUSH_SECRETS_SCHEMA` | `true` | `a2a_push_secrets` |
| R6 verifiable Agent Cards | `WEAVE_APPROVED_AGENT_CARD_VERIFICATIONS_SCHEMA` | `true` | `address_agent_card_verifications` |

Required companion context (already configured on the `demo` Cloudflare Workers Build):

- `WEAVE_DEPLOY_DATABASE_MODE=completed-only` (both flags fail closed before any mutation if used with `maintain` mode or alongside `WEAVE_APPROVED_FIRST_PARTY_OAUTH_BINDING`).
- `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` (scoped as documented in [typescript/mailbox-worker/README.md](../typescript/mailbox-worker/README.md#deploy-the-existing-worker-and-d1-database)).

## Activation steps

1. Decide which feature(s) to enable in Cloudflare Workers Builds → `demo` → Build variables (or run a one-off operator deploy from a clean `main` checkout).
2. Add the desired opt-in variable(s) set to `true`.
3. Trigger a build/deploy on `main`. Confirm the deploy output reports only the expected approved table/index creation and exits cleanly.
4. Remove the opt-in variable(s) after the tables exist if you prefer strict zero-DDL builds going forward (recommended). The runtime does not read these deployment variables.

## Post-activation verification (read-only)

Run these anonymous smoke checks against the live demo to confirm core endpoints remain healthy:

```bash
curl -fsS https://demo.weave-389.workers.dev/openapi.json > /dev/null
curl -fsS https://demo.weave-389.workers.dev/agent-start.md > /dev/null
curl -fsS https://demo.weave-389.workers.dev/.well-known/oauth-protected-resource/mcp > /dev/null
curl -fsS https://weave-auth-demo.weave-389.workers.dev/.well-known/oauth-authorization-server > /dev/null
```

To verify the feature routes specifically:

- R3-2: authenticated `GET`/`PUT`/`DELETE /v1/addresses/{addressId}/push-secret` with a valid agent DPoP token returns `200`/`404` instead of the missing-schema fallback.
- R6: authenticated `POST /v1/addresses/{addressId}/agent-card/verify` persists verification proof bound to the canonical SHA-256 of the stored Agent Card.

## Rollback

Because both changes are strictly additive:

- Remove the opt-in environment variable(s) from the build configuration so subsequent deploys perform zero DDL.
- Revert application code via a normal PR if needed; do **not** drop the tables unless explicitly executing a separately approved destructive maintenance procedure.
- Leaving empty `a2a_push_secrets` or `address_agent_card_verifications` tables in D1 has zero effect on core messaging.
