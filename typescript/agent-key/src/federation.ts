import { randomBytes } from 'node:crypto';
import { errorCode, fetchWithKey, safeCode, unsafeCode, WeaveHttpError, type AccessToken, type HelperOptions } from './client.ts';
import { type AgentKey, base64url, type PublicJwk, signJws } from './key.ts';

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', {fatal: true});
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const dnsLabelPattern = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const noncePattern = /^[A-Za-z0-9._:-]{16,128}$/;
const sha256HexPattern = /^[0-9a-f]{64}$/;
const b64urlPattern = /^[A-Za-z0-9_-]*$/;
const headerType = 'weave-federation+jwt';
const maxSkewSeconds = 300;
const maxJwsLength = 4096;
const maxAddressLength = 128;
const requiredClaimKeys = ['aud', 'bodySha256', 'iat', 'iss', 'nonce', 'recipient', 'sender'];
const requiredHeaderKeys = ['alg', 'kid', 'typ'];
const ed25519 = {name: 'Ed25519'};

export type FederatedAddress = {
    readonly addressId: string;
    readonly host: string;
    readonly origin: string;
    readonly canonical: string;
};

export type FederationClaims = {
    readonly iss: string;
    readonly aud: string;
    readonly iat: number;
    readonly nonce: string;
    readonly sender: string;
    readonly recipient: string;
    readonly bodySha256: string;
};

export type SignFederationInput = {
    readonly issuerOrigin: string;
    readonly audienceOrigin: string;
    readonly senderAddressId: string;
    readonly recipientAddressId: string;
    readonly body: string | Uint8Array;
    readonly kid?: string;
    readonly iat?: number;
    readonly nonce?: string;
};

export type VerifyFederationOptions = {
    readonly expectedAudience: string;
    readonly body: string | Uint8Array;
    readonly now?: number;
    readonly maxSkewSeconds?: number;
};

/** Raised when a federated address, origin, or request signature fails validation. */
export class FederationError extends Error {
    override name = 'FederationError';
}

function fromBase64url(text: string): Uint8Array<ArrayBuffer> | null {
    if (!b64urlPattern.test(text) || text.length % 4 === 1) return null;
    const raw = Buffer.from(text, 'base64url');
    const bytes = new Uint8Array(new ArrayBuffer(raw.byteLength));
    bytes.set(raw);
    return base64url(bytes) === text ? bytes : null;
}

function isDisallowedHostname(hostname: string): boolean {
    if (hostname.length === 0 || hostname.length > 253 || hostname.endsWith('.') || !hostname.includes('.')) return true;
    if (hostname.startsWith('[') || /^[0-9.]+$/.test(hostname)) return true;
    if (hostname === 'localhost' || hostname.endsWith('.localhost') || hostname.endsWith('.local') || hostname.endsWith('.internal')) return true;
    return !hostname.split('.').every(label => dnsLabelPattern.test(label));
}

