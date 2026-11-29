import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const accountId = '0f8fad5b-d9cb-469f-a165-70867728950e';
const issuedToken = 'T'.repeat(43);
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

function headerOf(request: IncomingMessage): Record<string, unknown> {
    return JSON.parse(Buffer.from(String(request.headers.dpop).split('.')[0] ?? '', 'base64url').toString());
}

/** A minimal stand-in for the relay: enough shape for the CLI, no verification (the mailbox integration test verifies). */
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
        if (request.url === '/v1/keys' && request.method === 'GET' && request.headers.authorization === 'DPoP ' + issuedToken)
            return reply(200, {items: [{kid: 'k', label: null, createdAt: '2026-11-01T00:00:00Z', lastUsedAt: null, coolingUntil: null}]});
        if (request.url === '/v1/binding-requests' && request.method === 'POST' && request.headers.authorization === 'DPoP ' + issuedToken) {
            const jws = String((JSON.parse(body) as {request: string}).request);
            const claims = JSON.parse(Buffer.from(jws.split('.')[1] ?? '', 'base64url').toString()) as {human: string; sub: string};
            if (claims.human === 'github:999') return reply(409, {status: 409, code: 'conflict', field: 'request', reason: 'binding-pending', detail: garbledBody});
            return reply(200, {requestId: addressId, agentId: claims.sub, human: claims.human, kid: 'k', status: 'pending',
                createdAt: '2026-11-01T00:00:00Z', expiresAt: '2026-11-02T00:00:00Z', decidedAt: null});
        }
        if (request.url === '/a2a/' + addressId && request.method === 'POST' && request.headers.authorization === 'DPoP ' + issuedToken) {
            const {params} = JSON.parse(body) as {params: {message: {messageId: string; parts: {text: string}[]}}};
            if (params.message.parts[0]?.text === 'refuse me')
                return reply(200, {jsonrpc: '2.0', id: 1, error: {code: -32000, message: 'Weave refused the message', data: {code: 'conflict'}}});
            return reply(200, {jsonrpc: '2.0', id: 1, result: {message: {role: 'ROLE_AGENT', parts: [{text: 'Queued'},
                {data: {weave: {status: 'queued', receipt: {messageId: params.message.messageId, state: 'pending'}}}}]}}});
        }
        if (request.url === '/a2a/actions' && request.method === 'POST' && request.headers.authorization === 'DPoP ' + issuedToken) {
            const {params} = JSON.parse(body) as {params: {message: {messageId: string; parts: {data: {weave: Record<string, string>}}[]}}};
            const weave = params.message.parts[0]!.data.weave;
            if (weave.content === 'refuse me')
                return reply(200, {jsonrpc: '2.0', id: 1, error: {code: -32000, message: 'Weave refused the proposal', data: {status: 409, code: 'conflict', reason: 'unowned-agent'}}});
            const status = weave.type === 'external-action.propose' ? 'pending' : weave.type === 'external-action.execute' ? 'completed' : 'approved';
            return reply(200, {jsonrpc: '2.0', id: 1, result: {message: {role: 'ROLE_AGENT', parts: [{text: 'Status'},
                {data: {weave: {action: {actionId: weave.actionId ?? addressId, status, approvalUrl: null, echo: weave.type + ':' + params.message.messageId}}}}]}}});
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
        assert.equal(limited.stderr, 'weave-agent-key: Token request answered HTTP 429 temporarily_unavailable; retry after 3600 s\n');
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
        assert.equal(garbled.stderr, 'weave-agent-key: Key list answered HTTP 200 unexpected-response\n');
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
        assert.equal(refused.stderr, 'weave-agent-key: A2A SendMessage answered JSON-RPC error -32000 conflict\n');
        assert.equal((await run('token', relay.origin, keyfile, accountId, '--message-id', 'x')).code, 2);
        assert.equal((await run('a2a-send', relay.origin, keyfile, accountId, addressId)).code, 2);
    } finally {
        relay.server.close();
        await rm(dir, {recursive: true, force: true});
    }
});

test('cli_A2aActions_ProposeGetExecutePrintAction_RefusalExitsOne', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'weave-agent-key-cli-'));
    const relay = await fakeRelay();
    try {
        const keyfile = join(dir, 'agent.jwk');
        assert.equal((await run('init', keyfile)).code, 0);
        const proposed = await run('a2a-propose', relay.origin, keyfile, accountId, 'linkedin-main', 'publish_text', 'Episode 12', '--message-id', 'p-1');
        assert.equal(proposed.code, 0, proposed.stderr);
        assert.deepEqual(JSON.parse(proposed.stdout), {messageId: 'p-1',
            action: {actionId: addressId, status: 'pending', approvalUrl: null, echo: 'external-action.propose:p-1'}});
        const read = await run('a2a-action', relay.origin, keyfile, accountId, addressId);
        assert.equal(read.code, 0, read.stderr);
        assert.equal(JSON.parse(read.stdout).action.status, 'approved');
        const executed = await run('a2a-execute', relay.origin, keyfile, accountId, addressId);
        assert.equal(executed.code, 0, executed.stderr);
        assert.equal(JSON.parse(executed.stdout).action.status, 'completed');
        const refused = await run('a2a-propose', relay.origin, keyfile, accountId, 'linkedin-main', 'publish_text', 'refuse me');
        assert.equal(refused.code, 1);
        assert.equal(refused.stderr, 'weave-agent-key: A2A external-action.propose answered JSON-RPC error -32000 conflict (unowned-agent)\n');
        assert.equal((await run('a2a-execute', relay.origin, keyfile, accountId, addressId, '--message-id', 'x')).code, 2, 'execute takes no retry key');
        assert.equal((await run('a2a-action', relay.origin, keyfile, accountId)).code, 2);
    } finally {
        relay.server.close();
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
        assert.ok(!(owned.stdout + owned.stderr).includes(issuedToken));
        const refused = await run('connect', relay.origin, keyfile, '--owner', 'github:999');
        assert.equal(refused.code, 1);
        assert.equal(refused.stdout, '');
        assert.equal(refused.stderr, 'weave-agent-key: Binding request answered HTTP 409 conflict\n');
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
