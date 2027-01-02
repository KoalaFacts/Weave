import { record, retryKey, sendMessageRpc, uuidPattern, weaveData, type A2aDeliveryStatus } from './a2a.ts';
import type { AgentCard } from './cards.ts';
import { serviceOrigin, WeaveHttpError, type AccessToken, type HelperOptions } from './client.ts';
import {
    decryptPayload, E2eeError, e2eeMediaType, encryptPayload, encryptionThumbprint,
    type EncryptionKey, type EncryptionPublicJwk,
} from './e2ee.ts';
import type { AgentKey } from './key.ts';

/** Canonical A2A Agent Card extension URI advertising a recipient's `weave-e2ee-v1` X25519 public key. */
export const e2eeExtensionUri = 'https://github.com/KoalaFacts/Weave/blob/main/protocol/weave-mailbox/v1/README.md#e2ee-v1';

const e2eeAlgorithm = 'X25519-HKDF-SHA256-AES256GCM';
const deliveryStatuses = new Set<string>(['queued', 'acknowledged', 'delivery-stopped', 'contact-requested']);
const controls = /[\x00-\x1f\x7f-\x9f]/u;
const proseControls = /[\x00-\x09\x0b-\x1f\x7f-\x9f]/u;
const utf8Decoder = new TextDecoder('utf-8', {fatal: true});

export type ExtractedE2eeKey = {kid: string; publicJwk: EncryptionPublicJwk};
export type EncryptedA2aSendResult = {
    status: A2aDeliveryStatus;
    messageId: string;
    recipientKid: string;
    receipt: Record<string, unknown>;
    token: AccessToken;
};
export type EncryptedA2aOptions = HelperOptions & {messageId?: string; contextId?: string; context?: string};
export type PublicAgentCardOptions = {
    name: string;
    description?: string;
    version?: string;
    interfaceUrl?: string;
    e2eePublicJwk?: EncryptionPublicJwk;
};
export type DecryptedInboxItem = {messageId: string | null; senderAccountId: string | null; kid: string; text: string};
export type RotatedAgentCard = {card: AgentCard; previousKid: string | null; kid: string};

function assertHttpsUrl(raw: string, label: string): string {
    let url: URL;
    try { url = new URL(raw); } catch { throw new TypeError(`${label} must be an absolute https:// URL.`); }
    if (!raw.startsWith('https://') || url.protocol !== 'https:' || !url.hostname || url.username || url.password || /[\x00-\x20\\]/u.test(raw))
        throw new TypeError(`${label} must be an absolute https:// URL without credentials.`);
    return url.href;
}

/** Builds an A2A `capabilities.extensions` entry advertising a recipient's `weave-e2ee-v1` X25519 public key. */
export async function buildE2eeAgentCardExtension(publicJwk: EncryptionPublicJwk): Promise<Record<string, unknown>> {
    const kid = await encryptionThumbprint(publicJwk);
    return {
        uri: e2eeExtensionUri,
        description: 'Weave E2EE v1 (X25519-HKDF-SHA256-AES256GCM) recipient encryption key',
        params: {
            v: 1,
            alg: e2eeAlgorithm,
            kid,
            publicJwk: {kty: 'OKP', crv: 'X25519', x: publicJwk.x},
        },
    };
}

/**
 * Extracts and verifies the `weave-e2ee-v1` X25519 public key from an Agent Card's `capabilities.extensions`.
 * Returns `null` if the card does not advertise E2EE; throws `E2eeError` if the extension is malformed or `kid` mismatches.
 */
