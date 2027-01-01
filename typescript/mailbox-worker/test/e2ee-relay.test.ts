import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createEncryptionKey, decryptPayload, e2eeMediaType, encryptPayload, loadEncryptionKey } from '../../agent-key/src/e2ee.ts';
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
