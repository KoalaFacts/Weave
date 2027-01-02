import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const accountId = '0f8fad5b-d9cb-469f-a165-70867728950e';
const peerId = '11111111-2222-4333-8444-55555555aaaa';
const requestId = '22222222-3333-4444-8555-66666666aaaa';
const messageId = '33333333-4444-7555-8666-77777777bbbb';
const missingMessageId = '44444444-5555-7666-8777-88888888cccc';
const issuedToken = 'T'.repeat(43);
const validKid = 'K'.repeat(43);
const leadingHyphenKid = '-' + 'K'.repeat(42);
const conflictKid = 'X'.repeat(43);
const validRecoveryCode = 'C'.repeat(43);
const wrongRecoveryCode = 'W'.repeat(43);
const limitedAccount = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
const garbledAccount = '9b2e1c4d-3f5a-4e6b-8c7d-1a2b3c4d5e6f';
const garbledToken = 'G'.repeat(43);
const garbledBody = '<html>xyzSECRETbodytext</html>';
const addressId = '7c9e6679-7425-40de-944b-e07fc1f90ae7';

type Run = {code: number; stdout: string; stderr: string};
function run(...args: string[]): Promise<Run> {
    return new Promise(resolve => execFile(process.execPath, [cli, ...args], {timeout: 30000}, (error, stdout, stderr) =>
        resolve({code: error === null ? 0 : typeof error.code === 'number' ? error.code : -1, stdout, stderr})));
}

function runWith(args: string[], options: {env?: Record<string, string | undefined>; stdin?: string} = {}): Promise<Run> {
    return new Promise(resolve => {
        const child = execFile(process.execPath, [cli, ...args], {timeout: 30000, env: {...process.env, ...options.env}}, (error, stdout, stderr) =>
            resolve({code: error === null ? 0 : typeof error.code === 'number' ? error.code : -1, stdout, stderr}));
        if (options.stdin !== undefined) child.stdin?.end(options.stdin);
    });
}

function headerOf(request: IncomingMessage): Record<string, unknown> {
    return JSON.parse(Buffer.from(String(request.headers.dpop).split('.')[0] ?? '', 'base64url').toString());
}

