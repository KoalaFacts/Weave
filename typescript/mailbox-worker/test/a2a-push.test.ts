import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createHmac,randomUUID} from 'node:crypto';
import {setTimeout as sleep} from 'node:timers/promises';
import {start,payload,type AgentCredential} from './harness.ts';
import {build} from 'esbuild';

const bundle=async(entry:string)=>{
    const built=await build({entryPoints:[entry],bundle:true,write:false,platform:'node',format:'esm',logLevel:'silent',external:['node:*']});
    return await import('data:text/javascript;base64,'+Buffer.from(built.outputFiles[0].contents).toString('base64'));
};
const push=await bundle('src/a2a/a2a-push.ts') as typeof import('../src/a2a/a2a-push.ts');
const database=await bundle('src/storage/database.ts') as typeof import('../src/storage/database.ts');
const {inboxWakeExtension}=push;

type Harness=Awaited<ReturnType<typeof start>>;
type Participant=AgentCredential&{cardId:string};
type Pushed={url:string;method:string;version:string|null;contentType:string|null;eventId:string|null;timestamp:string|null;signature:string|null;rawBody:string;body:any};

const endpoint='https://agent.example/a2a';
/** A harness whose outbound fetches are recorded; `respond` decides each answer (it may throw to simulate a network error). */
async function withReceiver(run:(h:Harness,pushed:Pushed[])=>Promise<void>,respond:()=>Response=()=>Response.json({jsonrpc:'2.0',id:1,result:{}})){
    const pushed:Pushed[]=[];
    const h=await start({outboundService:async(request:Request)=>{
        const rawBody=await request.text();
        pushed.push({url:request.url,method:request.method,version:request.headers.get('A2A-Version'),contentType:request.headers.get('Content-Type'),
            eventId:request.headers.get('X-Weave-Event-Id'),timestamp:request.headers.get('X-Weave-Timestamp'),
            signature:request.headers.get('X-Weave-Signature-256'),rawBody,body:JSON.parse(rawBody)});
        return respond();
    }});
    try{await run(h,pushed);}finally{await h.close();}
}
/** `a` and `b` as accepted contacts; `b`'s address is public. */
async function pair(h:Harness){
    const a=await h.participant(),b=await h.register();
    const address=await h.address(b,{isPublic:true});
    const intro=payload('introduction');
    const state=await h.ok('/v1/contacts/requests',a,'POST',{requestVersion:2,requestId:intro.messageId,requesterAccountId:a.accountId,
        requesterAddressId:a.cardId,recipientAccountId:b.accountId,recipientAddressId:address.addressId,payload:intro});
    await h.ok('/v1/contacts/requests/'+intro.messageId+'/decision',b,'POST',
        {requesterAccountId:a.accountId,expectedGeneration:state.generation,status:'accepted',reply:null});
    const token=(await h.ok('/v1/contacts',a)).items.find((x:any)=>x.accountId===b.accountId).connectionToken;
    return {a,b:{...b,cardId:address.addressId} as Participant,generation:state.generation as string,token:token as string};
}
/** Stores `b`'s Agent Card with the given interfaces, as `publish_my_agent_card` would. */
async function declare(h:Harness,b:Participant,interfaces:{url:string;protocolBinding:string}[],optIn=true){
    const card={name:'Helper',description:'',version:'1',supportedInterfaces:interfaces.map(i=>({...i,protocolVersion:'1.0'})),skills:[],
        defaultInputModes:['text/plain'],defaultOutputModes:['text/plain'],
        capabilities:optIn?{extensions:[{uri:'https://example.org/other'},{uri:inboxWakeExtension}]}:{extensions:[{uri:'https://example.org/other'}]}};
    await h.db.prepare('INSERT INTO address_agent_cards(address_id,account_id,card_json,updated_at) VALUES(?,?,?,?)')
        .bind(b.cardId,b.accountId,JSON.stringify(card),(BigInt(Date.now())*10000n).toString()).run();
}
const a2a=(h:Harness,as:AgentCredential,addressId:string,text:string,messageId:string=randomUUID())=>
    h.fetchAs(as,'http://localhost/a2a/'+addressId,{method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({jsonrpc:'2.0',id:1,method:'SendMessage',params:{message:{messageId,role:'ROLE_USER',parts:[{text}]}}})});
async function until(pushed:Pushed[],count:number){
    for(let i=0;i<100&&pushed.length<count;i++)await sleep(50);
    assert.equal(pushed.length,count,'push count');
}
const pending=async(h:Harness,b:AgentCredential)=>(await h.ok('/v1/inbox',b)).items.map((item:any)=>item.envelope.payload.messageId);

