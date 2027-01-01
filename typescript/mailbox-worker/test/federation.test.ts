import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
    createEncryptionKey,
    decryptPayload,
    e2eeMediaType,
    encryptPayload,
    loadEncryptionKey,
} from '../../agent-key/src/e2ee.ts';
import { clearRelayMetadataCache, fetchRelayMetadata } from '../src/federation/discovery.ts';
import {
    canonicalRelayOrigin,
    FEDERATION_HEADER,
    parseFederatedAddress,
    parseFederationJws,
    sha256Hex,
    signFederationJws,
} from '../src/federation/wire.ts';
import { agentKey, clientAssertion, dpopProof, type TestKey } from './agent-key.ts';
import { payload, start } from './harness.ts';

const vectorsPath = new URL('../../../protocol/weave-mailbox/federation-v1/vectors.json', import.meta.url);

function makeRelayKey() {
    const {privateKey, publicKey} = generateKeyPairSync('ed25519');
    const priv = privateKey.export({format: 'jwk'}) as { kty: 'OKP'; crv: 'Ed25519'; x: string; d: string };
    const pub = publicKey.export({format: 'jwk'}) as { kty: 'OKP'; crv: 'Ed25519'; x: string };
    const kid = createHash('sha256')
        .update(JSON.stringify({crv: pub.crv, kty: pub.kty, x: pub.x}))
        .digest('base64url');
    return {
        kid,
        privateJwk: {kty: 'OKP' as const, crv: 'Ed25519' as const, x: priv.x, d: priv.d},
        publicJwk: {kty: 'OKP' as const, crv: 'Ed25519' as const, x: pub.x},
    };
}

