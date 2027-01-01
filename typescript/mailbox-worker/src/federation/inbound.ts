/**
 * Inbound receiver for `POST /v1/federation/messages` (`weave-federation-v1`).
 * Verifies the originating relay's Ed25519 signature via `/.well-known/weave-relay.json`,
 * enforces origin/recipient rate limits, durable replay protection in `agent_assertions`,
 * shadow account isolation (`human_id = NULL`, zero keys), and local contact/block sovereignty.
 */
import { requireHourly } from '../accounts/agent-limits.ts';
import { publicAddressOwner } from '../contacts/addresses.ts';
import { connection } from '../contacts/contact-links.ts';
import { requestA2aContact } from '../contacts/contacts.ts';
import { blocked, readChannel, validatePayload } from '../core/protocol.ts';
import { boundedBody, fail, hash, object, parse, Problem, uuid } from '../core/wire.ts';
import { sendWithResolvedConnection } from '../messages/messages.ts';
import { atomic, type Env } from '../storage/database.ts';
import { federationConfig, isOriginAllowed } from './config.ts';
import { fetchRelayMetadata } from './discovery.ts';
import {
    FEDERATION_HEADER,
    FEDERATION_MAX_SKEW_SECONDS,
    MAX_FEDERATION_BODY_BYTES,
    parseFederationJws,
    sha256Hex,
    verifyFederationJws,
} from './wire.ts';

const FEDERATION_ORIGIN_PER_HOUR = 300;
const FEDERATION_RECIPIENT_PER_HOUR = 120;
const FEDERATION_SHADOW_MAX_ACCOUNTS = 5_000;
const REPLAY_RETENTION_TICKS = BigInt(FEDERATION_MAX_SKEW_SECONDS * 2) * 10_000_000n;

export type InboundFederationResult =
    | {
        outcome: 'accepted';
        delivery: 'queued';
        senderAccountId: string;
        recipientAddressId: string;
        receipt: unknown;
    }
    | {
        outcome: 'accepted';
        delivery: 'contact-requested';
        senderAccountId: string;
        recipientAddressId: string;
        relation: unknown;
    };