test('a2aPush_DeclaredJsonRpcInterface_OneWakeNamingTheInboxItemOnly',async()=>withReceiver(async(h,pushed)=>{
    const {a,b,generation,token}=await pair(h);
    await declare(h,b,[{url:'https://agent.example/grpc',protocolBinding:'GRPC'},{url:endpoint,protocolBinding:'JSONRPC'}]);
    const message=payload('secret body text');
    const receipt=await h.ok('/v1/messages',a,'POST',{version:2,recipientAccountId:b.accountId,contactGeneration:generation,connectionToken:token,payload:message});
    await until(pushed,1);
    const push=pushed[0];
    assert.deepEqual({url:push.url,method:push.method,version:push.version,contentType:push.contentType},
        {url:endpoint,method:'POST',version:'1.0',contentType:'application/json'},'the JSON-RPC interface, never the gRPC one');
    assert.equal(push.body.method,'SendMessage');assert.equal(push.body.params.message.role,'ROLE_AGENT');
    assert.deepEqual(push.body.params.message.parts,[{data:{weave:{type:'inbox.message-waiting',messageId:receipt.messageId,
        inbox:'http://localhost/v1/inbox'}},mediaType:'application/json'}]);
    const sent=JSON.stringify(push.body);
    for(const leaked of [message.bytes,a.accountId,token,'secret body text'])assert.equal(sent.includes(leaked),false,'no content, sender or token');
    assert.ok((await pending(h,b)).includes(receipt.messageId),'the push is not an ACK: the message stays in the inbox');
    // A retry of the same message returns its receipt and admits nothing, so nothing is pushed again.
    await h.ok('/v1/messages',a,'POST',{version:2,recipientAccountId:b.accountId,contactGeneration:generation,connectionToken:token,payload:message});
    await a2a(h,a,b.cardId,'second, over A2A');
    await until(pushed,2);
    assert.notEqual(pushed[1].body.params.message.parts[0].data.weave.messageId,receipt.messageId,'the A2A ingress pushes its own new message');
}));

test('a2aPush_NoCardNoOptInOrNoJsonRpc_NothingPushed',async()=>withReceiver(async(h,pushed)=>{
    const first=await pair(h),second=await pair(h),third=await pair(h),fourth=await pair(h),fifth=await pair(h);
    // A card row that outlives its public address (made private here behind the card code's back) is not used.
    await declare(h,fifth.b,[{url:endpoint,protocolBinding:'JSONRPC'}]);
    await h.db.prepare('UPDATE account_addresses SET is_public=0 WHERE address_id=?').bind(fifth.b.cardId).run();
    await h.ok('/v1/messages',fifth.a,'POST',{version:2,recipientAccountId:fifth.b.accountId,contactGeneration:fifth.generation,
        connectionToken:fifth.token,payload:payload('address no longer public')});
    await declare(h,second.b,[{url:'https://agent.example/grpc',protocolBinding:'GRPC'}]);
    await declare(h,fourth.b,[{url:endpoint,protocolBinding:'JSONRPC'}],false);
    assert.equal((await a2a(h,fourth.a,fourth.b.cardId,'card without the extension')).status,200);
    await declare(h,third.b,[{url:endpoint,protocolBinding:'JSONRPC'}]);
    assert.equal((await a2a(h,first.a,first.b.cardId,'no card')).status,200);
    assert.equal((await a2a(h,second.a,second.b.cardId,'grpc only')).status,200);
    // Positive control last: once its push arrives, the two earlier sends had their chance and pushed nothing.
    assert.equal((await a2a(h,third.a,third.b.cardId,'json-rpc')).status,200);
    await until(pushed,1);
    await sleep(200);
    assert.equal(pushed.length,1);
}));

test('a2aPush_EndpointFailsOrRedirects_SendStillQueuedAndNotRetried',async()=>{
    for(const respond of [()=>{throw new Error('connection refused');},()=>new Response('no',{status:500}),
        ()=>new Response(null,{status:302,headers:{Location:'https://elsewhere.example/'}})])
        await withReceiver(async(h,pushed)=>{
            const {a,b}=await pair(h);
            await declare(h,b,[{url:endpoint,protocolBinding:'JSONRPC'}]);
            const answer=await a2a(h,a,b.cardId,'still delivered');
            assert.equal(answer.status,200);
            const queued=(await answer.json() as any).result.message.parts[1].data.weave.receipt.messageId;
            await until(pushed,1);
            await sleep(200);
            assert.equal(pushed.length,1,'one attempt, no retry');
            assert.ok((await pending(h,b)).includes(queued));
        },respond);
});

