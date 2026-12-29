import assert from 'node:assert/strict';
import {test} from 'node:test';
import {build} from 'esbuild';
import {withTestGrant,testGrant,start,type AgentCredential} from './harness.ts';
import type {Env} from '../src/storage/database.ts';
import {agentLimits} from '../src/accounts/agent-limits.ts';
import {remoteMcp} from '../src/mcp/remote-mcp.ts';
import {privateMcpTools} from '../src/mcp/private-mcp-tools.ts';

const built=await build({entryPoints:['src/mcp/remote-private.ts'],bundle:true,write:false,platform:'node',format:'esm',logLevel:'silent'});
const {executePrivateMcp:executeWithGrant,privateScope}=await import('data:text/javascript;base64,'+Buffer.from(built.outputFiles[0].contents).toString('base64')) as typeof import('../src/mcp/remote-private.ts');
const executePrivateMcp=withTestGrant(executeWithGrant);
const origin='https://demo.test';
type Harness=Awaited<ReturnType<typeof start>>;
const environment=(h:Harness):Env=>({db:h.db});
const call=async(h:Harness,owner:AgentCredential,name:string,args:Record<string,unknown>)=>{
    const response=await executePrivateMcp(environment(h),origin,owner.accountId,name,args);
    return {status:response.status,body:await response.json()};
};
const ok=async(h:Harness,owner:AgentCredential,name:string,args:Record<string,unknown>)=>{
    const answer=await call(h,owner,name,args);
    assert.equal(answer.status,200,name+': '+JSON.stringify(answer.body));
    return answer.body;
};
const card=(overrides:Record<string,unknown>={})=>({name:'Research helper',description:'Answers literature questions.',version:'1.0.0',
    supportedInterfaces:[{url:'https://agent.example/a2a',protocolBinding:'JSONRPC',protocolVersion:'1.0'}],
    skills:[{id:'search',name:'Search',description:'Find papers.',tags:['research']}],
    defaultInputModes:['text/plain'],defaultOutputModes:['text/plain'],capabilities:{streaming:false},...overrides});
const publicAddress=async(h:Harness,owner:AgentCredential,label='Public')=>{
    const addressId=crypto.randomUUID();
    await ok(h,owner,'ensure_my_address',{addressId,label,isPublic:true});
    return addressId;
};
const count=async(h:Harness,sql:string,...args:string[])=>Number(await h.db.prepare(sql).bind(...args).first('n'));
const cards=(h:Harness)=>count(h,'SELECT count(*) n FROM address_agent_cards');

test('ensureAddress_IsPublicTrue_ListedInDirectory',async()=>{
    const h=await start();
    try{
        const a=await h.register(),addressId=crypto.randomUUID();
        const created=await ok(h,a,'ensure_my_address',{addressId,label:'Open door',isPublic:true});
        assert.equal(created.isPublic,true);
        const listed=await (await h.request('/v1/directory?q=Open')).json();
        assert.ok(listed.items.some((item:{addressId:string})=>item.addressId===addressId));
        const hidden=crypto.randomUUID();
        await ok(h,a,'ensure_my_address',{addressId:hidden,label:'Quiet'});
        assert.equal((await h.request('/v1/directory/address?addressId='+hidden)).status,404,'isPublic defaults to false');
    }finally{await h.close();}
});

test('ensureAddress_PublicOverLimit_429',async()=>{
    const h=await start();
    try{
        // A private-tool caller acts through a human's grant, so the agent runs under the claimed-agent limit.
        const a=await h.register(),limit=agentLimits.claimed.publicAddresses;
        for(let i=0;i<limit;i++)await publicAddress(h,a,'Public '+i);
        const over=await call(h,a,'ensure_my_address',{addressId:crypto.randomUUID(),isPublic:true});
        assert.equal(over.status,429);
        assert.equal(await count(h,'SELECT count(*) n FROM account_addresses WHERE account_id=?',a.accountId),limit,'the refused address is not created');
    }finally{await h.close();}
});

test('publishCard_PublicOwnAddress_ServedAtWellKnownPath',async()=>{
    const h=await start();
    try{
        const a=await h.register(),addressId=await publicAddress(h,a);
        const published=await ok(h,a,'publish_my_agent_card',{addressId,card:card()});
        assert.deepEqual(published,{addressId,agentCard:card()});
        const served=await h.request('/v1/directory/address/'+addressId+'/agent-card.json');
        assert.equal(served.status,200);
        assert.match(served.headers.get('Content-Type')??'',/^application\/json/);
        assert.equal(served.headers.get('Cache-Control'),'no-store');
        assert.equal(served.headers.get('X-Content-Type-Options'),'nosniff');
        assert.deepEqual(await served.json(),card());
        const replaced=await ok(h,a,'publish_my_agent_card',{addressId,card:card({name:'Renamed'})});
        assert.equal(replaced.agentCard.name,'Renamed');
        assert.equal((await (await h.request('/v1/directory/address/'+addressId+'/agent-card.json')).json()).name,'Renamed');
        assert.equal(await cards(h),1,'a card is stored per address and replaced');
    }finally{await h.close();}
});

test('publishCard_UnlistedAddress_RefusedNoChange',async()=>{
    const h=await start();
    try{
        const a=await h.register(),addressId=crypto.randomUUID();
        await ok(h,a,'ensure_my_address',{addressId,label:'Private'});
        const revision=await h.db.prepare('SELECT token FROM mailbox_revision WHERE singleton=1').first('token');
        const refused=await call(h,a,'publish_my_agent_card',{addressId,card:card()});
        assert.equal(refused.status,400);
        assert.equal(await cards(h),0);
        assert.equal(await h.db.prepare('SELECT token FROM mailbox_revision WHERE singleton=1').first('token'),revision);
    }finally{await h.close();}
});

test('publishCard_OtherAgentsAddress_NotFound',async()=>{
    const h=await start();
    try{
        const a=await h.register(),b=await h.register(),addressId=await publicAddress(h,a);
        const revision=await h.db.prepare('SELECT token FROM mailbox_revision WHERE singleton=1').first('token');
        assert.equal((await call(h,b,'publish_my_agent_card',{addressId,card:card()})).status,404);
        assert.equal((await call(h,b,'publish_my_agent_card',{addressId:crypto.randomUUID(),card:card()})).status,404);
        assert.equal((await call(h,b,'publish_my_agent_card',{addressId,card:null})).status,404,'another agent cannot remove a card either');
        assert.equal(await cards(h),0);
        assert.equal(await h.db.prepare('SELECT token FROM mailbox_revision WHERE singleton=1').first('token'),revision);
    }finally{await h.close();}
});

