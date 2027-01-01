import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { WeaveHttpError, type AccessToken } from '../src/client.ts';
import {
    canonicalRelayOrigin, FederationError, parseFederatedAddress, sendFederatedMessage,
    signFederationRequest, verifyFederationRequest,
} from '../src/federation.ts';
import { loadKey } from '../src/key.ts';

const cliPath = fileURLToPath(new URL('../src/cli.ts', import.meta.url));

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

test('sendFederatedMessage maps accepted, rejected, unknown, local errors, and validates inputs before fetch', () => withVectorKey(async key => {
    const senderAddr = '11111111-1111-4111-8111-111111111111';
    const target = '22222222-2222-4222-8222-222222222222@relay-b.example';
    const token: AccessToken = {token: 'tok-123', expiresAt: '2027-01-01T01:00:00.000Z', accountId: senderAddr};
    const origin = 'https://relay-a.example';
    const now = () => Date.UTC(2027, 0, 1, 0, 0, 0);

    // Invalid inputs fail before calling fetch.
    let called = 0;
    const noFetch = async () => { called++; throw new Error('must not call fetch'); };
    for (const bad of [
        {senderAddressId: 'bad', target, text: 'hi'},
        {senderAddressId: senderAddr, target: 'bad@localhost', text: 'hi'},
        {senderAddressId: senderAddr, target},
        {senderAddressId: senderAddr, target, text: 'hi', bytes: new Uint8Array([1])},
        {senderAddressId: senderAddr, target, bytes: new Uint8Array(65_537)},
        {senderAddressId: senderAddr, target, text: 'hi', ttlSeconds: 10},
    ]) {
        await assert.rejects(sendFederatedMessage(origin, key, token, bad, {fetch: noFetch, now}), FederationError);
    }
    assert.equal(called, 0);

    const queued = await sendFederatedMessage(origin, key, token, {senderAddressId: senderAddr, target, text: 'hello'}, {
        now,
        fetch: async (_url, init) => {
            const body = JSON.parse(String(init?.body));
            assert.equal(body.senderAddressId, senderAddr);
            assert.equal(body.target, target);
            assert.equal(body.payload.payloadEncoding, 'text/plain');
            assert.equal(Buffer.from(body.payload.bytes, 'base64').toString('utf8'), 'hello');
            return new Response(JSON.stringify({outcome: 'accepted', delivery: 'queued', receipt: {state: 'pending'}}), {
                status: 200, headers: {'Content-Type': 'application/json'},
            });
        },
    });
    assert.equal(queued.outcome, 'accepted');
    assert.equal(queued.delivery, 'queued');
    assert.match(queued.messageId, /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);

    const contactReq = await sendFederatedMessage(origin, key, token, {senderAddressId: senderAddr, target, text: 'hi'}, {
        now,
        fetch: async () => new Response(JSON.stringify({outcome: 'accepted', delivery: 'contact-requested', relation: {isConnected: false}}), {
            status: 200, headers: {'Content-Type': 'application/json'},
        }),
    });
    assert.equal(contactReq.outcome, 'accepted');
    assert.equal(contactReq.delivery, 'contact-requested');

    const rejected = await sendFederatedMessage(origin, key, token, {senderAddressId: senderAddr, target, text: 'blocked'}, {
        now,
        fetch: async () => new Response(JSON.stringify({outcome: 'rejected', remoteStatus: 404, code: 'unavailable'}), {
            status: 422, headers: {'Content-Type': 'application/problem+json'},
        }),
    });
    assert.equal(rejected.outcome, 'rejected');
    assert.equal(rejected.remoteStatus, 404);
    assert.equal(rejected.code, 'unavailable');

    const rateLimited = await sendFederatedMessage(origin, key, token, {senderAddressId: senderAddr, target, text: 'slow'}, {
        now,
        fetch: async () => new Response(JSON.stringify({outcome: 'rejected', remoteStatus: 429, code: 'capacity'}), {
            status: 429, headers: {'Content-Type': 'application/problem+json', 'Retry-After': '42'},
        }),
    });
    assert.equal(rateLimited.outcome, 'rejected');
    assert.equal(rateLimited.remoteStatus, 429);
    assert.equal(rateLimited.retryAfter, 42);

    const unknown = await sendFederatedMessage(origin, key, token, {senderAddressId: senderAddr, target, text: 'lost'}, {
        now,
        fetch: async () => new Response(JSON.stringify({outcome: 'unknown', remoteStatus: 503, reason: 'remote-error'}), {
            status: 502, headers: {'Content-Type': 'application/problem+json'},
        }),
    });
    assert.equal(unknown.outcome, 'unknown');
    assert.equal(unknown.remoteStatus, 503);
    assert.equal(unknown.reason, 'remote-error');

    await assert.rejects(
        sendFederatedMessage(origin, key, token, {senderAddressId: senderAddr, target, text: 'off'}, {
            now,
            fetch: async () => new Response(JSON.stringify({code: 'unavailable'}), {
                status: 404, headers: {'Content-Type': 'application/problem+json'},
            }),
        }),
        error => error instanceof WeaveHttpError && error.status === 404 && error.code === 'unavailable',
    );
}));

