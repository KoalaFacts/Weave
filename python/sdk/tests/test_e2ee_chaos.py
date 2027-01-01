import base64
import json
import os
import random
import tempfile
import unittest
from pathlib import Path
from typing import Any

import support  # noqa: F401 - imports the package from this checkout and skips without cryptography
from koalafacts_weave_sdk.e2ee import (
    E2eeError,
    create_encryption_key,
    decrypt_payload,
    encrypt_payload,
    load_encryption_key,
)

SEED = int(os.environ.get('WEAVE_CHAOS_SEED', '0x57ea7e01'), 0) & 0xFFFFFFFF


def _b64url(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b'=').decode('ascii')


def _flip_byte(b64url: str, index: int, mask: int) -> str:
    padded = b64url + '=' * (-len(b64url) % 4)
    raw = bytearray(base64.urlsafe_b64decode(padded))
    raw[index % len(raw)] ^= mask
    return _b64url(bytes(raw))


class E2eeChaosTests(unittest.TestCase):
    def _assert_refused(self, fn: Any, label: str, secrets: list[str]) -> None:
        with self.assertRaises(E2eeError, msg=f'[seed=0x{SEED:x}] {label}') as ctx:
            fn()
        message = str(ctx.exception)
        for secret in secrets:
            if secret:
                self.assertNotIn(secret, message, f'[seed=0x{SEED:x}] {label}: leaked secret')

    def test_decrypt_payload_rejects_seeded_and_structural_mutations(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            bob_path = Path(tmp) / 'bob.jwk'
            eve_path = Path(tmp) / 'eve.jwk'
            create_encryption_key(bob_path)
            create_encryption_key(eve_path)
            bob = load_encryption_key(bob_path)
            eve = load_encryption_key(eve_path)

            canary = 'TOP-SECRET-CANARY-PAYLOAD-9f8e7d6c'
            secrets = [canary, bob.kid, eve.kid]
            env = encrypt_payload(bob.public_jwk, canary, context='ctx-1')
            rng = random.Random(SEED ^ 0x3333)

            # Positive control.
            self.assertEqual(decrypt_payload(bob, env, context='ctx-1').decode('utf-8'), canary)

            structural: list[tuple[str, Any, dict[str, Any]]] = [
                ('null-env', None, {'context': 'ctx-1'}),
                ('list-env', [], {'context': 'ctx-1'}),
                ('str-env', json.dumps(env), {'context': 'ctx-1'}),
                ('v-0', {**env, 'v': 0}, {'context': 'ctx-1'}),
                ('v-2', {**env, 'v': 2}, {'context': 'ctx-1'}),
                ('v-bool', {**env, 'v': True}, {'context': 'ctx-1'}),
                ('v-str', {**env, 'v': '1'}, {'context': 'ctx-1'}),
                ('wrong-alg', {**env, 'alg': 'AES-GCM'}, {'context': 'ctx-1'}),
                ('wrong-kid', {**env, 'kid': eve.kid}, {'context': 'ctx-1'}),
                ('wrong-context', env, {'context': 'ctx-2'}),
                ('missing-context', env, {}),
                ('extra-field', {**env, 'extra': True}, {'context': 'ctx-1'}),
                ('proto-field', {**env, '__proto__': {'polluted': 1}}, {'context': 'ctx-1'}),
                ('missing-ct', {k: v for k, v in env.items() if k != 'ct'}, {'context': 'ctx-1'}),
                ('iv-empty', {**env, 'iv': ''}, {'context': 'ctx-1'}),
                ('iv-11', {**env, 'iv': _b64url(b'\x01' * 11)}, {'context': 'ctx-1'}),
                ('iv-13', {**env, 'iv': _b64url(b'\x01' * 13)}, {'context': 'ctx-1'}),
                ('iv-padded', {**env, 'iv': env['iv'] + '='}, {'context': 'ctx-1'}),
                ('ct-empty', {**env, 'ct': ''}, {'context': 'ctx-1'}),
                ('ct-short-15', {**env, 'ct': _b64url(b'\x02' * 15)}, {'context': 'ctx-1'}),
                ('ct-padded', {**env, 'ct': env['ct'] + '='}, {'context': 'ctx-1'}),
                ('epk-all-zero', {**env, 'epk': {'kty': 'OKP', 'crv': 'X25519', 'x': _b64url(b'\x00' * 32)}}, {'context': 'ctx-1'}),
                ('epk-ed25519', {**env, 'epk': {'kty': 'OKP', 'crv': 'Ed25519', 'x': env['epk']['x']}}, {'context': 'ctx-1'}),
                ('epk-extra-d', {**env, 'epk': {**env['epk'], 'd': _b64url(b'\x09' * 32)}}, {'context': 'ctx-1'}),
            ]
            for label, mutated, kwargs in structural:
                self._assert_refused(lambda m=mutated, kw=kwargs: decrypt_payload(bob, m, **kw), f'structural/{label}', secrets)

            # Wrong recipient key.
            self._assert_refused(lambda: decrypt_payload(eve, env, context='ctx-1'), 'wrong-recipient', secrets)

            # 40 seeded bit-flip mutations across ct, iv, and epk.x.
            for i in range(40):
                target = i % 3
                mask = 1 << rng.randrange(8)
                idx = rng.randrange(128)
                if target == 0:
                    mutated = {**env, 'ct': _flip_byte(env['ct'], idx, mask)}
                elif target == 1:
                    mutated = {**env, 'iv': _flip_byte(env['iv'], idx, mask)}
                else:
                    mutated = {**env, 'epk': {**env['epk'], 'x': _flip_byte(env['epk']['x'], idx, mask)}}
                self._assert_refused(lambda m=mutated: decrypt_payload(bob, m, context='ctx-1'), f'bitflip-{i}/target={target}', secrets)

            # All-zero recipient public key must also raise E2eeError on encrypt.
            zero_pub = {'kty': 'OKP', 'crv': 'X25519', 'x': _b64url(b'\x00' * 32)}
            self._assert_refused(lambda: encrypt_payload(zero_pub, canary), 'encrypt-zero-pub', secrets)


if __name__ == '__main__':
    unittest.main()
