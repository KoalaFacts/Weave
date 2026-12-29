import assert from 'node:assert/strict';
import { test } from 'node:test';
import { remoteMcp } from '../src/mcp/remote-mcp.ts';
const origin = 'https://demo.example';
const headers = {'content-type':'application/json',accept:'application/json, text/event-stream'};
const rpc = (method:string, params?:unknown) => ({jsonrpc:'2.0',id:1,method,...(params===undefined?{}:{params})});
function request(value:unknown, extra:Record<string,string>={}) {
    return new Request(origin+'/mcp',{method:'POST',headers:{...headers,...extra},body:JSON.stringify(value)});
}
const unused = async (_url:URL):Promise<Response> => { throw Error('unexpected directory read'); };
async function call(method:string,params?:unknown,read=unused) {
    const response=await remoteMcp(request(rpc(method,params)),read);
    assert.equal(response.status,200);return response.json();
}

test('remote client initializes without credentials or session state',async()=>{
    const response=await remoteMcp(request(rpc('initialize',{protocolVersion:'2025-11-25',capabilities:{},clientInfo:{name:'fixture',version:'1'}})),unused);
    assert.equal(response.status,200);
    const body=await response.json();
    assert.equal(body.result.protocolVersion,'2025-11-25');
    assert.deepEqual(body.result.capabilities,{tools:{listChanged:false}});
    assert.equal(response.headers.get('mcp-session-id'),null);
    assert.equal(response.headers.get('cache-control'),'no-store');
    assert.equal(response.headers.get('x-content-type-options'),'nosniff');
});
test('negotiates a supported version for an unknown initialization version',async()=>{
    const body=await call('initialize',{protocolVersion:'2099-01-01',capabilities:{},clientInfo:{name:'fixture',version:'1'}});
    assert.equal(body.result.protocolVersion,'2025-11-25');
});
test('does not negotiate March 2025 batching protocol without batch support',async()=>{
    // MCP 2025-03-26 requires batch reception; this single-message endpoint supports only the two newer revisions.
    const init=await call('initialize',{protocolVersion:'2025-03-26',capabilities:{},clientInfo:{name:'legacy-client',version:'1'}});
    assert.equal(init.result.protocolVersion,'2025-11-25','must not claim March batch compatibility');
    const unsupported=await remoteMcp(request(rpc('tools/list'),{'mcp-protocol-version':'2025-03-26'}),unused);
    assert.equal(unsupported.status,400,'legacy revision must not be accepted in the request header');
    assert.equal((await unsupported.json()).error.code,-32600);
    const batch=await remoteMcp(request([rpc('tools/list')],{'mcp-protocol-version':'2025-06-18'}),unused);
    assert.equal(batch.status,400,'newer MCP revisions forbid batching');
});
test('advertises only three unauthenticated read-only tools',async()=>{
    const body=await call('tools/list');
    assert.deepEqual(body.result.tools.map((x:any)=>x.name),['demo_guide','search_registry','lookup_address']);
    for(const tool of body.result.tools){
        assert.equal(tool.annotations.readOnlyHint,true);
        assert.equal(tool.annotations.destructiveHint,false);
        assert.deepEqual(tool.securitySchemes,[{type:'noauth'}]);
    }
});
test('guide states that private account access and messaging are unavailable',async()=>{
    const body=await call('tools/call',{name:'demo_guide',arguments:{}});
    const guide=JSON.parse(body.result.content[0].text);
    assert.equal(guide.mode,'public-read-only');
    assert.equal(guide.authenticated,false);
    assert.equal(guide.privateMessaging,false);
    assert.equal(guide.agentGuide,origin+'/agent-start.md');
});
test('search maps to the canonical directory with encoded pagination parameters',async()=>{
    let seen:URL|undefined;
    const raw='{"items":[],"nextCursor":"opaque","exact":9223372036854775807}';
    const body=await call('tools/call',{name:'search_registry',arguments:{q:'a&b',afterCursor:'x+/=',limit:10}},async url=>{seen=url;return new Response(raw);});
    assert.equal(seen?.origin,origin);assert.equal(seen?.pathname,'/v1/directory');
    assert.equal(seen?.searchParams.get('q'),'a&b');assert.equal(seen?.searchParams.get('afterCursor'),'x+/=');
    assert.equal(body.result.content[0].text,raw,'do not round exact numbers through JSON.parse/stringify');
});
test('lookup uses the public address lookup, never the private account endpoint',async()=>{
    const id='01234567-89ab-cdef-0123-456789abcdef';let seen:URL|undefined;
    await call('tools/call',{name:'lookup_address',arguments:{addressId:id}},async url=>{seen=url;return new Response('{}');});
    assert.equal(seen?.pathname,'/v1/directory/address');assert.equal(seen?.searchParams.get('addressId'),id);
});
for(const args of [{limit:11},{limit:0},{limit:1.5},{q:'x'.repeat(129)},{afterCursor:'x'.repeat(2049)},{url:'https://evil.invalid'},{control:'secret'}]){
    test('rejects invalid public arguments '+JSON.stringify(args).slice(0,60),async()=>{
        const body=await call('tools/call',{name:'search_registry',arguments:args});assert.equal(body.error.code,-32602);
    });
}
test('rejects private tools and malformed lookup without touching the database',async()=>{
    for(const name of ['register_account','send_message','read_inbox']){
        assert.equal((await call('tools/call',{name,arguments:{}})).error.code,-32602);
    }
    assert.equal((await call('tools/call',{name:'lookup_address',arguments:{addressId:'../accounts'}})).error.code,-32602);
    assert.equal((await call('tools/call',{name:'demo_guide',arguments:null})).error.code,-32602);
});
test('notifications return 202 without invoking tools',async()=>{
    for(const value of [{jsonrpc:'2.0',method:'notifications/initialized'},{jsonrpc:'2.0',method:'tools/call',params:{name:'search_registry'}}]){
        const response=await remoteMcp(request(value),unused);assert.equal(response.status,202);assert.equal(await response.text(),'');
    }
});
test('ping and unsupported methods have JSON-RPC responses',async()=>{
    assert.deepEqual((await call('ping')).result,{});
    assert.equal((await call('resources/list')).error.code,-32601);
});
test('rejects foreign and null origins before reading the directory',async()=>{
    for(const origin of ['https://evil.invalid','null'])assert.equal((await remoteMcp(request(rpc('tools/list'),{origin}),unused)).status,403);
    assert.equal((await remoteMcp(request(rpc('tools/list'),{origin}),unused)).status,200);
});
test('requires JSON content and both Streamable HTTP Accept types',async()=>{
    assert.equal((await remoteMcp(request(rpc('ping'),{'content-type':'text/plain'}),unused)).status,415);
    for(const accept of ['application/json','text/event-stream','*/*','application/json, text/event-stream;q=0']){
        assert.equal((await remoteMcp(request(rpc('ping'),{accept}),unused)).status,406);
    }
});
test('rejects unsupported protocol headers',async()=>{
    assert.equal((await remoteMcp(request(rpc('ping'),{'mcp-protocol-version':'2099-01-01'}),unused)).status,400);
    for(const version of ['2025-11-25','2025-06-18'])assert.equal((await remoteMcp(request(rpc('ping'),{'mcp-protocol-version':version}),unused)).status,200);
});
test('GET and DELETE are explicitly unsupported, not an auth fallback',async()=>{
    for(const method of ['GET','DELETE']){
        const response=await remoteMcp(new Request(origin+'/mcp',{method}),unused);
        assert.equal(response.status,405);assert.equal(response.headers.get('allow'),'POST');
    }
});
test('rejects batches, null ids, malformed envelopes and parameters',async()=>{
    for(const value of [[rpc('ping')],null,{method:'ping',id:1},{jsonrpc:'2.0',id:null,method:'ping'},rpc('ping',[])]){
        const response=await remoteMcp(request(value),unused);assert.equal(response.status,400);assert.equal((await response.json()).error.code,-32600);
    }
});
test('bounds request bytes including chunked bodies and rejects invalid JSON/UTF-8',async()=>{
    assert.equal((await remoteMcp(request(rpc('ping',{padding:'x'.repeat(16384)})),unused)).status,413);
    for(const body of ['{',new Uint8Array([0xff])]){
        const response=await remoteMcp(new Request(origin+'/mcp',{method:'POST',headers,body}),unused);
        assert.equal(response.status,400);assert.equal((await response.json()).error.code,-32700);
    }
    const stream=new ReadableStream({start(controller){controller.enqueue(new Uint8Array(10000));controller.enqueue(new Uint8Array(10000));controller.close();}});
    const response=await remoteMcp(new Request(origin+'/mcp',{method:'POST',headers,body:stream,duplex:'half'} as any),unused);
    assert.equal(response.status,413);
});
test('directory errors are tool errors and never disclose backend exception text',async()=>{
    for(const read of [async()=>new Response('private secret',{status:429}),async()=>{throw Error('private secret');}]){
        const body=await call('tools/call',{name:'search_registry',arguments:{}},read);
        assert.equal(body.result.isError,true);assert.doesNotMatch(JSON.stringify(body),/private secret/);
    }
});
test('bounds directory response bytes',async()=>{
    const body=await call('tools/call',{name:'search_registry'},async()=>new Response('x'.repeat(1024*1024+1)));
    assert.equal(body.result.isError,true);
});


