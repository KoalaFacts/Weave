import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { fillAccounts } from './registration-limits.ts';
import { start, payload} from './harness.ts';
import { agentKey, dpopProof, keyEndorsement, keyProof } from './agent-key.ts';

const source = await readFile('src/openapi.json','utf8');
const spec = JSON.parse(source);
const resolve = value => value.$ref ? value.$ref.slice(2).split('/').reduce((v,key) => v[key],spec) : value;

function responseShape(operation, value) {
    const schema = resolve(operation.responses['200'].content['application/json'].schema);
    assert.equal(schema.additionalProperties,false);
    assert.deepEqual(Object.keys(value).sort(),schema.required?.toSorted() ?? []);
}

test('OpenAPI is an anonymous no-store JSON asset independent of account storage', async () => {
    const h = await start({migrate:false,bindings:{}});
    try {
        const response = await h.request('/openapi.json');
        assert.equal(response.status,200);
        assert.equal(response.headers.get('content-type'),'application/json');
        assert.equal(response.headers.get('cache-control'),'no-store');
        assert.equal(response.headers.get('x-content-type-options'),'nosniff');
        assert.equal(await response.text(),source);
        assert.equal((await h.mf.dispatchFetch('http://example.test/openapi.json')).status,400);
        assert.equal((await h.request('/openapi.json',null,'POST',{})).status,401);
    } finally { await h.close(); }
});

