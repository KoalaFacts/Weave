import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { start } from './harness.ts';
import { connectAccount } from '../src/external-credentials.ts';
import { openSecret } from '../src/credential-vault.ts';
import { ownerAction, ownerOverview, type OwnerAction } from '../src/owner-actions.ts';
import type { Env } from '../src/database.ts';

type Harness = Awaited<ReturnType<typeof start>>;
const key = randomBytes(32).toString('base64url');
const inboxId = '11111111-1111-4111-8111-111111111111', threadId = '22222222-2222-4222-8222-222222222222';
const emailId = '33333333-3333-4333-8333-333333333333', apiKey = 're_' + 'k'.repeat(30);
const emailPath = `/inboxes/${inboxId}/threads/${threadId}/emails/${emailId}`;
const ref = 'resend:' + inboxId;
const environment = (h: Harness) => ({db: h.db, EXTERNAL_CREDENTIAL_KEY: key}) as unknown as Env;

type Call = {method: string; path: string; body: any; idempotencyKey: string | null};
/** A Resend fake: one inbox, one inbound email; `original` and `answer` override the email read and the reply. */
type Fake = {calls: Call[]; original?: () => Response; answer?: () => Response};
const inbound = (overrides: Record<string, unknown> = {}) => ({object: 'email', id: emailId, direction: 'inbound', from: 'Ana <ana@example.com>', reply_to: ['ana@example.com'], ...overrides});
function resendApi(fake: Fake) {
    return async (request: Request): Promise<Response> => {
        const url = new URL(request.url), text = request.method === 'POST' ? await request.text() : '';
        fake.calls.push({method: request.method, path: url.pathname, body: text ? JSON.parse(text) : null, idempotencyKey: request.headers.get('idempotency-key')});
        if (url.origin !== 'https://api.resend.com' || request.headers.get('authorization') !== 'Bearer ' + apiKey) return Response.json({message: 'unauthorized'}, {status: 401});
        if (url.pathname === '/inboxes/' + inboxId) return Response.json({object: 'inbox', id: inboxId, email_address: 'desk@example.org', name: 'Desk'});
        if (url.pathname === emailPath && request.method === 'GET') return fake.original?.() ?? Response.json(inbound());
        if (url.pathname === emailPath + '/reply' && request.method === 'POST') return fake.answer?.() ?? Response.json({id: 'reply-email-1'});
        return Response.json({message: 'not found'}, {status: 404});
    };
}
async function scenario(run: (s: {h: Harness; fake: Fake; env: Env}) => Promise<void>) {
    const fake: Fake = {calls: []};
    const h = await start({bindings: {EXTERNAL_CREDENTIAL_KEY: key}, outboundService: resendApi(fake)});
    try { await run({h, fake, env: environment(h)}); } finally { await h.close(); }
}
/** Connects in this process against the same fake. */
async function connected(h: Harness, env: Env, fake: Fake) {
    const agent = await h.register(), humanId = await h.claim(agent);
    const original = globalThis.fetch, handler = resendApi(fake);
    globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => handler(new Request(String(input), init));
    try {
        assert.deepEqual(await connectAccount(env, {humanId, authAt: Date.now(), agentId: agent.accountId, provider: 'resend', fields: {apiKey, inboxId}}),
            {ok: true, accounts: ['desk@example.org']});
    } finally { globalThis.fetch = original; }
    fake.calls.length = 0;
    return {agent, humanId};
}
const content = (overrides: Record<string, unknown> = {}) => JSON.stringify({text: 'Thanks, see you Monday.', email: {threadId, emailId, to: 'ana@example.com'}, ...overrides});
const propose = (h: Harness, agent: any, body: string) => h.request('/v1/external-actions', agent, 'POST', {credentialRef: ref, operation: 'reply_email', content: body});
async function approved(h: Harness, env: Env, fake: Fake, body = content()) {
    const {agent, humanId} = await connected(h, env, fake);
    const response = await propose(h, agent, body);
    assert.equal(response.status, 200, await response.clone().text());
    const {actionId} = await response.json() as {actionId: string};
    const overview = await ownerOverview(env, humanId) as Extract<Awaited<ReturnType<typeof ownerOverview>>, {frozen: false}>;
    assert.deepEqual(await ownerAction(env, {humanId, authAt: Date.now(), kind: 'confirm-action', requestId: actionId,
        planDigest: overview.externalActions.find(a => a.actionId === actionId)!.planDigest} as OwnerAction), {ok: true});
    return {agent, actionId};
}
const execute = (h: Harness, agent: any, actionId: string) => h.ok(`/v1/external-actions/${actionId}/execute`, agent, 'POST');
const replies = (fake: Fake) => fake.calls.filter(call => call.method === 'POST');

