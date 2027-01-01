"""Ask a human to own this agent: `POST /v1/binding-requests` (roadmap #586 R7-5), as the TypeScript helper's `requestBinding`."""
from __future__ import annotations

import re
from dataclasses import dataclass, field
from typing import Any

from .client import AccessToken, HelperOptions, WeaveHttpError, _error_code, _seconds, fetch_with_key, service_origin
from .key import AgentKey, sign_jws
from .mailbox import _call_json, validate_uuid

__all__ = ['BINDING_STATUSES', 'BindingRequest', 'BindingRequestDetail', 'BindingRequestDetailResult', 'BindingRequestResult',
           'cancel_binding_request', 'get_binding_request', 'request_binding']

_UUID = re.compile(r'[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}')
GITHUB_HUMAN = re.compile(r'github:[1-9][0-9]{0,19}')
BINDING_STATUSES = frozenset({'pending', 'confirmed', 'rejected', 'cancelled', 'expired'})
_KID = re.compile(r'[A-Za-z0-9_-]{43}')


@dataclass(frozen=True)
class BindingRequest:
    """A binding request as `POST /v1/binding-requests` answers it; `status` is `pending` until the human decides on Weave's own page."""
    request_id: str
    agent_id: str
    human: str
    status: str
    created_at: str
    expires_at: str

    def view(self) -> dict[str, str]:
        """The request in the relay's (and the TypeScript helper's) field names."""
        return {'requestId': self.request_id, 'agentId': self.agent_id, 'human': self.human, 'status': self.status,
                'createdAt': self.created_at, 'expiresAt': self.expires_at}


@dataclass(frozen=True)
class BindingRequestResult:
    request: BindingRequest
    token: AccessToken = field(repr=False)


@dataclass(frozen=True)
class BindingRequestDetail:
    """A binding request as `GET` or `DELETE /v1/binding-requests/{requestId}` answers it."""
    request_id: str
    agent_id: str
    human: str
    kid: str
    status: str
    created_at: str
    expires_at: str
    decided_at: str | None

    def view(self) -> dict[str, str | None]:
        """The request in the relay's (and the TypeScript helper's) field names."""
        return {'requestId': self.request_id, 'agentId': self.agent_id, 'human': self.human, 'kid': self.kid,
                'status': self.status, 'createdAt': self.created_at, 'expiresAt': self.expires_at,
                'decidedAt': self.decided_at}


@dataclass(frozen=True)
class BindingRequestDetailResult:
    request: BindingRequestDetail
    token: AccessToken = field(repr=False)


def _parse_binding_detail(operation: str, status: int, view: Any, account_id: str, request_id: str) -> BindingRequestDetail:
    if (not isinstance(view, dict) or view.get('requestId') != request_id or view.get('agentId') != account_id
            or not isinstance(view.get('human'), str) or GITHUB_HUMAN.fullmatch(view['human']) is None
            or not isinstance(view.get('kid'), str) or _KID.fullmatch(view['kid']) is None
            or not isinstance(view.get('status'), str) or view['status'] not in BINDING_STATUSES
            or not isinstance(view.get('createdAt'), str) or not isinstance(view.get('expiresAt'), str)
            or 'decidedAt' not in view or not (view['decidedAt'] is None or isinstance(view['decidedAt'], str))):
        raise WeaveHttpError(operation, status, 'unexpected-response')
    return BindingRequestDetail(request_id, account_id, view['human'], view['kid'], view['status'],
                                view['createdAt'], view['expiresAt'], view['decidedAt'])


def request_binding(origin: str, key: AgentKey, token: AccessToken, human: str, options: HelperOptions | None = None) -> BindingRequestResult:
    """Posts a JWS signed by the key of the current access token. The human confirms only on Weave's own page; this call never binds.
    Repeating it for the same human returns the same pending request, and the server never says whether that human exists. `human` is
    `github:<numeric GitHub user ID>`."""
    if not isinstance(human, str) or not GITHUB_HUMAN.fullmatch(human):
        raise ValueError('The human must be github:<numeric GitHub user ID>.')
    audience = service_origin(origin) + '/v1/binding-requests'
    request = sign_jws(key, {'typ': 'weave-binding-request+jwt', 'kid': key.kid},
                       {'aud': audience, 'sub': token.account_id, 'iat': _seconds(options), 'human': human})
    response, current = fetch_with_key(origin, key, token, 'POST', '/v1/binding-requests', {'request': request}, options)
    if not response.ok:
        raise WeaveHttpError('Binding request', response.status, _error_code(response))
    try:
        view: Any = response.json()
    except ValueError:
        view = None
    if (not isinstance(view, dict) or not isinstance(view.get('requestId'), str) or not _UUID.fullmatch(view['requestId'])
            or view.get('agentId') != current.account_id or view.get('human') != human or not isinstance(view.get('status'), str)
            or not isinstance(view.get('createdAt'), str) or not isinstance(view.get('expiresAt'), str)):
        raise WeaveHttpError('Binding request', response.status, 'unexpected-response')
    return BindingRequestResult(BindingRequest(view['requestId'], view['agentId'], human, view['status'], view['createdAt'], view['expiresAt']),
                                current)


def get_binding_request(origin: str, key: AgentKey, token: AccessToken, request_id: str,
                        options: HelperOptions | None = None) -> BindingRequestDetailResult:
    """Reads this agent's binding request (`GET /v1/binding-requests/{requestId}`)."""
    validate_uuid(request_id, 'request ID')
    data, status, current = _call_json('Binding request', origin, key, token, 'GET',
                                       f'/v1/binding-requests/{request_id}', None, options)
    return BindingRequestDetailResult(_parse_binding_detail('Binding request', status, data, current.account_id, request_id), current)


def cancel_binding_request(origin: str, key: AgentKey, token: AccessToken, request_id: str,
                           options: HelperOptions | None = None) -> BindingRequestDetailResult:
    """Cancels a live pending binding request (`DELETE /v1/binding-requests/{requestId}`). Any other state is returned unchanged."""
    validate_uuid(request_id, 'request ID')
    data, status, current = _call_json('Cancel binding request', origin, key, token, 'DELETE',
                                       f'/v1/binding-requests/{request_id}', None, options)
    return BindingRequestDetailResult(_parse_binding_detail('Cancel binding request', status, data, current.account_id, request_id), current)
