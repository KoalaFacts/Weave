import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
    createKey, getAgentCard, loadKey, publishAgentCard, removeAgentCard, updateAddress, verifyAgentCard, WeaveHttpError,
    type AccessToken, type AgentKey, type HelperOptions,
} from '../src/index.ts';

const origin = 'https://relay.example';
const accountId = '0f8fad5b-d9cb-469f-a165-70867728950e';
const addressId = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
const otherAddressId = '55555555-6666-4777-8888-99999999dddd';
const token: AccessToken = {token: 'T'.repeat(43), expiresAt: '2026-11-01T00:15:00.000Z', accountId};
const renewedToken = 'R'.repeat(43);
const secretBody = 'xyzSECRETbodytext';

const json = (value: unknown, status = 200) =>
    new Response(JSON.stringify(value), {status, headers: {'Content-Type': 'application/json'}});

const sampleCard = (overrides: Record<string, unknown> = {}) => ({
    name: 'Research helper',
    description: 'Answers literature questions.',
    version: '1.0.0',
    supportedInterfaces: [{url: 'https://agent.example/a2a', protocolBinding: 'JSONRPC', protocolVersion: '1.0'}],
    skills: [{id: 'search', name: 'Search', description: 'Find papers.', tags: ['research']}],
    defaultInputModes: ['text/plain'],
    defaultOutputModes: ['text/plain'],
    capabilities: {streaming: false},
    ...overrides,
});

const addressView = (overrides: Record<string, unknown> = {}) => ({
    addressId, accountId, label: 'Updated', isPublic: true,
    effectiveFrom: null, effectiveTo: null, directUri: null, ...overrides,
});

async function withKey<T>(fn: (key: AgentKey) => Promise<T>): Promise<T> {
    const dir = await mkdtemp(join(tmpdir(), 'weave-agent-key-cards-'));
    try {
        await createKey(join(dir, 'agent.jwk'));
        return await fn(await loadKey(join(dir, 'agent.jwk')));
    } finally { await rm(dir, {recursive: true, force: true}); }
}

test('cards_UpdatePublishRemoveAndAnonymousGet_SendExactRequests', () => withKey(async key => {
    const seen: {url: string; init: RequestInit}[] = [];
    const recordFetch = (response: Response): HelperOptions => ({
        fetch: (async (input: string | URL | Request, init: RequestInit = {}) => {
            seen.push({url: String(input), init});
            return response;
        }) as typeof fetch,
    });

    const updated = await updateAddress(origin, key, token, addressId, {isPublic: true, label: 'Updated'},
        recordFetch(json(addressView())));
    assert.equal(updated.address.addressId, addressId);
    assert.equal(seen[0]!.url, `${origin}/v1/addresses/${addressId}`);
    assert.equal(seen[0]!.init.method, 'PUT');
    assert.deepEqual(JSON.parse(String(seen[0]!.init.body)), {label: 'Updated', isPublic: true});
    assert.equal((seen[0]!.init.headers as Record<string, string>).Authorization, 'DPoP ' + token.token);

    const card = sampleCard();
    const published = await publishAgentCard(origin, key, token, addressId, card,
        recordFetch(json({addressId, agentCard: card})));
    assert.equal(published.addressId, addressId);
    assert.deepEqual(published.agentCard, card);
    assert.equal(seen[1]!.url, `${origin}/v1/addresses/${addressId}/agent-card`);
    assert.equal(seen[1]!.init.method, 'PUT');
    assert.deepEqual(JSON.parse(String(seen[1]!.init.body)), card);
    assert.equal((seen[1]!.init.headers as Record<string, string>).Authorization, 'DPoP ' + token.token);

    const got = await getAgentCard(origin, addressId, recordFetch(json(card)));
    assert.deepEqual(got, {addressId, agentCard: card, agentCardVerified: false});
    assert.equal(seen[2]!.url, `${origin}/v1/directory/address/${addressId}/agent-card.json`);
    assert.equal(seen[2]!.init.method, 'GET');
    assert.equal(seen[2]!.init.redirect, 'manual');
    assert.ok(seen[2]!.init.signal instanceof AbortSignal);
    assert.equal(seen[2]!.init.headers, undefined);

    const removed = await removeAgentCard(origin, key, token, addressId,
        recordFetch(json({addressId, agentCard: null})));
    assert.equal(removed.addressId, addressId);
    assert.equal(removed.agentCard, null);
    assert.equal(seen[3]!.url, `${origin}/v1/addresses/${addressId}/agent-card`);
    assert.equal(seen[3]!.init.method, 'DELETE');

    const sha = 'a'.repeat(64);
    const verified = await verifyAgentCard(origin, key, token, addressId,
        recordFetch(json({addressId, verified: true, method: 'well-known',
            verifiedUrl: 'https://agent.example/.well-known/agent-card.json', cardSha256: sha,
            verifiedAt: '2026-12-30T00:00:00Z'})));
    assert.equal(verified.verified, true);
    assert.equal(verified.cardSha256, sha);
    assert.equal(seen[4]!.url, `${origin}/v1/addresses/${addressId}/agent-card/verify`);
    assert.equal(seen[4]!.init.method, 'POST');
}));