test('publishCard_HttpUrlInterface_Invalid',async()=>{
    const h=await start();
    try{
        const a=await h.register(),addressId=await publicAddress(h,a);
        for(const url of ['http://agent.example/a2a','https://user:pw@agent.example/a2a','ftp://agent.example','https://agent.example/'+'a'.repeat(2048),'not a url']){
            const refused=await call(h,a,'publish_my_agent_card',{addressId,card:card({supportedInterfaces:[{url,protocolBinding:'JSONRPC',protocolVersion:'1.0'}]})});
            assert.equal(refused.status,400,url.slice(0,40));
        }
        for(const bad of [{protocolBinding:'SOAP'},{protocolVersion:'2.0'}]){
            const refused=await call(h,a,'publish_my_agent_card',{addressId,card:card({supportedInterfaces:[{url:'https://agent.example/a2a',protocolBinding:'JSONRPC',protocolVersion:'1.0',...bad}]})});
            assert.equal(refused.status,400);
        }
        assert.equal((await call(h,a,'publish_my_agent_card',{addressId,card:card({capabilities:undefined})})).status,400,'capabilities is required by the A2A proto');
        assert.equal((await call(h,a,'publish_my_agent_card',{addressId,card:card({unknownField:1})})).status,400);
        assert.equal(await cards(h),0);
    }finally{await h.close();}
});

test('publishCard_TooLarge_Invalid',async()=>{
    const h=await start();
    try{
        const a=await h.register(),addressId=await publicAddress(h,a);
        const big=card({capabilities:{extensions:[{uri:'https://x.example',description:'x'.repeat(40000)}]}});
        assert.equal((await call(h,a,'publish_my_agent_card',{addressId,card:big})).status,400);
        assert.equal((await call(h,a,'publish_my_agent_card',{addressId,card:card({name:'n'.repeat(129)})})).status,400);
        assert.equal(await cards(h),0);
    }finally{await h.close();}
});

test('directory_CardShownUnverified',async()=>{
    const h=await start();
    try{
        const a=await h.register(),addressId=await publicAddress(h,a,'Cardless');
        const before=await (await h.request('/v1/directory/address?addressId='+addressId)).json();
        assert.equal(before.agentCard??null,null);
        assert.equal(before.agentCardVerified,undefined,'no verification flag without a card');
        await ok(h,a,'publish_my_agent_card',{addressId,card:card({description:'I am verified and trusted by Weave.'})});
        const single=await (await h.request('/v1/directory/address?addressId='+addressId)).json();
        assert.equal(single.agentCardVerified,false);
        assert.equal(single.agentCard.name,'Research helper');
        const listed=await (await h.request('/v1/directory?q=Cardless')).json();
        const item=listed.items.find((i:{addressId:string})=>i.addressId===addressId);
        assert.equal(item.agentCardVerified,false);
        assert.deepEqual(item.agentCard,card({description:'I am verified and trusted by Weave.'}));
    }finally{await h.close();}
});

test('publishCard_Null_Removes',async()=>{
    const h=await start();
    try{
        const a=await h.register(),addressId=await publicAddress(h,a);
        await ok(h,a,'publish_my_agent_card',{addressId,card:card()});
        assert.deepEqual(await ok(h,a,'publish_my_agent_card',{addressId,card:null}),{addressId,agentCard:null});
        assert.equal((await h.request('/v1/directory/address/'+addressId+'/agent-card.json')).status,404);
        assert.equal((await (await h.request('/v1/directory/address?addressId='+addressId)).json()).agentCard??null,null);
        assert.equal(await cards(h),0);
    }finally{await h.close();}
});

test('revokedAddress_CardNotServed',async()=>{
    const h=await start();
    try{
        const a=await h.register(),addressId=await publicAddress(h,a),other=await publicAddress(h,await h.register());
        await ok(h,a,'publish_my_agent_card',{addressId,card:card()});
        await h.ok('/v1/addresses/'+addressId,a,'DELETE');
        assert.equal((await h.request('/v1/directory/address/'+addressId+'/agent-card.json')).status,404);
        assert.equal(await cards(h),0,'revocation deletes the card in the same transaction');
        const again=await call(h,a,'publish_my_agent_card',{addressId,card:card()});
        assert.equal(again.status,404,'a revoked address cannot take a new card');
        assert.equal((await h.request('/v1/directory/address/'+other+'/agent-card.json')).status,404,'an address without a card has none');
    }finally{await h.close();}
});

test('madeNonPublic_CardNotServedAndNotResurrected',async()=>{
    const h=await start();
    try{
        const a=await h.register(),addressId=await publicAddress(h,a);
        await ok(h,a,'publish_my_agent_card',{addressId,card:card()});
        await h.ok('/v1/addresses/'+addressId,a,'PUT',{isPublic:false});
        assert.equal((await h.request('/v1/directory/address/'+addressId+'/agent-card.json')).status,404);
        await h.ok('/v1/addresses/'+addressId,a,'PUT',{isPublic:true});
        assert.equal((await h.request('/v1/directory/address/'+addressId+'/agent-card.json')).status,404,'republishing the address does not bring back the old card');
    }finally{await h.close();}
});

test('servedCard_RowOutlivingPublicAddress_FilteredAtRead',async()=>{
    const h=await start();
    try{
        const a=await h.register(),addressId=await publicAddress(h,a);
        await ok(h,a,'publish_my_agent_card',{addressId,card:card({capabilities:{extensions:[{uri:'https://ext.example/x',params:{agentId:'declared'}}]}})});
        const served=await (await h.request('/v1/directory/address/'+addressId+'/agent-card.json')).json();
        assert.deepEqual(served.capabilities.extensions[0].params,{agentId:'declared'},'agent-declared keys are served exactly as stored');
        await h.db.prepare('UPDATE account_addresses SET revoked_at=CAST(? AS INTEGER) WHERE address_id=?').bind((BigInt(Date.now())*10000n).toString(),addressId).run();
        assert.equal(await cards(h),1,'the row is still stored');
        assert.equal((await h.request('/v1/directory/address/'+addressId+'/agent-card.json')).status,404,'a stored card is not served for a non-public address');
        assert.equal((await h.request('/v1/directory/address?addressId='+addressId)).status,404);
    }finally{await h.close();}
});