/** A minimal stand-in for the relay: enough shape for the CLI, no verification (the mailbox integration tests verify). */
async function fakeRelay(): Promise<{server: Server; origin: string}> {
    const server = createServer(async (request, response) => {
        const reply = (status: number, value: unknown, headers: Record<string, string> = {}) => {
            response.writeHead(status, {'Content-Type': 'application/json', ...headers}); response.end(JSON.stringify(value));
        };
        let body = '';
        for await (const chunk of request) body += chunk;
        if (request.url === '/v1/accounts' && request.method === 'POST') {
            const jwk = headerOf(request).jwk as {crv: string; kty: string; x: string};
            const kid = createHash('sha256').update(JSON.stringify({crv: jwk.crv, kty: jwk.kty, x: jwk.x})).digest('base64url');
            return reply(200, {accountId, displayName: null, description: null, kid});
        }
        if (request.url === '/v1/token' && new URLSearchParams(body).get('client_id') === limitedAccount)
            return reply(429, {error: 'temporarily_unavailable'}, {'Retry-After': '3600'});
        if (request.url === '/v1/token' && new URLSearchParams(body).get('client_id') === garbledAccount)
            return reply(200, {access_token: garbledToken, token_type: 'DPoP', expires_in: 900});
        if (request.url === '/v1/keys' && request.headers.authorization === 'DPoP ' + garbledToken) {
            response.writeHead(200, {'Content-Type': 'text/html'}); return response.end(garbledBody);
        }
        if (request.url === '/v1/token' && request.method === 'POST') return reply(200, {access_token: issuedToken, token_type: 'DPoP', expires_in: 900});
        if (request.url === '/v1/key-requests' && request.method === 'POST') {
            if (request.headers.authorization !== undefined) return reply(400, {status: 400, code: 'unexpected-auth'});
            const input = JSON.parse(body) as {agentId: string; code: string; label?: string};
            if (input.code === wrongRecoveryCode) return reply(404, {status: 404, code: 'unavailable', detail: garbledBody});
            const jwk = headerOf(request).jwk as {crv: string; kty: string; x: string};
            const kid = createHash('sha256').update(JSON.stringify({crv: jwk.crv, kty: jwk.kty, x: jwk.x})).digest('base64url');
            return reply(200, {kid, label: input.label ?? null, createdAt: '2026-11-01T00:00:00Z', lastUsedAt: null, coolingUntil: null});
        }
        if (request.url === '/v1/keys' && request.method === 'GET' && request.headers.authorization === 'DPoP ' + issuedToken)
            return reply(200, {items: [{kid: validKid, label: null, createdAt: '2026-11-01T00:00:00Z', lastUsedAt: null, coolingUntil: null}]});
        if (request.url === '/v1/keys' && request.method === 'POST' && request.headers.authorization === 'DPoP ' + issuedToken) {
            const input = JSON.parse(body) as {proof: string; endorsement: string; label?: string};
            const proofHeader = JSON.parse(Buffer.from(input.proof.split('.')[0] ?? '', 'base64url').toString()) as {jwk: {crv: string; kty: string; x: string}};
            const endorseHeader = JSON.parse(Buffer.from(input.endorsement.split('.')[0] ?? '', 'base64url').toString()) as {kid: string};
            const newKid = createHash('sha256').update(JSON.stringify({crv: proofHeader.jwk.crv, kty: proofHeader.jwk.kty, x: proofHeader.jwk.x})).digest('base64url');
            if (input.label === 'owned') {
                return reply(202, {requestId, agentId: accountId, kid: newKid, label: input.label, endorsedBy: endorseHeader.kid,
                    status: 'pending', createdAt: '2026-11-01T00:00:00Z', expiresAt: '2026-11-02T00:00:00Z', decidedAt: null});
            }
            return reply(200, {kid: newKid, label: input.label ?? null, createdAt: '2026-11-01T00:00:00Z', lastUsedAt: null,
                coolingUntil: '2026-11-02T00:00:00Z'});
        }
        if (request.url === '/v1/binding-requests' && request.method === 'POST' && request.headers.authorization === 'DPoP ' + issuedToken) {
            const jws = String((JSON.parse(body) as {request: string}).request);
            const claims = JSON.parse(Buffer.from(jws.split('.')[1] ?? '', 'base64url').toString()) as {human: string; sub: string};
            if (claims.human === 'github:999') return reply(409, {status: 409, code: 'conflict', field: 'request', reason: 'binding-pending', detail: garbledBody});
            return reply(200, {requestId: addressId, agentId: claims.sub, human: claims.human, kid: 'k', status: 'pending',
                createdAt: '2026-11-01T00:00:00Z', expiresAt: '2026-11-02T00:00:00Z', decidedAt: null});
        }
        const url = new URL(request.url ?? '/', 'http://127.0.0.1');
        if (url.pathname === '/v1/directory' && request.method === 'GET') {
            return reply(200, {items: [{addressId, accountId: peerId, label: url.searchParams.get('q'), isPublic: true,
                a2aInterface: {url: `http://127.0.0.1/a2a/${addressId}`, protocolBinding: 'JSONRPC', protocolVersion: '1.0'}}],
                nextCursor: url.searchParams.get('afterCursor')});
        }
        if (url.pathname === '/v1/directory/address' && request.method === 'GET') {
            if (request.headers.authorization !== undefined || request.headers.dpop !== undefined)
                return reply(400, {status: 400, code: 'unexpected-auth'});
            const id = url.searchParams.get('addressId');
            if (id === missingMessageId) return reply(404, {status: 404, code: 'unavailable', detail: garbledBody});
            return reply(200, {addressId: id, accountId: peerId, label: 'Exact', isPublic: true,
                a2aInterface: {url: `http://127.0.0.1/a2a/${id}`, protocolBinding: 'JSONRPC', protocolVersion: '1.0'}});
        }
        if (url.pathname === `/v1/directory/address/${addressId}/agent-card.json` && request.method === 'GET') {
            if (request.headers.authorization !== undefined || request.headers.dpop !== undefined)
                return reply(400, {status: 400, code: 'unexpected-auth'});
            return reply(200, {name: 'CLI card', supportedInterfaces: [{url: 'https://agent.example/a2a', protocolBinding: 'JSONRPC', protocolVersion: '1.0'}]});
        }
        if (url.pathname === `/v1/directory/address/${missingMessageId}/agent-card.json` && request.method === 'GET')
            return reply(404, {status: 404, code: 'unavailable', detail: garbledBody});
        if (request.headers.authorization === 'DPoP ' + issuedToken) {
            if (url.pathname === `/v1/binding-requests/${requestId}` && request.method === 'GET')
                return reply(200, {requestId, agentId: accountId, human: 'github:123456', kid: validKid, status: 'pending',
                    createdAt: '2026-11-01T00:00:00Z', expiresAt: '2026-11-02T00:00:00Z', decidedAt: null});
            if (url.pathname === `/v1/binding-requests/${requestId}` && request.method === 'DELETE')
                return reply(200, {requestId, agentId: accountId, human: 'github:123456', kid: validKid, status: 'cancelled',
                    createdAt: '2026-11-01T00:00:00Z', expiresAt: '2026-11-02T00:00:00Z', decidedAt: '2026-11-01T01:00:00Z'});
            if (url.pathname === `/v1/binding-requests/${missingMessageId}` && request.method === 'GET')
                return reply(404, {status: 404, code: 'unavailable', detail: garbledBody});
            if (url.pathname === `/v1/addresses/${addressId}` && request.method === 'GET')
                return reply(200, {addressId, accountId, label: url.searchParams.get('includeRevoked') === 'true' ? 'revoked' : 'live',
                    isPublic: true, effectiveFrom: null, effectiveTo: null, directUri: null,
                    ...(url.searchParams.get('includeRevoked') === 'true' ? {revokedAt: '2026-11-01T02:00:00Z'} : {})});
            if (url.pathname === `/v1/addresses/${addressId}` && request.method === 'PUT') {
                const input = JSON.parse(body) as {label?: string; isPublic?: boolean};
                return reply(200, {addressId, accountId, label: input.label ?? null, isPublic: input.isPublic ?? false,
                    effectiveFrom: null, effectiveTo: null, directUri: null});
            }
            if (url.pathname === `/v1/addresses/${addressId}/agent-card` && request.method === 'PUT')
                return reply(200, {addressId, agentCard: JSON.parse(body)});
            if (url.pathname === `/v1/addresses/${addressId}/agent-card` && request.method === 'DELETE')
                return reply(200, {addressId, agentCard: null});
            if (url.pathname === `/v1/addresses/${missingMessageId}/agent-card` && request.method === 'DELETE')
                return reply(404, {status: 404, code: 'unavailable', detail: garbledBody});
            if (url.pathname === `/v1/keys/${validKid}` && request.method === 'DELETE')
                return reply(200, {kid: validKid, revokedAt: '2026-11-01T00:10:00Z'});
            if (url.pathname === `/v1/keys/${leadingHyphenKid}` && request.method === 'DELETE')
                return reply(200, {kid: leadingHyphenKid, revokedAt: '2026-11-01T00:10:00Z'});
            if (url.pathname === `/v1/keys/${conflictKid}` && request.method === 'DELETE')
                return reply(409, {status: 409, code: 'conflict', reason: 'cooling', detail: garbledBody});
            if (url.pathname === `/v1/addresses/${addressId}` && request.method === 'DELETE') return reply(200, {});
            if (url.pathname === `/v1/addresses/${missingMessageId}` && request.method === 'DELETE')
                return reply(404, {status: 404, code: 'unavailable', detail: garbledBody});
            if (url.pathname === '/v1/contacts/channel' && request.method === 'GET')
                return reply(200, {accountId, peerAccountId: url.searchParams.get('peerAccountId'), generation: 2,
                    isBlockedByAccount: false, isBlockedByPeer: false, currentRequest: null});
            if (url.pathname === '/v1/contacts/blocks' && (request.method === 'PUT' || request.method === 'DELETE')) {
                const input = JSON.parse(body) as {peerAccountId: string; expectedGeneration: number};
                return reply(200, {accountId, peerAccountId: input.peerAccountId, generation: input.expectedGeneration + 1,
                    isBlockedByAccount: request.method === 'PUT', isBlockedByPeer: false, currentRequest: null});
            }
            if (url.pathname === '/v1/contacts' && request.method === 'GET')
                return reply(200, {items: [{accountId: peerId, connectionToken: 'a'.repeat(64), canSend: true}],
                    nextCursor: url.searchParams.get('afterCursor')});
            if (url.pathname === `/v1/contacts/accounts/${peerId}` && request.method === 'GET')
                return reply(200, {accountId: peerId, connectionToken: 'a'.repeat(64), canSend: true});
            if (url.pathname === `/v1/contacts/accounts/${missingMessageId}` && request.method === 'GET')
                return reply(404, {status: 404, code: 'unavailable', detail: garbledBody});
            if (url.pathname === `/v1/contacts/accounts/${peerId}` && request.method === 'DELETE') return reply(200, {});
            if (url.pathname === '/v1/addresses' && request.method === 'POST') {
                const input = JSON.parse(body) as {label?: string; isPublic?: boolean};
                return reply(200, {addressId, accountId, label: input.label ?? null, isPublic: input.isPublic ?? false,
                    effectiveFrom: null, effectiveTo: null, directUri: null});
            }
            if (url.pathname === '/v1/addresses' && request.method === 'GET')
                return reply(200, {items: [{addressId, accountId, label: url.searchParams.get('limit'), isPublic: true}], nextCursor: url.searchParams.get('afterCursor')});
            if (url.pathname === `/v1/contacts/requests/${requestId}` && request.method === 'GET')
                return reply(200, {requestId, requesterAccountId: url.searchParams.get('requesterAccountId'), recipientAccountId: accountId,
                    status: 'pending', generation: 1});
            if (url.pathname === '/v1/contacts/requests' && request.method === 'GET')
                return reply(200, {items: [{requestId, requesterAccountId: peerId, recipientAccountId: accountId, status: 'pending', generation: 1}], nextCursor: null});
            if (url.pathname === `/v1/contacts/requests/${requestId}/decision` && request.method === 'POST') {
                const input = JSON.parse(body) as {status: string; expectedGeneration: number; reply: null};
                return reply(200, {request: {requestId, status: input.status}, generation: input.expectedGeneration,
                    isBlocked: false, isConnected: input.status === 'accepted', echoReply: input.reply});
            }
            if (url.pathname === '/v1/inbox' && request.method === 'GET')
                return reply(200, {items: [{senderAccountId: peerId, envelope: {payload: {messageId}}}], nextCursor: null, notices: []});
            if (url.pathname === '/v1/inbox/events' && request.method === 'GET') {
                response.writeHead(200, {'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store'});
                response.write(': pending\n\n');
                response.write(`id: ${messageId}\nevent: message\ndata: ${JSON.stringify({senderAccountId: peerId, envelope: {payload: {messageId}}})}\n\n`);
                response.write(`id: ${missingMessageId}\nevent: message\ndata: ${JSON.stringify({senderAccountId: peerId, envelope: {payload: {messageId: missingMessageId}}})}\n\n`);
                return response.end();
            }
            if (url.pathname === `/v1/inbox/${messageId}/ack` && request.method === 'POST') {
                const input = JSON.parse(body) as {senderAccountId: string};
                return reply(200, {messageId, senderAccountId: input.senderAccountId, recipientAccountId: accountId,
                    state: 'acknowledged', terminalAt: '2026-11-01T00:05:00Z'});
            }
            if (url.pathname === '/v1/outbox' && request.method === 'GET')
                return reply(200, {items: [{messageId, senderAccountId: accountId, recipientAccountId: peerId,
                    state: 'acknowledged', terminalAt: '2026-11-01T00:05:00Z'}], nextCursor: url.searchParams.get('afterCursor')});
            if (url.pathname === `/v1/outbox/${messageId}` && request.method === 'GET')
                return reply(200, {messageId, senderAccountId: accountId, recipientAccountId: peerId,
                    state: 'acknowledged', terminalAt: '2026-11-01T00:05:00Z'});
            if (url.pathname === `/v1/outbox/${missingMessageId}` && request.method === 'GET')
                return reply(404, {status: 404, code: 'unavailable', detail: garbledBody});
        }
        if (request.url === '/a2a/' + addressId && request.method === 'POST' && request.headers.authorization === 'DPoP ' + issuedToken) {
            const {params} = JSON.parse(body) as {params: {message: {messageId: string; parts: {text: string}[]}}};
            if (params.message.parts[0]?.text === 'refuse me')
                return reply(200, {jsonrpc: '2.0', id: 1, error: {code: -32000, message: 'Weave refused the message', data: {code: 'conflict'}}});
            return reply(200, {jsonrpc: '2.0', id: 1, result: {message: {role: 'ROLE_AGENT', parts: [{text: 'Queued'},
                {data: {weave: {status: 'queued', receipt: {messageId: params.message.messageId, state: 'pending'}}}}]}}});
        }
        reply(401, {status: 401, code: 'unauthenticated'});
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address !== null && typeof address === 'object');
    return {server, origin: `http://127.0.0.1:${address.port}`};
}

test('cli_Token_DoesNotPrintTokenWithoutFlag', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'weave-agent-key-cli-'));
    const relay = await fakeRelay();
    try {
        const keyfile = join(dir, 'agent.jwk');
        assert.equal((await run('init', keyfile)).code, 0);
        const plain = await run('token', relay.origin, keyfile, accountId);
        assert.equal(plain.code, 0, plain.stderr);
        assert.ok(!(plain.stdout + plain.stderr).includes(issuedToken));
        assert.deepEqual(Object.keys(JSON.parse(plain.stdout)), ['expiresAt']);
        const flagged = await run('token', relay.origin, keyfile, accountId, '--print-token');
        assert.equal(flagged.code, 0, flagged.stderr);
        assert.equal(JSON.parse(flagged.stdout).token, issuedToken);
    } finally {
        relay.server.close();
        await rm(dir, {recursive: true, force: true});
    }
});

