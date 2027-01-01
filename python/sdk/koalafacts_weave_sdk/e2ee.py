"""Optional client-side E2EE envelope helpers (`weave-e2ee-v1`: X25519 + HKDF-SHA256 + AES-256-GCM)."""
from __future__ import annotations

import hashlib
import json
import os
import stat
from dataclasses import dataclass
from types import MappingProxyType
from typing import Any, Mapping

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey, X25519PublicKey
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF
from cryptography.hazmat.primitives.serialization import Encoding, NoEncryption, PrivateFormat, PublicFormat

from .key import KeyFileError, _from_base64url, _json, base64url, write_new_key_file

__all__ = ['CreatedEncryptionKey', 'E2EE_MEDIA_TYPE', 'E2eeError', 'EncryptionKey',
           'create_encryption_key', 'decrypt_payload', 'encrypt_payload', 'encryption_thumbprint', 'load_encryption_key']

E2EE_MEDIA_TYPE = 'application/vnd.weave.e2ee.v1+json'
_E2EE_ALGORITHM = 'X25519-HKDF-SHA256-AES256GCM'
_MAX_KEY_FILE_BYTES = 4096
_PRIVATE_MEMBERS = ['crv', 'd', 'kty', 'x']
_PUBLIC_MEMBERS = ['crv', 'kty', 'x']
_ENVELOPE_MEMBERS = ['alg', 'ct', 'epk', 'iv', 'kid', 'v']


class E2eeError(Exception):
    """Raised when E2EE input, envelope structure, or authentication fails; never echoes plaintext or key material."""


@dataclass(frozen=True)
class CreatedEncryptionKey:
    kid: str
    public_jwk: Mapping[str, str]


def _validate_public_jwk(value: Any, label: str) -> tuple[dict[str, str], bytes]:
    if not isinstance(value, dict) or sorted(value) != _PUBLIC_MEMBERS \
            or value.get('kty') != 'OKP' or value.get('crv') != 'X25519' or not isinstance(value.get('x'), str):
        raise E2eeError(f'{label} must be an X25519 public JWK.')
    x_bytes = _from_base64url(value['x'])
    if x_bytes is None or len(x_bytes) != 32:
        raise E2eeError(f'{label} must contain a canonical 32-byte X25519 public key.')
    return {'kty': 'OKP', 'crv': 'X25519', 'x': value['x']}, x_bytes


def encryption_thumbprint(jwk: Mapping[str, str]) -> str:
    """RFC 7638 SHA-256 thumbprint over `{crv, kty, x}` for an X25519 public JWK."""
    validated, _ = _validate_public_jwk(dict(jwk), 'Public key')
    canonical = _json({'crv': validated['crv'], 'kty': validated['kty'], 'x': validated['x']})
    return base64url(hashlib.sha256(canonical.encode('utf-8')).digest())


class EncryptionKey:
    """A loaded X25519 encryption key. The private key stays inside `derive_shared` and is never exposed."""

    __slots__ = ('kid', 'public_jwk', '_exchange')

    def __init__(self, private_key: X25519PrivateKey, x: str):
        pub = MappingProxyType({'kty': 'OKP', 'crv': 'X25519', 'x': x})
        object.__setattr__(self, 'public_jwk', pub)
        object.__setattr__(self, 'kid', encryption_thumbprint(pub))
        object.__setattr__(self, '_exchange', private_key.exchange)

    kid: str
    public_jwk: Mapping[str, str]

    def derive_shared(self, ephemeral_public_jwk: Mapping[str, str]) -> bytes:
        _, peer_bytes = _validate_public_jwk(dict(ephemeral_public_jwk), 'Ephemeral public key')
        try:
            shared = self._exchange(X25519PublicKey.from_public_bytes(peer_bytes))
        except ValueError:
            raise E2eeError('X25519 key agreement produced an invalid shared secret.') from None
        if shared == b'\x00' * 32:
            raise E2eeError('X25519 key agreement produced an invalid shared secret.')
        return shared

    def __setattr__(self, name: str, value: Any) -> None:
        raise AttributeError('EncryptionKey is immutable')

    def __repr__(self) -> str:
        return f'EncryptionKey(kid={self.kid!r})'

    def __reduce__(self):
        raise TypeError('An EncryptionKey cannot be serialized; keep the key file instead.')


def create_encryption_key(path: str | os.PathLike[str]) -> CreatedEncryptionKey:
    """Generates an X25519 encryption keypair and writes its private JWK to a new mode-0600 file; never overwrites."""
    private_key = X25519PrivateKey.generate()
    d = base64url(private_key.private_bytes(Encoding.Raw, PrivateFormat.Raw, NoEncryption()))
    x = base64url(private_key.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw))
    public_jwk = {'kty': 'OKP', 'crv': 'X25519', 'x': x}
    write_new_key_file(path, _json({'kty': 'OKP', 'crv': 'X25519', 'x': x, 'd': d}) + '\n')
    return CreatedEncryptionKey(encryption_thumbprint(public_jwk), MappingProxyType(public_jwk))


def _refuse_key_file(path: str | os.PathLike[str]) -> KeyFileError:
    return KeyFileError(f'Key file {os.fspath(path)} does not hold an X25519 private JWK.')


