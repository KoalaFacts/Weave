import assert from 'node:assert/strict';
import { test } from 'node:test';
import { maxSseBytes, maxSseEvents, watchInbox } from '../src/stream.ts';
import { createKey, loadKey } from '../src/key.ts';
import { WeaveHttpError, type AccessToken, type HelperOptions } from '../src/client.ts';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const origin = 'https://relay.example';
const accountId = '0f8fad5b-d9cb-469f-a165-70867728950e';
const peerId = '11111111-2222-4333-8444-55555555aaaa';
const msg1 = '33333333-4444-7555-8666-77777777bbbb';
const msg2 = '44444444-5555-7666-8777-88888888cccc';
const token: AccessToken = {token: 'T'.repeat(43), expiresAt: '2026-12-29T00:15:00.000Z', accountId};
const renewedToken = 'R'.repeat(43);

async function makeKey() {
    const dir = await mkdtemp(join(tmpdir(), 'weave-agent-key-sse-'));
    try {
        await createKey(join(dir, 'a.jwk'));
        return await loadKey(join(dir, 'a.jwk'));
    } finally {
        await rm(dir, {recursive: true, force: true});
    }
}

function eventFrame(id: string, sender = peerId, event = 'message', extra = '', sep = '\n'): string {
    const body = JSON.stringify({senderAccountId: sender, envelope: {payload: {messageId: id, text: extra}}});
    return `id: ${id}${sep}event: ${event}${sep}data: ${body}${sep}${sep}`;
}

function chunkedResponse(chunks: (string | Uint8Array)[], contentType = 'text/event-stream; charset=utf-8',
    onCancel?: () => void): Response {
    const encoder = new TextEncoder();
    let index = 0;
    const body = new ReadableStream<Uint8Array>({
        pull(controller) {
            if (index >= chunks.length) { controller.close(); return; }
            const chunk = chunks[index++]!;
            controller.enqueue(typeof chunk === 'string' ? encoder.encode(chunk) : chunk);
        },
        cancel() { onCancel?.(); },
    });
    return new Response(body, {status: 200, headers: {'Content-Type': contentType}});
}

test('watchInbox streams chunked UTF-8 SSE frames with CRLF, multi-line data and 401 renewal', async () => {
    const key = await makeKey();
    const calls: {url: string; auth: string | null; dpop: string | null}[] = [];
    // Force a multi-byte UTF-8 split inside the second event.
    const bodyA = new TextEncoder().encode(`: pending\n\n` + eventFrame(msg1, peerId, 'message', 'ok') + `id: ${msg2}\r\nevent: message\r\ndata: `);
    const multiByte = new TextEncoder().encode(JSON.stringify({senderAccountId: peerId, envelope: {payload: {messageId: msg2, note: 'é'}}}));
    const ePos = multiByte.indexOf(0xc3);
    const chunks = [
        bodyA,
        multiByte.slice(0, ePos + 1),
        multiByte.slice(ePos + 1),
        '\r\n\r\n',
        // Trailing incomplete frame without blank line must be ignored cleanly.
        `id: ${msg1}\nevent: message\ndata: {`,
    ];
    let step = 0;
    const options: HelperOptions = {
        fetch: (async (input: string | URL | Request, init: RequestInit = {}) => {
            const headers = new Headers(init.headers);
            const url = String(input);
            calls.push({url, auth: headers.get('authorization'), dpop: headers.get('dpop')});
            step += 1;
            if (step === 1) return new Response(JSON.stringify({code: 'unauthenticated'}), {status: 401});
            if (step === 2) return new Response(JSON.stringify({access_token: renewedToken, token_type: 'DPoP', expires_in: 900}), {status: 200});
            return chunkedResponse(chunks);
        }) as typeof fetch,
    };

    const result = await watchInbox(origin, key, token, undefined, options);
    assert.equal(result.token.token, renewedToken);
    assert.equal(calls.length, 3);
    assert.equal(calls[0]!.url, `${origin}/v1/inbox/events`);
    assert.equal(calls[0]!.auth, `DPoP ${token.token}`);
    assert.equal(calls[1]!.url, `${origin}/v1/token`);
    assert.equal(calls[2]!.auth, `DPoP ${renewedToken}`);
    const dpopPayload = JSON.parse(Buffer.from(calls[2]!.dpop!.split('.')[1]!, 'base64url').toString()) as {ath?: string; htm?: string; htu?: string};
    assert.equal(dpopPayload.htm, 'GET');
    assert.equal(dpopPayload.htu, `${origin}/v1/inbox/events`);
    assert.ok(typeof dpopPayload.ath === 'string' && dpopPayload.ath.length > 0);
    assert.equal(result.items.length, 2);
    assert.equal(result.items[0]!.id, msg1);
    assert.equal(result.items[0]!.event, 'message');
    assert.equal(result.items[1]!.id, msg2);
    assert.equal((result.items[1]!.item.envelope.payload as {note?: string}).note, 'é');
});

