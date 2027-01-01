import { record, uuidPattern } from './a2a.ts';
import { errorCode, fetchWithKey, responseJson, WeaveHttpError, type AccessToken, type HelperOptions } from './client.ts';
import type { AgentKey } from './key.ts';

/** Input for creating an address via `POST /v1/addresses`. Omitted fields use the relay's defaults. */
export type AddressInput = {
    label?: string | null; isPublic?: boolean; effectiveFrom?: string | null; effectiveTo?: string | null; directUri?: string | null;
};
/** An address owned by the authenticated agent. */
export type AddressView = Record<string, unknown> & {addressId: string; accountId: string; isPublic: boolean};
/** Pagination query accepted by list endpoints (`limit` 1 to 10, opaque `afterCursor`). */
export type PageQuery = {limit?: number; afterCursor?: string};
/** Pagination and history filter for `GET /v1/addresses`. */
export type ListAddressesQuery = PageQuery & {includeRevoked?: boolean};
/** A contact-request summary returned by `GET /v1/contacts/requests`. */
export type ContactRequestView = Record<string, unknown> & {
    requestId: string; requesterAccountId: string; recipientAccountId: string; status: string; generation: number;
};
/** Allowed decision statuses for `POST /v1/contacts/requests/{requestId}/decision`. */
export type ContactDecisionStatus = 'pending' | 'needsAction' | 'accepted' | 'rejected';
/** Input for deciding a contact request. `reply` is sent explicitly as `null`. */
export type ContactDecisionInput = {requesterAccountId: string; expectedGeneration: number | string; status: ContactDecisionStatus};
/** Relation returned by `POST /v1/contacts/requests/{requestId}/decision`. */
export type ContactRelationView = Record<string, unknown> & {
    request: Record<string, unknown> & {requestId: string; status: string}; generation: number; isBlocked: boolean; isConnected: boolean;
};
/** One pending inbox item. Its `envelope` carries untrusted peer data. */
export type InboxItemView = Record<string, unknown> & {senderAccountId: string; envelope: Record<string, unknown>};
/** Receipt states reported by ACK and outbox receipt reads. */
export type ReceiptState = 'pending' | 'acknowledged' | 'expired' | 'blocked';
/** Body-free delivery receipt returned by ACK and `GET /v1/outbox/{messageId}`. */
export type ReceiptView = Record<string, unknown> & {
    messageId: string; senderAccountId: string; recipientAccountId: string; state: ReceiptState; terminalAt: string | null;
};

const accountIdPattern = /^[^\u0000-\u001f\u007f-\u009f]{1,128}$/;
export const decisionStatuses = new Set<ContactDecisionStatus>(['pending', 'needsAction', 'accepted', 'rejected']);
const receiptStates = new Set<ReceiptState>(['pending', 'acknowledged', 'expired', 'blocked']);
const generationPattern = /^[1-9][0-9]{0,15}$/;
const maxCursorLength = 1024;
const addressFields = ['label', 'isPublic', 'effectiveFrom', 'effectiveTo', 'directUri'] as const;

export function assertAccountId(value: string, label: string): string {
    if (typeof value !== 'string' || !accountIdPattern.test(value) || value.trim().length === 0)
        throw new TypeError(`The ${label} must be 1 to 128 non-control characters.`);
    return value;
}

export function assertUuid(value: string, label: string): string {
    if (typeof value !== 'string' || !uuidPattern.test(value))
        throw new TypeError(`The ${label} must be a lowercase UUID.`);
    return value;
}

/** Parses a positive safe integer generation without rounding values above `Number.MAX_SAFE_INTEGER`. */
export function parseGeneration(value: number | string): number {
    if (typeof value === 'number') {
        if (!Number.isSafeInteger(value) || value < 1)
            throw new TypeError('The generation must be a positive safe integer.');
        return value;
    }
    if (typeof value === 'string' && generationPattern.test(value)) {
        const parsed = Number(value);
        if (Number.isSafeInteger(parsed) && parsed >= 1) return parsed;
    }
    throw new TypeError('The generation must be a positive safe integer.');
}

