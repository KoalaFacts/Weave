import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
    accessToken, ackMessage, buildPublicAgentCard, createAddress, createEncryptionKey, createKey,
    decideContactRequest, decryptInboxItem, extractE2eePublicKey, getAgentCard, getReceipt,
    listContactRequests, listInbox, loadEncryptionKey, loadKey, publishAgentCard, register,
    sendA2aMessage, sendEncryptedA2aMessage, serviceOrigin,
    type HelperOptions,
} from '../../typescript/sdk/src/index.ts';

export type QuickstartOptions = HelperOptions & {e2ee?: boolean; interfaceUrl?: string};

export type QuickstartSummary = {
    origin: string;
    aliceAccountId: string;
    bobAccountId: string;
    bobAddressId: string;
    introStatus: string;
    pingStatus: string;
    pingMessageId: string;
    receiptState: string;
    encrypted: boolean;
    bobE2eeKid?: string;
};

/**
 * Runs an end-to-end two-agent exchange (register, public address, A2A intro,
 * recipient accept + ACK, A2A ping, inbox read + ACK, sender receipt check)
 * using temporary key files that are deleted in finally. With `e2ee: true`,
 * Bob advertises `#e2ee-v1` on his Agent Card and Alice encrypts both the
 * introduction and ping using `weave-e2ee-v1`.
 * Never prints or returns private keys or access tokens.
 */
