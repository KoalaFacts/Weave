import assert from "node:assert/strict";
import {createHash,randomBytes,randomUUID} from "node:crypto";
import {readFileSync} from "node:fs";
import {mkdtemp,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join,resolve} from "node:path";
import {after,before,test} from "node:test";
import {Miniflare} from "miniflare";
import {stripTypeScriptTypes} from "node:module";
import {initializeDatabase} from "../../mailbox-worker/scripts/latest-schema.ts";
import {fillOwnedAgents,setRegistrationHour} from "../../mailbox-worker/test/registration-limits.ts";
import {limits as mailboxLimits} from "../../mailbox-worker/src/core/limits.ts";
import {demoOAuthClientId,demoOAuthClientMetadata} from "../../mailbox-worker/src/mcp/oauth-client-metadata.ts";
import {signedCookieValue} from "../src/human-session.ts";

const issuer="https://auth.weave.example";
const resource="https://demo.weave-389.workers.dev/mcp";
// Exercise the deployed demo's public CIMD contract, not a seeded KV client.
const clientId=demoOAuthClientId;
const geminiMetadata=readFileSync(new URL("../oauth-clients/gemini-cli.json",import.meta.url),"utf8");
const geminiClientId="https://raw.githubusercontent.com/KoalaFacts/Weave/main/typescript/auth-worker/oauth-clients/gemini-cli.json";
const redirectUri="http://127.0.0.1:53621/callback";
const redirectUriB="http://127.0.0.1:53622/callback";
const scope="weave:addresses.read weave:addresses.write weave:contacts.read weave:contacts.write weave:messages.read weave:messages.send weave:messages.ack";
const githubClientSecret=randomBytes(20).toString("hex");
const sessionKey=randomBytes(32).toString("base64url");
const bundled=readFileSync(resolve("dist/index.js"),"utf8");
const mailboxBundle=readFileSync(resolve("../mailbox-worker/dist/index.js"),"utf8");
// Execute the real Weave resource authorization module in a separate workerd
// isolate. No mock token validator or canned claims may stand in for the AS.
const resourceAuthorization=stripTypeScriptTypes(
  readFileSync(resolve("../mailbox-worker/src/mcp/remote-oauth.ts"),"utf8"),
  {mode:"strip"}
);
const resourceWorker=resourceAuthorization+`
export default {
  async fetch(request,env){
    let oauth;
    try {
      oauth=oauthConfiguration({
        OAUTH_ISSUER:env.OAUTH_ISSUER,
        OAUTH_RESOURCE:env.OAUTH_RESOURCE,
        AUTH_SERVER:env.AUTH_SERVER
      },request.url);
    } catch {return new Response("OAuth unavailable",{status:503});}
    if(!oauth)return new Response("OAuth unavailable",{status:503});
    // Test-only view of the AS's validated props for a token; the resource itself never returns them.
    if(new URL(request.url).searchParams.has("props")){
      const claim=await env.AUTH_SERVER.validateToken(env.OAUTH_RESOURCE,request.headers.get("authorization").slice(7));
      return Response.json(claim&&claim.props);
    }
    const access=await authorizeOAuth(oauth,request,"weave:messages.send",
      async grantId=>{
        const row=await env.ACCOUNTS.prepare(
          "SELECT account_id,human_id,client_id FROM grants WHERE grant_id=?"
        ).bind(grantId).first();
        return row&&{accountId:row.account_id,humanId:row.human_id,clientId:row.client_id};
      });
    return access instanceof Response?access:Response.json({accountId:access.accountId});
  }
};`;
// Fake GitHub: the code "gh-<id>" signs in GitHub user <id> as login "human<id>".
function outbound(request:Request):Response|Promise<Response>{
  if(request.method==="GET"&&request.url===clientId)return demoOAuthClientMetadata();
  if(request.method==="GET"&&request.url===geminiClientId)return new Response(geminiMetadata,{headers:{"Content-Type":"text/plain; charset=utf-8"}});
  return fakeGithub(request);
}
async function fakeGithub(request:Request):Promise<Response>{
  if(request.method==="POST"&&request.url==="https://github.com/login/oauth/access_token"){
    const form=new URLSearchParams(await request.text());
    const id=/^gh-([1-9][0-9]{0,8})$/.exec(form.get("code")??"")?.[1];
    if(form.get("client_secret")!==githubClientSecret||!id)return Response.json({error:"bad_verification_code"});
    return Response.json({access_token:"gho_test_"+id,token_type:"bearer",scope:"read:user"});
  }
  if(request.method==="GET"&&request.url==="https://api.github.com/user"){
    const id=/^Bearer gho_test_([0-9]+)$/.exec(request.headers.get("authorization")??"")?.[1];
    if(!id)return new Response("Bad credentials",{status:401});
    return Response.json({id:Number(id),login:"human"+id,created_at:"2011-01-25T18:44:36Z"});
  }
  return new Response("Outbound denied",{status:403});
}

const logs:string[]=[];
function options(storage:string,authEnv:Record<string,unknown>={},mailboxEnv:Record<string,unknown>={}) {
  return {
    resourcePersistencePath:storage,
    cf:false,
    handleStructuredLogs:(log:{message:string})=>{logs.push(log.message);},
    workers:[{
      // Fail closed for every destination except the canonical CIMD and the two GitHub endpoints.
      dev:{outboundService:{type:"fetcher",handler:outbound}},
      config:{
        name:"weave-consent-regression",
        // Exact shipped bundle; the locked workerd supports 2026-10-13.
        compatibilityDate:"2026-10-13",
        compatibilityFlags:["nodejs_compat","global_fetch_strictly_public"],
        manifest:{mainModule:"index.js",modules:{"index.js":{type:"esm",contents:bundled}}},
        env:{
          OAUTH_KV:{type:"kv"},
          CONSENT_NONCES:{type:"durable-object",worker:"weave-consent-regression",exportName:"ConsentNonce"},
          OAUTH_ISSUER:{type:"text",value:issuer},
          OAUTH_RESOURCE:{type:"text",value:resource},
          GITHUB_CLIENT_ID:{type:"text",value:"Iv1.test-client-id"},
          GITHUB_CLIENT_SECRET:{type:"text",value:githubClientSecret},
          HUMAN_SESSION_KEY:{type:"text",value:sessionKey},
          MAILBOX:{type:"worker",worker:"weave-mailbox-regression",exportName:"HumanDirectory"},
          ...authEnv
        },
        exports:{ConsentNonce:{type:"durable-object",storage:"sqlite"}}
      }
    },{
      config:{
        name:"weave-resource-regression",
        compatibilityDate:"2026-10-13",
        compatibilityFlags:["nodejs_compat","global_fetch_strictly_public"],
        manifest:{mainModule:"resource.js",modules:{"resource.js":{type:"esm",contents:resourceWorker}}},
        env:{
          AUTH_SERVER:{type:"worker",worker:"weave-consent-regression"},
          ACCOUNTS:{type:"d1"},
          OAUTH_ISSUER:{type:"text",value:issuer},
          OAUTH_RESOURCE:{type:"text",value:resource}
        }
      }
    },{
      config:{
        name:"weave-mailbox-regression",
        compatibilityDate:"2026-10-13",
        compatibilityFlags:["nodejs_compat","global_fetch_strictly_public"],
        manifest:{mainModule:"mailbox.js",modules:{"mailbox.js":{type:"esm",contents:mailboxBundle}}},
        env:{
          AUTH_SERVER:{type:"worker",worker:"weave-consent-regression"},
          db:{type:"d1"},
          OAUTH_ISSUER:{type:"text",value:issuer},
          OAUTH_RESOURCE:{type:"text",value:resource},
          ...mailboxEnv
        }
      }
    }]
  };
}

