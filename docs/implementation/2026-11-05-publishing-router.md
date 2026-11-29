# Publishing router: one post format, one connect flow, platforms as adapters

## Scope

Weave is a router for posts. It knows no platform. An agent proposes one post in a
single format, the owner approves it, and the router hands it to the adapter of the
credential's provider. Each platform used to bring its own connect RPC, form route,
owner-page form and content format: Postiz, then Bluesky. Now an adapter only declares
three things:

- how an owner connects it;
- what its platform accepts;
- how to send one post.

Validation, the description agents read, media checks, approval, the
at-most-once dispatch record and the connect flow belong to the router (`src/publishing.ts`).

Preserved:

- the Postiz and Bluesky contract revisions, because every plan they accepted still
  parses and dispatches the same way;
- their dispatch steps and outcome rules;
- credential references (`postiz:<id>`, `bluesky:<did>`), sealing and revisions;
- YouTube, whose OAuth redirect and `upload_video` operation stay as they are.

Removed, with no compatibility shim (pre-1.0):

- the `connectPostiz` and `connectBluesky` RPCs;
- `/account/postiz` and `/account/bluesky`;
- the `connect-postiz` and `connect-bluesky` form kinds;
- the `postiz-connected` and `bluesky-connected` results, which become one
  `account-connected`.

## The post format

Every publishing adapter takes `{text, media: [{mediaId, bytes, sha256, alt?}], settings?, publishAt?}`,
Postiz's shape.

An adapter's `rules` declare:

- a text limit in characters or graphemes, with an optional byte limit and an
  optional lower limit when media is attached (a caption);
- the media count, the accepted types each with its largest size, an optional total,
  and an optional alt text limit, refused before approval so that alt text is never
  shortened at dispatch. An adapter whose request carries no alt text sets it to 0
  (X, Telegram, Postiz), so an owner never approves a description that is not sent;
