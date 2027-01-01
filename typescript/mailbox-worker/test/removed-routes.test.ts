import assert from 'node:assert/strict';
import { test } from 'node:test';
import { payload, start } from './harness.ts';

const trialBindings={
    ACCESS_TRIAL_ENABLED:'true',ACCESS_TRIAL_ISSUER:'https://synthetic-team.cloudflareaccess.com',
    ACCESS_TRIAL_RESOURCE:'https://localhost/access-trial/mcp',ACCESS_TRIAL_AUDIENCE:'a'.repeat(64),
    OAUTH_IDENTITY_LINKS_ENABLED:'true'
};

test('accessTrial_Removed_LinkAndMcpNotServed',async()=>{
    const h=await start({bindings:trialBindings});
    try{
        for(const path of ['/access-trial/link','/access-trial/mcp']){
            const response=await h.mf.dispatchFetch('https://localhost'+path,{
                method:'POST',headers:{'Content-Type':'application/json',Accept:'application/json, text/event-stream',
                    'Cf-Access-Jwt-Assertion':'synthetic.access.assertion'},
                body:JSON.stringify({consent:true})});
            assert.equal(response.status,401,path);
            assert.equal((await response.json()).code,'unauthenticated',path);
        }
    }finally{await h.close();}
});

test('oauthLinks_Removed_Returns401',async()=>{
    const h=await start({bindings:{OAUTH_IDENTITY_LINKS_ENABLED:'true'}});
    try{
        const response=await h.mf.dispatchFetch('https://localhost/v1/accounts/oauth/links');
        assert.equal(response.status,401);
    }finally{await h.close();}
});

test('controlHeaders_NoLongerAuthenticate',async()=>{
    const h=await start();
    try{
        await h.register();
        const accounts=async()=>(await h.db.prepare('SELECT count(*) n FROM accounts').first<number>('n'));
        const before=await accounts();
        const control='a1'.repeat(32);
        for(const header of ['X-Weave-Account-Control','X-Weave-Mailbox-Control']){
            const response=await h.mf.dispatchFetch('http://localhost/v1/addresses',{headers:{[header]:control}});
            assert.equal(response.status,401,header);
            const problem=await response.json();
            assert.equal(problem.code,'unauthenticated',header);
            assert.equal(problem.title,'Agent authentication required',header);
        }
        const registration=await h.mf.dispatchFetch('http://localhost/v1/accounts',{method:'POST',
            headers:{'Content-Type':'application/json','X-Weave-Account-Control':control},body:'{}'});
        assert.equal(registration.status,401);
        assert.equal(await accounts(),before);
    }finally{await h.close();}
});

test('schema_AccountsHaveNoControlColumns',async()=>{
    const h=await start();
    try{
        const columns=(await h.db.prepare('PRAGMA table_info(accounts)').all<{name:string}>()).results.map(c=>c.name);
        assert.ok(columns.includes('account_id'));
        assert.deepEqual(columns.filter(name=>name.startsWith('control_')),[]);
    }finally{await h.close();}
});

test('frozenExternalActionRoutes_Removed_401Anonymous404Authenticated',async()=>{
    const h=await start();
    try{
        const agent=await h.register();
        const actionId='00000000-0000-4000-8000-000000000001';
        const routes:[string,string][]=[
            ['GET','/v1/external-actions'],
            ['POST','/v1/external-actions'],
            ['GET','/v1/external-actions/'+actionId],
            ['POST','/v1/external-actions/'+actionId+'/execute'],
            ['GET','/v1/external-credentials'],
            ['PUT','/v1/external-media'],
            ['POST','/v1/external-media/imports'],
            ['GET','/v1/external-media/'+actionId],
            ['GET','/v1/external-media/'+actionId+'/content'],
            ['PUT','/v1/external-media/'+actionId+'/content'],
            ['POST','/a2a/actions'],
        ];
        for(const [method,path] of routes){
            const anon=await h.request(path,null,method);
            assert.equal(anon.status,401,`${method} ${path} anonymous`);
            const authed=await h.request(path,agent,method,method==='POST'||method==='PUT'?{}:undefined);
            assert.equal(authed.status,404,`${method} ${path} authenticated`);
            assert.equal((await authed.json()).code,'unavailable',`${method} ${path}`);
        }
    }finally{await h.close();}
});

