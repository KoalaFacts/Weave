"""Opt-in multi-host federation helpers (`weave-federation-v1`): canonical addressing and Ed25519 JWS signing/verification."""
from __future__ import annotations

import base64
import hashlib
import json
import os
import re
import time
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any, Mapping
from urllib.parse import urlsplit

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey

from .client import (_SAFE_CODE, _UNSAFE_CODE, AccessToken, HelperOptions, WeaveHttpError,
                     _error_code, fetch_with_key)
from .key import AgentKey, _from_base64url, _json, base64url, sign_jws

__all__ = ['FederatedAddress', 'FederatedSendResult', 'FederationClaims', 'FederationError',
           'canonical_relay_origin', 'parse_federated_address',
           'send_federated_message', 'sign_federation_request', 'verify_federation_request']

_UUID_RE = re.compile(r'^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')
_DNS_LABEL_RE = re.compile(r'^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$')
_NONCE_RE = re.compile(r'^[A-Za-z0-9._:-]{16,128}$')
_SHA256_RE = re.compile(r'^[0-9a-f]{64}$')
_CONTROL_RE = re.compile(r'[\x00-\x20\x7f-\x9f\\]')
_HEADER_TYPE = 'weave-federation+jwt'
_REQUIRED_HEADER_KEYS = ['alg', 'kid', 'typ']
_REQUIRED_CLAIM_KEYS = ['aud', 'bodySha256', 'iat', 'iss', 'nonce', 'recipient', 'sender']
_MAX_SKEW_SECONDS = 300
_MAX_JWS_LENGTH = 4096
_MAX_ADDRESS_LENGTH = 128


class FederationError(Exception):
    """Raised when a federated address, origin, or request signature fails validation."""


@dataclass(frozen=True)
class FederatedAddress:
    address_id: str
    host: str
    origin: str
    canonical: str


@dataclass(frozen=True)
class FederationClaims:
    iss: str
    aud: str
    iat: int
    nonce: str
    sender: str
    recipient: str
    body_sha256: str


def _is_disallowed_hostname(hostname: str) -> bool:
    if not hostname or len(hostname) > 253 or hostname.endswith('.') or '.' not in hostname:
        return True
    if hostname.startswith('[') or re.fullmatch(r'[0-9.]+', hostname):
        return True
    if hostname == 'localhost' or hostname.endswith(('.localhost', '.local', '.internal')):
        return True
    return not all(_DNS_LABEL_RE.fullmatch(label) for label in hostname.split('.'))


def canonical_relay_origin(value: str) -> str:
    """Validates and normalizes an external HTTPS relay origin (SSRF-safe)."""
    if not isinstance(value, str) or not value or len(value) > 255 \
            or _CONTROL_RE.search(value) or not value.startswith('https://'):
        raise FederationError('Relay origin must be a canonical https:// origin.')
    raw_body = value[len('https://'):]
    authority = raw_body[:-1] if raw_body.endswith('/') else raw_body
    if not authority or any(ch in authority for ch in '/?#@'):
        raise FederationError('Relay origin must not contain userinfo, path, query, or fragment.')
    port_text = ''
    host_text = authority
    if ':' in authority:
        colon = authority.rfind(':')
        if authority.find(':') != colon:
            raise FederationError('Relay origin host must be a DNS name.')
        host_text, port_text = authority[:colon], authority[colon + 1:]
        if not re.fullmatch(r'[1-9]\d{0,4}', port_text):
            raise FederationError('Relay origin port is invalid.')
        port = int(port_text)
        if port < 1 or port > 65535 or port == 443:
            raise FederationError('Relay origin port must be non-default (1-65535, excluding 443).')
    hostname = host_text.lower()
    if _is_disallowed_hostname(hostname):
        raise FederationError('Relay origin hostname is not permitted.')
    normalized = f'https://{hostname}:{port_text}' if port_text else f'https://{hostname}'
    parsed = urlsplit(normalized)
    if parsed.scheme != 'https' or f'{parsed.scheme}://{parsed.netloc}' != normalized or parsed.path or parsed.query or parsed.fragment:
        raise FederationError('Relay origin is invalid.')
    return normalized


