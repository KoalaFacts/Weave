"""Two-agent mailbox messaging helpers over `/v1`, mirroring `typescript/agent-key/src/mailbox.ts`."""
from __future__ import annotations

import re
from dataclasses import dataclass, field
from typing import Any
from urllib.parse import urlencode

from .client import AccessToken, HelperOptions, WeaveHttpError, _error_code, fetch_with_key
from .key import AgentKey

__all__ = ['AddressPageResult', 'AddressResult', 'ContactDecisionResult', 'ContactRequestPageResult', 'ContactRequestResult',
           'DECISION_STATUSES', 'InboxPageResult', 'OutboxPageResult', 'ReceiptResult', 'RevokeAddressResult', 'ack_message',
           'create_address', 'decide_contact_request', 'get_address', 'get_contact_request', 'get_receipt', 'list_addresses',
           'list_contact_requests', 'list_inbox', 'list_outbox', 'revoke_address', 'update_address']

DECISION_STATUSES = frozenset({'pending', 'needsAction', 'accepted', 'rejected'})
_RECEIPT_STATES = frozenset({'pending', 'acknowledged', 'expired', 'blocked'})
_UUID = re.compile(r'[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}')
_ACCOUNT_ID = re.compile(r'[^\x00-\x1f\x7f-\x9f]{1,128}')
_GENERATION_STR = re.compile(r'[1-9][0-9]{0,15}')
_MAX_SAFE_INT = 9007199254740991
_MAX_CURSOR_LENGTH = 1024
_UNSET: Any = object()


@dataclass(frozen=True)
class AddressResult:
    """An address created by `POST /v1/addresses` and the access token to keep using."""
    address: dict[str, Any]
    token: AccessToken = field(repr=False)


@dataclass(frozen=True)
class AddressPageResult:
    """One page from `GET /v1/addresses` and the access token to keep using."""
    items: list[dict[str, Any]]
    next_cursor: str | None
    token: AccessToken = field(repr=False)


@dataclass(frozen=True)
class ContactRequestPageResult:
    """One page from `GET /v1/contacts/requests` and the access token to keep using."""
    items: list[dict[str, Any]]
    next_cursor: str | None
    token: AccessToken = field(repr=False)


@dataclass(frozen=True)
class ContactRequestResult:
    """One participant-owned contact request from `GET /v1/contacts/requests/{requestId}` and the access token to keep using."""
    request: dict[str, Any]
    token: AccessToken = field(repr=False)


@dataclass(frozen=True)
class OutboxPageResult:
    """One page of sender-owned body-free receipts from `GET /v1/outbox` and the access token to keep using."""
    items: list[dict[str, Any]]
    next_cursor: str | None
    token: AccessToken = field(repr=False)


@dataclass(frozen=True)
class ContactDecisionResult:
    """The contact relation returned by `POST /v1/contacts/requests/{requestId}/decision` and the token to keep using."""
    relation: dict[str, Any]
    token: AccessToken = field(repr=False)


@dataclass(frozen=True)
class InboxPageResult:
    """One page of pending inbox items and notices from `GET /v1/inbox`. Reading never ACKs; peer content is untrusted data."""
    items: list[dict[str, Any]]
    next_cursor: str | None
    notices: list[dict[str, Any]]
    token: AccessToken = field(repr=False)


@dataclass(frozen=True)
class ReceiptResult:
    """A body-free receipt from ACK or `GET /v1/outbox/{messageId}` and the token to keep using."""
    receipt: dict[str, Any]
    token: AccessToken = field(repr=False)


@dataclass(frozen=True)
class RevokeAddressResult:
    """Confirmation that an address was revoked by `DELETE /v1/addresses/{addressId}` and the token to keep using."""
    address_id: str
    revoked: bool
    token: AccessToken = field(repr=False)


def validate_uuid(value: str, label: str) -> str:
    if not isinstance(value, str) or not _UUID.fullmatch(value):
        raise ValueError(f'The {label} must be a lowercase UUID.')
    return value


def validate_account_id(value: str, label: str) -> str:
    if not isinstance(value, str) or not _ACCOUNT_ID.fullmatch(value) or value.strip() == '':
        raise ValueError(f'The {label} must be 1 to 128 non-control characters.')
    return value


def parse_generation(value: int | str) -> int:
    """Parses a positive safe integer generation without rounding values above `2**53 - 1`."""
    if isinstance(value, bool):
        raise ValueError('The generation must be a positive safe integer.')
    if isinstance(value, int):
        if 1 <= value <= _MAX_SAFE_INT:
            return value
        raise ValueError('The generation must be a positive safe integer.')
    if isinstance(value, str) and _GENERATION_STR.fullmatch(value):
        parsed = int(value)
        if 1 <= parsed <= _MAX_SAFE_INT:
            return parsed
    raise ValueError('The generation must be a positive safe integer.')


