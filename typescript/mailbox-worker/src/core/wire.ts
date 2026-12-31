/** Optional machine-readable hint naming the rejected input field. Never echoes the input value. */
export interface ProblemField { field: string; reason: string; }
export class Problem extends Error {
    status: number; code: string; retryAfter?: number; detail?: ProblemField;
    constructor(status: number, code: string, retryAfter?: number, detail?: ProblemField) { super(code); this.status = status; this.code = code; this.retryAfter = retryAfter; this.detail = detail; }
}
export function invalidField(field: string, reason: string): never { throw new Problem(400, 'invalid', undefined, {field, reason}); }
export function fail(status = 400, code = 'invalid', retryAfter?: number): never { throw new Problem(status, code, retryAfter); }
export const enc = new TextEncoder();
export function stringify(value: unknown): string {
    if (typeof value === 'bigint') return value.toString();
    if (Array.isArray(value)) return '[' + value.map(stringify).join(',') + ']';
    if (value !== null && typeof value === 'object') return '{' + Object.entries(value).map(([k,v]) => JSON.stringify(k) + ':' + stringify(v)).join(',') + '}';
    return JSON.stringify(value);
}
export function parse(text: string): any {
    // ES2024 source-aware parsing retains exact v1 int64 values before Number rounding.
    return (JSON.parse as Function)(text, (key: string, value: unknown, context: { source?: string }) => {
        if (['generation', 'expectedGeneration', 'contactGeneration'].includes(key) && typeof value === 'number') {
            if (!context.source || !/^-?\d+$/.test(context.source)) fail();
            return BigInt(context.source);
        }
        return value;
    });
}
export function json(value: unknown, status = 200): Response {
    return jsonText(stringify(accountNames(value)), status);
}
/** A response for JSON text that is already serialized with canonical account names. */
export function jsonText(text: string, status = 200): Response {
    return new Response(text, { status, headers: { 'Content-Type': status >= 400 ? 'application/problem+json' : 'application/json', 'Cache-Control': 'no-store', 'Pragma': 'no-cache' } });
}
const identityNames:Record<string,string>={agentId:'accountId',mailboxId:'accountId',ownerMailboxId:'ownerAccountId',senderMailboxId:'senderAccountId',recipientMailboxId:'recipientAccountId',requesterMailboxId:'requesterAccountId',peerMailboxId:'peerAccountId'};
export function accountNames(value:any):any {
    if(Array.isArray(value))return value.map(child=>accountNames(child));
    if(value&&typeof value==='object'){
        const result:Record<string,any>={};
        for(const [key,child] of Object.entries(value)){
            // An Agent Card is agent-declared content served exactly as stored; no alias keys are added inside it.
            result[key]=key==='agentCard'?child:accountNames(child);
            const canonical=key==='isBlockedByMailbox'?'isBlockedByAccount':(Object.hasOwn(identityNames,key)?identityNames[key]:undefined);
            if(canonical)result[canonical]=child;
        }
        return result;
    }
    return value;
}
// An unexpected error still answers 503 storage, but is logged so the cause can be found. Only the error class and a
// D1 error message are logged; other messages can quote request input (for example JSON parse errors), so they are not.
// D1_TYPE_ERROR can quote a bound value, so it is logged by class only. A wrapped error (for example Drizzle's) is checked
// through its direct cause, whose own message is the D1 one.
const ownD1Message = (error: unknown): string | null =>
    error instanceof Error && /^D1_(?!TYPE_ERROR)[A-Z_]+:/.test(error.message) ? error.message.slice(0, 300) : null;
/** Returns a bounded D1 error message only (excluding D1_TYPE_ERROR, which can quote bound values); null for all other errors. */
export const safeErrorMessage = (error: unknown): string | null =>
    ownD1Message(error) ?? (error instanceof Error ? ownD1Message(error.cause) : null);
