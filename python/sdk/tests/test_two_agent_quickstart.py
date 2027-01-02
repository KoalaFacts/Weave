import base64
import hashlib
import importlib.util
import json
import os
import subprocess
import sys
import threading
import unittest
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

import support  # noqa: F401  (ensures cryptography check and SDK sys.path setup)

_QUICKSTART_PATH = Path(__file__).resolve().parents[3] / 'examples' / 'two-agent-quickstart' / 'run.py'
_SPEC = importlib.util.spec_from_file_location('weave_two_agent_quickstart', _QUICKSTART_PATH)
assert _SPEC is not None and _SPEC.loader is not None
_QUICKSTART = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(_QUICKSTART)


def _decode_jwt_segment(token: str, index: int) -> dict:
    raw = token.split('.')[index]
    return json.loads(base64.urlsafe_b64decode(raw + '=' * (-len(raw) % 4)).decode('utf-8'))


def _jwk_thumbprint(jwk: dict) -> str:
    canonical = json.dumps({'crv': jwk['crv'], 'kty': jwk['kty'], 'x': jwk['x']}, separators=(',', ':')).encode('utf-8')
    return base64.urlsafe_b64encode(hashlib.sha256(canonical).digest()).rstrip(b'=').decode('ascii')


def _start_fake_relay():
    lock = threading.Lock()
    state = {
        'tokens': {},
        'issued_tokens': [],
        'addresses': {},
        'cards': {},
        'requests': [],
        'accepted': set(),
        'inbox': {},
        'receipts': {},
        'a2a_bodies': [],
    }

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, _format, *_args):
            return

        def _send(self, status: int, body: object) -> None:
            data = json.dumps(body).encode('utf-8')
            self.send_response(status)
            self.send_header('Content-Type', 'application/json')
            self.send_header('Content-Length', str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def _body(self) -> str:
            length = int(self.headers.get('Content-Length', '0'))
            return self.rfile.read(length).decode('utf-8') if length else ''

        def _account(self) -> str | None:
            auth = self.headers.get('Authorization', '')
            if not auth.startswith('DPoP '):
                return None
            return state['tokens'].get(auth[5:])

        def do_POST(self):
            raw = self._body()
            path = urlsplit(self.path).path
            if path == '/v1/accounts':
                jwk = _decode_jwt_segment(self.headers['DPoP'], 0)['jwk']
                kid = _jwk_thumbprint(jwk)
                account_id = str(uuid.uuid4())
                data = json.loads(raw) if raw else {}
                with lock:
                    state['inbox'][account_id] = []
                return self._send(200, {
                    'accountId': account_id,
                    'displayName': data.get('displayName'),
                    'description': data.get('description'),
                    'kid': kid,
                })
            if path == '/v1/token':
                form = parse_qs(raw)
                assertion = form['client_assertion'][0]
                claims = _decode_jwt_segment(assertion, 1)
                account_id = claims['sub']
                tok = f'tok-{uuid.uuid4().hex}'
                with lock:
                    state['tokens'][tok] = account_id
                    state['issued_tokens'].append(tok)
                return self._send(200, {'access_token': tok, 'token_type': 'DPoP', 'expires_in': 900})

            caller = self._account()
            if caller is None:
                return self._send(401, {'status': 401, 'code': 'unauthenticated'})

            if path == '/v1/addresses':
                data = json.loads(raw) if raw else {}
                address_id = str(uuid.uuid4())
                view = {
                    'addressId': address_id,
                    'accountId': caller,
                    'isPublic': bool(data.get('isPublic', False)),
                    'label': data.get('label'),
                }
                with lock:
                    state['addresses'][address_id] = view
                return self._send(200, view)

            if path.startswith('/a2a/'):
                address_id = path[len('/a2a/'):]
                with lock:
                    addr = state['addresses'].get(address_id)
                if addr is None:
                    return self._send(404, {'status': 404, 'code': 'unavailable'})
                recipient = addr['accountId']
                rpc = json.loads(raw)
                msg = rpc['params']['message']
                msg_id = str(uuid.uuid4())
                encoded_msg = base64.b64encode(json.dumps(msg, separators=(',', ':')).encode('utf-8')).decode('ascii')
                with lock:
                    state['a2a_bodies'].append(raw)
                    pair = (caller, recipient)
                    if pair in state['accepted']:
                        status = 'queued'
                    else:
                        status = 'contact-requested'
                        state['requests'].append({
                            'requestId': str(uuid.uuid4()),
                            'requesterAccountId': caller,
                            'recipientAccountId': recipient,
                            'status': 'pending',
                            'generation': 1,
                        })
                    receipt = {
                        'messageId': msg_id,
                        'senderAccountId': caller,
                        'recipientAccountId': recipient,
                        'state': 'pending',
                        'terminalAt': None,
                    }
                    state['receipts'][msg_id] = receipt
                    state['inbox'][recipient].append({
                        'senderAccountId': caller,
                        'envelope': {
                            'payload': {
                                'messageId': msg_id,
                                'payloadEncoding': 'application/json',
                                'bytes': encoded_msg,
                            },
                        },
                    })
                return self._send(200, {
                    'jsonrpc': '2.0',
                    'id': rpc['id'],
                    'result': {'message': {'role': 'ROLE_AGENT', 'parts': [{'data': {'weave': {'status': status, 'receipt': receipt}}}]}},
                })

            if path.startswith('/v1/contacts/requests/') and path.endswith('/decision'):
                request_id = path[len('/v1/contacts/requests/'):-len('/decision')]
                data = json.loads(raw)
                with lock:
                    req = next((r for r in state['requests'] if r['requestId'] == request_id and r['recipientAccountId'] == caller), None)
                    if req is None:
                        return self._send(404, {'status': 404, 'code': 'unavailable'})
                    req['status'] = data['status']
                    req['generation'] += 1
                    connected = data['status'] == 'accepted'
                    if connected:
                        state['accepted'].add((req['requesterAccountId'], caller))
                    gen = req['generation']
                return self._send(200, {
                    'request': {'requestId': request_id, 'status': data['status']},
                    'generation': gen,
                    'isBlocked': False,
                    'isConnected': connected,
                })

            if path.startswith('/v1/inbox/') and path.endswith('/ack'):
                message_id = path[len('/v1/inbox/'):-len('/ack')]
                data = json.loads(raw)
                with lock:
                    receipt = state['receipts'].get(message_id)
                    if receipt is None or receipt['recipientAccountId'] != caller or receipt['senderAccountId'] != data['senderAccountId']:
                        return self._send(404, {'status': 404, 'code': 'unavailable'})
                    receipt['state'] = 'acknowledged'
                    receipt['terminalAt'] = '2027-01-02T00:00:00Z'
                    state['inbox'][caller] = [
                        item for item in state['inbox'][caller]
                        if item['envelope']['payload']['messageId'] != message_id
                    ]
                    out = dict(receipt)
                return self._send(200, out)

            self._send(404, {'status': 404, 'code': 'unavailable'})

        def do_PUT(self):
            raw = self._body()
            path = urlsplit(self.path).path
            caller = self._account()
            if caller is None:
                return self._send(401, {'status': 401, 'code': 'unauthenticated'})
            if path.startswith('/v1/addresses/') and path.endswith('/agent-card'):
                address_id = path[len('/v1/addresses/'):-len('/agent-card')]
                card = json.loads(raw)
                with lock:
                    state['cards'][address_id] = card
                return self._send(200, {'addressId': address_id, 'agentCard': card})
            self._send(404, {'status': 404, 'code': 'unavailable'})

        def do_GET(self):
            path = urlsplit(self.path).path
            if path.startswith('/v1/directory/address/') and path.endswith('/agent-card.json'):
                address_id = path[len('/v1/directory/address/'):-len('/agent-card.json')]
                with lock:
                    card = state['cards'].get(address_id)
                if card is None:
                    return self._send(404, {'status': 404, 'code': 'unavailable'})
                return self._send(200, card)

            caller = self._account()
            if caller is None:
                return self._send(401, {'status': 401, 'code': 'unauthenticated'})

            if path == '/v1/contacts/requests':
                with lock:
                    items = [dict(r) for r in state['requests'] if r['recipientAccountId'] == caller]
                return self._send(200, {'items': items, 'nextCursor': None})
            if path == '/v1/inbox':
                with lock:
                    items = list(state['inbox'].get(caller, []))
                return self._send(200, {'items': items, 'nextCursor': None, 'notices': []})
            if path.startswith('/v1/outbox/'):
                message_id = path[len('/v1/outbox/'):]
                with lock:
                    receipt = state['receipts'].get(message_id)
                    if receipt is None or receipt['senderAccountId'] != caller:
                        return self._send(404, {'status': 404, 'code': 'unavailable'})
                    out = dict(receipt)
                return self._send(200, out)
            self._send(404, {'status': 404, 'code': 'unavailable'})

    server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return server, thread, f'http://127.0.0.1:{server.server_port}', state


class TwoAgentQuickstartTests(unittest.TestCase):
    def test_plaintext_quickstart_completes_intro_ping_ack_and_receipt(self) -> None:
        server, thread, origin, _ = _start_fake_relay()
        try:
            summary = _QUICKSTART.run_two_agent_quickstart(origin)
            self.assertNotEqual(summary['aliceAccountId'], summary['bobAccountId'])
            self.assertEqual(summary['introStatus'], 'contact-requested')
            self.assertEqual(summary['pingStatus'], 'queued')
            self.assertEqual(summary['receiptState'], 'acknowledged')
            self.assertIs(summary['encrypted'], False)
            self.assertNotIn('bobE2eeKid', summary)
        finally:
            server.shutdown()
            server.server_close()
            thread.join()

    def test_e2ee_quickstart_encrypts_on_wire_and_decrypts_http_inbox(self) -> None:
        server, thread, origin, state = _start_fake_relay()
        try:
            summary = _QUICKSTART.run_two_agent_quickstart(
                origin,
                e2ee=True,
                interface_url='https://bob.example/a2a/00000000-0000-0000-0000-000000000000',
            )
            self.assertNotEqual(summary['aliceAccountId'], summary['bobAccountId'])
            self.assertEqual(summary['introStatus'], 'contact-requested')
            self.assertEqual(summary['pingStatus'], 'queued')
            self.assertEqual(summary['receiptState'], 'acknowledged')
            self.assertIs(summary['encrypted'], True)
            self.assertEqual(len(summary['bobE2eeKid']), 43)
            self.assertEqual(len(state['a2a_bodies']), 2)
            for body in state['a2a_bodies']:
                self.assertIn('application/vnd.weave.e2ee.v1+json', body)
                self.assertNotIn('Hello Bob from quickstart', body)
                self.assertNotIn('"text":"ping"', body)
        finally:
            server.shutdown()
            server.server_close()
            thread.join()

    def test_cli_entrypoint_outputs_summary_without_tokens_and_rejects_missing_origin(self) -> None:
        missing = subprocess.run(
            [sys.executable, str(_QUICKSTART_PATH)],
            capture_output=True, text=True, encoding='utf-8', timeout=30,
        )
        self.assertEqual(missing.returncode, 2)
        self.assertIn('Usage:', missing.stderr)

        server, thread, origin, state = _start_fake_relay()
        try:
            env = {**os.environ, 'PYTHONPATH': str(support.PACKAGE_ROOT), 'PYTHONIOENCODING': 'utf-8'}
            done = subprocess.run(
                [
                    sys.executable, str(_QUICKSTART_PATH),
                    '--origin', origin,
                    '--e2ee',
                    '--interface-url', 'https://bob.example/a2a/00000000-0000-0000-0000-000000000000',
                ],
                capture_output=True, text=True, encoding='utf-8', env=env, timeout=30,
            )
            self.assertEqual(done.returncode, 0, done.stderr)
            summary = json.loads(done.stdout)
            self.assertIs(summary['encrypted'], True)
            self.assertEqual(summary['receiptState'], 'acknowledged')
            combined = done.stdout + done.stderr
            for tok in state['issued_tokens']:
                self.assertNotIn(tok, combined)
        finally:
            server.shutdown()
            server.server_close()
            thread.join()


if __name__ == '__main__':
    unittest.main()