test('cli_NeverPrintsPrivateKey', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'weave-agent-key-cli-'));
    const relay = await fakeRelay();
    try {
        const keyfile = join(dir, 'agent.jwk');
        const runs = [await run('init', keyfile)];
        const {d} = JSON.parse(await readFile(keyfile, 'utf8')) as {d: string};
        runs.push(await run('init', keyfile));
        runs.push(await run('register', relay.origin, keyfile, '--name', 'helper test'));
        runs.push(await run('token', relay.origin, keyfile, accountId));
        runs.push(await run('token', relay.origin, keyfile, accountId, '--print-token'));
        runs.push(await run('whoami', relay.origin, keyfile, accountId));
        runs.push(await run('whoami', relay.origin, keyfile, accountId, '--unknown'));
        runs.push(await run('register', 'ftp://example.test', keyfile));
        assert.deepEqual(runs.map(r => r.code), [0, 1, 0, 0, 0, 0, 2, 1]);
        assert.equal(JSON.parse(runs[2]!.stdout).accountId, accountId);
        assert.equal(JSON.parse(runs[5]!.stdout).accountId, accountId);
        for (const r of runs) assert.ok(!(r.stdout + r.stderr).includes(d), r.stdout + r.stderr);
    } finally {
        relay.server.close();
        await rm(dir, {recursive: true, force: true});
    }
});

test('cli_Token_RateLimitedBeyondOneMinute_ReportsWaitWithoutWaiting', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'weave-agent-key-cli-'));
    const relay = await fakeRelay();
    try {
        const keyfile = join(dir, 'agent.jwk');
        assert.equal((await run('init', keyfile)).code, 0);
        const limited = await run('token', relay.origin, keyfile, limitedAccount);
        assert.equal(limited.code, 1);
        assert.equal(limited.stdout, '');
        assert.equal(limited.stderr, 'weave: Token request answered HTTP 429 temporarily_unavailable; retry after 3600 s\n');
    } finally {
        relay.server.close();
        await rm(dir, {recursive: true, force: true});
    }
});

test('cli_Whoami_NonJsonKeyList_UnexpectedResponseWithoutEchoingBody', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'weave-agent-key-cli-'));
    const relay = await fakeRelay();
    try {
        const keyfile = join(dir, 'agent.jwk');
        assert.equal((await run('init', keyfile)).code, 0);
        const garbled = await run('whoami', relay.origin, keyfile, garbledAccount);
        assert.equal(garbled.code, 1);
        assert.equal(garbled.stdout, '');
        assert.equal(garbled.stderr, 'weave: Key list answered HTTP 200 unexpected-response\n');
    } finally {
        relay.server.close();
        await rm(dir, {recursive: true, force: true});
    }
});

test('cli_A2aSend_PrintsStatusAndReceipt_RefusalExitsOne_OptionOnlyForA2aSend', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'weave-agent-key-cli-'));
    const relay = await fakeRelay();
    try {
        const keyfile = join(dir, 'agent.jwk');
        assert.equal((await run('init', keyfile)).code, 0);
        const sent = await run('a2a-send', relay.origin, keyfile, accountId, addressId, 'hello', '--message-id', 'retry-1');
        assert.equal(sent.code, 0, sent.stderr);
        assert.deepEqual(JSON.parse(sent.stdout), {status: 'queued', messageId: 'retry-1', receipt: {messageId: 'retry-1', state: 'pending'}});
        const refused = await run('a2a-send', relay.origin, keyfile, accountId, addressId, 'refuse me');
        assert.equal(refused.code, 1);
        assert.equal(refused.stderr, 'weave: A2A SendMessage answered JSON-RPC error -32000 conflict\n');
        assert.equal((await run('token', relay.origin, keyfile, accountId, '--message-id', 'x')).code, 2);
        assert.equal((await run('a2a-send', relay.origin, keyfile, accountId, addressId)).code, 2);
    } finally {
        relay.server.close();
        await rm(dir, {recursive: true, force: true});
    }
});

test('cli_A2aMessageId_RefusedOutsideA2aSend', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'weave-agent-key-cli-'));
    try {
        const keyfile = join(dir, 'does-not-exist.jwk');
        assert.equal((await run('inbox', 'https://relay.invalid', keyfile, accountId, '--message-id', 'x')).code, 2);
        assert.equal((await run('a2a-propose', 'https://relay.invalid', keyfile, accountId, 'ref', 'op', 'text')).code, 2);
    } finally {
        await rm(dir, {recursive: true, force: true});
    }
});

