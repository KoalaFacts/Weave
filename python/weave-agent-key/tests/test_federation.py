import base64
import io
import json
import os
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from threading import Thread

import support  # noqa: F401 - imports the package from this checkout and skips without cryptography
from weave_agent_key.cli import main as cli_main
from weave_agent_key.client import AccessToken, HelperOptions, HttpResponse, WeaveHttpError
from weave_agent_key.federation import (FederationError, canonical_relay_origin, parse_federated_address,
                                        send_federated_message, sign_federation_request, verify_federation_request)
from weave_agent_key.key import create_key, load_key

VECTORS_PATH = Path(__file__).resolve().parents[3] / 'protocol' / 'weave-mailbox' / 'federation-v1' / 'vectors.json'


class FederationTests(unittest.TestCase):
    def test_origins_and_addresses(self) -> None:
        vectors = json.loads(VECTORS_PATH.read_text('utf-8'))
        self.assertEqual(canonical_relay_origin('https://relay-a.example'), 'https://relay-a.example')
        self.assertEqual(canonical_relay_origin('https://Relay-A.Example/'), 'https://relay-a.example')
        self.assertEqual(canonical_relay_origin('https://relay-a.example:8443'), 'https://relay-a.example:8443')
        for bad in vectors['invalidOrigins']:
            with self.assertRaises(FederationError, msg=bad):
                canonical_relay_origin(bad)
        parsed = parse_federated_address('11111111-1111-4111-8111-111111111111@relay-a.example:8443')
        self.assertEqual(parsed.address_id, '11111111-1111-4111-8111-111111111111')
        self.assertEqual(parsed.host, 'relay-a.example:8443')
        self.assertEqual(parsed.origin, 'https://relay-a.example:8443')
        for bad in vectors['invalidAddresses']:
            with self.assertRaises(FederationError, msg=bad):
                parse_federated_address(bad)

    def test_cross_language_vectors(self) -> None:
        vectors = json.loads(VECTORS_PATH.read_text('utf-8'))
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / 'relay.jwk'
            path.write_text(json.dumps(vectors['relayPrivateJwk']), 'utf-8')
            if os.name != 'nt':
                os.chmod(path, 0o600)
            key = load_key(path)
            self.assertEqual(key.kid, vectors['kid'])
            signed = sign_federation_request(
                key,
                issuer_origin=vectors['claims']['iss'],
                audience_origin=vectors['claims']['aud'],
                sender_address_id='11111111-1111-4111-8111-111111111111',
                recipient_address_id='22222222-2222-4222-8222-222222222222',
                body=vectors['body'],
                iat=vectors['claims']['iat'],
                nonce=vectors['claims']['nonce'],
            )
            self.assertEqual(signed, vectors['signature'])
            verified = verify_federation_request(
                vectors['signature'],
                vectors['relayPublicJwk'],
                expected_audience=vectors['claims']['aud'],
                body=vectors['body'],
                now=vectors['nowEpochSeconds'],
            )
            self.assertEqual(verified.iss, vectors['claims']['iss'])
            self.assertEqual(verified.sender, vectors['claims']['sender'])
            self.assertEqual(verified.body_sha256, vectors['bodySha256'])

            with self.assertRaises(FederationError):
                verify_federation_request(vectors['signature'], vectors['relayPublicJwk'],
                                          expected_audience=vectors['claims']['aud'], body=vectors['body'] + ' ',
                                          now=vectors['nowEpochSeconds'])
            with self.assertRaises(FederationError):
                verify_federation_request(vectors['signature'], vectors['relayPublicJwk'],
                                          expected_audience='https://other.example', body=vectors['body'],
                                          now=vectors['nowEpochSeconds'])
            with self.assertRaises(FederationError):
                verify_federation_request(vectors['signature'], vectors['relayPublicJwk'],
                                          expected_audience=vectors['claims']['aud'], body=vectors['body'],
                                          now=vectors['nowEpochSeconds'] + 301)
            parts = vectors['signature'].split('.')
            sig_raw = bytearray(base64.urlsafe_b64decode(parts[2] + '=' * (-len(parts[2]) % 4)))
            sig_raw[0] ^= 1
            tampered = f'{parts[0]}.{parts[1]}.{base64.urlsafe_b64encode(sig_raw).rstrip(b"=").decode("ascii")}'
            with self.assertRaises(FederationError):
                verify_federation_request(tampered, vectors['relayPublicJwk'],
                                          expected_audience=vectors['claims']['aud'], body=vectors['body'],
                                          now=vectors['nowEpochSeconds'])

    def test_send_federated_message_outcomes_and_validation(self) -> None:
        vectors = json.loads(VECTORS_PATH.read_text('utf-8'))
        sender_addr = '11111111-1111-4111-8111-111111111111'
        target = '22222222-2222-4222-8222-222222222222@relay-b.example'
        token = AccessToken(token='tok-123', expires_at='2027-01-01T01:00:00.000Z', account_id=sender_addr)
        origin = 'https://relay-a.example'
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / 'relay.jwk'
            path.write_text(json.dumps(vectors['relayPrivateJwk']), 'utf-8')
            if os.name != 'nt':
                os.chmod(path, 0o600)
            key = load_key(path)

            called = 0

            def no_fetch(_req):
                nonlocal called
                called += 1
                raise AssertionError('must not call transport')

            opts_no = HelperOptions(transport=no_fetch, now=lambda: 1798761600.0)
            for args in (
                ('bad', target, 'hi'),
                (sender_addr, 'bad@localhost', 'hi'),
                (sender_addr, target, None),
            ):
                with self.assertRaises(FederationError):
                    send_federated_message(origin, key, token, args[0], args[1], args[2], options=opts_no)
            with self.assertRaises(FederationError):
                send_federated_message(origin, key, token, sender_addr, target, 'hi', data=b'x', options=opts_no)
            with self.assertRaises(FederationError):
                send_federated_message(origin, key, token, sender_addr, target, data=b'x' * 65537, options=opts_no)
            with self.assertRaises(FederationError):
                send_federated_message(origin, key, token, sender_addr, target, 'hi', ttl_seconds=10, options=opts_no)
            self.assertEqual(called, 0)

            def reply(status: int, body: dict, headers: dict | None = None):
                return HelperOptions(
                    now=lambda: 1798761600.0,
                    transport=lambda _req: HttpResponse(status=status, headers=headers or {'Content-Type': 'application/json'},
                                                        body=json.dumps(body).encode('utf-8')),
                )

            accepted = send_federated_message(origin, key, token, sender_addr, target, 'hello',
                                              options=reply(200, {'outcome': 'accepted', 'delivery': 'queued', 'receipt': {'state': 'pending'}}))
            self.assertEqual(accepted.outcome, 'accepted')
            self.assertEqual(accepted.delivery, 'queued')

            rejected = send_federated_message(origin, key, token, sender_addr, target, 'blocked',
                                              options=reply(422, {'outcome': 'rejected', 'remoteStatus': 404, 'code': 'unavailable'}))
            self.assertEqual(rejected.outcome, 'rejected')
            self.assertEqual(rejected.remote_status, 404)
            self.assertEqual(rejected.code, 'unavailable')

            limited = send_federated_message(origin, key, token, sender_addr, target, 'slow',
                                             options=reply(429, {'outcome': 'rejected', 'remoteStatus': 429, 'code': 'capacity'},
                                                           {'Content-Type': 'application/problem+json', 'Retry-After': '42'}))
            self.assertEqual(limited.outcome, 'rejected')
            self.assertEqual(limited.retry_after, 42)

            unknown = send_federated_message(origin, key, token, sender_addr, target, 'lost',
                                             options=reply(502, {'outcome': 'unknown', 'remoteStatus': 503, 'reason': 'remote-error'}))
            self.assertEqual(unknown.outcome, 'unknown')
            self.assertEqual(unknown.reason, 'remote-error')

            with self.assertRaises(WeaveHttpError) as ctx:
                send_federated_message(origin, key, token, sender_addr, target, 'off',
                                       options=reply(404, {'code': 'unavailable'}))
            self.assertEqual(ctx.exception.status, 404)
            self.assertEqual(ctx.exception.code, 'unavailable')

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
                create_key(keyfile)
                for bad_args in (
                    ['federation-send', origin, str(Path(tmp) / 'missing.jwk'), sender_addr, sender_addr, 'bad@localhost', 'hi'],
                    ['federation-send', origin, str(Path(tmp) / 'missing.jwk'), sender_addr, 'not-a-uuid', target, 'hi'],
                ):
                    with redirect_stderr(io.StringIO()):
                        self.assertEqual(cli_main(bad_args), 2)

                for mode, expected_code in (('accepted', 0), ('rejected', 1), ('unknown', 1)):
                    state['mode'] = mode
                    out = io.StringIO()
                    with redirect_stdout(out):
                        code = cli_main(['federation-send', origin, str(keyfile), sender_addr, sender_addr, target, 'hello'])
                    self.assertEqual(code, expected_code)
                    self.assertEqual(json.loads(out.getvalue())['outcome'], mode)
        finally:
            server.shutdown()
            server.server_close()


if __name__ == '__main__':
    unittest.main()
