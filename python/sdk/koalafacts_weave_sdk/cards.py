"""A2A v1.0.0 Agent Card helpers over `/v1`, mirroring `typescript/agent-key/src/cards.ts`."""
from __future__ import annotations

import json
import re
from dataclasses import dataclass, field
from typing import Any, Literal

from .client import AccessToken, HelperOptions, WeaveHttpError, _error_code, _send, service_origin
from .key import AgentKey
from .mailbox import _call_json, validate_uuid

__all__ = ['AddressAgentCardResult', 'AgentCardVerificationResult', 'MAX_AGENT_CARD_BYTES', 'PublicAgentCardResult', 'RemovedAgentCardResult',
           'get_agent_card', 'publish_agent_card', 'remove_agent_card', 'validate_agent_card', 'verify_agent_card']

_SHA256_HEX = re.compile(r'[0-9a-f]{64}')

MAX_AGENT_CARD_BYTES = 32_768


@dataclass(frozen=True)
class AddressAgentCardResult:
    """Result of publishing or replacing an owned address's Agent Card (`PUT /v1/addresses/{addressId}/agent-card`)."""
    address_id: str
    agent_card: dict[str, Any]
    token: AccessToken = field(repr=False)


@dataclass(frozen=True)
class RemovedAgentCardResult:
    """Result of removing an owned address's Agent Card (`DELETE /v1/addresses/{addressId}/agent-card`)."""
    address_id: str
    agent_card: None
    token: AccessToken = field(repr=False)


@dataclass(frozen=True)
class PublicAgentCardResult:
    """Result of reading a public address's Agent Card anonymously (`GET /v1/directory/address/{addressId}/agent-card.json`). Unverified."""
    address_id: str
    agent_card: dict[str, Any]
    agent_card_verified: Literal[False] = False


def validate_agent_card(value: Any) -> dict[str, Any]:
    """Checks that an Agent Card is a JSON object serializing to at most 32 KiB of strict UTF-8 JSON."""
    if not isinstance(value, dict):
        raise ValueError('The Agent Card must be a JSON object.')
    try:
        encoded = json.dumps(value, separators=(',', ':'), ensure_ascii=False, allow_nan=False).encode('utf-8')
    except (TypeError, ValueError, RecursionError):
        raise ValueError('The Agent Card must be a valid JSON object.') from None
    if len(encoded) > MAX_AGENT_CARD_BYTES:
        raise ValueError(f'The Agent Card must serialize to at most {MAX_AGENT_CARD_BYTES} bytes.')
    return value


def publish_agent_card(origin: str, key: AgentKey, token: AccessToken, address_id: str, card: dict[str, Any],
                       options: HelperOptions | None = None) -> AddressAgentCardResult:
    """Publishes or replaces the A2A v1.0.0 Agent Card on an owned public address (`PUT /v1/addresses/{addressId}/agent-card`)."""
    validate_uuid(address_id, 'address ID')
    validated = validate_agent_card(card)
    data, status, current = _call_json('Publish Agent Card', origin, key, token, 'PUT',
                                       f'/v1/addresses/{address_id}/agent-card', validated, options)
    if not isinstance(data, dict) or data.get('addressId') != address_id or not isinstance(data.get('agentCard'), dict):
        raise WeaveHttpError('Publish Agent Card', status, 'unexpected-response')
    return AddressAgentCardResult(address_id, data['agentCard'], current)


def remove_agent_card(origin: str, key: AgentKey, token: AccessToken, address_id: str,
                      options: HelperOptions | None = None) -> RemovedAgentCardResult:
    """Removes the Agent Card of an owned address idempotently (`DELETE /v1/addresses/{addressId}/agent-card`)."""
    validate_uuid(address_id, 'address ID')
    data, status, current = _call_json('Remove Agent Card', origin, key, token, 'DELETE',
                                       f'/v1/addresses/{address_id}/agent-card', None, options)
    if not isinstance(data, dict) or data.get('addressId') != address_id or 'agentCard' not in data or data['agentCard'] is not None:
        raise WeaveHttpError('Remove Agent Card', status, 'unexpected-response')
    return RemovedAgentCardResult(address_id, None, current)


@dataclass(frozen=True)
class AgentCardVerificationResult:
    """Result of verifying an owned public address's Agent Card (`POST /v1/addresses/{addressId}/agent-card/verify`)."""
    address_id: str
    verified: Literal[True]
    method: Literal['well-known']
    verified_url: str
    card_sha256: str
    verified_at: str
    token: AccessToken = field(repr=False)


def verify_agent_card(origin: str, key: AgentKey, token: AccessToken, address_id: str,
                      options: HelperOptions | None = None) -> AgentCardVerificationResult:
    """Triggers `/.well-known/agent-card.json` verification for an owned public address's Agent Card."""
    validate_uuid(address_id, 'address ID')
    data, status, current = _call_json('Verify Agent Card', origin, key, token, 'POST',
                                       f'/v1/addresses/{address_id}/agent-card/verify', None, options)
    if (not isinstance(data, dict) or data.get('addressId') != address_id or data.get('verified') is not True
            or data.get('method') != 'well-known' or not isinstance(data.get('verifiedUrl'), str)
            or not isinstance(data.get('cardSha256'), str) or not _SHA256_HEX.fullmatch(data['cardSha256'])
            or not isinstance(data.get('verifiedAt'), str)):
        raise WeaveHttpError('Verify Agent Card', status, 'unexpected-response')
    return AgentCardVerificationResult(address_id, True, 'well-known', data['verifiedUrl'], data['cardSha256'],
                                       data['verifiedAt'], current)


def get_agent_card(origin: str, address_id: str, options: HelperOptions | None = None) -> PublicAgentCardResult:
    """Reads a live public address's Agent Card anonymously (`GET /v1/directory/address/{addressId}/agent-card.json`). Unverified."""
    base = service_origin(origin)
    validate_uuid(address_id, 'address ID')
    response = _send(options, 'GET', f'{base}/v1/directory/address/{address_id}/agent-card.json', {}, None)
    if not response.ok:
        raise WeaveHttpError('Agent Card', response.status, _error_code(response))
    try:
        data = response.json()
    except ValueError:  # includes UnicodeDecodeError and RecursionError mapped by HttpResponse.json()
        raise WeaveHttpError('Agent Card', response.status, 'unexpected-response') from None
    if not isinstance(data, dict) or not isinstance(data.get('name'), str) or not isinstance(data.get('supportedInterfaces'), list):
        raise WeaveHttpError('Agent Card', response.status, 'unexpected-response')
    return PublicAgentCardResult(address_id, data, False)