test('cli_Connect_RegistersChecksTokenAndAsksTheOwner_OwnerOptionOnlyForConnect', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'weave-agent-key-cli-'));
    const relay = await fakeRelay();
    try {
        const keyfile = join(dir, 'agent.jwk');
        const {kid} = JSON.parse((await run('init', keyfile)).stdout) as {kid: string};
        const plain = await run('connect', relay.origin, keyfile, '--name', 'helper test');
        assert.equal(plain.code, 0, plain.stderr);
        const printed = JSON.parse(plain.stdout) as {expiresAt: unknown};
        assert.equal(typeof printed.expiresAt, 'string');
        assert.ok(!Number.isNaN(Date.parse(String(printed.expiresAt))));
        assert.deepEqual(printed, {accountId, kid, expiresAt: printed.expiresAt, binding: null});
        assert.ok(!(plain.stdout + plain.stderr).includes(issuedToken));
        const owned = await run('connect', relay.origin, keyfile, '--owner', 'github:123456');
        assert.equal(owned.code, 0, owned.stderr);
        const ownedOut = JSON.parse(owned.stdout) as {expiresAt: unknown};
        assert.equal(typeof ownedOut.expiresAt, 'string');
        assert.deepEqual(ownedOut, {accountId, kid, expiresAt: ownedOut.expiresAt, binding: {requestId: addressId, agentId: accountId,
            human: 'github:123456', status: 'pending', createdAt: '2026-11-01T00:00:00Z', expiresAt: '2026-11-02T00:00:00Z'}});
        assert.ok(!(owned.stdout + plain.stderr).includes(issuedToken));
        const refused = await run('connect', relay.origin, keyfile, '--owner', 'github:999');
        assert.equal(refused.code, 1);
        assert.equal(refused.stdout, '');
        assert.equal(refused.stderr, 'weave: Binding request answered HTTP 409 conflict\n');
        const fresh = join(dir, 'fresh.jwk');
        assert.equal((await run('init', fresh)).code, 0);
        const malformed = await run('connect', 'https://relay.invalid', fresh, '--owner', 'alice');
        assert.equal(malformed.code, 2, 'a malformed human is a usage error before any request (the origin does not resolve)');
        assert.match(malformed.stderr, /--owner must be github:/);
        assert.equal((await run('register', relay.origin, keyfile, '--owner', 'github:1')).code, 2);
        assert.equal((await run('connect', relay.origin)).code, 2);
    } finally {
        relay.server.close();
        await rm(dir, {recursive: true, force: true});
    }
});

test('cli_MailboxCommands_RoundTripOptionScopingAndRefusalWithoutSecrets', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'weave-agent-key-cli-'));
    const relay = await fakeRelay();
    try {
        const keyfile = join(dir, 'agent.jwk');
        assert.equal((await run('init', keyfile)).code, 0);
        const {d} = JSON.parse(await readFile(keyfile, 'utf8')) as {d: string};

        const created = await run('create-address', relay.origin, keyfile, accountId, '--public', '--label', 'Public desk');
        assert.equal(created.code, 0, created.stderr);
        assert.deepEqual(JSON.parse(created.stdout).address, {addressId, accountId, label: 'Public desk', isPublic: true,
            effectiveFrom: null, effectiveTo: null, directUri: null});

        const addrs = await run('addresses', relay.origin, keyfile, accountId, '--limit', '3', '--cursor', 'cur-9');
        assert.equal(addrs.code, 0, addrs.stderr);
        assert.deepEqual(JSON.parse(addrs.stdout), {items: [{addressId, accountId, label: '3', isPublic: true}], nextCursor: 'cur-9'});

        const reqs = await run('requests', relay.origin, keyfile, accountId, '--limit', '5');
        assert.equal(reqs.code, 0, reqs.stderr);
        assert.equal(JSON.parse(reqs.stdout).items[0].requestId, requestId);

        const decided = await run('decide', relay.origin, keyfile, accountId, requestId, peerId, '1', 'accepted');
        assert.equal(decided.code, 0, decided.stderr);
        assert.deepEqual(JSON.parse(decided.stdout).relation, {request: {requestId, status: 'accepted'}, generation: 1,
            isBlocked: false, isConnected: true, echoReply: null});

        const inbox = await run('inbox', relay.origin, keyfile, accountId, '--limit', '2');
        assert.equal(inbox.code, 0, inbox.stderr);
        assert.equal(JSON.parse(inbox.stdout).items[0].senderAccountId, peerId);

        const acked = await run('ack', relay.origin, keyfile, accountId, messageId, peerId);
        assert.equal(acked.code, 0, acked.stderr);
        assert.equal(JSON.parse(acked.stdout).receipt.state, 'acknowledged');

        const got = await run('receipt', relay.origin, keyfile, accountId, messageId);
        assert.equal(got.code, 0, got.stderr);
        assert.equal(JSON.parse(got.stdout).receipt.state, 'acknowledged');

        const missing = await run('receipt', relay.origin, keyfile, accountId, missingMessageId);
        assert.equal(missing.code, 1);
        assert.equal(missing.stdout, '');
        assert.equal(missing.stderr, 'weave: Receipt answered HTTP 404 unavailable\n');

        // Option scoping and pre-request validation (unreachable origin confirms exit 2 happens before loadKey/fetch).
        const badCalls = [
            ['addresses', 'https://relay.invalid', keyfile, accountId, '--public'],
            ['inbox', 'https://relay.invalid', keyfile, accountId, '--label', 'x'],
            ['create-address', 'https://relay.invalid', keyfile, accountId, '--limit', '1'],
            ['receipt', 'https://relay.invalid', keyfile, accountId, messageId, '--cursor', 'c'],
            ['inbox', 'https://relay.invalid', keyfile, accountId, '--limit', '11'],
            ['addresses', 'https://relay.invalid', keyfile, accountId, '--limit', '0'],
            ['decide', 'https://relay.invalid', keyfile, accountId, 'NOT-UUID', peerId, '1', 'accepted'],
            ['decide', 'https://relay.invalid', keyfile, accountId, requestId, peerId, '0', 'accepted'],
            ['decide', 'https://relay.invalid', keyfile, accountId, requestId, peerId, '1', 'approved'],
            ['ack', 'https://relay.invalid', keyfile, accountId, 'BAD', peerId],
            ['receipt', 'https://relay.invalid', keyfile, accountId, messageId.toUpperCase()],
        ];
        for (const args of badCalls) {
            const r = await run(...args);
            assert.equal(r.code, 2, `expected exit 2 for ${args.join(' ')}, got ${r.code}: ${r.stderr}`);
        }
        for (const r of [created, addrs, reqs, decided, inbox, acked, got, missing]) {
            assert.ok(!(r.stdout + r.stderr).includes(d), 'private key leaked');
            assert.ok(!(r.stdout + r.stderr).includes(issuedToken), 'token leaked');
            assert.ok(!(r.stdout + r.stderr).includes('xyz'), 'relay body leaked');
        }
    } finally {
        relay.server.close();
        await rm(dir, {recursive: true, force: true});
    }
});

test('cli_DirectoryAndSafetyCommands_RoundTripOptionScopingAndRefusalWithoutSecrets', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'weave-agent-key-cli-'));
    const relay = await fakeRelay();
    try {
        const keyfile = join(dir, 'agent.jwk');
        assert.equal((await run('init', keyfile)).code, 0);
        const {d} = JSON.parse(await readFile(keyfile, 'utf8')) as {d: string};

        const listed = await run('directory', relay.origin, '--limit', '3', '--cursor', 'c1', '--query', 'desk');
        assert.equal(listed.code, 0, listed.stderr);
        assert.equal(JSON.parse(listed.stdout).items[0].label, 'desk');
        assert.equal(JSON.parse(listed.stdout).nextCursor, 'c1');

        const revoked = await run('revoke-address', relay.origin, keyfile, accountId, addressId);
        assert.equal(revoked.code, 0, revoked.stderr);
        assert.deepEqual(JSON.parse(revoked.stdout), {addressId, revoked: true});

        const revokedMissing = await run('revoke-address', relay.origin, keyfile, accountId, missingMessageId);
        assert.equal(revokedMissing.code, 1);
        assert.equal(revokedMissing.stderr, 'weave: Revoke address answered HTTP 404 unavailable\n');

        const channel = await run('channel', relay.origin, keyfile, accountId, peerId);
        assert.equal(channel.code, 0, channel.stderr);
        assert.equal(JSON.parse(channel.stdout).channel.generation, 2);

        const blocked = await run('block', relay.origin, keyfile, accountId, peerId, '2');
        assert.equal(blocked.code, 0, blocked.stderr);
        assert.equal(JSON.parse(blocked.stdout).channel.isBlockedByAccount, true);

        const unblocked = await run('unblock', relay.origin, keyfile, accountId, peerId, '3');
        assert.equal(unblocked.code, 0, unblocked.stderr);
        assert.equal(JSON.parse(unblocked.stdout).channel.isBlockedByAccount, false);

        const removed = await run('remove-contact', relay.origin, keyfile, accountId, peerId);
        assert.equal(removed.code, 0, removed.stderr);
        assert.deepEqual(JSON.parse(removed.stdout), {peerAccountId: peerId, removed: true});

        const badCalls = [
            ['inbox', 'https://relay.invalid', keyfile, accountId, '--query', 'x'],
            ['directory', 'https://relay.invalid', '--query', 'x'.repeat(129)],
            ['directory', 'https://relay.invalid', '--limit', '0'],
            ['revoke-address', 'https://relay.invalid', keyfile, accountId, addressId.toUpperCase()],
            ['block', 'https://relay.invalid', keyfile, accountId, peerId, '0'],
            ['unblock', 'https://relay.invalid', keyfile, accountId, peerId, '9007199254740992'],
            ['remove-contact', 'https://relay.invalid', keyfile, accountId, peerId.toUpperCase()],
        ];
        for (const args of badCalls) {
            const r = await run(...args);
            assert.equal(r.code, 2, `expected exit 2 for ${args.join(' ')}, got ${r.code}: ${r.stderr}`);
        }
        for (const r of [listed, revoked, revokedMissing, channel, blocked, unblocked, removed]) {
            assert.ok(!(r.stdout + r.stderr).includes(d), 'private key leaked');
            assert.ok(!(r.stdout + r.stderr).includes(issuedToken), 'token leaked');
            assert.ok(!(r.stdout + r.stderr).includes('xyz'), 'relay body leaked');
        }
    } finally {
        relay.server.close();
        await rm(dir, {recursive: true, force: true});
    }
});

