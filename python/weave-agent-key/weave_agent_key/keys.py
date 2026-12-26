"""Agent key backup, rotation, revocation and recovery helpers over `/v1`, mirroring `typescript/agent-key/src/keys.ts`."""
from __future__ import annotations

import re
from dataclasses import dataclass, field
from typing import Any

from .client import (AccessToken, HelperOptions, RateLimitedError, WeaveHttpError, _RETRY_AFTER, _error_code, _json_body,
                     _seconds, _send, dpop_proof, fetch_with_key, service_origin)
from .key import AgentKey, sign_jws
from .mailbox import _UUID, _call_json, validate_account_id

__all__ = ['AddKeyResult', 'KeyListResult', 'RecoverKeyResult', 'RevokeKeyResult', 'add_key', 'list_keys',
           'redeem_recovery_code', 'revoke_key']

_KID = re.compile(r'[A-Za-z0-9_-]{43}')
_RECOVERY_CODE = re.compile(r'[A-Za-z0-9_-]{43}')
_MAX_LABEL_LENGTH = 64
_KEY_REQUEST_STATUSES = frozenset({'pending', 'confirmed', 'rejected', 'expired'})


@dataclass(frozen=True)
class KeyListResult:
    """Live agent keys returned by `GET /v1/keys` and the access token to keep using."""
    items: list[dict[str, Any]]
    token: AccessToken = field(repr=False)


@dataclass(frozen=True)
class AddKeyResult:
    """Outcome of `POST /v1/keys`: `status='added'` (200) with `key`, or `status='pending'` (202) with `request`."""
    status: str
    key: dict[str, Any] | None
    request: dict[str, Any] | None
    token: AccessToken = field(repr=False)


@dataclass(frozen=True)
class RevokeKeyResult:
    """Outcome of `DELETE /v1/keys/{kid}` and the access token to keep using."""
    kid: str
    revoked_at: str
    token: AccessToken = field(repr=False)


@dataclass(frozen=True)
class RecoverKeyResult:
    """The recovered live key summary returned by `POST /v1/key-requests`."""
    key: dict[str, Any]


def validate_kid(value: str, label: str = 'key ID') -> str:
    if not isinstance(value, str) or not _KID.fullmatch(value):
        raise ValueError(f'The {label} must be a 43-character base64url thumbprint.')
    return value


def validate_key_label(value: str) -> str:
    if not isinstance(value, str) or not 1 <= len(value) <= _MAX_LABEL_LENGTH or value.strip() == '':
        raise ValueError(f'The key label must be 1 to {_MAX_LABEL_LENGTH} non-blank characters.')
    return value


def validate_recovery_code(value: str) -> str:
    if not isinstance(value, str) or not _RECOVERY_CODE.fullmatch(value):
        raise ValueError('The recovery code must be a 43-character base64url code.')
    return value


def _is_key_summary(value: Any) -> bool:
    return (isinstance(value, dict) and isinstance(value.get('kid'), str) and _KID.fullmatch(value['kid']) is not None
            and 'label' in value and (value['label'] is None or isinstance(value['label'], str))
            and isinstance(value.get('createdAt'), str)
            and 'lastUsedAt' in value and (value['lastUsedAt'] is None or isinstance(value['lastUsedAt'], str))
            and 'coolingUntil' in value and (value['coolingUntil'] is None or isinstance(value['coolingUntil'], str)))


def _is_key_request_view(value: Any, account_id: str, kid: str, endorsed_by: str) -> bool:
    return (isinstance(value, dict) and isinstance(value.get('requestId'), str) and _UUID.fullmatch(value['requestId']) is not None
            and value.get('agentId') == account_id and value.get('kid') == kid and value.get('endorsedBy') == endorsed_by
            and 'label' in value and (value['label'] is None or isinstance(value['label'], str))
            and isinstance(value.get('status'), str) and value['status'] in _KEY_REQUEST_STATUSES
            and isinstance(value.get('createdAt'), str) and isinstance(value.get('expiresAt'), str)
            and 'decidedAt' in value and (value['decidedAt'] is None or isinstance(value['decidedAt'], str)))


def list_keys(origin: str, key: AgentKey, token: AccessToken, options: HelperOptions | None = None) -> KeyListResult:
    """Lists this agent's live keys, oldest first (`GET /v1/keys`)."""
    data, status, current = _call_json('Key list', origin, key, token, 'GET', '/v1/keys', None, options)
    items = data.get('items') if isinstance(data, dict) else None
    if not isinstance(data, dict) or not isinstance(items, list) or not all(_is_key_summary(item) for item in items):
        raise WeaveHttpError('Key list', status, 'unexpected-response')
    return KeyListResult(items, current)


