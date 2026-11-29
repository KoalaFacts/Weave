import assert from 'node:assert/strict';
import { test } from 'node:test';
import { idempotencyKey, mailAddress, maxReplyText, parseReply, sendReply, verifyInbox, type Reply } from '../src/resend-provider.ts';

const inboxId = '11111111-1111-4111-8111-111111111111', threadId = '22222222-2222-4222-8222-222222222222';
const emailId = '33333333-3333-4333-8333-333333333333', actionId = '44444444-4444-4444-8444-444444444444';
const apiKey = 're_' + 'k'.repeat(30);
const reply: Reply = {text: 'Thanks, see you Monday.', email: {threadId, emailId, to: 'ana@example.com'}};
const emailPath = `/inboxes/${inboxId}/threads/${threadId}/emails/${emailId}`;

type Call = {method: string; path: string; headers: Headers; body: any};
/** A Resend fake: `original` answers the GET of the email, `answer` the reply POST. */
async function withResend(fake: {original?: () => Response; answer?: () => Response; inbox?: () => Response}, run: (calls: Call[]) => Promise<void>) {
    const calls: Call[] = [], original = globalThis.fetch;
    globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
        assert.equal(init?.redirect, 'manual');
        const url = new URL(String(input));
        assert.equal(url.origin, 'https://api.resend.com');
        calls.push({method: init?.method ?? 'GET', path: url.pathname, headers: new Headers(init?.headers), body: init?.body ? JSON.parse(String(init.body)) : null});
        if (url.pathname === '/inboxes/' + inboxId) return (fake.inbox ?? (() => Response.json({object: 'inbox', id: inboxId, email_address: 'Desk <desk@example.org>', name: 'Desk'})))();
        if (url.pathname === emailPath && init?.method === 'GET') return (fake.original ?? (() => Response.json(inbound())))();
        if (url.pathname === emailPath + '/reply' && init?.method === 'POST') return (fake.answer ?? (() => Response.json({id: 'resend-email-1'})))();
        return Response.json({message: 'not found'}, {status: 404});
    };
    try { await run(calls); } finally { globalThis.fetch = original; }
}
const inbound = (overrides: Record<string, unknown> = {}) => ({object: 'email', id: emailId, direction: 'inbound', from: 'Ana <ana@example.com>', reply_to: ['Ana <ANA@example.com>'], ...overrides});
const send = () => sendReply({apiKey, inboxId, actionId, reply});

test('parseReply_ValidReply_ReturnsNormalizedRecipient', () => {
    assert.deepEqual(parseReply(JSON.stringify({text: 'Hi', email: {threadId, emailId, to: 'Ana <Ana@Example.com>'}})), {text: 'Hi', email: {threadId, emailId, to: 'ana@example.com'}});
});

test('parseReply_InvalidFields_NamesTheField', () => {
    const at = (value: unknown) => parseReply(JSON.stringify(value));
    assert.equal(parseReply('nope'), 'must be JSON {text, email: {threadId, emailId, to}}');
    assert.match(at({text: 'Hi', email: {threadId, emailId, to: 'a@b.co'}, cc: []}) as string, /no other keys/);
    assert.equal(at({text: '   ', email: {threadId, emailId, to: 'a@b.co'}}), 'text is required');
    assert.equal(at({text: 'a\0b', email: {threadId, emailId, to: 'a@b.co'}}), 'text must not contain NUL');
    assert.equal(at({text: 'x'.repeat(maxReplyText + 1), email: {threadId, emailId, to: 'a@b.co'}}), `text must be at most ${maxReplyText} characters`);
    assert.equal(typeof at({text: 'x'.repeat(maxReplyText), email: {threadId, emailId, to: 'a@b.co'}}), 'object');
    assert.equal(at({text: 'Hi', email: {threadId: 'x', emailId, to: 'a@b.co'}}), 'email.threadId must be the Resend thread ID');
    assert.equal(at({text: 'Hi', email: {threadId, emailId: 'x', to: 'a@b.co'}}), 'email.emailId must be the Resend email ID');
    assert.equal(at({text: 'Hi', email: {threadId, emailId, to: 'a@b.co, c@d.co'}}), 'email.to must be exactly one email address');
    assert.equal(at({text: 'Hi', email: {threadId, emailId, to: ['a@b.co']}}), 'email.to must be exactly one email address');
    assert.match(at({text: 'Hi', email: {threadId, emailId, to: 'a@b.co', bcc: 'x@y.co'}}) as string, /no other keys/);
});

test('mailAddress_HeaderInjectionOrList_ReturnsNull', () => {
    assert.equal(mailAddress('a@b.co\r\nBcc: x@y.co'), null);
    assert.equal(mailAddress('A <a@b.co>, C <c@d.co>'), null);
    assert.equal(mailAddress('no-at-sign'), null);
});

