import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
    ackMessage, createAddress, createKey, decideContactRequest, getAddress, getContactRequest, getReceipt, listAddresses,
    listContactRequests, listInbox, listOutbox, loadKey, WeaveHttpError, type AgentKey, type HelperOptions,
} from '../src/index.ts';

const origin = 'https://relay.example';
const accountId = '0f8fad5b-d9cb-469f-a165-70867728950e';
const peerId = '11111111-2222-4333-8444-555555555555';
const addressId = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
const requestId = '22222222-3333-4444-8555-66666666aaaa';
const messageId = '33333333-4444-7555-8666-77777777bbbb';
const token = {token: 'T'.repeat(43), expiresAt: '2026-11-01T00:15:00.000Z', accountId};
const renewedToken = 'R'.repeat(43);
const secret = 'xyzSECRETbodytext';

async function withKey(body: (key: AgentKey) => Promise<void>): Promise<void> {
    const dir = await mkdtemp(join(tmpdir(), 'weave-agent-key-mailbox-'));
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
const addressView = (overrides: Record<string, unknown> = {}) => ({
    addressId, accountId, label: 'Main', isPublic: true, effectiveFrom: null, effectiveTo: null, directUri: null, ...overrides,
});
const requestSummary = (overrides: Record<string, unknown> = {}) => ({
    requestId, requesterAccountId: peerId, recipientAccountId: accountId, status: 'pending', generation: 2, ...overrides,
});
const receiptView = (overrides: Record<string, unknown> = {}) => ({
    messageId, senderAccountId: accountId, recipientAccountId: peerId, state: 'acknowledged',
    expiresAt: '2026-11-02T00:00:00Z', terminalAt: '2026-11-01T00:05:00Z', ...overrides,
});

test('mailbox_CreateAndListAddresses_SendsExactRequestsAndValidatesOwner', async () => withKey(async key => {
    const seen: Seen[] = [];
    const created = await createAddress(origin, key, token, {label: 'Desk', isPublic: true},
        relay(() => json(addressView({label: 'Desk'})), seen));
    assert.equal(created.address.addressId, addressId);
    assert.equal(seen[0]?.url, `${origin}/v1/addresses`);
    assert.equal(seen[0]?.init.method, 'POST');
    assert.deepEqual(JSON.parse(String(seen[0]?.init.body)), {label: 'Desk', isPublic: true});
    assert.equal((seen[0]?.init.headers as Record<string, string>).Authorization, 'DPoP ' + token.token);

    const listed = await listAddresses(origin, key, token, {limit: 5, afterCursor: 'cur-1', includeRevoked: true},
        relay(() => json({items: [addressView()], nextCursor: null}), seen));
    assert.equal(listed.items.length, 1);
    assert.equal(listed.nextCursor, null);
    assert.equal(seen[1]?.url, `${origin}/v1/addresses?limit=5&afterCursor=cur-1&includeRevoked=true`);
    assert.equal(seen[1]?.init.method, 'GET');

    await createAddress(origin, key, token, undefined, relay(() => json(addressView({isPublic: false})), seen));
    assert.deepEqual(JSON.parse(String(seen[2]?.init.body)), {});
}));

test('mailbox_ContactRequestsAndDecide_SendsExactBodyWithExplicitNullReply', async () => withKey(async key => {
    const seen: Seen[] = [];
    const listed = await listContactRequests(origin, key, token, {limit: 10, afterCursor: 'c2'},
        relay(() => json({items: [requestSummary()], nextCursor: 'c3'}), seen));
    assert.equal(listed.items[0]?.requestId, requestId);
    assert.equal(listed.nextCursor, 'c3');
    assert.equal(seen[0]?.url, `${origin}/v1/contacts/requests?limit=10&afterCursor=c2`);

    const decided = await decideContactRequest(origin, key, token, requestId,
        {requesterAccountId: peerId, expectedGeneration: '9007199254740991', status: 'accepted'},
        relay(() => json({request: requestSummary({status: 'accepted'}), generation: 2, isBlocked: false, isConnected: true}), seen));
    assert.equal(decided.relation.isConnected, true);
    assert.equal(seen[1]?.url, `${origin}/v1/contacts/requests/${requestId}/decision`);
    assert.equal(seen[1]?.init.method, 'POST');
    assert.deepEqual(JSON.parse(String(seen[1]?.init.body)), {
        requesterAccountId: peerId, expectedGeneration: 9007199254740991, status: 'accepted', reply: null,
    });
}));

test('mailbox_InboxAckAndReceipt_SendsExactRequestsAndValidatesIdentities', async () => withKey(async key => {
    const seen: Seen[] = [];
    const inbox = await listInbox(origin, key, token, {limit: 2},
        relay(() => json({items: [{senderAccountId: peerId, envelope: {payload: {messageId}}}], nextCursor: null, notices: [{kind: 'key'}]}), seen));
    assert.equal(inbox.items.length, 1);
    assert.equal(inbox.notices.length, 1);
    assert.equal(seen[0]?.url, `${origin}/v1/inbox?limit=2`);

    const acked = await ackMessage(origin, key, token, messageId, peerId,
        relay(() => json(receiptView({senderAccountId: peerId, recipientAccountId: accountId})), seen));
    assert.equal(acked.receipt.state, 'acknowledged');
    assert.equal(seen[1]?.url, `${origin}/v1/inbox/${messageId}/ack`);
    assert.equal(seen[1]?.init.method, 'POST');
    assert.deepEqual(JSON.parse(String(seen[1]?.init.body)), {senderAccountId: peerId});

    const receipt = await getReceipt(origin, key, token, messageId,
        relay(() => json(receiptView()), seen));
    assert.equal(receipt.receipt.state, 'acknowledged');
    assert.equal(seen[2]?.url, `${origin}/v1/outbox/${messageId}`);
    assert.equal(seen[2]?.init.method, 'GET');
}));

test('mailbox_InvalidInput_RefusedBeforeAnyRequest', async () => withKey(async key => {
    const seen: Seen[] = [];
    const options = relay(() => json({}), seen);
    for (const badLimit of [0, 11, 1.5, Number.NaN]) {
        await assert.rejects(listAddresses(origin, key, token, {limit: badLimit}, options), TypeError);
        await assert.rejects(listContactRequests(origin, key, token, {limit: badLimit}, options), TypeError);
        await assert.rejects(listInbox(origin, key, token, {limit: badLimit}, options), TypeError);
    }
    for (const badCursor of ['', 'x'.repeat(1025)])
        await assert.rejects(listInbox(origin, key, token, {afterCursor: badCursor}, options), TypeError);
    for (const badUuid of ['../keys', requestId.toUpperCase(), 'not-a-uuid']) {
        await assert.rejects(decideContactRequest(origin, key, token, badUuid,
            {requesterAccountId: peerId, expectedGeneration: 1, status: 'accepted'}, options), TypeError);
        await assert.rejects(ackMessage(origin, key, token, badUuid, peerId, options), TypeError);
        await assert.rejects(getReceipt(origin, key, token, badUuid, options), TypeError);
    }
    for (const badGen of [0, -1, 1.5, 9007199254740992, '0', '9007199254740992', '1.0', 'abc'] as (number | string)[])
        await assert.rejects(decideContactRequest(origin, key, token, requestId,
            {requesterAccountId: peerId, expectedGeneration: badGen, status: 'accepted'}, options), TypeError);
    for (const badAccount of ['', '   ', 'bad\naccount', 'x'.repeat(129)]) {
        await assert.rejects(decideContactRequest(origin, key, token, requestId,
            {requesterAccountId: badAccount, expectedGeneration: 1, status: 'accepted'}, options), TypeError);
        await assert.rejects(ackMessage(origin, key, token, messageId, badAccount, options), TypeError);
    }
    await assert.rejects(decideContactRequest(origin, key, token, requestId,
        {requesterAccountId: peerId, expectedGeneration: 1, status: 'approved' as 'accepted'}, options), TypeError);
    assert.equal(seen.length, 0, 'invalid input must never issue a request');
}));

test('mailbox_ErrorAndMismatchedResponses_NeverEchoBodyAndRejectIdentityDrift', async () => withKey(async key => {
    await assert.rejects(getReceipt(origin, key, token, messageId, relay(() => json({code: '<b>' + secret}, 409))),
        (error: unknown) => error instanceof WeaveHttpError && error.status === 409 && error.code === 'unexpected-error-code' && !error.message.includes('xyz'));
    await assert.rejects(createAddress(origin, key, token, {}, relay(() => new Response(secret, {status: 200}))),
        (error: unknown) => error instanceof WeaveHttpError && error.code === 'unexpected-response' && !error.message.includes('xyz'));
    await assert.rejects(createAddress(origin, key, token, {}, relay(() => json(addressView({accountId: peerId})))),
        (error: unknown) => error instanceof WeaveHttpError && error.code === 'unexpected-response');
    await assert.rejects(listAddresses(origin, key, token, undefined, relay(() => json({items: [addressView({accountId: peerId})], nextCursor: null}))),
        (error: unknown) => error instanceof WeaveHttpError && error.code === 'unexpected-response');
    await assert.rejects(listContactRequests(origin, key, token, undefined, relay(() => json({items: [requestSummary({generation: 0})], nextCursor: null}))),
        (error: unknown) => error instanceof WeaveHttpError && error.code === 'unexpected-response');
    await assert.rejects(decideContactRequest(origin, key, token, requestId,
        {requesterAccountId: peerId, expectedGeneration: 1, status: 'accepted'},
        relay(() => json({request: requestSummary({requestId: addressId}), generation: 1, isBlocked: false, isConnected: true}))),
        (error: unknown) => error instanceof WeaveHttpError && error.code === 'unexpected-response');
    await assert.rejects(listInbox(origin, key, token, undefined, relay(() => json({items: [], nextCursor: null}))),
        (error: unknown) => error instanceof WeaveHttpError && error.code === 'unexpected-response');
    await assert.rejects(ackMessage(origin, key, token, messageId, peerId,
        relay(() => json(receiptView({senderAccountId: accountId, recipientAccountId: peerId})))),
        (error: unknown) => error instanceof WeaveHttpError && error.code === 'unexpected-response');
    await assert.rejects(ackMessage(origin, key, token, messageId, peerId,
        relay(() => json(receiptView({messageId: addressId, senderAccountId: peerId, recipientAccountId: accountId})))),
        (error: unknown) => error instanceof WeaveHttpError && error.code === 'unexpected-response');
    await assert.rejects(getReceipt(origin, key, token, messageId,
        relay(() => json(receiptView({senderAccountId: peerId})))),
        (error: unknown) => error instanceof WeaveHttpError && error.code === 'unexpected-response');
    await assert.rejects(getReceipt(origin, key, token, messageId,
        relay(() => json(receiptView({state: 'read'})))),
        (error: unknown) => error instanceof WeaveHttpError && error.code === 'unexpected-response');
}));

test('mailbox_401RenewsTokenOnceAndReturnsRenewedToken', async () => withKey(async key => {
    const seen: Seen[] = [];
    let calls = 0;
    const options = relay(url => {
        if (url === `${origin}/v1/token`) return json({access_token: renewedToken, token_type: 'DPoP', expires_in: 900});
        calls += 1;
        return calls === 1 ? json({code: 'unauthenticated'}, 401) : json(receiptView());
    }, seen);
    const result = await getReceipt(origin, key, token, messageId, options);
    assert.equal(result.token.token, renewedToken);
    assert.equal(result.receipt.messageId, messageId);
    assert.deepEqual(seen.map(c => new URL(c.url).pathname), ['/v1/outbox/' + messageId, '/v1/token', '/v1/outbox/' + messageId]);
}));

test('mailbox_GetAddressGetContactRequestAndListOutbox_SendExactRequestsAndRejectDrift', async () => withKey(async key => {
    const seen: Seen[] = [];
    const addr = await getAddress(origin, key, token, addressId, undefined, relay(() => json(addressView()), seen));
    assert.equal(addr.address.addressId, addressId);
    assert.equal(seen[0]?.url, `${origin}/v1/addresses/${addressId}`);

    const addrRevoked = await getAddress(origin, key, token, addressId, {includeRevoked: true},
        relay(() => json(addressView({revokedAt: '2026-11-01T02:00:00Z'})), seen));
    assert.equal(addrRevoked.address.revokedAt, '2026-11-01T02:00:00Z');
    assert.equal(seen[1]?.url, `${origin}/v1/addresses/${addressId}?includeRevoked=true`);

    const req = await getContactRequest(origin, key, token, requestId, peerId, relay(() => json(requestSummary()), seen));
    assert.equal(req.request.requestId, requestId);
    assert.equal(seen[2]?.url, `${origin}/v1/contacts/requests/${requestId}?requesterAccountId=${peerId}`);

    const outbox = await listOutbox(origin, key, token, {limit: 4, afterCursor: 'cur-2'},
        relay(() => json({items: [receiptView()], nextCursor: 'cur-3'}), seen));
    assert.equal(outbox.items[0]?.messageId, messageId);
    assert.equal(outbox.nextCursor, 'cur-3');
    assert.equal(seen[3]?.url, `${origin}/v1/outbox?limit=4&afterCursor=cur-2`);

    const badSeen: Seen[] = [];
    const badOpts = relay(() => json({}), badSeen);
    for (const badUuid of ['../keys', addressId.toUpperCase(), 'not-a-uuid']) {
        await assert.rejects(getAddress(origin, key, token, badUuid, undefined, badOpts), TypeError);
        await assert.rejects(getContactRequest(origin, key, token, badUuid, peerId, badOpts), TypeError);
    }
    await assert.rejects(getAddress(origin, key, token, addressId, {includeRevoked: 'true' as unknown as boolean}, badOpts), TypeError);
    for (const badAccount of ['', '   ', 'bad\naccount', 'x'.repeat(129)])
        await assert.rejects(getContactRequest(origin, key, token, requestId, badAccount, badOpts), TypeError);
    for (const badLimit of [0, 11, 1.5])
        await assert.rejects(listOutbox(origin, key, token, {limit: badLimit}, badOpts), TypeError);
    assert.equal(badSeen.length, 0);

    for (const badCall of [
        () => getAddress(origin, key, token, addressId, undefined, relay(() => json(addressView({addressId: requestId})))),
        () => getAddress(origin, key, token, addressId, undefined, relay(() => json(addressView({accountId: peerId})))),
        () => getContactRequest(origin, key, token, requestId, peerId, relay(() => json(requestSummary({requestId: addressId})))),
        () => getContactRequest(origin, key, token, requestId, peerId, relay(() => json(requestSummary({requesterAccountId: addressId})))),
        () => getContactRequest(origin, key, token, requestId, peerId,
            relay(() => json(requestSummary({requesterAccountId: peerId, recipientAccountId: addressId})))),
        () => listOutbox(origin, key, token, undefined, relay(() => json({items: [receiptView({senderAccountId: peerId})], nextCursor: null}))),
        () => listOutbox(origin, key, token, undefined, relay(() => json({items: [receiptView({messageId: 'NOT-UUID'})], nextCursor: null}))),
        () => listOutbox(origin, key, token, undefined, relay(() => json({items: [receiptView({state: 'read'})], nextCursor: null}))),
    ]) {
        await assert.rejects(badCall, (error: unknown) => error instanceof WeaveHttpError && error.code === 'unexpected-response');
    }

    let calls = 0;
    const renewed = await listOutbox(origin, key, token, undefined, relay(url => {
        if (url === `${origin}/v1/token`) return json({access_token: renewedToken, token_type: 'DPoP', expires_in: 900});
        calls += 1;
        return calls === 1 ? json({code: 'unauthenticated'}, 401) : json({items: [receiptView()], nextCursor: null});
    }));
    assert.equal(renewed.token.token, renewedToken);
    assert.equal(renewed.items.length, 1);
}));
