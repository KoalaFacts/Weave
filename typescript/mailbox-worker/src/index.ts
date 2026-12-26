import { a2aSendMessage } from './a2a-endpoint.ts';
import { a2aGovernedAction } from './a2a-actions.ts';
import { pushWakes } from './a2a-push.ts';
import { WorkerEntrypoint } from 'cloudflare:workers';
import { createOwnedAgent, humanHasAgent, listHumanAgents, signInHuman, type CreateAgentResult, type SignInResult, type HumanSignIn, type AgentPage } from './humans.ts';
import { demo, connect } from './demo';
import { agentStart } from './agent-start';
import { registry } from './registry';
import openapi from './openapi.json';
import { publicReadRate } from './public-rate';
import { remoteMcp } from './remote-mcp';
import { oauthConfiguration, protectedResourceMetadata } from './remote-oauth';
import { demoOAuthClientId, demoOAuthClientMetadata } from './oauth-client-metadata';
import { oauthPrivateAccess } from './remote-private';
import { directory, directoryAgentCard, mutateAddress, ownedAddresses } from './addresses';
import { checkAgentCard, publishAgentCard } from './agent-cards.ts';
import { sweep } from './cleanup';
import { budgetDatabase } from './budget';
import { stream, type Context } from './stream';
import { registerAgent } from './accounts';
import { authenticateAgent, issueAgentToken } from './agent-tokens.ts';
import { addAgentKey, listAgentKeys, revokeAgentKey } from './agent-keys.ts';
import { cancelBindingRequest, createBindingRequest, getBindingRequest } from './binding-requests.ts';
import { recoverAgentKey } from './recovery-codes.ts';
import { beforeParameter, executeExternalAction, findExternalActionByKey, getExternalAction, keyCaller, keyParameter, listPastExternalActions, listWaitingExternalActions, ownerActionMedia, ownerPendingAction, proposalKey, proposeExternalAction, waitingParameter, type OwnerActionPageView, type OwnerExternalAction } from './external-actions.ts';
import { sweepPublications } from './external-publications.ts';
import { getMedia, importMedia, receiveSignedUpload, sweepMedia, serveSignedMedia, uploadMedia } from './external-media.ts';
import { sweepWebhooks } from './webhook-sender.ts';
import { connectAccount, connectExternalCredential, listAgentCredentials, type ConnectAccountInput, type ConnectAccountResult, type ConnectCredentialInput, type ConnectCredentialResult } from './external-credentials.ts';
import { ownerAction, ownerOverview, type OwnerAction, type OwnerActionResult, type OwnerOverview } from './owner-actions.ts';
import { recordGrant, recordOwnerGrant, revokeGrant, type RecordGrantInput, type RecordGrantResult, type RecordOwnerGrantInput, type RecordOwnerGrantResult, type RevokeGrantInput, type RevokeGrantResult } from './client-grants.ts';
import { putCard } from './cards';
import { decide, requestContact, setBlocked } from './contacts';
import { deleteContact, ownContacts } from './contact-links';
import { atomic, committedWakes, type Env, type Wake } from './database';
import { accountNotices } from './notices.ts';
import { ack, send } from './messages';
import { read } from './reads';
import { body, fail, json, problem, stringify } from './wire';
import { validatePayload } from './protocol';

// Private Service Binding RPC for the OAuth authorization server; deliberately has no fetch route.
const scopedEnv = (env: Env): Env => ({ ...env, db: budgetDatabase(env.db) });
export class HumanDirectory extends WorkerEntrypoint<Env> {
    signIn(input: HumanSignIn): Promise<SignInResult> { return signInHuman(scopedEnv(this.env), input); }
    listAgents(humanId: string, after: string | null = null): Promise<AgentPage> { return listHumanAgents(scopedEnv(this.env), humanId, after); }
    createAgent(input: { humanId: string; displayName: string; sourceIp: string }): Promise<CreateAgentResult> { return createOwnedAgent(scopedEnv(this.env), input); }
    hasAgent(humanId: string, accountId: string): Promise<boolean> { return humanHasAgent(scopedEnv(this.env), humanId, accountId); }
    ownerOverview(humanId: string, after: string | null = null, recentBefore: string | null = null): Promise<OwnerOverview> {
        return ownerOverview(scopedEnv(this.env), humanId, after, undefined, undefined, recentBefore);
    }
    ownerAction(input: OwnerAction): Promise<OwnerActionResult> { return ownerAction(scopedEnv(this.env), input); }
    connectCredential(input: ConnectCredentialInput): Promise<ConnectCredentialResult> { return connectExternalCredential(scopedEnv(this.env), input); }
    connectAccount(input: ConnectAccountInput): Promise<ConnectAccountResult> { return connectAccount(scopedEnv(this.env), input); }
    ownerPendingAction(humanId: string, actionId: string): Promise<OwnerActionPageView> { return ownerPendingAction(scopedEnv(this.env), humanId, actionId); }
    ownerActionMedia(humanId: string, actionId: string, mediaId: string): Promise<{contentType: string; body: ReadableStream} | null> { return ownerActionMedia(scopedEnv(this.env), humanId, actionId, mediaId); }
    recordGrant(input: RecordGrantInput): Promise<RecordGrantResult> { return recordGrant(scopedEnv(this.env), input); }
    revokeGrant(input: RevokeGrantInput): Promise<RevokeGrantResult> { return revokeGrant(scopedEnv(this.env), input); }
    recordOwnerGrant(input: RecordOwnerGrantInput): Promise<RecordOwnerGrantResult> { return recordOwnerGrant(scopedEnv(this.env), input); }
}

