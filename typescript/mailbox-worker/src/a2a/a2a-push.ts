/**
 * Roadmap #586 R3-1 & R3-2: a wake push to a recipient's declared A2A endpoint. When a new message is committed to an inbox
 * whose owner has published an Agent Card that lists the `inboxWakeExtension` and a JSON-RPC interface outside this
 * Worker, Weave sends that endpoint one A2A `SendMessage` saying a message is waiting, after the response has been
 * answered. Without a configured push secret (R3-1), the push carries the inbox item's message ID only, never the
 * message's content, sender, tokens or credentials. With a configured push secret (R3-2, #607), the push carries
 * `X-Weave-Event-Id`, `X-Weave-Timestamp`, and `X-Weave-Signature-256` (`sha256=<hmac-sha256(secret, "${timestamp}.${body}")>`),
 * and when `includePayload` is enabled it also includes `senderAccountId` and the message `payload` (never `connectionToken`).
 * It is a hint: it is sent once, never retried, its answer is ignored and it never counts as the recipient's ACK.
 * The message stays pending in the inbox until the recipient acknowledges it there.
 */
import type { Env, Wake, WakePayload } from '../storage/database.ts';
import { publicFilter } from '../contacts/addresses.ts';

const encoder = new TextEncoder();
const hexSecret = /^[0-9a-f]{64}$/;

/** The normalized callback, or null: absolute https to a DNS name, no user info, no fragment, at most 2048 characters.
 * IP literals and localhost are refused at registration; the sender still has to check where a name resolves. */
function webhookUrl(value: unknown): string | null {
    if (typeof value !== 'string' || value.length > 2048 || /[\x00-\x20\\]/u.test(value) || !value.startsWith('https://')) return null;
    let url: URL;
    try { url = new URL(value); } catch { return null; }
    if (url.protocol !== 'https:' || url.username !== '' || url.password !== '' || url.hash !== '' || value.includes('#')) return null;
    if (url.hostname.endsWith('.')) return null;
    const host = url.hostname;
    if (host.startsWith('[') || /^[0-9.]+$/.test(host) || host === 'localhost' || host.endsWith('.localhost')) return null;
    return url.href.length <= 2048 ? url.href : null;
}

/** The A2A extension a card lists in `capabilities.extensions` to opt in; a card without it is never contacted. */
export const inboxWakeExtension = 'https://github.com/KoalaFacts/Weave/blob/main/protocol/weave-mailbox/v1/README.md#inbox-wake-push';
/** At most this many pushes per request, each with this timeout. */
export const maxWakesPerRequest = 4, wakeTimeoutMs = 5_000;

export type WakeTargetDetail = {url: string; addressId: string; secretHex: string | null; includePayload: boolean};
type WakeCardRow = {address_id?: string; card_json: string; secret_hex?: string | null; include_payload?: number | null};

/** Computes `sha256=<hex>` HMAC-SHA256 using UTF-8 bytes of `secret` over `${timestamp}.${body}`. */
export async function signPushPayload(secret: string, timestamp: string, body: string): Promise<string> {
    const key = await crypto.subtle.importKey('raw', encoder.encode(secret), {name: 'HMAC', hash: 'SHA-256'}, false, ['sign']);
    const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(`${timestamp}.${body}`)));
    return 'sha256=' + Array.from(mac, byte => byte.toString(16).padStart(2, '0')).join('');
}

/** The first JSON-RPC interface, not on this Worker's origin, of the recipient's cards (by address ID) that opt in with
 * `inboxWakeExtension`, together with any active push secret configured for that address. */