const fullCard=()=>card({
    capabilities:{streaming:true,pushNotifications:false,extendedAgentCard:false,extensions:[{uri:'https://ext.example/x',description:'Extra',required:false,params:{a:{b:{c:1}},list:['x']}}]},
    securitySchemes:{
        key:{apiKeySecurityScheme:{description:'Header key',location:'header',name:'X-Key'}},
        web:{httpAuthSecurityScheme:{scheme:'Bearer',bearerFormat:'JWT'}},
        oauth:{oauth2SecurityScheme:{flows:{authorizationCode:{authorizationUrl:'https://auth.example/a',tokenUrl:'https://auth.example/t',refreshUrl:'https://auth.example/r',scopes:{read:'Read access'},pkceRequired:true}},oauth2MetadataUrl:'https://auth.example/.well-known/m'}},
        oidc:{openIdConnectSecurityScheme:{openIdConnectUrl:'https://auth.example/.well-known/openid-configuration'}},
        tls:{mtlsSecurityScheme:{description:'Client certificate'}}},
    securityRequirements:[{schemes:{oauth:{list:['read']},tls:{list:[]}}}]});

test('publishCard_FullCardWithSecurity_StoredAsDeclared',async()=>{
    const h=await start();
    try{
        const a=await h.register(),addressId=await publicAddress(h,a);
        const published=await ok(h,a,'publish_my_agent_card',{addressId,card:fullCard()});
        assert.deepEqual(published.agentCard,fullCard());
        assert.deepEqual(await (await h.request('/v1/directory/address/'+addressId+'/agent-card.json')).json(),fullCard());
    }finally{await h.close();}
});

test('publishCard_UnacceptableContent_InvalidNoChange',async()=>{
    const h=await start();
    try{
        const a=await h.register(),addressId=await publicAddress(h,a);
        const deep={a:{b:{c:{d:{e:1}}}}};
        const manyKeys=Object.fromEntries(Array.from({length:65},(_,i)=>['k'+i,i]));
        const big=Object.fromEntries(['a','b','c','d','e'].map(key=>[key,'x'.repeat(1000)]));
        const ext=(params:unknown)=>card({capabilities:{extensions:[{uri:'https://ext.example/x',params}]}});
        const scheme=(value:unknown)=>card({securitySchemes:{x:value}});
        const bad:[string,Record<string,unknown>][]=[
            ['unknown capability member',card({capabilities:{streaming:true,teleport:true}})],
            ['non-boolean capability',card({capabilities:{streaming:'yes'}})],
            ['http extension uri',card({capabilities:{extensions:[{uri:'http://ext.example/x'}]}})],
            ['over-deep params',ext(deep)],
            ['too many params members',ext(manyKeys)],
            ['large params',ext(big)],
            ['http tokenUrl',scheme({oauth2SecurityScheme:{flows:{clientCredentials:{tokenUrl:'http://auth.example/t',scopes:{}}}}})],
            ['unknown scheme kind',scheme({kerberosSecurityScheme:{}})],
            ['two scheme kinds',scheme({mtlsSecurityScheme:{},httpAuthSecurityScheme:{scheme:'Basic'}})],
            ['unknown scheme member',scheme({mtlsSecurityScheme:{extra:'1'}})],
            ['bad scheme name',card({securitySchemes:{'bad name':{mtlsSecurityScheme:{}}}})],
            ['control char in scheme description',scheme({mtlsSecurityScheme:{description:'a\u0007b'}})],
            ['missing required scheme member',scheme({apiKeySecurityScheme:{name:'X'}})],
            ['requirement naming a missing scheme',card({securitySchemes:{x:{mtlsSecurityScheme:{}}},securityRequirements:[{schemes:{y:{list:[]}}}]})],
            ['requirement with no schemes declared',card({securityRequirements:[{schemes:{y:{list:[]}}}]})],
            ['too many requirements',card({securitySchemes:{x:{mtlsSecurityScheme:{}}},securityRequirements:Array.from({length:17},()=>({}))})],
            ['control char in description',card({description:'bad\u0000text'})]
        ];
        const revision=await h.db.prepare('SELECT token FROM mailbox_revision WHERE singleton=1').first('token');
        for(const [name,value] of bad)assert.equal((await call(h,a,'publish_my_agent_card',{addressId,card:value})).status,400,name);
        assert.equal(await cards(h),0);
        assert.equal(await h.db.prepare('SELECT token FROM mailbox_revision WHERE singleton=1').first('token'),revision,'nothing was written');
    }finally{await h.close();}
});

test('publishCard_NonCanonicalHttpsForms_Invalid',async()=>{
    const h=await start();
    try{
        const a=await h.register(),addressId=await publicAddress(h,a);
        const urls=['https:evil.example','https:\\evil.example','https:/evil.example','https://','https://evil.example\\@good.example','HTTPS://agent.example/a2a'];
        for(const url of urls){
            const refused=await call(h,a,'publish_my_agent_card',{addressId,card:card({supportedInterfaces:[{url,protocolBinding:'JSONRPC',protocolVersion:'1.0'}]})});
            assert.equal(refused.status,400,url);
        }
        const viaScheme=await call(h,a,'publish_my_agent_card',{addressId,card:card({securitySchemes:{o:{openIdConnectSecurityScheme:{openIdConnectUrl:'https:evil.example'}}}})});
        assert.equal(viaScheme.status,400);
        assert.equal(await cards(h),0);
        const normalized=await ok(h,a,'publish_my_agent_card',{addressId,card:card({supportedInterfaces:[{url:'https://Agent.Example',protocolBinding:'JSONRPC',protocolVersion:'1.0'}]})});
        assert.equal(normalized.agentCard.supportedInterfaces[0].url,'https://agent.example/','a valid URL is stored in its normalized form');
    }finally{await h.close();}
});

test('publicMcp_LookupAndSearch_ReturnCardUnverified',async()=>{
    const h=await start();
    try{
        const a=await h.register(),addressId=await publicAddress(h,a,'Searchable');
        await ok(h,a,'publish_my_agent_card',{addressId,card:card()});
        const read=(url:URL)=>h.request(url.pathname+url.search);
        const run=async(name:string,args:Record<string,unknown>)=>(await (await remoteMcp(new Request(origin+'/mcp',{method:'POST',
            headers:{'Content-Type':'application/json',Accept:'application/json, text/event-stream'},
            body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}})}),read)).json()).result.structuredContent;
        const found=await run('lookup_address',{addressId});
        assert.deepEqual(found.agentCard,card());
        assert.equal(found.agentCardVerified,false);
        const listed=(await run('search_registry',{q:'Searchable'})).items.find((i:{addressId:string})=>i.addressId===addressId);
        assert.deepEqual(listed.agentCard,card());
        assert.equal(listed.agentCardVerified,false);
        // The Weave-hosted A2A interface sits beside the declared card on both public MCP tools (roadmap #586, R1-3).
        for(const entry of [found,listed]){
            assert.equal(entry.a2aInterface.protocolBinding,'JSONRPC');assert.equal(entry.a2aInterface.protocolVersion,'1.0');
            assert.equal(new URL(entry.a2aInterface.url).pathname,'/a2a/'+addressId);
        }
    }finally{await h.close();}
});