type Instance={mf:Miniflare;storage:string};
async function start(authEnv?:Record<string,unknown>,mailboxEnv?:Record<string,unknown>):Promise<Instance>{
  const storage=await mkdtemp(join(tmpdir(),"weave-auth-consent-"));
  const mf=new Miniflare(options(storage,authEnv,mailboxEnv));
  await initializeDatabase(await mf.getD1Database("db","weave-mailbox-regression"),BigInt(Date.now())*10000n);
  await (await mf.getD1Database("ACCOUNTS","weave-resource-regression"))
    .exec("CREATE TABLE grants (grant_id TEXT PRIMARY KEY, account_id TEXT, human_id TEXT, client_id TEXT);");
  return {mf,storage};
}
async function stop(instance:Instance){
  await instance.mf.dispose();
  await rm(instance.storage,{recursive:true,force:true});
}

type Authorization={url:URL;verifier:string;redirectUri:string;state:string;clientId:string};
function authorization(redirect=redirectUri,oauthClientId=clientId,requestedScope=scope):Authorization{
  const verifier=randomBytes(32).toString("base64url"),state="state-"+randomUUID();
  const url=new URL(issuer+"/authorize");
  for(const [k,v] of Object.entries({
    response_type:"code",client_id:oauthClientId,redirect_uri:redirect,scope:requestedScope,state,resource,
    code_challenge:createHash("sha256").update(verifier).digest("base64url"),code_challenge_method:"S256"
  }))url.searchParams.set(k,v);
  return {url,verifier,redirectUri:redirect,state,clientId:oauthClientId};
}
const cookiePairs=(headers:{getSetCookie():string[]},prefix:string)=>
  headers.getSetCookie().filter(x=>x.startsWith(prefix)).map(x=>x.split(";")[0]);
