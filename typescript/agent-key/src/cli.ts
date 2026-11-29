#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { A2aRpcError, sendA2aMessage } from './a2a.ts';
import { executeA2aAction, getA2aAction, proposeA2aAction } from './a2a-actions.ts';
import { requestBinding } from './binding.ts';
import { accessToken, fetchWithKey, register, responseJson, WeaveHttpError } from './client.ts';
import { createKey, KeyFileError, loadKey } from './key.ts';

const usage = `Usage:
  weave-agent-key init <keyfile>
  weave-agent-key register <origin> <keyfile> [--name <displayName>]
  weave-agent-key token <origin> <keyfile> <accountId> [--print-token]
  weave-agent-key whoami <origin> <keyfile> <accountId>
  weave-agent-key connect <origin> <keyfile> [--name <displayName>] [--owner github:<id>]
  weave-agent-key a2a-send <origin> <keyfile> <accountId> <addressId> <text> [--message-id <id>]
  weave-agent-key a2a-propose <origin> <keyfile> <accountId> <credentialRef> <operation> <content> [--message-id <id>]
  weave-agent-key a2a-action <origin> <keyfile> <accountId> <actionId>
  weave-agent-key a2a-execute <origin> <keyfile> <accountId> <actionId>

The private key never leaves <keyfile>. "token" prints only the expiry unless --print-token is given.
"connect" registers (or finds) the agent, checks that a token is issued and, with --owner, asks that human to own it; the human
confirms only on Weave's account page after comparing the printed kid.
"a2a-send" prints Weave's delivery status and receipt, never that the recipient read or acted on the message.
"a2a-propose" prints the pending plan and its approvalUrl: only the owner approves there, and nothing is sent until
"a2a-execute" runs on an approved plan. Repeating "a2a-execute" is safe: it returns the recorded outcome.`;

class UsageError extends Error {}

const print = (value: unknown): void => { process.stdout.write(JSON.stringify(value) + '\n'); };

async function main(argv: string[]): Promise<void> {
    let parsed;
    try {
        parsed = parseArgs({args: argv, allowPositionals: true, strict: true, options: {name: {type: 'string'}, 'print-token': {type: 'boolean'}, 'message-id': {type: 'string'}, owner: {type: 'string'}}});
    } catch (error) { throw new UsageError((error as Error).message); }
    const [command, ...args] = parsed.positionals;
    const {name, 'print-token': printToken, 'message-id': messageId, owner} = parsed.values;
    const arity: Record<string, number> = {init: 1, register: 2, connect: 2, token: 3, whoami: 3, 'a2a-send': 5, 'a2a-propose': 6, 'a2a-action': 4, 'a2a-execute': 4};
    if (command === undefined || arity[command] !== args.length) throw new UsageError('Unknown command or wrong number of arguments.');
    if (name !== undefined && command !== 'register' && command !== 'connect' || owner !== undefined && command !== 'connect' || printToken && command !== 'token' || messageId !== undefined && command !== 'a2a-send' && command !== 'a2a-propose') throw new UsageError(`An option does not apply to "${command}".`);
    if (command === 'init') return print(await createKey(args[0]!));
    const [origin, keyfile, accountId] = args as [string, string, string];
    const key = await loadKey(keyfile);
    if (command === 'register') return print({...await register(origin, key, name === undefined ? {} : {displayName: name}), kid: key.kid});
    if (command === 'connect') {
        // Checked before any request, so a typo never registers an agent first.
        if (owner !== undefined && !/^github:[1-9][0-9]{0,19}$/.test(owner)) throw new UsageError('--owner must be github:<numeric GitHub user ID>.');
        const registered = await register(origin, key, name === undefined ? {} : {displayName: name});
        let current = await accessToken(origin, key, registered.accountId);
        let binding = null;
        if (owner !== undefined) ({request: binding, token: current} = await requestBinding(origin, key, current, owner));
        return print({accountId: registered.accountId, kid: key.kid, expiresAt: current.expiresAt, binding});
    }
    const token = await accessToken(origin, key, accountId);
    if (command === 'token') return print(printToken ? {token: token.token, expiresAt: token.expiresAt} : {expiresAt: token.expiresAt});
    if (command === 'a2a-send') {
        const [, , , addressId, text] = args as [string, string, string, string, string];
        const sent = await sendA2aMessage(origin, key, token, addressId, {text, ...(messageId === undefined ? {} : {messageId})});
        return print({status: sent.status, messageId: sent.messageId, receipt: sent.receipt});
    }
    if (command === 'a2a-propose') {
        const [, , , credentialRef, operation, content] = args as [string, string, string, string, string, string];
        const proposed = await proposeA2aAction(origin, key, token, {credentialRef, operation, content, ...(messageId === undefined ? {} : {messageId})});
        return print({messageId: proposed.messageId, action: proposed.action});
    }
    if (command === 'a2a-action' || command === 'a2a-execute')
        return print({action: (await (command === 'a2a-action' ? getA2aAction : executeA2aAction)(origin, key, token, args[3]!)).action});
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
        process.stderr.write(`weave-agent-key: ${error.message}\n${usage}\n`);
        process.exitCode = 2;
    } else {
        const known = error instanceof KeyFileError || error instanceof WeaveHttpError || error instanceof A2aRpcError;
        process.stderr.write(`weave-agent-key: ${known ? error.message : error instanceof Error ? `${error.name}: ${error.message}` : 'unexpected failure'}\n`);
        process.exitCode = 1;
    }
}
