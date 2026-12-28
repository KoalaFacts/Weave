// Drives two independent agents end-to-end with typescript/agent-key mailbox helpers against the real Worker in Miniflare.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { start } from './harness.ts';
import {
    A2aRpcError, accessToken, ackMessage, cancelBindingRequest, createAddress, createKey, decideContactRequest, getAddress,
    getBindingRequest, getChannel, getContact, getContactRequest, getPublicAddress, getReceipt, listAddresses,
    listContactRequests, listContacts, listDirectory, listInbox, listOutbox, loadKey, publishAgentCard, register,
    removeContact, requestBinding, revokeAddress, sendA2aMessage, setContactBlock, watchInbox, WeaveHttpError, type HelperOptions,
} from '../../agent-key/src/index.ts';

const origin = 'http://localhost';

test('helperMailbox_TwoIndependentAgents_FullExchangeAndNegativeBoundaries', async () => {
    const h = await start();
    const dir = await mkdtemp(join(tmpdir(), 'weave-agent-key-pair-'));
    try {
        const options: HelperOptions = {fetch: (async (input: string | URL | Request, init: RequestInit = {}) =>
            await h.mf.dispatchFetch(String(input), init as never) as unknown as Response) as typeof fetch};
        await createKey(join(dir, 'alice.jwk'));
        await createKey(join(dir, 'bob.jwk'));
        const aliceKey = await loadKey(join(dir, 'alice.jwk'));
        const bobKey = await loadKey(join(dir, 'bob.jwk'));

        const alice = await register(origin, aliceKey, {displayName: 'Alice'}, options);
        const bob = await register(origin, bobKey, {displayName: 'Bob'}, options);
        let aliceToken = await accessToken(origin, aliceKey, alice.accountId, options);
        let bobToken = await accessToken(origin, bobKey, bob.accountId, options);

        // Bob publishes a public address and confirms it via listAddresses.
        const created = await createAddress(origin, bobKey, bobToken, {isPublic: true, label: 'Bob public'}, options);
        bobToken = created.token;
        assert.equal(created.address.isPublic, true);
        assert.equal(created.address.accountId, bob.accountId);
        const bobAddresses = await listAddresses(origin, bobKey, bobToken, {limit: 5}, options);
        bobToken = bobAddresses.token;
        assert.deepEqual(bobAddresses.items.map(a => a.addressId), [created.address.addressId]);

        // Alice sends an A2A message to Bob's public address; as a stranger it creates a pending contact request.
        const intro = await sendA2aMessage(origin, aliceKey, aliceToken, created.address.addressId, {text: 'Hi Bob'}, options);
        aliceToken = intro.token;
        assert.equal(intro.status, 'contact-requested');

        // Bob lists contact requests and accepts Alice's request at its exact generation.
        const requests = await listContactRequests(origin, bobKey, bobToken, {limit: 10}, options);
        bobToken = requests.token;
        const req = requests.items.find(r => r.requesterAccountId === alice.accountId);
        assert.ok(req !== undefined, 'Bob must see Alice contact request');
        assert.equal(req.status, 'pending');

        // Stale generation is refused with 409 conflict.
        await assert.rejects(
            decideContactRequest(origin, bobKey, bobToken, req.requestId,
                {requesterAccountId: alice.accountId, expectedGeneration: req.generation + 1, status: 'accepted'}, options),
            (error: unknown) => error instanceof WeaveHttpError && error.status === 409 && error.code === 'conflict');

        const decided = await decideContactRequest(origin, bobKey, bobToken, req.requestId,
            {requesterAccountId: alice.accountId, expectedGeneration: req.generation, status: 'accepted'}, options);
        bobToken = decided.token;
        assert.equal(decided.relation.isConnected, true);
        assert.equal(decided.relation.request.status, 'accepted');

        // Alice sends a message now that they are connected.
        const sent = await sendA2aMessage(origin, aliceKey, aliceToken, created.address.addressId, {text: 'ping from alice'}, options);
        aliceToken = sent.token;
        assert.equal(sent.status, 'queued');
        const sentId = String(sent.receipt.messageId);

        // Bob reads inbox twice: reading must never ACK.
        const firstRead = await listInbox(origin, bobKey, bobToken, {limit: 10}, options);
        bobToken = firstRead.token;
        const secondRead = await listInbox(origin, bobKey, bobToken, {limit: 10}, options);
        bobToken = secondRead.token;
        const envelopeMessageId = (item: {envelope: Record<string, unknown>}) =>
            (item.envelope.payload as {messageId?: string} | undefined)?.messageId;
        assert.ok(firstRead.items.some(item => envelopeMessageId(item) === sentId));
        assert.ok(secondRead.items.some(item => envelopeMessageId(item) === sentId));

        // Wrong senderAccountId on ACK is refused with 404 unavailable.
        await assert.rejects(ackMessage(origin, bobKey, bobToken, sentId, bob.accountId, options),
            (error: unknown) => error instanceof WeaveHttpError && error.status === 404 && error.code === 'unavailable');

        // Bob ACKs Alice's message; it leaves Bob's pending inbox.
        const acked = await ackMessage(origin, bobKey, bobToken, sentId, alice.accountId, options);
        bobToken = acked.token;
        assert.equal(acked.receipt.state, 'acknowledged');
        assert.notEqual(acked.receipt.terminalAt, null);
        const afterAck = await listInbox(origin, bobKey, bobToken, {limit: 10}, options);
        assert.ok(!afterAck.items.some(item => envelopeMessageId(item) === sentId));

        // Alice reads her outbox receipt and confirms acknowledged state.
        const aliceReceipt = await getReceipt(origin, aliceKey, aliceToken, sentId, options);
        assert.equal(aliceReceipt.receipt.state, 'acknowledged');
        assert.notEqual(aliceReceipt.receipt.terminalAt, null);

        // Unknown receipt UUID is refused with 404 unavailable.
        await assert.rejects(getReceipt(origin, aliceKey, aliceToken, randomUUID(), options),
            (error: unknown) => error instanceof WeaveHttpError && error.status === 404 && error.code === 'unavailable');
    } finally { await rm(dir, {recursive: true, force: true}); await h.close(); }
});

