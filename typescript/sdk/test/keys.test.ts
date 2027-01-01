import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
    addKey, createKey, listKeys, loadKey, RateLimitedError, redeemRecoveryCode, revokeKey, WeaveHttpError,
    type AccessToken, type AgentKey, type HelperOptions,
} from '../src/index.ts';

const origin = 'https://relay.example';
const accountId = '0f8fad5b-d9cb-469f-a165-70867728950e';
const requestId = '22222222-3333-4444-8555-66666666aaaa';
const token: AccessToken = {token: 'T'.repeat(43), expiresAt: '2026-11-01T00:15:00.000Z', accountId};
const renewedToken = 'R'.repeat(43);
const recoveryCode = 'C'.repeat(43);
const secretBody = 'xyzSECRETbodytext';
const fixedNowMs = 1_793_491_200_000;
const fixedIat = 1_793_491_200;

const json = (value: unknown, status = 200, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(value), {status, headers: {'Content-Type': 'application/json', ...headers}});

const keySummary = (kid: string, overrides: Record<string, unknown> = {}) => ({
    kid, label: null, createdAt: '2026-11-01T00:00:00Z', lastUsedAt: null, coolingUntil: null, ...overrides,
});

const keyRequestView = (kid: string, endorsedBy: string, overrides: Record<string, unknown> = {}) => ({
    requestId, agentId: accountId, kid, label: 'Backup', endorsedBy, status: 'pending',
    createdAt: '2026-11-01T00:00:00Z', expiresAt: '2026-11-02T00:00:00Z', decidedAt: null, ...overrides,
});

async function withKeys<T>(fn: (primary: AgentKey, backup: AgentKey) => Promise<T>): Promise<T> {
    const dir = await mkdtemp(join(tmpdir(), 'weave-agent-key-keys-'));
    try {
        await createKey(join(dir, 'primary.jwk'));
        await createKey(join(dir, 'backup.jwk'));
        return await fn(await loadKey(join(dir, 'primary.jwk')), await loadKey(join(dir, 'backup.jwk')));
    } finally { await rm(dir, {recursive: true, force: true}); }
}

async function verifyJws(jws: string, key: AgentKey): Promise<{header: Record<string, unknown>; payload: Record<string, unknown>}> {
    const parts = jws.split('.');
    assert.equal(parts.length, 3);
    const cryptoKey = await crypto.subtle.importKey('jwk', key.publicJwk, {name: 'Ed25519'}, false, ['verify']);
    const data = new TextEncoder().encode(`${parts[0]}.${parts[1]}`);
    const sig = Buffer.from(parts[2]!, 'base64url');
    assert.equal(await crypto.subtle.verify({name: 'Ed25519'}, cryptoKey, sig, data), true, 'JWS signature must verify');
    return {
        header: JSON.parse(Buffer.from(parts[0]!, 'base64url').toString('utf8')) as Record<string, unknown>,
        payload: JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8')) as Record<string, unknown>,
    };
}

