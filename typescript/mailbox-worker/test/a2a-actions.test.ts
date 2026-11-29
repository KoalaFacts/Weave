import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { start, type AgentCredential } from './harness.ts';
import { ownerAction, ownerOverview, type OwnerAction } from '../src/owner-actions.ts';
import type { Env } from '../src/database.ts';
const GOVERNED_ACTIONS_EXTENSION = 'https://github.com/KoalaFacts/Weave/blob/main/protocol/weave-mailbox/v1/README.md#governed-actions';

type Harness = Awaited<ReturnType<typeof start>>;
const endpoint = 'https://provider.test/post';

/** A Worker whose only provider is the recorded test endpoint; `calls` counts every dispatch. */
async function scenario(run: (h: Harness, calls: unknown[]) => Promise<void>) {
    const calls: unknown[] = [];
    const h = await start({bindings: {EXTERNAL_ACTION_TEST_ENDPOINT: endpoint}, outboundService: async (request: Request) => {
        calls.push(await request.text());
        return Response.json({externalId: 'post-1'});
    }});
    try { await run(h, calls); } finally { await h.close(); }
}
const ticks = () => (BigInt(Date.now()) * 10000n).toString();
async function ownedAgent(h: Harness) {
    const agent = await h.register();
    const humanId = await h.claim(agent);
    await h.db.prepare(`INSERT INTO external_credentials(account_id,credential_ref,provider,revision,target_account,target_display,created_at,updated_at)
        VALUES(?,'linkedin-main','test-http','rev-1','urn:li:person:alpha','Desk Alpha',CAST(? AS INTEGER),CAST(? AS INTEGER))`)
        .bind(agent.accountId, ticks(), ticks()).run();
    return {agent, humanId};
}
const message = (weave: Record<string, unknown>, more: Record<string, unknown> = {}) =>
    ({messageId: randomUUID(), role: 'ROLE_USER', extensions: [GOVERNED_ACTIONS_EXTENSION], parts: [{data: {weave}}], ...more});
const proposal = {type: 'external-action.propose', credentialRef: 'linkedin-main', operation: 'publish_text', content: 'Episode 12 is live.'};
async function rpc(h: Harness, as: AgentCredential | null, msg: unknown) {
    const response = await h.fetchAs(as, 'http://localhost/a2a/actions', {method: 'POST', headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({jsonrpc: '2.0', id: 3, method: 'SendMessage', params: {message: msg}})});
    return {status: response.status, body: await response.json() as any};
}

test('a2aGovernedAction_Propose_PendingActionWithApprovalUrlNothingSent_GetReadsIt_RetryReturnsSameAction', async () => {
    await scenario(async (h, calls) => {
        const {agent} = await ownedAgent(h);
        const msg = message(proposal, {contextId: 'ctx-7'});
        const first = await rpc(h, agent, msg);
        assert.equal(first.status, 200); assert.equal(first.body.error, undefined, JSON.stringify(first.body));
        const reply = first.body.result.message;
        assert.equal(reply.role, 'ROLE_AGENT'); assert.equal(reply.contextId, 'ctx-7');
        assert.deepEqual(reply.extensions, [GOVERNED_ACTIONS_EXTENSION]);
        assert.match(reply.parts[0].text, /Waiting for the owner to approve this exact plan/);
        const action = reply.parts[1].data.weave.action;
        assert.equal(action.status, 'pending');
        assert.equal(action.approvalUrl, null, 'the harness has no first-party authorization server, as in the HTTP tests');
        assert.equal(first.body.result.task, undefined, 'Weave keeps no task');
        assert.equal(calls.length, 0, 'proposing sends nothing to the provider');
        // The same as HTTP: the agent reads the very action it proposed over A2A.
        const http = await h.ok('/v1/external-actions/' + action.actionId, agent);
        assert.deepEqual(http, action, 'the A2A answer is the same action view as HTTP');
        const read = await rpc(h, agent, message({type: 'external-action.get', actionId: action.actionId}));
        assert.equal(read.body.result.message.parts[1].data.weave.action.actionId, action.actionId);
        // The messageId is the idempotency key: a retry of the same Message returns the same action and creates none.
        const retry = await rpc(h, agent, msg);
        assert.equal(retry.body.result.message.parts[1].data.weave.action.actionId, action.actionId);
        const waiting = await h.ok('/v1/external-actions?waiting=true', agent);
        assert.equal(waiting.actions.length, 1);
        const changed = await rpc(h, agent, {...msg, parts: [{data: {weave: {...proposal, content: 'Different text.'}}}]});
        assert.equal(changed.body.error.code, -32000); assert.equal(changed.body.error.data.code, 'conflict');
    });
});

