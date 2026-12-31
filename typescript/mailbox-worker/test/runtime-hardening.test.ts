import assert from 'node:assert/strict';
import { test } from 'node:test';
import { build } from 'esbuild';
import { start } from './harness.ts';
import { safeErrorMessage } from '../src/core/wire.ts';
import type { Database, Env, Statement } from '../src/storage/database.ts';
import { agentKey, clientAssertion, dpopProof } from './agent-key.ts';

async function loadBundled<T>(entryPoint: string): Promise<T> {
    const built = await build({entryPoints: [entryPoint], bundle: true, write: false, platform: 'node', format: 'esm', logLevel: 'silent'});
    return import('data:text/javascript;base64,' + Buffer.from(built.outputFiles[0].contents).toString('base64')) as Promise<T>;
}

const {remoteMcp} = await loadBundled<typeof import('../src/mcp/remote-mcp.ts')>('src/mcp/remote-mcp.ts');
const {issueAgentToken} = await loadBundled<typeof import('../src/auth/agent-tokens.ts')>('src/auth/agent-tokens.ts');
const {stream} = await loadBundled<typeof import('../src/messages/stream.ts')>('src/messages/stream.ts');
const {sweep} = await loadBundled<typeof import('../src/storage/cleanup.ts')>('src/storage/cleanup.ts');

test('remoteMcp_StalledStreamAndNonSettlingCancel_FailClosedPromptly', async () => {
    const read = async () => new Response('{}', {headers: {'Content-Type': 'application/json'}});

    for (const [label, streamBody] of [
        ['stalled', new ReadableStream<Uint8Array>({start() { /* never closes or sends */ }})],
        ['never-cancels', new ReadableStream<Uint8Array>({
            start() { /* stalls until deadline */ },
            cancel() { return new Promise(() => { /* never settles */ }); },
        })],
    ] as const) {
        const request = new Request('https://demo.example/mcp', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Accept: 'application/json, text/event-stream',
            },
            body: streamBody,
            // @ts-expect-error Node fetch requires duplex for streaming Request bodies.
            duplex: 'half',
        });
        const started = performance.now();
        const response = await remoteMcp(request, read, undefined, 60);
        const elapsed = performance.now() - started;
        assert.equal(response.status, 400, label);
        assert.equal((await response.json() as {error: {code: number}}).error.code, -32700, label);
        assert.ok(elapsed < 300, `${label}: expected prompt timeout (<300ms), got ${elapsed.toFixed(1)}ms`);
    }
});