function logUnexpected(error: unknown): void {
    const message = safeErrorMessage(error);
    console.error(JSON.stringify({event: 'storage-unavailable', errorClass: error instanceof Error ? error.name : typeof error, message}));
}
export function problem(error: unknown): Response {
    const p = error instanceof Problem ? error : new Problem(503, 'storage');
    if (!(error instanceof Problem)) logUnexpected(error);
    const titles: Record<string,string> = { invalid: 'Invalid request', unauthenticated: 'Agent authentication required', unavailable: 'Resource unavailable', conflict: 'State conflict', expired: 'Expired', capacity: 'Capacity reached', tooLarge: 'Request too large', storage: 'Storage unavailable', maintenance:'Maintenance in progress', 'idempotency-conflict':'Idempotency key reused with different input', 'not-connected':'Not connected', 'grant-revoked':'Authorization revoked', 'agent-limit':'Agent limit reached', 'agent-not-found':'Agent not found', 'webhook-limit':'Webhook limit reached', 'webhook-not-found':'Webhook not found' };
    // A code without a title still answers valid JSON: stringify writes an undefined value literally.
    const response = json({ status: p.status, ...(Object.hasOwn(titles, p.code) ? {title: titles[p.code]} : {}), code: p.code, ...(p.detail ?? {}) }, p.status);
    if (p.retryAfter !== undefined) response.headers.set('Retry-After', String(p.retryAfter));
    if (p.code === 'unauthenticated') response.headers.set('WWW-Authenticate', 'DPoP algs="EdDSA"');
    return response;
}
export function object(value: any, required: string[], optional: string[] = []): void {
    if (!value || typeof value !== 'object' || Array.isArray(value) || required.some(k => !Object.hasOwn(value, k)) || Object.keys(value).some(k => !required.includes(k) && !optional.includes(k))) fail();
}
export function identity(value: unknown): asserts value is string {
    if (typeof value !== 'string' || !value.trim() || value.length > 128) fail();
}
export function generation(value: unknown): asserts value is bigint {
    if (typeof value !== 'bigint' || value < 1n || value > 9223372036854775807n) fail();
}
export function uuid(value: unknown): asserts value is string {
    if (typeof value !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value)) fail();
}
/**
 * Reads an untrusted request body under one whole-stream deadline and a byte cap; `refuse` throws the caller's error for
 * a missing body, a stalled stream or an exceeded cap. A byte limit cannot bound a client that sends headers but stalls
 * the body, so the deadline covers the whole stream, not each chunk.
 */
export async function boundedBody(request: Request, maxBytes: number, refuse: (reason: 'missing' | 'stalled' | 'tooLarge') => never): Promise<Uint8Array> {
    const reader = request.body?.getReader() ?? refuse('missing');
    const chunks: Uint8Array[] = []; let size = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), 3500); });
    try {
        while (true) {
            const next = await Promise.race([reader.read(), deadline]);
            if (next === null) refuse('stalled');
            if (next.done) break;
            size += next.value.length;
            if (size > maxBytes) refuse('tooLarge');
            chunks.push(next.value);
        }
    } finally {
        if (timer !== undefined) clearTimeout(timer);
        // A noncooperative stream may never settle cancel(); do not hold the
        // rejected HTTP request open while attempting best-effort cleanup.
        void reader.cancel().catch(() => {});
        reader.releaseLock();
    }
    const all = new Uint8Array(size); let offset = 0; for (const chunk of chunks) { all.set(chunk, offset); offset += chunk.length; }
    return all;
}
export async function body(request: Request): Promise<any> {
    if (!/^application\/(?:json|[\w.+-]+\+json)(?:\s*;|$)/i.test(request.headers.get('Content-Type') ?? '')) fail();
    if (Number(request.headers.get('Content-Length')) > 131072) fail(413, 'tooLarge');
    const all = await boundedBody(request, 131072, reason => reason === 'tooLarge' ? fail(413, 'tooLarge') : fail(400, 'invalid'));
    let value; try { value = parse(new TextDecoder('utf-8', { fatal: true }).decode(all)); } catch (e) { if (e instanceof Problem) throw e; fail(); }
    const depth = (v: any, n: number) => { if (n > 16) fail(); if (v && typeof v === 'object') for (const child of Object.values(v)) depth(child, n + 1); };
    depth(value, 0);
    if(value&&typeof value==='object'&&!Array.isArray(value))for(const [legacy,canonical] of Object.entries(identityNames)){
        if (Object.hasOwn(value, legacy) && Object.hasOwn(value, canonical) && value[legacy] !== value[canonical]) fail();
        const from:string=value.requestVersion===2?legacy:canonical,to:string=value.requestVersion===2?canonical:legacy;
        if(Object.hasOwn(value, from)){value[to]=value[from];delete value[from];}
    }
    return value;
}
export async function hash(value: string): Promise<string> {
    return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(value))), b => b.toString(16).padStart(2,'0')).join('');
}
export function identityQuery(url:URL,canonical:string,legacy:string):string {
    const a=query(url,canonical),b=query(url,legacy);
    if(a!==null&&b!==null&&a!==b)fail();
    const value=a??b;if(value===null)fail();identity(value);return value;
}
export function query(url: URL, name: string, required = false): string | null {
    const all = url.searchParams.getAll(name); if (all.length > 1 || required && all.length !== 1) fail(); return all[0] ?? null;
}
export function limit(url: URL): number {
    const raw = query(url, 'limit'); if (raw !== null && !/^\d+$/.test(raw)) fail();
    const n = raw === null ? 10 : Number(raw); if (n < 1 || n > 10) fail(); return n;
}
