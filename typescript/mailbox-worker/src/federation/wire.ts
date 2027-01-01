/**
 * Wire primitives for opt-in multi-host federation (`weave-federation-v1`).
 * Reuses Ed25519 JWS helpers from `../auth/jose.ts` and mirrors `typescript/agent-key/src/federation.ts`.
 */
import { base64url, type CompactJws, type Ed25519Jwk, parseJws, verifyJws } from '../auth/jose.ts';
import { enc, Problem } from '../core/wire.ts';

export const FEDERATION_HEADER = 'X-Weave-Federation-Signature';
export const FEDERATION_TYPE = 'weave-federation+jwt';
export const FEDERATION_VERSION = '1';
export const FEDERATION_INBOX_PATH = '/v1/federation/messages';
export const FEDERATION_METADATA_PATH = '/.well-known/weave-relay.json';
export const FEDERATION_MAX_SKEW_SECONDS = 300;
export const FEDERATION_TIMEOUT_MS = 5_000;
export const MAX_FEDERATION_METADATA_BYTES = 32_768;
export const MAX_FEDERATION_BODY_BYTES = 131_072;
export const MAX_FEDERATION_JWS_LENGTH = 4_096;

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const dnsLabelPattern = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const noncePattern = /^[A-Za-z0-9._:-]{16,128}$/;
const sha256HexPattern = /^[0-9a-f]{64}$/;
const requiredHeaderKeys = ['alg', 'kid', 'typ'];
const requiredClaimKeys = ['aud', 'bodySha256', 'iat', 'iss', 'nonce', 'recipient', 'sender'];

export type FederatedAddress = {
    readonly addressId: string;
    readonly host: string;
    readonly origin: string;
    readonly canonical: string;
};

export type FederationClaims = {
    readonly kid: string;
    readonly iss: string;
    readonly aud: string;
    readonly iat: number;
    readonly nonce: string;
    readonly sender: string;
    readonly senderAddressId: string;
    readonly recipient: string;
    readonly recipientAddressId: string;
    readonly bodySha256: string;
};

export type ParsedFederationJws = {
    readonly jws: CompactJws;
    readonly claims: FederationClaims;
};

export type SigningRelayKey = {
    readonly kid: string;
    readonly publicJwk: Ed25519Jwk;
    readonly privateKey: CryptoKey;
};

function isDisallowedHostname(hostname: string): boolean {
    if (hostname.length === 0 || hostname.length > 253 || hostname.endsWith('.') || !hostname.includes('.')) return true;
    if (hostname.startsWith('[') || /^[0-9.]+$/.test(hostname)) return true;
    if (hostname === 'localhost' || hostname.endsWith('.localhost') || hostname.endsWith('.local') || hostname.endsWith('.internal')) return true;
    return !hostname.split('.').every(label => dnsLabelPattern.test(label));
}

