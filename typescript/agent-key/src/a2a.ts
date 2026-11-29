import { errorCode, fetchWithKey, responseJson, safeCode, unsafeCode, WeaveHttpError, type AccessToken, type HelperOptions } from './client.ts';
import type { AgentKey } from './key.ts';

/** What Weave reports for the sent message (roadmap #586 R7-1). None of these says the recipient read or acted on it. */
export type A2aDeliveryStatus = 'queued' | 'acknowledged' | 'delivery-stopped' | 'contact-requested';
/** The outcome of one A2A `SendMessage` to a public address: `messageId` is the retry key that was sent (repeat it after an
 * unknown outcome, never send again without it); `token` is the access token to keep using. */
export type A2aSendResult = {status: A2aDeliveryStatus; messageId: string; receipt: Record<string, unknown>; token: AccessToken};
/** The Message to send: its text, an optional retry key (`messageId`, a new UUID when omitted) and an optional `contextId`. */
export type A2aOutgoing = {text: string; messageId?: string; contextId?: string};

/** A JSON-RPC error answer. `rpcCode` is the JSON-RPC code; `code` is Weave's problem code (`data.code`) when it is a safe token;
 * `retryAfter` is the answer's Retry-After in seconds (Weave's limits), or null. */
export class A2aRpcError extends Error {
    override name = 'A2aRpcError';
    readonly rpcCode: number;
    readonly code: string | null;
    readonly retryAfter: number | null;
    constructor(rpcCode: number, code: string | null, retryAfter: number | null = null) {
        super(`A2A SendMessage answered JSON-RPC error ${rpcCode}${code === null ? '' : ` ${code}`}${retryAfter === null ? '' : `; retry after ${retryAfter} s`}`);
        this.rpcCode = rpcCode;
        this.code = code;
        this.retryAfter = retryAfter;
    }
}

const statuses = new Set<string>(['queued', 'acknowledged', 'delivery-stopped', 'contact-requested']);
// Weave's addresses are UUIDs; anything else could change the path.
const addressPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const messageIdPattern = /^[A-Za-z0-9._:-]{1,128}$/;
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

/**
 * Sends one A2A v1.0 `SendMessage` (JSON-RPC binding) to `POST /a2a/{addressId}` with the agent's DPoP credential. Repeating it
 * with the same `messageId` returns the same receipt and sends nothing new. The result reports delivery only; message text in
 * the answer is never returned, and error text never echoes the relay's body.
 */
export async function sendA2aMessage(origin: string, key: AgentKey, token: AccessToken, addressId: string, message: A2aOutgoing,
    options?: HelperOptions): Promise<A2aSendResult> {
    if (!addressPattern.test(addressId)) throw new TypeError('The address ID must be a lowercase UUID.');
    const messageId = message.messageId ?? crypto.randomUUID();
    if (!messageIdPattern.test(messageId)) throw new TypeError('The messageId must be 1 to 128 letters, digits, ".", "_", ":" or "-".');
    if (typeof message.text !== 'string' || message.text.length === 0) throw new TypeError('The message text must not be empty.');
    const body = {jsonrpc: '2.0', id: 1, method: 'SendMessage', params: {message: {messageId, role: 'ROLE_USER', parts: [{text: message.text}],
        ...(message.contextId === undefined ? {} : {contextId: message.contextId})}}};
    const {response, token: current} = await fetchWithKey(origin, key, token, 'POST', '/a2a/' + addressId, body, options);
    // JSON-RPC answers are HTTP 200 even for a refusal; any other status is an HTTP-level refusal (authentication, limits).
    if (response.status !== 200) throw new WeaveHttpError('A2A SendMessage', response.status, await errorCode(response));
    const answer = await responseJson('A2A SendMessage', response);
    if (!record(answer) || answer.jsonrpc !== '2.0' || answer.id !== 1) throw new WeaveHttpError('A2A SendMessage', 200, 'unexpected-response');
    if (record(answer.error)) {
        const {code, data} = answer.error;
        const weaveCode = record(data) && typeof data.code === 'string' ? (safeCode.test(data.code) ? data.code : unsafeCode) : null;
        const retryAfter = /^\d{1,6}$/.exec(response.headers.get('Retry-After') ?? '')?.[0];
        throw new A2aRpcError(typeof code === 'number' && Number.isInteger(code) ? code : 0, weaveCode, retryAfter === undefined ? null : Number(retryAfter));
    }
    const parts = record(answer.result) && record(answer.result.message) ? answer.result.message.parts : undefined;
    const weave = Array.isArray(parts) ? parts.map(part => record(part) && record(part.data) ? part.data.weave : undefined).find(record) : undefined;
    if (weave === undefined || typeof weave.status !== 'string' || !statuses.has(weave.status) || !record(weave.receipt))
        throw new WeaveHttpError('A2A SendMessage', 200, 'unexpected-response');
    return {status: weave.status as A2aDeliveryStatus, messageId, receipt: weave.receipt, token: current};
}
