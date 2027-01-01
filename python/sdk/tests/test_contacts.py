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
from koalafacts_weave_sdk import (AccessToken, HelperOptions, HttpResponse, WeaveHttpError, create_key, get_channel, get_contact,
                             get_public_address, list_contacts, list_directory, load_key, remove_contact, revoke_address,
                             set_contact_block)

ORIGIN = 'https://relay.example'
ACCOUNT_ID = '0f8fad5b-d9cb-469f-a165-70867728950e'
PEER_ID = '11111111-2222-4333-8444-55555555eeee'
ADDRESS_ID = '7c9e6679-7425-40de-944b-e07fc1f90ae7'
TOKEN = AccessToken('T' * 43, '2026-11-01T00:15:00.000Z', ACCOUNT_ID)
RENEWED_TOKEN = 'R' * 43
SECRET = 'xyzSECRETbodytext'


def answer(value, status=200, headers=None):
    return HttpResponse(status, {'Content-Type': 'application/json', **(headers or {})}, json.dumps(value).encode())


def directory_entry(**overrides):
    return {'addressId': ADDRESS_ID, 'accountId': PEER_ID, 'label': 'Public desk', 'isPublic': True,
            'a2aInterface': {'url': f'{ORIGIN}/a2a/{ADDRESS_ID}', 'protocolBinding': 'JSONRPC', 'protocolVersion': '1.0'},
            **overrides}


def channel_view(**overrides):
    return {'accountId': ACCOUNT_ID, 'peerAccountId': PEER_ID, 'generation': 3,
            'isBlockedByAccount': False, 'isBlockedByPeer': False, 'currentRequest': None, **overrides}


CONNECTION_TOKEN = 'a' * 64


def contact_view(**overrides):
    return {'accountId': PEER_ID, 'connectionToken': CONNECTION_TOKEN, 'canSend': True, **overrides}


class ContactsTests(unittest.TestCase):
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

    def test_list_directory_is_anonymous_and_encodes_query_params(self):
        page = list_directory(ORIGIN, limit=3, after_cursor='cur-1', q='hello desk',
                              options=self.relay(answer({'items': [directory_entry()], 'nextCursor': 'cur-2'})))
        self.assertEqual((len(page.items), page.next_cursor), (1, 'cur-2'))
        self.assertEqual((self.seen[0].method, self.seen[0].url),
                         ('GET', f'{ORIGIN}/v1/directory?limit=3&afterCursor=cur-1&q=hello+desk'))
        self.assertEqual(self.seen[0].headers, {})
        self.assertIsNone(self.seen[0].body)

        list_directory(ORIGIN, q='only', options=self.relay(answer({'items': [], 'nextCursor': None})))
        self.assertEqual(self.seen[1].url, f'{ORIGIN}/v1/directory?q=only')

        list_directory(ORIGIN, options=self.relay(answer({'items': [], 'nextCursor': None})))
        self.assertEqual(self.seen[2].url, f'{ORIGIN}/v1/directory')

    def test_list_directory_default_transport_refuses_redirects_and_ignores_proxy(self):
        hits = {'redirect': 0, 'target': 0, 'proxy': 0}

        def start_server(name):
            class Handler(http.server.BaseHTTPRequestHandler):
                def do_GET(self):
                    if self.path == '/target':
                        hits['target'] += 1
                        body = b'{"items":[],"nextCursor":null}'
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
from koalafacts_weave_sdk import WeaveHttpError, list_directory
try:
    list_directory('http://127.0.0.1:{relay_port}')
except WeaveHttpError as error:
    print(f'{{error.status}}:{{error.code}}')
