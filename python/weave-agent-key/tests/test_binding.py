import base64
import json
import tempfile
import unittest
from pathlib import Path

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey

import support  # noqa: F401
from weave_agent_key import AccessToken, HelperOptions, HttpResponse, WeaveHttpError, create_key, load_key, request_binding

ORIGIN = 'https://relay.example'
ACCOUNT_ID = '0f8fad5b-d9cb-469f-a165-70867728950e'
REQUEST_ID = '7c9e6679-7425-40de-944b-e07fc1f90ae7'
TOKEN = AccessToken('T' * 43, '2026-11-01T00:15:00.000Z', ACCOUNT_ID)
SECRET = 'xyzSECRETbodytext'
HUMAN = 'github:123456'
VIEW = {'requestId': REQUEST_ID, 'agentId': ACCOUNT_ID, 'human': HUMAN, 'kid': 'k', 'status': 'pending', 'createdAt': '2026-11-01T00:00:00Z',
        'expiresAt': '2026-11-08T00:00:00Z', 'decidedAt': None}


def answer(value, status=200):
    return HttpResponse(status, {'Content-Type': 'application/json'}, json.dumps(value).encode())


def segment(text):
    return base64.urlsafe_b64decode(text + '=' * (-len(text) % 4))


class BindingTests(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        create_key(str(Path(self.dir.name) / 'agent.jwk'))
        self.key = load_key(str(Path(self.dir.name) / 'agent.jwk'))
        self.seen = []

    def tearDown(self):
        self.dir.cleanup()

    def relay(self, *responses):
        queue = list(responses)

        def transport(request):
            self.seen.append(request)
            return queue.pop(0) if len(queue) > 1 else queue[0]
        return HelperOptions(transport=transport, now=lambda: 1_700_000_000.9)

    def test_request_binding_pending_posts_one_jws_signed_by_the_tokens_key_and_returns_the_request(self):
        result = request_binding(ORIGIN, self.key, TOKEN, HUMAN, self.relay(answer(VIEW)))
        self.assertEqual(result.request.view(), {'requestId': REQUEST_ID, 'agentId': ACCOUNT_ID, 'human': HUMAN, 'status': 'pending',
                                                 'createdAt': VIEW['createdAt'], 'expiresAt': VIEW['expiresAt']})
        self.assertIs(result.token, TOKEN)
        self.assertEqual(len(self.seen), 1)
        self.assertEqual((self.seen[0].method, self.seen[0].url), ('POST', f'{ORIGIN}/v1/binding-requests'))
        self.assertEqual(self.seen[0].headers['Authorization'], 'DPoP ' + TOKEN.token)
        body = json.loads(self.seen[0].body)
        self.assertEqual(list(body), ['request'])
        header, payload, signature = body['request'].split('.')
        self.assertEqual(json.loads(segment(header)), {'alg': 'EdDSA', 'typ': 'weave-binding-request+jwt', 'kid': self.key.kid})
        self.assertEqual(json.loads(segment(payload)), {'aud': f'{ORIGIN}/v1/binding-requests', 'sub': ACCOUNT_ID, 'iat': 1_700_000_000, 'human': HUMAN})
        Ed25519PublicKey.from_public_bytes(segment(self.key.public_jwk['x'])).verify(segment(signature), f'{header}.{payload}'.encode('ascii'))

    def test_request_binding_expired_token_renews_once_and_returns_the_renewed_token(self):
        issued = answer({'access_token': 'R' * 43, 'token_type': 'DPoP', 'expires_in': 900})
        result = request_binding(ORIGIN, self.key, TOKEN, HUMAN, self.relay(answer({'code': 'unauthenticated'}, 401), issued, answer(VIEW)))
        self.assertEqual([request.url for request in self.seen], [f'{ORIGIN}/v1/binding-requests', f'{ORIGIN}/v1/token', f'{ORIGIN}/v1/binding-requests'])
        self.assertEqual(self.seen[2].headers['Authorization'], 'DPoP ' + 'R' * 43)
        self.assertEqual(result.token.token, 'R' * 43)

    def test_request_binding_invalid_human_refused_before_any_request(self):
        for value in ('123456', 'github:', 'github:0123', 'github:alice', 'github:' + '9' * 21, 'gitlab:1', 'github:1\n', None):
            with self.subTest(value):
                with self.assertRaises(ValueError):
                    request_binding(ORIGIN, self.key, TOKEN, value, self.relay(answer(VIEW)))
        self.assertEqual(self.seen, [])

    def test_request_binding_refusal_or_unexpected_answer_safe_code_only_never_body(self):
        refused = answer({'status': 409, 'code': 'conflict', 'reason': 'binding-pending', 'detail': SECRET}, 409)
        with self.assertRaises(WeaveHttpError) as raised:
            request_binding(ORIGIN, self.key, TOKEN, HUMAN, self.relay(refused))
        self.assertEqual((str(raised.exception), raised.exception.code), ('Binding request answered HTTP 409 conflict', 'conflict'))
        for view in ({**VIEW, 'agentId': REQUEST_ID}, {**VIEW, 'human': 'github:1'}, {**VIEW, 'requestId': 'x/../y'},
                     {**VIEW, 'requestId': REQUEST_ID.upper()},
                     {**VIEW, 'requestId': REQUEST_ID + 'x'}, {**VIEW, 'requestId': REQUEST_ID + '\n'}, {k: v for k, v in VIEW.items() if k != 'status'},
                     {**VIEW, 'createdAt': 1}, {**VIEW, 'expiresAt': None}, [VIEW]):
            with self.subTest(view):
                with self.assertRaises(WeaveHttpError) as raised:
                    request_binding(ORIGIN, self.key, TOKEN, HUMAN, self.relay(answer(view)))
                self.assertEqual(raised.exception.code, 'unexpected-response')
                self.assertNotIn(SECRET, str(raised.exception))
        garbled = HttpResponse(200, {'Content-Type': 'text/html'}, f'<html>{SECRET}</html>'.encode())
        with self.assertRaises(WeaveHttpError) as raised:
            request_binding(ORIGIN, self.key, TOKEN, HUMAN, self.relay(garbled))
        self.assertEqual(str(raised.exception), 'Binding request answered HTTP 200 unexpected-response')


if __name__ == '__main__':
    unittest.main()