test('cli_KeyLifecycleCommands_RoundTripOptionScopingAndNoSecretLeak', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'weave-agent-key-cli-'));
    const relay = await fakeRelay();
    try {
        const keyfile = join(dir, 'primary.jwk');
        const backupFile = join(dir, 'backup.jwk');
        const initPrimary = await run('init', keyfile);
        const initBackup = await run('init', backupFile);
        assert.equal(initPrimary.code, 0);
        assert.equal(initBackup.code, 0);
        const {kid: primaryKid} = JSON.parse(initPrimary.stdout) as {kid: string};
        const {kid: backupKid} = JSON.parse(initBackup.stdout) as {kid: string};
        const {d: primaryD} = JSON.parse(await readFile(keyfile, 'utf8')) as {d: string};
        const {d: backupD} = JSON.parse(await readFile(backupFile, 'utf8')) as {d: string};

        const listed = await run('keys', relay.origin, keyfile, accountId);
        assert.equal(listed.code, 0, listed.stderr);
        assert.equal(JSON.parse(listed.stdout).items[0].kid, validKid);

        const added = await run('add-key', relay.origin, keyfile, accountId, backupFile, '--label', 'Backup');
        assert.equal(added.code, 0, added.stderr);
        assert.equal(JSON.parse(added.stdout).status, 'added');
        assert.equal(JSON.parse(added.stdout).key.kid, backupKid);

        const pending = await run('add-key', relay.origin, keyfile, accountId, backupFile, '--label', 'owned');
        assert.equal(pending.code, 0, pending.stderr);
        assert.equal(JSON.parse(pending.stdout).status, 'pending');
        assert.equal(JSON.parse(pending.stdout).request.endorsedBy, primaryKid);

        const revoked = await run('revoke-key', relay.origin, keyfile, accountId, validKid);
        assert.equal(revoked.code, 0, revoked.stderr);
        assert.deepEqual(JSON.parse(revoked.stdout), {kid: validKid, revokedAt: '2026-11-01T00:10:00Z'});

        const revokedHyphen = await run('revoke-key', relay.origin, keyfile, accountId, leadingHyphenKid);
        assert.equal(revokedHyphen.code, 0, revokedHyphen.stderr);
        assert.deepEqual(JSON.parse(revokedHyphen.stdout), {kid: leadingHyphenKid, revokedAt: '2026-11-01T00:10:00Z'});

        const conflict = await run('revoke-key', relay.origin, keyfile, accountId, conflictKid);
        assert.equal(conflict.code, 1);
        assert.equal(conflict.stderr, 'weave: Revoke key answered HTTP 409 conflict\n');

        const recoveredEnv = await runWith(['recover-key', relay.origin, backupFile, accountId, '--label', 'Recovered'],
            {env: {WEAVE_RECOVERY_CODE: validRecoveryCode}});
        assert.equal(recoveredEnv.code, 0, recoveredEnv.stderr);
        assert.equal(JSON.parse(recoveredEnv.stdout).key.kid, backupKid);

        const recoveredStdin = await runWith(['recover-key', relay.origin, backupFile, accountId, '--code-stdin'],
            {stdin: validRecoveryCode + '\n'});
        assert.equal(recoveredStdin.code, 0, recoveredStdin.stderr);
        assert.equal(JSON.parse(recoveredStdin.stdout).key.kid, backupKid);

        const refusedRecover = await runWith(['recover-key', relay.origin, backupFile, accountId, '--code-stdin'],
            {stdin: wrongRecoveryCode});
        assert.equal(refusedRecover.code, 1);
        assert.equal(refusedRecover.stderr, 'weave: Key recovery answered HTTP 404 unavailable\n');

        const badCalls: {args: string[]; env?: Record<string, string | undefined>; stdin?: string}[] = [
            {args: ['revoke-key', 'https://relay.invalid', keyfile, accountId, validKid, '--label', 'x']},
            {args: ['add-key', 'https://relay.invalid', keyfile, accountId, backupFile, '--public']},
            {args: ['add-key', 'https://relay.invalid', keyfile, accountId, backupFile, '--code-stdin']},
            {args: ['add-key', 'https://relay.invalid', keyfile, accountId, backupFile, '--label', '   ']},
            {args: ['add-key', 'https://relay.invalid', keyfile, accountId, backupFile, '--label', 'x'.repeat(65)]},
            {args: ['revoke-key', 'https://relay.invalid', keyfile, accountId, 'short']},
            {args: ['revoke-key', 'https://relay.invalid', keyfile, accountId, '-short']},
            {args: ['revoke-key', 'https://relay.invalid', keyfile, accountId, leadingHyphenKid, '--label', 'x']},
            {args: ['recover-key', 'https://relay.invalid', backupFile, accountId], env: {WEAVE_RECOVERY_CODE: ''}},
            {args: ['recover-key', 'https://relay.invalid', backupFile, accountId, '--code-stdin'], stdin: 'BAD_xyzSECRET'},
        ];
        const badResults: Run[] = [];
        for (const bad of badCalls) {
            const r = await runWith(bad.args, {env: bad.env, stdin: bad.stdin});
            assert.equal(r.code, 2, `expected exit 2 for ${bad.args.join(' ')}, got ${r.code}: ${r.stderr}`);
            badResults.push(r);
        }

        for (const r of [listed, added, pending, revoked, revokedHyphen, conflict, recoveredEnv, recoveredStdin, refusedRecover, ...badResults]) {
            const combined = r.stdout + r.stderr;
            assert.ok(!combined.includes(primaryD), 'primary private key leaked');
            assert.ok(!combined.includes(backupD), 'backup private key leaked');
            assert.ok(!combined.includes(issuedToken), 'token leaked');
            assert.ok(!combined.includes(validRecoveryCode), 'recovery code leaked');
            assert.ok(!combined.includes(wrongRecoveryCode), 'wrong recovery code leaked');
            assert.ok(!combined.includes('xyz'), 'secret/body leaked');
        }
    } finally {
        relay.server.close();
        await rm(dir, {recursive: true, force: true});
    }
});