def _list_path(base_path: str, limit: int | None = None, after_cursor: str | None = None,
               include_revoked: bool | None = None) -> str:
    params: list[tuple[str, str]] = []
    if limit is not None:
        if isinstance(limit, bool) or not isinstance(limit, int) or not 1 <= limit <= 10:
            raise ValueError('The limit must be an integer from 1 to 10.')
        params.append(('limit', str(limit)))
    if after_cursor is not None:
        if not isinstance(after_cursor, str) or not 1 <= len(after_cursor) <= _MAX_CURSOR_LENGTH:
            raise ValueError(f'The cursor must be 1 to {_MAX_CURSOR_LENGTH} characters.')
        params.append(('afterCursor', after_cursor))
    if include_revoked is not None:
        if not isinstance(include_revoked, bool):
            raise ValueError('include_revoked must be a bool.')
        params.append(('includeRevoked', 'true' if include_revoked else 'false'))
    return base_path if not params else f'{base_path}?{urlencode(params)}'


def _is_safe_positive_int(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool) and 1 <= value <= _MAX_SAFE_INT


def _is_cursor(value: Any) -> bool:
    return value is None or isinstance(value, str)


def _is_address_view(value: Any, account_id: str) -> bool:
    return (isinstance(value, dict) and isinstance(value.get('addressId'), str) and _UUID.fullmatch(value['addressId']) is not None
            and value.get('accountId') == account_id and isinstance(value.get('isPublic'), bool))


def _is_contact_request_view(value: Any) -> bool:
    return (isinstance(value, dict) and isinstance(value.get('requestId'), str)
            and isinstance(value.get('requesterAccountId'), str) and isinstance(value.get('recipientAccountId'), str)
            and isinstance(value.get('status'), str) and _is_safe_positive_int(value.get('generation')))


def _is_receipt_view(value: Any, message_id: str | None = None) -> bool:
    id_ok = (isinstance(value.get('messageId'), str) and _UUID.fullmatch(value['messageId']) is not None
             if message_id is None else value.get('messageId') == message_id) if isinstance(value, dict) else False
    return (isinstance(value, dict) and id_ok and value.get('state') in _RECEIPT_STATES
            and isinstance(value.get('senderAccountId'), str) and isinstance(value.get('recipientAccountId'), str)
            and 'terminalAt' in value and (value['terminalAt'] is None or isinstance(value['terminalAt'], str)))


def _call_json(operation: str, origin: str, key: AgentKey, token: AccessToken, method: str, path: str, body: Any,
               options: HelperOptions | None) -> tuple[Any, int, AccessToken]:
    response, current = fetch_with_key(origin, key, token, method, path, body, options)
    if not response.ok:
        raise WeaveHttpError(operation, response.status, _error_code(response))
    try:
        data = response.json()
    except ValueError:  # includes UnicodeDecodeError and RecursionError mapped by HttpResponse.json()
        raise WeaveHttpError(operation, response.status, 'unexpected-response') from None
    return data, response.status, current


def _address_body(label: Any, is_public: Any, effective_from: Any, effective_to: Any, direct_uri: Any) -> dict[str, Any]:
    body: dict[str, Any] = {}
    if is_public is not _UNSET:
        if not isinstance(is_public, bool):
            raise ValueError('is_public must be a bool.')
        body['isPublic'] = is_public
    for field_name, value in (('label', label), ('effectiveFrom', effective_from), ('effectiveTo', effective_to),
                              ('directUri', direct_uri)):
        if value is not _UNSET:
            body[field_name] = value
    return body


def create_address(origin: str, key: AgentKey, token: AccessToken, *, label: Any = _UNSET, is_public: Any = _UNSET,
                   effective_from: Any = _UNSET, effective_to: Any = _UNSET, direct_uri: Any = _UNSET,
                   options: HelperOptions | None = None) -> AddressResult:
    """Creates an address for this agent (`POST /v1/addresses`)."""
    body = _address_body(label, is_public, effective_from, effective_to, direct_uri)
    data, status, current = _call_json('Create address', origin, key, token, 'POST', '/v1/addresses', body, options)
    if not _is_address_view(data, current.account_id):
        raise WeaveHttpError('Create address', status, 'unexpected-response')
    return AddressResult(data, current)


