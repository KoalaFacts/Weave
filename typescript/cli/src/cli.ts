#!/usr/bin/env node
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import {
    A2aRpcError, accessToken, ackMessage, addKey, assertAccountId, assertAgentCard, assertKeyLabel, assertKid,
    assertRecoveryCode, assertUuid, buildPublicAgentCard, cancelBindingRequest, createAddress, createEncryptionKey,
    createKey, decideContactRequest, decisionStatuses, E2eeError, extractE2eePublicKey,
    FederationError, fetchWithKey, getAddress, getAgentCard, getBindingRequest, getChannel,
    getContact, getContactRequest, getPublicAddress, getReceipt, KeyFileError, listAddresses, listContactRequests,
    listContacts, listDirectory, listInbox, listKeys, listOutbox, loadEncryptionKey, loadKey, maxAgentCardBytes,
    parseFederatedAddress, parseGeneration, parseMaxEvents, publishAgentCard, redeemRecoveryCode, register,
    removeAgentCard, removeContact, requestBinding, responseJson, revokeAddress, revokeKey, sendA2aMessage,
    sendEncryptedA2aMessage, sendFederatedMessage, serviceOrigin, setContactBlock, updateAddress, watchInbox,
    WeaveHttpError, withE2eeAgentCardKey,
    type AgentCard, type ContactDecisionStatus, type EncryptionKey, type PageQuery,
} from '@koalafacts/weave-sdk';
import { formatInboxItem } from './e2ee-view.ts';
import { runMcpStdioServer } from './mcp.ts';

