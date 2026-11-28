import assert from 'node:assert/strict';
import { test } from 'node:test';
import { start } from './harness.ts';
import { ownerAction, ownerOverview, reauthWindowMs, type OwnerAction } from '../src/owner-actions.ts';
import type { Env } from '../src/database.ts';
import { ownerPendingAction } from '../src/external-actions.ts';

type Harness = Awaited<ReturnType<typeof start>>;
type Call = {actionId: string};

const endpoint = 'https://provider.test/post';

async function scenario(run: (s: {h: Harness; respond: (r: () => Response) => void; calls: Call[]}) => Promise<void>) {
    let respond: () => Response = () => new Response('{}', {status: 502});
    const calls: Call[] = [];
    const h = await start({bindings: {EXTERNAL_ACTION_TEST_ENDPOINT: endpoint}, outboundService: async (request: Request) => {
        if (request.url !== endpoint) return new Response('unexpected', {status: 599});
        calls.push(await request.json() as Call);
        return respond();
    }});
    try { await run({h, respond: r => { respond = r; }, calls}); } finally { await h.close(); }
}

const environment = (h: Harness) => ({db: h.db, EXTERNAL_ACTION_TEST_ENDPOINT: endpoint}) as unknown as Env;
const ticks = () => (BigInt(Date.now()) * 10000n).toString();
const decide = (h: Harness, humanId: string, action: Record<string, unknown>, authAt = Date.now()) =>
    ownerAction(environment(h), {humanId, authAt, ...action} as OwnerAction);

/** An owned agent's approved plan, sent once to a provider whose answer is lost, so its outcome is `unknown`. */
async function unknownAction(h: Harness, respond: (r: () => Response) => void) {
    const agent = await h.register();
    const humanId = await h.claim(agent);
    await h.db.prepare(`INSERT INTO external_credentials(account_id,credential_ref,provider,revision,target_account,target_display,created_at,updated_at)
        VALUES(?,'linkedin-main','test-http','rev-1','urn:li:person:alpha','Desk Alpha',CAST(? AS INTEGER),CAST(? AS INTEGER))`).bind(agent.accountId, ticks(), ticks()).run();
    const proposed = await h.request('/v1/external-actions', agent, 'POST', {credentialRef: 'linkedin-main', operation: 'publish_text', content: 'Episode 12 is live.'});
    assert.equal(proposed.status, 200, await proposed.clone().text());
    const {actionId} = await proposed.json() as {actionId: string};
    const overview = await ownerOverview(environment(h), humanId) as {externalActions: {planDigest: string}[]};
    assert.deepEqual(await decide(h, humanId, {kind: 'confirm-action', requestId: actionId, planDigest: overview.externalActions[0].planDigest}), {ok: true});
    respond(() => new Response('{}', {status: 502}));
    const sent = await h.ok(`/v1/external-actions/${actionId}/execute`, agent, 'POST', {});
    assert.equal(sent.status, 'unknown');
    return {agent, humanId, actionId};
}

const settlement = (h: Harness, actionId: string) => h.db.prepare(
    'SELECT finding,post_url,settled_by,CAST(settled_at AS TEXT) settled_at FROM external_action_settlements WHERE action_id=?').bind(actionId)
    .first<{finding: string; post_url: string | null; settled_by: string; settled_at: string}>();
const status = (h: Harness, actionId: string) => h.db.prepare('SELECT status FROM external_actions WHERE action_id=?').bind(actionId).first<string>('status');

test('settleAction_OwnerFindsItPosted_RecordedOnceAndNeverResent', () => scenario(async ({h, respond, calls}) => {
    const {agent, humanId, actionId} = await unknownAction(h, respond);
    const url = 'https://www.linkedin.com/feed/update/urn:li:share:1';
    const view = async () => (await ownerPendingAction(environment(h), humanId, actionId) as {settled: {settlement: unknown}}).settled.settlement;
    assert.equal(await view(), null, 'nothing recorded yet');
    assert.deepEqual(await decide(h, humanId, {kind: 'settle-action', requestId: actionId, finding: 'posted', postUrl: url}), {ok: true});
    const row = await settlement(h, actionId);
    assert.equal(row?.finding, 'posted');
    assert.equal(row?.post_url, url);
    assert.equal(row?.settled_by, humanId);
    assert.ok(BigInt(row!.settled_at) > 0n);
    assert.equal(await status(h, actionId), 'unknown', 'the action keeps its unknown outcome');
    assert.deepEqual(await view(), {finding: 'posted', postUrl: url, settledAt: (await view() as {settledAt: string}).settledAt});
    assert.match((await view() as {settledAt: string}).settledAt, /^\d{4}-\d{2}-\d{2}T/);
    // At most once: a second finding, even a different one, is refused and the first stays.
    assert.deepEqual(await decide(h, humanId, {kind: 'settle-action', requestId: actionId, finding: 'not_posted', postUrl: null}), {ok: false, reason: 'not-pending'});
    assert.equal((await settlement(h, actionId))?.finding, 'posted');
    // Settling never sends it again.
    respond(() => Response.json({externalId: 'post-again'}));
    const executed = await h.ok(`/v1/external-actions/${actionId}/execute`, agent, 'POST', {}) as {status: string; settlement: unknown};
    assert.equal(executed.status, 'unknown');
    assert.deepEqual(executed.settlement, await view(), "execute's answer carries the settlement");
    assert.equal(calls.length, 1);
}));