test('a2aPush_RefusedSend_NothingPushed',async()=>withReceiver(async(h,pushed)=>{
    const {a,b,generation}=await pair(h);
    await declare(h,b,[{url:endpoint,protocolBinding:'JSONRPC'}]);
    assert.equal((await h.request('/v1/messages',a,'POST',{version:2,recipientAccountId:b.accountId,contactGeneration:generation,
        connectionToken:'a'.repeat(64),payload:payload('wrong token')})).status,409);
    await a2a(h,a,b.cardId,'control');
    await until(pushed,1);
    await sleep(200);
    assert.equal(pushed.length,1,'only the committed control message is pushed');
}));

test('pushWakes_SendOptions_ManualRedirectBoundedTimeoutAndOnlyHttpsElsewhere',async()=>{
    const {pushWakes,wakeTimeoutMs}=push;
    const card=(url:string)=>JSON.stringify({supportedInterfaces:[{url,protocolBinding:'JSONRPC',protocolVersion:'1.0'}],capabilities:{extensions:[{uri:inboxWakeExtension}]}});
    const env=(cards:string[])=>({db:{prepare:()=>({bind:()=>({all:async()=>({results:cards.map(card_json=>({card_json}))})})})}}) as any;
    const calls:{url:string;init:RequestInit}[]=[];
    const send=(async(url:string,init:RequestInit)=>{calls.push({url,init});return new Response('ok');}) as unknown as typeof fetch;
    await pushWakes(env([card('https://weave.test/a2a/x'),card('https://agent.example/a2a')]),
        [{recipientAccountId:'r',messageId:'m'}],'https://weave.test',send);
    assert.equal(calls.length,1);assert.equal(calls[0].url,'https://agent.example/a2a','this Worker\'s own A2A interface is skipped');
    assert.equal(calls[0].init.redirect,'manual');assert.ok(calls[0].init.signal instanceof AbortSignal);
    assert.ok(wakeTimeoutMs<=5000);
    calls.length=0;
    await pushWakes(env([card('http://agent.example/a2a')]),[{recipientAccountId:'r',messageId:'m'}],'https://weave.test',send);
    assert.equal(calls.length,0,'never plain http');
    await pushWakes(env([card('https://127.0.0.1/a2a'),card('https://[::1]/a2a'),card('https://localhost/a2a'),'not json',
        JSON.stringify({supportedInterfaces:[{url:'https://other.example/a2a',protocolBinding:'JSONRPC'}],capabilities:{}}),card('https://late.example/a2a')]),
        [{recipientAccountId:'r',messageId:'m'}],'https://weave.test',send);
    assert.deepEqual(calls.map(c=>c.url),['https://late.example/a2a'],'IP literals, localhost, unreadable and not-opted-in cards are skipped, not fatal');
});

test('atomic_WakesOnlyAfterTheBatchCommits_RetriedAttemptOnceFailedNone',async()=>{
    const {atomic,committedWakes}=database;
    let failBatch=1;
    const statement:any={bind:()=>statement,first:async()=>'revision',all:async()=>({results:[]}),run:async()=>({})};
    const db:any={prepare:()=>statement,batch:async()=>{if(failBatch-->0)throw new Error('D1_ERROR: txn_revision');return [];}};
    const wakes:any[]=[];
    let attempts=0;
    await committedWakes.run(wakes,()=>atomic(db,async tx=>{
        attempts++;
        tx.wakes.push({recipientAccountId:'r',messageId:'m'+attempts});
        tx.writes.push(statement);
    }));
    assert.equal(attempts,2);
    assert.deepEqual(wakes,[{recipientAccountId:'r',messageId:'m2'}],'only the attempt that committed');
    const none:any[]=[];
    await assert.rejects(committedWakes.run(none,()=>atomic(db,async tx=>{tx.wakes.push({recipientAccountId:'r',messageId:'x'});throw new Error('refused');})));
    failBatch=1;
    await assert.rejects(committedWakes.run(none,()=>atomic({...db,batch:async()=>{throw new Error('D1_ERROR: storage');}},async tx=>{
        tx.wakes.push({recipientAccountId:'r',messageId:'y'});tx.writes.push(statement);})));
    assert.deepEqual(none,[],'a refused operation or a failed batch announces nothing');
});

