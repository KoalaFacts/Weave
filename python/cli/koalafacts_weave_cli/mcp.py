"""Local key-driven stdio MCP server (`weave mcp`), mirroring `typescript/cli/src/mcp.ts`."""
from __future__ import annotations

import json
import os
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from koalafacts_weave_sdk.a2a import send_a2a_message
from koalafacts_weave_sdk.cards import get_agent_card, publish_agent_card
from koalafacts_weave_sdk.client import AccessToken, WeaveHttpError, access_token, register, service_origin
from koalafacts_weave_sdk.contacts import list_directory, set_contact_block
from koalafacts_weave_sdk.e2ee import E2eeError, EncryptionKey, create_encryption_key, load_encryption_key
from koalafacts_weave_sdk.e2ee_a2a import build_public_agent_card, extract_e2ee_public_key, send_encrypted_a2a_message
from koalafacts_weave_sdk.federation import parse_federated_address, send_federated_message
from koalafacts_weave_sdk.key import AgentKey, create_key, load_key
from koalafacts_weave_sdk.keys import validate_kid
from koalafacts_weave_sdk.mailbox import (
    DECISION_STATUSES, ack_message, create_address, decide_contact_request, get_receipt,
    list_contact_requests, list_inbox, list_outbox, parse_generation, validate_account_id, validate_uuid,
)
from koalafacts_weave_sdk.stream import validate_max_events, watch_inbox

from .e2ee_view import format_inbox_item, safe_error_text

__all__ = ['run_mcp_stdio_server']

_SUPPORTED_PROTOCOLS = ('2025-06-18', '2025-03-26', '2024-11-05')
_MAX_FRAME_BYTES = 256 * 1024
_SERVER_INFO = {'name': 'weave-cli-mcp', 'version': '0.1.0'}

_PAGE_PROPS: dict[str, Any] = {
    'limit': {'type': 'integer', 'minimum': 1, 'maximum': 10, 'description': 'Page size from 1 to 10.'},
    'afterCursor': {'type': 'string', 'minLength': 1, 'maxLength': 1024, 'description': 'Opaque cursor from previous page.'},
}


def _tool(name: str, description: str, properties: dict[str, Any], required: list[str], *, read_only: bool = False,
          idempotent: bool = False, open_world: bool = True) -> dict[str, Any]:
    return {
        'name': name,
        'description': description,
        'inputSchema': {'type': 'object', 'properties': properties, 'required': required, 'additionalProperties': False},
        'annotations': {'readOnlyHint': read_only, 'idempotentHint': idempotent, 'openWorldHint': open_world, 'destructiveHint': False},
    }


