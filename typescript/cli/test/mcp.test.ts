import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer, type IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const cliPath = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const issuedToken = 'T'.repeat(43);

type RpcResponse = {jsonrpc: '2.0'; id: string | number | null; result?: Record<string, unknown>; error?: {code: number; message: string}};

function spawnMcp(args: string[]) {
    const child = spawn(process.execPath, [cliPath, 'mcp', ...args], {stdio: ['pipe', 'pipe', 'pipe']});
    let stderr = '';
    let stdoutAll = '';
    let buf = '';
    const waiters: Array<(msg: RpcResponse) => void> = [];
    const queue: RpcResponse[] = [];
    child.stdout.on('data', chunk => {
        const text = chunk.toString('utf8');
        stdoutAll += text;
        buf += text;
        let idx: number;
        while ((idx = buf.indexOf('\n')) !== -1) {
            const line = buf.slice(0, idx);
            buf = buf.slice(idx + 1);
            if (!line) continue;
            const parsed = JSON.parse(line) as RpcResponse;
            const next = waiters.shift();
            if (next) next(parsed);
            else queue.push(parsed);
        }
    });
    child.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });
    const send = (msg: unknown) => { child.stdin.write(JSON.stringify(msg) + '\n'); };
    const sendRaw = (raw: string) => { child.stdin.write(raw); };
    const receive = (): Promise<RpcResponse> => {
        const ready = queue.shift();
        if (ready) return Promise.resolve(ready);
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error(`Timed out waiting for MCP response; stderr=${stderr}`)), 10_000);
            waiters.push(msg => { clearTimeout(timer); resolve(msg); });
        });
    };
    const close = () => new Promise<number>(resolve => {
        child.once('close', code => resolve(code ?? -1));
        child.stdin.end();
    });
    const kill = () => { if (child.exitCode === null) child.kill(); };
    return {send, sendRaw, receive, close, kill, getStderr: () => stderr, getStdout: () => stdoutAll};
}

function jwkThumbprint(request: IncomingMessage): string {
    const header = JSON.parse(Buffer.from(String(request.headers.dpop).split('.')[0] ?? '', 'base64url').toString()) as {jwk: {crv: string; kty: string; x: string}};
    return createHash('sha256').update(JSON.stringify({crv: header.jwk.crv, kty: header.jwk.kty, x: header.jwk.x})).digest('base64url');
}