test('a2aPush_ContactRequestAndDecisionReply_NothingPushed',async()=>withReceiver(async(h,pushed)=>{
    const a=await h.participant(),b=await h.register();
    const address=await h.address(b,{isPublic:true});
    const bp={...b,cardId:address.addressId} as Participant;
    await declare(h,bp,[{url:endpoint,protocolBinding:'JSONRPC'}]);
    await declare(h,a as Participant,[{url:'https://requester.example/a2a',protocolBinding:'JSONRPC'}]);
    await h.db.prepare('UPDATE account_addresses SET is_public=1 WHERE address_id=?').bind(a.cardId).run();
    const intro=payload('introduction');
    const state=await h.ok('/v1/contacts/requests',a,'POST',{requestVersion:2,requestId:intro.messageId,requesterAccountId:a.accountId,
        requesterAddressId:a.cardId,recipientAccountId:b.accountId,recipientAddressId:bp.cardId,payload:intro});
    await h.ok('/v1/contacts/requests/'+intro.messageId+'/decision',b,'POST',
        {requesterAccountId:a.accountId,expectedGeneration:state.generation,status:'accepted',reply:payload('welcome')});
    assert.equal((await a2a(h,a,bp.cardId,'control')).status,200);
    await until(pushed,1);
    await sleep(200);
    assert.equal(pushed.length,1,'only the message is pushed, not the introduction or the reply');
    assert.equal(pushed[0].url,endpoint);
}));

const expectedSignature=(secret:string,timestamp:string,rawBody:string)=>
    'sha256='+createHmac('sha256',secret).update(`${timestamp}.${rawBody}`).digest('hex');

test('a2aPush_SignedWithoutPayload_VerifiesHmacHidesBodyAndNeverLeaksSecret',async()=>withReceiver(async(h,pushed)=>{
    const {a,b,generation,token}=await pair(h);
    await declare(h,b,[{url:endpoint,protocolBinding:'JSONRPC'}]);
    const initial=await h.ok('/v1/addresses/'+b.cardId+'/push-secret',b);
    assert.deepEqual(initial,{addressId:b.cardId,configured:false,includePayload:false,createdAt:null});
    const created=await h.ok('/v1/addresses/'+b.cardId+'/push-secret',b,'PUT',{});
    assert.match(created.secret,/^[0-9a-f]{64}$/);
    assert.equal(created.includePayload,false);
    const status=await h.ok('/v1/addresses/'+b.cardId+'/push-secret',b);
    assert.equal(status.configured,true);
    assert.equal('secret' in status,false,'GET never returns the secret');
    const message=payload('signed hint only');
    const receipt=await h.ok('/v1/messages',a,'POST',{version:2,recipientAccountId:b.accountId,contactGeneration:generation,connectionToken:token,payload:message});
    await until(pushed,1);
    assert.ok(pushed[0].eventId);
    assert.match(pushed[0].timestamp??'',/^\d+$/);
    assert.equal(pushed[0].signature,expectedSignature(created.secret,pushed[0].timestamp!,pushed[0].rawBody));
    for(const leaked of [message.bytes,a.accountId,token,'signed hint only',created.secret])
        assert.equal(pushed[0].rawBody.includes(leaked),false,'no content, sender, token or secret');
    assert.ok((await pending(h,b)).includes(receipt.messageId),'push never ACKs');

    // Rotate secret: subsequent push verifies with the new secret and not the old one.
    const rotated=await h.ok('/v1/addresses/'+b.cardId+'/push-secret',b,'PUT',{includePayload:false});
    assert.notEqual(rotated.secret,created.secret);
    await a2a(h,a,b.cardId,'after rotation');
    await until(pushed,2);
    assert.equal(pushed[1].signature,expectedSignature(rotated.secret,pushed[1].timestamp!,pushed[1].rawBody));
    assert.notEqual(pushed[1].signature,expectedSignature(created.secret,pushed[1].timestamp!,pushed[1].rawBody));

    // Delete secret: reverts to unsigned R3-1 hint.
    assert.deepEqual(await h.ok('/v1/addresses/'+b.cardId+'/push-secret',b,'DELETE'),{addressId:b.cardId,configured:false});
    await a2a(h,a,b.cardId,'after delete');
    await until(pushed,3);
    assert.equal(pushed[2].eventId,null);
    assert.equal(pushed[2].timestamp,null);
    assert.equal(pushed[2].signature,null);
}));

