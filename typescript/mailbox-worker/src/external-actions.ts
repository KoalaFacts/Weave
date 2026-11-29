/**
 * Governed external actions: an owned agent proposes one effect (for example a post) through one of its credentials, the
 * agent's human owner approves that exact plan, and the agent then executes it at most once. The plan digest binds the
 * provider and its contract revision, the operation and full content, the credential reference and revision, and the
 * provider-verified target account. Any change after approval refuses dispatch; an unrecorded outcome is never retried.
 */
import * as schema from './schema.ts';
import type { AgentAuth } from './agent-tokens.ts';
import { findKey } from './agent-keys.ts';
import { base64url } from './jose.ts';
import { apiInstant, apiTime, exactInt64, nowUtc } from './time.ts';
import { atomic, type Env, type Transaction } from './database.ts';
import { writesRefused } from './humans.ts';
import { credentialRefPattern, type OwnerDecision, type OwnerHuman } from './owner-actions.ts';
import { provider as findProvider } from './external-providers.ts';
import { maxReplyContent } from './resend-provider.ts';
import { openSecret } from './credential-vault.ts';
import { openMedia, readMediaRecord } from './external-media.ts';
import { Problem, fail, hash, invalidField, object } from './wire.ts';
import { readPublication, trackPublication, type PublicationView } from './external-publications.ts';
import { stageWebhookDeliveries } from './app-webhooks.ts';

export const actionLifetimeTicks = 36_000_000_000n; // 1 h to approve and execute
export const pendingActionsPerAgent = 20;
/** The oldest pending actions the owner page lists, across all of one human's agents. */
/** How many of the human's agents' pending actions the owner page shows, oldest first; the rest wait for their own page or a later visit. */
export const pendingActionsShownToOwner = 200;
export const maxContentLength = 8000;
/** No provider takes longer content than this; it bounds the request before any provider is known. */
const maxAnyContentLength = maxReplyContent;

export type ActionStatus = 'pending' | 'approved' | 'rejected' | 'dispatching' | 'completed' | 'failed' | 'unknown';
export type ExternalActionView = {actionId: string; provider: string; operation: string; content: string; credentialRef: string;
    credentialRevision: string; targetAccount: string; status: ActionStatus | 'expired'; createdAt: string; expiresAt: string;
    decidedAt: string | null; dispatchedAt: string | null; completedAt: string | null; receipt: string | null; failure: string | null;
    /** What the provider later reported about a completed effect it finishes after dispatch; null when not tracked. */
    publication: PublicationView | null;
    /** The page where the owner decides this pending action; null once it is decided or expired, or without a first-party authorization server. */
    approvalUrl: string | null;
    /** The platform's own https address of a completed post when its receipt alone determines it (see `postUrlOf`); else null. */
    postUrl: string | null;
    /** What the owner recorded finding on the platform for this `unknown` action on Weave's action page; null for any other status or while none is recorded. */
    settlement: ActionSettlement | null};
/** The owner's record, made once on Weave's action page, of what became of an action whose outcome is `unknown`; the action stays `unknown` and is never sent again. */
export type ActionSettlement = {finding: SettlementFinding; postUrl: string | null; settledAt: string};
/** What the owner page shows for a pending action; `planDigest` is what the owner confirms. */
export type OwnerExternalAction = {actionId: string; agentId: string; agentDisplayName: string | null; provider: string; operation: string; content: string;
    credentialRef: string; credentialRevision: string; targetAccount: string; targetDisplay: string; planDigest: string; createdAt: string; expiresAt: string;
    /** Files the content names, for the owner page to preview through ownerActionMedia. */
    media: {mediaId: string; contentType: string}[];
    /** The credential was revoked, reconnected or re-pointed since the proposal: the owner's confirm answers `account-changed`, so only rejecting remains. */
    accountChanged: boolean};

type Row = {action_id: string; account_id: string; provider: string; contract_revision: string; operation: string; content: string;
    credential_ref: string; credential_revision: string; target_account: string; plan_digest: string; status: string; created_at: string;
    expires_at: string; decided_at: string | null; decided_by: string | null; dispatched_at: string | null; completed_at: string | null;
    receipt: string | null; failure: string | null;
    /** The owner's settlement (`external_action_settlements`), read with the row; all null while none is recorded. */
    s_finding: SettlementFinding | null; s_post_url: string | null; s_settled_at: string | null};
type Credential = {provider: string; revision: string; target_account: string; target_display: string; revoked_at: string | null; secret: ArrayBuffer | number[] | null};

const statuses = new Set<string>(['pending', 'approved', 'rejected', 'dispatching', 'completed', 'failed', 'unknown']);
const proposalKeyPattern = /^[A-Za-z0-9._:-]{1,128}$/;

/** An agent's optional proposal key, from the Idempotency-Key header or the MCP idempotencyKey argument; null when absent. */
export function proposalKey(value: unknown, field: string): string | null {
    if (value === undefined || value === null) return null;
    if (typeof value !== 'string' || !proposalKeyPattern.test(value)) invalidField(field, 'must be 1 to 128 characters of letters, digits, ".", "_", ":" or "-"');
    return value;
}
const columns = `action_id,account_id,provider,contract_revision,operation,content,credential_ref,credential_revision,target_account,plan_digest,status,
    CAST(created_at AS TEXT) created_at,CAST(expires_at AS TEXT) expires_at,CAST(decided_at AS TEXT) decided_at,decided_by,
    CAST(dispatched_at AS TEXT) dispatched_at,CAST(completed_at AS TEXT) completed_at,receipt,failure,
    ${[['finding', 's_finding'], ['post_url', 's_post_url'], ['CAST(settled_at AS TEXT)', 's_settled_at']].map(([value, name]) =>
        `(SELECT ${value} FROM external_action_settlements s WHERE s.action_id=external_actions.action_id) ${name}`).join(',')}`;

function conflict(reason: string): never { throw new Problem(409, 'conflict', undefined, {field: 'action', reason}); }

