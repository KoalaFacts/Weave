import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { cancelBindingRequest, createKey, getBindingRequest, loadKey, requestBinding, WeaveHttpError, type AgentKey, type HelperOptions } from '../src/index.ts';

const origin = 'https://relay.example';
const accountId = '0f8fad5b-d9cb-469f-a165-70867728950e';
const requestId = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
const token = {token: 'T'.repeat(43), expiresAt: '2026-11-01T00:15:00.000Z', accountId};
const secret = 'xyzSECRETbodytext';
const human = 'github:123456';
const view = {requestId, agentId: accountId, human, kid: 'k', status: 'pending', createdAt: '2026-11-01T00:00:00Z', expiresAt: '2026-11-08T00:00:00Z', decidedAt: null};
const detailKid = 'K'.repeat(43);
const detailView = {...view, kid: detailKid};
const renewedToken = 'R'.repeat(43);

async function withKey(body: (key: AgentKey) => Promise<void>): Promise<void> {
    const dir = await mkdtemp(join(tmpdir(), 'weave-agent-key-binding-'));
    try {
        await createKey(join(dir, 'agent.jwk'));
        await body(await loadKey(join(dir, 'agent.jwk')));
    } finally { await rm(dir, {recursive: true, force: true}); }
}
type Seen = {url: string; init: RequestInit};
function relay(answer: () => Response, seen: Seen[] = []): HelperOptions {
    return {now: () => 1_700_000_000_000, fetch: (async (input: string | URL | Request, init: RequestInit = {}) => { seen.push({url: String(input), init}); return answer(); }) as typeof fetch};
}
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), {status, headers: {'Content-Type': 'application/json'}});
const part = (jws: string, index: number) => JSON.parse(Buffer.from(jws.split('.')[index]!, 'base64url').toString('utf8'));

test('requestBinding_Pending_PostsOneJwsSignedByTheTokensKeyAndReturnsTheRequest', async () => withKey(async key => {
    const seen: Seen[] = [];
    const result = await requestBinding(origin, key, token, human, relay(() => json(view), seen));
    assert.deepEqual(result.request, {requestId, agentId: accountId, human, status: 'pending', createdAt: view.createdAt, expiresAt: view.expiresAt});
    assert.equal(seen.length, 1);
    assert.equal(seen[0]?.url, `${origin}/v1/binding-requests`);
    assert.equal(seen[0]?.init.method, 'POST');
    assert.equal((seen[0]?.init.headers as Record<string, string>).Authorization, 'DPoP ' + token.token);
    const body = JSON.parse(String(seen[0]?.init.body)) as {request: string};
    assert.deepEqual(Object.keys(body), ['request']);
    assert.deepEqual(part(body.request, 0), {alg: 'EdDSA', typ: 'weave-binding-request+jwt', kid: key.kid});
    assert.deepEqual(part(body.request, 1), {aud: `${origin}/v1/binding-requests`, sub: accountId, iat: 1_700_000_000, human});
    const signature = Buffer.from(body.request.split('.')[2]!, 'base64url');
    const publicKey = await crypto.subtle.importKey('jwk', key.publicJwk, {name: 'Ed25519'}, false, ['verify']);
    assert.equal(await crypto.subtle.verify('Ed25519', publicKey, signature, new TextEncoder().encode(body.request.split('.').slice(0, 2).join('.'))), true);
}));

test('requestBinding_InvalidHuman_RefusedBeforeAnyRequest', async () => withKey(async key => {
    const seen: Seen[] = [];
    for (const value of ['123456', 'github:', 'github:0123', 'github:alice', 'github:' + '9'.repeat(21), 'gitlab:1'])
        await assert.rejects(requestBinding(origin, key, token, value, relay(() => json(view), seen)), TypeError);
    assert.equal(seen.length, 0);
}));

