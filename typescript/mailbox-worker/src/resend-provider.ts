/**
 * Resend inbox replies (roadmap #586 R2, shape agreed with Envoylet on #365, `email-reply-shape`): an owner connects a
 * Resend API key and the one inbox it may reply from; an agent proposes `reply_email` with the reply text, the email it
 * answers and its one recipient; after the owner approves that exact plan, execute re-reads the original and sends the
 * reply once. Weave never sends a new email, a CC or a BCC here. The endpoint is fixed, never configuration, and the key
 * stays in these functions and the vault.
 *
 */
import type { ExternalProvider, ProviderResult } from './external-providers.ts';
import type { Connector } from './publishing.ts';

const api = 'https://api.resend.com';
const timeoutMs = 10_000, maxJsonBytes = 256 * 1024;
/** A reply's text limit, room for a reply and the quoted original. */
export const maxReplyText = 16_000;
/** The plan's content: the reply as JSON, room for every character of the text written as a six-character `\\uXXXX` escape plus the email it answers. */
export const maxReplyContent = 6 * maxReplyText + 2000;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const apiKeyPattern = /^[A-Za-z0-9_-]{8,256}$/;
const idempotencyPattern = /^[A-Za-z0-9_-]{1,256}$/;
const mailbox = /^[^\s@<>"(),:;[\]\\]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;

/** One approved reply: its text, the inbound email it answers and the one address it goes to. */
export type Reply = {text: string; email: {threadId: string; emailId: string; to: string}};

const replyShape = 'must be JSON {text, email: {threadId, emailId, to}}';

/** The bare address of `value` (a bare address, `Name <address>` with no `,;@:"` in the name, or `"quoted name" <address>`), lower-cased; null when it is not exactly one address. */
export function mailAddress(value: unknown): string | null {
    if (typeof value !== 'string' || value.length > 512 || /[\r\n]/.test(value)) return null;
    const raw = value.trim(), display = /^(?:"(?:[^"\\]|\\.)*"\s*|[^<>,;@:"]*)<([^<>]+)>$/.exec(raw);
    const bare = (display ? display[1] : raw).trim();
    return mailbox.test(bare) ? bare.toLowerCase() : null;
}

/** The reply a plan's content describes, or why it is not exactly `{text, email: {threadId, emailId, to}}`, naming the field. */
export function parseReply(content: string): Reply | string {
    let value: unknown;
    try { value = JSON.parse(content); } catch { return replyShape; }
    const reply = value as Record<string, unknown>;
    if (!reply || typeof reply !== 'object' || Array.isArray(reply)) return replyShape;
    if (Object.keys(reply).some(key => !['text', 'email'].includes(key))) return `${replyShape}; no other keys are taken`;
    const {text, email} = reply;
    if (typeof text !== 'string') return 'text must be a string';
    if (!text.trim()) return 'text is required';
    if (text.includes('\0')) return 'text must not contain NUL';
    if (text.length > maxReplyText) return `text must be at most ${maxReplyText} characters`;
    if (!email || typeof email !== 'object' || Array.isArray(email)) return 'email must be {threadId, emailId, to}';
    const target = email as Record<string, unknown>;
    if (Object.keys(target).some(key => !['threadId', 'emailId', 'to'].includes(key))) return 'email must be {threadId, emailId, to}; no other keys are taken';
    if (typeof target.threadId !== 'string' || !uuid.test(target.threadId)) return 'email.threadId must be the Resend thread ID';
    if (typeof target.emailId !== 'string' || !uuid.test(target.emailId)) return 'email.emailId must be the Resend email ID';
    const to = mailAddress(target.to);
    if (to === null) return 'email.to must be exactly one email address';
    return {text, email: {threadId: target.threadId, emailId: target.emailId, to}};
}

/** The description agents read for a connected inbox. */
export const describeReply = () =>
    `JSON {"text": the reply, at most ${maxReplyText} characters, not blank, "email": {"threadId", "emailId": the inbound Resend email it answers, `
    + '"to": exactly one address, which must be that email\'s only reply-to address}}. Sent as plain text with no CC, BCC or attachments.';

/** The Resend idempotency key for one action: its ID when it fits Resend's pattern, otherwise the hex of its UTF-8 bytes. */
export function idempotencyKey(actionId: string): string {
    if (idempotencyPattern.test(actionId)) return actionId;
    return [...new TextEncoder().encode(actionId)].map(byte => byte.toString(16).padStart(2, '0')).join('').slice(0, 256);
}

async function boundedJson(response: Response): Promise<Record<string, unknown> | null> {
    const reader = response.body?.getReader();
    if (!reader) return null;
    const chunks: Uint8Array[] = []; let bytes = 0;
    try {
        while (true) {
            const chunk = await reader.read();
            if (chunk.done) break;
            bytes += chunk.value.byteLength;
            if (bytes > maxJsonBytes) return null;
            chunks.push(chunk.value);
        }
        const all = new Uint8Array(bytes); let offset = 0;
        for (const chunk of chunks) { all.set(chunk, offset); offset += chunk.byteLength; }
        const value = JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(all)) as unknown;
        return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
    } catch { return null; }
    finally { void reader.cancel().catch(() => {}); }
}

