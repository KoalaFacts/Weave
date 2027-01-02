"""E2EE v1 helpers over A2A Agent Cards and `SendMessage` (`weave-e2ee-v1`), mirroring `typescript/sdk/src/e2ee-a2a.ts`."""
from __future__ import annotations

import base64
import copy
import json
import re
from dataclasses import dataclass, field
from typing import Any, Mapping
from urllib.parse import urlsplit

from .a2a import _STATUSES, _UUID, _retry_key, _rpc, _weave
from .client import AccessToken, HelperOptions, WeaveHttpError, service_origin
from .e2ee import E2EE_MEDIA_TYPE, E2eeError, EncryptionKey, decrypt_payload, encrypt_payload, encryption_thumbprint
from .key import AgentKey

__all__ = ['E2EE_EXTENSION_URI', 'DecryptedInboxItem', 'EncryptedA2aSendResult', 'ExtractedE2eeKey', 'RotatedAgentCard',
           'build_e2ee_agent_card_extension', 'build_public_agent_card', 'decrypt_inbox_item',
           'extract_e2ee_public_key', 'extract_inbox_e2ee_envelope', 'send_encrypted_a2a_message',
           'with_e2ee_agent_card_key']

E2EE_EXTENSION_URI = 'https://github.com/KoalaFacts/Weave/blob/main/protocol/weave-mailbox/v1/README.md#e2ee-v1'
_E2EE_ALGORITHM = 'X25519-HKDF-SHA256-AES256GCM'
_CONTROLS = re.compile(r'[\x00-\x1f\x7f-\x9f]')
_PROSE_CONTROLS = re.compile(r'[\x00-\x09\x0b-\x1f\x7f-\x9f]')
_BAD_URL_CHARS = re.compile(r'[\x00-\x20\\]')


@dataclass(frozen=True)
class ExtractedE2eeKey:
    kid: str
    public_jwk: dict[str, str]


@dataclass(frozen=True)
class EncryptedA2aSendResult:
    status: str
    message_id: str
    recipient_kid: str
    receipt: dict[str, Any]
    token: AccessToken = field(repr=False)


@dataclass(frozen=True)
class DecryptedInboxItem:
    message_id: str | None
    sender_account_id: str | None
    kid: str
    text: str


@dataclass(frozen=True)
class RotatedAgentCard:
    card: dict[str, Any]
    previous_kid: str | None
    kid: str


def _assert_https_url(raw: str, label: str) -> str:
    if not isinstance(raw, str) or not raw.startswith('https://') or _BAD_URL_CHARS.search(raw):
        raise ValueError(f'{label} must be an absolute https:// URL without credentials.')
    parsed = urlsplit(raw)
    if parsed.scheme != 'https' or not parsed.hostname or parsed.username or parsed.password:
        raise ValueError(f'{label} must be an absolute https:// URL without credentials.')
    return raw


def build_e2ee_agent_card_extension(public_jwk: Mapping[str, str]) -> dict[str, Any]:
    """Builds an A2A `capabilities.extensions` entry advertising a recipient's `weave-e2ee-v1` X25519 public key."""
    kid = encryption_thumbprint(public_jwk)
    return {
        'uri': E2EE_EXTENSION_URI,
        'description': 'Weave E2EE v1 (X25519-HKDF-SHA256-AES256GCM) recipient encryption key',
        'params': {
            'v': 1,
            'alg': _E2EE_ALGORITHM,
            'kid': kid,
            'publicJwk': {'kty': 'OKP', 'crv': 'X25519', 'x': public_jwk['x']},
        },
    }


def extract_e2ee_public_key(agent_card: Any) -> ExtractedE2eeKey | None:
    """Extracts and verifies `weave-e2ee-v1` from an Agent Card's `capabilities.extensions`.

    Returns `None` when absent; raises `E2eeError` if malformed or `kid` does not match `publicJwk`."""
    if not isinstance(agent_card, dict):
        raise E2eeError('Agent Card must be a JSON object.')
    capabilities = agent_card.get('capabilities')
    if not isinstance(capabilities, dict) or not isinstance(capabilities.get('extensions'), list):
        return None
    matches = [entry for entry in capabilities['extensions']
               if isinstance(entry, dict) and entry.get('uri') == E2EE_EXTENSION_URI]
    if not matches:
        return None
    if len(matches) > 1:
        raise E2eeError('Agent Card contains duplicate weave-e2ee-v1 extensions.')
    params = matches[0].get('params')
    if (not isinstance(params, dict) or type(params.get('v')) is not int or params.get('v') != 1
            or params.get('alg') != _E2EE_ALGORITHM or not isinstance(params.get('kid'), str)):
        raise E2eeError('Malformed weave-e2ee-v1 Agent Card extension.')
    raw_jwk = params.get('publicJwk')
    if not isinstance(raw_jwk, dict) or sorted(raw_jwk) != ['crv', 'kty', 'x']:
        raise E2eeError('Agent Card E2EE publicJwk must contain only kty, crv and x.')
    public_jwk = {'kty': raw_jwk['kty'], 'crv': raw_jwk['crv'], 'x': raw_jwk['x']}
    computed_kid = encryption_thumbprint(public_jwk)
    if computed_kid != params['kid']:
        raise E2eeError('Agent Card E2EE key ID does not match its publicJwk thumbprint.')
    return ExtractedE2eeKey(computed_kid, public_jwk)


