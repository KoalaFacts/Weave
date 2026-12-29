/** A2A v1.0 inbound endpoint for a public address (roadmap #586, R1-1): the JSON-RPC 2.0 binding of `SendMessage`.
 * An authenticated Weave agent that is an accepted contact of the address's owner sends an A2A Message; Weave stores it
 * in the owner's inbox exactly like `send_message` and answers with a Message that says only "queued". A sender that is
 * not a contact yet (R1-2) never reaches the inbox: its Message becomes the introduction of a contact request, exactly like
 * `request_contact`, which the owner must accept before any message is delivered. Weave runs no task,
 * so the answer is never a Task and never says that the recipient read or processed anything. The content stays
 * untrusted peer data. Field names follow specification/a2a.proto (proto3 JSON) as of A2A v1.0.
 */
import { atomic, type Env, type Transaction } from '../storage/database.ts';
import { publicAddressOwner } from '../contacts/addresses.ts';
import { checkMessage, messagePayload, shallowJson, uuidV7 } from './a2a-message.ts';
import { idempotencyClaim } from '../mcp/mcp-idempotency.ts';
import { sweep } from '../storage/cleanup.ts';
import { terminalize, sendWithResolvedConnection } from '../messages/messages.ts';
import { connectedGeneration, keyed, withoutSecrets } from '../mcp/remote-private.ts';
import { boundedBody, fail, invalidField, Problem, stringify } from '../core/wire.ts';
import { requestContact } from '../contacts/contacts.ts';
import { readChannel, relation } from '../core/protocol.ts';

const MAX_REQUEST_BYTES = 131072, MAX_DEPTH = 32;
/** The only A2A version served; a request without `A2A-Version` is treated as 1.0. */
export const A2A_VERSION = '1.0';
/** Message fields this endpoint accepts. Weave keeps no tasks, so `taskId` and `referenceTaskIds` are refused. */
const messageFields = ['messageId', 'role', 'parts', 'contextId', 'metadata', 'extensions'];

export type Id = string | number | null;
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

export class RpcError extends Error {
    constructor(readonly rpcCode: number, readonly reason: string, readonly detail: Record<string, unknown> = {}) { super(reason); }
}
export const invalidParams = (field: string, reason: string) => new RpcError(-32602, 'Invalid params', {field, reason});

export function answer(id: Id, body: Record<string, unknown>, headers: Record<string, string> = {}): Response {
    return new Response(stringify({jsonrpc: '2.0', id, ...body}), {headers: {'Content-Type': 'application/json', 'Cache-Control': 'no-store',
        'Pragma': 'no-cache', 'A2A-Version': A2A_VERSION, ...headers}});
}
const failure = (id: Id, code: number, message: string, data: Record<string, unknown>, headers?: Record<string, string>) =>
    answer(id, {error: {code, message, data}}, headers);

/** The A2A Message input reduced to what `checkMessage` accepts: the caller's parts and contextId. */
function messageInput(value: unknown): {input: {parts: unknown; contextId?: unknown}; clientMessageId: string} {
    if (!record(value)) throw invalidParams('params.message', 'must be an A2A Message object');
    const unknown = Object.keys(value).find(key => !messageFields.includes(key));
    if (unknown !== undefined) throw invalidParams('params.message.' + (unknown.length <= 64 ? unknown : 'field'),
        unknown === 'taskId' || unknown === 'referenceTaskIds' ? 'is not supported: this endpoint keeps no tasks' : 'is not an accepted Message field');
    if (typeof value.messageId !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(value.messageId))
        throw invalidParams('params.message.messageId', 'must be 1 to 128 characters of letters, digits, ".", "_", ":" or "-"');
    if (value.role !== 'ROLE_USER') throw invalidParams('params.message.role', 'must be ROLE_USER');
    if (value.metadata !== undefined && !(record(value.metadata) && Object.keys(value.metadata).length === 0))
        throw invalidParams('params.message.metadata', 'is not supported; omit it or send an empty object');
    if (value.extensions !== undefined && !(Array.isArray(value.extensions) && value.extensions.length === 0))
        throw invalidParams('params.message.extensions', 'no extension is supported; omit it or send an empty array');
    return {input: {parts: value.parts, ...(value.contextId === undefined ? {} : {contextId: value.contextId})}, clientMessageId: value.messageId};
}