test('mcp_ValidationAndFraming_RefusesMissingKeyAndOversizedLines', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'weave-mcp-framing-'));
    let mcp: ReturnType<typeof spawnMcp> | undefined;
    try {
        const missingKey = join(dir, 'missing.jwk');
        const failChild = spawn(process.execPath, [cliPath, 'mcp', '--origin', 'https://relay.example', '--key', missingKey]);
        const failCode = await new Promise<number>(resolve => failChild.once('close', c => resolve(c ?? -1)));
        assert.equal(failCode, 1, 'must fail closed without --auto-init');
        assert.equal(existsSync(missingKey), false);

        const autoKey = join(dir, 'nested', 'agent.jwk');
        const autoEnc = join(dir, 'nested', 'agent-enc.jwk');
        mcp = spawnMcp(['--origin', 'https://relay.example', '--key', autoKey, '--e2ee-key', autoEnc, '--auto-init']);

        mcp.send({jsonrpc: '2.0', id: 1, method: 'initialize', params: {protocolVersion: '2025-06-18'}});
        const init = await mcp.receive();
        assert.equal(init.id, 1);
        assert.equal(init.result?.protocolVersion, '2025-06-18');
        assert.equal(existsSync(autoKey), true);
        assert.equal(existsSync(autoEnc), true);

        // Notification produces no reply.
        mcp.send({jsonrpc: '2.0', method: 'notifications/initialized'});
        mcp.send({jsonrpc: '2.0', id: 2, method: 'ping'});
        assert.equal((await mcp.receive()).id, 2);

        mcp.send({jsonrpc: '2.0', id: 3, method: 'tools/list'});
        const listed = await mcp.receive();
        const tools = (listed.result?.tools ?? []) as Array<{name: string}>;
        assert.equal(tools.length, 14);
        assert.ok(tools.some(t => t.name === 'weave_watch_inbox'));
        assert.ok(tools.some(t => t.name === 'weave_get_receipt'));
        assert.ok(tools.some(t => t.name === 'weave_list_outbox'));

        mcp.sendRaw('{not-json\n');
        assert.equal((await mcp.receive()).error?.code, -32700);

        mcp.send({jsonrpc: '2.0', id: 4, method: 'no/such'});
        assert.equal((await mcp.receive()).error?.code, -32601);

        mcp.send({jsonrpc: '2.0', id: 5, method: 'tools/call', params: {name: 'no_such_tool', arguments: {}}});
        assert.equal((await mcp.receive()).error?.code, -32602);

        mcp.sendRaw('x'.repeat(256 * 1024 + 16) + '\n');
        assert.equal((await mcp.receive()).error?.code, -32600);

        const exitCode = await mcp.close();
        assert.equal(exitCode, 0);
        const d1 = (JSON.parse(await readFile(autoKey, 'utf8')) as {d: string}).d;
        const d2 = (JSON.parse(await readFile(autoEnc, 'utf8')) as {d: string}).d;
        assert.ok(!mcp.getStdout().includes(d1) && !mcp.getStderr().includes(d1));
        assert.ok(!mcp.getStdout().includes(d2) && !mcp.getStderr().includes(d2));
    } finally {
        mcp?.kill();
        await rm(dir, {recursive: true, force: true});
    }
});