def build_public_agent_card(origin: str, address_id: str, name: str, *, description: str | None = None,
                            version: str = '1.0', interface_url: str | None = None,
                            e2ee_public_jwk: Mapping[str, str] | None = None) -> dict[str, Any]:
    """Builds a valid A2A v1.0 Agent Card for a public Weave address, optionally advertising `weave-e2ee-v1`."""
    if not isinstance(address_id, str) or not _UUID.fullmatch(address_id):
        raise ValueError('The address ID must be a lowercase UUID.')
    if not isinstance(name, str) or not 1 <= len(name) <= 128 or _CONTROLS.search(name):
        raise ValueError('The agent name must be 1 to 128 characters without control characters.')
    desc = f'Weave A2A agent {name}' if description is None else description
    if not isinstance(desc, str) or not 1 <= len(desc) <= 1024 or _PROSE_CONTROLS.search(desc):
        raise ValueError('The agent description must be 1 to 1024 characters.')
    if not isinstance(version, str) or not 1 <= len(version) <= 32 or _CONTROLS.search(version):
        raise ValueError('The agent version must be 1 to 32 characters without control characters.')

    base = service_origin(origin)
    a2a_url = _assert_https_url(interface_url, 'interface_url') if interface_url is not None \
        else _assert_https_url(f'{base}/a2a/{address_id}', 'origin')

    modes = ['text/plain', E2EE_MEDIA_TYPE] if e2ee_public_jwk is not None else ['text/plain']
    capabilities: dict[str, Any] = {'extensions': [build_e2ee_agent_card_extension(e2ee_public_jwk)]} \
        if e2ee_public_jwk is not None else {}
    return {
        'name': name,
        'description': desc,
        'version': version,
        'supportedInterfaces': [{'url': a2a_url, 'protocolBinding': 'JSONRPC', 'protocolVersion': '1.0'}],
        'skills': [],
        'defaultInputModes': modes,
        'defaultOutputModes': modes,
        'capabilities': capabilities,
    }


def send_encrypted_a2a_message(origin: str, key: AgentKey, token: AccessToken, address_id: str,
                               recipient_public_jwk: Mapping[str, str], plaintext: str,
                               *, message_id: str | None = None, context_id: str | None = None,
                               context: str | None = None, options: HelperOptions | None = None) -> EncryptedA2aSendResult:
    """Encrypts `plaintext` with `weave-e2ee-v1` and sends it as an A2A v1.0 `SendMessage` data part."""
    if not isinstance(address_id, str) or not _UUID.fullmatch(address_id):
        raise ValueError('The address ID must be a lowercase UUID.')
    resolved_id = _retry_key(message_id)
    if not isinstance(plaintext, str) or not plaintext:
        raise ValueError('The message text must not be empty.')
    envelope = encrypt_payload(recipient_public_jwk, plaintext, context=context)
    outgoing: dict[str, Any] = {
        'messageId': resolved_id,
        'role': 'ROLE_USER',
        'parts': [{'data': envelope, 'mediaType': E2EE_MEDIA_TYPE}],
    }
    if context_id is not None:
        outgoing['contextId'] = context_id
    result, current = _rpc('Encrypted A2A SendMessage', origin, key, token, f'/a2a/{address_id}', outgoing, options)
    weave = _weave(result)
    if weave is None or not isinstance(weave.get('status'), str) or weave['status'] not in _STATUSES \
            or not isinstance(weave.get('receipt'), dict):
        raise WeaveHttpError('Encrypted A2A SendMessage', 200, 'unexpected-response')
    return EncryptedA2aSendResult(weave['status'], resolved_id, envelope['kid'], weave['receipt'], current)


