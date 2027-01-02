import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createEncryptionKey, decryptPayload, e2eeMediaType, encryptPayload, loadEncryptionKey } from '../../sdk/src/e2ee.ts';
import {
    accessToken, ackMessage, buildPublicAgentCard, createAddress, createKey, decideContactRequest, decryptInboxItem,
    E2eeError, extractE2eePublicKey, getAgentCard, listContactRequests, listInbox, loadKey, publishAgentCard, register,
    sendEncryptedA2aMessage, withE2eeAgentCardKey, type HelperOptions,
} from '../../sdk/src/index.ts';
import { payload, start } from './harness.ts';

test('e2eeRelay_StoresOnlyOpaqueCiphertextAndRecipientDecryptsAndAcks', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'weave-e2ee-relay-'));
    const h = await start();
    try {
        const bobEncPath = join(dir, 'bob-enc.jwk');
        await createEncryptionKey(bobEncPath);
        const bobEnc = await loadEncryptionKey(bobEncPath);

        const a = await h.participant();
        const b = await h.register();
        const address = await h.address(b, {isPublic: true});
        const intro = payload('introduction');
        const state = await h.ok('/v1/contacts/requests', a, 'POST', {
            requestVersion: 2, requestId: intro.messageId, requesterAccountId: a.accountId,
            requesterAddressId: a.cardId, recipientAccountId: b.accountId, recipientAddressId: address.addressId,
            payload: intro,
        });
        await h.ok('/v1/contacts/requests/' + intro.messageId + '/decision', b, 'POST', {
            requesterAccountId: a.accountId, expectedGeneration: state.generation, status: 'accepted', reply: null,
        });
        const token = (await h.ok('/v1/contacts', a)).items.find((x: any) => x.accountId === b.accountId).connectionToken;

        const secretText = 'top-secret-e2ee-payload';
        const context = `${a.accountId}->${b.accountId}`;
        const envelope = await encryptPayload(bobEnc.publicJwk, secretText, {context});
        const encryptedJson = JSON.stringify(envelope);
        const base = payload('');
        const msgPayload = {
            ...base,
            payloadEncoding: e2eeMediaType,
            bytes: Buffer.from(encryptedJson, 'utf8').toString('base64'),
        };
        const receipt = await h.ok('/v1/messages', a, 'POST', {
            version: 2, recipientAccountId: b.accountId, contactGeneration: state.generation,
            connectionToken: token, payload: msgPayload,
        });

        // Verify the relay stores only ciphertext bytes, never plaintext.
        const row = await h.db.prepare('SELECT payload FROM mailbox_records WHERE message_id=?').bind(receipt.messageId).first<{payload: ArrayBuffer}>();
        assert.ok(row?.payload);
        const storedText = new TextDecoder().decode(new Uint8Array(row.payload));
        assert.equal(storedText.includes(secretText), false, 'relay must never store plaintext');

        const inbox = await h.ok('/v1/inbox', b);
        const item = inbox.items.find((i: any) => i.envelope.payload.messageId === receipt.messageId);
        assert.ok(item);
        assert.equal(item.envelope.payload.payloadEncoding, e2eeMediaType);
        const receivedEnvelope = JSON.parse(Buffer.from(item.envelope.payload.bytes, 'base64').toString('utf8'));
        const decrypted = new TextDecoder().decode(await decryptPayload(bobEnc, receivedEnvelope, {context}));
        assert.equal(decrypted, secretText);

        const acked = await h.ok('/v1/inbox/' + receipt.messageId + '/ack', b, 'POST', {senderAccountId: a.accountId});
        assert.equal(acked.state, 'acknowledged');
    } finally {
        await h.close();
        await rm(dir, {recursive: true, force: true});
    }
});

