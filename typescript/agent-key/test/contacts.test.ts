import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
    createKey, getChannel, getContact, getPublicAddress, listContacts, listDirectory, loadKey, removeContact, revokeAddress,
    setContactBlock, WeaveHttpError, type AgentKey, type HelperOptions,
} from '../src/index.ts';

const origin = 'https://relay.example';
const accountId = '0f8fad5b-d9cb-469f-a165-70867728950e';
const peerId = '11111111-2222-4333-8444-55555555aaaa';
const addressId = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
const token = {token: 'T'.repeat(43), expiresAt: '2026-11-01T00:15:00.000Z', accountId};
const renewedToken = 'R'.repeat(43);
const secret = 'xyzSECRETbodytext';

async function withKey(body: (key: AgentKey) => Promise<void>): Promise<void> {
    const dir = await mkdtemp(join(tmpdir(), 'weave-agent-key-contacts-'));
    try {
        await createKey(join(dir, 'agent.jwk'));
        await body(await loadKey(join(dir, 'agent.jwk')));
    } finally { await rm(dir, {recursive: true, force: true}); }
}

type Seen = {url: string; init: RequestInit};
function relay(answer: (url: string, init: RequestInit) => Response, seen: Seen[] = []): HelperOptions {
    return {fetch: (async (input: string | URL | Request, init: RequestInit = {}) => {
        const url = String(input); seen.push({url, init}); return answer(url, init);
    }) as typeof fetch};
}
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), {status, headers: {'Content-Type': 'application/json'}});
const directoryEntry = (overrides: Record<string, unknown> = {}) => ({
    addressId, accountId: peerId, label: 'Desk', isPublic: true,
    a2aInterface: {url: `${origin}/a2a/${addressId}`, protocolBinding: 'JSONRPC', protocolVersion: '1.0'}, ...overrides,
});
const channelView = (overrides: Record<string, unknown> = {}) => ({
    accountId, peerAccountId: peerId, generation: 2,
    isBlockedByAccount: false, isBlockedByPeer: false, currentRequest: null, ...overrides,
});
const connectionToken = 'a'.repeat(64);
const contactView = (overrides: Record<string, unknown> = {}) => ({accountId: peerId, connectionToken, canSend: true, ...overrides});

test('contacts_ListDirectory_AnonymousGetWithQueryRedirectManualAndValidation', async () => {
    const seen: Seen[] = [];
    const result = await listDirectory(origin, {limit: 5, afterCursor: 'cur-1', q: 'desk alpha'},
        relay(() => json({items: [directoryEntry()], nextCursor: null}), seen));
    assert.equal(result.items.length, 1);
    assert.equal(result.nextCursor, null);
    assert.equal(seen[0]?.url, `${origin}/v1/directory?limit=5&afterCursor=cur-1&q=desk+alpha`);
    assert.equal(seen[0]?.init.method, 'GET');
    assert.equal(seen[0]?.init.redirect, 'manual');
    assert.ok(seen[0]?.init.signal instanceof AbortSignal);
    assert.equal(seen[0]?.init.headers, undefined, 'directory must be anonymous with no Authorization header');

    const badSeen: Seen[] = [];
    const badOpts = relay(() => json({}), badSeen);
    await assert.rejects(listDirectory('http://example.test', undefined, badOpts), TypeError);
    await assert.rejects(listDirectory(origin, {q: 'x'.repeat(129)}, badOpts), TypeError);
    await assert.rejects(listDirectory(origin, {limit: 11}, badOpts), TypeError);
    await assert.rejects(listDirectory(origin, {afterCursor: ''}, badOpts), TypeError);
    assert.equal(badSeen.length, 0);

    await assert.rejects(listDirectory(origin, undefined, relay(() => json({items: [directoryEntry({isPublic: false})], nextCursor: null}))),
        (error: unknown) => error instanceof WeaveHttpError && error.code === 'unexpected-response');
    await assert.rejects(listDirectory(origin, undefined, relay(() => json({items: [directoryEntry({a2aInterface: null})], nextCursor: null}))),
        (error: unknown) => error instanceof WeaveHttpError && error.code === 'unexpected-response');
    await assert.rejects(listDirectory(origin, undefined, relay(() => json({code: '<b>' + secret}, 429))),
        (error: unknown) => error instanceof WeaveHttpError && error.status === 429 && error.code === 'unexpected-error-code' && !error.message.includes('xyz'));
});

