/**
 * Per-address HMAC-SHA256 signing secrets for A2A inbox wake pushes (roadmap #586 R3-2, #607).
 * Secrets are generated on the server as 32 random bytes (64 lowercase hex characters), returned once on creation
 * or rotation, and never exposed again by GET. Removing or unlisting an address deletes its push secret in the
 * same transaction.
 */
import { atomic, type Env, type Transaction } from '../storage/database.ts';
import { apiInstant } from '../core/time.ts';
import { fail, invalidField, object, uuid } from '../core/wire.ts';

function generateSecretHex(): string {
    const bytes = crypto.getRandomValues(new Uint8Array(32));
    return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}

/** Creates or rotates the HMAC-SHA256 signing secret for one of the caller's live public addresses. */
export async function putPushSecret(env: Env, owner: string, addressId: string, input: unknown): Promise<{
    addressId: string; secret: string; includePayload: boolean; createdAt: string;
}> {
    uuid(addressId);
    const body = input ?? {};
    object(body, [], ['includePayload']);
    if ((body as Record<string, unknown>).includePayload !== undefined && typeof (body as Record<string, unknown>).includePayload !== 'boolean')
        invalidField('includePayload', 'must be true or false');
    const includePayload = (body as Record<string, unknown>).includePayload === true;
    const secret = generateSecretHex();
    return atomic(env.db, async tx => {
        const address = await tx.get('card', '', addressId);
        if (!address || !address._address || address._deleted || address.ownerMailboxId !== owner) fail(404, 'unavailable');
        if (!address._address.isPublic) invalidField('addressId', 'must be a public address');
        const now = tx.store.now.toString();
        tx.writes.push(tx.db.prepare(`INSERT INTO a2a_push_secrets(address_id,account_id,secret_hex,include_payload,created_at,updated_at)
            VALUES(?,?,?,?,CAST(? AS INTEGER),CAST(? AS INTEGER))
            ON CONFLICT(address_id) DO UPDATE SET secret_hex=excluded.secret_hex,include_payload=excluded.include_payload,
            created_at=excluded.created_at,updated_at=excluded.updated_at`)
            .bind(addressId, owner, secret, includePayload ? 1 : 0, now, now));
        return {addressId, secret, includePayload, createdAt: apiInstant(tx.store.now)};
    });
}

/** Returns metadata for an owned live address's push secret; never returns the secret itself. */
export async function getPushSecret(env: Env, owner: string, addressId: string): Promise<{
    addressId: string; configured: boolean; includePayload: boolean; createdAt: string | null;
}> {
    uuid(addressId);
    return atomic(env.db, async tx => {
        const address = await tx.get('card', '', addressId);
        if (!address || !address._address || address._deleted || address.ownerMailboxId !== owner) fail(404, 'unavailable');
        const row = await tx.db.prepare('SELECT include_payload,created_at FROM a2a_push_secrets WHERE address_id=? AND account_id=?')
            .bind(addressId, owner).first<{include_payload: number; created_at: string | number}>();
        return {
            addressId,
            configured: row !== null,
            includePayload: row?.include_payload === 1,
            createdAt: row ? apiInstant(BigInt(row.created_at)) : null
        };
    });
}

/** Deletes an owned address's push secret idempotently, reverting wake pushes to unsigned hints. */
export async function deletePushSecret(env: Env, owner: string, addressId: string): Promise<{
    addressId: string; configured: false;
}> {
    uuid(addressId);
    return atomic(env.db, async tx => {
        const address = await tx.get('card', '', addressId);
        if (!address || !address._address || address.ownerMailboxId !== owner) fail(404, 'unavailable');
        tx.writes.push(tx.db.prepare('DELETE FROM a2a_push_secrets WHERE address_id=? AND account_id=?').bind(addressId, owner));
        return {addressId, configured: false};
    });
}

/** Stages deletion of an address's push secret; used when the address is revoked or stops being public. */
export function removePushSecret(tx: Transaction, addressId: string): void {
    tx.writes.push(tx.db.prepare('DELETE FROM a2a_push_secrets WHERE address_id=?').bind(addressId));
}
