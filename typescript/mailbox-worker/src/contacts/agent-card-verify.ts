/**
 * Verifies an address's published A2A Agent Card against `https://<host>/.well-known/agent-card.json` (roadmap #586 R6, #613).
 * Compares the canonical SHA-256 digest of the fetched validated card with the stored card. Refuses redirects, plain HTTP,
 * IP literals, localhost, this Worker's own origin, non-JSON responses and bodies over 32 KiB, and never echoes remote bodies
 * or network errors. Re-checks the stored card inside the commit transaction so concurrent edits fail with 409 conflict.
 */
import { atomic, type Env, type Transaction } from '../storage/database.ts';
import { apiInstant } from '../core/time.ts';
import { fail, invalidField, Problem, uuid } from '../core/wire.ts';
import { canonicalCardDigest, checkAgentCard, MAX_CARD_BYTES } from './agent-cards.ts';

export const verifyTimeoutMs = 5_000;

function wellKnownUrl(interfaceUrl: unknown, selfOrigin: string): string | null {
    if (typeof interfaceUrl !== 'string' || interfaceUrl.length > 2048 || /[\x00-\x20\\]/u.test(interfaceUrl) || !interfaceUrl.startsWith('https://')) return null;
    let url: URL;
    try { url = new URL(interfaceUrl); } catch { return null; }
    if (url.protocol !== 'https:' || url.username !== '' || url.password !== '' || url.hash !== '') return null;
    if (url.hostname.endsWith('.')) return null;
    const host = url.hostname;
    if (host.startsWith('[') || /^[0-9.]+$/.test(host) || host === 'localhost' || host.endsWith('.localhost')) return null;
    let normalizedSelf = selfOrigin;
    try { normalizedSelf = new URL(selfOrigin).origin; } catch { /* Keep literal fallback when selfOrigin is not a URL. */ }
    if (url.origin === normalizedSelf) return null;
    return new URL('/.well-known/agent-card.json', url.origin).href;
}

async function readBoundedJson(response: Response): Promise<unknown> {
    const reader = response.body?.getReader();
    if (!reader) invalidField('agentCard', 'remote well-known endpoint returned an empty body');
    const decoder = new TextDecoder('utf-8', {fatal: true});
    let raw = '', size = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), verifyTimeoutMs); });
    try {
        while (true) {
            const part = await Promise.race([reader!.read(), deadline]);
            if (part === null) invalidField('agentCard', 'remote well-known response timed out');
            if (part!.done) break;
            size += part!.value.byteLength;
            if (size > MAX_CARD_BYTES) invalidField('agentCard', 'remote well-known Agent Card exceeds 32 KiB');
            raw += decoder.decode(part!.value, {stream: true});
        }
        raw += decoder.decode();
    } catch (error) {
        if (error instanceof Problem) throw error;
        invalidField('agentCard', 'remote well-known Agent Card could not be read');
    } finally {
        if (timer !== undefined) clearTimeout(timer);
        void reader!.cancel().catch(() => {});
        reader!.releaseLock();
    }
    try { return JSON.parse(raw); } catch { return invalidField('agentCard', 'remote well-known endpoint returned invalid JSON'); }
}

/** Verifies the caller's published Agent Card for `addressId` via `/.well-known/agent-card.json` and records the proof. */
export async function verifyAgentCard(
    env: Env,
    owner: string,
    addressId: string,
    origin: string,
    guard: (tx: Transaction) => Promise<void> = async () => {},
    fetchImpl: typeof fetch = fetch
): Promise<{
    addressId: string;
    verified: true;
    method: 'well-known';
    verifiedUrl: string;
    cardSha256: string;
    verifiedAt: string;
}> {
    uuid(addressId);
    const snapshot = await atomic(env.db, async tx => {
        await guard(tx);
        const address = await tx.get('card', '', addressId);
        if (!address || !address._address || address._deleted || address.ownerMailboxId !== owner) fail(404, 'unavailable');
        if (!address._address.isPublic) invalidField('addressId', 'must be a public address');
        const row = await tx.db.prepare('SELECT card_json FROM address_agent_cards WHERE address_id=? AND account_id=?')
            .bind(addressId, owner).first<{card_json: string}>();
        if (!row) fail(404, 'unavailable');
        const storedCard = checkAgentCard(JSON.parse(row.card_json));
        const interfaces = storedCard.supportedInterfaces as {url?: unknown}[] | undefined;
        const verifiedUrl = wellKnownUrl(interfaces?.[0]?.url, origin);
        if (!verifiedUrl) invalidField('agentCard', 'primary interface must be a public https host outside this service');
        return {verifiedUrl, expectedDigest: await canonicalCardDigest(storedCard)};
    });

    let response: Response;
    try {
        response = await fetchImpl(snapshot.verifiedUrl, {
            method: 'GET',
            headers: {Accept: 'application/json'},
            redirect: 'manual',
            signal: AbortSignal.timeout(verifyTimeoutMs)
        });
    } catch {
        return invalidField('agentCard', 'could not fetch remote well-known Agent Card');
    }
    if (response.status !== 200) {
        void response.body?.cancel().catch(() => {});
        invalidField('agentCard', 'remote well-known endpoint did not return HTTP 200');
    }
    const contentType = (response.headers.get('Content-Type') ?? '').split(';')[0]!.trim().toLowerCase();
    if (contentType !== 'application/json') {
        void response.body?.cancel().catch(() => {});
        invalidField('agentCard', 'remote well-known endpoint did not return application/json');
    }
    const parsed = await readBoundedJson(response);
    let remoteCard: Record<string, unknown>;
    try {
        remoteCard = checkAgentCard(parsed);
    } catch {
        return invalidField('agentCard', 'remote well-known document is not a valid Agent Card');
    }
    const remoteDigest = await canonicalCardDigest(remoteCard);
    if (remoteDigest !== snapshot.expectedDigest) {
        invalidField('agentCard', 'remote well-known Agent Card does not match the published card');
    }

    return atomic(env.db, async tx => {
        await guard(tx);
        const address = await tx.get('card', '', addressId);
        if (!address || !address._address || address._deleted || !address._address.isPublic || address.ownerMailboxId !== owner)
            fail(404, 'unavailable');
        const row = await tx.db.prepare('SELECT card_json FROM address_agent_cards WHERE address_id=? AND account_id=?')
            .bind(addressId, owner).first<{card_json: string}>();
        if (!row) fail(404, 'unavailable');
        const currentDigest = await canonicalCardDigest(checkAgentCard(JSON.parse(row.card_json)));
        if (currentDigest !== snapshot.expectedDigest) fail(409, 'conflict');
        const now = tx.store.now;
        tx.writes.push(tx.db.prepare(`INSERT INTO address_agent_card_verifications(address_id,account_id,method,card_sha256,verified_at)
            VALUES(?,?,'well-known',?,CAST(? AS INTEGER))
            ON CONFLICT(address_id) DO UPDATE SET account_id=excluded.account_id,method=excluded.method,
            card_sha256=excluded.card_sha256,verified_at=excluded.verified_at`)
            .bind(addressId, owner, currentDigest, now.toString()));
        return {
            addressId,
            verified: true as const,
            method: 'well-known' as const,
            verifiedUrl: snapshot.verifiedUrl,
            cardSha256: currentDigest,
            verifiedAt: apiInstant(now)
        };
    });
}