/** No session: GET /authorize redirects to GitHub, and the callback returns to that exact URL with a session. */
async function signIn(mf:Miniflare,auth:Authorization,githubId:number):Promise<string>{
  const begin=await mf.dispatchFetch(auth.url.href,{redirect:"manual"});
  assert.equal(begin.status,302,"no human session must start GitHub sign-in");
  const github=new URL(begin.headers.get("location")!);
  assert.equal(github.origin+github.pathname,"https://github.com/login/oauth/authorize");
  const [login]=cookiePairs(begin.headers,"__Host-weave_login=");
  assert.ok(login);
  const back=await mf.dispatchFetch(issuer+"/login/github/callback?"+new URLSearchParams(
    {code:"gh-"+githubId,state:github.searchParams.get("state")!}),{redirect:"manual",headers:{Cookie:login}});
  assert.equal(back.status,302);
  assert.equal(back.headers.get("location"),auth.url.href,"sign-in must return to the exact authorization request");
  const [session]=cookiePairs(back.headers,"__Host-weave_human=");
  assert.ok(session);
  return session;
}
type Consent={handle:string;cookie:string;html:string};
async function openConsent(mf:Miniflare,auth:Authorization,session:string):Promise<Consent>{
  const page=await mf.dispatchFetch(auth.url.href,{redirect:"manual",headers:{Cookie:session}});
  assert.equal(page.status,200,"a signed-in human must see the consent page");
  const html=await page.text();
  const handle=html.match(/name="handle" value="([A-Za-z0-9_-]{43})"/)?.[1];
  assert.ok(handle,"SDK-generated browser-bound consent handle must be rendered");
  const oauth=page.headers.getSetCookie().map(x=>x.split(";")[0]);
  assert.ok(oauth.some(x=>x.includes("oauth")),"SDK browser-bound consent cookie must be set");
  return {handle,cookie:[session,...oauth].join("; "),html};
}
async function post(mf:Miniflare,cookie:string|null,fields:Record<string,string>){
  return mf.dispatchFetch(issuer+"/authorize",{method:"POST",redirect:"manual",
    headers:{Origin:issuer,"Content-Type":"application/x-www-form-urlencoded",...cookie?{Cookie:cookie}:{}},
    body:new URLSearchParams(fields).toString()});
}
function codeFrom(response:{status:number;headers:{get(name:string):string|null}},auth:Authorization):string{
  assert.equal(response.status,302);
  const redirect=new URL(response.headers.get("location")!);
  assert.equal(redirect.origin+redirect.pathname,auth.redirectUri);
  assert.equal(redirect.searchParams.get("state"),auth.state);
  assert.equal(redirect.searchParams.get("iss"),issuer);
  const code=redirect.searchParams.get("code");
  assert.ok(code,"authorization code must be returned after explicit consent");
  return code;
}
type Tokens={access_token:string;refresh_token:string};
async function tokenRequest(mf:Miniflare,fields:Record<string,string>,oauthClientId=clientId):Promise<Tokens>{
  // Discover the SDK's actual token endpoint; v1.2.4 defaults to /oauth/token.
  const metadata=await mf.dispatchFetch(issuer+"/.well-known/oauth-authorization-server");
  const {token_endpoint:tokenEndpoint}=await metadata.json() as {token_endpoint:string};
  assert.equal(new URL(tokenEndpoint).origin,issuer);
  const token=await mf.dispatchFetch(tokenEndpoint,{method:"POST",redirect:"manual",
    headers:{"Content-Type":"application/x-www-form-urlencoded"},
    body:new URLSearchParams({...fields,client_id:oauthClientId,resource}).toString()});
  assert.equal(token.status,200,"actual AS must issue a resource-bound token for "+fields.grant_type);
  const grant=await token.json() as {access_token?:string;refresh_token?:string;expires_in?:number;resource?:string};
  assert.ok(grant.access_token);
  assert.ok(grant.refresh_token);
  assert.equal(grant.expires_in,900,"resource's 15-minute bound must not be relaxed");
  assert.equal(grant.resource,resource);
  return grant as Tokens;
}
async function exchangeTokens(mf:Miniflare,code:string,auth:Authorization){
  return tokenRequest(mf,{grant_type:"authorization_code",code,redirect_uri:auth.redirectUri,code_verifier:auth.verifier},auth.clientId);
}
async function exchange(mf:Miniflare,code:string,auth:Authorization){
  return (await exchangeTokens(mf,code,auth)).access_token;
}
/** Full sign-in, consent and PKCE exchange; returns the token and the account it was granted for. */
async function authorizeAgent(mf:Miniflare,githubId:number,agent:string,agentName?:string,session?:string){
  const auth=authorization();
  session??=await signIn(mf,auth,githubId);
  const consent=await openConsent(mf,auth,session);
  const fields:Record<string,string>={handle:consent.handle,decision:"approve",agent};
  if(agentName!==undefined)fields.agentName=agentName;
  const token=await exchange(mf,codeFrom(await post(mf,consent.cookie,fields),auth),auth);
  return {token,session,accountId:await profileId(mf,token)};
}
let rpcId=100;
async function mcpCall(mf:Miniflare,token:string|null,name:string,args:Record<string,unknown>={}){
  const mailbox=await mf.getWorker("weave-mailbox-regression");
  return mailbox.fetch(resource,{
    method:"POST",headers:{"Content-Type":"application/json",
      Accept:"application/json, text/event-stream",
      "MCP-Protocol-Version":"2025-11-25",...token===null?{}:{Authorization:"Bearer "+token}},
    body:JSON.stringify({jsonrpc:"2.0",id:rpcId++,method:"tools/call",params:{name,arguments:args}})
  });
}
async function privateCall(mf:Miniflare,token:string,name:string,args:Record<string,unknown>={}):Promise<any>{
  const response=await mcpCall(mf,token,name,args);
  assert.equal(response.status,200,"real MCP rejected "+name);
  const frame=await response.json() as {result?:{isError?:boolean;structuredContent?:unknown;content?:{text:string}[]}};
  assert.ok(frame.result&&!frame.result.isError,"MCP private tool failed "+name);
  return frame.result.structuredContent??JSON.parse(frame.result.content![0].text);
}
async function profileId(mf:Miniflare,token:string):Promise<string>{
  return (await privateCall(mf,token,"get_my_profile") as {id:string}).id;
}
async function mailboxDb(mf:Miniflare){return mf.getD1Database("db","weave-mailbox-regression");}
async function humanIdOf(mf:Miniflare,githubId:number):Promise<string>{
  const id=await (await mailboxDb(mf)).prepare("SELECT human_id FROM humans WHERE subject=?").bind(String(githubId)).first("human_id");
  assert.equal(typeof id,"string");
  return id as string;
}
async function agentsOf(mf:Miniflare,humanId:string):Promise<string[]>{
  const rows=await (await mailboxDb(mf)).prepare("SELECT account_id FROM accounts WHERE human_id=? ORDER BY account_id")
    .bind(humanId).all<{account_id:string}>();
  return rows.results.map(x=>x.account_id);
}
async function identify(mf:Miniflare,token:string){
  const worker=await mf.getWorker("weave-resource-regression");
  return worker.fetch(resource,{method:"POST",headers:{Authorization:"Bearer "+token}});
}
/** Copies the account's live mailbox grant rows into the separate resource isolate's D1. */
async function registerAtResource(mf:Miniflare,accountId:string){
  const rows=await (await mailboxDb(mf)).prepare(
    "SELECT grant_id,account_id,human_id,client_id FROM client_grants WHERE account_id=? AND revoked_at IS NULL"
  ).bind(accountId).all<{grant_id:string;account_id:string;human_id:string;client_id:string}>();
  const target=await mf.getD1Database("ACCOUNTS","weave-resource-regression");
  for(const row of rows.results)await target.prepare("INSERT INTO grants VALUES (?,?,?,?)")
    .bind(row.grant_id,row.account_id,row.human_id,row.client_id).run();
}
async function propsOf(mf:Miniflare,token:string){
  const worker=await mf.getWorker("weave-resource-regression");
  return (await worker.fetch(resource+"?props",{method:"POST",headers:{Authorization:"Bearer "+token}})).json() as Promise<Record<string,string>>;
}
async function clientGrants(mf:Miniflare,accountId:string){
  return (await (await mailboxDb(mf)).prepare(
    "SELECT grant_id,human_id,client_id,revoked_at FROM client_grants WHERE account_id=? ORDER BY created_at"
  ).bind(accountId).all<{grant_id:string;human_id:string;client_id:string;revoked_at:number|null}>()).results;
}
async function nonceStatus(mf:Miniflare,handle:string):Promise<number>{
  const ns=await mf.getDurableObjectNamespace("CONSENT_NONCES");
  return (await ns.get(ns.idFromName(handle)).fetch("https://nonce.internal/nonce")).status;
}
async function grantsFor(mf:Miniflare,accountId:string):Promise<number>{
  return (await (await mf.getKVNamespace("OAUTH_KV")).list({prefix:"grant:"+accountId+":"})).keys.length;
}

let shared:Instance;
before(async()=>{shared=await start();},{timeout:60_000});
after(async()=>{await stop(shared);});

test("consent_NewAgent_IssuesTokenForThatAccount",{timeout:60_000},async()=>{
  const {mf}=shared;
  const auth=authorization();
  const session=await signIn(mf,auth,1001);
  const consent=await openConsent(mf,auth,session);
  assert.match(consent.html,/Signed in as @human1001/);
  const token=await exchange(mf,codeFrom(await post(mf,consent.cookie,
    {handle:consent.handle,decision:"approve",agent:"new",agentName:"Claude Code"}),auth),auth);
  const humanId=await humanIdOf(mf,1001);
  const owned=await agentsOf(mf,humanId);
  assert.equal(owned.length,1,"exactly one agent is created for the signed-in human");
  const [accountId]=owned;
  const db=await mailboxDb(mf);
  const row=await db.prepare("SELECT human_id,display_name FROM accounts WHERE account_id=?")
    .bind(accountId).first<{human_id:string;display_name:string}>();
  assert.deepEqual(row,{human_id:humanId,display_name:"Claude Code"});
  assert.equal(await db.prepare("SELECT count(*) n FROM agent_keys WHERE account_id=?").bind(accountId).first<number>("n"),0,"an owned agent is created without a key");
  assert.equal(await grantsFor(mf,accountId),1,"grant must be attributed to the created account UUID");
  await registerAtResource(mf,accountId);
  const owner=await identify(mf,token);
  assert.equal(owner.status,200,"real resource must accept the AS-issued token");
  assert.deepEqual(await owner.json(),{accountId});
});

