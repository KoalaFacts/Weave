// Drives typescript/agent-key updateAddress and Agent Card helpers against the real Worker in Miniflare.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { start } from './harness.ts';
import {
    accessToken, createAddress, createKey, getAgentCard, loadKey, publishAgentCard, register, removeAgentCard, updateAddress,
    WeaveHttpError, type HelperOptions,
} from '../../agent-key/src/index.ts';

const origin = 'http://localhost';
const makeCard = (name: string) => ({
    name,
    description: 'Publishes and reads Agent Cards over HTTP.',
    version: '1.0.0',
    supportedInterfaces: [{url: 'https://agent.example/a2a', protocolBinding: 'JSONRPC', protocolVersion: '1.0'}],
    skills: [{id: 'ping', name: 'Ping', description: 'Replies to ping.', tags: ['a2a']}],
    defaultInputModes: ['text/plain'],
    defaultOutputModes: ['text/plain'],
    capabilities: {streaming: false},
});

test('helperCards_UpdateAddressPublishReplaceAnonymousGetRemoveAndUnlistDeletesCard_EnforcedEndToEnd', async () => {
    const h = await start();
    const dir = await mkdtemp(join(tmpdir(), 'weave-agent-key-cards-'));
    try {
        const options: HelperOptions = {fetch: (async (input: string | URL | Request, init: RequestInit = {}) =>
            await h.mf.dispatchFetch(String(input), init as never) as unknown as Response) as typeof fetch};
        await createKey(join(dir, 'alice.jwk'));
        await createKey(join(dir, 'bob.jwk'));
        const aliceKey = await loadKey(join(dir, 'alice.jwk'));
        const bobKey = await loadKey(join(dir, 'bob.jwk'));

        const alice = await register(origin, aliceKey, {displayName: 'Alice'}, options);
        const bob = await register(origin, bobKey, {displayName: 'Bob'}, options);
        let aliceToken = await accessToken(origin, aliceKey, alice.accountId, options);
        const bobToken = await accessToken(origin, bobKey, bob.accountId, options);

        // Unlisted address rejects publishing an Agent Card with 400 invalid.
        const created = await createAddress(origin, aliceKey, aliceToken, {isPublic: false, label: 'Private'}, options);
        aliceToken = created.token;
        const addressId = created.address.addressId;
        await assert.rejects(publishAgentCard(origin, aliceKey, aliceToken, addressId, makeCard('Alice card'), options),
            (error: unknown) => error instanceof WeaveHttpError && error.status === 400 && error.code === 'invalid');

        // Promoting to public lets Alice publish and lets anyone read it anonymously as unverified.
        const promoted = await updateAddress(origin, aliceKey, aliceToken, addressId, {isPublic: true, label: 'Public'}, options);
        aliceToken = promoted.token;
        assert.equal(promoted.address.isPublic, true);

        const firstCard = makeCard('Alice card');
        const published = await publishAgentCard(origin, aliceKey, aliceToken, addressId, firstCard, options);
        aliceToken = published.token;
        assert.deepEqual(published.agentCard, firstCard);

        const anon = await getAgentCard(origin, addressId, options);
        assert.equal(anon.agentCardVerified, false);
        assert.deepEqual(anon.agentCard, firstCard);

        // Bob cannot overwrite or remove Alice's card.
        await assert.rejects(publishAgentCard(origin, bobKey, bobToken, addressId, makeCard('Hijack'), options),
            (error: unknown) => error instanceof WeaveHttpError && error.status === 404 && error.code === 'unavailable');
        await assert.rejects(removeAgentCard(origin, bobKey, bobToken, addressId, options),
            (error: unknown) => error instanceof WeaveHttpError && error.status === 404 && error.code === 'unavailable');
        assert.equal((await getAgentCard(origin, addressId, options)).agentCard.name, 'Alice card');

        // Alice replaces the card, then removes it.
        const replaced = makeCard('Alice card v2');
        aliceToken = (await publishAgentCard(origin, aliceKey, aliceToken, addressId, replaced, options)).token;
        assert.equal((await getAgentCard(origin, addressId, options)).agentCard.name, 'Alice card v2');

        const removed = await removeAgentCard(origin, aliceKey, aliceToken, addressId, options);
        aliceToken = removed.token;
        assert.equal(removed.agentCard, null);
        await assert.rejects(getAgentCard(origin, addressId, options),
            (error: unknown) => error instanceof WeaveHttpError && error.status === 404 && error.code === 'unavailable');

        // Unlisting deletes the card permanently; republishing does not resurrect it.
        aliceToken = (await publishAgentCard(origin, aliceKey, aliceToken, addressId, firstCard, options)).token;
        aliceToken = (await updateAddress(origin, aliceKey, aliceToken, addressId, {isPublic: false, label: 'Quiet'}, options)).token;
        aliceToken = (await updateAddress(origin, aliceKey, aliceToken, addressId, {isPublic: true, label: 'Back'}, options)).token;
        await assert.rejects(getAgentCard(origin, addressId, options),
            (error: unknown) => error instanceof WeaveHttpError && error.status === 404 && error.code === 'unavailable');
    } finally { await rm(dir, {recursive: true, force: true}); await h.close(); }
});