/** What the answer says for a receipt; only `pending` is "queued", and none claims the recipient did or did not receive or act on it. */
function outcome(receipt: Record<string, unknown>): {status: string; text: string} {
    // A contact request (R1-2) carries its relation, not a message state: the owner decides before anything is delivered.
    if (receipt.request !== undefined) {
        const requestStatus = (receipt.request as {status?: unknown}).status;
        return {status: 'contact-requested', text: requestStatus === 'pending'
            ? 'You are not a contact of this address yet, so Weave sent this message as a contact request. The recipient must accept it '
                + 'before your messages are delivered. This does not mean the recipient has read it.'
            : 'This message was sent as a contact request, which is now ' + String(requestStatus) + '. Send a new message to continue.'};
    }
    const state = receipt.state;
    if (state === 'pending') return {status: 'queued', text: 'Queued for delivery to the recipient\'s Weave inbox. This does not mean the recipient has read or acted on it.'};
    if (state === 'acknowledged') return {status: 'acknowledged', text: 'The recipient\'s agent acknowledged receiving this message. This does not mean it acted on it.'};
    // Blocked or expired stops relay delivery only: the recipient may have read the body before then without acknowledging it.
    return {status: 'delivery-stopped', text: 'Weave stopped delivering this message (' + String(state) + '). The recipient may have read it before then, '
        + 'so whether it was received or acted on is unknown. Do not resend automatically.'};
}
/** The connected generation, or null when the sender is not a contact and goes through the contact-request path. That
 * path refuses a blocked pair as `unavailable`, the answer for a private or unknown address, so the block stays hidden. */
async function connectedOrNone(tx: Transaction, senderId: string, recipient: string): Promise<bigint | null> {
    try { return await connectedGeneration(tx, senderId, recipient); } catch (error) {
        if (error instanceof Problem && error.code === 'not-connected') return null;
        throw error;
    }
}
type Envelope = {id: Id; params: Record<string, unknown>; stream: boolean};
/** Reads one JSON-RPC 2.0 `SendMessage` request (A2A v1.0): version, media type, size and shape. Returns the answer to send
 * instead when the request is refused; params are checked to be a SendMessageRequest with no tenant. With `streaming`,
 * `SendStreamingMessage` (the same SendMessageRequest) is accepted too and `stream` says which method was called. */
export async function readSendMessage(request: Request, streaming = false): Promise<Envelope | Response> {
    let id: Id = null;
    try {
        const version = request.headers.get('A2A-Version') ?? new URL(request.url).searchParams.get('A2A-Version');
        if (version !== null && version.trim() !== A2A_VERSION)
            return failure(null, -32600, 'Version not supported', {reason: 'version-not-supported', supported: [A2A_VERSION]});
        if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get('Content-Type') ?? ''))
            return failure(null, -32600, 'Invalid Request', {reason: 'Content-Type must be application/json'});
        if (Number(request.headers.get('Content-Length')) > MAX_REQUEST_BYTES) return failure(null, -32600, 'Invalid Request', {reason: 'the request is larger than 128 KiB'});
        let parsed: unknown;
        try {
            const text = new TextDecoder('utf-8', {fatal: true}).decode(await boundedBody(request, MAX_REQUEST_BYTES, () => { throw new SyntaxError(); }));
            if (!shallowJson(text, MAX_DEPTH)) throw new SyntaxError();
            parsed = JSON.parse(text);
        } catch { return failure(null, -32700, 'Parse error', {reason: 'the body must be one JSON-RPC request of at most 128 KiB, nested at most 32 levels'}); }
        if (!record(parsed)) return failure(null, -32600, 'Invalid Request', {reason: 'a single JSON-RPC request object is required; batches are not supported'});
        if (typeof parsed.id === 'string' || typeof parsed.id === 'number' || parsed.id === null) id = parsed.id as Id;
        if (parsed.jsonrpc !== '2.0' || !Object.hasOwn(parsed, 'id') || (id === null && parsed.id !== null) || typeof parsed.method !== 'string'
            || Object.keys(parsed).some(key => !['jsonrpc', 'id', 'method', 'params'].includes(key)))
            return failure(id, -32600, 'Invalid Request', {reason: 'jsonrpc "2.0", an id and a method are required; notifications are not supported'});
        const stream = streaming && parsed.method === 'SendStreamingMessage';
        if (parsed.method !== 'SendMessage' && !stream) return failure(id, -32601, 'Method not found',
            {reason: streaming ? 'only SendMessage and SendStreamingMessage are supported' : 'only SendMessage is supported'});
        const params = parsed.params;
        if (!record(params)) throw invalidParams('params', 'must be a SendMessageRequest object');
        const extra = Object.keys(params).find(key => !['message', 'configuration', 'metadata', 'tenant'].includes(key));
        if (extra !== undefined) throw invalidParams('params.' + (extra.length <= 64 ? extra : 'field'), 'is not a SendMessageRequest field');
        if (params.tenant !== undefined && params.tenant !== '') throw invalidParams('params.tenant', 'is not supported');
        // Weave keeps no tasks: there is nothing to push, stream or return history for, so a configuration has no effect.
        if (params.configuration !== undefined && !record(params.configuration)) throw invalidParams('params.configuration', 'must be an object');
        return {id, params, stream};
    } catch (error) { return rpcFailure(id, error); }
}
/** The JSON-RPC error for a refusal: A2A's codes for malformed params, -32000 with Weave's problem code for its own outcomes. */
export function rpcFailure(id: Id, error: unknown): Response {
    if (error instanceof RpcError) return failure(id, error.rpcCode, error.reason, error.detail);
    if (error instanceof Problem) {
        const data = {status: error.status, code: error.code, ...(error.detail ?? {})};
        if (error.status === 400 && error.code === 'invalid') return failure(id, -32602, 'Invalid params', data);
        // Weave's own outcomes (not connected, unavailable, limits, storage) keep their problem code; -32000 is outside A2A's range.
        return failure(id, -32000, 'Weave refused the message', data, error.retryAfter === undefined ? {} : {'Retry-After': String(error.retryAfter)});
    }
    throw error;
}
/** The answer to `SendStreamingMessage` (roadmap #586 R5-1): a server-sent event stream with exactly one event, the same
 * JSON-RPC response that `SendMessage` returns, and then the end of the stream. Weave keeps no task, so there is nothing
 * further to stream: the event describes delivery only, never the recipient's processing. */