test('connectResend_InboxAndKey_SealsKeyAndOffersReplyEmail', () => scenario(async ({h, fake, env}) => {
    const {agent, humanId} = await connected(h, env, fake);
    const row = (await h.db.prepare('SELECT provider,revision,target_account,target_display,secret FROM external_credentials WHERE account_id=? AND credential_ref=?').bind(agent.accountId, ref).first<any>())!;
    assert.deepEqual([row.provider, row.target_account, row.target_display], ['resend', inboxId, 'desk@example.org']);
    const sealed = row.secret instanceof ArrayBuffer ? new Uint8Array(row.secret) : Uint8Array.from(row.secret);
    assert.ok(!Buffer.from(sealed).toString('latin1').includes(apiKey), 'the API key is never stored in clear');
    assert.equal(await openSecret(key, {accountId: agent.accountId, credentialRef: ref, provider: 'resend', revision: row.revision}, sealed), apiKey);
    const [credential] = (await h.ok('/v1/external-credentials', agent)).items;
    assert.deepEqual([credential.credentialRef, credential.operations, credential.textRules], [ref, ['reply_email'], null]);
    assert.match(credential.content, /exactly one address/);
    const overview = await ownerOverview(env, humanId) as Extract<Awaited<ReturnType<typeof ownerOverview>>, {frozen: false}>;
    assert.ok(overview.connectors.some(connector => connector.provider === 'resend' && connector.fields.map(field => field.name).join() === 'apiKey,inboxId'));
}));

test('proposeReplyEmail_Limits_LongOrEscapedReplyAdmittedOverLimitsRefused', () => scenario(async ({h, fake, env}) => {
    const {agent} = await connected(h, env, fake);
    // A 16000-character reply is longer than the 8000 other operations take.
    assert.equal((await propose(h, agent, content({text: 'x'.repeat(16000)}))).status, 200);
    // Every character written as a \\uXXXX escape, as some JSON encoders do for non-ASCII text, still fits.
    const escaped = content({text: '\u4f60'.repeat(16000)}).replace(/\u4f60/g, '\\u4f60');
    assert.ok(escaped.length > 96000);
    assert.equal((await propose(h, agent, escaped)).status, 200);
    for (const [body, reason] of [[content({text: 'x'.repeat(16001)}), 'text must be at most 16000 characters'],
        [content({text: '  '}), 'text is required'], [content({email: {threadId, emailId, to: 'a@b.co, c@d.co'}}), 'email.to must be exactly one email address'],
        [content({cc: ['x@y.co']}), 'must be JSON {text, email: {threadId, emailId, to}}; no other keys are taken'],
        ['x'.repeat(98001), 'must be at most 8000 characters (98000 for reply_email)']] as const) {
        const response = await propose(h, agent, body);
        assert.equal(response.status, 400, reason);
        assert.equal((await response.json() as {reason: string}).reason, reason);
    }
    assert.equal(fake.calls.length, 0, 'proposing never calls Resend');
}));

test('executeReplyEmail_Approved_RereadsThenRepliesOnceWithActionKey', () => scenario(async ({h, fake, env}) => {
    const {agent, actionId} = await approved(h, env, fake);
    assert.equal(fake.calls.length, 0, 'approval alone sends nothing');
    const first = await execute(h, agent, actionId), again = await execute(h, agent, actionId);
    assert.deepEqual([first.status, first.receipt, again.receipt], ['completed', 'reply-email-1', 'reply-email-1']);
    assert.deepEqual(fake.calls.map(call => call.method + ' ' + call.path), ['GET ' + emailPath, 'POST ' + emailPath + '/reply']);
    assert.deepEqual(replies(fake)[0].body, {text: 'Thanks, see you Monday.', cc: [], bcc: []});
    assert.equal(replies(fake)[0].idempotencyKey, actionId);
}));

test('executeReplyEmail_OriginalChanged_FailedWithNothingSent', () => scenario(async ({h, fake, env}) => {
    for (const [original, reason] of [[() => Response.json(inbound({reply_to: ['someone@else.com']})), 'resend-recipient-mismatch'],
        [() => Response.json(inbound({direction: 'outbound'})), 'resend-reply-not-supported'],
        [() => Response.json({message: 'gone'}, {status: 404}), 'resend-email-not-found']] as const) {
        fake.original = original;
        const {agent, actionId} = await approved(h, env, fake);
        const result = await execute(h, agent, actionId);
        assert.deepEqual([result.status, result.failure], ['failed', 'provider-rejected: ' + reason]);
        assert.equal(replies(fake).length, 0, reason);
        fake.calls.length = 0;
    }
}));

test('executeReplyEmail_RefusedOrUncertain_FailedOrUnknownAndNeverResent', () => scenario(async ({h, fake, env}) => {
    for (const [status, expected] of [[400, 'failed'], [422, 'failed'], [429, 'failed'], [408, 'unknown'], [409, 'unknown'], [500, 'unknown']] as const) {
        fake.answer = () => Response.json({message: 'x'}, {status});
        const {agent, actionId} = await approved(h, env, fake);
        assert.equal((await execute(h, agent, actionId)).status, expected, String(status));
        fake.answer = undefined;
        await execute(h, agent, actionId);
        assert.equal(replies(fake).length, 1, 'never sent again: ' + status);
        fake.calls.length = 0;
    }
}));
