// Drives the TypeScript agent key helper's A2A client (typescript/agent-key, roadmap #586 R7-1 and R7-2) against the real Worker in Miniflare.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { start } from './harness.ts';
import { A2aRpcError, accessToken, createKey, executeA2aAction, fetchWithKey, getA2aAction, loadKey, proposeA2aAction, register, sendA2aMessage,
    type HelperOptions } from '../../agent-key/src/index.ts';
import { ownerAction, ownerOverview, type OwnerAction } from '../src/owner-actions.ts';
import type { Env } from '../src/database.ts';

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

const endpoint = 'https://provider.test/post';

test('helperA2aActions_ProposeExecuteBeforeAndAfterOwnerApproval_SentExactlyOnceSameViewAsHttp', async () => {
    const calls: string[] = [];
    const h = await start({bindings: {EXTERNAL_ACTION_TEST_ENDPOINT: endpoint}, outboundService: async (request: Request) => {
        calls.push(await request.text());
        return Response.json({externalId: 'post-1'});
    }});
    const dir = await mkdtemp(join(tmpdir(), 'weave-agent-key-actions-'));
    try {
        await createKey(join(dir, 'agent.jwk'));
        const key = await loadKey(join(dir, 'agent.jwk'));
        const options: HelperOptions = {fetch: (async (input: string | URL | Request, init: RequestInit = {}) =>
            await h.mf.dispatchFetch(String(input), init as never) as unknown as Response) as typeof fetch};
        const {accountId} = await register(origin, key, {displayName: 'Governed helper agent'}, options);
        const token = await accessToken(origin, key, accountId, options);
        const proposal = {credentialRef: 'linkedin-main', operation: 'publish_text', content: 'Episode 12 is live.'};

        // Not owned yet: Weave refuses with its problem code and nothing is proposed.
        await assert.rejects(proposeA2aAction(origin, key, token, proposal, options),
            (error: unknown) => error instanceof A2aRpcError && error.code === 'conflict' && error.reason === 'unowned-agent');

        const humanId = await h.claim({accountId} as never);
        const ticks = (BigInt(Date.now()) * 10000n).toString();
        await h.db.prepare(`INSERT INTO external_credentials(account_id,credential_ref,provider,revision,target_account,target_display,created_at,updated_at)
            VALUES(?,'linkedin-main','test-http','rev-1','urn:li:person:alpha','Desk Alpha',CAST(? AS INTEGER),CAST(? AS INTEGER))`).bind(accountId, ticks, ticks).run();

        const proposed = await proposeA2aAction(origin, key, token, {...proposal, contextId: 'ctx-9'}, options);
        assert.equal(proposed.action.status, 'pending');
        assert.equal(calls.length, 0, 'proposing sends nothing');
        const retried = await proposeA2aAction(origin, key, token, {...proposal, messageId: proposed.messageId}, options);
        assert.equal(retried.action.actionId, proposed.action.actionId, 'the same retry key returns the same plan');
        await assert.rejects(proposeA2aAction(origin, key, token, {...proposal, content: 'Another post.', messageId: proposed.messageId}, options),
            (error: unknown) => error instanceof A2aRpcError && error.code === 'conflict' && error.reason === 'idempotency-conflict');

        // Executing before the owner approves sends nothing.
        const early = await executeA2aAction(origin, key, token, proposed.action.actionId, options);
        assert.equal(early.action.status, 'pending');
        assert.equal(calls.length, 0);

        // The owner approves only on Weave's own page, over the exact plan digest.
        const environment = {db: h.db, EXTERNAL_ACTION_TEST_ENDPOINT: endpoint} as unknown as Env;
        const overview = await ownerOverview(environment, humanId);
        const shown = (overview as Extract<typeof overview, {frozen: false}>).externalActions.find(item => item.actionId === proposed.action.actionId)!;
        assert.deepEqual(await ownerAction(environment, {humanId, authAt: Date.now(), kind: 'confirm-action', requestId: proposed.action.actionId,
            planDigest: shown.planDigest} as OwnerAction), {ok: true});

        const done = await executeA2aAction(origin, key, token, proposed.action.actionId, options);
        assert.equal(done.action.status, 'completed');
        assert.equal(calls.length, 1, 'an approved plan is sent exactly once');
        assert.equal((await executeA2aAction(origin, key, token, proposed.action.actionId, options)).action.status, 'completed');
        assert.equal(calls.length, 1, 'a repeat returns the recorded outcome and sends nothing');

        const read = await getA2aAction(origin, key, token, proposed.action.actionId, options);
        const {response} = await fetchWithKey(origin, key, token, 'GET', '/v1/external-actions/' + proposed.action.actionId, undefined, options);
        assert.deepEqual(read.action, await response.json(), 'the helper returns the same action view as HTTP');

        // Another agent's action is unavailable, like HTTP's 404.
        await assert.rejects(getA2aAction(origin, key, token, randomUUID(), options),
            (error: unknown) => error instanceof A2aRpcError && error.rpcCode === -32000 && error.code !== null);
    } finally { await rm(dir, {recursive: true, force: true}); await h.close(); }
});
