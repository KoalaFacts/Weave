import base64
import json
import tempfile
import unittest
import uuid
from pathlib import Path

import support  # noqa: F401
from weave_agent_key import (GOVERNED_ACTIONS_EXTENSION, A2aRpcError, AccessToken, HelperOptions, HttpResponse, WeaveHttpError, create_key,
                             execute_a2a_action, get_a2a_action, load_key, propose_a2a_action, send_a2a_message)

ORIGIN = 'https://relay.example'
ACCOUNT_ID = '0f8fad5b-d9cb-469f-a165-70867728950e'
ADDRESS_ID = '7c9e6679-7425-40de-944b-e07fc1f90ae7'
ACTION_ID = '9b2e1c4d-3f5a-4e6b-8c7d-1a2b3c4d5e6f'
TOKEN = AccessToken('T' * 43, '2026-11-01T00:15:00.000Z', ACCOUNT_ID)
SECRET = 'xyzSECRETbodytext'
PENDING = {'actionId': ACTION_ID, 'status': 'pending', 'approvalUrl': ORIGIN + '/account/actions/' + ACTION_ID}


def answer(value, status=200, headers=None):
    return HttpResponse(status, {'Content-Type': 'application/json', **(headers or {})}, json.dumps(value).encode())


def reply(weave):
    return {'jsonrpc': '2.0', 'id': 1, 'result': {'message': {'messageId': 'm', 'role': 'ROLE_AGENT',
                                                            'parts': [{'text': SECRET}, {'data': {'weave': weave}}]}}}