test('a2aGovernedAction_OtherAgentsAction_UnavailableAndUnauthenticatedRefused', async () => {
    await scenario(async h => {
        const {agent} = await ownedAgent(h);
        const action = (await rpc(h, agent, message(proposal))).body.result.message.parts[1].data.weave.action;
        const other = await h.register();
        const read = await rpc(h, other, message({type: 'external-action.get', actionId: action.actionId}));
        assert.equal(read.body.error.code, -32000); assert.equal(read.body.error.data.status, 404);
        assert.equal((await rpc(h, null, message(proposal))).status, 401);
    });
});

test('a2aGovernedAction_UnownedAgent_RefusedLikeHttp', async () => {
    await scenario(async h => {
        const agent = await h.register();
        const answer = await rpc(h, agent, message(proposal));
        assert.equal(answer.body.error.code, -32000); assert.equal(answer.body.error.data.reason, 'unowned-agent');
    });
});

test('a2aGovernedAction_MalformedMessages_InvalidParamsAndNothingProposed', async () => {
    await scenario(async h => {
        const {agent} = await ownedAgent(h);
        const cases: [unknown, string][] = [
            [message(proposal, {extensions: []}), 'params.message.extensions'],
            [message(proposal, {extensions: undefined}), 'params.message.extensions'],
            [message(proposal, {role: 'ROLE_AGENT'}), 'params.message.role'],
            [message(proposal, {taskId: 't'}), 'params.message.taskId'],
            [message(proposal, {parts: [{text: 'approve this'}]}), 'params.message.parts'],
            [message(proposal, {parts: [{data: {weave: proposal}}, {data: {weave: proposal}}]}), 'params.message.parts'],
            [message({type: 'external-action.approve', actionId: randomUUID()}), 'params.message.parts[0].data.weave.type'],
            [message({type: 'external-action.execute', actionId: randomUUID(), planDigest: 'x'}), 'params.message.parts[0].data.weave'],
            [message({type: 'external-action.get', actionId: 'nope'}), 'params.message.parts[0].data.weave.actionId'],
            [message(proposal, {messageId: undefined}), 'params.message.messageId'],
            [message(proposal, {contextId: 'not a context'}), 'params.message.contextId'],
            [message(proposal, {metadata: {approve: true}}), 'params.message.metadata'],
            [message(proposal, {parts: [{data: {weave: proposal}, mediaType: 'text/plain'}]}), 'params.message.parts'],
            [message({type: 'external-action.get', actionId: randomUUID(), approve: true}), 'params.message.parts[0].data.weave'],
            [message({...proposal, approved: true}), ''],
        ];
        for (const [msg, field] of cases) {
            const answer = await rpc(h, agent, msg);
            assert.equal(answer.body.error?.code, -32602, field + ' ' + JSON.stringify(answer.body));
            // An unknown proposal field is the HTTP API's bare 400 invalid, which names no field.
            if (field === '') assert.deepEqual(answer.body.error.data, {status: 400, code: 'invalid'});
            else assert.equal(answer.body.error.data.field, field);
        }
        assert.equal((await h.ok('/v1/external-actions?waiting=true', agent)).actions.length, 0);
    });
});

test('a2aGovernedAction_SameKeyAsHttpIdempotencyKey_SameActionOrConflict', async () => {
    await scenario(async h => {
        const {agent} = await ownedAgent(h);
        const key = 'shared-key-1';
        const {type: _, ...input} = proposal;
        const response = await h.fetchAs(agent, 'http://localhost/v1/external-actions', {method: 'POST',
            headers: {'Content-Type': 'application/json', 'Idempotency-Key': key}, body: JSON.stringify(input)});
        assert.equal(response.status, 200);
        const http = await response.json() as {actionId: string};
        const same = await rpc(h, agent, message(proposal, {messageId: key}));
        assert.equal(same.body.result.message.parts[1].data.weave.action.actionId, http.actionId, 'one key space with the HTTP API');
        const other = await rpc(h, agent, message({...proposal, content: 'Another post.'}, {messageId: key}));
        assert.equal(other.body.error.data.code, 'conflict');
        assert.equal((await h.ok('/v1/external-actions?waiting=true', agent)).actions.length, 1);
    });
});

