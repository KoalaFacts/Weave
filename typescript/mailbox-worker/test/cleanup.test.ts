// The bundled database module imports node:async_hooks (the wake-push commit hook), so the sandbox gets Node's require.
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { start, payload } from './harness.ts';
import { seedMessage,seedRequest,seedChannel,messageRow,relationSnapshot,messageSnapshot } from './storage-fixtures.ts';
import { cleanup } from '../src/core/limits.ts';
import { scheduledCleanup } from './enabled-cleanup.ts';
const DAY=86400000;
async function worker(h){const result=await (await h.mf.getWorker()).scheduled({cron:'*/5 * * * *',scheduledTime:Date.now()});assert.equal(result.outcome,'ok');}
async function scheduled(h,policy=undefined){return scheduledCleanup(h.db,policy);}
async function seed(h,sender,recipient,p,state='pending',terminalAt=null){
    const record={receipt:{messageId:p.messageId,senderMailboxId:sender,recipientMailboxId:recipient,state,expiresAt:p.expiresAt,terminalAt},generation:1,version:1,payload:p,size:Buffer.from(p.bytes,'base64').length,expiresTicks:(BigInt(Date.parse(p.expiresAt))*10000n).toString(),fingerprint:'synthetic-retention-fixture',purpose:0,request:null};
    await seedMessage(h.db,record);return record;
}
test('the deployed cleanup policy is off: the scheduled Worker preserves expired business records while registry housekeeping continues',async()=>{
    assert.deepEqual({...cleanup},{maximum:0,milliseconds:0});
    const base=JSON.parse(await readFile('wrangler.jsonc','utf8'));
    // Old settings left on a Worker are ignored.
    const h=await start({bindings:{...base.vars,CLEANUP_MAX_MESSAGES:'128',CLEANUP_TIME_BUDGET_MS:'2000'}});
    try{
        const old=Date.now()-9*DAY,p=payload('retained demo body',old);
        await seed(h,'sender','recipient',p);
        for(const [id,status] of [['old-request','pending'],['terminal-request','rejected']])await seedRequest(h.db,{summary:{requestId:id,cardId:'synthetic-card',requesterMailboxId:'sender',recipientMailboxId:'recipient',methodId:'relay',generation:1,status,createdAt:p.createdAt,expiresAt:p.expiresAt,requestMessageId:p.messageId,replyMessageId:null},terminalAt:status==='rejected'?p.createdAt:null});
        await seedChannel(h.db,{low:'recipient',high:'sender',generation:1,blockedLow:false,blockedHigh:false,currentRequest:{requesterMailboxId:'sender',requestId:'terminal-request'},updatedAt:p.createdAt});
        await h.db.batch([h.db.prepare("UPDATE counters SET value=value+1 WHERE name='record-seq'"),h.db.prepare("INSERT INTO rate_limits(seq,policy,bucket_key,window_start,count) VALUES((SELECT value FROM counters WHERE name='record-seq'),'public-read','old-counter',?,1)").bind((BigInt(old)*10000n).toString())]);
        const snapshot=async()=>({relations:await relationSnapshot(h.db),messages:await messageSnapshot(h.db)});
        const before=await snapshot();await worker(h);assert.deepEqual(await snapshot(),before);
        assert.equal(await h.db.prepare("SELECT count(*) n FROM maintenance_state").first('n'),0);
        assert.deepEqual((await h.ok('/v1/directory')).items,[]);
        assert.equal(await h.db.prepare("SELECT count(*) n FROM rate_limits WHERE policy='public-read' AND bucket_key='old-counter'").first('n'),0);
        assert.equal(await h.db.prepare("SELECT count(*) n FROM rate_limits WHERE policy='public-read'").first('n'),2);
        assert.deepEqual(await snapshot(),before);
    }finally{await h.close();}
});
test('scheduled safety net clears expired and retained terminal bodies, preserves live pending and seven-day receipts',async()=>{
    const h=await start();
    try{
        const a=await h.participant(),b=await h.participant(),now=Date.now(),expired=payload('expired body',now-2*3600000),acked=payload('unexpected retained ACK body'),live=payload('live pending');
        await seed(h,a.accountId,b.accountId,expired);await seed(h,b.accountId,a.accountId,acked,'acknowledged',new Date(now).toISOString());await seed(h,a.accountId,b.accountId,live);
        await scheduled(h);
        for(const p of [expired,acked]){const row=await messageRow(h.db,p.messageId);assert.equal(row.payload,null);assert.equal(row.size,0);assert.equal(row.receipt.state,p===expired?'expired':'acknowledged');}
        const retained=await messageRow(h.db,live.messageId);assert.deepEqual(retained.payload,live);
        const first=await messageSnapshot(h.db);await scheduled(h);assert.deepEqual(await messageSnapshot(h.db),first);
        assert.deepEqual(JSON.parse(await readFile('wrangler.jsonc','utf8')).triggers.crons,['*/5 * * * *']);
    }finally{await h.close();}
});
test('bounded cleanup resumes oldest eligible rows and purged IDs cannot be refreshed or replayed',async()=>{
    const h=await start();
    try{
        const a=await h.participant(),b=await h.participant(),old=Date.now()-9*DAY,ids=[];let prior;
        for(let i=0;i<130;i++){const p=payload('old synthetic',old+i);ids.push(p.messageId);prior??=p;await seed(h,a.accountId,b.accountId,p,'acknowledged',new Date(old+3600000).toISOString());}
        await scheduled(h);assert.equal(await h.db.prepare("SELECT count(*) n FROM mailbox_records").first('n'),2);
        // Advance the maintenance throttle, not the business records or production clock.
        await h.db.prepare("DELETE FROM maintenance_state WHERE name='sweep'").run();await scheduled(h);assert.equal(await h.db.prepare("SELECT count(*) n FROM mailbox_records").first('n'),0);
        const envelope={version:2,recipientAccountId:b.accountId,contactGeneration:1,connectionToken:'a'.repeat(64),payload:prior};assert.equal((await h.request('/v1/messages',a,'POST',envelope)).status,410);
        assert.equal((await h.request('/v1/messages',a,'POST',{...envelope,payload:{...prior,createdAt:new Date().toISOString(),expiresAt:new Date(Date.now()+3600000).toISOString()}})).status,400);
        assert.equal((await h.request('/v1/outbox/'+ids[0],a)).status,404);
    }finally{await h.close();}
});
test('scheduled cleanup races with actual ACK and send without resurrecting payload or dropping new mail',async()=>{
    const h=await start();
    try{
        const a=await h.participant(),b=await h.participant(),intro=payload('intro');
        await h.ok('/v1/contacts/requests',a,'POST',{requestVersion:2,requestId:intro.messageId,requesterAccountId:a.accountId,requesterAddressId:a.cardId,recipientAccountId:b.accountId,recipientAddressId:b.cardId,payload:intro});
        await h.ok('/v1/contacts/requests/'+intro.messageId+'/decision',b,'POST',{requesterAccountId:a.accountId,expectedGeneration:1,status:'accepted',reply:null});
        const token=(await h.ok('/v1/contacts/accounts/'+b.accountId,a)).connectionToken;
        const next=payload('fresh race');await h.db.prepare("DELETE FROM maintenance_state WHERE name='sweep'").run();
        const results=await Promise.all([scheduled(h),h.request('/v1/inbox/'+intro.messageId+'/ack',b,'POST',{senderAccountId:a.accountId}),h.request('/v1/messages',a,'POST',{version:2,recipientAccountId:b.accountId,contactGeneration:1,connectionToken:token,payload:next})]);
        assert.equal(results[1].status,200);assert.equal(results[2].status,200);
        const row=await messageRow(h.db,intro.messageId);assert.equal(row.payload,null);assert.equal(row.receipt.state,'acknowledged');
        assert.ok((await h.ok('/v1/inbox',b)).items.some(x=>x.envelope.payload.messageId===next.messageId));
    }finally{await h.close();}
});
for(const [maximum,budget,expected] of [[0,2000,0],[1,2000,1],[64,2000,64],[100000,2000,128],[100000,0,0]])test(`cleanup message limit ${maximum}, time budget ${budget} stops at actual bounded message count`,async()=>{
    const h=await start();
    try{
        const old=Date.now()-9*DAY;
        for(let i=0;i<130;i++)await seed(h,'synthetic-owner-a','synthetic-owner-b',payload('expired',old+i),'acknowledged',new Date(old+3600000).toISOString());
        await scheduled(h,{maximum,milliseconds:budget});assert.equal(await h.db.prepare("SELECT count(*) n FROM mailbox_records").first('n'),130-expected);
    }finally{await h.close();}
});
test('cleanup preserves rows on a failed transaction',async()=>{
    const active=await start();
    try{
        const p=payload('expired rollback',Date.now()-9*DAY);await seed(active,'owner-a','owner-b',p);
        await active.db.prepare("CREATE TRIGGER reject_cleanup BEFORE DELETE ON mailbox_records BEGIN SELECT RAISE(ABORT,'synthetic cleanup interruption'); END").run();
        await assert.rejects(scheduled(active),/synthetic cleanup interruption/);
        const retained=await messageRow(active.db,p.messageId);assert.equal(retained.receipt.state,'pending');assert.deepEqual(retained.payload,p);assert.equal(await active.db.prepare("SELECT count(*) n FROM maintenance_state").first('n'),0);
        await active.db.prepare('DROP TRIGGER reject_cleanup').run();await scheduled(active);assert.equal(await active.db.prepare("SELECT count(*) n FROM mailbox_records").first('n'),0);
    }finally{await active.close();}
});
test('elapsed time stops before another batch and an interrupted round resumes its remaining eligible messages',async()=>{
    const {build}=await import('esbuild'),{runInNewContext}=await import('node:vm'),h=await start();
    try{
        const old=Date.now()-9*DAY;for(let i=0;i<70;i++)await seed(h,'owner-a','owner-b',payload('time budget',old+i),'acknowledged',new Date(old+3600000).toISOString());
        const built=await build({entryPoints:['src/storage/cleanup.ts'],bundle:true,write:false,format:'cjs',platform:'node'}),module={exports:{}};let elapsed=0;
        runInNewContext(built.outputFiles[0].text,{module,exports:module.exports,require:createRequire(import.meta.url),crypto:globalThis.crypto,performance:{now:()=>elapsed},TextEncoder});
        const db={prepare:sql=>h.db.prepare(sql),batch:async statements=>{const result=await h.db.batch(Array.from(statements));elapsed=2500;return result;}};
        const result=await module.exports.sweep({db},true,{maximum:100000,milliseconds:2000});assert.equal(result.messages,64);assert.equal(result.batches,1);assert.equal(await h.db.prepare("SELECT count(*) n FROM mailbox_records").first('n'),6);
        await h.db.prepare("DELETE FROM maintenance_state WHERE name='sweep'").run();await scheduled(h);assert.equal(await h.db.prepare("SELECT count(*) n FROM mailbox_records").first('n'),0);
    }finally{await h.close();}
});