test('cli_AddressUpdateAndAgentCardCommands_RoundTripOptionScopingAndNoSecretLeak', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'weave-agent-key-cli-'));
    const relay = await fakeRelay();
    try {
        const keyfile = join(dir, 'agent.jwk');
        const cardFile = join(dir, 'card.json');
        const badJsonFile = join(dir, 'bad.json');
        const arrayFile = join(dir, 'array.json');
        const bigFile = join(dir, 'big.json');
        assert.equal((await run('init', keyfile)).code, 0);
        const {d} = JSON.parse(await readFile(keyfile, 'utf8')) as {d: string};
        const card = {name: 'CLI card', description: 'Test.', version: '1.0.0',
            supportedInterfaces: [{url: 'https://agent.example/a2a', protocolBinding: 'JSONRPC', protocolVersion: '1.0'}],
            skills: [{id: 's', name: 'S', description: 'D', tags: []}],
            defaultInputModes: ['text/plain'], defaultOutputModes: ['text/plain'], capabilities: {}};
        await writeFile(cardFile, JSON.stringify(card), 'utf8');
        await writeFile(badJsonFile, '{not-json-xyz', 'utf8');
        await writeFile(arrayFile, '[]', 'utf8');
        await writeFile(bigFile, JSON.stringify({...card, description: 'x'.repeat(33_000)}), 'utf8');

        const updatedPub = await run('update-address', relay.origin, keyfile, accountId, addressId, '--public', '--label', 'Open');
        assert.equal(updatedPub.code, 0, updatedPub.stderr);
        assert.equal(JSON.parse(updatedPub.stdout).address.isPublic, true);
        assert.equal(JSON.parse(updatedPub.stdout).address.label, 'Open');

        const updatedPriv = await run('update-address', relay.origin, keyfile, accountId, addressId);
        assert.equal(updatedPriv.code, 0, updatedPriv.stderr);
        assert.equal(JSON.parse(updatedPriv.stdout).address.isPublic, false);

        const published = await run('publish-card', relay.origin, keyfile, accountId, addressId, cardFile);
        assert.equal(published.code, 0, published.stderr);
        assert.deepEqual(JSON.parse(published.stdout), {addressId, agentCard: card});

        const got = await run('agent-card', relay.origin, addressId);
        assert.equal(got.code, 0, got.stderr);
        assert.equal(JSON.parse(got.stdout).agentCardVerified, false);
        assert.equal(JSON.parse(got.stdout).agentCard.name, 'CLI card');

        const gotMissing = await run('agent-card', relay.origin, missingMessageId);
        assert.equal(gotMissing.code, 1);
        assert.equal(gotMissing.stderr, 'weave: Agent Card answered HTTP 404 unavailable\n');

        const removed = await run('remove-card', relay.origin, keyfile, accountId, addressId);
        assert.equal(removed.code, 0, removed.stderr);
        assert.deepEqual(JSON.parse(removed.stdout), {addressId, agentCard: null});

        const removeMissing = await run('remove-card', relay.origin, keyfile, accountId, missingMessageId);
        assert.equal(removeMissing.code, 1);
        assert.equal(removeMissing.stderr, 'weave: Remove Agent Card answered HTTP 404 unavailable\n');

        const badCalls = [
            ['update-address', 'https://relay.invalid', keyfile, accountId, addressId.toUpperCase()],
            ['publish-card', 'https://relay.invalid', keyfile, accountId, addressId.toUpperCase(), cardFile],
            ['remove-card', 'https://relay.invalid', keyfile, accountId, addressId.toUpperCase()],
            ['agent-card', 'https://relay.invalid', addressId.toUpperCase()],
            ['remove-card', 'https://relay.invalid', keyfile, accountId, addressId, '--public'],
            ['agent-card', 'https://relay.invalid', addressId, '--label', 'x'],
            ['publish-card', 'https://relay.invalid', keyfile, accountId, addressId, badJsonFile],
            ['publish-card', 'https://relay.invalid', keyfile, accountId, addressId, arrayFile],
            ['publish-card', 'https://relay.invalid', keyfile, accountId, addressId, bigFile],
        ];
        const badResults: Run[] = [];
        for (const args of badCalls) {
            const r = await run(...args);
            assert.equal(r.code, 2, `expected exit 2 for ${args.join(' ')}, got ${r.code}: ${r.stderr}`);
            badResults.push(r);
        }
        for (const r of [updatedPub, updatedPriv, published, got, gotMissing, removed, removeMissing, ...badResults]) {
            const combined = r.stdout + r.stderr;
            assert.ok(!combined.includes(d), 'private key leaked');
            assert.ok(!combined.includes(issuedToken), 'token leaked');
            assert.ok(!combined.includes('xyz'), 'secret/body leaked');
        }
    } finally {
        relay.server.close();
        await rm(dir, {recursive: true, force: true});
    }
});

test('cli_BindingAndSingleItemReadCommands_RoundTripOptionScopingAndNoSecretLeak', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'weave-agent-key-cli-'));
    const relay = await fakeRelay();
    try {
        const keyfile = join(dir, 'agent.jwk');
        assert.equal((await run('init', keyfile)).code, 0);
        const {d} = JSON.parse(await readFile(keyfile, 'utf8')) as {d: string};

        const binding = await run('binding', relay.origin, keyfile, accountId, requestId);
        assert.equal(binding.code, 0, binding.stderr);
        assert.equal(JSON.parse(binding.stdout).request.status, 'pending');

        const cancelled = await run('cancel-binding', relay.origin, keyfile, accountId, requestId);
        assert.equal(cancelled.code, 0, cancelled.stderr);
        assert.equal(JSON.parse(cancelled.stdout).request.status, 'cancelled');

        const missingBinding = await run('binding', relay.origin, keyfile, accountId, missingMessageId);
        assert.equal(missingBinding.code, 1);
        assert.equal(missingBinding.stderr, 'weave: Binding request answered HTTP 404 unavailable\n');

        const addr = await run('address', relay.origin, keyfile, accountId, addressId, '--include-revoked');
        assert.equal(addr.code, 0, addr.stderr);
        assert.equal(JSON.parse(addr.stdout).address.label, 'revoked');

        const addrsRevoked = await run('addresses', relay.origin, keyfile, accountId, '--include-revoked');
        assert.equal(addrsRevoked.code, 0, addrsRevoked.stderr);

        const req = await run('request', relay.origin, keyfile, accountId, requestId, peerId);
        assert.equal(req.code, 0, req.stderr);
        assert.equal(JSON.parse(req.stdout).request.requesterAccountId, peerId);

        const outbox = await run('outbox', relay.origin, keyfile, accountId, '--limit', '2', '--cursor', 'out-1');
        assert.equal(outbox.code, 0, outbox.stderr);
        assert.equal(JSON.parse(outbox.stdout).items[0].messageId, messageId);
        assert.equal(JSON.parse(outbox.stdout).nextCursor, 'out-1');

        const badCalls = [
            ['inbox', 'https://relay.invalid', keyfile, accountId, '--include-revoked'],
            ['outbox', 'https://relay.invalid', keyfile, accountId, '--include-revoked'],
            ['binding', 'https://relay.invalid', keyfile, accountId, requestId.toUpperCase()],
            ['cancel-binding', 'https://relay.invalid', keyfile, accountId, 'bad'],
            ['address', 'https://relay.invalid', keyfile, accountId, addressId.toUpperCase()],
            ['request', 'https://relay.invalid', keyfile, accountId, requestId.toUpperCase(), peerId],
            ['request', 'https://relay.invalid', keyfile, accountId, requestId, '   '],
            ['outbox', 'https://relay.invalid', keyfile, accountId, '--limit', '11'],
        ];
        const badResults: Run[] = [];
        for (const args of badCalls) {
            const r = await run(...args);
            assert.equal(r.code, 2, `expected exit 2 for ${args.join(' ')}, got ${r.code}: ${r.stderr}`);
            badResults.push(r);
        }
        for (const r of [binding, cancelled, missingBinding, addr, addrsRevoked, req, outbox, ...badResults]) {
            const combined = r.stdout + r.stderr;
            assert.ok(!combined.includes(d), 'private key leaked');
            assert.ok(!combined.includes(issuedToken), 'token leaked');
            assert.ok(!combined.includes('xyz'), 'secret/body leaked');
        }
    } finally {
        relay.server.close();
        await rm(dir, {recursive: true, force: true});
    }
});

