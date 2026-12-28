// Drives the TypeScript agent key helper's A2A client (typescript/agent-key, roadmap #586 R7-1 and R7-2) against the real Worker in Miniflare.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { start } from './harness.ts';
import { A2aRpcError, accessToken, createKey, loadKey, register, sendA2aMessage, type HelperOptions } from '../../agent-key/src/index.ts';

const origin = 'http://localhost';

test('helperA2aSend_UnknownThenAccepted_ContactRequestedThenQueuedOnceWithSameReceiptOnRetry', async () => {
    const h = await start();
    const dir = await mkdtemp(join(tmpdir(), 'weave-agent-key-a2a-'));
    try {
        await createKey(join(dir, 'agent.jwk'));
        const key = await loadKey(join(dir, 'agent.jwk'));
        const options: HelperOptions = {fetch: (async (input: string | URL | Request, init: RequestInit = {}) =>
            await h.mf.dispatchFetch(String(input), init as never) as unknown as Response) as typeof fetch};
        const {accountId} = await register(origin, key, {displayName: 'A2A helper agent'}, options);
        let token = await accessToken(origin, key, accountId, options);
        const owner = await h.register(), card = await h.address(owner, {isPublic: true});

        // Not a contact yet: the message becomes the introduction of a contact request.
        const intro = await sendA2aMessage(origin, key, token, card.addressId, {text: 'may I write to you?'}, options);
        token = intro.token;
        assert.equal(intro.status, 'contact-requested');
        const request = intro.receipt.request as {requestId: string; status: string};
        assert.equal(request.status, 'pending');
        // While it is pending, another message is refused with Weave's problem code, not stored.
        await assert.rejects(sendA2aMessage(origin, key, token, card.addressId, {text: 'again?'}, options),
            (error: unknown) => error instanceof A2aRpcError && error.rpcCode === -32000 && error.code === 'conflict');

        await h.ok('/v1/contacts/requests/' + request.requestId + '/decision', owner, 'POST',
            {requesterAccountId: accountId, expectedGeneration: intro.receipt.generation, status: 'accepted', reply: null});
        const messageId = randomUUID();
        const sent = await sendA2aMessage(origin, key, token, card.addressId, {text: 'now a contact', messageId, contextId: 'ctx-7'}, options);
        assert.equal(sent.status, 'queued');
        const retry = await sendA2aMessage(origin, key, token, card.addressId, {text: 'now a contact', messageId, contextId: 'ctx-7'}, options);
        assert.equal(retry.status, 'queued');
        assert.equal(retry.receipt.messageId, sent.receipt.messageId, 'a retry with the same messageId returns the same receipt');
        const inbox = (await h.ok('/v1/inbox', owner)).items.filter((item: any) => item.senderAccountId === accountId)
            .map((item: any) => JSON.parse(Buffer.from(item.envelope.payload.bytes, 'base64').toString('utf8')));
        // The accepted introduction is in the inbox too; the message itself is delivered exactly once.
        assert.deepEqual(inbox.filter((body: any) => body.parts[0].text === 'now a contact').map((body: any) => body.contextId), ['ctx-7'], 'delivered exactly once');

        // An unknown address is refused like the directory: Weave's code survives, the relay's text is not echoed.
        await assert.rejects(sendA2aMessage(origin, key, token, randomUUID(), {text: 'hello'}, options),
            (error: unknown) => error instanceof A2aRpcError && error.rpcCode === -32000 && error.code === 'unavailable');
    } finally { await rm(dir, {recursive: true, force: true}); await h.close(); }
});
