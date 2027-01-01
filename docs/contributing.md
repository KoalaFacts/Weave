# Weave contributor rules in detail

These rules are as binding as [AGENTS.md](../AGENTS.md), which is the short entry point and links here. Change a rule here only with evidence it is obsolete.

## Ownership and composition

- Top-level folders are split by language: `typescript/` holds the Hosts (`mailbox-worker`, `auth-worker`) and the SDK/CLI workspace (`sdk`, `cli`); `python/` holds `sdk` and `cli`. Language-neutral directories (`protocol/`, `docs/`, `examples/`, `plugins/`, `scripts/`, `.github/`) stay at the root. New SDKs or clients go in a folder named for their language.
- The earlier C#/.NET Governed Tools runtime, CLI, and Mailbox Host are archived at git tag `archive/csharp-final` and removed from `main` (2026-12-29).
- Inside `typescript/mailbox-worker/src/`, keep root files minimal (`index.ts`, `recovery.ts`, `schema.ts`, `openapi.json`, `agent-start.md`, declaration files) and place feature code in the owning domain folder: `core/`, `storage/`, `auth/`, `accounts/`, `contacts/`, `messages/`, `mcp/`, `a2a/`, `web/`.
- Do not create repository-wide `utils/`, `helpers/`, `services/`, or `models/` baskets. Cross-domain callers import explicit functions and typed snapshots rather than mutating another domain's tables directly.
- Keep `typescript/auth-worker` focused on OAuth 2.1 issuance, GitHub sign-in, consent nonces, and owner forms/pages. Private cross-Worker calls use Service Bindings (`HumanDirectory` and `AUTH_SERVER`), never unauthenticated HTTP routes.
- Preserve `Apache-2.0` licensing; do not change licensing as incidental cleanup.

## Engineering conventions

- Follow `.editorconfig`: UTF-8, LF line endings, and two-space JSON/YAML indentation.
- **Node.js 24+ minimum** for every TypeScript package, script, example, and test fixture.
- **TypeScript rules**:
  - Write new Node tools and tests in TypeScript (`.ts`) using Node 24 native type stripping and a separate `tsc --noEmit` check. Never add or generate `.cjs`, `.mjs`, `.cts`, or `.mts` files.
  - Keep erasable TypeScript syntax and explicit `.ts` import extensions in `NodeNext`-checked files (`tsconfig.tools.json`, `auth-worker`, `sdk`, `cli`).
  - Use strict types; return expected failures via typed outcomes or `Problem`/`fail` rather than swallowing exceptions or returning fake success.
- **Python rules**: Python 3.12+ with `unittest` from the standard library. Install `python/sdk/requirements.txt` with `--require-hashes`.
- **Time and bounds**: Inject clock functions or pass `now` into domain/protocol logic instead of calling `Date.now()` directly where tests must control boundaries. Bound request bodies, JSON depth/size, external fetch timeouts, redirect handling (`redirect: 'manual'`), stream lifetimes, and D1 statements (48 statements/request via `budgetDatabase`).
- **Secrets and untrusted text**: Never log, persist in plaintext, or return private keys, access tokens, recovery codes, OAuth secrets, or API tokens. Escape HTML and strip invisible/bidi control characters for untrusted display strings (`visible-text.ts`).
- **Pre-1.0 cleanliness vs live D1 safety**: For internal code refactors, update real call sites cleanly instead of adding dead shims or dual config keys. For **live D1 schema and deployed bindings**, changes remain strictly additive: never drop tables, rename indexed JSON fields (`*MailboxId`), or modify executed migration artifacts/checksums without explicit owner authorization and a verified migration record.
- **Deployment scripts**: Do not remove or repurpose `typescript/mailbox-worker/scripts/deploy.ts` or `typescript/auth-worker/scripts/{prepare-demo,deploy-demo,update-demo}.ts`; Cloudflare Workers Builds invokes them on `main`. Keep `"preview_urls": false` and placeholder `database_id` in `wrangler.jsonc`.

## Build and verification details

The commands themselves are in [AGENTS.md](../AGENTS.md#build-and-verification).

- **`typescript/mailbox-worker` tests run against the built bundle (`dist/index.js`), not `src/`.** Always rebuild via `npm run build` or run focused tests with `npm run test:files -- test/<file>.test.ts` (which rebuilds first and loads `--require ./test/local-miniflare.ts`).
- **`typescript/auth-worker` workerd tests load both Workers' bundles** (`auth-worker/dist/index.js` and `../mailbox-worker/dist/index.js`). Rebuild `mailbox-worker` after any mailbox change before running `auth-worker` tests.
- **Cross-language wire vectors**: `python/sdk/tests/test_vectors.py` and `typescript/sdk/test/vectors.test.ts` verify identical Ed25519/DPoP outputs, and the TypeScript vector test verifies proofs against `typescript/mailbox-worker/src/auth/{dpop,jose}.ts`.
- **Windows vs Linux CI**: On Windows NTFS, the full sequential `mailbox-worker` `npm test` can take tens of minutes. Run focused affected test subsets locally and rely on Ubuntu CI (`CI / mailbox-worker`) for the full suite plus Playwright Chromium acceptance.
- **Playwright browser tests**: Use the pinned official Playwright SDK and its managed Chromium channel. Follow [browser testing](browser-testing.md) for installation and focused commands. Never restore manual Chrome processes, CDP clients, executable discovery, or debugging-port polling. Preserve origin restrictions and protected-browser assertions. Missing browsers or unavailable sandbox support are failed prerequisites, never a reason to weaken the gate.
- **Regression and test quality**: Add a regression that fails for the intended reason before fixing behavior; include positive controls, denial/error paths, and cancellation/timeout cases as applicable. Mocks alone do not prove D1 persistence, concurrency, auth isolation, or external-call behavior — verify those at the real Miniflare/workerd boundary. Never weaken assertions, skip failing tests, or add vulnerability suppressions to get a green run.
- **Documentation checker**: Run `cd scripts/docs && npm ci && npm run typecheck && npm test && npm run check`. It fails on broken relative links/anchors, docs under `docs/` unreachable from the [docs index](README.md), and repository paths or npm scripts named in current docs that do not exist. Record only deliberate historical exceptions in `scripts/docs/allowances.json` with a reason; do not add allowances to mask broken active docs.

## Documentation maintenance and agent entry points

- **README.md**: Serves prospective users and contributors — problem statement, first useful workflow, current capabilities, safe onboarding, and limits.
- **ARCHITECTURE.md**: Owns current system architecture and domain boundaries; keep delivered behavior visibly distinct from open roadmap items.
- **AGENTS.md**: Short, binding entry point for shared rules, owner decisions, security invariants, and verification commands.
- **docs/contributing.md**: Detailed binding contributor rules (this file). Avoid duplicating rules across files, or embedding stale test totals, run IDs, or dates.
- **CLAUDE.md**: Deliberately contains only `@AGENTS.md` and `@docs/contributing.md` so Claude Code loads both binding files. Keep it until automatic `AGENTS.md` discovery is verified in supported clients.
- **.github/copilot-instructions.md**: Points Copilot to these shared rules instead of maintaining a competing guide.
- **Historical records (`docs/implementation/`)**: Preserved as written; mark a superseded record at the top rather than rewriting or deleting its historical findings.
- **OpenAPI and MCP schemas**: `typescript/mailbox-worker/src/openapi.json` and `private-mcp-tools.ts` are code contracts, not prose docs — update them with code changes and keep `test/openapi.test.ts` and `test/mcp-tool-contract.test.ts` passing.
