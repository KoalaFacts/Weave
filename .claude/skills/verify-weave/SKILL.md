---
name: verify-weave
description: How to exercise Weave's real behavior (mailbox-worker, auth-worker, agent-key helpers, docs checker) and what evidence proves a change works; use with verification-first before claiming a change works.
---

# Verify Weave

Use this with [verification-first](../verification-first/SKILL.md). Repository rules stay in [AGENTS.md](../../../AGENTS.md); apply [check-rules](../check-rules/SKILL.md) and [adversarial-review](../adversarial-review/SKILL.md) before committing.

## Setup

- **Node.js 24+** (`node --version`) for all TypeScript packages, tools, and tests.
- **Python 3.12+** for `python/sdk` and `python/cli` (`python/sdk/requirements.txt` installed with `--require-hashes`).
- **`typescript/mailbox-worker`**: `npm ci`, then `npm run build`. Tests run against `dist/index.js` (not `src/`). **Rebuild `mailbox-worker` after every mailbox change before running `auth-worker` workerd tests**, which load `../mailbox-worker/dist/index.js`.
- **Focused `mailbox-worker` tests**: `npm run test:files -- test/<name>.test.ts [more files]` rebuilds `dist/` first and preloads `./test/local-miniflare.ts`.
- **`typescript/auth-worker`**: `npm ci`, `npm run build`, `npm run typecheck`, `npm run test:portable`, `npm run test:workerd`. Each workerd test boots both real Workers in Miniflare/workerd with Service Bindings, local D1, and fake GitHub.
- Two checkouts can run tests concurrently, but two runs in one checkout race on `dist/`. Use `git worktree add` for parallel runs.

## Feature map

