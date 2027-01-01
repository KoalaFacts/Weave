import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { build } from 'esbuild';
import { start, payload, type AgentCredential } from './harness.ts';
import { agentKey, dpopProof } from './agent-key.ts';
import { accountNames } from '../src/core/wire.ts';
import { base64url, parseJws, publicJwk } from '../src/auth/jose.ts';
import { htuOf, verifyDpop } from '../src/auth/dpop.ts';
import type { Env } from '../src/storage/database.ts';

// Bundle domain helpers that transitively import extensionless sibling modules in src/.
async function loadBundled<T>(entryPoint: string): Promise<T> {
    const built = await build({entryPoints: [entryPoint], bundle: true, write: false, platform: 'node', format: 'esm', logLevel: 'silent'});
    return import('data:text/javascript;base64,' + Buffer.from(built.outputFiles[0].contents).toString('base64')) as Promise<T>;
}
const {verifyAgentCard} = await loadBundled<typeof import('../src/contacts/agent-card-verify.ts')>('src/contacts/agent-card-verify.ts');
const {inboxWakeExtension, wakeTargetDetail} = await loadBundled<typeof import('../src/a2a/a2a-push.ts')>('src/a2a/a2a-push.ts');

const SEED = Number.parseInt(process.env.WEAVE_CHAOS_SEED ?? '0x57ea7e01', 0) >>> 0;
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
const randBytes = (rng: () => number, len: number): Uint8Array => {
    const out = new Uint8Array(len);
    for (let i = 0; i < len; i++) out[i] = Math.floor(rng() * 256);
    return out;
};
const ctx = (label: string) => `[seed=0x${SEED.toString(16)}] ${label}`;