const environment = (h: Harness) => ({db: h.db, EXTERNAL_ACTION_TEST_ENDPOINT: endpoint}) as unknown as Env;
/** The owner approves on Weave's own page over the exact plan digest, as in the HTTP tests. */
async function approveAsOwner(h: Harness, humanId: string, actionId: string) {
    const overview = await ownerOverview(environment(h), humanId);
    const shown = (overview as Extract<typeof overview, {frozen: false}>).externalActions.find(pending => pending.actionId === actionId)!;
    assert.deepEqual(await ownerAction(environment(h), {humanId, authAt: Date.now(), kind: 'confirm-action', requestId: actionId,
        planDigest: shown.planDigest} as OwnerAction), {ok: true});
}
const actionOf = (answer: {body: any}) => answer.body.result.message.parts[1].data.weave.action;
const execute = (actionId: string) => message({type: 'external-action.execute', actionId});

test('a2aGovernedAction_Execute_PendingSendsNothing_ApprovedSendsExactlyOnce_RetryReturnsOutcome', async () => {
    await scenario(async (h, calls) => {
        const {agent, humanId} = await ownedAgent(h);
        const action = actionOf(await rpc(h, agent, message(proposal)));
        // Executing before the owner approves sends nothing and leaves the plan pending, exactly like HTTP execute.
        const early = await rpc(h, agent, execute(action.actionId));
        assert.equal(actionOf(early).status, 'pending'); assert.equal(calls.length, 0);
        await approveAsOwner(h, humanId, action.actionId);
        const done = await rpc(h, agent, execute(action.actionId));
        assert.equal(done.body.error, undefined, JSON.stringify(done.body));
        assert.equal(actionOf(done).status, 'completed');
        assert.match(done.body.result.message.parts[0].text, /sent once/);
        assert.equal(calls.length, 1, 'an approved plan is sent exactly once');
        // A retry (over A2A or HTTP) returns the recorded outcome and sends nothing again.
        assert.equal(actionOf(await rpc(h, agent, execute(action.actionId))).status, 'completed');
        assert.equal(((await h.ok(`/v1/external-actions/${action.actionId}/execute`, agent, 'POST')) as {status: string}).status, 'completed');
        assert.equal(calls.length, 1);
        assert.deepEqual(actionOf(await rpc(h, agent, execute(action.actionId))), await h.ok('/v1/external-actions/' + action.actionId, agent),
            'the A2A answer is the same action view as HTTP');
    });
});

test('a2aGovernedAction_Execute_UnknownOutcomeNeverSentAgain_OtherAgentRefused', async () => {
    await scenario(async (h, calls) => {
        const {agent, humanId} = await ownedAgent(h);
        const action = actionOf(await rpc(h, agent, message(proposal)));
        await approveAsOwner(h, humanId, action.actionId);
        // Another agent can neither execute nor learn of this action.
        const other = await h.register();
        const refused = await rpc(h, other, execute(action.actionId));
        assert.equal(refused.body.error.code, -32000); assert.equal(refused.body.error.data.status, 404);
        assert.equal(calls.length, 0);
        // A plan claimed for dispatch whose outcome was never recorded is past recall: executing again sends nothing.
        await h.db.prepare("UPDATE external_actions SET status='unknown',failure='outcome-unknown',dispatched_at=updated_at,completed_at=updated_at WHERE action_id=?").bind(action.actionId).run();
        const again = await rpc(h, agent, execute(action.actionId));
        assert.equal(actionOf(again).status, 'unknown'); assert.match(again.body.result.message.parts[0].text, /never sent again/);
        assert.equal(calls.length, 0);
    });
});

test('a2aGovernedAction_SendStreamingMessage_MethodNotFoundAndNothingProposed', async () => {
    await scenario(async (h, calls) => {
        const {agent} = await ownedAgent(h);
        const response = await h.fetchAs(agent, 'http://localhost/a2a/actions', {method: 'POST', headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({jsonrpc: '2.0', id: 3, method: 'SendStreamingMessage', params: {message: message(proposal)}})});
        const body = await response.json() as any;
        assert.equal(body.error.code, -32601); assert.equal(body.error.data.reason, 'only SendMessage is supported');
        const listed = await h.ok('/v1/external-actions?waiting=true', agent);
        assert.equal(listed.actions.length, 0); assert.equal(calls.length, 0);
    });
});
