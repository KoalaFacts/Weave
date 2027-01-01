import hashlib
import hmac
import json
import unittest

import support  # noqa: F401 - imports the package from this checkout and skips without cryptography
from koalafacts_weave_sdk.client import AccessToken, HelperOptions, HttpResponse
from koalafacts_weave_sdk.push import delete_push_secret, get_push_secret, set_push_secret, verify_push_signature

SECRET = '0123456789abcdef' * 4
TIMESTAMP = '1767052800'
BODY = '{"jsonrpc":"2.0","id":"evt-1","method":"SendMessage","params":{"message":{"messageId":"evt-1","role":"ROLE_AGENT","parts":[]}}}'
VALID_SIGNATURE = 'sha256=' + hmac.new(SECRET.encode('utf-8'), f'{TIMESTAMP}.{BODY}'.encode('utf-8'), hashlib.sha256).hexdigest()
ADDRESS_ID = '11111111-1111-4111-8111-111111111111'
ORIGIN = 'https://relay.example'


class _FakeKey:
    kid = 'k' * 43
    public_jwk = {'kty': 'OKP', 'crv': 'Ed25519', 'x': 'x' * 43}

    def sign(self, data: bytes) -> bytes:
        return b'\x00' * 64


class PushTests(unittest.TestCase):
    def test_verify_push_signature_canonical_and_rejections(self) -> None:
        self.assertTrue(verify_push_signature(SECRET, TIMESTAMP, BODY, VALID_SIGNATURE, now_seconds=1767052810))
        self.assertTrue(verify_push_signature(SECRET, TIMESTAMP, BODY.encode('utf-8'), VALID_SIGNATURE, now_seconds=1767053100))
        self.assertFalse(verify_push_signature(SECRET, TIMESTAMP, BODY, VALID_SIGNATURE, now_seconds=1767053101))
        self.assertFalse(verify_push_signature(SECRET, TIMESTAMP, BODY + ' ', VALID_SIGNATURE, now_seconds=1767052810))
        self.assertFalse(verify_push_signature('f' * 64, TIMESTAMP, BODY, VALID_SIGNATURE, now_seconds=1767052810))
        self.assertFalse(verify_push_signature('bad', TIMESTAMP, BODY, VALID_SIGNATURE, now_seconds=1767052810))
        self.assertFalse(verify_push_signature(SECRET, 'nope', BODY, VALID_SIGNATURE, now_seconds=1767052810))
        self.assertFalse(verify_push_signature(SECRET, TIMESTAMP, BODY, 'sha256=deadbeef', now_seconds=1767052810))

    def test_set_get_delete_push_secret(self) -> None:
        calls: list[tuple[str, str, bytes | None]] = []

        def transport(request):
            calls.append((request.method, request.url, request.body))
            if request.method == 'PUT':
                payload = {'addressId': ADDRESS_ID, 'secret': SECRET, 'includePayload': True, 'createdAt': '2026-12-30T00:00:00Z'}
            elif request.method == 'GET':
                payload = {'addressId': ADDRESS_ID, 'configured': True, 'includePayload': True, 'createdAt': '2026-12-30T00:00:00Z'}
            else:
                payload = {'addressId': ADDRESS_ID, 'configured': False}
            return HttpResponse(200, {'Content-Type': 'application/json'}, json.dumps(payload).encode('utf-8'))

        options = HelperOptions(transport=transport, now=lambda: 1000.0)
        token = AccessToken('t' * 43, '2026-12-30T01:00:00Z', '22222222-2222-4222-8222-222222222222')
        key = _FakeKey()

        created = set_push_secret(ORIGIN, key, token, ADDRESS_ID, include_payload=True, options=options)  # type: ignore[arg-type]
        self.assertEqual(created.secret, SECRET)
        self.assertNotIn(SECRET, repr(created))
        status = get_push_secret(ORIGIN, key, token, ADDRESS_ID, options=options)  # type: ignore[arg-type]
        self.assertTrue(status.configured)
        deleted = delete_push_secret(ORIGIN, key, token, ADDRESS_ID, options=options)  # type: ignore[arg-type]
        self.assertFalse(deleted.configured)
        self.assertEqual(
            [f'{m} {u}' for m, u, _ in calls],
            [
                f'PUT {ORIGIN}/v1/addresses/{ADDRESS_ID}/push-secret',
                f'GET {ORIGIN}/v1/addresses/{ADDRESS_ID}/push-secret',
                f'DELETE {ORIGIN}/v1/addresses/{ADDRESS_ID}/push-secret',
            ],
        )


if __name__ == '__main__':
    unittest.main()
