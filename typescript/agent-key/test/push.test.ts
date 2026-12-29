import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { test } from 'node:test';
import { deletePushSecret, getPushSecret, setPushSecret, verifyPushSignature } from '../src/push.ts';
import type { AgentKey } from '../src/key.ts';

const secret = '0123456789abcdef'.repeat(4);
const timestamp = '1767052800';
const body = '{"jsonrpc":"2.0","id":"evt-1","method":"SendMessage","params":{"message":{"messageId":"evt-1","role":"ROLE_AGENT","parts":[]}}}';
const validSignature = 'sha256=' + createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');

const addressId = '11111111-1111-4111-8111-111111111111';
const origin = 'https://relay.example';
const token = {token: 't'.repeat(43), expiresAt: '2026-12-30T01:00:00Z', accountId: '22222222-2222-4222-8222-222222222222'};
const fakeKey: AgentKey = {
    kid: 'k'.repeat(43),
    publicJwk: {kty: 'OKP', crv: 'Ed25519', x: 'x'.repeat(43)},
    sign: async () => new Uint8Array(64),
};

test('verifyPushSignature matches canonical vector and rejects tampering or stale timestamps', () => {
    assert.equal(verifyPushSignature(secret, timestamp, body, validSignature, {nowSeconds: 1767052810}), true);
    assert.equal(verifyPushSignature(secret, timestamp, Buffer.from(body, 'utf8'), validSignature, {nowSeconds: 1767053100}), true);
    assert.equal(verifyPushSignature(secret, timestamp, body, validSignature, {nowSeconds: 1767053101}), false);
    assert.equal(verifyPushSignature(secret, timestamp, body + ' ', validSignature, {nowSeconds: 1767052810}), false);
    assert.equal(verifyPushSignature('f'.repeat(64), timestamp, body, validSignature, {nowSeconds: 1767052810}), false);
    assert.equal(verifyPushSignature('bad', timestamp, body, validSignature, {nowSeconds: 1767052810}), false);
    assert.equal(verifyPushSignature(secret, 'not-a-ts', body, validSignature, {nowSeconds: 1767052810}), false);
    assert.equal(verifyPushSignature(secret, timestamp, body, 'sha256=deadbeef', {nowSeconds: 1767052810}), false);
});

test('set/get/deletePushSecret call the expected routes and validate response shapes', async () => {
    const calls: {url: string; method: string; body: string | undefined}[] = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = input instanceof Request ? input.url : String(input);
        const method = init?.method ?? 'GET';
        calls.push({url, method, body: typeof init?.body === 'string' ? init.body : undefined});
        if (method === 'PUT') return Response.json({addressId, secret, includePayload: true, createdAt: '2026-12-30T00:00:00Z'});
        if (method === 'GET') return Response.json({addressId, configured: true, includePayload: true, createdAt: '2026-12-30T00:00:00Z'});
        return Response.json({addressId, configured: false});
    }) as typeof fetch;
    const created = await setPushSecret(origin, fakeKey, token, addressId, {includePayload: true}, {fetch: fetchImpl});
    assert.equal(created.secret, secret);
    assert.equal(created.includePayload, true);
    const status = await getPushSecret(origin, fakeKey, token, addressId, {fetch: fetchImpl});
    assert.equal(status.configured, true);
    assert.equal('secret' in status, false);
    const deleted = await deletePushSecret(origin, fakeKey, token, addressId, {fetch: fetchImpl});
    assert.equal(deleted.configured, false);
    assert.deepEqual(calls.map(c => `${c.method} ${c.url}`), [
        `PUT ${origin}/v1/addresses/${addressId}/push-secret`,
        `GET ${origin}/v1/addresses/${addressId}/push-secret`,
        `DELETE ${origin}/v1/addresses/${addressId}/push-secret`,
    ]);
    assert.equal(calls[0]!.body, JSON.stringify({includePayload: true}));
});
