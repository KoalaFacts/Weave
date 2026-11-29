import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { A2aRpcError, createKey, loadKey, sendA2aMessage, WeaveHttpError, type AgentKey, type HelperOptions } from '../src/index.ts';

const origin = 'https://relay.example';
const accountId = '0f8fad5b-d9cb-469f-a165-70867728950e';
const addressId = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
const token = {token: 'T'.repeat(43), expiresAt: '2026-11-01T00:15:00.000Z', accountId};
const secret = 'xyzSECRETbodytext';

async function withKey(body: (key: AgentKey) => Promise<void>): Promise<void> {
    const dir = await mkdtemp(join(tmpdir(), 'weave-agent-key-a2a-'));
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
const reply = (weave: unknown) => ({jsonrpc: '2.0', id: 1, result: {message: {messageId: 'm', role: 'ROLE_AGENT',
    parts: [{text: secret}, {data: {weave}, mediaType: 'application/json'}]}}});

test('sendA2aMessage_Queued_PostsOneJsonRpcSendMessageAndReturnsStatusAndReceiptOnly', async () => withKey(async key => {
    const seen: Seen[] = [];
    const result = await sendA2aMessage(origin, key, token, addressId, {text: 'hello', messageId: 'retry-key-1', contextId: 'ctx'},
        relay(() => json(reply({status: 'queued', receipt: {messageId: 'r1', state: 'pending'}})), seen));
    assert.deepEqual({status: result.status, messageId: result.messageId, receipt: result.receipt}, {status: 'queued', messageId: 'retry-key-1', receipt: {messageId: 'r1', state: 'pending'}});
    assert.equal(JSON.stringify(result).includes(secret), false, 'the answer text is not returned');
    assert.equal(seen.length, 1);
    assert.equal(seen[0]?.url, `${origin}/a2a/${addressId}`);
    assert.equal(seen[0]?.init.method, 'POST');
    assert.deepEqual(JSON.parse(String(seen[0]?.init.body)), {jsonrpc: '2.0', id: 1, method: 'SendMessage',
        params: {message: {messageId: 'retry-key-1', role: 'ROLE_USER', parts: [{text: 'hello'}], contextId: 'ctx'}}});
    const headers = seen[0]?.init.headers as Record<string, string>;
    assert.equal(headers.Authorization, 'DPoP ' + token.token);
    assert.equal(headers['Content-Type'], 'application/json');
}));

test('sendA2aMessage_NoMessageId_NewUuidEachCall', async () => withKey(async key => {
    const seen: Seen[] = [];
    const options = relay(() => json(reply({status: 'queued', receipt: {}})), seen);
    await sendA2aMessage(origin, key, token, addressId, {text: 'a'}, options);
    await sendA2aMessage(origin, key, token, addressId, {text: 'a'}, options);
    const ids = seen.map(call => JSON.parse(String(call.init.body)).params.message.messageId);
    assert.match(ids[0], /^[0-9a-f-]{36}$/);
    assert.notEqual(ids[0], ids[1]);
}));

test('sendA2aMessage_InvalidInput_RefusedBeforeAnyRequest', async () => withKey(async key => {
    const seen: Seen[] = [];
    const options = relay(() => json({}), seen);
    for (const [address, message] of [['../v1/keys', {text: 'x'}], [addressId.toUpperCase(), {text: 'x'}], [addressId, {text: ''}],
        [addressId, {text: 'x', messageId: 'has space'}], [addressId, {text: 'x', messageId: 'x'.repeat(129)}]] as const)
        await assert.rejects(sendA2aMessage(origin, key, token, address, message, options), TypeError);
    assert.equal(seen.length, 0);
}));

test('sendA2aMessage_JsonRpcError_A2aRpcErrorWithSafeWeaveCodeOnly', async () => withKey(async key => {
    const cases: [unknown, number, string | null][] = [
        [{code: -32000, message: 'Weave refused the message', data: {status: 409, code: 'conflict'}}, -32000, 'conflict'],
        [{code: -32602, message: 'Invalid params', data: {field: 'params.message'}}, -32602, null],
        [{code: -32000, message: secret, data: {code: '\u001b[31m' + secret}}, -32000, 'unexpected-error-code'],
        [{code: 'x', data: null}, 0, null],
    ];
    const limited = new Response(JSON.stringify({jsonrpc: '2.0', id: 1, error: {code: -32000, message: 'Weave refused the message', data: {status: 429, code: 'rate-limited'}}}),
        {headers: {'Content-Type': 'application/json', 'Retry-After': '42'}});
    await assert.rejects(sendA2aMessage(origin, key, token, addressId, {text: 'x'}, relay(() => limited)),
        (thrown: unknown) => thrown instanceof A2aRpcError && thrown.code === 'rate-limited' && thrown.retryAfter === 42);
    for (const [error, rpcCode, code] of cases)
        await assert.rejects(sendA2aMessage(origin, key, token, addressId, {text: 'x'}, relay(() => json({jsonrpc: '2.0', id: 1, error}))),
            (thrown: unknown) => thrown instanceof A2aRpcError && thrown.rpcCode === rpcCode && thrown.code === code && !thrown.message.includes('xyz'),
            JSON.stringify(error));
}));

test('sendA2aMessage_UnexpectedAnswer_UnexpectedResponseWithoutEchoingBody', async () => withKey(async key => {
    const answers: Response[] = [
        new Response(secret, {status: 200}),
        json({...reply({status: 'queued', receipt: {}}), id: 2}),
        json({...reply({status: 'queued', receipt: {}}), jsonrpc: '1.0'}),
        json(reply({status: 'read', receipt: {}})),
        json(reply({status: 'queued'})),
        json({jsonrpc: '2.0', id: 1, result: {task: {id: secret}}}),
    ];
    for (const answer of answers)
        await assert.rejects(sendA2aMessage(origin, key, token, addressId, {text: 'x'}, relay(() => answer)),
            (error: unknown) => error instanceof WeaveHttpError && error.code === 'unexpected-response' && !error.message.includes('xyz'));
    await assert.rejects(sendA2aMessage(origin, key, token, addressId, {text: 'x'}, relay(() => json({code: '<b>' + secret}, 429))),
        (error: unknown) => error instanceof WeaveHttpError && error.status === 429 && error.code === 'unexpected-error-code' && !error.message.includes('xyz'));
    await assert.rejects(sendA2aMessage(origin, key, token, addressId, {text: 'x'}, relay(() => json({status: 403, code: 'forbidden'}, 403))),
        (error: unknown) => error instanceof WeaveHttpError && error.status === 403 && error.code === 'forbidden');
}));