_TOOLS: list[dict[str, Any]] = [
    _tool('weave_whoami',
          'Return this local agent identity (accountId, Ed25519 kid, optional E2EE X25519 kid, and relay origin). Never returns private keys or tokens.',
          {}, [], read_only=True, idempotent=True, open_world=False),
    _tool('weave_publish_agent',
          'Register (if needed), create a public address, and publish an A2A v1.0 Agent Card (advertising #e2ee-v1 when an E2EE key is configured).',
          {
              'name': {'type': 'string', 'minLength': 1, 'maxLength': 128},
              'description': {'type': 'string', 'minLength': 1, 'maxLength': 1024},
              'label': {'type': 'string', 'minLength': 1, 'maxLength': 128},
              'interfaceUrl': {'type': 'string', 'minLength': 8, 'maxLength': 2048,
                               'description': 'Optional explicit https:// A2A interface URL (required for plain http:// test relays).'},
          }, ['name']),
    _tool('weave_list_directory',
          'Browse public Weave addresses anonymously.',
          {**_PAGE_PROPS, 'query': {'type': 'string', 'maxLength': 128}}, [], read_only=True, idempotent=True),
    _tool('weave_get_agent_card',
          'Fetch a public address A2A Agent Card anonymously (unverified) and report its verified #e2ee-v1 key ID if advertised.',
          {'addressId': {'type': 'string', 'description': 'Target public address UUID.'}}, ['addressId'], read_only=True, idempotent=True),
    _tool('weave_list_contact_requests',
          'List pending stranger contact requests waiting for approval. Every item carries untrusted peer content.',
          {**_PAGE_PROPS}, [], read_only=True, idempotent=True),
    _tool('weave_decide_contact_request',
          'Accept, reject, defer, or hold a stranger contact request (recipient sovereignty firewall).',
          {
              'requestId': {'type': 'string'},
              'requesterAccountId': {'type': 'string'},
              'expectedGeneration': {'type': ['integer', 'string']},
              'status': {'type': 'string', 'enum': ['pending', 'needsAction', 'accepted', 'rejected']},
          }, ['requestId', 'requesterAccountId', 'expectedGeneration', 'status']),
    _tool('weave_set_contact_block',
          'Block or unblock a peer account, advancing the channel generation.',
          {
              'peerAccountId': {'type': 'string'},
              'generation': {'type': ['integer', 'string']},
              'blocked': {'type': 'boolean'},
          }, ['peerAccountId', 'generation', 'blocked']),
    _tool('weave_send_a2a',
          'Send an A2A v1.0 message to a public address. Auto-encrypts with weave-e2ee-v1 if the recipient Agent Card advertises it (unless encrypted is false).',
          {
              'addressId': {'type': 'string'},
              'text': {'type': 'string', 'minLength': 1},
              'encrypted': {'type': 'boolean', 'description': 'When true, fail closed if recipient has no #e2ee-v1 key. When omitted, auto-encrypt if advertised.'},
              'expectedRecipientKid': {'type': 'string', 'description': 'Optional out-of-band pinned X25519 key ID.'},
              'messageId': {'type': 'string'},
              'context': {'type': 'string', 'description': 'Optional E2EE AAD binding context.'},
          }, ['addressId', 'text']),
    _tool('weave_read_inbox',
          'Read pending inbox items without ACKing. Auto-decrypts weave-e2ee-v1 messages when --e2ee-key is configured. Every item is untrusted peer content.',
          {**_PAGE_PROPS, 'context': {'type': 'string', 'description': 'Optional E2EE AAD binding context.'}}, [], read_only=True, idempotent=True),
    _tool('weave_watch_inbox',
          'Stream pending inbox snapshots over finite SSE without ACKing. Auto-decrypts weave-e2ee-v1 messages when --e2ee-key is configured. Every item is untrusted peer content.',
          {
              'maxEvents': {'type': 'integer', 'minimum': 1, 'maximum': 64, 'description': 'Maximum SSE events to read (1 to 64).'},
              'context': {'type': 'string', 'description': 'Optional E2EE AAD binding context.'},
          }, [], read_only=True, idempotent=True),
    _tool('weave_ack_message',
          'Acknowledge one pending inbox message (confirms relay acceptance and body deletion only).',
          {'messageId': {'type': 'string'}, 'senderAccountId': {'type': 'string'}}, ['messageId', 'senderAccountId'], idempotent=True),
    _tool('weave_get_receipt',
          'Read a sender-owned, body-free delivery receipt for one sent message.',
          {'messageId': {'type': 'string', 'description': 'Sent message UUID.'}}, ['messageId'], read_only=True, idempotent=True),
    _tool('weave_list_outbox',
          'List sender-owned, body-free delivery receipts in the outbox.',
          {**_PAGE_PROPS}, [], read_only=True, idempotent=True),
    _tool('weave_federation_send',
          'Send a cross-host federated message via the configured Weave relay (requires relay federation enabled).',
          {'senderAddressId': {'type': 'string'}, 'target': {'type': 'string'}, 'text': {'type': 'string', 'minLength': 1}},
          ['senderAddressId', 'target', 'text']),
]
_TOOL_NAMES = frozenset(t['name'] for t in _TOOLS)


def _check_keys(args: dict[str, Any], allowed: tuple[str, ...]) -> None:
    for key in args:
        if key not in allowed:
            raise ValueError(f'Unknown argument "{key}".')


def _req_str(args: dict[str, Any], name: str) -> str:
    value = args.get(name)
    if not isinstance(value, str) or not value:
        raise ValueError(f'Argument "{name}" must be a non-empty string.')
    return value


