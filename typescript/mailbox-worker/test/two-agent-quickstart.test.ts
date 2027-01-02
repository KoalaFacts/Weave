import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runTwoAgentQuickstart } from '../../../examples/two-agent-quickstart/run.ts';
import { start } from './harness.ts';

test('twoAgentQuickstart_AgainstBuiltWorker_CompletesIntroPingAckAndReceipt', async () => {
    const h = await start();
    try {
        const summary = await runTwoAgentQuickstart('http://localhost', {
            fetch: ((input: string | URL | Request, init?: RequestInit) => h.mf.dispatchFetch(input as any, init as any)) as typeof fetch,
        });
        assert.notEqual(summary.aliceAccountId, summary.bobAccountId);
        assert.equal(summary.introStatus, 'contact-requested');
        assert.equal(summary.pingStatus, 'queued');
        assert.equal(summary.receiptState, 'acknowledged');
        assert.equal(summary.encrypted, false);
    } finally {
        await h.close();
    }
});

test('twoAgentQuickstart_E2eeMode_AgainstBuiltWorker_EncryptsOnWireAndAcks', async () => {
    const h = await start();
    const a2aBodies: string[] = [];
    try {
        const summary = await runTwoAgentQuickstart('http://localhost', {
            e2ee: true,
            interfaceUrl: 'https://bob.example/a2a/00000000-0000-0000-0000-000000000000',
            fetch: (async (input: string | URL | Request, init?: RequestInit) => {
                const url = String(input);
                if (url.includes('/a2a/') && typeof init?.body === 'string') a2aBodies.push(init.body);
                return h.mf.dispatchFetch(input as any, init as any);
            }) as typeof fetch,
        });
        assert.notEqual(summary.aliceAccountId, summary.bobAccountId);
        assert.equal(summary.introStatus, 'contact-requested');
        assert.equal(summary.pingStatus, 'queued');
        assert.equal(summary.receiptState, 'acknowledged');
        assert.equal(summary.encrypted, true);
        assert.ok(summary.bobE2eeKid);
        assert.equal(a2aBodies.length, 2);
        for (const body of a2aBodies) {
            assert.ok(body.includes('application/vnd.weave.e2ee.v1+json'));
            assert.equal(body.includes('Hello Bob from quickstart'), false);
            assert.equal(body.includes('"text":"ping"'), false);
        }
    } finally {
        await h.close();
    }
});