def parse_federated_address(value: str) -> FederatedAddress:
    """Parses a canonical `<addressId>@<host>` federated address (max 128 chars)."""
    if not isinstance(value, str) or not value or len(value) > _MAX_ADDRESS_LENGTH:
        raise FederationError('Federated address must be a canonical <addressId>@<host> string up to 128 characters.')
    parts = value.split('@')
    if len(parts) != 2:
        raise FederationError('Federated address must contain exactly one @ separator.')
    address_id, host = parts
    if not _UUID_RE.fullmatch(address_id):
        raise FederationError('Federated address ID must be a lowercase UUID.')
    origin = canonical_relay_origin(f'https://{host}')
    if origin != f'https://{host}':
        raise FederationError('Federated address host must be canonical lowercase.')
    return FederatedAddress(address_id=address_id, host=host, origin=origin, canonical=f'{address_id}@{host}')


def _sha256_hex(body: str | bytes) -> str:
    data = body.encode('utf-8') if isinstance(body, str) else body
    return hashlib.sha256(data).hexdigest()


def sign_federation_request(
    key: AgentKey,
    *,
    issuer_origin: str,
    audience_origin: str,
    sender_address_id: str,
    recipient_address_id: str,
    body: str | bytes,
    kid: str | None = None,
    iat: int | None = None,
    nonce: str | None = None,
) -> str:
    """Signs a `weave-federation-v1` request body as a compact EdDSA JWS."""
    iss = canonical_relay_origin(issuer_origin)
    aud = canonical_relay_origin(audience_origin)
    if iss == aud:
        raise FederationError('Federation issuer and audience origins must differ.')
    if not _UUID_RE.fullmatch(sender_address_id) or not _UUID_RE.fullmatch(recipient_address_id):
        raise FederationError('Sender and recipient address IDs must be lowercase UUIDs.')
    sender = parse_federated_address(f'{sender_address_id}@{iss[len("https://"):]}').canonical
    recipient = parse_federated_address(f'{recipient_address_id}@{aud[len("https://"):]}').canonical
    effective_kid = key.kid if kid is None else kid
    if not isinstance(effective_kid, str) or not effective_kid or len(effective_kid) > 128:
        raise FederationError('Signing key ID is invalid.')
    effective_iat = int(time.time()) if iat is None else iat
    if type(effective_iat) is not int:
        raise FederationError('Federation iat must be an integer Unix timestamp.')
    effective_nonce = os.urandom(16).hex() if nonce is None else nonce
    if not isinstance(effective_nonce, str) or not _NONCE_RE.fullmatch(effective_nonce):
        raise FederationError('Federation nonce must be 16-128 characters of [A-Za-z0-9._:-].')
    payload = {
        'iss': iss,
        'aud': aud,
        'iat': effective_iat,
        'nonce': effective_nonce,
        'sender': sender,
        'recipient': recipient,
        'bodySha256': _sha256_hex(body),
    }
    return sign_jws(key, {'typ': _HEADER_TYPE, 'kid': effective_kid}, payload)


def _parse_json_object(raw: bytes) -> dict[str, Any]:
    try:
        value = json.loads(raw.decode('utf-8'))
    except (UnicodeDecodeError, ValueError):
        raise FederationError('Federation signature JSON is malformed.') from None
    if not isinstance(value, dict):
        raise FederationError('Federation signature section must be a JSON object.')
    return value