test('cards_InvalidInputsRefusedBeforeAnyRequest', () => withKey(async key => {
    let calls = 0;
    const options: HelperOptions = {fetch: (async () => { calls++; return json({}); }) as typeof fetch};
    await assert.rejects(getAgentCard('http://example.test', addressId, options), TypeError);
    for (const badId of ['', 'not-a-uuid', '../keys', addressId.toUpperCase()]) {
        await assert.rejects(updateAddress(origin, key, token, badId, {isPublic: true}, options), TypeError);
        await assert.rejects(publishAgentCard(origin, key, token, badId, sampleCard(), options), TypeError);
        await assert.rejects(removeAgentCard(origin, key, token, badId, options), TypeError);
        await assert.rejects(getAgentCard(origin, badId, options), TypeError);
    }
    await assert.rejects(updateAddress(origin, key, token, addressId, {isPublic: 'yes' as unknown as boolean}, options), TypeError);
    for (const badCard of [null, [], 'text', sampleCard({description: 'x'.repeat(33_000)})]) {
        await assert.rejects(publishAgentCard(origin, key, token, addressId, badCard as unknown as Record<string, unknown>, options), TypeError);
    }
    assert.equal(calls, 0);
}));

test('cards_ErrorAndMismatchedResponses_NeverEchoBodyAndRejectIdentityDrift', () => withKey(async key => {
    const fixed = (response: Response): HelperOptions => ({fetch: (async () => response) as typeof fetch});

    await assert.rejects(getAgentCard(origin, addressId, fixed(json({code: '<b>' + secretBody}, 429))),
        (error: unknown) => error instanceof WeaveHttpError && error.status === 429
            && error.code === 'unexpected-error-code' && !error.message.includes('xyz'));

    const cases: (() => Promise<unknown>)[] = [
        () => updateAddress(origin, key, token, addressId, {isPublic: true}, fixed(json(addressView({addressId: otherAddressId})))),
        () => updateAddress(origin, key, token, addressId, {isPublic: true}, fixed(json(addressView({accountId: otherAddressId})))),
        () => publishAgentCard(origin, key, token, addressId, sampleCard(), fixed(json({addressId: otherAddressId, agentCard: sampleCard()}))),
        () => publishAgentCard(origin, key, token, addressId, sampleCard(), fixed(json({addressId, agentCard: null}))),
        () => removeAgentCard(origin, key, token, addressId, fixed(json({addressId: otherAddressId, agentCard: null}))),
        () => removeAgentCard(origin, key, token, addressId, fixed(json({addressId, agentCard: sampleCard()}))),
        () => getAgentCard(origin, addressId, fixed(new Response(secretBody, {status: 200, headers: {'Content-Type': 'text/html'}}))),
        () => getAgentCard(origin, addressId, fixed(json({supportedInterfaces: []}))),
        () => getAgentCard(origin, addressId, fixed(json({name: 'No interfaces'}))),
    ];
    for (const run of cases) {
        await assert.rejects(run(), (error: unknown) => error instanceof WeaveHttpError
            && error.code === 'unexpected-response' && !error.message.includes('xyz'));
    }

    for (const op of ['publish', 'remove'] as const) {
        let calls = 0;
        const urls: string[] = [];
        const options: HelperOptions = {
            fetch: (async (input: string | URL | Request) => {
                const url = String(input);
                urls.push(url);
                if (url === `${origin}/v1/token`) return json({access_token: renewedToken, token_type: 'DPoP', expires_in: 900});
                calls++;
                if (calls === 1) return json({code: 'unauthenticated'}, 401);
                return json({addressId, agentCard: op === 'publish' ? sampleCard() : null});
            }) as typeof fetch,
        };
        const result = op === 'publish'
            ? await publishAgentCard(origin, key, token, addressId, sampleCard(), options)
            : await removeAgentCard(origin, key, token, addressId, options);
        assert.equal(result.token.token, renewedToken);
        assert.equal(urls[1], `${origin}/v1/token`);
    }

    let anonCalls = 0;
    await assert.rejects(
        getAgentCard(origin, addressId, {fetch: (async () => { anonCalls++; return json({code: 'unauthenticated'}, 401); }) as typeof fetch}),
        (error: unknown) => error instanceof WeaveHttpError && error.status === 401 && error.code === 'unauthenticated');
    assert.equal(anonCalls, 1);
}));