test('helperContacts_DirectoryBlockUnblockRemoveAndRevokeAddress_EnforcedEndToEnd', async () => {
    const h = await start();
    const dir = await mkdtemp(join(tmpdir(), 'weave-agent-key-safety-'));
    try {
        const options: HelperOptions = {fetch: (async (input: string | URL | Request, init: RequestInit = {}) =>
            await h.mf.dispatchFetch(String(input), init as never) as unknown as Response) as typeof fetch};
        await createKey(join(dir, 'alice.jwk'));
        await createKey(join(dir, 'bob.jwk'));
        const aliceKey = await loadKey(join(dir, 'alice.jwk'));
        const bobKey = await loadKey(join(dir, 'bob.jwk'));
        const alice = await register(origin, aliceKey, {displayName: 'Alice'}, options);
        const bob = await register(origin, bobKey, {displayName: 'Bob'}, options);
        let aliceToken = await accessToken(origin, aliceKey, alice.accountId, options);
        let bobToken = await accessToken(origin, bobKey, bob.accountId, options);

        // 1. Bob creates a searchable public address; Alice discovers it anonymously.
        const created = await createAddress(origin, bobKey, bobToken, {isPublic: true, label: 'Bob searchable'}, options);
        bobToken = created.token;
        const found = await listDirectory(origin, {q: 'searchable'}, options);
        const entry = found.items.find(item => item.addressId === created.address.addressId);
        assert.ok(entry !== undefined, 'Alice must discover Bob public address anonymously');
        assert.equal(entry.a2aInterface.url, `${origin}/a2a/${created.address.addressId}`);

        // 2. Connect Alice and Bob and verify message delivery works.
        const intro = await sendA2aMessage(origin, aliceKey, aliceToken, created.address.addressId, {text: 'Hi Bob'}, options);
        aliceToken = intro.token;
        assert.equal(intro.status, 'contact-requested');
        const reqs = await listContactRequests(origin, bobKey, bobToken, {limit: 10}, options);
        bobToken = reqs.token;
        const req = reqs.items.find(r => r.requesterAccountId === alice.accountId)!;
        bobToken = (await decideContactRequest(origin, bobKey, bobToken, req.requestId,
            {requesterAccountId: alice.accountId, expectedGeneration: req.generation, status: 'accepted'}, options)).token;
        const sent = await sendA2aMessage(origin, aliceKey, aliceToken, created.address.addressId, {text: 'hello'}, options);
        aliceToken = sent.token;
        assert.equal(sent.status, 'queued');

        // 3. Read channel and block Alice; Alice's next A2A send is refused as unavailable.
        const ch = await getChannel(origin, bobKey, bobToken, alice.accountId, options);
        bobToken = ch.token;
        assert.equal(ch.channel.isBlockedByAccount, false);
        assert.equal(ch.channel.isBlockedByPeer, false);
        const blocked = await setContactBlock(origin, bobKey, bobToken, alice.accountId, ch.channel.generation, true, options);
        bobToken = blocked.token;
        assert.equal(blocked.channel.isBlockedByAccount, true);
        assert.ok(blocked.channel.generation > ch.channel.generation);
        await assert.rejects(sendA2aMessage(origin, aliceKey, aliceToken, created.address.addressId, {text: 'blocked'}, options),
            (error: unknown) => error instanceof A2aRpcError && error.code === 'unavailable');

        // 4. Unblock advances generation without reconnecting; fresh contact allows reconnect.
        const unblocked = await setContactBlock(origin, bobKey, bobToken, alice.accountId, blocked.channel.generation, false, options);
        bobToken = unblocked.token;
        assert.equal(unblocked.channel.isBlockedByAccount, false);
        assert.ok(unblocked.channel.generation > blocked.channel.generation);

        const fresh = await sendA2aMessage(origin, aliceKey, aliceToken, created.address.addressId, {text: 'reconnect'}, options);
        aliceToken = fresh.token;
        assert.equal(fresh.status, 'contact-requested');
        const reqs2 = await listContactRequests(origin, bobKey, bobToken, {limit: 10}, options);
        bobToken = reqs2.token;
        const req2 = reqs2.items.find(r => r.requesterAccountId === alice.accountId && r.status === 'pending')!;
        bobToken = (await decideContactRequest(origin, bobKey, bobToken, req2.requestId,
            {requesterAccountId: alice.accountId, expectedGeneration: req2.generation, status: 'accepted'}, options)).token;

        // 5. Remove contact ends delivery until a new accepted request.
        const removed = await removeContact(origin, bobKey, bobToken, alice.accountId, options);
        bobToken = removed.token;
        assert.equal(removed.removed, true);
        const afterRemove = await sendA2aMessage(origin, aliceKey, aliceToken, created.address.addressId, {text: 'after remove'}, options);
        assert.equal(afterRemove.status, 'contact-requested');

        // 6. Revoke address removes it from directory; repeat revoke returns 404 unavailable.
        const revoked = await revokeAddress(origin, bobKey, bobToken, created.address.addressId, options);
        bobToken = revoked.token;
        assert.equal(revoked.revoked, true);
        const afterRevoke = await listDirectory(origin, {q: 'searchable'}, options);
        assert.ok(!afterRevoke.items.some(item => item.addressId === created.address.addressId));
        await assert.rejects(revokeAddress(origin, bobKey, bobToken, created.address.addressId, options),
            (error: unknown) => error instanceof WeaveHttpError && error.status === 404 && error.code === 'unavailable');
    } finally { await rm(dir, {recursive: true, force: true}); await h.close(); }
});

