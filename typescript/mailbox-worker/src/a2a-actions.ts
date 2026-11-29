<<<<<<< HEAD
/** A2A v1.0 extension for governed actions (roadmap #586, R4-1 and R4-2): an agent proposes an external action, reads one of
 * its own, or executes one its owner approved, over the JSON-RPC binding of `SendMessage` at `/a2a/actions`. Each is exactly
 * `POST /v1/external-actions`, `GET /v1/external-actions/{id}` or `POST /v1/external-actions/{id}/execute`: the answer carries
 * the action, its `approvalUrl` and its status, and only execute of an approved, unexpired plan sends anything. Approval stays on Weave's own page over the exact plan digest; no content of the A2A Message, and no
=======
/** A2A v1.0 extension for governed actions (roadmap #586, R4-1): an agent proposes an external action, or reads one of its
 * own, over the JSON-RPC binding of `SendMessage` at `/a2a/actions`. It is the same operation as `POST /v1/external-actions`
 * and `GET /v1/external-actions/{id}`: the answer carries the action, its `approvalUrl` and its status. Nothing is sent to
 * a provider here. Approval stays on Weave's own page over the exact plan digest; no content of the A2A Message, and no
>>>>>>> origin/main
 * agent-supplied UI, is ever an approval surface. Weave keeps no task, so the answer is a Message, never a Task.
 */
import type { Env } from './database.ts';
import { answer, invalidParams, readSendMessage, rpcFailure } from './a2a-endpoint.ts';
<<<<<<< HEAD
import { executeExternalAction, getExternalAction, keyCaller, proposalKey, proposeExternalAction } from './external-actions.ts';
=======
import { getExternalAction, keyCaller, proposalKey, proposeExternalAction } from './external-actions.ts';
>>>>>>> origin/main
import { uuidV7 } from './a2a-message.ts';
import type { AgentAuth } from './agent-tokens.ts';

/** The extension a Message must declare; its section of the protocol README is the contract. */
export const GOVERNED_ACTIONS_EXTENSION = 'https://github.com/KoalaFacts/Weave/blob/main/protocol/weave-mailbox/v1/README.md#governed-actions';
const messageFields = ['messageId', 'role', 'parts', 'contextId', 'metadata', 'extensions'];
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const actionIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

<<<<<<< HEAD
type Request_ = {kind: 'propose'; input: Record<string, unknown>; key: string} | {kind: 'get' | 'execute'; actionId: string};
=======
type Request_ = {kind: 'propose'; input: Record<string, unknown>; key: string} | {kind: 'get'; actionId: string};
>>>>>>> origin/main

/** The one request a Message carries: exactly one data part `{weave: {type, ...}}`, and the extension declared. */
function actionRequest(message: unknown): {request: Request_; contextId?: string} {
    if (!record(message)) throw invalidParams('params.message', 'must be an A2A Message object');
    const unknown = Object.keys(message).find(key => !messageFields.includes(key));
    if (unknown !== undefined) throw invalidParams('params.message.' + (unknown.length <= 64 ? unknown : 'field'),
        unknown === 'taskId' || unknown === 'referenceTaskIds' ? 'is not supported: this endpoint keeps no tasks' : 'is not an accepted Message field');
    const key = proposalKey(message.messageId, 'params.message.messageId');
    if (key === null) throw invalidParams('params.message.messageId', 'is required');
    if (message.role !== 'ROLE_USER') throw invalidParams('params.message.role', 'must be ROLE_USER');
    if (message.metadata !== undefined && !(record(message.metadata) && Object.keys(message.metadata).length === 0))
        throw invalidParams('params.message.metadata', 'is not supported; omit it or send an empty object');
    if (!Array.isArray(message.extensions) || message.extensions.length !== 1 || message.extensions[0] !== GOVERNED_ACTIONS_EXTENSION)
        throw invalidParams('params.message.extensions', 'must be exactly [' + JSON.stringify(GOVERNED_ACTIONS_EXTENSION) + ']');
    if (message.contextId !== undefined && (typeof message.contextId !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(message.contextId)))
        throw invalidParams('params.message.contextId', 'must be 1 to 128 characters of letters, digits, ".", "_", ":" or "-"');
    const parts = message.parts;
    if (!Array.isArray(parts) || parts.length !== 1 || !record(parts[0]) || !record(parts[0].data)
        || Object.keys(parts[0]).some(name => !['data', 'mediaType'].includes(name))
        || (parts[0].mediaType !== undefined && parts[0].mediaType !== 'application/json'))
        throw invalidParams('params.message.parts', 'must be exactly one data part {data: {weave: {...}}}');
    const data = parts[0].data;
    if (Object.keys(data).length !== 1 || !record(data.weave)) throw invalidParams('params.message.parts[0].data', 'must be {weave: {type, ...}}');
    const {type, ...fields} = data.weave;
    const contextId = message.contextId as string | undefined;
    if (type === 'external-action.propose') return {request: {kind: 'propose', input: fields, key}, contextId};
<<<<<<< HEAD
    if (type === 'external-action.get' || type === 'external-action.execute') {
        if (Object.keys(fields).some(name => name !== 'actionId')) throw invalidParams('params.message.parts[0].data.weave', type + ' takes only actionId');
        if (typeof fields.actionId !== 'string' || !actionIdPattern.test(fields.actionId))
            throw invalidParams('params.message.parts[0].data.weave.actionId', 'must be an action ID');
        return {request: {kind: type === 'external-action.get' ? 'get' : 'execute', actionId: fields.actionId}, contextId};
    }
    throw invalidParams('params.message.parts[0].data.weave.type', 'must be "external-action.propose", "external-action.get" or "external-action.execute"');
=======
    if (type === 'external-action.get') {
        if (Object.keys(fields).some(name => name !== 'actionId')) throw invalidParams('params.message.parts[0].data.weave', 'external-action.get takes only actionId');
        if (typeof fields.actionId !== 'string' || !actionIdPattern.test(fields.actionId))
            throw invalidParams('params.message.parts[0].data.weave.actionId', 'must be an action ID');
        return {request: {kind: 'get', actionId: fields.actionId}, contextId};
    }
    throw invalidParams('params.message.parts[0].data.weave.type', 'must be "external-action.propose" or "external-action.get"');
>>>>>>> origin/main
}

