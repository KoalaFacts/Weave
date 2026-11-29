import { record, retryKey, sendMessageRpc, uuidPattern, weaveData } from './a2a.ts';
import { WeaveHttpError, type AccessToken, type HelperOptions } from './client.ts';
import type { AgentKey } from './key.ts';

/** The A2A extension a governed-action Message declares (roadmap #586 R4); its section of the protocol README is the contract. */
export const GOVERNED_ACTIONS_EXTENSION = 'https://github.com/KoalaFacts/Weave/blob/main/protocol/weave-mailbox/v1/README.md#governed-actions';

/** Weave's view of one external action, the same object `GET /v1/external-actions/{id}` returns. `approvalUrl` is where the
 * owner approves this exact plan; nothing the agent sends can approve it. */
export type ExternalAction = Record<string, unknown> & {actionId: string; status: string; approvalUrl: string | null};
/** A proposal: the owner-connected credential, the operation and its content. `messageId` is the retry key (a new UUID when
 * omitted; repeat it after an unknown outcome so the same plan comes back), `contextId` an optional A2A context. */
export type A2aProposal = {credentialRef: string; operation: string; content: string; messageId?: string; contextId?: string};
/** The action as Weave answered and the access token to keep using. */
export type A2aActionResult = {action: ExternalAction; token: AccessToken};

const path = '/a2a/actions';

async function call(operation: string, origin: string, key: AgentKey, token: AccessToken, messageId: string, weave: Record<string, unknown>,
    contextId: string | undefined, options: HelperOptions | undefined): Promise<A2aActionResult> {
    const message = {messageId, role: 'ROLE_USER', extensions: [GOVERNED_ACTIONS_EXTENSION], parts: [{data: {weave}}],
        ...(contextId === undefined ? {} : {contextId})};
    const {result, token: current} = await sendMessageRpc(operation, origin, key, token, path, message, options);
    const action = weaveData(result)?.action;
    if (!record(action) || typeof action.actionId !== 'string' || !uuidPattern.test(action.actionId) || typeof action.status !== 'string'
        || !(action.approvalUrl === null || typeof action.approvalUrl === 'string'))
        throw new WeaveHttpError(operation, 200, 'unexpected-response');
    if ('actionId' in weave && action.actionId !== weave.actionId) throw new WeaveHttpError(operation, 200, 'unexpected-response');
    return {action: action as ExternalAction, token: current};
}

function actionId(value: string): string {
    if (!uuidPattern.test(value)) throw new TypeError('The action ID must be a lowercase UUID.');
    return value;
}

/**
 * Proposes an external action over A2A (`external-action.propose` at `POST /a2a/actions`), exactly `POST /v1/external-actions`
 * with `messageId` as its Idempotency-Key. The answer is a pending plan with its `approvalUrl`; nothing is sent to the provider.
 */
export async function proposeA2aAction(origin: string, key: AgentKey, token: AccessToken, proposal: A2aProposal,
    options?: HelperOptions): Promise<A2aActionResult & {messageId: string}> {
    const messageId = retryKey(proposal.messageId);
    const {credentialRef, operation, content} = proposal;
    if (typeof credentialRef !== 'string' || credentialRef === '' || typeof operation !== 'string' || operation === '')
        throw new TypeError('The proposal needs a credentialRef and an operation.');
    if (typeof content !== 'string' || content.trim() === '') throw new TypeError('The proposal content must be non-blank text.');
    const result = await call('A2A external-action.propose', origin, key, token, messageId,
        {type: 'external-action.propose', credentialRef, operation, content}, proposal.contextId, options);
    return {...result, messageId};
}

/** Reads one of the agent's own actions over A2A (`external-action.get`), exactly `GET /v1/external-actions/{id}`. */
export async function getA2aAction(origin: string, key: AgentKey, token: AccessToken, id: string, options?: HelperOptions): Promise<A2aActionResult> {
    return call('A2A external-action.get', origin, key, token, crypto.randomUUID(), {type: 'external-action.get', actionId: actionId(id)}, undefined, options);
}

/**
 * Executes an action over A2A (`external-action.execute`), exactly `POST /v1/external-actions/{id}/execute`: only a plan the owner
 * approved and that has not expired is sent, once. A pending plan comes back pending with nothing sent; a repeat returns the
 * recorded outcome, and an `unknown` outcome is never sent again, so repeating this call is safe.
 */
export async function executeA2aAction(origin: string, key: AgentKey, token: AccessToken, id: string, options?: HelperOptions): Promise<A2aActionResult> {
    return call('A2A external-action.execute', origin, key, token, crypto.randomUUID(), {type: 'external-action.execute', actionId: actionId(id)}, undefined, options);
}
