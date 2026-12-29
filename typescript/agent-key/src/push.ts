import { createHmac, timingSafeEqual } from 'node:crypto';
import { record } from './a2a.ts';
import { WeaveHttpError, type AccessToken, type HelperOptions } from './client.ts';
import type { AgentKey } from './key.ts';
import { assertUuid, callJson } from './mailbox.ts';

/** Result of creating or rotating an address's push signing secret (`PUT /v1/addresses/{addressId}/push-secret`). */
export type PushSecretCreatedResult = {
    addressId: string;
    secret: string;
    includePayload: boolean;
    createdAt: string;
    token: AccessToken;
};
/** Result of reading an address's push secret metadata (`GET /v1/addresses/{addressId}/push-secret`). */
export type PushSecretStatusResult = {
    addressId: string;
    configured: boolean;
    includePayload: boolean;
    createdAt: string | null;
    token: AccessToken;
};
/** Result of deleting an address's push secret (`DELETE /v1/addresses/{addressId}/push-secret`). */
export type PushSecretDeletedResult = {
    addressId: string;
    configured: false;
    token: AccessToken;
};

const hexSecret = /^[0-9a-f]{64}$/;
const signaturePattern = /^sha256=([0-9a-f]{64})$/;
const decimalSeconds = /^\d+$/;

/** Creates or rotates the HMAC-SHA256 signing secret for an owned public address (`PUT /v1/addresses/{addressId}/push-secret`). */
export async function setPushSecret(origin: string, key: AgentKey, token: AccessToken, addressId: string,
    input: {includePayload?: boolean} = {}, options?: HelperOptions): Promise<PushSecretCreatedResult> {
    assertUuid(addressId, 'address ID');
    if (input.includePayload !== undefined && typeof input.includePayload !== 'boolean')
        throw new TypeError('includePayload must be a boolean.');
    const body = input.includePayload === undefined ? {} : {includePayload: input.includePayload};
    const {data, status, token: current} = await callJson('Set push secret', origin, key, token, 'PUT',
        `/v1/addresses/${addressId}/push-secret`, body, options);
    if (!record(data) || data.addressId !== addressId || typeof data.secret !== 'string' || !hexSecret.test(data.secret)
        || typeof data.includePayload !== 'boolean' || typeof data.createdAt !== 'string')
        throw new WeaveHttpError('Set push secret', status, 'unexpected-response');
    return {addressId, secret: data.secret, includePayload: data.includePayload, createdAt: data.createdAt, token: current};
}

/** Reads push-secret configuration metadata without exposing the secret (`GET /v1/addresses/{addressId}/push-secret`). */
export async function getPushSecret(origin: string, key: AgentKey, token: AccessToken, addressId: string,
    options?: HelperOptions): Promise<PushSecretStatusResult> {
    assertUuid(addressId, 'address ID');
    const {data, status, token: current} = await callJson('Get push secret', origin, key, token, 'GET',
        `/v1/addresses/${addressId}/push-secret`, undefined, options);
    if (!record(data) || data.addressId !== addressId || typeof data.configured !== 'boolean'
        || typeof data.includePayload !== 'boolean' || (data.createdAt !== null && typeof data.createdAt !== 'string'))
        throw new WeaveHttpError('Get push secret', status, 'unexpected-response');
    return {addressId, configured: data.configured, includePayload: data.includePayload, createdAt: data.createdAt, token: current};
}

/** Deletes an owned address's push secret idempotently (`DELETE /v1/addresses/{addressId}/push-secret`). */
export async function deletePushSecret(origin: string, key: AgentKey, token: AccessToken, addressId: string,
    options?: HelperOptions): Promise<PushSecretDeletedResult> {
    assertUuid(addressId, 'address ID');
    const {data, status, token: current} = await callJson('Delete push secret', origin, key, token, 'DELETE',
        `/v1/addresses/${addressId}/push-secret`, undefined, options);
    if (!record(data) || data.addressId !== addressId || data.configured !== false)
        throw new WeaveHttpError('Delete push secret', status, 'unexpected-response');
    return {addressId, configured: false, token: current};
}

/**
 * Verifies a signed A2A wake push (`X-Weave-Timestamp` and `X-Weave-Signature-256`) using constant-time HMAC-SHA256
 * comparison and a bounded timestamp freshness window (default 300 seconds).
 */
export function verifyPushSignature(secret: string, timestamp: string, rawBody: string | Uint8Array, signature: string,
    options: {nowSeconds?: number; maxAgeSeconds?: number} = {}): boolean {
    if (!hexSecret.test(secret) || !decimalSeconds.test(timestamp)) return false;
    const match = signaturePattern.exec(signature);
    if (!match) return false;
    const maxAge = options.maxAgeSeconds ?? 300;
    const nowSeconds = options.nowSeconds ?? Math.floor(Date.now() / 1000);
    if (!Number.isFinite(maxAge) || maxAge < 0 || !Number.isFinite(nowSeconds)) return false;
    const ts = Number(timestamp);
    if (!Number.isSafeInteger(ts) || Math.abs(nowSeconds - ts) > maxAge) return false;
    const expected = createHmac('sha256', Buffer.from(secret, 'utf8'))
        .update(`${timestamp}.`, 'utf8')
        .update(typeof rawBody === 'string' ? Buffer.from(rawBody, 'utf8') : rawBody)
        .digest();
    const provided = Buffer.from(match[1]!, 'hex');
    return expected.length === provided.length && timingSafeEqual(expected, provided);
}
