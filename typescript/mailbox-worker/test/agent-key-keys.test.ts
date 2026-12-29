// Drives typescript/agent-key key backup, rotation, revocation and recovery helpers against the real Worker in Miniflare.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { start } from './harness.ts';
import {
    accessToken, addKey, createKey, listKeys, loadKey, redeemRecoveryCode, register, revokeKey, WeaveHttpError,
    type HelperOptions,
} from '../../agent-key/src/index.ts';
import { ownerAction, type OwnerAction } from '../src/accounts/owner-actions.ts';
import type { Env } from '../src/storage/database.ts';

const origin = 'http://localhost';

test('helperKeys_OwnerlessBackupCoolingSelfRevokeLastKeyAndReuse_EnforcedEndToEnd', async () => {
    const h = await start();
    const dir = await mkdtemp(join(tmpdir(), 'weave-agent-key-lifecycle-'));
    try {
        const options: HelperOptions = {fetch: (async (input: string | URL | Request, init: RequestInit = {}) =>
            await h.mf.dispatchFetch(String(input), init as never) as unknown as Response) as typeof fetch};
        await createKey(join(dir, 'k1.jwk'));
        await createKey(join(dir, 'k2.jwk'));
        const key1 = await loadKey(join(dir, 'k1.jwk'));
        const key2 = await loadKey(join(dir, 'k2.jwk'));

        const {accountId} = await register(origin, key1, {displayName: 'Key lifecycle'}, options);
        let token1 = await accessToken(origin, key1, accountId, options);

        const initial = await listKeys(origin, key1, token1, options);
        token1 = initial.token;
        assert.deepEqual(initial.items.map(k => k.kid), [key1.kid]);

        const added = await addKey(origin, key1, token1, key2, {label: 'Backup'}, options);
        token1 = added.token;
        assert.equal(added.status, 'added');
        assert.equal(added.key.kid, key2.kid);
        assert.notEqual(added.key.coolingUntil, null);

        // Repeating the same live key is idempotent.
        const repeat = await addKey(origin, key1, token1, key2, {label: 'Backup'}, options);
        assert.equal(repeat.status, 'added');
        assert.equal(repeat.key.kid, key2.kid);

        const two = await listKeys(origin, key1, token1, options);
        assert.deepEqual(two.items.map(k => k.kid), [key1.kid, key2.kid]);

        // While key2 cools, settled key1 cannot be revoked.
        await assert.rejects(revokeKey(origin, key1, token1, key1.kid, options),
            (error: unknown) => error instanceof WeaveHttpError && error.status === 409 && error.code === 'conflict');

        // A cooling key may revoke only itself.
        const token2 = await accessToken(origin, key2, accountId, options);
        const selfRevoked = await revokeKey(origin, key2, token2, key2.kid, options);
        assert.equal(selfRevoked.kid, key2.kid);
        assert.equal(typeof selfRevoked.revokedAt, 'string');

        // Revoked key2 can no longer obtain tokens, and cannot be added back.
        await assert.rejects(accessToken(origin, key2, accountId, options),
            (error: unknown) => error instanceof WeaveHttpError && error.status === 401 && error.code === 'invalid_client');
        await assert.rejects(addKey(origin, key1, token1, key2, {}, options),
            (error: unknown) => error instanceof WeaveHttpError && error.status === 409 && error.code === 'conflict');

        // The last live key of an ownerless agent cannot be revoked.
        await assert.rejects(revokeKey(origin, key1, token1, key1.kid, options),
            (error: unknown) => error instanceof WeaveHttpError && error.status === 409 && error.code === 'conflict');
    } finally { await rm(dir, {recursive: true, force: true}); await h.close(); }
});

test('helperKeys_OwnedKeyRequest202ConfirmAndRecoveryCodeRedemption_EnforcedEndToEnd', async () => {
    const h = await start();
    const dir = await mkdtemp(join(tmpdir(), 'weave-agent-key-recover-'));
    try {
        const options: HelperOptions = {fetch: (async (input: string | URL | Request, init: RequestInit = {}) =>
            await h.mf.dispatchFetch(String(input), init as never) as unknown as Response) as typeof fetch};
        await createKey(join(dir, 'k1.jwk'));
        await createKey(join(dir, 'k3.jwk'));
        await createKey(join(dir, 'k4.jwk'));
        const key1 = await loadKey(join(dir, 'k1.jwk'));
        const key3 = await loadKey(join(dir, 'k3.jwk'));
        const key4 = await loadKey(join(dir, 'k4.jwk'));

        const {accountId} = await register(origin, key1, {displayName: 'Owned lifecycle'}, options);
        const token1 = await accessToken(origin, key1, accountId, options);
        const humanId = await h.claim({accountId} as never);
        const environment = {db: h.db} as unknown as Env;

        const pending = await addKey(origin, key1, token1, key3, {label: 'Owned backup'}, options);
        assert.equal(pending.status, 'pending');
        assert.equal(pending.request.kid, key3.kid);
        assert.equal(pending.request.endorsedBy, key1.kid);

        assert.deepEqual(await ownerAction(environment, {
            humanId, authAt: Date.now(), kind: 'confirm-key', requestId: pending.request.requestId,
        } as OwnerAction), {ok: true});

        const token3 = await accessToken(origin, key3, accountId, options);
        const afterConfirm = await listKeys(origin, key3, token3, options);
        assert.deepEqual(afterConfirm.items.map(k => k.kid), [key1.kid, key3.kid]);
        assert.equal(afterConfirm.items.find(k => k.kid === key3.kid)?.coolingUntil, null);

        const issued = await ownerAction(environment, {
            humanId, authAt: Date.now(), kind: 'issue-recovery-code', agentId: accountId,
        } as OwnerAction);
        assert.equal(issued.ok, true);
        assert.ok('code' in issued);

        await assert.rejects(redeemRecoveryCode(origin, key4, accountId, 'W'.repeat(43), {}, options),
            (error: unknown) => error instanceof WeaveHttpError && error.status === 404 && error.code === 'unavailable');

        const recovered = await redeemRecoveryCode(origin, key4, accountId, issued.code, {label: 'Recovered key'}, options);
        assert.equal(recovered.key.kid, key4.kid);
        assert.equal(recovered.key.coolingUntil, null);

        const token4 = await accessToken(origin, key4, accountId, options);
        assert.ok((await listKeys(origin, key4, token4, options)).items.some(k => k.kid === key4.kid));

        // The code is single-use.
        await assert.rejects(redeemRecoveryCode(origin, key4, accountId, issued.code, {}, options),
            (error: unknown) => error instanceof WeaveHttpError && error.status === 404 && error.code === 'unavailable');
    } finally { await rm(dir, {recursive: true, force: true}); await h.close(); }
});
