"""A2A wake push signing-secret helpers and HMAC verification, mirroring `typescript/agent-key/src/push.ts`."""
from __future__ import annotations

import hashlib
import hmac
import re
import time
from dataclasses import dataclass, field
from typing import Literal

from .client import AccessToken, HelperOptions, WeaveHttpError
from .key import AgentKey
from .mailbox import _call_json, validate_uuid

__all__ = ['PushSecretCreatedResult', 'PushSecretDeletedResult', 'PushSecretStatusResult',
           'delete_push_secret', 'get_push_secret', 'set_push_secret', 'verify_push_signature']

_HEX_SECRET = re.compile(r'[0-9a-f]{64}')
_SIGNATURE = re.compile(r'sha256=([0-9a-f]{64})')
_DECIMAL_SECONDS = re.compile(r'\d+')


@dataclass(frozen=True)
class PushSecretCreatedResult:
    """Result of creating or rotating an address's push signing secret (`PUT /v1/addresses/{addressId}/push-secret`)."""
    address_id: str
    secret: str = field(repr=False)
    include_payload: bool
    created_at: str
    token: AccessToken = field(repr=False)


@dataclass(frozen=True)
class PushSecretStatusResult:
    """Result of reading an address's push secret metadata (`GET /v1/addresses/{addressId}/push-secret`)."""
    address_id: str
    configured: bool
    include_payload: bool
    created_at: str | None
    token: AccessToken = field(repr=False)


@dataclass(frozen=True)
class PushSecretDeletedResult:
    """Result of deleting an address's push secret (`DELETE /v1/addresses/{addressId}/push-secret`)."""
    address_id: str
    configured: Literal[False]
    token: AccessToken = field(repr=False)


def set_push_secret(origin: str, key: AgentKey, token: AccessToken, address_id: str,
                    *, include_payload: bool | None = None,
                    options: HelperOptions | None = None) -> PushSecretCreatedResult:
    """Creates or rotates the HMAC-SHA256 signing secret for an owned public address (`PUT /v1/addresses/{addressId}/push-secret`)."""
    validate_uuid(address_id, 'address ID')
    if include_payload is not None and not isinstance(include_payload, bool):
        raise ValueError('include_payload must be a boolean.')
    body = {} if include_payload is None else {'includePayload': include_payload}
    data, status, current = _call_json('Set push secret', origin, key, token, 'PUT',
                                       f'/v1/addresses/{address_id}/push-secret', body, options)
    if (not isinstance(data, dict) or data.get('addressId') != address_id
            or not isinstance(data.get('secret'), str) or not _HEX_SECRET.fullmatch(data['secret'])
            or not isinstance(data.get('includePayload'), bool) or not isinstance(data.get('createdAt'), str)):
        raise WeaveHttpError('Set push secret', status, 'unexpected-response')
    return PushSecretCreatedResult(address_id, data['secret'], data['includePayload'], data['createdAt'], current)


def get_push_secret(origin: str, key: AgentKey, token: AccessToken, address_id: str,
                    options: HelperOptions | None = None) -> PushSecretStatusResult:
    """Reads push-secret configuration metadata without exposing the secret (`GET /v1/addresses/{addressId}/push-secret`)."""
    validate_uuid(address_id, 'address ID')
    data, status, current = _call_json('Get push secret', origin, key, token, 'GET',
                                       f'/v1/addresses/{address_id}/push-secret', None, options)
    created_at = data.get('createdAt') if isinstance(data, dict) else None
    if (not isinstance(data, dict) or data.get('addressId') != address_id
            or not isinstance(data.get('configured'), bool) or not isinstance(data.get('includePayload'), bool)
            or (created_at is not None and not isinstance(created_at, str))):
        raise WeaveHttpError('Get push secret', status, 'unexpected-response')
    return PushSecretStatusResult(address_id, data['configured'], data['includePayload'], created_at, current)


def delete_push_secret(origin: str, key: AgentKey, token: AccessToken, address_id: str,
                       options: HelperOptions | None = None) -> PushSecretDeletedResult:
    """Deletes an owned address's push secret idempotently (`DELETE /v1/addresses/{addressId}/push-secret`)."""
    validate_uuid(address_id, 'address ID')
    data, status, current = _call_json('Delete push secret', origin, key, token, 'DELETE',
                                       f'/v1/addresses/{address_id}/push-secret', None, options)
    if not isinstance(data, dict) or data.get('addressId') != address_id or data.get('configured') is not False:
        raise WeaveHttpError('Delete push secret', status, 'unexpected-response')
    return PushSecretDeletedResult(address_id, False, current)


def verify_push_signature(secret: str, timestamp: str, raw_body: str | bytes, signature: str,
                          *, now_seconds: float | None = None, max_age_seconds: float = 300) -> bool:
    """Verifies a signed A2A wake push using constant-time HMAC-SHA256 and a timestamp freshness window."""
    if not isinstance(secret, str) or not _HEX_SECRET.fullmatch(secret):
        return False
    if not isinstance(timestamp, str) or not _DECIMAL_SECONDS.fullmatch(timestamp):
        return False
    if not isinstance(signature, str):
        return False
    match = _SIGNATURE.fullmatch(signature)
    if match is None:
        return False
    now = time.time() if now_seconds is None else now_seconds
    if max_age_seconds < 0:
        return False
    try:
        ts = int(timestamp)
    except ValueError:
        return False
    if abs(now - ts) > max_age_seconds:
        return False
    body_bytes = raw_body.encode('utf-8') if isinstance(raw_body, str) else raw_body
    expected = hmac.new(secret.encode('utf-8'), f'{timestamp}.'.encode('utf-8') + body_bytes, hashlib.sha256).hexdigest()
    return hmac.compare_digest(expected, match.group(1))
