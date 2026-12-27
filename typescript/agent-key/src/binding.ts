import { record } from './a2a.ts';
import { errorCode, fetchWithKey, responseJson, serviceOrigin, WeaveHttpError, type AccessToken, type HelperOptions } from './client.ts';
import { signJws, type AgentKey } from './key.ts';
import { assertUuid, callJson } from './mailbox.ts';

/** A binding request as `POST /v1/binding-requests` answers it; `status` is `pending` until the human decides on Weave's own page. */
export type BindingRequest = {requestId: string; agentId: string; human: string; status: string; createdAt: string; expiresAt: string};
export type BindingRequestResult = {request: BindingRequest; token: AccessToken};
export type BindingStatus = 'pending' | 'confirmed' | 'rejected' | 'cancelled' | 'expired';
/** A binding request as `GET` or `DELETE /v1/binding-requests/{requestId}` answers it. */
export type BindingRequestDetail = BindingRequest & {kid: string; status: BindingStatus; decidedAt: string | null};
export type BindingRequestDetailResult = {request: BindingRequestDetail; token: AccessToken};

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const githubHuman = /^github:[1-9][0-9]{0,19}$/;
const bindingStatuses = new Set<BindingStatus>(['pending', 'confirmed', 'rejected', 'cancelled', 'expired']);
const kidPattern = /^[A-Za-z0-9_-]{43}$/;

function parseBindingDetail(operation: string, status: number, view: unknown, accountId: string, requestId: string): BindingRequestDetail {
    if (!record(view) || view.requestId !== requestId || view.agentId !== accountId
        || typeof view.human !== 'string' || !githubHuman.test(view.human)
        || typeof view.kid !== 'string' || !kidPattern.test(view.kid)
        || typeof view.status !== 'string' || !bindingStatuses.has(view.status as BindingStatus)
        || typeof view.createdAt !== 'string' || typeof view.expiresAt !== 'string'
        || !(view.decidedAt === null || typeof view.decidedAt === 'string'))
        throw new WeaveHttpError(operation, status, 'unexpected-response');
    return {requestId, agentId: accountId, human: view.human, kid: view.kid, status: view.status as BindingStatus,
        createdAt: view.createdAt, expiresAt: view.expiresAt, decidedAt: view.decidedAt};
}

/**
 * Asks a human to own this agent: `POST /v1/binding-requests` with a JWS signed by the key of the current access token. The human
 * confirms only on Weave's own page; this call never binds. Repeating it for the same human returns the same pending request, and
 * the server never says whether that human exists. `human` is `github:<numeric GitHub user ID>`.
 */
export async function requestBinding(origin: string, key: AgentKey, token: AccessToken, human: string, options?: HelperOptions): Promise<BindingRequestResult> {
    if (!githubHuman.test(human)) throw new TypeError('The human must be github:<numeric GitHub user ID>.');
    const audience = serviceOrigin(origin) + '/v1/binding-requests';
    const now = Math.floor((options?.now ?? Date.now)() / 1000);
    const request = await signJws(key, {typ: 'weave-binding-request+jwt', kid: key.kid}, {aud: audience, sub: token.accountId, iat: now, human});
    const {response, token: current} = await fetchWithKey(origin, key, token, 'POST', '/v1/binding-requests', {request}, options);
    if (!response.ok) throw new WeaveHttpError('Binding request', response.status, await errorCode(response));
    const view = await responseJson('Binding request', response) as Record<string, unknown> | null;
    if (typeof view !== 'object' || view === null || typeof view.requestId !== 'string' || !uuid.test(view.requestId)
        || view.agentId !== current.accountId || view.human !== human || typeof view.status !== 'string'
        || typeof view.createdAt !== 'string' || typeof view.expiresAt !== 'string')
        throw new WeaveHttpError('Binding request', response.status, 'unexpected-response');
    return {request: {requestId: view.requestId, agentId: view.agentId, human, status: view.status, createdAt: view.createdAt, expiresAt: view.expiresAt},
        token: current};
}

/** Reads this agent's binding request (`GET /v1/binding-requests/{requestId}`). */
export async function getBindingRequest(origin: string, key: AgentKey, token: AccessToken, requestId: string,
    options?: HelperOptions): Promise<BindingRequestDetailResult> {
    assertUuid(requestId, 'request ID');
    const {data, status, token: current} = await callJson('Binding request', origin, key, token, 'GET',
        `/v1/binding-requests/${requestId}`, undefined, options);
    return {request: parseBindingDetail('Binding request', status, data, current.accountId, requestId), token: current};
}

/** Cancels a live pending binding request (`DELETE /v1/binding-requests/{requestId}`). Any other state is returned unchanged. */
export async function cancelBindingRequest(origin: string, key: AgentKey, token: AccessToken, requestId: string,
    options?: HelperOptions): Promise<BindingRequestDetailResult> {
    assertUuid(requestId, 'request ID');
    const {data, status, token: current} = await callJson('Cancel binding request', origin, key, token, 'DELETE',
        `/v1/binding-requests/${requestId}`, undefined, options);
    return {request: parseBindingDetail('Cancel binding request', status, data, current.accountId, requestId), token: current};
}