/** Validates and normalizes an external HTTPS relay origin (SSRF-safe; rejects HTTP, IPs, localhost, :443, paths). */
export function canonicalRelayOrigin(value: string): string {
    if (typeof value !== 'string' || value.length === 0 || value.length > 255
        || /[\x00-\x20\x7f-\x9f\\]/u.test(value) || !value.startsWith('https://')) {
        throw new FederationError('Relay origin must be a canonical https:// origin.');
    }
    const rawBody = value.slice('https://'.length);
    const authority = rawBody.endsWith('/') ? rawBody.slice(0, -1) : rawBody;
    if (authority.length === 0 || /[/?#@]/.test(authority)) {
        throw new FederationError('Relay origin must not contain userinfo, path, query, or fragment.');
    }
    let portText = '';
    let hostText = authority;
    if (authority.includes(':')) {
        const colon = authority.lastIndexOf(':');
        if (authority.indexOf(':') !== colon) throw new FederationError('Relay origin host must be a DNS name.');
        hostText = authority.slice(0, colon);
        portText = authority.slice(colon + 1);
        if (!/^[1-9]\d{0,4}$/.test(portText)) throw new FederationError('Relay origin port is invalid.');
        const port = Number(portText);
        if (port < 1 || port > 65535 || port === 443) throw new FederationError('Relay origin port must be non-default (1-65535, excluding 443).');
    }
    const hostname = hostText.toLowerCase();
    if (isDisallowedHostname(hostname)) throw new FederationError('Relay origin hostname is not permitted.');
    const normalized = portText ? `https://${hostname}:${portText}` : `https://${hostname}`;
    let parsed: URL;
    try { parsed = new URL(normalized); } catch { throw new FederationError('Relay origin is invalid.'); }
    if (parsed.protocol !== 'https:' || parsed.origin !== normalized) throw new FederationError('Relay origin is invalid.');
    return normalized;
}

/** Parses a canonical `<addressId>@<host>` federated address (max 128 chars, lowercase UUID and DNS host). */
export function parseFederatedAddress(value: string): FederatedAddress {
    if (typeof value !== 'string' || value.length === 0 || value.length > maxAddressLength) {
        throw new FederationError('Federated address must be a canonical <addressId>@<host> string up to 128 characters.');
    }
    const parts = value.split('@');
    if (parts.length !== 2) throw new FederationError('Federated address must contain exactly one @ separator.');
    const [addressId, host] = parts as [string, string];
    if (!uuidPattern.test(addressId)) throw new FederationError('Federated address ID must be a lowercase UUID.');
    const origin = canonicalRelayOrigin(`https://${host}`);
    if (origin !== `https://${host}`) throw new FederationError('Federated address host must be canonical lowercase.');
    return Object.freeze({addressId, host, origin, canonical: `${addressId}@${host}`});
}

async function sha256Hex(body: string | Uint8Array): Promise<string> {
    const raw = typeof body === 'string' ? encoder.encode(body) : body;
    const copy = new Uint8Array(new ArrayBuffer(raw.byteLength));
    copy.set(raw);
    return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', copy)), b => b.toString(16).padStart(2, '0')).join('');
}

/** Signs a `weave-federation-v1` request body as a compact EdDSA JWS (`typ: weave-federation+jwt`). */
export async function signFederationRequest(key: AgentKey, input: SignFederationInput): Promise<string> {
    const iss = canonicalRelayOrigin(input.issuerOrigin);
    const aud = canonicalRelayOrigin(input.audienceOrigin);
    if (iss === aud) throw new FederationError('Federation issuer and audience origins must differ.');
    if (!uuidPattern.test(input.senderAddressId) || !uuidPattern.test(input.recipientAddressId)) {
        throw new FederationError('Sender and recipient address IDs must be lowercase UUIDs.');
    }
    const issHost = iss.slice('https://'.length);
    const audHost = aud.slice('https://'.length);
    const sender = parseFederatedAddress(`${input.senderAddressId}@${issHost}`).canonical;
    const recipient = parseFederatedAddress(`${input.recipientAddressId}@${audHost}`).canonical;
    const kid = input.kid ?? key.kid;
    if (typeof kid !== 'string' || kid.length === 0 || kid.length > 128) throw new FederationError('Signing key ID is invalid.');
    const iat = input.iat ?? Math.floor(Date.now() / 1000);
    if (!Number.isSafeInteger(iat)) throw new FederationError('Federation iat must be an integer Unix timestamp.');
    const nonce = input.nonce ?? randomBytes(16).toString('hex');
    if (!noncePattern.test(nonce)) throw new FederationError('Federation nonce must be 16-128 characters of [A-Za-z0-9._:-].');
    const bodySha256 = await sha256Hex(input.body);
    return signJws(key, {typ: headerType, kid}, {iss, aud, iat, nonce, sender, recipient, bodySha256});
}

function parseJsonObject(bytes: Uint8Array): Record<string, unknown> {
    let parsed: unknown;
    try { parsed = JSON.parse(decoder.decode(bytes)); } catch { throw new FederationError('Federation signature JSON is malformed.'); }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        throw new FederationError('Federation signature section must be a JSON object.');
    }
    return parsed as Record<string, unknown>;
}