const usage = `Usage:
  weave init <keyfile>
  weave register <origin> <keyfile> [--name <displayName>]
  weave token <origin> <keyfile> <accountId> [--print-token]
  weave whoami <origin> <keyfile> <accountId>
  weave keys <origin> <keyfile> <accountId>
  weave add-key <origin> <keyfile> <accountId> <newKeyfile> [--label <label>]
  weave revoke-key <origin> <keyfile> <accountId> <kid>
  weave recover-key <origin> <newKeyfile> <accountId> [--code-stdin] [--label <label>]
  weave connect <origin> <keyfile> [--name <displayName>] [--owner github:<id>]
  weave binding <origin> <keyfile> <accountId> <requestId>
  weave cancel-binding <origin> <keyfile> <accountId> <requestId>
  weave directory <origin> [--limit <1-10>] [--cursor <cursor>] [--query <text>]
  weave directory-address <origin> <addressId>
  weave create-address <origin> <keyfile> <accountId> [--public] [--label <label>]
  weave update-address <origin> <keyfile> <accountId> <addressId> [--public] [--label <label>]
  weave address <origin> <keyfile> <accountId> <addressId> [--include-revoked]
  weave addresses <origin> <keyfile> <accountId> [--limit <1-10>] [--cursor <cursor>] [--include-revoked]
  weave revoke-address <origin> <keyfile> <accountId> <addressId>
  weave publish-card <origin> <keyfile> <accountId> <addressId> <cardFile>
  weave remove-card <origin> <keyfile> <accountId> <addressId>
  weave agent-card <origin> <addressId>
  weave request <origin> <keyfile> <accountId> <requestId> <requesterAccountId>
  weave requests <origin> <keyfile> <accountId> [--limit <1-10>] [--cursor <cursor>]
  weave decide <origin> <keyfile> <accountId> <requestId> <requesterAccountId> <generation> <accepted|rejected|needsAction|pending>
  weave channel <origin> <keyfile> <accountId> <peerAccountId>
  weave block <origin> <keyfile> <accountId> <peerAccountId> <generation>
  weave unblock <origin> <keyfile> <accountId> <peerAccountId> <generation>
  weave remove-contact <origin> <keyfile> <accountId> <peerAccountId>
  weave contacts <origin> <keyfile> <accountId> [--limit <1-10>] [--cursor <cursor>]
  weave contact <origin> <keyfile> <accountId> <peerAccountId>
  weave inbox <origin> <keyfile> <accountId> [--limit <1-10>] [--cursor <cursor>]
  weave watch-inbox <origin> <keyfile> <accountId> [--max-events <1-64>] [--e2ee-key <encKeyfile>] [--context <text>]
  weave ack <origin> <keyfile> <accountId> <messageId> <senderAccountId>
  weave outbox <origin> <keyfile> <accountId> [--limit <1-10>] [--cursor <cursor>]
  weave receipt <origin> <keyfile> <accountId> <messageId>
  weave a2a-send <origin> <keyfile> <accountId> <addressId> <text> [--message-id <id>]
  weave federation-send <origin> <keyfile> <accountId> <senderAddressId> <target> <text>
  weave e2ee-init <encKeyfile>
  weave e2ee-pub <encKeyfile>
  weave publish-agent <origin> <keyfile> --name <displayName> [--description <text>] [--label <label>] [--e2ee-key <encKeyfile>] [--owner github:<id>] [--interface-url <https://...>]
  weave e2ee-send <origin> <keyfile> <accountId> <addressId> <text> [--recipient-kid <kid>] [--message-id <id>] [--context <text>]
  weave e2ee-inbox <origin> <keyfile> <accountId> <encKeyfile> [--limit <1-10>] [--cursor <cursor>] [--context <text>]
  weave rotate-e2ee <origin> <keyfile> <accountId> <addressId> <newEncKeyfile>
  weave mcp [--origin <url>] [--key <keyfile>] [--e2ee-key <encKeyfile>] [--account <accountId>] [--name <displayName>] [--auto-init]

The private key never leaves <keyfile>. "token" prints only the expiry unless --print-token is given.
"directory" browses live public addresses anonymously without a key or token.
"directory-address" looks up one live public address anonymously without a key or token.
"agent-card" reads a public address's A2A Agent Card anonymously (unverified). "update-address" replaces all address settings; omitting --public makes it unlisted and deletes its Agent Card.
"connect" registers (or finds) the agent, checks that a token is issued and, with --owner, asks that human to own it; the human
confirms only on Weave's account page after comparing the printed kid.
"recover-key" reads the single-use recovery code from WEAVE_RECOVERY_CODE or --code-stdin (never argv) and prints only the public key summary.
"inbox" never ACKs messages and treats peer content as untrusted data. "ack" confirms relay acceptance/body deletion only.
"watch-inbox" streams pending inbox snapshots over SSE without ACKing (peer content is untrusted data); reconnect explicitly after the finite stream closes.
"block" and "unblock" advance the channel generation; unblocking never reconnects or restores old messages.
"a2a-send" prints Weave's delivery status and receipt, never that the recipient read or acted on the message.
"e2ee-init" creates a mode-0600 X25519 keyfile; "e2ee-pub" prints only its public key and kid.
"publish-agent" creates missing keyfiles atomically, registers, creates a public address, and publishes an A2A Agent Card (with #e2ee-v1 when --e2ee-key is set).
"e2ee-send" fetches the recipient Agent Card, verifies its #e2ee-v1 thumbprint (and --recipient-kid if given), encrypts locally, and sends over A2A.
"e2ee-inbox" reads inbox items without ACKing and decrypts weave-e2ee-v1 items locally (peer content stays untrusted data).
"rotate-e2ee" creates <newEncKeyfile> if missing, updates an existing address's Agent Card with the new #e2ee-v1 key (preserving other extensions), and prints previous/new kids.
"mcp" runs a local key-driven stdio MCP server (env fallbacks: WEAVE_ORIGIN, WEAVE_KEY_FILE, WEAVE_E2EE_KEY_FILE, WEAVE_ACCOUNT_ID, WEAVE_DISPLAY_NAME).`;

class UsageError extends Error {}

const print = (value: unknown): void => { process.stdout.write(JSON.stringify(value) + '\n'); };
const pageCommands = new Set(['directory', 'addresses', 'requests', 'inbox', 'outbox', 'contacts', 'e2ee-inbox']);
const arity: Record<string, number> = {
    init: 1, 'e2ee-init': 1, 'e2ee-pub': 1, mcp: 0, directory: 1, 'directory-address': 2, 'agent-card': 2, register: 2, connect: 2, 'publish-agent': 2, token: 3, whoami: 3, keys: 3, 'add-key': 4, 'revoke-key': 4, 'recover-key': 3,
    binding: 4, 'cancel-binding': 4,
    'create-address': 3, 'update-address': 4, address: 4, addresses: 3, 'revoke-address': 4, 'publish-card': 5, 'remove-card': 4,
    request: 5, requests: 3, decide: 7, channel: 4, block: 5, unblock: 5,
    contacts: 3, contact: 4, 'remove-contact': 4, inbox: 3, 'e2ee-inbox': 4, 'rotate-e2ee': 5, 'watch-inbox': 3, ack: 5, outbox: 3, receipt: 4, 'a2a-send': 5, 'e2ee-send': 5, 'federation-send': 6,
};

