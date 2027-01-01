import base64
import http.server
import json
import tempfile
import threading
import unittest
from pathlib import Path
from urllib.parse import urlsplit

import support
from koalafacts_weave_sdk import (AccessToken, HelperOptions, HttpResponse, MAX_SSE_BYTES, MAX_SSE_EVENTS, WeaveHttpError,
                             create_key, load_key, watch_inbox)

ORIGIN = 'https://relay.example'
ACCOUNT_ID = '0f8fad5b-d9cb-469f-a165-70867728950e'
PEER_ID = '11111111-2222-4333-8444-55555555eeee'
MSG_1 = '33333333-4444-7555-8666-77777777bbbb'
MSG_2 = '44444444-5555-7666-8777-88888888cccc'
TOKEN = AccessToken('T' * 43, '2026-12-29T00:15:00.000Z', ACCOUNT_ID)
RENEWED_TOKEN = 'R' * 43


def event_frame(message_id, sender=PEER_ID, event='message', note='', sep='\n'):
    body = json.dumps({'senderAccountId': sender, 'envelope': {'payload': {'messageId': message_id, 'note': note}}},
                      ensure_ascii=False)
    return f'id: {message_id}{sep}event: {event}{sep}data: {body}{sep}{sep}'


def sse_response(payload, status=200, content_type='text/event-stream; charset=utf-8'):
    raw = payload.encode('utf-8') if isinstance(payload, str) else payload
    return HttpResponse(status, {'Content-Type': content_type}, raw)


