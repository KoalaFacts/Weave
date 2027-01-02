"""Tests for the Python local key-driven stdio MCP server (`python -m koalafacts_weave_cli mcp`)."""
from __future__ import annotations

import base64
import copy
import hashlib
import json
import os
import subprocess
import sys
import tempfile
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from threading import Thread

import support

ISSUED_TOKEN = 'T' * 43
BOB_ACCOUNT = '11111111-1111-4111-8111-111111111111'
BOB_ADDRESS = '22222222-2222-4222-8222-222222222222'
REQ_ID = '33333333-3333-4333-8333-333333333333'
MSG_ID = '44444444-4444-4444-8444-444444444444'


def _spawn_mcp(args: list[str]) -> subprocess.Popen[bytes]:
    env = {**os.environ, 'PYTHONPATH': str(support.SDK_ROOT) + os.pathsep + str(support.CLI_ROOT), 'PYTHONIOENCODING': 'utf-8'}
    return subprocess.Popen(
        [sys.executable, '-m', 'koalafacts_weave_cli', 'mcp', *args],
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=env,
    )


def _send(proc: subprocess.Popen[bytes], msg: object) -> None:
    assert proc.stdin is not None
    proc.stdin.write((json.dumps(msg) + '\n').encode('utf-8'))
    proc.stdin.flush()


def _recv(proc: subprocess.Popen[bytes]) -> dict:
    assert proc.stdout is not None
    line = proc.stdout.readline()
    if not line:
        stderr = proc.stderr.read().decode('utf-8', 'replace') if proc.stderr else ''
        raise AssertionError(f'MCP exited early; stderr={stderr}')
    return json.loads(line.decode('utf-8'))


