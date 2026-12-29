# Weave Best Practices

Coding, security, and testing conventions for the TypeScript Workers and key helpers. Binding repository rules live in [AGENTS.md](../AGENTS.md) and [contributor rules](contributing.md).

## Code conventions

### Domain organization

- Place new `mailbox-worker` code in the owning domain subdirectory (`core/`, `storage/`, `auth/`, `accounts/`, `contacts/`, `messages/`, `mcp/`, `a2a/`, `web/`). Keep `src/` root reserved for entrypoints, `schema.ts`, published contract assets (`openapi.json`, `agent-start.md`), and declaration files.
- Keep functions cohesive and explicit. Split a file when it mixes unrelated responsibilities (for example, wire parsing vs storage writes vs HTML rendering), not to satisfy an arbitrary line count.
- Do not introduce global `utils/`, `helpers/`, `services/`, or `models/` baskets.

### Error handling and fail-closed defaults

- Return expected validation, auth, conflict, capacity, and storage failures through structured errors (`fail(status, code)` / `Problem` in `mailbox-worker`, explicit status responses in `auth-worker`, typed errors in key helpers). Never catch and silently return success.
- Missing, partial, or malformed auth configuration, allowlists, rate-limit bindings, or secrets must fail closed (`503` or refusal), never degrade into anonymous access.
- Log error categories only — never request bodies, tokens, assertions, cookies, recovery codes, or raw provider responses.
- Propagate cancellation and abort signals across async boundaries, and cancel unneeded response streams promptly so sockets/readers do not leak.

### External calls, bounds, and D1 budgets

- Every untrusted input (JSON body, query string, path parameter, OAuth metadata, Agent Card, SSE frame) enforces explicit byte, length, depth, and format limits before writes or upstream calls.
- Outbound `fetch` calls (for example A2A wake push or GitHub OAuth exchange) use HTTPS (outside local tests), `redirect: 'manual'`, bounded timeouts, and bounded response reading.
- Every `mailbox-worker` request, scheduled sweep, and stream runs through `budgetDatabase(env.db)` (48 D1 statements max). Do not bypass it or issue unbounded loops of D1 queries.
- Mutating state changes run inside `atomic(env.db, ...)` with revision CAS; never span a D1 transaction across an external HTTP call or human wait.

### Time and clocks

- Inject a clock function or pass `now` into protocol, expiry, window, and token validation logic rather than calling `Date.now()` deep inside pure helpers.
- Preserve exact int64 generations and 100ns timestamp ticks where required by the v1 contract and D1 schema; never let `JSON.parse()` silently round `9223372036854775807`.

### Secrets and untrusted text

- Store only public JWKs (`{crv, kty, x}`) and SHA-256 hashes of opaque tokens, recovery codes, and spent assertions.
- Escape HTML and strip invisible/bidi control characters (`visible-text.ts`) whenever rendering user-supplied or client-supplied metadata (agent display names, address labels, OAuth client names).
- Treat Agent Cards, `directUri`, message payloads, and tool descriptions as untrusted data; they never confer authorization.

### Refactoring discipline

- Keep pure refactors behavior-neutral: file moves and import rewrites should show symmetric diffs with no opportunistic validation changes, new fallbacks, or behavior tweaks.
- Update real call sites instead of keeping dead wrappers or dual configuration keys — except where live D1 compatibility requires additive tables or preserving indexed JSON fields (`*MailboxId`).

### Naming and comments

- Follow [contributor rules](contributing.md#engineering-conventions) for file extensions (`.ts` only, explicit extensions where required), LF endings, and erasable syntax.
- Comments explain **why** (invariants, protocol traps, deployment constraints), not what the next line already reads.
- Avoid stale test totals, PR numbers, or run IDs in enduring code comments and docs.

## Testing conventions

### Real boundaries over mocks

- Prefer real Miniflare/workerd execution with local D1, real Service Bindings, real Durable Objects, and real Playwright Chromium over mocking storage or crypto internals.
- Pure unit tests (`node:test`, `node:assert/strict`, Python `unittest`) may fake external HTTP endpoints in-process, provided the fake asserts exact request method, path, headers, and body fields.

### Isolation and determinism

- Tests never share mutable state across runs or rely on execution order. Create fresh accounts/keys/IDs per test and dispose Miniflare/temp directories in `finally`.
- Keep tests independent of real wall-clock hour boundaries where hourly rate counters are exercised (`clearOfUtcHourEnd` in `test/harness.ts`).
- Do not point tests at live external platforms or production Cloudflare resources.

### Test naming and quality

- Name tests after the scenario and expected outcome (`Method_Condition_ExpectedResult` or concise behavioral sentence), matching [build details](contributing.md#build-and-verification-details).
- Include both positive controls and denial/error paths (unauthorized, wrong owner, expired, revoked, malformed, oversized, timeout/cancellation).
- Avoid verify-nothing tests:
  - Asserting only "did not throw" with no follow-up state check.
  - Checking `items.length > 0` when the wrong item would also pass.
  - Asserting a substring that appears in both the real error and a generic fallback message.
  - Testing a mock stub returning the literal value you just configured.
- Verify every security or boundary guard with a regression test that fails when the guard is removed or inverted.

### Verification before claiming done

- Rebuild `mailbox-worker` (`npm run build`) before running tests against `dist/index.js` or running `auth-worker` workerd tests.
- Run `typecheck` in every touched package (`tsc --noEmit`, plus `tsconfig.tools.json` for `mailbox-worker`).
- Run `scripts/docs` (`typecheck`, `test`, `check`) whenever editing docs, READMEs, skills, or moving referenced files.
- Keep `openapi.json`, MCP tool contracts, and `agent-start.md` synchronized with any wire or tool change.
- Distinguish targeted local checks from full CI runs, and self-review from independent review.