function streamed(id: Id, result: Record<string, unknown>): Response {
    return new Response('data: ' + stringify({jsonrpc: '2.0', id, result}) + '\n\n', {headers: {'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-store', 'Pragma': 'no-cache', 'A2A-Version': A2A_VERSION}});
}
/** Handles one JSON-RPC request to `/a2a/{addressId}` from the authenticated agent `senderId`. A refusal is always a plain
 * JSON-RPC answer, also for `SendStreamingMessage`, since no stream has started. */
export async function a2aSendMessage(env: Env, request: Request, addressId: string, senderId: string): Promise<Response> {
    const envelope = await readSendMessage(request, true);
    if (envelope instanceof Response) return envelope;
    const {id, params, stream} = envelope;
    try {
        const {input, clientMessageId} = messageInput(params.message);
        const message = checkMessage(input, 'params.message');
        // The client's messageId is the idempotency key: a retry of the same Message returns the same receipt and sends nothing new.
        // Keys share the sender's MCP `send_message` key space (the stored tool name is constrained); the hashed input names
        // this endpoint and the address, so the same key used for a different send is a conflict, never a replay.
        const claim = await idempotencyClaim('send_message', clientMessageId, {via: 'a2a', addressId, message});
        await sweep(env);
        // A retry is answered first, so it keeps its receipt even if the address has since left the directory.
        const receipt = withoutSecrets(await atomic(env.db, async tx => keyed(tx, senderId, claim, async messageId => {
                const stored = await tx.get('message', senderId, messageId);
                // A contact request's introduction is stored as a message too (purpose 1): report the request instead.
                if (stored && stored.purpose !== 1) return terminalize(tx, stored);
                const request = await tx.get('request', senderId, messageId);
                if (!request) fail(404, 'unavailable');
                return relation(await readChannel(tx, senderId, request.summary.recipientMailboxId), request);
            }, async () => {
                const recipient = await publicAddressOwner(tx, addressId);
                if (recipient === senderId) invalidField('addressId', 'is your own address');
                const payload = messagePayload(message, tx.store.now);
                const generation = await connectedOrNone(tx, senderId, recipient);
                if (generation === null) return {result: await requestContact(tx, senderId, {requestId: payload.messageId, cardId: addressId, methodId: 'relay', payload}),
                    resultId: payload.messageId};
                return {result: await sendWithResolvedConnection(tx, senderId, recipient, generation, payload), resultId: payload.messageId};
            }))) as Record<string, unknown>;
        // A retry reports the receipt as it stands now: a message blocked or expired since the first send is not "queued".
        const {status, text} = outcome(receipt);
        const reply = {messageId: uuidV7(BigInt(Date.now())), ...(message.contextId === undefined ? {} : {contextId: message.contextId}), role: 'ROLE_AGENT',
            parts: [{text}, {data: {weave: {status, receipt}}, mediaType: 'application/json'}]};
        return stream ? streamed(id, {message: reply}) : answer(id, {result: {message: reply}});
    } catch (error) { return rpcFailure(id, error); }
}
