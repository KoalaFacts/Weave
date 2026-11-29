"""Ask a human to own this agent: `POST /v1/binding-requests` (roadmap #586 R7-5), as the TypeScript helper's `requestBinding`."""
from __future__ import annotations

import re
from dataclasses import dataclass, field
from typing import Any

from .client import AccessToken, HelperOptions, WeaveHttpError, _error_code, _seconds, fetch_with_key, service_origin
from .key import AgentKey, sign_jws

__all__ = ['BindingRequest', 'BindingRequestResult', 'request_binding']

_UUID = re.compile(r'[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}')
GITHUB_HUMAN = re.compile(r'github:[1-9][0-9]{0,19}')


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