test('safeErrorMessage_AndIssueAgentToken_RedactTypeAndNonD1Errors', async () => {
    assert.equal(safeErrorMessage(new Error('D1_TYPE_ERROR: token=secret-abc')), null);
    assert.equal(safeErrorMessage(new Error('secret-token-xyz')), null);
    assert.equal(safeErrorMessage(new Error('D1_ERROR: database is locked')), 'D1_ERROR: database is locked');
    assert.equal(safeErrorMessage(Object.assign(new Error('wrapped'), {cause: new Error('D1_ERROR: busy')})), 'D1_ERROR: busy');
    const longErr = 'D1_ERROR: ' + 'x'.repeat(400);
    assert.equal(safeErrorMessage(new Error(longErr))?.length, 300);

    const canary = 'secret-canary-token-9f8e7d';
    const failingDb: Database = {
        prepare(): Statement {
            const stmt: Statement = {
                bind: () => stmt,
                all: async () => { throw new Error(`D1_TYPE_ERROR: bound ${canary}`); },
                first: async () => { throw new Error(`D1_TYPE_ERROR: bound ${canary}`); },
                run: async () => { throw new Error(`D1_TYPE_ERROR: bound ${canary}`); },
            };
            return stmt;
        },
        batch: async () => { throw new Error(`D1_TYPE_ERROR: bound ${canary}`); },
    };

    const key = agentKey();
    const url = 'https://demo.example/v1/token';
    const form = new URLSearchParams([
        ['grant_type', 'client_credentials'],
        ['client_assertion_type', 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer'],
        ['client_assertion', clientAssertion(key, {accountId: crypto.randomUUID(), audience: url})],
    ]);
    const request = new Request(url, {
        method: 'POST',
        headers: {'Content-Type': 'application/x-www-form-urlencoded', DPoP: dpopProof(key, {method: 'POST', url})},
        body: form.toString(),
    });

    const logged: string[] = [];
    const originalError = console.error;
    console.error = (...args: unknown[]) => { logged.push(args.map(String).join(' ')); };
    try {
        const response = await issueAgentToken({db: failingDb} as Env, request);
        assert.equal(response.status, 503);
        assert.deepEqual(await response.json(), {error: 'temporarily_unavailable'});
    } finally {
        console.error = originalError;
    }

    assert.equal(logged.length, 1);
    const entry = JSON.parse(logged[0]!) as {event: string; errorClass: string; message: string | null};
    assert.equal(entry.event, 'agent-token-unavailable');
    assert.equal(entry.message, null);
    assert.ok(!logged[0]!.includes(canary), 'console.error must never leak bound values or tokens');
});

test('stream_AbortDuringIdlePause_ReleasesLeaseImmediately', async () => {
    const h = await start();
    try {
        const a = await h.register();
        const ac = new AbortController();
        let completion: Promise<unknown> | undefined;
        const response = await stream(
            {db: h.db},
            a.accountId,
            new Request('https://demo.example/v1/inbox/events', {signal: ac.signal}),
            {waitUntil(promise) { completion = promise; }},
        );
        const reader = response.body!.getReader();
        const first = await reader.read();
        assert.equal(first.done, false);
        assert.match(new TextDecoder().decode(first.value), /: pending/);

        // Wait briefly so the loop completes its initial empty inbox read and enters the 1s idle pause.
        await new Promise(resolve => setTimeout(resolve, 40));
        const abortAt = performance.now();
        ac.abort();
        await reader.cancel().catch(() => {});
        await completion;
        const elapsed = performance.now() - abortAt;

        assert.ok(elapsed < 800, `expected abort to release lease before the 1s idle pause (<800ms), got ${elapsed.toFixed(1)}ms`);
        assert.equal(await h.db.prepare('SELECT count(*) n FROM stream_leases WHERE account_id=?').bind(a.accountId).first('n'), 0);
    } finally {
        await h.close();
    }
});

test('sweep_ThrottledWritePath_UsesOneStatementPreCheckAndRunsWhenDue', async () => {
    const h = await start();
    try {
        let statements = 0;
        const unwrap = new WeakMap<Statement, Statement>();
        const wrapStatement = (inner: Statement): Statement => {
            const wrapped: Statement = {
                bind: (...args) => wrapStatement(inner.bind(...args)),
                all: async <T>() => { statements++; return inner.all<T>(); },
                first: async <T>(column?: string) => { statements++; return inner.first<T>(column); },
                run: async () => { statements++; return inner.run(); },
            };
            unwrap.set(wrapped, inner);
            return wrapped;
        };
        const countedDb: Database = {
            prepare: sql => wrapStatement(h.db.prepare(sql)),
            batch: async stmts => { statements += stmts.length; return h.db.batch(stmts.map(s => unwrap.get(s) ?? s)); },
        };
        const enabledPolicy = {maximum: 64, milliseconds: 2000};

        // Disabled/zero-budget policy: 0 D1 statements.
        const disabled = await sweep({db: countedDb}, false, {maximum: 0, milliseconds: 2000});
        assert.deepEqual(disabled, {messages: 0, batches: 0});
        assert.equal(statements, 0, 'disabled write-path sweep should cost 0 D1 statements');

        // Populate maintenance_state, then verify throttled path costs exactly 1 D1 statement (down from 3).
        await sweep({db: h.db}, false, enabledPolicy);
        statements = 0;
        const skipped = await sweep({db: countedDb}, false, enabledPolicy);
        assert.deepEqual(skipped, {messages: 0, batches: 0});
        assert.equal(statements, 1, 'throttled write-path sweep should cost exactly 1 D1 statement');

        // Positive control: once maintenance_state is missing/stale, full atomic sweep executes.
        await h.db.prepare("DELETE FROM maintenance_state WHERE name='sweep'").run();
        statements = 0;
        await sweep({db: countedDb}, false, enabledPolicy);
        assert.ok(statements > 1, 'due sweep must execute full atomic transaction');
        assert.equal(await h.db.prepare("SELECT count(*) n FROM maintenance_state WHERE name='sweep'").first('n'), 1);
    } finally {
        await h.close();
    }
});
