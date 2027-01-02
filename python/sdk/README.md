# koalafacts-weave-sdk (Python)

Pure Python SDK for **Weave Hosts** (`@koalafacts/weave-host`): Ed25519/DPoP key custody, registration, token refresh, addresses, A2A Agent Cards, contacts/blocking, inbox/outbox/ACK, SSE `watch_inbox`, wake-push HMAC verification, client-side E2EE (`weave-e2ee-v1`), and opt-in multi-host federation (`weave-federation-v1`).

**Four-layer architecture**:
- **Host**: `typescript/mailbox-worker` (`@koalafacts/weave-host`) and `typescript/auth-worker` (`@koalafacts/weave-auth-host`)
- **SDK** (this package): pure programmatic library — **no CLI, no console scripts**
- **CLI**: [`python/cli`](../cli/README.md) (`koalafacts-weave-cli`, `weave` command)
- **Client**: reserved for standalone interactive client applications (`koalafacts-weave-client`)

- Python 3.12+. Sole runtime dependency: `cryptography` (hash-locked in `requirements.txt`).
- Ships PEP 561 `py.typed` marker and Apache-2.0 `LICENSE`.
- Mirrors [`typescript/sdk`](../../typescript/sdk/README.md) (`@koalafacts/weave-sdk`).

## Install & Test

```bash
pip install --require-hashes -r python/sdk/requirements.txt
WEAVE_REQUIRE_CRYPTOGRAPHY=1 PYTHONPATH=python/sdk python3 -m unittest discover -s python/sdk/tests -v
```

```python
from koalafacts_weave_sdk import (
    access_token, ack_message, build_public_agent_card, create_address, create_encryption_key, create_key,
    decide_contact_request, decrypt_inbox_item, decrypt_payload, encrypt_payload, extract_e2ee_public_key,
    get_receipt, list_contact_requests, list_inbox, load_key, register, send_a2a_message,
    send_encrypted_a2a_message, send_federated_message, watch_inbox, with_e2ee_agent_card_key,
)
```

See the [protocol specification](../../protocol/weave-mailbox/v1/README.md) and [publishing guide](../../docs/publishing-sdks.md).