/** The plan the owner approves: every field whose change would make it a different effect. */
export async function planDigest(row: Pick<Row, 'action_id' | 'account_id' | 'provider' | 'contract_revision' | 'operation' | 'content'
    | 'credential_ref' | 'credential_revision' | 'target_account' | 'expires_at'>): Promise<string> {
    const text = JSON.stringify(['weave-external-action-v1', row.action_id, row.account_id, row.provider, row.contract_revision, row.operation,
        row.content, row.credential_ref, row.credential_revision, row.target_account, row.expires_at]);
    return base64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))));
}

/**
 * The origin of the first-party authorization server, which hosts the owner's page for one action; null when the
 * deployment has no OAuth Service Binding.
 */
export function approvalOrigin(env: Pick<Env, 'AUTH_SERVER' | 'OAUTH_ISSUER'>): string | null {
    if (env.AUTH_SERVER === undefined || !env.OAUTH_ISSUER || !URL.canParse(env.OAUTH_ISSUER)) return null;
    const issuer = new URL(env.OAUTH_ISSUER);
    return issuer.protocol === 'https:' ? issuer.origin : null;
}

/** The status an agent sees: a pending or approved plan past its expiry reads as expired. */
export function effectiveStatus(stored: string, expiresAt: string, now: bigint): ActionStatus | 'expired' {
    // Only these statuses are written; anything else is storage corruption.
    if (!statuses.has(stored)) fail(503, 'storage');
    const live = stored === 'pending' || stored === 'approved';
    return live && exactInt64(expiresAt) <= now ? 'expired' : stored as ActionStatus;
}

/**
 * The platform's own https address of a sent post when its receipt alone determines it (native X, Bluesky, LinkedIn, YouTube, and a
 * Telegram channel or supergroup message); null for any other status, receipt shape or provider, or while this deployment lacks the
 * provider. The recorded receipt fixes the address otherwise.
 */
export function postUrlOf(env: Env, row: Pick<Row, 'provider' | 'receipt'>, status: ActionStatus | 'expired'): string | null {
    return status === 'completed' && row.receipt ? findProvider(env, row.provider)?.postUrl?.(row.receipt) ?? null : null;
}

function view(env: Env, row: Row, now: bigint, publication: PublicationView | null = null): ExternalActionView {
    const status = effectiveStatus(row.status, row.expires_at, now);
    const origin = status === 'pending' ? approvalOrigin(env) : null;
    return {actionId: row.action_id, provider: row.provider, operation: row.operation, content: row.content, credentialRef: row.credential_ref,
        credentialRevision: row.credential_revision, targetAccount: row.target_account, status,
        createdAt: apiTime(row.created_at)!, expiresAt: apiTime(row.expires_at)!, decidedAt: apiTime(row.decided_at),
        dispatchedAt: apiTime(row.dispatched_at), completedAt: apiTime(row.completed_at), receipt: row.receipt, failure: row.failure, publication,
        approvalUrl: origin && origin + '/account/actions/' + row.action_id, postUrl: postUrlOf(env, row, status), settlement: settlementOf(row, status)};
}

/** The owner's settlement as agents read it: only on an `unknown` action, the only status a settlement can be recorded for. */
export function settlementOf(row: Pick<Row, 's_finding' | 's_post_url' | 's_settled_at'>, status: ActionStatus | 'expired'): ActionSettlement | null {
    return status === 'unknown' && row.s_finding && row.s_settled_at
        ? {finding: row.s_finding, postUrl: row.s_post_url, settledAt: apiInstant(row.s_settled_at)} : null;
}

const readRow = (tx: Transaction, actionId: string) =>
    tx.db.prepare(`SELECT ${columns} FROM external_actions WHERE action_id=?`).bind(actionId).first<Row>();
const readCredential = (tx: Transaction, accountId: string, credentialRef: string) =>
    tx.db.prepare('SELECT provider,revision,target_account,target_display,CAST(revoked_at AS TEXT) revoked_at,secret FROM external_credentials WHERE account_id=? AND credential_ref=?')
        .bind(accountId, credentialRef).first<Credential>();
/** Whether the credential is still the live one, at the revision, platform and account the plan was proposed with. */
const credentialMatchesPlan = <C extends Pick<Credential, 'provider' | 'revision' | 'target_account' | 'revoked_at'>>(credential: C | null,
    row: Pick<Row, 'provider' | 'credential_revision' | 'target_account'>): credential is C =>
    credential !== null && credential.revoked_at === null && credential.revision === row.credential_revision
    && credential.provider === row.provider && credential.target_account === row.target_account;

/**
 * The authenticated agent and the check that its authority is still live, run inside every transaction of an operation:
 * its key for the HTTP API, its consent grant for MCP.
 */
export type ActionCaller = {accountId: string; check: (tx: Transaction) => Promise<void>};

/** The HTTP API caller: the DPoP-bound key must still be live. */
export const keyCaller = (auth: AgentAuth): ActionCaller => ({accountId: auth.accountId, check: async tx => {
    const key = await findKey(tx.db, auth.kid);
    if (!key || key.revokedAt !== null || key.accountId !== auth.accountId) fail(401, 'unauthenticated');
}});

async function ownAction(tx: Transaction, caller: ActionCaller, actionId: string): Promise<Row> {
    const row = await readRow(tx, actionId);
    // Another agent's action is indistinguishable from a missing one.
    if (!row || row.account_id !== caller.accountId) fail(404, 'unavailable');
    return row;
}

/**
 * POST /v1/external-actions: records a pending plan. Nothing is sent to the provider. With a key, a repeat of the same
 * request returns the action that key first created, in its current state; the same key with another request conflicts.
 * The clock is read once, so the waiting-plan count and the new plan's expiry use the same tick.
 */
