"""python -m weave_agent_key: create a key, register, obtain a token, manage two-agent mailbox messaging, and send A2A messages.
The private key never leaves the key file."""
from __future__ import annotations

import json
import os
import re
import stat
import sys
from typing import Any, Callable, Sequence, TypeVar

from .a2a import A2aRpcError, send_a2a_message
from .binding import GITHUB_HUMAN, cancel_binding_request, get_binding_request, request_binding
from .cards import MAX_AGENT_CARD_BYTES, get_agent_card, publish_agent_card, remove_agent_card, validate_agent_card
from .client import WeaveHttpError, _refuse_constant, access_token, fetch_with_key, register
from .contacts import get_channel, get_contact, get_public_address, list_contacts, list_directory, remove_contact, set_contact_block
from .federation import FederationError, parse_federated_address, send_federated_message
from .key import KeyFileError, create_key, load_key
from .keys import add_key, list_keys, redeem_recovery_code, revoke_key, validate_key_label, validate_kid, validate_recovery_code
from .mailbox import (DECISION_STATUSES, ack_message, create_address, decide_contact_request, get_address, get_contact_request,
                      get_receipt, list_addresses, list_contact_requests, list_inbox, list_outbox, parse_generation,
                      revoke_address, update_address, validate_account_id, validate_uuid)
from .stream import validate_max_events, watch_inbox

USAGE = '''Usage:
  python -m weave_agent_key init <keyfile>
  python -m weave_agent_key register <origin> <keyfile> [--name <displayName>]
  python -m weave_agent_key token <origin> <keyfile> <accountId> [--print-token]
  python -m weave_agent_key whoami <origin> <keyfile> <accountId>
  python -m weave_agent_key keys <origin> <keyfile> <accountId>
  python -m weave_agent_key add-key <origin> <keyfile> <accountId> <newKeyfile> [--label <label>]
  python -m weave_agent_key revoke-key <origin> <keyfile> <accountId> <kid>
  python -m weave_agent_key recover-key <origin> <newKeyfile> <accountId> [--code-stdin] [--label <label>]
  python -m weave_agent_key connect <origin> <keyfile> [--name <displayName>] [--owner github:<id>]
  python -m weave_agent_key binding <origin> <keyfile> <accountId> <requestId>
  python -m weave_agent_key cancel-binding <origin> <keyfile> <accountId> <requestId>
  python -m weave_agent_key directory <origin> [--limit <1-10>] [--cursor <cursor>] [--query <text>]
  python -m weave_agent_key directory-address <origin> <addressId>
  python -m weave_agent_key create-address <origin> <keyfile> <accountId> [--public] [--label <label>]
  python -m weave_agent_key update-address <origin> <keyfile> <accountId> <addressId> [--public] [--label <label>]
  python -m weave_agent_key address <origin> <keyfile> <accountId> <addressId> [--include-revoked]
  python -m weave_agent_key addresses <origin> <keyfile> <accountId> [--limit <1-10>] [--cursor <cursor>] [--include-revoked]
  python -m weave_agent_key revoke-address <origin> <keyfile> <accountId> <addressId>
  python -m weave_agent_key publish-card <origin> <keyfile> <accountId> <addressId> <cardFile>
  python -m weave_agent_key remove-card <origin> <keyfile> <accountId> <addressId>
  python -m weave_agent_key agent-card <origin> <addressId>
  python -m weave_agent_key request <origin> <keyfile> <accountId> <requestId> <requesterAccountId>
  python -m weave_agent_key requests <origin> <keyfile> <accountId> [--limit <1-10>] [--cursor <cursor>]
  python -m weave_agent_key decide <origin> <keyfile> <accountId> <requestId> <requesterAccountId> <generation> <accepted|rejected|needsAction|pending>
  python -m weave_agent_key channel <origin> <keyfile> <accountId> <peerAccountId>
  python -m weave_agent_key block <origin> <keyfile> <accountId> <peerAccountId> <generation>
  python -m weave_agent_key unblock <origin> <keyfile> <accountId> <peerAccountId> <generation>
  python -m weave_agent_key remove-contact <origin> <keyfile> <accountId> <peerAccountId>
  python -m weave_agent_key contacts <origin> <keyfile> <accountId> [--limit <1-10>] [--cursor <cursor>]
  python -m weave_agent_key contact <origin> <keyfile> <accountId> <peerAccountId>
  python -m weave_agent_key inbox <origin> <keyfile> <accountId> [--limit <1-10>] [--cursor <cursor>]
  python -m weave_agent_key watch-inbox <origin> <keyfile> <accountId> [--max-events <1-64>]
  python -m weave_agent_key ack <origin> <keyfile> <accountId> <messageId> <senderAccountId>
  python -m weave_agent_key outbox <origin> <keyfile> <accountId> [--limit <1-10>] [--cursor <cursor>]
  python -m weave_agent_key receipt <origin> <keyfile> <accountId> <messageId>
  python -m weave_agent_key a2a-send <origin> <keyfile> <accountId> <addressId> <text> [--message-id <id>]
  python -m weave_agent_key federation-send <origin> <keyfile> <accountId> <senderAddressId> <target> <text>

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
"a2a-send" prints Weave's delivery status and receipt, never that the recipient read or acted on the message.'''