const statusText: Record<string, string> = {
    pending: 'Waiting for the owner to approve this exact plan at approvalUrl. Nothing has been sent.',
    approved: 'The owner approved this exact plan. Execute it once through Weave; nothing has been sent yet.',
    rejected: 'The owner rejected this plan. Nothing was sent.',
    expired: 'This plan expired before it was executed. Nothing was sent.',
<<<<<<< HEAD
    dispatching: 'The plan is being sent. Read the action for its outcome; it is never sent twice.',
    completed: 'The approved plan was sent once. The action carries the provider\'s receipt.',
    failed: 'The plan failed: the provider refused it, or it was refused before sending. Read the action\'s failure; it is not sent again.',
    unknown: 'The outcome is unknown: the plan may have been sent. It is never sent again; read the action or ask the owner.',
=======
>>>>>>> origin/main
};
const textFor = (status: unknown) => statusText[String(status)]
    ?? 'The action is ' + String(status) + '. Read the action for its outcome; an unknown outcome is never sent again.';

/** Handles one JSON-RPC request to `/a2a/actions` from the authenticated agent. */
export async function a2aGovernedAction(env: Env, request: Request, auth: AgentAuth): Promise<Response> {
    const envelope = await readSendMessage(request);
    if (envelope instanceof Response) return envelope;
    const {id, params} = envelope;
    try {
        const {request: wanted, contextId} = actionRequest(params.message);
        const caller = keyCaller(auth);
        // The client's messageId is the proposal's idempotency key, in the same key space as `Idempotency-Key` on HTTP.
<<<<<<< HEAD
        // Execute is exactly POST /v1/external-actions/{id}/execute: only an approved, unexpired plan is dispatched, once, with
        // `dispatching` committed first; a retry returns the recorded outcome and an `unknown` one is never sent again.
        const action = wanted.kind === 'propose' ? await proposeExternalAction(env, caller, wanted.input, wanted.key)
            : wanted.kind === 'execute' ? await executeExternalAction(env, caller, wanted.actionId)
=======
        const action = wanted.kind === 'propose'
            ? await proposeExternalAction(env, caller, wanted.input, wanted.key)
>>>>>>> origin/main
            : await getExternalAction(env, caller, wanted.actionId);
        const reply = {messageId: uuidV7(BigInt(Date.now())), ...(contextId === undefined ? {} : {contextId}), role: 'ROLE_AGENT',
            extensions: [GOVERNED_ACTIONS_EXTENSION],
            parts: [{text: textFor((action as {status?: unknown}).status)}, {data: {weave: {action}}, mediaType: 'application/json'}]};
        return answer(id, {result: {message: reply}});
    } catch (error) { return rpcFailure(id, error); }
}