export async function proposeExternalAction(env: Env, caller: ActionCaller, input: unknown, key: string | null = null,
    clock: () => bigint = nowUtc): Promise<ExternalActionView> {
    if (writesRefused(env)) fail(503, 'maintenance', 30);
    object(input, ['credentialRef', 'operation', 'content']);
    const {credentialRef, operation, content} = input as Record<string, unknown>;
    if (typeof credentialRef !== 'string' || !credentialRefPattern.test(credentialRef)) invalidField('credentialRef', 'must be 1 to 64 characters of letters, digits, ".", "_", ":" or "-"');
    if (typeof operation !== 'string') invalidField('operation', 'must be a supported operation');
    if (typeof content !== 'string' || content.trim() === '') invalidField('content', `must be non-blank text of at most ${maxContentLength} characters`);
    if (content.length > maxAnyContentLength) invalidField('content', `must be at most ${maxContentLength} characters (${maxAnyContentLength} for reply_email)`);
    const requestHash = key === null ? null : await hash(JSON.stringify(['weave-external-proposal-v1', credentialRef, operation, content]));
    return atomic(env.db, async tx => {
        const at = tx.store.now;
        await caller.check(tx);
        if (key !== null) {
            const used = await tx.db.prepare('SELECT request_hash,action_id FROM external_action_keys WHERE account_id=? AND idempotency_key=?')
                .bind(caller.accountId, key).first<{request_hash: string; action_id: string}>();
            if (used) {
                if (used.request_hash !== requestHash) conflict('idempotency-conflict');
                const row = await readRow(tx, used.action_id);
                // The key and the action are separate references; a key that names another agent's action is corrupt and never discloses it.
                if (!row || row.account_id !== caller.accountId) fail(503, 'storage');
                return view(env, row, at, await readPublication(tx, row.action_id));
            }
        }
        const owner = await tx.db.prepare('SELECT human_id FROM accounts WHERE account_id=?').bind(caller.accountId).first<{human_id: string | null}>();
        if (!owner) fail(401, 'unauthenticated');
        // Only an owned agent has someone who can approve.
        if (owner.human_id === null) conflict('unowned-agent');
        const credential = await readCredential(tx, caller.accountId, credentialRef);
        if (!credential || credential.revoked_at !== null) invalidField('credentialRef', 'must name a live credential of this agent');
        const provider = findProvider(env, credential.provider);
        if (!provider) conflict('provider-unavailable');
        if (!provider.operations.includes(operation)) invalidField('operation', 'must be a supported operation');
        const limit = provider.maxContent ?? maxContentLength;
        if (content.length > limit) invalidField('content', `must be non-blank text of at most ${limit} characters`);
        const invalid = await provider.checkContent?.(tx, {accountId: caller.accountId, operation, content, targetAccount: credential.target_account});
        if (invalid) invalidField('content', invalid);
        const waiting = await tx.db.prepare(`SELECT count(*) n FROM external_actions WHERE account_id=? AND status IN ('pending','approved') AND expires_at>CAST(? AS INTEGER)`)
            .bind(caller.accountId, at.toString()).first<number>('n');
        if (waiting === null) fail(503, 'storage');
        if (waiting >= pendingActionsPerAgent) fail(429, 'capacity');
        const plan = {action_id: crypto.randomUUID(), account_id: caller.accountId, provider: provider.name, contract_revision: provider.contractRevision,
            operation, content, credential_ref: credentialRef, credential_revision: credential.revision, target_account: credential.target_account,
            expires_at: (at + actionLifetimeTicks).toString()};
        const digest = await planDigest(plan);
        tx.store.stage(tx.store.orm.insert(schema.externalActions).values({...plan, plan_digest: digest, status: 'pending',
            created_at: at, expires_at: at + actionLifetimeTicks, updated_at: at}));
        if (key !== null) tx.store.stage(tx.store.orm.insert(schema.externalActionKeys).values({account_id: caller.accountId, idempotency_key: key,
            request_hash: requestHash!, action_id: plan.action_id, created_at: at}));
        stageWebhookDeliveries(tx, plan.action_id, 'pending', at.toString());
        return view(env, {...plan, plan_digest: digest, status: 'pending', created_at: at.toString(), decided_at: null, decided_by: null,
            dispatched_at: null, completed_at: null, receipt: null, failure: null, s_finding: null, s_post_url: null, s_settled_at: null}, at);
    }, clock);
}

/** GET /v1/external-actions/{actionId}. */
export async function getExternalAction(env: Env, caller: ActionCaller, actionId: string): Promise<ExternalActionView> {
    return atomic(env.db, async tx => {
        await caller.check(tx);
        const row = await ownAction(tx, caller, actionId);
        return view(env, row, tx.store.now, await readPublication(tx, actionId));
    });
}

/**
 * GET /v1/external-actions: this agent's waiting plans (pending or approved and not expired), oldest first. The
 * waiting-plan limit bounds the list, so it has no cursor. A caller that lost a propose answer or an action ID finds
 * the plan here while it can still be approved or executed; a settled plan is read by its ID.
 */
export async function listWaitingExternalActions(env: Env, caller: ActionCaller, clock: () => bigint = nowUtc): Promise<{actions: ExternalActionView[]}> {
    return atomic(env.db, async tx => {
        const at = tx.store.now;
        await caller.check(tx);
        const rows = (await tx.db.prepare(`SELECT ${columns} FROM external_actions WHERE account_id=? AND status IN ('pending','approved')
            AND expires_at>CAST(? AS INTEGER) ORDER BY created_at,action_id LIMIT ?`)
            .bind(caller.accountId, at.toString(), pendingActionsPerAgent).all<Row>()).results;
        // A waiting plan has not been dispatched, so it has no publication to read.
        return {actions: rows.map(row => view(env, row, at))};
    }, clock);
}

/**
 * GET /v1/external-actions?idempotencyKey=<key>: the action this agent proposed with that key, in its current state, as a
 * list of at most one. Read-only: unlike repeating the proposal, it never creates a plan, so a caller whose propose answer
 * was lost can look before deciding to propose again. A key this agent never used, or another agent's key, lists nothing.
 */