test('idempotencyKey_ActionId_FitsResendPattern', () => {
    assert.equal(idempotencyKey(actionId), actionId);
    assert.match(idempotencyKey('a:b/c'), /^[A-Za-z0-9_-]{1,256}$/);
    assert.notEqual(idempotencyKey('a:b'), idempotencyKey('a/b'));
});

test('verifyInbox_KnownInbox_ReturnsItsAddress', async () => {
    await withResend({}, async calls => {
        assert.deepEqual(await verifyInbox(apiKey, ' ' + inboxId + ' '), [{ref: inboxId, targetAccount: inboxId, targetDisplay: 'desk@example.org'}]);
        assert.equal(calls[0].headers.get('authorization'), 'Bearer ' + apiKey);
    });
    await withResend({inbox: () => Response.json({message: 'unauthorized'}, {status: 401})}, async () => assert.equal(await verifyInbox(apiKey, inboxId), null));
    await withResend({inbox: () => Response.json({object: 'inbox', id: threadId, email_address: 'desk@example.org'})}, async () => assert.equal(await verifyInbox(apiKey, inboxId), null));
    await withResend({}, async calls => { assert.equal(await verifyInbox('bad key', inboxId), null); assert.equal(calls.length, 0); });
});

test('sendReply_MatchingInbound_PostsOnceWithKeyAndNoCopies', async () => {
    await withResend({}, async calls => {
        assert.deepEqual(await send(), {status: 'completed', receipt: 'resend-email-1'});
        assert.deepEqual(calls.map(call => call.method + ' ' + call.path), ['GET ' + emailPath, 'POST ' + emailPath + '/reply']);
        assert.deepEqual(calls[1].body, {text: reply.text, cc: [], bcc: []});
        assert.equal(calls[1].headers.get('idempotency-key'), actionId);
    });
});

test('sendReply_NoReplyToField_UsesSender', async () => {
    await withResend({original: () => Response.json(inbound({reply_to: []}))}, async () => assert.equal((await send()).status, 'completed'));
});

test('mailAddress_QuotedDisplayName_ReturnsAddress', () => {
    assert.equal(mailAddress('"Doe, John" <John@Example.com>'), 'john@example.com');
    assert.equal(mailAddress('"Ops; \\"Desk\\": <x@y>" <ops@example.com>'), 'ops@example.com');
    assert.equal(mailAddress('Doe, John <john@example.com>'), null);
    assert.equal(mailAddress('Desk: <john@example.com>'), null);
    assert.equal(mailAddress('a@b.co <john@example.com>'), null);
    assert.equal(mailAddress('"Doe <john@example.com>'), null);
    assert.equal(mailAddress('"A, B" <a@b.co>, C <c@d.co>'), null);
});

test('sendReply_QuotedSenderWithComma_RepliesOnce', async () => {
    await withResend({original: () => Response.json(inbound({from: '"Doe, John" <Ana@Example.com>', reply_to: []}))}, async calls => {
        assert.equal((await send()).status, 'completed');
        assert.equal(calls.filter(call => call.method === 'POST').length, 1);
    });
});

test('sendReply_OriginalNotRepliable_RejectsWithNothingSent', async () => {
    const cases: [() => Response, string][] = [
        [() => Response.json(inbound({direction: 'outbound'})), 'resend-reply-not-supported'],
        [() => Response.json(inbound({reply_to: ['a@b.co', 'ana@example.com']})), 'resend-reply-not-supported'],
        [() => Response.json(inbound({reply_to: ['someone@else.com']})), 'resend-recipient-mismatch'],
        [() => Response.json(inbound({id: threadId})), 'resend-email-unreadable'],
        [() => Response.json({message: 'gone'}, {status: 404}), 'resend-email-not-found'],
        [() => Response.json({message: 'down'}, {status: 503}), 'resend-refused-503']
    ];
    for (const [original, reason] of cases) await withResend({original}, async calls => {
        assert.deepEqual(await send(), {status: 'rejected', reason});
        assert.equal(calls.filter(call => call.method === 'POST').length, 0, reason);
    });
});

test('sendReply_DefiniteRefusal_Rejects', async () => {
    for (const status of [400, 401, 403, 422, 429]) await withResend({answer: () => Response.json({message: 'no'}, {status})}, async () =>
        assert.deepEqual(await send(), {status: 'rejected', reason: 'resend-refused-' + status}));
});

test('sendReply_UncertainAnswer_ThrowsForUnknown', async () => {
    const answers = [408, 409, 500, 502].map(status => () => Response.json({message: 'x'}, {status}))
        .concat([() => new Response('not json', {status: 200}), () => Response.json({id: ''}), () => Response.json({id: 'a b'})]);
    for (const answer of answers) await withResend({answer}, async () => await assert.rejects(send(), /Unconfirmed Resend response/));
    await withResend({answer: () => { throw new TypeError('network'); }}, async () => await assert.rejects(send()));
});
