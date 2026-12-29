---
name: adversarial-review
description: Adversarial self-review of staged or recent code, looking for the smells grep-based auditors miss — dead branches, conflated error messages, defensive nulls on contracts you control, tests that pass for the wrong reason, redundant DTO chains, over-engineering for private contracts, style drift. INVOKE proactively before every git commit that touches typescript/ or python/, after rewriting any non-trivial code path, and before saying "done". Reports a flat punch list with severity, file:line, and fix shape — does not auto-fix.
---

# adversarial-review — judgement-call smell-spot

## When to run

Run proactively before committing non-trivial changes in `typescript/` or `python/`, after rewriting a code path, and before saying "done" on a task that already passed `check-rules`. **`check-rules` catches what grep can find; this skill catches what grep can't.**

## Audit procedure

Determine the scope first: staged diff (`git diff --cached`) plus unstaged diff (`git diff`), or branch diff (`git diff main...HEAD`). Walk the 7 categories below and report findings as:

```
[BLOCK]  file:line — what's wrong → fix shape
[WARN]   file:line — what's wrong → fix shape
[NOTE]   file:line — what's wrong → fix shape
```

End with `== adversarial-review: clean ==` or `== checked but no findings: <categories> ==`.

### 1. Dead branches and unreachable arms (BLOCK)

- Check every new `catch` block: can the `try` body actually throw that error, or does it swallow real failures into a generic fallback?
- Check every new `switch`/`if` branch: can ingress validation actually let a value reach it? Remove impossible defensive branches.

### 2. Error / UX message conflation (BLOCK)

- When an API or helper returns a tagged failure (`Problem` status/code, OAuth error code, CLI exit status), make sure callers branch on the code instead of flattening distinct causes (e.g., `503 storage` vs `429 capacity` vs `401 unauthenticated`) into one misleading message.

### 3. Defensive null-coalescing on private contracts (WARN)

- Walk every new `?? default` and optional chaining `?.`: if both ends live in this repo and the contract guarantees the field is present, drop the dead fallback.

### 4. Tests that pass for the wrong reason (WARN)

- For substring assertions: ensure the substring appears only in the real code path and not in a generic fallback.
- For error assertions: confirm the right status/code triggered — not a 400 from unrelated input validation.
- Mentally invert the guard or make the SUT return a default: if the test still passes, tighten the assertion.

### 5. Redundant DTO chains (NOTE → WARN)

- When data flows `D1 row → snapshot → domain → HTTP/MCP response`, each hop should translate something real (e.g., ticks → ISO string, redacting internal fields). Drop field-identical pass-through wrappers.

### 6. Over-engineering for private contracts (WARN)

- Between `auth-worker` and `mailbox-worker` (private Service Binding RPC), avoid speculative multi-key fallbacks or version-negotiation branches nobody uses.

### 7. Style drift inside one file (NOTE)

- Check that related functions and types in the same file use consistent patterns (error helpers, import extensions, validation helpers, response construction).