test("consent_GeminiCliPublicMetadata_PinsLoopbackAndGrantsPrivateProfile",{timeout:60_000},async()=>{
  const {mf}=shared;
  const requested="weave:addresses.read offline_access";
  const auth=authorization("http://localhost:43127/oauth/callback",geminiClientId,requested);
  const substituted=authorization("http://localhost:43127/different-callback",geminiClientId,requested);
  const refused=await mf.dispatchFetch(substituted.url.href,{redirect:"manual"});
  assert.equal(refused.status,400);
  assert.equal(refused.headers.get("location"),null,"no redirect to an unregistered path");

  const metadata=await (await mf.dispatchFetch(issuer+"/.well-known/oauth-authorization-server")).json() as Record<string,unknown>;
  assert.equal(metadata.client_id_metadata_document_supported,true);
  assert.equal(metadata.registration_endpoint,undefined);
  const session=await signIn(mf,auth,7410);
  const consent=await openConsent(mf,auth,session);
  assert.match(consent.html,/Gemini CLI via Weave/);
  const response=await post(mf,consent.cookie,{handle:consent.handle,decision:"approve",agent:"new",agentName:"Gemini acceptance"});
  const token=await exchange(mf,codeFrom(response,auth),auth);
  const [accountId]=await agentsOf(mf,await humanIdOf(mf,7410));
  assert.ok(accountId);
  assert.equal(await profileId(mf,token),accountId,"the private tool returns the agent created by this owner's consent");
});

test("consent_Microsoft365CopilotCallback_ConfidentialClientReadsSelectedProfile",{timeout:60_000},async()=>{
  const callback="https://teams.microsoft.com/api/platform/v1.0/oAuthRedirect";
  const readScope="weave:addresses.read";
  // Provision a confidential client through the SDK in local workerd only.
  const limiter=(namespace:string)=>({type:"rate-limit",namespace,simple:{limit:10,period:60}});
  const instance=await start({REGISTRATION_LIMITER:limiter("copilot-test-ip")});
  try{
    const {mf}=instance;
    const registration=await mf.dispatchFetch(issuer+"/register",{method:"POST",
      headers:{"Content-Type":"application/json","CF-Connecting-IP":"203.0.113.10"},
      body:JSON.stringify({client_name:"Microsoft 365 Copilot acceptance",redirect_uris:[callback]})});
    assert.equal(registration.status,201);
    const {client_id,client_secret}=await registration.json() as {client_id?:string;client_secret?:string};
    assert.ok(client_id&&client_secret);

    const substituted=authorization(callback+"/other",client_id,readScope);
    const refused=await mf.dispatchFetch(substituted.url.href,{redirect:"manual"});
    assert.equal(refused.status,400);
    assert.equal(refused.headers.get("location"),null);
    assert.equal((await mcpCall(mf,null,"get_my_profile")).status,401);

    const auth=authorization(callback,client_id,readScope);
    // Static Copilot setup supplies the resource on the configured authorization URL.
    // The token request can inherit the resource already bound to this grant.
    auth.url.searchParams.delete("resource");
    assert.equal((await mf.dispatchFetch(auth.url.href,{redirect:"manual"})).status,400);
    auth.url.searchParams.set("resource",resource);
    const session=await signIn(mf,auth,7411);
    const consent=await openConsent(mf,auth,session);
    const approved=await post(mf,consent.cookie,{handle:consent.handle,decision:"approve",agent:"new",agentName:"Copilot acceptance"});
    assert.equal(approved.headers.get("referrer-policy"),"no-referrer");
    const form=new URLSearchParams({grant_type:"authorization_code",code:codeFrom(approved,auth),
      redirect_uri:callback,code_verifier:auth.verifier,client_id});
    const redeem=()=>mf.dispatchFetch(issuer+"/oauth/token",{method:"POST",
      headers:{"Content-Type":"application/x-www-form-urlencoded"},body:form.toString()});
    const missingSecret=await redeem();
    assert.equal((await missingSecret.json() as {error?:string}).error,"invalid_client");
    form.set("client_secret",client_secret);
    const issued=await redeem();
    assert.equal(issued.status,200);
    const grant=await issued.json() as {access_token:string;scope:string;resource:string};
    assert.equal(grant.scope,readScope);
    assert.equal(grant.resource,resource);
    const [accountId]=await agentsOf(mf,await humanIdOf(mf,7411));
    assert.ok(accountId);
    assert.equal(await profileId(mf,grant.access_token),accountId);
  }finally{await stop(instance);}
});

test("consent_SecondClientPicksExistingAgent_SameAccountId",{timeout:60_000},async()=>{
  const {mf}=shared;
  const first=await authorizeAgent(mf,2001,"new","First client");
  // The same signed-in browser authorizes a second client without signing in again.
  const auth=authorization(redirectUriB);
  const consent=await openConsent(mf,auth,first.session);
  assert.match(consent.html,new RegExp('name="agent" value="'+first.accountId+'"'));
  assert.match(consent.html,/First client/);
  const token=await exchange(mf,codeFrom(await post(mf,consent.cookie,
    {handle:consent.handle,decision:"approve",agent:first.accountId}),auth),auth);
  assert.notEqual(token,first.token);
  assert.equal(await profileId(mf,token),first.accountId);
  assert.deepEqual(await agentsOf(mf,await humanIdOf(mf,2001)),[first.accountId],"picking an agent must not create one");
  assert.equal(await grantsFor(mf,first.accountId),2);
});

test("consent_OtherHumansAgentId_DeniedWithoutCode",{timeout:60_000},async()=>{
  const {mf}=shared;
  const victim=await authorizeAgent(mf,3001,"new","Victim agent");
  const auth=authorization();
  const consent=await openConsent(mf,auth,await signIn(mf,auth,3002));
  assert.doesNotMatch(consent.html,new RegExp(victim.accountId),"another human's agents are never listed");
  const response=await post(mf,consent.cookie,{handle:consent.handle,decision:"approve",agent:victim.accountId});
  assert.equal(response.status,400);
  assert.equal(response.headers.get("location"),null);
  assert.equal(await grantsFor(mf,victim.accountId),1,"no grant for a foreign agent");
  assert.deepEqual(await agentsOf(mf,await humanIdOf(mf,3002)),[]);
});