test('contacts_RevokeAddressAndRemoveContact_ExactDeletesAndGuards', async () => withKey(async key => {
    const seen: Seen[] = [];
    const revoked = await revokeAddress(origin, key, token, addressId, relay(() => json({}), seen));
    assert.deepEqual({addressId: revoked.addressId, revoked: revoked.revoked}, {addressId, revoked: true});
    assert.equal(seen[0]?.url, `${origin}/v1/addresses/${addressId}`);
    assert.equal(seen[0]?.init.method, 'DELETE');

    const removed = await removeContact(origin, key, token, peerId, relay(() => json({}), seen));
    assert.deepEqual({peerAccountId: removed.peerAccountId, removed: removed.removed}, {peerAccountId: peerId, removed: true});
    assert.equal(seen[1]?.url, `${origin}/v1/contacts/accounts/${peerId}`);
    assert.equal(seen[1]?.init.method, 'DELETE');

    const badSeen: Seen[] = [];
    for (const badUuid of ['../keys', addressId.toUpperCase(), 'not-a-uuid']) {
        await assert.rejects(revokeAddress(origin, key, token, badUuid, relay(() => json({}), badSeen)), TypeError);
        await assert.rejects(removeContact(origin, key, token, badUuid, relay(() => json({}), badSeen)), TypeError);
    }
    assert.equal(badSeen.length, 0);

    await assert.rejects(revokeAddress(origin, key, token, addressId, relay(() => json([]))),
        (error: unknown) => error instanceof WeaveHttpError && error.code === 'unexpected-response');
    await assert.rejects(removeContact(origin, key, token, peerId, relay(() => json('nope'))),
        (error: unknown) => error instanceof WeaveHttpError && error.code === 'unexpected-response');
    await assert.rejects(revokeAddress(origin, key, token, addressId, relay(() => json({code: '<b>' + secret}, 404))),
        (error: unknown) => error instanceof WeaveHttpError && error.status === 404 && error.code === 'unexpected-error-code' && !error.message.includes('xyz'));
}));

test('contacts_GetChannelAndSetContactBlock_ExactMethodsBodiesAndValidation', async () => withKey(async key => {
    const seen: Seen[] = [];
    let calls = 0;
    const channel = await getChannel(origin, key, token, peerId, relay(url => {
        if (url === `${origin}/v1/token`) return json({access_token: renewedToken, token_type: 'DPoP', expires_in: 900});
        calls += 1;
        return calls === 1 ? json({code: 'unauthenticated'}, 401) : json(channelView());
    }, seen));
    assert.equal(channel.token.token, renewedToken);
    assert.equal(channel.channel.generation, 2);
    assert.equal(seen[0]?.url, `${origin}/v1/contacts/channel?peerAccountId=${peerId}`);
    assert.equal(seen[0]?.init.method, 'GET');

    const blockSeen: Seen[] = [];
    const blocked = await setContactBlock(origin, key, token, peerId, '2', true,
        relay(() => json(channelView({generation: 3, isBlockedByAccount: true})), blockSeen));
    assert.equal(blocked.channel.isBlockedByAccount, true);
    assert.equal(blockSeen[0]?.url, `${origin}/v1/contacts/blocks`);
    assert.equal(blockSeen[0]?.init.method, 'PUT');
    assert.deepEqual(JSON.parse(String(blockSeen[0]?.init.body)), {peerAccountId: peerId, expectedGeneration: 2});

    const unblocked = await setContactBlock(origin, key, token, peerId, 3, false,
        relay(() => json(channelView({generation: 4, isBlockedByAccount: false})), blockSeen));
    assert.equal(unblocked.channel.isBlockedByAccount, false);
    assert.equal(blockSeen[1]?.url, `${origin}/v1/contacts/blocks`);
    assert.equal(blockSeen[1]?.init.method, 'DELETE');
    assert.deepEqual(JSON.parse(String(blockSeen[1]?.init.body)), {peerAccountId: peerId, expectedGeneration: 3});

    const badSeen: Seen[] = [];
    const badOpts = relay(() => json({}), badSeen);
    await assert.rejects(getChannel(origin, key, token, '   ', badOpts), TypeError);
    await assert.rejects(setContactBlock(origin, key, token, peerId, 0, true, badOpts), TypeError);
    await assert.rejects(setContactBlock(origin, key, token, peerId, 9007199254740992, true, badOpts), TypeError);
    await assert.rejects(setContactBlock(origin, key, token, peerId, 2, 'yes' as unknown as boolean, badOpts), TypeError);
    assert.equal(badSeen.length, 0);

    await assert.rejects(getChannel(origin, key, token, peerId, relay(() => json(channelView({peerAccountId: accountId})))),
        (error: unknown) => error instanceof WeaveHttpError && error.code === 'unexpected-response');
    await assert.rejects(setContactBlock(origin, key, token, peerId, 2, true,
        relay(() => json(channelView({isBlockedByAccount: false})))),
        (error: unknown) => error instanceof WeaveHttpError && error.code === 'unexpected-response');
}));

