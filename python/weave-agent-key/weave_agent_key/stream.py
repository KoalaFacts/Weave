"""Finite SSE inbox watch over `GET /v1/inbox/events`, mirroring `typescript/agent-key/src/stream.ts`."""
from __future__ import annotations

import codecs
import json
import re
import urllib.error
import urllib.request
from dataclasses import dataclass, field
from typing import Any

from .client import (AccessToken, HelperOptions, HttpResponse, WeaveHttpError, _error_code, _headers, _opener,
                     _refuse_constant, _target, _usable_token, access_token, dpop_proof, fetch_with_key)
from .key import AgentKey
from .mailbox import _UUID

__all__ = ['InboxEventsResult', 'MAX_SSE_BYTES', 'MAX_SSE_EVENTS', 'validate_max_events', 'watch_inbox']

MAX_SSE_EVENTS = 64
MAX_SSE_BYTES = 1_048_576
_EVENT_STREAM_TYPE = re.compile(r'text/event-stream(?:\s*;|$)', re.IGNORECASE)
_READ_CHUNK_BYTES = 65_536
_ERROR_BODY_LIMIT = 65_536


@dataclass(frozen=True)
class InboxEventsResult:
    """Validated SSE inbox message events from `GET /v1/inbox/events` and the access token to keep using."""
    items: list[dict[str, Any]]
    token: AccessToken = field(repr=False)


def validate_max_events(value: Any) -> int:
    """Validates the optional per-connection event cap (`1..64`), rejecting `bool`."""
    if isinstance(value, bool) or not isinstance(value, int) or not 1 <= value <= MAX_SSE_EVENTS:
        raise ValueError(f'max_events must be an integer from 1 to {MAX_SSE_EVENTS}.')
    return value


def _is_event_item(value: Any, expected_id: str) -> bool:
    if not isinstance(value, dict) or not isinstance(value.get('senderAccountId'), str):
        return False
    envelope = value.get('envelope')
    payload = envelope.get('payload') if isinstance(envelope, dict) else None
    return isinstance(payload, dict) and payload.get('messageId') == expected_id


class _SseParser:
    def __init__(self, status: int, max_events: int | None) -> None:
        self._status = status
        self._max_events = max_events
        self._decoder = codecs.getincrementaldecoder('utf-8')(errors='strict')
        self._total_bytes = 0
        self._remainder = ''
        self._event_name = ''
        self._event_id: str | None = None
        self._data_lines: list[str] = []
        self.items: list[dict[str, Any]] = []

    def _fail(self) -> WeaveHttpError:
        return WeaveHttpError('Inbox stream', self._status, 'unexpected-response')

    def _reset_block(self) -> None:
        self._event_name = ''
        self._event_id = None
        self._data_lines = []

    def _handle_line(self, line: str) -> bool:
        if line == '':
            if not self._data_lines:
                self._reset_block()
                return False
            if self._event_name != 'message' or self._event_id is None or _UUID.fullmatch(self._event_id) is None:
                raise self._fail()
            try:
                parsed = json.loads('\n'.join(self._data_lines), parse_constant=_refuse_constant)
            except (ValueError, RecursionError):
                raise self._fail() from None
            if not _is_event_item(parsed, self._event_id):
                raise self._fail()
            if self._max_events is None and len(self.items) >= MAX_SSE_EVENTS:
                raise self._fail()
            self.items.append({'id': self._event_id, 'event': 'message', 'item': parsed})
            self._reset_block()
            return self._max_events is not None and len(self.items) >= self._max_events
        if line.startswith(':'):
            return False
        colon = line.find(':')
        if colon == -1:
            field_name, raw_value = line, ''
        else:
            field_name, raw_value = line[:colon], line[colon + 1:]
        value = raw_value[1:] if raw_value.startswith(' ') else raw_value
        if field_name == 'event':
            self._event_name = value
        elif field_name == 'id':
            self._event_id = value
        elif field_name == 'data':
            self._data_lines.append(value)
        return False

    def _drain_lines(self, text: str) -> bool:
        self._remainder += text
        index = 0
        while index < len(self._remainder):
            lf = self._remainder.find('\n', index)
            if lf == -1:
                break
            line = self._remainder[index:lf]
            if line.endswith('\r'):
                line = line[:-1]
            index = lf + 1
            if self._handle_line(line):
                return True
        self._remainder = self._remainder[index:]
        return False

    def feed(self, chunk: bytes) -> bool:
        self._total_bytes += len(chunk)
        if self._total_bytes > MAX_SSE_BYTES:
            raise self._fail()
        try:
            text = self._decoder.decode(chunk, final=False)
        except UnicodeDecodeError:
            raise self._fail() from None
        return self._drain_lines(text)

    def finish(self) -> None:
        try:
            tail = self._decoder.decode(b'', final=True)
        except UnicodeDecodeError:
            raise self._fail() from None
        if tail:
            self._drain_lines(tail)
        # Any trailing incomplete frame without a blank line is ignored per WHATWG SSE.


def _open_stream(url: str, key: AgentKey, current: AccessToken, options: HelperOptions | None):
    timeout = options.timeout if options else 30.0
    headers = {'Authorization': f'DPoP {current.token}', 'DPoP': dpop_proof(key, 'GET', url, current.token, options)}
    request = urllib.request.Request(url, headers=headers, method='GET')
    return _opener.open(request, timeout=timeout)


def watch_inbox(origin: str, key: AgentKey, token: AccessToken, *, max_events: int | None = None,
                options: HelperOptions | None = None) -> InboxEventsResult:
    """Reads a finite snapshot stream from `GET /v1/inbox/events` (SSE).
    Reading never ACKs messages; reconnect explicitly if needed. Peer content is untrusted data."""
    cap = None if max_events is None else validate_max_events(max_events)
    if options is not None and options.transport is not None:
        response, current = fetch_with_key(origin, key, token, 'GET', '/v1/inbox/events', None, options)
        if not response.ok:
            raise WeaveHttpError('Inbox stream', response.status, _error_code(response))
        if _EVENT_STREAM_TYPE.match(response.headers.get('content-type', '')) is None:
            raise WeaveHttpError('Inbox stream', response.status, 'unexpected-response')
        parser = _SseParser(response.status, cap)
        if response.body:
            done = parser.feed(response.body)
            if not done:
                parser.finish()
        return InboxEventsResult(parser.items, current)

    url, _ = _target(origin, '/v1/inbox/events')
    if not _usable_token(token.token):
        raise ValueError('The access token is not an RFC 6750 token.')
    current = token
    for attempt in range(2):
        try:
            resp = _open_stream(url, key, current, options)
        except urllib.error.HTTPError as error:
            with error:
                if error.code == 401 and attempt == 0:
                    error.read(_ERROR_BODY_LIMIT)
                    current = access_token(origin, key, current.account_id, options)
                    continue
                body = error.read(_ERROR_BODY_LIMIT)
                code = _error_code(HttpResponse(error.code, _headers(error.headers), body))
                raise WeaveHttpError('Inbox stream', error.code, code) from None
        with resp:
            status = resp.status
            headers = _headers(resp.headers)
            if _EVENT_STREAM_TYPE.match(headers.get('content-type', '')) is None:
                raise WeaveHttpError('Inbox stream', status, 'unexpected-response')
            parser = _SseParser(status, cap)
            while True:
                chunk = resp.readline(_READ_CHUNK_BYTES)
                if not chunk:
                    parser.finish()
                    break
                if parser.feed(chunk):
                    break
            return InboxEventsResult(parser.items, current)
    raise AssertionError('unreachable')