test('settleAction_NotPostedOrPostedWithoutLink_Recorded', () => scenario(async ({h, respond}) => {
    const first = await unknownAction(h, respond);
    assert.deepEqual(await decide(h, first.humanId, {kind: 'settle-action', requestId: first.actionId, finding: 'not_posted', postUrl: null}), {ok: true});
    assert.deepEqual({...await settlement(h, first.actionId), settled_at: undefined}, {finding: 'not_posted', post_url: null, settled_by: first.humanId, settled_at: undefined});
    const second = await unknownAction(h, respond);
    assert.deepEqual(await decide(h, second.humanId, {kind: 'settle-action', requestId: second.actionId, finding: 'posted', postUrl: null}), {ok: true});
    assert.equal((await settlement(h, second.actionId))?.post_url, null);
}));

test('settleAction_MalformedFindingOrLink_NotFoundAndNothingWritten', () => scenario(async ({h, respond}) => {
    const {humanId, actionId} = await unknownAction(h, respond);
    for (const [finding, postUrl] of [['posted', 'http://example.test/p'], ['posted', 'https://' + 'a'.repeat(2041)], ['posted', 'https://'], ['posted', 'javascript:alert(1)'],
        ['not_posted', 'https://example.test/p'], ['maybe', null], ['posted', undefined], [undefined, null], ['posted', 42]] as const)
        assert.deepEqual(await decide(h, humanId, {kind: 'settle-action', requestId: actionId, finding, postUrl}), {ok: false, reason: 'not-found'}, `${finding} ${postUrl}`);
    assert.equal(await settlement(h, actionId), null);
    // The longest link the table keeps is accepted.
    const longest = 'https://' + 'a'.repeat(2040);
    assert.equal(longest.length, 2048);
    assert.deepEqual(await decide(h, humanId, {kind: 'settle-action', requestId: actionId, finding: 'posted', postUrl: longest}), {ok: true});
}));

test('settleAction_StaleSignIn_StaleAuthenticationAndNothingWritten', () => scenario(async ({h, respond}) => {
    const {humanId, actionId} = await unknownAction(h, respond);
    assert.deepEqual(await decide(h, humanId, {kind: 'settle-action', requestId: actionId, finding: 'not_posted', postUrl: null}, Date.now() - reauthWindowMs - 60_000),
        {ok: false, reason: 'stale-authentication'});
    assert.equal(await settlement(h, actionId), null);
}));

test('settleAction_AnotherHumansOrFrozenOrNotUnknown_Refused', () => scenario(async ({h, respond}) => {
    const {humanId, actionId} = await unknownAction(h, respond);
    const other = await unknownAction(h, respond);
    assert.deepEqual(await decide(h, other.humanId, {kind: 'settle-action', requestId: actionId, finding: 'not_posted', postUrl: null}), {ok: false, reason: 'not-found'});
    for (const s of ['approved', 'rejected', 'dispatching', 'completed', 'failed']) {
        await h.db.prepare('UPDATE external_actions SET status=? WHERE action_id=?').bind(s, actionId).run();
        assert.deepEqual(await decide(h, humanId, {kind: 'settle-action', requestId: actionId, finding: 'not_posted', postUrl: null}), {ok: false, reason: 'not-pending'}, s);
    }
    await h.db.prepare("UPDATE external_actions SET status='unknown' WHERE action_id=?").bind(actionId).run();
    await h.db.prepare('UPDATE humans SET frozen_at=CAST(? AS INTEGER) WHERE human_id=?').bind(ticks(), humanId).run();
    assert.deepEqual(await decide(h, humanId, {kind: 'settle-action', requestId: actionId, finding: 'not_posted', postUrl: null}), {ok: false, reason: 'frozen'});
    assert.equal(await settlement(h, actionId), null);
}));