/** Validates and normalizes an external HTTPS relay origin; returns null for any disallowed or malformed origin. */
export function canonicalRelayOrigin(value: unknown): string | null {
    if (typeof value !== 'string' || value.length === 0 || value.length > 255
        || /[\x00-\x20\x7f-\x9f\\]/u.test(value) || !value.startsWith('https://')) {
        return null;
    }
    const rawBody = value.slice('https://'.length);
    const authority = rawBody.endsWith('/') ? rawBody.slice(0, -1) : rawBody;
    if (authority.length === 0 || /[/?#@]/.test(authority)) return null;
    let portText = '';
    let hostText = authority;
    if (authority.includes(':')) {
        const colon = authority.lastIndexOf(':');
        if (authority.indexOf(':') !== colon) return null;
        hostText = authority.slice(0, colon);
        portText = authority.slice(colon + 1);
        if (!/^[1-9]\d{0,4}$/.test(portText)) return null;
        const port = Number(portText);
        if (port < 1 || port > 65535 || port === 443) return null;
    }
    const hostname = hostText.toLowerCase();
    if (isDisallowedHostname(hostname)) return null;
    const normalized = portText ? `https://${hostname}:${portText}` : `https://${hostname}`;
    let parsed: URL;
    try { parsed = new URL(normalized); } catch { return null; }
    return parsed.protocol === 'https:' && parsed.origin === normalized ? normalized : null;
}

/** Parses a canonical `<addressId>@<host>` federated address (max 128 chars); returns null if invalid. */
export function parseFederatedAddress(value: unknown): FederatedAddress | null {
    if (typeof value !== 'string' || value.length === 0 || value.length > 128) return null;
    const parts = value.split('@');
    if (parts.length !== 2) return null;
    const [addressId, host] = parts as [string, string];
    if (!uuidPattern.test(addressId)) return null;
    const origin = canonicalRelayOrigin(`https://${host}`);
    if (!origin || origin !== `https://${host}`) return null;
    return {addressId, host, origin, canonical: `${addressId}@${host}`};
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
    const copy = new Uint8Array(new ArrayBuffer(bytes.byteLength));
    copy.set(bytes);
    return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', copy)), b => b.toString(16).padStart(2, '0')).join('');
}

export async function signFederationJws(
    key: SigningRelayKey,
    input: {
        issuerOrigin: string;
        audienceOrigin: string;
        senderAddressId: string;
        recipientAddressId: string;
        bodyBytes: Uint8Array;
        iat?: number;
        nonce?: string;
    },
): Promise<string> {
    const iss = canonicalRelayOrigin(input.issuerOrigin);
    const aud = canonicalRelayOrigin(input.audienceOrigin);
    if (!iss || !aud || iss === aud) throw new Error('Invalid federation origin pair.');
    const sender = parseFederatedAddress(`${input.senderAddressId}@${iss.slice('https://'.length)}`);
    const recipient = parseFederatedAddress(`${input.recipientAddressId}@${aud.slice('https://'.length)}`);
    if (!sender || !recipient) throw new Error('Invalid federation address pair.');
    const iat = input.iat ?? Math.floor(Date.now() / 1000);
    const nonce = input.nonce ?? Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('');
    const bodySha256 = await sha256Hex(input.bodyBytes);
    const header = base64url(enc.encode(JSON.stringify({alg: 'EdDSA', typ: FEDERATION_TYPE, kid: key.kid})));
    const payload = base64url(enc.encode(JSON.stringify({
        iss, aud, iat, nonce,
        sender: sender.canonical,
        recipient: recipient.canonical,
        bodySha256,
    })));
    const signingInput = enc.encode(`${header}.${payload}`);
    const sig = new Uint8Array(await crypto.subtle.sign({name: 'Ed25519'}, key.privateKey, signingInput));
    return `${header}.${payload}.${base64url(sig)}`;
}

/** Parses and validates header/claims of a federation JWS without yet fetching remote metadata. */
export function parseFederationJws(
    token: string | null,
    expectedAudience: string,
    bodySha256: string,
    nowSeconds: number = Math.floor(Date.now() / 1000),
): ParsedFederationJws | null {
    if (!token) return null;
    const jws = parseJws(token, MAX_FEDERATION_JWS_LENGTH);
    if (!jws) return null;
    const {header, payload} = jws;
    if (Object.keys(header).sort().join() !== requiredHeaderKeys.join()
        || header.alg !== 'EdDSA' || header.typ !== FEDERATION_TYPE
        || typeof header.kid !== 'string' || header.kid.length === 0 || header.kid.length > 128) {
        return null;
    }
    if (Object.keys(payload).sort().join() !== requiredClaimKeys.join()) return null;
    const expectedAud = canonicalRelayOrigin(expectedAudience);
    const iss = canonicalRelayOrigin(payload.iss);
    const aud = canonicalRelayOrigin(payload.aud);
    if (!expectedAud || !iss || aud !== expectedAud || iss === aud) return null;
    if (typeof payload.iat !== 'number' || !Number.isSafeInteger(payload.iat)) return null;
    if (Math.abs(nowSeconds - payload.iat) > FEDERATION_MAX_SKEW_SECONDS) return null;
    if (typeof payload.nonce !== 'string' || !noncePattern.test(payload.nonce)) return null;
    const sender = parseFederatedAddress(payload.sender);
    const recipient = parseFederatedAddress(payload.recipient);
    if (!sender || !recipient || sender.origin !== iss || recipient.origin !== aud) return null;
    if (typeof payload.bodySha256 !== 'string' || !sha256HexPattern.test(payload.bodySha256) || payload.bodySha256 !== bodySha256) {
        return null;
    }
    return {
        jws,
        claims: {
            kid: header.kid,
            iss,
            aud,
            iat: payload.iat,
            nonce: payload.nonce,
            sender: sender.canonical,
            senderAddressId: sender.addressId,
            recipient: recipient.canonical,
            recipientAddressId: recipient.addressId,
            bodySha256: payload.bodySha256,
        },
    };
}

export async function verifyFederationJws(parsed: ParsedFederationJws, jwk: Ed25519Jwk): Promise<boolean> {
    return verifyJws(parsed.jws, jwk);
}

/** Reads a remote JSON response under one whole-stream deadline and byte cap. Returns null on any failure. */
export async function readBoundedJsonResponse(
    response: Response,
    maxBytes: number = MAX_FEDERATION_METADATA_BYTES,
    timeoutMs: number = FEDERATION_TIMEOUT_MS,
): Promise<unknown | null> {
    const reader = response.body?.getReader();
    if (!reader) return null;
    const decoder = new TextDecoder('utf-8', {fatal: true});
    let raw = '';
    let size = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), timeoutMs); });
    try {
        while (true) {
            const part = await Promise.race([reader.read(), deadline]);
            if (part === null) return null;
            if (part.done) break;
            size += part.value.byteLength;
            if (size > maxBytes) return null;
            raw += decoder.decode(part.value, {stream: true});
        }
        raw += decoder.decode();
    } catch (error) {
        if (error instanceof Problem) throw error;
        return null;
    } finally {
        if (timer !== undefined) clearTimeout(timer);
        void reader.cancel().catch(() => {});
        reader.releaseLock();
    }
    try { return JSON.parse(raw); } catch { return null; }
}
