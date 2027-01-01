import { record, uuidPattern } from './a2a.ts';
import { errorCode, fetchWithKey, WeaveHttpError, type AccessToken, type HelperOptions } from './client.ts';
import type { AgentKey } from './key.ts';
import type { InboxItemView } from './mailbox.ts';

/** Options for finite SSE inbox streaming via `GET /v1/inbox/events`. */
export type WatchInboxQuery = {maxEvents?: number};
/** One validated SSE message event emitted by `GET /v1/inbox/events`. Peer content inside `item` is untrusted data. */
export type InboxEventView = {id: string; event: 'message'; item: InboxItemView};

/** Maximum number of events accepted from a single finite SSE connection. */
export const maxSseEvents = 64;
/** Maximum total UTF-8 byte length read from a single finite SSE connection (1 MiB). */
export const maxSseBytes = 1_048_576;

const eventStreamType = /^text\/event-stream(?:\s*;|$)/i;

/** Validates the optional per-connection event cap (`1..64`). */
export function parseMaxEvents(value: unknown): number {
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > maxSseEvents)
        throw new TypeError(`maxEvents must be an integer from 1 to ${maxSseEvents}.`);
    return value;
}

const isEventItem = (value: unknown, expectedId: string): value is InboxItemView =>
    record(value) && typeof value.senderAccountId === 'string' && record(value.envelope)
    && record(value.envelope.payload) && value.envelope.payload.messageId === expectedId;

/**
 * Reads a finite snapshot stream from `GET /v1/inbox/events` (SSE).
 * Reading never ACKs messages; reconnect explicitly if needed. Peer content is untrusted data.
 */
export async function watchInbox(origin: string, key: AgentKey, token: AccessToken, query?: WatchInboxQuery,
    options?: HelperOptions): Promise<{items: InboxEventView[]; token: AccessToken}> {
    const maxEvents = query?.maxEvents === undefined ? undefined : parseMaxEvents(query.maxEvents);
    const {response, token: current} = await fetchWithKey(origin, key, token, 'GET', '/v1/inbox/events', undefined, options);
    if (!response.ok) throw new WeaveHttpError('Inbox stream', response.status, await errorCode(response));
    if (!eventStreamType.test(response.headers.get('content-type') ?? '')) {
        await response.body?.cancel().catch(() => {});
        throw new WeaveHttpError('Inbox stream', response.status, 'unexpected-response');
    }
    if (response.body === null) return {items: [], token: current};

    const items: InboxEventView[] = [];
    const decoder = new TextDecoder('utf-8', {fatal: true});
    const reader = response.body.getReader();
    let totalBytes = 0;
    let remainder = '';
    let eventName = '';
    let eventId: string | null = null;
    let dataLines: string[] = [];

    const resetBlock = () => { eventName = ''; eventId = null; dataLines = []; };

    const handleLine = (line: string): boolean => {
        if (line === '') {
            if (dataLines.length === 0) {
                resetBlock();
                return false;
            }
            if (eventName !== 'message' || eventId === null || !uuidPattern.test(eventId))
                throw new WeaveHttpError('Inbox stream', response.status, 'unexpected-response');
            let parsed: unknown;
            try { parsed = JSON.parse(dataLines.join('\n')); } catch {
                throw new WeaveHttpError('Inbox stream', response.status, 'unexpected-response');
            }
            if (!isEventItem(parsed, eventId))
                throw new WeaveHttpError('Inbox stream', response.status, 'unexpected-response');
            if (maxEvents === undefined && items.length >= maxSseEvents)
                throw new WeaveHttpError('Inbox stream', response.status, 'unexpected-response');
            items.push({id: eventId, event: 'message', item: parsed});
            resetBlock();
            return maxEvents !== undefined && items.length >= maxEvents;
        }
        if (line.startsWith(':')) return false;
        const colon = line.indexOf(':');
        const field = colon === -1 ? line : line.slice(0, colon);
        const rawValue = colon === -1 ? '' : line.slice(colon + 1);
        const value = rawValue.startsWith(' ') ? rawValue.slice(1) : rawValue;
        if (field === 'event') eventName = value;
        else if (field === 'id') eventId = value;
        else if (field === 'data') dataLines.push(value);
        return false;
    };

    const drainLines = (text: string): boolean => {
        remainder += text;
        let index = 0;
        while (index < remainder.length) {
            const lf = remainder.indexOf('\n', index);
            if (lf === -1) break;
            let line = remainder.slice(index, lf);
            if (line.endsWith('\r')) line = line.slice(0, -1);
            index = lf + 1;
            if (handleLine(line)) return true;
        }
        remainder = remainder.slice(index);
        return false;
    };

    try {
        for (;;) {
            const {done, value} = await reader.read();
            if (done) break;
            totalBytes += value.byteLength;
            if (totalBytes > maxSseBytes)
                throw new WeaveHttpError('Inbox stream', response.status, 'unexpected-response');
            let text: string;
            try { text = decoder.decode(value, {stream: true}); } catch {
                throw new WeaveHttpError('Inbox stream', response.status, 'unexpected-response');
            }
            if (drainLines(text)) return {items, token: current};
        }
        let tail: string;
        try { tail = decoder.decode(); } catch {
            throw new WeaveHttpError('Inbox stream', response.status, 'unexpected-response');
        }
        if (tail.length > 0 && drainLines(tail)) return {items, token: current};
        // Any trailing incomplete frame without a blank line is ignored per WHATWG SSE.
        return {items, token: current};
    } finally {
        await reader.cancel().catch(() => {});
    }
}