test('keys_ListAdd200Add202RevokeAndRecover_SendExactRequestsAndVerifySignatures', () => withKeys(async (primary, backup) => {
    const seen: {url: string; init: RequestInit}[] = [];
    const recordFetch = (respond: (url: string, init: RequestInit) => Response): HelperOptions => ({
        now: () => fixedNowMs,
        fetch: (async (input: string | URL | Request, init: RequestInit = {}) => {
            seen.push({url: String(input), init});
            return respond(String(input), init);
        }) as typeof fetch,
    });

    const listed = await listKeys(origin, primary, token, recordFetch(() => json({items: [keySummary(primary.kid)]})));
    assert.equal(listed.items[0]!.kid, primary.kid);
    assert.equal(seen[0]!.url, `${origin}/v1/keys`);
    assert.equal(seen[0]!.init.method, 'GET');
    assert.equal((seen[0]!.init.headers as Record<string, string>).Authorization, 'DPoP ' + token.token);

    const added = await addKey(origin, primary, token, backup, {label: 'Backup'},
        recordFetch(() => json(keySummary(backup.kid, {label: 'Backup', coolingUntil: '2026-11-02T00:00:00Z'}), 200)));
    assert.equal(added.status, 'added');
    assert.equal(added.key.kid, backup.kid);
    assert.equal(seen[1]!.url, `${origin}/v1/keys`);
    assert.equal(seen[1]!.init.method, 'POST');
    const body = JSON.parse(String(seen[1]!.init.body)) as {proof: string; endorsement: string; label: string};
    assert.equal(body.label, 'Backup');
    const proof = await verifyJws(body.proof, backup);
    assert.deepEqual(proof.header, {alg: 'EdDSA', typ: 'weave-key-proof+jwt', jwk: backup.publicJwk});
    assert.deepEqual(proof.payload, {aud: `${origin}/v1/keys`, sub: accountId, iat: fixedIat});
    const endorsement = await verifyJws(body.endorsement, primary);
    assert.deepEqual(endorsement.header, {alg: 'EdDSA', typ: 'weave-key-endorsement+jwt', kid: primary.kid});
    assert.deepEqual(endorsement.payload, {aud: `${origin}/v1/keys`, sub: accountId, iat: fixedIat, newKid: backup.kid});

    const pending = await addKey(origin, primary, token, backup, {},
        recordFetch(() => json(keyRequestView(backup.kid, primary.kid), 202)));
    assert.equal(pending.status, 'pending');
    assert.equal(pending.request.requestId, requestId);
    assert.equal('label' in JSON.parse(String(seen[2]!.init.body)), false);

    const revoked = await revokeKey(origin, primary, token, backup.kid,
        recordFetch(() => json({kid: backup.kid, revokedAt: '2026-11-01T00:10:00Z'})));
    assert.equal(revoked.kid, backup.kid);
    assert.equal(revoked.revokedAt, '2026-11-01T00:10:00Z');
    assert.equal(seen[3]!.url, `${origin}/v1/keys/${backup.kid}`);
    assert.equal(seen[3]!.init.method, 'DELETE');

    const recovered = await redeemRecoveryCode(origin, backup, accountId, recoveryCode, {label: 'Recovered'},
        recordFetch(() => json(keySummary(backup.kid, {label: 'Recovered'}))));
    assert.equal(recovered.key.kid, backup.kid);
    assert.equal(seen[4]!.url, `${origin}/v1/key-requests`);
    assert.equal(seen[4]!.init.method, 'POST');
    assert.equal(seen[4]!.init.redirect, 'manual');
    const recoverHeaders = seen[4]!.init.headers as Record<string, string>;
    assert.equal('Authorization' in recoverHeaders, false);
    const dpop = await verifyJws(recoverHeaders.DPoP!, backup);
    assert.equal(dpop.header.typ, 'dpop+jwt');
    assert.equal(dpop.payload.htm, 'POST');
    assert.equal(dpop.payload.htu, `${origin}/v1/key-requests`);
    assert.equal('ath' in dpop.payload, false);
    assert.deepEqual(JSON.parse(String(seen[4]!.init.body)), {agentId: accountId, code: recoveryCode, label: 'Recovered'});

    const limitedBefore = seen.length;
    await assert.rejects(
        redeemRecoveryCode(origin, backup, accountId, recoveryCode, {},
            recordFetch(() => json({code: 'capacity'}, 429, {'Retry-After': '120'}))),
        (error: unknown) => error instanceof RateLimitedError && error.status === 429 && error.retryAfter === 120);
    assert.equal(seen.length, limitedBefore + 1, '429 on recover-key is never retried');
}));

test('keys_InvalidInputsRefusedBeforeAnyRequest_NeverEchoRecoveryCode', () => withKeys(async (primary, backup) => {
    let calls = 0;
    const options: HelperOptions = {fetch: (async () => { calls++; return json({}); }) as typeof fetch};
    await assert.rejects(addKey('http://example.test', primary, token, backup, {}, options), TypeError);
    for (const badLabel of ['', '   ', 'x'.repeat(65)]) {
        await assert.rejects(addKey(origin, primary, token, backup, {label: badLabel}, options), TypeError);
        await assert.rejects(redeemRecoveryCode(origin, backup, accountId, recoveryCode, {label: badLabel}, options), TypeError);
    }
    for (const badKid of ['', 'short', 'K'.repeat(42), 'K'.repeat(44), '../keys', 'K'.repeat(42) + '=']) {
        await assert.rejects(revokeKey(origin, primary, token, badKid, options), TypeError);
    }
    for (const badAccount of ['', '   ', 'bad\naccount', 'x'.repeat(129)]) {
        await assert.rejects(redeemRecoveryCode(origin, backup, badAccount, recoveryCode, {}, options), TypeError);
    }
    const secretBadCode = 'BADCODE_xyzSECRET';
    for (const badCode of ['', 'short', secretBadCode, 'C'.repeat(42) + '+']) {
        await assert.rejects(redeemRecoveryCode(origin, backup, accountId, badCode, {}, options),
            (error: unknown) => error instanceof TypeError && !error.message.includes('xyz'));
    }
    assert.equal(calls, 0);
}));

