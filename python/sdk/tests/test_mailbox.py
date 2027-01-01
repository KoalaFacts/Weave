import json
import tempfile
import unittest
from pathlib import Path

import support  # noqa: F401
from koalafacts_weave_sdk import (AccessToken, HelperOptions, HttpResponse, WeaveHttpError, ack_message, create_address, create_key,
                             decide_contact_request, get_address, get_contact_request, get_receipt, list_addresses,
                             list_contact_requests, list_inbox, list_outbox, load_key)

ORIGIN = 'https://relay.example'
ACCOUNT_ID = '0f8fad5b-d9cb-469f-a165-70867728950e'
PEER_ID = '11111111-2222-4333-8444-555555555555'
ADDRESS_ID = '7c9e6679-7425-40de-944b-e07fc1f90ae7'
REQUEST_ID = '22222222-3333-4444-8555-66666666aaaa'
MESSAGE_ID = '33333333-4444-7555-8666-77777777bbbb'
TOKEN = AccessToken('T' * 43, '2026-11-01T00:15:00.000Z', ACCOUNT_ID)
RENEWED_TOKEN = 'R' * 43
SECRET = 'xyzSECRETbodytext'


def answer(value, status=200, headers=None):
    return HttpResponse(status, {'Content-Type': 'application/json', **(headers or {})}, json.dumps(value).encode())


def address_view(**overrides):
    return {'addressId': ADDRESS_ID, 'accountId': ACCOUNT_ID, 'label': 'Main', 'isPublic': True,
            'effectiveFrom': None, 'effectiveTo': None, 'directUri': None, **overrides}


def request_summary(**overrides):
    return {'requestId': REQUEST_ID, 'requesterAccountId': PEER_ID, 'recipientAccountId': ACCOUNT_ID,
            'status': 'pending', 'generation': 2, **overrides}


def receipt_view(**overrides):
    return {'messageId': MESSAGE_ID, 'senderAccountId': ACCOUNT_ID, 'recipientAccountId': PEER_ID, 'state': 'acknowledged',
            'expiresAt': '2026-11-02T00:00:00Z', 'terminalAt': '2026-11-01T00:05:00Z', **overrides}


