"""Two-agent quickstart using koalafacts-weave-sdk with zero extra dependencies.

Mirrors examples/two-agent-quickstart/run.ts: generates temporary mode-0600
Ed25519 keys (and an X25519 key when --e2ee is set), runs register -> public
address -> A2A intro -> accept + ACK -> A2A ping -> inbox read (+ decrypt) +
ACK -> receipt check, and deletes all temporary key files in a finally block.
Never prints or returns private keys or access tokens.
"""
from __future__ import annotations

import argparse
import json
import sys
import tempfile
from pathlib import Path
from typing import Any, Sequence

try:
    import koalafacts_weave_sdk  # noqa: F401
except ImportError:
    _sdk_root = Path(__file__).resolve().parents[2] / 'python' / 'sdk'
    if _sdk_root.is_dir():
        sys.path.insert(0, str(_sdk_root))

from koalafacts_weave_sdk import (  # noqa: E402
    HelperOptions,
    access_token,
    ack_message,
    build_public_agent_card,
    create_address,
    create_encryption_key,
    create_key,
    decide_contact_request,
    decrypt_inbox_item,
    extract_e2ee_public_key,
    get_agent_card,
    get_receipt,
    list_contact_requests,
    list_inbox,
    load_encryption_key,
    load_key,
    publish_agent_card,
    register,
    send_a2a_message,
    send_encrypted_a2a_message,
    service_origin,
)

USAGE = 'Usage: python3 examples/two-agent-quickstart/run.py --origin <https://relay.example> [--e2ee] [--interface-url <https://...>]'


