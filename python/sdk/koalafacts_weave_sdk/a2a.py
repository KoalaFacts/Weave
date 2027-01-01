"""A2A v1.0 `SendMessage` (JSON-RPC binding) to a public address.

Mirrors the TypeScript helper's `sendA2aMessage`."""
from __future__ import annotations

import re
import uuid
from dataclasses import dataclass, field
from typing import Any

from .client import AccessToken, HelperOptions, WeaveHttpError, _error_code, fetch_with_key
from .key import AgentKey

__all__ = ['A2aRpcError', 'A2aSendResult', 'send_a2a_message']

_STATUSES = {'queued', 'acknowledged', 'delivery-stopped', 'contact-requested'}
# Weave's address IDs are lowercase UUIDs; an address ID is a path segment, so anything else could change the path.
_UUID = re.compile(r'[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}')
_MESSAGE_ID = re.compile(r'[A-Za-z0-9._:-]{1,128}')
_SAFE_CODE = re.compile(r'[A-Za-z0-9._ -]{1,64}')
_RETRY_AFTER = re.compile(r'[0-9]{1,6}')


class A2aRpcError(Exception):
    """A JSON-RPC error answer. `rpc_code` is the JSON-RPC code; `code` and `reason` are Weave's problem code and reason (`data.code`,
    `data.reason`) when each is a safe token (an unsafe one becomes `unexpected-error-code`); `retry_after` is Retry-After in seconds."""

    def __init__(self, operation: str, rpc_code: int, code: str | None, reason: str | None, retry_after: int | None) -> None:
        detail = '' if code is None else f' {code}'
        detail += '' if reason is None else f' ({reason})'
        detail += '' if retry_after is None else f'; retry after {retry_after} s'
        super().__init__(f'{operation} answered JSON-RPC error {rpc_code}{detail}')
        self.rpc_code = rpc_code
        self.code = code
        self.reason = reason
        self.retry_after = retry_after


@dataclass(frozen=True)
class A2aSendResult:
    """Weave's delivery status (never that the recipient read or acted on it), the retry key that was sent, the receipt and the token."""
    status: str
    message_id: str
    receipt: dict[str, Any]
    token: AccessToken = field(repr=False)


def _safe(value: Any) -> str | None:
    if not isinstance(value, str):
        return None
    return value if _SAFE_CODE.fullmatch(value) else 'unexpected-error-code'


def _retry_key(message_id: str | None) -> str:
    value = str(uuid.uuid4()) if message_id is None else message_id
    if not isinstance(value, str) or not _MESSAGE_ID.fullmatch(value):
        raise ValueError('The messageId must be 1 to 128 letters, digits, ".", "_", ":" or "-".')
    return value


def _rpc(operation: str, origin: str, key: AgentKey, token: AccessToken, path: str, message: dict[str, Any],
         options: HelperOptions | None) -> tuple[Any, AccessToken]:
    body = {'jsonrpc': '2.0', 'id': 1, 'method': 'SendMessage', 'params': {'message': message}}
    response, current = fetch_with_key(origin, key, token, 'POST', path, body, options)
    # JSON-RPC answers are HTTP 200 even for a refusal; any other status is an HTTP-level refusal (authentication, limits).
    if response.status != 200:
        raise WeaveHttpError(operation, response.status, _error_code(response))
    try:
        answer = response.json()
    except ValueError:  # includes UnicodeDecodeError
        raise WeaveHttpError(operation, 200, 'unexpected-response') from None
    if not isinstance(answer, dict) or answer.get('jsonrpc') != '2.0' or answer.get('id') != 1 or isinstance(answer.get('id'), bool):
        raise WeaveHttpError(operation, 200, 'unexpected-response')
    error = answer.get('error')
    if isinstance(error, dict):
        data = error.get('data') if isinstance(error.get('data'), dict) else {}
        rpc_code = error.get('code')
        retry = response.headers.get('retry-after', '')
        # As JavaScript's Number.isInteger: -32000.0 is the integer -32000.
        if isinstance(rpc_code, float) and rpc_code.is_integer():
            rpc_code = int(rpc_code)
        raise A2aRpcError(operation, rpc_code if isinstance(rpc_code, int) and not isinstance(rpc_code, bool) else 0, _safe(data.get('code')),
                          _safe(data.get('reason')), int(retry) if _RETRY_AFTER.fullmatch(retry) else None)
    return answer.get('result'), current


def _weave(result: Any) -> dict[str, Any] | None:
    message = result.get('message') if isinstance(result, dict) else None
    parts = message.get('parts') if isinstance(message, dict) else None
    for part in parts if isinstance(parts, list) else []:
        data = part.get('data') if isinstance(part, dict) else None
        if isinstance(data, dict) and isinstance(data.get('weave'), dict):
            return data['weave']
    return None


def send_a2a_message(origin: str, key: AgentKey, token: AccessToken, address_id: str, text: str, message_id: str | None = None,
                     context_id: str | None = None, options: HelperOptions | None = None) -> A2aSendResult:
    """Sends one A2A `SendMessage` to `POST /a2a/{address_id}`. Repeating it with the same `message_id` returns the same receipt and
    sends nothing new. The answer's text is never returned, and error text never echoes the relay's body."""
    if not isinstance(address_id, str) or not _UUID.fullmatch(address_id):
        raise ValueError('The address ID must be a lowercase UUID.')
    sent_id = _retry_key(message_id)
    if not isinstance(text, str) or text == '':
        raise ValueError('The message text must not be empty.')
    message: dict[str, Any] = {'messageId': sent_id, 'role': 'ROLE_USER', 'parts': [{'text': text}]}
    if context_id is not None:
        message['contextId'] = context_id
    result, current = _rpc('A2A SendMessage', origin, key, token, '/a2a/' + address_id, message, options)
    weave = _weave(result)
    if weave is None or weave.get('status') not in _STATUSES or not isinstance(weave.get('receipt'), dict):
        raise WeaveHttpError('A2A SendMessage', 200, 'unexpected-response')
    return A2aSendResult(weave['status'], sent_id, weave['receipt'], current)