export async function runTwoAgentQuickstart(rawOrigin: string, options?: QuickstartOptions): Promise<QuickstartSummary> {
    const origin = serviceOrigin(rawOrigin);
    const useE2ee = Boolean(options?.e2ee);
    const dir = await mkdtemp(join(tmpdir(), 'weave-quickstart-'));
    try {
        const aliceKeyPath = join(dir, 'alice.jwk');
        const bobKeyPath = join(dir, 'bob.jwk');
        await createKey(aliceKeyPath);
        await createKey(bobKeyPath);
        const aliceKey = await loadKey(aliceKeyPath);
        const bobKey = await loadKey(bobKeyPath);
        let bobEnc = undefined;
        if (useE2ee) {
            const bobEncPath = join(dir, 'bob-enc.jwk');
            await createEncryptionKey(bobEncPath);
            bobEnc = await loadEncryptionKey(bobEncPath);
        }

        const aliceReg = await register(origin, aliceKey, { displayName: 'Quickstart Alice' }, options);
        const bobReg = await register(origin, bobKey, { displayName: 'Quickstart Bob' }, options);
        let aliceToken = await accessToken(origin, aliceKey, aliceReg.accountId, options);
        let bobToken = await accessToken(origin, bobKey, bobReg.accountId, options);

        const addrResult = await createAddress(origin, bobKey, bobToken, { isPublic: true, label: 'Bob quickstart' }, options);
        bobToken = addrResult.token;
        const bobAddressId = addrResult.address.addressId;

        let recipientPublicJwk = undefined;
        if (useE2ee && bobEnc) {
            const card = await buildPublicAgentCard(origin, bobAddressId, {
                name: 'Quickstart Bob',
                ...(options?.interfaceUrl === undefined ? {} : { interfaceUrl: options.interfaceUrl }),
                e2eePublicJwk: bobEnc.publicJwk,
            });
            const published = await publishAgentCard(origin, bobKey, bobToken, bobAddressId, card, options);
            bobToken = published.token;
            const fetched = await getAgentCard(origin, bobAddressId, options);
            const extracted = await extractE2eePublicKey(fetched.agentCard);
            if (!extracted || extracted.kid !== bobEnc.kid)
                throw new Error('Published Agent Card E2EE key ID did not match Bob encryption key.');
            recipientPublicJwk = extracted.publicJwk;
        }

        const intro = useE2ee && recipientPublicJwk
            ? await sendEncryptedA2aMessage(origin, aliceKey, aliceToken, bobAddressId, recipientPublicJwk, 'Hello Bob from quickstart', options)
            : await sendA2aMessage(origin, aliceKey, aliceToken, bobAddressId, { text: 'Hello Bob from quickstart' }, options);
        aliceToken = intro.token;

        const reqs = await listContactRequests(origin, bobKey, bobToken, { limit: 10 }, options);
        bobToken = reqs.token;
        const req = reqs.items.find(item => item.requesterAccountId === aliceReg.accountId);
        if (!req) throw new Error('Alice contact request was not found in Bob request list.');

        const introInbox = await listInbox(origin, bobKey, bobToken, { limit: 10 }, options);
        bobToken = introInbox.token;
        const introItem = introInbox.items.find(item => item.senderAccountId === aliceReg.accountId);
        if (!introItem) throw new Error('Alice introduction was not found in Bob inbox.');

        const decision = await decideContactRequest(origin, bobKey, bobToken, req.requestId, {
            requesterAccountId: aliceReg.accountId,
            expectedGeneration: req.generation,
            status: 'accepted',
        }, options);
        bobToken = decision.token;

        const introMessageId = (introItem.envelope as { payload?: { messageId?: string } }).payload?.messageId;
        if (!introMessageId) throw new Error('Alice introduction envelope did not carry payload.messageId.');
        const introAck = await ackMessage(origin, bobKey, bobToken, introMessageId, aliceReg.accountId, options);
        bobToken = introAck.token;

        const ping = useE2ee && recipientPublicJwk
            ? await sendEncryptedA2aMessage(origin, aliceKey, aliceToken, bobAddressId, recipientPublicJwk, 'ping', { ...options, context: 'quickstart' })
            : await sendA2aMessage(origin, aliceKey, aliceToken, bobAddressId, { text: 'ping' }, options);
        aliceToken = ping.token;
        const pingMessageId = typeof ping.receipt.messageId === 'string' ? ping.receipt.messageId : '';
        if (!pingMessageId) throw new Error('Ping receipt did not include messageId.');

        const pingInbox = await listInbox(origin, bobKey, bobToken, { limit: 10 }, options);
        bobToken = pingInbox.token;
        const pingItem = pingInbox.items.find(item => {
            const env = item.envelope as { payload?: { messageId?: unknown } };
            return item.senderAccountId === aliceReg.accountId && env.payload?.messageId === pingMessageId;
        });
        if (!pingItem) throw new Error('Alice ping was not found in Bob inbox.');

        if (useE2ee && bobEnc) {
            const decrypted = await decryptInboxItem(bobEnc, pingItem, { context: 'quickstart' });
            if (!decrypted || decrypted.text !== 'ping')
                throw new Error('Decrypted quickstart ping did not match expected plaintext.');
        }

        const pingAck = await ackMessage(origin, bobKey, bobToken, pingMessageId, aliceReg.accountId, options);
        bobToken = pingAck.token;

        const receipt = await getReceipt(origin, aliceKey, aliceToken, pingMessageId, options);
        aliceToken = receipt.token;

        return {
            origin,
            aliceAccountId: aliceReg.accountId,
            bobAccountId: bobReg.accountId,
            bobAddressId,
            introStatus: intro.status,
            pingStatus: ping.status,
            pingMessageId,
            receiptState: receipt.receipt.state,
            encrypted: useE2ee,
            ...(bobEnc ? { bobE2eeKid: bobEnc.kid } : {}),
        };
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
}

const isEntrypoint = Boolean(process.argv[1]) && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntrypoint) {
    const parsed = parseArgs({
        options: {
            origin: { type: 'string' },
            e2ee: { type: 'boolean' },
            'interface-url': { type: 'string' },
        },
        strict: true,
    });
    if (!parsed.values.origin) {
        process.stderr.write('Usage: node examples/two-agent-quickstart/run.ts --origin <https://relay.example> [--e2ee] [--interface-url <https://...>]\n');
        process.exit(2);
    }
    try {
        const summary = await runTwoAgentQuickstart(parsed.values.origin, {
            ...(parsed.values.e2ee ? { e2ee: true } : {}),
            ...(parsed.values['interface-url'] === undefined ? {} : { interfaceUrl: parsed.values['interface-url'] }),
        });
        process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    } catch (error) {
        process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
        process.exit(1);
    }
}
