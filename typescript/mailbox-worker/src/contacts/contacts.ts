import { eligible } from './cards';
import { Transaction } from '../storage/database';
import { fail, generation, identity, object, uuid } from '../core/wire';
import { admit, invalidate } from '../messages/messages';
import { establish } from './contact-links';
import { agentLimits, agentTier, requireHourly } from '../accounts/agent-limits.ts';
import { blocked, channelView, current, fingerprint, MAX_GENERATION, nowText, pair, readChannel, relation, ticks, timestampMatches, validatePayload, writeChannel } from '../core/protocol';

type ContactAdmission = { requestId: string; recipientAddressId: string; requesterAddressId: string | null; expectedRecipient?: string; payload: any; digest: string };
async function admitContactRequest(tx: Transaction, owner: string, { requestId, recipientAddressId, requesterAddressId, expectedRecipient, payload, digest }: ContactAdmission): Promise<any> {
    const previous = await tx.get('request', owner, requestId);
    if (previous) {
        if (previous.fingerprint !== digest) fail(409, 'conflict');
        return relation(await readChannel(tx, owner, previous.summary.recipientMailboxId), previous);
    }
    validatePayload(payload, true);
    const cardId = recipientAddressId, methodId = 'relay';
    const card = await tx.get('card', '', cardId);
    if (!eligible(card) || !card._address) fail(404, 'unavailable');
    if (requesterAddressId !== null) {
        const source = await tx.get('card', '', requesterAddressId);
        if (!eligible(source) || !source._address || source.ownerMailboxId !== owner) fail(404, 'unavailable');
    }
    if (expectedRecipient !== undefined && card.ownerMailboxId !== expectedRecipient) fail(404, 'unavailable');
    const recipient = card.ownerMailboxId;
    if (recipient === owner || card.methods.find((m: any) => m.methodId === methodId)?.transport !== 'relay') fail();
    const old = await readChannel(tx, owner, recipient);
    if (old && blocked(old)) fail(404, 'unavailable');
    if (old?.generation === MAX_GENERATION) fail(429, 'capacity');
    if (old?.currentRequest) {
        const r = await tx.get('request', old.currentRequest.requesterMailboxId, old.currentRequest.requestId);
        if (r && !r.terminalAt && (r.summary.status === 'accepted' || ticks(r.summary.expiresAt) > BigInt(Date.now()) * 10000n)) fail(409, 'conflict');
    }
    const quota = await tx.db.prepare(`SELECT
        (SELECT count(*) FROM contact_requests) requests,
        (SELECT count(*) FROM legacy_channels) channels,
        (SELECT count(*) FROM contact_requests WHERE recipient_account_id=?
            AND status IN ('pending','needsAction') AND expires_at>CAST(? AS INTEGER) AND terminal_at IS NULL) pending`)
        .bind(recipient, (BigInt(Date.now()) * 10000n).toString()).first<{requests:number;channels:number;pending:number}>();
    if (!quota || quota.requests >= 1000 || !old && quota.channels >= 5000 || quota.pending >= 32) fail(429, 'capacity');
    // A retried request ID returned above, so only new requests consume the hourly limit.
    await requireHourly(tx, 'agent-contact', owner, agentLimits[await agentTier(tx, owner)].contactRequestsPerHour);
    const now = nowText(tx); if (old) await invalidate(tx, old, now);
    const [low, high] = pair(owner, recipient);
    const c = {low, high, generation: (old?.generation ?? 0n) + 1n, blockedLow: false, blockedHigh: false, currentRequest: {requesterMailboxId: owner, requestId}, updatedAt: now};
    const requestVersion = requesterAddressId !== null ? 2 : 1;
    const summary = {requestId, cardId, requesterMailboxId: owner, recipientMailboxId: recipient, methodId,
        generation: c.generation, status: 'pending', createdAt: payload.createdAt, expiresAt: payload.expiresAt, requestMessageId: payload.messageId, replyMessageId: null,
        requestVersion, requesterAddressId, recipientAddressId: cardId};
    const r = {summary, fingerprint: digest, decisionFingerprint: null, updatedAt: now, terminalAt: null, expiresTicks: ticks(summary.expiresAt).toString(),
        requestVersion, requesterAddressId, recipientAddressId: cardId, targetCardId: null};
    tx.put('request', owner, requestId, r);
    writeChannel(tx, c);
    await admit(tx, owner, {version: 1, recipientAccountId: recipient, contactGeneration: c.generation, payload}, 1, c.currentRequest);
    return relation(c, r);
}
export async function requestContact(tx: Transaction, owner: string, input: any): Promise<any> {
    if (!input || typeof input !== 'object' || Array.isArray(input) || input.requestVersion !== 2) fail();
    object(input, ['requestVersion', 'requestId', 'requesterAccountId', 'requesterAddressId', 'recipientAccountId', 'recipientAddressId', 'payload']);
    for (const key of ['requesterAccountId', 'requesterAddressId', 'recipientAccountId', 'recipientAddressId']) uuid(input[key]);
    if (input.requesterAccountId !== owner || input.recipientAccountId === owner) fail(404, 'unavailable');
    validatePayload(input.payload); timestampMatches(input.requestId, input.payload.createdAt);
    return admitContactRequest(tx, owner, {
        requestId: input.requestId,
        recipientAddressId: input.recipientAddressId,
        requesterAddressId: input.requesterAddressId,
        expectedRecipient: input.recipientAccountId,
        payload: input.payload,
        digest: await fingerprint(input)
    });
}
/** Internal A2A inbound admission: allows a sender without its own address to request contact with a public address. */
export async function requestA2aContact(tx: Transaction, owner: string, recipientAddressId: string, payload: any): Promise<any> {
    uuid(recipientAddressId);
    validatePayload(payload); timestampMatches(payload.messageId, payload.createdAt);
    return admitContactRequest(tx, owner, {
        requestId: payload.messageId,
        recipientAddressId,
        requesterAddressId: null,
        payload,
        digest: await fingerprint({via: 'a2a', recipientAddressId, payload})
    });
}
export async function decide(tx: Transaction,owner: string,id: string,input: any): Promise<any> {
    uuid(id); object(input,['requesterAccountId','expectedGeneration','status','reply']); identity(input.requesterAccountId); generation(input.expectedGeneration);
    if (!['pending','needsAction','accepted','rejected'].includes(input.status)) fail();
    const r = await tx.get('request',input.requesterAccountId,id);
    if (!r || r.summary.recipientMailboxId !== owner) fail(404,'unavailable');
    const c = await readChannel(tx,owner,input.requesterAccountId);
    if (blocked(c)) fail(404,'unavailable');
    if (c.generation !== input.expectedGeneration || !current(c,r.summary)) fail(409,'conflict');
    if (input.reply !== null) validatePayload(input.reply);
    const digest = await fingerprint({requestId:id,...input});
    if (digest === r.decisionFingerprint) return relation(c,r);
    if (!['pending','needsAction'].includes(r.summary.status)) fail(409,'conflict');
    if (ticks(r.summary.expiresAt) <= BigInt(Date.now())*10000n) fail(410,'expired');
    if (input.reply !== null) {
        validatePayload(input.reply,true);
        await admit(tx,owner,{version:1,recipientAccountId:input.requesterAccountId,contactGeneration:c.generation,payload:input.reply},2,c.currentRequest);
    }
    const now = nowText(tx);
    if(input.status==='accepted')establish(tx,owner,input.requesterAccountId,now);
    const updated = {...r,summary:{...r.summary,status:input.status,replyMessageId:input.reply?.messageId ?? r.summary.replyMessageId},decisionFingerprint:digest,updatedAt:now,terminalAt:input.status === 'rejected' ? now : null};
    tx.put('request',input.requesterAccountId,id,updated); writeChannel(tx,{...c,updatedAt:now}); return relation(c,updated);
}
export async function setBlocked(tx: Transaction,owner: string,input: any,value: boolean): Promise<any> {
    object(input,['peerAccountId','expectedGeneration']); identity(input.peerAccountId); generation(input.expectedGeneration);
    const c = await readChannel(tx,owner,input.peerAccountId); if (!c) fail(404,'unavailable');
    if (c.generation !== input.expectedGeneration) fail(409,'conflict');
    const flag = c.low === owner ? 'blockedLow' : 'blockedHigh';
    if (c[flag] === value) return channelView(c,owner);
    if (c.generation === MAX_GENERATION) fail(429,'capacity');
    const now = nowText(tx); await invalidate(tx,c,now);
    const changed = {...c,[flag]:value,generation:c.generation+1n,currentRequest:null,updatedAt:now}; writeChannel(tx,changed); return channelView(changed,owner);
}
