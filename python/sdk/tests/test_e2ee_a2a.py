import base64
import copy
import json
import tempfile
import unittest
from pathlib import Path

import support  # noqa: F401
from koalafacts_weave_sdk import (
    E2EE_EXTENSION_URI, E2EE_MEDIA_TYPE, AccessToken, E2eeError, HelperOptions, HttpResponse,
    build_e2ee_agent_card_extension, build_public_agent_card, create_encryption_key, create_key,
    decrypt_inbox_item, encrypt_payload, extract_e2ee_public_key, extract_inbox_e2ee_envelope,
    load_encryption_key, load_key, send_encrypted_a2a_message,
)

ADDRESS_ID = '11111111-2222-4333-8444-55555555aaaa'
ACCOUNT_ID = '0f8fad5b-d9cb-469f-a165-70867728950e'
DUMMY_TOKEN = AccessToken('T' * 43, '2099-01-01T00:00:00Z', ACCOUNT_ID)


class E2eeA2aTests(unittest.TestCase):

    def test_build_and_extract_extension_verifies_thumbprint(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            created = create_encryption_key(Path(tmp) / 'bob-enc.jwk')
            card = build_public_agent_card('https://relay.example', ADDRESS_ID, 'Bob', e2ee_public_jwk=created.public_jwk)
            self.assertEqual(card['supportedInterfaces'], [{
                'url': f'https://relay.example/a2a/{ADDRESS_ID}',
                'protocolBinding': 'JSONRPC',
                'protocolVersion': '1.0',
            }])
            self.assertEqual(card['defaultInputModes'], ['text/plain', E2EE_MEDIA_TYPE])
            extracted = extract_e2ee_public_key(card)
            self.assertIsNotNone(extracted)
            assert extracted is not None
            self.assertEqual(extracted.kid, created.kid)
            self.assertEqual(extracted.public_jwk, dict(created.public_jwk))
            self.assertTrue(E2EE_EXTENSION_URI.endswith('#e2ee-v1'))

            plain_card = build_public_agent_card('https://relay.example', ADDRESS_ID, 'Plain')
            self.assertIsNone(extract_e2ee_public_key(plain_card))

            bad_kid = copy.deepcopy(card)
            bad_kid['capabilities']['extensions'][0]['params']['kid'] = 'A' * 43
            with self.assertRaises(E2eeError):
                extract_e2ee_public_key(bad_kid)

            dup = copy.deepcopy(card)
            dup['capabilities']['extensions'].append(build_e2ee_agent_card_extension(created.public_jwk))
            with self.assertRaises(E2eeError):
                extract_e2ee_public_key(dup)

            with self.assertRaises(ValueError):
                build_public_agent_card('http://127.0.0.1:8787', ADDRESS_ID, 'Local')

    def test_send_and_decrypt_inbox_item(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            key_path = Path(tmp) / 'alice.jwk'
            create_key(key_path)
            alice = load_key(key_path)
            enc_path = Path(tmp) / 'bob-enc.jwk'
            create_encryption_key(enc_path)
            bob_enc = load_encryption_key(enc_path)

            captured: dict[str, object] = {}
            secret = 'python-e2ee-secret'

            def transport(request):
                captured['body'] = request.body.decode('utf-8')
                payload = {
                    'jsonrpc': '2.0',
                    'id': 1,
                    'result': {'message': {'role': 'ROLE_AGENT', 'parts': [{'data': {'weave': {'status': 'queued', 'receipt': {'messageId': 'm1', 'state': 'pending'}}}}]}},
                }
                return HttpResponse(200, json.dumps(payload).encode('utf-8'), {'content-type': 'application/json'})

            sent = send_encrypted_a2a_message(
                'https://relay.example', alice, DUMMY_TOKEN, ADDRESS_ID, bob_enc.public_jwk, secret,
                message_id='msg-001', context='ctx-1', options=HelperOptions(transport=transport),
            )
            self.assertEqual(sent.status, 'queued')
            self.assertEqual(sent.recipient_kid, bob_enc.kid)
            body_text = str(captured['body'])
            self.assertNotIn(secret, body_text)
            sent_part = json.loads(body_text)['params']['message']['parts'][0]
            self.assertEqual(sent_part['mediaType'], E2EE_MEDIA_TYPE)

            a2a_item = {'senderAccountId': ACCOUNT_ID, 'envelope': {'payload': {'messageId': 'msg-001'}}, 'message': {'parts': [sent_part]}}
            dec = decrypt_inbox_item(bob_enc, a2a_item, context='ctx-1')
            self.assertIsNotNone(dec)
            assert dec is not None
            self.assertEqual(dec.text, secret)
            self.assertEqual(dec.kid, bob_enc.kid)

            with self.assertRaises(E2eeError):
                decrypt_inbox_item(bob_enc, a2a_item, context='wrong')

            env2 = encrypt_payload(bob_enc.public_jwk, 'raw-bytes')
            raw_item = {
                'senderAccountId': ACCOUNT_ID,
                'envelope': {'payload': {'messageId': 'msg-002', 'payloadEncoding': E2EE_MEDIA_TYPE,
                                         'bytes': base64.b64encode(json.dumps(env2).encode('utf-8')).decode('ascii')}},
            }
            dec2 = decrypt_inbox_item(bob_enc, raw_item)
            assert dec2 is not None
            self.assertEqual(dec2.text, 'raw-bytes')

            http_a2a_item = {
                'senderAccountId': ACCOUNT_ID,
                'envelope': {'payload': {'messageId': 'msg-004', 'payloadEncoding': 'application/json',
                                         'bytes': base64.b64encode(json.dumps({'messageId': 'msg-004', 'role': 'ROLE_USER', 'parts': [sent_part]}).encode('utf-8')).decode('ascii')}},
            }
            dec3 = decrypt_inbox_item(bob_enc, http_a2a_item, context='ctx-1')
            assert dec3 is not None
            self.assertEqual(dec3.text, secret)

            plain_item = {'senderAccountId': ACCOUNT_ID, 'envelope': {'payload': {'messageId': 'msg-003'}}, 'message': {'parts': [{'text': 'hi'}]}}
            self.assertIsNone(extract_inbox_e2ee_envelope(plain_item))
            self.assertIsNone(decrypt_inbox_item(bob_enc, plain_item))


if __name__ == '__main__':
    unittest.main()
