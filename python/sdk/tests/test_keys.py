import base64
import json
import tempfile
import unittest
from pathlib import Path

import support  # noqa: F401
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
from koalafacts_weave_sdk import (AccessToken, HelperOptions, HttpResponse, RateLimitedError, WeaveHttpError, add_key, create_key,
                             list_keys, load_key, redeem_recovery_code, revoke_key)

ORIGIN = 'https://relay.example'
ACCOUNT_ID = '0f8fad5b-d9cb-469f-a165-70867728950e'
REQUEST_ID = '22222222-3333-4444-8555-66666666aaaa'
TOKEN = AccessToken('T' * 43, '2026-11-01T00:15:00.000Z', ACCOUNT_ID)
RENEWED_TOKEN = 'R' * 43
RECOVERY_CODE = 'C' * 43
SECRET = 'xyzSECRETbodytext'
FIXED_NOW = 1_793_491_200.8
FIXED_IAT = 1_793_491_200


def answer(value, status=200, headers=None):
    return HttpResponse(status, {'Content-Type': 'application/json', **(headers or {})}, json.dumps(value).encode())


def b64url_decode(segment):
    return base64.urlsafe_b64decode(segment + '=' * (-len(segment) % 4))


def key_summary(kid, **overrides):
    return {'kid': kid, 'label': None, 'createdAt': '2026-11-01T00:00:00Z', 'lastUsedAt': None, 'coolingUntil': None, **overrides}


def key_request_view(kid, endorsed_by, **overrides):
    return {'requestId': REQUEST_ID, 'agentId': ACCOUNT_ID, 'kid': kid, 'label': 'Backup', 'endorsedBy': endorsed_by,
            'status': 'pending', 'createdAt': '2026-11-01T00:00:00Z', 'expiresAt': '2026-11-02T00:00:00Z',
            'decidedAt': None, **overrides}


def verify_jws(jws, key):
    header_b64, payload_b64, sig_b64 = jws.split('.')
    pub = Ed25519PublicKey.from_public_bytes(b64url_decode(key.public_jwk['x']))
    pub.verify(b64url_decode(sig_b64), f'{header_b64}.{payload_b64}'.encode('ascii'))
    return json.loads(b64url_decode(header_b64)), json.loads(b64url_decode(payload_b64))


