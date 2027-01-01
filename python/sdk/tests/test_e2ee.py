import base64
import json
import os
import tempfile
import unittest
from pathlib import Path

import support  # noqa: F401 - imports the package from this checkout and skips without cryptography
from koalafacts_weave_sdk.e2ee import (E2EE_MEDIA_TYPE, E2eeError, create_encryption_key, decrypt_payload,
                                  encrypt_payload, encryption_thumbprint, load_encryption_key)
from koalafacts_weave_sdk.key import KeyFileError

VECTORS_PATH = Path(__file__).resolve().parents[3] / 'protocol' / 'weave-mailbox' / 'v1' / 'e2ee-vectors.json'


def _flip_first_byte(b64url: str) -> str:
    padded = b64url + '=' * (-len(b64url) % 4)
    raw = bytearray(base64.urlsafe_b64decode(padded))
    raw[0] ^= 1
    return base64.urlsafe_b64encode(bytes(raw)).rstrip(b'=').decode('ascii')


class E2eeTests(unittest.TestCase):
    def test_create_load_round_trip_and_rejections(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / 'enc.jwk'
            created = create_encryption_key(path)
            self.assertEqual(created.public_jwk['kty'], 'OKP')
            self.assertEqual(created.public_jwk['crv'], 'X25519')
            self.assertEqual(encryption_thumbprint(created.public_jwk), created.kid)
            loaded = load_encryption_key(path)
            self.assertEqual(loaded.kid, created.kid)
            private_jwk = json.loads(path.read_text('utf-8'))
            self.assertNotIn(private_jwk['d'], repr(loaded))
            with self.assertRaises(KeyFileError):
                create_encryption_key(path)

            bad = json.loads(path.read_text('utf-8'))
            bad['x'] = base64.urlsafe_b64encode(b'\x07' * 32).rstrip(b'=').decode('ascii')
            bad_path = Path(tmp) / 'bad.jwk'
            bad_path.write_text(json.dumps(bad), 'utf-8')
            if os.name != 'nt':
                os.chmod(bad_path, 0o600)
            with self.assertRaises(KeyFileError):
                load_encryption_key(bad_path)

            if os.name != 'nt':
                os.chmod(path, 0o644)
                with self.assertRaises(KeyFileError):
                    load_encryption_key(path)

    def test_encrypt_decrypt_and_tampering(self) -> None:
        self.assertEqual(E2EE_MEDIA_TYPE, 'application/vnd.weave.e2ee.v1+json')
        with tempfile.TemporaryDirectory() as tmp:
            alice_path = Path(tmp) / 'alice.jwk'
            bob_path = Path(tmp) / 'bob.jwk'
            create_encryption_key(alice_path)
            create_encryption_key(bob_path)
            alice = load_encryption_key(alice_path)
            bob = load_encryption_key(bob_path)

            plaintext = 'hello end-to-end encrypted world'
            env = encrypt_payload(bob.public_jwk, plaintext)
            self.assertEqual(env['v'], 1)
            self.assertEqual(env['alg'], 'X25519-HKDF-SHA256-AES256GCM')
            self.assertNotIn(plaintext, json.dumps(env))
            self.assertEqual(decrypt_payload(bob, env).decode('utf-8'), plaintext)

            ctx_env = encrypt_payload(bob.public_jwk, plaintext, context='thread-42')
            self.assertEqual(decrypt_payload(bob, ctx_env, context='thread-42').decode('utf-8'), plaintext)
            with self.assertRaises(E2eeError):
                decrypt_payload(bob, ctx_env)
            with self.assertRaises(E2eeError):
                decrypt_payload(bob, ctx_env, context='wrong')
            with self.assertRaises(E2eeError):
                decrypt_payload(alice, env)
            with self.assertRaises(E2eeError):
                decrypt_payload(bob, {**env, 'ct': _flip_first_byte(env['ct'])})
            with self.assertRaises(E2eeError):
                decrypt_payload(bob, {**env, 'iv': _flip_first_byte(env['iv'])})
            with self.assertRaises(E2eeError):
                decrypt_payload(bob, {**env, 'epk': {**env['epk'], 'x': _flip_first_byte(env['epk']['x'])}})
            with self.assertRaises(E2eeError):
                decrypt_payload(bob, {**env, 'v': 2})
            with self.assertRaises(E2eeError):
                decrypt_payload(bob, {**env, 'extra': True})

    def test_cross_language_vectors_from_typescript(self) -> None:
        vectors = json.loads(VECTORS_PATH.read_text('utf-8'))
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / 'vec.jwk'
            path.write_text(json.dumps(vectors['recipientPrivateJwk']), 'utf-8')
            if os.name != 'nt':
                os.chmod(path, 0o600)
            key = load_encryption_key(path)
            self.assertEqual(key.kid, vectors['kid'])
            for case in vectors['cases']:
                decrypted = decrypt_payload(key, case['envelope'], context=case['context'])
                self.assertEqual(decrypted.decode('utf-8'), case['plaintext'], case['name'])


if __name__ == '__main__':
    unittest.main()