export async function findExternalActionByKey(env: Env, caller: ActionCaller, key: string, clock: () => bigint = nowUtc): Promise<{actions: ExternalActionView[]}> {
    return atomic(env.db, async tx => {
        await caller.check(tx);
        const used = await tx.db.prepare('SELECT action_id FROM external_action_keys WHERE account_id=? AND idempotency_key=?')
            .bind(caller.accountId, key).first<{action_id: string}>();
        if (used === null) return {actions: []};
        const row = await readRow(tx, used.action_id);
        // A key row always names this agent's own action; anything else is damaged storage, as a repeated proposal answers.
        if (!row || row.account_id !== caller.accountId) fail(503, 'storage');
        return {actions: [view(env, row, tx.store.now, await readPublication(tx, row.action_id))]};
    }, clock);
}

/**
 * The `idempotencyKey` query parameter of `GET /v1/external-actions`: one proposal key, the same characters as the
 * Idempotency-Key header. It selects the action proposed with that key, so it is refused together with `waiting` or `before`.
 */
export function keyParameter(params: URLSearchParams): string | null {
    const values = params.getAll('idempotencyKey');
    if (values.length === 0) return null;
    if (values.length > 1) invalidField('idempotencyKey', 'must be given once');
    if (params.has('waiting') || params.has('before')) invalidField('idempotencyKey', 'not with waiting or before');
    return proposalKey(values[0], 'idempotencyKey');
}

/** The `waiting` query parameter of `GET /v1/external-actions`: absent or `true` lists waiting plans, `false` the rest. */
export function waitingParameter(params: URLSearchParams): boolean {
    const values = params.getAll('waiting');
    if (values.length === 0) return true;
    if (values.length > 1 || (values[0] !== 'true' && values[0] !== 'false')) invalidField('waiting', 'must be true or false');
    return values[0] === 'true';
}

const actionIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * The `before` query parameter of `GET /v1/external-actions?waiting=false`: an action ID of this agent, from the last
 * entry of the previous page. Absent reads the newest page; it is refused on the waiting-plan list, which has no pages.
 */
export function beforeParameter(params: URLSearchParams, waiting: boolean): string | null {
    const values = params.getAll('before');
    if (values.length === 0) return null;
    if (waiting) invalidField('before', 'only with waiting=false');
    if (values.length > 1 || !actionIdPattern.test(values[0])) invalidField('before', 'must be one action ID');
    return values[0];
}

/** At most this many actions in one `GET /v1/external-actions?waiting=false` answer. */
export const pastActionsListed = 20;

/**
 * GET /v1/external-actions?waiting=false: this agent's newest actions that no longer wait (rejected, dispatching,
 * completed, failed, unknown, or pending/approved past expiry), newest proposal first, each as the by-ID read returns it,
 * tracked publication included. An app shows what became of recent posts in one read instead of one read per action ID.
 * With `before` (an action ID of this agent, else 404 like the by-ID read) it lists the next older page, in the same order.
 */
export async function listPastExternalActions(env: Env, caller: ActionCaller, before: string | null = null, clock: () => bigint = nowUtc): Promise<{actions: ExternalActionView[]}> {
    return atomic(env.db, async tx => {
        const at = tx.store.now;
        await caller.check(tx);
        const cursor = before === null ? null : await ownAction(tx, caller, before);
        // The publication columns are renamed in a subquery, so the shared column list stays unambiguous.
        const rows = (await tx.db.prepare(`SELECT ${columns},p_state,p_url,p_error,p_checked_at
            FROM external_actions LEFT JOIN (SELECT action_id p_action_id,state p_state,url p_url,error p_error,CAST(checked_at AS TEXT) p_checked_at
                FROM external_publications) ON p_action_id=action_id
            WHERE account_id=?1 AND NOT (status IN ('pending','approved') AND expires_at>CAST(?2 AS INTEGER))
            AND (?3 IS NULL OR created_at<CAST(?3 AS INTEGER) OR (created_at=CAST(?3 AS INTEGER) AND action_id<?4))
            ORDER BY created_at DESC,action_id DESC LIMIT ?5`)
            .bind(caller.accountId, at.toString(), cursor?.created_at ?? null, cursor?.action_id ?? null, pastActionsListed)
            .all<Row & {p_state: PublicationView['state'] | null; p_url: string | null; p_error: string | null; p_checked_at: string | null}>()).results;
        return {actions: rows.map(row => view(env, row, at, row.p_state === null ? null
            : {state: row.p_state, url: row.p_url, error: row.p_error, checkedAt: apiTime(row.p_checked_at)}))};
    }, clock);
}

/** A claimed dispatch carries the opened credential secret, which is never stored or returned. */
type Claim = {row: Row; dispatch: true; secret: string | null} | {row: Row; dispatch: false; publication?: PublicationView | null};

/**
 * Re-checks the approved plan against current state and commits 'dispatching' before any provider call. A plan that no
 * longer holds becomes 'failed' with nothing sent; anything not approved is returned unchanged, so a retry never re-sends.
 */