test('OpenAPI describes the current HTTP method/path set with resolved local references and security', () => {
    const routes = {
        '/v1/accounts':['post'], '/v1/token':['post'], '/v1/keys':['get','post'], '/v1/keys/{kid}':['delete'], '/v1/binding-requests':['post'], '/v1/binding-requests/{requestId}':['get','delete'], '/v1/key-requests':['post'], '/v1/contacts':['get'], '/v1/contacts/accounts/{accountId}':['get','delete'], '/v1/addresses':['get','post'], '/v1/addresses/{addressId}':['get','put','delete'], '/v1/addresses/{addressId}/agent-card':['put','delete'], '/v1/addresses/{addressId}/agent-card/verify':['post'], '/v1/addresses/{addressId}/push-secret':['get','put','delete'],
        '/v1/directory':['get'], '/v1/directory/address':['get'], '/v1/directory/address/{addressId}/agent-card.json':['get'],
        '/v1/contacts/requests':['get','post'],
        '/v1/contacts/requests/{requestId}':['get'], '/v1/contacts/requests/{requestId}/decision':['post'],
        '/v1/contacts/channel':['get'], '/v1/contacts/blocks':['put','delete'], '/v1/messages':['post'],
        '/v1/inbox':['get'], '/v1/outbox':['get'], '/v1/outbox/{messageId}':['get'], '/v1/inbox/{messageId}/ack':['post'],
        '/v1/inbox/events':['get'], '/a2a/{addressId}':['post'],
        '/v1/federation/messages':['post'], '/v1/federation/send':['post']
    };
    assert.equal(spec.openapi,'3.1.1');
    assert.deepEqual(spec.servers.map(x => x.url),['/']);
    assert.deepEqual(Object.keys(spec.paths).sort(),Object.keys(routes).sort());
    assert.doesNotMatch(source,/MailboxId|isBlockedByMailbox|"mailboxId"/);
    const ids = new Set();
    for (const [path,methods] of Object.entries(routes)) {
        assert.deepEqual(Object.keys(spec.paths[path]).sort(),methods.toSorted(),path);
        for (const method of methods) {
            const operation = spec.paths[path][method];
            assert.equal(ids.has(operation.operationId),false);
            ids.add(operation.operationId);
            const anonymous = method === 'get' && ['/v1/directory','/v1/directory/address'].includes(path);
            const token = {AgentToken:[],DPoPProof:[]};
            const proofOnly = path === '/v1/accounts' || path === '/v1/token' || path === '/v1/key-requests';
            const expectedSecurity = path === '/v1/federation/messages' ? [{FederationSignature:[]}] : proofOnly ? [{DPoPProof:[]}] : anonymous ? [{},token] : path.endsWith('/agent-card.json') ? [{}] : [token];
            assert.deepEqual(operation.security ?? spec.security,expectedSecurity,path);
            const expectedPath = [...path.matchAll(/\{([^}]+)\}/g)].map(x => x[1]).sort();
            const actualPath = (operation.parameters ?? []).map(resolve).filter(x => x.in === 'path');
            assert.deepEqual(actualPath.map(x => x.name).sort(),expectedPath);
            assert.ok(actualPath.every(x => x.required));
        }
    }
    function refs(value) {
        if (!value || typeof value !== 'object') return;
        if (value.$ref) { assert.ok(value.$ref.startsWith('#/')); assert.ok(resolve(value),value.$ref); }
        for (const child of Object.values(value)) refs(child);
    }
    refs(spec);
    assert.deepEqual(Object.keys(spec.components.securitySchemes).sort(),['AgentToken','DPoPProof','FederationSignature']);
    assert.equal(spec.components.securitySchemes.AgentToken.type,'http');
    assert.equal(spec.components.securitySchemes.AgentToken.scheme,'DPoP');
    assert.equal(spec.components.securitySchemes.DPoPProof.type,'apiKey');
    assert.equal(spec.components.securitySchemes.DPoPProof.name,'DPoP');
    assert.equal(spec.components.securitySchemes.DPoPProof.in,'header');
    assert.doesNotMatch(source,/X-Weave-(?:Account|Mailbox)-Control|AccountControl|MailboxControl/);
    assert.deepEqual(spec.components.responses['401'].headers['WWW-Authenticate'].schema,{type:'string',const:'DPoP algs="EdDSA"'});
    assert.equal(spec.components.responses['401'].headers['WWW-Authenticate'].required,true);
    const registration401 = resolve(spec.paths['/v1/accounts'].post.responses['401']);
    assert.notEqual(registration401,spec.components.responses['401']);
    assert.match(registration401.description,/revoked.*Stop/s);
    assert.doesNotMatch(registration401.description,/POST \/v1\/token|retry/i);
    assert.deepEqual(registration401.headers,spec.components.responses['401'].headers);
    assert.deepEqual(registration401.content,spec.components.responses['401'].content);
    const labelPattern = spec.components.schemas.accountSubmission.properties.label.anyOf[0].pattern;
    assert.equal(labelPattern,spec.components.schemas.accountSubmission.properties.displayName.anyOf[0].pattern);
    const tokenForm = spec.paths['/v1/token'].post.requestBody.content['application/x-www-form-urlencoded'].schema;
    assert.deepEqual(tokenForm.required.toSorted(),['client_assertion','client_assertion_type','grant_type']);
    assert.deepEqual(Object.keys(tokenForm.properties).sort(),['client_assertion','client_assertion_type','client_id','grant_type']);
    assert.deepEqual(resolve(spec.paths['/v1/token'].post.responses['400'].content['application/json'].schema).properties.error.enum.toSorted(),
        ['invalid_dpop_proof','invalid_request','unsupported_grant_type']);
    assert.deepEqual(spec.components.schemas.keyConflict.properties.reason.enum.toSorted(),['cooling','key-in-use','last-live-key']);
    assert.deepEqual(spec.components.schemas.bindingConflict.properties.reason.enum.toSorted(),['binding-pending','cooling','owned-agent']);
    assert.ok(spec.paths['/v1/keys'].post.responses['202'],'owned-agent key additions answer 202');
    assert.equal(resolve(spec.paths['/v1/keys'].post.responses['202'].content['application/json'].schema),spec.components.schemas.KeyRequestView);
    assert.doesNotMatch(spec.paths['/v1/keys'].post.description,/cannot add keys in this release/);
    assert.equal(spec.components.responses['429'].headers['Retry-After'].schema.type,'integer');
    for (const name of ['BindingRequestView','KeyRequestView','Notice']) assert.ok(spec.components.schemas[name],name);
    assert.ok(spec.components.schemas.inboxPage.required.includes('notices'));
    assert.equal(resolve(spec.components.schemas.inboxPage.properties.notices.items),spec.components.schemas.Notice);
    assert.match(source,/"maximum": 9223372036854775807\b/);
    assert.doesNotMatch(source,/9223372036854776000/);
    assert.equal(spec.paths['/v1/inbox/events'].get.responses['200'].content['text/event-stream'].schema.type,'string');
});

