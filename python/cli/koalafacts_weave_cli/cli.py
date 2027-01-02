"""weave: create a key, register, obtain a token, manage two-agent mailbox messaging, and send A2A messages.
The private key never leaves the key file."""
from __future__ import annotations

import json
import os
import re
import stat
import sys
from typing import Any, Callable, Sequence, TypeVar

from koalafacts_weave_sdk.a2a import A2aRpcError, send_a2a_message
from koalafacts_weave_sdk.binding import GITHUB_HUMAN, cancel_binding_request, get_binding_request, request_binding
from koalafacts_weave_sdk.cards import MAX_AGENT_CARD_BYTES, get_agent_card, publish_agent_card, remove_agent_card, validate_agent_card
from koalafacts_weave_sdk.client import WeaveHttpError, _refuse_constant, access_token, fetch_with_key, register, service_origin
from koalafacts_weave_sdk.contacts import get_channel, get_contact, get_public_address, list_contacts, list_directory, remove_contact, set_contact_block
from koalafacts_weave_sdk.e2ee import E2eeError, create_encryption_key, load_encryption_key
from koalafacts_weave_sdk.e2ee_a2a import build_public_agent_card, extract_e2ee_public_key, send_encrypted_a2a_message, with_e2ee_agent_card_key
from koalafacts_weave_sdk.federation import FederationError, parse_federated_address, send_federated_message
from koalafacts_weave_sdk.key import KeyFileError, create_key, load_key
from koalafacts_weave_sdk.keys import add_key, list_keys, redeem_recovery_code, revoke_key, validate_key_label, validate_kid, validate_recovery_code
from koalafacts_weave_sdk.mailbox import (DECISION_STATUSES, ack_message, create_address, decide_contact_request, get_address, get_contact_request,
                      get_receipt, list_addresses, list_contact_requests, list_inbox, list_outbox, parse_generation,
                      revoke_address, update_address, validate_account_id, validate_uuid)
from koalafacts_weave_sdk.stream import validate_max_events, watch_inbox

from .e2ee_view import format_inbox_item
from .mcp import run_mcp_stdio_server

USAGE = '''Usage:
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
"mcp" runs a local key-driven stdio MCP server (env fallbacks: WEAVE_ORIGIN, WEAVE_KEY_FILE, WEAVE_E2EE_KEY_FILE, WEAVE_ACCOUNT_ID, WEAVE_DISPLAY_NAME).'''

_PAGE_COMMANDS = frozenset({'directory', 'addresses', 'requests', 'inbox', 'outbox', 'contacts', 'e2ee-inbox'})
_ARITY = {'init': 1, 'e2ee-init': 1, 'e2ee-pub': 1, 'mcp': 0, 'directory': 1, 'directory-address': 2, 'agent-card': 2, 'register': 2, 'connect': 2, 'publish-agent': 2, 'token': 3,
          'whoami': 3, 'keys': 3, 'add-key': 4, 'revoke-key': 4, 'recover-key': 3, 'binding': 4, 'cancel-binding': 4,
          'create-address': 3, 'update-address': 4, 'address': 4, 'addresses': 3, 'revoke-address': 4, 'publish-card': 5,
          'remove-card': 4, 'request': 5, 'requests': 3, 'decide': 7, 'channel': 4, 'block': 5, 'unblock': 5,
          'contacts': 3, 'contact': 4, 'remove-contact': 4, 'inbox': 3, 'e2ee-inbox': 4, 'rotate-e2ee': 5, 'watch-inbox': 3, 'ack': 5, 'outbox': 3, 'receipt': 4, 'a2a-send': 5, 'e2ee-send': 5, 'federation-send': 6}
_MAX_RECOVERY_STDIN_BYTES = 256
_VALUE_OPTIONS = ('--name', '--message-id', '--owner', '--label', '--limit', '--cursor', '--query', '--max-events',
                  '--description', '--e2ee-key', '--interface-url', '--recipient-kid', '--context',
                  '--origin', '--key', '--account')
_LIMIT_PATTERN = re.compile(r'[1-9]|10')
_MAX_EVENTS_PATTERN = re.compile(r'[1-9]|[1-5][0-9]|6[0-4]')
_LEADING_HYPHEN_KID_PATTERN = re.compile(r'-[A-Za-z0-9_-]{42}')
_T = TypeVar('_T')


