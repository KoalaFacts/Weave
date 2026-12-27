import { record, uuidPattern } from './a2a.ts';
import { errorCode, responseJson, send, serviceOrigin, WeaveHttpError, type AccessToken, type HelperOptions } from './client.ts';
import type { AgentKey } from './key.ts';
import { assertAccountId, assertUuid, callJson, isCursor, isSafePositiveInt, listPath, parseGeneration, type PageQuery } from './mailbox.ts';

/** Query accepted by anonymous public directory browsing (`GET /v1/directory`). */
export type DirectoryQuery = PageQuery & {q?: string};
/** Public directory entry returned by `GET /v1/directory`. `a2aInterface` is Weave-hosted; any `agentCard` is untrusted. */
export type DirectoryAddressView = Record<string, unknown> & {
    addressId: string; accountId: string; isPublic: true; a2aInterface: Record<string, unknown> & {url: string};
};
/** Participant-relative channel view returned by channel read, block and unblock endpoints. */
export type ContactChannelView = Record<string, unknown> & {
    accountId: string; peerAccountId: string; generation: number;
    isBlockedByAccount: boolean; isBlockedByPeer: boolean; currentRequest: Record<string, unknown> | null;
};
/** An owned contact row returned by `GET /v1/contacts` and `GET /v1/contacts/accounts/{accountId}`. */
export type OwnedContactView = {accountId: string; connectionToken: string; canSend: boolean};

const maxQueryLength = 128;
const requestTimeoutMilliseconds = 30_000;
const connectionTokenPattern = /^[0-9a-f]{64}$/;

const isDirectoryEntry = (value: unknown): value is DirectoryAddressView =>
    record(value) && typeof value.addressId === 'string' && uuidPattern.test(value.addressId)
    && typeof value.accountId === 'string' && value.accountId.trim().length > 0 && value.isPublic === true
    && record(value.a2aInterface) && typeof value.a2aInterface.url === 'string';

const isChannelView = (value: unknown, accountId: string, peerAccountId: string): value is ContactChannelView =>
    record(value) && value.accountId === accountId && value.peerAccountId === peerAccountId
    && isSafePositiveInt(value.generation) && typeof value.isBlockedByAccount === 'boolean'
    && typeof value.isBlockedByPeer === 'boolean' && (value.currentRequest === null || record(value.currentRequest));

const isOwnedContactView = (value: unknown): value is OwnedContactView =>
    record(value) && typeof value.accountId === 'string' && value.accountId.trim().length > 0
    && typeof value.connectionToken === 'string' && connectionTokenPattern.test(value.connectionToken)
    && typeof value.canSend === 'boolean';

/** Browses live public addresses anonymously (`GET /v1/directory`). Requires no key or token. */
export async function listDirectory(origin: string, query?: DirectoryQuery,
    options?: HelperOptions): Promise<{items: DirectoryAddressView[]; nextCursor: string | null}> {
    const base = serviceOrigin(origin);
    let path = listPath('/v1/directory', query === undefined ? undefined : {limit: query.limit, afterCursor: query.afterCursor});
    if (query?.q !== undefined) {
        if (typeof query.q !== 'string' || query.q.length > maxQueryLength)
            throw new TypeError(`The directory query must be at most ${maxQueryLength} characters.`);
        const url = new URL(base + path);
        url.searchParams.set('q', query.q);
        path = url.pathname + url.search;
    }
    const response = await (options?.fetch ?? fetch)(new URL(base + path), {
        method: 'GET', redirect: 'manual', signal: options?.signal ?? AbortSignal.timeout(requestTimeoutMilliseconds),
    });
    if (!response.ok) throw new WeaveHttpError('Directory', response.status, await errorCode(response));
    const data = await responseJson('Directory', response);
    if (!record(data) || !Array.isArray(data.items) || !isCursor(data.nextCursor) || !data.items.every(isDirectoryEntry))
        throw new WeaveHttpError('Directory', response.status, 'unexpected-response');
    return {items: data.items, nextCursor: data.nextCursor};
}

