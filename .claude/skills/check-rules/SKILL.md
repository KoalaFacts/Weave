---
name: check-rules
description: Audit TypeScript/Python code or a diff against Weave's repo rules in docs/best-practices.md and docs/contributing.md. INVOKE proactively before committing code, settings, schema, or docs changes, and when reviewing a PR. Reports a flat punch list with severity, file:line, and fix shape — does not auto-fix.
---

# check-rules — Weave repo rule auditor

## When to run

Run proactively before saying "done" on any task that adds or modifies TypeScript, Python, SQL/schema, workflow, manifest, or settings files, and when reviewing a PR or branch (`git diff main...HEAD`).

## Source of truth

[`docs/best-practices.md`](../../../docs/best-practices.md) and [`docs/contributing.md`](../../../docs/contributing.md) are binding. If a check below disagrees with them, those files win.

## Audit procedure

Determine scope first (`git diff --name-only main...HEAD` or staged files). Walk each category and emit findings as:

```
[severity] file:line — what's wrong → fix shape
```

Severity: `BLOCK` (must fix before merge), `WARN` (fix now or track explicitly), `NOTE` (mention only).

### 1. Domain boundaries and layout (BLOCK / WARN)

- New `mailbox-worker` code lives in its owning domain directory under `typescript/mailbox-worker/src/`: `core/`, `storage/`, `auth/`, `accounts/`, `contacts/`, `messages/`, `mcp/`, `a2a/`, `web/`.
- Flag new repository-wide `utils/`, `helpers/`, `services/`, or `models/` baskets.
- Flag new `.cjs`, `.mjs`, `.cts`, or `.mts` files (use `.ts` with Node 24 native type stripping).
- Flag accidental reintroduction of archived Envoylet/AI Office concepts (external-action providers, publishing adapters, workspaces/roles).

### 2. Fail-closed auth, budgets, and bounds (BLOCK)

- Missing/invalid auth config, allowlists, rate-limit bindings, or secrets must fail closed (`503` or explicit refusal), never anonymous fallback.
- Every `mailbox-worker` request, scheduled sweep, and stream must run under `budgetDatabase(env.db)` (48 D1 statements max).
- Untrusted input paths (JSON, query, path, metadata, Agent Card, SSE frame) must validate bounded sizes/lengths/formats before writes or outbound calls.
- Outbound `fetch` calls must enforce HTTPS (outside local tests), `redirect: 'manual'`, bounded timeouts, and bounded response reading.

### 3. Live D1 additive schema and deployment invariants (BLOCK)

- Never drop tables, alter/rename existing columns, or rename indexed JSON fields (`*MailboxId`) in `typescript/mailbox-worker/src/schema.ts` without an explicit owner-approved migration plan.
- Never modify executed migration checksums/artifacts.
- Keep `"preview_urls": false` and placeholder `database_id` in `typescript/mailbox-worker/wrangler.jsonc`.
- Do not remove or break `typescript/mailbox-worker/scripts/deploy.ts` or `typescript/auth-worker/scripts/{prepare-demo,deploy-demo,update-demo}.ts`.

### 4. Secrets and untrusted text (BLOCK)

- Zero real secrets, tokens, private keys, or recovery codes in source, tests, fixtures, logs, or responses.
- Untrusted display strings (agent display names, address labels, OAuth client names) must escape HTML and strip invisible/bidi control characters (`visible-text.ts`).
- Error logs record categories only — never request bodies, tokens, assertions, cookies, or raw provider responses.

### 5. Refactor-as-no-op discipline (BLOCK)

- A diff labeled refactor/move/rename must not sneak in behavior changes (extra fallbacks, altered validation, silent error swallowing).
- Deletions and additions should match symmetrically modulo paths/imports.

### 6. Injectable time and exact numerics (WARN)

- Flag uninjected `Date.now()` in pure protocol/window/expiry logic where boundary tests need clock control.
- Check edits to `typescript/mailbox-worker/src/openapi.json` preserve exact `9223372036854775807` int64 max literals (not rounded to `9223372036854776000`).

### 7. Test quality and real boundaries (WARN / BLOCK)

- Flag verify-nothing tests (assert-no-throw without state check, `items.length > 0`, stub returning literal checked against itself).
- Flag skipped/weakened tests or removed assertions added just to turn CI green.
- Persistence, D1 concurrency, Service Binding RPC, and auth isolation changes require real Miniflare/workerd tests, not mocks alone.

### 8. Docs and contract consistency (BLOCK if stale)

- Verify `scripts/docs` (`typecheck`, `test`, `check`) passes with zero new allowances for active docs.
- Verify `openapi.json`, MCP tool schemas (`private-mcp-tools.ts`), and `agent-start.md` stay aligned when wire contracts change.