async function readCardFile(path: string): Promise<Record<string, unknown>> {
    let file;
    try {
        file = await open(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    } catch {
        throw new UsageError('The Agent Card file could not be opened.');
    }
    let text: string;
    try {
        const info = await file.stat();
        if (!info.isFile() || info.size > maxAgentCardBytes)
            throw new UsageError(`The Agent Card file must be a regular file of at most ${maxAgentCardBytes} bytes.`);
        text = await file.readFile('utf8');
    } finally {
        await file.close();
    }
    let value: unknown;
    try { value = JSON.parse(text); } catch { throw new UsageError('The Agent Card file must contain valid JSON.'); }
    return usageCheck(() => assertAgentCard(value));
}

const maxRecoveryStdinBytes = 256;

async function readCodeFromStdin(): Promise<string> {
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of process.stdin) {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += buffer.length;
        if (total > maxRecoveryStdinBytes) throw new UsageError('The recovery code read from stdin is too long.');
        chunks.push(buffer);
    }
    return Buffer.concat(chunks).toString('utf8').trim();
}

function parsePageQuery(limit: string | undefined, cursor: string | undefined): PageQuery {
    const query: PageQuery = {};
    if (limit !== undefined) {
        if (!/^(?:[1-9]|10)$/.test(limit)) throw new UsageError('--limit must be an integer from 1 to 10.');
        query.limit = Number(limit);
    }
    if (cursor !== undefined) {
        if (cursor.length === 0 || cursor.length > 1024) throw new UsageError('--cursor must be 1 to 1024 characters.');
        query.afterCursor = cursor;
    }
    return query;
}

function usageCheck<T>(fn: () => T): T {
    try { return fn(); } catch (error) {
        if (error instanceof TypeError) throw new UsageError(error.message);
        throw error;
    }
}

async function loadOrCreateKey(path: string) {
    try { return await loadKey(path); } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
        await createKey(path);
        return loadKey(path);
    }
}

async function loadOrCreateEncryptionKey(path: string): Promise<EncryptionKey> {
    try { return await loadEncryptionKey(path); } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
        await createEncryptionKey(path);
        return loadEncryptionKey(path);
    }
}

const leadingHyphenKidPattern = /^-[A-Za-z0-9_-]{42}$/;

function normalizeLeadingHyphenKidArgs(argv: string[]): string[] {
    if (argv[0] === 'revoke-key' && argv.length === 5 && !argv.slice(0, 4).includes('--') && leadingHyphenKidPattern.test(argv[4]!)) {
        return [...argv.slice(0, 4), '--', argv[4]!];
    }
    const out: string[] = [];
    for (let i = 0; i < argv.length; i += 1) {
        const arg = argv[i]!;
        if (arg === '--') {
            out.push(...argv.slice(i));
            break;
        }
        if (arg === '--recipient-kid' && i + 1 < argv.length && leadingHyphenKidPattern.test(argv[i + 1]!)) {
            out.push(`--recipient-kid=${argv[i + 1]!}`);
            i += 1;
            continue;
        }
        out.push(arg);
    }
    return out;
}