class UsageError(Exception):
    pass


class _ExitFailure(Exception):
    pass


def _print(value: Any) -> None:
    sys.stdout.write(json.dumps(value, separators=(',', ':'), ensure_ascii=False) + '\n')


def _parse(argv: Sequence[str]) -> tuple[list[str], dict[str, str], set[str]]:
    positionals: list[str] = []
    values: dict[str, str] = {}
    flags: set[str] = set()
    index = 0
    while index < len(argv):
        arg = argv[index]
        option = next((name for name in _VALUE_OPTIONS if arg == name or arg.startswith(name + '=')), None)
        if arg in ('--print-token', '--public', '--code-stdin', '--include-revoked', '--auto-init'):
            flags.add(arg)
        elif option is not None:
            if arg == option:
                index += 1
                if index == len(argv):
                    raise UsageError(f"Option '{option} <value>' argument missing")
                if argv[index].startswith('-') and not (
                    option == '--recipient-kid' and _LEADING_HYPHEN_KID_PATTERN.fullmatch(argv[index])
                ):
                    raise UsageError(f"Option '{option}' value '{argv[index]}' looks like an option; use {option}=<value>")
                values[option] = argv[index]
            else:
                values[option] = arg[len(option) + 1:]
        elif arg == '--':
            positionals.extend(argv[index + 1:])
            break
        elif arg.startswith('-') and arg != '-':
            if (positionals and positionals[0] == 'revoke-key' and len(positionals) == 4
                    and not values and not flags and _LEADING_HYPHEN_KID_PATTERN.fullmatch(arg)):
                positionals.append(arg)
            else:
                raise UsageError(f"Unknown option '{arg.split('=', 1)[0]}'")
        else:
            positionals.append(arg)
        index += 1
    return positionals, values, flags


def _usage_check(fn: Callable[[], _T]) -> _T:
    try:
        return fn()
    except ValueError as error:
        raise UsageError(str(error)) from None


def _parse_page_query(limit: str | None, cursor: str | None) -> tuple[int | None, str | None]:
    parsed_limit: int | None = None
    if limit is not None:
        if not _LIMIT_PATTERN.fullmatch(limit):
            raise UsageError('--limit must be an integer from 1 to 10.')
        parsed_limit = int(limit)
    if cursor is not None and not 1 <= len(cursor) <= 1024:
        raise UsageError('--cursor must be 1 to 1024 characters.')
    return parsed_limit, cursor


def _validate_decide(args: Sequence[str]) -> tuple[str, str, int, str]:
    request_id = validate_uuid(args[3], 'request ID')
    requester = validate_account_id(args[4], 'requesterAccountId')
    generation = parse_generation(args[5])
    status = args[6]
    if status not in DECISION_STATUSES:
        raise ValueError('The decision status must be pending, needsAction, accepted or rejected.')
    return request_id, requester, generation, status


def _read_card_file(path: str) -> dict[str, Any]:
    flags = os.O_RDONLY | getattr(os, 'O_BINARY', 0) | getattr(os, 'O_NONBLOCK', 0)
    try:
        fd = os.open(path, flags)
    except OSError:
        raise UsageError('The Agent Card file could not be opened.') from None
    try:
        try:
            info = os.fstat(fd)
        except OSError:
            raise UsageError('The Agent Card file could not be opened.') from None
        if not stat.S_ISREG(info.st_mode) or info.st_size > MAX_AGENT_CARD_BYTES:
            raise UsageError(f'The Agent Card file must be a regular file of at most {MAX_AGENT_CARD_BYTES} bytes.')
        chunks: list[bytes] = []
        total = 0
        while True:
            chunk = os.read(fd, MAX_AGENT_CARD_BYTES + 1 - total)
            if not chunk:
                break
            total += len(chunk)
            if total > MAX_AGENT_CARD_BYTES:
                raise UsageError(f'The Agent Card file must be a regular file of at most {MAX_AGENT_CARD_BYTES} bytes.')
            chunks.append(chunk)
    except OSError:
        raise UsageError('The Agent Card file could not be opened.') from None
    finally:
        os.close(fd)
    try:
        value = json.loads(b''.join(chunks).decode('utf-8'), parse_constant=_refuse_constant)
    except (UnicodeDecodeError, ValueError, RecursionError):
        raise UsageError('The Agent Card file must contain valid JSON.') from None
    return _usage_check(lambda: validate_agent_card(value))


