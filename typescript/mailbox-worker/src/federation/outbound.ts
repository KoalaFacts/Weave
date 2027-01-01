/**
 * Outbound forwarder for `POST /v1/federation/send` (`weave-federation-v1`).
 * Signs one delivery attempt with the relay's active Ed25519 key, performs a single HTTPS POST
 * (redirect refusal, 5s timeout, zero blind retries), and reports explicit accepted/rejected/unknown outcomes.
 */
import { agentLimits, agentTier, requireHourly } from '../accounts/agent-limits.ts';
import { validatePayload } from '../core/protocol.ts';
import { enc, fail, invalidField, json, object, stringify, uuid } from '../core/wire.ts';
import { atomic, type Env } from '../storage/database.ts';
import { federationConfig, isOriginAllowed } from './config.ts';
import { fetchRelayMetadata } from './discovery.ts';
import {
    FEDERATION_HEADER,
    FEDERATION_TIMEOUT_MS,
    MAX_FEDERATION_METADATA_BYTES,
    parseFederatedAddress,
    readBoundedJsonResponse,
    signFederationJws,
} from './wire.ts';

const REJECTED_STATUSES = new Set([400, 401, 403, 404, 409, 410, 413, 422, 429]);
const isObject = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

export async function sendFederatedMessage(
    env: Env,
    request: Request,
    senderAccountId: string,
    input: unknown,
    fetchImpl: typeof fetch = fetch,
): Promise<Response> {
    const cfg = await federationConfig(env);
    if (!cfg) fail(404, 'unavailable');

    object(input, ['senderAddressId', 'target', 'payload']);
    const body = input as { senderAddressId: unknown; target: unknown; payload: any };
    uuid(body.senderAddressId);
    const target = parseFederatedAddress(body.target);
    if (!target) invalidField('target', 'must be a canonical <addressId>@<host> address');

    const selfOrigin = new URL(request.url).origin;
    if (target.origin === selfOrigin) invalidField('target', 'must name a remote relay origin');
    if (!isOriginAllowed(cfg, target.origin)) fail(403, 'unavailable');

    validatePayload(body.payload, true);

    await atomic(env.db, async tx => {
        const address = await tx.get('card', '', body.senderAddressId as string);
        if (!address || !address._address || address._deleted || address.ownerMailboxId !== senderAccountId) {
            fail(404, 'unavailable');
        }
        await requireHourly(tx, 'agent-send', senderAccountId, agentLimits[await agentTier(tx, senderAccountId)].messagesPerHour);
    });

    const metadata = await fetchRelayMetadata(target.origin, fetchImpl);
    if (!metadata) {
        return json({outcome: 'unknown', target: target.canonical, reason: 'discovery-failed'}, 502);
    }

    const rawBodyText = stringify({
        senderAddressId: body.senderAddressId,
        recipientAddressId: target.addressId,
        payload: body.payload,
    });
    const rawBodyBytes = enc.encode(rawBodyText);
    const signature = await signFederationJws(cfg.active, {
        issuerOrigin: selfOrigin,
        audienceOrigin: target.origin,
        senderAddressId: body.senderAddressId,
        recipientAddressId: target.addressId,
        bodyBytes: rawBodyBytes,
    });

    let response: Response;
    try {
        response = await fetchImpl(metadata.inboxEndpoint, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Accept: 'application/json',
                [FEDERATION_HEADER]: signature,
            },
            body: rawBodyText,
            redirect: 'manual',
            signal: AbortSignal.timeout(FEDERATION_TIMEOUT_MS),
        });
    } catch {
        return json({outcome: 'unknown', target: target.canonical, reason: 'network-error'}, 502);
    }

    const status = response.status;
    if (status >= 300 && status < 400) {
        void response.body?.cancel().catch(() => {});
        return json({outcome: 'unknown', target: target.canonical, remoteStatus: status, reason: 'redirect-refused'}, 502);
    }
    if (status === 200) {
        const parsed = await readBoundedJsonResponse(response, MAX_FEDERATION_METADATA_BYTES, FEDERATION_TIMEOUT_MS);
        if (!isObject(parsed) || parsed.outcome !== 'accepted'
            || (parsed.delivery !== 'queued' && parsed.delivery !== 'contact-requested')) {
            return json({outcome: 'unknown', target: target.canonical, remoteStatus: 200, reason: 'invalid-response'}, 502);
        }
        return json({
            outcome: 'accepted',
            delivery: parsed.delivery,
            remoteStatus: 200,
            target: target.canonical,
            ...(parsed.receipt !== undefined ? {receipt: parsed.receipt} : {}),
            ...(parsed.relation !== undefined ? {relation: parsed.relation} : {}),
        }, 200);
    }
    if (REJECTED_STATUSES.has(status)) {
        const parsed = await readBoundedJsonResponse(response, MAX_FEDERATION_METADATA_BYTES, FEDERATION_TIMEOUT_MS);
        const remoteCode = isObject(parsed) && typeof parsed.code === 'string' && parsed.code.length <= 64
            ? parsed.code
            : undefined;
        const result = json({
            outcome: 'rejected',
            target: target.canonical,
            remoteStatus: status,
            ...(remoteCode !== undefined ? {code: remoteCode} : {}),
        }, status === 429 ? 429 : 422);
        const retryAfter = response.headers.get('Retry-After');
        if (status === 429 && retryAfter && /^[1-9]\d{0,5}$/.test(retryAfter)) {
            result.headers.set('Retry-After', retryAfter);
        }
        return result;
    }
    void response.body?.cancel().catch(() => {});
    return json({outcome: 'unknown', target: target.canonical, remoteStatus: status, reason: 'remote-error'}, 502);
}
