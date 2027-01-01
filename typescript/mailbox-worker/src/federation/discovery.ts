/**
 * Federation relay discovery (`/.well-known/weave-relay.json`): serves public keys only (never `d`),
 * and fetches/caches remote metadata under strict HTTPS, redirect-refusal, byte-cap, and deadline bounds.
 */
import { type Ed25519Jwk, jwkThumbprint, publicJwk } from '../auth/jose.ts';
import type { FederationConfig } from './config.ts';
import {
    canonicalRelayOrigin,
    FEDERATION_INBOX_PATH,
    FEDERATION_METADATA_PATH,
    FEDERATION_TIMEOUT_MS,
    FEDERATION_VERSION,
    MAX_FEDERATION_METADATA_BYTES,
    readBoundedJsonResponse,
} from './wire.ts';

export type RelayMetadata = {
    readonly version: '1';
    readonly origin: string;
    readonly inboxEndpoint: string;
    readonly keys: readonly { readonly kid: string; readonly jwk: Ed25519Jwk }[];
};

const METADATA_CACHE_TTL_MS = 60_000;
const METADATA_CACHE_MAX_ENTRIES = 128;
const metadataCache = new Map<string, { metadata: RelayMetadata; expiresAt: number; refreshedOnMiss: boolean }>();

const isObject = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

/** Clears the in-isolate remote metadata cache (used by tests after key rotation). */
export function clearRelayMetadataCache(): void {
    metadataCache.clear();
}

/** Builds the public `GET /.well-known/weave-relay.json` response; never includes private key members. */
export function relayMetadataResponse(cfg: FederationConfig, origin: string): Response {
    const canonical = canonicalRelayOrigin(origin) ?? origin;
    const document = {
        version: FEDERATION_VERSION,
        origin: canonical,
        inboxEndpoint: `${canonical}${FEDERATION_INBOX_PATH}`,
        keys: cfg.verificationKeys.map(k => ({
            kid: k.kid,
            kty: k.publicJwk.kty,
            crv: k.publicJwk.crv,
            x: k.publicJwk.x,
            use: 'sig',
            alg: 'EdDSA',
        })),
    };
    return new Response(JSON.stringify(document), {
        status: 200,
        headers: {
            'Content-Type': 'application/json',
            'Cache-Control': 'public, max-age=60',
            'X-Content-Type-Options': 'nosniff',
        },
    });
}

async function parseRelayMetadata(value: unknown, expectedOrigin: string): Promise<RelayMetadata | null> {
    if (!isObject(value)) return null;
    if (value.version !== FEDERATION_VERSION) return null;
    if (value.origin !== expectedOrigin) return null;
    if (value.inboxEndpoint !== `${expectedOrigin}${FEDERATION_INBOX_PATH}`) return null;
    if (!Array.isArray(value.keys) || value.keys.length === 0 || value.keys.length > 16) return null;
    const keys: { kid: string; jwk: Ed25519Jwk }[] = [];
    for (const entry of value.keys) {
        if (!isObject(entry)) return null;
        const jwk = publicJwk(entry);
        if (!jwk) return null;
        const kid = entry.kid === undefined
            ? await jwkThumbprint(jwk)
            : (typeof entry.kid === 'string' && entry.kid.length > 0 && entry.kid.length <= 128 && !/[\x00-\x20\x7f-\x9f]/u.test(entry.kid) ? entry.kid : null);
        if (!kid) return null;
        if (!keys.some(existing => existing.kid === kid)) keys.push({kid, jwk});
    }
    return {version: '1', origin: expectedOrigin, inboxEndpoint: `${expectedOrigin}${FEDERATION_INBOX_PATH}`, keys};
}

/** Fetches and validates a remote relay's `/.well-known/weave-relay.json`, cached for 60s (max 128 entries).
 * `forceRefresh` allows at most one refresh per TTL window per origin to absorb key rotation without amplification. */
export async function fetchRelayMetadata(
    origin: string,
    fetchImpl: typeof fetch = fetch,
    options?: { forceRefresh?: boolean },
): Promise<RelayMetadata | null> {
    const canonical = canonicalRelayOrigin(origin);
    if (!canonical) return null;
    const now = Date.now();
    const cached = metadataCache.get(canonical);
    if (cached && cached.expiresAt > now) {
        if (!options?.forceRefresh || cached.refreshedOnMiss) return cached.metadata;
    } else if (cached) {
        metadataCache.delete(canonical);
    }

    let response: Response;
    try {
        response = await fetchImpl(`${canonical}${FEDERATION_METADATA_PATH}`, {
            method: 'GET',
            headers: {Accept: 'application/json'},
            redirect: 'manual',
            signal: AbortSignal.timeout(FEDERATION_TIMEOUT_MS),
        });
    } catch { return null; }
    if (response.status !== 200) {
        void response.body?.cancel().catch(() => {});
        return null;
    }
    const contentType = (response.headers.get('Content-Type') ?? '').split(';')[0]!.trim().toLowerCase();
    if (contentType !== 'application/json') {
        void response.body?.cancel().catch(() => {});
        return null;
    }
    const raw = await readBoundedJsonResponse(response, MAX_FEDERATION_METADATA_BYTES, FEDERATION_TIMEOUT_MS);
    const metadata = await parseRelayMetadata(raw, canonical);
    if (!metadata) return null;
    if (metadataCache.size >= METADATA_CACHE_MAX_ENTRIES) {
        const oldest = metadataCache.keys().next().value;
        if (oldest !== undefined) metadataCache.delete(oldest);
    }
    metadataCache.set(canonical, {metadata, expiresAt: now + METADATA_CACHE_TTL_MS, refreshedOnMiss: Boolean(options?.forceRefresh)});
    return metadata;
}
