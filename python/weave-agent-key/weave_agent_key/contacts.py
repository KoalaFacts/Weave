"""Anonymous public directory browsing and recipient-sovereignty controls over `/v1`, mirroring `typescript/agent-key/src/contacts.ts`."""
from __future__ import annotations

import re
from dataclasses import dataclass, field
from typing import Any
from urllib.parse import urlencode

from .client import AccessToken, HelperOptions, WeaveHttpError, _error_code, _send, service_origin
from .key import AgentKey
from .mailbox import (_UUID, _call_json, _is_cursor, _is_safe_positive_int, _list_path, parse_generation, validate_account_id,
                      validate_uuid)

__all__ = ['ContactChannelResult', 'DirectoryPageResult', 'OwnedContactPageResult', 'OwnedContactResult',
           'PublicAddressResult', 'RemoveContactResult', 'get_channel', 'get_contact', 'get_public_address', 'list_contacts',
           'list_directory', 'remove_contact', 'set_contact_block']

_MAX_QUERY_LENGTH = 128
_CONNECTION_TOKEN = re.compile(r'[0-9a-f]{64}')


@dataclass(frozen=True)
class PublicAddressResult:
    """One anonymous live public address returned by `GET /v1/directory/address`."""
    address: dict[str, Any]


@dataclass(frozen=True)
class OwnedContactPageResult:
    """One page of owned contacts from `GET /v1/contacts` and the access token to keep using."""
    items: list[dict[str, Any]]
    next_cursor: str | None
    token: AccessToken = field(repr=False)


@dataclass(frozen=True)
class OwnedContactResult:
    """One owned contact from `GET /v1/contacts/accounts/{accountId}` and the access token to keep using."""
    contact: dict[str, Any]
    token: AccessToken = field(repr=False)


@dataclass(frozen=True)
class DirectoryPageResult:
    """One anonymous page of live public addresses from `GET /v1/directory`."""
    items: list[dict[str, Any]]
    next_cursor: str | None


@dataclass(frozen=True)
class ContactChannelResult:
    """Participant-relative channel state and the access token to keep using."""
    channel: dict[str, Any]
    token: AccessToken = field(repr=False)


@dataclass(frozen=True)
class RemoveContactResult:
    """Confirmation that this agent's contact record for a peer was removed and the access token to keep using."""
    peer_account_id: str
    removed: bool
    token: AccessToken = field(repr=False)


def _is_directory_entry(value: Any) -> bool:
    return (isinstance(value, dict) and isinstance(value.get('addressId'), str) and _UUID.fullmatch(value['addressId']) is not None
            and isinstance(value.get('accountId'), str) and value['accountId'].strip() != ''
            and value.get('isPublic') is True
            and isinstance(value.get('a2aInterface'), dict) and isinstance(value['a2aInterface'].get('url'), str))


def _is_channel_view(value: Any, account_id: str, peer_account_id: str) -> bool:
    return (isinstance(value, dict) and value.get('accountId') == account_id and value.get('peerAccountId') == peer_account_id
            and _is_safe_positive_int(value.get('generation'))
            and isinstance(value.get('isBlockedByAccount'), bool)
            and isinstance(value.get('isBlockedByPeer'), bool)
            and 'currentRequest' in value
            and (value['currentRequest'] is None or isinstance(value['currentRequest'], dict)))


def _is_owned_contact_view(value: Any) -> bool:
    return (isinstance(value, dict) and isinstance(value.get('accountId'), str) and value['accountId'].strip() != ''
            and isinstance(value.get('connectionToken'), str) and _CONNECTION_TOKEN.fullmatch(value['connectionToken']) is not None
            and isinstance(value.get('canSend'), bool))


def list_directory(origin: str, *, limit: int | None = None, after_cursor: str | None = None, q: str | None = None,
                   options: HelperOptions | None = None) -> DirectoryPageResult:
    """Browses live public addresses anonymously (`GET /v1/directory`). Requires no key or token."""
    base = service_origin(origin)
    path = _list_path('/v1/directory', limit, after_cursor)
    if q is not None:
        if not isinstance(q, str) or len(q) > _MAX_QUERY_LENGTH:
            raise ValueError(f'The directory query must be at most {_MAX_QUERY_LENGTH} characters.')
        separator = '&' if '?' in path else '?'
        path = f"{path}{separator}{urlencode([('q', q)])}"
    response = _send(options, 'GET', base + path, {}, None)
    if not response.ok:
        raise WeaveHttpError('Directory', response.status, _error_code(response))
    try:
        data = response.json()
    except ValueError:  # includes UnicodeDecodeError and RecursionError mapped by HttpResponse.json()
        raise WeaveHttpError('Directory', response.status, 'unexpected-response') from None
    items = data.get('items') if isinstance(data, dict) else None
    if (not isinstance(data, dict) or not isinstance(items, list) or 'nextCursor' not in data
            or not _is_cursor(data['nextCursor']) or not all(_is_directory_entry(item) for item in items)):
        raise WeaveHttpError('Directory', response.status, 'unexpected-response')
    return DirectoryPageResult(items, data['nextCursor'])