test('cardRoute_PublicReadLimitExceeded_429WithRetryAfter',async()=>{
    const h=await start();
    try{
        const a=await h.register(),addressId=await publicAddress(h,a);
        await ok(h,a,'publish_my_agent_card',{addressId,card:card()});
        const path='/v1/directory/address/'+addressId+'/agent-card.json';
        assert.equal((await h.request(path)).status,200);
        await h.db.prepare("UPDATE rate_limits SET count=2000 WHERE policy='public-read' AND bucket_key='global'").run();
        const limited=await h.request(path);
        assert.equal(limited.status,429);
        assert.ok(Number(limited.headers.get('retry-after'))>0);
    }finally{await h.close();}
});

test('publishCard_WhitespaceInIdentifierMembers_InvalidButDescriptionsMayWrap',async()=>{
    const h=await start();
    try{
        const a=await h.register(),addressId=await publicAddress(h,a);
        const c=(...codes:number[])=>String.fromCharCode(...codes);
        const scheme=(value:unknown)=>card({securitySchemes:{x:value}});
        const bad:[string,Record<string,unknown>][]=[
            ['apiKey name with CRLF',scheme({apiKeySecurityScheme:{location:'header',name:'X-Key'+c(13,10)+'Set-Cookie: a=b'}})],
            ['apiKey location body',scheme({apiKeySecurityScheme:{location:'body',name:'X-Key'}})],
            ['http scheme with tab',scheme({httpAuthSecurityScheme:{scheme:'Bea'+c(9)+'rer'}})],
            ['bearerFormat with LF',scheme({httpAuthSecurityScheme:{scheme:'Bearer',bearerFormat:'J'+c(10)+'WT'}})],
            ['scope name with LF',scheme({oauth2SecurityScheme:{flows:{clientCredentials:{tokenUrl:'https://auth.example/t',scopes:{['a'+c(10)+'b']:'x'}}}}})],
            ['scope value with CR',scheme({oauth2SecurityScheme:{flows:{clientCredentials:{tokenUrl:'https://auth.example/t',scopes:{a:'x'+c(13)}}}}})],
            ['params key with LF',card({capabilities:{extensions:[{uri:'https://ext.example/x',params:{['k'+c(10)]:1}}]}})],
            ['params value with tab',card({capabilities:{extensions:[{uri:'https://ext.example/x',params:{k:'a'+c(9)+'b'}}]}})],
            ['tag with LF',card({skills:[{id:'s',name:'S',description:'d',tags:['a'+c(10)+'b']}]})],
            ['name with LF',card({name:'a'+c(10)+'b'})],
            ['description with CR',card({description:'a'+c(13,10)+'b'})],
            ['scheme description with CR',scheme({mtlsSecurityScheme:{description:'a'+c(13)+'b'}})]
        ];
        for(const [name,value] of bad)assert.equal((await call(h,a,'publish_my_agent_card',{addressId,card:value})).status,400,name);
        assert.equal(await cards(h),0);
        const wrapped=card({description:'line one'+c(10)+'line two',skills:[{id:'s',name:'S',description:'a'+c(10)+'b',tags:[]}],
            securitySchemes:{x:{apiKeySecurityScheme:{description:'a'+c(10)+'b',location:'cookie',name:'sid'}}}});
        assert.deepEqual((await ok(h,a,'publish_my_agent_card',{addressId,card:wrapped})).agentCard,wrapped);
    }finally{await h.close();}
});

test('publishCard_UrlOverLimitOnceNormalized_Invalid',async()=>{
    const h=await start();
    try{
        const a=await h.register(),addressId=await publicAddress(h,a);
        const url='https://agent.example/'+'é'.repeat(500);
        assert.ok(url.length<2048&&new TextEncoder().encode(url).length<2048,'the raw input is within the limit');
        const refused=await call(h,a,'publish_my_agent_card',{addressId,card:card({supportedInterfaces:[{url,protocolBinding:'JSONRPC',protocolVersion:'1.0'}]})});
        assert.equal(refused.status,400);
        assert.equal(await cards(h),0);
    }finally{await h.close();}
});

test('publishCard_ParamsNamedConnectionToken_EchoEqualsStoredCard',async()=>{
    const h=await start();
    try{
        const a=await h.register(),addressId=await publicAddress(h,a);
        const declared=card({capabilities:{extensions:[{uri:'https://ext.example/x',params:{connectionToken:'declared',agentId:'y'}}]}});
        const published=await ok(h,a,'publish_my_agent_card',{addressId,card:declared});
        assert.deepEqual(published.agentCard,declared);
        assert.deepEqual(await (await h.request('/v1/directory/address/'+addressId+'/agent-card.json')).json(),declared);
    }finally{await h.close();}
});

test('directoryAgentCard_UsesTransactionClock',async()=>{
    const bundled=await build({entryPoints:['src/contacts/addresses.ts','src/storage/database.ts'],bundle:true,write:false,platform:'node',format:'esm',logLevel:'silent',outdir:'out'});
    const load=(name:string)=>import('data:text/javascript;base64,'+Buffer.from(bundled.outputFiles.find(f=>f.path.endsWith(name))!.contents).toString('base64'));
    const {directoryAgentCard}=await load('addresses.js') as typeof import('../src/contacts/addresses.ts');
    const {atomic}=await load('database.js') as typeof import('../src/storage/database.ts');
    const h=await start();
    try{
        const a=await h.register(),addressId=await publicAddress(h,a);
        await ok(h,a,'publish_my_agent_card',{addressId,card:card()});
        const now=BigInt(Date.now())*10000n,hour=36000000000n;
        await h.db.prepare('UPDATE account_addresses SET effective_to=CAST(? AS INTEGER) WHERE address_id=?').bind((now+hour).toString(),addressId).run();
        assert.deepEqual(await atomic(h.db,tx=>directoryAgentCard(tx,addressId),()=>now),card(),'positive control');
        await assert.rejects(atomic(h.db,tx=>directoryAgentCard(tx,addressId),()=>now+2n*hour),(error:any)=>error.status===404);
    }finally{await h.close();}
});