export async function extractE2eePublicKey(agentCard: AgentCard): Promise<ExtractedE2eeKey | null> {
    if (!record(agentCard)) throw new E2eeError('Agent Card must be a JSON object.');
    const capabilities = agentCard.capabilities;
    if (!record(capabilities) || !Array.isArray(capabilities.extensions)) return null;
    const matches = capabilities.extensions.filter(entry => record(entry) && entry.uri === e2eeExtensionUri);
    if (matches.length === 0) return null;
    if (matches.length > 1) throw new E2eeError('Agent Card contains duplicate weave-e2ee-v1 extensions.');
    const params = (matches[0] as Record<string, unknown>).params;
    if (!record(params) || params.v !== 1 || params.alg !== e2eeAlgorithm || typeof params.kid !== 'string')
        throw new E2eeError('Malformed weave-e2ee-v1 Agent Card extension.');
    const rawJwk = params.publicJwk;
    if (!record(rawJwk)) throw new E2eeError('Agent Card E2EE publicJwk must be an X25519 public JWK.');
    const publicJwk: EncryptionPublicJwk = {
        kty: rawJwk.kty as 'OKP',
        crv: rawJwk.crv as 'X25519',
        x: rawJwk.x as string,
    };
    if (Object.keys(rawJwk).sort().join() !== 'crv,kty,x')
        throw new E2eeError('Agent Card E2EE publicJwk must contain only kty, crv and x.');
    const computedKid = await encryptionThumbprint(publicJwk);
    if (computedKid !== params.kid)
        throw new E2eeError('Agent Card E2EE key ID does not match its publicJwk thumbprint.');
    return {kid: computedKid, publicJwk};
}

/** Builds a valid A2A v1.0 Agent Card for a public Weave address, optionally advertising `weave-e2ee-v1`. */
export async function buildPublicAgentCard(origin: string, addressId: string, options: PublicAgentCardOptions): Promise<AgentCard> {
    if (!uuidPattern.test(addressId)) throw new TypeError('The address ID must be a lowercase UUID.');
    if (typeof options.name !== 'string' || options.name.length < 1 || options.name.length > 128 || controls.test(options.name))
        throw new TypeError('The agent name must be 1 to 128 characters without control characters.');
    const description = options.description ?? `Weave A2A agent ${options.name}`;
    if (typeof description !== 'string' || description.length < 1 || description.length > 1024 || proseControls.test(description))
        throw new TypeError('The agent description must be 1 to 1024 characters.');
    const version = options.version ?? '1.0';
    if (typeof version !== 'string' || version.length < 1 || version.length > 32 || controls.test(version))
        throw new TypeError('The agent version must be 1 to 32 characters without control characters.');

    const base = serviceOrigin(origin);
    const a2aUrl = options.interfaceUrl !== undefined
        ? assertHttpsUrl(options.interfaceUrl, 'interfaceUrl')
        : assertHttpsUrl(`${base}/a2a/${addressId}`, 'origin');

    const modes = options.e2eePublicJwk ? ['text/plain', e2eeMediaType] : ['text/plain'];
    const capabilities = options.e2eePublicJwk
        ? {extensions: [await buildE2eeAgentCardExtension(options.e2eePublicJwk)]}
        : {};
    return {
        name: options.name,
        description,
        version,
        supportedInterfaces: [{url: a2aUrl, protocolBinding: 'JSONRPC', protocolVersion: '1.0'}],
        skills: [],
        defaultInputModes: modes,
        defaultOutputModes: modes,
        capabilities,
    };
}

/** Encrypts `plaintext` with `weave-e2ee-v1` and sends it as an A2A v1.0 `SendMessage` data part to `POST /a2a/{addressId}`. */
export async function sendEncryptedA2aMessage(origin: string, key: AgentKey, token: AccessToken, addressId: string,
    recipientPublicJwk: EncryptionPublicJwk, plaintext: string, options?: EncryptedA2aOptions): Promise<EncryptedA2aSendResult> {
    if (!uuidPattern.test(addressId)) throw new TypeError('The address ID must be a lowercase UUID.');
    const messageId = retryKey(options?.messageId);
    if (typeof plaintext !== 'string' || plaintext.length === 0) throw new TypeError('The message text must not be empty.');
    const envelope = await encryptPayload(recipientPublicJwk, plaintext, options?.context ? {context: options.context} : {});
    const {result, token: current} = await sendMessageRpc('Encrypted A2A SendMessage', origin, key, token, '/a2a/' + addressId, {
        messageId,
        role: 'ROLE_USER',
        parts: [{data: envelope, mediaType: e2eeMediaType}],
        ...(options?.contextId === undefined ? {} : {contextId: options.contextId}),
    }, options);
    const weave = weaveData(result);
    if (weave === undefined || typeof weave.status !== 'string' || !deliveryStatuses.has(weave.status) || !record(weave.receipt))
        throw new WeaveHttpError('Encrypted A2A SendMessage', 200, 'unexpected-response');
    return {status: weave.status as A2aDeliveryStatus, messageId, recipientKid: envelope.kid, receipt: weave.receipt, token: current};
}