test('helperReadsAndBinding_SingleItemReadsOutboxAndBindingCancel_EnforcedEndToEnd', async () => {
    const h = await start();
    const dir = await mkdtemp(join(tmpdir(), 'weave-agent-key-reads-'));
    try {
        const options: HelperOptions = {fetch: (async (input: string | URL | Request, init: RequestInit = {}) =>
            await h.mf.dispatchFetch(String(input), init as never) as unknown as Response) as typeof fetch};
        await createKey(join(dir, 'alice.jwk'));
        await createKey(join(dir, 'bob.jwk'));
        const aliceKey = await loadKey(join(dir, 'alice.jwk'));
        const bobKey = await loadKey(join(dir, 'bob.jwk'));
        const alice = await register(origin, aliceKey, {displayName: 'Alice'}, options);
        const bob = await register(origin, bobKey, {displayName: 'Bob'}, options);
        let aliceToken = await accessToken(origin, aliceKey, alice.accountId, options);
        let bobToken = await accessToken(origin, bobKey, bob.accountId, options);

        // 1. Binding request status and cancel lifecycle + cross-agent isolation.
        const asked = await requestBinding(origin, aliceKey, aliceToken, 'github:123456', options);
        aliceToken = asked.token;
        const readPending = await getBindingRequest(origin, aliceKey, aliceToken, asked.request.requestId, options);
        aliceToken = readPending.token;
        assert.equal(readPending.request.status, 'pending');
        assert.equal(readPending.request.kid, aliceKey.kid);
        assert.equal(readPending.request.decidedAt, null);
        await assert.rejects(getBindingRequest(origin, bobKey, bobToken, asked.request.requestId, options),
            (error: unknown) => error instanceof WeaveHttpError && error.status === 404 && error.code === 'unavailable');
        const cancelled = await cancelBindingRequest(origin, aliceKey, aliceToken, asked.request.requestId, options);
        aliceToken = cancelled.token;
        assert.equal(cancelled.request.status, 'cancelled');
        assert.notEqual(cancelled.request.decidedAt, null);
        const cancelledAgain = await cancelBindingRequest(origin, aliceKey, aliceToken, asked.request.requestId, options);
        aliceToken = cancelledAgain.token;
        assert.equal(cancelledAgain.request.status, 'cancelled');
        assert.equal(cancelledAgain.request.decidedAt, cancelled.request.decidedAt);

        // 2. Single-address read including revoked history.
        const created = await createAddress(origin, bobKey, bobToken, {isPublic: true, label: 'Bob desk'}, options);
        bobToken = created.token;
        const liveAddr = await getAddress(origin, bobKey, bobToken, created.address.addressId, undefined, options);
        bobToken = liveAddr.token;
        assert.equal(liveAddr.address.addressId, created.address.addressId);

        // 3. Single contact-request read by requester & recipient, refused for wrong requester.
        const intro = await sendA2aMessage(origin, aliceKey, aliceToken, created.address.addressId, {text: 'Hi Bob'}, options);
        aliceToken = intro.token;
        const reqs = await listContactRequests(origin, bobKey, bobToken, {limit: 10}, options);
        bobToken = reqs.token;
        const req = reqs.items.find(r => r.requesterAccountId === alice.accountId)!;
        const aliceReq = await getContactRequest(origin, aliceKey, aliceToken, req.requestId, alice.accountId, options);
        aliceToken = aliceReq.token;
        assert.equal(aliceReq.request.status, 'pending');
        const bobReq = await getContactRequest(origin, bobKey, bobToken, req.requestId, alice.accountId, options);
        bobToken = bobReq.token;
        assert.equal(bobReq.request.requestId, req.requestId);
        await assert.rejects(getContactRequest(origin, bobKey, bobToken, req.requestId, bob.accountId, options),
            (error: unknown) => error instanceof WeaveHttpError && error.status === 404 && error.code === 'unavailable');

        // 4. Outbox listing before and after recipient ACK.
        bobToken = (await decideContactRequest(origin, bobKey, bobToken, req.requestId,
            {requesterAccountId: alice.accountId, expectedGeneration: req.generation, status: 'accepted'}, options)).token;
        const sent = await sendA2aMessage(origin, aliceKey, aliceToken, created.address.addressId, {text: 'ping'}, options);
        aliceToken = sent.token;
        const sentId = String(sent.receipt.messageId);
        const beforeAck = await listOutbox(origin, aliceKey, aliceToken, {limit: 10}, options);
        aliceToken = beforeAck.token;
        assert.equal(beforeAck.items.find(item => item.messageId === sentId)?.state, 'pending');
        bobToken = (await ackMessage(origin, bobKey, bobToken, sentId, alice.accountId, options)).token;
        const afterAck = await listOutbox(origin, aliceKey, aliceToken, {limit: 10}, options);
        aliceToken = afterAck.token;
        assert.equal(afterAck.items.find(item => item.messageId === sentId)?.state, 'acknowledged');

        // 5. Revoked address hidden by default, visible with includeRevoked.
        bobToken = (await revokeAddress(origin, bobKey, bobToken, created.address.addressId, options)).token;
        await assert.rejects(getAddress(origin, bobKey, bobToken, created.address.addressId, undefined, options),
            (error: unknown) => error instanceof WeaveHttpError && error.status === 404 && error.code === 'unavailable');
        const historical = await getAddress(origin, bobKey, bobToken, created.address.addressId, {includeRevoked: true}, options);
        assert.equal(historical.address.addressId, created.address.addressId);
        assert.notEqual(historical.address.revokedAt, null);
    } finally { await rm(dir, {recursive: true, force: true}); await h.close(); }
});