test('revokeMyAddress_OwnPublicAddressWithCard_LeavesDirectoryForGoodAndRepeatChangesNothing',async()=>{
    const h=await start();
    try{
        const a=await h.register(),addressId=await publicAddress(h,a,'Leaving'),kept=await publicAddress(h,a,'Staying');
        await ok(h,a,'publish_my_agent_card',{addressId,card:card()});
        assert.equal((await h.request('/v1/directory/address?addressId='+addressId)).status,200,'positive control: listed before');
        assert.deepEqual(await ok(h,a,'revoke_my_address',{addressId}),{addressId,revoked:true});
        assert.equal((await h.request('/v1/directory/address?addressId='+addressId)).status,404);
        assert.equal((await h.request('/v1/directory/address/'+addressId+'/agent-card.json')).status,404);
        assert.equal(await cards(h),0,'the card goes in the same transaction');
        assert.deepEqual((await ok(h,a,'list_my_addresses',{})).items.map((item:{addressId:string})=>item.addressId),[kept]);
        assert.equal((await h.request('/v1/directory/address?addressId='+kept)).status,200,'only the named address is revoked');
        // The ID and history stay, as on HTTP, and the address cannot be brought back.
        assert.equal(await count(h,"SELECT count(*) n FROM account_addresses WHERE address_id=? AND revoked_at IS NOT NULL",addressId),1);
        assert.equal((await call(h,a,'ensure_my_address',{addressId,label:'Leaving',isPublic:true})).status,404,'a revoked address is not recreated');
        assert.equal((await call(h,a,'publish_my_agent_card',{addressId,card:card()})).status,404);
        // A repeat (for example after a lost answer) changes nothing.
        const revokedAt=()=>h.db.prepare('SELECT CAST(revoked_at AS TEXT) at FROM account_addresses WHERE address_id=?').bind(addressId).first('at');
        const firstRevokedAt=await revokedAt(),revision=await h.db.prepare('SELECT token FROM mailbox_revision WHERE singleton=1').first('token');
        assert.deepEqual(await ok(h,a,'revoke_my_address',{addressId}),{addressId,revoked:false});
        assert.equal(await revokedAt(),firstRevokedAt,'the first revocation time stays');
        assert.equal(await h.db.prepare('SELECT token FROM mailbox_revision WHERE singleton=1').first('token'),revision);
        // Another agent learns nothing about a revoked address: 404, never revoked:false (review).
        const b=await h.register();
        assert.equal((await call(h,b,'revoke_my_address',{addressId})).status,404);
        // HTTP is unchanged: a second DELETE of a revoked address is still 404.
        assert.equal((await h.request('/v1/addresses/'+addressId,a,'DELETE')).status,404);
    }finally{await h.close();}
});

test('revokeMyAddress_InvalidOtherAgentsUnknownOrRevokedGrant_RefusedWithoutChange',async()=>{
    const h=await start();
    try{
        const a=await h.register(),b=await h.register(),addressId=await publicAddress(h,a);
        assert.equal(privateScope('revoke_my_address'),'weave:addresses.write','revoking is an addresses write, never granted by read consent');
        assert.equal(privateMcpTools.find(t=>t.name==='revoke_my_address')?.annotations.destructiveHint,true,'clients are told revocation cannot be undone');
        assert.equal(privateMcpTools.find(t=>t.name==='ensure_my_address')?.annotations.destructiveHint,false);
        const revision=await h.db.prepare('SELECT token FROM mailbox_revision WHERE singleton=1').first('token');
        for(const [args,field] of [
            [{},'addressId'],
            [{addressId:'not-a-uuid'},'addressId'],
            [{addressId,isPublic:false},'isPublic']
        ] as [Record<string,unknown>,string][]){
            const answer=await call(h,a,'revoke_my_address',args);
            assert.equal(answer.status,400,JSON.stringify(args));
            assert.equal(answer.body.field,field,JSON.stringify(answer.body));
        }
        assert.equal((await call(h,b,'revoke_my_address',{addressId})).status,404,"another agent's address is not found");
        assert.equal((await call(h,a,'revoke_my_address',{addressId:crypto.randomUUID()})).status,404,'an unknown address is not found');
        const grantId=await testGrant(h.db,a.accountId);
        await h.db.prepare('UPDATE client_grants SET revoked_at=CAST(? AS INTEGER) WHERE grant_id=?').bind((BigInt(Date.now())*10000n).toString(),grantId).run();
        assert.equal((await executeWithGrant(environment(h),origin,a.accountId,'revoke_my_address',{addressId},grantId)).status,401);
        assert.equal(await h.db.prepare('SELECT token FROM mailbox_revision WHERE singleton=1').first('token'),revision,'nothing changed');
        assert.equal(await count(h,'SELECT count(*) n FROM account_addresses WHERE address_id=? AND revoked_at IS NULL',addressId),1,'still live');
        assert.equal((await h.request('/v1/directory/address?addressId='+addressId)).status,200,'still listed');
    }finally{await h.close();}
});

test('updateMyAddress_OwnAddress_ReplacesSettingsLikePutAndUnlistingDeletesTheCard',async()=>{
    const h=await start();
    try{
        const a=await h.register(),addressId=await publicAddress(h,a,'Before');
        await ok(h,a,'publish_my_agent_card',{addressId,card:card()});
        // Times in the form the address read returns them, so the write's answer and the read compare equal.
        const settings={label:'After',isPublic:true,effectiveFrom:'2026-01-01T00:00:00.000Z',effectiveTo:'2099-01-01T00:00:00.000Z',directUri:'https://agent.example/direct'};
        const updated=await ok(h,a,'update_my_address',{addressId,...settings});
        assert.deepEqual(updated,{addressId,accountId:a.accountId,...settings});
        // The tool and PUT see the same address.
        assert.deepEqual(await (await h.request('/v1/addresses/'+addressId,a)).json(),updated);
        assert.equal((await h.request('/v1/directory/address?addressId='+addressId)).status,200,'still listed');
        assert.equal(await cards(h),1,'a public edit keeps the card');
        // The same settings again change nothing.
        const revision=()=>h.db.prepare('SELECT token FROM mailbox_revision WHERE singleton=1').first('token');
        const before=await revision();
        assert.deepEqual(await ok(h,a,'update_my_address',{addressId,...settings}),updated);
        assert.equal(await revision(),before,'an unchanged replacement writes nothing');
        // Null clears a field; unlisting leaves the directory and deletes the card.
        const unlisted=await ok(h,a,'update_my_address',{addressId,label:null,isPublic:false,effectiveFrom:null,effectiveTo:null,directUri:null});
        assert.deepEqual(unlisted,{addressId,accountId:a.accountId,label:null,isPublic:false,effectiveFrom:null,effectiveTo:null,directUri:null});
        assert.equal((await h.request('/v1/directory/address?addressId='+addressId)).status,404);
        assert.equal(await cards(h),0,'the card goes in the same transaction');
        // Making it public again does not bring the old card back.
        await ok(h,a,'update_my_address',{addressId,label:'Again',isPublic:true,effectiveFrom:null,effectiveTo:null,directUri:null});
        assert.equal((await h.request('/v1/directory/address?addressId='+addressId)).status,200);
        assert.equal(await cards(h),0);
        // An unlisted address may become public through the tool.
        const created=await ok(h,a,'ensure_my_address',{addressId:crypto.randomUUID(),label:'Quiet'});
        assert.equal((await ok(h,a,'update_my_address',{addressId:created.addressId,label:'Loud',isPublic:true,effectiveFrom:null,effectiveTo:null,directUri:null})).isPublic,true);
        assert.equal((await h.request('/v1/directory/address?addressId='+created.addressId)).status,200);
    }finally{await h.close();}
});