test('watchInbox supports multi-line data joined by newline and empty stream', async () => {
    const key = await makeKey();
    const json = JSON.stringify({senderAccountId: peerId, envelope: {payload: {messageId: msg1}}}, null, 2);
    const lines = json.split('\n').map(line => `data: ${line}`).join('\n');
    let call = 0;
    const options: HelperOptions = {
        fetch: (async () => {
            call += 1;
            if (call === 1) return chunkedResponse([`: pending\n\n`]);
            return chunkedResponse([`event: message\nid: ${msg1}\n${lines}\n\n`]);
        }) as typeof fetch,
    };
    const empty = await watchInbox(origin, key, token, undefined, options);
    assert.deepEqual(empty.items, []);
    const multi = await watchInbox(origin, key, token, undefined, options);
    assert.equal(multi.items.length, 1);
    assert.equal(multi.items[0]!.id, msg1);
});

test('watchInbox maxEvents stops immediately and cancels the stream reader', async () => {
    const key = await makeKey();
    let cancelled = false;
    const options: HelperOptions = {
        fetch: (async () => chunkedResponse([`: pending\n\n`, eventFrame(msg1), eventFrame(msg2)], 'text/event-stream', () => {
            cancelled = true;
        })) as typeof fetch,
    };
    const result = await watchInbox(origin, key, token, {maxEvents: 1}, options);
    assert.equal(result.items.length, 1);
    assert.equal(result.items[0]!.id, msg1);
    assert.equal(cancelled, true);
});

test('watchInbox validates maxEvents before calling fetch', async () => {
    const key = await makeKey();
    let called = false;
    const options: HelperOptions = {fetch: (async () => { called = true; return chunkedResponse([]); }) as typeof fetch};
    for (const bad of [0, 65, -1, 1.5, Number.NaN, '1' as unknown as number]) {
        await assert.rejects(watchInbox(origin, key, token, {maxEvents: bad}, options), TypeError);
    }
    assert.equal(called, false);
});

test('watchInbox rejects bad Content-Type, HTTP errors and cancels body', async () => {
    const key = await makeKey();
    for (const contentType of ['application/json', '']) {
        let cancelled = false;
        const options: HelperOptions = {
            fetch: (async () => chunkedResponse(['{}'], contentType, () => { cancelled = true; })) as typeof fetch,
        };
        await assert.rejects(watchInbox(origin, key, token, undefined, options),
            (error: unknown) => error instanceof WeaveHttpError && error.code === 'unexpected-response');
        assert.equal(cancelled, true);
    }
    const errOptions: HelperOptions = {
        fetch: (async () => new Response(JSON.stringify({code: 'capacity', detail: 'SECRET'}), {status: 429})) as typeof fetch,
    };
    await assert.rejects(watchInbox(origin, key, token, undefined, errOptions),
        (error: unknown) => error instanceof WeaveHttpError && error.status === 429 && error.code === 'capacity'
            && !error.message.includes('SECRET'));
});

test('watchInbox rejects malformed frames, invalid UTF-8, byte cap and event cap', async () => {
    const key = await makeKey();
    const badStreams: (string | Uint8Array)[][] = [
        [eventFrame(msg1, peerId, 'other')],
        [eventFrame('NOT-A-UUID')],
        [`id: ${msg1}\nevent: message\ndata: {not-json}\n\n`],
        [`id: ${msg1}\nevent: message\ndata: ${JSON.stringify({senderAccountId: peerId, envelope: {payload: {messageId: msg2}}})}\n\n`],
        [`id: ${msg1}\nevent: message\ndata: ${JSON.stringify({envelope: {payload: {messageId: msg1}}})}\n\n`],
        [new Uint8Array([0xff, 0xfe])],
        [new Uint8Array(maxSseBytes + 1)],
        [Array.from({length: maxSseEvents + 1}, () => eventFrame(msg1)).join('')],
    ];
    for (const chunks of badStreams) {
        const options: HelperOptions = {fetch: (async () => chunkedResponse(chunks)) as typeof fetch};
        await assert.rejects(watchInbox(origin, key, token, undefined, options),
            (error: unknown) => error instanceof WeaveHttpError && error.code === 'unexpected-response');
    }
});
