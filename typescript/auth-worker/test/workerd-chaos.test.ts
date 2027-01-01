import assert from "node:assert/strict";
import {createHash,randomBytes,randomUUID} from "node:crypto";
import {readFileSync} from "node:fs";
import {mkdtemp,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join,resolve} from "node:path";
import {test} from "node:test";
import {Miniflare} from "miniflare";
import {initializeDatabase} from "../../mailbox-worker/scripts/latest-schema.ts";

const SEED=Number.parseInt(process.env.WEAVE_CHAOS_SEED??"0x57ea7e01",0)>>>0;
function mulberry32(seed:number):()=>number{
  let state=seed>>>0;
  return()=>{
    state=(state+0x6d2b79f5)>>>0;
    let t=Math.imul(state^(state>>>15),1|state);
    t=(t+Math.imul(t^(t>>>7),61|t))^t;
    return((t^(t>>>14))>>>0)/4294967296;
  };
}
const ctx=(label:string)=>`[seed=0x${SEED.toString(16)}] ${label}`;

const issuer="https://auth.weave.example";
const resource="https://demo.weave-389.workers.dev/mcp";
const redirectUri="http://127.0.0.1:53621/callback";
const githubClientSecret=randomBytes(20).toString("hex");
const sessionKey=randomBytes(32).toString("base64url");
const secrets=[githubClientSecret,sessionKey];
const bundled=readFileSync(resolve("dist/index.js"),"utf8");
const mailboxBundle=readFileSync(resolve("../mailbox-worker/dist/index.js"),"utf8");

async function outbound(request:Request):Promise<Response>{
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
  return new Response("blocked",{status:502});
}