test('helperDirectoryLookupAndOwnedContacts_ExactLookupListAndCanSend_EnforcedEndToEnd', async () => {
    const h = await start();
    const dir = await mkdtemp(join(tmpdir(), 'weave-agent-key-contacts-'));
    try {
        const options: HelperOptions = {fetch: (async (input: string | URL | Request, init: RequestInit = {}) =>
            await h.mf.dispatchFetch(String(input), init as never) as unknown as Response) as typeof fetch};
        await createKey(join(dir, 'alice.jwk'));
        await createKey(join(dir, 'bob.jwk'));
        const aliceKey = await loadKey(join(dir, 'alice.jwk'));
        const bobKey = await loadKey(join(dir, 'bob.jwk'));
        const alice = await register(origin, aliceKey, {displayName: 'Alice'}, options);
        const bob = await register(origin, bobKey, {displayName: 'Bob'}, options);
        let aliceToken = await accessToken(origin, aliceKey, alice.accountId, options);
        let bobToken = await accessToken(origin, bobKey, bob.accountId, options);

        // 1. Bob creates a public address with Agent Card and an unlisted address.
        const pub = await createAddress(origin, bobKey, bobToken, {isPublic: true, label: 'Bob public'}, options);
        bobToken = pub.token;
        const card = {name: 'Bob Card', description: 'Lookup test.', version: '1.0.0',
            supportedInterfaces: [{url: `https://bob.example/a2a`, protocolBinding: 'JSONRPC', protocolVersion: '1.0'}],
            skills: [{id: 's', name: 'S', description: 'D', tags: []}],
            defaultInputModes: ['text/plain'], defaultOutputModes: ['text/plain'], capabilities: {}};
        bobToken = (await publishAgentCard(origin, bobKey, bobToken, pub.address.addressId, card, options)).token;
        const priv = await createAddress(origin, bobKey, bobToken, {isPublic: false, label: 'Bob private'}, options);
        bobToken = priv.token;

        // 2. Anonymous exact lookup finds public address + a2aInterface + card, hides unlisted address.
        const found = await getPublicAddress(origin, pub.address.addressId, options);
        assert.equal(found.address.addressId, pub.address.addressId);
        assert.equal(found.address.a2aInterface.url, `${origin}/a2a/${pub.address.addressId}`);
        assert.equal((found.address.agentCard as {name?: string} | undefined)?.name, 'Bob Card');
        await assert.rejects(getPublicAddress(origin, priv.address.addressId, options),
            (error: unknown) => error instanceof WeaveHttpError && error.status === 404 && error.code === 'unavailable');

        // 3. Before acceptance, owned contacts list is empty and single read is 404.
        const emptyContacts = await listContacts(origin, aliceKey, aliceToken, {limit: 10}, options);
        aliceToken = emptyContacts.token;
        assert.deepEqual(emptyContacts.items, []);
        await assert.rejects(getContact(origin, aliceKey, aliceToken, bob.accountId, options),
            (error: unknown) => error instanceof WeaveHttpError && error.status === 404 && error.code === 'unavailable');

        // 4. After connection, both list and single reads show canSend: true and matching connectionToken.
        aliceToken = (await sendA2aMessage(origin, aliceKey, aliceToken, pub.address.addressId, {text: 'Hi Bob'}, options)).token;
        const reqs = await listContactRequests(origin, bobKey, bobToken, {limit: 10}, options);
        bobToken = reqs.token;
        const req = reqs.items.find(r => r.requesterAccountId === alice.accountId)!;
        bobToken = (await decideContactRequest(origin, bobKey, bobToken, req.requestId,
            {requesterAccountId: alice.accountId, expectedGeneration: req.generation, status: 'accepted'}, options)).token;

        const aliceList = await listContacts(origin, aliceKey, aliceToken, {limit: 10}, options);
        aliceToken = aliceList.token;
        const aliceContact = await getContact(origin, aliceKey, aliceToken, bob.accountId, options);
        aliceToken = aliceContact.token;
        const bobContact = await getContact(origin, bobKey, bobToken, alice.accountId, options);
        bobToken = bobContact.token;
        assert.equal(aliceList.items.length, 1);
        assert.equal(aliceContact.contact.canSend, true);
        assert.equal(bobContact.contact.canSend, true);
        assert.equal(aliceContact.contact.connectionToken, bobContact.contact.connectionToken);

        // 5. After Bob blocks Alice, Alice's contact reports canSend: false; after Bob removes contact, Bob's list omits Alice.
        const ch = await getChannel(origin, bobKey, bobToken, alice.accountId, options);
        bobToken = ch.token;
        bobToken = (await setContactBlock(origin, bobKey, bobToken, alice.accountId, ch.channel.generation, true, options)).token;
        const aliceBlocked = await getContact(origin, aliceKey, aliceToken, bob.accountId, options);
        assert.equal(aliceBlocked.contact.canSend, false);
        bobToken = (await removeContact(origin, bobKey, bobToken, alice.accountId, options)).token;
        const bobAfter = await listContacts(origin, bobKey, bobToken, {limit: 10}, options);
        bobToken = bobAfter.token;
        assert.ok(!bobAfter.items.some(item => item.accountId === alice.accountId));
        await assert.rejects(getContact(origin, bobKey, bobToken, alice.accountId, options),
            (error: unknown) => error instanceof WeaveHttpError && error.status === 404 && error.code === 'unavailable');
    } finally { await rm(dir, {recursive: true, force: true}); await h.close(); }
});