def run_two_agent_quickstart(
    raw_origin: str,
    *,
    e2ee: bool = False,
    interface_url: str | None = None,
    options: HelperOptions | None = None,
) -> dict[str, Any]:
    origin = service_origin(raw_origin)
    use_e2ee = bool(e2ee)
    with tempfile.TemporaryDirectory(prefix='weave-quickstart-') as tmp:
        tmp_path = Path(tmp)
        alice_key_path = tmp_path / 'alice.jwk'
        bob_key_path = tmp_path / 'bob.jwk'
        create_key(alice_key_path)
        create_key(bob_key_path)
        alice_key = load_key(alice_key_path)
        bob_key = load_key(bob_key_path)
        bob_enc = None
        if use_e2ee:
            bob_enc_path = tmp_path / 'bob-enc.jwk'
            create_encryption_key(bob_enc_path)
            bob_enc = load_encryption_key(bob_enc_path)

        alice_reg = register(origin, alice_key, 'Quickstart Alice', options)
        bob_reg = register(origin, bob_key, 'Quickstart Bob', options)
        alice_token = access_token(origin, alice_key, alice_reg.account_id, options)
        bob_token = access_token(origin, bob_key, bob_reg.account_id, options)

        addr_result = create_address(
            origin, bob_key, bob_token, label='Bob quickstart', is_public=True, options=options,
        )
        bob_token = addr_result.token
        bob_address_id = addr_result.address['addressId']

        recipient_public_jwk = None
        if use_e2ee and bob_enc is not None:
            card = build_public_agent_card(
                origin,
                bob_address_id,
                'Quickstart Bob',
                interface_url=interface_url,
                e2ee_public_jwk=bob_enc.public_jwk,
            )
            published = publish_agent_card(origin, bob_key, bob_token, bob_address_id, card, options=options)
            bob_token = published.token
            fetched = get_agent_card(origin, bob_address_id, options)
            extracted = extract_e2ee_public_key(fetched.agent_card)
            if extracted is None or extracted.kid != bob_enc.kid:
                raise RuntimeError('Published Agent Card E2EE key ID did not match Bob encryption key.')
            recipient_public_jwk = extracted.public_jwk

        if use_e2ee and recipient_public_jwk is not None:
            intro = send_encrypted_a2a_message(
                origin, alice_key, alice_token, bob_address_id,
                recipient_public_jwk, 'Hello Bob from quickstart', options=options,
            )
        else:
            intro = send_a2a_message(
                origin, alice_key, alice_token, bob_address_id, 'Hello Bob from quickstart', options=options,
            )
        alice_token = intro.token

        reqs = list_contact_requests(origin, bob_key, bob_token, limit=10, options=options)
        bob_token = reqs.token
        req = next((item for item in reqs.items if item.get('requesterAccountId') == alice_reg.account_id), None)
        if req is None:
            raise RuntimeError('Alice contact request was not found in Bob request list.')

        intro_inbox = list_inbox(origin, bob_key, bob_token, limit=10, options=options)
        bob_token = intro_inbox.token
        intro_item = next((item for item in intro_inbox.items if item.get('senderAccountId') == alice_reg.account_id), None)
        if intro_item is None:
            raise RuntimeError('Alice introduction was not found in Bob inbox.')

        decision = decide_contact_request(
            origin, bob_key, bob_token, req['requestId'], alice_reg.account_id, req['generation'], 'accepted',
            options=options,
        )
        bob_token = decision.token

        intro_payload = intro_item.get('envelope', {}).get('payload', {})
        intro_message_id = intro_payload.get('messageId') if isinstance(intro_payload, dict) else None
        if not isinstance(intro_message_id, str) or not intro_message_id:
            raise RuntimeError('Alice introduction envelope did not carry payload.messageId.')
        intro_ack = ack_message(origin, bob_key, bob_token, intro_message_id, alice_reg.account_id, options=options)
        bob_token = intro_ack.token

        if use_e2ee and recipient_public_jwk is not None:
            ping = send_encrypted_a2a_message(
                origin, alice_key, alice_token, bob_address_id,
                recipient_public_jwk, 'ping', context='quickstart', options=options,
            )
        else:
            ping = send_a2a_message(origin, alice_key, alice_token, bob_address_id, 'ping', options=options)
        alice_token = ping.token
        ping_message_id = ping.receipt.get('messageId')
        if not isinstance(ping_message_id, str) or not ping_message_id:
            raise RuntimeError('Ping receipt did not include messageId.')

        ping_inbox = list_inbox(origin, bob_key, bob_token, limit=10, options=options)
        bob_token = ping_inbox.token
        ping_item = next(
            (
                item for item in ping_inbox.items
                if item.get('senderAccountId') == alice_reg.account_id
                and isinstance(item.get('envelope', {}).get('payload'), dict)
                and item['envelope']['payload'].get('messageId') == ping_message_id
            ),
            None,
        )
        if ping_item is None:
            raise RuntimeError('Alice ping was not found in Bob inbox.')

        if use_e2ee and bob_enc is not None:
            decrypted = decrypt_inbox_item(bob_enc, ping_item, context='quickstart')
            if decrypted is None or decrypted.text != 'ping':
                raise RuntimeError('Decrypted quickstart ping did not match expected plaintext.')

        ping_ack = ack_message(origin, bob_key, bob_token, ping_message_id, alice_reg.account_id, options=options)
        bob_token = ping_ack.token

        receipt = get_receipt(origin, alice_key, alice_token, ping_message_id, options=options)

        summary: dict[str, Any] = {
            'origin': origin,
            'aliceAccountId': alice_reg.account_id,
            'bobAccountId': bob_reg.account_id,
            'bobAddressId': bob_address_id,
            'introStatus': intro.status,
            'pingStatus': ping.status,
            'pingMessageId': ping_message_id,
            'receiptState': receipt.receipt['state'],
            'encrypted': use_e2ee,
        }
        if bob_enc is not None:
            summary['bobE2eeKid'] = bob_enc.kid
        return summary


class _UsageArgumentParser(argparse.ArgumentParser):
    def error(self, message: str) -> None:  # type: ignore[override]
        raise ValueError(message)


def main(argv: Sequence[str] | None = None) -> int:
    parser = _UsageArgumentParser(add_help=False)
    parser.add_argument('--origin')
    parser.add_argument('--e2ee', action='store_true')
    parser.add_argument('--interface-url')
    try:
        args = parser.parse_args(list(sys.argv[1:] if argv is None else argv))
    except ValueError:
        sys.stderr.write(USAGE + '\n')
        return 2
    if not args.origin:
        sys.stderr.write(USAGE + '\n')
        return 2
    try:
        summary = run_two_agent_quickstart(
            args.origin,
            e2ee=bool(args.e2ee),
            interface_url=args.interface_url,
        )
        sys.stdout.write(json.dumps(summary, indent=2) + '\n')
        return 0
    except Exception as error:
        sys.stderr.write(f'{error}\n')
        return 1


if __name__ == '__main__':
    raise SystemExit(main())
