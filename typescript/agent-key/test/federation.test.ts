import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
    canonicalRelayOrigin, FederationError, parseFederatedAddress, signFederationRequest, verifyFederationRequest,
} from '../src/federation.ts';
import { loadKey } from '../src/key.ts';

const vectorsPath = new URL('../../../protocol/weave-mailbox/federation-v1/vectors.json', import.meta.url);

async function withVectorKey<T>(fn: (key: Awaited<ReturnType<typeof loadKey>>, vectors: any) => Promise<T>): Promise<T> {
    const vectors = JSON.parse(await readFile(vectorsPath, 'utf8'));
    const dir = await mkdtemp(join(tmpdir(), 'weave-fed-'));
    try {
        const path = join(dir, 'relay.jwk');
        await writeFile(path, JSON.stringify(vectors.relayPrivateJwk), {mode: 0o600});
        const key = await loadKey(path);
        return await fn(key, vectors);
    } finally {
        await rm(dir, {recursive: true, force: true});
    }
}

test('canonicalRelayOrigin and parseFederatedAddress accept canonical values and reject SSRF/invalid forms', async () => {
    const vectors = JSON.parse(await readFile(vectorsPath, 'utf8'));
    assert.equal(canonicalRelayOrigin('https://relay-a.example'), 'https://relay-a.example');
    assert.equal(canonicalRelayOrigin('https://Relay-A.Example/'), 'https://relay-a.example');
    assert.equal(canonicalRelayOrigin('https://relay-a.example:8443'), 'https://relay-a.example:8443');
    for (const bad of vectors.invalidOrigins) {
        assert.throws(() => canonicalRelayOrigin(bad), FederationError, `should reject origin ${bad}`);
    }
    const parsed = parseFederatedAddress('11111111-1111-4111-8111-111111111111@relay-a.example:8443');
    assert.deepEqual(parsed, {
        addressId: '11111111-1111-4111-8111-111111111111',
        host: 'relay-a.example:8443',
        origin: 'https://relay-a.example:8443',
        canonical: '11111111-1111-4111-8111-111111111111@relay-a.example:8443',
    });
    for (const bad of vectors.invalidAddresses) {
        assert.throws(() => parseFederatedAddress(bad), FederationError, `should reject address ${bad}`);
    }
});

test('signFederationRequest and verifyFederationRequest match deterministic cross-language vectors', () => withVectorKey(async (key, vectors) => {
    assert.equal(key.kid, vectors.kid);
    const signed = await signFederationRequest(key, {
        issuerOrigin: vectors.claims.iss,
        audienceOrigin: vectors.claims.aud,
        senderAddressId: '11111111-1111-4111-8111-111111111111',
        recipientAddressId: '22222222-2222-4222-8222-222222222222',
        body: vectors.body,
        iat: vectors.claims.iat,
        nonce: vectors.claims.nonce,
    });
    assert.equal(signed, vectors.signature);
    const verified = await verifyFederationRequest(vectors.signature, vectors.relayPublicJwk, {
        expectedAudience: vectors.claims.aud,
        body: vectors.body,
        now: vectors.nowEpochSeconds,
    });
    assert.deepEqual(verified, vectors.claims);

    // Tampered body, wrong audience, stale timestamp, and flipped signature byte all fail closed.
    await assert.rejects(verifyFederationRequest(vectors.signature, vectors.relayPublicJwk, {
        expectedAudience: vectors.claims.aud,
        body: vectors.body + ' ',
        now: vectors.nowEpochSeconds,
    }), FederationError);
    await assert.rejects(verifyFederationRequest(vectors.signature, vectors.relayPublicJwk, {
        expectedAudience: 'https://other.example',
        body: vectors.body,
        now: vectors.nowEpochSeconds,
    }), FederationError);
    await assert.rejects(verifyFederationRequest(vectors.signature, vectors.relayPublicJwk, {
        expectedAudience: vectors.claims.aud,
        body: vectors.body,
        now: vectors.nowEpochSeconds + 301,
    }), FederationError);
    const parts = vectors.signature.split('.');
    const sigBytes = Buffer.from(parts[2], 'base64url');
    sigBytes[0] = sigBytes[0]! ^ 1;
    await assert.rejects(verifyFederationRequest(`${parts[0]}.${parts[1]}.${sigBytes.toString('base64url')}`, vectors.relayPublicJwk, {
        expectedAudience: vectors.claims.aud,
        body: vectors.body,
        now: vectors.nowEpochSeconds,
    }), FederationError);
    await assert.rejects(signFederationRequest(key, {
        issuerOrigin: 'https://relay-a.example',
        audienceOrigin: 'https://relay-a.example',
        senderAddressId: '11111111-1111-4111-8111-111111111111',
        recipientAddressId: '22222222-2222-4222-8222-222222222222',
        body: vectors.body,
    }), FederationError);
}));