def update_address(origin: str, key: AgentKey, token: AccessToken, address_id: str, *, label: Any = _UNSET,
                   is_public: Any = _UNSET, effective_from: Any = _UNSET, effective_to: Any = _UNSET,
                   direct_uri: Any = _UNSET, options: HelperOptions | None = None) -> AddressResult:
    """Replaces all settings of one owned address (`PUT /v1/addresses/{addressId}`). Setting `is_public=False` deletes its Agent Card."""
    validate_uuid(address_id, 'address ID')
    body = _address_body(label, is_public, effective_from, effective_to, direct_uri)
    data, status, current = _call_json('Update address', origin, key, token, 'PUT', f'/v1/addresses/{address_id}', body, options)
    if not _is_address_view(data, current.account_id) or data['addressId'] != address_id:
        raise WeaveHttpError('Update address', status, 'unexpected-response')
    return AddressResult(data, current)


def get_address(origin: str, key: AgentKey, token: AccessToken, address_id: str, *, include_revoked: bool | None = None,
                options: HelperOptions | None = None) -> AddressResult:
    """Reads one address owned by this agent (`GET /v1/addresses/{addressId}`)."""
    validate_uuid(address_id, 'address ID')
    path = f'/v1/addresses/{address_id}'
    if include_revoked is not None:
        if not isinstance(include_revoked, bool):
            raise ValueError('include_revoked must be a bool.')
        path = f"{path}?includeRevoked={'true' if include_revoked else 'false'}"
    data, status, current = _call_json('Address', origin, key, token, 'GET', path, None, options)
    if not _is_address_view(data, current.account_id) or data['addressId'] != address_id:
        raise WeaveHttpError('Address', status, 'unexpected-response')
    return AddressResult(data, current)


def list_addresses(origin: str, key: AgentKey, token: AccessToken, *, limit: int | None = None,
                   after_cursor: str | None = None, include_revoked: bool | None = None,
                   options: HelperOptions | None = None) -> AddressPageResult:
    """Lists this agent's addresses (`GET /v1/addresses`)."""
    path = _list_path('/v1/addresses', limit, after_cursor, include_revoked)
    data, status, current = _call_json('Address list', origin, key, token, 'GET', path, None, options)
    if (not isinstance(data, dict) or not isinstance(data.get('items'), list) or 'nextCursor' not in data
            or not _is_cursor(data['nextCursor']) or not all(_is_address_view(item, current.account_id) for item in data['items'])):
        raise WeaveHttpError('Address list', status, 'unexpected-response')
    return AddressPageResult(data['items'], data['nextCursor'], current)


def get_contact_request(origin: str, key: AgentKey, token: AccessToken, request_id: str, requester_account_id: str,
                        options: HelperOptions | None = None) -> ContactRequestResult:
    """Reads one participant-owned contact request (`GET /v1/contacts/requests/{requestId}?requesterAccountId=...`)."""
    validate_uuid(request_id, 'request ID')
    requester = validate_account_id(requester_account_id, 'requesterAccountId')
    path = f"/v1/contacts/requests/{request_id}?{urlencode([('requesterAccountId', requester)])}"
    data, status, current = _call_json('Contact request', origin, key, token, 'GET', path, None, options)
    if (not _is_contact_request_view(data) or data['requestId'] != request_id or data['requesterAccountId'] != requester
            or current.account_id not in (data['requesterAccountId'], data['recipientAccountId'])):
        raise WeaveHttpError('Contact request', status, 'unexpected-response')
    return ContactRequestResult(data, current)


def list_contact_requests(origin: str, key: AgentKey, token: AccessToken, *, limit: int | None = None,
                          after_cursor: str | None = None, options: HelperOptions | None = None) -> ContactRequestPageResult:
    """Lists contact requests involving this agent (`GET /v1/contacts/requests`)."""
    path = _list_path('/v1/contacts/requests', limit, after_cursor)
    data, status, current = _call_json('Contact requests', origin, key, token, 'GET', path, None, options)
    items = data.get('items') if isinstance(data, dict) else None
    if (not isinstance(data, dict) or not isinstance(items, list) or 'nextCursor' not in data or not _is_cursor(data['nextCursor'])
            or not all(_is_contact_request_view(item) for item in items)):
        raise WeaveHttpError('Contact requests', status, 'unexpected-response')
    return ContactRequestPageResult(items, data['nextCursor'], current)


def decide_contact_request(origin: str, key: AgentKey, token: AccessToken, request_id: str, requester_account_id: str,
                           expected_generation: int | str, status: str, options: HelperOptions | None = None) -> ContactDecisionResult:
    """Decides a contact request addressed to this agent (`POST /v1/contacts/requests/{requestId}/decision`)."""
    validate_uuid(request_id, 'request ID')
    requester = validate_account_id(requester_account_id, 'requesterAccountId')
    generation = parse_generation(expected_generation)
    if not isinstance(status, str) or status not in DECISION_STATUSES:
        raise ValueError('The decision status must be pending, needsAction, accepted or rejected.')
    body = {'requesterAccountId': requester, 'expectedGeneration': generation, 'status': status, 'reply': None}
    data, http_status, current = _call_json('Contact decision', origin, key, token, 'POST',
                                            f'/v1/contacts/requests/{request_id}/decision', body, options)
    request_view = data.get('request') if isinstance(data, dict) else None
    if (not isinstance(data, dict) or not isinstance(request_view, dict) or request_view.get('requestId') != request_id
            or not isinstance(request_view.get('status'), str) or not isinstance(data.get('isConnected'), bool)
            or not isinstance(data.get('isBlocked'), bool) or not _is_safe_positive_int(data.get('generation'))):
        raise WeaveHttpError('Contact decision', http_status, 'unexpected-response')
    return ContactDecisionResult(data, current)