test('private MCP accepts a bounded full-size message only after trusted write-scope authorization',async()=>{
    // A full 64 KiB A2A Message fits the authorized send_message frame.
    const huge='A'.repeat(65_400);
    const args={recipientAccountId:'11111111-2222-4333-8444-555555555555',message:{parts:[{text:huge}]},idempotencyKey:'large-1'};
    const owner='11111111-2222-3333-4444-555555555555';
    const frame=rpc('tools/call',{name:'send_message',arguments:args});
    const largeRequest=()=>request(frame,{authorization:'Bearer synthetic-unlogged-token'});
    let validations=0,invocations=0;
    const privateAccess={
        tools:[],
        scope:(name:string)=>name==='send_message'?'weave:messages.send':null,
        authorize:async(scope:string)=>{assert.equal(scope,'weave:messages.send');validations++;return owner;},
        invoke:async(account:string,name:string,received:Record<string,unknown>)=>{
            invocations++;assert.equal(account,owner);assert.equal(name,'send_message');
            assert.deepEqual(received,args);
            return Response.json({accepted:true});
        }
    };
    const accepted=await remoteMcp(largeRequest(),unused,privateAccess);
    assert.equal(accepted.status,200,'a full 64 KiB message must reach its authorized handler');
    assert.deepEqual(JSON.parse((await accepted.json()).result.content[0].text),{accepted:true});
    assert.equal(validations,2,'large-body admission and actual tool dispatch are independently checked');
    assert.equal(invocations,1);
    const readOnly={...privateAccess,authorize:async()=>new Response(null,{status:403})};
    const denied=await remoteMcp(largeRequest(),unused,readOnly);
    assert.equal(denied.status,413,'a bearer without a verified write grant retains the 16 KiB public limit');
    assert.equal(invocations,1,'denied input must not invoke a private operation');
    assert.equal((await remoteMcp(largeRequest(),unused)).status,413,'anonymous requests retain the 16 KiB limit');
    const oversized=await remoteMcp(request(rpc('tools/call',{name:'send_message',
        arguments:{message:{parts:[{text:'A'.repeat(140_000)}]}}}),{authorization:'Bearer synthetic-unlogged-token'}),
        unused,privateAccess);
    assert.equal(oversized.status,413,'even authorized requests remain capped at 128 KiB');
    assert.equal(invocations,1);
});