type Answer = {status: number; body: Record<string, unknown> | null};
/** One Resend call. Network failures and timeouts throw; any HTTP answer is returned with its status and bounded JSON. */
async function call(apiKey: string, method: 'GET' | 'POST', path: string, body?: Record<string, unknown>, key?: string): Promise<Answer> {
    const response = await fetch(api + path, {method, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs),
        headers: {Authorization: 'Bearer ' + apiKey, Accept: 'application/json',
            ...(body ? {'Content-Type': 'application/json'} : {}), ...(key ? {'Idempotency-Key': key} : {})},
        ...(body ? {body: JSON.stringify(body)} : {})});
    return {status: response.status, body: await boundedJson(response)};
}

/** The inbox an API key may reply from; null when Resend refuses or the inputs are not a key and an inbox ID. */
export async function verifyInbox(apiKey: string, inboxId: string) {
    const id = inboxId.trim();
    if (!apiKeyPattern.test(apiKey) || !uuid.test(id)) return null;
    try {
        const {status, body} = await call(apiKey, 'GET', '/inboxes/' + id);
        if (status !== 200 || body?.object !== 'inbox' || body.id !== id) return null;
        const address = mailAddress(body.email_address);
        if (address === null) return null;
        return [{ref: id, targetAccount: id, targetDisplay: address}];
    } catch { return null; }
}

/**
 * Sends one approved reply from `inboxId`. Before anything is sent it re-reads the original: it must be inbound with
 * exactly one reply-to address, equal to the approved recipient; otherwise nothing is sent. After the POST only a
 * definite refusal is a rejection: a network error, a timeout, a 5xx, a 408, a 409 (the same key still executing at
 * Resend) or an unreadable success throws, so the action becomes `unknown` and is never sent again.
 */
export async function sendReply({apiKey, inboxId, actionId, reply}: {apiKey: string; inboxId: string; actionId: string; reply: Reply}): Promise<ProviderResult> {
    if (!apiKeyPattern.test(apiKey) || !uuid.test(inboxId)) return {status: 'rejected', reason: 'plan-unreadable'};
    const path = `/inboxes/${inboxId}/threads/${reply.email.threadId}/emails/${reply.email.emailId}`;
    let original: Answer;
    try { original = await call(apiKey, 'GET', path); }
    catch { return {status: 'rejected', reason: 'resend-unavailable'}; }
    // Nothing has been sent yet, so any failure to read the original is a rejection.
    if (original.status !== 200 || !original.body || original.body.id !== reply.email.emailId)
        return {status: 'rejected', reason: original.status === 404 ? 'resend-email-not-found' : original.status === 200 ? 'resend-email-unreadable' : 'resend-refused-' + original.status};
    const replyTo = original.body.reply_to === undefined || original.body.reply_to === null || (Array.isArray(original.body.reply_to) && original.body.reply_to.length === 0)
        ? [original.body.from] : original.body.reply_to;
    if (original.body.direction !== 'inbound' || !Array.isArray(replyTo) || replyTo.length !== 1) return {status: 'rejected', reason: 'resend-reply-not-supported'};
    if (mailAddress(replyTo[0]) !== reply.email.to) return {status: 'rejected', reason: 'resend-recipient-mismatch'};
    // From here the reply may be sent. Resend picks the recipient from the original; CC and BCC stay empty.
    const sent = await call(apiKey, 'POST', path + '/reply', {text: reply.text, cc: [], bcc: []}, idempotencyKey(actionId));
    if (sent.status === 200 || sent.status === 201) {
        const id = sent.body?.id;
        if (typeof id === 'string' && id.length > 0 && id.length <= 256 && /^[A-Za-z0-9_-]+$/.test(id)) return {status: 'completed', receipt: id};
        throw Error('Unconfirmed Resend response.');
    }
    if (sent.status >= 400 && sent.status < 500 && sent.status !== 408 && sent.status !== 409) return {status: 'rejected', reason: 'resend-refused-' + sent.status};
    throw Error('Unconfirmed Resend response.');
}

const connector: Connector = {
    label: 'Resend inbox', replaces: false,
    fields: [{name: 'apiKey', label: 'API key', secret: true, pattern: '[A-Za-z0-9_\\-]{8,256}'},
        {name: 'inboxId', label: 'Inbox ID', secret: false, placeholder: '00000000-0000-0000-0000-000000000000'}],
    help: 'Create a Resend API key that can read and reply in your inbox, then enter it and the inbox ID. Your agent can then propose replies to emails that inbox received; you approve each one here.',
    verify: async ({apiKey, inboxId}) => typeof apiKey === 'string' && typeof inboxId === 'string' ? verifyInbox(apiKey, inboxId) : null
};

/** Resend as a governed provider: the operation reply_email, from the one inbox the credential names. */
export const resend: ExternalProvider & {connector: Connector} = {
    name: 'resend',
    contractRevision: 'resend-reply-v1',
    operations: ['reply_email'],
    maxContent: maxReplyContent,
    describeContent: describeReply,
    async checkContent(_tx, {content}) {
        const reply = parseReply(content);
        return typeof reply === 'string' ? reply : null;
    },
    async execute(_env, call) {
        const reply = parseReply(call.content);
        if (typeof reply === 'string' || call.secret === null) return {status: 'rejected', reason: 'plan-unreadable'};
        return sendReply({apiKey: call.secret, inboxId: call.targetAccount, actionId: call.actionId, reply});
    },
    connector
};