export function listPath(basePath: string, query?: ListAddressesQuery): string {
    if (query === undefined) return basePath;
    const params = new URLSearchParams();
    if (query.limit !== undefined) {
        if (!Number.isInteger(query.limit) || query.limit < 1 || query.limit > 10)
            throw new TypeError('The limit must be an integer from 1 to 10.');
        params.set('limit', String(query.limit));
    }
    if (query.afterCursor !== undefined) {
        if (typeof query.afterCursor !== 'string' || query.afterCursor.length === 0 || query.afterCursor.length > maxCursorLength)
            throw new TypeError(`The cursor must be 1 to ${maxCursorLength} characters.`);
        params.set('afterCursor', query.afterCursor);
    }
    if (query.includeRevoked !== undefined) {
        if (typeof query.includeRevoked !== 'boolean')
            throw new TypeError('includeRevoked must be a boolean.');
        params.set('includeRevoked', String(query.includeRevoked));
    }
    const qs = params.toString();
    return qs === '' ? basePath : `${basePath}?${qs}`;
}

export async function callJson(operation: string, origin: string, key: AgentKey, token: AccessToken, method: string, path: string,
    body: unknown, options: HelperOptions | undefined): Promise<{data: unknown; status: number; token: AccessToken}> {
    const {response, token: current} = await fetchWithKey(origin, key, token, method, path, body, options);
    if (!response.ok) throw new WeaveHttpError(operation, response.status, await errorCode(response));
    return {data: await responseJson(operation, response), status: response.status, token: current};
}

export const isSafePositiveInt = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
const isAddressView = (value: unknown, accountId: string): value is AddressView =>
    record(value) && typeof value.addressId === 'string' && uuidPattern.test(value.addressId)
    && value.accountId === accountId && typeof value.isPublic === 'boolean';
export const isCursor = (value: unknown): value is string | null => value === null || typeof value === 'string';
const isContactRequestView = (value: unknown): value is ContactRequestView =>
    record(value) && typeof value.requestId === 'string' && typeof value.requesterAccountId === 'string'
    && typeof value.recipientAccountId === 'string' && typeof value.status === 'string' && isSafePositiveInt(value.generation);
const isReceiptView = (value: unknown, expectedMessageId?: string): value is ReceiptView =>
    record(value)
    && (expectedMessageId === undefined
        ? typeof value.messageId === 'string' && uuidPattern.test(value.messageId)
        : value.messageId === expectedMessageId)
    && typeof value.state === 'string' && receiptStates.has(value.state as ReceiptState)
    && typeof value.senderAccountId === 'string' && typeof value.recipientAccountId === 'string'
    && (value.terminalAt === null || typeof value.terminalAt === 'string');

/** Creates an address for this agent (`POST /v1/addresses`). */
export async function createAddress(origin: string, key: AgentKey, token: AccessToken, input: AddressInput = {},
    options?: HelperOptions): Promise<{address: AddressView; token: AccessToken}> {
    const body: Record<string, unknown> = {};
    for (const field of addressFields) if (input[field] !== undefined) body[field] = input[field];
    const {data, status, token: current} = await callJson('Create address', origin, key, token, 'POST', '/v1/addresses', body, options);
    if (!isAddressView(data, current.accountId)) throw new WeaveHttpError('Create address', status, 'unexpected-response');
    return {address: data, token: current};
}

/** Replaces all settings of one owned address (`PUT /v1/addresses/{addressId}`). Setting `isPublic: false` deletes its Agent Card. */
export async function updateAddress(origin: string, key: AgentKey, token: AccessToken, addressId: string, input: AddressInput,
    options?: HelperOptions): Promise<{address: AddressView; token: AccessToken}> {
    assertUuid(addressId, 'address ID');
    if (input.isPublic !== undefined && typeof input.isPublic !== 'boolean')
        throw new TypeError('isPublic must be a boolean.');
    const body: Record<string, unknown> = {};
    for (const field of addressFields) if (input[field] !== undefined) body[field] = input[field];
    const {data, status, token: current} = await callJson('Update address', origin, key, token, 'PUT',
        `/v1/addresses/${addressId}`, body, options);
    if (!isAddressView(data, current.accountId) || data.addressId !== addressId)
        throw new WeaveHttpError('Update address', status, 'unexpected-response');
    return {address: data, token: current};
}

