import base64
import json
import os
import tempfile
import unittest
from pathlib import Path

import support  # noqa: F401 - imports the package from this checkout and skips without cryptography
from weave_agent_key.federation import (FederationError, canonical_relay_origin, parse_federated_address,
                                        sign_federation_request, verify_federation_request)
from weave_agent_key.key import load_key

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


if __name__ == '__main__':
    unittest.main()
