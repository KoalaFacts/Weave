import {
    A2aRpcError, decryptInboxItem, E2eeError, extractInboxE2eeEnvelope, FederationError, KeyFileError, WeaveHttpError,
    type EncryptionKey,
} from '@koalafacts/weave-sdk';

const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

export function safeCliErrorText(error: unknown): string {
    if (error instanceof TypeError || error instanceof KeyFileError || error instanceof WeaveHttpError
        || error instanceof A2aRpcError || error instanceof FederationError || error instanceof E2eeError)
        return error.message;
    return error instanceof Error ? `${error.name}: unexpected failure` : 'unexpected failure';
}

export type FormattedInboxItem = {
    senderAccountId: string | null;
    messageId: string | null;
    encrypted: boolean;
    decrypted?: boolean;
    kid?: string;
    text?: string;
    error?: string;
    item?: Record<string, unknown>;
    untrustedPeerContent?: true;
};

/**
 * Formats an inbox item (from `listInbox` or `watchInbox`), decrypting `weave-e2ee-v1` payloads when `encKey` is provided.
 * Never ACKs messages and never echoes private keys or raw relay bodies.
 */
export async function formatInboxItem(
    item: Record<string, unknown>,
    encKey: EncryptionKey | undefined,
    context: string | undefined,
    options: {untrustedMarker?: boolean} = {},
): Promise<FormattedInboxItem> {
    const payload = isRecord(item.envelope) && isRecord(item.envelope.payload) ? item.envelope.payload : null;
    const messageId = payload && typeof payload.messageId === 'string' ? payload.messageId : null;
    const senderAccountId = typeof item.senderAccountId === 'string' ? item.senderAccountId : null;
    const marker: {untrustedPeerContent?: true} = options.untrustedMarker ? {untrustedPeerContent: true} : {};

    let envelope: unknown | null;
    try {
        envelope = extractInboxE2eeEnvelope(item);
    } catch (error) {
        return {senderAccountId, messageId, encrypted: true, decrypted: false, ...marker, error: safeCliErrorText(error)};
    }
    if (envelope === null)
        return {senderAccountId, messageId, encrypted: false, ...marker, item};
    if (encKey === undefined)
        return {senderAccountId, messageId, encrypted: true, decrypted: false, ...marker, error: 'No E2EE key configured (--e2ee-key).'};
    try {
        const dec = await decryptInboxItem(encKey, item, context === undefined ? {} : {context});
        return {senderAccountId, messageId, encrypted: true, decrypted: true, ...marker, kid: dec!.kid, text: dec!.text};
    } catch (error) {
        return {senderAccountId, messageId, encrypted: true, decrypted: false, ...marker, error: safeCliErrorText(error)};
    }
}