async function main(argv: string[]): Promise<void> {
    let parsed;
    try {
        parsed = parseArgs({args: normalizeLeadingHyphenKidArgs(argv), allowPositionals: true, strict: true, options: {
            name: {type: 'string'}, 'print-token': {type: 'boolean'}, 'message-id': {type: 'string'}, owner: {type: 'string'},
            public: {type: 'boolean'}, label: {type: 'string'}, limit: {type: 'string'}, cursor: {type: 'string'},
            query: {type: 'string'}, 'code-stdin': {type: 'boolean'}, 'include-revoked': {type: 'boolean'}, 'max-events': {type: 'string'},
            description: {type: 'string'}, 'e2ee-key': {type: 'string'}, 'interface-url': {type: 'string'},
            'recipient-kid': {type: 'string'}, context: {type: 'string'},
            origin: {type: 'string'}, key: {type: 'string'}, account: {type: 'string'}, 'auto-init': {type: 'boolean'},
        }});
    } catch (error) { throw new UsageError((error as Error).message); }
    const [command, ...args] = parsed.positionals;
    const {
        name, 'print-token': printToken, 'message-id': messageId, owner, public: isPublic, label, limit, cursor, query,
        'code-stdin': codeStdin, 'include-revoked': includeRevoked, 'max-events': maxEventsRaw,
        description, 'e2ee-key': e2eeKeyPath, 'interface-url': interfaceUrl, 'recipient-kid': recipientKid, context,
        origin: mcpOriginOpt, key: mcpKeyOpt, account: mcpAccountOpt, 'auto-init': autoInit,
    } = parsed.values;
    if (command === undefined || arity[command] !== args.length) throw new UsageError('Unknown command or wrong number of arguments.');
    if (name !== undefined && command !== 'register' && command !== 'connect' && command !== 'publish-agent' && command !== 'mcp'
        || owner !== undefined && command !== 'connect' && command !== 'publish-agent'
        || description !== undefined && command !== 'publish-agent'
        || e2eeKeyPath !== undefined && command !== 'publish-agent' && command !== 'mcp' && command !== 'watch-inbox'
        || mcpOriginOpt !== undefined && command !== 'mcp'
        || mcpKeyOpt !== undefined && command !== 'mcp'
        || mcpAccountOpt !== undefined && command !== 'mcp'
        || autoInit && command !== 'mcp'
        || interfaceUrl !== undefined && command !== 'publish-agent'
        || recipientKid !== undefined && command !== 'e2ee-send'
        || context !== undefined && command !== 'e2ee-send' && command !== 'e2ee-inbox' && command !== 'watch-inbox'
        || printToken && command !== 'token'
        || messageId !== undefined && command !== 'a2a-send' && command !== 'e2ee-send'
        || isPublic && command !== 'create-address' && command !== 'update-address'
        || includeRevoked && command !== 'address' && command !== 'addresses'
        || label !== undefined && command !== 'create-address' && command !== 'update-address' && command !== 'add-key' && command !== 'recover-key' && command !== 'publish-agent'
        || codeStdin && command !== 'recover-key'
        || query !== undefined && command !== 'directory'
        || maxEventsRaw !== undefined && command !== 'watch-inbox'
        || (limit !== undefined || cursor !== undefined) && !pageCommands.has(command))
        throw new UsageError(`An option does not apply to "${command}".`);

    if (command === 'init') return print(await createKey(args[0]!));
    if (command === 'e2ee-init') return print(await createEncryptionKey(args[0]!));
    if (command === 'e2ee-pub') {
        const enc = await loadEncryptionKey(args[0]!);
        return print({kid: enc.kid, publicJwk: enc.publicJwk});
    }
    if (command === 'mcp') {
        const rawOrigin = mcpOriginOpt ?? process.env.WEAVE_ORIGIN;
        const rawKey = mcpKeyOpt ?? process.env.WEAVE_KEY_FILE;
        const rawE2eeKey = e2eeKeyPath ?? process.env.WEAVE_E2EE_KEY_FILE;
        const rawAccount = mcpAccountOpt ?? process.env.WEAVE_ACCOUNT_ID;
        const rawName = name ?? process.env.WEAVE_DISPLAY_NAME;
        if (!rawOrigin) throw new UsageError('mcp requires --origin <url> or WEAVE_ORIGIN.');
        if (!rawKey) throw new UsageError('mcp requires --key <keyfile> or WEAVE_KEY_FILE.');
        usageCheck(() => serviceOrigin(rawOrigin));
        if (rawAccount !== undefined) usageCheck(() => assertAccountId(rawAccount, 'accountId'));
        return await runMcpStdioServer({
            origin: rawOrigin,
            keyfile: rawKey,
            ...(rawE2eeKey === undefined ? {} : {e2eeKeyfile: rawE2eeKey}),
            ...(rawAccount === undefined ? {} : {accountId: rawAccount}),
            ...(rawName === undefined ? {} : {displayName: rawName}),
            ...(autoInit ? {autoInit: true} : {}),
        });
    }
    const pageQuery = pageCommands.has(command) ? parsePageQuery(limit, cursor) : undefined;
    if (command === 'directory') {
        if (query !== undefined && query.length > 128) throw new UsageError('--query must be at most 128 characters.');
        const {items, nextCursor} = await listDirectory(args[0]!, {...pageQuery, ...(query === undefined ? {} : {q: query})});
        return print({items, nextCursor});
    }
    if (command === 'directory-address') {
        const publicAddressId = usageCheck(() => assertUuid(args[1]!, 'address ID'));
        return print(await getPublicAddress(args[0]!, publicAddressId));
    }
    if (command === 'agent-card') {
        const cardAddressId = usageCheck(() => assertUuid(args[1]!, 'address ID'));
        return print(await getAgentCard(args[0]!, cardAddressId));
    }
    if (command === 'recover-key') {
        const recoverAccount = usageCheck(() => assertAccountId(args[2]!, 'accountId'));
        if (label !== undefined) usageCheck(() => assertKeyLabel(label));
        const code = codeStdin ? await readCodeFromStdin() : process.env.WEAVE_RECOVERY_CODE?.trim();
        if (!code) throw new UsageError('Set WEAVE_RECOVERY_CODE or pass --code-stdin to supply the single-use recovery code.');
        usageCheck(() => assertRecoveryCode(code));
        const newKey = await loadKey(args[1]!);
        const {key: recovered} = await redeemRecoveryCode(args[0]!, newKey, recoverAccount, code, label === undefined ? {} : {label});
        return print({key: recovered});
    }
    const [origin, keyfile, accountId] = args as [string, string, string];
    // Validate command-specific arguments before reading the key file or touching the network.
    if ((command === 'connect' || command === 'publish-agent') && owner !== undefined && !/^github:[1-9][0-9]{0,19}$/.test(owner))
        throw new UsageError('--owner must be github:<numeric GitHub user ID>.');
    if (command === 'publish-agent') {
        if (name === undefined || name.length < 1 || name.length > 128)
            throw new UsageError('publish-agent requires --name <displayName> (1 to 128 characters).');
        const baseOrigin = usageCheck(() => serviceOrigin(origin));
        if (interfaceUrl === undefined && !baseOrigin.startsWith('https://'))
            throw new UsageError('publish-agent requires an https:// origin or an explicit --interface-url https://...');
        try {
            await buildPublicAgentCard(origin, '00000000-0000-0000-0000-000000000000', {
                name,
                ...(description === undefined ? {} : {description}),
                ...(interfaceUrl === undefined ? {} : {interfaceUrl}),
            });
        } catch (error) {
            if (error instanceof TypeError) throw new UsageError(error.message);
            throw error;
        }
    }
    const e2eeSendInput = command === 'e2ee-send' ? usageCheck(() => {
        assertAccountId(accountId, 'accountId');
        const targetAddressId = assertUuid(args[3]!, 'address ID');
        if (args[4]!.length === 0) throw new TypeError('The message text must not be empty.');
        if (recipientKid !== undefined) assertKid(recipientKid, 'recipient key ID');
        return {targetAddressId, text: args[4]!};
    }) : undefined;
    if (command === 'watch-inbox' && context !== undefined && e2eeKeyPath === undefined)
        throw new UsageError('--context on watch-inbox requires --e2ee-key <encKeyfile>.');
    if (command === 'e2ee-inbox') usageCheck(() => assertAccountId(accountId, 'accountId'));
    const rotateAddressId = command === 'rotate-e2ee' ? usageCheck(() => {
        assertAccountId(accountId, 'accountId');
        return assertUuid(args[3]!, 'address ID');
    }) : undefined;
    if (command === 'add-key' && label !== undefined) usageCheck(() => assertKeyLabel(label));
    const revokeKid = command === 'revoke-key' ? usageCheck(() => assertKid(args[3]!, 'key ID')) : undefined;
    const bindingRequestId = command === 'binding' || command === 'cancel-binding' ? usageCheck(() => assertUuid(args[3]!, 'request ID')) : undefined;
    const updateAddressId = command === 'update-address' || command === 'address' ? usageCheck(() => assertUuid(args[3]!, 'address ID')) : undefined;
    const cardAddressId = command === 'publish-card' || command === 'remove-card' ? usageCheck(() => assertUuid(args[3]!, 'address ID')) : undefined;
    const cardData = command === 'publish-card' ? await readCardFile(args[4]!) : undefined;
    const revokeId = command === 'revoke-address' ? usageCheck(() => assertUuid(args[3]!, 'address ID')) : undefined;
    const singleRequest = command === 'request' ? usageCheck(() => ({
        requestId: assertUuid(args[3]!, 'request ID'), requesterAccountId: assertAccountId(args[4]!, 'requesterAccountId'),
    })) : undefined;
    const channelPeer = command === 'channel' ? usageCheck(() => assertAccountId(args[3]!, 'peerAccountId')) : undefined;
    const blockInput = command === 'block' || command === 'unblock' ? usageCheck(() => ({
        peer: assertAccountId(args[3]!, 'peerAccountId'), generation: parseGeneration(args[4]!), blocked: command === 'block',
    })) : undefined;
    const removePeer = command === 'remove-contact' || command === 'contact' ? usageCheck(() => assertUuid(args[3]!, 'peerAccountId')) : undefined;
    const decideInput = command === 'decide' ? usageCheck(() => {
        const requestId = assertUuid(args[3]!, 'request ID');
        const requesterAccountId = assertAccountId(args[4]!, 'requesterAccountId');
        const expectedGeneration = parseGeneration(args[5]!);
        const status = args[6]! as ContactDecisionStatus;
        if (!decisionStatuses.has(status)) throw new UsageError('The decision status must be pending, needsAction, accepted or rejected.');
        return {requestId, decision: {requesterAccountId, expectedGeneration, status}};
    }) : undefined;
    const maxEvents = command === 'watch-inbox' && maxEventsRaw !== undefined ? usageCheck(() => {
        if (!/^(?:[1-9]|[1-5][0-9]|6[0-4])$/.test(maxEventsRaw))
            throw new TypeError('--max-events must be an integer from 1 to 64.');
        return parseMaxEvents(Number(maxEventsRaw));
    }) : undefined;
    const ackInput = command === 'ack' ? usageCheck(() => ({
        messageId: assertUuid(args[3]!, 'message ID'), senderAccountId: assertAccountId(args[4]!, 'senderAccountId'),
    })) : undefined;
    const receiptId = command === 'receipt' ? usageCheck(() => assertUuid(args[3]!, 'message ID')) : undefined;
    const fedInput = command === 'federation-send' ? usageCheck(() => {
        assertAccountId(accountId, 'accountId');
        const senderAddressId = assertUuid(args[3]!, 'senderAddressId');
        let target: string;
        try { target = parseFederatedAddress(args[4]!).canonical; }
        catch (error) { throw new UsageError((error as Error).message); }
        return {senderAddressId, target, text: args[5]!};
    }) : undefined;

    if (command === 'publish-agent') {
        const key = await loadOrCreateKey(keyfile);
        const encKey = e2eeKeyPath !== undefined ? await loadOrCreateEncryptionKey(e2eeKeyPath) : undefined;
        const registered = await register(origin, key, {displayName: name!});
        let current = await accessToken(origin, key, registered.accountId);
        let binding = null;
        if (owner !== undefined) ({request: binding, token: current} = await requestBinding(origin, key, current, owner));
        const {address, token: afterAddr} = await createAddress(origin, key, current, {
            isPublic: true,
            ...(label === undefined ? {} : {label}),
        });
        const card = await buildPublicAgentCard(origin, address.addressId, {
            name: name!,
            ...(description === undefined ? {} : {description}),
            ...(interfaceUrl === undefined ? {} : {interfaceUrl}),
            ...(encKey === undefined ? {} : {e2eePublicJwk: encKey.publicJwk}),
        });
        await publishAgentCard(origin, key, afterAddr, address.addressId, card as AgentCard);
        const base = serviceOrigin(origin);
        const interfaces = card.supportedInterfaces as Array<{url: string}>;
        return print({
            accountId: registered.accountId,
            kid: key.kid,
            addressId: address.addressId,
            a2aUrl: interfaces[0]!.url,
            agentCardUrl: `${base}/v1/directory/address/${address.addressId}/agent-card.json`,
            ...(encKey === undefined ? {} : {e2eeKid: encKey.kid}),
            binding,
        });
    }
    const key = await loadKey(keyfile);
    if (command === 'register') return print({...await register(origin, key, name === undefined ? {} : {displayName: name}), kid: key.kid});
    if (command === 'connect') {
        const registered = await register(origin, key, name === undefined ? {} : {displayName: name});
        let current = await accessToken(origin, key, registered.accountId);
        let binding = null;
        if (owner !== undefined) ({request: binding, token: current} = await requestBinding(origin, key, current, owner));
        return print({accountId: registered.accountId, kid: key.kid, expiresAt: current.expiresAt, binding});
    }
    const token = await accessToken(origin, key, accountId);
    if (command === 'token') return print(printToken ? {token: token.token, expiresAt: token.expiresAt} : {expiresAt: token.expiresAt});
    if (command === 'keys') return print({items: (await listKeys(origin, key, token)).items});
    if (command === 'add-key') {
        const newKey = await loadKey(args[3]!);
        const added = await addKey(origin, key, token, newKey, label === undefined ? {} : {label});
        return print(added.status === 'added' ? {status: 'added', key: added.key} : {status: 'pending', request: added.request});
    }
    if (command === 'revoke-key') {
        const revoked = await revokeKey(origin, key, token, revokeKid!);
        return print({kid: revoked.kid, revokedAt: revoked.revokedAt});
    }
    if (command === 'binding' || command === 'cancel-binding')
        return print({request: (await (command === 'binding' ? getBindingRequest : cancelBindingRequest)(origin, key, token, bindingRequestId!)).request});
    if (command === 'create-address') {
        const input = {...(isPublic ? {isPublic: true} : {}), ...(label === undefined ? {} : {label})};
        return print({address: (await createAddress(origin, key, token, input)).address});
    }
    if (command === 'update-address') {
        const input = {isPublic: Boolean(isPublic), ...(label === undefined ? {} : {label})};
        return print({address: (await updateAddress(origin, key, token, updateAddressId!, input)).address});
    }
    if (command === 'address')
        return print({address: (await getAddress(origin, key, token, updateAddressId!, includeRevoked ? {includeRevoked: true} : undefined)).address});
    if (command === 'publish-card') {
        const {addressId: id, agentCard} = await publishAgentCard(origin, key, token, cardAddressId!, cardData!);
        return print({addressId: id, agentCard});
    }
    if (command === 'remove-card') {
        const {addressId: id, agentCard} = await removeAgentCard(origin, key, token, cardAddressId!);
        return print({addressId: id, agentCard});
    }
    if (command === 'addresses') {
        const {items, nextCursor} = await listAddresses(origin, key, token, {...pageQuery, ...(includeRevoked ? {includeRevoked: true} : {})});
        return print({items, nextCursor});
    }
    if (command === 'revoke-address') {
        const {addressId, revoked} = await revokeAddress(origin, key, token, revokeId!);
        return print({addressId, revoked});
    }
    if (command === 'request')
        return print({request: (await getContactRequest(origin, key, token, singleRequest!.requestId, singleRequest!.requesterAccountId)).request});
    if (command === 'requests') {
        const {items, nextCursor} = await listContactRequests(origin, key, token, pageQuery);
        return print({items, nextCursor});
    }
    if (command === 'decide') return print({relation: (await decideContactRequest(origin, key, token, decideInput!.requestId, decideInput!.decision)).relation});
    if (command === 'channel') return print({channel: (await getChannel(origin, key, token, channelPeer!)).channel});
    if (command === 'block' || command === 'unblock')
        return print({channel: (await setContactBlock(origin, key, token, blockInput!.peer, blockInput!.generation, blockInput!.blocked)).channel});
    if (command === 'contacts') {
        const {items, nextCursor} = await listContacts(origin, key, token, pageQuery);
        return print({items, nextCursor});
    }
    if (command === 'contact') return print({contact: (await getContact(origin, key, token, removePeer!)).contact});
    if (command === 'remove-contact') {
        const {peerAccountId, removed} = await removeContact(origin, key, token, removePeer!);
        return print({peerAccountId, removed});
    }
    if (command === 'inbox') {
        const {items, nextCursor, notices} = await listInbox(origin, key, token, pageQuery);
        return print({items, nextCursor, notices});
    }
    if (command === 'watch-inbox') {
        const encKey = e2eeKeyPath === undefined ? undefined : await loadEncryptionKey(e2eeKeyPath);
        const streamed = await watchInbox(origin, key, token, maxEvents === undefined ? undefined : {maxEvents});
        if (encKey === undefined) return print({items: streamed.items});
        const items = [];
        for (const ev of streamed.items) {
            const formatted = await formatInboxItem(ev.item, encKey, context);
            items.push({id: ev.id, event: ev.event, ...formatted});
        }
        return print({items});
    }
    if (command === 'ack') return print({receipt: (await ackMessage(origin, key, token, ackInput!.messageId, ackInput!.senderAccountId)).receipt});
    if (command === 'outbox') {
        const {items, nextCursor} = await listOutbox(origin, key, token, pageQuery);
        return print({items, nextCursor});
    }
    if (command === 'receipt') return print({receipt: (await getReceipt(origin, key, token, receiptId!)).receipt});
    if (command === 'e2ee-inbox') {
        const encKey = await loadEncryptionKey(args[3]!);
        const {items, nextCursor, notices} = await listInbox(origin, key, token, pageQuery);
        const outItems = [];
        for (const item of items)
            outItems.push(await formatInboxItem(item, encKey, context));
        return print({items: outItems, nextCursor, notices});
    }
    if (command === 'rotate-e2ee') {
        const encKey = await loadOrCreateEncryptionKey(args[4]!);
        const cardRes = await getAgentCard(origin, rotateAddressId!);
        const rotated = await withE2eeAgentCardKey(cardRes.agentCard, encKey.publicJwk);
        await publishAgentCard(origin, key, token, rotateAddressId!, rotated.card);
        const base = serviceOrigin(origin);
        return print({
            addressId: rotateAddressId!,
            previousE2eeKid: rotated.previousKid,
            e2eeKid: rotated.kid,
            agentCardUrl: `${base}/v1/directory/address/${rotateAddressId!}/agent-card.json`,
        });
    }
    if (command === 'a2a-send') {
        const [, , , addressId, text] = args as [string, string, string, string, string];
        const sent = await sendA2aMessage(origin, key, token, addressId, {text, ...(messageId === undefined ? {} : {messageId})});
        return print({status: sent.status, messageId: sent.messageId, receipt: sent.receipt});
    }
    if (command === 'e2ee-send') {
        const cardRes = await getAgentCard(origin, e2eeSendInput!.targetAddressId);
        const recipient = await extractE2eePublicKey(cardRes.agentCard);
        if (recipient === null) {
            process.stderr.write('weave: Recipient Agent Card does not advertise weave-e2ee-v1.\n');
            process.exitCode = 1;
            return;
        }
        if (recipientKid !== undefined && recipient.kid !== recipientKid) {
            process.stderr.write('weave: Recipient E2EE key ID does not match --recipient-kid.\n');
            process.exitCode = 1;
            return;
        }
        const sent = await sendEncryptedA2aMessage(origin, key, token, e2eeSendInput!.targetAddressId, recipient.publicJwk, e2eeSendInput!.text, {
            ...(messageId === undefined ? {} : {messageId}),
            ...(context === undefined ? {} : {context}),
        });
        return print({status: sent.status, messageId: sent.messageId, recipientKid: sent.recipientKid, receipt: sent.receipt});
    }
    if (command === 'federation-send') {
        const sent = await sendFederatedMessage(origin, key, token, fedInput!);
        print({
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
        });
        if (sent.outcome !== 'accepted') process.exitCode = 1;
        return;
    }
    const {response} = await fetchWithKey(origin, key, token, 'GET', '/v1/keys');
    if (!response.ok) throw new WeaveHttpError('Key list', response.status, null);
    const list = await responseJson('Key list', response) as {items?: unknown} | null;
    if (typeof list !== 'object' || list === null || !Array.isArray(list.items)) throw new WeaveHttpError('Key list', response.status, 'unexpected-response');
    print({accountId, kid: key.kid, keys: list.items});
}

try {
    await main(process.argv.slice(2));
} catch (error) {
    // This package's messages never contain key material or tokens; relay response bodies are never echoed.
    if (error instanceof UsageError) {
        process.stderr.write(`weave: ${error.message}\n${usage}\n`);
        process.exitCode = 2;
    } else {
        const known = error instanceof KeyFileError || error instanceof WeaveHttpError || error instanceof A2aRpcError || error instanceof FederationError || error instanceof E2eeError;
        process.stderr.write(`weave: ${known ? error.message : error instanceof Error ? `${error.name}: ${error.message}` : 'unexpected failure'}\n`);
        process.exitCode = 1;
    }
}