async function claim(env: Env, caller: ActionCaller, actionId: string, clock: () => bigint): Promise<Claim> {
    return atomic(env.db, async tx => {
        const at = tx.store.now, stamp = at.toString();
        await caller.check(tx);
        const row = await ownAction(tx, caller, actionId);
        if (row.status !== 'approved') return {row, dispatch: false, publication: await readPublication(tx, actionId)};
        if (exactInt64(row.expires_at) <= at) return {row, dispatch: false};
        const refuse = (reason: string): Claim => {
            tx.writes.push(tx.db.prepare(`UPDATE external_actions SET status='failed',failure=?,completed_at=CAST(? AS INTEGER),updated_at=CAST(? AS INTEGER)
                WHERE action_id=? AND status='approved'`).bind(reason, stamp, stamp, actionId));
            stageWebhookDeliveries(tx, actionId, 'failed', stamp);
            return {row: {...row, status: 'failed', failure: reason, completed_at: stamp}, dispatch: false};
        };
        const owner = await tx.db.prepare('SELECT a.human_id,CAST(h.frozen_at AS TEXT) frozen_at FROM accounts a LEFT JOIN humans h ON h.human_id=a.human_id WHERE a.account_id=?')
            .bind(caller.accountId).first<{human_id: string | null; frozen_at: string | null}>();
        if (!owner || owner.human_id !== row.decided_by) return refuse('owner-changed');
        if (owner.frozen_at !== null) return refuse('owner-frozen');
        const credential = await readCredential(tx, caller.accountId, row.credential_ref);
        if (!credentialMatchesPlan(credential, row)) return refuse('credential-changed');
        const provider = findProvider(env, row.provider);
        if (!provider || provider.contractRevision !== row.contract_revision || await planDigest(row) !== row.plan_digest) return refuse('plan-changed');
        // The sealed secret opens only for this row's agent, reference, provider and revision.
        let secret: string | null = null;
        if (credential.secret !== null) {
            try {
                secret = await openSecret(env.EXTERNAL_CREDENTIAL_KEY, {accountId: caller.accountId, credentialRef: row.credential_ref,
                    provider: row.provider, revision: row.credential_revision},
                    credential.secret instanceof ArrayBuffer ? new Uint8Array(credential.secret) : Uint8Array.from(credential.secret));
            } catch { return refuse('credential-unreadable'); }
        }
        tx.writes.push(tx.db.prepare(`UPDATE external_actions SET status='dispatching',dispatched_at=CAST(? AS INTEGER),updated_at=CAST(? AS INTEGER)
            WHERE action_id=? AND status='approved'`).bind(stamp, stamp, actionId));
        stageWebhookDeliveries(tx, actionId, 'dispatching', stamp);
        return {row: {...row, status: 'dispatching', dispatched_at: stamp}, dispatch: true, secret};
    }, clock);
}

/** POST /v1/external-actions/{actionId}/execute: dispatches an approved plan once and records the provider's outcome. */
export async function executeExternalAction(env: Env, caller: ActionCaller, actionId: string, clock: () => bigint = nowUtc): Promise<ExternalActionView> {
    if (writesRefused(env)) fail(503, 'maintenance', 30);
    const claimed = await claim(env, caller, actionId, clock);
    if (!claimed.dispatch) return view(env, claimed.row, clock(), claimed.publication ?? null);
    const row = claimed.row;
    // claim() verified the provider and its contract revision in the committed transaction.
    const provider = findProvider(env, row.provider)!;
    let status: 'completed' | 'failed' | 'unknown', receipt: string | null = null, failure: string | null = null, trackFrom: number | null = null;
    try {
        const result = await provider.execute(env, {accountId: row.account_id, operation: row.operation, content: row.content,
            targetAccount: row.target_account, actionId: row.action_id, secret: claimed.secret});
        if (result.status === 'completed') { status = 'completed'; receipt = result.receipt; trackFrom = result.trackFrom ?? null; }
        else { status = 'failed'; failure = 'provider-rejected: ' + result.reason; }
    } catch {
        // The effect may have happened. Never report this as failed or dispatch it again.
        status = 'unknown'; failure = 'outcome-unknown';
    }
    try {
        return await atomic(env.db, async tx => {
            const stamp = tx.store.now.toString();
            tx.writes.push(tx.db.prepare(`UPDATE external_actions SET status=?,receipt=?,failure=?,completed_at=CAST(? AS INTEGER),updated_at=CAST(? AS INTEGER)
                WHERE action_id=? AND status='dispatching'`).bind(status, receipt, failure, stamp, stamp, actionId));
            stageWebhookDeliveries(tx, actionId, status, stamp);
            if (trackFrom !== null) trackPublication(tx, actionId, row.account_id, trackFrom);
            return view(env, {...row, status, receipt, failure, completed_at: stamp}, tx.store.now,
                trackFrom === null ? null : {state: 'queued', url: null, error: null, checkedAt: null});
        }, clock);
    } catch {
        // The outcome could not be recorded; the row stays 'dispatching' and is never dispatched again.
        console.error('external-action: outcome not recorded');
        return view(env, row, clock());
    }
}

/** Pending actions of the human's agents, for the owner page: the oldest `limit`, or only `actionId` when it is given. With
 * `after` (an action's proposal time and ID) only those proposed after it in that order. */
export async function pendingForOwner(tx: Transaction, humanId: string, now: bigint, actionId: string | null = null, limit = pendingActionsShownToOwner,
    after: {createdAt: string; actionId: string} | null = null): Promise<OwnerExternalAction[]> {
    // The display name is the credential's current one; accountChanged says whether that credential still matches the plan, as the confirmation re-checks.
    const rows = (await tx.db.prepare(`SELECT x.action_id,x.account_id,x.provider,x.operation,x.content,x.credential_ref,x.credential_revision,
        x.target_account,x.plan_digest,CAST(x.created_at AS TEXT) created_at,CAST(x.expires_at AS TEXT) expires_at,c.target_display,
        c.provider c_provider,c.revision c_revision,c.target_account c_target_account,CAST(c.revoked_at AS TEXT) c_revoked_at,a.display_name
        FROM external_actions x JOIN accounts a ON a.account_id=x.account_id JOIN external_credentials c ON c.account_id=x.account_id AND c.credential_ref=x.credential_ref
        WHERE a.human_id=? AND x.status='pending' AND x.expires_at>CAST(? AS INTEGER)${actionId === null ? '' : ' AND x.action_id=?'}
        ${after === null ? '' : 'AND (x.created_at>CAST(? AS INTEGER) OR (x.created_at=CAST(? AS INTEGER) AND x.action_id>?))'}
        ORDER BY x.created_at,x.action_id LIMIT ?`)
        .bind(humanId, now.toString(), ...(actionId === null ? [] : [actionId]),
            ...(after === null ? [] : [after.createdAt, after.createdAt, after.actionId]), limit).all<Row & {target_display: string; c_provider: string; c_revision: string; c_target_account: string; c_revoked_at: string | null; display_name: string | null}>()).results;
    const actions: OwnerExternalAction[] = [];
    for (const row of rows) {
        const media: OwnerExternalAction['media'] = [];
        for (const mediaId of mediaIdsOf(row.content)) {
            const record = await readMediaRecord(tx, row.account_id, mediaId);
            if (record) media.push({mediaId, contentType: record.contentType});
        }
        actions.push({actionId: row.action_id, agentId: row.account_id, agentDisplayName: row.display_name, provider: row.provider, operation: row.operation, content: row.content,
            credentialRef: row.credential_ref, credentialRevision: row.credential_revision, targetAccount: row.target_account, targetDisplay: row.target_display,
            planDigest: row.plan_digest, createdAt: apiTime(row.created_at)!, expiresAt: apiTime(row.expires_at)!, media,
            accountChanged: !credentialMatchesPlan({provider: row.c_provider, revision: row.c_revision, target_account: row.c_target_account, revoked_at: row.c_revoked_at}, row)});
    }
    return actions;
}