export default {
    async scheduled(_event: unknown, env: Env): Promise<void> {
        if(env.MAINTENANCE_MODE==='true'||env.RECOVERY_READ_ONLY==='true')return;
        await sweep({...env,db:budgetDatabase(env.db)},true);
        // Reads only: asks providers how tracked posts turned out.
        await sweepPublications({...env,db:budgetDatabase(env.db)});
        await sweepMedia({...env,db:budgetDatabase(env.db)});
        // Sends queued app webhook deliveries; never changes an external action.
        // Budgets each of its two phases itself.
        await sweepWebhooks(env);
    },
    async fetch(request: Request, env: Env, context: Context): Promise<Response> {
        // New inbox messages committed while answering are announced to their recipients' A2A endpoints afterwards (R3-1).
        const wakes: Wake[] = [];
        const response = await committedWakes.run(wakes, () => handle(request, env, context));
        if (wakes.length) context?.waitUntil(pushWakes(scopedEnv(env), wakes, new URL(request.url).origin));
        return response;
    }
};
async function handle(request: Request, env: Env, context: Context): Promise<Response> {
        env = {...env,db:budgetDatabase(env.db)};
        try {
            const url = new URL(request.url), method = request.method;
            if (url.protocol !== 'https:' && !['localhost','127.0.0.1','[::1]'].includes(url.hostname)) fail(400,'invalid');
            if (method === 'GET' && url.pathname === '/') return demo();
            if (method === 'GET' && url.pathname === '/connect') return connect();
            if (method === 'GET' && url.pathname === '/agent-start.md') return agentStart();
            if (method === 'GET' && url.pathname === '/registry') return registry();
            if (method === 'GET' && url.pathname === '/openapi.json') return new Response(openapi,{headers:{'Content-Type':'application/json','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'}});
            // Public Client ID Metadata Document for the first-party demo PKCE
            // acceptance client. No agent token, account, cookie or OAuth
            // bearer is accepted here. Never reflect an arbitrary Host value.
            if (url.pathname === '/oauth-client-metadata.json') {
                if (method !== 'GET' || url.href !== demoOAuthClientId) fail(404,'unavailable');
                return demoOAuthClientMetadata();
            }
            if(env.MAINTENANCE_MODE==='true')fail(503,'maintenance',30);
            // Protected-resource discovery is an opt-in integration with an
            // external OAuth 2.1 authorization server. Missing/partial config
            // cannot silently enable a shared or anonymous account.
            if(method==='GET'&&(url.pathname==='/.well-known/oauth-protected-resource/mcp'||
                url.pathname==='/.well-known/oauth-protected-resource')){
                let cfg;try{cfg=oauthConfiguration(env,request.url);}catch{fail(503,'storage');}
                if(!cfg)fail(404,'unavailable');
                return protectedResourceMetadata(cfg);
            }

            if(url.pathname==='/mcp'){
                const cfg=(()=>{try{return oauthConfiguration(env,request.url);}catch{fail(503,'storage');}})();
                return await remoteMcp(request,async target=>{
                    try {
                        if(env.RECOVERY_READ_ONLY!=='true')await publicReadRate(env,request);
                        return json(await atomic(env.db,tx=>directory(tx,target)));
                    } catch(error) { return problem(error); }
                },cfg&&env.RECOVERY_READ_ONLY!=='true'?oauthPrivateAccess(env,url.origin,cfg,request):undefined);
            }
            // Key self-registration; registerAgent applies the read-only recovery gate to new keys itself.
            if (method === 'POST' && url.pathname === '/v1/accounts') return json(await registerAgent(env,request,await body(request)));
            if(env.RECOVERY_READ_ONLY==='true'&&(method!=='GET'||url.pathname==='/v1/inbox/events'))fail(503,'maintenance',30);
            if (method === 'POST' && url.pathname === '/v1/token') return await issueAgentToken(env,request);
            // Owner recovery authenticates with the owner-issued code plus the new key's DPoP proof; the agent may have no usable key.
            if (method === 'POST' && url.pathname === '/v1/key-requests') return json(await recoverAgentKey(env,request,await body(request)));
            if(env.RECOVERY_READ_ONLY!=='true'&&method==='GET'&&['/v1/directory','/v1/directory/address','/v1/contacts/cards','/v1/contacts/card'].includes(url.pathname))await publicReadRate(env,request);
            // The Agent Card is public, anonymous and agent-declared; it is served as stored, never as verified.
            const cardRoute = method === 'GET' ? /^\/v1\/directory\/address\/([^/]+)\/agent-card\.json$/.exec(url.pathname) : null;
            if (cardRoute) {
                if (env.RECOVERY_READ_ONLY!=='true') await publicReadRate(env,request);
                const card = await atomic(env.db,tx => directoryAgentCard(tx,cardRoute[1]));
                return new Response(stringify(card),{headers:{'Content-Type':'application/json','Cache-Control':'no-store','Pragma':'no-cache','X-Content-Type-Options':'nosniff'}});
            }
            // Signed, short-lived media for a provider fetching an approved action's file; no agent credential is involved.
            // A signed PUT is an upload URL minted for an OAuth-connected agent; the signature carries its authority.
            const signedMedia = method === 'GET' || method === 'PUT' ? /^\/v1\/external-media\/([0-9a-f-]{36})\/content$/.exec(url.pathname) : null;
            if (signedMedia) return method === 'GET' ? await serveSignedMedia(env,signedMedia[1],url,Date.now())
                : json(await receiveSignedUpload(env,signedMedia[1],url,request,Date.now()));
            const account = await authenticateAgent(env,request);
            if (method === 'GET' && ['/v1/directory','/v1/directory/address'].includes(url.pathname)) return json(await atomic(env.db,tx => directory(tx,url)));
            if (method === 'GET' && ['/v1/contacts/cards','/v1/contacts/card'].includes(url.pathname)) return json(await atomic(env.db,tx => read(tx,url,account?.accountId ?? null)));
            if (!account) fail(401,'unauthenticated');
            // A2A v1.0 extension for governed actions: propose an external action, or read or execute one of the caller's own.
            if (url.pathname === '/a2a/actions') { if (method !== 'POST') fail(404,'unavailable'); return await a2aGovernedAction(env,request,account); }
            // A2A v1.0 SendMessage (JSON-RPC) to a public address, from an accepted contact of its owner.
            const a2aRoute = /^\/a2a\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/.exec(url.pathname);
            if (a2aRoute) { if (method !== 'POST') fail(404,'unavailable'); return await a2aSendMessage(env,request,a2aRoute[1],account.accountId); }
            if (url.pathname === '/v1/keys' || url.pathname.startsWith('/v1/keys/')) {
                if (url.pathname === '/v1/keys') {
                    if (method === 'GET') return json(await listAgentKeys(env,account.accountId));
                    if (method === 'POST') { const added = await addAgentKey(env,request,account,await body(request)); return json(added.body,added.status); }
                }
                const kid = /^\/v1\/keys\/([A-Za-z0-9_-]{43})$/.exec(url.pathname)?.[1];
                if (method === 'DELETE' && kid !== undefined) return json(await revokeAgentKey(env,account,kid));
                fail(404,'unavailable');
            }
            if (url.pathname === '/v1/binding-requests' || url.pathname.startsWith('/v1/binding-requests/')) {
                if (method === 'POST' && url.pathname === '/v1/binding-requests') return json(await createBindingRequest(env,request,account,await body(request)));
                const requestId = /^\/v1\/binding-requests\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/.exec(url.pathname)?.[1];
                if (method === 'GET' && requestId !== undefined) return json(await getBindingRequest(env,account,requestId));
                if (method === 'DELETE' && requestId !== undefined) return json(await cancelBindingRequest(env,account,requestId));
                fail(404,'unavailable');
            }
            if (url.pathname === '/v1/external-media') {
                if (method === 'PUT') return json(await uploadMedia(env,keyCaller(account),request));
                fail(404,'unavailable');
            }
            if (url.pathname === '/v1/external-media/imports') {
                if (method === 'POST') return json(await importMedia(env,keyCaller(account),await body(request)));
                fail(404,'unavailable');
            }
            const mediaRecord = /^\/v1\/external-media\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/.exec(url.pathname)?.[1];
            if (mediaRecord !== undefined) {
                if (method === 'GET') return json(await getMedia(env,keyCaller(account),mediaRecord));
                fail(404,'unavailable');
            }
            if (url.pathname === '/v1/external-credentials') {
                if (method === 'GET') return json(await listAgentCredentials(env,keyCaller(account)));
                fail(404,'unavailable');
            }
            if (url.pathname === '/v1/external-actions' || url.pathname.startsWith('/v1/external-actions/')) {
                if (method === 'GET' && url.pathname === '/v1/external-actions') { const key = keyParameter(url.searchParams); if (key !== null) return json(await findExternalActionByKey(env,keyCaller(account),key)); const waiting = waitingParameter(url.searchParams), before = beforeParameter(url.searchParams,waiting); return json(waiting ? await listWaitingExternalActions(env,keyCaller(account)) : await listPastExternalActions(env,keyCaller(account),before)); }
                if (method === 'POST' && url.pathname === '/v1/external-actions') return json(await proposeExternalAction(env,keyCaller(account),await body(request),proposalKey(request.headers.get('Idempotency-Key'),'Idempotency-Key')));
                const action = /^\/v1\/external-actions\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(\/execute)?$/.exec(url.pathname);
                if (method === 'GET' && action && !action[2]) return json(await getExternalAction(env,keyCaller(account),action[1]));
                if (method === 'POST' && action && action[2]) return json(await executeExternalAction(env,keyCaller(account),action[1]));
                fail(404,'unavailable');
            }
            if (url.pathname === '/v1/addresses' || /^\/v1\/addresses\/[^/]+$/.test(url.pathname)) {
                const id = url.pathname === '/v1/addresses' ? null : url.pathname.split('/')[3];
                if (method === 'GET') return json(await atomic(env.db,tx => ownedAddresses(tx,account.accountId,url)));
                if ((method === 'POST' && id === null) || (method === 'PUT' && id !== null)) return json(await mutateAddress(env,account.accountId,id,await body(request),url.origin));
                if (method === 'DELETE' && id !== null) return json(await mutateAddress(env,account.accountId,id,null,url.origin,true));
                fail(404,'unavailable');
            }
            const addressCard = /^\/v1\/addresses\/([^/]+)\/agent-card$/.exec(url.pathname);
            if (addressCard) {
                if (method === 'PUT') return json(await publishAgentCard(env,account.accountId,addressCard[1],checkAgentCard(await body(request))));
                if (method === 'DELETE') return json(await publishAgentCard(env,account.accountId,addressCard[1],null));
                fail(404,'unavailable');
            }
            const match = url.pathname.match(/^\/(inbox|outbox)\/([^/]+)$/);
            if (match) {
                if (decodeURIComponent(match[2]) !== account.accountId) fail(404,'unavailable');
                url.pathname = match[1] === 'outbox' && method === 'POST' ? '/v1/messages' : '/v1/'+match[1];
            }
            const owner = account.accountId;
            if(method==='GET'&&url.pathname==='/v1/contacts')return json(await atomic(env.db,tx=>ownContacts(tx,owner,url)));
            const contact=url.pathname.match(/^\/v1\/contacts\/accounts\/([^/]+)$/);
            if(method==='GET'&&contact)return json(await atomic(env.db,tx=>ownContacts(tx,owner,url,decodeURIComponent(contact[1]))));
            if(method==='DELETE'&&contact)return json(await atomic(env.db,tx=>deleteContact(tx,owner,decodeURIComponent(contact[1]))));
            if (method === 'GET' && url.pathname === '/v1/inbox/events') return await stream(env,owner,request,context);
            if (method === 'GET' && url.pathname === '/v1/inbox') return json(await atomic(env.db,async tx => {
                const page = await read(tx,url,owner);
                return {...page,notices:await accountNotices(env,tx,owner,tx.store.now)};
            }));
            if (method === 'GET') return json(await atomic(env.db,tx => read(tx,url,owner)));
            const input = await body(request);
            // Validate bounded payloads before cleanup can produce any write.
            if(input?.payload!==undefined)validatePayload(input.payload);
            if(input?.reply!==undefined&&input.reply!==null)validatePayload(input.reply);
            await sweep(env);
            return json(await atomic(env.db,async tx => {
                if (method === 'PUT' && url.pathname === '/v1/contacts/cards') return putCard(tx,owner,input);
                if (method === 'POST' && url.pathname === '/v1/contacts/requests') return requestContact(tx,owner,input);
                const decision = url.pathname.match(/^\/v1\/contacts\/requests\/([^/]+)\/decision$/);
                if (method === 'POST' && decision) return decide(tx,owner,decision[1],input);
                if (['PUT','DELETE'].includes(method) && url.pathname === '/v1/contacts/blocks') return setBlocked(tx,owner,input,method === 'PUT');
                if (method === 'POST' && url.pathname === '/v1/messages') return send(tx,owner,input);
                const acknowledge = url.pathname.match(/^\/v1\/inbox\/([^/]+)\/ack$/);
                if (method === 'POST' && acknowledge) return ack(tx,owner,acknowledge[1],input);
                fail(404,'unavailable');
            }));
        } catch (error) { return problem(error); }
}
