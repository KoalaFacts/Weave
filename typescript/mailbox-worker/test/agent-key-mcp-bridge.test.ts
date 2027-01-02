// Drives a real `weave mcp` stdio child process against the real Worker in Miniflare via a loopback proxy.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { start } from './harness.ts';

const cliPath = fileURLToPath(new URL('../../cli/src/cli.ts', import.meta.url));

function openMcp(origin: string, keyPath: string, encPath: string) {
    const child = spawn(process.execPath, [
        cliPath, 'mcp', '--origin', origin, '--key', keyPath, '--e2ee-key', encPath, '--auto-init',
    ], {stdio: ['pipe', 'pipe', 'pipe']});
    let stderr = '';
    let stdoutAll = '';
    let buf = '';
    let id = 1;
    const waiters: Array<(msg: Record<string, unknown>) => void> = [];
    const queue: Array<Record<string, unknown>> = [];
    child.stdout.on('data', chunk => {
        const text = chunk.toString('utf8');
        stdoutAll += text;
        buf += text;
        let idx: number;
        while ((idx = buf.indexOf('\n')) !== -1) {
            const line = buf.slice(0, idx);
            buf = buf.slice(idx + 1);
            if (!line) continue;
            const parsed = JSON.parse(line) as Record<string, unknown>;
            const next = waiters.shift();
            if (next) next(parsed);
            else queue.push(parsed);
        }
    });
    child.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });
    const call = async (name: string, args: Record<string, unknown> = {}) => {
        const reqId = id++;
        child.stdin.write(JSON.stringify({jsonrpc: '2.0', id: reqId, method: 'tools/call', params: {name, arguments: args}}) + '\n');
        const msg = queue.shift() ?? await new Promise<Record<string, unknown>>((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error(`MCP timeout; stderr=${stderr}`)), 15_000);
            waiters.push(value => { clearTimeout(timer); resolve(value); });
        });
        assert.equal(msg.id, reqId);
        return msg.result as {isError?: boolean; structuredContent?: Record<string, unknown>; content: Array<{text: string}>};
    };
    const close = () => new Promise<number>(resolve => {
        child.once('close', code => resolve(code ?? -1));
        child.stdin.end();
    });
    const kill = () => { if (child.exitCode === null) child.kill(); };
    return {call, close, kill, getStdout: () => stdoutAll, getStderr: () => stderr};
}