test('requestBinding_RefusalOrUnexpectedAnswer_SafeCodeOnlyNeverBody', async () => withKey(async key => {
    await assert.rejects(requestBinding(origin, key, token, human, relay(() => json({status: 429, code: 'rate-limited', detail: secret}, 429))),
        (error: unknown) => error instanceof WeaveHttpError && error.status === 429 && error.code === 'rate-limited' && !error.message.includes('xyz'));
    for (const answer of [new Response(secret, {status: 200}), json({...view, agentId: requestId}), json({...view, human: 'github:999'}),
        json({...view, requestId: secret}), json({...view, status: 7}), json({...view, expiresAt: undefined})]) {
        await assert.rejects(requestBinding(origin, key, token, human, relay(() => answer.clone())),
            (error: unknown) => error instanceof WeaveHttpError && error.code === 'unexpected-response' && !error.message.includes('xyz'));
    }
}));

test('getAndCancelBindingRequest_SendExactRequestsAndRenewOn401', async () => withKey(async key => {
    const seen: Seen[] = [];
    const got = await getBindingRequest(origin, key, token, requestId, relay(() => json(detailView), seen));
    assert.deepEqual(got.request, detailView);
    assert.equal(seen[0]?.url, `${origin}/v1/binding-requests/${requestId}`);
    assert.equal(seen[0]?.init.method, 'GET');

    const cancelledView = {...detailView, status: 'cancelled', decidedAt: '2026-11-01T01:00:00Z'};
    const cancelled = await cancelBindingRequest(origin, key, token, requestId, relay(() => json(cancelledView), seen));
    assert.deepEqual(cancelled.request, cancelledView);
    assert.equal(seen[1]?.url, `${origin}/v1/binding-requests/${requestId}`);
    assert.equal(seen[1]?.init.method, 'DELETE');
    assert.equal(seen[1]?.init.body, undefined);

    let calls = 0;
    const renewed = await getBindingRequest(origin, key, token, requestId, relay(() => {
        if (seen[seen.length - 1]?.url === `${origin}/v1/token`) return json({access_token: renewedToken, token_type: 'DPoP', expires_in: 900});
        calls += 1;
        return calls === 1 ? json({code: 'unauthenticated'}, 401) : json(detailView);
    }, seen));
    assert.equal(renewed.token.token, renewedToken);
    assert.equal(renewed.request.requestId, requestId);
}));

test('getAndCancelBindingRequest_InvalidInputsAndMismatchedResponsesRejected', async () => withKey(async key => {
    const seen: Seen[] = [];
    for (const badId of ['../keys', requestId.toUpperCase(), 'not-a-uuid', '']) {
        await assert.rejects(getBindingRequest(origin, key, token, badId, relay(() => json(detailView), seen)), TypeError);
        await assert.rejects(cancelBindingRequest(origin, key, token, badId, relay(() => json(detailView), seen)), TypeError);
    }
    assert.equal(seen.length, 0);

    await assert.rejects(getBindingRequest(origin, key, token, requestId, relay(() => json({code: '<b>' + secret}, 404))),
        (error: unknown) => error instanceof WeaveHttpError && error.status === 404 && error.code === 'unexpected-error-code' && !error.message.includes('xyz'));

    for (const bad of [
        new Response(secret, {status: 200}),
        json({...detailView, requestId: accountId}),
        json({...detailView, agentId: requestId}),
        json({...detailView, human: 'alice'}),
        json({...detailView, kid: 'short'}),
        json({...detailView, status: 'approved'}),
        json({...detailView, decidedAt: 123}),
    ]) {
        await assert.rejects(getBindingRequest(origin, key, token, requestId, relay(() => bad.clone())),
            (error: unknown) => error instanceof WeaveHttpError && error.code === 'unexpected-response' && !error.message.includes('xyz'));
        await assert.rejects(cancelBindingRequest(origin, key, token, requestId, relay(() => bad.clone())),
            (error: unknown) => error instanceof WeaveHttpError && error.code === 'unexpected-response' && !error.message.includes('xyz'));
    }
}));