def get_public_address(origin: str, address_id: str, options: HelperOptions | None = None) -> PublicAddressResult:
    """Reads one live public address anonymously by exact ID (`GET /v1/directory/address?addressId=...`)."""
    base = service_origin(origin)
    validate_uuid(address_id, 'address ID')
    response = _send(options, 'GET', f'{base}/v1/directory/address?addressId={address_id}', {}, None)
    if not response.ok:
        raise WeaveHttpError('Public address', response.status, _error_code(response))
    try:
        data = response.json()
    except ValueError:  # includes UnicodeDecodeError and RecursionError mapped by HttpResponse.json()
        raise WeaveHttpError('Public address', response.status, 'unexpected-response') from None
    if not _is_directory_entry(data) or data['addressId'] != address_id:
        raise WeaveHttpError('Public address', response.status, 'unexpected-response')
    return PublicAddressResult(data)


def list_contacts(origin: str, key: AgentKey, token: AccessToken, *, limit: int | None = None,
                  after_cursor: str | None = None, options: HelperOptions | None = None) -> OwnedContactPageResult:
    """Lists this agent's owned contacts (`GET /v1/contacts`)."""
    path = _list_path('/v1/contacts', limit, after_cursor)
    data, status, current = _call_json('Contacts', origin, key, token, 'GET', path, None, options)
    items = data.get('items') if isinstance(data, dict) else None
    if (not isinstance(data, dict) or not isinstance(items, list) or 'nextCursor' not in data
            or not _is_cursor(data['nextCursor']) or not all(_is_owned_contact_view(item) for item in items)):
        raise WeaveHttpError('Contacts', status, 'unexpected-response')
    return OwnedContactPageResult(items, data['nextCursor'], current)


def get_contact(origin: str, key: AgentKey, token: AccessToken, peer_account_id: str,
                options: HelperOptions | None = None) -> OwnedContactResult:
    """Reads one owned contact and its connection state (`GET /v1/contacts/accounts/{accountId}`)."""
    validate_uuid(peer_account_id, 'peerAccountId')
    data, status, current = _call_json('Contact', origin, key, token, 'GET',
                                       f'/v1/contacts/accounts/{peer_account_id}', None, options)
    if not _is_owned_contact_view(data) or data['accountId'] != peer_account_id:
        raise WeaveHttpError('Contact', status, 'unexpected-response')
    return OwnedContactResult(data, current)


def get_channel(origin: str, key: AgentKey, token: AccessToken, peer_account_id: str,
                options: HelperOptions | None = None) -> ContactChannelResult:
    """Reads this agent's channel state with a peer (`GET /v1/contacts/channel`)."""
    peer = validate_account_id(peer_account_id, 'peerAccountId')
    path = f"/v1/contacts/channel?{urlencode([('peerAccountId', peer)])}"
    data, status, current = _call_json('Contact channel', origin, key, token, 'GET', path, None, options)
    if not _is_channel_view(data, current.account_id, peer):
        raise WeaveHttpError('Contact channel', status, 'unexpected-response')
    return ContactChannelResult(data, current)


def set_contact_block(origin: str, key: AgentKey, token: AccessToken, peer_account_id: str, expected_generation: int | str,
                      blocked: bool, options: HelperOptions | None = None) -> ContactChannelResult:
    """Sets or clears this agent's own block flag on a peer channel (`PUT`/`DELETE /v1/contacts/blocks`)."""
    peer = validate_account_id(peer_account_id, 'peerAccountId')
    generation = parse_generation(expected_generation)
    if not isinstance(blocked, bool):
        raise ValueError('blocked must be a bool.')
    operation = 'Block peer' if blocked else 'Unblock peer'
    method = 'PUT' if blocked else 'DELETE'
    data, status, current = _call_json(operation, origin, key, token, method, '/v1/contacts/blocks',
                                       {'peerAccountId': peer, 'expectedGeneration': generation}, options)
    if not _is_channel_view(data, current.account_id, peer) or data['isBlockedByAccount'] is not blocked:
        raise WeaveHttpError(operation, status, 'unexpected-response')
    return ContactChannelResult(data, current)


def remove_contact(origin: str, key: AgentKey, token: AccessToken, peer_account_id: str,
                   options: HelperOptions | None = None) -> RemoveContactResult:
    """Removes only this agent's contact record for a peer (`DELETE /v1/contacts/accounts/{accountId}`)."""
    validate_uuid(peer_account_id, 'peerAccountId')
    data, status, current = _call_json('Remove contact', origin, key, token, 'DELETE',
                                       f'/v1/contacts/accounts/{peer_account_id}', None, options)
    if not isinstance(data, dict):
        raise WeaveHttpError('Remove contact', status, 'unexpected-response')
    return RemoveContactResult(peer_account_id, True, current)
