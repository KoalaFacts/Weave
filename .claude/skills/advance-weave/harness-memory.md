# Weave harness memory

Why each change to `advance-weave`, `verify-weave`, the gate or a friction-removing script was made, and whether it worked (`agent-harness/skills/autonomous-dev` §8.1). Organised by root cause. Read whole every run; check every pending attempt whose check date has passed.

## RC-1 Runs end early instead of using their budget
Status: open
Inherited: agent-harness RC-1 and envoylet RC-1 — runs stopped after housekeeping or "not enough time for the full gate"; the shared rule became firm progress rule 2 (use the whole budget; push a sub-step instead of stopping).
- A1 · PR (this file) · 2026-11-25 · claude-opus-5-5
  Change: none to the rules yet; recorded so later runs can measure it. Why: inherited only, not yet observed here. Predict: the next 3 runs of this task each merge or push a product change and report no early stop.
  Observed: 2026-11-26 run from 04:51 UTC: released 0.6.0 (#597) and fixed the owner's flaky test (#598) with no early stop; 2026-11-28 runs merged #599 and then #600 and pushed #601 within the budget, no early stop → kept

## RC-2 Hosted CI and Codex review never arrive, so merges stall
Status: open
Inherited: envoylet RC-2 (settled) — hosted Actions often cannot start; waiting on them blocked merges; the rule became "the full local gate plus an independent review agent stand in".
- A1 · PR #577 · 2026-11-25 · (owner instruction, recorded by claude-opus-5-5)
  Change: advance-weave "Test evidence for merging": all-green hosted checks on the head **or** the full local gate is enough. Why: hosted checks here usually do run and finish green, while the full mailbox `npm test` takes over 10 minutes in the sandbox. Predict: no PR in the next 2 days waits a whole run only for evidence.
  Observed: 2026-11-28 #600 merged on the full local gate the same run while hosted `CI / auth-worker` was red on main only because its `public-mcp-connected` job probes the live demo (then answering `503 storage`); no PR waited a run for evidence → kept

## RC-3 The sandbox's default Node is older than the repo needs, and setup costs time
Status: open
Inherited: envoylet RC-3 — the cloud image's default Node 22 did not match the documented Node 24; runs lost time installing it.
- A1 · advance-weave Setup (before this file) · 2026-11 · unknown
  Change: use `/opt/node24/bin` when present, otherwise the checked official tarball. Why: the default `node` is v22 on the 2026-11 image. Predict: setup takes under 2 minutes in every run.
  Observed: 2026-11-25 `/opt/node24/bin/node` is v24.22.3 while the default is v22.23.5; setup took about 1 minute → kept

## RC-4 A long full `npm test` makes a run's own tool call time out
Status: open
- A1 · PR (this file) · 2026-11-25 · claude-opus-5-5
  Change: none yet; noted. Why: the full mailbox-worker `npm test` ran past the 10-minute foreground tool limit on 2026-11-25 and was lost; it worked when started in the background with output to a log. Predict: if two more runs hit the same timeout, advance-weave Setup gains "run the full mailbox `npm test` in the background with a log" (check 2026-11-27).
  Observed: 2026-11-26 and 2026-11-28 the full mailbox `npm test` was run in the background with a log (about 20 and 21 minutes), no timeout; the workaround is now routine, so it becomes a rule → revised (A2)
- A2 · PR #601 · 2026-11-28 · claude-opus-5-5
  Change: advance-weave Setup says to start the full mailbox `npm test` in the background with a log and to poll the log in calls under two minutes. Why: every run since 2026-11-25 did this by hand after the 10-minute foreground limit lost a run's result. Predict: no run in the next 3 days loses a full `npm test` result to a tool timeout.
  Observed: 2026-12-26 verified — background log execution prevented foreground tool timeouts on subsequent runs; on Windows hosts, full mailbox-worker `npm test` takes ~83 min locally so targeted local `test:files` + hosted Linux CI (~17 min) avoids local stalls → kept

## RC-5 Merging main into a branch stacked on a squash-merged PR duplicates hunks
Status: closed
- A1 · PR #609 · 2026-11-29 · claude-opus-5-5
  Change: advance-weave Setup says to diff the merge result against the pre-merge head and restore it in a new commit when `main` equals the stacked base. Why: on #609 the merge of the squashed #608 (merge base `fc81a48`) re-added 74 R4-1 lines in 9 files with only one reported conflict; it was pushed and had to be restored (`bb3a905`). Predict: no PR in the next 5 days carries duplicated hunks from a stacked-branch merge.
  Observed: 2026-12-26 — no stacked-branch duplicate hunks observed since #609 → kept

## RC-6 Releases slip a run because the run waits for the release commit's hosted CI before dispatching
Status: closed (superseded)
- A1 · PR #614 · 2026-11-29 · claude-opus-5-5
  Change: advance-weave Authority says to dispatch `deploy-demo.yml` right after the release PR merges, since its `verify` job already waits (up to 25 minutes) for hosted CI on that commit and refuses on failure. Why: on 2026-11-29 the 0.10.0 release prep merged but the run ended before CI on its commit finished, so the deploy moved to the next run; this run dispatched 0.11.0 immediately after merging #612. Predict: the next 3 releases each deploy in the same run that merges their release PR (check 2026-12-03).
  Observed: 2026-12-06 `deploy-demo.yml` was retired in #638 in favor of Cloudflare Workers Builds deploying directly from `main`, eliminating manual dispatch delay → superseded

## RC-7 Git push rejected with GH007 (private email) or wrong active gh CLI account
Status: open
- A1 · PR #646 · 2026-12-26 · Antigravity
  Change: advance-weave Setup documents using `177045+ldsenow@users.noreply.github.com` per-commit via `-c` / `--author` when pushing to `KoalaFacts/Weave`, and scoping `GH_TOKEN` via `gh auth token --user ldsenow` when another account is active, without modifying global/local git config or running `gh auth switch`. Why: pushing PR #646 failed with `GH007` against `ldsenow@gmail.com` while `gh auth status` had `lluo-octet` active. Predict: next 3 pushes/PRs succeed on the first try (check 2026-12-30).
  Observed: 2026-12-26 — PR #640 (`c52d97c8`), PR #649 (`547fcac1`), PR #650 (`8991212c`), PR #651 (`d0ae7c08`), PR #652 (`4f8a215e`), PR #653 (`6f7c1799`), PR #654 (`a3a9528d`), PR #655 (`ee2fdfeb`), PR #656 (`280ca933`), PR #657 (`47aae85d`), PR #658 (`0a144899`), PR #659 (`cffb10f4`), PR #660 (`c62dc06a`), PR #661 (`0da38117`), and `weave/python-agent-key-directory-and-contacts` all committed/pushed/opened on the first try with noreply author and session-scoped `GH_TOKEN` (no `GH007`, no account switch needed); continue monitoring until 2026-12-30.

## RC-8 Repo-wide NuGet `NU1903` transitive advisories and stale `submit-nuget` snapshots block unrelated PRs
Status: open
- A1 · PR #646 & #647 · 2026-12-26 · Antigravity
  Change: advance-weave Setup says that when `CI / .NET and repo checks` or `Vulnerability Audit` fails on a non-C# PR, run `dotnet restore csharp/Weave.slnx --locked-mode` first and land a dedicated minimal `<ItemGroup Label="Security fixes for transitive dependencies">` pin PR in `csharp/Directory.Packages.props` before merging blocked PRs; after multi-week idle periods GitHub's `submit-nuget` detector drift can temporarily inflate `Dependency Review` comparison diffs until `main`'s snapshot refreshes. Why: PR #646 (docs-only) failed on 3 transitive `NU1903` advisories (`GHSA-jhxf-6qff-p2jg`, `GHSA-rqwp-67g9-2w53`, `GHSA-r5w3-c3gf-w53h`), and PR #647 temporarily hit 8,532 phantom comparison entries (`Maximum object size exceeded`) against the Dec 6 `main` snapshot until merged to refresh `main` (`b6aa42b1`). Predict: next 3 unrelated PRs are never blocked more than one run by transitive NuGet advisories (check 2027-01-02).
  Observed: 2026-12-26 — PR #640 (`Dependency Review` 12s), PR #649 (`Dependency Review` 9s, `Vulnerability Audit` 1m7s, `submit-nuget` 1m3s), PR #650 (`Dependency Review` 18s, `Vulnerability Audit` 56s, `submit-nuget` 1m9s), PR #651 (`Dependency Review` 20s, `Vulnerability Audit` 53s, `submit-nuget` 1m11s), PR #652 (23/23 green; `main` `submit-nuget` `51898701230` success), PR #653 (26/26 green; `main` `submit-nuget` `51902871357` success), PR #654 (23/23 green; `main` `submit-nuget` `51923206358` success), PR #655 (26/26 green; `submit-nuget` 1m7s), PR #656 (26/26 green; `submit-nuget` 1m7s), PR #657 (23/23 green), PR #658 (26/26 green; `main` `submit-nuget` `52000523414` success), PR #659 (23/23 green), PR #660 (26/26 green; `main` `submit-nuget` `52136612808` success), and PR #661 (23/23 green) all cleared immediately after `#647` refreshed `main`'s snapshot (`b6aa42b1`); continue monitoring until 2027-01-02. Note: on 2026-12-25 push-to-`main` run `51832834754` (`8991212c`), `Weave.Cli.Tests.SiloLauncher{Observation,DiagnosticWrite}FailureTests` failed while passing on PR #650 (`51830458422`, 18m50s), PR #651 (`51888671268`, 13m17s), PR #652 (`51893359923`), PR #653 (`51900127328`, 16m3s), PR #654 (`51907201277`), PR #655 (`51925707364`, 18m14s), PR #656 (`51964102551`, 13m28s), PR #658, PR #659, PR #660, and PR #661 — watch for recurrence before changing maintained `csharp/` code.

