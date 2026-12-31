import { createPrivateKey, createPublicKey } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { base64url, KeyFileError, writeNewKeyFile } from './key.ts';

/** Media type identifying a `weave-e2ee-v1` encrypted payload carried as opaque bytes by the Weave relay. */
export const e2eeMediaType = 'application/vnd.weave.e2ee.v1+json';

const e2eeAlgorithm = 'X25519-HKDF-SHA256-AES256GCM';
const x25519 = {name: 'X25519'};
const maxKeyFileBytes = 4096;
const privateMembers = ['crv', 'd', 'kty', 'x'];
const publicMembers = ['crv', 'kty', 'x'];
const envelopeMembers = ['alg', 'ct', 'epk', 'iv', 'kid', 'v'];
const b64urlPattern = /^[A-Za-z0-9_-]*$/;
const encoder = new TextEncoder();

export type EncryptionPublicJwk = {kty: 'OKP'; crv: 'X25519'; x: string};
/** A loaded X25519 encryption key. The private key stays inside a non-extractable CryptoKey closure. */
export type EncryptionKey = {
    readonly kid: string;
    readonly publicJwk: EncryptionPublicJwk;
    deriveShared(ephemeralPublicJwk: EncryptionPublicJwk): Promise<Uint8Array<ArrayBuffer>>;
};
/** Version-1 client-side E2EE envelope (`weave-e2ee-v1`). */
export type E2eeEnvelope = {
    v: 1;
    alg: typeof e2eeAlgorithm;
    kid: string;
    epk: EncryptionPublicJwk;
    iv: string;
    ct: string;
};

/** Raised when encryption/decryption input, envelope structure, or authentication fails; never echoes plaintext or key material. */
export class E2eeError extends Error {
    override name = 'E2eeError';
}

function fromBase64url(text: string): Uint8Array<ArrayBuffer> | null {
    if (!b64urlPattern.test(text) || text.length % 4 === 1) return null;
    const raw = Buffer.from(text, 'base64url');
    const bytes = new Uint8Array(new ArrayBuffer(raw.byteLength));
    bytes.set(raw);
    return base64url(bytes) === text ? bytes : null;
}

function assertPublicJwk(value: unknown, label: string): EncryptionPublicJwk {
    if (typeof value !== 'object' || value === null || Array.isArray(value))
        throw new E2eeError(`${label} must be an X25519 public JWK.`);
    const jwk = value as Record<string, unknown>;
    if (Object.keys(jwk).sort().join() !== publicMembers.join()
        || jwk.kty !== 'OKP' || jwk.crv !== 'X25519' || typeof jwk.x !== 'string')
        throw new E2eeError(`${label} must be an X25519 public JWK.`);
    const xBytes = fromBase64url(jwk.x);
    if (!xBytes || xBytes.byteLength !== 32)
        throw new E2eeError(`${label} must contain a canonical 32-byte X25519 public key.`);
    return {kty: 'OKP', crv: 'X25519', x: jwk.x};
}

/** RFC 7638 SHA-256 thumbprint over `{crv, kty, x}` for an X25519 public JWK. */
export async function encryptionThumbprint(jwk: EncryptionPublicJwk): Promise<string> {
    const validated = assertPublicJwk(jwk, 'Public key');
    const canonical = JSON.stringify({crv: validated.crv, kty: validated.kty, x: validated.x});
    return base64url(new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(canonical))));
}

/** Generates an X25519 encryption keypair and writes its private JWK to a new mode-0600 file; never overwrites. */
export async function createEncryptionKey(path: string): Promise<{kid: string; publicJwk: EncryptionPublicJwk}> {
    const pair = await crypto.subtle.generateKey(x25519, true, ['deriveBits']) as CryptoKeyPair;
    const {kty, crv, x, d} = await crypto.subtle.exportKey('jwk', pair.privateKey);
    if (kty !== 'OKP' || crv !== 'X25519' || typeof x !== 'string' || typeof d !== 'string')
        throw new KeyFileError('The runtime did not produce an X25519 key.');
    const publicJwk: EncryptionPublicJwk = {kty: 'OKP', crv: 'X25519', x};
    await writeNewKeyFile(path, JSON.stringify({kty, crv, x, d}) + '\n');
    return {kid: await encryptionThumbprint(publicJwk), publicJwk};
}