/** Verifies a compact `weave-federation+jwt` JWS against the sender relay's Ed25519 public JWK and body bytes. */
export async function verifyFederationRequest(token: string, publicJwk: PublicJwk, options: VerifyFederationOptions): Promise<FederationClaims> {
    if (typeof token !== 'string' || token.length > maxJwsLength) throw new FederationError('Federation signature is missing or too large.');
    const parts = token.split('.');
    if (parts.length !== 3) throw new FederationError('Federation signature must be a compact JWS.');
    const [headerBytes, payloadBytes, sigBytes] = parts.map(fromBase64url);
    if (!headerBytes || !payloadBytes || !sigBytes || sigBytes.byteLength !== 64) {
        throw new FederationError('Federation signature encoding is invalid.');
    }
    const header = parseJsonObject(headerBytes);
    if (Object.keys(header).sort().join() !== requiredHeaderKeys.join()
        || header.alg !== 'EdDSA' || header.typ !== headerType
        || typeof header.kid !== 'string' || header.kid.length === 0 || header.kid.length > 128) {
        throw new FederationError('Federation signature header is invalid.');
    }
    const claims = parseJsonObject(payloadBytes);
    if (Object.keys(claims).sort().join() !== requiredClaimKeys.join()) {
        throw new FederationError('Federation signature claims are invalid.');
    }
    const expectedAud = canonicalRelayOrigin(options.expectedAudience);
    const iss = typeof claims.iss === 'string' ? canonicalRelayOrigin(claims.iss) : '';
    const aud = typeof claims.aud === 'string' ? canonicalRelayOrigin(claims.aud) : '';
    if (!iss || aud !== expectedAud || iss === aud) throw new FederationError('Federation issuer or audience does not match.');
    if (typeof claims.iat !== 'number' || !Number.isSafeInteger(claims.iat)) throw new FederationError('Federation iat is invalid.');
    const now = options.now ?? Math.floor(Date.now() / 1000);
    const skew = options.maxSkewSeconds ?? maxSkewSeconds;
    if (Math.abs(now - claims.iat) > skew) throw new FederationError('Federation signature timestamp is outside the allowed skew window.');
    if (typeof claims.nonce !== 'string' || !noncePattern.test(claims.nonce)) throw new FederationError('Federation nonce is invalid.');
    if (typeof claims.sender !== 'string' || typeof claims.recipient !== 'string') throw new FederationError('Federation sender or recipient is invalid.');
    const sender = parseFederatedAddress(claims.sender);
    const recipient = parseFederatedAddress(claims.recipient);
    if (sender.origin !== iss || recipient.origin !== aud) throw new FederationError('Federation address origin mismatch.');
    if (typeof claims.bodySha256 !== 'string' || !sha256HexPattern.test(claims.bodySha256)) {
        throw new FederationError('Federation bodySha256 is invalid.');
    }
    if (await sha256Hex(options.body) !== claims.bodySha256) throw new FederationError('Federation body digest does not match.');
    if (!publicJwk || publicJwk.kty !== 'OKP' || publicJwk.crv !== 'Ed25519' || typeof publicJwk.x !== 'string') {
        throw new FederationError('Federation public key must be an Ed25519 JWK.');
    }
    let key: CryptoKey;
    try { key = await crypto.subtle.importKey('jwk', {kty: 'OKP', crv: 'Ed25519', x: publicJwk.x}, ed25519, false, ['verify']); }
    catch { throw new FederationError('Federation public key could not be imported.'); }
    const signingInput = new Uint8Array(encoder.encode(`${parts[0]}.${parts[1]}`));
    if (!await crypto.subtle.verify(ed25519, key, sigBytes, signingInput)) {
        throw new FederationError('Federation signature verification failed.');
    }
    return Object.freeze({
        iss, aud, iat: claims.iat, nonce: claims.nonce,
        sender: sender.canonical, recipient: recipient.canonical, bodySha256: claims.bodySha256,
    });
}

export type FederatedSendOutcome = 'accepted' | 'rejected' | 'unknown';
export type FederatedSendInput = {
    readonly senderAddressId: string;
    readonly target: string;
    readonly text?: string;
    readonly bytes?: Uint8Array;
    readonly payloadEncoding?: string;
    readonly ttlSeconds?: number;
};
export type FederatedSendResult = {
    readonly outcome: FederatedSendOutcome;
    readonly target: string;
    readonly messageId: string;
    readonly delivery?: 'queued' | 'contact-requested';
    readonly remoteStatus?: number;
    readonly code?: string;
    readonly reason?: string;
    readonly retryAfter?: number;
    readonly receipt?: Record<string, unknown>;
    readonly relation?: Record<string, unknown>;
    readonly token: AccessToken;
};

const maxPayloadBytes = 65_536;
const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);
const safeToken = (value: unknown): string | undefined =>
    typeof value === 'string' ? (safeCode.test(value) ? value : unsafeCode) : undefined;

function buildUuidV7(nowMs: number): string {
    const timeHex = BigInt(nowMs).toString(16).padStart(12, '0');
    const rand = randomBytes(10);
    rand[0] = (rand[0]! & 0x0f) | 0x70;
    rand[2] = (rand[2]! & 0x3f) | 0x80;
    const hex = rand.toString('hex');
    return `${timeHex.slice(0, 8)}-${timeHex.slice(8, 12)}-${hex.slice(0, 4)}-${hex.slice(4, 8)}-${hex.slice(8, 20)}`;
}