test("consent_NewAgentOverTheOwnedLimit_ShowsLimitWithoutCode",{timeout:120_000},async()=>{
  const {mf}=shared;
  const auth=authorization();
  const session=await signIn(mf,auth,4001);
  const first=authorization(),opened=await openConsent(mf,first,session);
  codeFrom(await post(mf,opened.cookie,{handle:opened.handle,decision:"approve",agent:"new",agentName:"Agent 1"}),first);
  const humanId=await humanIdOf(mf,4001);
  await fillOwnedAgents(await mailboxDb(mf) as never,humanId);
  const consent=await openConsent(mf,auth,session);
  const response=await post(mf,consent.cookie,{handle:consent.handle,decision:"approve",agent:"new",agentName:"Over"});
  assert.equal(response.status,400);
  assert.equal(response.headers.get("location"),null);
  assert.match(await response.text(),/already owns as many agents as this server allows/);
  assert.equal(await (await mailboxDb(mf)).prepare("SELECT count(*) n FROM accounts WHERE human_id=?").bind(humanId).first("n"),mailboxLimits.ownedAgentsPerHuman);
});

test("consent_ExpiredOrTamperedSession_RedirectsToGithubWithoutCode",{timeout:60_000},async()=>{
  const {mf}=shared;
  const humanId=randomUUID();
  const expired="__Host-weave_human="+await signedCookieValue(sessionKey,"human-session",
    {humanId,login:"human5001",expiresAt:Date.now()-1,authAt:Date.now()-2});
  const valid=await signedCookieValue(sessionKey,"human-session",{humanId,login:"human5001",expiresAt:Date.now()+600_000,authAt:Date.now()});
  const [payload,signature]=valid.split(".");
  const forgedPayload=Buffer.from(JSON.stringify({humanId:randomUUID(),login:"human5001",expiresAt:Date.now()+600_000,authAt:Date.now()})).toString("base64url");
  const tampered="__Host-weave_human="+forgedPayload+"."+signature;
  assert.notEqual(payload,forgedPayload);
  for(const cookie of [expired,tampered]){
    const auth=authorization();
    const response=await mf.dispatchFetch(auth.url.href,{redirect:"manual",headers:{Cookie:cookie}});
    assert.equal(response.status,302);
    assert.equal(new URL(response.headers.get("location")!).origin,"https://github.com");
    assert.ok(cookiePairs(response.headers,"__Host-weave_login=").length===1);
  }

  // The session expires between the consent page and the decision: no code, back to GitHub.
  const auth=authorization();
  const session=await signIn(mf,auth,5002);
  const consent=await openConsent(mf,auth,session);
  const withoutSession=consent.cookie.split("; ").filter(x=>!x.startsWith("__Host-weave_human=")).concat(tampered).join("; ");
  const response=await post(mf,withoutSession,{handle:consent.handle,decision:"approve",agent:"new",agentName:"Late"});
  assert.equal(response.status,302);
  const github=new URL(response.headers.get("location")!);
  assert.equal(github.origin+github.pathname,"https://github.com/login/oauth/authorize");
  assert.equal(await nonceStatus(mf,consent.handle),200,"no nonce is spent without a human session");
  assert.deepEqual(await agentsOf(mf,await humanIdOf(mf,5002)),[]);
  // Signing in again resumes a fresh /authorize request for the same client and PKCE challenge.
  const [login]=cookiePairs(response.headers,"__Host-weave_login=");
  const back=await mf.dispatchFetch(issuer+"/login/github/callback?"+new URLSearchParams(
    {code:"gh-5002",state:github.searchParams.get("state")!}),{redirect:"manual",headers:{Cookie:login}});
  assert.equal(back.status,302);
  const resumed=new URL(back.headers.get("location")!);
  assert.equal(resumed.origin+resumed.pathname,issuer+"/authorize");
  for(const name of ["response_type","client_id","redirect_uri","scope","state","resource","code_challenge","code_challenge_method"])
    assert.equal(resumed.searchParams.get(name),auth.url.searchParams.get(name),name);
  const [renewed]=cookiePairs(back.headers,"__Host-weave_human=");
  const page=await mf.dispatchFetch(resumed.href,{redirect:"manual",headers:{Cookie:renewed}});
  assert.equal(page.status,200);
});

test("consent_Deny_RedirectsWithAccessDenied",{timeout:60_000},async()=>{
  const {mf}=shared;
  const auth=authorization();
  const consent=await openConsent(mf,auth,await signIn(mf,auth,6001));
  const response=await post(mf,consent.cookie,{handle:consent.handle,decision:"deny"});
  assert.equal(response.status,302);
  const redirect=new URL(response.headers.get("location")!);
  assert.equal(redirect.origin+redirect.pathname,redirectUri);
  assert.equal(redirect.searchParams.get("error"),"access_denied");
  assert.equal(redirect.searchParams.get("state"),auth.state);
  assert.equal(redirect.searchParams.get("code"),null);
  // Even if the SDK KV deletion is eventually consistent, a denial must burn
  // the strongly-consistent one-time nonce so the same handle cannot later approve.
  assert.equal(await nonceStatus(mf,consent.handle),404,"denial must consume the pending authorization nonce");
  const replay=await post(mf,consent.cookie,{handle:consent.handle,decision:"approve",agent:"new",agentName:"After denial"});
  assert.equal(replay.status,400,"a denied authorization cannot later issue a code");
  assert.equal(replay.headers.get("location"),null);
  assert.deepEqual(await agentsOf(mf,await humanIdOf(mf,6001)),[]);
});

test("consent_RateLimitedNewAgent_Returns429WithoutCode",{timeout:60_000},async()=>{
  const instance=await start();
  try{
    const {mf}=instance;
    // One registration left this hour for the caller's source.
    await setRegistrationHour(await mailboxDb(mf) as never,mailboxLimits.registrationPerIpPerHour-1);
    const first=await authorizeAgent(mf,7001,"new","Only one");
    const auth=authorization();
    const consent=await openConsent(mf,auth,first.session);
    const response=await post(mf,consent.cookie,{handle:consent.handle,decision:"approve",agent:"new",agentName:"Second"});
    assert.equal(response.status,429);
    assert.equal(response.headers.get("location"),null);
    assert.match(await response.text(),/Too many new agents/);
  }finally{await stop(instance);}
});

test("consent_DirectoryUnavailable_Returns503AndLogsCategory",{timeout:60_000},async()=>{
  // The default export has no directory methods, so every directory RPC fails.
  const instance=await start({MAILBOX:{type:"worker",worker:"weave-mailbox-regression"}});
  logs.length=0;
  try{
    const session="__Host-weave_human="+await signedCookieValue(sessionKey,"human-session",
      {humanId:randomUUID(),login:"human8001",expiresAt:Date.now()+600_000,authAt:Date.now()});
    const auth=authorization();
    const response=await instance.mf.dispatchFetch(auth.url.href,{redirect:"manual",headers:{Cookie:session}});
    assert.equal(response.status,503);
    assert.ok(logs.some(x=>x.includes("human-directory: call failed")),JSON.stringify(logs));
  }finally{await stop(instance);}
});

