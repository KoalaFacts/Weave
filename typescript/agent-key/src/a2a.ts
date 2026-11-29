import { errorCode, fetchWithKey, responseJson, safeCode, unsafeCode, WeaveHttpError, type AccessToken, type HelperOptions } from './client.ts';
import type { AgentKey } from './key.ts';

/** What Weave reports for the sent message (roadmap #586 R7-1). None of these says the recipient read or acted on it. */
export type A2aDeliveryStatus = 'queued' | 'acknowledged' | 'delivery-stopped' | 'contact-requested';
/** The outcome of one A2A `SendMessage` to a public address: `messageId` is the retry key that was sent (repeat it after an
 * unknown outcome, never send again without it); `token` is the access token to keep using. */
export type A2aSendResult = {status: A2aDeliveryStatus; messageId: string; receipt: Record<string, unknown>; token: AccessToken};
/** The Message to send: its text, an optional retry key (`messageId`, a new UUID when omitted) and an optional `contextId`. */
export type A2aOutgoing = {text: string; messageId?: string; contextId?: string};

/** A JSON-RPC error answer. `rpcCode` is the JSON-RPC code; `code` is Weave's problem code (`data.code`) and `reason` its reason
 * (`data.reason`, for example `unowned-agent` or `idempotency-conflict`), each when it is a safe token (an unsafe one becomes
 * `unexpected-error-code`); `retryAfter` is the answer's Retry-After in seconds (Weave's limits), or null. */
export class A2aRpcError extends Error {
    override name = 'A2aRpcError';
    readonly rpcCode: number;
    readonly code: string | null;
    readonly retryAfter: number | null;
    readonly reason: string | null;
    constructor(rpcCode: number, code: string | null, retryAfter: number | null = null, operation = 'A2A SendMessage', reason: string | null = null) {
        super(`${operation} answered JSON-RPC error ${rpcCode}${code === null ? '' : ` ${code}`}${reason === null ? '' : ` (${reason})`}${retryAfter === null ? '' : `; retry after ${retryAfter} s`}`);
        this.rpcCode = rpcCode;
        this.code = code;
        this.retryAfter = retryAfter;
        this.reason = reason;
    }
}

const statuses = new Set<string>(['queued', 'acknowledged', 'delivery-stopped', 'contact-requested']);
// Weave's address and action IDs are lowercase UUIDs; an address ID is a path segment, so anything else could change the path.
export const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const messageIdPattern = /^[A-Za-z0-9._:-]{1,128}$/;
export const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

/** One JSON-RPC 2.0 `SendMessage` to `path` with the agent's DPoP credential; returns the answer's `result` and the token to keep.
 * HTTP-level refusals are `WeaveHttpError`, JSON-RPC errors `A2aRpcError`, and nothing of the relay's text is echoed. */
export async function sendMessageRpc(operation: string, origin: string, key: AgentKey, token: AccessToken, path: string,
    message: Record<string, unknown>, options?: HelperOptions): Promise<{result: unknown; token: AccessToken}> {
    const body = {jsonrpc: '2.0', id: 1, method: 'SendMessage', params: {message}};
    const {response, token: current} = await fetchWithKey(origin, key, token, 'POST', path, body, options);
    // JSON-RPC answers are HTTP 200 even for a refusal; any other status is an HTTP-level refusal (authentication, limits).
    if (response.status !== 200) throw new WeaveHttpError(operation, response.status, await errorCode(response));
    const answer = await responseJson(operation, response);
    if (!record(answer) || answer.jsonrpc !== '2.0' || answer.id !== 1) throw new WeaveHttpError(operation, 200, 'unexpected-response');
    if (record(answer.error)) {
        const {code, data} = answer.error;
        const safe = (value: unknown) => typeof value === 'string' ? (safeCode.test(value) ? value : unsafeCode) : null;
        const retryAfter = /^\d{1,6}$/.exec(response.headers.get('Retry-After') ?? '')?.[0];
        throw new A2aRpcError(typeof code === 'number' && Number.isInteger(code) ? code : 0, record(data) ? safe(data.code) : null,
            retryAfter === undefined ? null : Number(retryAfter), operation, record(data) ? safe(data.reason) : null);
    }
    return {result: answer.result, token: current};
}

/** The `weave` object of the first data part of the answer's Message, or undefined; the text parts are never read. */
export function weaveData(result: unknown): Record<string, unknown> | undefined {
    const parts = record(result) && record(result.message) ? result.message.parts : undefined;
    return Array.isArray(parts) ? parts.map(part => record(part) && record(part.data) ? part.data.weave : undefined).find(record) : undefined;
}

/** A retry key: the caller's, checked, or a new UUID. */
export function retryKey(messageId: string | undefined): string {
    const value = messageId ?? crypto.randomUUID();
    if (!messageIdPattern.test(value)) throw new TypeError('The messageId must be 1 to 128 letters, digits, ".", "_", ":" or "-".');
    return value;
}

/**
 * Sends one A2A v1.0 `SendMessage` (JSON-RPC binding) to `POST /a2a/{addressId}` with the agent's DPoP credential. Repeating it
 * with the same `messageId` returns the same receipt and sends nothing new. The result reports delivery only; message text in
 * the answer is never returned, and error text never echoes the relay's body.
 */
export async function sendA2aMessage(origin: string, key: AgentKey, token: AccessToken, addressId: string, message: A2aOutgoing,
    options?: HelperOptions): Promise<A2aSendResult> {
    if (!uuidPattern.test(addressId)) throw new TypeError('The address ID must be a lowercase UUID.');
    const messageId = retryKey(message.messageId);
    if (typeof message.text !== 'string' || message.text.length === 0) throw new TypeError('The message text must not be empty.');
    const {result, token: current} = await sendMessageRpc('A2A SendMessage', origin, key, token, '/a2a/' + addressId, {messageId, role: 'ROLE_USER',
        parts: [{text: message.text}], ...(message.contextId === undefined ? {} : {contextId: message.contextId})}, options);
    const weave = weaveData(result);
    if (weave === undefined || typeof weave.status !== 'string' || !statuses.has(weave.status) || !record(weave.receipt))
        throw new WeaveHttpError('A2A SendMessage', 200, 'unexpected-response');
    return {status: weave.status as A2aDeliveryStatus, messageId, receipt: weave.receipt, token: current};
}