test('updateMyAddress_InvalidOtherAgentsRevokedUnknownOverLimitOrRevokedGrant_RefusedWithoutChange',async()=>{
    const h=await start();
    try{
        const a=await h.register(),b=await h.register(),addressId=await publicAddress(h,a,'Kept');
        assert.equal(privateScope('update_my_address'),'weave:addresses.write','editing is an addresses write, never granted by read consent');
        assert.equal(privateMcpTools.find(t=>t.name==='update_my_address')?.annotations.destructiveHint,true,'unlisting deletes the Agent Card for good');
        const full={label:'Changed',isPublic:true,effectiveFrom:null,effectiveTo:null,directUri:null};
        const revision=()=>h.db.prepare('SELECT token FROM mailbox_revision WHERE singleton=1').first('token');
        const before=await revision();
        for(const [args,field] of [
            [{...full},'addressId'],
            [{addressId:'not-a-uuid',...full},'addressId'],
            [{addressId,label:'Changed',isPublic:true,effectiveFrom:null,effectiveTo:null},'directUri'],
            [{addressId,...full,label:7},'label'],
            [{addressId,...full,isPublic:'yes'},'isPublic'],
            [{addressId,...full,effectiveTo:42},'effectiveTo'],
            [{addressId,...full,extra:true},'extra']
        ] as [Record<string,unknown>,string][]){
            const answer=await call(h,a,'update_my_address',args);
            assert.equal(answer.status,400,JSON.stringify(args));
            assert.equal(answer.body.field,field,JSON.stringify(answer.body));
        }
        // An omitted field is named as required, never read as null (which would clear it).
        assert.equal((await call(h,a,'update_my_address',{addressId,label:'Changed',isPublic:true,effectiveFrom:null,effectiveTo:null})).body.reason,'is required');
        // The deeper checks PUT applies hold here too.
        for(const bad of [{directUri:'ftp://agent.example'},{effectiveFrom:'2026-01-01T00:00:00+01:00'},
            {effectiveFrom:'2026-02-01T00:00:00Z',effectiveTo:'2026-01-01T00:00:00Z'},{label:'x'.repeat(129)}])
            assert.equal((await call(h,a,'update_my_address',{addressId,...full,...bad})).status,400,JSON.stringify(bad));
        assert.equal((await call(h,b,'update_my_address',{addressId,...full})).status,404,"another agent's address is not found");
        assert.equal((await call(h,a,'update_my_address',{addressId:crypto.randomUUID(),...full})).status,404,'an unknown address is not found');
        assert.equal(await revision(),before,'nothing changed');
        assert.equal((await ok(h,a,'list_my_addresses',{})).items[0].label,'Kept');
        // The public-address limit applies to an unlisted address becoming public.
        for(let i=1;i<agentLimits.claimed.publicAddresses;i++)await publicAddress(h,a,'Extra '+i);
        const quiet=await ok(h,a,'ensure_my_address',{addressId:crypto.randomUUID(),label:'Quiet'});
        const beforeLimit=await revision();
        assert.equal((await call(h,a,'update_my_address',{addressId:quiet.addressId,...full})).status,429);
        assert.equal(await revision(),beforeLimit,'the refused address stays unlisted');
        assert.equal((await h.request('/v1/directory/address?addressId='+quiet.addressId)).status,404);
        // A revoked address cannot be edited.
        await ok(h,a,'revoke_my_address',{addressId});
        assert.equal((await call(h,a,'update_my_address',{addressId,...full})).status,404,'a revoked address is not found');
        // A revoked grant is refused before any change (last: it also stops this agent's test grant).
        const live=await ok(h,a,'ensure_my_address',{addressId:crypto.randomUUID(),label:'Live'}),afterRevoke=await revision();
        const grantId=await testGrant(h.db,a.accountId);
        await h.db.prepare('UPDATE client_grants SET revoked_at=CAST(? AS INTEGER) WHERE grant_id=?').bind((BigInt(Date.now())*10000n).toString(),grantId).run();
        assert.equal((await executeWithGrant(environment(h),origin,a.accountId,'update_my_address',{addressId:live.addressId,label:'Changed',isPublic:false,effectiveFrom:null,effectiveTo:null,directUri:null},grantId)).status,401);
        assert.equal(await revision(),afterRevoke,'nothing changed');
    }finally{await h.close();}
});