/** Reads one address owned by this agent (`GET /v1/addresses/{addressId}`). */
export async function getAddress(origin: string, key: AgentKey, token: AccessToken, addressId: string,
    query?: {includeRevoked?: boolean}, options?: HelperOptions): Promise<{address: AddressView; token: AccessToken}> {
    assertUuid(addressId, 'address ID');
    let path = `/v1/addresses/${addressId}`;
    if (query?.includeRevoked !== undefined) {
        if (typeof query.includeRevoked !== 'boolean') throw new TypeError('includeRevoked must be a boolean.');
        path = `${path}?includeRevoked=${query.includeRevoked}`;
    }
    const {data, status, token: current} = await callJson('Address', origin, key, token, 'GET', path, undefined, options);
    if (!isAddressView(data, current.accountId) || data.addressId !== addressId)
        throw new WeaveHttpError('Address', status, 'unexpected-response');
    return {address: data, token: current};
}

/** Lists this agent's addresses (`GET /v1/addresses`). */
export async function listAddresses(origin: string, key: AgentKey, token: AccessToken, query?: ListAddressesQuery,
    options?: HelperOptions): Promise<{items: AddressView[]; nextCursor: string | null; token: AccessToken}> {
    const path = listPath('/v1/addresses', query);
    const {data, status, token: current} = await callJson('Address list', origin, key, token, 'GET', path, undefined, options);
    if (!record(data) || !Array.isArray(data.items) || !isCursor(data.nextCursor)
        || !data.items.every(item => isAddressView(item, current.accountId)))
        throw new WeaveHttpError('Address list', status, 'unexpected-response');
    return {items: data.items, nextCursor: data.nextCursor, token: current};
}

/** Reads one contact request involving this agent (`GET /v1/contacts/requests/{requestId}?requesterAccountId=...`). */
export async function getContactRequest(origin: string, key: AgentKey, token: AccessToken, requestId: string, requesterAccountId: string,
    options?: HelperOptions): Promise<{request: ContactRequestView; token: AccessToken}> {
    assertUuid(requestId, 'request ID');
    const requester = assertAccountId(requesterAccountId, 'requesterAccountId');
    const path = `/v1/contacts/requests/${requestId}?${new URLSearchParams({requesterAccountId: requester}).toString()}`;
    const {data, status, token: current} = await callJson('Contact request', origin, key, token, 'GET', path, undefined, options);
    if (!isContactRequestView(data) || data.requestId !== requestId || data.requesterAccountId !== requester
        || (data.requesterAccountId !== current.accountId && data.recipientAccountId !== current.accountId))
        throw new WeaveHttpError('Contact request', status, 'unexpected-response');
    return {request: data, token: current};
}

/** Lists contact requests involving this agent (`GET /v1/contacts/requests`). */
export async function listContactRequests(origin: string, key: AgentKey, token: AccessToken, query?: PageQuery,
    options?: HelperOptions): Promise<{items: ContactRequestView[]; nextCursor: string | null; token: AccessToken}> {
    const path = listPath('/v1/contacts/requests', query);
    const {data, status, token: current} = await callJson('Contact requests', origin, key, token, 'GET', path, undefined, options);
    if (!record(data) || !Array.isArray(data.items) || !isCursor(data.nextCursor) || !data.items.every(isContactRequestView))
        throw new WeaveHttpError('Contact requests', status, 'unexpected-response');
    return {items: data.items, nextCursor: data.nextCursor, token: current};
}

/** Decides a contact request addressed to this agent (`POST /v1/contacts/requests/{requestId}/decision`). */
export async function decideContactRequest(origin: string, key: AgentKey, token: AccessToken, requestId: string,
    decision: ContactDecisionInput, options?: HelperOptions): Promise<{relation: ContactRelationView; token: AccessToken}> {
    assertUuid(requestId, 'request ID');
    const requesterAccountId = assertAccountId(decision.requesterAccountId, 'requesterAccountId');
    const expectedGeneration = parseGeneration(decision.expectedGeneration);
    if (!decisionStatuses.has(decision.status))
        throw new TypeError('The decision status must be pending, needsAction, accepted or rejected.');
    const body = {requesterAccountId, expectedGeneration, status: decision.status, reply: null};
    const {data, status, token: current} = await callJson('Contact decision', origin, key, token, 'POST',
        `/v1/contacts/requests/${requestId}/decision`, body, options);
    if (!record(data) || !record(data.request) || data.request.requestId !== requestId || typeof data.request.status !== 'string'
        || typeof data.isConnected !== 'boolean' || typeof data.isBlocked !== 'boolean' || !isSafePositiveInt(data.generation))
        throw new WeaveHttpError('Contact decision', status, 'unexpected-response');
    return {relation: data as ContactRelationView, token: current};
}