test('keys_ErrorAndMismatchedResponses_NeverEchoBodyAndRejectIdentityDrift', () => withKeys(async (primary, backup) => {
    const fixed = (response: Response): HelperOptions => ({now: () => fixedNowMs, fetch: (async () => response) as typeof fetch});

    await assert.rejects(listKeys(origin, primary, token, fixed(json({code: '<b>' + secretBody}, 403))),
        (error: unknown) => error instanceof WeaveHttpError && error.status === 403
            && error.code === 'unexpected-error-code' && !error.message.includes('xyz'));

    for (const badResponse of [
        new Response(secretBody, {status: 200, headers: {'Content-Type': 'text/html'}}),
        json({items: [{...keySummary(primary.kid), kid: 'bad'}]}),
    ]) {
        await assert.rejects(listKeys(origin, primary, token, fixed(badResponse)),
            (error: unknown) => error instanceof WeaveHttpError && error.code === 'unexpected-response' && !error.message.includes('xyz'));
    }

    const cases: (() => Promise<unknown>)[] = [
        () => addKey(origin, primary, token, backup, {}, fixed(json(keySummary(primary.kid), 200))),
        () => addKey(origin, primary, token, backup, {}, fixed(json(keyRequestView(backup.kid, primary.kid, {agentId: 'other'}), 202))),
        () => addKey(origin, primary, token, backup, {}, fixed(json(keyRequestView(backup.kid, primary.kid, {kid: primary.kid}), 202))),
        () => addKey(origin, primary, token, backup, {}, fixed(json(keyRequestView(backup.kid, primary.kid, {endorsedBy: backup.kid}), 202))),
        () => addKey(origin, primary, token, backup, {}, fixed(json(keyRequestView(backup.kid, primary.kid, {requestId: 'BAD'}), 202))),
        () => addKey(origin, primary, token, backup, {}, fixed(json(keyRequestView(backup.kid, primary.kid, {status: 'approved'}), 202))),
        () => addKey(origin, primary, token, backup, {}, fixed(json(keySummary(backup.kid), 201))),
        () => revokeKey(origin, primary, token, backup.kid, fixed(json({kid: primary.kid, revokedAt: '2026-11-01T00:10:00Z'}))),
        () => revokeKey(origin, primary, token, backup.kid, fixed(json({kid: backup.kid, revokedAt: null}))),
        () => redeemRecoveryCode(origin, backup, accountId, recoveryCode, {}, fixed(json(keySummary(primary.kid)))),
    ];
    for (const run of cases) {
        await assert.rejects(run(), (error: unknown) => error instanceof WeaveHttpError && error.code === 'unexpected-response');
    }

    // 401 renews once for authenticated addKey/revokeKey, never for redeemRecoveryCode.
    for (const op of ['add', 'revoke'] as const) {
        let calls = 0;
        const urls: string[] = [];
        const options: HelperOptions = {
            now: () => fixedNowMs,
            fetch: (async (input: string | URL | Request) => {
                const url = String(input);
                urls.push(url);
                if (url === `${origin}/v1/token`) return json({access_token: renewedToken, token_type: 'DPoP', expires_in: 900});
                calls++;
                if (calls === 1) return json({code: 'unauthenticated'}, 401);
                return op === 'add' ? json(keySummary(backup.kid), 200) : json({kid: backup.kid, revokedAt: '2026-11-01T00:10:00Z'});
            }) as typeof fetch,
        };
        const result = op === 'add'
            ? await addKey(origin, primary, token, backup, {}, options)
            : await revokeKey(origin, primary, token, backup.kid, options);
        assert.equal(result.token.token, renewedToken);
        assert.equal(urls[1], `${origin}/v1/token`);
    }

    let recoverCalls = 0;
    await assert.rejects(
        redeemRecoveryCode(origin, backup, accountId, recoveryCode, {}, {
            now: () => fixedNowMs,
            fetch: (async () => { recoverCalls++; return json({code: 'unauthenticated'}, 401); }) as typeof fetch,
        }),
        (error: unknown) => error instanceof WeaveHttpError && error.status === 401 && error.code === 'unauthenticated');
    assert.equal(recoverCalls, 1, '401 on redeemRecoveryCode is never retried');
}));