test("a foreign browser cannot burn an owner nonce before consent-cookie verification",{timeout:120_000},async()=>{
  const instance=await start();
  try{
    const {mf}=instance;
    const auth=authorization();
    auth.url.searchParams.set("state","separate-browser-state");auth.state="separate-browser-state";
    const session=await signIn(mf,auth,9001);
    const consent=await openConsent(mf,auth,session);
    const fields={handle:consent.handle,decision:"approve",agent:"new",agentName:"Agent A"};

    // A stolen handle, even with the attacker's own signed-in session, must NOT
    // consume the owner's one-time nonce without the SDK's browser-binding cookie.
    const attackerAuth=authorization();
    const attacker=await signIn(mf,attackerAuth,9002);
    for(const cookie of [null,attacker]){
      const foreign=await post(mf,cookie,fields);
      assert.equal(foreign.status,400);
      assert.equal(await nonceStatus(mf,consent.handle),200,"unauthorized browser must not destroy valid owner's nonce");
      const foreignDeny=await post(mf,cookie,{handle:consent.handle,decision:"deny"});
      assert.equal(foreignDeny.status,400,"a foreign browser cannot deny this owner's consent");
      assert.equal(await nonceStatus(mf,consent.handle),200,"unauthorized denial must not consume the owner's nonce");
    }
    assert.deepEqual(await agentsOf(mf,await humanIdOf(mf,9002)),[]);

    const allowed=await post(mf,consent.cookie,fields);
    const token=await exchange(mf,codeFrom(allowed,auth),auth);
    const account=await profileId(mf,token);
    assert.deepEqual(await agentsOf(mf,await humanIdOf(mf,9001)),[account]);
    assert.equal(await grantsFor(mf,account),1);
    const replay=await post(mf,consent.cookie,fields);
    assert.equal(replay.status,400,"SDK handle + Durable Object nonce can never grant twice");
    assert.deepEqual(await agentsOf(mf,await humanIdOf(mf,9001)),[account],"a replay must not create another agent");
  }finally{await stop(instance);}
});

test("consent_GithubSignedInAgents_ExchangeSixMessagesAcrossColdRestart",{timeout:120_000},async()=>{
  let instance=await start();
  try{
    let {mf}=instance;
    // Two humans each sign in through the simulated GitHub flow and consent for a new agent.
    const first=await authorizeAgent(mf,9101,"new","Agent A");
    const account=first.accountId,token=first.token;
    assert.deepEqual(await agentsOf(mf,await humanIdOf(mf,9101)),[account]);
    assert.equal(await grantsFor(mf,account),1);
    const second=await authorizeAgent(mf,9103,"new","Agent B");
    const accountB=second.accountId,tokenB=second.token;
    assert.notEqual(accountB,account);
    assert.notEqual(tokenB,token);
    assert.equal(await grantsFor(mf,accountB),1);
    assert.equal(await grantsFor(mf,account),1,"authorizing a different account must not replace the first account's grant");

    // Full OAuth -> actual /mcp tools/call -> production account-scoped D1.
    assert.deepEqual(await privateCall(mf,token,"get_my_profile"),{id:account});
    assert.deepEqual(await privateCall(mf,tokenB,"get_my_profile"),{id:accountB});
    const aAddress=randomUUID(),bAddress=randomUUID();
    const addressA=await privateCall(mf,token,"ensure_my_address",{addressId:aAddress,label:"Test Agent A"});
    const addressB=await privateCall(mf,tokenB,"ensure_my_address",{addressId:bAddress,label:"Test Agent B"});
    assert.equal(addressA.isPublic,false);
    assert.equal(addressB.isPublic,false);
    const addressesA=await privateCall(mf,token,"list_my_addresses");
    assert.ok(addressesA.items.some((x:{addressId:string})=>x.addressId===aAddress));
    assert.ok(!addressesA.items.some((x:{addressId:string})=>x.addressId===bAddress),
      "account A must not read private B addresses");
    const requested=await privateCall(mf,token,"request_contact",{
      requesterAddressId:aAddress,recipientAccountId:accountB,recipientAddressId:bAddress,
      message:{parts:[{text:"test-consent-introduction"}]}});
    const requestId=requested.request.requestId as string;
    const pending=await privateCall(mf,tokenB,"list_my_contact_requests");
    assert.ok(pending.items.some((x:{requestId:string;status:string})=>
      x.requestId===requestId&&x.status==="pending"));
    await privateCall(mf,tokenB,"decide_contact",{
      requestId,requesterAccountId:account,
      expectedGeneration:String(requested.generation),status:"accepted"});
    const decided=await privateCall(mf,token,"get_my_contact_request",{requestId,requesterAccountId:account});
    assert.equal(decided.status,"accepted","the requester reads one request through the real consent token");
    const swapped=await (await mcpCall(mf,token,"get_my_contact_request",{requestId,requesterAccountId:accountB})).json() as {result?:{isError?:boolean}};
    assert.equal(swapped.result?.isError,true,"request IDs are requester-scoped: naming the wrong requester reads nothing");
    const deliveries:{token:string;receiverToken:string;sender:string;recipient:string;
      input:Record<string,unknown>;messageId:string}[]=[];
    async function sendMessage(index:number):Promise<void>{
      const fromA=index%2===0;
      const sender=fromA?account:accountB,recipient=fromA?accountB:account;
      const from=fromA?token:tokenB,to=fromA?tokenB:token;
      const input={recipientAccountId:recipient,contactGeneration:String(requested.generation),
        message:{parts:[{text:"test-message-"+index}]},idempotencyKey:"consent-send-"+index};
      const receipt=await privateCall(mf,from,"send_message",input);
      assert.equal(receipt.state,"pending");
      deliveries.push({token:from,receiverToken:to,sender,recipient,input,messageId:receipt.messageId});
    }
    // Leave one message in EACH direction pending across a genuine cold restart.
    await sendMessage(0);
    await sendMessage(1);
    await mf.dispose();
    mf=new Miniflare(options(instance.storage));
    instance={mf,storage:instance.storage};
    async function acknowledge(item:(typeof deliveries)[number]):Promise<void>{
      const inbox=await privateCall(mf,item.receiverToken,"list_my_inbox");
      assert.ok(inbox.items.some((x:{message?:{messageId:string;parts:unknown}})=>
        x.message?.messageId===item.messageId),
        "inbox must retain original pending message after Worker restart");
      const receipt=await privateCall(mf,item.receiverToken,"ack_message",{
        messageId:item.messageId,senderAccountId:item.sender});
      assert.equal(receipt.state,"acknowledged");
    }
    await acknowledge(deliveries[0]);
    await acknowledge(deliveries[1]);
    for(let i=2;i<6;i++){
      await sendMessage(i);
      await acknowledge(deliveries[i]);
    }
    const replayedSend=await privateCall(mf,deliveries[0].token,"send_message",deliveries[0].input);
    assert.equal(replayedSend.messageId,deliveries[0].messageId);
    assert.equal(replayedSend.state,"acknowledged","identical keyed replay returns original ACK");
    const outA=await privateCall(mf,token,"list_my_outbox");
    const outB=await privateCall(mf,tokenB,"list_my_outbox");
    assert.ok(outA.items.length>=3&&outB.items.length>=3,"both accounts retain three outgoing receipts");
    const one=await privateCall(mf,deliveries[0].token,"get_my_receipt",{messageId:deliveries[0].messageId});
    assert.equal(one.messageId,deliveries[0].messageId);
    assert.equal(one.state,"acknowledged","the sender reads one receipt through the real consent token");
    const foreign=await (await mcpCall(mf,deliveries[0].receiverToken,"get_my_receipt",{messageId:deliveries[0].messageId})).json() as {result?:{isError?:boolean}};
    assert.equal(foreign.result?.isError,true,"the recipient never reads the sender's receipt");

    // Real two-Worker Service Binding, real AS KV tokens, and the real
    // resource's authorizeOAuth source running in workerd against D1.
    await registerAtResource(mf,account);
    await registerAtResource(mf,accountB);
    const ownerA=await identify(mf,token);
    assert.equal(ownerA.status,200,"real resource must accept AS-verified account A");
    assert.deepEqual(await ownerA.json(),{accountId:account});
    const ownerB=await identify(mf,tokenB);
    assert.equal(ownerB.status,200,"a second token must never bind to account A");
    assert.deepEqual(await ownerB.json(),{accountId:accountB});
    assert.equal((await identify(mf,"not-a-valid-cloudflare-access-token")).status,401);
    await (await mf.getD1Database("ACCOUNTS","weave-resource-regression"))
      .prepare("DELETE FROM grants WHERE account_id=?").bind(accountB).run();
    assert.equal((await identify(mf,tokenB)).status,401,
      "removing the account's grant must immediately revoke private resource access");
    assert.equal((await identify(mf,token)).status,200,
      "removing B must not deny the independently owned account A");
    const revocationMetadata=await mf.dispatchFetch(issuer+"/.well-known/oauth-authorization-server");
    const {revocation_endpoint:revocationEndpoint}=await revocationMetadata.json() as {revocation_endpoint:string};
    assert.equal(new URL(revocationEndpoint).origin,issuer);
    const revoked=await mf.dispatchFetch(revocationEndpoint,{method:"POST",redirect:"manual",
      headers:{"Content-Type":"application/x-www-form-urlencoded"},
      body:new URLSearchParams({token,client_id:clientId}).toString()});
    assert.equal(revoked.status,200,"the real AS must accept its own token revocation");
    assert.equal((await identify(mf,token)).status,401,
      "token revocation must be observed at the next Service Binding lookup");
  }finally{await stop(instance);}
});

