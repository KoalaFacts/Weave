import http.server
import json
import os
import subprocess
import sys
import tempfile
import threading
import unittest
from pathlib import Path

import support
from koalafacts_weave_sdk import (AccessToken, HelperOptions, HttpResponse, WeaveHttpError, create_key, get_agent_card,
                             load_key, publish_agent_card, remove_agent_card, update_address, verify_agent_card)
from koalafacts_weave_sdk.cards import MAX_AGENT_CARD_BYTES, validate_agent_card

ORIGIN = 'https://relay.example'
ACCOUNT_ID = '0f8fad5b-d9cb-469f-a165-70867728950e'
ADDRESS_ID = '7c9e6679-7425-40de-944b-e07fc1f90ae7'
OTHER_ADDRESS_ID = '3f2b8c1e-6d4a-4b9e-8f7c-2a1d5e9b0c34'
TOKEN = AccessToken('T' * 43, '2026-11-01T00:15:00.000Z', ACCOUNT_ID)
RENEWED_TOKEN = 'R' * 43
SECRET = 'xyzSECRETbodytext'

VALID_CARD = {
    'name': 'Public Desk',
    'description': 'A2A demo agent',
    'supportedInterfaces': [{'url': f'{ORIGIN}/a2a/{ADDRESS_ID}', 'protocolBinding': 'JSONRPC', 'protocolVersion': '1.0'}],
}


def answer(value, status=200, headers=None):
    return HttpResponse(status, {'Content-Type': 'application/json', **(headers or {})}, json.dumps(value).encode())


def address_view(**overrides):
    return {'addressId': ADDRESS_ID, 'accountId': ACCOUNT_ID, 'label': 'Public desk', 'isPublic': True,
            'effectiveFrom': None, 'effectiveTo': None, 'directUri': None, **overrides}


