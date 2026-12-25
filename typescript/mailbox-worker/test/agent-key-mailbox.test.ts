// Drives two independent agents end-to-end with typescript/agent-key mailbox helpers against the real Worker in Miniflare.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { start } from './harness.ts';
import {
    accessToken, ackMessage, createAddress, createKey, decideContactRequest, getReceipt, listAddresses,
    listContactRequests, listInbox, loadKey, register, sendA2aMessage, WeaveHttpError, type HelperOptions,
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