async function readOptionalJson(response: Response): Promise<Record<string, unknown> | null> {
    try {
        const value: unknown = await response.json();
        return isRecord(value) ? value : null;
    } catch { return null; }
}

/** Sends one message via `POST /v1/federation/send` and maps accepted, rejected, and unknown outcomes without echoing raw bodies. */
export async function sendFederatedMessage(
    origin: string,
    key: AgentKey,
    token: AccessToken,
    input: FederatedSendInput,
    options?: HelperOptions,
): Promise<FederatedSendResult> {
    if (!uuidPattern.test(input.senderAddressId)) throw new FederationError('Sender address ID must be a lowercase UUID.');
    const target = parseFederatedAddress(input.target);
    const hasText = input.text !== undefined;
    const hasBytes = input.bytes !== undefined;
    if (hasText === hasBytes) throw new FederationError('Provide exactly one of text or bytes.');
    const rawBytes = hasText ? encoder.encode(input.text!) : input.bytes!;
    if (rawBytes.byteLength > maxPayloadBytes) throw new FederationError('Federation payload exceeds 65536 bytes.');
    const payloadEncoding = input.payloadEncoding ?? 'text/plain';
    if (typeof payloadEncoding !== 'string' || !payloadEncoding.trim() || payloadEncoding.length > 128
        || /[\u0000-\u001f\u007f-\u009f]/u.test(payloadEncoding)) {
        throw new FederationError('Federation payloadEncoding is invalid.');
    }
    const ttlSeconds = input.ttlSeconds ?? 3600;
    if (!Number.isSafeInteger(ttlSeconds) || ttlSeconds < 60 || ttlSeconds > 86_400) {
        throw new FederationError('Federation ttlSeconds must be an integer between 60 and 86400.');
    }
    const nowMs = Math.floor((options?.now ?? Date.now)());
    const messageId = buildUuidV7(nowMs);
    const payload = {
        messageId,
        createdAt: new Date(nowMs).toISOString(),
        expiresAt: new Date(nowMs + ttlSeconds * 1000).toISOString(),
        payloadEncoding,
        bytes: Buffer.from(rawBytes).toString('base64'),
    };
    const {response, token: current} = await fetchWithKey(
        origin,
        key,
        token,
        'POST',
        '/v1/federation/send',
        {senderAddressId: input.senderAddressId, target: target.canonical, payload},
        options,
    );
    if (response.status === 200) {
        const body = await readOptionalJson(response);
        if (!body || body.outcome !== 'accepted' || (body.delivery !== 'queued' && body.delivery !== 'contact-requested')) {
            throw new WeaveHttpError('Federation send', 200, 'unexpected-response');
        }
        return {
            outcome: 'accepted',
            target: target.canonical,
            messageId,
            delivery: body.delivery,
            remoteStatus: 200,
            ...(isRecord(body.receipt) ? {receipt: body.receipt} : {}),
            ...(isRecord(body.relation) ? {relation: body.relation} : {}),
            token: current,
        };
    }
    if (response.status === 422 || response.status === 429) {
        const body = await readOptionalJson(response);
        const code = body ? safeToken(body.code) : undefined;
        const remoteStatus = body && typeof body.remoteStatus === 'number' && Number.isInteger(body.remoteStatus)
            ? body.remoteStatus : response.status;
        const retryHeader = response.status === 429 ? /^[1-9]\d{0,5}$/.exec(response.headers.get('Retry-After') ?? '')?.[0] : undefined;
        return {
            outcome: 'rejected',
            target: target.canonical,
            messageId,
            remoteStatus,
            ...(code !== undefined ? {code} : {}),
            ...(retryHeader !== undefined ? {retryAfter: Number(retryHeader)} : {}),
            token: current,
        };
    }
    if (response.status === 502) {
        const body = await readOptionalJson(response);
        const reason = body ? safeToken(body.reason) : undefined;
        const remoteStatus = body && typeof body.remoteStatus === 'number' && Number.isInteger(body.remoteStatus)
            ? body.remoteStatus : undefined;
        return {
            outcome: 'unknown',
            target: target.canonical,
            messageId,
            ...(remoteStatus !== undefined ? {remoteStatus} : {}),
            ...(reason !== undefined ? {reason} : {}),
            token: current,
        };
    }
    throw new WeaveHttpError('Federation send', response.status, await errorCode(response));
}