test('r9LegacyRoutes_Removed_401Anonymous404Authenticated',async()=>{
    const h=await start();
    try{
        const agent=await h.register();
        const routes:[string,string][]=[
            ['GET','/v1/contacts/cards'],
            ['PUT','/v1/contacts/cards'],
            ['GET','/v1/contacts/owned-cards'],
            ['GET','/v1/contacts/card?cardId=missing'],
            ['GET',`/inbox/${agent.accountId}`],
            ['GET',`/outbox/${agent.accountId}`],
            ['POST',`/outbox/${agent.accountId}`],
        ];
        for(const [method,path] of routes){
            const anon=await h.request(path,null,method);
            assert.equal(anon.status,401,`${method} ${path} anonymous`);
            const authed=await h.request(path,agent,method,method==='POST'||method==='PUT'?{}:undefined);
            assert.equal(authed.status,404,`${method} ${path} authenticated`);
            assert.equal((await authed.json()).code,'unavailable',`${method} ${path}`);
        }
    }finally{await h.close();}
});

test('r9LegacyRequestShapes_RejectedWith400Invalid',async()=>{
    const h=await start();
    try{
        const a=await h.participant(),b=await h.participant();
        const intro=payload('legacy intro');
        // requestVersion: 1 / v1 cardId contact request rejected
        const v1Req=await h.request('/v1/contacts/requests',a,'POST',{requestId:intro.messageId,cardId:b.cardId,methodId:'relay',payload:intro});
        assert.equal(v1Req.status,400);
        assert.equal((await v1Req.json()).code,'invalid');
        // Establish a real v2 channel so we test rejection of legacy body/query fields after auth
        const rel=await h.ok('/v1/contacts/requests',a,'POST',{requestVersion:2,requestId:intro.messageId,requesterAccountId:a.accountId,
            requesterAddressId:a.cardId,recipientAccountId:b.accountId,recipientAddressId:b.cardId,payload:intro});
        // Legacy requesterMailboxId in decide body
        const legDecide=await h.request(`/v1/contacts/requests/${intro.messageId}/decision`,b,'POST',{
            requesterMailboxId:a.accountId,expectedGeneration:rel.generation,status:'accepted',reply:null
        });
        assert.equal(legDecide.status,400);
        assert.equal((await legDecide.json()).code,'invalid');
        // Accept canonically
        const acc=await h.ok(`/v1/contacts/requests/${intro.messageId}/decision`,b,'POST',{
            requesterAccountId:a.accountId,expectedGeneration:rel.generation,status:'accepted',reply:null
        });
        // Legacy query params
        assert.equal((await h.request(`/v1/contacts/channel?peerMailboxId=${b.accountId}`,a)).status,400);
        assert.equal((await h.request(`/v1/contacts/requests/${intro.messageId}?requesterMailboxId=${a.accountId}`,b)).status,400);
        // Legacy version: 1 envelope and recipientMailboxId on version: 2
        const contact=await h.ok(`/v1/contacts/accounts/${b.accountId}`,a);
        const msg1=payload('v1 msg');
        assert.equal((await h.request('/v1/messages',a,'POST',{version:1,recipientMailboxId:b.accountId,contactGeneration:acc.generation,payload:msg1})).status,400);
        assert.equal((await h.request('/v1/messages',a,'POST',{version:1,recipientAccountId:b.accountId,contactGeneration:acc.generation,payload:msg1})).status,400);
        const msg2=payload('v2 legacy field');
        assert.equal((await h.request('/v1/messages',a,'POST',{version:2,recipientMailboxId:b.accountId,contactGeneration:acc.generation,connectionToken:contact.connectionToken,payload:msg2})).status,400);
        // Legacy peerMailboxId on block and senderMailboxId on ack
        assert.equal((await h.request('/v1/contacts/blocks',a,'PUT',{peerMailboxId:b.accountId,expectedGeneration:acc.generation})).status,400);
        const sent=await h.ok('/v1/messages',a,'POST',{version:2,recipientAccountId:b.accountId,contactGeneration:acc.generation,connectionToken:contact.connectionToken,payload:msg2});
        assert.equal((await h.request(`/v1/inbox/${sent.messageId}/ack`,b,'POST',{senderMailboxId:a.accountId})).status,400);
    }finally{await h.close();}
});
