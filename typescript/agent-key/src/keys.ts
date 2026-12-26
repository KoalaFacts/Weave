import { record, uuidPattern } from './a2a.ts';
import {
    dpopProof, errorCode, fetchWithKey, RateLimitedError, responseJson, send, serviceOrigin, WeaveHttpError,
    type AccessToken, type HelperOptions,
} from './client.ts';
import { signJws, type AgentKey } from './key.ts';
import { assertAccountId, callJson } from './mailbox.ts';

/** Summary of a live agent key returned by `GET /v1/keys`, `POST /v1/keys` (200) and `POST /v1/key-requests`. */
export type AgentKeySummary = {
    kid: string; label: string | null; createdAt: string; lastUsedAt: string | null; coolingUntil: string | null;
};
/** Statuses of an owned-agent key request created by `POST /v1/keys` (202). */
export type KeyRequestStatus = 'pending' | 'confirmed' | 'rejected' | 'expired';
/** Pending or decided key request returned by `POST /v1/keys` (202) for a human-owned agent. */
export type KeyRequestView = {
    requestId: string; agentId: string; kid: string; label: string | null; endorsedBy: string;
    status: KeyRequestStatus; createdAt: string; expiresAt: string; decidedAt: string | null;
};
/** Optional label for adding or recovering a key (1 to 64 characters). */
export type AddKeyInput = {label?: string};
/** Outcome of `POST /v1/keys`: `added` (200) on an ownerless agent or retry of a live key, `pending` (202) on an owned agent. */
export type AddKeyResult =
    | {status: 'added'; key: AgentKeySummary; token: AccessToken}
    | {status: 'pending'; request: KeyRequestView; token: AccessToken};
/** Outcome of `DELETE /v1/keys/{kid}`. */
export type RevokeKeyResult = {kid: string; revokedAt: string; token: AccessToken};

const kidPattern = /^[A-Za-z0-9_-]{43}$/;
const recoveryCodePattern = /^[A-Za-z0-9_-]{43}$/;
const maxLabelLength = 64;
const keyRequestStatuses = new Set<KeyRequestStatus>(['pending', 'confirmed', 'rejected', 'expired']);

export function assertKid(value: string, label = 'key ID'): string {
    if (typeof value !== 'string' || !kidPattern.test(value))
        throw new TypeError(`The ${label} must be a 43-character base64url thumbprint.`);
    return value;
}

export function assertKeyLabel(value: string): string {
    if (typeof value !== 'string' || value.length === 0 || value.length > maxLabelLength || value.trim().length === 0)
        throw new TypeError(`The key label must be 1 to ${maxLabelLength} non-blank characters.`);
    return value;
}

export function assertRecoveryCode(value: string): string {
    if (typeof value !== 'string' || !recoveryCodePattern.test(value))
        throw new TypeError('The recovery code must be a 43-character base64url code.');
    return value;
}

const isKeySummary = (value: unknown): value is AgentKeySummary =>
    record(value) && typeof value.kid === 'string' && kidPattern.test(value.kid)
    && (value.label === null || typeof value.label === 'string')
    && typeof value.createdAt === 'string'
    && (value.lastUsedAt === null || typeof value.lastUsedAt === 'string')
    && (value.coolingUntil === null || typeof value.coolingUntil === 'string');

const isKeyRequestView = (value: unknown, accountId: string, kid: string, endorsedBy: string): value is KeyRequestView =>
    record(value) && typeof value.requestId === 'string' && uuidPattern.test(value.requestId)
    && value.agentId === accountId && value.kid === kid && value.endorsedBy === endorsedBy
    && (value.label === null || typeof value.label === 'string')
    && typeof value.status === 'string' && keyRequestStatuses.has(value.status as KeyRequestStatus)
    && typeof value.createdAt === 'string' && typeof value.expiresAt === 'string'
    && (value.decidedAt === null || typeof value.decidedAt === 'string');

/** Lists this agent's live keys, oldest first (`GET /v1/keys`). */
export async function listKeys(origin: string, key: AgentKey, token: AccessToken,
    options?: HelperOptions): Promise<{items: AgentKeySummary[]; token: AccessToken}> {
    const {data, status, token: current} = await callJson('Key list', origin, key, token, 'GET', '/v1/keys', undefined, options);
    if (!record(data) || !Array.isArray(data.items) || !data.items.every(isKeySummary))
        throw new WeaveHttpError('Key list', status, 'unexpected-response');
    return {items: data.items, token: current};
}