export async function wakeTargetDetail(env: Env, recipientAccountId: string, origin: string,
    now: bigint = BigInt(Date.now()) * 10000n): Promise<WakeTargetDetail | null> {
    const ts = now.toString();
    let rows: WakeCardRow[];
    try {
        rows = (await env.db.prepare(`SELECT c.address_id,c.card_json,s.secret_hex,s.include_payload
            FROM address_agent_cards c
            JOIN account_addresses a ON a.address_id=c.address_id
            LEFT JOIN a2a_push_secrets s ON s.address_id=c.address_id
            WHERE c.account_id=? AND ${publicFilter} ORDER BY c.address_id LIMIT 16`)
            .bind(recipientAccountId, ts, ts, ts).all<WakeCardRow>()).results;
    } catch (error) {
        if (!(error instanceof Error) || !/no such table.*a2a_push_secrets/i.test(error.message)) throw error;
        // Older live D1 without the optional R3-2 table keeps delivering unsigned R3-1 wake hints.
        rows = (await env.db.prepare(`SELECT c.card_json FROM address_agent_cards c
            JOIN account_addresses a ON a.address_id=c.address_id
            WHERE c.account_id=? AND ${publicFilter} ORDER BY c.address_id LIMIT 16`)
            .bind(recipientAccountId, ts, ts, ts).all<WakeCardRow>()).results;
    }
    for (const row of rows) {
        try {
            const card = JSON.parse(row.card_json) as {supportedInterfaces?: {url: string; protocolBinding: string}[];
                capabilities?: {extensions?: {uri: string}[]}};
            if (!card.capabilities?.extensions?.some(extension => extension.uri === inboxWakeExtension)) continue;
            for (const entry of card.supportedInterfaces ?? []) {
                // The webhook rule: https to a DNS name, never an IP literal or localhost, and never this Worker itself.
                const url = entry.protocolBinding === 'JSONRPC' ? webhookUrl(entry.url) : null;
                if (url && new URL(url).origin !== origin) {
                    const secretHex = typeof row.secret_hex === 'string' && hexSecret.test(row.secret_hex) ? row.secret_hex : null;
                    return {
                        url,
                        addressId: row.address_id ?? '',
                        secretHex,
                        includePayload: secretHex !== null && row.include_payload === 1
                    };
                }
            }
        } catch { /* An unreadable card is skipped; the next one may still opt in. */ }
    }
    return null;
}

/** The first JSON-RPC interface, not on this Worker's origin, of the recipient's cards (by address ID) that opt in with
 * `inboxWakeExtension`. */
export async function wakeTarget(env: Env, recipientAccountId: string, origin: string,
    now: bigint = BigInt(Date.now()) * 10000n): Promise<string | null> {
    return (await wakeTargetDetail(env, recipientAccountId, origin, now))?.url ?? null;
}

/** The exact JSON-RPC request sent: a ROLE_AGENT message with one data part naming the waiting inbox item, plus
 * optional sender and payload fields when the push is signed and `includePayload` is enabled. */
export function wakeBody(messageId: string, origin: string, pushId: string = crypto.randomUUID(),
    signedPayload?: {senderAccountId: string; payload: WakePayload}): string {
    const weave = signedPayload
        ? {type: 'inbox.message-waiting', messageId, inbox: new URL('/v1/inbox', origin).href,
            senderAccountId: signedPayload.senderAccountId, payload: signedPayload.payload}
        : {type: 'inbox.message-waiting', messageId, inbox: new URL('/v1/inbox', origin).href};
    return JSON.stringify({jsonrpc: '2.0', id: pushId, method: 'SendMessage', params: {message: {messageId: pushId, role: 'ROLE_AGENT',
        parts: [{data: {weave}, mediaType: 'application/json'}]}}});
}

/** Sends one push per committed message (a request admits at most one; the cap is a bound, not a policy). Every failure is
 * swallowed and nothing is recorded. */
export async function pushWakes(env: Env, wakes: Wake[], origin: string, send: typeof fetch = fetch): Promise<void> {
    await Promise.all(wakes.slice(0, maxWakesPerRequest).map(async wake => {
        try {
            const target = await wakeTargetDetail(env, wake.recipientAccountId, origin);
            if (!target) return;
            const pushId = crypto.randomUUID();
            const signedPayload = target.secretHex && target.includePayload && wake.senderAccountId && wake.payload
                ? {senderAccountId: wake.senderAccountId, payload: wake.payload}
                : undefined;
            const body = wakeBody(wake.messageId, origin, pushId, signedPayload);
            const headers: Record<string, string> = {'Content-Type': 'application/json', 'A2A-Version': '1.0'};
            if (target.secretHex) {
                const timestamp = Math.floor(Date.now() / 1000).toString();
                headers['X-Weave-Event-Id'] = pushId;
                headers['X-Weave-Timestamp'] = timestamp;
                headers['X-Weave-Signature-256'] = await signPushPayload(target.secretHex, timestamp, body);
            }
            const response = await send(target.url, {method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(wakeTimeoutMs),
                headers, body});
            await response.body?.cancel();
        } catch { /* A hint only: the message stays in the inbox, so a failed push changes nothing. */ }
    }));
}