class StreamTests(unittest.TestCase):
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

    def test_watch_inbox_parses_crlf_multiline_utf8_trailing_fragment_and_renews_on_401(self):
        pretty = json.dumps({'senderAccountId': PEER_ID, 'envelope': {'payload': {'messageId': MSG_2, 'note': 'é'}}},
                            indent=2, ensure_ascii=False)
        multiline = '\r\n'.join(f'data: {line}' for line in pretty.split('\n'))
        body = (
            ': pending\n\n'
            + event_frame(MSG_1, note='ok')
            + f'id: {MSG_2}\r\nevent: message\r\n{multiline}\r\n\r\n'
            + f'id: {MSG_1}\nevent: message\ndata: {{'
        )
        calls = []

        def respond(request):
            calls.append((request.method, request.url, request.headers.get('Authorization')))
            if len(calls) == 1:
                return HttpResponse(401, {'Content-Type': 'application/json'}, json.dumps({'code': 'unauthenticated'}).encode())
            if len(calls) == 2:
                return HttpResponse(200, {'Content-Type': 'application/json'},
                                    json.dumps({'access_token': RENEWED_TOKEN, 'token_type': 'DPoP', 'expires_in': 900}).encode())
            return sse_response(body)

        result = watch_inbox(ORIGIN, self.key, TOKEN, options=self.relay(respond))
        self.assertEqual(result.token.token, RENEWED_TOKEN)
        self.assertNotIn(RENEWED_TOKEN, repr(result))
        self.assertEqual(len(calls), 3)
        self.assertEqual(calls[0], ('GET', f'{ORIGIN}/v1/inbox/events', f'DPoP {TOKEN.token}'))
        self.assertEqual(calls[1][1], f'{ORIGIN}/v1/token')
        self.assertEqual(calls[2][2], f'DPoP {RENEWED_TOKEN}')
        dpop_payload = json.loads(base64.urlsafe_b64decode(self.seen[2].headers['DPoP'].split('.')[1] + '=='))
        self.assertEqual((dpop_payload['htm'], dpop_payload['htu']), ('GET', f'{ORIGIN}/v1/inbox/events'))
        self.assertTrue(isinstance(dpop_payload.get('ath'), str) and len(dpop_payload['ath']) > 0)
        self.assertEqual(len(result.items), 2)
        self.assertEqual((result.items[0]['id'], result.items[0]['event']), (MSG_1, 'message'))
        self.assertEqual(result.items[1]['item']['envelope']['payload']['note'], 'é')

    def test_watch_inbox_empty_stream_and_max_events(self):
        empty = watch_inbox(ORIGIN, self.key, TOKEN, options=self.relay(sse_response(': pending\n\n')))
        self.assertEqual(empty.items, [])
        self.assertNotIn(TOKEN.token, repr(empty))

        capped = watch_inbox(ORIGIN, self.key, TOKEN, max_events=1,
                             options=self.relay(sse_response(event_frame(MSG_1) + event_frame(MSG_2))))
        self.assertEqual(len(capped.items), 1)
        self.assertEqual(capped.items[0]['id'], MSG_1)

    def test_watch_inbox_validates_max_events_before_calling_transport(self):
        called = False

        def fail_if_called(request):
            nonlocal called
            called = True
            return sse_response('')

        options = HelperOptions(transport=fail_if_called)
        for bad in (True, False, 0, MAX_SSE_EVENTS + 1, -1, '1', 1.5):
            with self.subTest(bad=bad):
                with self.assertRaises(ValueError):
                    watch_inbox(ORIGIN, self.key, TOKEN, max_events=bad, options=options)
        self.assertFalse(called)

    def test_watch_inbox_rejects_bad_content_type_and_http_errors_without_body_leak(self):
        for content_type in ('application/json', ''):
            with self.subTest(content_type=content_type):
                with self.assertRaises(WeaveHttpError) as ctx:
                    watch_inbox(ORIGIN, self.key, TOKEN, options=self.relay(sse_response('{}', content_type=content_type)))
                self.assertEqual(ctx.exception.code, 'unexpected-response')

        with self.assertRaises(WeaveHttpError) as ctx:
            watch_inbox(ORIGIN, self.key, TOKEN, options=self.relay(
                HttpResponse(429, {'Content-Type': 'application/json'}, json.dumps({'code': 'capacity', 'detail': 'SECRET'}).encode())))
        self.assertEqual((ctx.exception.status, ctx.exception.code), (429, 'capacity'))
        self.assertNotIn('SECRET', str(ctx.exception))

    def test_watch_inbox_rejects_malformed_frames_utf8_byte_cap_and_event_cap(self):
        bad_payloads = [
            event_frame(MSG_1, event='other'),
            event_frame('NOT-A-UUID'),
            f'id: {MSG_1}\nevent: message\ndata: {{not-json}}\n\n',
            f'id: {MSG_1}\nevent: message\ndata: {{"senderAccountId":"{PEER_ID}","envelope":{{"payload":{{"messageId":"{MSG_1}","x":NaN}}}}}}\n\n',
            f'id: {MSG_1}\nevent: message\ndata: {json.dumps({"senderAccountId": PEER_ID, "envelope": {"payload": {"messageId": MSG_2}}})}\n\n',
            f'id: {MSG_1}\nevent: message\ndata: {json.dumps({"envelope": {"payload": {"messageId": MSG_1}}})}\n\n',
            b'\xff\xfe',
            b' ' * (MAX_SSE_BYTES + 1),
            event_frame(MSG_1) * (MAX_SSE_EVENTS + 1),
        ]
        for payload in bad_payloads:
            with self.subTest(size=len(payload)):
                with self.assertRaises(WeaveHttpError) as ctx:
                    watch_inbox(ORIGIN, self.key, TOKEN, options=self.relay(sse_response(payload)))
                self.assertEqual(ctx.exception.code, 'unexpected-response')

    def test_watch_inbox_real_loopback_streams_early_close_401_renew_bad_type_and_no_redirect(self):
        release = threading.Event()
        state = {'calls': 0, 'redirect_target': 0}

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_POST(self):
                length = int(self.headers.get('Content-Length') or 0)
                self.rfile.read(length)
                body = json.dumps({'access_token': RENEWED_TOKEN, 'token_type': 'DPoP', 'expires_in': 900}).encode()
                self.send_response(200)
                self.send_header('Content-Type', 'application/json')
                self.send_header('Content-Length', str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def do_GET(self):
                path = urlsplit(self.path).path
                if path == '/target':
                    state['redirect_target'] += 1
                    self.send_response(200)
                    self.send_header('Content-Type', 'text/event-stream')
                    self.end_headers()
                    return
                state['calls'] += 1
                if state['calls'] == 1:
                    # First attempt returns 401 -> helper must renew once.
                    body = b'{"code":"unauthenticated"}'
                    self.send_response(401)
                    self.send_header('Content-Type', 'application/json')
                    self.send_header('Content-Length', str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                    return
                if state['calls'] == 2:
                    # Streaming SSE: emit comment + 1 event, then block until test releases.
                    self.send_response(200)
                    self.send_header('Content-Type', 'text/event-stream')
                    self.send_header('Cache-Control', 'no-store')
                    self.end_headers()
                    self.wfile.write(b': pending\n\n')
                    self.wfile.write(event_frame(MSG_1, note='live').encode('utf-8'))
                    self.wfile.flush()
                    release.wait(timeout=5.0)
                    try:
                        self.wfile.write(event_frame(MSG_2, note='late').encode('utf-8'))
                        self.wfile.flush()
                    except OSError:
                        pass
                    return
                if state['calls'] == 3:
                    body = b'{}'
                    self.send_response(200)
                    self.send_header('Content-Type', 'application/json')
                    self.send_header('Content-Length', str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                    return
                self.send_response(302)
                self.send_header('Location', '/target')
                self.send_header('Content-Length', '0')
                self.end_headers()

        server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        port = server.server_address[1]
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(release.set)
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        origin = f'http://127.0.0.1:{port}'
        options = HelperOptions(timeout=5.0)

        try:
            # Must return after 1st event without waiting for `release`.
            result = watch_inbox(origin, self.key, TOKEN, max_events=1, options=options)
            self.assertEqual(result.token.token, RENEWED_TOKEN)
            self.assertEqual(len(result.items), 1)
            self.assertEqual(result.items[0]['id'], MSG_1)
            self.assertFalse(release.is_set())
        finally:
            release.set()

        with self.assertRaises(WeaveHttpError) as bad_type:
            watch_inbox(origin, self.key, result.token, options=options)
        self.assertEqual(bad_type.exception.code, 'unexpected-response')

        with self.assertRaises(WeaveHttpError) as redirect_err:
            watch_inbox(origin, self.key, result.token, options=options)
        self.assertEqual(redirect_err.exception.status, 302)
        self.assertEqual(state['redirect_target'], 0)


if __name__ == '__main__':
    unittest.main()