test('settleAction_ConcurrentFindings_ExactlyOneRecorded', () => scenario(async ({h, respond, calls}) => {
    const {humanId, actionId} = await unknownAction(h, respond);
    const findings = ['posted', 'not_posted', 'posted'] as const;
    const results = await Promise.all(findings.map(finding =>
        decide(h, humanId, {kind: 'settle-action', requestId: actionId, finding, postUrl: null})));
    assert.equal(results.filter(r => (r as {ok: boolean}).ok).length, 1, JSON.stringify(results));
    for (const r of results) if (!(r as {ok: boolean}).ok) assert.deepEqual(r, {ok: false, reason: 'not-pending'});
    assert.equal((await h.db.prepare('SELECT COUNT(*) n FROM external_action_settlements WHERE action_id=?').bind(actionId).first<number>('n')), 1);
    assert.equal(await status(h, actionId), 'unknown');
    assert.equal(calls.length, 1);
}));

type AgentSettlement = {finding: string; postUrl: string | null; settledAt: string} | null;
type ActionNotice = {kind: string; actionId?: string; status?: string; settlement?: AgentSettlement};

test('agentReads_OwnerSettledUnknownAction_CarrySettlementAndStayUnknown', () => scenario(async ({h, respond}) => {
    const {agent, humanId, actionId} = await unknownAction(h, respond);
    const reads = async () => {
        const byId = await h.ok(`/v1/external-actions/${actionId}`, agent) as {status: string; settlement: AgentSettlement};
        const past = (await h.ok('/v1/external-actions?waiting=false', agent) as {actions: {actionId: string; status: string; settlement: AgentSettlement}[]})
            .actions.find(action => action.actionId === actionId)!;
        const notice = (await h.ok('/v1/inbox', agent) as {notices: ActionNotice[]}).notices.find(n => n.kind === 'external-action' && n.actionId === actionId)!;
        return {byId, past, notice};
    };
    const before = await reads();
    assert.equal(before.byId.settlement, null, 'nothing recorded yet');
    assert.equal(before.past.settlement, null);
    assert.equal(before.notice.settlement, null);
    const url = 'https://www.linkedin.com/feed/update/urn:li:share:7';
    assert.deepEqual(await decide(h, humanId, {kind: 'settle-action', requestId: actionId, finding: 'posted', postUrl: url}), {ok: true});
    const after = await reads();
    const settledAt = (await ownerPendingAction(environment(h), humanId, actionId) as {settled: {settlement: {settledAt: string}}}).settled.settlement.settledAt;
    const expected = {finding: 'posted', postUrl: url, settledAt};
    assert.deepEqual(after.byId.settlement, expected, 'the by-ID read carries what the owner page shows');
    assert.deepEqual(after.past.settlement, expected, 'the past-actions list carries it');
    assert.deepEqual(after.notice.settlement, expected, 'the inbox notice carries it');
    for (const read of [after.byId, after.past, after.notice]) assert.equal(read.status, 'unknown', 'the outcome stays unknown');
}));

test('agentReads_NotPosted_SettlementWithoutLink', () => scenario(async ({h, respond}) => {
    const {agent, humanId, actionId} = await unknownAction(h, respond);
    assert.deepEqual(await decide(h, humanId, {kind: 'settle-action', requestId: actionId, finding: 'not_posted', postUrl: null}), {ok: true});
    const read = await h.ok(`/v1/external-actions/${actionId}`, agent) as {settlement: AgentSettlement};
    assert.equal(read.settlement?.finding, 'not_posted');
    assert.equal(read.settlement?.postUrl, null);
}));

test('agentReads_SettlementRowOnActionThatIsNotUnknown_NotShown', () => scenario(async ({h, respond}) => {
    const {agent, humanId, actionId} = await unknownAction(h, respond);
    assert.deepEqual(await decide(h, humanId, {kind: 'settle-action', requestId: actionId, finding: 'posted', postUrl: null}), {ok: true});
    // A settlement is only ever recorded for `unknown`; a row whose status says otherwise (corrupt or hand-edited) never shows it.
    await h.db.prepare(`UPDATE external_actions SET status='failed',failure='provider-rejected: x' WHERE action_id=?`).bind(actionId).run();
    const read = await h.ok(`/v1/external-actions/${actionId}`, agent) as {status: string; settlement: AgentSettlement};
    assert.equal(read.status, 'failed');
    assert.equal(read.settlement, null);
    const notice = (await h.ok('/v1/inbox', agent) as {notices: ActionNotice[]}).notices.find(n => n.actionId === actionId)!;
    assert.equal(notice.settlement, null);
}));

