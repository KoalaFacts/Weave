import base64
import hashlib
import json
import os
import subprocess
import sys
import tempfile
import threading
from datetime import datetime, timezone
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

import io
from contextlib import redirect_stderr, redirect_stdout
from http.server import HTTPServer
from threading import Thread
import support
import koalafacts_weave_cli
import koalafacts_weave_sdk

ACCOUNT_ID = '0f8fad5b-d9cb-469f-a165-70867728950e'
PEER_ID = '11111111-2222-4333-8444-555555555555'
REQUEST_ID = '22222222-3333-4444-8555-66666666aaaa'
MESSAGE_ID = '33333333-4444-7555-8666-77777777bbbb'
MISSING_MESSAGE_ID = '44444444-5555-7666-8777-88888888cccc'
ISSUED_TOKEN = 'T' * 43
VALID_KID = 'K' * 43
LEADING_HYPHEN_KID = '-' + 'K' * 42
CONFLICT_KID = 'X' * 43
VALID_RECOVERY_CODE = 'C' * 43
WRONG_RECOVERY_CODE = 'W' * 43
LIMITED_ACCOUNT = '7c9e6679-7425-40de-944b-e07fc1f90ae7'
GARBLED_ACCOUNT = '9b2e1c4d-3f5a-4e6b-8c7d-1a2b3c4d5e6f'
GARBLED_TOKEN = 'G' * 43
GARBLED_BODY = b'<html>xyzSECRETbodytext</html>'
ADDRESS_ID = '3f2b8c1e-6d4a-4b9e-8f7c-2a1d5e9b0c34'
REVOKED_ADDRESS_ID = '55555555-6666-4777-8888-99999999dddd'
CONTACT_PEER_ID = '66666666-7777-4888-9999-aaaaaaaaeeee'
RENEWED_TOKEN = 'R' * 43


def run(*args):
    env = {**os.environ, 'PYTHONPATH': str(support.SDK_ROOT) + os.pathsep + str(support.CLI_ROOT), 'PYTHONIOENCODING': 'utf-8'}
    done = subprocess.run([sys.executable, '-m', 'koalafacts_weave_cli', *args], capture_output=True, text=True, encoding='utf-8', env=env, timeout=30)
    return done.returncode, done.stdout, done.stderr


def run_with(args, *, env_extra=None, stdin_text=None):
    env = {**os.environ, 'PYTHONPATH': str(support.SDK_ROOT) + os.pathsep + str(support.CLI_ROOT), 'PYTHONIOENCODING': 'utf-8', **(env_extra or {})}
    done = subprocess.run([sys.executable, '-m', 'koalafacts_weave_cli', *args], input=stdin_text, capture_output=True, text=True, encoding='utf-8', env=env, timeout=30)
    return done.returncode, done.stdout, done.stderr


def body_claims(body):
    return base64.urlsafe_b64decode(json.loads(body)['request'].split('.')[1] + '==').decode()