test('mcpBridge_TwoAgentsEndToEndAgainstRealWorker_EncryptsInD1AndEnforcesFirewall', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'weave-mcp-worker-'));
    const h = await start();
    const proxy = createServer(async (req, res) => {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
        const headers = new Headers();
        for (const [k, v] of Object.entries(req.headers)) {
            if (v === undefined) continue;
            headers.set(k, Array.isArray(v) ? v.join(', ') : v);
        }
        const port = (proxy.address() as {port: number}).port;
        const url = `http://127.0.0.1:${port}${req.url ?? '/'}`;
        const hasBody = req.method !== 'GET' && req.method !== 'HEAD';
        const workerRes = await h.mf.dispatchFetch(url, {
            method: req.method,
            headers,
            ...(hasBody ? {body: Buffer.concat(chunks)} : {}),
        } as never) as unknown as Response;
        res.statusCode = workerRes.status;
        workerRes.headers.forEach((value, name) => res.setHeader(name, value));
        res.end(Buffer.from(await workerRes.arrayBuffer()));
    });
    await new Promise<void>(resolve => proxy.listen(0, '127.0.0.1', () => resolve()));
    const origin = `http://127.0.0.1:${(proxy.address() as {port: number}).port}`;
    let alice: ReturnType<typeof openMcp> | undefined;
    let bob: ReturnType<typeof openMcp> | undefined;
    try {
        const aliceKey = join(dir, 'alice.jwk');
        const aliceEnc = join(dir, 'alice-enc.jwk');
        const bobKey = join(dir, 'bob.jwk');
        const bobEnc = join(dir, 'bob-enc.jwk');
        alice = openMcp(origin, aliceKey, aliceEnc);
        bob = openMcp(origin, bobKey, bobEnc);

        const bobPub = await bob.call('weave_publish_agent', {
            name: 'Bob',
            interfaceUrl: 'https://bob.example/a2a/00000000-0000-0000-0000-000000000000',
        });
        assert.equal(bobPub.isError, undefined, bobPub.content[0]?.text);
        const bobAddressId = bobPub.structuredContent?.addressId as string;
        const bobE2eeKid = bobPub.structuredContent?.e2eeKid as string;

        const aliceWho = await alice.call('weave_publish_agent', {
            name: 'Alice',
            interfaceUrl: 'https://alice.example/a2a/00000000-0000-0000-0000-000000000000',
        });
        const aliceAccountId = aliceWho.structuredContent?.accountId as string;

        // Stranger intro is encrypted and held in contact requests.
        const intro = await alice.call('weave_send_a2a', {
            addressId: bobAddressId,
            text: 'mcp-intro-secret',
            encrypted: true,
            expectedRecipientKid: bobE2eeKid,
        });
        assert.equal(intro.structuredContent?.status, 'contact-requested');
        assert.equal(intro.structuredContent?.encrypted, true);

        const reqs = await bob.call('weave_list_contact_requests');
        const reqItem = (reqs.structuredContent?.items as Array<Record<string, unknown>>)[0]!;
        assert.equal(reqItem.untrustedPeerContent, true);
        const accepted = await bob.call('weave_decide_contact_request', {
            requestId: reqItem.requestId,
            requesterAccountId: reqItem.requesterAccountId,
            expectedGeneration: reqItem.generation,
            status: 'accepted',
        });
        assert.equal(accepted.isError, undefined, accepted.content[0]?.text);

        const secret = 'real-worker-mcp-e2ee-secret';
        const sent = await alice.call('weave_send_a2a', {
            addressId: bobAddressId,
            text: secret,
            encrypted: true,
            expectedRecipientKid: bobE2eeKid,
            context: 'bridge',
        });
        assert.equal(sent.structuredContent?.status, 'queued');
        const msgId = String((sent.structuredContent?.receipt as Record<string, unknown>).messageId);

        const row = await h.db.prepare('SELECT payload FROM mailbox_records WHERE message_id=?').bind(msgId).first<{payload: ArrayBuffer}>();
        assert.ok(row?.payload);
        assert.equal(new TextDecoder().decode(new Uint8Array(row.payload)).includes(secret), false, 'D1 must hold ciphertext only');

        const inbox = await bob.call('weave_read_inbox', {context: 'bridge'});
        const item = (inbox.structuredContent?.items as Array<Record<string, unknown>>).find(i => i.messageId === msgId)!;
        assert.equal(item.encrypted, true);
        assert.equal(item.decrypted, true);
        assert.equal(item.untrustedPeerContent, true);
        assert.equal(item.text, secret);

        const acked = await bob.call('weave_ack_message', {messageId: msgId, senderAccountId: aliceAccountId});
        assert.equal((acked.structuredContent?.receipt as Record<string, unknown>).state, 'acknowledged');

        const receipt = await alice.call('weave_get_receipt', {messageId: msgId});
        assert.equal(receipt.isError, undefined, receipt.content[0]?.text);
        assert.equal((receipt.structuredContent?.receipt as Record<string, unknown>).state, 'acknowledged');

        const outbox = await alice.call('weave_list_outbox', {limit: 10});
        assert.equal(outbox.isError, undefined, outbox.content[0]?.text);
        const outboxItem = (outbox.structuredContent?.items as Array<Record<string, unknown>>).find(i => i.messageId === msgId);
        assert.ok(outboxItem);
        assert.equal(outboxItem.state, 'acknowledged');

        assert.equal(await alice.close(), 0);
        assert.equal(await bob.close(), 0);
        for (const p of [aliceKey, aliceEnc, bobKey, bobEnc]) {
            const d = (JSON.parse(await readFile(p, 'utf8')) as {d: string}).d;
            assert.ok(!alice.getStdout().includes(d) && !alice.getStderr().includes(d));
            assert.ok(!bob.getStdout().includes(d) && !bob.getStderr().includes(d));
        }
    } finally {
        alice?.kill();
        bob?.kill();
        proxy.close();
        await h.close();
        await rm(dir, {recursive: true, force: true});
    }
});
