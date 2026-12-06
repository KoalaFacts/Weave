import assert from 'node:assert/strict';
import {test} from 'node:test';
import {rm} from 'node:fs/promises';
import {resolve} from 'node:path';
import {preflightUpdate, updateDemoIssuer} from '../scripts/update-demo.ts';

const env:NodeJS.ProcessEnv={CLOUDFLARE_ACCOUNT_ID:'a'.repeat(32),CLOUDFLARE_API_TOKEN:'a-token-never-to-log'};
const kvId='c'.repeat(32),clientId='Iv23liRunningClientId';
const running=[
    {name:'OAUTH_ISSUER',type:'plain_text',text:'https://weave-auth-demo.weave-389.workers.dev'},
    {name:'OAUTH_RESOURCE',type:'plain_text',text:'https://demo.weave-389.workers.dev/mcp'},
    {name:'GITHUB_CLIENT_ID',type:'plain_text',text:clientId},
    {name:'OAUTH_KV',type:'kv_namespace',namespace_id:kvId},
    {name:'CONSENT_NONCES',type:'durable_object_namespace',class_name:'ConsentNonce'},
    {name:'MAILBOX',type:'service',service:'demo',entrypoint:'HumanDirectory'},
    {name:'GITHUB_CLIENT_SECRET',type:'secret_text'},
    {name:'HUMAN_SESSION_KEY',type:'secret_text'},
    {name:'WEAVE_TRIAL_GITHUB_SUBJECTS',type:'secret_text'}
];
/** A Cloudflare API that answers only the running Worker's settings, by GET. */
const cloudflare=(answer:()=>Response,calls:string[]=[])=>async(input:RequestInfo|URL,init?:RequestInit)=>{
    calls.push((init?.method??'unknown')+' '+String(input));
    assert.equal(String(input),'https://api.cloudflare.com/client/v4/accounts/'+env.CLOUDFLARE_ACCOUNT_ID+'/workers/scripts/weave-auth-demo/settings');
    assert.equal(init?.redirect,'error');
    return answer();
};
const settings=(bindings:unknown[])=>()=>Response.json({success:true,result:{bindings}});

test('preflightUpdate_RunningWorker_RebuildsItsConfigurationFromItsOwnBindingsByGetOnly',async()=>{
    const calls:string[]=[];
    const {manifest}=await preflightUpdate(env,cloudflare(settings(running),calls));
    assert.deepEqual(calls.map(call=>call.split(' ')[0]),['GET']);
    assert.equal(manifest.name,'weave-auth-demo');
    assert.equal(manifest.preview_urls,false);
    assert.deepEqual((manifest.kv_namespaces as unknown[]),[{binding:'OAUTH_KV',id:kvId}]);
    assert.equal((manifest.vars as Record<string,string>).GITHUB_CLIENT_ID,clientId);
    assert.deepEqual(manifest.services,[{binding:'MAILBOX',service:'demo',entrypoint:'HumanDirectory'}]);
    assert.ok(!JSON.stringify(manifest).includes(env.CLOUDFLARE_API_TOKEN!),'the token never reaches the configuration');
});