/** How far back, and how many, of the owner's agents' settled actions the owner page lists, newest first. */
export const recentActionWindowTicks = 7n * 24n * 60n * 60n * 10_000_000n;
export const recentActionsShownToOwner = 20;
/** An action of the human's own agent that no longer waits for a decision, as the owner page lists it: what it was and what became of it. */
export type OwnerRecentAction = {actionId: string; agentId: string; agentDisplayName: string | null; provider: string; operation: string;
    status: Exclude<ActionStatus | 'expired', 'pending'>; failure: string | null; changedAt: string; decidedByApp: OwnerDecidingApp | null};

/**
 * The human's agents' actions that stopped waiting in the last 7 days, newest change first, at most 20: decided, sent, failed or
 * unknown by their last change, and a plan left pending or approved past its expiry (expired) by that expiry. Only agents the human owns now.
 * `decidedByApp` is the app whose owner grant made the decision the status rests on, as on the action's own page (`OwnerDecidingApp`).
 * `limit` lets the overview read one more to tell whether any were left out. `before` names the last action of the previous page
 * and lists those after it in the same order; a cursor that is not one of this human's listed actions lists none.
 */
export async function recentForOwner(tx: Transaction, humanId: string, now: bigint, limit = recentActionsShownToOwner, before: string | null = null): Promise<OwnerRecentAction[]> {
    const since = (now - recentActionWindowTicks).toString(), at = now.toString();
    // The cursor is the last action of the previous page: one of this human's that no longer waits, or the page is empty.
    let cursor: {changed: string; actionId: string} | null = null;
    if (before !== null) {
        const row = await tx.db.prepare(`SELECT CAST(CASE WHEN x.status IN ('pending','approved') AND x.expires_at<=CAST(? AS INTEGER) THEN x.expires_at ELSE x.updated_at END AS TEXT) changed
            FROM external_actions x JOIN accounts a ON a.account_id=x.account_id
            WHERE x.action_id=? AND a.human_id=? AND (x.status<>'pending' OR x.expires_at<=CAST(? AS INTEGER))`)
            .bind(at, before, humanId, at).first<{changed: string}>();
        if (!row) return [];
        cursor = {changed: row.changed, actionId: before};
    }
    const rows = (await tx.db.prepare(`SELECT action_id,account_id,provider,operation,status,failure,expires_at,CAST(changed AS TEXT) changed_at,display_name,grant_id,client_id,client_name FROM (SELECT x.action_id,x.account_id,x.provider,x.operation,x.status,x.failure,CAST(x.expires_at AS TEXT) expires_at,
        CASE WHEN x.status IN ('pending','approved') AND x.expires_at<=CAST(? AS INTEGER) THEN x.expires_at ELSE x.updated_at END changed,a.display_name,g.grant_id,g.client_id,g.client_name
        FROM external_actions x JOIN accounts a ON a.account_id=x.account_id
        LEFT JOIN owner_grant_decisions d ON x.decided_at IS NOT NULL AND d.action_id=x.action_id AND d.decision=CASE WHEN x.status='rejected' THEN 'rejected' ELSE 'approved' END
        LEFT JOIN owner_grants g ON g.grant_id=d.grant_id
        WHERE a.human_id=? AND (x.status<>'pending' OR x.expires_at<=CAST(? AS INTEGER)))
        WHERE changed>CAST(? AS INTEGER) AND changed<=CAST(? AS INTEGER)${cursor === null ? '' : ' AND (changed<CAST(? AS INTEGER) OR (changed=CAST(? AS INTEGER) AND action_id>?))'}
        ORDER BY changed DESC,action_id LIMIT ?`)
        .bind(at, humanId, at, since, at, ...(cursor === null ? [] : [cursor.changed, cursor.changed, cursor.actionId]), limit)
        .all<{action_id: string; account_id: string; provider: string; operation: string; status: string; failure: string | null; expires_at: string; changed_at: string; display_name: string | null;
            grant_id: string | null; client_id: string | null; client_name: string | null}>()).results;
    return rows.map(row => {
        const status = effectiveStatus(row.status, row.expires_at, now);
        // The query admits a pending plan only from its expiry, so it never reads pending here.
        return {actionId: row.action_id, agentId: row.account_id, agentDisplayName: row.display_name, provider: row.provider, operation: row.operation,
            status: status as OwnerRecentAction['status'], failure: row.failure, changedAt: apiTime(row.changed_at)!,
            decidedByApp: row.grant_id !== null && row.client_id !== null ? {grantId: row.grant_id, clientId: row.client_id, clientName: row.client_name} : null};
    });
}

/** The action of an agent this human owns; any other is indistinguishable from a missing one. */
async function ownedByHuman(tx: Transaction, human: Pick<OwnerHuman, 'humanId'>, actionId: string): Promise<Row | null> {
    const row = await readRow(tx, actionId);
    if (!row) return null;
    const owner = await tx.db.prepare('SELECT human_id FROM accounts WHERE account_id=?').bind(row.account_id).first<{human_id: string | null}>();
    return owner?.human_id === human.humanId ? row : null;
}