def add_key(origin: str, key: AgentKey, token: AccessToken, new_key: AgentKey, *, label: str | None = None,
            options: HelperOptions | None = None) -> AddKeyResult:
    """Adds a backup key (`POST /v1/keys`): `new_key` signs a possession proof and `key` endorses its thumbprint.
    On an ownerless agent it answers 200 (`status='added'`) with cooling; on an owned agent 202 (`status='pending'`)."""
    base = service_origin(origin)
    if label is not None:
        validate_key_label(label)
    audience = base + '/v1/keys'
    iat = _seconds(options)
    proof = sign_jws(new_key, {'typ': 'weave-key-proof+jwt', 'jwk': dict(new_key.public_jwk)},
                     {'aud': audience, 'sub': token.account_id, 'iat': iat})
    endorsement = sign_jws(key, {'typ': 'weave-key-endorsement+jwt', 'kid': key.kid},
                           {'aud': audience, 'sub': token.account_id, 'iat': iat, 'newKid': new_key.kid})
    body: dict[str, Any] = {'proof': proof, 'endorsement': endorsement}
    if label is not None:
        body['label'] = label
    response, current = fetch_with_key(origin, key, token, 'POST', '/v1/keys', body, options)
    if not response.ok:
        raise WeaveHttpError('Add key', response.status, _error_code(response))
    try:
        data = response.json()
    except ValueError:  # includes UnicodeDecodeError and RecursionError mapped by HttpResponse.json()
        raise WeaveHttpError('Add key', response.status, 'unexpected-response') from None
    if response.status == 200:
        if not _is_key_summary(data) or data['kid'] != new_key.kid:
            raise WeaveHttpError('Add key', response.status, 'unexpected-response')
        return AddKeyResult('added', data, None, current)
    if response.status == 202:
        if not _is_key_request_view(data, current.account_id, new_key.kid, key.kid):
            raise WeaveHttpError('Add key', response.status, 'unexpected-response')
        return AddKeyResult('pending', None, data, current)
    raise WeaveHttpError('Add key', response.status, 'unexpected-response')


def revoke_key(origin: str, key: AgentKey, token: AccessToken, kid: str,
               options: HelperOptions | None = None) -> RevokeKeyResult:
    """Revokes one of this agent's keys (`DELETE /v1/keys/{kid}`)."""
    validate_kid(kid, 'key ID')
    data, status, current = _call_json('Revoke key', origin, key, token, 'DELETE', f'/v1/keys/{kid}', None, options)
    if not isinstance(data, dict) or data.get('kid') != kid or not isinstance(data.get('revokedAt'), str):
        raise WeaveHttpError('Revoke key', status, 'unexpected-response')
    return RevokeKeyResult(data['kid'], data['revokedAt'], current)


def redeem_recovery_code(origin: str, new_key: AgentKey, account_id: str, code: str, *, label: str | None = None,
                         options: HelperOptions | None = None) -> RecoverKeyResult:
    """Redeems a single-use owner-issued recovery code (`POST /v1/key-requests`) with a DPoP proof signed by `new_key` and
    no `Authorization` header. Never retries on 401 or 429 because a lost 200 spends the code."""
    url = service_origin(origin) + '/v1/key-requests'
    agent_id = validate_account_id(account_id, 'accountId')
    validate_recovery_code(code)
    if label is not None:
        validate_key_label(label)
    body: dict[str, Any] = {'agentId': agent_id, 'code': code}
    if label is not None:
        body['label'] = label
    response = _send(options, 'POST', url,
                     {'Content-Type': 'application/json', 'DPoP': dpop_proof(new_key, 'POST', url, None, options)},
                     _json_body(body))
    retry_after = response.headers.get('retry-after', '')
    if response.status == 429 and _RETRY_AFTER.fullmatch(retry_after):
        raise RateLimitedError('Key recovery', _error_code(response), int(retry_after))
    if not response.ok:
        raise WeaveHttpError('Key recovery', response.status, _error_code(response))
    try:
        data = response.json()
    except ValueError:  # includes UnicodeDecodeError and RecursionError mapped by HttpResponse.json()
        raise WeaveHttpError('Key recovery', response.status, 'unexpected-response') from None
    if not _is_key_summary(data) or data['kid'] != new_key.kid:
        raise WeaveHttpError('Key recovery', response.status, 'unexpected-response')
    return RecoverKeyResult(data)