def _read_code_from_stdin() -> str:
    stream = getattr(sys.stdin, 'buffer', None)
    if stream is not None:
        raw = stream.read(_MAX_RECOVERY_STDIN_BYTES + 1)
    else:
        raw = sys.stdin.read(_MAX_RECOVERY_STDIN_BYTES + 1).encode('utf-8')
    if len(raw) > _MAX_RECOVERY_STDIN_BYTES:
        raise UsageError('The recovery code read from stdin is too long.')
    return raw.decode('utf-8').strip()


def _load_or_create_key(path: str):
    try:
        return load_key(path)
    except FileNotFoundError:
        create_key(path)
        return load_key(path)


def _load_or_create_encryption_key(path: str):
    try:
        return load_encryption_key(path)
    except FileNotFoundError:
        create_encryption_key(path)
        return load_encryption_key(path)


def _run(argv: Sequence[str]) -> None:
    positionals, values, flags = _parse(argv)
    name, message_id, owner = values.get('--name'), values.get('--message-id'), values.get('--owner')
    label, limit, cursor, query = values.get('--label'), values.get('--limit'), values.get('--cursor'), values.get('--query')
    max_events_raw = values.get('--max-events')
    description, e2ee_key_path, interface_url = values.get('--description'), values.get('--e2ee-key'), values.get('--interface-url')
    recipient_kid, context = values.get('--recipient-kid'), values.get('--context')
    mcp_origin_opt, mcp_key_opt, mcp_account_opt = values.get('--origin'), values.get('--key'), values.get('--account')
    print_token, is_public, code_stdin = '--print-token' in flags, '--public' in flags, '--code-stdin' in flags
    include_revoked, auto_init = '--include-revoked' in flags, '--auto-init' in flags
    if not positionals or _ARITY.get(positionals[0]) != len(positionals) - 1:
        raise UsageError('Unknown command or wrong number of arguments.')
    command, args = positionals[0], positionals[1:]
    if (name is not None and command not in ('register', 'connect', 'publish-agent', 'mcp')
            or owner is not None and command not in ('connect', 'publish-agent')
            or description is not None and command != 'publish-agent'
            or e2ee_key_path is not None and command not in ('publish-agent', 'mcp', 'watch-inbox')
            or mcp_origin_opt is not None and command != 'mcp'
            or mcp_key_opt is not None and command != 'mcp'
            or mcp_account_opt is not None and command != 'mcp'
            or auto_init and command != 'mcp'
            or interface_url is not None and command != 'publish-agent'
            or recipient_kid is not None and command != 'e2ee-send'
            or context is not None and command not in ('e2ee-send', 'e2ee-inbox', 'watch-inbox')
            or print_token and command != 'token'
            or message_id is not None and command not in ('a2a-send', 'e2ee-send')
            or is_public and command not in ('create-address', 'update-address')
            or include_revoked and command not in ('address', 'addresses')
            or label is not None and command not in ('create-address', 'update-address', 'add-key', 'recover-key', 'publish-agent')
            or code_stdin and command != 'recover-key'
            or query is not None and command != 'directory'
            or max_events_raw is not None and command != 'watch-inbox'
            or (limit is not None or cursor is not None) and command not in _PAGE_COMMANDS):
        raise UsageError(f'An option does not apply to "{command}".')
    if command == 'init':
        return _print({'kid': create_key(args[0]).kid})
    if command == 'e2ee-init':
        created = create_encryption_key(args[0])
        return _print({'kid': created.kid, 'publicJwk': dict(created.public_jwk)})
    if command == 'e2ee-pub':
        enc = load_encryption_key(args[0])
        return _print({'kid': enc.kid, 'publicJwk': dict(enc.public_jwk)})
    if command == 'mcp':
        raw_origin = mcp_origin_opt if mcp_origin_opt is not None else os.environ.get('WEAVE_ORIGIN')
        raw_key = mcp_key_opt if mcp_key_opt is not None else os.environ.get('WEAVE_KEY_FILE')
        raw_e2ee = e2ee_key_path if e2ee_key_path is not None else os.environ.get('WEAVE_E2EE_KEY_FILE')
        raw_account = mcp_account_opt if mcp_account_opt is not None else os.environ.get('WEAVE_ACCOUNT_ID')
        raw_name = name if name is not None else os.environ.get('WEAVE_DISPLAY_NAME')
        if not raw_origin:
            raise UsageError('mcp requires --origin <url> or WEAVE_ORIGIN.')
        if not raw_key:
            raise UsageError('mcp requires --key <keyfile> or WEAVE_KEY_FILE.')
        _usage_check(lambda: service_origin(raw_origin))
        if raw_account is not None:
            _usage_check(lambda: validate_account_id(raw_account, 'accountId'))
        return run_mcp_stdio_server(
            raw_origin, raw_key,
            e2ee_keyfile=raw_e2ee, account_id=raw_account, display_name=raw_name, auto_init=auto_init,
        )
    page_limit, page_cursor = _parse_page_query(limit, cursor) if command in _PAGE_COMMANDS else (None, None)
    if command == 'directory':
        if query is not None and len(query) > 128:
            raise UsageError('--query must be at most 128 characters.')
        page = list_directory(args[0], limit=page_limit, after_cursor=page_cursor, q=query)
        return _print({'items': page.items, 'nextCursor': page.next_cursor})
    if command == 'directory-address':
        public_address_id = _usage_check(lambda: validate_uuid(args[1], 'address ID'))
        return _print({'address': get_public_address(args[0], public_address_id).address})
    if command == 'agent-card':
        card_address_id = _usage_check(lambda: validate_uuid(args[1], 'address ID'))
        card = get_agent_card(args[0], card_address_id)
        return _print({'addressId': card.address_id, 'agentCard': card.agent_card, 'agentCardVerified': card.agent_card_verified})
    if command == 'recover-key':
        recover_account = _usage_check(lambda: validate_account_id(args[2], 'accountId'))
        if label is not None:
            _usage_check(lambda: validate_key_label(label))
        code = _read_code_from_stdin() if code_stdin else os.environ.get('WEAVE_RECOVERY_CODE', '').strip()
        if not code:
            raise UsageError('Set WEAVE_RECOVERY_CODE or pass --code-stdin to supply the single-use recovery code.')
        _usage_check(lambda: validate_recovery_code(code))
        new_key = load_key(args[1])
        return _print({'key': redeem_recovery_code(args[0], new_key, recover_account, code, label=label).key})
    origin, keyfile = args[0], args[1]
    # Validate command-specific arguments before reading the key file or touching the network.
    if command in ('connect', 'publish-agent') and owner is not None and not GITHUB_HUMAN.fullmatch(owner):
        raise UsageError('--owner must be github:<numeric GitHub user ID>.')
    if command == 'publish-agent':
        if name is None or not 1 <= len(name) <= 128:
            raise UsageError('publish-agent requires --name <displayName> (1 to 128 characters).')
        base_origin = _usage_check(lambda: service_origin(origin))
        if interface_url is None and not base_origin.startswith('https://'):
            raise UsageError('publish-agent requires an https:// origin or an explicit --interface-url https://...')
        _usage_check(lambda: build_public_agent_card(
            origin, '00000000-0000-0000-0000-000000000000', name,
            description=description, interface_url=interface_url,
        ))
    if command == 'e2ee-send':
        _usage_check(lambda: validate_account_id(args[2], 'accountId'))
        _usage_check(lambda: validate_uuid(args[3], 'address ID'))
        if not args[4]:
            raise UsageError('The message text must not be empty.')
        if recipient_kid is not None:
            _usage_check(lambda: validate_kid(recipient_kid, 'recipient key ID'))
    if command == 'watch-inbox' and context is not None and e2ee_key_path is None:
        raise UsageError('--context on watch-inbox requires --e2ee-key <encKeyfile>.')
    if command == 'e2ee-inbox':
        _usage_check(lambda: validate_account_id(args[2], 'accountId'))
    rotate_address_id = _usage_check(lambda: (
        validate_account_id(args[2], 'accountId'),
        validate_uuid(args[3], 'address ID'),
    )[1]) if command == 'rotate-e2ee' else None
    if command == 'add-key' and label is not None:
        _usage_check(lambda: validate_key_label(label))
    revoke_kid = _usage_check(lambda: validate_kid(args[3], 'key ID')) if command == 'revoke-key' else None
    binding_request_id = _usage_check(lambda: validate_uuid(args[3], 'request ID')) if command in ('binding', 'cancel-binding') else None
    update_address_id = _usage_check(lambda: validate_uuid(args[3], 'address ID')) if command in ('update-address', 'address') else None
    card_address_id = _usage_check(lambda: validate_uuid(args[3], 'address ID')) if command in ('publish-card', 'remove-card') else None
    card_data = _read_card_file(args[4]) if command == 'publish-card' else None
    revoke_id = _usage_check(lambda: validate_uuid(args[3], 'address ID')) if command == 'revoke-address' else None
    single_request = _usage_check(lambda: (
        validate_uuid(args[3], 'request ID'),
        validate_account_id(args[4], 'requesterAccountId'),
    )) if command == 'request' else None
    channel_peer = _usage_check(lambda: validate_account_id(args[3], 'peerAccountId')) if command == 'channel' else None
    block_input = _usage_check(lambda: (
        validate_account_id(args[3], 'peerAccountId'),
        parse_generation(args[4]),
        command == 'block',
    )) if command in ('block', 'unblock') else None
    remove_peer = _usage_check(lambda: validate_uuid(args[3], 'peerAccountId')) if command in ('remove-contact', 'contact') else None
    decide_input = _usage_check(lambda: _validate_decide(args)) if command == 'decide' else None
    max_events: int | None = None
    if command == 'watch-inbox' and max_events_raw is not None:
        if _MAX_EVENTS_PATTERN.fullmatch(max_events_raw) is None:
            raise UsageError('--max-events must be an integer from 1 to 64.')
        max_events = _usage_check(lambda: validate_max_events(int(max_events_raw)))
    ack_input = _usage_check(lambda: (
        validate_uuid(args[3], 'message ID'),
        validate_account_id(args[4], 'senderAccountId'),
    )) if command == 'ack' else None
    receipt_id = _usage_check(lambda: validate_uuid(args[3], 'message ID')) if command == 'receipt' else None
    fed_input: tuple[str, str, str] | None = None
    if command == 'federation-send':
        _usage_check(lambda: validate_account_id(args[2], 'accountId'))
        fed_sender = _usage_check(lambda: validate_uuid(args[3], 'senderAddressId'))
        try:
            fed_target = parse_federated_address(args[4]).canonical
        except FederationError as error:
            raise UsageError(str(error)) from None
        fed_input = (fed_sender, fed_target, args[5])

    if command == 'publish-agent':
        assert name is not None
        key = _load_or_create_key(keyfile)
        enc_key = _load_or_create_encryption_key(e2ee_key_path) if e2ee_key_path is not None else None
        account_id = register(origin, key, name).account_id
        current = access_token(origin, key, account_id)
        binding = None
        if owner is not None:
            asked = request_binding(origin, key, current, owner)
            binding, current = asked.request.view(), asked.token
        addr_kwargs: dict[str, Any] = {'is_public': True}
        if label is not None:
            addr_kwargs['label'] = label
        created_addr = create_address(origin, key, current, **addr_kwargs)
        address_id = created_addr.address['addressId']
        card = build_public_agent_card(
            origin, address_id, name,
            description=description,
            interface_url=interface_url,
            e2ee_public_jwk=enc_key.public_jwk if enc_key is not None else None,
        )
        publish_agent_card(origin, key, created_addr.token, address_id, card)
        base = service_origin(origin)
        result: dict[str, Any] = {
            'accountId': account_id,
            'kid': key.kid,
            'addressId': address_id,
            'a2aUrl': card['supportedInterfaces'][0]['url'],
            'agentCardUrl': f'{base}/v1/directory/address/{address_id}/agent-card.json',
            'binding': binding,
        }
        if enc_key is not None:
            result['e2eeKid'] = enc_key.kid
        return _print(result)
    key = load_key(keyfile)
    if command == 'register':
        return _print({'accountId': register(origin, key, name).account_id, 'kid': key.kid})
    if command == 'connect':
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
    if command == 'keys':
        return _print({'items': list_keys(origin, key, token).items})
    if command == 'add-key':
        new_key = load_key(args[3])
        added = add_key(origin, key, token, new_key, label=label)
        return _print({'status': 'added', 'key': added.key} if added.status == 'added'
                      else {'status': 'pending', 'request': added.request})
    if command == 'revoke-key':
        assert revoke_kid is not None
        revoked = revoke_key(origin, key, token, revoke_kid)
        return _print({'kid': revoked.kid, 'revokedAt': revoked.revoked_at})
    if command in ('binding', 'cancel-binding'):
        assert binding_request_id is not None
        result = (get_binding_request if command == 'binding' else cancel_binding_request)(origin, key, token, binding_request_id)
        return _print({'request': result.request.view()})
    if command == 'create-address':
        kwargs: dict[str, Any] = {}
        if is_public:
            kwargs['is_public'] = True
        if label is not None:
            kwargs['label'] = label
        return _print({'address': create_address(origin, key, token, **kwargs).address})
    if command == 'update-address':
        update_kwargs: dict[str, Any] = {'is_public': is_public}
        if label is not None:
            update_kwargs['label'] = label
        assert update_address_id is not None
        return _print({'address': update_address(origin, key, token, update_address_id, **update_kwargs).address})
    if command == 'address':
        assert update_address_id is not None
        return _print({'address': get_address(origin, key, token, update_address_id,
                                              include_revoked=True if include_revoked else None).address})
    if command == 'publish-card':
        assert card_address_id is not None and card_data is not None
        published = publish_agent_card(origin, key, token, card_address_id, card_data)
        return _print({'addressId': published.address_id, 'agentCard': published.agent_card})
    if command == 'remove-card':
        assert card_address_id is not None
        removed_card = remove_agent_card(origin, key, token, card_address_id)
        return _print({'addressId': removed_card.address_id, 'agentCard': removed_card.agent_card})
    if command == 'addresses':
        page = list_addresses(origin, key, token, limit=page_limit, after_cursor=page_cursor,
                              include_revoked=True if include_revoked else None)
        return _print({'items': page.items, 'nextCursor': page.next_cursor})
    if command == 'revoke-address':
        assert revoke_id is not None
        revoked = revoke_address(origin, key, token, revoke_id)
        return _print({'addressId': revoked.address_id, 'revoked': revoked.revoked})
    if command == 'request':
        assert single_request is not None
        return _print({'request': get_contact_request(origin, key, token, *single_request).request})
    if command == 'requests':
        requests_page = list_contact_requests(origin, key, token, limit=page_limit, after_cursor=page_cursor)
        return _print({'items': requests_page.items, 'nextCursor': requests_page.next_cursor})
    if command == 'decide':
        assert decide_input is not None
        return _print({'relation': decide_contact_request(origin, key, token, *decide_input).relation})
    if command == 'channel':
        assert channel_peer is not None
        return _print({'channel': get_channel(origin, key, token, channel_peer).channel})
    if command in ('block', 'unblock'):
        assert block_input is not None
        return _print({'channel': set_contact_block(origin, key, token, *block_input).channel})
    if command == 'contacts':
        contacts_page = list_contacts(origin, key, token, limit=page_limit, after_cursor=page_cursor)
        return _print({'items': contacts_page.items, 'nextCursor': contacts_page.next_cursor})
    if command == 'contact':
        assert remove_peer is not None
        return _print({'contact': get_contact(origin, key, token, remove_peer).contact})
    if command == 'remove-contact':
        assert remove_peer is not None
        removed = remove_contact(origin, key, token, remove_peer)
        return _print({'peerAccountId': removed.peer_account_id, 'removed': removed.removed})
    if command == 'inbox':
        inbox_page = list_inbox(origin, key, token, limit=page_limit, after_cursor=page_cursor)
        return _print({'items': inbox_page.items, 'nextCursor': inbox_page.next_cursor, 'notices': inbox_page.notices})
    if command == 'watch-inbox':
        enc_key = load_encryption_key(e2ee_key_path) if e2ee_key_path is not None else None
        streamed = watch_inbox(origin, key, token, max_events=max_events)
        if enc_key is None:
            return _print({'items': streamed.items})
        sse_items = []
        for ev in streamed.items:
            formatted = format_inbox_item(ev['item'], enc_key, context)
            sse_items.append({'id': ev['id'], 'event': ev['event'], **formatted})
        return _print({'items': sse_items})
    if command == 'ack':
        assert ack_input is not None
        return _print({'receipt': ack_message(origin, key, token, *ack_input).receipt})
    if command == 'outbox':
        outbox_page = list_outbox(origin, key, token, limit=page_limit, after_cursor=page_cursor)
        return _print({'items': outbox_page.items, 'nextCursor': outbox_page.next_cursor})
    if command == 'receipt':
        assert receipt_id is not None
        return _print({'receipt': get_receipt(origin, key, token, receipt_id).receipt})
    if command == 'e2ee-inbox':
        enc_key = load_encryption_key(args[3])
        inbox_page = list_inbox(origin, key, token, limit=page_limit, after_cursor=page_cursor)
        out_items = [format_inbox_item(item, enc_key, context) for item in inbox_page.items]
        return _print({'items': out_items, 'nextCursor': inbox_page.next_cursor, 'notices': inbox_page.notices})
    if command == 'rotate-e2ee':
        assert rotate_address_id is not None
        enc_key = _load_or_create_encryption_key(args[4])
        card_res = get_agent_card(origin, rotate_address_id)
        rotated = with_e2ee_agent_card_key(card_res.agent_card, enc_key.public_jwk)
        publish_agent_card(origin, key, token, rotate_address_id, rotated.card)
        base = service_origin(origin)
        return _print({
            'addressId': rotate_address_id,
            'previousE2eeKid': rotated.previous_kid,
            'e2eeKid': rotated.kid,
            'agentCardUrl': f'{base}/v1/directory/address/{rotate_address_id}/agent-card.json',
        })
    if command == 'a2a-send':
        sent = send_a2a_message(origin, key, token, args[3], args[4], message_id)
        return _print({'status': sent.status, 'messageId': sent.message_id, 'receipt': sent.receipt})
    if command == 'e2ee-send':
        card_res = get_agent_card(origin, args[3])
        recipient = extract_e2ee_public_key(card_res.agent_card)
        if recipient is None:
            sys.stderr.write('weave: Recipient Agent Card does not advertise weave-e2ee-v1.\n')
            raise _ExitFailure()
        if recipient_kid is not None and recipient.kid != recipient_kid:
            sys.stderr.write('weave: Recipient E2EE key ID does not match --recipient-kid.\n')
            raise _ExitFailure()
        enc_sent = send_encrypted_a2a_message(
            origin, key, token, args[3], recipient.public_jwk, args[4],
            message_id=message_id, context=context,
        )
        return _print({'status': enc_sent.status, 'messageId': enc_sent.message_id, 'recipientKid': enc_sent.recipient_kid, 'receipt': enc_sent.receipt})
    if command == 'federation-send':
        assert fed_input is not None
        fed_sent = send_federated_message(origin, key, token, fed_input[0], fed_input[1], fed_input[2])
        _print(fed_sent.view())
        if fed_sent.outcome != 'accepted':
            raise _ExitFailure()
        return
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
        sys.stderr.write(f'weave: {error}\n{USAGE}\n')
        return 2
    except _ExitFailure:
        return 1
    except Exception as error:  # noqa: BLE001 - the CLI reports every failure as one line and a non-zero exit
        # This package's messages never contain key material or tokens; relay response bodies are never echoed.
        known = isinstance(error, (KeyFileError, WeaveHttpError, A2aRpcError, FederationError, E2eeError))
        sys.stderr.write(f'weave: {error if known else f"{type(error).__name__}: {error}"}\n')
        return 1
