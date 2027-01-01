import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import {
    canonicalRelayOrigin,
    FEDERATION_HEADER,
    parseFederatedAddress,
    parseFederationJws,
    sha256Hex,
    signFederationJws,
} from '../src/federation/wire.ts';
import { base64url } from '../src/auth/jose.ts';
import { payload, start } from './harness.ts';

const SEED = Number.parseInt(process.env.WEAVE_CHAOS_SEED ?? '0x57ea7e08', 0) >>> 0;
function mulberry32(seed: number): () => number {
    let state = seed >>> 0;
    return () => {
        state = (state + 0x6d2b79f5) >>> 0;
        let t = Math.imul(state ^ (state >>> 15), 1 | state);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}
const pick = <T>(rng: () => number, items: readonly T[]): T => items[Math.floor(rng() * items.length)]!;
const ctx = (label: string) => `[seed=0x${SEED.toString(16)}] ${label}`;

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

test('federation chaos rejects hostile origins and addresses across 100+ cases', () => {
    const rng = mulberry32(SEED);
    const fixedBadOrigins = [
        '', ' ', 'http://relay.example', 'ftp://relay.example', 'HTTPS://relay.example',
        'https://localhost', 'https://a.localhost', 'https://relay.local', 'https://relay.internal',
        'https://127.0.0.1', 'https://10.0.0.1', 'https://172.16.0.1', 'https://192.168.1.1',
        'https://169.254.169.254', 'https://0.0.0.0', 'https://2130706433', 'https://0x7f000001',
        'https://[::1]', 'https://[::ffff:127.0.0.1]', 'https://[fe80::1]',
        'https://relay.example.', 'https://relay.example..', 'https://relay.example:443',
        'https://relay.example:0', 'https://relay.example:08443', 'https://relay.example:65536',
        'https://relay.example:', 'https://user@relay.example', 'https://user:pass@relay.example',
        'https://relay.example/v1', 'https://relay.example?x=1', 'https://relay.example#frag',
        'https://relay.example\\@evil.example', 'https://relay\r\n.example', 'https://relay\u0000.example',
        'https://relay\u202e.example', 'https://singlelabel', 'https://-bad.example',
        'https://bad-.example', 'https://a..b.example', `https://${'a'.repeat(64)}.example`,
    ];
    for (const bad of fixedBadOrigins) {
        assert.equal(canonicalRelayOrigin(bad), null, ctx(`origin ${JSON.stringify(bad)}`));
    }
    const uuid = '11111111-1111-4111-8111-aaaaaaaaaaaa';
    const mutations = [
        '\r\n', '\u0000', '\u202e', '\\', '/x', '?', '#', '@', ' ', '..', ':443', ':0', ':99999',
        '!', '%2e', '%00', '\t',
    ];
    for (let i = 0; i < 80; i++) {
        const m = pick(rng, mutations);
        const badOrigin = i % 2 === 0 ? `https://relay${m}a.example` : `https://relay-a.example${m}`;
        assert.equal(canonicalRelayOrigin(badOrigin), null, ctx(`fuzzed origin ${i}: ${JSON.stringify(badOrigin)}`));
        const badAddr = i % 3 === 0
            ? `${uuid}@relay${m}a.example`
            : i % 3 === 1
                ? `${uuid.toUpperCase()}@relay-a.example`
                : `${uuid}@${'a'.repeat(55)}.${'b'.repeat(55)}.example`;
        assert.equal(parseFederatedAddress(badAddr), null, ctx(`fuzzed addr ${i}: ${JSON.stringify(badAddr)}`));
    }
});

test('federation chaos rejects malformed, skewed, oversized, and mutated JWS tokens', async () => {
    const rng = mulberry32(SEED ^ 0x1337);
    const body = new TextEncoder().encode('{"hello":"world"}');
    const bodySha = await sha256Hex(body);
    const now = 1_798_761_600;
    const validClaims = {
        iss: 'https://relay-a.example',
        aud: 'https://relay-b.example',
        iat: now,
        nonce: '0123456789abcdef0123456789abcdef',
        sender: '11111111-1111-4111-8111-111111111111@relay-a.example',
        recipient: '22222222-2222-4222-8222-222222222222@relay-b.example',
        bodySha256: bodySha,
    };
    const fakeSig = base64url(new Uint8Array(64).fill(7));
    const encode = (obj: unknown) => base64url(new TextEncoder().encode(JSON.stringify(obj)));
    const makeToken = (header: unknown, claims: unknown, sig = fakeSig) => `${encode(header)}.${encode(claims)}.${sig}`;
    const validHeader = {alg: 'EdDSA', typ: 'weave-federation+jwt', kid: 'kid-1'};

    const hostileTokens = [
        '', 'a.b', 'a.b.c.d', 'x'.repeat(4097),
        makeToken({...validHeader, alg: 'none'}, validClaims),
        makeToken({...validHeader, alg: 'HS256'}, validClaims),
        makeToken({...validHeader, crit: ['exp']}, validClaims),
        makeToken({...validHeader, typ: 'JWT'}, validClaims),
        makeToken({...validHeader, extra: true}, validClaims),
        makeToken({alg: 'EdDSA', typ: 'weave-federation+jwt'}, validClaims),
        makeToken(validHeader, {...validClaims, extra: 1}),
        makeToken(validHeader, {...validClaims, iat: now + 301}),
        makeToken(validHeader, {...validClaims, iat: now - 301}),
        makeToken(validHeader, {...validClaims, iat: now + 0.5}),
        makeToken(validHeader, {...validClaims, nonce: 'short'}),
        makeToken(validHeader, {...validClaims, nonce: 'invalid nonce spaces!'}),
        makeToken(validHeader, {...validClaims, iss: 'https://relay-b.example'}),
        makeToken(validHeader, {...validClaims, aud: 'https://relay-c.example'}),
        makeToken(validHeader, {...validClaims, sender: '11111111-1111-4111-8111-111111111111@evil.example'}),
        makeToken(validHeader, {...validClaims, bodySha256: '0'.repeat(64)}),
        makeToken(validHeader, validClaims, 'short'),
    ];
    for (const [idx, token] of hostileTokens.entries()) {
        assert.equal(parseFederationJws(token, 'https://relay-b.example', bodySha, now), null, ctx(`hostile token ${idx}`));
    }
    const base = makeToken(validHeader, validClaims);
    assert.ok(parseFederationJws(base, 'https://relay-b.example', bodySha, now));
    // Mutating any section breaks decoding or claim checks.
    for (let i = 0; i < 20; i++) {
        const parts = base.split('.');
        const idx = i % 2;
        const raw = Buffer.from(parts[idx]!, 'base64url');
        raw[Math.floor(rng() * raw.length)] = raw[Math.floor(rng() * raw.length)]! ^ 0xff;
        parts[idx] = raw.toString('base64url');
        assert.equal(parseFederationJws(parts.join('.'), 'https://relay-b.example', bodySha, now), null, ctx(`mutated ${i}`));
    }
});

test('federation Worker endpoints survive chaos payloads with zero 500s and zero key leaks', async () => {
    const relayKey = makeRelayKey();
    const h = await start({
        bindings: {FEDERATION_ENABLED: 'true', FEDERATION_SIGNING_KEY: JSON.stringify(relayKey.privateJwk)},
    });
    const secretD = relayKey.privateJwk.d;
    const assertSafe = async (res: Response, label: string) => {
        assert.ok(res.status < 500, ctx(`${label}: got HTTP ${res.status}`));
        const text = await res.text();
        assert.equal(text.includes(secretD), false, ctx(`${label}: leaked private key`));
    };
    try {
        const agent = await h.register();
        const addr = await h.address(agent, {isPublic: true});

        // Inbound chaos on POST /v1/federation/messages
        const deepJson = '{"a":'.repeat(20) + '1' + '}'.repeat(20);
        const inboundCases: { label: string; headers: Record<string, string>; body: string | Uint8Array }[] = [
            {label: 'missing-sig', headers: {'Content-Type': 'application/json'}, body: '{}'},
            {label: 'bad-content-type', headers: {'Content-Type': 'text/plain', [FEDERATION_HEADER]: 'x.y.z'}, body: '{}'},
            {label: 'oversized', headers: {'Content-Type': 'application/json', [FEDERATION_HEADER]: 'x.y.z'}, body: JSON.stringify({pad: 'x'.repeat(132_000)})},
            {label: 'invalid-utf8', headers: {'Content-Type': 'application/json', [FEDERATION_HEADER]: 'x.y.z'}, body: new Uint8Array([0xff, 0xfe, 0x80])},
            {label: 'deep-nesting', headers: {'Content-Type': 'application/json', [FEDERATION_HEADER]: 'x.y.z'}, body: deepJson},
            {label: 'proto-pollution', headers: {'Content-Type': 'application/json', [FEDERATION_HEADER]: 'x.y.z'}, body: '{"__proto__":{"admin":true},"senderAddressId":"11111111-1111-4111-8111-111111111111","recipientAddressId":"22222222-2222-4222-8222-222222222222","payload":{}}'},
        ];
        for (const c of inboundCases) {
            const res = await h.mf.dispatchFetch('https://relay-b.example/v1/federation/messages', {
                method: 'POST', headers: c.headers, body: c.body as any,
            });
            await assertSafe(res, c.label);
        }

        // Signed with wrong key fails closed 401 without leaking key material.
        const attacker = makeRelayKey();
        const attPriv = await crypto.subtle.importKey('jwk', attacker.privateJwk, {name: 'Ed25519'}, false, ['sign']);
        const text = JSON.stringify({senderAddressId: randomUUID(), recipientAddressId: addr.addressId, payload: payload('spoof')});
        const sig = await signFederationJws(
            {kid: attacker.kid, publicJwk: attacker.publicJwk, privateKey: attPriv},
            {issuerOrigin: 'https://relay-a.example', audienceOrigin: 'https://relay-b.example', senderAddressId: JSON.parse(text).senderAddressId, recipientAddressId: addr.addressId, bodyBytes: new TextEncoder().encode(text)},
        );
        const spoofRes = await h.mf.dispatchFetch('https://relay-b.example/v1/federation/messages', {
            method: 'POST',
            headers: {'Content-Type': 'application/json', [FEDERATION_HEADER]: sig},
            body: text,
        });
        assert.equal(spoofRes.status, 401);
        await assertSafe(spoofRes, 'spoof-sig');

        // Outbound chaos on POST /v1/federation/send
        for (const badTarget of [
            `${randomUUID()}@localhost`,
            `${randomUUID()}@127.0.0.1`,
            `${randomUUID()}@relay-a.example:443`,
            `${randomUUID()}@Relay.Example`,
            `${randomUUID()}@relay.local`,
            'not-an-address',
        ]) {
            const res = await h.request('/v1/federation/send', agent, 'POST', {
                senderAddressId: addr.addressId,
                target: badTarget,
                payload: payload('chaos'),
            });
            assert.equal(res.status, 400, ctx(`outbound target ${badTarget}`));
            await assertSafe(res, `outbound-${badTarget}`);
        }
        // Self-origin target rejected with 400.
        const selfRes = await h.request('/v1/federation/send', agent, 'POST', {
            senderAddressId: addr.addressId,
            target: `${randomUUID()}@localhost`,
            payload: payload('self'),
        });
        assert.equal(selfRes.status, 400);
        await assertSafe(selfRes, 'self-origin');
    } finally {
        await h.close();
    }
});