def verify_federation_request(
    token: str,
    public_jwk: Mapping[str, str],
    *,
    expected_audience: str,
    body: str | bytes,
    now: int | None = None,
    max_skew_seconds: int = _MAX_SKEW_SECONDS,
) -> FederationClaims:
    """Verifies a compact `weave-federation+jwt` JWS against an Ed25519 public JWK and body bytes."""
    if not isinstance(token, str) or len(token) > _MAX_JWS_LENGTH:
        raise FederationError('Federation signature is missing or too large.')
    parts = token.split('.')
    if len(parts) != 3:
        raise FederationError('Federation signature must be a compact JWS.')
    header_bytes = _from_base64url(parts[0])
    payload_bytes = _from_base64url(parts[1])
    sig_bytes = _from_base64url(parts[2])
    if header_bytes is None or payload_bytes is None or sig_bytes is None or len(sig_bytes) != 64:
        raise FederationError('Federation signature encoding is invalid.')
    header = _parse_json_object(header_bytes)
    if sorted(header) != _REQUIRED_HEADER_KEYS or header.get('alg') != 'EdDSA' or header.get('typ') != _HEADER_TYPE \
            or not isinstance(header.get('kid'), str) or not header['kid'] or len(header['kid']) > 128:
        raise FederationError('Federation signature header is invalid.')
    claims = _parse_json_object(payload_bytes)
    if sorted(claims) != _REQUIRED_CLAIM_KEYS:
        raise FederationError('Federation signature claims are invalid.')
    expected_aud = canonical_relay_origin(expected_audience)
    iss = canonical_relay_origin(claims['iss']) if isinstance(claims.get('iss'), str) else ''
    aud = canonical_relay_origin(claims['aud']) if isinstance(claims.get('aud'), str) else ''
    if not iss or aud != expected_aud or iss == aud:
        raise FederationError('Federation issuer or audience does not match.')
    iat = claims.get('iat')
    if type(iat) is not int:
        raise FederationError('Federation iat is invalid.')
    current = int(time.time()) if now is None else now
    if abs(current - iat) > max_skew_seconds:
        raise FederationError('Federation signature timestamp is outside the allowed skew window.')
    nonce = claims.get('nonce')
    if not isinstance(nonce, str) or not _NONCE_RE.fullmatch(nonce):
        raise FederationError('Federation nonce is invalid.')
    if not isinstance(claims.get('sender'), str) or not isinstance(claims.get('recipient'), str):
        raise FederationError('Federation sender or recipient is invalid.')
    sender = parse_federated_address(claims['sender'])
    recipient = parse_federated_address(claims['recipient'])
    if sender.origin != iss or recipient.origin != aud:
        raise FederationError('Federation address origin mismatch.')
    body_sha256 = claims.get('bodySha256')
    if not isinstance(body_sha256, str) or not _SHA256_RE.fullmatch(body_sha256):
        raise FederationError('Federation bodySha256 is invalid.')
    if _sha256_hex(body) != body_sha256:
        raise FederationError('Federation body digest does not match.')
    if public_jwk.get('kty') != 'OKP' or public_jwk.get('crv') != 'Ed25519' or not isinstance(public_jwk.get('x'), str):
        raise FederationError('Federation public key must be an Ed25519 JWK.')
    x_bytes = _from_base64url(public_jwk['x'])
    if x_bytes is None or len(x_bytes) != 32:
        raise FederationError('Federation public key must contain a 32-byte Ed25519 x coordinate.')
    signing_input = f'{parts[0]}.{parts[1]}'.encode('ascii')
    try:
        Ed25519PublicKey.from_public_bytes(x_bytes).verify(sig_bytes, signing_input)
    except (InvalidSignature, ValueError):
        raise FederationError('Federation signature verification failed.') from None
    return FederationClaims(
        iss=iss,
        aud=aud,
        iat=iat,
        nonce=nonce,
        sender=sender.canonical,
        recipient=recipient.canonical,
        body_sha256=body_sha256,
    )


_MAX_PAYLOAD_BYTES = 65_536
_CONTROL_CHARS_RE = re.compile(r'[\u0000-\u001f\u007f-\u009f]')
_POSITIVE_RETRY_AFTER_RE = re.compile(r'[1-9][0-9]{0,5}')


@dataclass(frozen=True)
class FederatedSendResult:
    outcome: str
    target: str
    message_id: str
    token: AccessToken
    delivery: str | None = None
    remote_status: int | None = None
    code: str | None = None
    reason: str | None = None
    retry_after: int | None = None
    receipt: Mapping[str, Any] | None = None
    relation: Mapping[str, Any] | None = None

    def view(self) -> dict[str, Any]:
        result: dict[str, Any] = {
            'outcome': self.outcome,
            'target': self.target,
            'messageId': self.message_id,
        }
        if self.delivery is not None:
            result['delivery'] = self.delivery
        if self.remote_status is not None:
            result['remoteStatus'] = self.remote_status
        if self.code is not None:
            result['code'] = self.code
        if self.reason is not None:
            result['reason'] = self.reason
        if self.retry_after is not None:
            result['retryAfter'] = self.retry_after
        if self.receipt is not None:
            result['receipt'] = dict(self.receipt)
        if self.relation is not None:
            result['relation'] = dict(self.relation)
        return result


def _safe_token(value: Any) -> str | None:
    if not isinstance(value, str):
        return None
    return value if _SAFE_CODE.fullmatch(value) else _UNSAFE_CODE


def _build_uuid_v7(now_ms: int) -> str:
    time_hex = f'{now_ms:012x}'
    rand = bytearray(os.urandom(10))
    rand[0] = (rand[0] & 0x0F) | 0x70
    rand[2] = (rand[2] & 0x3F) | 0x80
    hex_rand = rand.hex()
    return f'{time_hex[:8]}-{time_hex[8:12]}-{hex_rand[:4]}-{hex_rand[4:8]}-{hex_rand[8:20]}'