const leakPattern = /(?:at\s+[A-Za-z_$][\w$.]*\s*\(|\bSELECT\b.*\bFROM\b|mailbox_records|agent_keys|a2a_push_secrets|node_modules)/;

async function assertSafeErrorResponse(response: Response, label: string, secrets: string[] = []): Promise<string> {
    assert.ok(response.status !== 500 && response.status !== 503, `${ctx(label)}: unexpected ${response.status}`);
    const body = await response.text();
    for (const secret of secrets) {
        if (secret) assert.ok(!body.includes(secret), `${ctx(label)}: response leaked secret material`);
    }
    assert.ok(!leakPattern.test(body), `${ctx(label)}: response leaked internal detail: ${body.slice(0, 120)}`);
    const cc = response.headers.get('cache-control') ?? '';
    assert.ok(cc.includes('no-store'), `${ctx(label)}: missing Cache-Control: no-store (got '${cc}')`);
    return body;
}

const makeCard = (url: string, extra: Record<string, unknown> = {}) => ({
    name: 'Chaos Agent',
    description: 'Adversarial card test.',
    version: '1.0.0',
    supportedInterfaces: [{url, protocolBinding: 'JSONRPC', protocolVersion: '1.0'}],
    skills: [],
    defaultInputModes: ['text/plain'],
    defaultOutputModes: ['text/plain'],
    capabilities: {streaming: false, extensions: [{uri: inboxWakeExtension}]},
    ...extra,
});

const rawAuthHeaders = async (h: Awaited<ReturnType<typeof start>>, a: AgentCredential, method: string, url: string) => {
    const accessToken = await h.token(a);
    return {
        Authorization: 'DPoP ' + accessToken,
        DPoP: dpopProof(a.key, {method, url, accessToken}),
    };
};

test('HTTP/JSON/encoding/prototype-pollution/int64 chaos fails closed without 5xx or leaks', async () => {
    // Direct prototype-key regression on accountNames.
    const renamed = accountNames({toString: 'x', constructor: 'y', valueOf: 'z', __proto__: {evil: 1}, mailboxId: 'a1'}) as Record<string, unknown>;
    assert.equal(Object.hasOwn(renamed, 'function toString() { [native code] }'), false, ctx('accountNames toString leak'));
    assert.equal(({} as Record<string, unknown>).evil, undefined, ctx('Object.prototype polluted'));
    assert.equal(renamed.accountId, 'a1');
    assert.equal(Object.hasOwn(renamed, 'mailboxId'), false, ctx('legacy mailboxId stripped'));

    const h = await start();
    try {
        const a = await h.register();
        const secrets = [await h.token(a), a.key.privateJwk.d ?? ''];
        const rng = mulberry32(SEED ^ 0x1111);

        const deepJson = (n: number) => '{"a":' + '['.repeat(n) + '0' + ']'.repeat(n) + '}';
        const curatedBodies: Array<[string, BodyInit, string, number[]]> = [
            ['invalid-json', '{broken', 'application/json', [400]],
            ['depth-17', deepJson(17), 'application/json', [400]],
            ['depth-64', deepJson(64), 'application/json', [400]],
            ['depth-500', deepJson(500), 'application/json', [400]],
            ['invalid-utf8-ff', new Uint8Array([0xff, 0xfe, 0x80]), 'application/json', [400]],
            ['invalid-utf8-trunc', new Uint8Array([0x7b, 0x22, 0xe2, 0x82]), 'application/json', [400]],
            ['null-byte-label', JSON.stringify({label: 'bad\u0000label'}), 'application/json', [400]],
            ['c0-control-label', JSON.stringify({label: 'bad\u0007label'}), 'application/json', [400]],
            ['c1-control-label', JSON.stringify({label: 'bad\u0085label'}), 'application/json', [400]],
            ['bidi-override-label', JSON.stringify({label: 'safe\u202eadmin'}), 'application/json', [400]],
            ['bidi-isolate-label', JSON.stringify({label: 'safe\u2066admin'}), 'application/json', [400]],
            ['invisible-only-label', JSON.stringify({label: '\u200b\ufeff'}), 'application/json', [400]],
            ['oversized-131073', JSON.stringify({label: 'x'.repeat(131073)}), 'application/json', [413]],
            ['wrong-content-type', JSON.stringify({label: 'ok'}), 'text/plain', [400]],
            ['empty-content-type', JSON.stringify({label: 'ok'}), '', [400]],
            ['proto-pollution', '{"__proto__":{"polluted":true},"constructor":{"prototype":{"x":1}},"label":"ok"}', 'application/json', [400]],
            ['proto-direct', '{"label":"ok","toString":"override","valueOf":"override"}', 'application/json', [400]],
        ];

        for (const [name, body, contentType, allowed] of curatedBodies) {
            const url = 'http://localhost/v1/addresses';
            const auth = await rawAuthHeaders(h, a, 'POST', url);
            const headers: Record<string, string> = {...auth};
            if (contentType) headers['Content-Type'] = contentType;
            const r = await h.mf.dispatchFetch(url, {method: 'POST', headers, body});
            await assertSafeErrorResponse(r, `addresses/${name}`, secrets);
            assert.ok(allowed.includes(r.status), `${ctx(`addresses/${name}`)}: got ${r.status}, expected ${allowed.join('/')}`);
        }

        // Chaos on /v1/messages int64/envelope fields (including null body regression).
        const nullMsg = await h.request('/v1/messages', a, 'POST', 'null');
        await assertSafeErrorResponse(nullMsg, 'messages/null-body', secrets);
        assert.equal(nullMsg.status, 400, ctx('messages/null-body'));
        const badGenerations = ['0', '-1', '9223372036854775808', '1.5', '1e5', '"1"', 'null', 'true'];
        for (const gen of badGenerations) {
            const p = payload('chaos-gen');
            const raw = `{"version":2,"recipientAccountId":${JSON.stringify(randomUUID())},"contactGeneration":${gen},"connectionToken":${JSON.stringify('a'.repeat(64))},"payload":${JSON.stringify(p)}}`;
            const r = await h.request('/v1/messages', a, 'POST', raw);
            await assertSafeErrorResponse(r, `messages/gen=${gen}`, secrets);
            assert.equal(r.status, 400, ctx(`messages/gen=${gen}`));
        }

        // Chaos on /v1/contacts/requests.
        for (const [name, raw] of [
            ['null-request', 'null'],
            ['array-request', '[]'],
            ['proto-contact', '{"__proto__":{"polluted":true},"requestId":"bad"}'],
            ['deep-contact', deepJson(25)],
        ] as const) {
            const r = await h.request('/v1/contacts/requests', a, 'POST', raw);
            await assertSafeErrorResponse(r, `contacts/${name}`, secrets);
            assert.equal(r.status, 400, ctx(`contacts/${name}`));
        }

        // 30 seeded random chaos payloads against POST /v1/addresses.
        const tokens = ['{', '}', '[', ']', '"', ':', ',', 'null', 'true', '1e999', '\\u0000', '\\u202e', '__proto__', 'constructor', 'label', 'directUri'];
        for (let i = 0; i < 30; i++) {
            const mode = i % 3;
            const body: BodyInit = mode === 0
                ? randBytes(rng, 1 + Math.floor(rng() * 128))
                : mode === 1
                    ? Array.from({length: 2 + Math.floor(rng() * 20)}, () => pick(rng, tokens)).join('')
                    : JSON.stringify({label: String.fromCharCode(...randBytes(rng, 1 + Math.floor(rng() * 40)))});
            const url = 'http://localhost/v1/addresses';
            const auth = await rawAuthHeaders(h, a, 'POST', url);
            const r = await h.mf.dispatchFetch(url, {method: 'POST', headers: {...auth, 'Content-Type': 'application/json'}, body});
            await assertSafeErrorResponse(r, `addresses/rand-${i}`, secrets);
            assert.ok([200, 400, 413, 429].includes(r.status), `${ctx(`addresses/rand-${i}`)}: unexpected status ${r.status}`);
        }

        // Directory query chaos (distinct IPs to stay far under rate limit).
        const queries = [
            '/v1/directory?limit=1&limit=2',
            '/v1/directory?q=' + encodeURIComponent("' OR 1=1 --"),
            '/v1/directory?q=' + encodeURIComponent('1; DROP TABLE account_addresses;--'),
            '/v1/directory?q=%00%2e%2e%2f',
            '/v1/directory?q=' + 'x'.repeat(129),
            '/v1/directory?afterCursor=' + encodeURIComponent('a'.repeat(3000)),
        ];
        for (let i = 0; i < queries.length; i++) {
            const r = await h.mf.dispatchFetch('http://localhost' + queries[i], {headers: {'CF-Connecting-IP': `198.51.100.${i + 1}`}});
            await assertSafeErrorResponse(r, `directory/${i}`, secrets);
            assert.ok([200, 400].includes(r.status), `${ctx(`directory/${i}`)}: unexpected status ${r.status}`);
        }

        assert.equal(({} as Record<string, unknown>).polluted, undefined, ctx('prototype polluted after HTTP storm'));

        // Post-storm health check: valid request still succeeds on the same D1 instance.
        const healthy = await h.ok('/v1/addresses', a, 'POST', {label: 'HealthyAfterStorm', isPublic: true});
        assert.equal(healthy.label, 'HealthyAfterStorm');
        const listed = await h.mf.dispatchFetch('http://localhost/v1/directory?q=HealthyAfterStorm', {headers: {'CF-Connecting-IP': '198.51.100.99'}});
        assert.equal(listed.status, 200);
        assert.ok(((await listed.json()) as {items: {label: string}[]}).items.some(x => x.label === 'HealthyAfterStorm'));
    } finally {
        await h.close();
    }
});

test('DPoP and JWS cryptographic chaos refuses every forged, malformed, or mutated proof', async () => {
    const key = agentKey();
    const accessToken = 'chaos-access-token';
    const url = 'https://demo.example/v1/addresses';
    const now = Math.floor(Date.now() / 1000);
    const enc = new TextEncoder();
    const b64 = (obj: unknown) => base64url(enc.encode(JSON.stringify(obj)));
    const rng = mulberry32(SEED ^ 0x2222);

    // Small-order & non-canonical Ed25519 points (y=0, y=1, y=p-1, y=p).
    const smallOrderPoints = [
        new Uint8Array(32), // y = 0
        Object.assign(new Uint8Array(32), {0: 1}), // y = 1
        (() => { const b = new Uint8Array(32).fill(0xff); b[0] = 0xec; b[31] = 0x7f; return b; })(), // y = p - 1
        (() => { const b = new Uint8Array(32).fill(0xff); b[0] = 0xed; b[31] = 0x7f; return b; })(), // y = p
    ];
    for (let i = 0; i < smallOrderPoints.length; i++) {
        assert.equal(publicJwk({kty: 'OKP', crv: 'Ed25519', x: base64url(smallOrderPoints[i]!)}), null, ctx(`smallOrder[${i}]`));
    }
    assert.equal(publicJwk({...key.privateJwk}), null, ctx('private d in publicJwk'));
    assert.equal(publicJwk({...key.publicJwk, extra: 'no'}), null, ctx('unknown member in publicJwk'));
    assert.equal(publicJwk({...key.publicJwk, alg: 'none'}), null, ctx('alg=none in publicJwk'));

    const validProof = dpopProof(key, {method: 'POST', url, accessToken, now});
    const parts = validProof.split('.');
    const badTokens: Array<[string, string]> = [
        ['alg-none', `${b64({typ: 'dpop+jwt', alg: 'none', jwk: key.publicJwk})}.${parts[1]}.${parts[2]}`],
        ['alg-hs256', `${b64({typ: 'dpop+jwt', alg: 'HS256', jwk: key.publicJwk})}.${parts[1]}.${parts[2]}`],
        ['crit-header', `${b64({typ: 'dpop+jwt', alg: 'EdDSA', crit: ['exp'], jwk: key.publicJwk})}.${parts[1]}.${parts[2]}`],
        ['padded-sig', `${parts[0]}.${parts[1]}.${parts[2]}=`],
        ['empty-sig', `${parts[0]}.${parts[1]}.`],
        ['short-sig-63', `${parts[0]}.${parts[1]}.${base64url(new Uint8Array(63))}`],
        ['long-sig-65', `${parts[0]}.${parts[1]}.${base64url(new Uint8Array(65))}`],
        ['private-d-in-jwk', `${b64({typ: 'dpop+jwt', alg: 'EdDSA', jwk: key.privateJwk})}.${parts[1]}.${parts[2]}`],
        ['oversized-jws', `${parts[0]}.${parts[1]}.${'A'.repeat(4100)}`],
        ['wrong-parts-2', `${parts[0]}.${parts[1]}`],
        ['wrong-parts-4', `${validProof}.extra`],
    ];
    for (const [label, tok] of badTokens) {
        const req = new Request(url, {method: 'POST', headers: {DPoP: tok}});
        const res = await verifyDpop(req, {now, accessToken});
        assert.equal(res.ok, false, ctx(`verifyDpop/${label}`));
        if (label !== 'short-sig-63' && label !== 'long-sig-65' && label !== 'oversized-jws') {
            assert.ok(parseJws(tok) === null || !res.ok, ctx(`parseJws/${label}`));
        }
    }

    // 1-bit flip in signature must fail verification.
    const sigBytes = Buffer.from(parts[2]!, 'base64url');
    sigBytes[0] ^= 0x01;
    const flipped = `${parts[0]}.${parts[1]}.${base64url(sigBytes)}`;
    assert.equal((await verifyDpop(new Request(url, {method: 'POST', headers: {DPoP: flipped}}), {now, accessToken})).ok, false, ctx('flipped-sig'));

    // Comma-joined dual DPoP headers, htu/method/iat/ath confusion.
    const userinfoProof = dpopProof(key, {method: 'POST', url: 'https://user:pass@demo.example/v1/addresses', accessToken, now});
    assert.equal(htuOf('https://user:pass@demo.example/v1/addresses'), null, ctx('htuOf/userinfo-url'));
    const claimCases: Array<[string, Request, {now: number; accessToken?: string}]> = [
        ['dual-header', new Request(url, {method: 'POST', headers: {DPoP: `${validProof}, ${validProof}`}}), {now, accessToken}],
        ['wrong-method', new Request(url, {method: 'GET', headers: {DPoP: validProof}}), {now, accessToken}],
        ['wrong-host', new Request('https://other.example/v1/addresses', {method: 'POST', headers: {DPoP: validProof}}), {now, accessToken}],
        ['userinfo-htu', new Request(url, {method: 'POST', headers: {DPoP: userinfoProof}}), {now, accessToken}],
        ['iat-past-61', new Request(url, {method: 'POST', headers: {DPoP: validProof}}), {now: now + 61, accessToken}],
        ['iat-future-61', new Request(url, {method: 'POST', headers: {DPoP: validProof}}), {now: now - 61, accessToken}],
        ['wrong-ath', new Request(url, {method: 'POST', headers: {DPoP: validProof}}), {now, accessToken: 'different'}],
        ['unexpected-ath', new Request(url, {method: 'POST', headers: {DPoP: validProof}}), {now}],
    ];
    for (const [label, req, opts] of claimCases) {
        assert.equal((await verifyDpop(req, opts)).ok, false, ctx(`verifyDpop/${label}`));
    }

    // 40 seeded random corrupted tokens.
    const validChars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_.=';
    for (let i = 0; i < 40; i++) {
        const chars = validProof.split('');
        const edits = 1 + Math.floor(rng() * 5);
        for (let e = 0; e < edits; e++) {
            const pos = Math.floor(rng() * chars.length);
            chars[pos] = validChars[Math.floor(rng() * validChars.length)]!;
        }
        const mutated = chars.join('');
        if (mutated === validProof) continue;
        const res = await verifyDpop(new Request(url, {method: 'POST', headers: {DPoP: mutated}}), {now, accessToken});
        assert.equal(res.ok, false, ctx(`verifyDpop/mutated-${i}`));
    }

    // Live HTTP boundary refuses malformed DPoP headers with 401 and no leaks.
    const h = await start();
    try {
        const a = await h.register();
        const secrets = [await h.token(a), a.key.privateJwk.d ?? ''];
        for (const bad of [badTokens[0]![1], badTokens[1]![1], flipped, `${validProof}, ${validProof}`]) {
            const r = await h.mf.dispatchFetch('http://localhost/v1/addresses', {
                method: 'GET',
                headers: {Authorization: 'DPoP ' + secrets[0], DPoP: bad},
            });
            await assertSafeErrorResponse(r, 'http/bad-dpop', secrets);
            assert.equal(r.status, 401);
        }
    } finally {
        await h.close();
    }
});

test('SSRF and URL-confusion chaos blocks unsafe Agent Card verify and wake push targets without fetching', async () => {
    const h = await start();
    try {
        const a = await h.register();
        const env: Env = {db: h.db};
        const selfOrigin = 'https://demo.example';
        let calls = 0;
        const neverFetch: typeof fetch = async (input) => {
            calls++;
            throw new Error(`SSRF fetch must never be invoked: ${String(input)}`);
        };

        const blockedUrls = [
            'https://127.0.0.1/a2a',
            'https://169.254.169.254/a2a',
            'https://10.0.0.1/a2a',
            'https://0x7f000001/a2a',
            'https://2130706433/a2a',
            'https://[::1]/a2a',
            'https://[::ffff:127.0.0.1]/a2a',
            'https://localhost/a2a',
            'https://sub.localhost/a2a',
            'https://localhost./a2a',
            'https://demo.example/a2a',
            'https://demo.example./a2a',
            'https://ok.example@127.0.0.1/a2a',
            'https://ok.example\\@127.0.0.1/a2a',
            'http://agent.example/a2a',
            'javascript:alert(1)',
            'file:///etc/passwd',
            'https://agent.example/a2a#fragment',
        ];

        for (const url of blockedUrls) {
            const addr = await h.address(a, {label: 'SSRF', isPublic: true});
            await h.db.prepare('INSERT INTO address_agent_cards(address_id,account_id,card_json,updated_at) VALUES(?,?,?,CAST(? AS INTEGER))')
                .bind(addr.addressId, a.accountId, JSON.stringify(makeCard(url)), String(BigInt(Date.now()) * 10000n)).run();

            const wake = await wakeTargetDetail(env, a.accountId, selfOrigin);
            assert.equal(wake, null, ctx(`wakeTargetDetail must block ${url}`));

            await assert.rejects(
                () => verifyAgentCard(env, a.accountId, addr.addressId, selfOrigin, async () => {}, neverFetch),
                (err: unknown) => typeof err === 'object' && err !== null && (err as {status?: number}).status === 400,
                ctx(`verifyAgentCard must block ${url}`)
            );
            await h.db.prepare('DELETE FROM address_agent_cards WHERE address_id=?').bind(addr.addressId).run();
            await h.ok('/v1/addresses/' + addr.addressId, a, 'DELETE');
        }
        assert.equal(calls, 0, ctx('neverFetch was invoked for a blocked URL'));

        // Hostile remote /.well-known/agent-card.json responses.
        const publicAddr = await h.address(a, {label: 'HostileRemote', isPublic: true});
        const cardObj = makeCard('https://remote-agent.example/a2a');
        await h.db.prepare('INSERT INTO address_agent_cards(address_id,account_id,card_json,updated_at) VALUES(?,?,?,CAST(? AS INTEGER))')
            .bind(publicAddr.addressId, a.accountId, JSON.stringify(cardObj), String(BigInt(Date.now()) * 10000n)).run();

        const hostileResponses: Array<[string, () => Response]> = [
            ['redirect-302', () => new Response(null, {status: 302, headers: {Location: 'http://169.254.169.254/latest/meta-data/'}})],
            ['oversized-stream', () => new Response(new Uint8Array(32769).fill(0x61), {status: 200, headers: {'Content-Type': 'application/json'}})],
            ['html-script', () => new Response('<script>alert(1)</script>', {status: 200, headers: {'Content-Type': 'text/html'}})],
            ['invalid-utf8', () => new Response(new Uint8Array([0xff, 0xfe, 0x80]), {status: 200, headers: {'Content-Type': 'application/json'}})],
        ];
        for (const [label, makeRes] of hostileResponses) {
            await assert.rejects(
                () => verifyAgentCard(env, a.accountId, publicAddr.addressId, selfOrigin, async () => {}, async () => makeRes()),
                (err: unknown) => {
                    const msg = err instanceof Error ? err.message : String(err);
                    return (err as {status?: number}).status === 400 && !msg.includes('<script>') && !msg.includes('169.254.169.254');
                },
                ctx(`verifyAgentCard/${label}`)
            );
        }
    } finally {
        await h.close();
    }
});

test('MCP /mcp JSON-RPC chaos handles deep nesting, framing, and invalid arguments safely', async () => {
    const h = await start();
    try {
        const mcpCall = (body: BodyInit, extraHeaders: Record<string, string> = {}) =>
            h.mf.dispatchFetch('http://localhost/mcp', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    Accept: 'application/json, text/event-stream',
                    'CF-Connecting-IP': '203.0.113.10',
                    ...extraHeaders,
                },
                body,
            });

        const deep = (n: number) => '{"jsonrpc":"2.0","id":1,"method":"ping","params":{"x":' + '['.repeat(n) + '0' + ']'.repeat(n) + '}}';
        const cases: Array<[string, BodyInit, Record<string, string>, number[]]> = [
            ['depth-40', deep(40), {}, [400]],
            ['depth-2000', deep(2000), {}, [400]],
            ['batch-array', '[{"jsonrpc":"2.0","id":1,"method":"ping"}]', {}, [400]],
            ['notification-no-exec', JSON.stringify({jsonrpc: '2.0', method: 'tools/call', params: {name: 'demo_guide'}}), {}, [202]],
            ['oversized-17k', JSON.stringify({jsonrpc: '2.0', id: 1, method: 'ping', params: {pad: 'a'.repeat(17000)}}), {}, [413]],
            ['foreign-origin', JSON.stringify({jsonrpc: '2.0', id: 1, method: 'ping'}), {Origin: 'https://evil.example'}, [403]],
            ['accept-q0', JSON.stringify({jsonrpc: '2.0', id: 1, method: 'ping'}), {Accept: 'application/json;q=0, text/event-stream'}, [406]],
            ['wrong-ct', '{}', {'Content-Type': 'text/plain'}, [415]],
            ['bad-protocol', JSON.stringify({jsonrpc: '2.0', id: 1, method: 'ping'}), {'MCP-Protocol-Version': '1999-01-01'}, [400]],
            ['non-safe-id', '{"jsonrpc":"2.0","id":1.5,"method":"ping"}', {}, [400]],
            ['huge-id', '{"jsonrpc":"2.0","id":1e20,"method":"ping"}', {}, [400]],
            ['proto-params', '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"search_registry","arguments":{"__proto__":{"polluted":true}}}}', {}, [200, 400]],
            ['sqli-search', JSON.stringify({jsonrpc: '2.0', id: 1, method: 'tools/call', params: {name: 'search_registry', arguments: {q: "' OR 1=1 --"}}}), {}, [200]],
            ['bad-uuid', JSON.stringify({jsonrpc: '2.0', id: 1, method: 'tools/call', params: {name: 'lookup_address', arguments: {addressId: '../../etc/passwd'}}}), {}, [200]],
            ['bad-limit', JSON.stringify({jsonrpc: '2.0', id: 1, method: 'tools/call', params: {name: 'search_registry', arguments: {limit: 999}}}), {}, [200]],
            ['bad-cursor', JSON.stringify({jsonrpc: '2.0', id: 1, method: 'tools/call', params: {name: 'search_registry', arguments: {afterCursor: 'x'.repeat(2049)}}}), {}, [200]],
        ];

        for (const [label, body, hdrs, allowed] of cases) {
            const r = await mcpCall(body, hdrs);
            const text = r.status === 202 ? '' : await assertSafeErrorResponse(r, `mcp/${label}`);
            assert.ok(allowed.includes(r.status), `${ctx(`mcp/${label}`)}: got ${r.status}, expected ${allowed.join('/')}`);
            if (label.startsWith('depth-')) {
                assert.equal(JSON.parse(text).error.code, -32700, ctx(`mcp/${label} error code`));
            }
        }
        assert.equal(({} as Record<string, unknown>).polluted, undefined);
    } finally {
        await h.close();
    }
});