def load_encryption_key(path: str | os.PathLike[str]) -> EncryptionKey:
    """Loads an X25519 private JWK written by `create_encryption_key` with regular-file, mode-0600, and key checks."""
    fd = os.open(path, os.O_RDONLY | getattr(os, 'O_BINARY', 0) | getattr(os, 'O_NONBLOCK', 0))
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_size > _MAX_KEY_FILE_BYTES:
            raise _refuse_key_file(path)
        if os.name != 'nt' and info.st_mode & 0o077:
            raise KeyFileError(f'Key file {os.fspath(path)} is accessible by group or others '
                               f'(mode {stat.S_IMODE(info.st_mode):o}); restrict it with chmod 600.')
        with os.fdopen(fd, 'rb', closefd=False) as file:
            raw = file.read(_MAX_KEY_FILE_BYTES + 1)
    finally:
        os.close(fd)
    try:
        value = json.loads(raw.decode('utf-8'))
    except (UnicodeDecodeError, ValueError):
        raise _refuse_key_file(path) from None
    if not isinstance(value, dict) or sorted(value) != _PRIVATE_MEMBERS \
            or value['kty'] != 'OKP' or value['crv'] != 'X25519' \
            or not isinstance(value['x'], str) or not isinstance(value['d'], str):
        raise _refuse_key_file(path)
    d_bytes, x_bytes = _from_base64url(value['d']), _from_base64url(value['x'])
    if d_bytes is None or x_bytes is None or len(d_bytes) != 32 or len(x_bytes) != 32:
        raise _refuse_key_file(path)
    private_key = X25519PrivateKey.from_private_bytes(d_bytes)
    if private_key.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw) != x_bytes:
        raise _refuse_key_file(path)
    return EncryptionKey(private_key, value['x'])


def _derive_aes_key(shared: bytes, epk_x: str, recipient_x: str, kid: str) -> bytes:
    info = f'weave-e2ee-v1|{epk_x}|{recipient_x}|{kid}'.encode('utf-8')
    return HKDF(algorithm=hashes.SHA256(), length=32, salt=b'\x00' * 32, info=info).derive(shared)


def _build_aad(kid: str, epk_x: str, context: str | None) -> bytes:
    text = f'weave-e2ee-v1|{kid}|{epk_x}|{context}' if context else f'weave-e2ee-v1|{kid}|{epk_x}'
    return text.encode('utf-8')


def encrypt_payload(recipient_public_jwk: Mapping[str, str], plaintext: str | bytes,
                    *, context: str | None = None) -> dict[str, Any]:
    """Encrypts `plaintext` to `recipient_public_jwk` using ephemeral X25519 + HKDF-SHA256 + AES-256-GCM (`weave-e2ee-v1`)."""
    recipient, recipient_bytes = _validate_public_jwk(dict(recipient_public_jwk), 'Recipient public key')
    kid = encryption_thumbprint(recipient)
    ephemeral = X25519PrivateKey.generate()
    epk_x = base64url(ephemeral.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw))
    epk = {'kty': 'OKP', 'crv': 'X25519', 'x': epk_x}
    try:
        shared = ephemeral.exchange(X25519PublicKey.from_public_bytes(recipient_bytes))
    except ValueError:
        raise E2eeError('X25519 key agreement produced an invalid shared secret.') from None
    if shared == b'\x00' * 32:
        raise E2eeError('X25519 key agreement produced an invalid shared secret.')
    aes_key = _derive_aes_key(shared, epk_x, recipient['x'], kid)
    iv = os.urandom(12)
    data = plaintext.encode('utf-8') if isinstance(plaintext, str) else plaintext
    aad = _build_aad(kid, epk_x, context)
    ct = AESGCM(aes_key).encrypt(iv, data, aad)
    return {'v': 1, 'alg': _E2EE_ALGORITHM, 'kid': kid, 'epk': epk, 'iv': base64url(iv), 'ct': base64url(ct)}


def decrypt_payload(key: EncryptionKey, envelope: Any, *, context: str | None = None) -> bytes:
    """Decrypts a `weave-e2ee-v1` envelope with the recipient's `EncryptionKey`; fails closed on tampering or mismatch."""
    if not isinstance(envelope, dict) or sorted(envelope) != _ENVELOPE_MEMBERS \
            or envelope.get('v') != 1 or type(envelope.get('v')) is not int or envelope.get('alg') != _E2EE_ALGORITHM:
        raise E2eeError('Unsupported or malformed E2EE envelope.')
    if not isinstance(envelope.get('kid'), str) or envelope['kid'] != key.kid:
        raise E2eeError('Envelope recipient key ID does not match this encryption key.')
    epk, _ = _validate_public_jwk(envelope.get('epk'), 'Envelope ephemeral public key')
    if not isinstance(envelope.get('iv'), str) or not isinstance(envelope.get('ct'), str):
        raise E2eeError('Malformed E2EE envelope encoding.')
    iv, ct = _from_base64url(envelope['iv']), _from_base64url(envelope['ct'])
    if iv is None or len(iv) != 12 or ct is None or len(ct) < 16:
        raise E2eeError('Malformed E2EE envelope nonce or ciphertext.')
    shared = key.derive_shared(epk)
    aes_key = _derive_aes_key(shared, epk['x'], key.public_jwk['x'], key.kid)
    aad = _build_aad(key.kid, epk['x'], context)
    try:
        return AESGCM(aes_key).decrypt(iv, ct, aad)
    except InvalidTag:
        raise E2eeError('Failed to decrypt or authenticate E2EE payload.') from None