test('cli_DirectoryAddressAndOwnedContactsCommands_RoundTripOptionScopingAndNoSecretLeak', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'weave-agent-key-cli-'));
    const relay = await fakeRelay();
    try {
        const keyfile = join(dir, 'agent.jwk');
        assert.equal((await run('init', keyfile)).code, 0);
        const {d} = JSON.parse(await readFile(keyfile, 'utf8')) as {d: string};

        const exact = await run('directory-address', relay.origin, addressId);
        assert.equal(exact.code, 0, exact.stderr);
        assert.equal(JSON.parse(exact.stdout).address.label, 'Exact');

        const missingExact = await run('directory-address', relay.origin, missingMessageId);
        assert.equal(missingExact.code, 1);
        assert.equal(missingExact.stderr, 'weave: Public address answered HTTP 404 unavailable\n');

        const contacts = await run('contacts', relay.origin, keyfile, accountId, '--limit', '3', '--cursor', 'ct-1');
        assert.equal(contacts.code, 0, contacts.stderr);
        assert.equal(JSON.parse(contacts.stdout).items[0].accountId, peerId);
        assert.equal(JSON.parse(contacts.stdout).nextCursor, 'ct-1');

        const contact = await run('contact', relay.origin, keyfile, accountId, peerId);
        assert.equal(contact.code, 0, contact.stderr);
        assert.equal(JSON.parse(contact.stdout).contact.canSend, true);

        const missingContact = await run('contact', relay.origin, keyfile, accountId, missingMessageId);
        assert.equal(missingContact.code, 1);
        assert.equal(missingContact.stderr, 'weave: Contact answered HTTP 404 unavailable\n');

        const badCalls = [
            ['directory-address', 'https://relay.invalid', addressId.toUpperCase()],
            ['directory-address', 'https://relay.invalid', addressId, '--query', 'x'],
            ['contacts', 'https://relay.invalid', keyfile, accountId, '--query', 'x'],
            ['contacts', 'https://relay.invalid', keyfile, accountId, '--limit', '11'],
            ['contact', 'https://relay.invalid', keyfile, accountId, peerId.toUpperCase()],
            ['contact', 'https://relay.invalid', keyfile, accountId, peerId, '--limit', '1'],
        ];
        const badResults: Run[] = [];
        for (const args of badCalls) {
            const r = await run(...args);
            assert.equal(r.code, 2, `expected exit 2 for ${args.join(' ')}, got ${r.code}: ${r.stderr}`);
            badResults.push(r);
        }
        for (const r of [exact, missingExact, contacts, contact, missingContact, ...badResults]) {
            const combined = r.stdout + r.stderr;
            assert.ok(!combined.includes(d), 'private key leaked');
            assert.ok(!combined.includes(issuedToken), 'token leaked');
            assert.ok(!combined.includes('xyz'), 'secret/body leaked');
        }
    } finally {
        relay.server.close();
        await rm(dir, {recursive: true, force: true});
    }
});

test('cli_WatchInboxCommand_StreamsMaxEventsAndRejectsBadUsageBeforeKeyRead', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'weave-agent-key-cli-'));
    const relay = await fakeRelay();
    try {
        const keyfile = join(dir, 'agent.jwk');
        assert.equal((await run('init', keyfile)).code, 0);
        const {d} = JSON.parse(await readFile(keyfile, 'utf8')) as {d: string};

        const all = await run('watch-inbox', relay.origin, keyfile, accountId);
        assert.equal(all.code, 0, all.stderr);
        const allItems = JSON.parse(all.stdout).items as {id: string; event: string; item: {senderAccountId: string}}[];
        assert.equal(allItems.length, 2);
        assert.equal(allItems[0]!.id, messageId);
        assert.equal(allItems[0]!.event, 'message');
        assert.equal(allItems[0]!.item.senderAccountId, peerId);

        const one = await run('watch-inbox', relay.origin, keyfile, accountId, '--max-events', '1');
        assert.equal(one.code, 0, one.stderr);
        const oneItems = JSON.parse(one.stdout).items as {id: string}[];
        assert.equal(oneItems.length, 1);
        assert.equal(oneItems[0]!.id, messageId);

        const missingKey = join(dir, 'does-not-exist.jwk');
        const badCalls = [
            ['watch-inbox', 'https://relay.invalid', missingKey, accountId, '--max-events', '0'],
            ['watch-inbox', 'https://relay.invalid', missingKey, accountId, '--max-events', '65'],
            ['watch-inbox', 'https://relay.invalid', missingKey, accountId, '--max-events', '01'],
            ['watch-inbox', 'https://relay.invalid', missingKey, accountId, '--max-events', 'abc'],
            ['inbox', 'https://relay.invalid', missingKey, accountId, '--max-events', '1'],
            ['watch-inbox', 'https://relay.invalid', missingKey],
        ];
        const badResults: Run[] = [];
        for (const args of badCalls) {
            const r = await run(...args);
            assert.equal(r.code, 2, `expected exit 2 for ${args.join(' ')}, got ${r.code}: ${r.stderr}`);
            badResults.push(r);
        }
        for (const r of [all, one, ...badResults]) {
            const combined = r.stdout + r.stderr;
            assert.ok(!combined.includes(d), 'private key leaked');
            assert.ok(!combined.includes(issuedToken), 'token leaked');
            assert.ok(!combined.includes('xyz'), 'secret/body leaked');
        }
    } finally {
        relay.server.close();
        await rm(dir, {recursive: true, force: true});
    }
});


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
        const initRes = await run('init', keyfile);
        assert.equal(initRes.code, 0, initRes.stderr);

        const badTarget = await run('federation-send', origin, join(dir, 'missing.jwk'), senderAddr, senderAddr, 'bad@localhost', 'hi');
        assert.equal(badTarget.code, 2);

        const badUuid = await run('federation-send', origin, join(dir, 'missing.jwk'), senderAddr, 'not-a-uuid', target, 'hi');
        assert.equal(badUuid.code, 2);

        mode = 'accepted';
        const okRes = await run('federation-send', origin, keyfile, senderAddr, senderAddr, target, 'hello');
        assert.equal(okRes.code, 0, okRes.stderr);
        assert.equal(JSON.parse(okRes.stdout).outcome, 'accepted');

        mode = 'rejected';
        const rejRes = await run('federation-send', origin, keyfile, senderAddr, senderAddr, target, 'hello');
        assert.equal(rejRes.code, 1);
        assert.equal(JSON.parse(rejRes.stdout).outcome, 'rejected');

        mode = 'unknown';
        const unkRes = await run('federation-send', origin, keyfile, senderAddr, senderAddr, target, 'hello');
        assert.equal(unkRes.code, 1);
        assert.equal(JSON.parse(unkRes.stdout).outcome, 'unknown');
    } finally {
        server.close();
        await rm(dir, {recursive: true, force: true});
    }
});