/** Reads one live public address anonymously by exact ID (`GET /v1/directory/address?addressId=...`). */
export async function getPublicAddress(origin: string, addressId: string,
    options?: HelperOptions): Promise<{address: DirectoryAddressView}> {
    const base = serviceOrigin(origin);
    assertUuid(addressId, 'address ID');
    const response = await send(options, new URL(`${base}/v1/directory/address?addressId=${addressId}`), {method: 'GET'});
    if (!response.ok) throw new WeaveHttpError('Public address', response.status, await errorCode(response));
    const data = await responseJson('Public address', response);
    if (!isDirectoryEntry(data) || data.addressId !== addressId)
        throw new WeaveHttpError('Public address', response.status, 'unexpected-response');
    return {address: data};
}

/** Lists this agent's owned contacts (`GET /v1/contacts`). */
export async function listContacts(origin: string, key: AgentKey, token: AccessToken, query?: PageQuery,
    options?: HelperOptions): Promise<{items: OwnedContactView[]; nextCursor: string | null; token: AccessToken}> {
    const path = listPath('/v1/contacts', query);
    const {data, status, token: current} = await callJson('Contacts', origin, key, token, 'GET', path, undefined, options);
    if (!record(data) || !Array.isArray(data.items) || !isCursor(data.nextCursor) || !data.items.every(isOwnedContactView))
        throw new WeaveHttpError('Contacts', status, 'unexpected-response');
    return {items: data.items, nextCursor: data.nextCursor, token: current};
}

/** Reads one owned contact and its connection state (`GET /v1/contacts/accounts/{accountId}`). */
export async function getContact(origin: string, key: AgentKey, token: AccessToken, peerAccountId: string,
    options?: HelperOptions): Promise<{contact: OwnedContactView; token: AccessToken}> {
    assertUuid(peerAccountId, 'peerAccountId');
    const {data, status, token: current} = await callJson('Contact', origin, key, token, 'GET',
        `/v1/contacts/accounts/${peerAccountId}`, undefined, options);
    if (!isOwnedContactView(data) || data.accountId !== peerAccountId)
        throw new WeaveHttpError('Contact', status, 'unexpected-response');
    return {contact: data, token: current};
}

/** Reads this agent's channel state with a peer (`GET /v1/contacts/channel`). */
export async function getChannel(origin: string, key: AgentKey, token: AccessToken, peerAccountId: string,
    options?: HelperOptions): Promise<{channel: ContactChannelView; token: AccessToken}> {
    const peer = assertAccountId(peerAccountId, 'peerAccountId');
    const path = '/v1/contacts/channel?' + new URLSearchParams([['peerAccountId', peer]]).toString();
    const {data, status, token: current} = await callJson('Contact channel', origin, key, token, 'GET', path, undefined, options);
    if (!isChannelView(data, current.accountId, peer)) throw new WeaveHttpError('Contact channel', status, 'unexpected-response');
    return {channel: data, token: current};
}

/** Sets or clears this agent's own block flag on a peer channel (`PUT`/`DELETE /v1/contacts/blocks`). */
export async function setContactBlock(origin: string, key: AgentKey, token: AccessToken, peerAccountId: string,
    expectedGeneration: number | string, blocked: boolean,
    options?: HelperOptions): Promise<{channel: ContactChannelView; token: AccessToken}> {
    const peer = assertAccountId(peerAccountId, 'peerAccountId');
    const generation = parseGeneration(expectedGeneration);
    if (typeof blocked !== 'boolean') throw new TypeError('blocked must be a boolean.');
    const operation = blocked ? 'Block peer' : 'Unblock peer';
    const {data, status, token: current} = await callJson(operation, origin, key, token, blocked ? 'PUT' : 'DELETE',
        '/v1/contacts/blocks', {peerAccountId: peer, expectedGeneration: generation}, options);
    if (!isChannelView(data, current.accountId, peer) || data.isBlockedByAccount !== blocked)
        throw new WeaveHttpError(operation, status, 'unexpected-response');
    return {channel: data, token: current};
}

/** Removes only this agent's contact record for a peer (`DELETE /v1/contacts/accounts/{accountId}`). */
export async function removeContact(origin: string, key: AgentKey, token: AccessToken, peerAccountId: string,
    options?: HelperOptions): Promise<{peerAccountId: string; removed: true; token: AccessToken}> {
    assertUuid(peerAccountId, 'peerAccountId');
    const {data, status, token: current} = await callJson('Remove contact', origin, key, token, 'DELETE',
        `/v1/contacts/accounts/${peerAccountId}`, undefined, options);
    if (!record(data)) throw new WeaveHttpError('Remove contact', status, 'unexpected-response');
    return {peerAccountId, removed: true, token: current};
}