test('preflightUpdate_NotPublishedMissingBindingOrSecret_RefusesWithoutChange',async()=>{
    await assert.rejects(()=>preflightUpdate(env,cloudflare(()=>new Response('{}',{status:404}))),/not published yet/);
    await assert.rejects(()=>preflightUpdate(env,cloudflare(()=>new Response('{}',{status:403}))),/denied \(HTTP 403\)/);
    for(const name of ['GITHUB_CLIENT_SECRET','HUMAN_SESSION_KEY','OAUTH_KV','CONSENT_NONCES','MAILBOX','GITHUB_CLIENT_ID'])
        await assert.rejects(()=>preflightUpdate(env,cloudflare(settings(running.filter(b=>b.name!==name)))),
            new RegExp('lacks or differs in '+name+'; no change made'),'the refusal names what is missing: '+name);
    const otherService=running.map(b=>b.name==='MAILBOX'?{...b,service:'elsewhere'}:b);
    await assert.rejects(()=>preflightUpdate(env,cloudflare(settings(otherService))),/lacks or differs in MAILBOX;/);
    const otherIssuer=running.map(b=>b.name==='OAUTH_ISSUER'?{...b,text:'https://evil.example'}:b);
    await assert.rejects(()=>preflightUpdate(env,cloudflare(settings(otherIssuer))),/lacks or differs in OAUTH_ISSUER;/);
    await assert.rejects(()=>preflightUpdate(env,cloudflare(settings(running.filter(b=>b.type!=='secret_text')))),
        /lacks or differs in GITHUB_CLIENT_SECRET, HUMAN_SESSION_KEY;/,'every missing name at once');
    // The sign-in allowlist is optional: without it the update goes ahead and sign-in stays open.
    assert.ok((await preflightUpdate(env,cloudflare(settings(running.filter(b=>b.name!=='WEAVE_TRIAL_GITHUB_SUBJECTS'))))).manifest);
});

test('preflightUpdate_NoAccountOrToken_RefusesBeforeAnyRequest',async()=>{
    for(const update of [{CLOUDFLARE_API_TOKEN:undefined},{CLOUDFLARE_ACCOUNT_ID:'not-an-id'}]){
        let called=false;
        await assert.rejects(()=>preflightUpdate({...env,...update},async()=>{called=true;throw Error('unexpected');}),/required/);
        assert.equal(called,false);
    }
});

test('preflightUpdate_RegistrationBudgets_CarriedOverExactlyAndAnyOtherBindingRefused',async()=>{
    const budgets=[{name:'REGISTRATION_LIMITER',type:'ratelimit',namespace_id:'1001',simple:{limit:10,period:60}}];
    const retiredGlobal={name:'REGISTRATION_GLOBAL_LIMITER',type:'ratelimit',namespace_id:'1002',simple:{limit:100,period:60}};
    const {manifest}=await preflightUpdate(env,cloudflare(settings([...running,...budgets,retiredGlobal])));
    assert.deepEqual(manifest.ratelimits,budgets.map(({name,namespace_id,simple})=>({name,namespace_id,simple})),
        'a code update keeps the per-address budget exactly as configured and drops the retired global one');
    assert.equal((await preflightUpdate(env,cloudflare(settings(running)))).manifest.ratelimits,undefined,'no budgets are invented');
    for(const [name,extra] of [
        ['an unknown binding',{name:'SOMETHING_ELSE',type:'plain_text',text:'x'}],
        ['a budget of another type',{...budgets[0],type:'plain_text'}],
        ['a budget without its period',{...budgets[0],simple:{limit:10}}],
    ] as const)
        await assert.rejects(()=>preflightUpdate(env,cloudflare(settings([...running,extra]))),/cannot preserve/,name);
});

test('updateDemoIssuer_RetiredGlobalBudgetStillPublished_RefusesAfterReadback',async()=>{
    const budget={name:'REGISTRATION_LIMITER',type:'ratelimit',namespace_id:'1001',simple:{limit:10,period:60}};
    const retiredGlobal={name:'REGISTRATION_GLOBAL_LIMITER',type:'ratelimit',namespace_id:'1002',simple:{limit:100,period:60}};
    const generated=resolve(import.meta.dirname,'..','wrangler.update.generated.jsonc');
    const deploys:string[][]=[];
    try{
        // The readback still shows the retired budget, as if the deploy had kept it: the update must say so.
        await assert.rejects(()=>updateDemoIssuer(env,cloudflare(settings([...running,budget,retiredGlobal])),async args=>{deploys.push(args);}),
            /readback differs in retired REGISTRATION_GLOBAL_LIMITER;/);
        assert.equal(deploys.length,1,'the code was published once before the readback');
    }finally{await rm(generated,{force:true});}
});