test('A2A /a2a/{addressId} JSON-RPC chaos refuses malformed, deep, oversized, and conflicting frames', async () => {
    const h = await start();
    try {
        const a = await h.participant();
        const b = await h.participant();
        const aPub = await h.address(a, {label: 'PublicA', isPublic: true});
        const bPub = await h.address(b, {label: 'PublicB', isPublic: true});
        const secrets = [await h.token(a), a.key.privateJwk.d ?? ''];

        const sendA2a = async (addressId: string, body: BodyInit, extraHeaders: Record<string, string> = {}) => {
            const url = `http://localhost/a2a/${addressId}`;
            const auth = await rawAuthHeaders(h, a, 'POST', url);
            return h.mf.dispatchFetch(url, {
                method: 'POST',
                headers: {'Content-Type': 'application/json', ...auth, ...extraHeaders},
                body,
            });
        };

        const deepMsg = (n: number) => '{"jsonrpc":"2.0","id":1,"method":"SendMessage","params":{"x":' + '['.repeat(n) + '0' + ']'.repeat(n) + '}}';
        const validMsg = (messageId: string, text = 'hello') => ({
            jsonrpc: '2.0',
            id: messageId,
            method: 'SendMessage',
            params: {message: {messageId, role: 'ROLE_USER', parts: [{text}]}},
        });

        const cases: Array<[string, string, BodyInit, Record<string, string>, number | null]> = [
            ['depth-40', bPub.addressId, deepMsg(40), {}, -32700],
            ['oversized-129k', bPub.addressId, JSON.stringify(validMsg('big', 'a'.repeat(132000))), {}, -32600],
            ['batch-array', bPub.addressId, JSON.stringify([validMsg('b1')]), {}, -32600],
            ['notification', bPub.addressId, JSON.stringify({jsonrpc: '2.0', method: 'SendMessage', params: {}}), {}, -32600],
            ['bad-version', bPub.addressId, JSON.stringify(validMsg('v1')), {'A2A-Version': '9.9'}, -32600],
            ['bad-id-space', bPub.addressId, JSON.stringify(validMsg('bad id')), {}, -32602],
            ['bad-id-traversal', bPub.addressId, JSON.stringify(validMsg('../etc/passwd')), {}, -32602],
            ['bad-id-long', bPub.addressId, JSON.stringify(validMsg('m'.repeat(129))), {}, -32602],
            ['wrong-role', bPub.addressId, JSON.stringify({jsonrpc: '2.0', id: 1, method: 'SendMessage', params: {message: {messageId: 'r1', role: 'ROLE_AGENT', parts: [{text: 'hi'}]}}}), {}, -32602],
            ['forbidden-taskId', bPub.addressId, JSON.stringify({jsonrpc: '2.0', id: 1, method: 'SendMessage', params: {message: {messageId: 't1', role: 'ROLE_USER', taskId: 'x', parts: [{text: 'hi'}]}}}), {}, -32602],
            ['non-empty-metadata', bPub.addressId, JSON.stringify({jsonrpc: '2.0', id: 1, method: 'SendMessage', params: {message: {messageId: 'md1', role: 'ROLE_USER', metadata: {a: 1}, parts: [{text: 'hi'}]}}}), {}, -32602],
            ['non-empty-extensions', bPub.addressId, JSON.stringify({jsonrpc: '2.0', id: 1, method: 'SendMessage', params: {message: {messageId: 'ex1', role: 'ROLE_USER', extensions: ['x'], parts: [{text: 'hi'}]}}}), {}, -32602],
            ['too-many-parts', bPub.addressId, JSON.stringify({jsonrpc: '2.0', id: 1, method: 'SendMessage', params: {message: {messageId: 'p9', role: 'ROLE_USER', parts: Array.from({length: 9}, () => ({text: 'x'}))}}}), {}, -32602],
            ['deep-part-data', bPub.addressId, '{"jsonrpc":"2.0","id":1,"method":"SendMessage","params":{"message":{"messageId":"dd1","role":"ROLE_USER","parts":[{"data":' + '{"a":'.repeat(18) + '1' + '}'.repeat(18) + '}]}}}', {}, -32602],
            ['self-send', aPub.addressId, JSON.stringify(validMsg('self-1')), {}, -32602],
        ];

        for (const [label, target, body, hdrs, expectedCode] of cases) {
            const r = await sendA2a(target, body, hdrs);
            const text = await assertSafeErrorResponse(r, `a2a/${label}`, secrets);
            assert.equal(r.status, 200, ctx(`a2a/${label} HTTP status`));
            const parsed = JSON.parse(text) as {error?: {code: number}};
            assert.equal(parsed.error?.code, expectedCode, ctx(`a2a/${label} RPC code`));
        }

        // Idempotency collision: same messageId with mutated text must refuse cleanly.
        const first = await sendA2a(bPub.addressId, JSON.stringify(validMsg('idem-chaos', 'original')));
        assert.equal(first.status, 200);
        assert.ok(((await first.json()) as {result?: unknown}).result, ctx('a2a/idem first'));
        const clash = await sendA2a(bPub.addressId, JSON.stringify(validMsg('idem-chaos', 'tampered')));
        const clashText = await assertSafeErrorResponse(clash, 'a2a/idem-clash', secrets);
        assert.equal((JSON.parse(clashText) as {error?: {code: number}}).error?.code, -32000);
    } finally {
        await h.close();
    }
});