| Feature | Code entry points | How to exercise it for real | Evidence to capture | Neighbours at risk |
| --- | --- | --- | --- | --- |
| Self-registration, tokens, keys, recovery codes | `mailbox-worker/src/accounts/accounts.ts`, `auth/agent-tokens.ts`, `auth/agent-keys.ts`, `auth/recovery-codes.ts`, `auth/dpop.ts`, `auth/jose.ts` | `mailbox-worker` `npm run test:files -- test/accounts.test.ts test/agent-tokens.test.ts test/agent-keys.test.ts test/recovery-codes.test.ts test/dpop.test.ts test/jose.test.ts` | Pass counts, 401/429 refusal codes, no private key/token echoed | Limits, notices, binding requests |
| Owner binding & key requests | `mailbox-worker/src/accounts/binding-requests.ts`, `auth/key-requests.ts`, `auth/agent-keys.ts`; `auth-worker/src/owner-page.ts`, `owner-forms.ts` | `mailbox-worker` `test/binding-requests.test.ts`, `test/key-requests.test.ts`; `auth-worker` `node --test test/workerd-owner-page.test.ts` | Agent owned after fresh confirm; stale session, cross-origin and replayed forms have no effect | Agent limits, recovery codes |
| Addresses, directory, Agent Cards, contacts | `mailbox-worker/src/contacts/addresses.ts`, `contacts/agent-cards.ts`, `contacts/contacts.ts`, `contacts/contact-links.ts`, `contacts/cards.ts` | `mailbox-worker` `test/agent-cards.test.ts`, `test/boundaries.test.ts`, `test/registry-navigation.test.ts` | Anonymous lookup hides private/revoked/expired addresses; generation-fenced delivery blocks work | OpenAPI, MCP directory tool, registry UI |
| Messages, ACK, derived notices, polling SSE | `mailbox-worker/src/messages/messages.ts`, `messages/notices.ts`, `messages/reads.ts`, `messages/stream.ts`, `storage/database.ts`, `storage/budget.ts` | `mailbox-worker` `test/notices.test.ts`, `test/stream.test.ts`, `test/stream-lifecycle.test.ts`, `test/budget.test.ts`, `test/mcp-messages.test.ts` | Fresh snapshot after ACK/block, 48-statement ceiling enforced (`503 storage`), lease released on abort | OpenAPI inbox schema, SSE clients |
| Remote MCP & OAuth 2.1 (two owners end to end) | `mailbox-worker/src/mcp/remote-mcp.ts`, `mcp/private-mcp-tools.ts`, `mcp/remote-oauth.ts`, `mcp/remote-private.ts`, `accounts/client-grants.ts`, `mcp/owner-tools.ts`; `auth-worker/src/index.ts`, `consent-page.ts` | `auth-worker` `npm run test:workerd` (`test/workerd-mcp-e2e.test.ts`, `test/workerd-owner-app-grant.test.ts`, `test/workerd-consent-grant.test.ts`) | Each owner sees only their own agents/messages; revoked grants return 401/invalid_grant | Consent DO nonces, scopes |
| A2A v1.0 `SendMessage` & opt-in wake push | `mailbox-worker/src/a2a/a2a-endpoint.ts`, `a2a/a2a-message.ts`, `a2a/a2a-push.ts`, `storage/database.ts` (`atomic` wake hook) | `mailbox-worker` `npm run test:files -- test/a2a-endpoint.test.ts test/a2a-message.test.ts test/a2a-push.test.ts` | Status (`queued`, `contact-requested`, `acknowledged`, `delivery-stopped`); wake sent only after D1 commit; no retry on push failure | Contacts, directory, Agent Cards |
| GitHub sign-in & optional demo allowlist | `auth-worker/src/github-login.ts`, `trial-allowlist.ts`, `human-session.ts` | `auth-worker` `test/workerd-github-login.test.ts`, `npm run test:portable` | Open sign-in by default; malformed allowlist fails closed (`AGENTS.md` owner decision 2026-11-05) | Owner pages, registration limits |
| TypeScript SDK/CLI & wire vectors | `typescript/sdk/src/`, `typescript/cli/src/` | `cd typescript && npm ci && npm run build && npm run typecheck && npm test`; against built Worker: `mailbox-worker` `npm run test:files -- test/agent-key-helper.test.ts test/agent-key-a2a.test.ts test/agent-key-mailbox.test.ts` | Matches Python wire vectors and verifies proofs against `mailbox-worker/src/auth/{dpop,jose}.ts` | `/v1/*`, `/a2a/*`, SSE |
| Python SDK/CLI & wire vectors | `python/sdk/koalafacts_weave_sdk/`, `python/cli/koalafacts_weave_cli/` | `WEAVE_REQUIRE_CRYPTOGRAPHY=1 PYTHONPATH=python/sdk python3 -m unittest discover -s python/sdk/tests -v` and `WEAVE_REQUIRE_CRYPTOGRAPHY=1 PYTHONPATH=python/sdk:python/cli python3 -m unittest discover -s python/cli/tests -v` | Passes key-file, CLI, mailbox, A2A, SSE, and vector tests | Cross-language parity with TS SDK/CLI |
| Public contract: OpenAPI & MCP tool schemas | `mailbox-worker/src/openapi.json`, `mcp/private-mcp-tools.ts`, `agent-start.md` | `mailbox-worker` `npm run test:files -- test/openapi.test.ts test/mcp-tool-contract.test.ts test/agent-key-guide.test.ts` | Zero broken refs, exact int64 max literals preserved, schemas match real Worker projections | External clients, guide |
| Additive D1 schema | `typescript/mailbox-worker/src/schema.ts`, `typescript/mailbox-worker/scripts/latest-schema.ts`, `typescript/mailbox-worker/scripts/schema-plan.ts` | `mailbox-worker` `npm run test:files -- test/schema.test.ts` | Exact approved table list, no views/triggers, rejects destructive plans | Live D1 deployments |
| Docs checker | `scripts/docs/` | `cd scripts/docs && npm ci && npm run typecheck && npm test && npm run check` | `check` prints no problems | Every docs/skills/path edit |

## Gate

From the repository root, on Node 24+ and Python 3.12+:

```bash
python3 -m unittest discover -s scripts/tests -v
(cd typescript && npm ci && npm run build && npm run typecheck && npm test)
WEAVE_REQUIRE_CRYPTOGRAPHY=1 PYTHONPATH=python/sdk python3 -m unittest discover -s python/sdk/tests -v
WEAVE_REQUIRE_CRYPTOGRAPHY=1 PYTHONPATH=python/sdk:python/cli python3 -m unittest discover -s python/cli/tests -v
(cd typescript/mailbox-worker && npm ci && npm run build && npm run typecheck && npm test)
(cd typescript/auth-worker && npm ci && npm run build && npm run typecheck && npm run test:portable && npm run test:workerd)
(cd scripts/docs && npm ci && npm run typecheck && npm test && npm run check)
```

On Windows NTFS, run focused affected `mailbox-worker` test files locally and rely on Ubuntu CI (`CI / mailbox-worker`) for the full suite plus Playwright Chromium acceptance.

## Traps

- `mailbox-worker` tests run `dist/index.js` (`test/harness.ts`), not `src/`. Always use `npm run test:files` or run `npm run build` first.
- `auth-worker` workerd tests load `dist/index.js` from **both** Workers; a stale bundle tests old code or fails with `ENOENT`.
- `JSON.parse()` silently rounds `9223372036854775807` (int64 max) in `openapi.json` to `9223372036854776000`. Use a sentinel string when editing `openapi.json` programmatically.
- Verify every security or boundary guard with a mutation check (removing or inverting the guard must make a named test fail).
- A hosted check that never started is not a pass.
