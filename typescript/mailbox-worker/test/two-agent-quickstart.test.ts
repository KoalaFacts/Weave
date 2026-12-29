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
    } finally {
        await h.close();
    }
});