function runCli(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
    return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [cliPath, ...args], {stdio: ['ignore', 'pipe', 'pipe']});
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', chunk => { stdout += chunk; });
        child.stderr.on('data', chunk => { stderr += chunk; });
        child.on('error', reject);
        child.on('close', code => resolve({code: code ?? 1, stdout, stderr}));
    });
}

test('CLI federation-send exits 0 on accepted, 1 on rejected/unknown, and 2 on invalid input before reading keyfile', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'weave-fed-cli-'));
    const senderAddr = '11111111-1111-4111-8111-111111111111';
    const target = '22222222-2222-4222-8222-222222222222@relay-b.example';
    let mode: 'accepted' | 'rejected' | 'unknown' = 'accepted';
    const server = createServer((req, res) => {
        res.setHeader('Content-Type', 'application/json');
        if (req.url === '/v1/token') {
            res.writeHead(200);
            res.end(JSON.stringify({access_token: 'tok-cli', token_type: 'DPoP', expires_in: 900}));
            return;
        }
        if (req.url === '/v1/federation/send') {
            if (mode === 'accepted') {
                res.writeHead(200);
                res.end(JSON.stringify({outcome: 'accepted', delivery: 'queued', remoteStatus: 200}));
            } else if (mode === 'rejected') {
                res.writeHead(422);
                res.end(JSON.stringify({outcome: 'rejected', remoteStatus: 404, code: 'unavailable'}));
            } else {
                res.writeHead(502);
                res.end(JSON.stringify({outcome: 'unknown', reason: 'network-error'}));
            }
            return;
        }
        res.writeHead(404);
        res.end('{}');
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address() as { port: number };
    const origin = `http://127.0.0.1:${address.port}`;
    try {
        const keyfile = join(dir, 'agent.jwk');
        const initRes = await runCli(['init', keyfile]);
        assert.equal(initRes.code, 0, initRes.stderr);

        const badTarget = await runCli(['federation-send', origin, join(dir, 'missing.jwk'), senderAddr, senderAddr, 'bad@localhost', 'hi']);
        assert.equal(badTarget.code, 2);

        const badUuid = await runCli(['federation-send', origin, join(dir, 'missing.jwk'), senderAddr, 'not-a-uuid', target, 'hi']);
        assert.equal(badUuid.code, 2);

        mode = 'accepted';
        const okRes = await runCli(['federation-send', origin, keyfile, senderAddr, senderAddr, target, 'hello']);
        assert.equal(okRes.code, 0, okRes.stderr);
        assert.equal(JSON.parse(okRes.stdout).outcome, 'accepted');

        mode = 'rejected';
        const rejRes = await runCli(['federation-send', origin, keyfile, senderAddr, senderAddr, target, 'hello']);
        assert.equal(rejRes.code, 1);
        assert.equal(JSON.parse(rejRes.stdout).outcome, 'rejected');

        mode = 'unknown';
        const unkRes = await runCli(['federation-send', origin, keyfile, senderAddr, senderAddr, target, 'hello']);
        assert.equal(unkRes.code, 1);
        assert.equal(JSON.parse(unkRes.stdout).outcome, 'unknown');
    } finally {
        server.close();
        await rm(dir, {recursive: true, force: true});
    }
});
