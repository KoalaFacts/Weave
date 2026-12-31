import assert from "node:assert/strict";
import {randomBytes,randomUUID} from "node:crypto";
import {test} from "node:test";
import type {OwnerOverview} from "../../mailbox-worker/src/accounts/owner-actions.ts";
import {ownerClientName} from "../src/client-name.ts";
import {signedCookieValue,verifiedCookieValue,type HumanSession} from "../src/human-session.ts";
import {ownerActionToken,readOwnerAction} from "../src/owner-forms.ts";
import {ownerPage} from "../src/owner-page.ts";
import {allowedGithubSubjects} from "../src/trial-allowlist.ts";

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
const key=()=>randomBytes(32).toString("base64url");
const now=1_800_000_000_000;
const human:HumanSession={humanId:randomUUID(),login:"alice",expiresAt:now+3_600_000,authAt:now};

test("ownerClientName strips controls/bidi/invisible chars and bounds length",()=>{
  assert.equal(ownerClientName(""),null);
  assert.equal(ownerClientName("   \t\n  "),null);
  assert.equal(ownerClientName("\u200b\u202e\ufeff"),"???");
  assert.equal(ownerClientName("safe\u0000\u001f\u202eadmin"),"safe???admin");
  const over=[..."🚀".repeat(200)].join("");
  const capped=ownerClientName(over);
  assert.ok(capped!==null&&[...capped].length===128,ctx("emoji cap"));
  const xss=ownerClientName('<script>alert(1)</script>\u202e');
  assert.ok(xss!==null&&xss.includes("?")&&!xss.includes("\u202e"),ctx("xss bidi stripped"));
});

test("allowedGithubSubjects fails closed to undefined on every malformed allowlist",()=>{
  assert.equal(allowedGithubSubjects(undefined),null);
  assert.equal(allowedGithubSubjects(""),null);
  assert.deepEqual([...allowedGithubSubjects("123,456")!],["123","456"]);

  const malformed:unknown[]=[
    "0",
    "-1",
    "0123",
    "abc",
    "123,123",
    "123, 456",
    "1,2,3,4,5,6,7,8,9,10,11",
    String(Number.MAX_SAFE_INTEGER+1),
    "1".repeat(181),
    "123,",
    ",123",
    123,
    ["123"],
    null,
    {},
  ];
  for(const bad of malformed){
    assert.equal(allowedGithubSubjects(bad),undefined,ctx(`allowlist must fail closed: ${String(bad)}`));
  }
});

test("readOwnerAction and verifiedCookieValue reject tampered, expired, cross-human, and hostile forms",async()=>{
  const signingKey=key();
  const valid=await ownerActionToken(signingKey,human.humanId,{kind:"revoke-grant",grantId:randomUUID()},now);
  const rng=mulberry32(SEED^0x4444);

  const postForm=(body:BodyInit,ct="application/x-www-form-urlencoded")=>
    new Request("https://auth.example/account",{method:"POST",headers:{"Content-Type":ct},body});

  // Cross-human token refused.
  const otherHuman:HumanSession={...human,humanId:randomUUID()};
  assert.equal(await readOwnerAction(signingKey,postForm(`action=${encodeURIComponent(valid)}`),otherHuman,now),null,ctx("cross-human"));

  // Expired token returns "expired".
  assert.equal(await readOwnerAction(signingKey,postForm(`action=${encodeURIComponent(valid)}`),human,now+600_001),"expired",ctx("expired"));

  // Wrong purpose signature refused.
  const wrongPurpose=await signedCookieValue(signingKey,"human-session",{kind:"revoke-grant",grantId:randomUUID(),humanId:human.humanId,expiresAt:now+10_000});
  assert.equal(await readOwnerAction(signingKey,postForm(`action=${encodeURIComponent(wrongPurpose)}`),human,now),null,ctx("wrong-purpose"));

  // Extra field & prototype-pollution field in signed payload refused.
  const extraField=await signedCookieValue(signingKey,"owner-action",{kind:"revoke-grant",grantId:randomUUID(),extra:"x",humanId:human.humanId,expiresAt:now+10_000});
  assert.equal(await readOwnerAction(signingKey,postForm(`action=${encodeURIComponent(extraField)}`),human,now),null,ctx("extra-field"));

  // Hostile form wrappers.
  assert.equal(await readOwnerAction(signingKey,postForm(`action=${encodeURIComponent(valid)}&action=dup`),human,now),null,ctx("duplicate-field"));
  assert.equal(await readOwnerAction(signingKey,postForm(`action=${"a".repeat(4097)}`),human,now),null,ctx("oversized-form"));
  assert.equal(await readOwnerAction(signingKey,postForm(`action=${encodeURIComponent(valid)}`,"text/plain"),human,now),null,ctx("wrong-ct"));

  // 30 seeded bit-flips against verifiedCookieValue.
  const alphabet="ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_.";
  for(let i=0;i<30;i++){
    const chars=valid.split("");
    const pos=Math.floor(rng()*chars.length);
    chars[pos]=alphabet[Math.floor(rng()*alphabet.length)]!;
    const mutated=chars.join("");
    if(mutated===valid)continue;
    assert.equal(await verifiedCookieValue(signingKey,"owner-action",mutated),null,ctx(`cookie-flip-${i}`));
  }
});

test("ownerPage escapes XSS across agent, address, client, and query result inputs",async()=>{
  const xss='<script>alert(1)</script><img src=x onerror=alert(2)>';
  const overview:OwnerOverview={
    frozen:false,
    bindingRequests:[{requestId:randomUUID(),agentId:randomUUID(),displayName:xss,requestingKid:key(),liveKeys:[],keysDigest:key(),createdAt:new Date(now).toISOString(),expiresAt:new Date(now+60_000).toISOString()}],
    agents:[{agentId:randomUUID(),displayName:xss,keys:[{kid:key(),label:xss,createdAt:new Date(now).toISOString(),lastUsedAt:null,coolingUntil:null}],keyRequests:[],grants:[{grantId:randomUUID(),clientId:xss,clientName:xss,createdAt:new Date(now).toISOString()}],addresses:[{addressId:randomUUID(),label:xss,isPublic:true,hasAgentCard:false,createdAt:new Date(now).toISOString()}]}],
    nextAgents:null,revokedGrants:[],ownerGrants:[],revokedOwnerGrantIds:[],
  };
  const response=ownerPage(overview,human,new Map(),xss,now);
  assert.equal(response.status,200);
  const csp=response.headers.get("content-security-policy")??"";
  assert.ok(csp.includes("default-src 'none'")&&csp.includes("frame-ancestors 'none'"),ctx("CSP headers"));
  const body=await response.text();
  assert.ok(!body.includes("<script>")&&!body.includes("<img"),ctx("raw XSS leaked into ownerPage HTML"));
  assert.ok(body.includes("&#60;script&#62;alert(1)&#60;/script&#62;&#60;img src=x onerror=alert(2)&#62;"),ctx("XSS payload must be HTML-escaped as text"));
});