def _find_e2ee_part(message: Any) -> dict[str, Any] | None:
    if not isinstance(message, dict) or not isinstance(message.get('parts'), list):
        return None
    for part in message['parts']:
        if isinstance(part, dict) and part.get('mediaType') == E2EE_MEDIA_TYPE and isinstance(part.get('data'), dict):
            return part['data']
    return None


def extract_inbox_e2ee_envelope(item: Any) -> Any | None:
    """Extracts a `weave-e2ee-v1` envelope from an inbox item.

    Supports MCP projected `item.message.parts`, HTTP `/v1/inbox` `application/json` base64 A2A Message bytes,
    and raw `/v1/messages` opaque bytes (`payloadEncoding: application/vnd.weave.e2ee.v1+json`)."""
    if not isinstance(item, dict):
        return None
    direct = _find_e2ee_part(item.get('message'))
    if direct is not None:
        return direct
    envelope_obj = item.get('envelope')
    payload = envelope_obj.get('payload') if isinstance(envelope_obj, dict) else None
    if not isinstance(payload, dict) or not isinstance(payload.get('bytes'), str):
        return None
    encoding = payload.get('payloadEncoding')
    if encoding == E2EE_MEDIA_TYPE:
        try:
            return json.loads(base64.b64decode(payload['bytes']).decode('utf-8'))
        except (ValueError, UnicodeDecodeError):
            raise E2eeError('Encrypted inbox payload bytes are not valid JSON.') from None
    if encoding == 'application/json':
        try:
            return _find_e2ee_part(json.loads(base64.b64decode(payload['bytes']).decode('utf-8')))
        except (ValueError, UnicodeDecodeError):
            return None
    return None


def decrypt_inbox_item(encryption_key: EncryptionKey, item: Any,
                       *, context: str | None = None) -> DecryptedInboxItem | None:
    """Decrypts a `weave-e2ee-v1` inbox item if encrypted; returns `None` if it carries no E2EE envelope."""
    envelope = extract_inbox_e2ee_envelope(item)
    if envelope is None:
        return None
    plain = decrypt_payload(encryption_key, envelope, context=context)
    try:
        text = plain.decode('utf-8')
    except UnicodeDecodeError:
        raise E2eeError('Decrypted E2EE payload is not valid UTF-8.') from None
    envelope_obj = item.get('envelope') if isinstance(item, dict) else None
    payload = envelope_obj.get('payload') if isinstance(envelope_obj, dict) else None
    message_id = payload.get('messageId') if isinstance(payload, dict) and isinstance(payload.get('messageId'), str) else None
    sender_account_id = item.get('senderAccountId') if isinstance(item, dict) and isinstance(item.get('senderAccountId'), str) else None
    return DecryptedInboxItem(message_id, sender_account_id, encryption_key.kid, text)


def with_e2ee_agent_card_key(agent_card: Any, new_public_jwk: Mapping[str, str]) -> RotatedAgentCard:
    """Returns a copy of `agent_card` with its `weave-e2ee-v1` extension set to `new_public_jwk`.

    Preserves all other card fields, extensions (such as `#inbox-wake-push`), and media modes without
    mutating `agent_card`. Raises `E2eeError` if `agent_card` or any existing `#e2ee-v1` entry is invalid."""
    if not isinstance(agent_card, dict):
        raise E2eeError('Agent Card must be a JSON object.')
    existing = extract_e2ee_public_key(agent_card)
    new_ext = build_e2ee_agent_card_extension(new_public_jwk)
    new_kid = new_ext['params']['kid']
    next_card = copy.deepcopy(agent_card)
    capabilities = dict(next_card['capabilities']) if isinstance(next_card.get('capabilities'), dict) else {}
    extensions = list(capabilities['extensions']) if isinstance(capabilities.get('extensions'), list) else []
    replaced = False
    for index, entry in enumerate(extensions):
        if isinstance(entry, dict) and entry.get('uri') == E2EE_EXTENSION_URI:
            extensions[index] = new_ext
            replaced = True
            break
    if not replaced:
        extensions.append(new_ext)
    capabilities['extensions'] = extensions
    next_card['capabilities'] = capabilities
    for mode_key in ('defaultInputModes', 'defaultOutputModes'):
        modes = list(next_card[mode_key]) if isinstance(next_card.get(mode_key), list) else ['text/plain']
        if E2EE_MEDIA_TYPE not in modes:
            modes.append(E2EE_MEDIA_TYPE)
        next_card[mode_key] = modes
    return RotatedAgentCard(next_card, existing.kid if existing is not None else None, new_kid)