/**
 * Adds a backup key (`POST /v1/keys`): `newKey` signs a possession proof and `key` endorses its thumbprint.
 * On an ownerless agent the new key is added immediately (200) with a 24 h cooling period; on a human-owned agent it becomes
 * a pending key request (202) that the owner confirms on Weave's `/account` page.
 */
export async function addKey(origin: string, key: AgentKey, token: AccessToken, newKey: AgentKey,
    input: AddKeyInput = {}, options?: HelperOptions): Promise<AddKeyResult> {
    const base = serviceOrigin(origin);
    if (input.label !== undefined) assertKeyLabel(input.label);
    const audience = base + '/v1/keys';
    const iat = Math.floor((options?.now ?? Date.now)() / 1000);
    const proof = await signJws(newKey, {typ: 'weave-key-proof+jwt', jwk: newKey.publicJwk}, {aud: audience, sub: token.accountId, iat});
    const endorsement = await signJws(key, {typ: 'weave-key-endorsement+jwt', kid: key.kid},
        {aud: audience, sub: token.accountId, iat, newKid: newKey.kid});
    const body = {proof, endorsement, ...(input.label === undefined ? {} : {label: input.label})};
    const {response, token: current} = await fetchWithKey(origin, key, token, 'POST', '/v1/keys', body, options);
    if (!response.ok) throw new WeaveHttpError('Add key', response.status, await errorCode(response));
    const data = await responseJson('Add key', response);
    if (response.status === 200) {
        if (!isKeySummary(data) || data.kid !== newKey.kid) throw new WeaveHttpError('Add key', response.status, 'unexpected-response');
        return {status: 'added', key: data, token: current};
    }
    if (response.status === 202) {
        if (!isKeyRequestView(data, current.accountId, newKey.kid, key.kid))
            throw new WeaveHttpError('Add key', response.status, 'unexpected-response');
        return {status: 'pending', request: data, token: current};
    }
    throw new WeaveHttpError('Add key', response.status, 'unexpected-response');
}

/** Revokes one of this agent's keys (`DELETE /v1/keys/{kid}`). */
export async function revokeKey(origin: string, key: AgentKey, token: AccessToken, kid: string,
    options?: HelperOptions): Promise<RevokeKeyResult> {
    assertKid(kid, 'key ID');
    const {data, status, token: current} = await callJson('Revoke key', origin, key, token, 'DELETE', `/v1/keys/${kid}`, undefined, options);
    if (!record(data) || data.kid !== kid || typeof data.revokedAt !== 'string')
        throw new WeaveHttpError('Revoke key', status, 'unexpected-response');
    return {kid: data.kid, revokedAt: data.revokedAt, token: current};
}

/**
 * Redeems a single-use owner-issued recovery code (`POST /v1/key-requests`) with a DPoP proof signed by `newKey` and no
 * `Authorization` header. Never retries on 401 or 429 because a lost 200 spends the code.
 */
export async function redeemRecoveryCode(origin: string, newKey: AgentKey, accountId: string, code: string,
    input: AddKeyInput = {}, options?: HelperOptions): Promise<{key: AgentKeySummary}> {
    const url = new URL(serviceOrigin(origin) + '/v1/key-requests');
    const agentId = assertAccountId(accountId, 'accountId');
    assertRecoveryCode(code);
    if (input.label !== undefined) assertKeyLabel(input.label);
    const body = {agentId, code, ...(input.label === undefined ? {} : {label: input.label})};
    const response = await send(options, url, {
        method: 'POST',
        headers: {'Content-Type': 'application/json', DPoP: await dpopProof(newKey, 'POST', url, undefined, options)},
        body: JSON.stringify(body),
    });
    const retryAfter = /^\d{1,6}$/.exec(response.headers.get('Retry-After') ?? '')?.[0];
    if (response.status === 429 && retryAfter !== undefined)
        throw new RateLimitedError('Key recovery', await errorCode(response), Number(retryAfter));
    if (!response.ok) throw new WeaveHttpError('Key recovery', response.status, await errorCode(response));
    const data = await responseJson('Key recovery', response);
    if (!isKeySummary(data) || data.kid !== newKey.kid) throw new WeaveHttpError('Key recovery', response.status, 'unexpected-response');
    return {key: data};
}
