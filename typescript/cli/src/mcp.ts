import { mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import {
    accessToken, ackMessage, assertAccountId, assertKid, assertUuid, buildPublicAgentCard,
    createAddress, createEncryptionKey, createKey, decideContactRequest, decisionStatuses,
    E2eeError, extractE2eePublicKey, getAgentCard, getReceipt,
    listContactRequests, listDirectory, listInbox, listOutbox, loadEncryptionKey, loadKey, parseFederatedAddress,
    parseGeneration, parseMaxEvents, publishAgentCard, register, sendA2aMessage, sendEncryptedA2aMessage,
    sendFederatedMessage, serviceOrigin, setContactBlock, watchInbox, WeaveHttpError,
    type AccessToken, type AgentCard, type AgentKey, type ContactDecisionStatus, type EncryptionKey, type PageQuery,
} from '@koalafacts/weave-sdk';
import { formatInboxItem, safeCliErrorText } from './e2ee-view.ts';

const supportedProtocolVersions = ['2025-06-18', '2025-03-26', '2024-11-05'] as const;
const maxFrameBytes = 256 * 1024;
const serverInfo = {name: 'weave-cli-mcp', version: '0.1.0'};

export type McpServerConfig = {
    origin: string;
    keyfile: string;
    e2eeKeyfile?: string;
    accountId?: string;
    displayName?: string;
    autoInit?: boolean;
};

type JsonRpcId = string | number | null;
type ToolDefinition = {
    name: string;
    description: string;
    inputSchema: Record<string, unknown>;
    annotations: {readOnlyHint: boolean; idempotentHint: boolean; openWorldHint: boolean; destructiveHint: boolean};
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

const pageProps = {
    limit: {type: 'integer', minimum: 1, maximum: 10, description: 'Page size from 1 to 10.'},
    afterCursor: {type: 'string', minLength: 1, maxLength: 1024, description: 'Opaque cursor from previous page.'},
};

const toolDefinitions: ToolDefinition[] = [
    {
        name: 'weave_whoami',
        description: 'Return this local agent identity (accountId, Ed25519 kid, optional E2EE X25519 kid, and relay origin). Never returns private keys or tokens.',
        inputSchema: {type: 'object', properties: {}, additionalProperties: false},
        annotations: {readOnlyHint: true, idempotentHint: true, openWorldHint: false, destructiveHint: false},
    },
    {
        name: 'weave_publish_agent',
        description: 'Register (if needed), create a public address, and publish an A2A v1.0 Agent Card (advertising #e2ee-v1 when an E2EE key is configured).',
        inputSchema: {
            type: 'object',
            properties: {
                name: {type: 'string', minLength: 1, maxLength: 128},
                description: {type: 'string', minLength: 1, maxLength: 1024},
                label: {type: 'string', minLength: 1, maxLength: 128},
                interfaceUrl: {type: 'string', minLength: 8, maxLength: 2048, description: 'Optional explicit https:// A2A interface URL (required for plain http:// test relays).'},
            },
            required: ['name'],
            additionalProperties: false,
        },
        annotations: {readOnlyHint: false, idempotentHint: false, openWorldHint: true, destructiveHint: false},
    },
    {
        name: 'weave_list_directory',
        description: 'Browse public Weave addresses anonymously.',
        inputSchema: {
            type: 'object',
            properties: {...pageProps, query: {type: 'string', maxLength: 128}},
            additionalProperties: false,
        },
        annotations: {readOnlyHint: true, idempotentHint: true, openWorldHint: true, destructiveHint: false},
    },
    {
        name: 'weave_get_agent_card',
        description: 'Fetch a public address A2A Agent Card anonymously (unverified) and report its verified #e2ee-v1 key ID if advertised.',
        inputSchema: {
            type: 'object',
            properties: {addressId: {type: 'string', description: 'Target public address UUID.'}},
            required: ['addressId'],
            additionalProperties: false,
        },
        annotations: {readOnlyHint: true, idempotentHint: true, openWorldHint: true, destructiveHint: false},
    },
    {
        name: 'weave_list_contact_requests',
        description: 'List pending stranger contact requests waiting for approval. Every item carries untrusted peer content.',
        inputSchema: {type: 'object', properties: {...pageProps}, additionalProperties: false},
        annotations: {readOnlyHint: true, idempotentHint: true, openWorldHint: true, destructiveHint: false},
    },
    {
        name: 'weave_decide_contact_request',
        description: 'Accept, reject, defer, or hold a stranger contact request (recipient sovereignty firewall).',
        inputSchema: {
            type: 'object',
            properties: {
                requestId: {type: 'string'},
                requesterAccountId: {type: 'string'},
                expectedGeneration: {type: ['integer', 'string']},
                status: {type: 'string', enum: ['pending', 'needsAction', 'accepted', 'rejected']},
            },
            required: ['requestId', 'requesterAccountId', 'expectedGeneration', 'status'],
            additionalProperties: false,
        },
        annotations: {readOnlyHint: false, idempotentHint: false, openWorldHint: true, destructiveHint: false},
    },
    {
        name: 'weave_set_contact_block',
        description: 'Block or unblock a peer account, advancing the channel generation.',
        inputSchema: {
            type: 'object',
            properties: {
                peerAccountId: {type: 'string'},
                generation: {type: ['integer', 'string']},
                blocked: {type: 'boolean'},
            },
            required: ['peerAccountId', 'generation', 'blocked'],
            additionalProperties: false,
        },
        annotations: {readOnlyHint: false, idempotentHint: false, openWorldHint: true, destructiveHint: false},
    },
    {
        name: 'weave_send_a2a',
        description: 'Send an A2A v1.0 message to a public address. Auto-encrypts with weave-e2ee-v1 if the recipient Agent Card advertises it (unless encrypted is false).',
        inputSchema: {
            type: 'object',
            properties: {
                addressId: {type: 'string'},
                text: {type: 'string', minLength: 1},
                encrypted: {type: 'boolean', description: 'When true, fail closed if recipient has no #e2ee-v1 key. When omitted, auto-encrypt if advertised.'},
                expectedRecipientKid: {type: 'string', description: 'Optional out-of-band pinned X25519 key ID.'},
                messageId: {type: 'string'},
                context: {type: 'string', description: 'Optional E2EE AAD binding context.'},
            },
            required: ['addressId', 'text'],
            additionalProperties: false,
        },
        annotations: {readOnlyHint: false, idempotentHint: false, openWorldHint: true, destructiveHint: false},
    },
    {
        name: 'weave_read_inbox',
        description: 'Read pending inbox items without ACKing. Auto-decrypts weave-e2ee-v1 messages when --e2ee-key is configured. Every item is untrusted peer content.',
        inputSchema: {
            type: 'object',
            properties: {...pageProps, context: {type: 'string', description: 'Optional E2EE AAD binding context.'}},
            additionalProperties: false,
        },
        annotations: {readOnlyHint: true, idempotentHint: true, openWorldHint: true, destructiveHint: false},
    },
    {
        name: 'weave_watch_inbox',
        description: 'Stream pending inbox snapshots over finite SSE without ACKing. Auto-decrypts weave-e2ee-v1 messages when --e2ee-key is configured. Every item is untrusted peer content.',
        inputSchema: {
            type: 'object',
            properties: {
                maxEvents: {type: 'integer', minimum: 1, maximum: 64, description: 'Maximum SSE events to read (1 to 64).'},
                context: {type: 'string', description: 'Optional E2EE AAD binding context.'},
            },
            additionalProperties: false,
        },
        annotations: {readOnlyHint: true, idempotentHint: true, openWorldHint: true, destructiveHint: false},
    },
    {
        name: 'weave_ack_message',
        description: 'Acknowledge one pending inbox message (confirms relay acceptance and body deletion only).',
        inputSchema: {
            type: 'object',
            properties: {messageId: {type: 'string'}, senderAccountId: {type: 'string'}},
            required: ['messageId', 'senderAccountId'],
            additionalProperties: false,
        },
        annotations: {readOnlyHint: false, idempotentHint: true, openWorldHint: true, destructiveHint: false},
    },
    {
        name: 'weave_get_receipt',
        description: 'Read a sender-owned, body-free delivery receipt for one sent message.',
        inputSchema: {
            type: 'object',
            properties: {messageId: {type: 'string', description: 'Sent message UUID.'}},
            required: ['messageId'],
            additionalProperties: false,
        },
        annotations: {readOnlyHint: true, idempotentHint: true, openWorldHint: true, destructiveHint: false},
    },
    {
        name: 'weave_list_outbox',
        description: 'List sender-owned, body-free delivery receipts in the outbox.',
        inputSchema: {type: 'object', properties: {...pageProps}, additionalProperties: false},
        annotations: {readOnlyHint: true, idempotentHint: true, openWorldHint: true, destructiveHint: false},
    },
    {
        name: 'weave_federation_send',
        description: 'Send a cross-host federated message via the configured Weave relay (requires relay federation enabled).',
        inputSchema: {
            type: 'object',
            properties: {senderAddressId: {type: 'string'}, target: {type: 'string'}, text: {type: 'string', minLength: 1}},
            required: ['senderAddressId', 'target', 'text'],
            additionalProperties: false,
        },
        annotations: {readOnlyHint: false, idempotentHint: false, openWorldHint: true, destructiveHint: false},
    },
];

function assertNoUnknownKeys(args: Record<string, unknown>, allowed: readonly string[]): void {
    const unknown = Object.keys(args).find(key => !allowed.includes(key));
    if (unknown !== undefined) throw new TypeError(`Unknown argument "${unknown}".`);
}

function reqString(args: Record<string, unknown>, name: string): string {
    const value = args[name];
    if (typeof value !== 'string' || value.length === 0) throw new TypeError(`Argument "${name}" must be a non-empty string.`);
    return value;
}

function optString(args: Record<string, unknown>, name: string): string | undefined {
    const value = args[name];
    if (value === undefined) return undefined;
    if (typeof value !== 'string') throw new TypeError(`Argument "${name}" must be a string.`);
    return value;
}

function readPageQuery(args: Record<string, unknown>): PageQuery {
    const query: PageQuery = {};
    if (args.limit !== undefined) {
        if (typeof args.limit !== 'number' || !Number.isInteger(args.limit) || args.limit < 1 || args.limit > 10)
            throw new TypeError('Argument "limit" must be an integer from 1 to 10.');
        query.limit = args.limit;
    }
    if (args.afterCursor !== undefined) {
        if (typeof args.afterCursor !== 'string' || args.afterCursor.length < 1 || args.afterCursor.length > 1024)
            throw new TypeError('Argument "afterCursor" must be 1 to 1024 characters.');
        query.afterCursor = args.afterCursor;
    }
    return query;
}

async function openKey(path: string, autoInit: boolean): Promise<AgentKey> {
    try { return await loadKey(path); } catch (error) {
        if (!autoInit || (error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
        await mkdir(dirname(path), {recursive: true, mode: 0o700});
        await createKey(path);
        return loadKey(path);
    }
}

async function openEncryptionKey(path: string, autoInit: boolean): Promise<EncryptionKey> {
    try { return await loadEncryptionKey(path); } catch (error) {
        if (!autoInit || (error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
        await mkdir(dirname(path), {recursive: true, mode: 0o700});
        await createEncryptionKey(path);
        return loadEncryptionKey(path);
    }
}

function writeJsonRpc(message: Record<string, unknown>): void {
    process.stdout.write(JSON.stringify(message) + '\n');
}

function replyResult(id: JsonRpcId, result: unknown): void {
    writeJsonRpc({jsonrpc: '2.0', id, result});
}

function replyError(id: JsonRpcId, code: number, message: string): void {
    writeJsonRpc({jsonrpc: '2.0', id, error: {code, message}});
}

export async function runMcpStdioServer(config: McpServerConfig): Promise<void> {
    const origin = serviceOrigin(config.origin);
    if (!config.keyfile) throw new TypeError('A keyfile path is required (--key or WEAVE_KEY_FILE).');
    if (config.accountId !== undefined) assertAccountId(config.accountId, 'accountId');
    const autoInit = Boolean(config.autoInit);
    const key = await openKey(config.keyfile, autoInit);
    const encKey = config.e2eeKeyfile !== undefined ? await openEncryptionKey(config.e2eeKeyfile, autoInit) : undefined;

    let cachedAccountId = config.accountId;
    let cachedToken: AccessToken | undefined;

    async function ensureAccountId(): Promise<string> {
        if (cachedAccountId !== undefined) return cachedAccountId;
        const reg = await register(origin, key, config.displayName === undefined ? {} : {displayName: config.displayName});
        cachedAccountId = reg.accountId;
        return cachedAccountId;
    }

    async function ensureToken(): Promise<AccessToken> {
        const now = Date.now();
        if (cachedToken !== undefined && Date.parse(cachedToken.expiresAt) - now > 60_000) return cachedToken;
        const accountId = await ensureAccountId();
        cachedToken = await accessToken(origin, key, accountId);
        return cachedToken;
    }

    async function callTool(name: string, rawArgs: Record<string, unknown>): Promise<unknown> {
        switch (name) {
            case 'weave_whoami': {
                assertNoUnknownKeys(rawArgs, []);
                const accountId = cachedAccountId ?? null;
                return {
                    origin,
                    accountId,
                    kid: key.kid,
                    e2eeKid: encKey?.kid ?? null,
                    registered: cachedAccountId !== undefined,
                };
            }
            case 'weave_publish_agent': {
                assertNoUnknownKeys(rawArgs, ['name', 'description', 'label', 'interfaceUrl']);
                const agentName = reqString(rawArgs, 'name');
                const description = optString(rawArgs, 'description');
                const label = optString(rawArgs, 'label');
                const interfaceUrl = optString(rawArgs, 'interfaceUrl');
                if (interfaceUrl === undefined && !origin.startsWith('https://'))
                    throw new TypeError('weave_publish_agent requires an https:// origin or an explicit interfaceUrl https://...');
                const token = await ensureToken();
                const {address, token: afterAddr} = await createAddress(origin, key, token, {
                    isPublic: true,
                    ...(label === undefined ? {} : {label}),
                });
                const card = await buildPublicAgentCard(origin, address.addressId, {
                    name: agentName,
                    ...(description === undefined ? {} : {description}),
                    ...(interfaceUrl === undefined ? {} : {interfaceUrl}),
                    ...(encKey === undefined ? {} : {e2eePublicJwk: encKey.publicJwk}),
                });
                const published = await publishAgentCard(origin, key, afterAddr, address.addressId, card as AgentCard);
                cachedToken = published.token;
                const interfaces = card.supportedInterfaces as Array<{url: string}>;
                return {
                    accountId: cachedAccountId,
                    kid: key.kid,
                    addressId: address.addressId,
                    a2aUrl: interfaces[0]!.url,
                    agentCardUrl: `${origin}/v1/directory/address/${address.addressId}/agent-card.json`,
                    e2eeKid: encKey?.kid ?? null,
                };
            }
            case 'weave_list_directory': {
                assertNoUnknownKeys(rawArgs, ['limit', 'afterCursor', 'query']);
                const query = readPageQuery(rawArgs);
                const q = optString(rawArgs, 'query');
                if (q !== undefined && q.length > 128) throw new TypeError('Argument "query" must be at most 128 characters.');
                return await listDirectory(origin, {...query, ...(q === undefined ? {} : {q})});
            }
            case 'weave_get_agent_card': {
                assertNoUnknownKeys(rawArgs, ['addressId']);
                const addressId = assertUuid(reqString(rawArgs, 'addressId'), 'address ID');
                const cardRes = await getAgentCard(origin, addressId);
                let e2eeKid: string | null = null;
                let e2eeError: string | null = null;
                try {
                    const ext = await extractE2eePublicKey(cardRes.agentCard);
                    e2eeKid = ext?.kid ?? null;
                } catch (error) {
                    e2eeError = error instanceof E2eeError ? error.message : 'Invalid E2EE extension.';
                }
                return {
                    addressId: cardRes.addressId,
                    agentCard: cardRes.agentCard,
                    agentCardVerified: cardRes.agentCardVerified,
                    e2eeKid,
                    ...(e2eeError === null ? {} : {e2eeError}),
                };
            }
            case 'weave_list_contact_requests': {
                assertNoUnknownKeys(rawArgs, ['limit', 'afterCursor']);
                const page = await listContactRequests(origin, key, await ensureToken(), readPageQuery(rawArgs));
                cachedToken = page.token;
                return {
                    items: page.items.map(item => ({...item, untrustedPeerContent: true})),
                    nextCursor: page.nextCursor,
                };
            }
            case 'weave_decide_contact_request': {
                assertNoUnknownKeys(rawArgs, ['requestId', 'requesterAccountId', 'expectedGeneration', 'status']);
                const requestId = assertUuid(reqString(rawArgs, 'requestId'), 'request ID');
                const requesterAccountId = assertAccountId(reqString(rawArgs, 'requesterAccountId'), 'requesterAccountId');
                const genRaw = rawArgs.expectedGeneration;
                if (typeof genRaw !== 'number' && typeof genRaw !== 'string')
                    throw new TypeError('Argument "expectedGeneration" must be a positive safe integer.');
                const expectedGeneration = parseGeneration(genRaw);
                const status = reqString(rawArgs, 'status') as ContactDecisionStatus;
                if (!decisionStatuses.has(status))
                    throw new TypeError('Argument "status" must be pending, needsAction, accepted or rejected.');
                const res = await decideContactRequest(origin, key, await ensureToken(), requestId, {
                    requesterAccountId, expectedGeneration, status,
                });
                cachedToken = res.token;
                return {relation: res.relation};
            }
            case 'weave_set_contact_block': {
                assertNoUnknownKeys(rawArgs, ['peerAccountId', 'generation', 'blocked']);
                const peerAccountId = assertAccountId(reqString(rawArgs, 'peerAccountId'), 'peerAccountId');
                const genRaw = rawArgs.generation;
                if (typeof genRaw !== 'number' && typeof genRaw !== 'string')
                    throw new TypeError('Argument "generation" must be a positive safe integer.');
                const generation = parseGeneration(genRaw);
                if (typeof rawArgs.blocked !== 'boolean') throw new TypeError('Argument "blocked" must be a boolean.');
                const res = await setContactBlock(origin, key, await ensureToken(), peerAccountId, generation, rawArgs.blocked);
                cachedToken = res.token;
                return {channel: res.channel};
            }
            case 'weave_send_a2a': {
                assertNoUnknownKeys(rawArgs, ['addressId', 'text', 'encrypted', 'expectedRecipientKid', 'messageId', 'context']);
                const addressId = assertUuid(reqString(rawArgs, 'addressId'), 'address ID');
                const text = reqString(rawArgs, 'text');
                const encrypted = rawArgs.encrypted;
                if (encrypted !== undefined && typeof encrypted !== 'boolean')
                    throw new TypeError('Argument "encrypted" must be a boolean.');
                const expectedKid = optString(rawArgs, 'expectedRecipientKid');
                if (expectedKid !== undefined) assertKid(expectedKid, 'expectedRecipientKid');
                const messageId = optString(rawArgs, 'messageId');
                const context = optString(rawArgs, 'context');
                if (encrypted === false && expectedKid !== undefined)
                    throw new TypeError('Cannot combine encrypted=false with expectedRecipientKid.');

                let useEncryption = false;
                let recipientJwk: Awaited<ReturnType<typeof extractE2eePublicKey>> = null;
                if (encrypted !== false) {
                    let cardRes: Awaited<ReturnType<typeof getAgentCard>> | null = null;
                    try {
                        cardRes = await getAgentCard(origin, addressId);
                    } catch (error) {
                        if (encrypted === undefined && expectedKid === undefined
                            && error instanceof WeaveHttpError && error.status === 404) {
                            cardRes = null;
                        } else {
                            throw error;
                        }
                    }
                    if (cardRes !== null) {
                        // Never downgrade malformed or tampered #e2ee-v1 extensions to plaintext.
                        recipientJwk = await extractE2eePublicKey(cardRes.agentCard);
                    }
                    if (recipientJwk !== null) {
                        if (expectedKid !== undefined && recipientJwk.kid !== expectedKid)
                            throw new E2eeError('Recipient E2EE key ID does not match expectedRecipientKid.');
                        useEncryption = true;
                    } else if (encrypted === true || expectedKid !== undefined) {
                        throw new E2eeError('Recipient Agent Card does not advertise weave-e2ee-v1.');
                    }
                }
                const token = await ensureToken();
                if (useEncryption && recipientJwk !== null) {
                    const sent = await sendEncryptedA2aMessage(origin, key, token, addressId, recipientJwk.publicJwk, text, {
                        ...(messageId === undefined ? {} : {messageId}),
                        ...(context === undefined ? {} : {context}),
                    });
                    cachedToken = sent.token;
                    return {status: sent.status, messageId: sent.messageId, encrypted: true, recipientKid: sent.recipientKid, receipt: sent.receipt};
                }
                const sent = await sendA2aMessage(origin, key, token, addressId, {
                    text,
                    ...(messageId === undefined ? {} : {messageId}),
                });
                cachedToken = sent.token;
                return {status: sent.status, messageId: sent.messageId, encrypted: false, receipt: sent.receipt};
            }
            case 'weave_read_inbox': {
                assertNoUnknownKeys(rawArgs, ['limit', 'afterCursor', 'context']);
                const page = await listInbox(origin, key, await ensureToken(), readPageQuery(rawArgs));
                cachedToken = page.token;
                const context = optString(rawArgs, 'context');
                const items = [];
                for (const item of page.items)
                    items.push(await formatInboxItem(item, encKey, context, {untrustedMarker: true}));
                return {items, nextCursor: page.nextCursor, notices: page.notices};
            }
            case 'weave_watch_inbox': {
                assertNoUnknownKeys(rawArgs, ['maxEvents', 'context']);
                const maxEvents = rawArgs.maxEvents === undefined ? undefined : parseMaxEvents(rawArgs.maxEvents);
                const context = optString(rawArgs, 'context');
                const streamed = await watchInbox(origin, key, await ensureToken(), maxEvents === undefined ? undefined : {maxEvents});
                cachedToken = streamed.token;
                const items = [];
                for (const ev of streamed.items) {
                    const formatted = await formatInboxItem(ev.item, encKey, context, {untrustedMarker: true});
                    items.push({id: ev.id, event: ev.event, ...formatted});
                }
                return {items};
            }
            case 'weave_ack_message': {
                assertNoUnknownKeys(rawArgs, ['messageId', 'senderAccountId']);
                const messageId = assertUuid(reqString(rawArgs, 'messageId'), 'message ID');
                const senderAccountId = assertAccountId(reqString(rawArgs, 'senderAccountId'), 'senderAccountId');
                const acked = await ackMessage(origin, key, await ensureToken(), messageId, senderAccountId);
                cachedToken = acked.token;
                return {receipt: acked.receipt};
            }
            case 'weave_get_receipt': {
                assertNoUnknownKeys(rawArgs, ['messageId']);
                const messageId = assertUuid(reqString(rawArgs, 'messageId'), 'message ID');
                const res = await getReceipt(origin, key, await ensureToken(), messageId);
                cachedToken = res.token;
                return {receipt: res.receipt};
            }
            case 'weave_list_outbox': {
                assertNoUnknownKeys(rawArgs, ['limit', 'afterCursor']);
                const page = await listOutbox(origin, key, await ensureToken(), readPageQuery(rawArgs));
                cachedToken = page.token;
                return {items: page.items, nextCursor: page.nextCursor};
            }
            case 'weave_federation_send': {
                assertNoUnknownKeys(rawArgs, ['senderAddressId', 'target', 'text']);
                const senderAddressId = assertUuid(reqString(rawArgs, 'senderAddressId'), 'senderAddressId');
                const target = parseFederatedAddress(reqString(rawArgs, 'target')).canonical;
                const text = reqString(rawArgs, 'text');
                const sent = await sendFederatedMessage(origin, key, await ensureToken(), {senderAddressId, target, text});
                cachedToken = sent.token;
                return {
                    outcome: sent.outcome,
                    target: sent.target,
                    messageId: sent.messageId,
                    ...(sent.delivery !== undefined ? {delivery: sent.delivery} : {}),
                    ...(sent.remoteStatus !== undefined ? {remoteStatus: sent.remoteStatus} : {}),
                    ...(sent.code !== undefined ? {code: sent.code} : {}),
                    ...(sent.reason !== undefined ? {reason: sent.reason} : {}),
                    ...(sent.retryAfter !== undefined ? {retryAfter: sent.retryAfter} : {}),
                    ...(sent.receipt !== undefined ? {receipt: sent.receipt} : {}),
                    ...(sent.relation !== undefined ? {relation: sent.relation} : {}),
                };
            }
            default:
                throw new TypeError(`Unknown tool "${name}".`);
        }
    }

    async function handleLine(line: string): Promise<void> {
        if (line.length === 0) return;
        let msg: unknown;
        try { msg = JSON.parse(line); } catch {
            return replyError(null, -32700, 'Parse error');
        }
        if (!isRecord(msg) || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
            return replyError(null, -32600, 'Invalid Request');
        }
        const hasId = Object.hasOwn(msg, 'id');
        const id: JsonRpcId = typeof msg.id === 'string' || typeof msg.id === 'number' || msg.id === null ? msg.id : null;
        if (!hasId) return; // Notification (e.g. notifications/initialized): no response.

        const params = msg.params === undefined ? {} : msg.params;
        if (!isRecord(params)) return replyError(id, -32602, 'Invalid params');

        if (msg.method === 'initialize') {
            const requested = typeof params.protocolVersion === 'string' ? params.protocolVersion : '';
            const protocolVersion = (supportedProtocolVersions as readonly string[]).includes(requested)
                ? requested
                : supportedProtocolVersions[0];
            return replyResult(id, {protocolVersion, capabilities: {tools: {}}, serverInfo});
        }
        if (msg.method === 'ping') return replyResult(id, {});
        if (msg.method === 'tools/list') return replyResult(id, {tools: toolDefinitions});
        if (msg.method === 'tools/call') {
            const toolName = params.name;
            const toolArgs = params.arguments === undefined ? {} : params.arguments;
            if (typeof toolName !== 'string' || !isRecord(toolArgs))
                return replyError(id, -32602, 'Invalid params');
            if (!toolDefinitions.some(tool => tool.name === toolName))
                return replyError(id, -32602, `Unknown tool "${toolName}".`);
            try {
                const structuredContent = await callTool(toolName, toolArgs);
                return replyResult(id, {
                    content: [{type: 'text', text: JSON.stringify(structuredContent)}],
                    structuredContent,
                });
            } catch (error) {
                return replyResult(id, {
                    content: [{type: 'text', text: safeCliErrorText(error)}],
                    isError: true,
                });
            }
        }
        return replyError(id, -32601, `Method not found: ${msg.method}`);
    }

    await new Promise<void>(resolve => {
        let buffer = Buffer.alloc(0);
        let discarding = false;
        let chain = Promise.resolve();
        const enqueueLine = (line: string) => {
            chain = chain.then(() => handleLine(line));
        };
        const enqueueOversized = () => {
            chain = chain.then(() => replyError(null, -32600, 'Request exceeds maximum frame size.'));
        };
        process.stdin.on('data', (chunk: Buffer | string) => {
            const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
            let offset = 0;
            while (offset < bytes.length) {
                const nl = bytes.indexOf(0x0a, offset);
                if (discarding) {
                    if (nl === -1) return;
                    discarding = false;
                    offset = nl + 1;
                    continue;
                }
                if (nl === -1) {
                    const remaining = bytes.subarray(offset);
                    if (buffer.length + remaining.length > maxFrameBytes) {
                        buffer = Buffer.alloc(0);
                        discarding = true;
                        enqueueOversized();
                        return;
                    }
                    buffer = Buffer.concat([buffer, remaining]);
                    return;
                }
                const slice = bytes.subarray(offset, nl);
                offset = nl + 1;
                if (buffer.length + slice.length > maxFrameBytes) {
                    buffer = Buffer.alloc(0);
                    enqueueOversized();
                    continue;
                }
                const combined = buffer.length > 0 ? Buffer.concat([buffer, slice]) : slice;
                buffer = Buffer.alloc(0);
                let text = combined.toString('utf8');
                if (text.endsWith('\r')) text = text.slice(0, -1);
                enqueueLine(text);
            }
        });
        process.stdin.on('end', () => {
            if (!discarding && buffer.length > 0) {
                let text = buffer.toString('utf8');
                if (text.endsWith('\r')) text = text.slice(0, -1);
                enqueueLine(text);
            }
            void chain.finally(resolve);
        });
        process.stdin.on('error', () => { void chain.finally(resolve); });
    });
}