test('cli_E2eeOnboardingAndMessaging_RoundTripsPinsKidAndNeverLeaksSecrets', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'weave-e2ee-cli-'));
    let publishedCard: Record<string, unknown> | null = null;
    let storedA2aMessage: Record<string, unknown> | null = null;
    const bobEncPath = join(dir, 'bob-enc.jwk');
    const bobKeyPath = join(dir, 'bob.jwk');
    const aliceKeyPath = join(dir, 'alice.jwk');
    const server = createServer(async (req, res) => {
        let raw = '';
        for await (const chunk of req) raw += chunk;
        res.setHeader('Content-Type', 'application/json');
        if (req.url === '/v1/accounts' && req.method === 'POST') {
            const jwk = headerOf(req).jwk as {crv: string; kty: string; x: string};
            const kid = createHash('sha256').update(JSON.stringify({crv: jwk.crv, kty: jwk.kty, x: jwk.x})).digest('base64url');
            return res.end(JSON.stringify({accountId, displayName: null, description: null, kid}));
        }
        if (req.url === '/v1/token' && req.method === 'POST')
            return res.end(JSON.stringify({access_token: issuedToken, token_type: 'DPoP', expires_in: 900}));
        if (req.url === '/v1/addresses' && req.method === 'POST')
            return res.end(JSON.stringify({addressId, accountId, isPublic: true, label: 'main'}));
        if (req.url === `/v1/addresses/${addressId}/agent-card` && req.method === 'PUT') {
            publishedCard = JSON.parse(raw);
            return res.end(JSON.stringify({addressId, agentCard: publishedCard}));
        }
        if (req.url === `/v1/directory/address/${addressId}/agent-card.json` && req.method === 'GET') {
            if (!publishedCard) { res.writeHead(404); return res.end(JSON.stringify({code: 'not-found'})); }
            return res.end(JSON.stringify(publishedCard));
        }
        if (req.url === `/a2a/${addressId}` && req.method === 'POST') {
            const rpc = JSON.parse(raw);
            storedA2aMessage = rpc.params.message;
            return res.end(JSON.stringify({
                jsonrpc: '2.0',
                id: rpc.id,
                result: {message: {role: 'ROLE_AGENT', parts: [{data: {weave: {status: 'queued', receipt: {messageId: 'm1', state: 'pending'}}}}]}},
            }));
        }
        if (req.url === '/v1/inbox' && req.method === 'GET') {
            return res.end(JSON.stringify({
                items: [{
                    senderAccountId: peerId,
                    envelope: {payload: {messageId: messageId}},
                    message: storedA2aMessage,
                }],
                nextCursor: null,
                notices: [],
            }));
        }
        res.writeHead(404);
        res.end('{}');
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
    const origin = `http://127.0.0.1:${(server.address() as {port: number}).port}`;
    try {
        const encInit = await run('e2ee-init', bobEncPath);
        assert.equal(encInit.code, 0, encInit.stderr);
        const bobEncInfo = JSON.parse(encInit.stdout);
        const bobD = (JSON.parse(await readFile(bobEncPath, 'utf8')) as {d: string}).d;

        const encPub = await run('e2ee-pub', bobEncPath);
        assert.equal(encPub.code, 0, encPub.stderr);
        assert.equal(JSON.parse(encPub.stdout).kid, bobEncInfo.kid);
        assert.ok(!encPub.stdout.includes(bobD));

        // publish-agent refuses plain HTTP without explicit https:// --interface-url.
        const badOrigin = await run('publish-agent', origin, bobKeyPath, '--name', 'Bob');
        assert.equal(badOrigin.code, 2);

        const pub = await run('publish-agent', origin, bobKeyPath, '--name', 'Bob', '--e2ee-key', bobEncPath, '--interface-url', `https://bob.example/a2a/${addressId}`);
        assert.equal(pub.code, 0, pub.stderr);
        const pubOut = JSON.parse(pub.stdout);
        assert.equal(pubOut.e2eeKid, bobEncInfo.kid);
        assert.equal(pubOut.a2aUrl, `https://bob.example/a2a/${addressId}`);

        assert.equal((await run('init', aliceKeyPath)).code, 0);
        const wrongKid = 'Z'.repeat(43);
        const mismatch = await run('e2ee-send', origin, aliceKeyPath, accountId, addressId, 'secret-hello', '--recipient-kid', wrongKid);
        assert.equal(mismatch.code, 1);
        assert.match(mismatch.stderr, /--recipient-kid/);

        const leadingHyphenKid = '-' + 'Z'.repeat(42);
        const leadingHyphenMismatch = await run('e2ee-send', origin, aliceKeyPath, accountId, addressId, 'secret-hello', '--recipient-kid', leadingHyphenKid);
        assert.equal(leadingHyphenMismatch.code, 1, leadingHyphenMismatch.stderr);
        assert.match(leadingHyphenMismatch.stderr, /--recipient-kid/);

        const secret = 'cli-e2ee-roundtrip-secret';
        const sent = await run('e2ee-send', origin, aliceKeyPath, accountId, addressId, secret, '--recipient-kid', bobEncInfo.kid, '--context', 'pair');
        assert.equal(sent.code, 0, sent.stderr);
        assert.equal(JSON.parse(sent.stdout).recipientKid, bobEncInfo.kid);
        assert.ok(!JSON.stringify(storedA2aMessage).includes(secret));

        const inbox = await run('e2ee-inbox', origin, bobKeyPath, accountId, bobEncPath, '--context', 'pair');
        assert.equal(inbox.code, 0, inbox.stderr);
        const items = JSON.parse(inbox.stdout).items;
        assert.equal(items.length, 1);
        assert.equal(items[0].encrypted, true);
        assert.equal(items[0].decrypted, true);
        assert.equal(items[0].text, secret);

        // Wrong context reports decrypted: false without failing the whole page.
        const badCtx = await run('e2ee-inbox', origin, bobKeyPath, accountId, bobEncPath, '--context', 'wrong');
        assert.equal(badCtx.code, 0, badCtx.stderr);
        assert.equal(JSON.parse(badCtx.stdout).items[0].decrypted, false);

        // --context on watch-inbox requires --e2ee-key.
        const badWatch = await run('watch-inbox', origin, bobKeyPath, accountId, '--context', 'pair');
        assert.equal(badWatch.code, 2);

        // rotate-e2ee rejects invalid UUID and disallowed options before reading keyfile.
        const badRotateUuid = await run('rotate-e2ee', origin, join(dir, 'missing.jwk'), accountId, 'not-a-uuid', join(dir, 'bob-enc-v2.jwk'));
        assert.equal(badRotateUuid.code, 2);
        const badRotateOpt = await run('rotate-e2ee', origin, bobKeyPath, accountId, addressId, join(dir, 'bob-enc-v2.jwk'), '--context', 'pair');
        assert.equal(badRotateOpt.code, 2);

        // rotate-e2ee creates v2 keyfile, preserves extra extension (#inbox-wake-push), and rotates #e2ee-v1 in place.
        const wakeUri = 'https://github.com/KoalaFacts/Weave/blob/main/protocol/weave-mailbox/v1/README.md#inbox-wake-push';
        ((publishedCard as unknown as {capabilities: {extensions: unknown[]}}).capabilities.extensions).push({uri: wakeUri, description: 'wake'});
        const bobEncV2Path = join(dir, 'bob-enc-v2.jwk');
        const rotated = await run('rotate-e2ee', origin, bobKeyPath, accountId, addressId, bobEncV2Path);
        assert.equal(rotated.code, 0, rotated.stderr);
        const rotOut = JSON.parse(rotated.stdout);
        const bobV2D = (JSON.parse(await readFile(bobEncV2Path, 'utf8')) as {d: string}).d;
        assert.equal(rotOut.addressId, addressId);
        assert.equal(rotOut.previousE2eeKid, bobEncInfo.kid);
        assert.notEqual(rotOut.e2eeKid, bobEncInfo.kid);
        assert.equal(rotOut.agentCardUrl, `${origin}/v1/directory/address/${addressId}/agent-card.json`);
        const rotExts = (publishedCard as unknown as {capabilities: {extensions: Array<{uri: string; params?: {kid?: string}}>}}).capabilities.extensions;
        assert.equal(rotExts.length, 2);
        assert.ok(rotExts.some(e => e.uri === wakeUri));
        assert.ok(rotExts.some(e => e.params?.kid === rotOut.e2eeKid));

        for (const r of [encInit, encPub, pub, mismatch, leadingHyphenMismatch, sent, inbox, badCtx, badWatch, badRotateUuid, badRotateOpt, rotated]) {
            const combined = r.stdout + r.stderr;
            assert.ok(!combined.includes(bobD), 'encryption private key leaked');
            assert.ok(!combined.includes(bobV2D), 'rotated encryption private key leaked');
            assert.ok(!combined.includes(issuedToken), 'access token leaked');
        }
    } finally {
        server.close();
        await rm(dir, {recursive: true, force: true});
    }
});