_PAGE_COMMANDS = frozenset({'directory', 'addresses', 'requests', 'inbox', 'outbox', 'contacts'})
_ARITY = {'init': 1, 'directory': 1, 'directory-address': 2, 'agent-card': 2, 'register': 2, 'connect': 2, 'token': 3,
          'whoami': 3, 'keys': 3, 'add-key': 4, 'revoke-key': 4, 'recover-key': 3, 'binding': 4, 'cancel-binding': 4,
          'create-address': 3, 'update-address': 4, 'address': 4, 'addresses': 3, 'revoke-address': 4, 'publish-card': 5,
          'remove-card': 4, 'request': 5, 'requests': 3, 'decide': 7, 'channel': 4, 'block': 5, 'unblock': 5,
          'contacts': 3, 'contact': 4, 'remove-contact': 4, 'inbox': 3, 'watch-inbox': 3, 'ack': 5, 'outbox': 3, 'receipt': 4, 'a2a-send': 5, 'federation-send': 6}
_MAX_RECOVERY_STDIN_BYTES = 256
_VALUE_OPTIONS = ('--name', '--message-id', '--owner', '--label', '--limit', '--cursor', '--query', '--max-events')
_LIMIT_PATTERN = re.compile(r'[1-9]|10')
_MAX_EVENTS_PATTERN = re.compile(r'[1-9]|[1-5][0-9]|6[0-4]')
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
        if arg in ('--print-token', '--public', '--code-stdin', '--include-revoked'):
            flags.add(arg)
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


def _run(argv: Sequence[str]) -> None:
    positionals, values, flags = _parse(argv)
    name, message_id, owner = values.get('--name'), values.get('--message-id'), values.get('--owner')
    label, limit, cursor, query = values.get('--label'), values.get('--limit'), values.get('--cursor'), values.get('--query')
    max_events_raw = values.get('--max-events')
    print_token, is_public, code_stdin = '--print-token' in flags, '--public' in flags, '--code-stdin' in flags
    include_revoked = '--include-revoked' in flags
    if not positionals or _ARITY.get(positionals[0]) != len(positionals) - 1:
        raise UsageError('Unknown command or wrong number of arguments.')
    command, args = positionals[0], positionals[1:]
    if (name is not None and command not in ('register', 'connect')
            or owner is not None and command != 'connect'
            or print_token and command != 'token'
            or message_id is not None and command != 'a2a-send'
            or is_public and command not in ('create-address', 'update-address')
            or include_revoked and command not in ('address', 'addresses')
            or label is not None and command not in ('create-address', 'update-address', 'add-key', 'recover-key')
            or code_stdin and command != 'recover-key'
            or query is not None and command != 'directory'
            or max_events_raw is not None and command != 'watch-inbox'
            or (limit is not None or cursor is not None) and command not in _PAGE_COMMANDS):
        raise UsageError(f'An option does not apply to "{command}".')
    if command == 'init':
        return _print({'kid': create_key(args[0]).kid})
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
    if command == 'connect' and owner is not None and not GITHUB_HUMAN.fullmatch(owner):
        raise UsageError('--owner must be github:<numeric GitHub user ID>.')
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
        return _print({'items': watch_inbox(origin, key, token, max_events=max_events).items})
    if command == 'ack':
        assert ack_input is not None
        return _print({'receipt': ack_message(origin, key, token, *ack_input).receipt})
    if command == 'outbox':
        outbox_page = list_outbox(origin, key, token, limit=page_limit, after_cursor=page_cursor)
        return _print({'items': outbox_page.items, 'nextCursor': outbox_page.next_cursor})
    if command == 'receipt':
        assert receipt_id is not None
        return _print({'receipt': get_receipt(origin, key, token, receipt_id).receipt})
    if command == 'a2a-send':
        sent = send_a2a_message(origin, key, token, args[3], args[4], message_id)
        return _print({'status': sent.status, 'messageId': sent.message_id, 'receipt': sent.receipt})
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
        sys.stderr.write(f'weave-agent-key: {error}\n{USAGE}\n')
        return 2
    except _ExitFailure:
        return 1
    except Exception as error:  # noqa: BLE001 - the CLI reports every failure as one line and a non-zero exit
        # This package's messages never contain key material or tokens; relay response bodies are never echoed.
        known = isinstance(error, (KeyFileError, WeaveHttpError, A2aRpcError, FederationError))
        sys.stderr.write(f'weave-agent-key: {error if known else f"{type(error).__name__}: {error}"}\n')
        return 1