test('mcp_FullE2eeAndStrangerFirewallLoop_NeverLeaksSecrets', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'weave-mcp-loop-'));
    const bobAccount = '11111111-1111-4111-8111-111111111111';
    const bobAddress = '22222222-2222-4222-8222-222222222222';
    const reqId = '33333333-3333-4333-8333-333333333333';
    const msgId = '44444444-4444-4444-8444-444444444444';
    let card: Record<string, unknown> | null = null;
    let storedMsg: Record<string, unknown> | null = null;
    let accepted = false;

    const server = createServer(async (req, res) => {
        let raw = '';
        for await (const chunk of req) raw += chunk;
        res.setHeader('Content-Type', 'application/json');
        if (req.url === '/v1/accounts' && req.method === 'POST')
            return res.end(JSON.stringify({accountId: bobAccount, displayName: null, description: null, kid: jwkThumbprint(req)}));
        if (req.url === '/v1/token' && req.method === 'POST')
            return res.end(JSON.stringify({access_token: issuedToken, token_type: 'DPoP', expires_in: 900}));
        if (req.url === '/v1/addresses' && req.method === 'POST')
            return res.end(JSON.stringify({addressId: bobAddress, accountId: bobAccount, isPublic: true}));
        if (req.url === `/v1/addresses/${bobAddress}/agent-card` && req.method === 'PUT') {
            card = JSON.parse(raw);
            return res.end(JSON.stringify({addressId: bobAddress, agentCard: card}));
        }
        if (req.url === `/v1/directory/address/${bobAddress}/agent-card.json` && req.method === 'GET') {
            if (!card) { res.writeHead(404); return res.end(JSON.stringify({code: 'not-found'})); }
            return res.end(JSON.stringify(card));
        }
        if (req.url === `/a2a/${bobAddress}` && req.method === 'POST') {
            const rpc = JSON.parse(raw);
            storedMsg = rpc.params.message;
            return res.end(JSON.stringify({
                jsonrpc: '2.0', id: rpc.id,
                result: {message: {role: 'ROLE_AGENT', parts: [{data: {weave: {status: accepted ? 'queued' : 'contact-requested', receipt: {messageId: msgId, state: 'pending'}}}}]}},
            }));
        }
        if (req.url === '/v1/contacts/requests' && req.method === 'GET')
            return res.end(JSON.stringify({items: [{requestId: reqId, requesterAccountId: bobAccount, recipientAccountId: bobAccount, status: 'pending', generation: 1}], nextCursor: null}));
        if (req.url === `/v1/contacts/requests/${reqId}/decision` && req.method === 'POST') {
            accepted = true;
            return res.end(JSON.stringify({request: {requestId: reqId, status: 'accepted'}, generation: 1, isBlocked: false, isConnected: true}));
        }
        if (req.url === '/v1/inbox' && req.method === 'GET')
            return res.end(JSON.stringify({items: [{senderAccountId: bobAccount, envelope: {payload: {messageId: msgId}}, message: storedMsg}], nextCursor: null, notices: []}));
        if (req.url === '/v1/inbox/events' && req.method === 'GET') {
            res.writeHead(200, {'Content-Type': 'text/event-stream'});
            const payload = {senderAccountId: bobAccount, envelope: {payload: {messageId: msgId}}, message: storedMsg};
            res.end(`event: message\nid: ${msgId}\ndata: ${JSON.stringify(payload)}\n\n`);
            return;
        }
        if (req.url === `/v1/inbox/${msgId}/ack` && req.method === 'POST')
            return res.end(JSON.stringify({messageId: msgId, senderAccountId: bobAccount, recipientAccountId: bobAccount, state: 'acknowledged', expiresAt: '2099-01-01T00:00:00Z', terminalAt: '2027-01-02T00:00:00Z'}));
        if (req.url === `/v1/outbox/${msgId}` && req.method === 'GET')
            return res.end(JSON.stringify({messageId: msgId, senderAccountId: bobAccount, recipientAccountId: bobAccount, state: 'acknowledged', terminalAt: '2027-01-02T00:00:00Z'}));
        if (req.url?.startsWith('/v1/outbox') && req.method === 'GET')
            return res.end(JSON.stringify({items: [{messageId: msgId, senderAccountId: bobAccount, recipientAccountId: bobAccount, state: 'acknowledged', terminalAt: '2027-01-02T00:00:00Z'}], nextCursor: null}));
        res.writeHead(404);
        res.end('{}');
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
    const origin = `http://127.0.0.1:${(server.address() as {port: number}).port}`;
    try {
        const keyPath = join(dir, 'agent.jwk');
        const encPath = join(dir, 'agent-enc.jwk');
        const mcp = spawnMcp(['--origin', origin, '--key', keyPath, '--e2ee-key', encPath, '--auto-init']);
        let nextId = 1;
        const call = async (name: string, args: Record<string, unknown>) => {
            const id = nextId++;
            mcp.send({jsonrpc: '2.0', id, method: 'tools/call', params: {name, arguments: args}});
            const res = await mcp.receive();
            assert.equal(res.id, id);
            return res.result as {isError?: boolean; structuredContent?: Record<string, unknown>; content: Array<{text: string}>};
        };

        const pub = await call('weave_publish_agent', {name: 'Bob', interfaceUrl: `https://bob.example/a2a/${bobAddress}`});
        assert.equal(pub.isError, undefined, pub.content[0]?.text);
        const e2eeKid = pub.structuredContent?.e2eeKid as string;
        assert.ok(e2eeKid);

        const cardRes = await call('weave_get_agent_card', {addressId: bobAddress});
        assert.equal(cardRes.structuredContent?.e2eeKid, e2eeKid);

        const badPin = await call('weave_send_a2a', {addressId: bobAddress, text: 'hi', encrypted: true, expectedRecipientKid: 'Z'.repeat(43)});
        assert.equal(badPin.isError, true);

        const secret = 'mcp-stdio-e2ee-secret';
        const send1 = await call('weave_send_a2a', {addressId: bobAddress, text: secret, expectedRecipientKid: e2eeKid, context: 'ctx'});
        assert.equal(send1.structuredContent?.encrypted, true);
        assert.equal(send1.structuredContent?.status, 'contact-requested');
        assert.ok(!JSON.stringify(storedMsg).includes(secret));

        const reqs = await call('weave_list_contact_requests', {});
        const reqItems = reqs.structuredContent?.items as Array<Record<string, unknown>>;
        assert.equal(reqItems[0]?.untrustedPeerContent, true);

        const decided = await call('weave_decide_contact_request', {requestId: reqId, requesterAccountId: bobAccount, expectedGeneration: 1, status: 'accepted'});
        assert.equal(decided.isError, undefined);

        const inbox = await call('weave_read_inbox', {context: 'ctx'});
        const items = inbox.structuredContent?.items as Array<Record<string, unknown>>;
        assert.equal(items[0]?.untrustedPeerContent, true);
        assert.equal(items[0]?.decrypted, true);
        assert.equal(items[0]?.text, secret);

        const sse = await call('weave_watch_inbox', {maxEvents: 1, context: 'ctx'});
        const sseItems = sse.structuredContent?.items as Array<Record<string, unknown>>;
        assert.equal(sseItems.length, 1);
        assert.equal(sseItems[0]?.untrustedPeerContent, true);
        assert.equal(sseItems[0]?.encrypted, true);
        assert.equal(sseItems[0]?.decrypted, true);
        assert.equal(sseItems[0]?.text, secret);

        // Tampered #e2ee-v1 extension must fail closed (never downgrade to plaintext).
        const savedCard = structuredClone(card) as unknown as Record<string, unknown>;
        const activeCard = card as unknown as {capabilities: {extensions: Array<{params: Record<string, unknown>}>}};
        activeCard.capabilities.extensions[0]!.params.kid = 'A'.repeat(43);
        const tampered = await call('weave_send_a2a', {addressId: bobAddress, text: 'must-not-send'});
        assert.equal(tampered.isError, true);

        // 404 Agent Card falls back to plaintext only when encrypted & expectedRecipientKid are omitted.
        card = null;
        const missingCard = await call('weave_send_a2a', {addressId: bobAddress, text: 'forced-e2ee', encrypted: true});
        assert.equal(missingCard.isError, true);
        const fallback = await call('weave_send_a2a', {addressId: bobAddress, text: 'plain-fallback'});
        assert.equal(fallback.isError, undefined, fallback.content[0]?.text);
        assert.equal(fallback.structuredContent?.encrypted, false);
        card = savedCard;

        const acked = await call('weave_ack_message', {messageId: msgId, senderAccountId: bobAccount});
        assert.equal((acked.structuredContent?.receipt as Record<string, unknown>)?.state, 'acknowledged');

        const badReceipt = await call('weave_get_receipt', {messageId: 'not-a-uuid'});
        assert.equal(badReceipt.isError, true);

        const receipt = await call('weave_get_receipt', {messageId: msgId});
        assert.equal(receipt.isError, undefined, receipt.content[0]?.text);
        assert.equal((receipt.structuredContent?.receipt as Record<string, unknown>)?.state, 'acknowledged');

        const outbox = await call('weave_list_outbox', {limit: 10});
        assert.equal(outbox.isError, undefined, outbox.content[0]?.text);
        const outboxItems = outbox.structuredContent?.items as Array<Record<string, unknown>>;
        assert.equal(outboxItems.length, 1);
        assert.equal(outboxItems[0]?.messageId, msgId);
        assert.equal(outboxItems[0]?.state, 'acknowledged');

        assert.equal(await mcp.close(), 0);
        const d1 = (JSON.parse(await readFile(keyPath, 'utf8')) as {d: string}).d;
        const d2 = (JSON.parse(await readFile(encPath, 'utf8')) as {d: string}).d;
        for (const leak of [d1, d2, issuedToken]) {
            assert.ok(!mcp.getStdout().includes(leak), 'secret leaked on stdout');
            assert.ok(!mcp.getStderr().includes(leak), 'secret leaked on stderr');
        }
    } finally {
        server.close();
        await rm(dir, {recursive: true, force: true});
    }
});