class KeysTests(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        create_key(str(Path(self.dir.name) / 'primary.jwk'))
        create_key(str(Path(self.dir.name) / 'backup.jwk'))
        self.primary = load_key(str(Path(self.dir.name) / 'primary.jwk'))
        self.backup = load_key(str(Path(self.dir.name) / 'backup.jwk'))
        self.seen = []

    def tearDown(self):
        self.dir.cleanup()

    def relay(self, response):
        def transport(request):
            self.seen.append(request)
            return response(request) if callable(response) else response
        return HelperOptions(transport=transport, now=lambda: FIXED_NOW)

    def test_list_add_200_add_202_revoke_and_recover_send_exact_requests_and_verify_signatures(self):
        listed = list_keys(ORIGIN, self.primary, TOKEN, self.relay(answer({'items': [key_summary(self.primary.kid)]})))
        self.assertEqual(listed.items[0]['kid'], self.primary.kid)
        self.assertNotIn(TOKEN.token, repr(listed))
        self.assertEqual((self.seen[0].method, self.seen[0].url), ('GET', f'{ORIGIN}/v1/keys'))
        self.assertEqual(self.seen[0].headers['Authorization'], 'DPoP ' + TOKEN.token)

        added = add_key(ORIGIN, self.primary, TOKEN, self.backup, label='Backup',
                        options=self.relay(answer(key_summary(self.backup.kid, label='Backup', coolingUntil='2026-11-02T00:00:00Z'))))
        self.assertEqual((added.status, added.key['kid'], added.request), ('added', self.backup.kid, None))
        self.assertNotIn(TOKEN.token, repr(added))
        self.assertEqual((self.seen[1].method, self.seen[1].url), ('POST', f'{ORIGIN}/v1/keys'))
        sent = json.loads(self.seen[1].body)
        self.assertEqual(sent['label'], 'Backup')
        proof_header, proof_payload = verify_jws(sent['proof'], self.backup)
        self.assertEqual(proof_header, {'alg': 'EdDSA', 'typ': 'weave-key-proof+jwt', 'jwk': dict(self.backup.public_jwk)})
        self.assertEqual(proof_payload, {'aud': f'{ORIGIN}/v1/keys', 'sub': ACCOUNT_ID, 'iat': FIXED_IAT})
        endorse_header, endorse_payload = verify_jws(sent['endorsement'], self.primary)
        self.assertEqual(endorse_header, {'alg': 'EdDSA', 'typ': 'weave-key-endorsement+jwt', 'kid': self.primary.kid})
        self.assertEqual(endorse_payload, {'aud': f'{ORIGIN}/v1/keys', 'sub': ACCOUNT_ID, 'iat': FIXED_IAT, 'newKid': self.backup.kid})

        pending = add_key(ORIGIN, self.primary, TOKEN, self.backup,
                          options=self.relay(answer(key_request_view(self.backup.kid, self.primary.kid), 202)))
        self.assertEqual((pending.status, pending.key, pending.request['requestId']), ('pending', None, REQUEST_ID))
        self.assertNotIn(TOKEN.token, repr(pending))
        self.assertNotIn('label', json.loads(self.seen[2].body))

        revoked = revoke_key(ORIGIN, self.primary, TOKEN, self.backup.kid,
                             self.relay(answer({'kid': self.backup.kid, 'revokedAt': '2026-11-01T00:10:00Z'})))
        self.assertEqual((revoked.kid, revoked.revoked_at), (self.backup.kid, '2026-11-01T00:10:00Z'))
        self.assertNotIn(TOKEN.token, repr(revoked))
        self.assertEqual((self.seen[3].method, self.seen[3].url), ('DELETE', f'{ORIGIN}/v1/keys/{self.backup.kid}'))

        recovered = redeem_recovery_code(ORIGIN, self.backup, ACCOUNT_ID, RECOVERY_CODE, label='Recovered',
                                         options=self.relay(answer(key_summary(self.backup.kid, label='Recovered'))))
        self.assertEqual(recovered.key['kid'], self.backup.kid)
        self.assertEqual((self.seen[4].method, self.seen[4].url), ('POST', f'{ORIGIN}/v1/key-requests'))
        self.assertNotIn('Authorization', self.seen[4].headers)
        dpop_header, dpop_payload = verify_jws(self.seen[4].headers['DPoP'], self.backup)
        self.assertEqual(dpop_header['typ'], 'dpop+jwt')
        self.assertEqual((dpop_payload['htm'], dpop_payload['htu']), ('POST', f'{ORIGIN}/v1/key-requests'))
        self.assertNotIn('ath', dpop_payload)
        self.assertEqual(json.loads(self.seen[4].body), {'agentId': ACCOUNT_ID, 'code': RECOVERY_CODE, 'label': 'Recovered'})

        before_429 = len(self.seen)
        with self.assertRaises(RateLimitedError) as caught:
            redeem_recovery_code(ORIGIN, self.backup, ACCOUNT_ID, RECOVERY_CODE,
                                 options=self.relay(answer({'code': 'capacity'}, 429, {'Retry-After': '120'})))
        self.assertEqual((caught.exception.status, caught.exception.retry_after), (429, 120))
        self.assertEqual(len(self.seen), before_429 + 1)

    def test_invalid_inputs_refused_before_any_request_never_echo_recovery_code(self):
        options = self.relay(answer({}))
        self.assertRaises(ValueError, add_key, 'http://example.test', self.primary, TOKEN, self.backup, options=options)
        for bad_label in ('', '   ', 'x' * 65, 123):
            self.assertRaises(ValueError, add_key, ORIGIN, self.primary, TOKEN, self.backup, label=bad_label, options=options)
            self.assertRaises(ValueError, redeem_recovery_code, ORIGIN, self.backup, ACCOUNT_ID, RECOVERY_CODE,
                              label=bad_label, options=options)
        for bad_kid in ('', 'short', 'K' * 42, 'K' * 44, '../keys', 'K' * 42 + '='):
            self.assertRaises(ValueError, revoke_key, ORIGIN, self.primary, TOKEN, bad_kid, options)
        for bad_account in ('', '   ', 'bad\naccount', 'x' * 129):
            self.assertRaises(ValueError, redeem_recovery_code, ORIGIN, self.backup, bad_account, RECOVERY_CODE, options=options)
        for bad_code in ('', 'short', 'BADCODE_xyzSECRET', 'C' * 42 + '+'):
            with self.assertRaises(ValueError) as caught:
                redeem_recovery_code(ORIGIN, self.backup, ACCOUNT_ID, bad_code, options=options)
            self.assertNotIn('xyz', str(caught.exception))
        self.assertEqual(self.seen, [])

    def test_error_and_mismatched_responses_never_echo_body_and_reject_identity_drift(self):
        with self.assertRaises(WeaveHttpError) as caught:
            list_keys(ORIGIN, self.primary, TOKEN, self.relay(answer({'code': '<b>' + SECRET}, 403)))
        self.assertEqual((caught.exception.status, caught.exception.code), (403, 'unexpected-error-code'))
        self.assertNotIn('xyz', str(caught.exception))

        deep = b'[' * 100000 + b']' * 100000
        for bad_response in (
            HttpResponse(200, {'Content-Type': 'text/html'}, SECRET.encode()),
            HttpResponse(200, {'Content-Type': 'application/json'}, deep),
            HttpResponse(200, {'Content-Type': 'application/json'}, json.dumps({'items': [key_summary(self.primary.kid, n=float('nan'))]}).encode()),
            answer({'items': [key_summary('bad')]}),
            answer({'items': [{k: v for k, v in key_summary(self.primary.kid).items() if k != 'coolingUntil'}]}),
        ):
            with self.assertRaises(WeaveHttpError) as caught:
                list_keys(ORIGIN, self.primary, TOKEN, self.relay(bad_response))
            self.assertEqual(caught.exception.code, 'unexpected-response')
            self.assertNotIn('xyz', str(caught.exception))

        cases = [
            lambda: add_key(ORIGIN, self.primary, TOKEN, self.backup, options=self.relay(answer(key_summary(self.primary.kid)))),
            lambda: add_key(ORIGIN, self.primary, TOKEN, self.backup,
                            options=self.relay(answer(key_request_view(self.backup.kid, self.primary.kid, agentId='other'), 202))),
            lambda: add_key(ORIGIN, self.primary, TOKEN, self.backup,
                            options=self.relay(answer(key_request_view(self.primary.kid, self.primary.kid), 202))),
            lambda: add_key(ORIGIN, self.primary, TOKEN, self.backup,
                            options=self.relay(answer(key_request_view(self.backup.kid, self.primary.kid, endorsedBy=self.backup.kid), 202))),
            lambda: add_key(ORIGIN, self.primary, TOKEN, self.backup,
                            options=self.relay(answer(key_request_view(self.backup.kid, self.primary.kid, requestId='BAD'), 202))),
            lambda: add_key(ORIGIN, self.primary, TOKEN, self.backup,
                            options=self.relay(answer(key_request_view(self.backup.kid, self.primary.kid, status='approved'), 202))),
            lambda: add_key(ORIGIN, self.primary, TOKEN, self.backup, options=self.relay(answer(key_summary(self.backup.kid), 201))),
            lambda: revoke_key(ORIGIN, self.primary, TOKEN, self.backup.kid,
                               self.relay(answer({'kid': self.primary.kid, 'revokedAt': '2026-11-01T00:10:00Z'}))),
            lambda: revoke_key(ORIGIN, self.primary, TOKEN, self.backup.kid,
                               self.relay(answer({'kid': self.backup.kid, 'revokedAt': None}))),
            lambda: redeem_recovery_code(ORIGIN, self.backup, ACCOUNT_ID, RECOVERY_CODE,
                                         options=self.relay(answer(key_summary(self.primary.kid)))),
        ]
        for call in cases:
            with self.assertRaises(WeaveHttpError) as caught:
                call()
            self.assertEqual(caught.exception.code, 'unexpected-response')

        for op in ('add', 'revoke'):
            calls = 0
            self.seen.clear()

            def respond(request, op=op):
                nonlocal calls
                if request.url == f'{ORIGIN}/v1/token':
                    return answer({'access_token': RENEWED_TOKEN, 'token_type': 'DPoP', 'expires_in': 900})
                calls += 1
                if calls == 1:
                    return answer({'code': 'unauthenticated'}, 401)
                return answer(key_summary(self.backup.kid)) if op == 'add' else answer({'kid': self.backup.kid, 'revokedAt': '2026-11-01T00:10:00Z'})

            result = add_key(ORIGIN, self.primary, TOKEN, self.backup, options=self.relay(respond)) if op == 'add' \
                else revoke_key(ORIGIN, self.primary, TOKEN, self.backup.kid, self.relay(respond))
            self.assertEqual(result.token.token, RENEWED_TOKEN)
            self.assertEqual(self.seen[1].url, f'{ORIGIN}/v1/token')

        self.seen.clear()
        with self.assertRaises(WeaveHttpError) as caught:
            redeem_recovery_code(ORIGIN, self.backup, ACCOUNT_ID, RECOVERY_CODE,
                                 options=self.relay(answer({'code': 'unauthenticated'}, 401)))
        self.assertEqual((caught.exception.status, caught.exception.code), (401, 'unauthenticated'))
        self.assertEqual(len(self.seen), 1)


if __name__ == '__main__':
    unittest.main()