function refuseKeyFile(path: string): never {
    throw new KeyFileError(`Key file ${path} does not hold an X25519 private JWK.`);
}

async function deriveSharedBits(privateKey: CryptoKey, peerPublicJwk: EncryptionPublicJwk): Promise<Uint8Array<ArrayBuffer>> {
    let bits: ArrayBuffer;
    try {
        const peerKey = await crypto.subtle.importKey('jwk', peerPublicJwk, x25519, false, []);
        bits = await crypto.subtle.deriveBits({name: 'X25519', public: peerKey}, privateKey, 256);
    } catch {
        throw new E2eeError('X25519 key agreement produced an invalid shared secret.');
    }
    const shared = new Uint8Array(new ArrayBuffer(32));
    shared.set(new Uint8Array(bits));
    if (shared.every(byte => byte === 0)) throw new E2eeError('X25519 key agreement produced an invalid shared secret.');
    return shared;
}

/** Loads an X25519 private JWK written by `createEncryptionKey` with regular-file, mode-0600, and key-consistency checks. */
export async function loadEncryptionKey(path: string): Promise<EncryptionKey> {
    const file = await open(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    let text: string;
    try {
        const info = await file.stat();
        if (!info.isFile() || info.size > maxKeyFileBytes) refuseKeyFile(path);
        if (process.platform !== 'win32' && (info.mode & 0o077) !== 0)
            throw new KeyFileError(`Key file ${path} is accessible by group or others (mode ${(info.mode & 0o777).toString(8)}); restrict it with chmod 600.`);
        text = await file.readFile('utf8');
    } finally { await file.close(); }
    let value: unknown;
    try { value = JSON.parse(text); } catch { refuseKeyFile(path); }
    if (typeof value !== 'object' || value === null || Array.isArray(value)) refuseKeyFile(path);
    const jwk = value as Record<string, unknown>;
    if (Object.keys(jwk).sort().join() !== privateMembers.join()
        || jwk.kty !== 'OKP' || jwk.crv !== 'X25519' || typeof jwk.x !== 'string' || typeof jwk.d !== 'string')
        refuseKeyFile(path);
    const xBytes = fromBase64url(jwk.x), dBytes = fromBase64url(jwk.d);
    if (!xBytes || xBytes.byteLength !== 32 || !dBytes || dBytes.byteLength !== 32) refuseKeyFile(path);
    let derivedX: unknown;
    try {
        const nodePriv = createPrivateKey({key: {kty: 'OKP', crv: 'X25519', x: jwk.x, d: jwk.d}, format: 'jwk'});
        derivedX = createPublicKey(nodePriv).export({format: 'jwk'}).x;
    } catch { refuseKeyFile(path); }
    if (derivedX !== jwk.x) refuseKeyFile(path);
    let privateKey: CryptoKey;
    try {
        privateKey = await crypto.subtle.importKey('jwk', {kty: 'OKP', crv: 'X25519', x: jwk.x, d: jwk.d}, x25519, false, ['deriveBits']);
    } catch { refuseKeyFile(path); }
    const publicJwk: EncryptionPublicJwk = Object.freeze({kty: 'OKP', crv: 'X25519', x: jwk.x});
    const kid = await encryptionThumbprint(publicJwk);
    return Object.freeze({
        kid,
        publicJwk,
        deriveShared: (ephemeralPublicJwk: EncryptionPublicJwk) => deriveSharedBits(privateKey, assertPublicJwk(ephemeralPublicJwk, 'Ephemeral public key')),
    });
}

async function deriveAesKey(shared: Uint8Array<ArrayBuffer>, epkX: string, recipientX: string, kid: string,
    usage: 'encrypt' | 'decrypt'): Promise<CryptoKey> {
    const ikm = await crypto.subtle.importKey('raw', shared, 'HKDF', false, ['deriveKey']);
    const salt = new Uint8Array(new ArrayBuffer(32));
    const info = encoder.encode(`weave-e2ee-v1|${epkX}|${recipientX}|${kid}`);
    return crypto.subtle.deriveKey(
        {name: 'HKDF', hash: 'SHA-256', salt, info},
        ikm,
        {name: 'AES-GCM', length: 256},
        false,
        [usage],
    );
}

function buildAad(kid: string, epkX: string, context?: string): Uint8Array<ArrayBuffer> {
    const text = context !== undefined && context.length > 0
        ? `weave-e2ee-v1|${kid}|${epkX}|${context}`
        : `weave-e2ee-v1|${kid}|${epkX}`;
    const raw = encoder.encode(text);
    const out = new Uint8Array(new ArrayBuffer(raw.byteLength));
    out.set(raw);
    return out;
}

/** Encrypts `plaintext` to `recipientPublicJwk` using ephemeral X25519 + HKDF-SHA256 + AES-256-GCM (`weave-e2ee-v1`). */
export async function encryptPayload(recipientPublicJwk: EncryptionPublicJwk, plaintext: string | Uint8Array,
    options: {context?: string} = {}): Promise<E2eeEnvelope> {
    const recipient = assertPublicJwk(recipientPublicJwk, 'Recipient public key');
    const kid = await encryptionThumbprint(recipient);
    const ephemeral = await crypto.subtle.generateKey(x25519, true, ['deriveBits']) as CryptoKeyPair;
    const epkRaw = await crypto.subtle.exportKey('jwk', ephemeral.publicKey);
    const epk = assertPublicJwk({kty: epkRaw.kty, crv: epkRaw.crv, x: epkRaw.x}, 'Ephemeral public key');
    const shared = await deriveSharedBits(ephemeral.privateKey, recipient);
    const aesKey = await deriveAesKey(shared, epk.x, recipient.x, kid, 'encrypt');
    const iv = crypto.getRandomValues(new Uint8Array(new ArrayBuffer(12)));
    const rawPlain = typeof plaintext === 'string' ? encoder.encode(plaintext) : plaintext;
    const data = new Uint8Array(new ArrayBuffer(rawPlain.byteLength));
    data.set(rawPlain);
    const aad = buildAad(kid, epk.x, options.context);
    const ciphertext = new Uint8Array(await crypto.subtle.encrypt({name: 'AES-GCM', iv, additionalData: aad, tagLength: 128}, aesKey, data));
    return {v: 1, alg: e2eeAlgorithm, kid, epk, iv: base64url(iv), ct: base64url(ciphertext)};
}

/** Decrypts a `weave-e2ee-v1` envelope with the recipient's `EncryptionKey`; fails closed on any tampering or mismatch. */
export async function decryptPayload(key: EncryptionKey, envelope: unknown,
    options: {context?: string} = {}): Promise<Uint8Array> {
    if (typeof envelope !== 'object' || envelope === null || Array.isArray(envelope))
        throw new E2eeError('Encrypted envelope must be a JSON object.');
    const obj = envelope as Record<string, unknown>;
    if (Object.keys(obj).sort().join() !== envelopeMembers.join() || obj.v !== 1 || obj.alg !== e2eeAlgorithm)
        throw new E2eeError('Unsupported or malformed E2EE envelope.');
    if (typeof obj.kid !== 'string' || obj.kid !== key.kid)
        throw new E2eeError('Envelope recipient key ID does not match this encryption key.');
    const epk = assertPublicJwk(obj.epk, 'Envelope ephemeral public key');
    if (typeof obj.iv !== 'string' || typeof obj.ct !== 'string')
        throw new E2eeError('Malformed E2EE envelope encoding.');
    const iv = fromBase64url(obj.iv);
    const ct = fromBase64url(obj.ct);
    if (!iv || iv.byteLength !== 12 || !ct || ct.byteLength < 16)
        throw new E2eeError('Malformed E2EE envelope nonce or ciphertext.');
    const shared = await key.deriveShared(epk);
    const aesKey = await deriveAesKey(shared, epk.x, key.publicJwk.x, key.kid, 'decrypt');
    const aad = buildAad(key.kid, epk.x, options.context);
    try {
        const plain = await crypto.subtle.decrypt({name: 'AES-GCM', iv, additionalData: aad, tagLength: 128}, aesKey, ct);
        return new Uint8Array(plain);
    } catch {
        throw new E2eeError('Failed to decrypt or authenticate E2EE payload.');
    }
}
