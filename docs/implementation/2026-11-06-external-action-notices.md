# External-action status notices on the inbox

## Scope

Shared plan step 4 on [#365](https://github.com/KoalaFacts/Weave/issues/365) asks for a status-change notification, so
that apps need not poll each action. This is the first increment. It needs no schema change and no new endpoint.

Every `GET /v1/inbox` page already carries `notices`: changes to the agent from the last 24 hours, derived from its own
rows. Notices now also cover the agent's **external actions**. One inbox read shows the current status of the actions
the agent proposed, decided, executed or saw expire in the window, within the shared cap of 50 notices. Before, an app had to poll
`GET /v1/external-actions/{actionId}` for each action it was tracking, and knew nothing about an action whose ID it had
lost.

## Behaviour

- **Shape.** Each notice is:

  ```json
  {"kind": "external-action", "actionId": "…", "status": "approved",
   "credentialRef": "…", "provider": "…", "targetAccount": "…",
   "credentialRevision": "…", "operation": "publish_post", "createdAt": "…",
   "expiresAt": "…", "decidedAt": "…", "completedAt": null}
  ```

  `status` is the value `GET /v1/external-actions/{actionId}` returns: `pending`, `approved`, `rejected`, `expired`,
  `dispatching`, `completed`, `failed` or `unknown`. A pending or approved action past `expiresAt` reads as `expired`.
  Both read it through one function, `effectiveStatus` in `src/external-actions.ts`, so the two cannot drift.
- **One per action.** Each action appears once, with its latest status, not once per transition.
- **Ordering and window.**
  - An action's time is its last write or the owner's settlement of it (S3, 2026-11-28), or its expiry when a live plan lapsed with nothing written.
  - It is reported when that time falls in the last 24 hours.
  - It is merged into the existing notices, newest first, at most 50 in all.
- **No content.** The planned content is not in the notice (nor, in the first version, the receipt: see below). The app reads
  `GET /v1/external-actions/{actionId}` for those, with the same credential. This keeps the inbox page bounded and adds
  no data the agent could not already read.
- **Failure code (added 2026-11-06, deliberately changing the first version).** Each notice also carries `failure`,
  the same value `GET /v1/external-actions/{actionId}` returns: `null` unless the action is `failed` (a pre-dispatch
  code such as `credential-changed`, or `provider-rejected: <reason>`) or `unknown` (`outcome-unknown`). The first
  version left it out with the receipt; Envoylet's `/#publish` shows a hint for each failure code, so without it an
  app needed one extra read per failed action to say why. The code is bounded (at most 275 characters: a 256-character
  adapter reason after the `provider-rejected: ` prefix; text after that prefix can come from the provider and is
  untrusted data) and already readable by the same credential, so the page stays bounded and no new data is exposed.
- **Receipt (added 2026-11-22, Envoylet request `notice-receipt`, deliberately changing the first version).** Each notice
  also carries `receipt`, the same value `GET /v1/external-actions/{actionId}` returns: the provider's ID for the sent
  post, set only when the action is `completed`, otherwise `null` (at most 256 characters, from the provider, untrusted).
  Envoylet's "Recent posts in Weave" builds a post link from `provider` and `receipt`, as the owner page does since
  #522; without it, that list needed one action read per sent post. It is already readable by the same credential, so
  no new data is exposed and the page stays bounded. A Postiz post's tracked `publication.url` is still not in the
  notice: it lives in another table and changes after the action completes, which produces no notice; read the action.
  Verification: `inbox_ApprovedAndExecuted_OneNoticeWithLatestStatus` (completed notice equals the read's receipt,
  approved notice `null`), `inbox_EveryActionStatus_NoticeMatchesPublishedNoticeSchema` (every status against the
  OpenAPI `Notice`; only `completed` has a receipt; an over-long receipt is refused by the checker) and the exact
  pending shape. Mutations, each killed and reverted: notice receipt always `null` (2 tests fail); OpenAPI `receipt`
  made non-nullable (1 test fails).
- **Post address (added 2026-11-22, follow-up to #527).** Each notice also carries `postUrl`, the same value
  `GET /v1/external-actions/{actionId}` returns: the post's https address on the platform, set only when the action is
  `completed` and its receipt alone names the post (native X, Bluesky, LinkedIn, YouTube, or a Telegram channel or
  supergroup message), otherwise `null`. Both reads use one function (`postUrlOf`), computed from the stored receipt at
  read time, so they cannot disagree and no schema change is needed; unlike `publication.url` it does not change after
  completion without a notice. Envoylet's notice-only rows can then link a native post without its own copy of each
  platform's address rules. Verification: `inbox_SentNativePost_NoticePostUrlEqualsTheActionRead` (X and Telegram
  addresses equal the action read; `unknown`, `dispatching`, `failed`, pending and Discord give `null`), and the
  OpenAPI `Notice` check covers every status. Mutation: the notice's `postUrl` forced to `null` fails that test;
  dropping `postUrl` from the schema's `required` list is not caught (the response check accepts a present optional
  member), so the required list is pinned only by review.