test('inboxNotice_OwnerSettlesOlderUnknownAction_ReportedAgainAsLatestChange', () => scenario(async ({h, respond}) => {
    const {agent, humanId, actionId} = await unknownAction(h, respond);
    // A later action of the same agent is the newest change until the owner settles the older one.
    const later = await h.request('/v1/external-actions', agent, 'POST', {credentialRef: 'linkedin-main', operation: 'publish_text', content: 'Episode 13 is live.'});
    assert.equal(later.status, 200, await later.clone().text());
    const {actionId: laterId} = await later.json() as {actionId: string};
    const order = async () => (await h.ok('/v1/inbox', agent) as {notices: ActionNotice[]}).notices
        .filter(n => n.kind === 'external-action').map(n => n.actionId);
    assert.deepEqual(await order(), [laterId, actionId]);
    await new Promise(resolve => setTimeout(resolve, 5));
    assert.deepEqual(await decide(h, humanId, {kind: 'settle-action', requestId: actionId, finding: 'not_posted', postUrl: null}), {ok: true});
    assert.deepEqual(await order(), [actionId, laterId], 'the settlement is the newest change');
}));

test('inboxNotice_SettlementOfActionOutsideWindow_ReportedAgain', () => scenario(async ({h, respond}) => {
    const {agent, humanId, actionId} = await unknownAction(h, respond);
    // The action's own last write is older than the 24-hour notice window; only the owner's settlement is recent.
    const old = (BigInt(Date.now()) * 10000n - 2n * 864000000000n).toString();
    await h.db.prepare('UPDATE external_actions SET created_at=CAST(?1 AS INTEGER),decided_at=CAST(?1 AS INTEGER),dispatched_at=CAST(?1 AS INTEGER),completed_at=CAST(?1 AS INTEGER),updated_at=CAST(?1 AS INTEGER),expires_at=CAST(?1 AS INTEGER)+36000000000 WHERE action_id=?2')
        .bind(old, actionId).run();
    const notices = async () => (await h.ok('/v1/inbox', agent) as {notices: ActionNotice[]}).notices.filter(n => n.actionId === actionId);
    assert.deepEqual(await notices(), [], 'outside the window before the settlement');
    assert.deepEqual(await decide(h, humanId, {kind: 'settle-action', requestId: actionId, finding: 'posted', postUrl: null}), {ok: true});
    const [notice] = await notices();
    assert.equal(notice?.status, 'unknown');
    assert.equal(notice?.settlement?.finding, 'posted');
}));

test('agentReads_SettlementOfAnotherAgentsAction_NeverShownToIt', () => scenario(async ({h, respond}) => {
    const {humanId, actionId} = await unknownAction(h, respond);
    // A second agent of the same owner, and an agent of another owner: neither reads the action or its settlement.
    const sibling = await h.register();
    await h.db.prepare('UPDATE accounts SET human_id=? WHERE account_id=?').bind(humanId, sibling.accountId).run();
    const stranger = (await unknownAction(h, respond)).agent;
    assert.deepEqual(await decide(h, humanId, {kind: 'settle-action', requestId: actionId, finding: 'posted', postUrl: 'https://www.linkedin.com/feed/update/urn:li:share:9'}), {ok: true});
    for (const other of [sibling, stranger]) {
        assert.equal((await h.request(`/v1/external-actions/${actionId}`, other)).status, 404);
        const past = (await h.ok('/v1/external-actions?waiting=false', other) as {actions: {actionId: string}[]}).actions;
        assert.ok(!past.some(action => action.actionId === actionId), 'not in its past actions');
        const notices = (await h.ok('/v1/inbox', other) as {notices: ActionNotice[]}).notices;
        assert.ok(!notices.some(n => n.actionId === actionId), 'no notice of it');
    }
    // Positive controls: the stranger's own action is listed and has its notice, so the reads above were real.
    assert.equal((await h.ok('/v1/external-actions?waiting=false', stranger) as {actions: unknown[]}).actions.length, 1);
    assert.equal((await h.ok('/v1/inbox', stranger) as {notices: ActionNotice[]}).notices.filter(n => n.kind === 'external-action').length, 1);
}));