async function relayToken(mf: any, origin: string, accountId: string, key: TestKey): Promise<string> {
    const url = `${origin}/v1/token`;
    const form = new URLSearchParams([
        ['grant_type', 'client_credentials'],
        ['client_assertion_type', 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer'],
        ['client_assertion', clientAssertion(key, {accountId, audience: url})],
    ]);
    const r = await mf.dispatchFetch(url, {
        method: 'POST',
        headers: {'Content-Type': 'application/x-www-form-urlencoded', DPoP: dpopProof(key, {method: 'POST', url})},
        body: form.toString(),
    });
    assert.equal(r.status, 200, await r.clone().text());
    return ((await r.json()) as { access_token: string }).access_token;
}

async function relayCall(
    mf: any,
    origin: string,
    as: { accountId: string; key: TestKey; token?: string },
    path: string,
    method = 'GET',
    body?: unknown,
): Promise<Response> {
    const url = `${origin}${path}`;
    const headers: Record<string, string> = {'Content-Type': 'application/json'};
    if (method === 'POST' && path === '/v1/accounts') {
        headers.DPoP = dpopProof(as.key, {method, url});
    } else {
        const accessToken = as.token ?? await relayToken(mf, origin, as.accountId, as.key);
        as.token = accessToken;
        headers.Authorization = `DPoP ${accessToken}`;
        headers.DPoP = dpopProof(as.key, {method, url, accessToken});
    }
    return mf.dispatchFetch(url, {
        method,
        headers,
        ...(body === undefined ? {} : {body: typeof body === 'string' ? body : JSON.stringify(body)}),
    });
}

async function registerOnRelay(mf: any, origin: string, label: string) {
    const key = agentKey();
    const res = await relayCall(mf, origin, {accountId: '', key}, '/v1/accounts', 'POST', {label});
    assert.equal(res.status, 200, await res.clone().text());
    const account = await res.json() as { accountId: string };
    return {accountId: account.accountId, key, token: undefined as string | undefined};
}

test('federation endpoints are strictly disabled by default', async () => {
    const h = await start();
    try {
        const agent = await h.register();
        const meta = await h.mf.dispatchFetch('https://relay-a.example/.well-known/weave-relay.json');
        assert.equal(meta.status, 404);
        assert.equal((await meta.json()).code, 'unavailable');

        const inbound = await h.mf.dispatchFetch('https://relay-a.example/v1/federation/messages', {
            method: 'POST',
            headers: {'Content-Type': 'application/json'},
            body: '{}',
        });
        assert.equal(inbound.status, 404);
        assert.equal((await inbound.json()).code, 'unavailable');

        const anonSend = await h.request('/v1/federation/send', null, 'POST', {});
        assert.equal(anonSend.status, 401);

        const authedSend = await h.request('/v1/federation/send', agent, 'POST', {
            senderAddressId: randomUUID(),
            target: `${randomUUID()}@relay-b.example`,
            payload: payload('nope'),
        });
        assert.equal(authedSend.status, 404);
        assert.equal((await authedSend.json()).code, 'unavailable');
    } finally {
        await h.close();
    }
});

test('federation config fails closed with 503 storage on malformed settings', async () => {
    const validKey = makeRelayKey();
    const badKey = {...validKey.privateJwk, x: Buffer.alloc(32, 9).toString('base64url')};
    const cases: Record<string, string>[] = [
        {FEDERATION_ENABLED: 'maybe'},
        {FEDERATION_ENABLED: 'true'},
        {FEDERATION_ENABLED: 'true', FEDERATION_SIGNING_KEY: 'not-json'},
        {FEDERATION_ENABLED: 'true', FEDERATION_SIGNING_KEY: JSON.stringify(validKey.publicJwk)},
        {FEDERATION_ENABLED: 'true', FEDERATION_SIGNING_KEY: JSON.stringify(badKey)},
        {FEDERATION_ENABLED: 'true', FEDERATION_SIGNING_KEY: JSON.stringify(validKey.privateJwk), FEDERATION_ALLOWED_ORIGINS: ''},
        {FEDERATION_ENABLED: 'true', FEDERATION_SIGNING_KEY: JSON.stringify(validKey.privateJwk), FEDERATION_ALLOWED_ORIGINS: 'http://bad.example'},
        {FEDERATION_ENABLED: 'true', FEDERATION_SIGNING_KEY: JSON.stringify(validKey.privateJwk), FEDERATION_BLOCKED_ORIGINS: 'https://127.0.0.1'},
    ];
    for (const bindings of cases) {
        const h = await start({bindings});
        try {
            const res = await h.mf.dispatchFetch('https://relay-a.example/.well-known/weave-relay.json');
            assert.equal(res.status, 503, JSON.stringify(bindings));
            assert.equal((await res.json()).code, 'storage', JSON.stringify(bindings));
        } finally {
            await h.close();
        }
    }
});

test('federation wire validation matches cross-language vectors and discovery refuses unsafe responses', async () => {
    const vectors = JSON.parse(await readFile(vectorsPath, 'utf8'));
    for (const bad of vectors.invalidOrigins) {
        assert.equal(canonicalRelayOrigin(bad), null, bad);
    }
    for (const bad of vectors.invalidAddresses) {
        assert.equal(parseFederatedAddress(bad), null, bad);
    }
    const bodySha = await sha256Hex(new TextEncoder().encode(vectors.body));
    assert.equal(bodySha, vectors.bodySha256);
    const parsed = parseFederationJws(vectors.signature, vectors.claims.aud, bodySha, vectors.nowEpochSeconds);
    assert.ok(parsed);
    assert.equal(parsed.claims.iss, vectors.claims.iss);
    assert.equal(parseFederationJws(vectors.signature, vectors.claims.aud, bodySha, vectors.nowEpochSeconds + 301), null);
    assert.equal(parseFederationJws(vectors.signature, 'https://other.example', bodySha, vectors.nowEpochSeconds), null);

    clearRelayMetadataCache();
    assert.equal(await fetchRelayMetadata('https://relay-redirect.example', async () =>
        new Response(null, {status: 302, headers: {Location: 'https://evil.example'}})), null);
    assert.equal(await fetchRelayMetadata('https://relay-text.example', async () =>
        new Response('hello', {status: 200, headers: {'Content-Type': 'text/plain'}})), null);
    assert.equal(await fetchRelayMetadata('https://relay-big.example', async () =>
        new Response('x'.repeat(40_000), {status: 200, headers: {'Content-Type': 'application/json'}})), null);
    assert.equal(await fetchRelayMetadata('https://relay-mismatch.example', async () =>
        new Response(JSON.stringify({
            version: '1',
            origin: 'https://other.example',
            inboxEndpoint: 'https://other.example/v1/federation/messages',
            keys: [vectors.relayPublicJwk],
        }), {status: 200, headers: {'Content-Type': 'application/json'}})), null);
    assert.equal(await fetchRelayMetadata('https://relay-priv.example', async () =>
        new Response(JSON.stringify({
            version: '1',
            origin: 'https://relay-priv.example',
            inboxEndpoint: 'https://relay-priv.example/v1/federation/messages',
            keys: [vectors.relayPrivateJwk],
        }), {status: 200, headers: {'Content-Type': 'application/json'}})), null);
});

test('two independent relays federate contact request, E2EE message, ACK, replay rejection, rotation, block, and unknown outcome', async () => {
    clearRelayMetadataCache();
    const keyA = makeRelayKey();
    const keyA2 = makeRelayKey();
    const keyB = makeRelayKey();
    const originA = 'https://relay-a.example';
    const originB = 'https://relay-b.example';
    const originUnknown = 'https://relay-unknown.example';

    let relayA: Awaited<ReturnType<typeof start>>;
    let relayB: Awaited<ReturnType<typeof start>>;
    let unknownAttempts = 0;
    let unknownMode: 'network' | 'redirect' | '503' = '503';
    let lastInboundRequest: { body: string; signature: string } | null = null;

    const outboundService = async (request: Request): Promise<Response> => {
        const url = new URL(request.url);
        if (url.origin === originA) return relayA.mf.dispatchFetch(request);
        if (url.origin === originB) {
            if (request.method === 'POST' && url.pathname === '/v1/federation/messages') {
                const bodyText = await request.text();
                const sig = request.headers.get(FEDERATION_HEADER) ?? '';
                lastInboundRequest = {body: bodyText, signature: sig};
                return relayB.mf.dispatchFetch(request.url, {
                    method: request.method,
                    headers: request.headers,
                    body: bodyText,
                });
            }
            return relayB.mf.dispatchFetch(request);
        }
        if (url.origin === originUnknown) {
            if (url.pathname === '/.well-known/weave-relay.json') {
                return new Response(JSON.stringify({
                    version: '1',
                    origin: originUnknown,
                    inboxEndpoint: `${originUnknown}/v1/federation/messages`,
                    keys: [{kid: keyB.kid, ...keyB.publicJwk, use: 'sig', alg: 'EdDSA'}],
                }), {status: 200, headers: {'Content-Type': 'application/json'}});
            }
            unknownAttempts++;
            if (unknownMode === 'network') throw new Error('simulated disconnect');
            if (unknownMode === 'redirect') return new Response(null, {status: 302, headers: {Location: 'https://evil.example'}});
            return new Response('boom', {status: 503});
        }
        return new Response('not routed', {status: 502});
    };

    relayA = await start({
        bindings: {FEDERATION_ENABLED: 'true', FEDERATION_SIGNING_KEY: JSON.stringify(keyA.privateJwk)},
        outboundService,
    });
    relayB = await start({
        bindings: {FEDERATION_ENABLED: 'true', FEDERATION_SIGNING_KEY: JSON.stringify(keyB.privateJwk)},
        outboundService,
    });
    const dir = await mkdtemp(join(tmpdir(), 'weave-fed-e2ee-'));
    try {
        // Metadata never leaks private key member `d`.
        const metaA = await relayA.mf.dispatchFetch(`${originA}/.well-known/weave-relay.json`);
        assert.equal(metaA.status, 200);
        const metaAText = await metaA.text();
        assert.equal(metaAText.includes(keyA.privateJwk.d), false);
        assert.equal(JSON.parse(metaAText).keys[0].kid, keyA.kid);

        const alice = await registerOnRelay(relayA.mf, originA, 'Alice');
        const bob = await registerOnRelay(relayB.mf, originB, 'Bob');
        const aliceAddr = await (await relayCall(relayA.mf, originA, alice, '/v1/addresses', 'POST', {label: 'Alice', isPublic: true})).json() as { addressId: string };
        const bobAddr = await (await relayCall(relayB.mf, originB, bob, '/v1/addresses', 'POST', {label: 'Bob', isPublic: true})).json() as { addressId: string };
        const aliceShadow = `${aliceAddr.addressId}@relay-a.example`;
        const bobTarget = `${bobAddr.addressId}@relay-b.example`;

        // First federated delivery becomes a contact request on Relay B.
        const intro = payload('hello from relay A');
        const firstRes = await relayCall(relayA.mf, originA, alice, '/v1/federation/send', 'POST', {
            senderAddressId: aliceAddr.addressId,
            target: bobTarget,
            payload: intro,
        });
        assert.equal(firstRes.status, 200, await firstRes.clone().text());
        const firstBody = await firstRes.json() as any;
        assert.equal(firstBody.outcome, 'accepted');
        assert.equal(firstBody.delivery, 'contact-requested');
        assert.equal(firstBody.relation.request.requesterAccountId, aliceShadow);

        // Shadow account has human_id = NULL and zero keys.
        const shadowRow = await relayB.db.prepare('SELECT account_id, human_id FROM accounts WHERE account_id=?')
            .bind(aliceShadow).first<{ account_id: string; human_id: string | null }>();
        assert.deepEqual(shadowRow, {account_id: aliceShadow, human_id: null});
        const shadowKeys = await relayB.db.prepare('SELECT count(*) n FROM agent_keys WHERE account_id=?')
            .bind(aliceShadow).first<number>('n');
        assert.equal(shadowKeys, 0);

        // Replay of the exact signed frame is rejected with 409 conflict.
        assert.ok(lastInboundRequest);
        const replayRes = await relayB.mf.dispatchFetch(`${originB}/v1/federation/messages`, {
            method: 'POST',
            headers: {'Content-Type': 'application/json', [FEDERATION_HEADER]: lastInboundRequest.signature},
            body: lastInboundRequest.body,
        });
        assert.equal(replayRes.status, 409);
        assert.equal((await replayRes.json()).code, 'conflict');

        // Shadow rows are excluded from self-registration capacity counts.
        const nonShadowCount = await relayB.db.prepare("SELECT count(*) n FROM accounts WHERE human_id IS NULL AND account_id NOT LIKE '%@%'")
            .first<number>('n');
        const allNullHumanCount = await relayB.db.prepare('SELECT count(*) n FROM accounts WHERE human_id IS NULL')
            .first<number>('n');
        assert.equal(allNullHumanCount! - nonShadowCount!, 1);

        // Bob accepts the federated contact request.
        const acceptRes = await relayCall(relayB.mf, originB, bob, `/v1/contacts/requests/${intro.messageId}/decision`, 'POST', {
            requesterAccountId: aliceShadow,
            expectedGeneration: firstBody.relation.generation,
            status: 'accepted',
            reply: null,
        });
        assert.equal(acceptRes.status, 200, await acceptRes.clone().text());
        const accepted = await acceptRes.json() as any;
        assert.equal(accepted.isConnected, true);

        // Alice encrypts a real weave-e2ee-v1 payload for Bob and sends it across relays.
        const bobEncPath = join(dir, 'bob-enc.jwk');
        const bobEncCreated = await createEncryptionKey(bobEncPath);
        const bobEncKey = await loadEncryptionKey(bobEncPath);
        const secretText = 'top-secret-cross-host-e2ee-message';
        const envelope = await encryptPayload(bobEncCreated.publicJwk, secretText, {context: 'fed-e2ee'});
        const e2eePayload = payload();
        e2eePayload.payloadEncoding = e2eeMediaType;
        e2eePayload.bytes = Buffer.from(JSON.stringify(envelope)).toString('base64');

        const sendRes = await relayCall(relayA.mf, originA, alice, '/v1/federation/send', 'POST', {
            senderAddressId: aliceAddr.addressId,
            target: bobTarget,
            payload: e2eePayload,
        });
        assert.equal(sendRes.status, 200, await sendRes.clone().text());
        const sendBody = await sendRes.json() as any;
        assert.equal(sendBody.outcome, 'accepted');
        assert.equal(sendBody.delivery, 'queued');

        // Stored D1 payload bytes contain ciphertext only, never plaintext.
        const storedRow = await relayB.db.prepare('SELECT payload FROM mailbox_records WHERE sender_account_id=? AND message_id=?')
            .bind(aliceShadow, e2eePayload.messageId).first<{ payload: number[] | ArrayBuffer }>();
        assert.ok(storedRow);
        const storedText = Buffer.from(storedRow.payload instanceof ArrayBuffer ? new Uint8Array(storedRow.payload) : storedRow.payload).toString('utf8');
        assert.equal(storedText.includes(secretText), false);

        // Bob reads inbox, decrypts plaintext, and ACKs.
        const inboxRes = await relayCall(relayB.mf, originB, bob, '/v1/inbox');
        assert.equal(inboxRes.status, 200);
        const inbox = await inboxRes.json() as { items: any[] };
        const received = inbox.items.find(item => item.envelope.payload.messageId === e2eePayload.messageId);
        assert.ok(received);
        assert.equal(received.senderAccountId, aliceShadow);
        const receivedEnvelope = JSON.parse(Buffer.from(received.envelope.payload.bytes, 'base64').toString('utf8'));
        const decrypted = await decryptPayload(bobEncKey, receivedEnvelope, {context: 'fed-e2ee'});
        assert.equal(new TextDecoder().decode(decrypted), secretText);

        const ackRes = await relayCall(relayB.mf, originB, bob, `/v1/inbox/${e2eePayload.messageId}/ack`, 'POST', {
            senderAccountId: aliceShadow,
        });
        assert.equal(ackRes.status, 200);
        assert.equal((await ackRes.json()).state, 'acknowledged');

        // Key rotation: publish active keyA2 with verifyOnly [keyA.publicJwk].
        const rotated = await start({
            bindings: {
                FEDERATION_ENABLED: 'true',
                FEDERATION_SIGNING_KEY: JSON.stringify({active: keyA2.privateJwk, verifyOnly: [keyA.publicJwk]}),
            },
            outboundService,
        });
        try {
            const rotMeta = await rotated.mf.dispatchFetch(`${originA}/.well-known/weave-relay.json`);
            const rotJson = await rotMeta.json() as { keys: { kid: string }[] };
            assert.deepEqual(rotJson.keys.map(k => k.kid).sort(), [keyA.kid, keyA2.kid].sort());
            const privKeyA2 = await crypto.subtle.importKey('jwk', keyA2.privateJwk, {name: 'Ed25519'}, false, ['sign']);
            const rotPayload = payload('rotated-key-msg');
            const rotBodyText = JSON.stringify({senderAddressId: aliceAddr.addressId, recipientAddressId: bobAddr.addressId, payload: rotPayload});
            const rotSig = await signFederationJws(
                {kid: keyA2.kid, publicJwk: keyA2.publicJwk, privateKey: privKeyA2},
                {issuerOrigin: originA, audienceOrigin: originB, senderAddressId: aliceAddr.addressId, recipientAddressId: bobAddr.addressId, bodyBytes: new TextEncoder().encode(rotBodyText)},
            );
            // Swap relayA temporarily so Relay B refreshes metadata on the unseen rotated kid.
            const prevRelayA = relayA;
            relayA = rotated;
            try {
                const rotInbound = await relayB.mf.dispatchFetch(`${originB}/v1/federation/messages`, {
                    method: 'POST',
                    headers: {'Content-Type': 'application/json', [FEDERATION_HEADER]: rotSig},
                    body: rotBodyText,
                });
                assert.equal(rotInbound.status, 200, await rotInbound.clone().text());
                assert.equal((await rotInbound.json()).delivery, 'queued');

                // Unknown kid fails closed with 401 even after the bounded refresh.
                const unknownKey = makeRelayKey();
                const unknownPriv = await crypto.subtle.importKey('jwk', unknownKey.privateJwk, {name: 'Ed25519'}, false, ['sign']);
                const unknownPayload = payload('unknown-kid-msg');
                const unknownBodyText = JSON.stringify({senderAddressId: aliceAddr.addressId, recipientAddressId: bobAddr.addressId, payload: unknownPayload});
                const unknownSig = await signFederationJws(
                    {kid: unknownKey.kid, publicJwk: unknownKey.publicJwk, privateKey: unknownPriv},
                    {issuerOrigin: originA, audienceOrigin: originB, senderAddressId: aliceAddr.addressId, recipientAddressId: bobAddr.addressId, bodyBytes: new TextEncoder().encode(unknownBodyText)},
                );
                const unknownInbound = await relayB.mf.dispatchFetch(`${originB}/v1/federation/messages`, {
                    method: 'POST',
                    headers: {'Content-Type': 'application/json', [FEDERATION_HEADER]: unknownSig},
                    body: unknownBodyText,
                });
                assert.equal(unknownInbound.status, 401);
                assert.equal((await unknownInbound.json()).code, 'unauthenticated');
            } finally {
                relayA = prevRelayA;
            }
        } finally {
            await rotated.close();
        }

        // Bob blocks Alice; future federated sends are permanently rejected (422 / remoteStatus 404).
        const blockRes = await relayCall(relayB.mf, originB, bob, '/v1/contacts/blocks', 'PUT', {
            peerAccountId: aliceShadow,
            expectedGeneration: accepted.generation,
        });
        assert.equal(blockRes.status, 200);
        const blockedSend = await relayCall(relayA.mf, originA, alice, '/v1/federation/send', 'POST', {
            senderAddressId: aliceAddr.addressId,
            target: bobTarget,
            payload: payload('after-block'),
        });
        assert.equal(blockedSend.status, 422);
        const blockedBody = await blockedSend.json() as any;
        assert.equal(blockedBody.outcome, 'rejected');
        assert.equal(blockedBody.remoteStatus, 404);

        // Unknown outcome mapping (503, redirect, network disconnect) with zero blind retries.
        for (const mode of ['503', 'redirect', 'network'] as const) {
            unknownMode = mode;
            const before = unknownAttempts;
            const res = await relayCall(relayA.mf, originA, alice, '/v1/federation/send', 'POST', {
                senderAddressId: aliceAddr.addressId,
                target: `${randomUUID()}@relay-unknown.example`,
                payload: payload(`unknown-${mode}`),
            });
            assert.equal(res.status, 502, mode);
            const body = await res.json() as any;
            assert.equal(body.outcome, 'unknown', mode);
            assert.equal(unknownAttempts, before + 1, `must not retry blindly on ${mode}`);
        }

        // Origin allowlist / blocklist enforcement.
        for (const [label, extra] of [
            ['blocked', {FEDERATION_BLOCKED_ORIGINS: originA}],
            ['not-allowed', {FEDERATION_ALLOWED_ORIGINS: 'https://only-friend.example'}],
        ] as const) {
            const restricted = await start({
                bindings: {FEDERATION_ENABLED: 'true', FEDERATION_SIGNING_KEY: JSON.stringify(keyB.privateJwk), ...extra},
                outboundService,
            });
            try {
                const privKeyA = await crypto.subtle.importKey('jwk', keyA.privateJwk, {name: 'Ed25519'}, false, ['sign']);
                const text = JSON.stringify({senderAddressId: aliceAddr.addressId, recipientAddressId: bobAddr.addressId, payload: payload(label)});
                const sig = await signFederationJws(
                    {kid: keyA.kid, publicJwk: keyA.publicJwk, privateKey: privKeyA},
                    {issuerOrigin: originA, audienceOrigin: originB, senderAddressId: aliceAddr.addressId, recipientAddressId: bobAddr.addressId, bodyBytes: new TextEncoder().encode(text)},
                );
                const res = await restricted.mf.dispatchFetch(`${originB}/v1/federation/messages`, {
                    method: 'POST',
                    headers: {'Content-Type': 'application/json', [FEDERATION_HEADER]: sig},
                    body: text,
                });
                assert.equal(res.status, 403, label);
                assert.equal((await res.json()).code, 'unavailable', label);
            } finally {
                await restricted.close();
            }
        }
    } finally {
        await rm(dir, {recursive: true, force: true});
        await relayA.close();
        await relayB.close();
    }
});