class MailboxTests(unittest.TestCase):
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

    def test_create_and_list_addresses_send_exact_requests_and_validate_owner(self):
        created = create_address(ORIGIN, self.key, TOKEN, label='Desk', is_public=True,
                                 options=self.relay(answer(address_view(label='Desk'))))
        self.assertEqual(created.address['addressId'], ADDRESS_ID)
        self.assertNotIn(TOKEN.token, repr(created))
        self.assertEqual((self.seen[0].method, self.seen[0].url), ('POST', f'{ORIGIN}/v1/addresses'))
        self.assertEqual(self.sent_body(0), {'isPublic': True, 'label': 'Desk'})
        self.assertEqual(self.seen[0].headers['Authorization'], 'DPoP ' + TOKEN.token)
        self.assertIn('DPoP', self.seen[0].headers)

        listed = list_addresses(ORIGIN, self.key, TOKEN, limit=5, after_cursor='cur-1', include_revoked=True,
                                options=self.relay(answer({'items': [address_view()], 'nextCursor': None})))
        self.assertEqual((len(listed.items), listed.next_cursor), (1, None))
        self.assertNotIn(TOKEN.token, repr(listed))
        self.assertEqual((self.seen[1].method, self.seen[1].url),
                         ('GET', f'{ORIGIN}/v1/addresses?limit=5&afterCursor=cur-1&includeRevoked=true'))

        create_address(ORIGIN, self.key, TOKEN, options=self.relay(answer(address_view(isPublic=False))))
        self.assertEqual(self.sent_body(2), {})

    def test_contact_requests_and_decide_send_exact_body_with_explicit_null_reply(self):
        listed = list_contact_requests(ORIGIN, self.key, TOKEN, limit=10, after_cursor='c2',
                                       options=self.relay(answer({'items': [request_summary()], 'nextCursor': 'c3'})))
        self.assertEqual((listed.items[0]['requestId'], listed.next_cursor), (REQUEST_ID, 'c3'))
        self.assertNotIn(TOKEN.token, repr(listed))
        self.assertEqual(self.seen[0].url, f'{ORIGIN}/v1/contacts/requests?limit=10&afterCursor=c2')

        decided = decide_contact_request(
            ORIGIN, self.key, TOKEN, REQUEST_ID, PEER_ID, '9007199254740991', 'accepted',
            options=self.relay(answer({'request': request_summary(status='accepted'), 'generation': 2,
                                       'isBlocked': False, 'isConnected': True})))
        self.assertTrue(decided.relation['isConnected'])
        self.assertNotIn(TOKEN.token, repr(decided))
        self.assertEqual((self.seen[1].method, self.seen[1].url),
                         ('POST', f'{ORIGIN}/v1/contacts/requests/{REQUEST_ID}/decision'))
        self.assertEqual(self.sent_body(1), {'requesterAccountId': PEER_ID, 'expectedGeneration': 9007199254740991,
                                             'status': 'accepted', 'reply': None})

    def test_inbox_ack_and_receipt_send_exact_requests_and_validate_identities(self):
        inbox = list_inbox(ORIGIN, self.key, TOKEN, limit=2, options=self.relay(
            answer({'items': [{'senderAccountId': PEER_ID, 'envelope': {'payload': {'messageId': MESSAGE_ID}}}],
                    'nextCursor': None, 'notices': [{'kind': 'key'}]})))
        self.assertEqual((len(inbox.items), len(inbox.notices)), (1, 1))
        self.assertNotIn(TOKEN.token, repr(inbox))
        self.assertEqual(self.seen[0].url, f'{ORIGIN}/v1/inbox?limit=2')

        acked = ack_message(ORIGIN, self.key, TOKEN, MESSAGE_ID, PEER_ID,
                            options=self.relay(answer(receipt_view(senderAccountId=PEER_ID, recipientAccountId=ACCOUNT_ID))))
        self.assertEqual(acked.receipt['state'], 'acknowledged')
        self.assertNotIn(TOKEN.token, repr(acked))
        self.assertEqual((self.seen[1].method, self.seen[1].url), ('POST', f'{ORIGIN}/v1/inbox/{MESSAGE_ID}/ack'))
        self.assertEqual(self.sent_body(1), {'senderAccountId': PEER_ID})

        receipt = get_receipt(ORIGIN, self.key, TOKEN, MESSAGE_ID, options=self.relay(answer(receipt_view())))
        self.assertEqual(receipt.receipt['state'], 'acknowledged')
        self.assertNotIn(TOKEN.token, repr(receipt))
        self.assertEqual((self.seen[2].method, self.seen[2].url), ('GET', f'{ORIGIN}/v1/outbox/{MESSAGE_ID}'))

    def test_invalid_input_refused_before_any_request(self):
        options = self.relay(answer({}))
        for bad_limit in (0, 11, True, 1.5):
            self.assertRaises(ValueError, list_addresses, ORIGIN, self.key, TOKEN, limit=bad_limit, options=options)
            self.assertRaises(ValueError, list_contact_requests, ORIGIN, self.key, TOKEN, limit=bad_limit, options=options)
            self.assertRaises(ValueError, list_inbox, ORIGIN, self.key, TOKEN, limit=bad_limit, options=options)
        for bad_cursor in ('', 'x' * 1025):
            self.assertRaises(ValueError, list_inbox, ORIGIN, self.key, TOKEN, after_cursor=bad_cursor, options=options)
        self.assertRaises(ValueError, list_addresses, ORIGIN, self.key, TOKEN, include_revoked='true', options=options)
        self.assertRaises(ValueError, create_address, ORIGIN, self.key, TOKEN, is_public='yes', options=options)
        for bad_uuid in ('../keys', REQUEST_ID.upper(), 'not-a-uuid', ''):
            self.assertRaises(ValueError, decide_contact_request, ORIGIN, self.key, TOKEN, bad_uuid, PEER_ID, 1, 'accepted', options)
            self.assertRaises(ValueError, ack_message, ORIGIN, self.key, TOKEN, bad_uuid, PEER_ID, options)
            self.assertRaises(ValueError, get_receipt, ORIGIN, self.key, TOKEN, bad_uuid, options)
        for bad_gen in (0, -1, True, 1.5, 9007199254740992, '0', '9007199254740992', '1.0', 'abc'):
            self.assertRaises(ValueError, decide_contact_request, ORIGIN, self.key, TOKEN, REQUEST_ID, PEER_ID, bad_gen, 'accepted', options)
        for bad_account in ('', '   ', 'bad\naccount', 'x' * 129):
            self.assertRaises(ValueError, decide_contact_request, ORIGIN, self.key, TOKEN, REQUEST_ID, bad_account, 1, 'accepted', options)
            self.assertRaises(ValueError, ack_message, ORIGIN, self.key, TOKEN, MESSAGE_ID, bad_account, options)
        self.assertRaises(ValueError, decide_contact_request, ORIGIN, self.key, TOKEN, REQUEST_ID, PEER_ID, 1, 'approved', options)
        self.assertEqual(self.seen, [])

    def test_error_and_mismatched_responses_never_echo_body_and_reject_identity_drift(self):
        with self.assertRaises(WeaveHttpError) as caught:
            get_receipt(ORIGIN, self.key, TOKEN, MESSAGE_ID, self.relay(answer({'code': '<b>' + SECRET}, 409)))
        self.assertEqual((caught.exception.status, caught.exception.code), (409, 'unexpected-error-code'))
        self.assertNotIn('xyz', str(caught.exception))

        deep = b'[' * 100000 + b']' * 100000
        bad_bodies = [
            HttpResponse(200, {'Content-Type': 'text/html'}, SECRET.encode()),
            HttpResponse(200, {'Content-Type': 'application/json'}, deep),
            HttpResponse(200, {'Content-Type': 'application/json'}, json.dumps(address_view(n=float('nan'))).encode()),
            HttpResponse(200, {'Content-Type': 'application/json'}, json.dumps(address_view(n=float('inf'))).encode()),
            answer(address_view(accountId=PEER_ID)),
        ]
        for response in bad_bodies:
            with self.assertRaises(WeaveHttpError) as caught:
                create_address(ORIGIN, self.key, TOKEN, options=self.relay(response))
            self.assertEqual(caught.exception.code, 'unexpected-response')
            self.assertNotIn('xyz', str(caught.exception))

        cases = [
            lambda: list_addresses(ORIGIN, self.key, TOKEN, options=self.relay(answer({'items': [address_view(accountId=PEER_ID)], 'nextCursor': None}))),
            lambda: list_contact_requests(ORIGIN, self.key, TOKEN, options=self.relay(answer({'items': [request_summary(generation=0)], 'nextCursor': None}))),
            lambda: list_contact_requests(ORIGIN, self.key, TOKEN, options=self.relay(answer({'items': [request_summary(generation=True)], 'nextCursor': None}))),
            lambda: decide_contact_request(ORIGIN, self.key, TOKEN, REQUEST_ID, PEER_ID, 1, 'accepted',
                                           options=self.relay(answer({'request': request_summary(requestId=ADDRESS_ID), 'generation': 1,
                                                                      'isBlocked': False, 'isConnected': True}))),
            lambda: list_inbox(ORIGIN, self.key, TOKEN, options=self.relay(answer({'items': [], 'nextCursor': None}))),
            lambda: ack_message(ORIGIN, self.key, TOKEN, MESSAGE_ID, PEER_ID,
                                options=self.relay(answer(receipt_view(senderAccountId=ACCOUNT_ID, recipientAccountId=PEER_ID)))),
            lambda: ack_message(ORIGIN, self.key, TOKEN, MESSAGE_ID, PEER_ID,
                                options=self.relay(answer(receipt_view(messageId=ADDRESS_ID, senderAccountId=PEER_ID, recipientAccountId=ACCOUNT_ID)))),
            lambda: get_receipt(ORIGIN, self.key, TOKEN, MESSAGE_ID, options=self.relay(answer(receipt_view(senderAccountId=PEER_ID)))),
            lambda: get_receipt(ORIGIN, self.key, TOKEN, MESSAGE_ID, options=self.relay(answer(receipt_view(state='read')))),
            lambda: get_receipt(ORIGIN, self.key, TOKEN, MESSAGE_ID,
                                options=self.relay(answer({k: v for k, v in receipt_view().items() if k != 'terminalAt'}))),
        ]
        for call in cases:
            with self.assertRaises(WeaveHttpError) as caught:
                call()
            self.assertEqual(caught.exception.code, 'unexpected-response')

    def test_401_renews_token_once_and_returns_renewed_token(self):
        calls = 0

        def respond(request):
            nonlocal calls
            if request.url == f'{ORIGIN}/v1/token':
                return answer({'access_token': RENEWED_TOKEN, 'token_type': 'DPoP', 'expires_in': 900})
            calls += 1
            return answer({'code': 'unauthenticated'}, 401) if calls == 1 else answer(receipt_view())

        result = get_receipt(ORIGIN, self.key, TOKEN, MESSAGE_ID, self.relay(respond))
        self.assertEqual((result.token.token, result.receipt['messageId']), (RENEWED_TOKEN, MESSAGE_ID))
        self.assertEqual([r.url for r in self.seen],
                         [f'{ORIGIN}/v1/outbox/{MESSAGE_ID}', f'{ORIGIN}/v1/token', f'{ORIGIN}/v1/outbox/{MESSAGE_ID}'])

    def test_get_address_get_contact_request_and_list_outbox_send_exact_requests_and_reject_drift(self):
        addr = get_address(ORIGIN, self.key, TOKEN, ADDRESS_ID, options=self.relay(answer(address_view())))
        self.assertEqual(addr.address['addressId'], ADDRESS_ID)
        self.assertNotIn(TOKEN.token, repr(addr))
        self.assertEqual((self.seen[0].method, self.seen[0].url), ('GET', f'{ORIGIN}/v1/addresses/{ADDRESS_ID}'))

        addr_rev = get_address(ORIGIN, self.key, TOKEN, ADDRESS_ID, include_revoked=True,
                               options=self.relay(answer(address_view(revokedAt='2026-11-01T02:00:00Z'))))
        self.assertEqual(addr_rev.address['revokedAt'], '2026-11-01T02:00:00Z')
        self.assertEqual(self.seen[1].url, f'{ORIGIN}/v1/addresses/{ADDRESS_ID}?includeRevoked=true')

        req = get_contact_request(ORIGIN, self.key, TOKEN, REQUEST_ID, PEER_ID, options=self.relay(answer(request_summary())))
        self.assertEqual(req.request['requestId'], REQUEST_ID)
        self.assertNotIn(TOKEN.token, repr(req))
        self.assertEqual(self.seen[2].url, f'{ORIGIN}/v1/contacts/requests/{REQUEST_ID}?requesterAccountId={PEER_ID}')

        outbox = list_outbox(ORIGIN, self.key, TOKEN, limit=4, after_cursor='cur-2',
                             options=self.relay(answer({'items': [receipt_view()], 'nextCursor': 'cur-3'})))
        self.assertEqual((outbox.items[0]['messageId'], outbox.next_cursor), (MESSAGE_ID, 'cur-3'))
        self.assertNotIn(TOKEN.token, repr(outbox))
        self.assertEqual(self.seen[3].url, f'{ORIGIN}/v1/outbox?limit=4&afterCursor=cur-2')

        self.seen.clear()
        options = self.relay(answer({}))
        for bad_uuid in ('../keys', ADDRESS_ID.upper(), 'not-a-uuid', ''):
            self.assertRaises(ValueError, get_address, ORIGIN, self.key, TOKEN, bad_uuid, options=options)
            self.assertRaises(ValueError, get_contact_request, ORIGIN, self.key, TOKEN, bad_uuid, PEER_ID, options)
        self.assertRaises(ValueError, get_address, ORIGIN, self.key, TOKEN, ADDRESS_ID, include_revoked='true', options=options)
        for bad_account in ('', '   ', 'bad\naccount', 'x' * 129):
            self.assertRaises(ValueError, get_contact_request, ORIGIN, self.key, TOKEN, REQUEST_ID, bad_account, options)
        for bad_limit in (0, 11, True, 1.5):
            self.assertRaises(ValueError, list_outbox, ORIGIN, self.key, TOKEN, limit=bad_limit, options=options)
        self.assertEqual(self.seen, [])

        for call in (
            lambda: get_address(ORIGIN, self.key, TOKEN, ADDRESS_ID, options=self.relay(answer(address_view(addressId=REQUEST_ID)))),
            lambda: get_address(ORIGIN, self.key, TOKEN, ADDRESS_ID, options=self.relay(answer(address_view(accountId=PEER_ID)))),
            lambda: get_contact_request(ORIGIN, self.key, TOKEN, REQUEST_ID, PEER_ID,
                                        options=self.relay(answer(request_summary(requestId=ADDRESS_ID)))),
            lambda: get_contact_request(ORIGIN, self.key, TOKEN, REQUEST_ID, PEER_ID,
                                        options=self.relay(answer(request_summary(requesterAccountId=ADDRESS_ID)))),
            lambda: get_contact_request(ORIGIN, self.key, TOKEN, REQUEST_ID, PEER_ID,
                                        options=self.relay(answer(request_summary(requesterAccountId=PEER_ID, recipientAccountId=ADDRESS_ID)))),
            lambda: list_outbox(ORIGIN, self.key, TOKEN, options=self.relay(answer({'items': [receipt_view(senderAccountId=PEER_ID)], 'nextCursor': None}))),
            lambda: list_outbox(ORIGIN, self.key, TOKEN, options=self.relay(answer({'items': [receipt_view(messageId='NOT-UUID')], 'nextCursor': None}))),
            lambda: list_outbox(ORIGIN, self.key, TOKEN, options=self.relay(answer({'items': [receipt_view(state='read')], 'nextCursor': None}))),
        ):
            with self.assertRaises(WeaveHttpError) as caught:
                call()
            self.assertEqual(caught.exception.code, 'unexpected-response')

        calls = 0

        def renew_once(request):
            nonlocal calls
            if request.url == f'{ORIGIN}/v1/token':
                return answer({'access_token': RENEWED_TOKEN, 'token_type': 'DPoP', 'expires_in': 900})
            calls += 1
            return answer({'code': 'unauthenticated'}, 401) if calls == 1 else answer({'items': [receipt_view()], 'nextCursor': None})

        renewed = list_outbox(ORIGIN, self.key, TOKEN, options=self.relay(renew_once))
        self.assertEqual((renewed.token.token, len(renewed.items)), (RENEWED_TOKEN, 1))


if __name__ == '__main__':
    unittest.main()