function findE2eePart(message: unknown): Record<string, unknown> | null {
    if (!record(message) || !Array.isArray(message.parts)) return null;
    for (const part of message.parts) {
        if (record(part) && part.mediaType === e2eeMediaType && record(part.data))
            return part.data;
    }
    return null;
}

/**
 * Extracts a `weave-e2ee-v1` envelope from an inbox item:
 * - MCP projected `item.message.parts`
 * - HTTP `/v1/inbox` `application/json` base64 A2A Message bytes (from `POST /a2a/{addressId}`)
 * - Raw `/v1/messages` opaque bytes (`payloadEncoding: application/vnd.weave.e2ee.v1+json`)
 */
export function extractInboxE2eeEnvelope(item: Record<string, unknown>): unknown | null {
    if (!record(item)) return null;
    const direct = findE2eePart(item.message);
    if (direct !== null) return direct;
    const payload = record(item.envelope) && record(item.envelope.payload) ? item.envelope.payload : null;
    if (!payload || typeof payload.bytes !== 'string') return null;
    if (payload.payloadEncoding === e2eeMediaType) {
        try {
            return JSON.parse(Buffer.from(payload.bytes, 'base64').toString('utf8'));
        } catch {
            throw new E2eeError('Encrypted inbox payload bytes are not valid JSON.');
        }
    }
    if (payload.payloadEncoding === 'application/json') {
        try {
            return findE2eePart(JSON.parse(Buffer.from(payload.bytes, 'base64').toString('utf8')));
        } catch {
            return null;
        }
    }
    return null;
}

/** Decrypts a `weave-e2ee-v1` inbox item if encrypted; returns `null` if the item carries no E2EE envelope. */
export async function decryptInboxItem(encryptionKey: EncryptionKey, item: Record<string, unknown>,
    options: {context?: string} = {}): Promise<DecryptedInboxItem | null> {
    const envelope = extractInboxE2eeEnvelope(item);
    if (envelope === null) return null;
    const plainBytes = await decryptPayload(encryptionKey, envelope, options);
    let text: string;
    try { text = utf8Decoder.decode(plainBytes); } catch {
        throw new E2eeError('Decrypted E2EE payload is not valid UTF-8.');
    }
    const payload = record(item.envelope) && record(item.envelope.payload) ? item.envelope.payload : null;
    const messageId = payload && typeof payload.messageId === 'string' ? payload.messageId : null;
    const senderAccountId = typeof item.senderAccountId === 'string' ? item.senderAccountId : null;
    return {messageId, senderAccountId, kid: encryptionKey.kid, text};
}

/**
 * Returns a copy of `agentCard` with its `weave-e2ee-v1` extension set to `newPublicJwk`,
 * preserving all other card fields, extensions (such as `#inbox-wake-push`), and media modes.
 * Never mutates `agentCard`; throws `E2eeError` if `agentCard` or any existing `#e2ee-v1` entry is invalid.
 */
export async function withE2eeAgentCardKey(agentCard: AgentCard,
    newPublicJwk: EncryptionPublicJwk): Promise<RotatedAgentCard> {
    if (!record(agentCard)) throw new E2eeError('Agent Card must be a JSON object.');
    const existing = await extractE2eePublicKey(agentCard);
    const newExt = await buildE2eeAgentCardExtension(newPublicJwk);
    const newKid = (newExt.params as {kid: string}).kid;
    const nextCard = structuredClone(agentCard) as Record<string, unknown>;
    const capabilities = record(nextCard.capabilities) ? {...nextCard.capabilities} : {};
    const extensions = Array.isArray(capabilities.extensions) ? [...capabilities.extensions] : [];
    const existingIndex = extensions.findIndex(entry => record(entry) && entry.uri === e2eeExtensionUri);
    if (existingIndex >= 0) extensions[existingIndex] = newExt;
    else extensions.push(newExt);
    capabilities.extensions = extensions;
    nextCard.capabilities = capabilities;
    for (const modeKey of ['defaultInputModes', 'defaultOutputModes'] as const) {
        const modes = Array.isArray(nextCard[modeKey]) ? [...(nextCard[modeKey] as unknown[])] : ['text/plain'];
        if (!modes.includes(e2eeMediaType)) modes.push(e2eeMediaType);
        nextCard[modeKey] = modes;
    }
    return {card: nextCard as AgentCard, previousKid: existing?.kid ?? null, kid: newKid};
}