class CardsTests(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        create_key(str(Path(self.dir.name) / 'agent.jwk'))
        self.key = load_key(str(Path(self.dir.name) / 'agent.jwk'))
        self.seen = []

    def tearDown(self):
        self.dir.cleanup()

    def relay(self, response):
        def transport(request):
            self.seen.append(request)
            return response(request) if callable(response) else response
        return HelperOptions(transport=transport)

    def sent_body(self, index=0):
        return json.loads(self.seen[index].body)

    def test_update_publish_remove_and_anonymous_get_send_exact_requests(self):
        updated = update_address(ORIGIN, self.key, TOKEN, ADDRESS_ID, is_public=True, label='Public desk',
                                 options=self.relay(answer(address_view())))
        self.assertEqual(updated.address['addressId'], ADDRESS_ID)
        self.assertNotIn(TOKEN.token, repr(updated))
        self.assertEqual((self.seen[0].method, self.seen[0].url), ('PUT', f'{ORIGIN}/v1/addresses/{ADDRESS_ID}'))
        self.assertEqual(self.seen[0].headers['Authorization'], 'DPoP ' + TOKEN.token)
        self.assertEqual(self.sent_body(0), {'isPublic': True, 'label': 'Public desk'})

        unlisted = update_address(ORIGIN, self.key, TOKEN, ADDRESS_ID, is_public=False, effective_from=None,
                                  effective_to=None, direct_uri=None,
                                  options=self.relay(answer(address_view(isPublic=False, label=None))))
        self.assertFalse(unlisted.address['isPublic'])
        self.assertEqual(self.sent_body(1), {'isPublic': False, 'effectiveFrom': None, 'effectiveTo': None, 'directUri': None})

        published = publish_agent_card(ORIGIN, self.key, TOKEN, ADDRESS_ID, VALID_CARD,
                                       options=self.relay(answer({'addressId': ADDRESS_ID, 'agentCard': VALID_CARD})))
        self.assertEqual((published.address_id, published.agent_card), (ADDRESS_ID, VALID_CARD))
        self.assertNotIn(TOKEN.token, repr(published))
        self.assertEqual((self.seen[2].method, self.seen[2].url), ('PUT', f'{ORIGIN}/v1/addresses/{ADDRESS_ID}/agent-card'))
        self.assertEqual(self.sent_body(2), VALID_CARD)

        removed = remove_agent_card(ORIGIN, self.key, TOKEN, ADDRESS_ID,
                                    options=self.relay(answer({'addressId': ADDRESS_ID, 'agentCard': None})))
        self.assertEqual((removed.address_id, removed.agent_card), (ADDRESS_ID, None))
        self.assertNotIn(TOKEN.token, repr(removed))
        self.assertEqual((self.seen[3].method, self.seen[3].url), ('DELETE', f'{ORIGIN}/v1/addresses/{ADDRESS_ID}/agent-card'))

        public = get_agent_card(ORIGIN, ADDRESS_ID, options=self.relay(answer(VALID_CARD)))
        self.assertEqual((public.address_id, public.agent_card, public.agent_card_verified), (ADDRESS_ID, VALID_CARD, False))
        self.assertEqual((self.seen[4].method, self.seen[4].url), ('GET', f'{ORIGIN}/v1/directory/address/{ADDRESS_ID}/agent-card.json'))
        self.assertEqual(self.seen[4].headers, {})
        self.assertIsNone(self.seen[4].body)

        sha = 'a' * 64
        verified = verify_agent_card(
            ORIGIN, self.key, TOKEN, ADDRESS_ID,
            options=self.relay(answer({
                'addressId': ADDRESS_ID, 'verified': True, 'method': 'well-known',
                'verifiedUrl': 'https://agent.example/.well-known/agent-card.json',
                'cardSha256': sha, 'verifiedAt': '2026-12-30T00:00:00Z',
            })),
        )
        self.assertEqual((verified.verified, verified.method, verified.card_sha256), (True, 'well-known', sha))
        self.assertEqual((self.seen[5].method, self.seen[5].url), ('POST', f'{ORIGIN}/v1/addresses/{ADDRESS_ID}/agent-card/verify'))

    def test_get_agent_card_default_transport_refuses_redirects_and_ignores_proxy(self):
        hits = {'redirect': 0, 'target': 0, 'proxy': 0}

        def start_server(name):
            class Handler(http.server.BaseHTTPRequestHandler):
                def do_GET(self):
                    if self.path == '/target':
                        hits['target'] += 1
                        body = json.dumps(VALID_CARD).encode()
                        self.send_response(200)
                        self.send_header('Content-Type', 'application/json')
                        self.send_header('Content-Length', str(len(body)))
                        self.end_headers()
                        self.wfile.write(body)
                        return
                    hits[name] += 1
                    self.send_response(302)
                    self.send_header('Location', '/target')
                    self.send_header('Content-Length', '0')
                    self.end_headers()

                def log_message(self, *args):
                    pass

            instance = http.server.HTTPServer(('127.0.0.1', 0), Handler)
            threading.Thread(target=instance.serve_forever, daemon=True).start()
            self.addCleanup(instance.server_close)
            self.addCleanup(instance.shutdown)
            return instance.server_address[1]

        relay_port, proxy_port = start_server('redirect'), start_server('proxy')
        proxy = f'http://127.0.0.1:{proxy_port}'
        env = {k: v for k, v in os.environ.items() if k.lower() not in ('no_proxy', 'http_proxy', 'https_proxy', 'all_proxy')}
        env.update({'http_proxy': proxy, 'HTTP_PROXY': proxy, 'PYTHONPATH': str(support.PACKAGE_ROOT)})
        script = f"""
from koalafacts_weave_sdk import WeaveHttpError, get_agent_card
try:
    get_agent_card('http://127.0.0.1:{relay_port}', '{ADDRESS_ID}')
except WeaveHttpError as error:
    print(f'{{error.status}}:{{error.code}}')
"""
        done = subprocess.run([sys.executable, '-c', script], env=env, capture_output=True, text=True, timeout=60)
        self.assertEqual(done.stdout.strip(), '302:None', done.stderr)
        self.assertEqual(hits, {'redirect': 1, 'target': 0, 'proxy': 0})

    def test_invalid_inputs_refused_before_any_request(self):
        options = self.relay(answer({}))
        for bad_uuid in ('../keys', ADDRESS_ID.upper(), 'not-a-uuid', ''):
            self.assertRaises(ValueError, update_address, ORIGIN, self.key, TOKEN, bad_uuid, is_public=True, options=options)
            self.assertRaises(ValueError, publish_agent_card, ORIGIN, self.key, TOKEN, bad_uuid, VALID_CARD, options)
            self.assertRaises(ValueError, remove_agent_card, ORIGIN, self.key, TOKEN, bad_uuid, options)
            self.assertRaises(ValueError, get_agent_card, ORIGIN, bad_uuid, options)
        for bad_bool in ('true', 1, 0, None):
            self.assertRaises(ValueError, update_address, ORIGIN, self.key, TOKEN, ADDRESS_ID, is_public=bad_bool, options=options)
        for bad_card in ([], 'card', None, 42, {'x': float('nan')}, {'x': float('inf')}, {'x': 'a' * MAX_AGENT_CARD_BYTES}):
            self.assertRaises(ValueError, publish_agent_card, ORIGIN, self.key, TOKEN, ADDRESS_ID, bad_card, options)
        self.assertRaises(ValueError, get_agent_card, 'http://example.test', ADDRESS_ID, options)
        exact_card = {'n': 'a' * (MAX_AGENT_CARD_BYTES - 8)}
        self.assertEqual(len(json.dumps(exact_card, separators=(',', ':')).encode('utf-8')), MAX_AGENT_CARD_BYTES)
        self.assertIs(validate_agent_card(exact_card), exact_card)
        self.assertEqual(self.seen, [])

    def test_error_and_mismatched_responses_never_echo_body_and_reject_identity_drift(self):
        with self.assertRaises(WeaveHttpError) as caught:
            get_agent_card(ORIGIN, ADDRESS_ID, options=self.relay(answer({'code': '<b>' + SECRET}, 404)))
        self.assertEqual((caught.exception.status, caught.exception.code), (404, 'unexpected-error-code'))
        self.assertNotIn('xyz', str(caught.exception))

        deep = b'[' * 100000 + b']' * 100000
        cases = [
            lambda: update_address(ORIGIN, self.key, TOKEN, ADDRESS_ID, is_public=True,
                                   options=self.relay(answer(address_view(addressId=OTHER_ADDRESS_ID)))),
            lambda: update_address(ORIGIN, self.key, TOKEN, ADDRESS_ID, is_public=True,
                                   options=self.relay(answer(address_view(accountId=OTHER_ADDRESS_ID)))),
            lambda: publish_agent_card(ORIGIN, self.key, TOKEN, ADDRESS_ID, VALID_CARD,
                                       options=self.relay(answer({'addressId': OTHER_ADDRESS_ID, 'agentCard': VALID_CARD}))),
            lambda: publish_agent_card(ORIGIN, self.key, TOKEN, ADDRESS_ID, VALID_CARD,
                                       options=self.relay(answer({'addressId': ADDRESS_ID, 'agentCard': []}))),
            lambda: remove_agent_card(ORIGIN, self.key, TOKEN, ADDRESS_ID,
                                      options=self.relay(answer({'addressId': OTHER_ADDRESS_ID, 'agentCard': None}))),
            lambda: remove_agent_card(ORIGIN, self.key, TOKEN, ADDRESS_ID,
                                      options=self.relay(answer({'addressId': ADDRESS_ID, 'agentCard': {}}))),
            lambda: remove_agent_card(ORIGIN, self.key, TOKEN, ADDRESS_ID,
                                      options=self.relay(answer({'addressId': ADDRESS_ID}))),
            lambda: get_agent_card(ORIGIN, ADDRESS_ID, options=self.relay(HttpResponse(200, {'Content-Type': 'text/html'}, SECRET.encode()))),
            lambda: get_agent_card(ORIGIN, ADDRESS_ID, options=self.relay(HttpResponse(200, {'Content-Type': 'application/json'}, deep))),
            lambda: get_agent_card(ORIGIN, ADDRESS_ID, options=self.relay(answer({'name': 'x'}))),
            lambda: get_agent_card(ORIGIN, ADDRESS_ID, options=self.relay(answer({'supportedInterfaces': []}))),
        ]
        for call in cases:
            with self.assertRaises(WeaveHttpError) as caught:
                call()
            self.assertEqual(caught.exception.code, 'unexpected-response')
            self.assertNotIn('xyz', str(caught.exception))

        calls = 0

        def renew_once(request):
            nonlocal calls
            if request.url == f'{ORIGIN}/v1/token':
                return answer({'access_token': RENEWED_TOKEN, 'token_type': 'DPoP', 'expires_in': 900})
            calls += 1
            return answer({'code': 'unauthenticated'}, 401) if calls == 1 else answer({'addressId': ADDRESS_ID, 'agentCard': VALID_CARD})

        renewed = publish_agent_card(ORIGIN, self.key, TOKEN, ADDRESS_ID, VALID_CARD, self.relay(renew_once))
        self.assertEqual((renewed.token.token, renewed.agent_card['name']), (RENEWED_TOKEN, 'Public Desk'))


if __name__ == '__main__':
    unittest.main()
