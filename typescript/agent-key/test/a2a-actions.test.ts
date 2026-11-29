import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { A2aRpcError, createKey, executeA2aAction, getA2aAction, GOVERNED_ACTIONS_EXTENSION, loadKey, proposeA2aAction, WeaveHttpError,
    type AgentKey, type HelperOptions } from '../src/index.ts';

const origin = 'https://relay.example';
const accountId = '0f8fad5b-d9cb-469f-a165-70867728950e';
const actionId = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
const token = {token: 'T'.repeat(43), expiresAt: '2026-11-01T00:15:00.000Z', accountId};
const secret = 'xyzSECRETbodytext';
const proposal = {credentialRef: 'linkedin-main', operation: 'publish_text', content: 'Episode 12 is live.'};
const pending = {actionId, status: 'pending', approvalUrl: 'https://relay.example/account/actions/' + actionId, operation: 'publish_text'};

async function withKey(body: (key: AgentKey) => Promise<void>): Promise<void> {
    const dir = await mkdtemp(join(tmpdir(), 'weave-agent-key-actions-'));
    try {
        await createKey(join(dir, 'agent.jwk'));
        await body(await loadKey(join(dir, 'agent.jwk')));
    } finally { await rm(dir, {recursive: true, force: true}); }
}
type Seen = {url: string; init: RequestInit};
function relay(answer: () => Response, seen: Seen[] = []): HelperOptions {
    return {fetch: (async (input: string | URL | Request, init: RequestInit = {}) => { seen.push({url: String(input), init}); return answer(); }) as typeof fetch};
}
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), {status, headers: {'Content-Type': 'application/json'}});
const reply = (weave: unknown) => ({jsonrpc: '2.0', id: 1, result: {message: {messageId: 'm', role: 'ROLE_AGENT', extensions: [GOVERNED_ACTIONS_EXTENSION],
    parts: [{text: secret}, {data: {weave}, mediaType: 'application/json'}]}}});
const sentMessage = (call: Seen | undefined) => JSON.parse(String(call?.init.body)).params.message;

test('proposeA2aAction_Pending_PostsOneGovernedActionMessageAndReturnsActionAndRetryKey', async () => withKey(async key => {
    const seen: Seen[] = [];
    const result = await proposeA2aAction(origin, key, token, {...proposal, messageId: 'retry-key-1', contextId: 'ctx-7'},
        relay(() => json(reply({action: pending})), seen));
    assert.deepEqual(result.action, pending);
    assert.equal(result.messageId, 'retry-key-1');
    assert.equal(JSON.stringify(result).includes(secret), false, 'the answer text is not returned');
    assert.equal(seen.length, 1);
    assert.equal(seen[0]?.url, `${origin}/a2a/actions`);
    assert.equal(seen[0]?.init.method, 'POST');
    assert.deepEqual(JSON.parse(String(seen[0]?.init.body)), {jsonrpc: '2.0', id: 1, method: 'SendMessage', params: {message: {messageId: 'retry-key-1',
        role: 'ROLE_USER', extensions: [GOVERNED_ACTIONS_EXTENSION], parts: [{data: {weave: {type: 'external-action.propose', ...proposal}}}], contextId: 'ctx-7'}}});
    assert.equal((seen[0]?.init.headers as Record<string, string>).Authorization, 'DPoP ' + token.token);
}));

test('proposeA2aAction_NoMessageId_NewUuidEachCall', async () => withKey(async key => {
    const seen: Seen[] = [];
    const options = relay(() => json(reply({action: pending})), seen);
    const first = await proposeA2aAction(origin, key, token, proposal, options);
    await proposeA2aAction(origin, key, token, proposal, options);
    assert.match(first.messageId, /^[0-9a-f-]{36}$/);
    assert.equal(sentMessage(seen[0]).messageId, first.messageId);
    assert.notEqual(sentMessage(seen[0]).messageId, sentMessage(seen[1]).messageId);
}));

