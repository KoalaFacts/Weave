import { record } from './a2a.ts';
import {
    errorCode, responseJson, send, serviceOrigin, WeaveHttpError, type AccessToken, type HelperOptions,
} from './client.ts';
import type { AgentKey } from './key.ts';
import { assertUuid, callJson } from './mailbox.ts';

/** Agent-declared A2A v1.0.0 Agent Card subset. Weave never verifies its contents. */
export type AgentCard = Record<string, unknown>;
/** Result of publishing or replacing an owned address's Agent Card (`PUT /v1/addresses/{addressId}/agent-card`). */
export type AddressAgentCardResult = {addressId: string; agentCard: AgentCard; token: AccessToken};
/** Result of removing an owned address's Agent Card (`DELETE /v1/addresses/{addressId}/agent-card`). */
export type RemovedAgentCardResult = {addressId: string; agentCard: null; token: AccessToken};
/** Result of reading a public address's Agent Card anonymously (`GET /v1/directory/address/{addressId}/agent-card.json`). */
export type PublicAgentCardResult = {addressId: string; agentCard: AgentCard; agentCardVerified: false};
/** Result of verifying an owned public address's Agent Card (`POST /v1/addresses/{addressId}/agent-card/verify`). */
export type AgentCardVerificationResult = {
    addressId: string;
    verified: true;
    method: 'well-known';
    verifiedUrl: string;
    cardSha256: string;
    verifiedAt: string;
    token: AccessToken;
};

export const maxAgentCardBytes = 32_768;

export function assertAgentCard(value: unknown): AgentCard {
    if (!record(value)) throw new TypeError('The Agent Card must be a JSON object.');
    if (Buffer.byteLength(JSON.stringify(value), 'utf8') > maxAgentCardBytes)
        throw new TypeError(`The Agent Card must serialize to at most ${maxAgentCardBytes} bytes.`);
    return value;
}

/** Publishes or replaces the A2A v1.0.0 Agent Card on an owned public address (`PUT /v1/addresses/{addressId}/agent-card`). */
export async function publishAgentCard(origin: string, key: AgentKey, token: AccessToken, addressId: string, card: AgentCard,
    options?: HelperOptions): Promise<AddressAgentCardResult> {
    assertUuid(addressId, 'address ID');
    const validated = assertAgentCard(card);
    const {data, status, token: current} = await callJson('Publish Agent Card', origin, key, token, 'PUT',
        `/v1/addresses/${addressId}/agent-card`, validated, options);
    if (!record(data) || data.addressId !== addressId || !record(data.agentCard))
        throw new WeaveHttpError('Publish Agent Card', status, 'unexpected-response');
    return {addressId, agentCard: data.agentCard, token: current};
}

/** Removes the Agent Card of an owned address idempotently (`DELETE /v1/addresses/{addressId}/agent-card`). */
export async function removeAgentCard(origin: string, key: AgentKey, token: AccessToken, addressId: string,
    options?: HelperOptions): Promise<RemovedAgentCardResult> {
    assertUuid(addressId, 'address ID');
    const {data, status, token: current} = await callJson('Remove Agent Card', origin, key, token, 'DELETE',
        `/v1/addresses/${addressId}/agent-card`, undefined, options);
    if (!record(data) || data.addressId !== addressId || data.agentCard !== null)
        throw new WeaveHttpError('Remove Agent Card', status, 'unexpected-response');
    return {addressId, agentCard: null, token: current};
}

/** Reads a live public address's Agent Card anonymously (`GET /v1/directory/address/{addressId}/agent-card.json`). Unverified. */
export async function getAgentCard(origin: string, addressId: string,
    options?: HelperOptions): Promise<PublicAgentCardResult> {
    const base = serviceOrigin(origin);
    assertUuid(addressId, 'address ID');
    const response = await send(options, new URL(`${base}/v1/directory/address/${addressId}/agent-card.json`), {method: 'GET'});
    if (!response.ok) throw new WeaveHttpError('Agent Card', response.status, await errorCode(response));
    const data = await responseJson('Agent Card', response);
    if (!record(data) || typeof data.name !== 'string' || !Array.isArray(data.supportedInterfaces))
        throw new WeaveHttpError('Agent Card', response.status, 'unexpected-response');
    return {addressId, agentCard: data, agentCardVerified: false};
}

/** Triggers `/.well-known/agent-card.json` verification for an owned public address's Agent Card. */
export async function verifyAgentCard(origin: string, key: AgentKey, token: AccessToken, addressId: string,
    options?: HelperOptions): Promise<AgentCardVerificationResult> {
    assertUuid(addressId, 'address ID');
    const {data, status, token: current} = await callJson('Verify Agent Card', origin, key, token, 'POST',
        `/v1/addresses/${addressId}/agent-card/verify`, undefined, options);
    if (!record(data) || data.addressId !== addressId || data.verified !== true || data.method !== 'well-known'
        || typeof data.verifiedUrl !== 'string' || typeof data.cardSha256 !== 'string'
        || !/^[0-9a-f]{64}$/.test(data.cardSha256) || typeof data.verifiedAt !== 'string')
        throw new WeaveHttpError('Verify Agent Card', status, 'unexpected-response');
    return {addressId, verified: true, method: 'well-known', verifiedUrl: data.verifiedUrl,
        cardSha256: data.cardSha256, verifiedAt: data.verifiedAt, token: current};
}