class A2aTests(unittest.TestCase):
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
            return response() if callable(response) else response
        return HelperOptions(transport=transport)

    def sent(self, index=0):
        return json.loads(self.seen[index].body)

    def test_send_a2a_message_queued_posts_one_send_message_and_returns_status_and_receipt_only(self):
        result = send_a2a_message(ORIGIN, self.key, TOKEN, ADDRESS_ID, 'hello', 'retry-1', 'ctx',
                                  self.relay(answer(reply({'status': 'queued', 'receipt': {'messageId': 'r1'}}))))
        self.assertEqual((result.status, result.message_id, result.receipt), ('queued', 'retry-1', {'messageId': 'r1'}))
        self.assertNotIn(SECRET, repr(result))
        self.assertEqual(self.seen[0].url, f'{ORIGIN}/a2a/{ADDRESS_ID}')
        self.assertEqual(self.seen[0].method, 'POST')
        self.assertEqual(self.sent(), {'jsonrpc': '2.0', 'id': 1, 'method': 'SendMessage', 'params': {'message': {
            'messageId': 'retry-1', 'role': 'ROLE_USER', 'parts': [{'text': 'hello'}], 'contextId': 'ctx'}}})
        self.assertEqual(self.seen[0].headers['Authorization'], 'DPoP ' + TOKEN.token)

    def test_send_a2a_message_any_call_sends_json_and_a_dpop_proof_bound_to_the_url(self):
        send_a2a_message(ORIGIN, self.key, TOKEN, ADDRESS_ID, 'hello', 'retry-1', None,
                         self.relay(answer(reply({'status': 'queued', 'receipt': {'messageId': 'r1'}}))))
        headers = self.seen[0].headers
        self.assertEqual(headers['Content-Type'], 'application/json')
        proof = headers['DPoP'].split('.')
        self.assertEqual(len(proof), 3)
        claims = json.loads(base64.urlsafe_b64decode(proof[1] + '=' * (-len(proof[1]) % 4)))
        self.assertEqual((claims['htm'], claims['htu']), ('POST', f'{ORIGIN}/a2a/{ADDRESS_ID}'))
        self.assertIn('ath', claims)

    def test_send_a2a_message_no_message_id_new_uuid_each_call(self):
        options = self.relay(lambda: answer(reply({'status': 'queued', 'receipt': {'messageId': 'r1'}})))
        first = send_a2a_message(ORIGIN, self.key, TOKEN, ADDRESS_ID, 'hello', options=options)
        second = send_a2a_message(ORIGIN, self.key, TOKEN, ADDRESS_ID, 'hello', options=options)
        self.assertNotEqual(first.message_id, second.message_id)
        self.assertEqual(str(uuid.UUID(first.message_id)), first.message_id)
        self.assertEqual(self.sent(0)['params']['message']['messageId'], first.message_id)
        self.assertEqual(self.sent(1)['params']['message']['messageId'], second.message_id)

    def test_propose_a2a_action_pending_posts_governed_action_message_and_returns_action_and_retry_key(self):
        result = propose_a2a_action(ORIGIN, self.key, TOKEN, 'linkedin-main', 'publish_text', 'Episode 12', 'p-1', 'ctx-7',
                                    self.relay(answer(reply({'action': PENDING}))))
        self.assertEqual((result.action, result.message_id), (PENDING, 'p-1'))
        self.assertEqual(self.seen[0].url, f'{ORIGIN}/a2a/actions')
        self.assertEqual(self.sent()['params']['message'], {'messageId': 'p-1', 'role': 'ROLE_USER', 'extensions': [GOVERNED_ACTIONS_EXTENSION],
                                                            'parts': [{'data': {'weave': {'type': 'external-action.propose', 'credentialRef': 'linkedin-main',
                                                                                          'operation': 'publish_text', 'content': 'Episode 12'}}}],
                                                            'contextId': 'ctx-7'})

    def test_get_and_execute_valid_action_id_send_only_type_and_action_id(self):
        options = self.relay(answer(reply({'action': {**PENDING, 'status': 'completed'}})))
        self.assertEqual(get_a2a_action(ORIGIN, self.key, TOKEN, ACTION_ID, options).action['status'], 'completed')
        self.assertEqual(execute_a2a_action(ORIGIN, self.key, TOKEN, ACTION_ID, options).action['status'], 'completed')
        self.assertEqual([self.sent(i)['params']['message']['parts'] for i in range(2)],
                         [[{'data': {'weave': {'type': 'external-action.get', 'actionId': ACTION_ID}}}],
                          [{'data': {'weave': {'type': 'external-action.execute', 'actionId': ACTION_ID}}}]])

    def test_invalid_input_refused_before_any_request(self):
        options = self.relay(answer(reply({'action': PENDING})))
        for bad in ['../v1/keys', ACTION_ID.upper(), '']:
            self.assertRaises(ValueError, send_a2a_message, ORIGIN, self.key, TOKEN, bad, 'x', None, None, options)
            self.assertRaises(ValueError, get_a2a_action, ORIGIN, self.key, TOKEN, bad, options)
            self.assertRaises(ValueError, execute_a2a_action, ORIGIN, self.key, TOKEN, bad, options)
        self.assertRaises(ValueError, send_a2a_message, ORIGIN, self.key, TOKEN, ADDRESS_ID, '', None, None, options)
        self.assertRaises(ValueError, send_a2a_message, ORIGIN, self.key, TOKEN, ADDRESS_ID, 'x', 'has space', None, options)
        for args in [('linkedin-main', 'publish_text', '  '), ('', 'publish_text', 'x'), ('linkedin-main', '', 'x')]:
            self.assertRaises(ValueError, propose_a2a_action, ORIGIN, self.key, TOKEN, *args, None, None, options)
        self.assertEqual(self.seen, [])

    def test_json_rpc_error_safe_code_and_reason_only(self):
        refused = answer({'jsonrpc': '2.0', 'id': 1, 'error': {'code': -32000, 'message': SECRET,
                                                                'data': {'code': 'conflict', 'reason': 'unowned-agent'}}}, headers={'Retry-After': '42'})
        with self.assertRaises(A2aRpcError) as caught:
            propose_a2a_action(ORIGIN, self.key, TOKEN, 'linkedin-main', 'publish_text', 'x', options=self.relay(refused))
        self.assertEqual((caught.exception.rpc_code, caught.exception.code, caught.exception.reason, caught.exception.retry_after),
                         (-32000, 'conflict', 'unowned-agent', 42))
        self.assertEqual(str(caught.exception), 'A2A external-action.propose answered JSON-RPC error -32000 conflict (unowned-agent); retry after 42 s')
        unsafe = answer({'jsonrpc': '2.0', 'id': 1, 'error': {'code': True, 'data': {'code': '<b>' + SECRET, 'reason': '\x1b' + SECRET}}})
        with self.assertRaises(A2aRpcError) as caught:
            send_a2a_message(ORIGIN, self.key, TOKEN, ADDRESS_ID, 'x', options=self.relay(unsafe))
        self.assertEqual((caught.exception.rpc_code, caught.exception.code, caught.exception.reason), (0, 'unexpected-error-code', 'unexpected-error-code'))
        self.assertNotIn('xyz', str(caught.exception))
        with self.assertRaises(WeaveHttpError) as caught:
            get_a2a_action(ORIGIN, self.key, TOKEN, ACTION_ID, self.relay(answer({'code': 'forbidden'}, 403)))
        self.assertEqual((caught.exception.status, caught.exception.code), (403, 'forbidden'))

    def test_unexpected_answer_unexpected_response_without_echoing_body(self):
        answers = [HttpResponse(200, {}, SECRET.encode()), answer({**reply({'action': PENDING}), 'id': 2}),
                   answer({**reply({'action': PENDING}), 'id': True}), answer({**reply({'action': PENDING}), 'jsonrpc': '1.0'}),
                   answer(reply({'status': 'queued', 'receipt': {}})), answer(reply({'action': {**PENDING, 'actionId': SECRET}})),
                   answer(reply({'action': {**PENDING, 'status': 7}})), answer(reply({'action': {**PENDING, 'approvalUrl': 7}})),
                   answer(reply({'action': {'actionId': ACTION_ID, 'status': 'pending'}})),
                   answer({'jsonrpc': '2.0', 'id': 1, 'result': {'task': {'id': SECRET}}})]
        for response in answers:
            with self.assertRaises(WeaveHttpError) as caught:
                propose_a2a_action(ORIGIN, self.key, TOKEN, 'linkedin-main', 'publish_text', 'x', options=self.relay(response))
            self.assertEqual(caught.exception.code, 'unexpected-response')
            self.assertNotIn('xyz', str(caught.exception))
        for status in [{'status': 'read', 'receipt': {}}, {'status': 'queued'}]:
            with self.assertRaises(WeaveHttpError):
                send_a2a_message(ORIGIN, self.key, TOKEN, ADDRESS_ID, 'x', options=self.relay(answer(reply(status))))
        other = {**PENDING, 'actionId': ADDRESS_ID, 'status': 'completed'}
        for call in (get_a2a_action, execute_a2a_action):
            with self.assertRaises(WeaveHttpError) as caught:
                call(ORIGIN, self.key, TOKEN, ACTION_ID, self.relay(answer(reply({'action': other}))))
            self.assertEqual(caught.exception.code, 'unexpected-response')

    def test_answer_javascript_would_not_parse_unexpected_response_never_a_raw_python_error(self):
        deep = b'[' * 100000 + b']' * 100000
        # Otherwise valid answers whose receipt carries NaN or Infinity, which Python's json would read and JSON.parse refuses.
        bodies = [deep] + [json.dumps(reply({'status': 'queued', 'receipt': {'messageId': 'r1', 'n': value}})).encode()
                           for value in (float('nan'), float('inf'))]
        for body in bodies:
            with self.subTest(body[:40]):
                with self.assertRaises(WeaveHttpError) as caught:
                    send_a2a_message(ORIGIN, self.key, TOKEN, ADDRESS_ID, 'x', options=self.relay(HttpResponse(200, {'Content-Type': 'application/json'}, body)))
                self.assertEqual((caught.exception.status, caught.exception.code), (200, 'unexpected-response'))
        with self.assertRaises(WeaveHttpError) as caught:
            get_a2a_action(ORIGIN, self.key, TOKEN, ACTION_ID, self.relay(HttpResponse(403, {'Content-Type': 'application/json'}, deep)))
        self.assertEqual((caught.exception.status, caught.exception.code), (403, None))

    def test_json_rpc_error_integral_float_code_read_as_integer_like_javascript(self):
        for code, expected in ((-32000.0, -32000), (-32000.5, 0)):
            with self.subTest(code):
                with self.assertRaises(A2aRpcError) as caught:
                    send_a2a_message(ORIGIN, self.key, TOKEN, ADDRESS_ID, 'x',
                                     options=self.relay(answer({'jsonrpc': '2.0', 'id': 1, 'error': {'code': code, 'data': {'code': 'conflict'}}})))
                self.assertEqual(caught.exception.rpc_code, expected)


if __name__ == '__main__':
    unittest.main()