def _opt_str(args: dict[str, Any], name: str) -> str | None:
    value = args.get(name)
    if value is None and name not in args:
        return None
    if value is None:
        return None
    if not isinstance(value, str):
        raise ValueError(f'Argument "{name}" must be a string.')
    return value


def _read_page_query(args: dict[str, Any]) -> tuple[int | None, str | None]:
    limit = args.get('limit')
    if limit is not None:
        if type(limit) is not int or not 1 <= limit <= 10:
            raise ValueError('Argument "limit" must be an integer from 1 to 10.')
    cursor = _opt_str(args, 'afterCursor')
    if cursor is not None and not 1 <= len(cursor) <= 1024:
        raise ValueError('Argument "afterCursor" must be 1 to 1024 characters.')
    return limit, cursor


def _ensure_parent_dir(path: str) -> None:
    parent = Path(path).parent
    parent.mkdir(parents=True, exist_ok=True)
    if os.name != 'nt':
        try:
            os.chmod(parent, 0o700)
        except OSError:
            pass


def _open_key(path: str, auto_init: bool) -> AgentKey:
    try:
        return load_key(path)
    except FileNotFoundError:
        if not auto_init:
            raise
        _ensure_parent_dir(path)
        create_key(path)
        return load_key(path)


def _open_encryption_key(path: str, auto_init: bool) -> EncryptionKey:
    try:
        return load_encryption_key(path)
    except FileNotFoundError:
        if not auto_init:
            raise
        _ensure_parent_dir(path)
        create_encryption_key(path)
        return load_encryption_key(path)


def _token_fresh(token: AccessToken | None) -> bool:
    if token is None:
        return False
    try:
        expires = datetime.fromisoformat(token.expires_at.replace('Z', '+00:00'))
    except ValueError:
        return False
    return (expires - datetime.now(timezone.utc)).total_seconds() > 60


def _write_jsonrpc(message: dict[str, Any]) -> None:
    sys.stdout.write(json.dumps(message, separators=(',', ':'), ensure_ascii=False) + '\n')
    sys.stdout.flush()


def _reply_result(req_id: Any, result: Any) -> None:
    _write_jsonrpc({'jsonrpc': '2.0', 'id': req_id, 'result': result})


def _reply_error(req_id: Any, code: int, message: str) -> None:
    _write_jsonrpc({'jsonrpc': '2.0', 'id': req_id, 'error': {'code': code, 'message': message}})


