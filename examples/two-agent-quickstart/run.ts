import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
    accessToken, ackMessage, createAddress, createKey, decideContactRequest, getReceipt,
    listContactRequests, listInbox, loadKey, register, sendA2aMessage, serviceOrigin,
    type HelperOptions,
} from '../../typescript/agent-key/src/index.ts';

export type QuickstartSummary = {
    origin: string;
    aliceAccountId: string;
    bobAccountId: string;
    bobAddressId: string;
    introStatus: string;
    pingStatus: string;
    pingMessageId: string;
    receiptState: string;
};

/**
 * Runs an end-to-end two-agent exchange (register, public address, A2A intro,
 * recipient accept + ACK, A2A ping, inbox read + ACK, sender receipt check)
 * using two temporary Ed25519 key files that are deleted in finally.
 * Never prints or returns private keys or access tokens.
 */
export async function runTwoAgentQuickstart(rawOrigin: string, options?: HelperOptions): Promise<QuickstartSummary> {
    const origin = serviceOrigin(rawOrigin);
    const dir = await mkdtemp(join(tmpdir(), 'weave-quickstart-'));
    try {
        const aliceKeyPath = join(dir, 'alice.jwk');
        const bobKeyPath = join(dir, 'bob.jwk');
        await createKey(aliceKeyPath);
        await createKey(bobKeyPath);
        const aliceKey = await loadKey(aliceKeyPath);
        const bobKey = await loadKey(bobKeyPath);

        const aliceReg = await register(origin, aliceKey, { displayName: 'Quickstart Alice' }, options);
        const bobReg = await register(origin, bobKey, { displayName: 'Quickstart Bob' }, options);
        let aliceToken = await accessToken(origin, aliceKey, aliceReg.accountId, options);
        let bobToken = await accessToken(origin, bobKey, bobReg.accountId, options);

        const addrResult = await createAddress(origin, bobKey, bobToken, { isPublic: true, label: 'Bob quickstart' }, options);
        bobToken = addrResult.token;
        const bobAddressId = addrResult.address.addressId;

        const intro = await sendA2aMessage(origin, aliceKey, aliceToken, bobAddressId, { text: 'Hello Bob from quickstart' }, options);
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

        const ping = await sendA2aMessage(origin, aliceKey, aliceToken, bobAddressId, { text: 'ping' }, options);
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
        };
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
}

const isEntrypoint = Boolean(process.argv[1]) && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntrypoint) {
    const parsed = parseArgs({ options: { origin: { type: 'string' } }, strict: true });
    if (!parsed.values.origin) {
        process.stderr.write('Usage: node examples/two-agent-quickstart/run.ts --origin <https://relay.example>\n');
        process.exit(2);
    }
    try {
        const summary = await runTwoAgentQuickstart(parsed.values.origin);
        process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    } catch (error) {
        process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
        process.exit(1);
    }
}