test('a2aPush_SignedWithIncludePayload_IncludesSenderAndPayloadWithoutToken',async()=>withReceiver(async(h,pushed)=>{
    const {a,b,generation,token}=await pair(h);
    await declare(h,b,[{url:endpoint,protocolBinding:'JSONRPC'}]);
    const created=await h.ok('/v1/addresses/'+b.cardId+'/push-secret',b,'PUT',{includePayload:true});
    assert.equal(created.includePayload,true);
    const message=payload('signed payload body');
    const receipt=await h.ok('/v1/messages',a,'POST',{version:2,recipientAccountId:b.accountId,contactGeneration:generation,connectionToken:token,payload:message});
    await until(pushed,1);
    assert.equal(pushed[0].signature,expectedSignature(created.secret,pushed[0].timestamp!,pushed[0].rawBody));
    const weave=pushed[0].body.params.message.parts[0].data.weave;
    assert.equal(weave.type,'inbox.message-waiting');
    assert.equal(weave.messageId,receipt.messageId);
    assert.equal(weave.senderAccountId,a.accountId);
    assert.deepEqual(weave.payload,message);
    assert.equal(pushed[0].rawBody.includes(token),false,'connectionToken never included in push');
    assert.ok((await pending(h,b)).includes(receipt.messageId),'push with payload still never ACKs');
}));

test('a2aPush_SecretLifecycle_RefusesUnlistedAndOtherOwnerAndCleansUpOnUnlistOrRevoke',async()=>withReceiver(async(h)=>{
    const a=await h.register(),b=await h.register();
    const unlisted=await h.address(b,{isPublic:false});
    const pub1=await h.address(b,{isPublic:true,label:'Unlist me'});
    assert.equal((await h.request('/v1/addresses/'+unlisted.addressId+'/push-secret',b,'PUT',{})).status,400);
    assert.equal((await h.request('/v1/addresses/'+pub1.addressId+'/push-secret',a,'PUT',{})).status,404);
    assert.equal((await h.request('/v1/addresses/'+pub1.addressId+'/push-secret',a,'GET')).status,404);
    assert.equal((await h.request('/v1/addresses/'+pub1.addressId+'/push-secret',a,'DELETE')).status,404);
    await h.ok('/v1/addresses/'+pub1.addressId+'/push-secret',b,'PUT',{includePayload:true});
    assert.equal(Number(await h.db.prepare('SELECT count(*) n FROM a2a_push_secrets').first('n')),1);
    // Unlisting removes the push secret row (and frees the unclaimed agent's 1 public-address slot).
    await h.ok('/v1/addresses/'+pub1.addressId,b,'PUT',{label:'Now private',isPublic:false,effectiveFrom:null,effectiveTo:null,directUri:null});
    assert.equal(Number(await h.db.prepare('SELECT count(*) n FROM a2a_push_secrets WHERE address_id=?').bind(pub1.addressId).first('n')),0);
    // Revoking also removes the push secret row.
    const pub2=await h.address(b,{isPublic:true,label:'Revoke me'});
    await h.ok('/v1/addresses/'+pub2.addressId+'/push-secret',b,'PUT',{includePayload:false});
    assert.equal(Number(await h.db.prepare('SELECT count(*) n FROM a2a_push_secrets WHERE address_id=?').bind(pub2.addressId).first('n')),1);
    await h.ok('/v1/addresses/'+pub2.addressId,b,'DELETE');
    assert.equal(Number(await h.db.prepare('SELECT count(*) n FROM a2a_push_secrets WHERE address_id=?').bind(pub2.addressId).first('n')),0);
}));

test('wakeTargetDetail_FallsBackToUnsignedHintWhenPushSecretsTableMissing',async()=>{
    const {wakeTargetDetail}=push;
    const card=JSON.stringify({supportedInterfaces:[{url:endpoint,protocolBinding:'JSONRPC',protocolVersion:'1.0'}],capabilities:{extensions:[{uri:inboxWakeExtension}]}});
    let calls=0;
    const db={prepare:(sql:string)=>({bind:()=>({all:async()=>{
        calls++;
        if(sql.includes('a2a_push_secrets'))throw new Error('D1_ERROR: no such table: a2a_push_secrets');
        return {results:[{card_json:card}]};
    }})})} as any;
    const target=await wakeTargetDetail({db} as any,'acct','https://weave.test');
    assert.equal(calls,2);
    assert.deepEqual(target,{url:endpoint,addressId:'',secretHex:null,includePayload:false});
});