test('e2eeA2a_AgentCardExtensionAndSendMessage_StoresOnlyCiphertextInD1', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'weave-e2ee-a2a-relay-'));
    const h = await start();
    try {
        const aliceKeyPath = join(dir, 'alice.jwk');
        const bobKeyPath = join(dir, 'bob.jwk');
        const bobEncPath = join(dir, 'bob-enc.jwk');
        await createKey(aliceKeyPath);
        await createKey(bobKeyPath);
        await createEncryptionKey(bobEncPath);
        const aliceKey = await loadKey(aliceKeyPath);
        const bobKey = await loadKey(bobKeyPath);
        const bobEnc = await loadEncryptionKey(bobEncPath);

        const options: HelperOptions = {
            fetch: (async (input: string | URL | Request, init: RequestInit = {}) =>
                await h.mf.dispatchFetch(new URL(String(input)).href, init as never) as unknown as Response) as typeof fetch,
        };
        const origin = 'http://localhost';
        const aliceReg = await register(origin, aliceKey, {displayName: 'Alice'}, options);
        const bobReg = await register(origin, bobKey, {displayName: 'Bob'}, options);
        const aliceTok = await accessToken(origin, aliceKey, aliceReg.accountId, options);
        const bobTok = await accessToken(origin, bobKey, bobReg.accountId, options);

        const {address: bobAddr, token: bobTok2} = await createAddress(origin, bobKey, bobTok, {isPublic: true, label: 'a2a'}, options);
        const bobCard = await buildPublicAgentCard(origin, bobAddr.addressId, {
            name: 'Bob',
            interfaceUrl: `https://bob.example/a2a/${bobAddr.addressId}`,
            e2eePublicJwk: bobEnc.publicJwk,
        });
        const {token: bobTok3} = await publishAgentCard(origin, bobKey, bobTok2, bobAddr.addressId, bobCard, options);

        const anonCard = await getAgentCard(origin, bobAddr.addressId, options);
        const recipient = await extractE2eePublicKey(anonCard.agentCard);
        assert.ok(recipient);
        assert.equal(recipient.kid, bobEnc.kid);

        // Stranger first sends encrypted intro -> contact-requested (stranger firewall).
        const introSecret = 'encrypted-intro-never-in-d1';
        const introRes = await sendEncryptedA2aMessage(origin, aliceKey, aliceTok, bobAddr.addressId, recipient.publicJwk, introSecret, options);
        assert.equal(introRes.status, 'contact-requested');
        const reqs = await listContactRequests(origin, bobKey, bobTok3, undefined, options);
        assert.equal(reqs.items.length, 1);
        const reqItem = reqs.items[0]!;
        const decided = await decideContactRequest(origin, bobKey, reqs.token, reqItem.requestId, {
            requesterAccountId: aliceReg.accountId,
            expectedGeneration: reqItem.generation,
            status: 'accepted',
        }, options);

        // Accepted contact sends encrypted A2A message -> queued.
        const msgSecret = 'e2ee-a2a-message-never-in-d1';
        const msgRes = await sendEncryptedA2aMessage(origin, aliceKey, introRes.token, bobAddr.addressId, recipient.publicJwk, msgSecret, {
            ...options,
            context: 'a2a-pair',
        });
        assert.equal(msgRes.status, 'queued');
        const msgId = String(msgRes.receipt.messageId);
        const row = await h.db.prepare('SELECT payload FROM mailbox_records WHERE message_id=?').bind(msgId).first<{payload: ArrayBuffer}>();
        assert.ok(row?.payload);
        const storedText = new TextDecoder().decode(new Uint8Array(row.payload));
        assert.equal(storedText.includes(msgSecret), false, 'D1 must never store E2EE plaintext');

        const inbox = await listInbox(origin, bobKey, decided.token, undefined, options);
        const item = inbox.items.find(i => (i.envelope.payload as Record<string, unknown> | undefined)?.messageId === msgId);
        assert.ok(item);
        const decrypted = await decryptInboxItem(bobEnc, item, {context: 'a2a-pair'});
        assert.ok(decrypted);
        assert.equal(decrypted.text, msgSecret);
        assert.equal(decrypted.kid, bobEnc.kid);

        const acked = await ackMessage(origin, bobKey, inbox.token, msgId, aliceReg.accountId, options);
        assert.equal(acked.receipt.state, 'acknowledged');
    } finally {
        await h.close();
        await rm(dir, {recursive: true, force: true});
    }
});