test('contacts_GetPublicAddressListContactsAndGetContact_SendExactRequestsAndRejectDrift', async () => withKey(async key => {
    const seen: Seen[] = [];
    const found = await getPublicAddress(origin, addressId, relay(() => json(directoryEntry()), seen));
    assert.equal(found.address.addressId, addressId);
    assert.equal(seen[0]?.url, `${origin}/v1/directory/address?addressId=${addressId}`);
    assert.equal(seen[0]?.init.method, 'GET');
    assert.equal(seen[0]?.init.redirect, 'manual');
    assert.ok(seen[0]?.init.signal instanceof AbortSignal);
    assert.equal(seen[0]?.init.headers, undefined, 'getPublicAddress must be anonymous');

    const listed = await listContacts(origin, key, token, {limit: 5, afterCursor: 'cur-1'},
        relay(() => json({items: [contactView()], nextCursor: 'cur-2'}), seen));
    assert.deepEqual(listed.items, [contactView()]);
    assert.equal(listed.nextCursor, 'cur-2');
    assert.equal(seen[1]?.url, `${origin}/v1/contacts?limit=5&afterCursor=cur-1`);

    const single = await getContact(origin, key, token, peerId, relay(() => json(contactView({canSend: false})), seen));
    assert.deepEqual(single.contact, contactView({canSend: false}));
    assert.equal(seen[2]?.url, `${origin}/v1/contacts/accounts/${peerId}`);

    const badSeen: Seen[] = [];
    const badOpts = relay(() => json({}), badSeen);
    await assert.rejects(getPublicAddress('http://example.test', addressId, badOpts), TypeError);
    for (const badUuid of ['../keys', addressId.toUpperCase(), 'not-a-uuid', '']) {
        await assert.rejects(getPublicAddress(origin, badUuid, badOpts), TypeError);
        await assert.rejects(getContact(origin, key, token, badUuid, badOpts), TypeError);
    }
    for (const badLimit of [0, 11, 1.5])
        await assert.rejects(listContacts(origin, key, token, {limit: badLimit}, badOpts), TypeError);
    await assert.rejects(listContacts(origin, key, token, {afterCursor: ''}, badOpts), TypeError);
    assert.equal(badSeen.length, 0);

    await assert.rejects(getPublicAddress(origin, addressId, relay(() => json({code: '<b>' + secret}, 404))),
        (error: unknown) => error instanceof WeaveHttpError && error.status === 404 && error.code === 'unexpected-error-code' && !error.message.includes('xyz'));

    for (const badCall of [
        () => getPublicAddress(origin, addressId, relay(() => json(directoryEntry({addressId: peerId})))),
        () => getPublicAddress(origin, addressId, relay(() => json(directoryEntry({isPublic: false})))),
        () => listContacts(origin, key, token, undefined, relay(() => json({items: [contactView({connectionToken: 'short'})], nextCursor: null}))),
        () => listContacts(origin, key, token, undefined, relay(() => json({items: [contactView({connectionToken: 'Z'.repeat(64)})], nextCursor: null}))),
        () => listContacts(origin, key, token, undefined, relay(() => json({items: [contactView({canSend: 'yes'})], nextCursor: null}))),
        () => getContact(origin, key, token, peerId, relay(() => json(contactView({accountId})))),
        () => getContact(origin, key, token, peerId, relay(() => json(contactView({connectionToken: 'bad'})))),
        () => getContact(origin, key, token, peerId, relay(() => json(contactView({canSend: 1})))),
    ]) {
        await assert.rejects(badCall, (error: unknown) => error instanceof WeaveHttpError && error.code === 'unexpected-response');
    }

    let calls = 0;
    const renewed = await getContact(origin, key, token, peerId, relay(url => {
        if (url === `${origin}/v1/token`) return json({access_token: renewedToken, token_type: 'DPoP', expires_in: 900});
        calls += 1;
        return calls === 1 ? json({code: 'unauthenticated'}, 401) : json(contactView());
    }));
    assert.equal(renewed.token.token, renewedToken);
    assert.equal(renewed.contact.accountId, peerId);

    calls = 0;
    const renewedList = await listContacts(origin, key, token, undefined, relay(url => {
        if (url === `${origin}/v1/token`) return json({access_token: renewedToken, token_type: 'DPoP', expires_in: 900});
        calls += 1;
        return calls === 1 ? json({code: 'unauthenticated'}, 401) : json({items: [contactView()], nextCursor: null});
    }));
    assert.equal(renewedList.token.token, renewedToken);
    assert.equal(renewedList.items.length, 1);
}));