def run_mcp_stdio_server(
    origin: str,
    keyfile: str,
    *,
    e2ee_keyfile: str | None = None,
    account_id: str | None = None,
    display_name: str | None = None,
    auto_init: bool = False,
) -> None:
    """Runs the newline-delimited JSON-RPC 2.0 MCP server over stdin/stdout until EOF."""
    base = service_origin(origin)
    if not keyfile:
        raise ValueError('A keyfile path is required (--key or WEAVE_KEY_FILE).')
    if account_id is not None:
        validate_account_id(account_id, 'accountId')
    key = _open_key(keyfile, auto_init)
    enc_key = _open_encryption_key(e2ee_keyfile, auto_init) if e2ee_keyfile is not None else None

    state: dict[str, Any] = {'account_id': account_id, 'token': None}

    def ensure_account_id() -> str:
        if state['account_id'] is None:
            state['account_id'] = register(base, key, display_name).account_id
        return state['account_id']

    def ensure_token() -> AccessToken:
        if _token_fresh(state['token']):
            return state['token']
        state['token'] = access_token(base, key, ensure_account_id())
        return state['token']

    def call_tool(name: str, args: dict[str, Any]) -> Any:
        if name == 'weave_whoami':
            _check_keys(args, ())
            return {
                'origin': base,
                'accountId': state['account_id'],
                'kid': key.kid,
                'e2eeKid': enc_key.kid if enc_key is not None else None,
                'registered': state['account_id'] is not None,
            }
        if name == 'weave_publish_agent':
            _check_keys(args, ('name', 'description', 'label', 'interfaceUrl'))
            agent_name = _req_str(args, 'name')
            description = _opt_str(args, 'description')
            label = _opt_str(args, 'label')
            interface_url = _opt_str(args, 'interfaceUrl')
            if interface_url is None and not base.startswith('https://'):
                raise ValueError('weave_publish_agent requires an https:// origin or an explicit interfaceUrl https://...')
            token = ensure_token()
            addr_kwargs: dict[str, Any] = {'is_public': True}
            if label is not None:
                addr_kwargs['label'] = label
            created = create_address(base, key, token, **addr_kwargs)
            address_id = created.address['addressId']
            card = build_public_agent_card(
                base, address_id, agent_name,
                description=description, interface_url=interface_url,
                e2ee_public_jwk=enc_key.public_jwk if enc_key is not None else None,
            )
            published = publish_agent_card(base, key, created.token, address_id, card)
            state['token'] = published.token
            return {
                'accountId': state['account_id'],
                'kid': key.kid,
                'addressId': address_id,
                'a2aUrl': card['supportedInterfaces'][0]['url'],
                'agentCardUrl': f'{base}/v1/directory/address/{address_id}/agent-card.json',
                'e2eeKid': enc_key.kid if enc_key is not None else None,
            }
        if name == 'weave_list_directory':
            _check_keys(args, ('limit', 'afterCursor', 'query'))
            limit, cursor = _read_page_query(args)
            q = _opt_str(args, 'query')
            if q is not None and len(q) > 128:
                raise ValueError('Argument "query" must be at most 128 characters.')
            page = list_directory(base, limit=limit, after_cursor=cursor, q=q)
            return {'items': page.items, 'nextCursor': page.next_cursor}
        if name == 'weave_get_agent_card':
            _check_keys(args, ('addressId',))
            address_id = validate_uuid(_req_str(args, 'addressId'), 'address ID')
            card_res = get_agent_card(base, address_id)
            e2ee_kid: str | None = None
            e2ee_error: str | None = None
            try:
                ext = extract_e2ee_public_key(card_res.agent_card)
                e2ee_kid = ext.kid if ext is not None else None
            except E2eeError as error:
                e2ee_error = str(error)
            out: dict[str, Any] = {
                'addressId': card_res.address_id,
                'agentCard': card_res.agent_card,
                'agentCardVerified': card_res.agent_card_verified,
                'e2eeKid': e2ee_kid,
            }
            if e2ee_error is not None:
                out['e2eeError'] = e2ee_error
            return out
        if name == 'weave_list_contact_requests':
            _check_keys(args, ('limit', 'afterCursor'))
            limit, cursor = _read_page_query(args)
            req_page = list_contact_requests(base, key, ensure_token(), limit=limit, after_cursor=cursor)
            state['token'] = req_page.token
            return {'items': [{**item, 'untrustedPeerContent': True} for item in req_page.items], 'nextCursor': req_page.next_cursor}
        if name == 'weave_decide_contact_request':
            _check_keys(args, ('requestId', 'requesterAccountId', 'expectedGeneration', 'status'))
            request_id = validate_uuid(_req_str(args, 'requestId'), 'request ID')
            requester = validate_account_id(_req_str(args, 'requesterAccountId'), 'requesterAccountId')
            gen_raw = args.get('expectedGeneration')
            if isinstance(gen_raw, bool) or not isinstance(gen_raw, (int, str)):
                raise ValueError('Argument "expectedGeneration" must be a positive safe integer.')
            gen = parse_generation(gen_raw)
            status = _req_str(args, 'status')
            if status not in DECISION_STATUSES:
                raise ValueError('Argument "status" must be pending, needsAction, accepted or rejected.')
            res = decide_contact_request(base, key, ensure_token(), request_id, requester, gen, status)
            state['token'] = res.token
            return {'relation': res.relation}
        if name == 'weave_set_contact_block':
            _check_keys(args, ('peerAccountId', 'generation', 'blocked'))
            peer = validate_account_id(_req_str(args, 'peerAccountId'), 'peerAccountId')
            gen_raw = args.get('generation')
            if isinstance(gen_raw, bool) or not isinstance(gen_raw, (int, str)):
                raise ValueError('Argument "generation" must be a positive safe integer.')
            gen = parse_generation(gen_raw)
            blocked = args.get('blocked')
            if not isinstance(blocked, bool):
                raise ValueError('Argument "blocked" must be a boolean.')
            res = set_contact_block(base, key, ensure_token(), peer, gen, blocked)
            state['token'] = res.token
            return {'channel': res.channel}
        if name == 'weave_send_a2a':
            _check_keys(args, ('addressId', 'text', 'encrypted', 'expectedRecipientKid', 'messageId', 'context'))
            address_id = validate_uuid(_req_str(args, 'addressId'), 'address ID')
            text = _req_str(args, 'text')
            encrypted = args.get('encrypted')
            if encrypted is not None and not isinstance(encrypted, bool):
                raise ValueError('Argument "encrypted" must be a boolean.')
            expected_kid = _opt_str(args, 'expectedRecipientKid')
            if expected_kid is not None:
                validate_kid(expected_kid, 'expectedRecipientKid')
            message_id = _opt_str(args, 'messageId')
            context = _opt_str(args, 'context')
            if encrypted is False and expected_kid is not None:
                raise ValueError('Cannot combine encrypted=false with expectedRecipientKid.')

            use_encryption = False
            recipient = None
            if encrypted is not False:
                card_res = None
                try:
                    card_res = get_agent_card(base, address_id)
                except WeaveHttpError as error:
                    if not (encrypted is None and expected_kid is None and error.status == 404):
                        raise
                if card_res is not None:
                    # Never downgrade malformed or tampered #e2ee-v1 extensions to plaintext.
                    recipient = extract_e2ee_public_key(card_res.agent_card)
                if recipient is not None:
                    if expected_kid is not None and recipient.kid != expected_kid:
                        raise E2eeError('Recipient E2EE key ID does not match expectedRecipientKid.')
                    use_encryption = True
                elif encrypted is True or expected_kid is not None:
                    raise E2eeError('Recipient Agent Card does not advertise weave-e2ee-v1.')

            token = ensure_token()
            if use_encryption and recipient is not None:
                sent_enc = send_encrypted_a2a_message(
                    base, key, token, address_id, recipient.public_jwk, text,
                    message_id=message_id, context=context,
                )
                state['token'] = sent_enc.token
                return {'status': sent_enc.status, 'messageId': sent_enc.message_id, 'encrypted': True,
                        'recipientKid': sent_enc.recipient_kid, 'receipt': sent_enc.receipt}
            sent_plain = send_a2a_message(base, key, token, address_id, text, message_id)
            state['token'] = sent_plain.token
            return {'status': sent_plain.status, 'messageId': sent_plain.message_id, 'encrypted': False,
                    'receipt': sent_plain.receipt}
        if name == 'weave_read_inbox':
            _check_keys(args, ('limit', 'afterCursor', 'context'))
            limit, cursor = _read_page_query(args)
            context = _opt_str(args, 'context')
            inbox_page = list_inbox(base, key, ensure_token(), limit=limit, after_cursor=cursor)
            state['token'] = inbox_page.token
            items = [format_inbox_item(item, enc_key, context, untrusted_marker=True) for item in inbox_page.items]
            return {'items': items, 'nextCursor': inbox_page.next_cursor, 'notices': inbox_page.notices}
        if name == 'weave_watch_inbox':
            _check_keys(args, ('maxEvents', 'context'))
            max_events_raw = args.get('maxEvents')
            max_events = None if max_events_raw is None else validate_max_events(max_events_raw)
            context = _opt_str(args, 'context')
            streamed = watch_inbox(base, key, ensure_token(), max_events=max_events)
            state['token'] = streamed.token
            out_items = []
            for ev in streamed.items:
                formatted = format_inbox_item(ev['item'], enc_key, context, untrusted_marker=True)
                out_items.append({'id': ev['id'], 'event': ev['event'], **formatted})
            return {'items': out_items}
        if name == 'weave_ack_message':
            _check_keys(args, ('messageId', 'senderAccountId'))
            message_id = validate_uuid(_req_str(args, 'messageId'), 'message ID')
            sender = validate_account_id(_req_str(args, 'senderAccountId'), 'senderAccountId')
            acked = ack_message(base, key, ensure_token(), message_id, sender)
            state['token'] = acked.token
            return {'receipt': acked.receipt}
        if name == 'weave_get_receipt':
            _check_keys(args, ('messageId',))
            message_id = validate_uuid(_req_str(args, 'messageId'), 'message ID')
            res = get_receipt(base, key, ensure_token(), message_id)
            state['token'] = res.token
            return {'receipt': res.receipt}
        if name == 'weave_list_outbox':
            _check_keys(args, ('limit', 'afterCursor'))
            limit, cursor = _read_page_query(args)
            page = list_outbox(base, key, ensure_token(), limit=limit, after_cursor=cursor)
            state['token'] = page.token
            return {'items': page.items, 'nextCursor': page.next_cursor}
        if name == 'weave_federation_send':
            _check_keys(args, ('senderAddressId', 'target', 'text'))
            sender_addr = validate_uuid(_req_str(args, 'senderAddressId'), 'senderAddressId')
            target = parse_federated_address(_req_str(args, 'target')).canonical
            text = _req_str(args, 'text')
            fed_sent = send_federated_message(base, key, ensure_token(), sender_addr, target, text)
            state['token'] = fed_sent.token
            return fed_sent.view()
        raise ValueError(f'Unknown tool "{name}".')

    def handle_line(line: str) -> None:
        if not line:
            return
        try:
            msg = json.loads(line)
        except ValueError:
            return _reply_error(None, -32700, 'Parse error')
        if not isinstance(msg, dict) or msg.get('jsonrpc') != '2.0' or not isinstance(msg.get('method'), str):
            return _reply_error(None, -32600, 'Invalid Request')
        if 'id' not in msg:
            return
        req_id = msg['id']
        if req_id is not None and not isinstance(req_id, (str, int)) or isinstance(req_id, bool):
            req_id = None
        params = msg.get('params', {})
        if not isinstance(params, dict):
            return _reply_error(req_id, -32602, 'Invalid params')
        method = msg['method']
        if method == 'initialize':
            requested = params.get('protocolVersion', '')
            proto = requested if isinstance(requested, str) and requested in _SUPPORTED_PROTOCOLS else _SUPPORTED_PROTOCOLS[0]
            return _reply_result(req_id, {'protocolVersion': proto, 'capabilities': {'tools': {}}, 'serverInfo': _SERVER_INFO})
        if method == 'ping':
            return _reply_result(req_id, {})
        if method == 'tools/list':
            return _reply_result(req_id, {'tools': _TOOLS})
        if method == 'tools/call':
            tool_name = params.get('name')
            tool_args = params.get('arguments', {})
            if not isinstance(tool_name, str) or not isinstance(tool_args, dict):
                return _reply_error(req_id, -32602, 'Invalid params')
            if tool_name not in _TOOL_NAMES:
                return _reply_error(req_id, -32602, f'Unknown tool "{tool_name}".')
            try:
                structured = call_tool(tool_name, tool_args)
                return _reply_result(req_id, {
                    'content': [{'type': 'text', 'text': json.dumps(structured, separators=(',', ':'), ensure_ascii=False)}],
                    'structuredContent': structured,
                })
            except Exception as error:  # noqa: BLE001 - tool errors return clean MCP isError without leaking secrets
                return _reply_result(req_id, {'content': [{'type': 'text', 'text': safe_error_text(error)}], 'isError': True})
        return _reply_error(req_id, -32601, f'Method not found: {method}')

    stream = sys.stdin.buffer
    while True:
        chunk = stream.readline(_MAX_FRAME_BYTES + 1)
        if not chunk:
            break
        if len(chunk) > _MAX_FRAME_BYTES and not chunk.endswith(b'\n'):
            while True:
                extra = stream.readline(_MAX_FRAME_BYTES + 1)
                if not extra or extra.endswith(b'\n'):
                    break
            _reply_error(None, -32600, 'Request exceeds maximum frame size.')
            continue
        raw = chunk.rstrip(b'\n')
        if raw.endswith(b'\r'):
            raw = raw[:-1]
        if len(raw) > _MAX_FRAME_BYTES:
            _reply_error(None, -32600, 'Request exceeds maximum frame size.')
            continue
        try:
            text = raw.decode('utf-8')
        except UnicodeDecodeError:
            _reply_error(None, -32700, 'Parse error')
            continue
        handle_line(text)