for(const name of ['request_contact','decide_contact']){
    test(`private MCP accepts a ~60 KiB ${name} frame only after contacts write authorization`,async()=>{
        const owner='11111111-2222-3333-4444-555555555555';
        const args=name==='request_contact'
            ?{requesterAddressId:owner,recipientAccountId:owner,recipientAddressId:owner,message:{parts:[{text:'A'.repeat(60_000)}]},idempotencyKey:'k'}
            :{requestId:owner,requesterAccountId:owner,expectedGeneration:'1',status:'accepted',reply:{parts:[{text:'A'.repeat(60_000)}]}};
        const frame=()=>request(rpc('tools/call',{name,arguments:args}),{authorization:'Bearer synthetic-unlogged-token'});
        const scopes:string[]=[];let invocations=0;
        const privateAccess={tools:[],
            scope:(tool:string)=>tool==='send_message'?'weave:messages.send':['request_contact','decide_contact'].includes(tool)?'weave:contacts.write':null,
            // A contacts-only token: it lacks weave:messages.send.
            authorize:async(scope:string)=>{scopes.push(scope);return scope==='weave:contacts.write'?owner:new Response(null,{status:403});},
            invoke:async(account:string,tool:string,received:Record<string,unknown>)=>{
                invocations++;assert.equal(account,owner);assert.equal(tool,name);assert.deepEqual(received,args);return Response.json({accepted:true});
            }};
        const accepted=await remoteMcp(frame(),unused,privateAccess);
        assert.equal(accepted.status,200);
        assert.deepEqual(JSON.parse((await accepted.json()).result.content[0].text),{accepted:true});
        assert.equal(invocations,1);
        assert.equal(scopes.at(-1),'weave:contacts.write','dispatch rechecks the exact tool scope');
        const other=await remoteMcp(request(rpc('tools/call',{name:'list_my_inbox',arguments:{padding:'A'.repeat(60_000)}}),
            {authorization:'Bearer synthetic-unlogged-token'}),unused,{...privateAccess,scope:(tool:string)=>tool==='list_my_inbox'?'weave:messages.read':privateAccess.scope(tool)});
        assert.equal(other.status,413,'the larger frame is fenced to the three message-carrying writes');
        let changed=0;
        const switched=await remoteMcp(frame(),unused,{...privateAccess,authorize:async(scope:string)=>scope==='weave:contacts.write'?(changed++===0?owner:'99999999-2222-3333-4444-555555555555'):new Response(null,{status:403})});
        assert.equal((await switched.json()).error.code,-32603,'the owner must not change between admission and dispatch');
        assert.equal(invocations,1);
    });
}

test('private write failure text advises repeating with the same idempotencyKey only when one was given',async()=>{
    const owner='11111111-2222-3333-4444-555555555555';
    const access=(status:number)=>({tools:[],scope:()=>'weave:messages.send',authorize:async()=>owner,invoke:async()=>new Response(null,{status})});
    const text=async(args:Record<string,unknown>,status=500)=>(await (await remoteMcp(request(rpc('tools/call',{name:'send_message',arguments:args}),
        {authorization:'Bearer t'}),unused,access(status))).json()).result.content[0].text as string;
    assert.match(await text({idempotencyKey:'k'}),/repeat the same call with the same idempotencyKey/);
    assert.doesNotMatch(await text({idempotencyKey:'k'}),/original ID/);
    assert.doesNotMatch(await text({}),/same idempotencyKey/);
    const thrown=await (await remoteMcp(request(rpc('tools/call',{name:'send_message',arguments:{idempotencyKey:'k'}}),{authorization:'Bearer t'}),unused,
        {...access(200),invoke:async()=>{throw Error('lost');}})).json();
    assert.match(thrown.result.content[0].text,/same idempotencyKey/);
});
