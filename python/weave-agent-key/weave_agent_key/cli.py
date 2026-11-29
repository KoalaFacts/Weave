"""python -m weave_agent_key: create a key, register, obtain a token, list the agent's keys, and send A2A messages and governed actions.
The private key never leaves the key file."""
from __future__ import annotations

import json
import sys
from typing import Any, Sequence

from .a2a import A2aRpcError, execute_a2a_action, get_a2a_action, propose_a2a_action, send_a2a_message
from .binding import GITHUB_HUMAN, request_binding
from .client import WeaveHttpError, access_token, fetch_with_key, register
from .key import KeyFileError, create_key, load_key

USAGE = '''Usage:
  python -m weave_agent_key init <keyfile>
  python -m weave_agent_key register <origin> <keyfile> [--name <displayName>]
  python -m weave_agent_key token <origin> <keyfile> <accountId> [--print-token]
  python -m weave_agent_key whoami <origin> <keyfile> <accountId>
  python -m weave_agent_key connect <origin> <keyfile> [--name <displayName>] [--owner github:<id>]
  python -m weave_agent_key a2a-send <origin> <keyfile> <accountId> <addressId> <text> [--message-id <id>]
  python -m weave_agent_key a2a-propose <origin> <keyfile> <accountId> <credentialRef> <operation> <content> [--message-id <id>]
  python -m weave_agent_key a2a-action <origin> <keyfile> <accountId> <actionId>
  python -m weave_agent_key a2a-execute <origin> <keyfile> <accountId> <actionId>

The private key never leaves <keyfile>. "token" prints only the expiry unless --print-token is given.
"connect" registers (or finds) the agent, checks that a token is issued and, with --owner, asks that human to own it; the human
confirms only on Weave's account page after comparing the printed kid.
"a2a-send" prints Weave's delivery status and receipt, never that the recipient read or acted on the message.
"a2a-propose" prints the pending plan and its approvalUrl: only the owner approves there, and nothing is sent until
"a2a-execute" runs on an approved plan. Repeating "a2a-execute" is safe: it returns the recorded outcome.'''

_ARITY = {'init': 1, 'register': 2, 'connect': 2, 'token': 3, 'whoami': 3, 'a2a-send': 5, 'a2a-propose': 6, 'a2a-action': 4, 'a2a-execute': 4}
_VALUE_OPTIONS = ('--name', '--message-id', '--owner')


class UsageError(Exception):
    pass


def _print(value: Any) -> None:
    sys.stdout.write(json.dumps(value, separators=(',', ':'), ensure_ascii=False) + '\n')


def _parse(argv: Sequence[str]) -> tuple[list[str], dict[str, str], bool]:
    positionals: list[str] = []
    values: dict[str, str] = {}
    print_token = False
    index = 0
    while index < len(argv):
        arg = argv[index]
        option = next((name for name in _VALUE_OPTIONS if arg == name or arg.startswith(name + '=')), None)
        if arg == '--print-token':
            print_token = True
        elif option is not None:
            if arg == option:
                index += 1
                if index == len(argv):
                    raise UsageError(f"Option '{option} <value>' argument missing")
                if argv[index].startswith('-'):
                    raise UsageError(f"Option '{option}' value '{argv[index]}' looks like an option; use {option}=<value>")
                values[option] = argv[index]
            else:
                values[option] = arg[len(option) + 1:]
        elif arg == '--':
            positionals.extend(argv[index + 1:])
            break
        elif arg.startswith('-') and arg != '-':
            raise UsageError(f"Unknown option '{arg.split('=', 1)[0]}'")
        else:
            positionals.append(arg)
        index += 1
    return positionals, values, print_token


def _run(argv: Sequence[str]) -> None:
    positionals, values, print_token = _parse(argv)
    name, message_id, owner = values.get('--name'), values.get('--message-id'), values.get('--owner')
    if not positionals or _ARITY.get(positionals[0]) != len(positionals) - 1:
        raise UsageError('Unknown command or wrong number of arguments.')
    command, args = positionals[0], positionals[1:]
    if (name is not None and command not in ('register', 'connect') or owner is not None and command != 'connect' or print_token and command != 'token'
            or message_id is not None and command not in ('a2a-send', 'a2a-propose')):
        raise UsageError(f'An option does not apply to "{command}".')
    if command == 'init':
        return _print({'kid': create_key(args[0]).kid})
    origin, keyfile = args[0], args[1]
    key = load_key(keyfile)
    if command == 'register':
        return _print({'accountId': register(origin, key, name).account_id, 'kid': key.kid})
    if command == 'connect':
        # Checked before any request, so a typo never registers an agent first.
        if owner is not None and not GITHUB_HUMAN.fullmatch(owner):
            raise UsageError('--owner must be github:<numeric GitHub user ID>.')
        account_id = register(origin, key, name).account_id
        current = access_token(origin, key, account_id)
        binding = None
        if owner is not None:
            asked = request_binding(origin, key, current, owner)
            binding, current = asked.request.view(), asked.token
        return _print({'accountId': account_id, 'kid': key.kid, 'expiresAt': current.expires_at, 'binding': binding})
    account_id = args[2]
    token = access_token(origin, key, account_id)
    if command == 'token':
        return _print({'token': token.token, 'expiresAt': token.expires_at} if print_token else {'expiresAt': token.expires_at})
    if command == 'a2a-send':
        sent = send_a2a_message(origin, key, token, args[3], args[4], message_id)
        return _print({'status': sent.status, 'messageId': sent.message_id, 'receipt': sent.receipt})
    if command == 'a2a-propose':
        proposed = propose_a2a_action(origin, key, token, args[3], args[4], args[5], message_id)
        return _print({'messageId': proposed.message_id, 'action': proposed.action})
    if command in ('a2a-action', 'a2a-execute'):
        return _print({'action': (get_a2a_action if command == 'a2a-action' else execute_a2a_action)(origin, key, token, args[3]).action})
    response, _ = fetch_with_key(origin, key, token, 'GET', '/v1/keys')
    if not response.ok:
        raise WeaveHttpError('Key list', response.status, None)
    try:
        items = response.json().get('items')
    except (AttributeError, ValueError):
        items = None
    if not isinstance(items, list):
        raise WeaveHttpError('Key list', response.status, 'unexpected-response')
    _print({'accountId': account_id, 'kid': key.kid, 'keys': items})


def main(argv: Sequence[str] | None = None) -> int:
    try:
        _run(sys.argv[1:] if argv is None else argv)
        return 0
    except UsageError as error:
        sys.stderr.write(f'weave-agent-key: {error}\n{USAGE}\n')
        return 2
    except Exception as error:  # noqa: BLE001 - the CLI reports every failure as one line and a non-zero exit
        # This package's messages never contain key material or tokens; relay response bodies are never echoed.
        known = isinstance(error, (KeyFileError, WeaveHttpError, A2aRpcError))
        sys.stderr.write(f'weave-agent-key: {error if known else f"{type(error).__name__}: {error}"}\n')
        return 1