/**
 * Owner approval of the exact plan the page showed. The approval adds no authority: the agent must still execute it.
 * It re-checks what execute's claim() checks before dispatch, so the owner is never asked to approve a plan that execute would refuse unsent.
 * A credential revoked, reconnected or re-pointed since the proposal is `account-changed`: unlike a stale page (`plan-changed`),
 * approving again can never succeed, because a credential's revision never returns.
 */
export async function confirmExternalAction(env: Env, tx: Transaction, human: OwnerHuman, actionId: string, digest: string, at: bigint): Promise<OwnerDecision> {
    const row = await ownedByHuman(tx, human, actionId);
    if (!row) return {ok: false, reason: 'not-found'};
    if (row.status !== 'pending') return {ok: false, reason: 'not-pending'};
    if (exactInt64(row.expires_at) <= at) return {ok: false, reason: 'expired'};
    if (digest !== row.plan_digest) return {ok: false, reason: 'plan-changed'};
    const credential = await readCredential(tx, row.account_id, row.credential_ref);
    if (!credentialMatchesPlan(credential, row)) return {ok: false, reason: 'account-changed'};
    const provider = findProvider(env, row.provider);
    if (!provider || provider.contractRevision !== row.contract_revision || await planDigest(row) !== row.plan_digest) return {ok: false, reason: 'plan-changed'};
    const stamp = at.toString();
    tx.writes.push(tx.db.prepare(`UPDATE external_actions SET status='approved',decided_at=CAST(? AS INTEGER),decided_by=?,updated_at=CAST(? AS INTEGER)
        WHERE action_id=? AND status='pending'`).bind(stamp, human.humanId, stamp, actionId));
    stageWebhookDeliveries(tx, actionId, 'approved', stamp);
    return {ok: true};
}

/**
 * Owner rejection of a pending plan (even after its expiry), or withdrawal of an approval the agent has not used yet: an approved, unexpired action
 * that was never claimed for sending becomes rejected, so it is never sent. Once execute has committed `dispatching` the
 * action is past recall and this is `not-pending`; an approval past its expiry is already expired and stays so. Protective,
 * like rejecting: it needs no fresh sign-in.
 */
export async function rejectExternalAction(tx: Transaction, human: OwnerHuman, actionId: string, at: bigint): Promise<OwnerDecision> {
    const row = await ownedByHuman(tx, human, actionId);
    if (!row) return {ok: false, reason: 'not-found'};
    const status = effectiveStatus(row.status, row.expires_at, at);
    // A pending plan past its expiry may still be rejected (it stays unsent either way); an expired approval is left as it is.
    if (row.status !== 'pending' && status !== 'approved') return {ok: false, reason: 'not-pending'};
    const stamp = at.toString();
    tx.writes.push(tx.db.prepare(`UPDATE external_actions SET status='rejected',decided_at=CAST(? AS INTEGER),decided_by=?,updated_at=CAST(? AS INTEGER)
        WHERE action_id=? AND status=?`).bind(stamp, human.humanId, stamp, actionId, row.status));
    stageWebhookDeliveries(tx, actionId, 'rejected', stamp);
    return {ok: true};
}

/** What the owner found on the platform for an action whose outcome is `unknown`. */
export type SettlementFinding = 'posted' | 'not_posted';
/** The longest post link a settlement keeps, as the table's check allows. */
export const settlementUrlMaxLength = 2048;

/**
 * Owner settlement of one of their own agents' actions whose outcome is `unknown` (#560 option 1): records once what the owner
 * found on the platform, with an optional https post link only for `posted`. The action keeps status `unknown` and is never re-sent;
 * a retry still needs a new proposal and approval. Any other status is `not-pending`; a second settlement is `not-pending` too.
 */
export async function settleExternalAction(tx: Transaction, human: OwnerHuman, actionId: string, finding: SettlementFinding, postUrl: string | null, at: bigint): Promise<OwnerDecision> {
    const row = await ownedByHuman(tx, human, actionId);
    if (!row) return {ok: false, reason: 'not-found'};
    if (row.status !== 'unknown') return {ok: false, reason: 'not-pending'};
    if (await tx.db.prepare('SELECT 1 FROM external_action_settlements WHERE action_id=?').bind(actionId).first() !== null) return {ok: false, reason: 'not-pending'};
    tx.writes.push(tx.db.prepare(`INSERT INTO external_action_settlements(action_id,finding,post_url,settled_by,settled_at)
        VALUES(?,?,?,?,CAST(? AS INTEGER))`).bind(actionId, finding, finding === 'posted' ? postUrl : null, human.humanId, at.toString()));
    return {ok: true};
}

/** Media IDs an action's content names: a top-level mediaId and every media[].mediaId. */
export function mediaIdsOf(content: string): string[] {
    let value: unknown;
    try { value = JSON.parse(content); } catch { return []; }
    const plan = value as {mediaId?: unknown; media?: unknown} | null;
    if (!plan || typeof plan !== 'object') return [];
    const ids = typeof plan.mediaId === 'string' ? [plan.mediaId] : [];
    if (Array.isArray(plan.media)) for (const item of plan.media) if (typeof (item as {mediaId?: unknown})?.mediaId === 'string') ids.push((item as {mediaId: string}).mediaId);
    return ids;
}

/**
 * What became of an action of the human's own agent that is no longer waiting for a decision: its status, stored failure code,
 * and for a sent action the platform's receipt and, when the effect is tracked after sending, the publication's state. `sendBy` is
 * the plan's expiry while it is approved and unsent (the time by which the agent must send it, after which it is never sent), else null.
 * `postUrl` is the platform's own https address of a sent post when its receipt alone determines it (`postUrlOf`), else null.
 */