test("consent_HumanFrozenAfterSignIn_NoCodeForExistingOrNewAgent",{timeout:60_000},async()=>{
  const {mf}=shared;
  const owner=await authorizeAgent(mf,10001,"new","Before freeze");
  const humanId=await humanIdOf(mf,10001);
  await (await mailboxDb(mf)).prepare("UPDATE humans SET frozen_at=updated_at WHERE human_id=?").bind(humanId).run();
  for(const choice of [{agent:owner.accountId},{agent:"new",agentName:"After freeze"}] as Record<string,string>[]){
    const auth=authorization();
    const consent=await openConsent(mf,auth,owner.session);
    assert.doesNotMatch(consent.html,new RegExp(owner.accountId),"a frozen human's agents are not offered");
    const response=await post(mf,consent.cookie,{handle:consent.handle,decision:"approve",...choice});
    assert.equal(response.status,choice.agent==="new"?403:400);
    assert.equal(response.headers.get("location"),null,"no code for a frozen human");
    if(choice.agent==="new")assert.match(await response.text(),/This GitHub identity is frozen; contact the operator/);
  }
  assert.equal(await grantsFor(mf,owner.accountId),1,"no grant after the freeze");
  assert.deepEqual(await agentsOf(mf,humanId),[owner.accountId],"no agent created after the freeze");
});