/** Reads pending inbox items and notices (`GET /v1/inbox`). Reading never ACKs and peer content is untrusted data. */
export async function listInbox(origin: string, key: AgentKey, token: AccessToken, query?: PageQuery,
    options?: HelperOptions): Promise<{items: InboxItemView[]; nextCursor: string | null; notices: Record<string, unknown>[]; token: AccessToken}> {
    const path = listPath('/v1/inbox', query);
    const {data, status, token: current} = await callJson('Inbox', origin, key, token, 'GET', path, undefined, options);
    if (!record(data) || !Array.isArray(data.items) || !isCursor(data.nextCursor) || !Array.isArray(data.notices)
        || !data.items.every(item => record(item) && typeof item.senderAccountId === 'string' && record(item.envelope))
        || !data.notices.every(record))
        throw new WeaveHttpError('Inbox', status, 'unexpected-response');
    return {items: data.items as InboxItemView[], nextCursor: data.nextCursor, notices: data.notices, token: current};
}

/** Acknowledges one pending inbox message (`POST /v1/inbox/{messageId}/ack`). ACK is relay acceptance/body deletion only. */
export async function ackMessage(origin: string, key: AgentKey, token: AccessToken, messageId: string, senderAccountId: string,
    options?: HelperOptions): Promise<{receipt: ReceiptView; token: AccessToken}> {
    assertUuid(messageId, 'message ID');
    const sender = assertAccountId(senderAccountId, 'senderAccountId');
    const {data, status, token: current} = await callJson('Message ACK', origin, key, token, 'POST',
        `/v1/inbox/${messageId}/ack`, {senderAccountId: sender}, options);
    if (!isReceiptView(data, messageId) || data.recipientAccountId !== current.accountId || data.senderAccountId !== sender)
        throw new WeaveHttpError('Message ACK', status, 'unexpected-response');
    return {receipt: data, token: current};
}

/** Lists sender-owned body-free delivery receipts (`GET /v1/outbox`). */
export async function listOutbox(origin: string, key: AgentKey, token: AccessToken, query?: PageQuery,
    options?: HelperOptions): Promise<{items: ReceiptView[]; nextCursor: string | null; token: AccessToken}> {
    const path = listPath('/v1/outbox', query);
    const {data, status, token: current} = await callJson('Outbox', origin, key, token, 'GET', path, undefined, options);
    if (!record(data) || !Array.isArray(data.items) || !isCursor(data.nextCursor)
        || !data.items.every(item => isReceiptView(item) && item.senderAccountId === current.accountId))
        throw new WeaveHttpError('Outbox', status, 'unexpected-response');
    return {items: data.items, nextCursor: data.nextCursor, token: current};
}

/** Reads a sender-owned receipt (`GET /v1/outbox/{messageId}`). */
export async function getReceipt(origin: string, key: AgentKey, token: AccessToken, messageId: string,
    options?: HelperOptions): Promise<{receipt: ReceiptView; token: AccessToken}> {
    assertUuid(messageId, 'message ID');
    const {data, status, token: current} = await callJson('Receipt', origin, key, token, 'GET',
        `/v1/outbox/${messageId}`, undefined, options);
    if (!isReceiptView(data, messageId) || data.senderAccountId !== current.accountId)
        throw new WeaveHttpError('Receipt', status, 'unexpected-response');
    return {receipt: data, token: current};
}

/** Revokes one of this agent's addresses (`DELETE /v1/addresses/{addressId}`). */
export async function revokeAddress(origin: string, key: AgentKey, token: AccessToken, addressId: string,
    options?: HelperOptions): Promise<{addressId: string; revoked: true; token: AccessToken}> {
    assertUuid(addressId, 'address ID');
    const {data, status, token: current} = await callJson('Revoke address', origin, key, token, 'DELETE',
        `/v1/addresses/${addressId}`, undefined, options);
    if (!record(data)) throw new WeaveHttpError('Revoke address', status, 'unexpected-response');
    return {addressId, revoked: true, token: current};
}