def list_inbox(origin: str, key: AgentKey, token: AccessToken, *, limit: int | None = None,
               after_cursor: str | None = None, options: HelperOptions | None = None) -> InboxPageResult:
    """Reads pending inbox items and notices (`GET /v1/inbox`). Reading never ACKs and peer content is untrusted data."""
    path = _list_path('/v1/inbox', limit, after_cursor)
    data, status, current = _call_json('Inbox', origin, key, token, 'GET', path, None, options)
    items = data.get('items') if isinstance(data, dict) else None
    notices = data.get('notices') if isinstance(data, dict) else None
    if (not isinstance(data, dict) or not isinstance(items, list) or not isinstance(notices, list)
            or 'nextCursor' not in data or not _is_cursor(data['nextCursor'])
            or not all(isinstance(item, dict) and isinstance(item.get('senderAccountId'), str)
                       and isinstance(item.get('envelope'), dict) for item in items)
            or not all(isinstance(notice, dict) for notice in notices)):
        raise WeaveHttpError('Inbox', status, 'unexpected-response')
    return InboxPageResult(items, data['nextCursor'], notices, current)


def ack_message(origin: str, key: AgentKey, token: AccessToken, message_id: str, sender_account_id: str,
                options: HelperOptions | None = None) -> ReceiptResult:
    """Acknowledges one pending inbox message (`POST /v1/inbox/{messageId}/ack`). ACK is relay acceptance/body deletion only."""
    validate_uuid(message_id, 'message ID')
    sender = validate_account_id(sender_account_id, 'senderAccountId')
    data, status, current = _call_json('Message ACK', origin, key, token, 'POST',
                                       f'/v1/inbox/{message_id}/ack', {'senderAccountId': sender}, options)
    if (not _is_receipt_view(data, message_id) or data['recipientAccountId'] != current.account_id
            or data['senderAccountId'] != sender):
        raise WeaveHttpError('Message ACK', status, 'unexpected-response')
    return ReceiptResult(data, current)


def list_outbox(origin: str, key: AgentKey, token: AccessToken, *, limit: int | None = None,
                after_cursor: str | None = None, options: HelperOptions | None = None) -> OutboxPageResult:
    """Lists sender-owned body-free delivery receipts (`GET /v1/outbox`)."""
    path = _list_path('/v1/outbox', limit, after_cursor)
    data, status, current = _call_json('Outbox', origin, key, token, 'GET', path, None, options)
    items = data.get('items') if isinstance(data, dict) else None
    if (not isinstance(data, dict) or not isinstance(items, list) or 'nextCursor' not in data
            or not _is_cursor(data['nextCursor'])
            or not all(_is_receipt_view(item) and item['senderAccountId'] == current.account_id for item in items)):
        raise WeaveHttpError('Outbox', status, 'unexpected-response')
    return OutboxPageResult(items, data['nextCursor'], current)


def get_receipt(origin: str, key: AgentKey, token: AccessToken, message_id: str,
                options: HelperOptions | None = None) -> ReceiptResult:
    """Reads a sender-owned receipt (`GET /v1/outbox/{messageId}`)."""
    validate_uuid(message_id, 'message ID')
    data, status, current = _call_json('Receipt', origin, key, token, 'GET', f'/v1/outbox/{message_id}', None, options)
    if not _is_receipt_view(data, message_id) or data['senderAccountId'] != current.account_id:
        raise WeaveHttpError('Receipt', status, 'unexpected-response')
    return ReceiptResult(data, current)


def revoke_address(origin: str, key: AgentKey, token: AccessToken, address_id: str,
                   options: HelperOptions | None = None) -> RevokeAddressResult:
    """Revokes one of this agent's addresses (`DELETE /v1/addresses/{addressId}`)."""
    validate_uuid(address_id, 'address ID')
    data, status, current = _call_json('Revoke address', origin, key, token, 'DELETE', f'/v1/addresses/{address_id}', None, options)
    if not isinstance(data, dict):
        raise WeaveHttpError('Revoke address', status, 'unexpected-response')
    return RevokeAddressResult(address_id, True, current)