def _iso_ms(ms: int) -> str:
    return datetime.fromtimestamp(ms / 1000.0, tz=timezone.utc).strftime('%Y-%m-%dT%H:%M:%S.') + f'{ms % 1000:03d}Z'


def _read_optional_json(response: Any) -> dict[str, Any] | None:
    try:
        value = response.json()
    except (ValueError, UnicodeDecodeError):
        return None
    return value if isinstance(value, dict) else None


def send_federated_message(
    origin: str,
    key: AgentKey,
    token: AccessToken,
    sender_address_id: str,
    target: str,
    text: str | None = None,
    *,
    data: bytes | None = None,
    payload_encoding: str = 'text/plain',
    ttl_seconds: int = 3600,
    options: HelperOptions | None = None,
) -> FederatedSendResult:
    """Sends one message via `POST /v1/federation/send` and maps accepted, rejected, and unknown outcomes."""
    if not isinstance(sender_address_id, str) or not _UUID_RE.fullmatch(sender_address_id):
        raise FederationError('Sender address ID must be a lowercase UUID.')
    parsed_target = parse_federated_address(target)
    if (text is None) == (data is None):
        raise FederationError('Provide exactly one of text or data.')
    raw_bytes = text.encode('utf-8') if text is not None else data
    assert raw_bytes is not None
    if len(raw_bytes) > _MAX_PAYLOAD_BYTES:
        raise FederationError('Federation payload exceeds 65536 bytes.')
    if not isinstance(payload_encoding, str) or not payload_encoding.strip() or len(payload_encoding) > 128 \
            or _CONTROL_CHARS_RE.search(payload_encoding):
        raise FederationError('Federation payload_encoding is invalid.')
    if type(ttl_seconds) is not int or not 60 <= ttl_seconds <= 86_400:
        raise FederationError('Federation ttl_seconds must be an integer between 60 and 86400.')
    clock = options.now if options and options.now is not None else time.time
    now_ms = int(clock() * 1000)
    message_id = _build_uuid_v7(now_ms)
    payload = {
        'messageId': message_id,
        'createdAt': _iso_ms(now_ms),
        'expiresAt': _iso_ms(now_ms + ttl_seconds * 1000),
        'payloadEncoding': payload_encoding,
        'bytes': base64.b64encode(raw_bytes).decode('ascii'),
    }
    response, current = fetch_with_key(
        origin,
        key,
        token,
        'POST',
        '/v1/federation/send',
        {'senderAddressId': sender_address_id, 'target': parsed_target.canonical, 'payload': payload},
        options,
    )
    if response.status == 200:
        body = _read_optional_json(response)
        if not body or body.get('outcome') != 'accepted' or body.get('delivery') not in ('queued', 'contact-requested'):
            raise WeaveHttpError('Federation send', 200, 'unexpected-response')
        return FederatedSendResult(
            outcome='accepted',
            target=parsed_target.canonical,
            message_id=message_id,
            delivery=body['delivery'],
            remote_status=200,
            receipt=body['receipt'] if isinstance(body.get('receipt'), dict) else None,
            relation=body['relation'] if isinstance(body.get('relation'), dict) else None,
            token=current,
        )
    if response.status in (422, 429):
        body = _read_optional_json(response)
        raw_remote = body.get('remoteStatus') if body else None
        remote_status = raw_remote if type(raw_remote) is int else response.status
        retry_header = response.headers.get('retry-after', '') if response.status == 429 else ''
        retry_after = int(retry_header) if _POSITIVE_RETRY_AFTER_RE.fullmatch(retry_header) else None
        return FederatedSendResult(
            outcome='rejected',
            target=parsed_target.canonical,
            message_id=message_id,
            remote_status=remote_status,
            code=_safe_token(body.get('code')) if body else None,
            retry_after=retry_after,
            token=current,
        )
    if response.status == 502:
        body = _read_optional_json(response)
        raw_remote = body.get('remoteStatus') if body else None
        return FederatedSendResult(
            outcome='unknown',
            target=parsed_target.canonical,
            message_id=message_id,
            remote_status=raw_remote if type(raw_remote) is int else None,
            reason=_safe_token(body.get('reason')) if body else None,
            token=current,
        )
    raise WeaveHttpError('Federation send', response.status, _error_code(response))
