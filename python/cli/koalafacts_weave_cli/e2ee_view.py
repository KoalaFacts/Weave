"""Shared inbox E2EE formatting helper for `koalafacts-weave-cli` (`cli.py` and `mcp.py`)."""
from __future__ import annotations

from typing import Any

from koalafacts_weave_sdk.a2a import A2aRpcError
from koalafacts_weave_sdk.client import WeaveHttpError
from koalafacts_weave_sdk.e2ee import E2eeError, EncryptionKey
from koalafacts_weave_sdk.e2ee_a2a import decrypt_inbox_item, extract_inbox_e2ee_envelope
from koalafacts_weave_sdk.federation import FederationError
from koalafacts_weave_sdk.key import KeyFileError

__all__ = ['format_inbox_item', 'safe_error_text']


def safe_error_text(error: Exception) -> str:
    if isinstance(error, (ValueError, TypeError, KeyFileError, WeaveHttpError, A2aRpcError, FederationError, E2eeError)):
        return str(error)
    return f'{type(error).__name__}: unexpected failure'


def format_inbox_item(
    item: Any,
    enc_key: EncryptionKey | None,
    context: str | None,
    *,
    untrusted_marker: bool = False,
) -> dict[str, Any]:
    """Formats an inbox item (from `list_inbox` or `watch_inbox`), decrypting `weave-e2ee-v1` when `enc_key` is set."""
    env = item.get('envelope') if isinstance(item, dict) else None
    payload = env.get('payload') if isinstance(env, dict) else None
    message_id = payload.get('messageId') if isinstance(payload, dict) and isinstance(payload.get('messageId'), str) else None
    sender_id = item.get('senderAccountId') if isinstance(item, dict) and isinstance(item.get('senderAccountId'), str) else None
    base: dict[str, Any] = {'senderAccountId': sender_id, 'messageId': message_id}
    if untrusted_marker:
        base['untrustedPeerContent'] = True

    try:
        extracted = extract_inbox_e2ee_envelope(item)
    except E2eeError as error:
        return {**base, 'encrypted': True, 'decrypted': False, 'error': str(error)}
    if extracted is None:
        return {**base, 'encrypted': False, 'item': item}
    if enc_key is None:
        return {**base, 'encrypted': True, 'decrypted': False, 'error': 'No E2EE key configured (--e2ee-key).'}
    try:
        dec = decrypt_inbox_item(enc_key, item, context=context)
        assert dec is not None
        return {**base, 'encrypted': True, 'decrypted': True, 'kid': dec.kid, 'text': dec.text}
    except E2eeError as error:
        return {**base, 'encrypted': True, 'decrypted': False, 'error': str(error)}