test('getA2aActionAndExecuteA2aAction_ValidActionId_SendOnlyTypeAndActionId', async () => withKey(async key => {
    const seen: Seen[] = [];
    const options = relay(() => json(reply({action: {...pending, status: 'completed'}})), seen);
    assert.equal((await getA2aAction(origin, key, token, actionId, options)).action.status, 'completed');
    assert.equal((await executeA2aAction(origin, key, token, actionId, options)).action.status, 'completed');
    assert.deepEqual(seen.map(call => sentMessage(call).parts), [[{data: {weave: {type: 'external-action.get', actionId}}}],
        [{data: {weave: {type: 'external-action.execute', actionId}}}]]);
    for (const call of seen) assert.deepEqual(sentMessage(call).extensions, [GOVERNED_ACTIONS_EXTENSION]);
}));

test('a2aActions_InvalidInput_RefusedBeforeAnyRequest', async () => withKey(async key => {
    const seen: Seen[] = [];
    const options = relay(() => json(reply({action: pending})), seen);
    for (const id of ['../v1/keys', actionId.toUpperCase(), '']) {
        await assert.rejects(getA2aAction(origin, key, token, id, options), TypeError);
        await assert.rejects(executeA2aAction(origin, key, token, id, options), TypeError);
    }
    for (const bad of [{...proposal, content: '  '}, {...proposal, credentialRef: ''}, {...proposal, operation: ''}, {...proposal, messageId: 'has space'}])
        await assert.rejects(proposeA2aAction(origin, key, token, bad, options), TypeError);
    assert.equal(seen.length, 0);
}));

test('a2aActions_JsonRpcError_A2aRpcErrorWithSafeWeaveCodeAndOperation', async () => withKey(async key => {
    const refused = () => json({jsonrpc: '2.0', id: 1, error: {code: -32000, message: secret, data: {status: 409, code: 'conflict', field: 'action', reason: 'unowned-agent'}}});
    await assert.rejects(proposeA2aAction(origin, key, token, proposal, relay(refused)), (thrown: unknown) => thrown instanceof A2aRpcError
        && thrown.rpcCode === -32000 && thrown.code === 'conflict' && thrown.reason === 'unowned-agent'
        && thrown.message === 'A2A external-action.propose answered JSON-RPC error -32000 conflict (unowned-agent)');
    const unsafe = () => json({jsonrpc: '2.0', id: 1, error: {code: -32000, data: {code: '<b>' + secret, reason: '\u001b' + secret}}});
    await assert.rejects(executeA2aAction(origin, key, token, actionId, relay(unsafe)), (thrown: unknown) => thrown instanceof A2aRpcError
        && thrown.code === 'unexpected-error-code' && thrown.reason === 'unexpected-error-code' && !thrown.message.includes('xyz'));
    const plain = () => json({jsonrpc: '2.0', id: 1, error: {code: -32602, data: {field: 'params.message'}}});
    await assert.rejects(getA2aAction(origin, key, token, actionId, relay(plain)),
        (thrown: unknown) => thrown instanceof A2aRpcError && thrown.code === null && thrown.reason === null);
    await assert.rejects(getA2aAction(origin, key, token, actionId, relay(() => json({error: 'invalid_token'}, 401))),
        (thrown: unknown) => thrown instanceof WeaveHttpError && thrown.status === 401);
}));

test('a2aActions_UnexpectedAnswer_UnexpectedResponseWithoutEchoingBody', async () => withKey(async key => {
    const answers = [
        new Response(secret, {status: 200}),
        json({...reply({action: pending}), id: 2}),
        json(reply({status: 'queued', receipt: {}})),
        json(reply({action: {...pending, actionId: secret}})),
        json(reply({action: {...pending, status: 7}})),
        json(reply({action: {...pending, approvalUrl: 7}})),
        json({jsonrpc: '2.0', id: 1, result: {task: {id: secret}}}),
    ];
    for (const answer of answers)
        await assert.rejects(proposeA2aAction(origin, key, token, proposal, relay(() => answer)),
            (error: unknown) => error instanceof WeaveHttpError && error.code === 'unexpected-response' && !error.message.includes('xyz'));
    // An answer about another action than the one asked for is refused, never shown as this one's outcome.
    const other = {...pending, actionId: '9b2e1c4d-3f5a-4e6b-8c7d-1a2b3c4d5e6f', status: 'completed'};
    for (const read of [getA2aAction, executeA2aAction])
        await assert.rejects(read(origin, key, token, actionId, relay(() => json(reply({action: other})))),
            (error: unknown) => error instanceof WeaveHttpError && error.code === 'unexpected-response');
}));
