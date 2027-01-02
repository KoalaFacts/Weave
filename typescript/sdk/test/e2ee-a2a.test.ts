import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
    buildE2eeAgentCardExtension, buildPublicAgentCard, createEncryptionKey, createKey, decryptInboxItem,
    E2eeError, e2eeExtensionUri, e2eeMediaType, encryptPayload, extractE2eePublicKey, extractInboxE2eeEnvelope,
    loadEncryptionKey, loadKey, sendEncryptedA2aMessage, withE2eeAgentCardKey, type AccessToken, type HelperOptions,
} from '../src/index.ts';

const addressId = '11111111-2222-4333-8444-55555555aaaa';
const accountId = '0f8fad5b-d9cb-469f-a165-70867728950e';
const dummyToken: AccessToken = {token: 'T'.repeat(43), expiresAt: '2099-01-01T00:00:00Z', accountId};

test('e2eeA2a_BuildAndExtractExtension_VerifiesThumbprintAndFailsClosed', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'weave-e2ee-a2a-'));
    try {
        const encPath = join(dir, 'bob-enc.jwk');
        const created = await createEncryptionKey(encPath);
        const card = await buildPublicAgentCard('https://relay.example', addressId, {
            name: 'Bob',
            e2eePublicJwk: created.publicJwk,
        });
        assert.deepEqual(card.supportedInterfaces, [{
            url: `https://relay.example/a2a/${addressId}`,
            protocolBinding: 'JSONRPC',
            protocolVersion: '1.0',
        }]);
        assert.deepEqual(card.defaultInputModes, ['text/plain', e2eeMediaType]);
        const extracted = await extractE2eePublicKey(card);
        assert.deepEqual(extracted, {kid: created.kid, publicJwk: created.publicJwk});

        // Absent extension returns null.
        const plainCard = await buildPublicAgentCard('https://relay.example', addressId, {name: 'Plain'});
        assert.equal(await extractE2eePublicKey(plainCard), null);

        // Tampered kid fails closed.
        const badKidCard = structuredClone(card);
        const ext = ((badKidCard.capabilities as {extensions: Array<{params: Record<string, unknown>}>}).extensions)[0]!;
        ext.params.kid = 'A'.repeat(43);
        await assert.rejects(() => extractE2eePublicKey(badKidCard), E2eeError);

        // Duplicate extension fails closed.
        const dupCard = structuredClone(card);
        const exts = (dupCard.capabilities as {extensions: unknown[]}).extensions;
        exts.push(await buildE2eeAgentCardExtension(created.publicJwk));
        await assert.rejects(() => extractE2eePublicKey(dupCard), E2eeError);

        // Extra field in publicJwk fails closed.
        const extraFieldCard = structuredClone(card);
        const ext2 = ((extraFieldCard.capabilities as {extensions: Array<{params: {publicJwk: Record<string, unknown>}}>}).extensions)[0]!;
        ext2.params.publicJwk.d = 'nope';
        await assert.rejects(() => extractE2eePublicKey(extraFieldCard), E2eeError);

        // Plain HTTP origin without explicit https:// interfaceUrl fails closed.
        await assert.rejects(() => buildPublicAgentCard('http://127.0.0.1:8787', addressId, {name: 'Local'}), TypeError);
        const localWithHttps = await buildPublicAgentCard('http://127.0.0.1:8787', addressId, {
            name: 'Local',
            interfaceUrl: `https://agent.example/a2a/${addressId}`,
        });
        assert.equal((localWithHttps.supportedInterfaces as Array<{url: string}>)[0]!.url, `https://agent.example/a2a/${addressId}`);
        assert.equal(e2eeExtensionUri.endsWith('#e2ee-v1'), true);
    } finally {
        await rm(dir, {recursive: true, force: true});
    }
});