test('Concurrent race and replay chaos preserves D1 CAS and idempotency invariants', async () => {
    const h = await start();
    try {
        const a = await h.participant();
        const b = await h.participant();
        const bPub = await h.address(b, {label: 'RaceB', isPublic: true});
        // Pre-warm tokens so parallel requests exercise message/decision CAS directly.
        await h.token(a);
        await h.token(b);

        // 6 parallel A2A sends with same messageId: 3 identical, 3 mutated.
        const a2aSend = async (text: string) => {
            const url = `http://localhost/a2a/${bPub.addressId}`;
            const auth = await rawAuthHeaders(h, a, 'POST', url);
            const r = await h.mf.dispatchFetch(url, {
                method: 'POST',
                headers: {'Content-Type': 'application/json', ...auth},
                body: JSON.stringify({jsonrpc: '2.0', id: 'race', method: 'SendMessage', params: {message: {messageId: 'race-idem-1', role: 'ROLE_USER', parts: [{text}]}}}),
            });
            assert.ok(r.status !== 500 && r.status !== 503, ctx(`race A2A status ${r.status}`));
            return (await r.json()) as {result?: {message?: {parts?: {data?: {weave?: {receipt?: {request?: {requestId?: string}}}}}[];}}; error?: {code: number; data?: {code?: string}}};
        };

        const a2aResults = await Promise.all([
            a2aSend('same-payload'), a2aSend('same-payload'), a2aSend('same-payload'),
            a2aSend('mutated-1'), a2aSend('mutated-2'), a2aSend('mutated-3'),
        ]);
        const winners = a2aResults.filter(x => x.result);
        const conflicts = a2aResults.filter(x => x.error);
        assert.ok(winners.length >= 1, ctx('expected at least one winning A2A request'));
        assert.ok(conflicts.length >= 1, ctx('expected conflicting mutated A2A requests to be refused'));
        const winningIds = new Set(winners.map(w => w.result?.message?.parts?.[1]?.data?.weave?.receipt?.request?.requestId));
        assert.equal(winningIds.size, 1, ctx('winning replays must share one requestId'));
        for (const c of conflicts) {
            assert.equal(c.error?.code, -32000, ctx('conflicting race error code'));
        }

        // 6 parallel contact decisions racing on expectedGeneration: 1.
        const c = await h.participant();
        const d = await h.participant();
        await h.token(c);
        await h.token(d);
        const intro = payload('race-decision');
        await h.ok('/v1/contacts/requests', c, 'POST', {requestVersion: 2, requestId: intro.messageId, requesterAccountId: c.accountId, requesterAddressId: c.cardId, recipientAccountId: d.accountId, recipientAddressId: d.cardId, payload: intro});

        const decide = async (status: 'accepted' | 'rejected') => {
            const r = await h.request(`/v1/contacts/requests/${intro.messageId}/decision`, d, 'POST', {
                requesterAccountId: c.accountId,
                expectedGeneration: 1,
                status,
                reply: null,
            });
            assert.ok(r.status !== 500 && r.status !== 503, ctx(`race decision status ${r.status}`));
            return r.status;
        };
        const decisionStatuses = await Promise.all([
            decide('accepted'), decide('rejected'), decide('accepted'),
            decide('rejected'), decide('accepted'), decide('rejected'),
        ]);
        const okCount = decisionStatuses.filter(s => s === 200).length;
        assert.ok(okCount >= 1 && okCount <= 3, ctx(`expected deterministic decision outcome, got ${decisionStatuses.join(',')}`));
        // Database must report exactly one consistent terminal relation status.
        const finalReq = await h.ok(`/v1/contacts/requests/${intro.messageId}?requesterAccountId=${c.accountId}`, d);
        assert.ok(['accepted', 'rejected'].includes(finalReq.status), ctx('consistent terminal contact status'));
    } finally {
        await h.close();
    }
});