const leakPattern=/(?:at\s+[A-Za-z_$][\w$.]*\s*\(|\bSELECT\b.*\bFROM\b|mailbox_records|agent_keys|node_modules)/;
async function assertSafeAuthResponse(response:{status:number;text():Promise<string>},label:string):Promise<string>{
  assert.ok(response.status!==500&&response.status!==503,`${ctx(label)}: unexpected ${response.status}`);
  const body=await response.text();
  for(const secret of secrets)assert.ok(!body.includes(secret),`${ctx(label)}: leaked secret material`);
  assert.ok(!leakPattern.test(body),`${ctx(label)}: leaked internal detail: ${body.slice(0,120)}`);
  return body;
}

async function withWorkers(run:(mf:Miniflare)=>Promise<void>,perIp=5){
  const storage=await mkdtemp(join(tmpdir(),"weave-auth-chaos-"));
  const common={compatibilityDate:"2026-10-13",compatibilityFlags:["nodejs_compat","global_fetch_strictly_public"]};
  const mf=new Miniflare({
    resourcePersistencePath:storage,cf:false,
    workers:[{
      dev:{outboundService:{type:"fetcher",handler:outbound}},
      config:{
        name:"weave-auth-chaos",...common,
        manifest:{mainModule:"index.js",modules:{"index.js":{type:"esm",contents:bundled}}},
        env:{
          OAUTH_KV:{type:"kv"},
          CONSENT_NONCES:{type:"durable-object",worker:"weave-auth-chaos",exportName:"ConsentNonce"},
          OAUTH_ISSUER:{type:"text",value:issuer},
          OAUTH_RESOURCE:{type:"text",value:resource},
          GITHUB_CLIENT_ID:{type:"text",value:"Iv1.test-client-id"},
          GITHUB_CLIENT_SECRET:{type:"text",value:githubClientSecret},
          HUMAN_SESSION_KEY:{type:"text",value:sessionKey},
          MAILBOX:{type:"worker",worker:"weave-mailbox-chaos",exportName:"HumanDirectory"},
          REGISTRATION_LIMITER:{type:"rate-limit",namespace:"weave-chaos-reg",simple:{limit:perIp,period:60}}
        },
        exports:{ConsentNonce:{type:"durable-object",storage:"sqlite"}}
      }
    },{
      config:{
        name:"weave-mailbox-chaos",...common,
        manifest:{mainModule:"mailbox.js",modules:{"mailbox.js":{type:"esm",contents:mailboxBundle}}},
        env:{
          AUTH_SERVER:{type:"worker",worker:"weave-auth-chaos"},
          db:{type:"d1"},
          OAUTH_ISSUER:{type:"text",value:issuer},
          OAUTH_RESOURCE:{type:"text",value:resource}
        }
      }
    }]
  } as ConstructorParameters<typeof Miniflare>[0]);
  try{
    await initializeDatabase(await mf.getD1Database("db","weave-mailbox-chaos"),BigInt(Date.now())*10000n);
    await run(mf);
  }finally{
    await mf.dispose();
    await rm(storage,{recursive:true,force:true});
  }
}

type ChaosBody=string|Uint8Array<ArrayBuffer>;
const register=(mf:Miniflare,ip:string,body:ChaosBody,contentType="application/json")=>
  mf.dispatchFetch(issuer+"/register",{method:"POST",headers:{"Content-Type":contentType,"CF-Connecting-IP":ip},body});
const validRegBody=(clientName="ChaosClient")=>JSON.stringify({
  client_name:clientName,redirect_uris:[redirectUri],token_endpoint_auth_method:"none",
  grant_types:["authorization_code","refresh_token"],response_types:["code"]
});
const cookiePairs=(headers:{getSetCookie():string[]},prefix:string)=>
  headers.getSetCookie().filter(x=>x.startsWith(prefix)).map(x=>x.split(";")[0]);
const decodeHtml=(value:string)=>value
  .replace(/&#(\d+);/g,(_,n)=>String.fromCharCode(Number(n)))
  .replaceAll("&quot;",'"').replaceAll("&#39;","'").replaceAll("&lt;","<").replaceAll("&gt;",">").replaceAll("&amp;","&");

test("workerd /register chaos and concurrent per-IP burst fail closed without 5xx or leaks",{timeout:60_000},async()=>{
  await withWorkers(async mf=>{
    const rng=mulberry32(SEED^0x5555);
    const deep='{"a":'+"[".repeat(40)+"0"+"]".repeat(40)+"}";
    const curated:Array<[string,ChaosBody,string]>=[
      ["not-json","{broken","application/json"],
      ["null","null","application/json"],
      ["array","[]","application/json"],
      ["depth-40",deep,"application/json"],
      ["oversized","x".repeat(20_000),"application/json"],
      ["wrong-ct",validRegBody(),"text/plain"],
      ["proto",'{"__proto__":{"polluted":true},"redirect_uris":["http://127.0.0.1:53621/cb"]}',"application/json"],
      ["js-redirect",JSON.stringify({redirect_uris:["javascript:alert(1)"]}),"application/json"],
      ["data-redirect",JSON.stringify({redirect_uris:["data:text/html,<script>1</script>"]}),"application/json"],
      ["http-remote-redirect",JSON.stringify({redirect_uris:["http://evil.example/cb"]}),"application/json"],
    ];
    for(let i=0;i<curated.length;i++){
      const [label,body,ct]=curated[i]!;
      const r=await register(mf,`198.51.100.${i+1}`,body,ct);
      await assertSafeAuthResponse(r,`register/${label}`);
      // @cloudflare/workers-oauth-provider parses valid JSON regardless of Content-Type and ignores unknown fields (including __proto__).
      const allowed=label==="wrong-ct"||label==="proto"?[201,400,415]:[400,401,413,415,429];
      assert.ok(allowed.includes(r.status),`${ctx(`register/${label}`)}: expected ${allowed.join("/")}, got ${r.status}`);
    }
    assert.equal(({} as Record<string,unknown>).polluted,undefined,ctx("Object.prototype polluted"));

    // 20 seeded random garbage payloads.
    for(let i=0;i<20;i++){
      const bytes=new Uint8Array(1+Math.floor(rng()*96));
      for(let j=0;j<bytes.length;j++)bytes[j]=Math.floor(rng()*256);
      const r=await register(mf,`198.51.100.${20+i}`,bytes,"application/json");
      await assertSafeAuthResponse(r,`register/rand-${i}`);
      assert.ok(r.status>=400&&r.status<500,`${ctx(`register/rand-${i}`)}: expected 4xx, got ${r.status}`);
    }

    // Concurrent burst of 8 valid registrations from one IP under perIp=5.
    const burst=await Promise.all(Array.from({length:8},()=>register(mf,"203.0.113.50",validRegBody('<script>x</script>\u202e'))));
    const statuses=burst.map(r=>r.status);
    for(let i=0;i<burst.length;i++)await assertSafeAuthResponse(burst[i]!,`register/burst-${i}`);
    assert.ok(statuses.includes(201),`${ctx("burst")}: expected some 201s, got ${statuses.join(",")}`);
    assert.ok(statuses.includes(429),`${ctx("burst")}: expected 429 once limit reached, got ${statuses.join(",")}`);

    // Different IP still succeeds cleanly.
    const other=await register(mf,"203.0.113.51",validRegBody("OtherIp"));
    await assertSafeAuthResponse(other,"register/other-ip");
    assert.equal(other.status,201);
  },5);
});

test("workerd /authorize, /callback, /token, /account chaos rejects hostile inputs cleanly",{timeout:60_000},async()=>{
  await withWorkers(async mf=>{
    const xss='<script>alert(1)</script>';
    const getCases=[
      issuer+"/authorize",
      issuer+"/authorize?response_type=code&client_id="+encodeURIComponent(xss)+"&redirect_uri="+encodeURIComponent("javascript:alert(1)"),
      issuer+"/authorize?response_type=code&client_id=unknown-client&redirect_uri="+encodeURIComponent(redirectUri),
      issuer+"/login/github/callback",
      issuer+"/login/github/callback?code=gh-1&state="+encodeURIComponent(xss),
    ];
    for(let i=0;i<getCases.length;i++){
      const r=await mf.dispatchFetch(getCases[i]!,{redirect:"manual"});
      const body=await assertSafeAuthResponse(r,`get/${i}`);
      assert.ok(!body.includes("<script>"),`${ctx(`get/${i}`)}: raw <script> reflected`);
      assert.ok(r.status<500,`${ctx(`get/${i}`)}: expected <500, got ${r.status}`);
    }

    const metaInit=await mf.dispatchFetch(issuer+"/.well-known/oauth-authorization-server");
    assert.equal(metaInit.status,200);
    const tokenEndpoint=(await metaInit.json() as {token_endpoint:string}).token_endpoint;
    assert.ok(tokenEndpoint,ctx("expected advertised token_endpoint"));

    // Cross-origin / missing-origin / forged POST /account, /authorize, and real token_endpoint.
    const postCases:Array<[string,string,Record<string,string>,ChaosBody,number[]]>=[
      ["account-evil-origin",issuer+"/account",{Origin:"https://evil.example","Content-Type":"application/x-www-form-urlencoded"},"action=forged",[403]],
      ["account-no-origin",issuer+"/account",{"Content-Type":"application/x-www-form-urlencoded"},"action=forged",[403]],
      // Unauthenticated same-origin POST /account redirects to GitHub login before reading the form.
      ["account-dup",issuer+"/account",{Origin:issuer,"Content-Type":"application/x-www-form-urlencoded"},"action=a&action=b",[302]],
      ["account-big",issuer+"/account",{Origin:issuer,"Content-Type":"application/x-www-form-urlencoded"},"action="+"x".repeat(5000),[302]],
      ["authorize-evil-origin",issuer+"/authorize",{Origin:"https://evil.example","Content-Type":"application/x-www-form-urlencoded"},"decision=approve",[400,401,403]],
      ["token-bad-grant",tokenEndpoint,{"Content-Type":"application/x-www-form-urlencoded"},"grant_type=invalid",[400,401]],
      ["token-missing-verifier",tokenEndpoint,{"Content-Type":"application/x-www-form-urlencoded"},"grant_type=authorization_code&code=bad",[400,401]],
      ["token-wrong-ct",tokenEndpoint,{"Content-Type":"text/plain"},"grant_type=authorization_code",[400,401,415]],
      ["token-bad-utf8",tokenEndpoint,{"Content-Type":"application/x-www-form-urlencoded"},new Uint8Array([0xff,0xfe,0x80]),[400,401]],
    ];
    for(const [label,url,headers,body,allowed] of postCases){
      const r=await mf.dispatchFetch(url,{method:"POST",headers,body,redirect:"manual"});
      await assertSafeAuthResponse(r,label);
      assert.ok(allowed.includes(r.status),`${ctx(label)}: expected ${allowed.join("/")}, got ${r.status}`);
    }

    // Post-storm health check.
    const meta=await mf.dispatchFetch(issuer+"/.well-known/oauth-authorization-server");
    assert.equal(meta.status,200);
    assert.equal((await meta.json() as {issuer?:string}).issuer,issuer);
  });
});

test("workerd ConsentNonce DO blocks concurrent parallel replay of one consent form",{timeout:60_000},async()=>{
  await withWorkers(async mf=>{
    const reg=await register(mf,"203.0.113.70",validRegBody("ReplayClient"));
    assert.equal(reg.status,201);
    const client=await reg.json() as {client_id:string};

    const verifier=randomBytes(32).toString("base64url");
    const authUrl=new URL(issuer+"/authorize");
    for(const [k,v] of Object.entries({
      response_type:"code",client_id:client.client_id,redirect_uri:redirectUri,
      scope:"weave:messages.send",state:"st-"+randomUUID(),resource,
      code_challenge:createHash("sha256").update(verifier).digest("base64url"),code_challenge_method:"S256"
    }))authUrl.searchParams.set(k,v);

    const begin=await mf.dispatchFetch(authUrl.href,{redirect:"manual"});
    assert.equal(begin.status,302);
    const github=new URL(begin.headers.get("location")!);
    const [login]=cookiePairs(begin.headers,"__Host-weave_login=");
    const back=await mf.dispatchFetch(issuer+"/login/github/callback?"+new URLSearchParams(
      {code:"gh-42",state:github.searchParams.get("state")!}),{redirect:"manual",headers:{Cookie:login!}});
    const [session]=cookiePairs(back.headers,"__Host-weave_human=");
    assert.ok(session);

    const page=await mf.dispatchFetch(authUrl.href,{redirect:"manual",headers:{Cookie:session!}});
    assert.equal(page.status,200);
    const html=await page.text();
    const formMatch=/<form[^>]*method="post"[^>]*>([\s\S]*?)<\/form>/i.exec(html);
    assert.ok(formMatch,ctx("expected consent POST form"));
    const fields=new URLSearchParams();
    for(const input of formMatch[1]!.matchAll(/<input[^>]*>/gi)){
      const tag=input[0];
      const name=/name="([^"]+)"/i.exec(tag)?.[1];
      const value=/value="([^"]*)"/i.exec(tag)?.[1]??"";
      if(name)fields.append(name,decodeHtml(value));
    }
    const buttonName=/<button[^>]*name="([^"]+)"[^>]*value="([^"]*)"/i.exec(formMatch[1]!);
    if(buttonName)fields.append(buttonName[1]!,decodeHtml(buttonName[2]!));
    const formAction=/action="([^"]+)"/i.exec(formMatch[0])?.[1];
    const postUrl=formAction?new URL(decodeHtml(formAction),issuer).href:authUrl.href;
    const body=fields.toString();

    const replay=await Promise.all(Array.from({length:5},()=>
      mf.dispatchFetch(postUrl,{
        method:"POST",redirect:"manual",
        headers:{Origin:issuer,Cookie:session!,"Content-Type":"application/x-www-form-urlencoded"},
        body
      })
    ));
    let granted=0;
    for(let i=0;i<replay.length;i++){
      const r=replay[i]!;
      assert.ok(r.status!==500&&r.status!==503,`${ctx(`replay-${i}`)}: unexpected ${r.status}`);
      if(r.status===302&&(r.headers.get("location")??"").includes("code="))granted++;
    }
    assert.ok(granted<=1,`${ctx("consent replay")}: expected at most 1 code grant, got ${granted}`);
  });
});