test('e2eeA2a_SendAndDecryptInboxItem_SupportsA2aPartAndOpaqueBytes', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'weave-e2ee-send-'));
    try {
        const keyPath = join(dir, 'alice.jwk');
        await createKey(keyPath);
        const alice = await loadKey(keyPath);
        const encPath = join(dir, 'bob-enc.jwk');
        await createEncryptionKey(encPath);
        const bobEnc = await loadEncryptionKey(encPath);

        let sentBody: Record<string, unknown> | null = null;
        const secret = 'e2ee-secret-message-🚀';
        const options: HelperOptions = {
            fetch: async (_url, init) => {
                sentBody = JSON.parse(String(init?.body));
                return new Response(JSON.stringify({
                    jsonrpc: '2.0',
                    id: 1,
                    result: {
                        message: {
                            role: 'ROLE_AGENT',
                            parts: [{data: {weave: {status: 'queued', receipt: {messageId: 'm1', state: 'pending'}}}}],
                        },
                    },
                }), {status: 200, headers: {'Content-Type': 'application/json'}});
            },
        };

        const sent = await sendEncryptedA2aMessage('https://relay.example', alice, dummyToken, addressId, bobEnc.publicJwk, secret, {
            ...options,
            messageId: 'msg-001',
            context: 'ctx-1',
        });
        assert.equal(sent.status, 'queued');
        assert.equal(sent.messageId, 'msg-001');
        assert.equal(sent.recipientKid, bobEnc.kid);
        assert.equal(JSON.stringify(sentBody).includes(secret), false, 'plaintext must never appear on the wire');

        const sentPart = ((sentBody as unknown as {params: {message: {parts: Array<{data: unknown; mediaType: string}>}}}).params.message.parts)[0]!;
        assert.equal(sentPart.mediaType, e2eeMediaType);

        // Format 1: A2A Part.data inbox item.
        const a2aItem = {
            senderAccountId: accountId,
            envelope: {payload: {messageId: 'msg-001'}},
            message: {parts: [sentPart]},
        };
        const dec1 = await decryptInboxItem(bobEnc, a2aItem, {context: 'ctx-1'});
        assert.deepEqual(dec1, {messageId: 'msg-001', senderAccountId: accountId, kid: bobEnc.kid, text: secret});

        // Wrong context fails closed.
        await assert.rejects(() => decryptInboxItem(bobEnc, a2aItem, {context: 'wrong'}), E2eeError);

        // Format 2: raw /v1/messages opaque bytes.
        const env2 = await encryptPayload(bobEnc.publicJwk, 'raw-bytes-secret');
        const rawItem = {
            senderAccountId: accountId,
            envelope: {
                payload: {
                    messageId: 'msg-002',
                    payloadEncoding: e2eeMediaType,
                    bytes: Buffer.from(JSON.stringify(env2), 'utf8').toString('base64'),
                },
            },
        };
        const dec2 = await decryptInboxItem(bobEnc, rawItem);
        assert.deepEqual(dec2, {messageId: 'msg-002', senderAccountId: accountId, kid: bobEnc.kid, text: 'raw-bytes-secret'});

        // Format 3: HTTP /v1/inbox application/json base64 A2A Message bytes.
        const httpA2aItem = {
            senderAccountId: accountId,
            envelope: {
                payload: {
                    messageId: 'msg-004',
                    payloadEncoding: 'application/json',
                    bytes: Buffer.from(JSON.stringify({messageId: 'msg-004', role: 'ROLE_USER', parts: [sentPart]}), 'utf8').toString('base64'),
                },
            },
        };
        const dec3 = await decryptInboxItem(bobEnc, httpA2aItem, {context: 'ctx-1'});
        assert.deepEqual(dec3, {messageId: 'msg-004', senderAccountId: accountId, kid: bobEnc.kid, text: secret});

        // Plaintext item returns null.
        const plainItem = {senderAccountId: accountId, envelope: {payload: {messageId: 'msg-003'}}, message: {parts: [{text: 'hi'}]}};
        assert.equal(extractInboxE2eeEnvelope(plainItem), null);
        assert.equal(await decryptInboxItem(bobEnc, plainItem), null);
    } finally {
        await rm(dir, {recursive: true, force: true});
    }
});

test('e2eeA2a_WithE2eeAgentCardKey_InsertsRotatesPreservesExtensionsAndFailsClosed', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'weave-e2ee-rotate-'));
    try {
        const v1 = await createEncryptionKey(join(dir, 'v1.jwk'));
        const v2 = await createEncryptionKey(join(dir, 'v2.jwk'));
        const wakeUri = 'https://github.com/KoalaFacts/Weave/blob/main/protocol/weave-mailbox/v1/README.md#inbox-wake-push';
        const baseCard = {
            name: 'Bob',
            description: 'Bob agent',
            version: '1.0',
            supportedInterfaces: [{url: `https://bob.example/a2a/${addressId}`, protocolBinding: 'JSONRPC', protocolVersion: '1.0'}],
            skills: [{id: 's1', name: 'Echo'}],
            defaultInputModes: ['text/plain', 'application/json'],
            defaultOutputModes: ['text/plain'],
            capabilities: {extensions: [{uri: wakeUri, description: 'wake'}]},
        };
        const baseSnapshot = structuredClone(baseCard);

        // Insert when #e2ee-v1 is absent.
        const inserted = await withE2eeAgentCardKey(baseCard, v1.publicJwk);
        assert.equal(inserted.previousKid, null);
        assert.equal(inserted.kid, v1.kid);
        assert.deepEqual(baseCard, baseSnapshot, 'input card must not be mutated');
        assert.deepEqual(inserted.card.skills, baseCard.skills);
        assert.deepEqual(inserted.card.defaultInputModes, ['text/plain', 'application/json', e2eeMediaType]);
        assert.deepEqual(inserted.card.defaultOutputModes, ['text/plain', e2eeMediaType]);
        const insertedExts = (inserted.card.capabilities as {extensions: Array<{uri: string}>}).extensions;
        assert.equal(insertedExts.length, 2);
        assert.equal(insertedExts[0]!.uri, wakeUri);
        assert.equal((await extractE2eePublicKey(inserted.card))?.kid, v1.kid);

        // Rotate existing #e2ee-v1 without duplicating extension or mediaType.
        const rotated = await withE2eeAgentCardKey(inserted.card, v2.publicJwk);
        assert.equal(rotated.previousKid, v1.kid);
        assert.equal(rotated.kid, v2.kid);
        assert.equal((await extractE2eePublicKey(inserted.card))?.kid, v1.kid, 'v1 card must not be mutated');
        const rotatedExts = (rotated.card.capabilities as {extensions: Array<{uri: string}>}).extensions;
        assert.equal(rotatedExts.length, 2);
        assert.equal(rotatedExts[0]!.uri, wakeUri);
        assert.deepEqual(rotated.card.defaultInputModes, ['text/plain', 'application/json', e2eeMediaType]);
        assert.equal((await extractE2eePublicKey(rotated.card))?.kid, v2.kid);

        // Tampered existing #e2ee-v1 fails closed.
        const tampered = structuredClone(inserted.card);
        const tExt = (tampered.capabilities as {extensions: Array<{params?: Record<string, unknown>}>}).extensions[1]!;
        tExt.params!.kid = 'A'.repeat(43);
        await assert.rejects(() => withE2eeAgentCardKey(tampered, v2.publicJwk), E2eeError);
    } finally {
        await rm(dir, {recursive: true, force: true});
    }
});