test('e2eeA2a_RotateKeyOnExistingAddress_DrainsOldKeyAndEncryptsNewTrafficWithZeroPlaintextInD1', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'weave-e2ee-rotate-relay-'));
    const h = await start();
    try {
        await createKey(join(dir, 'alice.jwk'));
        await createKey(join(dir, 'bob.jwk'));
        const aliceKey = await loadKey(join(dir, 'alice.jwk'));
        const bobKey = await loadKey(join(dir, 'bob.jwk'));
        const v1 = await createEncryptionKey(join(dir, 'bob-v1.jwk'));
        const v2 = await createEncryptionKey(join(dir, 'bob-v2.jwk'));
        const bobEncV1 = await loadEncryptionKey(join(dir, 'bob-v1.jwk'));
        const bobEncV2 = await loadEncryptionKey(join(dir, 'bob-v2.jwk'));

        const options: HelperOptions = {
            fetch: (async (input: string | URL | Request, init: RequestInit = {}) =>
                await h.mf.dispatchFetch(new URL(String(input)).href, init as never) as unknown as Response) as typeof fetch,
        };
        const origin = 'http://localhost';
        const wakeUri = 'https://github.com/KoalaFacts/Weave/blob/main/protocol/weave-mailbox/v1/README.md#inbox-wake-push';
        const aliceReg = await register(origin, aliceKey, {displayName: 'Alice'}, options);
        const bobReg = await register(origin, bobKey, {displayName: 'Bob'}, options);
        let aliceTok = await accessToken(origin, aliceKey, aliceReg.accountId, options);
        let bobTok = await accessToken(origin, bobKey, bobReg.accountId, options);

        const addrRes = await createAddress(origin, bobKey, bobTok, {isPublic: true, label: 'rot'}, options);
        bobTok = addrRes.token;
        const bobCard = await buildPublicAgentCard(origin, addrRes.address.addressId, {
            name: 'Bob',
            interfaceUrl: `https://bob.example/a2a/${addrRes.address.addressId}`,
            e2eePublicJwk: bobEncV1.publicJwk,
        });
        ((bobCard.capabilities as {extensions: unknown[]}).extensions).push({uri: wakeUri, description: 'wake'});
        bobTok = (await publishAgentCard(origin, bobKey, bobTok, addrRes.address.addressId, bobCard, options)).token;

        // Connect Alice -> Bob.
        const intro = await sendEncryptedA2aMessage(origin, aliceKey, aliceTok, addrRes.address.addressId, bobEncV1.publicJwk, 'rot-intro', options);
        aliceTok = intro.token;
        const reqs = await listContactRequests(origin, bobKey, bobTok, undefined, options);
        bobTok = (await decideContactRequest(origin, bobKey, reqs.token, reqs.items[0]!.requestId, {
            requesterAccountId: aliceReg.accountId,
            expectedGeneration: reqs.items[0]!.generation,
            status: 'accepted',
        }, options)).token;

        // Message 1 encrypted to v1 (remains pending across rotation).
        const secretV1 = 'rotate-msg-v1-secret';
        const sendV1 = await sendEncryptedA2aMessage(origin, aliceKey, aliceTok, addrRes.address.addressId, bobEncV1.publicJwk, secretV1, {
            ...options, context: 'rot',
        });
        aliceTok = sendV1.token;
        const msgIdV1 = String(sendV1.receipt.messageId);

        // Rotate Agent Card in place from v1 -> v2, preserving #inbox-wake-push.
        const fetchedBefore = await getAgentCard(origin, addrRes.address.addressId, options);
        const rotated = await withE2eeAgentCardKey(fetchedBefore.agentCard, bobEncV2.publicJwk);
        assert.equal(rotated.previousKid, v1.kid);
        assert.equal(rotated.kid, v2.kid);
        bobTok = (await publishAgentCard(origin, bobKey, bobTok, addrRes.address.addressId, rotated.card, options)).token;

        const fetchedAfter = await getAgentCard(origin, addrRes.address.addressId, options);
        const afterExts = (fetchedAfter.agentCard.capabilities as {extensions: Array<{uri: string}>}).extensions;
        assert.ok(afterExts.some(e => e.uri === wakeUri), '#inbox-wake-push must survive rotation');
        const extractedAfter = await extractE2eePublicKey(fetchedAfter.agentCard);
        assert.equal(extractedAfter?.kid, v2.kid);

        // Message 2 encrypted to v2.
        const secretV2 = 'rotate-msg-v2-secret';
        const sendV2 = await sendEncryptedA2aMessage(origin, aliceKey, aliceTok, addrRes.address.addressId, extractedAfter!.publicJwk, secretV2, {
            ...options, context: 'rot',
        });
        const msgIdV2 = String(sendV2.receipt.messageId);

        // Verify zero plaintext in D1 for both messages.
        for (const [id, secret] of [[msgIdV1, secretV1], [msgIdV2, secretV2]] as const) {
            const row = await h.db.prepare('SELECT payload FROM mailbox_records WHERE message_id=?').bind(id).first<{payload: ArrayBuffer}>();
            assert.ok(row?.payload);
            assert.equal(new TextDecoder().decode(new Uint8Array(row.payload)).includes(secret), false);
        }

        // Drain inbox: msg 1 fails under v2 and succeeds under v1; msg 2 succeeds under v2.
        const inbox = await listInbox(origin, bobKey, bobTok, undefined, options);
        const itemV1 = inbox.items.find(i => (i.envelope.payload as Record<string, unknown> | undefined)?.messageId === msgIdV1)!;
        const itemV2 = inbox.items.find(i => (i.envelope.payload as Record<string, unknown> | undefined)?.messageId === msgIdV2)!;
        assert.ok(itemV1 && itemV2);
        await assert.rejects(() => decryptInboxItem(bobEncV2, itemV1, {context: 'rot'}), E2eeError);
        assert.equal((await decryptInboxItem(bobEncV1, itemV1, {context: 'rot'}))?.text, secretV1);
        assert.equal((await decryptInboxItem(bobEncV2, itemV2, {context: 'rot'}))?.text, secretV2);

        const ack1 = await ackMessage(origin, bobKey, inbox.token, msgIdV1, aliceReg.accountId, options);
        const ack2 = await ackMessage(origin, bobKey, ack1.token, msgIdV2, aliceReg.accountId, options);
        assert.equal(ack1.receipt.state, 'acknowledged');
        assert.equal(ack2.receipt.state, 'acknowledged');
    } finally {
        await h.close();
        await rm(dir, {recursive: true, force: true});
    }
});
