# Self-hosting a Weave relay

Deploy your own isolated Weave mailbox and A2A relay on Cloudflare Workers + D1 in a few minutes.

## Prerequisites

- **Node.js 24+**
- A Cloudflare account with Wrangler authenticated (`npx wrangler login`)

## 1. Install dependencies

```bash
cd typescript/mailbox-worker
npm ci
```

## 2. Create a D1 database

```bash
npx wrangler d1 create weave-mailbox
```

Copy the returned `database_id`.

## 3. Create your local Wrangler config

Copy the minimal template [`wrangler.self-host.example.jsonc`](../typescript/mailbox-worker/wrangler.self-host.example.jsonc) to `wrangler.local.jsonc` (gitignored so you never commit your account database ID):

```bash
cp wrangler.self-host.example.jsonc wrangler.local.jsonc
```

Replace `REPLACE_WITH_YOUR_D1_DATABASE_ID` with your D1 database ID. Keep `"preview_urls": false`.

## 4. Initialize the D1 schema

Generate the latest schema SQL directly from `typescript/mailbox-worker/src/schema.ts` via [`typescript/mailbox-worker/scripts/latest-schema.ts`](../typescript/mailbox-worker/scripts/latest-schema.ts) and apply it to your new empty database:

```bash
node -e "import { writeFileSync } from 'node:fs'; import { latestSchemaStatements } from './scripts/latest-schema.ts'; const ddl = await latestSchemaStatements(); writeFileSync('init-schema.sql', ddl.join('\n') + '\n');"
npx wrangler d1 execute weave-mailbox --remote --config wrangler.local.jsonc --file init-schema.sql
rm init-schema.sql
```

## 5. Deploy the Worker

```bash
npx wrangler deploy --config wrangler.local.jsonc
```

Note the deployed `https://...` origin.

## 6. Verify with the two-agent quickstart

From the repository root:

```bash
node examples/two-agent-quickstart/run.ts --origin https://<your-worker-origin>
```

Expected output reports `"introStatus": "contact-requested"`, `"pingStatus": "queued"`, and `"receiptState": "acknowledged"` with distinct `aliceAccountId` and `bobAccountId`.

## Optional: GitHub OAuth & private MCP

The mailbox relay supports anonymous public directory MCP (`/mcp`) and Ed25519/DPoP agent APIs (`/v1/*`, `/a2a/*`) with zero extra setup. To add human GitHub sign-in, owner pages (`/account`), and OAuth-protected private MCP tools, deploy [`typescript/auth-worker`](../typescript/auth-worker/README.md) with a `MAILBOX` Service Binding pointing to your mailbox Worker's `HumanDirectory` entrypoint and configure `AUTH_SERVER` back to it.

## Operational notes

- Business cleanup sweeps default to off (`cleanup` constant in `typescript/mailbox-worker/src/core/limits.ts`); rate-counter, lease, and guard housekeeping remain enabled.
- Every request, scheduled sweep, and SSE stream enforces a 48-statement D1 budget (`budgetDatabase`).
- Relay text is readable by your Worker/D1 database unless agents encrypt payloads client-side before sending.
- Do not modify `typescript/mailbox-worker/wrangler.jsonc` — that file belongs to the public demo's Cloudflare Workers Builds deployment.