test("consent_Approved_TokenCarriesGrantId",{timeout:60_000},async()=>{
  const {mf}=shared;
  const {token,accountId}=await authorizeAgent(mf,12001,"new","Grant mirror");
  const humanId=await humanIdOf(mf,12001);
  const rows=await clientGrants(mf,accountId);
  assert.equal(rows.length,1,"exactly one mirrored grant per consent");
  const [row]=rows;
  assert.deepEqual({human_id:row.human_id,client_id:row.client_id,revoked_at:row.revoked_at},
    {human_id:humanId,client_id:clientId,revoked_at:null});
  assert.match(row.grant_id,/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.deepEqual(await propsOf(mf,token),{accountId,humanId,grantId:row.grant_id});
});

test("consent_RecordGrantFails_503NoCode",{timeout:60_000},async()=>{
  // Read-only recovery still lists and checks owned agents, but refuses the grant write.
  const instance=await start({},{RECOVERY_READ_ONLY:{type:"text",value:"true"}});
  try{
    const {mf}=instance,db=await mailboxDb(mf);
    const humanId=randomUUID(),accountId=randomUUID(),at=(BigInt(Date.now())*10000n).toString();
    await db.batch([
      db.prepare("INSERT INTO humans(human_id,provider,subject,provider_created_at,display_login,created_at,updated_at) VALUES(?,'github','13001','2011-01-25T18:44:36Z','human13001',CAST(? AS INTEGER),CAST(? AS INTEGER))").bind(humanId,at,at),
      db.prepare("INSERT INTO accounts(account_id,human_id,display_name,created_at,updated_at) VALUES(?,?,'Existing',CAST(? AS INTEGER),CAST(? AS INTEGER))").bind(accountId,humanId,at,at)
    ]);
    const session="__Host-weave_human="+await signedCookieValue(sessionKey,"human-session",
      {humanId,login:"human13001",expiresAt:Date.now()+600_000,authAt:Date.now()});
    const auth=authorization();
    const consent=await openConsent(mf,auth,session);
    assert.match(consent.html,new RegExp(accountId));
    const response=await post(mf,consent.cookie,{handle:consent.handle,decision:"approve",agent:accountId});
    assert.equal(response.status,503);
    assert.equal(response.headers.get("location"),null,"no authorization code without a mirrored grant");
    assert.equal(await grantsFor(mf,accountId),0,"the AS must not complete the authorization");
    assert.equal(await db.prepare("SELECT count(*) n FROM client_grants").first("n"),0);
  }finally{await stop(instance);}
});

test("consent_ReadOnlyRecoveryNewAgent_Returns503WithoutCode",{timeout:60_000},async()=>{
  // Read-only recovery refuses to create an agent; the page says so and no code is issued.
  const instance=await start({},{RECOVERY_READ_ONLY:{type:"text",value:"true"}});
  try{
    const {mf}=instance,db=await mailboxDb(mf);
    const humanId=randomUUID(),at=(BigInt(Date.now())*10000n).toString();
    await db.prepare("INSERT INTO humans(human_id,provider,subject,provider_created_at,display_login,created_at,updated_at) VALUES(?,'github','13101','2011-01-25T18:44:36Z','human13101',CAST(? AS INTEGER),CAST(? AS INTEGER))").bind(humanId,at,at).run();
    const session="__Host-weave_human="+await signedCookieValue(sessionKey,"human-session",
      {humanId,login:"human13101",expiresAt:Date.now()+600_000,authAt:Date.now()});
    const auth=authorization();
    const consent=await openConsent(mf,auth,session);
    const response=await post(mf,consent.cookie,{handle:consent.handle,decision:"approve",agent:"new",agentName:"Blocked"});
    assert.equal(response.status,503);
    assert.equal(response.headers.get("location"),null,"no authorization code without an agent");
    assert.match(await response.text(),/New agents cannot be created right now/);
    assert.equal(await db.prepare("SELECT count(*) n FROM accounts WHERE human_id=?").bind(humanId).first("n"),0);
    assert.equal(await db.prepare("SELECT count(*) n FROM client_grants").first("n"),0);
  }finally{await stop(instance);}
});

test("refresh_KeepsGrantId_RevokedRefreshedToken401",{timeout:60_000},async()=>{
  const {mf}=shared;
  const auth=authorization();
  const consent=await openConsent(mf,auth,await signIn(mf,auth,14001));
  const first=await exchangeTokens(mf,codeFrom(await post(mf,consent.cookie,
    {handle:consent.handle,decision:"approve",agent:"new",agentName:"Refreshing"}),auth),auth);
  const accountId=await profileId(mf,first.access_token);
  const [row]=await clientGrants(mf,accountId);
  const refreshed=await tokenRequest(mf,{grant_type:"refresh_token",refresh_token:first.refresh_token});
  assert.notEqual(refreshed.access_token,first.access_token);
  // workers-oauth-provider 1.2.4 without a tokenExchangeCallback gives refreshed tokens the grant's own props.
  assert.deepEqual(await propsOf(mf,refreshed.access_token),await propsOf(mf,first.access_token));
  assert.equal((await propsOf(mf,refreshed.access_token)).grantId,row.grant_id);
  assert.equal(await profileId(mf,refreshed.access_token),accountId);
  // The owner revokes the mirrored grant; the AS-side tokens and refresh token stay valid at the AS.
  await (await mailboxDb(mf)).prepare("UPDATE client_grants SET revoked_at=created_at WHERE grant_id=?").bind(row.grant_id).run();
  const again=await tokenRequest(mf,{grant_type:"refresh_token",refresh_token:refreshed.refresh_token});
  for(const token of [first.access_token,refreshed.access_token,again.access_token]){
    const denied=await mcpCall(mf,token,"get_my_profile");
    assert.equal(denied.status,401,"a revoked grant refuses every token derived from it");
    assert.match(denied.headers.get("WWW-Authenticate")??"",/error="invalid_token"/);
  }
});

test("consent_ChangedHumanSessionAfterDisplay_CannotApproveAsAnotherHuman",{timeout:60_000},async()=>{
  // A consent page describes one signed-in human and their agents. A different
  // valid human session in the same browser must not authorize that handle.
  const {mf}=shared;
  const auth=authorization();
  const original=await signIn(mf,auth,23001);
  const consent=await openConsent(mf,auth,original);
  assert.match(consent.html,/Signed in as @human23001/);
  const replacement=await signIn(mf,authorization(),23002);
  assert.notEqual(original,replacement);
  const switchedCookies=consent.cookie.replace(original,replacement);
  assert.notEqual(switchedCookies,consent.cookie);
  const response=await post(mf,switchedCookies,{
    handle:consent.handle,decision:"approve",agent:"new",agentName:"Unexpected agent"
  });
  assert.equal(response.status,400,
    "a consent displayed to human A must not grant a new agent to human B");
  assert.equal(response.headers.get("location"),null,"no authorization code may be issued");
  assert.deepEqual(await agentsOf(mf,await humanIdOf(mf,23001)),[]);
  assert.deepEqual(await agentsOf(mf,await humanIdOf(mf,23002)),[],
    "a switched session must not create an agent for a different human");
});

test("consent_ChangedHumanSessionAfterDisplay_CannotDenyAnotherHumansConsent",{timeout:60_000},async()=>{
  // Consent belongs to the human shown on its page, for both allow and deny.
  // Retaining the SDK browser cookie must not let a different signed-in human
  // invalidate the owner's still-pending consent.
  const {mf}=shared;
  const auth=authorization();
  const original=await signIn(mf,auth,24001);
  const consent=await openConsent(mf,auth,original);
  assert.match(consent.html,/Signed in as @human24001/);
  const replacement=await signIn(mf,authorization(),24002);
  const switchedCookies=consent.cookie.replace(original,replacement);
  assert.notEqual(switchedCookies,consent.cookie);
  const foreign=await post(mf,switchedCookies,{handle:consent.handle,decision:"deny"});
  assert.equal(foreign.status,400,"a different human must not deny the owner's pending consent");
  assert.equal(foreign.headers.get("location"),null,"no client redirect from a foreign denial");
  assert.equal(await nonceStatus(mf,consent.handle),200,
    "a foreign denial must not burn the original owner's one-time consent");
  // The original person can still deny their own consent.
  const owner=await post(mf,consent.cookie,{handle:consent.handle,decision:"deny"});
  assert.equal(owner.status,302);
  assert.equal(new URL(owner.headers.get("location")!).searchParams.get("error"),"access_denied");
  assert.equal(await nonceStatus(mf,consent.handle),404);
});