test('helperWatchInbox_StreamsPendingWithoutAckAndStopsAfterAck_EnforcedEndToEnd', async () => {
    const h = await start();
    const dir = await mkdtemp(join(tmpdir(), 'weave-agent-key-sse-'));
    try {
        const options: HelperOptions = {fetch: (async (input: string | URL | Request, init: RequestInit = {}) =>
            await h.mf.dispatchFetch(String(input), init as never) as unknown as Response) as typeof fetch};
        await createKey(join(dir, 'alice.jwk'));
        await createKey(join(dir, 'bob.jwk'));
        const aliceKey = await loadKey(join(dir, 'alice.jwk'));
        const bobKey = await loadKey(join(dir, 'bob.jwk'));
        const alice = await register(origin, aliceKey, {displayName: 'Alice'}, options);
        const bob = await register(origin, bobKey, {displayName: 'Bob'}, options);
        let aliceToken = await accessToken(origin, aliceKey, alice.accountId, options);
        let bobToken = await accessToken(origin, bobKey, bob.accountId, options);

        const pub = await createAddress(origin, bobKey, bobToken, {isPublic: true, label: 'Bob SSE'}, options);
        bobToken = pub.token;
        const intro = await sendA2aMessage(origin, aliceKey, aliceToken, pub.address.addressId, {text: 'Hi Bob'}, options);
        aliceToken = intro.token;
        const reqs = await listContactRequests(origin, bobKey, bobToken, {limit: 10}, options);
        bobToken = reqs.token;
        const req = reqs.items.find(r => r.requesterAccountId === alice.accountId)!;
        bobToken = (await decideContactRequest(origin, bobKey, bobToken, req.requestId,
            {requesterAccountId: alice.accountId, expectedGeneration: req.generation, status: 'accepted'}, options)).token;
        const sent = await sendA2aMessage(origin, aliceKey, aliceToken, pub.address.addressId, {text: 'stream me'}, options);
        aliceToken = sent.token;
        const sentId = String(sent.receipt.messageId);
        const introId = String((intro.receipt.request as {requestMessageId?: string} | undefined)?.requestMessageId ?? req.requestId);

        // First stream with maxEvents: 1 receives the pending message immediately without ACKing.
        // Acknowledge the contact-request introduction first so sentId is the sole pending message.
        bobToken = (await ackMessage(origin, bobKey, bobToken, introId, alice.accountId, options)).token;
        const first = await watchInbox(origin, bobKey, bobToken, {maxEvents: 1}, options);
        bobToken = first.token;
        assert.equal(first.items.length, 1);
        assert.equal(first.items[0]!.id, sentId);
        assert.equal(first.items[0]!.event, 'message');
        assert.equal(first.items[0]!.item.senderAccountId, alice.accountId);

        // listInbox still shows the pending message, and a second watchInbox replays it before ACK.
        const pendingInbox = await listInbox(origin, bobKey, bobToken, {limit: 10}, options);
        bobToken = pendingInbox.token;
        assert.ok(pendingInbox.items.some(item => (item.envelope.payload as {messageId?: string} | undefined)?.messageId === sentId));
        const second = await watchInbox(origin, bobKey, bobToken, {maxEvents: 1}, options);
        bobToken = second.token;
        assert.equal(second.items.length, 1);
        assert.equal(second.items[0]!.id, sentId);

        // Alice sees nothing in her own inbox stream (account isolation).
        const aliceStream = await watchInbox(origin, aliceKey, aliceToken, undefined, options);
        assert.deepEqual(aliceStream.items, []);

        // After Bob ACKs, inbox is empty and watchInbox finishes with no message events.
        bobToken = (await ackMessage(origin, bobKey, bobToken, sentId, alice.accountId, options)).token;
        const emptyInbox = await listInbox(origin, bobKey, bobToken, {limit: 10}, options);
        bobToken = emptyInbox.token;
        assert.deepEqual(emptyInbox.items, []);
        const afterAck = await watchInbox(origin, bobKey, bobToken, undefined, options);
        assert.deepEqual(afterAck.items, []);
    } finally { await rm(dir, {recursive: true, force: true}); await h.close(); }
});