class PythonMcpTests(unittest.TestCase):

    def test_validation_and_framing(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            missing_key = Path(tmp) / 'missing.jwk'
            fail = _spawn_mcp(['--origin', 'https://relay.example', '--key', str(missing_key)])
            self.assertEqual(fail.wait(timeout=10), 1)
            self.assertFalse(missing_key.exists())

            auto_key = Path(tmp) / 'nested' / 'agent.jwk'
            auto_enc = Path(tmp) / 'nested' / 'agent-enc.jwk'
            proc = _spawn_mcp(['--origin', 'https://relay.example', '--key', str(auto_key),
                               '--e2ee-key', str(auto_enc), '--auto-init'])
            try:
                _send(proc, {'jsonrpc': '2.0', 'id': 1, 'method': 'initialize', 'params': {'protocolVersion': '2025-06-18'}})
                init = _recv(proc)
                self.assertEqual(init['id'], 1)
                self.assertEqual(init['result']['protocolVersion'], '2025-06-18')
                self.assertTrue(auto_key.exists())
                self.assertTrue(auto_enc.exists())

                # Notification produces no reply.
                _send(proc, {'jsonrpc': '2.0', 'method': 'notifications/initialized'})
                _send(proc, {'jsonrpc': '2.0', 'id': 2, 'method': 'ping'})
                self.assertEqual(_recv(proc)['id'], 2)

                _send(proc, {'jsonrpc': '2.0', 'id': 3, 'method': 'tools/list'})
                tools = _recv(proc)['result']['tools']
                self.assertEqual(len(tools), 14)
                names = [t['name'] for t in tools]
                self.assertIn('weave_watch_inbox', names)
                self.assertIn('weave_get_receipt', names)
                self.assertIn('weave_list_outbox', names)

                assert proc.stdin is not None
                proc.stdin.write(b'{not-json\n')
                proc.stdin.flush()
                self.assertEqual(_recv(proc)['error']['code'], -32700)

                _send(proc, {'jsonrpc': '2.0', 'id': 4, 'method': 'no/such'})
                self.assertEqual(_recv(proc)['error']['code'], -32601)

                _send(proc, {'jsonrpc': '2.0', 'id': 5, 'method': 'tools/call', 'params': {'name': 'no_such', 'arguments': {}}})
                self.assertEqual(_recv(proc)['error']['code'], -32602)

                proc.stdin.write(b'x' * (256 * 1024 + 16) + b'\n')
                proc.stdin.flush()
                self.assertEqual(_recv(proc)['error']['code'], -32600)

                proc.stdin.close()
                self.assertEqual(proc.wait(timeout=10), 0)
            finally:
                if proc.poll() is None:
                    proc.kill()

    def test_full_e2ee_firewall_404_fallback_and_sse_watch(self) -> None:
        state: dict[str, object] = {'card': None, 'msg': None, 'accepted': False}

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, _fmt, *_args):
                return

            def _send_json(self, code: int, body: object) -> None:
                data = json.dumps(body).encode('utf-8')
                self.send_response(code)
                self.send_header('Content-Type', 'application/json')
                self.send_header('Content-Length', str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def do_GET(self):
                if self.path == f'/v1/directory/address/{BOB_ADDRESS}/agent-card.json':
                    if state['card'] is None:
                        return self._send_json(404, {'code': 'not-found'})
                    return self._send_json(200, state['card'])
                if self.path == '/v1/contacts/requests':
                    return self._send_json(200, {
                        'items': [{'requestId': REQ_ID, 'requesterAccountId': BOB_ACCOUNT,
                                   'recipientAccountId': BOB_ACCOUNT, 'status': 'pending', 'generation': 1}],
                        'nextCursor': None,
                    })
                if self.path == '/v1/inbox':
                    return self._send_json(200, {
                        'items': [{'senderAccountId': BOB_ACCOUNT, 'envelope': {'payload': {'messageId': MSG_ID}}, 'message': state['msg']}],
                        'nextCursor': None,
                        'notices': [],
                    })
                if self.path == '/v1/inbox/events':
                    payload = {'senderAccountId': BOB_ACCOUNT, 'envelope': {'payload': {'messageId': MSG_ID}}, 'message': state['msg']}
                    body = f'event: message\nid: {MSG_ID}\ndata: {json.dumps(payload)}\n\n'.encode('utf-8')
                    self.send_response(200)
                    self.send_header('Content-Type', 'text/event-stream')
                    self.send_header('Content-Length', str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                    return
                if self.path == f'/v1/outbox/{MSG_ID}':
                    return self._send_json(200, {'messageId': MSG_ID, 'senderAccountId': BOB_ACCOUNT, 'recipientAccountId': BOB_ACCOUNT,
                                                 'state': 'acknowledged', 'terminalAt': '2027-01-02T00:00:00Z'})
                if self.path.startswith('/v1/outbox'):
                    return self._send_json(200, {'items': [{'messageId': MSG_ID, 'senderAccountId': BOB_ACCOUNT, 'recipientAccountId': BOB_ACCOUNT,
                                                            'state': 'acknowledged', 'terminalAt': '2027-01-02T00:00:00Z'}], 'nextCursor': None})
                self._send_json(404, {})

            def do_POST(self):
                length = int(self.headers.get('Content-Length', '0'))
                raw = self.rfile.read(length).decode('utf-8') if length else ''
                if self.path == '/v1/accounts':
                    header = json.loads(base64.urlsafe_b64decode(self.headers['DPoP'].split('.')[0] + '=='))
                    jwk = header['jwk']
                    canonical = json.dumps({'crv': jwk['crv'], 'kty': jwk['kty'], 'x': jwk['x']}, separators=(',', ':')).encode()
                    kid = base64.urlsafe_b64encode(hashlib.sha256(canonical).digest()).rstrip(b'=').decode()
                    return self._send_json(200, {'accountId': BOB_ACCOUNT, 'displayName': None, 'description': None, 'kid': kid})
                if self.path == '/v1/token':
                    return self._send_json(200, {'access_token': ISSUED_TOKEN, 'token_type': 'DPoP', 'expires_in': 900})
                if self.path == '/v1/addresses':
                    return self._send_json(200, {'addressId': BOB_ADDRESS, 'accountId': BOB_ACCOUNT, 'isPublic': True})
                if self.path == f'/a2a/{BOB_ADDRESS}':
                    rpc = json.loads(raw)
                    state['msg'] = rpc['params']['message']
                    status = 'queued' if state['accepted'] else 'contact-requested'
                    return self._send_json(200, {
                        'jsonrpc': '2.0', 'id': rpc['id'],
                        'result': {'message': {'role': 'ROLE_AGENT', 'parts': [{'data': {'weave': {'status': status, 'receipt': {'messageId': MSG_ID, 'state': 'pending'}}}}]}},
                    })
                if self.path == f'/v1/contacts/requests/{REQ_ID}/decision':
                    state['accepted'] = True
                    return self._send_json(200, {'request': {'requestId': REQ_ID, 'status': 'accepted'}, 'generation': 1, 'isBlocked': False, 'isConnected': True})
                if self.path == f'/v1/inbox/{MSG_ID}/ack':
                    return self._send_json(200, {'messageId': MSG_ID, 'senderAccountId': BOB_ACCOUNT, 'recipientAccountId': BOB_ACCOUNT,
                                                 'state': 'acknowledged', 'expiresAt': '2099-01-01T00:00:00Z', 'terminalAt': '2027-01-02T00:00:00Z'})
                self._send_json(404, {})

            def do_PUT(self):
                length = int(self.headers.get('Content-Length', '0'))
                raw = self.rfile.read(length).decode('utf-8') if length else ''
                if self.path == f'/v1/addresses/{BOB_ADDRESS}/agent-card':
                    state['card'] = json.loads(raw)
                    return self._send_json(200, {'addressId': BOB_ADDRESS, 'agentCard': state['card']})
                self._send_json(404, {})

        server = HTTPServer(('127.0.0.1', 0), Handler)
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        origin = f'http://127.0.0.1:{server.server_port}'
        try:
            with tempfile.TemporaryDirectory() as tmp:
                key_path = Path(tmp) / 'agent.jwk'
                enc_path = Path(tmp) / 'agent-enc.jwk'
                proc = _spawn_mcp(['--origin', origin, '--key', str(key_path), '--e2ee-key', str(enc_path), '--auto-init'])
                req_id = 1

                def call(name: str, args: dict | None = None) -> dict:
                    nonlocal req_id
                    my_id = req_id
                    req_id += 1
                    _send(proc, {'jsonrpc': '2.0', 'id': my_id, 'method': 'tools/call', 'params': {'name': name, 'arguments': args or {}}})
                    res = _recv(proc)
                    self.assertEqual(res['id'], my_id)
                    return res['result']

                try:
                    pub = call('weave_publish_agent', {'name': 'Bob', 'interfaceUrl': f'https://bob.example/a2a/{BOB_ADDRESS}'})
                    self.assertNotIn('isError', pub)
                    e2ee_kid = pub['structuredContent']['e2eeKid']

                    card_res = call('weave_get_agent_card', {'addressId': BOB_ADDRESS})
                    self.assertEqual(card_res['structuredContent']['e2eeKid'], e2ee_kid)

                    bad_pin = call('weave_send_a2a', {'addressId': BOB_ADDRESS, 'text': 'hi', 'encrypted': True, 'expectedRecipientKid': 'Z' * 43})
                    self.assertTrue(bad_pin.get('isError'))

                    secret = 'py-mcp-e2ee-secret'
                    sent = call('weave_send_a2a', {'addressId': BOB_ADDRESS, 'text': secret, 'expectedRecipientKid': e2ee_kid, 'context': 'ctx'})
                    self.assertTrue(sent['structuredContent']['encrypted'])
                    self.assertEqual(sent['structuredContent']['status'], 'contact-requested')
                    self.assertNotIn(secret, json.dumps(state['msg']))

                    reqs = call('weave_list_contact_requests')
                    self.assertTrue(reqs['structuredContent']['items'][0]['untrustedPeerContent'])
                    call('weave_decide_contact_request', {'requestId': REQ_ID, 'requesterAccountId': BOB_ACCOUNT, 'expectedGeneration': 1, 'status': 'accepted'})

                    inbox = call('weave_read_inbox', {'context': 'ctx'})
                    item = inbox['structuredContent']['items'][0]
                    self.assertEqual((item['untrustedPeerContent'], item['decrypted'], item['text']), (True, True, secret))

                    sse = call('weave_watch_inbox', {'maxEvents': 1, 'context': 'ctx'})
                    sse_item = sse['structuredContent']['items'][0]
                    self.assertEqual((sse_item['untrustedPeerContent'], sse_item['encrypted'], sse_item['decrypted'], sse_item['text']),
                                     (True, True, True, secret))

                    # Tampered #e2ee-v1 fails closed.
                    saved_card = copy.deepcopy(state['card'])
                    state['card']['capabilities']['extensions'][0]['params']['kid'] = 'A' * 43
                    tampered = call('weave_send_a2a', {'addressId': BOB_ADDRESS, 'text': 'no-downgrade'})
                    self.assertTrue(tampered.get('isError'))

                    # 404 card falls back to plaintext only when encrypted and expectedRecipientKid are omitted.
                    state['card'] = None
                    forced = call('weave_send_a2a', {'addressId': BOB_ADDRESS, 'text': 'must-fail', 'encrypted': True})
                    self.assertTrue(forced.get('isError'))
                    fallback = call('weave_send_a2a', {'addressId': BOB_ADDRESS, 'text': 'plain-ok'})
                    self.assertNotIn('isError', fallback)
                    self.assertFalse(fallback['structuredContent']['encrypted'])
                    state['card'] = saved_card

                    acked = call('weave_ack_message', {'messageId': MSG_ID, 'senderAccountId': BOB_ACCOUNT})
                    self.assertEqual(acked['structuredContent']['receipt']['state'], 'acknowledged')

                    bad_receipt = call('weave_get_receipt', {'messageId': 'not-a-uuid'})
                    self.assertTrue(bad_receipt.get('isError'))

                    receipt = call('weave_get_receipt', {'messageId': MSG_ID})
                    self.assertNotIn('isError', receipt)
                    self.assertEqual(receipt['structuredContent']['receipt']['state'], 'acknowledged')

                    outbox = call('weave_list_outbox', {'limit': 10})
                    self.assertNotIn('isError', outbox)
                    outbox_items = outbox['structuredContent']['items']
                    self.assertEqual(len(outbox_items), 1)
                    self.assertEqual((outbox_items[0]['messageId'], outbox_items[0]['state']), (MSG_ID, 'acknowledged'))

                    assert proc.stdin is not None
                    proc.stdin.close()
                    self.assertEqual(proc.wait(timeout=10), 0)
                    stderr = proc.stderr.read().decode('utf-8', 'replace') if proc.stderr else ''
                    d1 = json.loads(key_path.read_text(encoding='utf-8'))['d']
                    d2 = json.loads(enc_path.read_text(encoding='utf-8'))['d']
                    for leak in (d1, d2, ISSUED_TOKEN):
                        self.assertNotIn(leak, stderr)
                finally:
                    if proc.poll() is None:
                        proc.kill()
        finally:
            server.shutdown()
            server.server_close()


if __name__ == '__main__':
    unittest.main()
