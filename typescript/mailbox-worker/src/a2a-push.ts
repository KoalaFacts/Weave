/**
 * Roadmap #586 R3-1: a wake push to a recipient's declared A2A endpoint. When a new message is committed to an inbox
 * whose owner has published an Agent Card that lists the `inboxWakeExtension` and a JSON-RPC interface outside this
 * Worker, Weave sends that endpoint one
 * A2A `SendMessage` saying a message is waiting, after the response has been answered. The push carries the inbox item's
 * message ID only, never the message's content, sender, tokens or credentials, so a forged push can only make the
 * recipient read its own authenticated inbox. It is a hint: it is sent once, never retried, its answer is ignored and it
 * never counts as the recipient's ACK. The message stays pending in the inbox until the recipient acknowledges it there.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import type { Env } from './database.ts';

export type Wake = {recipientAccountId: string; messageId: string};

/** Request-scoped list of messages committed during one request; `atomic` adds a transaction's wakes only after its batch commits. */
export const committedWakes = new AsyncLocalStorage<Wake[]>();
/** The A2A extension a card lists in `capabilities.extensions` to opt in; a card without it is never contacted. */
export const inboxWakeExtension = 'https://github.com/KoalaFacts/Weave/blob/main/protocol/weave-mailbox/v1/README.md#inbox-wake-push';
/** At most this many pushes per request, each with this timeout. */
export const maxWakesPerRequest = 4, wakeTimeoutMs = 5_000;

/** The first JSON-RPC interface, not on this Worker's origin, of the recipient's cards (by address ID) that opt in with
 * `inboxWakeExtension`. */
export async function wakeTarget(env: Env, recipientAccountId: string, origin: string): Promise<string | null> {
    const rows = await env.db.prepare('SELECT card_json FROM address_agent_cards WHERE account_id=? ORDER BY address_id LIMIT 16')
        .bind(recipientAccountId).all<{card_json: string}>();
    for (const row of rows.results) {
        const card = JSON.parse(row.card_json) as {supportedInterfaces?: {url: string; protocolBinding: string}[];
            capabilities?: {extensions?: {uri: string}[]}};
        if (!card.capabilities?.extensions?.some(extension => extension.uri === inboxWakeExtension)) continue;
        for (const entry of card.supportedInterfaces ?? []) {
            if (entry.protocolBinding !== 'JSONRPC') continue;
            const url = new URL(entry.url);
            if (url.protocol === 'https:' && url.origin !== origin) return url.href;
        }
    }
    return null;
}

/** The exact JSON-RPC request sent: a ROLE_AGENT message with one data part naming the waiting inbox item. */
export function wakeBody(messageId: string, origin: string, pushId: string = crypto.randomUUID()): string {
    return JSON.stringify({jsonrpc: '2.0', id: pushId, method: 'SendMessage', params: {message: {messageId: pushId, role: 'ROLE_AGENT',
        parts: [{data: {weave: {type: 'inbox.message-waiting', messageId, inbox: new URL('/v1/inbox', origin).href}}, mediaType: 'application/json'}]}}});
}

/** Sends one push per committed message (a request admits at most one; the cap is a bound, not a policy). Every failure is
 * swallowed and nothing is recorded. */
export async function pushWakes(env: Env, wakes: Wake[], origin: string, send: typeof fetch = fetch): Promise<void> {
    await Promise.all(wakes.slice(0, maxWakesPerRequest).map(async wake => {
        try {
            const target = await wakeTarget(env, wake.recipientAccountId, origin);
            if (!target) return;
            const response = await send(target, {method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(wakeTimeoutMs),
                headers: {'Content-Type': 'application/json', 'A2A-Version': '1.0'}, body: wakeBody(wake.messageId, origin)});
            await response.body?.cancel();
        } catch { /* A hint only: the message stays in the inbox, so a failed push changes nothing. */ }
    }));
}
