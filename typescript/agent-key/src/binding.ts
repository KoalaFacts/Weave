import { errorCode, fetchWithKey, responseJson, serviceOrigin, WeaveHttpError, type AccessToken, type HelperOptions } from './client.ts';
import { signJws, type AgentKey } from './key.ts';

/** A binding request as `POST /v1/binding-requests` answers it; `status` is `pending` until the human decides on Weave's own page. */
export type BindingRequest = {requestId: string; agentId: string; human: string; status: string; createdAt: string; expiresAt: string};
export type BindingRequestResult = {request: BindingRequest; token: AccessToken};

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const githubHuman = /^github:[1-9][0-9]{0,19}$/;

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