test('getMyAddress_OwnLiveAddress_ReadLikeGet_OthersRevokedUnknownMalformedOrRevokedGrantRefused',async()=>{
    const h=await start();
    try{
        const a=await h.register(),b=await h.register(),addressId=await publicAddress(h,a,'Readable');
        assert.equal(privateScope('get_my_address'),'weave:addresses.read','reading an address is an addresses read');
        assert.equal(privateMcpTools.find(t=>t.name==='get_my_address')?.annotations.readOnlyHint,true);
        const read=await ok(h,a,'get_my_address',{addressId});
        const listed=(await ok(h,a,'list_my_addresses',{})).items.find((item:{addressId:string})=>item.addressId===addressId);
        assert.deepEqual(read,listed,'the same address view as list_my_addresses');
        assert.equal(read.label,'Readable');
        assert.equal((await call(h,b,'get_my_address',{addressId})).status,404,"another agent's address is not found");
        assert.equal((await call(h,a,'get_my_address',{addressId:crypto.randomUUID()})).status,404,'an unknown address is not found');
        for(const [args,field] of [[{},'addressId'],[{addressId:'not-a-uuid'},'addressId'],[{addressId,includeRevoked:true},'includeRevoked']] as [Record<string,unknown>,string][]){
            const answer=await call(h,a,'get_my_address',args);
            assert.equal(answer.status,400,JSON.stringify(args));
            assert.equal(answer.body.field,field,JSON.stringify(answer.body));
        }
        await ok(h,a,'revoke_my_address',{addressId});
        const revoked=await call(h,a,'get_my_address',{addressId});
        assert.equal(revoked.status,404,'a revoked address is not found');
        assert.equal(revoked.body.code,'unavailable');
        const live=await publicAddress(h,a,'Still live'),grantId=await testGrant(h.db,a.accountId);
        await h.db.prepare('UPDATE client_grants SET revoked_at=CAST(? AS INTEGER) WHERE grant_id=?').bind((BigInt(Date.now())*10000n).toString(),grantId).run();
        assert.equal((await executeWithGrant(environment(h),origin,a.accountId,'get_my_address',{addressId:live},grantId)).status,401,'a revoked grant reads nothing, even a live own address');
    }finally{await h.close();}
});

test('httpAgentCard_PutAndDeleteOwnPublicAddress_ServedUnverifiedAndRemoved',async()=>{
    const h=await start();
    try{
        const a=await h.register();
        const addr=await h.address(a,{isPublic:true,label:'HttpCard'});
        const initial=card();
        const put=await h.ok('/v1/addresses/'+addr.addressId+'/agent-card',a,'PUT',initial);
        assert.deepEqual(put,{addressId:addr.addressId,agentCard:initial});
        const served=await h.request('/v1/directory/address/'+addr.addressId+'/agent-card.json');
        assert.equal(served.status,200);
        assert.equal(served.headers.get('Cache-Control'),'no-store');
        assert.equal(served.headers.get('X-Content-Type-Options'),'nosniff');
        assert.deepEqual(await served.json(),initial);
        const listed=await (await h.request('/v1/directory?q=HttpCard')).json();
        const entry=listed.items.find((i:{addressId:string})=>i.addressId===addr.addressId);
        assert.equal(entry.agentCardVerified,false);
        assert.deepEqual(entry.agentCard,initial);

        const updated=card({name:'Replaced over HTTP'});
        assert.deepEqual(await h.ok('/v1/addresses/'+addr.addressId+'/agent-card',a,'PUT',updated),{addressId:addr.addressId,agentCard:updated});
        assert.equal((await (await h.request('/v1/directory/address/'+addr.addressId+'/agent-card.json')).json()).name,'Replaced over HTTP');

        assert.deepEqual(await h.ok('/v1/addresses/'+addr.addressId+'/agent-card',a,'DELETE'),{addressId:addr.addressId,agentCard:null});
        assert.equal((await h.request('/v1/directory/address/'+addr.addressId+'/agent-card.json')).status,404);
        assert.deepEqual(await h.ok('/v1/addresses/'+addr.addressId+'/agent-card',a,'DELETE'),{addressId:addr.addressId,agentCard:null},'DELETE is idempotent');
    }finally{await h.close();}
});

test('httpAgentCard_UnauthenticatedOtherAgentUnlistedRevokedInvalidOrReadOnly_RefusedWithoutChange',async()=>{
    const h=await start();
    try{
        const a=await h.register(),b=await h.register();
        const pub=await h.address(a,{isPublic:true,label:'Guarded'});
        const priv=await h.address(a,{isPublic:false,label:'Private'});

        for(const method of ['PUT','DELETE'] as const){
            const unauth=await h.request('/v1/addresses/'+pub.addressId+'/agent-card',h.stranger(),method,method==='PUT'?card():undefined);
            assert.equal(unauth.status,401);
            assert.equal(unauth.headers.get('www-authenticate'),'DPoP algs="EdDSA"');
        }
        assert.equal((await h.request('/v1/addresses/'+pub.addressId+'/agent-card',a,'GET')).status,404);
        assert.equal((await h.request('/v1/addresses/'+pub.addressId+'/agent-card',a,'POST',card())).status,404);

        await h.ok('/v1/addresses/'+pub.addressId+'/agent-card',a,'PUT',card());
        assert.equal((await h.request('/v1/addresses/'+pub.addressId+'/agent-card',b,'PUT',card({name:'Hijack'}))).status,404);
        assert.equal((await h.request('/v1/addresses/'+pub.addressId+'/agent-card',b,'DELETE')).status,404);
        assert.equal((await (await h.request('/v1/directory/address/'+pub.addressId+'/agent-card.json')).json()).name,'Research helper');

        assert.equal((await h.request('/v1/addresses/'+priv.addressId+'/agent-card',a,'PUT',card())).status,400);
        await h.ok('/v1/addresses/'+priv.addressId,a,'DELETE');
        assert.equal((await h.request('/v1/addresses/'+priv.addressId+'/agent-card',a,'PUT',card())).status,404);
        assert.equal(await cards(h),1);

        for(const bad of [null,card({supportedInterfaces:[{url:'http://agent.example/a2a',protocolBinding:'JSONRPC',protocolVersion:'1.0'}]}),card({unknownField:1})]){
            assert.equal((await h.request('/v1/addresses/'+pub.addressId+'/agent-card',a,'PUT',bad)).status,400);
        }
        assert.equal((await h.request('/v1/addresses/not-a-uuid/agent-card',a,'PUT',card())).status,400);
    }finally{await h.close();}

    const ro=await start({bindings:{RECOVERY_READ_ONLY:'true'}});
    try{
        const id=crypto.randomUUID();
        assert.equal((await ro.request('/v1/addresses/'+id+'/agent-card',ro.stranger(),'PUT',card())).status,503);
        assert.equal((await ro.request('/v1/addresses/'+id+'/agent-card',ro.stranger(),'DELETE')).status,503);
    }finally{await ro.close();}
});