class Relay(BaseHTTPRequestHandler):
    """A minimal stand-in for the relay: enough shape for the CLI, no verification (the vectors test verifies with the mailbox code)."""
    renew = False
    display_names = []

    def log_message(self, *args):
        pass

    def reply(self, status, value, headers=None):
        body = json.dumps(value).encode()
        self.send_response(status)
        for name, header in {'Content-Type': 'application/json', 'Content-Length': str(len(body)), **(headers or {})}.items():
            self.send_header(name, header)
        self.end_headers()
        self.wfile.write(body)

    def body(self):
        return self.rfile.read(int(self.headers.get('Content-Length') or 0)).decode()

    def do_POST(self):
        body = self.body()
        if self.path == '/v1/accounts':
            header = json.loads(base64.urlsafe_b64decode(self.headers['DPoP'].split('.')[0] + '=='))
            jwk = header['jwk']
            canonical = json.dumps({'crv': jwk['crv'], 'kty': jwk['kty'], 'x': jwk['x']}, separators=(',', ':')).encode()
            Relay.display_names.append(json.loads(body).get('displayName'))
            kid = base64.urlsafe_b64encode(hashlib.sha256(canonical).digest()).rstrip(b'=').decode()
            return self.reply(200, {'accountId': ACCOUNT_ID, 'displayName': None, 'description': None, 'kid': kid})
        if self.path == '/v1/token' and parse_qs(body).get('client_id') == [LIMITED_ACCOUNT]:
            return self.reply(429, {'error': 'temporarily_unavailable'}, {'Retry-After': '3600'})
        if self.path == '/v1/token' and parse_qs(body).get('client_id') == [GARBLED_ACCOUNT]:
            return self.reply(200, {'access_token': GARBLED_TOKEN, 'token_type': 'DPoP', 'expires_in': 900})
        if self.path == '/v1/token' and Relay.renew:
            Relay.renew = False
            return self.reply(200, {'access_token': RENEWED_TOKEN, 'token_type': 'DPoP', 'expires_in': 7200})
        if self.path == '/v1/token':
            return self.reply(200, {'access_token': ISSUED_TOKEN, 'token_type': 'DPoP', 'expires_in': 900})
        if self.path == '/v1/key-requests':
            if 'Authorization' in self.headers:
                return self.reply(400, {'status': 400, 'code': 'unexpected-auth'})
            submitted = json.loads(body)
            if submitted['code'] == WRONG_RECOVERY_CODE:
                return self.reply(404, {'status': 404, 'code': 'unavailable', 'detail': 'xyzSECRETbodytext'})
            header = json.loads(base64.urlsafe_b64decode(self.headers['DPoP'].split('.')[0] + '=='))
            jwk = header['jwk']
            canonical = json.dumps({'crv': jwk['crv'], 'kty': jwk['kty'], 'x': jwk['x']}, separators=(',', ':')).encode()
            kid = base64.urlsafe_b64encode(hashlib.sha256(canonical).digest()).rstrip(b'=').decode()
            return self.reply(200, {'kid': kid, 'label': submitted.get('label'), 'createdAt': '2026-11-01T00:00:00Z',
                                    'lastUsedAt': None, 'coolingUntil': None})
        if self.path == '/v1/keys' and self.headers.get('Authorization') == 'DPoP ' + ISSUED_TOKEN:
            submitted = json.loads(body)
            proof_header = json.loads(base64.urlsafe_b64decode(submitted['proof'].split('.')[0] + '=='))
            endorse_header = json.loads(base64.urlsafe_b64decode(submitted['endorsement'].split('.')[0] + '=='))
            jwk = proof_header['jwk']
            canonical = json.dumps({'crv': jwk['crv'], 'kty': jwk['kty'], 'x': jwk['x']}, separators=(',', ':')).encode()
            new_kid = base64.urlsafe_b64encode(hashlib.sha256(canonical).digest()).rstrip(b'=').decode()
            if submitted.get('label') == 'owned':
                return self.reply(202, {'requestId': REQUEST_ID, 'agentId': ACCOUNT_ID, 'kid': new_kid, 'label': 'owned',
                                        'endorsedBy': endorse_header['kid'], 'status': 'pending',
                                        'createdAt': '2026-11-01T00:00:00Z', 'expiresAt': '2026-11-02T00:00:00Z', 'decidedAt': None})
            return self.reply(200, {'kid': new_kid, 'label': submitted.get('label'), 'createdAt': '2026-11-01T00:00:00Z',
                                    'lastUsedAt': None, 'coolingUntil': '2026-11-02T00:00:00Z'})
        if self.path == '/v1/binding-requests' and self.headers.get('Authorization') == 'DPoP ' + ISSUED_TOKEN \
                and 'github:401' in body_claims(body):
            Relay.renew = True
            return self.reply(401, {'status': 401, 'code': 'unauthenticated'})
        if self.path == '/v1/binding-requests' and self.headers.get('Authorization') in ('DPoP ' + ISSUED_TOKEN, 'DPoP ' + RENEWED_TOKEN):
            claims = json.loads(base64.urlsafe_b64decode(json.loads(body)['request'].split('.')[1] + '=='))
            if claims['human'] == 'github:999':
                return self.reply(409, {'status': 409, 'code': 'conflict', 'reason': 'binding-pending', 'detail': 'xyzSECRETbodytext'})
            return self.reply(200, {'requestId': ADDRESS_ID, 'agentId': claims['sub'], 'human': claims['human'], 'kid': 'k', 'status': 'pending',
                                    'createdAt': '2026-11-01T00:00:00Z', 'expiresAt': '2026-11-02T00:00:00Z', 'decidedAt': None})
        if self.path == '/v1/addresses' and self.headers.get('Authorization') == 'DPoP ' + ISSUED_TOKEN:
            submitted = json.loads(body)
            return self.reply(200, {'addressId': ADDRESS_ID, 'accountId': ACCOUNT_ID, 'label': submitted.get('label'),
                                    'isPublic': submitted.get('isPublic', False), 'effectiveFrom': None, 'effectiveTo': None,
                                    'directUri': None})
        if self.path == f'/v1/contacts/requests/{REQUEST_ID}/decision' and self.headers.get('Authorization') == 'DPoP ' + ISSUED_TOKEN:
            submitted = json.loads(body)
            return self.reply(200, {'request': {'requestId': REQUEST_ID, 'status': submitted['status']},
                                    'generation': submitted['expectedGeneration'], 'isBlocked': False,
                                    'isConnected': submitted['status'] == 'accepted', 'echoReply': submitted['reply']})
        if self.path == f'/v1/inbox/{MESSAGE_ID}/ack' and self.headers.get('Authorization') == 'DPoP ' + ISSUED_TOKEN:
            submitted = json.loads(body)
            return self.reply(200, {'messageId': MESSAGE_ID, 'senderAccountId': submitted['senderAccountId'],
                                    'recipientAccountId': ACCOUNT_ID, 'state': 'acknowledged', 'terminalAt': '2026-11-01T00:05:00Z'})
        if self.path == '/a2a/' + ADDRESS_ID and self.headers.get('Authorization') == 'DPoP ' + ISSUED_TOKEN:
            message = json.loads(body)['params']['message']
            if message['parts'][0].get('text') == 'refuse me':
                return self.reply(200, {'jsonrpc': '2.0', 'id': 1, 'error': {'code': -32000, 'message': 'xyzSECRETbodytext', 'data': {'code': 'conflict'}}})
            return self.reply(200, {'jsonrpc': '2.0', 'id': 1, 'result': {'message': {'role': 'ROLE_AGENT', 'parts': [
                {'text': 'xyzSECRETbodytext'}, {'data': {'weave': {'status': 'queued', 'receipt': {'messageId': message['messageId'], 'state': 'pending'}}}}]}}})
        self.reply(401, {'status': 401, 'code': 'unauthenticated'})

    def do_GET(self):
        if self.path == '/v1/keys' and self.headers.get('Authorization') == 'DPoP ' + GARBLED_TOKEN:
            self.send_response(200)
            self.send_header('Content-Type', 'text/html')
            self.send_header('Content-Length', str(len(GARBLED_BODY)))
            self.end_headers()
            return self.wfile.write(GARBLED_BODY)
        parts = urlsplit(self.path)
        query = parse_qs(parts.query)
        if parts.path == '/v1/directory':
            if 'Authorization' in self.headers or 'DPoP' in self.headers:
                return self.reply(400, {'status': 400, 'code': 'unexpected-auth'})
            return self.reply(200, {'items': [{'addressId': ADDRESS_ID, 'accountId': CONTACT_PEER_ID,
                                               'label': query.get('q', [None])[0], 'isPublic': True,
                                               'a2aInterface': {'url': f'http://127.0.0.1/a2a/{ADDRESS_ID}'}}],
                                    'nextCursor': query.get('afterCursor', [None])[0]})
        if parts.path == '/v1/directory/address':
            if 'Authorization' in self.headers or 'DPoP' in self.headers:
                return self.reply(400, {'status': 400, 'code': 'unexpected-auth'})
            addr_id = query.get('addressId', [''])[0]
            if addr_id == REVOKED_ADDRESS_ID:
                return self.reply(404, {'status': 404, 'code': 'unavailable', 'detail': 'xyzSECRETbodytext'})
            return self.reply(200, {'addressId': addr_id, 'accountId': CONTACT_PEER_ID, 'label': 'Exact', 'isPublic': True,
                                    'a2aInterface': {'url': f'http://127.0.0.1/a2a/{addr_id}'}})
        if parts.path == f'/v1/directory/address/{ADDRESS_ID}/agent-card.json':
            if 'Authorization' in self.headers or 'DPoP' in self.headers:
                return self.reply(400, {'status': 400, 'code': 'unexpected-auth'})
            return self.reply(200, {'name': 'Public Desk',
                                    'supportedInterfaces': [{'url': f'https://relay.example/a2a/{ADDRESS_ID}',
                                                             'protocolBinding': 'JSONRPC', 'protocolVersion': '1.0'}]})
        if parts.path == f'/v1/directory/address/{REVOKED_ADDRESS_ID}/agent-card.json':
            return self.reply(404, {'status': 404, 'code': 'unavailable', 'detail': 'xyzSECRETbodytext'})
        if self.headers.get('Authorization') == 'DPoP ' + ISSUED_TOKEN:
            if parts.path == f'/v1/binding-requests/{REQUEST_ID}':
                return self.reply(200, {'requestId': REQUEST_ID, 'agentId': ACCOUNT_ID, 'human': 'github:123456', 'kid': VALID_KID,
                                        'status': 'pending', 'createdAt': '2026-11-01T00:00:00Z',
                                        'expiresAt': '2026-11-02T00:00:00Z', 'decidedAt': None})
            if parts.path == f'/v1/binding-requests/{MISSING_MESSAGE_ID}':
                return self.reply(404, {'status': 404, 'code': 'unavailable', 'detail': 'xyzSECRETbodytext'})
            if parts.path == f'/v1/addresses/{ADDRESS_ID}':
                rev = query.get('includeRevoked') == ['true']
                return self.reply(200, {'addressId': ADDRESS_ID, 'accountId': ACCOUNT_ID, 'label': 'revoked' if rev else 'live',
                                        'isPublic': True, 'effectiveFrom': None, 'effectiveTo': None, 'directUri': None,
                                        **({'revokedAt': '2026-11-01T02:00:00Z'} if rev else {})})
            if parts.path == f'/v1/contacts/requests/{REQUEST_ID}':
                return self.reply(200, {'requestId': REQUEST_ID, 'requesterAccountId': query.get('requesterAccountId', [''])[0],
                                        'recipientAccountId': ACCOUNT_ID, 'status': 'pending', 'generation': 1})
            if parts.path == '/v1/outbox':
                return self.reply(200, {'items': [{'messageId': MESSAGE_ID, 'senderAccountId': ACCOUNT_ID, 'recipientAccountId': PEER_ID,
                                                   'state': 'acknowledged', 'terminalAt': '2026-11-01T00:05:00Z'}],
                                        'nextCursor': query.get('afterCursor', [None])[0]})
            if parts.path == '/v1/contacts':
                return self.reply(200, {'items': [{'accountId': CONTACT_PEER_ID, 'connectionToken': 'a' * 64, 'canSend': True}],
                                        'nextCursor': query.get('afterCursor', [None])[0]})
            if parts.path == f'/v1/contacts/accounts/{CONTACT_PEER_ID}':
                return self.reply(200, {'accountId': CONTACT_PEER_ID, 'connectionToken': 'a' * 64, 'canSend': True})
            if parts.path == f'/v1/contacts/accounts/{REVOKED_ADDRESS_ID}':
                return self.reply(404, {'status': 404, 'code': 'unavailable', 'detail': 'xyzSECRETbodytext'})
            if parts.path == '/v1/contacts/channel':
                return self.reply(200, {'accountId': ACCOUNT_ID, 'peerAccountId': query.get('peerAccountId', [''])[0],
                                        'generation': 3, 'isBlockedByAccount': False, 'isBlockedByPeer': False, 'currentRequest': None})
            if parts.path == '/v1/addresses':
                return self.reply(200, {'items': [{'addressId': ADDRESS_ID, 'accountId': ACCOUNT_ID,
                                                   'label': query.get('limit', [None])[0], 'isPublic': True}],
                                        'nextCursor': query.get('afterCursor', [None])[0]})
            if parts.path == '/v1/contacts/requests':
                return self.reply(200, {'items': [{'requestId': REQUEST_ID, 'requesterAccountId': PEER_ID,
                                                   'recipientAccountId': ACCOUNT_ID, 'status': 'pending', 'generation': 1}],
                                        'nextCursor': None})
            if parts.path == '/v1/inbox':
                return self.reply(200, {'items': [{'senderAccountId': PEER_ID, 'envelope': {'payload': {'messageId': MESSAGE_ID}}}],
                                        'nextCursor': None, 'notices': []})
            if parts.path == '/v1/inbox/events':
                body = (
                    ': pending\n\n'
                    + f'id: {MESSAGE_ID}\nevent: message\ndata: '
                    + json.dumps({'senderAccountId': PEER_ID, 'envelope': {'payload': {'messageId': MESSAGE_ID}}})
                    + '\n\n'
                    + f'id: {MISSING_MESSAGE_ID}\nevent: message\ndata: '
                    + json.dumps({'senderAccountId': PEER_ID, 'envelope': {'payload': {'messageId': MISSING_MESSAGE_ID}}})
                    + '\n\n'
                ).encode('utf-8')
                self.send_response(200)
                self.send_header('Content-Type', 'text/event-stream')
                self.send_header('Cache-Control', 'no-store')
                self.send_header('Content-Length', str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            if parts.path == f'/v1/outbox/{MESSAGE_ID}':
                return self.reply(200, {'messageId': MESSAGE_ID, 'senderAccountId': ACCOUNT_ID, 'recipientAccountId': PEER_ID,
                                        'state': 'acknowledged', 'terminalAt': '2026-11-01T00:05:00Z'})
            if parts.path == f'/v1/outbox/{MISSING_MESSAGE_ID}':
                return self.reply(404, {'status': 404, 'code': 'unavailable', 'detail': 'xyzSECRETbodytext'})
        if self.path == '/v1/keys' and self.headers.get('Authorization') == 'DPoP ' + ISSUED_TOKEN:
            return self.reply(200, {'items': [{'kid': VALID_KID, 'label': None, 'createdAt': '2026-11-01T00:00:00Z', 'lastUsedAt': None, 'coolingUntil': None}]})
        self.reply(401, {'status': 401, 'code': 'unauthenticated'})

    def do_PUT(self):
        body = self.body()
        if self.headers.get('Authorization') == 'DPoP ' + ISSUED_TOKEN:
            if self.path == f'/v1/addresses/{ADDRESS_ID}':
                submitted = json.loads(body)
                return self.reply(200, {'addressId': ADDRESS_ID, 'accountId': ACCOUNT_ID, 'label': submitted.get('label'),
                                        'isPublic': submitted.get('isPublic', False), 'effectiveFrom': None, 'effectiveTo': None,
                                        'directUri': None})
            if self.path == f'/v1/addresses/{ADDRESS_ID}/agent-card':
                return self.reply(200, {'addressId': ADDRESS_ID, 'agentCard': json.loads(body)})
            if self.path == f'/v1/addresses/{REVOKED_ADDRESS_ID}/agent-card':
                return self.reply(404, {'status': 404, 'code': 'unavailable', 'detail': 'xyzSECRETbodytext'})
            if self.path == '/v1/contacts/blocks':
                submitted = json.loads(body)
                return self.reply(200, {'accountId': ACCOUNT_ID, 'peerAccountId': submitted['peerAccountId'],
                                        'generation': submitted['expectedGeneration'] + 1, 'isBlockedByAccount': True,
                                        'isBlockedByPeer': False, 'currentRequest': None})
        self.reply(401, {'status': 401, 'code': 'unauthenticated'})

    def do_DELETE(self):
        body = self.body()
        if self.headers.get('Authorization') == 'DPoP ' + ISSUED_TOKEN:
            if self.path == f'/v1/keys/{VALID_KID}':
                return self.reply(200, {'kid': VALID_KID, 'revokedAt': '2026-11-01T00:10:00Z'})
            if self.path == f'/v1/keys/{LEADING_HYPHEN_KID}':
                return self.reply(200, {'kid': LEADING_HYPHEN_KID, 'revokedAt': '2026-11-01T00:10:00Z'})
            if self.path == f'/v1/keys/{CONFLICT_KID}':
                return self.reply(409, {'status': 409, 'code': 'conflict', 'reason': 'cooling', 'detail': 'xyzSECRETbodytext'})
            if self.path == f'/v1/addresses/{ADDRESS_ID}':
                return self.reply(200, {})
            if self.path == f'/v1/binding-requests/{REQUEST_ID}':
                return self.reply(200, {'requestId': REQUEST_ID, 'agentId': ACCOUNT_ID, 'human': 'github:123456', 'kid': VALID_KID,
                                        'status': 'cancelled', 'createdAt': '2026-11-01T00:00:00Z',
                                        'expiresAt': '2026-11-02T00:00:00Z', 'decidedAt': '2026-11-01T01:00:00Z'})
            if self.path == f'/v1/addresses/{ADDRESS_ID}/agent-card':
                return self.reply(200, {'addressId': ADDRESS_ID, 'agentCard': None})
            if self.path == f'/v1/addresses/{REVOKED_ADDRESS_ID}':
                return self.reply(404, {'status': 404, 'code': 'unavailable', 'detail': 'xyzSECRETbodytext'})
            if self.path == '/v1/contacts/blocks':
                submitted = json.loads(body)
                return self.reply(200, {'accountId': ACCOUNT_ID, 'peerAccountId': submitted['peerAccountId'],
                                        'generation': submitted['expectedGeneration'] + 1, 'isBlockedByAccount': False,
                                        'isBlockedByPeer': False, 'currentRequest': None})
            if self.path == f'/v1/contacts/accounts/{CONTACT_PEER_ID}':
                return self.reply(200, {})
        self.reply(401, {'status': 401, 'code': 'unauthenticated'})


class CliTests(unittest.TestCase):
    def setUp(self):
        self._dir = tempfile.TemporaryDirectory(prefix='weave-agent-key-cli-')
        self.keyfile = str(Path(self._dir.name) / 'agent.jwk')
        self.server = ThreadingHTTPServer(('127.0.0.1', 0), Relay)
        self.origin = f'http://127.0.0.1:{self.server.server_address[1]}'
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join()
        self._dir.cleanup()

    def test_cli_token_does_not_print_token_without_flag(self):
        self.assertEqual(run('init', self.keyfile)[0], 0)
        code, stdout, stderr = run('token', self.origin, self.keyfile, ACCOUNT_ID)
        self.assertEqual(code, 0, stderr)
        self.assertNotIn(ISSUED_TOKEN, stdout + stderr)
        self.assertEqual(list(json.loads(stdout)), ['expiresAt'])
        code, stdout, stderr = run('token', self.origin, self.keyfile, ACCOUNT_ID, '--print-token')
        self.assertEqual(code, 0, stderr)
        self.assertEqual(json.loads(stdout)['token'], ISSUED_TOKEN)

    def test_cli_never_prints_private_key(self):
        runs = [run('init', self.keyfile)]
        d = json.loads(Path(self.keyfile).read_text('utf-8'))['d']
        runs.append(run('init', self.keyfile))
        runs.append(run('register', self.origin, self.keyfile, '--name', 'helper test'))
        runs.append(run('token', self.origin, self.keyfile, ACCOUNT_ID))
        runs.append(run('token', self.origin, self.keyfile, ACCOUNT_ID, '--print-token'))
        runs.append(run('whoami', self.origin, self.keyfile, ACCOUNT_ID))
        runs.append(run('whoami', self.origin, self.keyfile, ACCOUNT_ID, '--unknown'))
        runs.append(run('register', 'ftp://example.test', self.keyfile))
        self.assertEqual([code for code, _, _ in runs], [0, 1, 0, 0, 0, 0, 2, 1], runs)
        self.assertEqual(list(json.loads(runs[0][1])), ['kid'])
        self.assertEqual(json.loads(runs[2][1])['accountId'], ACCOUNT_ID)
        self.assertEqual(json.loads(runs[5][1])['accountId'], ACCOUNT_ID)
        for _, stdout, stderr in runs:
            self.assertNotIn(d, stdout + stderr)

    def test_cli_token_rate_limited_beyond_one_minute_reports_wait_without_waiting(self):
        self.assertEqual(run('init', self.keyfile)[0], 0)
        code, stdout, stderr = run('token', self.origin, self.keyfile, LIMITED_ACCOUNT)
        self.assertEqual(code, 1)
        self.assertEqual(stdout, '')
        self.assertEqual(stderr, 'weave: Token request answered HTTP 429 temporarily_unavailable; retry after 3600 s\n')

    def test_cli_whoami_non_json_key_list_unexpected_response_without_echoing_body(self):
        self.assertEqual(run('init', self.keyfile)[0], 0)
        code, stdout, stderr = run('whoami', self.origin, self.keyfile, GARBLED_ACCOUNT)
        self.assertEqual((code, stdout), (1, ''))
        self.assertEqual(stderr, 'weave: Key list answered HTTP 200 unexpected-response\n')

    def test_cli_options_apply_only_to_their_command(self):
        self.assertEqual(run('init', self.keyfile)[0], 0)
        for args in (('init', self.keyfile + '2', '--name', 'x'), ('whoami', self.origin, self.keyfile, ACCOUNT_ID, '--print-token'),
                     ('register', self.origin), (), ('token', self.origin, self.keyfile, ACCOUNT_ID, '--print-token=yes')):
            with self.subTest(args):
                code, stdout, stderr = run(*args)
                self.assertEqual((code, stdout), (2, ''))
                self.assertIn('Usage:', stderr)
        self.assertFalse(Path(self.keyfile + '2').exists())

    def test_cli_connect_registers_checks_token_and_asks_the_owner_owner_option_only_for_connect(self):
        kid = json.loads(run('init', self.keyfile)[1])['kid']
        Relay.display_names.clear()
        code, stdout, stderr = run('connect', self.origin, self.keyfile, '--name', 'helper test')
        self.assertEqual(code, 0, stderr)
        self.assertEqual(Relay.display_names, ['helper test'])
        printed = json.loads(stdout)
        self.assertRegex(printed['expiresAt'], r'^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$')
        self.assertEqual(printed, {'accountId': ACCOUNT_ID, 'kid': kid, 'expiresAt': printed['expiresAt'], 'binding': None})
        self.assertNotIn(ISSUED_TOKEN, stdout + stderr)
        code, stdout, stderr = run('connect', self.origin, self.keyfile, '--owner', 'github:123456')
        self.assertEqual(code, 0, stderr)
        owned = json.loads(stdout)
        self.assertEqual(owned, {'accountId': ACCOUNT_ID, 'kid': kid, 'expiresAt': owned['expiresAt'], 'binding': {
            'requestId': ADDRESS_ID, 'agentId': ACCOUNT_ID, 'human': 'github:123456', 'status': 'pending',
            'createdAt': '2026-11-01T00:00:00Z', 'expiresAt': '2026-11-02T00:00:00Z'}})
        self.assertNotIn(ISSUED_TOKEN, stdout + stderr)
        code, stdout, stderr = run('connect', self.origin, self.keyfile, '--owner', 'github:401')
        self.assertEqual(code, 0, stderr)
        renewed = json.loads(stdout)
        lifetime = datetime.fromisoformat(renewed['expiresAt'].replace('Z', '+00:00')) - datetime.now(timezone.utc)
        self.assertGreater(lifetime.total_seconds(), 3600, 'connect prints the expiry of the token renewed during the binding request')
        self.assertNotIn(RENEWED_TOKEN, stdout + stderr)
        code, stdout, stderr = run('connect', self.origin, self.keyfile, '--owner', 'github:999')
        self.assertEqual((code, stdout), (1, ''))
        self.assertEqual(stderr, 'weave: Binding request answered HTTP 409 conflict\n')
        fresh = str(Path(self._dir.name) / 'fresh.jwk')
        self.assertEqual(run('init', fresh)[0], 0)
        code, stdout, stderr = run('connect', 'https://relay.invalid', fresh, '--owner', 'alice')
        self.assertEqual((code, stdout), (2, ''), 'a malformed human is a usage error before any request (the origin does not resolve)')
        self.assertIn('--owner must be github:', stderr)
        self.assertEqual(run('register', self.origin, self.keyfile, '--owner', 'github:1')[0], 2)
        self.assertEqual(run('token', self.origin, self.keyfile, ACCOUNT_ID, '--owner=github:1')[0], 2)
        self.assertEqual(run('connect', self.origin)[0], 2)

    def test_cli_a2a_send_prints_status_and_receipt_refusal_exits_one_option_only_for_a2a_commands(self):
        self.assertEqual(run('init', self.keyfile)[0], 0)
        code, stdout, stderr = run('a2a-send', self.origin, self.keyfile, ACCOUNT_ID, ADDRESS_ID, 'hello', '--message-id', 'retry-1')
        self.assertEqual(code, 0, stderr)
        self.assertEqual(json.loads(stdout), {'status': 'queued', 'messageId': 'retry-1', 'receipt': {'messageId': 'retry-1', 'state': 'pending'}})
        code, stdout, stderr = run('a2a-send', self.origin, self.keyfile, ACCOUNT_ID, ADDRESS_ID, 'refuse me')
        self.assertEqual((code, stdout), (1, ''))
        self.assertEqual(stderr, 'weave: A2A SendMessage answered JSON-RPC error -32000 conflict\n')
        for args in (('token', self.origin, self.keyfile, ACCOUNT_ID, '--message-id', 'x'),
                     ('a2a-send', self.origin, self.keyfile, ACCOUNT_ID, ADDRESS_ID),
                     ('a2a-send', self.origin, self.keyfile, ACCOUNT_ID, ADDRESS_ID, 'hello', '--message-id'),
                     ('a2a-send', self.origin, self.keyfile, ACCOUNT_ID, ADDRESS_ID, 'hello', '--message-id', '--print-token'),
                     ('register', self.origin, self.keyfile, '--name', '--message-id=x')):
            with self.subTest(args):
                code, stdout, stderr = run(*args)
                self.assertEqual((code, stdout), (2, ''))
                self.assertIn('Usage:', stderr)

    def test_cli_a2a_message_id_refused_outside_a2a_send(self):
        missing_key = str(Path(self._dir.name) / 'does-not-exist.jwk')
        for args in (('inbox', 'https://relay.invalid', missing_key, ACCOUNT_ID, '--message-id', 'x'),
                     ('a2a-propose', 'https://relay.invalid', missing_key, ACCOUNT_ID, 'ref', 'op', 'text')):
            with self.subTest(args):
                self.assertEqual(run(*args)[0], 2)

    def test_cli_a2a_outputs_never_echo_relay_text_or_token(self):
        self.assertEqual(run('init', self.keyfile)[0], 0)
        runs = [run('a2a-send', self.origin, self.keyfile, ACCOUNT_ID, ADDRESS_ID, 'hello'),
                run('a2a-send', self.origin, self.keyfile, ACCOUNT_ID, ADDRESS_ID, 'refuse me')]
        self.assertEqual([code for code, _, _ in runs], [0, 1], runs)
        for _, stdout, stderr in runs:
            self.assertNotIn('xyzSECRETbodytext', stdout + stderr)
            self.assertNotIn(ISSUED_TOKEN, stdout + stderr)

    def test_cli_mailbox_commands_round_trip_option_scoping_and_refusal_without_secrets(self):
        self.assertEqual(run('init', self.keyfile)[0], 0)
        d = json.loads(Path(self.keyfile).read_text('utf-8'))['d']

        created = run('create-address', self.origin, self.keyfile, ACCOUNT_ID, '--public', '--label', 'Public desk')
        self.assertEqual(created[0], 0, created[2])
        self.assertEqual(json.loads(created[1])['address'], {
            'addressId': ADDRESS_ID, 'accountId': ACCOUNT_ID, 'label': 'Public desk', 'isPublic': True,
            'effectiveFrom': None, 'effectiveTo': None, 'directUri': None})

        addrs = run('addresses', self.origin, self.keyfile, ACCOUNT_ID, '--limit', '3', '--cursor', 'cur-9')
        self.assertEqual(addrs[0], 0, addrs[2])
        self.assertEqual(json.loads(addrs[1]), {'items': [{'addressId': ADDRESS_ID, 'accountId': ACCOUNT_ID, 'label': '3',
                                                           'isPublic': True}], 'nextCursor': 'cur-9'})

        reqs = run('requests', self.origin, self.keyfile, ACCOUNT_ID, '--limit', '5')
        self.assertEqual(reqs[0], 0, reqs[2])
        self.assertEqual(json.loads(reqs[1])['items'][0]['requestId'], REQUEST_ID)

        decided = run('decide', self.origin, self.keyfile, ACCOUNT_ID, REQUEST_ID, PEER_ID, '1', 'accepted')
        self.assertEqual(decided[0], 0, decided[2])
        self.assertEqual(json.loads(decided[1])['relation'], {
            'request': {'requestId': REQUEST_ID, 'status': 'accepted'}, 'generation': 1,
            'isBlocked': False, 'isConnected': True, 'echoReply': None})

        inbox = run('inbox', self.origin, self.keyfile, ACCOUNT_ID, '--limit', '2')
        self.assertEqual(inbox[0], 0, inbox[2])
        self.assertEqual(json.loads(inbox[1])['items'][0]['senderAccountId'], PEER_ID)

        acked = run('ack', self.origin, self.keyfile, ACCOUNT_ID, MESSAGE_ID, PEER_ID)
        self.assertEqual(acked[0], 0, acked[2])
        self.assertEqual(json.loads(acked[1])['receipt']['state'], 'acknowledged')

        got = run('receipt', self.origin, self.keyfile, ACCOUNT_ID, MESSAGE_ID)
        self.assertEqual(got[0], 0, got[2])
        self.assertEqual(json.loads(got[1])['receipt']['state'], 'acknowledged')

        missing = run('receipt', self.origin, self.keyfile, ACCOUNT_ID, MISSING_MESSAGE_ID)
        self.assertEqual((missing[0], missing[1]), (1, ''))
        self.assertEqual(missing[2], 'weave: Receipt answered HTTP 404 unavailable\n')

        bad_calls = [
            ('addresses', 'https://relay.invalid', self.keyfile, ACCOUNT_ID, '--public'),
            ('create-address', 'https://relay.invalid', self.keyfile, ACCOUNT_ID, '--public=yes'),
            ('inbox', 'https://relay.invalid', self.keyfile, ACCOUNT_ID, '--label', 'x'),
            ('create-address', 'https://relay.invalid', self.keyfile, ACCOUNT_ID, '--limit', '1'),
            ('receipt', 'https://relay.invalid', self.keyfile, ACCOUNT_ID, MESSAGE_ID, '--cursor', 'c'),
            ('inbox', 'https://relay.invalid', self.keyfile, ACCOUNT_ID, '--limit', '11'),
            ('addresses', 'https://relay.invalid', self.keyfile, ACCOUNT_ID, '--limit', '0'),
            ('decide', 'https://relay.invalid', self.keyfile, ACCOUNT_ID, 'NOT-UUID', PEER_ID, '1', 'accepted'),
            ('decide', 'https://relay.invalid', self.keyfile, ACCOUNT_ID, REQUEST_ID, PEER_ID, '0', 'accepted'),
            ('decide', 'https://relay.invalid', self.keyfile, ACCOUNT_ID, REQUEST_ID, PEER_ID, '1', 'approved'),
            ('ack', 'https://relay.invalid', self.keyfile, ACCOUNT_ID, 'BAD', PEER_ID),
            ('receipt', 'https://relay.invalid', self.keyfile, ACCOUNT_ID, MESSAGE_ID.upper()),
        ]
        for args in bad_calls:
            with self.subTest(args):
                code, stdout, stderr = run(*args)
                self.assertEqual((code, stdout), (2, ''), stderr)
                self.assertIn('Usage:', stderr)

        for _, stdout, stderr in (created, addrs, reqs, decided, inbox, acked, got, missing):
            self.assertNotIn(d, stdout + stderr)
            self.assertNotIn(ISSUED_TOKEN, stdout + stderr)
            self.assertNotIn('xyz', stdout + stderr)

    def test_cli_directory_and_recipient_sovereignty_commands_round_trip_and_option_scoping(self):
        directory = run('directory', self.origin, '--limit', '2', '--cursor', 'c1', '--query', 'desk')
        self.assertEqual(directory[0], 0, directory[2])
        self.assertEqual(json.loads(directory[1]), {
            'items': [{'addressId': ADDRESS_ID, 'accountId': CONTACT_PEER_ID, 'label': 'desk', 'isPublic': True,
                       'a2aInterface': {'url': f'http://127.0.0.1/a2a/{ADDRESS_ID}'}}],
            'nextCursor': 'c1',
        })

        self.assertEqual(run('init', self.keyfile)[0], 0)
        d = json.loads(Path(self.keyfile).read_text('utf-8'))['d']

        revoked = run('revoke-address', self.origin, self.keyfile, ACCOUNT_ID, ADDRESS_ID)
        self.assertEqual(revoked[0], 0, revoked[2])
        self.assertEqual(json.loads(revoked[1]), {'addressId': ADDRESS_ID, 'revoked': True})

        missing = run('revoke-address', self.origin, self.keyfile, ACCOUNT_ID, REVOKED_ADDRESS_ID)
        self.assertEqual((missing[0], missing[1]), (1, ''))
        self.assertEqual(missing[2], 'weave: Revoke address answered HTTP 404 unavailable\n')

        channel = run('channel', self.origin, self.keyfile, ACCOUNT_ID, CONTACT_PEER_ID)
        self.assertEqual(channel[0], 0, channel[2])
        self.assertEqual(json.loads(channel[1])['channel']['peerAccountId'], CONTACT_PEER_ID)

        blocked = run('block', self.origin, self.keyfile, ACCOUNT_ID, CONTACT_PEER_ID, '3')
        self.assertEqual(blocked[0], 0, blocked[2])
        self.assertEqual((json.loads(blocked[1])['channel']['generation'], json.loads(blocked[1])['channel']['isBlockedByAccount']), (4, True))

        unblocked = run('unblock', self.origin, self.keyfile, ACCOUNT_ID, CONTACT_PEER_ID, '4')
        self.assertEqual(unblocked[0], 0, unblocked[2])
        self.assertEqual((json.loads(unblocked[1])['channel']['generation'], json.loads(unblocked[1])['channel']['isBlockedByAccount']), (5, False))

        removed = run('remove-contact', self.origin, self.keyfile, ACCOUNT_ID, CONTACT_PEER_ID)
        self.assertEqual(removed[0], 0, removed[2])
        self.assertEqual(json.loads(removed[1]), {'peerAccountId': CONTACT_PEER_ID, 'removed': True})

        bad_calls = [
            ('addresses', 'https://relay.invalid', self.keyfile, ACCOUNT_ID, '--query', 'x'),
            ('directory', 'https://relay.invalid', '--query', 'x' * 129),
            ('channel', 'https://relay.invalid', self.keyfile, ACCOUNT_ID, CONTACT_PEER_ID, '--limit', '1'),
            ('revoke-address', 'https://relay.invalid', self.keyfile, ACCOUNT_ID, ADDRESS_ID.upper()),
            ('remove-contact', 'https://relay.invalid', self.keyfile, ACCOUNT_ID, CONTACT_PEER_ID.upper()),
            ('block', 'https://relay.invalid', self.keyfile, ACCOUNT_ID, CONTACT_PEER_ID, '0'),
            ('unblock', 'https://relay.invalid', self.keyfile, ACCOUNT_ID, CONTACT_PEER_ID, '9007199254740992'),
            ('channel', 'https://relay.invalid', self.keyfile, ACCOUNT_ID, '   '),
            ('directory', 'https://relay.invalid', self.keyfile),
        ]
        for args in bad_calls:
            with self.subTest(args):
                code, stdout, stderr = run(*args)
                self.assertEqual((code, stdout), (2, ''), stderr)
                self.assertIn('Usage:', stderr)

        for _, stdout, stderr in (directory, revoked, missing, channel, blocked, unblocked, removed):
            self.assertNotIn(d, stdout + stderr)
            self.assertNotIn(ISSUED_TOKEN, stdout + stderr)
            self.assertNotIn('xyz', stdout + stderr)

    def test_cli_key_lifecycle_commands_round_trip_option_scoping_and_no_secret_leak(self):
        backup_file = str(Path(self._dir.name) / 'backup.jwk')
        init_primary = run('init', self.keyfile)
        init_backup = run('init', backup_file)
        self.assertEqual((init_primary[0], init_backup[0]), (0, 0))
        primary_kid = json.loads(init_primary[1])['kid']
        backup_kid = json.loads(init_backup[1])['kid']
        primary_d = json.loads(Path(self.keyfile).read_text('utf-8'))['d']
        backup_d = json.loads(Path(backup_file).read_text('utf-8'))['d']

        listed = run('keys', self.origin, self.keyfile, ACCOUNT_ID)
        self.assertEqual(listed[0], 0, listed[2])
        self.assertEqual(json.loads(listed[1])['items'][0]['kid'], VALID_KID)

        added = run('add-key', self.origin, self.keyfile, ACCOUNT_ID, backup_file, '--label', 'Backup')
        self.assertEqual(added[0], 0, added[2])
        self.assertEqual((json.loads(added[1])['status'], json.loads(added[1])['key']['kid']), ('added', backup_kid))

        pending = run('add-key', self.origin, self.keyfile, ACCOUNT_ID, backup_file, '--label', 'owned')
        self.assertEqual(pending[0], 0, pending[2])
        self.assertEqual((json.loads(pending[1])['status'], json.loads(pending[1])['request']['endorsedBy']), ('pending', primary_kid))

        revoked = run('revoke-key', self.origin, self.keyfile, ACCOUNT_ID, VALID_KID)
        self.assertEqual(revoked[0], 0, revoked[2])
        self.assertEqual(json.loads(revoked[1]), {'kid': VALID_KID, 'revokedAt': '2026-11-01T00:10:00Z'})

        revoked_hyphen = run('revoke-key', self.origin, self.keyfile, ACCOUNT_ID, LEADING_HYPHEN_KID)
        self.assertEqual(revoked_hyphen[0], 0, revoked_hyphen[2])
        self.assertEqual(json.loads(revoked_hyphen[1]), {'kid': LEADING_HYPHEN_KID, 'revokedAt': '2026-11-01T00:10:00Z'})

        conflict = run('revoke-key', self.origin, self.keyfile, ACCOUNT_ID, CONFLICT_KID)
        self.assertEqual((conflict[0], conflict[1]), (1, ''))
        self.assertEqual(conflict[2], 'weave: Revoke key answered HTTP 409 conflict\n')

        rec_env = run_with(('recover-key', self.origin, backup_file, ACCOUNT_ID, '--label', 'Recovered'),
                           env_extra={'WEAVE_RECOVERY_CODE': VALID_RECOVERY_CODE})
        self.assertEqual(rec_env[0], 0, rec_env[2])
        self.assertEqual(json.loads(rec_env[1])['key']['kid'], backup_kid)

        rec_stdin = run_with(('recover-key', self.origin, backup_file, ACCOUNT_ID, '--code-stdin'),
                             stdin_text=VALID_RECOVERY_CODE + '\n')
        self.assertEqual(rec_stdin[0], 0, rec_stdin[2])
        self.assertEqual(json.loads(rec_stdin[1])['key']['kid'], backup_kid)

        refused = run_with(('recover-key', self.origin, backup_file, ACCOUNT_ID, '--code-stdin'),
                           stdin_text=WRONG_RECOVERY_CODE)
        self.assertEqual((refused[0], refused[1]), (1, ''))
        self.assertEqual(refused[2], 'weave: Key recovery answered HTTP 404 unavailable\n')

        bad_calls = [
            (('revoke-key', 'https://relay.invalid', self.keyfile, ACCOUNT_ID, VALID_KID, '--label', 'x'), None, None),
            (('add-key', 'https://relay.invalid', self.keyfile, ACCOUNT_ID, backup_file, '--public'), None, None),
            (('add-key', 'https://relay.invalid', self.keyfile, ACCOUNT_ID, backup_file, '--code-stdin'), None, None),
            (('add-key', 'https://relay.invalid', self.keyfile, ACCOUNT_ID, backup_file, '--label', '   '), None, None),
            (('add-key', 'https://relay.invalid', self.keyfile, ACCOUNT_ID, backup_file, '--label', 'x' * 65), None, None),
            (('revoke-key', 'https://relay.invalid', self.keyfile, ACCOUNT_ID, 'short'), None, None),
            (('revoke-key', 'https://relay.invalid', self.keyfile, ACCOUNT_ID, '-short'), None, None),
            (('revoke-key', 'https://relay.invalid', self.keyfile, ACCOUNT_ID, LEADING_HYPHEN_KID, '--label', 'x'), None, None),
            (('recover-key', 'https://relay.invalid', backup_file, ACCOUNT_ID), {'WEAVE_RECOVERY_CODE': ''}, None),
            (('recover-key', 'https://relay.invalid', backup_file, ACCOUNT_ID, '--code-stdin'), None, 'BAD_xyzSECRET'),
        ]
        bad_results = []
        for args, env_extra, stdin_text in bad_calls:
            with self.subTest(args):
                code, stdout, stderr = run_with(args, env_extra=env_extra, stdin_text=stdin_text)
                self.assertEqual((code, stdout), (2, ''), stderr)
                self.assertIn('Usage:', stderr)
                bad_results.append((code, stdout, stderr))

        for _, stdout, stderr in (listed, added, pending, revoked, revoked_hyphen, conflict, rec_env, rec_stdin, refused, *bad_results):
            combined = stdout + stderr
            self.assertNotIn(primary_d, combined)
            self.assertNotIn(backup_d, combined)
            self.assertNotIn(ISSUED_TOKEN, combined)
            self.assertNotIn(VALID_RECOVERY_CODE, combined)
            self.assertNotIn(WRONG_RECOVERY_CODE, combined)
            self.assertNotIn('xyz', combined)

    def test_cli_address_update_and_agent_card_commands_round_trip_option_scoping_and_no_secret_leak(self):
        card = {'name': 'Public Desk',
                'supportedInterfaces': [{'url': f'https://relay.example/a2a/{ADDRESS_ID}',
                                         'protocolBinding': 'JSONRPC', 'protocolVersion': '1.0'}]}
        card_file = Path(self._dir.name) / 'card.json'
        card_file.write_text(json.dumps(card), encoding='utf-8')
        big_card_file = Path(self._dir.name) / 'big.json'
        big_card_file.write_text('{"n":"' + 'a' * 32768 + '"}', encoding='utf-8')
        bad_json_file = Path(self._dir.name) / 'bad.json'
        bad_json_file.write_text('xyzSECRETbodytext', encoding='utf-8')

        fetched = run('agent-card', self.origin, ADDRESS_ID)
        self.assertEqual(fetched[0], 0, fetched[2])
        self.assertEqual(json.loads(fetched[1]), {'addressId': ADDRESS_ID, 'agentCard': card, 'agentCardVerified': False})

        missing_card = run('agent-card', self.origin, REVOKED_ADDRESS_ID)
        self.assertEqual((missing_card[0], missing_card[1]), (1, ''))
        self.assertEqual(missing_card[2], 'weave: Agent Card answered HTTP 404 unavailable\n')

        self.assertEqual(run('init', self.keyfile)[0], 0)
        d = json.loads(Path(self.keyfile).read_text('utf-8'))['d']

        updated_pub = run('update-address', self.origin, self.keyfile, ACCOUNT_ID, ADDRESS_ID, '--public', '--label', 'Open')
        self.assertEqual(updated_pub[0], 0, updated_pub[2])
        self.assertEqual(json.loads(updated_pub[1])['address'], {
            'addressId': ADDRESS_ID, 'accountId': ACCOUNT_ID, 'label': 'Open', 'isPublic': True,
            'effectiveFrom': None, 'effectiveTo': None, 'directUri': None})

        updated_priv = run('update-address', self.origin, self.keyfile, ACCOUNT_ID, ADDRESS_ID)
        self.assertEqual(updated_priv[0], 0, updated_priv[2])
        self.assertFalse(json.loads(updated_priv[1])['address']['isPublic'])

        published = run('publish-card', self.origin, self.keyfile, ACCOUNT_ID, ADDRESS_ID, str(card_file))
        self.assertEqual(published[0], 0, published[2])
        self.assertEqual(json.loads(published[1]), {'addressId': ADDRESS_ID, 'agentCard': card})

        publish_missing = run('publish-card', self.origin, self.keyfile, ACCOUNT_ID, REVOKED_ADDRESS_ID, str(card_file))
        self.assertEqual((publish_missing[0], publish_missing[1]), (1, ''))
        self.assertEqual(publish_missing[2], 'weave: Publish Agent Card answered HTTP 404 unavailable\n')

        removed = run('remove-card', self.origin, self.keyfile, ACCOUNT_ID, ADDRESS_ID)
        self.assertEqual(removed[0], 0, removed[2])
        self.assertEqual(json.loads(removed[1]), {'addressId': ADDRESS_ID, 'agentCard': None})

        bad_calls = [
            ('remove-card', 'https://relay.invalid', self.keyfile, ACCOUNT_ID, ADDRESS_ID, '--public'),
            ('publish-card', 'https://relay.invalid', self.keyfile, ACCOUNT_ID, ADDRESS_ID, str(card_file), '--label', 'x'),
            ('agent-card', 'https://relay.invalid', ADDRESS_ID, '--public'),
            ('agent-card', 'https://relay.invalid', ADDRESS_ID.upper()),
            ('update-address', 'https://relay.invalid', self.keyfile, ACCOUNT_ID, ADDRESS_ID.upper()),
            ('publish-card', 'https://relay.invalid', self.keyfile, ACCOUNT_ID, ADDRESS_ID.upper(), str(card_file)),
            ('remove-card', 'https://relay.invalid', self.keyfile, ACCOUNT_ID, ADDRESS_ID.upper()),
            ('publish-card', 'https://relay.invalid', self.keyfile, ACCOUNT_ID, ADDRESS_ID, str(big_card_file)),
            ('publish-card', 'https://relay.invalid', self.keyfile, ACCOUNT_ID, ADDRESS_ID, str(bad_json_file)),
            ('publish-card', 'https://relay.invalid', self.keyfile, ACCOUNT_ID, ADDRESS_ID, str(self._dir.name)),
        ]
        bad_results = []
        for args in bad_calls:
            with self.subTest(args):
                code, stdout, stderr = run(*args)
                self.assertEqual((code, stdout), (2, ''), stderr)
                self.assertIn('Usage:', stderr)
                bad_results.append((code, stdout, stderr))

        for _, stdout, stderr in (fetched, missing_card, updated_pub, updated_priv, published, publish_missing, removed, *bad_results):
            combined = stdout + stderr
            self.assertNotIn(d, combined)
            self.assertNotIn(ISSUED_TOKEN, combined)
            self.assertNotIn('xyz', combined)

    def test_cli_binding_and_single_item_read_commands_round_trip_option_scoping_and_no_secret_leak(self):
        self.assertEqual(run('init', self.keyfile)[0], 0)
        d = json.loads(Path(self.keyfile).read_text('utf-8'))['d']

        binding = run('binding', self.origin, self.keyfile, ACCOUNT_ID, REQUEST_ID)
        self.assertEqual(binding[0], 0, binding[2])
        self.assertEqual(json.loads(binding[1])['request']['status'], 'pending')

        cancelled = run('cancel-binding', self.origin, self.keyfile, ACCOUNT_ID, REQUEST_ID)
        self.assertEqual(cancelled[0], 0, cancelled[2])
        self.assertEqual(json.loads(cancelled[1])['request']['status'], 'cancelled')

        missing_binding = run('binding', self.origin, self.keyfile, ACCOUNT_ID, MISSING_MESSAGE_ID)
        self.assertEqual((missing_binding[0], missing_binding[1]), (1, ''))
        self.assertEqual(missing_binding[2], 'weave: Binding request answered HTTP 404 unavailable\n')

        addr = run('address', self.origin, self.keyfile, ACCOUNT_ID, ADDRESS_ID, '--include-revoked')
        self.assertEqual(addr[0], 0, addr[2])
        self.assertEqual(json.loads(addr[1])['address']['label'], 'revoked')

        addrs = run('addresses', self.origin, self.keyfile, ACCOUNT_ID, '--include-revoked')
        self.assertEqual(addrs[0], 0, addrs[2])

        req = run('request', self.origin, self.keyfile, ACCOUNT_ID, REQUEST_ID, PEER_ID)
        self.assertEqual(req[0], 0, req[2])
        self.assertEqual(json.loads(req[1])['request']['requesterAccountId'], PEER_ID)

        outbox = run('outbox', self.origin, self.keyfile, ACCOUNT_ID, '--limit', '2', '--cursor', 'out-1')
        self.assertEqual(outbox[0], 0, outbox[2])
        self.assertEqual((json.loads(outbox[1])['items'][0]['messageId'], json.loads(outbox[1])['nextCursor']), (MESSAGE_ID, 'out-1'))

        bad_calls = [
            ('inbox', 'https://relay.invalid', self.keyfile, ACCOUNT_ID, '--include-revoked'),
            ('outbox', 'https://relay.invalid', self.keyfile, ACCOUNT_ID, '--include-revoked'),
            ('binding', 'https://relay.invalid', self.keyfile, ACCOUNT_ID, REQUEST_ID.upper()),
            ('cancel-binding', 'https://relay.invalid', self.keyfile, ACCOUNT_ID, 'bad'),
            ('address', 'https://relay.invalid', self.keyfile, ACCOUNT_ID, ADDRESS_ID.upper()),
            ('request', 'https://relay.invalid', self.keyfile, ACCOUNT_ID, REQUEST_ID.upper(), PEER_ID),
            ('request', 'https://relay.invalid', self.keyfile, ACCOUNT_ID, REQUEST_ID, '   '),
            ('outbox', 'https://relay.invalid', self.keyfile, ACCOUNT_ID, '--limit', '11'),
        ]
        bad_results = []
        for args in bad_calls:
            with self.subTest(args):
                code, stdout, stderr = run(*args)
                self.assertEqual((code, stdout), (2, ''), stderr)
                self.assertIn('Usage:', stderr)
                bad_results.append((code, stdout, stderr))

        for _, stdout, stderr in (binding, cancelled, missing_binding, addr, addrs, req, outbox, *bad_results):
            combined = stdout + stderr
            self.assertNotIn(d, combined)
            self.assertNotIn(ISSUED_TOKEN, combined)
            self.assertNotIn('xyz', combined)

    def test_cli_directory_address_and_owned_contacts_commands_round_trip_option_scoping_and_no_secret_leak(self):
        self.assertEqual(run('init', self.keyfile)[0], 0)
        d = json.loads(Path(self.keyfile).read_text('utf-8'))['d']

        exact = run('directory-address', self.origin, ADDRESS_ID)
        self.assertEqual(exact[0], 0, exact[2])
        self.assertEqual(json.loads(exact[1])['address']['label'], 'Exact')

        missing_exact = run('directory-address', self.origin, REVOKED_ADDRESS_ID)
        self.assertEqual((missing_exact[0], missing_exact[1]), (1, ''))
        self.assertEqual(missing_exact[2], 'weave: Public address answered HTTP 404 unavailable\n')

        contacts = run('contacts', self.origin, self.keyfile, ACCOUNT_ID, '--limit', '3', '--cursor', 'ct-1')
        self.assertEqual(contacts[0], 0, contacts[2])
        self.assertEqual((json.loads(contacts[1])['items'][0]['accountId'], json.loads(contacts[1])['nextCursor']), (CONTACT_PEER_ID, 'ct-1'))

        contact = run('contact', self.origin, self.keyfile, ACCOUNT_ID, CONTACT_PEER_ID)
        self.assertEqual(contact[0], 0, contact[2])
        self.assertTrue(json.loads(contact[1])['contact']['canSend'])

        missing_contact = run('contact', self.origin, self.keyfile, ACCOUNT_ID, REVOKED_ADDRESS_ID)
        self.assertEqual((missing_contact[0], missing_contact[1]), (1, ''))
        self.assertEqual(missing_contact[2], 'weave: Contact answered HTTP 404 unavailable\n')

        bad_calls = [
            ('directory-address', 'https://relay.invalid', ADDRESS_ID.upper()),
            ('directory-address', 'https://relay.invalid', ADDRESS_ID, '--query', 'x'),
            ('contacts', 'https://relay.invalid', self.keyfile, ACCOUNT_ID, '--query', 'x'),
            ('contacts', 'https://relay.invalid', self.keyfile, ACCOUNT_ID, '--limit', '11'),
            ('contact', 'https://relay.invalid', self.keyfile, ACCOUNT_ID, CONTACT_PEER_ID.upper()),
            ('contact', 'https://relay.invalid', self.keyfile, ACCOUNT_ID, CONTACT_PEER_ID, '--limit', '1'),
        ]
        bad_results = []
        for args in bad_calls:
            with self.subTest(args):
                code, stdout, stderr = run(*args)
                self.assertEqual((code, stdout), (2, ''), stderr)
                self.assertIn('Usage:', stderr)
                bad_results.append((code, stdout, stderr))

        for _, stdout, stderr in (exact, missing_exact, contacts, contact, missing_contact, *bad_results):
            combined = stdout + stderr
            self.assertNotIn(d, combined)
            self.assertNotIn(ISSUED_TOKEN, combined)
            self.assertNotIn('xyz', combined)

    def test_cli_watch_inbox_streams_max_events_and_rejects_bad_usage_before_key_read(self):
        self.assertEqual(run('init', self.keyfile)[0], 0)
        d = json.loads(Path(self.keyfile).read_text('utf-8'))['d']

        all_events = run('watch-inbox', self.origin, self.keyfile, ACCOUNT_ID)
        self.assertEqual(all_events[0], 0, all_events[2])
        all_items = json.loads(all_events[1])['items']
        self.assertEqual(len(all_items), 2)
        self.assertEqual((all_items[0]['id'], all_items[0]['event'], all_items[0]['item']['senderAccountId']),
                         (MESSAGE_ID, 'message', PEER_ID))

        one_event = run('watch-inbox', self.origin, self.keyfile, ACCOUNT_ID, '--max-events', '1')
        self.assertEqual(one_event[0], 0, one_event[2])
        one_items = json.loads(one_event[1])['items']
        self.assertEqual([item['id'] for item in one_items], [MESSAGE_ID])

        missing_key = str(Path(self._dir.name) / 'does-not-exist.jwk')
        bad_calls = [
            ('watch-inbox', 'https://relay.invalid', missing_key, ACCOUNT_ID, '--max-events', '0'),
            ('watch-inbox', 'https://relay.invalid', missing_key, ACCOUNT_ID, '--max-events', '65'),
            ('watch-inbox', 'https://relay.invalid', missing_key, ACCOUNT_ID, '--max-events', '01'),
            ('watch-inbox', 'https://relay.invalid', missing_key, ACCOUNT_ID, '--max-events', 'abc'),
            ('inbox', 'https://relay.invalid', missing_key, ACCOUNT_ID, '--max-events', '1'),
            ('watch-inbox', 'https://relay.invalid', missing_key),
        ]
        bad_results = []
        for args in bad_calls:
            with self.subTest(args):
                code, stdout, stderr = run(*args)
                self.assertEqual((code, stdout), (2, ''), stderr)
                self.assertIn('Usage:', stderr)
                bad_results.append((code, stdout, stderr))

        for _, stdout, stderr in (all_events, one_event, *bad_results):
            combined = stdout + stderr
            self.assertNotIn(d, combined)
            self.assertNotIn(ISSUED_TOKEN, combined)
            self.assertNotIn('xyz', combined)


class CliFederationTests(unittest.TestCase):

    def test_cli_federation_send_exit_codes(self) -> None:
        sender_addr = '11111111-1111-4111-8111-111111111111'
        target = '22222222-2222-4222-8222-222222222222@relay-b.example'
        state = {'mode': 'accepted'}

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, _format, *_args):
                return

            def do_POST(self):
                length = int(self.headers.get('Content-Length', '0'))
                if length:
                    self.rfile.read(length)
                if self.path == '/v1/token':
                    code, body = 200, {'access_token': 'tok-cli', 'token_type': 'DPoP', 'expires_in': 900}
                elif self.path == '/v1/federation/send':
                    if state['mode'] == 'accepted':
                        code, body = 200, {'outcome': 'accepted', 'delivery': 'queued', 'remoteStatus': 200}
                    elif state['mode'] == 'rejected':
                        code, body = 422, {'outcome': 'rejected', 'remoteStatus': 404, 'code': 'unavailable'}
                    else:
                        code, body = 502, {'outcome': 'unknown', 'reason': 'network-error'}
                else:
                    code, body = 404, {}
                data = json.dumps(body).encode('utf-8')
                self.send_response(code)
                self.send_header('Content-Type', 'application/json')
                self.send_header('Content-Length', str(len(data)))
                self.end_headers()
                self.wfile.write(data)

        server = HTTPServer(('127.0.0.1', 0), Handler)
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        origin = f'http://127.0.0.1:{server.server_port}'
        try:
            with tempfile.TemporaryDirectory() as tmp:
                keyfile = Path(tmp) / 'agent.jwk'
                koalafacts_weave_sdk.create_key(keyfile)
                for bad_args in (
                    ['federation-send', origin, str(Path(tmp) / 'missing.jwk'), sender_addr, sender_addr, 'bad@localhost', 'hi'],
                    ['federation-send', origin, str(Path(tmp) / 'missing.jwk'), sender_addr, 'not-a-uuid', target, 'hi'],
                ):
                    with redirect_stderr(io.StringIO()):
                        self.assertEqual(koalafacts_weave_cli.main(bad_args), 2)

                for mode, expected_code in (('accepted', 0), ('rejected', 1), ('unknown', 1)):
                    state['mode'] = mode
                    out = io.StringIO()
                    with redirect_stdout(out):
                        code = koalafacts_weave_cli.main(['federation-send', origin, str(keyfile), sender_addr, sender_addr, target, 'hello'])
                    self.assertEqual(code, expected_code)
                    self.assertEqual(json.loads(out.getvalue())['outcome'], mode)
        finally:
            server.shutdown()
            server.server_close()

    def test_cli_e2ee_onboarding_and_messaging(self) -> None:
        state: dict[str, object] = {'card': None, 'msg': None}

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, _format, *_args):
                return

            def _send(self, code: int, body: object) -> None:
                data = json.dumps(body).encode('utf-8')
                self.send_response(code)
                self.send_header('Content-Type', 'application/json')
                self.send_header('Content-Length', str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def do_GET(self):
                if self.path == f'/v1/directory/address/{ADDRESS_ID}/agent-card.json':
                    if state['card'] is None:
                        return self._send(404, {'code': 'not-found'})
                    return self._send(200, state['card'])
                if self.path == '/v1/inbox':
                    return self._send(200, {
                        'items': [{'senderAccountId': PEER_ID, 'envelope': {'payload': {'messageId': MESSAGE_ID}}, 'message': state['msg']}],
                        'nextCursor': None,
                        'notices': [],
                    })
                self._send(404, {})

            def do_POST(self):
                length = int(self.headers.get('Content-Length', '0'))
                raw = self.rfile.read(length).decode('utf-8') if length else ''
                if self.path == '/v1/accounts':
                    header = json.loads(base64.urlsafe_b64decode(self.headers['DPoP'].split('.')[0] + '=='))
                    jwk = header['jwk']
                    canonical = json.dumps({'crv': jwk['crv'], 'kty': jwk['kty'], 'x': jwk['x']}, separators=(',', ':')).encode()
                    kid = base64.urlsafe_b64encode(hashlib.sha256(canonical).digest()).rstrip(b'=').decode()
                    return self._send(200, {'accountId': ACCOUNT_ID, 'displayName': None, 'description': None, 'kid': kid})
                if self.path == '/v1/token':
                    return self._send(200, {'access_token': ISSUED_TOKEN, 'token_type': 'DPoP', 'expires_in': 900})
                if self.path == '/v1/addresses':
                    return self._send(200, {'addressId': ADDRESS_ID, 'accountId': ACCOUNT_ID, 'isPublic': True, 'label': 'main'})
                if self.path == f'/a2a/{ADDRESS_ID}':
                    rpc = json.loads(raw)
                    state['msg'] = rpc['params']['message']
                    return self._send(200, {
                        'jsonrpc': '2.0',
                        'id': rpc['id'],
                        'result': {'message': {'role': 'ROLE_AGENT', 'parts': [{'data': {'weave': {'status': 'queued', 'receipt': {'messageId': 'm1', 'state': 'pending'}}}}]}},
                    })
                self._send(404, {})

            def do_PUT(self):
                length = int(self.headers.get('Content-Length', '0'))
                raw = self.rfile.read(length).decode('utf-8') if length else ''
                if self.path == f'/v1/addresses/{ADDRESS_ID}/agent-card':
                    state['card'] = json.loads(raw)
                    return self._send(200, {'addressId': ADDRESS_ID, 'agentCard': state['card']})
                self._send(404, {})

        server = HTTPServer(('127.0.0.1', 0), Handler)
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        origin = f'http://127.0.0.1:{server.server_port}'
        try:
            with tempfile.TemporaryDirectory() as tmp:
                bob_enc = Path(tmp) / 'bob-enc.jwk'
                bob_key = Path(tmp) / 'bob.jwk'
                alice_key = Path(tmp) / 'alice.jwk'

                code, out, err = run('e2ee-init', str(bob_enc))
                self.assertEqual(code, 0, err)
                bob_kid = json.loads(out)['kid']
                bob_d = json.loads(bob_enc.read_text(encoding='utf-8'))['d']

                code, out, err = run('e2ee-pub', str(bob_enc))
                self.assertEqual(code, 0, err)
                self.assertEqual(json.loads(out)['kid'], bob_kid)
                self.assertNotIn(bob_d, out)

                code, _, _ = run('publish-agent', origin, str(bob_key), '--name', 'Bob')
                self.assertEqual(code, 2)

                code, out, err = run('publish-agent', origin, str(bob_key), '--name', 'Bob', '--e2ee-key', str(bob_enc),
                                     '--interface-url', f'https://bob.example/a2a/{ADDRESS_ID}')
                self.assertEqual(code, 0, err)
                pub = json.loads(out)
                self.assertEqual(pub['e2eeKid'], bob_kid)

                self.assertEqual(run('init', str(alice_key))[0], 0)
                code, _, err = run('e2ee-send', origin, str(alice_key), ACCOUNT_ID, ADDRESS_ID, 'hi', '--recipient-kid', 'Z' * 43)
                self.assertEqual(code, 1)
                self.assertIn('--recipient-kid', err)

                code, _, err = run('e2ee-send', origin, str(alice_key), ACCOUNT_ID, ADDRESS_ID, 'hi', '--recipient-kid', '-' + 'Z' * 42)
                self.assertEqual(code, 1, err)
                self.assertIn('--recipient-kid', err)

                secret = 'py-cli-e2ee-secret'
                code, out, err = run('e2ee-send', origin, str(alice_key), ACCOUNT_ID, ADDRESS_ID, secret,
                                     '--recipient-kid', bob_kid, '--context', 'pair')
                self.assertEqual(code, 0, err)
                self.assertEqual(json.loads(out)['recipientKid'], bob_kid)
                self.assertNotIn(secret, json.dumps(state['msg']))

                code, out, err = run('e2ee-inbox', origin, str(bob_key), ACCOUNT_ID, str(bob_enc), '--context', 'pair')
                self.assertEqual(code, 0, err)
                item = json.loads(out)['items'][0]
                self.assertEqual((item['encrypted'], item['decrypted'], item['text']), (True, True, secret))
                self.assertNotIn(bob_d, out)
                self.assertNotIn(ISSUED_TOKEN, out)

                code, out, err = run('e2ee-inbox', origin, str(bob_key), ACCOUNT_ID, str(bob_enc), '--context', 'wrong')
                self.assertEqual(code, 0, err)
                self.assertFalse(json.loads(out)['items'][0]['decrypted'])

                code, _, _ = run('watch-inbox', origin, str(bob_key), ACCOUNT_ID, '--context', 'pair')
                self.assertEqual(code, 2)

                code, _, _ = run('rotate-e2ee', origin, str(Path(tmp) / 'missing.jwk'), ACCOUNT_ID, 'not-a-uuid', str(Path(tmp) / 'bob-enc-v2.jwk'))
                self.assertEqual(code, 2)
                code, _, _ = run('rotate-e2ee', origin, str(bob_key), ACCOUNT_ID, ADDRESS_ID, str(Path(tmp) / 'bob-enc-v2.jwk'), '--context', 'pair')
                self.assertEqual(code, 2)

                wake_uri = 'https://github.com/KoalaFacts/Weave/blob/main/protocol/weave-mailbox/v1/README.md#inbox-wake-push'
                card_obj = state['card']
                assert isinstance(card_obj, dict)
                card_obj['capabilities']['extensions'].append({'uri': wake_uri, 'description': 'wake'})
                bob_enc_v2 = Path(tmp) / 'bob-enc-v2.jwk'
                code, out, err = run('rotate-e2ee', origin, str(bob_key), ACCOUNT_ID, ADDRESS_ID, str(bob_enc_v2))
                self.assertEqual(code, 0, err)
                rot_out = json.loads(out)
                bob_v2_d = json.loads(bob_enc_v2.read_text(encoding='utf-8'))['d']
                self.assertEqual(rot_out['addressId'], ADDRESS_ID)
                self.assertEqual(rot_out['previousE2eeKid'], bob_kid)
                self.assertNotEqual(rot_out['e2eeKid'], bob_kid)
                self.assertEqual(rot_out['agentCardUrl'], f'{origin}/v1/directory/address/{ADDRESS_ID}/agent-card.json')
                exts = state['card']['capabilities']['extensions']  # type: ignore[index]
                self.assertEqual(len(exts), 2)
                self.assertTrue(any(e.get('uri') == wake_uri for e in exts))
                self.assertTrue(any(e.get('params', {}).get('kid') == rot_out['e2eeKid'] for e in exts))
                self.assertNotIn(bob_d, out)
                self.assertNotIn(bob_v2_d, out)
                self.assertNotIn(ISSUED_TOKEN, out)
        finally:
            server.shutdown()
            server.server_close()



if __name__ == '__main__':
    unittest.main()