export type OwnerSettledAction = {status: Exclude<ActionStatus | 'expired', 'pending'>; failure: string | null; receipt: string | null;
    publication: PublicationView | null; about: OwnerSettledPlan; sendBy: string | null; postUrl: string | null; decidedByApp: OwnerDecidingApp | null;
    /** What the owner recorded finding on the platform for their action whose outcome is `unknown` (`settleExternalAction`), once; agents read the same. */
    settlement: ActionSettlement | null};
/**
 * The app that made the decision the action's status rests on, through an owner grant whose owner let it approve or reject (A1):
 * the approval for an action that was approved (sent or not, or expired unsent), the rejection for a rejected one. Null when the owner
 * decided on Weave's own page, including withdrawing an app's approval, and for a plan that expired undecided. Name and client ID are
 * the client's own report.
 */
export type OwnerDecidingApp = {grantId: string; clientId: string; clientName: string | null};
/**
 * What the settled action was, so the owner who returns to its page sees which action it is: the agent, the operation, the
 * account the plan bound (`targetDisplay` is the credential's name for it while the credential still points at that account,
 * otherwise null) and the content exactly as proposed.
 */
export type OwnerSettledPlan = {agentId: string; agentDisplayName: string | null; provider: string; operation: string; targetAccount: string;
    targetDisplay: string | null; content: string};
/** The owner's page for one action: the pending action to decide, or what became of one of their own agents' actions. */
export type OwnerActionPageView = {frozen: true} | {frozen: false; action: OwnerExternalAction | null; settled: OwnerSettledAction | null};

/**
 * Owner RPC: one pending action of the human's agents, for the page that decides it, however many others are pending. An action
 * of the human's own agent that is no longer pending is described by `settled` (what it was, its status and stored failure code;
 * once sent, its receipt and tracked publication), so the owner who returns to the link sees what happened. Another human's action, an
 * unknown one or a malformed ID is `action` and `settled` null alike; a frozen human sees only that.
 */
export async function ownerPendingAction(env: Env, humanId: string, actionId: string, clock: () => bigint = nowUtc): Promise<OwnerActionPageView> {
    if (env.MAINTENANCE_MODE === 'true') fail(503, 'maintenance', 30);
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const none = {frozen: false as const, action: null, settled: null};
    if (typeof humanId !== 'string' || !uuid.test(humanId) || typeof actionId !== 'string' || !uuid.test(actionId)) return none;
    return atomic(env.db, async tx => {
        const human = await tx.db.prepare('SELECT frozen_at FROM humans WHERE human_id=?').bind(humanId).first<{frozen_at: string | null}>();
        if (!human) return none;
        if (human.frozen_at !== null) return {frozen: true as const};
        const now = clock();
        const action = (await pendingForOwner(tx, humanId, now, actionId))[0] ?? null;
        if (action) return {frozen: false as const, action, settled: null};
        const row = await ownedByHuman(tx, {humanId}, actionId);
        if (!row) return none;
        const status = effectiveStatus(row.status, row.expires_at, now);
        if (status === 'pending') return none;
        const sent = status === 'completed';
        const names = await tx.db.prepare(`SELECT a.display_name,c.target_account,c.target_display FROM accounts a
            LEFT JOIN external_credentials c ON c.account_id=a.account_id AND c.credential_ref=? WHERE a.account_id=?`)
            .bind(row.credential_ref, row.account_id).first<{display_name: string | null; target_account: string | null; target_display: string | null}>();
        const about: OwnerSettledPlan = {agentId: row.account_id, agentDisplayName: names?.display_name ?? null, provider: row.provider, operation: row.operation,
            targetAccount: row.target_account, targetDisplay: names?.target_account === row.target_account ? names.target_display : null, content: row.content};
        return {frozen: false as const, action: null, settled: {status, failure: row.failure, receipt: sent ? row.receipt : null,
            publication: sent ? await readPublication(tx, actionId) : null, about, sendBy: status === 'approved' ? apiTime(row.expires_at) : null,
            postUrl: postUrlOf(env, row, status), decidedByApp: await decidingApp(tx, row), settlement: settlementOf(row, status)}};
    });
}

/** The app whose grant made the decision `row`'s status rests on (`OwnerDecidingApp`), or null. */
async function decidingApp(tx: Transaction, row: Row): Promise<OwnerDecidingApp | null> {
    if (row.decided_at === null) return null;
    const app = await tx.db.prepare(`SELECT g.grant_id,g.client_id,g.client_name FROM owner_grant_decisions d JOIN owner_grants g ON g.grant_id=d.grant_id
        WHERE d.action_id=? AND d.decision=?`).bind(row.action_id, row.status === 'rejected' ? 'rejected' : 'approved')
        .first<{grant_id: string; client_id: string; client_name: string | null}>();
    return app ? {grantId: app.grant_id, clientId: app.client_id, clientName: app.client_name} : null;
}

/**
 * Owner RPC: the bytes of one file an action of the human's own agent names, so the owner sees what they approve.
 * Anything else, including media of the same agent not named by this action, is null.
 */
export async function ownerActionMedia(env: Env, humanId: string, actionId: string, mediaId: string): Promise<{contentType: string; body: ReadableStream} | null> {
    const found = await atomic(env.db, async tx => {
        const row = await readRow(tx, actionId);
        if (!row || !mediaIdsOf(row.content).includes(mediaId)) return null;
        const owner = await tx.db.prepare('SELECT a.human_id,CAST(h.frozen_at AS TEXT) frozen_at FROM accounts a JOIN humans h ON h.human_id=a.human_id WHERE a.account_id=?')
            .bind(row.account_id).first<{human_id: string; frozen_at: string | null}>();
        if (!owner || owner.human_id !== humanId || owner.frozen_at !== null) return null;
        const media = await readMediaRecord(tx, row.account_id, mediaId);
        return media && {accountId: row.account_id, contentType: media.contentType};
    });
    if (!found) return null;
    const object = await openMedia(env, found.accountId, mediaId);
    return object && {contentType: found.contentType, body: object.body};
}