- the scheduling horizon, or none;
- for each account, the settings it requires: fixed values (Postiz's `__type`) and
  required names, plus, for settings whose values the platform documents, the value's
  JSON type and closed list of values.

Where the platform has no use for something, the router refuses it: a `publishAt` for
a platform that posts immediately only, or settings for an adapter that takes none.

Since 2026-11-09 a post outside the format itself is refused at propose with a reason
that names the field, like the platform rules already did: `text must be a string`,
`media must be an array of {mediaId, bytes, sha256, alt?}; use [] for none`,
`settings must be an object`, `publishAt must be a UTC time such as
2026-01-31T09:00:00Z`, and for the file at index *i* `media[i] must be {mediaId, bytes,
sha256, alt?}`, `media[i] must name your uploaded file with its exact mediaId, bytes and
sha256`, `media[i].alt must be a string` or `media[i].alt must be at most 2000
characters`. Content that is not a JSON object keeps the general `must be JSON {text,
media: [{mediaId, bytes, sha256, alt?}], settings?, publishAt?}`, with `; no other keys
are taken` when it carries an extra key. Keys an agent sent are never echoed into a
reason. The accepted format is unchanged, so plans approved before still execute;
`proposeExternalAction_PostOutsideTheFormat_NamesTheField` (Telegram, through the
Worker) covers each reason, and five mutations (alt limit, UTC pattern, file index,
array settings, zero bytes) each fail it. `execute_PlanOutsideThePostFormat_RejectedWithoutSending` pins that execute still answers `plan-unreadable` with no storage read or send for such a plan.

The router derives the description `list_my_credentials` returns from the same rules,
so what agents read and what is enforced cannot drift apart. Since 2026-11-06
(Envoylet request `credential-text-rules`) each listed credential also carries
`textRules: {max, unit, maxWithMedia, maxBytes}` (null for a credential whose content
is not a post, or whose provider is unavailable): the same text limits as data, so an
app can count before proposing without parsing the description. `unit` is
`characters` (UTF-16 code units), `graphemes` or `weighted characters` (X); clients
should treat an unknown unit as no limit. Beside it, `mediaRules: {max, types,
maxTotalBytes, maxAlt}` (Envoylet request `credential-media-rules`) carries the media
limits from the same rules: the file count, each accepted type with its largest file
in bytes, the total-bytes cap or null, and `maxAlt` (0: the platform takes no alt;
null: only the post format's 2000-character limit). It is null exactly when
`textRules` is. The router still decides at proposal. A text-only adapter (Teams)
lists `max: 0` with `types: {}`; since 2026-11-21 OpenAPI `AgentCredential` and the
`list_my_credentials` output schema allow that `0` (they declared a minimum of 1, so a
client validating the listing against them refused any Teams account), and the schema
tests list Slack and Teams beside the other providers.

An adapter's text limit may depend on the account (Envoylet request
`postiz-channel-text-rules`, 2026-11-08): a Postiz channel takes the smaller of
Postiz's 7000 characters and its platform's limit, so text the platform would refuse
after approval is refused at proposal instead. X channels count 280 weighted
characters with the native X adapter's `xLength`; Bluesky 300 graphemes and 3000
bytes; `linkedin` and `linkedin-page` 3000 characters; `instagram` and
`instagram-standalone` 2200 characters. Threads keeps 7000: Meta counts an emoji as
its UTF-8 bytes, which no listed unit expresses, so Weave does not claim a Threads
limit. Limit: X Premium accounts, which X lets post longer text, are held to 280
through Postiz as through the native adapter: Weave does not read an account's
subscription tier. `textRules` and the description are computed per credential from the
same rule. The contract revision stays `postiz-post-v1`, since what is sent is unchanged:
a plan within the new limit dispatches as approved, and a longer plan approved before
the deploy is refused at execute (`plan-unreadable`) with no storage read or call.

Settings values (Envoylet request `postiz-setting-values`, 2026-11-08, first step):
each listed credential carries `settingRules: {<name>: {type, values}}` (null exactly
when `textRules` is; `{}` when no setting is checked beyond presence). `type` is
`string`, `boolean` or `number`; `values` is the closed list, or null when any value of
the type is accepted. A present setting of the wrong JSON type is refused with
"settings.<name> must be a <type>", and one outside the list with "settings.<name>
must be one of ...". The description names the allowed values and shows a boolean
setting as `true | false`. Listed so far, each from docs.postiz.com/public-api/providers/<channel>
and only for settings Postiz requires: X `who_can_reply_post` (`everyone`, `following`,
`mentionedUsers`, `subscribers`, `verified`); Instagram and Instagram Standalone
`post_type` (`post`, `story`); YouTube `title` (any string) and `type` (`public`,
`unlisted`, `private`); TikTok `privacy_level` (`PUBLIC_TO_EVERYONE`,
`MUTUAL_FOLLOW_FRIENDS`, `FOLLOWER_OF_CREATOR`, `SELF_ONLY`), `autoAddMusic` (`yes`, `no`),
`content_posting_method` (`DIRECT_POST`, `UPLOAD`) and the booleans `duet`, `stitch`,
`comment`, `brand_content_toggle` and `brand_organic_toggle`. Other settings (Pinterest
`board`, Reddit `subreddit`, Discord `channel`, and optional ones) are checked for presence
only. A required setting that is null or a string of only whitespace is refused at propose with
"settings.<name> must not be blank" (2026-11-08): Postiz would refuse it after approval. A
typed setting refuses null as the wrong type first; a structured value (an array or object)
is still only checked for presence. Not yet listed although Postiz documents them: X `post_type` (`post`, `article`;
article mode changes the text format and limit), `article_status` and the optional
booleans.
The contract revision stays `postiz-post-v1`: a plan approved before the deploy with a
value outside the list, which Postiz would refuse, is refused at execute
(`plan-unreadable`) before any env read or provider call.

At dispatch the router re-reads the files, and a file gone or changed since approval
sends nothing. The adapter receives the parsed post with each file's stored type.

## Connecting

An adapter's `connector` declares:

- a label and help text;
- its fields (name, label, whether secret, an HTML pattern, a placeholder). Exactly
  one field is the secret to seal.
- `verify`, which asks the platform which accounts the values act as;
- `replaces`: whether one secret covers all of the agent's accounts on that platform.
  This is true for Postiz, whose key lists every channel, so channels it no longer
  lists are revoked.

The owner overview lists the connectors of the adapters this deployment can use. The
authorization server renders one form per connector and agent from those field lists:

- a secret field becomes a password input;
- labels, help and patterns are escaped;
- the form carries a signed `connect-account` token bound to the agent and provider.

`POST /account/connect` needs a sign-in in the last 10 minutes. It passes the typed
values to `connectAccount`, which accepts exactly the adapter's field names with
printable values up to 2048 characters (at most four, in a form of at most 28 KiB). The authorization server never stores, logs or
renders the values.

Each value is trimmed before it is checked, verified with the platform and sealed (2026-11-08): a token pasted with a
space before or after it connects, and only the trimmed value is sent and stored; a value of only spaces is missing.
`connectTelegram_ValuesPastedWithSurroundingSpaces_ConnectsAndSealsTrimmedToken` covers one secret field and
`connectX_KeysPastedWithSurroundingSpaces_SealsAllFourTrimmed` the several fields sealed together as JSON. Mutation
checks, each failing one of them: the values checked untrimmed; the untrimmed values verified; the untrimmed secret
sealed; the untrimmed fields sealed as JSON.

Connecting checks that the human owns the agent and is not frozen twice: before any value reaches the platform, and
again in the transaction that stores the credential, so an owner frozen while the platform verifies the values stores
nothing (2026-11-12). `connectAccount_OwnerFrozenBeforeOrDuringVerify_FrozenAndNothingStored` (Telegram) and
`connectExternalCredential_OwnerFrozenDuringVerify_FrozenAndNothingStored` (YouTube) cover both, each with a positive
control once the owner is unfrozen. Mutation checks, each surviving the 90 earlier tests of the eight connect and adapter test files and failing one of them: the
in-write re-check removed from `connectAccount`; the same re-check removed from `connectExternalCredential`; the
pre-verify check removed from `connectAccount`.

The account name each platform sends back (a Telegram chat title, a Discord webhook
name, a Postiz channel name, a YouTube channel title) is stored as `targetDisplay` only
after `shownName` in `src/external-credentials.ts` passes it through `visibleExcerpt`
with the published 400-unit bound; a name with no visible character left (only
whitespace or default-ignorable characters such as U+200C or a variation selector)
becomes the provider-verified account id (2026-11-07). The owner overview, the approval page, the
credential list and pending actions (joined to the live credential row) read that stored value.

Each listed credential also carries its `revision` (Envoylet request `credential-revision`, 2026-11-14), on
`GET /v1/external-credentials` and `list_my_credentials`: the value a plan proposed now carries as
`credentialRevision`. Every connect, including a reconnect of the same account, writes a fresh random revision, so an
app can compare a waiting plan's `credentialRevision` with the listing and see that the plan can no longer be approved
(the owner's confirm answers `account-changed`, `plan-changed` before 2026-11-15, and the owner pages show such a plan with only Reject) or executed (`credential-changed`). The revision is a random UUID, not a
secret, and the action view already showed it. `listMyCredentials_LiveCredentials_OperationsAndContentFormatPerProvider`
pins the listed value (also for a provider this deployment cannot use),
`createMediaUpload_PutThenPropose_PinsTheUploadedFile` that a proposed plan's `credentialRevision` equals it, and
`connectExternalCredential_Reconnect_NewRevisionInvalidatesEarlierApproval` that the listing follows a reconnect.
Mutation checks: the `revision` member dropped from the listing; `credential_ref` listed in its place (each fails these
tests). `listMyCredentials_EveryProviderShape_MatchesPublishedAgentCredentialSchema` checks every listed item, for each
adapter family and on both routes, against OpenAPI `AgentCredential` (required members, no undocumented member, types,
enums and nested rules); an undocumented member added to the listing fails only this test (mutation check, 2026-11-15).

Adding a platform is now one adapter file plus one entry in `publishingAdapters`.
Neither the authorization server, the owner page nor the RPC surface changes.

## Verification

- mailbox-worker `test/mcp-tool-contract.test.ts`: the `failure` description of `ExternalActionView` in OpenAPI and of
  the three external-action MCP tools names every code `execute` refuses with before dispatch, read from
  `src/external-actions.ts` (`credential-changed`, `credential-unreadable`, `owner-changed`, `owner-frozen`,
  `plan-changed`). `credential-unreadable` was missing from both. Mutations killed: either description without it.
- mailbox-worker `test/publishing.test.ts`:
  - the post shape;
  - Postiz settings and schedule rules, and their description;
  - `postizSettings_RequiredSettingBlankOrNull_RefusedBeforeApproval` (Pinterest, Reddit,
    Discord, YouTube title) and `execute_PostizBlankSettingApprovedBeforeItWasRefused_RejectedWithoutSending`
    (no env read, no provider call). Mutations killed: null not refused, spaces not trimmed,
    the refusal not returned, required names not checked;
  - a test-only adapter is validated, gets the parsed post and stored files, and is
    not called when a file disappeared after approval.
- `textRules` on `GET /v1/external-credentials` and `list_my_credentials`:
  `agent-credentials-media` (Postiz, and null for an unavailable YouTube credential),
  `bluesky` (with its 3000-byte cap), `discord`, `telegram` (1024 with media) and `x`
  (weighted). `mediaRules` in the same tests: Postiz (five types, no total, `maxAlt`
  0), Bluesky (1 MB images), Discord (10 MiB per file and in all, alt 1024),
  Telegram (50 MB total, `maxAlt` 0), X (`maxAlt` 1000, from #372), and null for the unavailable YouTube
  credential. `publishing`
  `altRules_AdaptersThatSendNoAlt_RefuseAltBeforeApproval`: Telegram and Postiz refuse
  alt at propose with "alt is not supported here; omit it" and say so in their
  description (a reported finding: both accepted alt and then sent none). Their
  contract revisions stay `telegram-post-v1` / `postiz-post-v1`: what they send is
  unchanged, so approved plans without alt still dispatch, and a plan with alt
  approved before the deploy is refused at execute (`plan-unreadable`) without a
  provider call (`execute_AltApprovedBeforeAltWasRefused_RejectedWithoutSending`).
  `postizTextRules_ChannelWithAStricterPlatform_RefusedAtProposeAndListed`: each
  Postiz channel type accepts text at its limit, refuses one unit over (X with CJK
  weighting, Bluesky by graphemes and by bytes), and lists and describes the same
  limit; Threads and Mastodon keep 7000.
  `execute_PostizTextApprovedBeforeThePlatformLimit_RejectedWithoutSending`: an X
  channel plan over 280 is refused at execute before any read or send.
  `postizSettingRules_XReplySetting_OnlyDocumentedValuesAccepted`: the five X reply
  values are accepted; other strings (case, blank, padded) and non-strings are refused;
  Pinterest `board` stays presence-only and `constructor/...` lists `{}`.
  `postizSettingRules_InstagramYoutubeTiktok_DocumentedTypesAndValuesChecked`: the
  documented values and JSON types pass; an undocumented value, a string where TikTok
  takes a boolean (`"false"`), `0`, and a non-string title are refused; the listing and
  the `true | false` description match. Mutations killed (step 2): dropping TikTok
  `duet`; adding a value to `privacy_level`; dropping Instagram Standalone; dropping the
  boolean description.
  `execute_PostizSettingApprovedBeforeValuesWereChecked_RejectedWithoutSending`: an
  approved X plan with `who_can_reply_post: "anyone"` is refused before any read or send.
  `agent-credentials-media` lists `settingRules` per credential (TikTok's toggles and lists, X the
  reply list, null for the unavailable YouTube credential) and the description names
  the values. Mutations killed: dropping the type check; dropping the values check.
  Equivalent (survived, harmless): `Object.hasOwn` → `in` on the channel table and on
  the posted settings, since inherited names carry no entries.
- `test/postiz.test.ts` and `test/bluesky.test.ts` run their connect, plan and
  dispatch tests through the router. Bluesky's limits are checked through the router,
  and so is the exact-field rule.
- Bluesky receipts (2026-11-11): a created post counts as completed only when the returned
  URI is `at://<the session DID>/app.bsky.feed.post/<record key>`, where the record key uses
  atproto record-key syntax (`A-Z a-z 0-9 . _ : ~ -`, not `.` or `..`) and the URI is at most 256
  characters. Before, any URI with that prefix was recorded, including an empty key or one with
  a further path, query or fragment. Anything else after a 200 is `unknown` and never sent again.
  Apps such as Envoylet build post links from the receipts of the native adapters, so their shapes
  are a contract: `bluesky` `executeBlueskyPost_Text_PostsOnceAsTheVerifiedAccount` pins the exact
  receipt, `executeBlueskyPost_CreatedUriNotOneRecordKey_UnknownAndNeverResent` the refusals and
  `executeBlueskyPost_CreatedUriWithRecordKeyPunctuation_Completed` the allowed punctuation. X,
  LinkedIn, Telegram and YouTube receipts were already pinned exactly. Mutations, each killed:
  dropping the `.`/`..` lookahead, narrowing it to only `.` or only `..`, dropping the 256 bound,
  widening the pattern to `/ ? #`, or letting it match an empty key.
- Telegram's own confirmation checks (2026-11-12): a Bot API answer that is not one confirmed post is
  `unknown` and never sent again. `executeTelegramPost_AnswerNotOneConfirmedPost_UnknownAndNeverResent`
  covers `ok: true` on a non-200 status, no `message_id`, an answer over 64 KiB and an album confirmed
  for fewer messages than files; `publishTelegramPost_StoredFileMissingOrResized_MediaUnavailableAndNothingSent`
  the adapter's re-check of each stored file's size before anything is sent; and the connect refusals
  now include a non-numeric bot or chat id, with a chat's creator accepted. Eight guard mutations that
  survived before are killed.
- Discord's own confirmation checks (2026-11-13): a webhook answer that is not one message for the
  approved channel is `unknown` and never sent again.
  `executeDiscordPost_AnswerNotOneConfirmedMessage_UnknownAndNeverResent` covers a message body on a
  non-200 status, an id that is not a Discord id (text or a JSON number) and an answer over 64 KiB;
  the refusal loop now covers 401, 403 and 413 as `discord-refused-<status>`;
  `publishDiscordPost_StoredFileMissingOrResized_MediaUnavailableAndNothingPosted` the adapter's re-check
  of each stored file before anything is posted; the connect refusals include a webhook body on a
  non-200 status and a channel id that is not a Discord id; and
  `connectDiscord_LongOrBlankWebhookName_ShownCutOrAsWebhook` the 80-character display cut and the
  `Webhook` fallback. Thirteen guard mutations that survived before are killed. Not pinned: the longer
  upload timeout for posts with files (a timing value; shortening it survives).
- Bluesky's own confirmation checks (2026-11-13), through the adapter with XRPC answers replaced:
  `publishBlueskyPost_AnswerNotOnePostOfThisAccount_UnconfirmedNeverCompleted` covers a post URI on a
  non-2xx status, another account's post, another collection, a URI that is not a string and an answer
  over 64 KiB (each throws, which the router records as `unknown`); 401, 403 and 413 at `createRecord`
  are `bluesky-refused-<status>`; a session body on a refusal status, an empty access token, an invalid
  handle or a DID outside `did:plc`/`did:web` is `credential-refused` with nothing posted; a gone or
  resized stored file is `media-unavailable` before any upload; and an upload answer on a non-2xx status
  or with a blob that is not an object is `media-upload-refused` with nothing posted. Fifteen guard
  mutations that survived before are killed (19 scanned; four were already killed).
- Postiz's own confirmation checks (2026-11-13), through the adapter and the connector with Postiz's
  answers replaced: `publishPostizPost_AnswerNotOneConfirmedPost_UnconfirmedNeverCompleted` covers a
  created post on a server error, two created posts, a post id Postiz would not issue, an answer over
  256 KiB and one that is not UTF-8 (each throws, which the router records as `unknown`), with one
  post as a positive control and every call sent with `redirect: 'manual'`; 400, 401, 403, 422 and 429
  at `/posts` are `postiz-refused-<status>`; an upload on a server error, without a string id or with a
  path outside `https:` is `media-upload-refused` with nothing posted. On connect, a channel listing on
  a server error is refused, a value that is not a Postiz key is never sent, a channel id Postiz would
  not issue and an inherited name such as `toString` are left out, and channel and profile names are
  cut to 120 and 80 characters. Tracking throws on a listing on a server error or with `posts` that
  are not a list, and keeps no release URL outside `https:` or over 2048 characters. Twenty-two guard
  mutations that survived before are killed (28 scanned; four were already killed). One is equivalent
  and stays: the listed post id pattern, since every tracked receipt already holds an id that passed
  it at execute. The request timeout is a timing value and stays unpinned.
- auth-worker portable tests:
  - the generic form reader takes the token and then the fields, and refuses: empty,
    misplaced, duplicate or badly named fields; too many fields; another form's token;
    another human; an expired form;
  - pages are built from real adapter descriptors;
  - a hostile descriptor is escaped.
- workerd tests connect Postiz and Bluesky through `/account/connect` and refuse an
  extra field.
- Platform text that Weave stores (a Postiz `ERROR` message as `publication.error`, a
  test provider's refusal reason after `provider-rejected: `) goes through
  `visibleExcerpt` in `src/visible-text.ts`: invisible and control characters become
  spaces, whitespace collapses, lone surrogates become U+FFFD, and the cut never splits a
  surrogate pair. `postiz` `publication_PlatformErrorCutInsideSurrogatePair_ErrorStaysWellFormed`
  and `external-actions`
  `executeExternalAction_RejectionReasonWithControlsAndSplitPair_StoredVisibleAndWellFormed`
  pin it; dropping the pair check, the invisible-character replacement or the
  well-formed step each fails at least one of them (2026-11-06).
- The shared rule itself (`src/visible-text.ts`, also imported by the auth-worker's consent and
  client-name pages) is pinned directly by `test/visible-text.test.ts`: each hidden class (C0, DEL/C1,
  soft hyphen, Arabic letter mark, zero-width space, LRM/RLM, embeddings and overrides, word joiner,
  isolates, BOM) is replaced and refused inside a name; whitespace-only and default-ignorable-only names
  are refused; Arabic, CJK and the emoji zero-width joiner are kept (positive controls); the excerpt's
  spacing, collapse, trim, U+FFFD, pair-safe cut and trailing trim are each checked. All 25 one-line
  mutants of the module are killed by that file alone (2026-11-13).
- Stored account names: `telegram`
  `connectTelegram_TitleWithControlOrBidiCharacters_StoredDisplayVisibleAndWellFormed`
  `connectTelegram_TitleOnlyInvisibleCharacters_DisplayFallsBackToChatId` and
  `connectTelegram_TitleOnlyDefaultIgnorableCharacters_DisplayFallsBackToChatId`, and
  `external-credentials`
  `connectExternalCredential_YoutubeTitleWithBidiOverride_StoredDisplayVisible`, failed
  before the change (a newline, U+202E and U+200B were stored as sent). Mutations, each
  killed: the fallback removed; the cleaning removed from `connectAccount`; the
  cleaning removed from the YouTube connect; the fallback tested on an empty string
  instead of on a visible character (2026-11-07). Raising the 400-unit bound survives:
  every current adapter cuts its name shorter, so the bound only guards future adapters.
- Connect-input validation (2026-11-13): the two owner connect RPCs refuse a malformed
  form before any platform call. `telegram`
  `connectAccount_MalformedFormShape_NotFoundBeforeAnyPlatformCall` drives `connectAccount`
  with an extra top-level key, a non-integer `authAt`, a non-string `provider`, a missing,
  extra or non-string adapter field, and a field value over 2048 characters or carrying a
  control character: each is `not-found`, the Telegram fake is never called, nothing is
  stored, and the corrected five-key form connects (positive control). `external-credentials`
  `connectExternalCredential_MalformedInput_NotFoundAndNothingExchanged` drives the YouTube
  OAuth-callback RPC with an extra key, an empty / over-2048 / space / control-character
  authorization code, a verifier under 43 or over 128 characters or with a disallowed
  character, a non-`youtube` provider, and a non-URL or non-https redirect: each is
  `not-found` with no Google exchange, and the well-formed callback exchanges and connects.
  Mutations, each killed by these two tests: removing the top-level five-key check, the
  `authAt` safe-integer check, the `provider` string check, the per-field count check, the
  non-string-field check and the printable/2048 `fieldValue` check in `connectAccount`; and
  removing the seven-key check, `codePattern`, `verifierPattern`, the `provider === 'youtube'`
  check, `URL.canParse` and the `https:` check in `connectExternalCredential`'s `validInput`.
  Equivalent, left unpinned: the `humanId`/`agentId` UUID checks (a non-UUID still reads as
  `not-found` through the ownership lookup) and `Array.isArray(fields)` (an array's named
  fields read as `undefined` and fail the non-string-field check).
- Old actions stay readable: no sweep deletes or rewrites an `external_actions` row, and
  Envoylet #95 relies on that (it forgets a remembered plan only on `404`).
  `external-actions` `getExternalAction_OldActionsAfterCronSweeps_StillReadWithTheirOutcome`
  ages a completed, an `unknown`, a failed, a rejected and a pending action by 400 days, runs
  the real cron, and reads each with `GET /v1/external-actions/{id}`: `200`, the same status
  (the pending one `expired`), content, receipt and failure, and nothing sent. Mutations in the
  message sweep, each killed: deleting old terminal actions; clearing old receipts; deleting
  expired pending plans (2026-11-11). Adding any retention for actions must change this test
  and be announced on #365 first.

## Limits

- Settings without listed `settingRules` are checked for presence and fixed values only, and
  a required one also for blankness; the platform still refuses other invalid values at dispatch.
- Account names stored before this change is deployed keep their text until the owner reconnects
  that account; HTML pages escape them either way.
- One secret field per connector. A platform that needs an OAuth redirect (YouTube)
  keeps its own flow.
- A post goes to one credential. Sending the same post to several channels is one
  proposal per channel, each approved on its own.

## Native X adapter (2026-11-06)

### X scope

X is a publishing router adapter (`typescript/mailbox-worker/src/x-provider.ts`,
one entry in `publishingAdapters`). It is shared plan step 4's native X adapter on
[issue #365](https://github.com/KoalaFacts/Weave/issues/365). Posting to X through a Postiz channel still works and
is unchanged.

The owner connects with OAuth 1.0a user context. In the X developer portal they give their own app Read and Write
permission, then paste four values: the app's API key and API key secret, and the access token and access token secret
the portal generates for their own account. Weave registers no X app, keeps no X client secret and runs no OAuth
redirect, so connecting needs no deployment configuration. Posts use the owner's app and its X API access.

Connecting signs `GET https://api.x.com/2/users/me`. It accepts the answer only when it names a numeric user id and a
username, and that id is the one the access token names before its dash. Keys for another account are refused rather
than relabelled. The credential is `x:<user id>`, with that id as its target account, shown as `@username`.

Values that are not shaped like X keys are refused without being sent anywhere. Most passwords fail that shape check;
a long alphanumeric one does not, and X then refuses it.

### X router changes

- **Several secret fields.** The router used to seal exactly one secret field. An adapter may now declare several. One
  secret field is still sealed as its value, so stored Postiz, Bluesky, Telegram and Discord credentials are unchanged.
  Several fields are sealed together as one JSON object of their values by field name. This supersedes the "one
  secret field per connector" limit and the "exactly one field is the secret to seal" rule above. The authorization
  server already rendered each secret field as a password input and passed every field on, so it does not change. Its connect form takes at most 4 fields
  (`maxConnectFields` in `typescript/auth-worker/src/owner-forms.ts`), and X uses all 4.
- **Weighted text.** A text rule may use the unit `weighted characters` with a `weigh` function. The adapter supplies
  the function; the router applies it before approval and names the unit in the description agents read.
- **No alt text.** `maxAlt: 0` refuses any alt text with "alt is not supported here; omit it". The description tells
  agents the platform takes none.

### X post rules

- **Text:** up to 280 weighted characters, counted as X does:
  - text is NFC-normalized first;
  - code points in X's light ranges (U+0000–U+10FF, U+2000–U+200D, U+2010–U+201F and U+2032–U+2037) count 1, and
    others 2;
  - a grapheme shaped like an emoji counts 2. That covers a flag, a keycap on `0`–`9`, `#` or `*`, a tag flag, and up
    to four pictographs joined by ZWJ, each with an optional variation selector and skin tone. Any other grapheme
    counts all of its code points, so joiners, tags or marks piled onto an emoji are counted;
  - a link with `http://` or `https://` and an ASCII domain counts 23 whatever its length. It ends at the first
    character that is not an ASCII URL character, so CJK text after it is counted;
  - a scheme starts a link only after a character that cannot be part of a word: `see:https://x.co` is a link,
    `seehttps://x.co` is counted at its own length;
  - a link whose host is not plain ASCII (`https://例え.jp`) still makes its word count at least 23 per scheme;
  - a bare domain such as `example.com` counts 23 or its own length, whichever is more, because X may or may not link
    it. A word with a non-ASCII letter before `.tld` (`例え.jp`) counts at least 23;
  - leading brackets and quotes, and trailing punctuation, are counted on their own.

  Every shortcut is taken only where X takes it, so the count may exceed X's but should not fall short of it. If it
  ever does, X refuses the post at dispatch with nothing posted. Counting is linear and stops once the text is over
  280, so a megabyte of text is refused in milliseconds.
- **Media:** up to 4 images (JPEG, PNG or WebP), each at most 5,000,000 bytes. GIF and video are not offered: X takes one
  GIF or video per post, never mixed with images, and video needs the chunked upload.
- **Alt text:** not taken. The X API v2 alt text call was not verified when this was written, so the router refuses alt
  text rather than dropping approved text silently.
- **Not taken:** `publishAt`, settings, replies, quotes, polls and threads.

### X dispatch

- Every request is signed with OAuth 1.0a HMAC-SHA1 over the method, the URL and the oauth parameters. JSON and
  multipart bodies are not signed, as OAuth 1.0a specifies.
- Each image is read in full and uploaded with `POST https://api.x.com/2/media/upload`, as multipart `media` with
  `media_category=tweet_image`. Any 2xx with a numeric `data.id` is accepted. Uploading publishes nothing, so a missing
  file, a refused upload, a network failure or an answer without a numeric media id is a refusal with nothing posted
  (`media-unavailable`, `media-upload-refused`).
- Then one `POST https://api.x.com/2/tweets` with `{text?, media?: {media_ids}}`. An empty text is omitted.
- **Outcomes:**
  - 400, 401, 403 and 429 are definite refusals (`x-refused-<status>`). X answers 403 to a duplicate post, for example.
  - Any other status, a network failure, or a reply other than 201 with a numeric post id is unknown and never sent
    again.
  - The receipt is the post id.

### X verification

`typescript/mailbox-worker/test/x.test.ts` runs against an X API fake. The fake checks every OAuth 1.0a signature with
its own HMAC-SHA1 and RFC 3986 encoding, sorts by name and then value, and answers 401 to an unsigned or wrongly
signed request. It covers:

- connecting stores the user and seals all four values, none of them in clear, and the owner overview offers four
  secret fields;
- connecting refuses, without sending anything, a value that is not an X key and an access token without its user;
- connecting refuses a missing field, a wrong signature, an answer without a user, another user than the token names,
  and a server error;
- the weighting:
  - CJK, emoji sequences, a variation selector, a skin tone, a flag, keycaps and a tag flag;
  - marks and joiners piled onto an emoji, too many pictographs in one sequence, and a keycap mark on a letter;
  - a long link, a link followed by CJK, a link inside CJK text, CJK brackets, a scheme after punctuation, a scheme
    joined to a word, a scheme without a domain, and links to international hosts;
  - a bare domain, an international domain and a number;
  - NFC and punctuation;
  - counting a megabyte of five adversarial shapes takes under a second each;
- the post rules: 280, CJK at 141, a link that tips the count over, 5 images, alt text, `publishAt`, settings and an
  empty post;
- text is signed and posted once;
- images are uploaded as the exact stored bytes, then attached by media id;
- a refused upload, a server error, an answer without a media id, a network failure and a second image refused after
  the first was uploaded each fail with no post created;
- 400, 401, 403 and 429 fail. 500, 503, a 201 without a post id, a 200 and a lost connection are unknown. None of them
  is sent again.

Mutation checks: each of these breaks a test:

- dropping the check that the token's user is the one X names;
- dropping `maxAlt: 0`;
- signing without the access token secret;
- treating 5xx as a refusal;
- posting after a refused upload;
- counting plain characters instead of weighted ones;
- counting links at their own length;
- not counting an international domain as a link;
- not counting at least 23 for a link to an international host;
- starting a link at a scheme joined to a word;
- treating any grapheme with a pictograph as one emoji, or allowing longer ZWJ sequences;
- dropping the early stop past 280;
- dropping flags from the emoji check;
- accepting any 2xx as confirmation;
- sealing only the first secret field.

A second check that the sealed token's user matches the credential before dispatch survived mutation, because the
vault already binds the secret to its credential row. It was removed rather than kept untested.

X's own confirmation checks (2026-11-13, #437), through the adapter and the connector with X's answers replaced:
`publishXPost_AnswerNotAConfirmedPost_UnconfirmedNeverCompleted` covers a 201 whose post id is not numeric or comes in
an answer over 64 KiB (each throws, which the router records as `unknown`), with a numeric id on 201 as a positive
control and every call sent with `redirect: 'manual'`; a stored secret that is unreadable, or whose API key or access
token secret is not one, is `credential-refused` with nothing sent; an upload answered with a media id on a refusal
status, a media id that is not numeric, or one over 64 KiB is `media-upload-refused` with nothing posted; a gone or
resized stored file is `media-unavailable` before any upload. On connect, a user on a refusal status, in an answer over
64 KiB, that is not UTF-8, with a username X would not issue, or with a 20-digit id (even when the token names it) is
refused, and an API key that is not one is never sent. Twelve guard mutations that survived before are killed (18
scanned; three were already killed). Three are equivalent and stay: trimming the stored keys (the router trims every
field before storing it), and refusing a JSON answer that is not an object or a `data` that is an array (neither
carries the `id` read).

A local gate passes. No request is made to the real X API: tests use the fake, and no post is created.

### X limits

- The X API endpoints and shapes come from X's v2 documentation, read on 2026-11-06, and are tested against a fake. No
  live X post has been made. Demo acceptance needs an owner with an X developer app.
- X's pricing and rate limits apply to the owner's app. A 429 is a refusal, and the owner approves again later. A 402
  (no API credit) is treated as unknown, because X's documentation read here does not say that nothing was posted.
- X Premium accounts can post more than 280 characters. This adapter refuses those posts before approval.
- The tests call `connectAccount` directly. No workerd test connects X through the authorization server's
  `/account/connect` form.
- The sealed secret's unreadable-JSON path (`credential-refused`) is not tested. The vault binds the secret to its row,
  so it is not reachable without a corrupted row.
- No alt text, GIF, video, scheduling, replies, quotes, polls or threads.
- Revoking the app's tokens in X makes the next post a definite refusal (401). The credential stays listed until it is
  revoked in Weave.
- OAuth 2.0 user tokens are not supported. They expire within hours and need a Weave-registered X app and a stored
  refresh token, which rotates on use.

### X alt text (2026-11-06, sub-step 2/2)

This supersedes the "No alt text" router change, the "Alt text: not taken" post rule and the alt text item in the X
limits above.

- **Rule:** each image may carry alt text of at most 1000 characters (`maxAlt: 1000`, the `maxLength` of X's
  `POST /2/media/metadata`, read on 2026-11-06). Longer alt text is refused before approval with "alt must be at most
  1000 characters here". The router measures UTF-16 code units, which are never fewer than the code points a JSON
  Schema `maxLength` counts. This rests on the published schema; X's own counting of alt text is not live-verified.
- **Dispatch:** after an image with alt text is uploaded, one signed `POST https://api.x.com/2/media/metadata` sends
  `{id, metadata: {alt_text: {text}}}` with the approved text unchanged. Only a 200 whose `data.id` is that media id
  counts as set. Any other answer or a network failure is a refusal, `media-alt-refused`, with nothing posted, because
  no post exists until `POST /2/tweets`. A post is never sent without the alt text the owner approved. Images without
  alt text, or with an empty alt text (which describes nothing), make no metadata call.
- **Verification** (`test/x.test.ts`):
  - `executeXPost_ImagesWithAlt_AltSetOnTheUploadedMediaBeforePosting` checks a 1000-character alt text with leading
    spaces and a newline. It is sent exactly, signed, on the right media id, only for the image that has it, and before
    the post.
  - `executeXPost_AltRefusedOrUnanswered_FailedWithNothingPosted` covers a 400, a 503, another media id, a 202 and a
    network failure.
  - `executeXPost_SecondImageAltRefused_FailedWithNothingPosted`: the first image's alt text is set, the second is
    refused, and nothing is posted.
  - `executeXPost_EmptyAlt_NoMetadataCall`: an empty alt text makes no metadata call (it failed before the fix, which
    sent `""`).
  - `xRules_Limits_TextImagesAltNoSchedule` refuses 1001 characters, and agents are no longer told X takes no alt.
  - Before the change, the new tests failed because alt was refused at proposal (`400`).
- **Mutation checks** (each fails a test): any id accepted as confirmation; a metadata failure ignored; no metadata
  call; any 2xx accepted; the limit raised to the router's 2000; the text trimmed before sending.
- **Limit:** the fake follows X's documented shape. No live X call has been made. X documents only a generic error
  response for this call (read on 2026-11-06), so every non-200 answer is treated as a refusal.

## Native LinkedIn adapter (2026-11-06)

### LinkedIn scope

LinkedIn is a publishing router adapter (`typescript/mailbox-worker/src/linkedin-provider.ts`, one entry in
`publishingAdapters`). It is shared plan step 4's native LinkedIn adapter on
[issue #365](https://github.com/KoalaFacts/Weave/issues/365). It posts on the owner's own member feed; company pages
are not offered.

The owner creates their own app in the LinkedIn developer portal with the "Sign In with LinkedIn using OpenID Connect"
and "Share on LinkedIn" products, generates a member access token with the `openid`, `profile` and `w_member_social`
scopes, and pastes it. It is the one secret field and is sealed as its value. Weave registers no LinkedIn app, keeps
no client secret and runs no OAuth redirect, so connecting needs no deployment configuration. A value not shaped like
a token is refused without being sent anywhere.

Connecting calls `GET https://api.linkedin.com/v2/userinfo` and accepts only an answer whose `sub` is a plain member
id. The credential is `linkedin:<sub>`, its target account `urn:li:person:<sub>`, shown by the member's name.

For every adapter, `connectAccount` refuses an account whose id would make a credential reference outside the published
`credentialRef` shape (1 to 64 of letters, digits, `.`, `_`, `:` or `-`): the owner gets `provider-refused` with
nothing stored, instead of the store's length check failing the write as `unavailable` (2026-11-17). For LinkedIn that
bounds `sub` at 55 characters; `connectLinkedIn_MemberAnswerNotConfirmed_RefusedWithoutStoring` pins 56 refused and 55
stored as `linkedin:<sub>`, and removing the check makes the 56-character case `unavailable`.

### LinkedIn post rules

- **Text:** up to 3000 characters as sent. LinkedIn reads commentary as its "little text" format, where
  `| { } @ [ ] ( ) < > # \ * _ ~` are markup. Every one of them is escaped with a backslash, so approved text appears
  exactly as written and never turns into a mention or hashtag the owner did not see; each therefore counts 2
  (unit `weighted characters`). The 3000 limit is not stated on the Posts API page; if LinkedIn counts differently it
  refuses the post (422) with nothing posted.
- **Media:** up to 9 images (JPEG, PNG or GIF), each at most 8,000,000 bytes. Files are read into memory one at a time.
  Alt text is taken; the post format's own limit (2000) is below LinkedIn's 4086. An empty alt text is not sent.
- **Not taken:** `publishAt`, settings, visibility other than public, documents, video and polls.

### LinkedIn dispatch

- Every call to `api.linkedin.com/rest/` names `LinkedIn-Version: 202610` (`linkedinVersion`) and
  `X-Restli-Protocol-Version: 2.0.0`, with the member token as a Bearer token.
- Each image: `POST /rest/images?action=initializeUpload` with the member as owner, then a `PUT` of the exact stored
  bytes to the returned `uploadUrl` with the token, expecting 200 or 201. The token is sent only to an `https://`
  address on `linkedin.com` or one of its subdomains, on the default port; any other upload address, an answer that
  is not an `urn:li:image:` id, or a refused upload is `media-upload-refused` with nothing posted. Image status is not
  polled: LinkedIn does not let a `w_member_social` token read `GET /rest/images`, so an image still processing makes
  LinkedIn refuse the post, which is a rejection.
- Then one `POST /rest/posts` with the member as author, `visibility: PUBLIC`, main-feed distribution and
  `lifecycleState: PUBLISHED`; one image as `content.media`, two or more as `content.multiImage`.
- **Outcomes:** 400, 401, 403, 422 (including a duplicate post), 426 (a sunset API version) and 429 are definite refusals
  (`linkedin-refused-<status>`). Anything else, a network failure, or a 201 whose `x-restli-id` is not an
  `urn:li:share:` or `urn:li:ugcPost:` id is unknown and never sent again. The receipt is that id.

### LinkedIn verification

`typescript/mailbox-worker/test/linkedin.test.ts` (19 tests) runs against a LinkedIn fake that answers 401 without the
member's Bearer token and 426 without the version headers. It covers connecting and sealing, refused and malformed
tokens with nothing stored or sent, escaping and counting, the post rules, a text post sent once, images uploaded
byte-for-byte and attached with alt text, one image as `media`, every upload failure with nothing posted and the token
never sent off LinkedIn's HTTPS hosts (redirects and dropped connections included), and each post outcome, including a
redirect and a dropped connection after the post call, which stay unknown and are not sent again. Mutation checks, each failing at least one test: no
escaping; plain length instead of the weighted count; accepting any upload host; accepting plain HTTP; not refusing
422 or 426; sending empty alt text; dropping the version header; accepting any `x-restli-id`; accepting any image id; always
using `multiImage`.

Long tokens (2026-11-08): `connectLinkedIn_TokenUpToLinkedInsPlannedLength_StoredWhole` seals 1000- and
2000-character tokens whole and refuses 2001 (LinkedIn's pattern) and 2049 (the router) with nothing sent;
`readConnectForm_LongValues_UpTo2048CharactersEachAccepted` (auth-worker) takes four 2048-character values even when
every character is percent-encoded and refuses 2049; the workerd test
`connectLinkedIn_ThousandCharacterToken_PassesBothWorkersAndIsStoredSealed` posts a 1000-character token through the
owner's form and stores the credential sealed. Mutation checks, each failing one of them: the router back at 512 or
unbounded; LinkedIn's pattern back at 500 or unbounded; the form field limit back at 512 or unchecked; the connect
form read with the 4096-byte cap of the other owner forms.

LinkedIn's own confirmation checks (2026-11-13, #433), through the adapter with LinkedIn's answers replaced:
`publishLinkedInPost_AnswerNotAConfirmedPost_UnconfirmedNeverCompleted` covers a post id on 200 or on a server error
(each throws, which the router records as `unknown`), with a `ugcPost` id on 201 as a positive control; a stored secret
that is not a token is `credential-refused` with nothing sent; an upload initialisation on a non-200 status, over
64 KiB, or with an address on another port or carrying credentials is `media-upload-refused` with nothing uploaded,
and the bare `linkedin.com` host is accepted; an upload answered 200 is accepted; a gone or resized stored file is
`media-unavailable` before any upload. On connect, a value under 20 characters is never sent, a member on a refusal
status or an answer over 64 KiB is `provider-refused`, and a name over 100 characters is cut and a blank one shown as
`LinkedIn member`. Fourteen guard mutations that survived before are killed (20 scanned; four were already killed).
Two are equivalent and stay: trimming the stored token (the router trims every field before storing it) and refusing
a JSON answer that is not an object (no other shape carries the fields read).

### LinkedIn limits

- Checked against LinkedIn's Posts, Images, MultiImage and little-text pages on 2026-11-06; not run against LinkedIn.
- LinkedIn sunsets each API version about a year after release, so `linkedinVersion` must be moved forward before
  then; once sunset, LinkedIn answers 426 and every post is refused with nothing posted.
- Member tokens expire after about 60 days and are not refreshed; a refused post is the sign to connect again.
- Tokens of up to 2000 characters are taken (2026-11-08): LinkedIn's authorization-code page says tokens are about
  500 characters and asks apps to plan for at least 1000. The router and the owner's connect form take field values
  of up to 2048 printable ASCII characters; a longer token is refused at connect with nothing sent to LinkedIn.
- Needs an owner deploy (no schema change) once merged.

## Slack channel posts

The Slack adapter ports the standalone text and single-image send from [Hermes Agent's Slack adapter](https://github.com/NousResearch/hermes-agent/blob/4ae451d4126327c871fd084e60c045dec0c85911/plugins/platforms/slack/adapter.py#L6733) to the Mailbox Worker.
In the owner account page, use **Connect Slack** with a bot token and channel ID. Install the bot with `chat:write`, `files:write` and the channel read scope (`channels:read` or `groups:read`), and add it to the channel. Weave verifies the bot and channel membership, seals the token and binds approval to the verified workspace and channel.

The adapter sends up to 4,000 characters and one image up to 10 MiB. Text sent with an image becomes its caption in Slack's file-completion call. Slack message timestamps and shared file IDs are recorded as receipts. A failed upload before sharing leaves the channel untouched. An unconfirmed channel send or image share is recorded as `unknown` and cannot be dispatched again. The [Worker regression tests](../../typescript/mailbox-worker/test/slack.test.ts) use a local Slack substitute.

## Teams conversation text

The Teams adapter ports the Bot Framework token exchange and message activity from the [pinned Hermes standalone sender](https://github.com/NousResearch/hermes-agent/blob/4ae451d4126327c871fd084e60c045dec0c85911/plugins/platforms/teams/adapter.py#L191) to the TypeScript Mailbox Worker.

Use **Connect Microsoft Teams** in the owner account page. An existing single-tenant bot must be installed in the commercial Teams chat or team. Enter the Entra tenant ID, bot application ID and client secret, plus the service URL and conversation ID from the bot's activity for the intended conversation. Weave verifies access with a read-only request for the first member page, discards member data, and seals the client secret. The request uses the Teams minimum page size of 50. Approval binds the tenant, bot, service URL and conversation. [Microsoft Teams proactive messaging](https://learn.microsoft.com/en-us/microsoftteams/platform/bots/how-to/conversations/send-proactive-messages) · [Microsoft Teams conversation member API](https://learn.microsoft.com/en-us/javascript/api/teams-sdk-typescript/@microsoft/teams.api/conversationmemberclient?view=msteams-sdk-ts-latest)

The adapter takes one Markdown text post of up to 4,000 characters. It exchanges the client secret for a short-lived Bot Connector bearer token, then submits one activity to the approved conversation and records the returned activity ID. A clearly refused message is recorded as failed. A lost or ambiguous activity response stays unknown without redispatch. The [Mailbox Worker tests](../../typescript/mailbox-worker/test/teams.test.ts) and [signed owner page test](../../typescript/auth-worker/test/workerd-owner-page.test.ts) use a Teams REST substitute. Live acceptance requires a dedicated Teams bot and conversation. This adapter supports text posts in existing commercial conversations. Its listed `content` description (since 2026-11-22) says `"media": []` and "Text is required." instead of offering "up to 0" files, and a proposal refuses blank text with `text is required` and any media with `media is not supported here; send text only`; `test/publishing.test.ts` pins this for every adapter whose media `max` is 0.

## Resend inbox replies (2026-11-29, roadmap #586 R2)

Email becomes a governed action, starting with the one outward email Envoylet sends: a reply to an inbound email. The
shape was agreed with Envoylet on #365 (`email-reply-shape`, 2026-11-28/29). It is not a publishing adapter (the
content is not a post), so `src/resend-provider.ts` is its own `ExternalProvider` with a connect form; the owner page
and `connectAccount` now take any form-connected provider (`connectables` in `src/external-providers.ts`), publishing
adapters first.

- **Connect:** provider `resend`, an API key (sealed, never returned) and the inbox ID it may reply from. Weave checks
  both with `GET /inboxes/{id}`; the credential is `resend:<inboxId>`, shown as the inbox address.
- **Propose:** `operation: "reply_email"`, `content` = JSON `{text, email: {threadId, emailId, to}}`: text at most 16,000
  characters, not blank, no NUL; Resend thread and email IDs; `to` exactly one address (lower-cased). No other keys, so
  no CC, BCC or attachments. Content limits are now per provider: `reply_email` takes up to 98,000 characters of
  content (every character of the text as a six-character `\uXXXX` escape plus the email it answers), every other
  operation still 8,000 (`maxContent` on `ExternalProvider`; OpenAPI and the MCP schema publish 98,000 as the
  ceiling, and content over it is refused with `must be at most 8000 characters (98000 for reply_email)`).
- **Execute:** after `dispatching` is committed, Weave re-reads the original email; unless it is inbound with exactly one
  reply-to address (or, with none listed, its sender) equal to `to`, the action fails with nothing sent (an address is
  bare, `Name <address>` with no `,;@:"` in the name, or `"quoted name" <address>` with any characters quoted, e.g.
  `"Doe, John" <john@example.com>`; Envoylet request `reply-display-name-comma`)
  (`resend-reply-not-supported`, `resend-recipient-mismatch`, `resend-email-not-found`, `resend-email-unreadable`,
  `resend-refused-<status>`, `resend-unavailable`). Then one `POST …/reply` with `{text, cc: [], bcc: []}` and the action
  ID as `Idempotency-Key` (hex-encoded if it ever falls outside Resend's `[A-Za-z0-9_-]{1,256}`). A 2xx with an email ID
  completes (receipt = that ID); other 4xx except 408 and 409 fail; 408, 409 (the same key still executing at Resend),
  5xx, a timeout, a network error or an unreadable 2xx leave the action `unknown`, never sent again.
- **Verification:** `test/resend-provider.test.ts` (12 unit tests against a fake Resend) and `test/resend.test.ts` (5
  workerd tests: connect seals the key and lists `reply_email`; per-operation limits; approve → execute re-reads, then
  replies once with the action key; a changed original fails with nothing sent; refusals fail and uncertain answers stay
  `unknown`, never re-sent). Mutation checks are listed on the PR.
- **Limits:** replies only (no new outbound email), one recipient, plain text. Envoylet's own checks before proposing
  (a verified managed domain, the draft the owner sees) stay in Envoylet. Unverified against the live service: that
  Resend's `/reply` sends to the original's single reply-to address (or its sender when none is listed), which is
  what the execute-time check compares with the approved `to`; only fakes exercised it.

## Governed actions over A2A (2026-11-29, roadmap #586 R4)

<<<<<<< HEAD
R4-1: `POST /a2a/actions` (`src/a2a-actions.ts`) lets an A2A client propose an external action or read one of its own with a JSON-RPC `SendMessage` whose Message declares the extension `#governed-actions` ([protocol](../../protocol/weave-mailbox/v1/README.md#governed-actions)). It calls `proposeExternalAction` and `getExternalAction` with the HTTP API's `keyCaller`, so validation, the owner and credential checks, limits and errors are those of `/v1/external-actions`; the Message `messageId` is the proposal's idempotency key. The JSON-RPC envelope checks are shared with the inbound endpoint (`readSendMessage`, `rpcFailure` in `src/a2a-endpoint.ts`). Nothing is dispatched by R4-1.

R4-2: `{weave: {type: "external-action.execute", actionId}}` calls `executeExternalAction`, exactly `POST /v1/external-actions/{id}/execute`: the same claim re-checks the approved plan, its expiry and the credential, commits `dispatching` before the provider call, and returns the recorded outcome on a repeat; `unknown` is never sent again. The answer's text part names each status. Approval is unchanged: only the owner on Weave's page.

Decision: one Weave-hosted endpoint, not a per-address one, because the agent acts for itself, not as a recipient; an explicit extension and a typed data part rather than free text, so no wording in a Message is ever read as a request, and approval stays on Weave's page.

Verification: `test/a2a-actions.test.ts` (built Worker, real D1): a proposal is pending, sends nothing to the provider, and equals the HTTP view of the same action; `external-action.get` reads it; a retry of the same Message returns the same action and a changed one with the same `messageId` is a conflict; another agent's action is unavailable; an unauthenticated call is 401; an unowned agent is refused `unowned-agent`; a missing or empty extension, `ROLE_AGENT`, `taskId`, a text part, two parts, an unknown type such as `external-action.approve`, an `execute` with an extra field, a bad action ID, an extra field, a missing `messageId`, a bad `contextId`, non-empty `metadata`, another `mediaType` and an extra `get` field are invalid params and propose nothing. Mutations caught: the extension check removed, the idempotency key dropped, and (review) the messageId, contextId, metadata and get-field checks each removed. R4-2 (`test/a2a-actions.test.ts`): executing a pending plan sends nothing; after the owner approves on the owner page, execute sends exactly once and a repeat over A2A or HTTP sends nothing and returns `completed`, the same view as HTTP; another agent's execute is 404 and sends nothing; an `unknown` action is never sent again. Mutation caught: execute routed to `getExternalAction`.
=======
R4-1: `POST /a2a/actions` (`src/a2a-actions.ts`) lets an A2A client propose an external action or read one of its own with a JSON-RPC `SendMessage` whose Message declares the extension `#governed-actions` ([protocol](../../protocol/weave-mailbox/v1/README.md#governed-actions)). It calls `proposeExternalAction` and `getExternalAction` with the HTTP API's `keyCaller`, so validation, the owner and credential checks, limits and errors are those of `/v1/external-actions`; the Message `messageId` is the proposal's idempotency key. The JSON-RPC envelope checks are shared with the inbound endpoint (`readSendMessage`, `rpcFailure` in `src/a2a-endpoint.ts`). Nothing is dispatched; execute stays on `/v1` and MCP (R4-2 next).

Decision: one Weave-hosted endpoint, not a per-address one, because the agent acts for itself, not as a recipient; an explicit extension and a typed data part rather than free text, so no wording in a Message is ever read as a request, and approval stays on Weave's page.

Verification: `test/a2a-actions.test.ts` (built Worker, real D1): a proposal is pending, sends nothing to the provider, and equals the HTTP view of the same action; `external-action.get` reads it; a retry of the same Message returns the same action and a changed one with the same `messageId` is a conflict; another agent's action is unavailable; an unauthenticated call is 401; an unowned agent is refused `unowned-agent`; a missing or empty extension, `ROLE_AGENT`, `taskId`, a text part, two parts, an unknown type such as `external-action.execute`, a bad action ID, an extra field, a missing `messageId`, a bad `contextId`, non-empty `metadata`, another `mediaType` and an extra `get` field are invalid params and propose nothing. Mutations caught: the extension check removed, the idempotency key dropped, and (review) the messageId, contextId, metadata and get-field checks each removed.
>>>>>>> origin/main

## Reusing Hermes messaging adapters

Use the [existing `PublishingAdapter` contract](../../typescript/mailbox-worker/src/publishing.ts) for each outgoing channel. Its connector verifies the signed-in owner's credential and a stable target. Its rules describe the payload that can be approved, and its publish function returns a confirmed receipt or a definite refusal. An uncertain outcome is recorded by Weave and never replayed. Preserve each imported module's revision, source path and license alongside the port.

Use the upstream platform adapter as the source for the Weave provider. For example, [`slack-provider.ts`](../../typescript/mailbox-worker/src/slack-provider.ts) carries the Hermes text and single-image send logic inside the TypeScript Mailbox Worker. Adapt platform I/O and response handling to the Worker and bind them to Weave's approved credential and destination. Review upstream defaults, retries and fallbacks against that binding before bringing over more platform behavior.

The [pinned Hermes source](https://github.com/NousResearch/hermes-agent/tree/4ae451d4126327c871fd084e60c045dec0c85911/plugins/platforms) contains 26 bundled platform manifests. The following source inventory records where a standalone sender is declared. Running a sender still requires its actual platform dependencies and credentials.

| Hermes source surface | Platform directories |
|---|---|
| Declares a standalone sender | `bluebubbles`, `buzz`, `dingtalk`, `discord`, `email`, `feishu`, `google_chat`, `irc`, `line`, `matrix`, `mattermost`, `ntfy`, `photon`, `qqbot`, `signal`, `simplex`, `slack`, `sms`, `teams`, `telegram`, `wecom`, `weixin`, `whatsapp` |
| Sender entry point requires separate inspection | `a2a`, `raft`, `whatsapp_cloud` |

Keep channel-specific contracts in their adapters. A standalone entry point can still depend on another service, such as [Signal's daemon](https://hermes-agent.nousresearch.com/docs/user-guide/messaging/signal/) or the [WhatsApp bridge](https://hermes-agent.nousresearch.com/docs/user-guide/messaging/whatsapp). Verify that a reused sender preserves the approved workspace, channel and thread, including when the platform refuses the target. Run the [registered connector form test](../../typescript/auth-worker/test/owner-forms.test.ts) and exercise each adapted provider through the Workers with a substituted platform before real-account acceptance. Record outbound, attachments, thread replies and inbound capabilities against the actual cases exercised.