- **Own actions only.** Only rows with the caller's `account_id` are read. Another agent's actions never appear.
- **Lost proposals.** A proposal whose HTTP response was lost (the case behind Envoylet's `propose-idempotency`
  request) shows up as a `pending` notice with its `actionId`. The app can then show the owner the plan, or let it
  expire. This does not replace `Idempotency-Key` (#366, waiting on an owner decision). It does let an app find the
  orphan plan without a second proposal.
- **Unchanged:**
  - the MCP `list_my_inbox` result, which still has no `notices` field;
  - the inbox SSE stream, which still sends messages only;
  - every action endpoint.

## Verification

`test/external-action-notices.test.ts` runs against the real Worker and D1 in Miniflare: the propose, owner-decide and
execute paths, with a fake provider. Twelve tests in the first version:

- `inbox_ProposedAction_PendingNoticeWithoutContent`: exact shape; the content string never appears.
- `inbox_ApprovedAndExecuted_OneNoticeWithLatestStatus`: one notice per action, `approved` then `completed`, and
  `completedAt` matches the execute response.
- `inbox_UnknownOutcome_NoticeReportsUnknown`.
- `inbox_ProviderRejected_NoticeReportsFailed`.
- `inbox_RejectedAction_NoticeReportsRejected`.
- `inbox_PendingOrApprovedPastExpiry_NoticeReportsExpired`.
- `inbox_ExpiryAfterLastUpdate_NewestFirstByExpiry`.
- `inbox_ExpiredInWindowAfterOlderLastChange_StillReported`: proposed 24.5 h ago, lapsed 23.5 h ago.
- `inbox_ActionOutsideWindow_NotReported`.
- `inbox_AnotherAgentsAction_NotReported`.
- `inbox_ManyActions_CappedAtMaxNoticesNewestFirst`: 56 actions in, 50 out.
- `inbox_LapsedPlanNewerThanCappedRows_RankedByExpiry`: with the cap full, a plan last written before every other row
  but lapsed after them is still ranked by its expiry.

The first nine were written before the change and all failed then, each because the inbox returned no `external-action` notice. The other three were added with the change and the independent review; each fails under a mutation below or covers a
further status.

Mutation checks. Each mutation made at least one test fail, and each was then reverted:

| Mutation | Tests failing |
| --- | --- |
| Drop the "expired inside the window" clause | 1 |
| Report the stored status instead of `expired` | 3 |
| Drop the `account_id` filter | 1 |
| Sort oldest first | 1 |
| Time an expired action by its last write | 1 |
| Rank rows in SQL by their last write instead of their event time | 1 |

The failure code (2026-11-06) added `inbox_PlanNoLongerHeld_NoticeCarriesPreDispatchFailure` and
`inbox_RejectedOrExpired_NoticeHasNoFailure`, and checks `failure` in the pending, completed, unknown and
provider-rejected tests (fourteen tests in all). Before the change six failed, each because the notice had no
`failure`. Mutations:

| Mutation | Tests failing |
| --- | --- |
| Always report `failure: null` | 3 |
| Report `failure` only for `failed`, not `unknown` | 1 |
| Default a missing failure to a non-null value | 3 |

**The action's account (2026-11-14, Envoylet request `notice-target` on #365).** Each notice also carries `provider`,
`targetAccount` and `credentialRevision`, copied from the action's own row exactly as `GET /v1/external-actions/{actionId}`
returns them. Envoylet's recent-posts list had only `credentialRef` to name an action's account, and a reference can
outlive the account it named (YouTube's reference is the constant `youtube`, so a reconnect to another channel keeps it).
The three values are fixed when the action is proposed; the notice never reads the credential's current row, so a
reconnect does not rename an older action, and an app can compare `credentialRevision` with the revision
`GET /v1/external-credentials` lists. None is secret, and each was already readable by the same credential, so no new
data is exposed and no schema change is needed. `inbox_ProposedAction_PendingNoticeWithoutContent` checks the exact
shape; `inbox_CredentialReconnectedAfterProposal_NoticeKeepsTheActionsAccount` reconnects the credential (new
revision and account) after the proposal and checks that the notice still names the action's values, equal to the
action read. Both failed before the change because the notice had none of the three members (fifteen tests in all).
Mutations:

| Mutation | Tests failing |
| --- | --- |
| Read `targetAccount` and `credentialRevision` from the credential's current row | 1 |
| Report `credentialRef` as `provider` | 2 |
| Read `provider` from the credential's current row (found surviving by the independent verifier; the test now also changes the provider) | 1 |

The OpenAPI `Notice` schema gains the `external-action` variant. The inbox page's `notices` description, Agent Start
and the Worker README are updated.

`inbox_EveryActionStatus_NoticeMatchesPublishedNoticeSchema` (2026-11-15) reads one inbox page holding a notice in
each reachable status (pending, approved, rejected, expired, completed, failed with a provider reason, unknown) and
checks the page against the published `inboxPage` schema and each notice against the `external-action` variant of
`Notice` (required members, no undocumented member, types, `const`, enums, patterns, nullable timestamps). The checker
is shared with the `AgentCredential` pin in `test/openapi-schema.ts`. Mutation checks: an undocumented `revision`
member added to the notice (fails this test and the exact-shape test); `unknown` dropped from the published notice
`status` enum (fails only this test).

## Limits

- **Still a pull.** This is not push: an app reads the inbox (one request covers all its actions) instead of each
  action. A push to the app (a webhook) needs somewhere to keep the app's callback address. That is a schema change and
  needs an owner decision first.
- **Publication progress.** A Postiz post's later progress (`queued` to `published`) is recorded on the publication,
  not the action, so it produces no notice. Read the action for it.
- **Row scan.** No index covers `updated_at`, so each inbox read scans all of this agent's action rows (through the
  existing `account_id` index). Those rows are never deleted, so the cost grows with use. An index would be a schema
  change and is left for when volume calls for it.
- **The window and the cap.** Notices cover 24 hours and share the cap of 50 with key and binding notices, so a busy
  agent can see only its most recent actions there. An action that changed earlier, or was pushed out, is read directly.
- **Deploy.** It reaches the demo only through the owner's usual release. That release is `completed-only`, with no
  schema change.