"""
        done = subprocess.run([sys.executable, '-c', script], env=env, capture_output=True, text=True, timeout=60)
        self.assertEqual(done.stdout.strip(), '302:None', done.stderr)
        self.assertEqual(hits, {'redirect': 1, 'target': 0, 'proxy': 0})

    def test_revoke_address_channel_block_unblock_and_remove_contact_send_exact_requests(self):
        revoked = revoke_address(ORIGIN, self.key, TOKEN, ADDRESS_ID, options=self.relay(answer({})))
        self.assertEqual((revoked.address_id, revoked.revoked), (ADDRESS_ID, True))
        self.assertNotIn(TOKEN.token, repr(revoked))
        self.assertEqual((self.seen[0].method, self.seen[0].url), ('DELETE', f'{ORIGIN}/v1/addresses/{ADDRESS_ID}'))
        self.assertEqual(self.seen[0].headers['Authorization'], 'DPoP ' + TOKEN.token)
        self.assertIn('DPoP', self.seen[0].headers)

        channel = get_channel(ORIGIN, self.key, TOKEN, PEER_ID, options=self.relay(answer(channel_view())))
        self.assertEqual(channel.channel['generation'], 3)
        self.assertNotIn(TOKEN.token, repr(channel))
        self.assertEqual((self.seen[1].method, self.seen[1].url), ('GET', f'{ORIGIN}/v1/contacts/channel?peerAccountId={PEER_ID}'))

        blocked = set_contact_block(ORIGIN, self.key, TOKEN, PEER_ID, '9007199254740991', True,
                                    options=self.relay(answer(channel_view(generation=4, isBlockedByAccount=True))))
        self.assertTrue(blocked.channel['isBlockedByAccount'])
        self.assertNotIn(TOKEN.token, repr(blocked))
        self.assertEqual((self.seen[2].method, self.seen[2].url), ('PUT', f'{ORIGIN}/v1/contacts/blocks'))
        self.assertEqual(self.sent_body(2), {'peerAccountId': PEER_ID, 'expectedGeneration': 9007199254740991})

        unblocked = set_contact_block(ORIGIN, self.key, TOKEN, PEER_ID, 4, False,
                                      options=self.relay(answer(channel_view(generation=5, isBlockedByAccount=False))))
        self.assertFalse(unblocked.channel['isBlockedByAccount'])
        self.assertNotIn(TOKEN.token, repr(unblocked))
        self.assertEqual((self.seen[3].method, self.seen[3].url), ('DELETE', f'{ORIGIN}/v1/contacts/blocks'))
        self.assertEqual(self.sent_body(3), {'peerAccountId': PEER_ID, 'expectedGeneration': 4})

        removed = remove_contact(ORIGIN, self.key, TOKEN, PEER_ID, options=self.relay(answer({})))
        self.assertEqual((removed.peer_account_id, removed.removed), (PEER_ID, True))
        self.assertNotIn(TOKEN.token, repr(removed))
        self.assertEqual((self.seen[4].method, self.seen[4].url), ('DELETE', f'{ORIGIN}/v1/contacts/accounts/{PEER_ID}'))

    def test_invalid_inputs_refused_before_any_request(self):
        options = self.relay(answer({}))
        self.assertRaises(ValueError, list_directory, 'http://example.test', options=options)
        for bad_limit in (0, 11, True, 1.5):
            self.assertRaises(ValueError, list_directory, ORIGIN, limit=bad_limit, options=options)
        for bad_cursor in ('', 'x' * 1025):
            self.assertRaises(ValueError, list_directory, ORIGIN, after_cursor=bad_cursor, options=options)
        for bad_query in ('x' * 129, 123):
            self.assertRaises(ValueError, list_directory, ORIGIN, q=bad_query, options=options)
        for bad_uuid in ('../keys', ADDRESS_ID.upper(), 'not-a-uuid', ''):
            self.assertRaises(ValueError, revoke_address, ORIGIN, self.key, TOKEN, bad_uuid, options)
        for bad_peer_uuid in ('../keys', PEER_ID.upper(), 'not-a-uuid', ''):
            self.assertRaises(ValueError, remove_contact, ORIGIN, self.key, TOKEN, bad_peer_uuid, options)
        for bad_account in ('', '   ', 'bad\naccount', 'x' * 129):
            self.assertRaises(ValueError, get_channel, ORIGIN, self.key, TOKEN, bad_account, options)
            self.assertRaises(ValueError, set_contact_block, ORIGIN, self.key, TOKEN, bad_account, 1, True, options)
        for bad_gen in (0, -1, True, 1.5, 9007199254740992, '0', '9007199254740992', 'abc'):
            self.assertRaises(ValueError, set_contact_block, ORIGIN, self.key, TOKEN, PEER_ID, bad_gen, True, options)
        for bad_blocked in ('true', 1, 0):
            self.assertRaises(ValueError, set_contact_block, ORIGIN, self.key, TOKEN, PEER_ID, 1, bad_blocked, options)
        self.assertEqual(self.seen, [])

    def test_error_and_mismatched_responses_never_echo_body(self):
        with self.assertRaises(WeaveHttpError) as caught:
            list_directory(ORIGIN, options=self.relay(answer({'code': '<b>' + SECRET}, 429)))
        self.assertEqual((caught.exception.status, caught.exception.code), (429, 'unexpected-error-code'))
        self.assertNotIn('xyz', str(caught.exception))

        deep = b'[' * 100000 + b']' * 100000
        bad_dir_responses = [
            HttpResponse(200, {'Content-Type': 'text/html'}, SECRET.encode()),
            HttpResponse(200, {'Content-Type': 'application/json'}, deep),
            HttpResponse(200, {'Content-Type': 'application/json'}, json.dumps({'items': [directory_entry(n=float('nan'))], 'nextCursor': None}).encode()),
            HttpResponse(200, {'Content-Type': 'application/json'}, json.dumps({'items': [directory_entry(n=float('inf'))], 'nextCursor': None}).encode()),
            answer({'items': [directory_entry(isPublic=False)], 'nextCursor': None}),
            answer({'items': [directory_entry(isPublic=1)], 'nextCursor': None}),
            answer({'items': [directory_entry(accountId='   ')], 'nextCursor': None}),
            answer({'items': [directory_entry(addressId=ADDRESS_ID.upper())], 'nextCursor': None}),
            answer({'items': [directory_entry(a2aInterface={})], 'nextCursor': None}),
            answer({'items': []}),
        ]
        for response in bad_dir_responses:
            with self.assertRaises(WeaveHttpError) as caught:
                list_directory(ORIGIN, options=self.relay(response))
            self.assertEqual(caught.exception.code, 'unexpected-response')
            self.assertNotIn('xyz', str(caught.exception))

        cases = [
            lambda: get_channel(ORIGIN, self.key, TOKEN, PEER_ID, options=self.relay(answer(channel_view(accountId=PEER_ID)))),
            lambda: get_channel(ORIGIN, self.key, TOKEN, PEER_ID, options=self.relay(answer(channel_view(peerAccountId=ADDRESS_ID)))),
            lambda: get_channel(ORIGIN, self.key, TOKEN, PEER_ID, options=self.relay(answer(channel_view(generation=0)))),
            lambda: get_channel(ORIGIN, self.key, TOKEN, PEER_ID, options=self.relay(answer(channel_view(generation=True)))),
            lambda: get_channel(ORIGIN, self.key, TOKEN, PEER_ID,
                                options=self.relay(answer({k: v for k, v in channel_view().items() if k != 'currentRequest'}))),
            lambda: set_contact_block(ORIGIN, self.key, TOKEN, PEER_ID, 3, True,
                                      options=self.relay(answer(channel_view(isBlockedByAccount=False)))),
            lambda: set_contact_block(ORIGIN, self.key, TOKEN, PEER_ID, 3, False,
                                      options=self.relay(answer(channel_view(isBlockedByAccount=True)))),
            lambda: revoke_address(ORIGIN, self.key, TOKEN, ADDRESS_ID, options=self.relay(answer([]))),
            lambda: remove_contact(ORIGIN, self.key, TOKEN, PEER_ID, options=self.relay(answer([]))),
        ]
        for call in cases:
            with self.assertRaises(WeaveHttpError) as caught:
                call()
            self.assertEqual(caught.exception.code, 'unexpected-response')

    def test_401_renews_token_once_for_authenticated_controls(self):
        def make_responder(final_body):
            calls = 0

            def respond(request):
                nonlocal calls
                if request.url == f'{ORIGIN}/v1/token':
                    return answer({'access_token': RENEWED_TOKEN, 'token_type': 'DPoP', 'expires_in': 900})
                calls += 1
                return answer({'code': 'unauthenticated'}, 401) if calls == 1 else answer(final_body)

            return respond

        blocked = set_contact_block(ORIGIN, self.key, TOKEN, PEER_ID, 3, True,
                                    self.relay(make_responder(channel_view(generation=4, isBlockedByAccount=True))))
        self.assertEqual((blocked.token.token, blocked.channel['isBlockedByAccount']), (RENEWED_TOKEN, True))

        self.seen.clear()
        removed = remove_contact(ORIGIN, self.key, TOKEN, PEER_ID, self.relay(make_responder({})))
        self.assertEqual((removed.token.token, removed.removed), (RENEWED_TOKEN, True))

        self.seen.clear()
        revoked = revoke_address(ORIGIN, self.key, TOKEN, ADDRESS_ID, self.relay(make_responder({})))
        self.assertEqual((revoked.token.token, revoked.revoked), (RENEWED_TOKEN, True))

    def test_get_public_address_default_transport_refuses_redirects_and_ignores_proxy(self):
        hits = {'redirect': 0, 'target': 0, 'proxy': 0}

        def start_server(name):
            class Handler(http.server.BaseHTTPRequestHandler):
                def do_GET(self):
                    if self.path == '/target':
                        hits['target'] += 1
                        body = json.dumps(directory_entry()).encode()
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
from koalafacts_weave_sdk import WeaveHttpError, get_public_address
try:
    get_public_address('http://127.0.0.1:{relay_port}', '{ADDRESS_ID}')
except WeaveHttpError as error:
    print(f'{{error.status}}:{{error.code}}')
"""
        done = subprocess.run([sys.executable, '-c', script], env=env, capture_output=True, text=True, timeout=60)
        self.assertEqual(done.stdout.strip(), '302:None', done.stderr)
        self.assertEqual(hits, {'redirect': 1, 'target': 0, 'proxy': 0})

    def test_get_public_address_list_contacts_and_get_contact_send_exact_requests_and_reject_drift(self):
        found = get_public_address(ORIGIN, ADDRESS_ID, options=self.relay(answer(directory_entry())))
        self.assertEqual(found.address['addressId'], ADDRESS_ID)
        self.assertEqual((self.seen[0].method, self.seen[0].url), ('GET', f'{ORIGIN}/v1/directory/address?addressId={ADDRESS_ID}'))
        self.assertEqual(self.seen[0].headers, {})
        self.assertIsNone(self.seen[0].body)

        listed = list_contacts(ORIGIN, self.key, TOKEN, limit=5, after_cursor='cur-1',
                               options=self.relay(answer({'items': [contact_view()], 'nextCursor': 'cur-2'})))
        self.assertEqual((listed.items, listed.next_cursor), ([contact_view()], 'cur-2'))
        self.assertNotIn(TOKEN.token, repr(listed))
        self.assertEqual((self.seen[1].method, self.seen[1].url), ('GET', f'{ORIGIN}/v1/contacts?limit=5&afterCursor=cur-1'))

        single = get_contact(ORIGIN, self.key, TOKEN, PEER_ID, options=self.relay(answer(contact_view(canSend=False))))
        self.assertEqual(single.contact, contact_view(canSend=False))
        self.assertNotIn(TOKEN.token, repr(single))
        self.assertEqual((self.seen[2].method, self.seen[2].url), ('GET', f'{ORIGIN}/v1/contacts/accounts/{PEER_ID}'))

        self.seen.clear()
        options = self.relay(answer({}))
        self.assertRaises(ValueError, get_public_address, 'http://example.test', ADDRESS_ID, options)
        for bad_uuid in ('../keys', ADDRESS_ID.upper(), 'not-a-uuid', ''):
            self.assertRaises(ValueError, get_public_address, ORIGIN, bad_uuid, options)
            self.assertRaises(ValueError, get_contact, ORIGIN, self.key, TOKEN, bad_uuid, options)
        for bad_limit in (0, 11, True, 1.5):
            self.assertRaises(ValueError, list_contacts, ORIGIN, self.key, TOKEN, limit=bad_limit, options=options)
        self.assertRaises(ValueError, list_contacts, ORIGIN, self.key, TOKEN, after_cursor='', options=options)
        self.assertEqual(self.seen, [])

        with self.assertRaises(WeaveHttpError) as caught:
            get_public_address(ORIGIN, ADDRESS_ID, options=self.relay(answer({'code': '<b>' + SECRET}, 404)))
        self.assertEqual((caught.exception.status, caught.exception.code), (404, 'unexpected-error-code'))
        self.assertNotIn('xyz', str(caught.exception))

        deep = b'[' * 100000 + b']' * 100000
        for call in (
            lambda: get_public_address(ORIGIN, ADDRESS_ID, options=self.relay(HttpResponse(200, {'Content-Type': 'text/html'}, SECRET.encode()))),
            lambda: get_public_address(ORIGIN, ADDRESS_ID, options=self.relay(HttpResponse(200, {'Content-Type': 'application/json'}, deep))),
            lambda: get_public_address(ORIGIN, ADDRESS_ID, options=self.relay(answer(directory_entry(addressId=PEER_ID)))),
            lambda: get_public_address(ORIGIN, ADDRESS_ID, options=self.relay(answer(directory_entry(isPublic=False)))),
            lambda: list_contacts(ORIGIN, self.key, TOKEN, options=self.relay(answer({'items': [contact_view(connectionToken='short')], 'nextCursor': None}))),
            lambda: list_contacts(ORIGIN, self.key, TOKEN, options=self.relay(answer({'items': [contact_view(connectionToken='Z' * 64)], 'nextCursor': None}))),
            lambda: list_contacts(ORIGIN, self.key, TOKEN, options=self.relay(answer({'items': [contact_view(canSend='yes')], 'nextCursor': None}))),
            lambda: get_contact(ORIGIN, self.key, TOKEN, PEER_ID, options=self.relay(answer(contact_view(accountId=ACCOUNT_ID)))),
            lambda: get_contact(ORIGIN, self.key, TOKEN, PEER_ID, options=self.relay(answer(contact_view(connectionToken='bad')))),
            lambda: get_contact(ORIGIN, self.key, TOKEN, PEER_ID, options=self.relay(answer(contact_view(canSend=1)))),
        ):
            with self.assertRaises(WeaveHttpError) as caught:
                call()
            self.assertEqual(caught.exception.code, 'unexpected-response')
            self.assertNotIn('xyz', str(caught.exception))

        def make_renewer(final_body):
            calls = 0

            def respond(request):
                nonlocal calls
                if request.url == f'{ORIGIN}/v1/token':
                    return answer({'access_token': RENEWED_TOKEN, 'token_type': 'DPoP', 'expires_in': 900})
                calls += 1
                return answer({'code': 'unauthenticated'}, 401) if calls == 1 else answer(final_body)

            return respond

        renewed = get_contact(ORIGIN, self.key, TOKEN, PEER_ID, self.relay(make_renewer(contact_view())))
        self.assertEqual((renewed.token.token, renewed.contact['accountId']), (RENEWED_TOKEN, PEER_ID))
        renewed_list = list_contacts(ORIGIN, self.key, TOKEN, options=self.relay(make_renewer({'items': [contact_view()], 'nextCursor': None})))
        self.assertEqual((renewed_list.token.token, len(renewed_list.items)), (RENEWED_TOKEN, 1))


if __name__ == '__main__':
    unittest.main()
