/**
 * Opt-in configuration loader for multi-host federation (`weave-federation-v1`).
 * Returns `null` when `FEDERATION_ENABLED !== 'true'`; fails closed with `503 storage` on malformed settings.
 */
import { type Ed25519Jwk, fromBase64url, jwkThumbprint, publicJwk } from '../auth/jose.ts';
import type { Env } from '../storage/database.ts';
import { enc, fail } from '../core/wire.ts';
import { canonicalRelayOrigin, type SigningRelayKey } from './wire.ts';

export type VerificationRelayKey = {
    readonly kid: string;
    readonly publicJwk: Ed25519Jwk;
};

export type FederationConfig = {
    readonly active: SigningRelayKey;
    readonly verificationKeys: readonly VerificationRelayKey[];
    readonly allowedOrigins: ReadonlySet<string> | null;
    readonly blockedOrigins: ReadonlySet<string>;
};

const isObject = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);
const privateMembers = new Set(['kty', 'crv', 'x', 'd', 'kid', 'alg', 'use']);

function validKid(value: unknown): string | null {
    if (typeof value !== 'string' || value.length === 0 || value.length > 128 || /[\x00-\x20\x7f-\x9f]/u.test(value)) return null;
    return value;
}

async function importSigningKey(raw: unknown): Promise<SigningRelayKey> {
    if (!isObject(raw) || Object.keys(raw).some(k => !privateMembers.has(k))) fail(503, 'storage');
    if (raw.kty !== 'OKP' || raw.crv !== 'Ed25519' || typeof raw.x !== 'string' || typeof raw.d !== 'string') fail(503, 'storage');
    const pub = publicJwk({kty: raw.kty, crv: raw.crv, x: raw.x});
    const dBytes = fromBase64url(raw.d);
    if (!pub || !dBytes || dBytes.byteLength !== 32) fail(503, 'storage');
    if (raw.alg !== undefined && raw.alg !== 'EdDSA' && raw.alg !== 'Ed25519') fail(503, 'storage');
    if (raw.use !== undefined && raw.use !== 'sig') fail(503, 'storage');
    const kid = raw.kid === undefined ? await jwkThumbprint(pub) : validKid(raw.kid);
    if (!kid) fail(503, 'storage');
    let privateKey: CryptoKey;
    let verifyKey: CryptoKey;
    try {
        privateKey = await crypto.subtle.importKey('jwk', {kty: 'OKP', crv: 'Ed25519', x: pub.x, d: raw.d}, {name: 'Ed25519'}, false, ['sign']);
        verifyKey = await crypto.subtle.importKey('jwk', pub, {name: 'Ed25519'}, false, ['verify']);
    } catch { fail(503, 'storage'); }
    const probe = enc.encode('weave-federation-key-check');
    const sig = await crypto.subtle.sign({name: 'Ed25519'}, privateKey, probe);
    if (!await crypto.subtle.verify({name: 'Ed25519'}, verifyKey, sig, probe)) fail(503, 'storage');
    return {kid, publicJwk: pub, privateKey};
}

async function importVerifyOnlyKey(raw: unknown): Promise<VerificationRelayKey> {
    if (!isObject(raw)) fail(503, 'storage');
    const pub = publicJwk(raw);
    if (!pub) fail(503, 'storage');
    const kid = raw.kid === undefined ? await jwkThumbprint(pub) : validKid(raw.kid);
    if (!kid) fail(503, 'storage');
    return {kid, publicJwk: pub};
}

function parseOriginList(raw: string | undefined): Set<string> | null {
    if (raw === undefined) return null;
    if (raw.trim() === '') fail(503, 'storage');
    const entries = raw.split(',');
    const origins = new Set<string>();
    for (const entry of entries) {
        const canonical = canonicalRelayOrigin(entry.trim());
        if (!canonical) fail(503, 'storage');
        origins.add(canonical);
    }
    return origins;
}

const configCache = new Map<string, FederationConfig>();

/** Loads and validates federation configuration; returns null when disabled, throws 503 storage when misconfigured. */
export async function federationConfig(env: Env): Promise<FederationConfig | null> {
    if (env.FEDERATION_ENABLED === undefined || env.FEDERATION_ENABLED === 'false') return null;
    if (env.FEDERATION_ENABLED !== 'true') fail(503, 'storage');
    const keyRaw = env.FEDERATION_SIGNING_KEY;
    if (typeof keyRaw !== 'string' || keyRaw.trim() === '') fail(503, 'storage');
    const cacheKey = `${keyRaw}\0${env.FEDERATION_ALLOWED_ORIGINS ?? ''}\0${env.FEDERATION_BLOCKED_ORIGINS ?? ''}`;
    const cached = configCache.get(cacheKey);
    if (cached) return cached;

    let parsed: unknown;
    try { parsed = JSON.parse(keyRaw); } catch { fail(503, 'storage'); }
    if (!isObject(parsed)) fail(503, 'storage');

    let active: SigningRelayKey;
    const verificationKeys: VerificationRelayKey[] = [];
    if ('active' in parsed) {
        const extra = Object.keys(parsed).some(k => k !== 'active' && k !== 'verifyOnly');
        if (extra) fail(503, 'storage');
        active = await importSigningKey(parsed.active);
        verificationKeys.push({kid: active.kid, publicJwk: active.publicJwk});
        if (parsed.verifyOnly !== undefined) {
            if (!Array.isArray(parsed.verifyOnly) || parsed.verifyOnly.length > 8) fail(503, 'storage');
            for (const entry of parsed.verifyOnly) {
                const verifyKey = await importVerifyOnlyKey(entry);
                if (!verificationKeys.some(k => k.kid === verifyKey.kid)) verificationKeys.push(verifyKey);
            }
        }
    } else {
        active = await importSigningKey(parsed);
        verificationKeys.push({kid: active.kid, publicJwk: active.publicJwk});
    }

    const allowedOrigins = parseOriginList(env.FEDERATION_ALLOWED_ORIGINS);
    const blockedOrigins = parseOriginList(env.FEDERATION_BLOCKED_ORIGINS) ?? new Set<string>();
    const cfg: FederationConfig = {active, verificationKeys, allowedOrigins, blockedOrigins};
    if (configCache.size >= 16) configCache.clear();
    configCache.set(cacheKey, cfg);
    return cfg;
}

/** Returns true when `origin` is permitted by the relay's blocklist and optional allowlist. */
export function isOriginAllowed(cfg: FederationConfig, origin: string): boolean {
    if (cfg.blockedOrigins.has(origin)) return false;
    if (cfg.allowedOrigins !== null && !cfg.allowedOrigins.has(origin)) return false;
    return true;
}