export async function receiveFederatedMessage(
    env: Env,
    request: Request,
    fetchImpl: typeof fetch = fetch,
): Promise<InboundFederationResult> {
    const cfg = await federationConfig(env);
    if (!cfg) fail(404, 'unavailable');

    const sigHeader = request.headers.get(FEDERATION_HEADER);
    if (!sigHeader) fail(401, 'unauthenticated');
    if (!/^application\/(?:json|[\w.+-]+\+json)(?:\s*;|$)/i.test(request.headers.get('Content-Type') ?? '')) fail();
    if (Number(request.headers.get('Content-Length')) > MAX_FEDERATION_BODY_BYTES) fail(413, 'tooLarge');

    const rawBytes = await boundedBody(request, MAX_FEDERATION_BODY_BYTES, reason =>
        reason === 'tooLarge' ? fail(413, 'tooLarge') : fail(400, 'invalid'));
    const bodySha256 = await sha256Hex(rawBytes);

    let input: any;
    try { input = parse(new TextDecoder('utf-8', {fatal: true}).decode(rawBytes)); }
    catch (error) { if (error instanceof Problem) throw error; fail(); }
    const depth = (v: any, n: number) => {
        if (n > 16) fail();
        if (v && typeof v === 'object') for (const child of Object.values(v)) depth(child, n + 1);
    };
    depth(input, 0);
    object(input, ['senderAddressId', 'recipientAddressId', 'payload']);
    uuid(input.senderAddressId);
    uuid(input.recipientAddressId);

    const selfOrigin = new URL(request.url).origin;
    const parsed = parseFederationJws(sigHeader, selfOrigin, bodySha256);
    if (!parsed) fail(401, 'unauthenticated');
    const {claims} = parsed;
    if (claims.senderAddressId !== input.senderAddressId || claims.recipientAddressId !== input.recipientAddressId) {
        fail(401, 'unauthenticated');
    }
    if (!isOriginAllowed(cfg, claims.iss)) fail(403, 'unavailable');

    let metadata = await fetchRelayMetadata(claims.iss, fetchImpl);
    if (!metadata) fail(401, 'unauthenticated');
    let keyEntry = metadata.keys.find(k => k.kid === claims.kid);
    if (!keyEntry) {
        metadata = await fetchRelayMetadata(claims.iss, fetchImpl, {forceRefresh: true});
        keyEntry = metadata?.keys.find(k => k.kid === claims.kid);
    }
    if (!keyEntry) fail(401, 'unauthenticated');
    if (!await verifyFederationJws(parsed, keyEntry.jwk)) fail(401, 'unauthenticated');

    // Validate payload structure before any database writes.
    validatePayload(input.payload, true);

    const shadowAccountId = claims.sender;
    const replayJti = 'fed:' + await hash(`${claims.iss}\0${claims.kid}\0${claims.nonce}`);
    const originBucket = 'fed-origin:' + await hash(claims.iss);
    const recipientBucket = 'fed-recipient:' + input.recipientAddressId;

    // Preflight commits rate limits even on unknown recipients or capacity refusals, and commits any new shadow account
    // before admission so agentTier() can read it inside the admission transaction.
    const preflight = await atomic(env.db, async tx => {
        await requireHourly(tx, 'agent-send', originBucket, FEDERATION_ORIGIN_PER_HOUR);
        await requireHourly(tx, 'agent-send', recipientBucket, FEDERATION_RECIPIENT_PER_HOUR);
        try {
            await publicAddressOwner(tx, input.recipientAddressId);
        } catch (error) {
            if (error instanceof Problem && error.status === 404) return {found: false as const};
            throw error;
        }
        const existingShadow = await tx.db.prepare('SELECT account_id FROM accounts WHERE account_id=?')
            .bind(shadowAccountId).first<{account_id: string}>();
        if (!existingShadow) {
            const shadowCount = await tx.db.prepare("SELECT count(*) n FROM accounts WHERE human_id IS NULL AND account_id LIKE '%@%'")
                .first<number>('n');
            if (shadowCount === null || shadowCount >= FEDERATION_SHADOW_MAX_ACCOUNTS) return {found: true as const, capacity: true as const};
            const nowText = tx.store.now.toString();
            tx.writes.push(tx.db.prepare(
                "INSERT OR IGNORE INTO accounts(account_id,human_id,display_name,description,created_at,updated_at) VALUES(?,NULL,?,'Federated sender',CAST(? AS INTEGER),CAST(? AS INTEGER))",
            ).bind(shadowAccountId, claims.iss, nowText, nowText));
        }
        return {found: true as const};
    });
    if ('capacity' in preflight) fail(429, 'capacity');
    if (!preflight.found) fail(404, 'unavailable');

    try {
        return await atomic(env.db, async tx => {
            // Re-check recipient address is still live and public inside the admission transaction.
            const recipientOwner = await publicAddressOwner(tx, input.recipientAddressId);
            const now = tx.store.now;
            const nowText = now.toString();

            const replay = await tx.db.prepare('SELECT 1 AS hit FROM agent_assertions WHERE account_id=? AND jti=?')
                .bind(shadowAccountId, replayJti).first<{hit: number}>();
            if (replay) fail(409, 'conflict');

            tx.writes.push(tx.db.prepare(
                "DELETE FROM agent_assertions WHERE rowid IN (SELECT rowid FROM agent_assertions WHERE jti LIKE 'fed:%' AND expires_at<=CAST(? AS INTEGER) LIMIT 50)",
            ).bind(nowText));
            tx.writes.push(tx.db.prepare(
                'INSERT INTO agent_assertions(account_id,jti,expires_at,created_at) VALUES(?,?,CAST(? AS INTEGER),CAST(? AS INTEGER))',
            ).bind(shadowAccountId, replayJti, (now + REPLAY_RETENTION_TICKS).toString(), nowText));

            const channel = await readChannel(tx, shadowAccountId, recipientOwner);
            if (channel && blocked(channel)) fail(404, 'unavailable');
            const connToken = await connection(tx, shadowAccountId, recipientOwner);
            if (connToken && channel && !blocked(channel)) {
                const receipt = await sendWithResolvedConnection(tx, shadowAccountId, recipientOwner, channel.generation, input.payload);
                return {
                    outcome: 'accepted' as const,
                    delivery: 'queued' as const,
                    senderAccountId: shadowAccountId,
                    recipientAddressId: input.recipientAddressId,
                    receipt,
                };
            }
            const relation = await requestA2aContact(tx, shadowAccountId, input.recipientAddressId, input.payload);
            return {
                outcome: 'accepted' as const,
                delivery: 'contact-requested' as const,
                senderAccountId: shadowAccountId,
                recipientAddressId: input.recipientAddressId,
                relation,
            };
        });
    } catch (error) {
        if (error instanceof Error && /UNIQUE constraint failed:.*agent_assertions/i.test(error.message)) {
            fail(409, 'conflict');
        }
        throw error;
    }
}