test('shared v1 field, required, enum and reference contracts stay aligned with the original schema', async () => {
    const original = JSON.parse((await readFile('../../protocol/weave-mailbox/v1/mailbox.schema.json','utf8')).replaceAll('#/$defs/','#/components/schemas/'));
    const shapeKeys = ['type','properties','additionalProperties','required','enum','const','$ref','items','anyOf'];
    function shape(value, properties = false) {
        if (Array.isArray(value)) return value.map(x => shape(x));
        if (!value || typeof value !== 'object') return value;
        return Object.fromEntries(Object.entries(value).filter(([key]) => properties || shapeKeys.includes(key))
            .map(([key,v]) => [key,shape(v,key === 'properties')]));
    }
    for(const [name,schema] of Object.entries(original.$defs)){
        if(['card','cardPage','cardSubmission','contactMethod'].includes(name))continue;
        const actual=spec.components.schemas[name];
        if(!actual)continue;
        assert.equal(actual.type,schema.type,name);
        assert.equal(actual.additionalProperties,schema.additionalProperties,name);
        for(const [field,value] of Object.entries(schema.properties??{})){
            if(['mailboxId','ownerMailboxId','senderMailboxId','recipientMailboxId','requesterMailboxId','peerMailboxId','isBlockedByMailbox','cardId','methodId','version','contactGeneration'].includes(field))continue;
            if(name==='receivedMessage'&&field==='envelope')continue;
            assert.deepEqual(shape(actual.properties[field]),shape(value),name+'.'+field);
        }
    }
    assert.deepEqual(spec.components.schemas.receivedMessage.properties.envelope,{$ref:'#/components/schemas/receivedEnvelope'});
    assert.equal(spec.components.schemas.messageSubmission.properties.version.const,2);
    assert.ok(spec.components.schemas.messageSubmission.required.includes('connectionToken'));
    assert.ok(spec.components.schemas.messageSubmission.required.includes('recipientAccountId'));
    assert.ok(spec.components.schemas.contactSubmission.required.includes('requesterAddressId'));
    assert.ok(spec.components.schemas.contactSubmission.required.includes('recipientAccountId'));
    assert.equal(spec.components.schemas.account.required.includes('agentId'),false);
    for (const name of ['accountSubmission','addressSubmission']) {
        assert.equal(spec.components.schemas[name].additionalProperties,false);
        assert.deepEqual(spec.components.schemas[name].required ?? [],[]);
    }
    assert.deepEqual(spec.components.schemas.contactDecision.required.toSorted(),['expectedGeneration','reply','requesterAccountId','status']);
    assert.deepEqual(spec.components.schemas.contactSummary.properties.status.enum,['pending','needsAction','accepted','rejected','expired']);
    assert.equal(spec.components.schemas.contactDecision.properties.status.enum.includes('expired'),false);
    assert.match(spec.components.schemas.payload.properties.messageId.pattern,/7\[/);
});

test('documented account/address/contact/message/ACK responses match real Worker projections', async () => {
    const h = await start();
    try {
        const a = await h.participant(), b = await h.participant();
        const registered = await h.ok('/v1/accounts',h.stranger(),'POST',{label:'documented'});
        responseShape(spec.paths['/v1/accounts'].post,registered);
        assert.equal(typeof registered.kid,'string');
        assert.equal(Object.hasOwn(registered,'agentId'),false);
        const tokenUrl = 'http://localhost/v1/token';
        const tokenResponse = await h.mf.dispatchFetch(tokenUrl,{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded',DPoP:dpopProof(b.key,{method:'POST',url:tokenUrl})},
            body:'grant_type=client_credentials&client_assertion_type=urn%3Aietf%3Aparams%3Aoauth%3Aclient-assertion-type%3Ajwt-bearer&client_assertion=invalid'});
        assert.equal(tokenResponse.status,401);
        assert.deepEqual(await tokenResponse.json(),{error:'invalid_client'});
        responseShape(spec.paths['/v1/keys'].get,await h.ok('/v1/keys',b));
        const audience = 'http://localhost/v1/keys', added = agentKey();
        const summary = await h.ok('/v1/keys',b,'POST',{label:'backup',proof:keyProof(added,{accountId:b.accountId,audience}),
            endorsement:keyEndorsement(b.key,{accountId:b.accountId,audience,newKid:added.kid})});
        const keySchema = resolve(spec.paths['/v1/keys'].post.responses['200'].content['application/json'].schema);
        assert.equal(keySchema.additionalProperties,false);
        assert.deepEqual(Object.keys(summary).sort(),keySchema.required.toSorted());
        const refused = await h.request('/v1/keys/'+b.key.kid,b,'DELETE');
        assert.equal(refused.status,409);
        const conflict = await refused.json();
        assert.deepEqual(Object.keys(conflict).sort(),resolve(resolve(spec.paths['/v1/keys/{kid}'].delete.responses['409']).content['application/problem+json'].schema).required.toSorted());
        responseShape(spec.paths['/v1/keys/{kid}'].delete,await h.ok('/v1/keys/'+added.kid,b,'DELETE'));
        const unauthenticated = await h.request('/v1/addresses',h.stranger());
        assert.equal(unauthenticated.status,401);
        assert.equal(unauthenticated.headers.get('www-authenticate'),spec.components.responses['401'].headers['WWW-Authenticate'].schema.const);
        const address = await h.address(b);
        responseShape(spec.paths['/v1/addresses'].post,address);
        responseShape(spec.paths['/v1/addresses'].get,await h.ok('/v1/addresses',b));
        assert.deepEqual(await h.ok('/v1/directory'),{items:[],nextCursor:null});
        const publicAddr = await h.address(b,{isPublic:true,label:'Carded'});
        const cardBody = {name:'Card agent',description:'Publishes over HTTP.',version:'1.0.0',
            supportedInterfaces:[{url:'https://agent.example/a2a',protocolBinding:'JSONRPC',protocolVersion:'1.0'}],
            skills:[{id:'ping',name:'Ping',description:'Responds.',tags:['demo']}],
            defaultInputModes:['text/plain'],defaultOutputModes:['text/plain'],capabilities:{streaming:false}};
        responseShape(spec.paths['/v1/addresses/{addressId}/agent-card'].put,await h.ok('/v1/addresses/'+publicAddr.addressId+'/agent-card',b,'PUT',cardBody));
        responseShape(spec.paths['/v1/addresses/{addressId}/agent-card'].delete,await h.ok('/v1/addresses/'+publicAddr.addressId+'/agent-card',b,'DELETE'));
        responseShape(spec.paths['/v1/addresses/{addressId}/push-secret'].put,await h.ok('/v1/addresses/'+publicAddr.addressId+'/push-secret',b,'PUT',{includePayload:false}));
        responseShape(spec.paths['/v1/addresses/{addressId}/push-secret'].get,await h.ok('/v1/addresses/'+publicAddr.addressId+'/push-secret',b));
        responseShape(spec.paths['/v1/addresses/{addressId}/push-secret'].delete,await h.ok('/v1/addresses/'+publicAddr.addressId+'/push-secret',b,'DELETE'));
        const introduction = payload('hello');
        const request = {requestVersion:2,requestId:introduction.messageId,requesterAccountId:a.accountId,requesterAddressId:a.cardId,recipientAccountId:b.accountId,recipientAddressId:b.cardId,payload:introduction};
        const relation = await h.ok('/v1/contacts/requests',a,'POST',request);
        responseShape(spec.paths['/v1/contacts/requests'].post,relation);
        responseShape(spec.paths['/v1/contacts/requests/{requestId}'].get,relation.request);
        const accepted = await h.ok('/v1/contacts/requests/'+request.requestId+'/decision',b,'POST',{
            requesterAccountId:a.accountId,expectedGeneration:relation.generation,status:'accepted',reply:null
        });
        assert.equal(accepted.isConnected,true);
        const channel = await h.ok('/v1/contacts/channel?peerAccountId='+b.accountId,a);
        responseShape(spec.paths['/v1/contacts/channel'].get,channel);
        const contactA = await h.ok('/v1/contacts/accounts/'+b.accountId,a);
        const envelope = {version:2,recipientAccountId:b.accountId,contactGeneration:accepted.generation,connectionToken:contactA.connectionToken,payload:payload('ping')};
        const receipt = await h.ok('/v1/messages',a,'POST',envelope);
        responseShape(spec.paths['/v1/messages'].post,receipt);
        responseShape(spec.paths['/v1/inbox'].get,await h.ok('/v1/inbox',b));
        const ack = await h.ok('/v1/inbox/'+receipt.messageId+'/ack',b,'POST',{senderAccountId:a.accountId});
        responseShape(spec.paths['/v1/inbox/{messageId}/ack'].post,ack);
        assert.equal(ack.state,'acknowledged');
        assert.deepEqual(await h.ok('/v1/outbox/'+receipt.messageId,a),ack);
        const contactB = await h.ok('/v1/contacts/accounts/'+a.accountId,b);
        const pong = {version:2,recipientAccountId:a.accountId,contactGeneration:accepted.generation,connectionToken:contactB.connectionToken,payload:payload('pong')};
        await h.ok('/v1/messages',b,'POST',pong);
        const inboxA = await h.ok('/v1/inbox',a);
        assert.deepEqual(inboxA.items,[{senderAccountId:b.accountId,envelope:pong}]);
        assert.doesNotMatch(JSON.stringify(inboxA),/MailboxId|isBlockedByMailbox|"mailboxId"/);
        const pongAck = await h.ok('/v1/inbox/'+pong.payload.messageId+'/ack',a,'POST',{senderAccountId:b.accountId});
        assert.equal(pongAck.state,'acknowledged');
        assert.deepEqual(await h.ok('/v1/outbox/'+pong.payload.messageId,b),pongAck);
        for (const invalid of [{...request,unknown:true},{...request,requestId:payload('different',Date.now()-60000).messageId}]) {
            const response = await h.request('/v1/contacts/requests',a,'POST',invalid);
            assert.equal(response.status,400);
            assert.deepEqual(await response.json(),{status:400,title:'Invalid request',code:'invalid'});
        }
    } finally { await h.close(); }
});

test('429 contract distinguishes public-rate Retry-After from registration capacity', async () => {
    const h = await start({bindings:{}});
    try {
        await fillAccounts(h.db,1);
        await h.register();
        const capacity = await h.request('/v1/accounts',h.stranger(),'POST',{});
        assert.equal(capacity.status,429);
        assert.equal(capacity.headers.get('retry-after'),null);
        assert.deepEqual(await capacity.json(),{status:429,title:'Capacity reached',code:'capacity'});
        assert.equal(spec.components.responses['429'].headers['Retry-After'].required,false);
        await h.ok('/v1/directory');
        await h.db.prepare("UPDATE rate_limits SET count=2000 WHERE policy='public-read' AND bucket_key='global'").run();
        const rate = await h.request('/v1/directory');
        assert.equal(rate.status,429);
        assert.ok(Number(rate.headers.get('retry-after')) > 0);
        assert.deepEqual(await rate.json(),{status:429,title:'Capacity reached',code:'capacity'});
        assert.equal(spec.components.responses.publicRate.headers['Retry-After'].required,true);
    } finally { await h.close(); }
});

test('503 maintenance response has its own exact contract without expanding shared v1 error codes', async () => {
    const h=await start({migrate:false,bindings:{MAINTENANCE_MODE:'true'}});
    try {
        const response=await h.request('/v1/directory');
        assert.equal(response.status,503);
        assert.equal(response.headers.get('retry-after'),'30');
        const value=await response.json(),schema=spec.components.schemas.maintenanceProblem;
        assert.deepEqual(value,{status:503,title:'Maintenance in progress',code:'maintenance'});
        assert.equal(schema.additionalProperties,false);
        assert.deepEqual(Object.keys(value).sort(),schema.required.toSorted());
        for(const [key,item] of Object.entries(value))assert.equal(schema.properties[key].const,item,key);
        const documented=spec.components.responses['503'].content['application/problem+json'].schema.oneOf;
        assert.deepEqual(documented[1],{$ref:'#/components/schemas/maintenanceProblem'});
        assert.equal(spec.components.schemas.problem.properties.code.enum.includes('maintenance'),false);
    } finally {await h.close();}
});