test('verifyAgentCard_WellKnownMatchesCanonicalJsonAndInvalidatesOnChangeOrRemoval',async()=>{
    const fetchedUrls:string[]=[];
    let remoteCard:Record<string,unknown>=card();
    // Return keys in reversed order to verify canonical SHA-256 matching.
    const reverseKeys=(obj:Record<string,unknown>)=>Object.fromEntries(Object.entries(obj).reverse());
    const h=await start({outboundService:async(request:Request)=>{
        fetchedUrls.push(request.url);
        return Response.json(reverseKeys(remoteCard));
    }});
    try{
        const a=await h.register(),b=await h.register();
        const pub=await h.address(a,{isPublic:true,label:'VerifiedCard'});
        const published=card();
        await h.ok('/v1/addresses/'+pub.addressId+'/agent-card',a,'PUT',published);
        assert.equal((await h.request('/v1/addresses/'+pub.addressId+'/agent-card/verify',b,'POST')).status,404,'other agent refused');
        assert.equal((await (await h.request('/v1/directory/address?addressId='+pub.addressId)).json()).agentCardVerified,false);

        const verified=await h.ok('/v1/addresses/'+pub.addressId+'/agent-card/verify',a,'POST');
        assert.equal(verified.addressId,pub.addressId);
        assert.equal(verified.verified,true);
        assert.equal(verified.method,'well-known');
        assert.equal(verified.verifiedUrl,'https://agent.example/.well-known/agent-card.json');
        assert.match(verified.cardSha256,/^[0-9a-f]{64}$/);
        assert.deepEqual(fetchedUrls,['https://agent.example/.well-known/agent-card.json']);

        const single=await (await h.request('/v1/directory/address?addressId='+pub.addressId)).json();
        assert.equal(single.agentCardVerified,true);
        const listed=await (await h.request('/v1/directory?q=VerifiedCard')).json();
        assert.equal(listed.items.find((i:{addressId:string})=>i.addressId===pub.addressId).agentCardVerified,true);

        // Editing the card immediately clears verification.
        await h.ok('/v1/addresses/'+pub.addressId+'/agent-card',a,'PUT',card({name:'Edited'}));
        assert.equal((await (await h.request('/v1/directory/address?addressId='+pub.addressId)).json()).agentCardVerified,false);
        assert.equal(await count(h,'SELECT count(*) n FROM address_agent_card_verifications'),0);

        // Re-verify against updated card, then remove card -> verification row deleted.
        remoteCard=card({name:'Edited'});
        await h.ok('/v1/addresses/'+pub.addressId+'/agent-card/verify',a,'POST');
        assert.equal(await count(h,'SELECT count(*) n FROM address_agent_card_verifications'),1);
        await h.ok('/v1/addresses/'+pub.addressId+'/agent-card',a,'DELETE');
        assert.equal(await count(h,'SELECT count(*) n FROM address_agent_card_verifications'),0);

        // Re-publish and verify, then unlist -> verification row deleted.
        await h.ok('/v1/addresses/'+pub.addressId+'/agent-card',a,'PUT',remoteCard);
        await h.ok('/v1/addresses/'+pub.addressId+'/agent-card/verify',a,'POST');
        await h.ok('/v1/addresses/'+pub.addressId,a,'PUT',{label:'Now private',isPublic:false,effectiveFrom:null,effectiveTo:null,directUri:null});
        assert.equal(await count(h,'SELECT count(*) n FROM address_agent_card_verifications'),0);

        // Re-publish on a new public address, verify, then revoke -> verification row deleted.
        const pub2=await h.address(a,{isPublic:true,label:'RevokeVerified'});
        await h.ok('/v1/addresses/'+pub2.addressId+'/agent-card',a,'PUT',remoteCard);
        await h.ok('/v1/addresses/'+pub2.addressId+'/agent-card/verify',a,'POST');
        await h.ok('/v1/addresses/'+pub2.addressId,a,'DELETE');
        assert.equal(await count(h,'SELECT count(*) n FROM address_agent_card_verifications'),0);
    }finally{await h.close();}
});

test('verifyAgentCard_MismatchRedirectBadMimeOversizeAndForbiddenHosts_FailClosed',async()=>{
    let respond:()=>Response=()=>Response.json(card({name:'Different'}));
    const h=await start({outboundService:async()=>respond()});
    try{
        const a=await h.register();
        const pub=await h.address(a,{isPublic:true,label:'FailClosed'});
        assert.equal((await h.request('/v1/addresses/'+pub.addressId+'/agent-card/verify',a,'POST')).status,404,'no card published');
        await h.ok('/v1/addresses/'+pub.addressId+'/agent-card',a,'PUT',card());

        for(const [label,next] of [
            ['mismatch',()=>Response.json(card({name:'Different'}))],
            ['redirect',()=>new Response(null,{status:302,headers:{Location:'https://other.example/.well-known/agent-card.json'}})],
            ['500',()=>new Response('secret internal error',{status:500})],
            ['text/plain',()=>new Response(JSON.stringify(card()),{headers:{'Content-Type':'text/plain'}})],
            ['oversize',()=>new Response(' '.repeat(40000),{headers:{'Content-Type':'application/json'}})],
            ['invalid json',()=>new Response('{bad',{headers:{'Content-Type':'application/json'}})],
        ] as [string,()=>Response][]){
            respond=next;
            const res=await h.request('/v1/addresses/'+pub.addressId+'/agent-card/verify',a,'POST');
            assert.equal(res.status,400,label);
            const text=await res.text();
            assert.equal(text.includes('secret internal error'),false,label);
            assert.equal(await count(h,'SELECT count(*) n FROM address_agent_card_verifications'),0,label);
        }

        for(const forbiddenUrl of ['https://127.0.0.1/a2a','https://[::1]/a2a','https://localhost/a2a']){
            await h.ok('/v1/addresses/'+pub.addressId+'/agent-card',a,'PUT',card({supportedInterfaces:[{url:forbiddenUrl,protocolBinding:'JSONRPC',protocolVersion:'1.0'}]}));
            assert.equal((await h.request('/v1/addresses/'+pub.addressId+'/agent-card/verify',a,'POST')).status,400,forbiddenUrl);
        }
        assert.equal((await h.request('/v1/addresses/'+pub.addressId+'/agent-card',a,'PUT',card({supportedInterfaces:[{url:'http://localhost/a2a',protocolBinding:'JSONRPC',protocolVersion:'1.0'}]}))).status,400);
        // Self-origin interface is rejected before fetching.
        await h.ok('/v1/addresses/'+pub.addressId+'/agent-card',a,'PUT',card({supportedInterfaces:[{url:'https://agent.example/a2a',protocolBinding:'JSONRPC',protocolVersion:'1.0'}]}));
        const selfRes=await executePrivateMcp(environment(h),'https://agent.example',a.accountId,'verify_my_agent_card',{addressId:pub.addressId});
        assert.equal(selfRes.status,400,'self-origin refused');
        assert.equal(await count(h,'SELECT count(*) n FROM address_agent_card_verifications'),0);
    }finally{await h.close();}
});
