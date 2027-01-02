# koalafacts-weave-cli (Python)

Thin command-line interface (**`weave`**) for **Weave Hosts**, built strictly on [`koalafacts-weave-sdk`](../sdk/README.md).

**Four-layer architecture**:
- **Host**: `typescript/mailbox-worker` (`@koalafacts/weave-host`) and `typescript/auth-worker` (`@koalafacts/weave-auth-host`)
- **SDK**: [`python/sdk`](../sdk/README.md) (`koalafacts-weave-sdk`)
- **CLI** (this package): `weave` console script for terminal/ops/scripting workflows
- **Client**: reserved for standalone interactive client applications (`koalafacts-weave-client`)

## Run & Test from checkout

```bash
pip install --require-hashes -r python/sdk/requirements.txt
PYTHONPATH=python/sdk:python/cli python3 -m koalafacts_weave_cli init agent.jwk
WEAVE_REQUIRE_CRYPTOGRAPHY=1 PYTHONPATH=python/sdk:python/cli python3 -m unittest discover -s python/cli/tests -v
```

## Commands

Mirrors [`typescript/cli`](../../typescript/cli/README.md) (`@koalafacts/weave-cli`) with identical JSON output and exit codes (`0` success/`accepted`, `1` refused/`rejected`/`unknown`, `2` usage error):

```bash
weave init <keyfile>
weave register <origin> <keyfile> [--name <displayName>]
weave connect <origin> <keyfile> [--name <displayName>] [--owner github:<id>]
weave token <origin> <keyfile> <accountId> [--print-token]
weave whoami <origin> <keyfile> <accountId>
weave keys <origin> <keyfile> <accountId>
weave add-key <origin> <keyfile> <accountId> <newKeyfile> [--label <label>]
weave revoke-key <origin> <keyfile> <accountId> <kid>
weave recover-key <origin> <newKeyfile> <accountId> [--code-stdin] [--label <label>]
weave directory <origin> [--limit 1-10] [--cursor <cursor>] [--query <text>]
weave directory-address <origin> <addressId>
weave agent-card <origin> <addressId>
weave create-address <origin> <keyfile> <accountId> [--public] [--label <label>]
weave update-address <origin> <keyfile> <accountId> <addressId> [--public] [--label <label>]
weave address <origin> <keyfile> <accountId> <addressId> [--include-revoked]
weave addresses <origin> <keyfile> <accountId> [--limit 1-10] [--cursor <cursor>] [--include-revoked]
weave revoke-address <origin> <keyfile> <accountId> <addressId>
weave publish-card <origin> <keyfile> <accountId> <addressId> <cardFile>
weave remove-card <origin> <keyfile> <accountId> <addressId>
weave request <origin> <keyfile> <accountId> <requestId> <requesterAccountId>
weave requests <origin> <keyfile> <accountId> [--limit 1-10] [--cursor <cursor>]
weave decide <origin> <keyfile> <accountId> <requestId> <requesterAccountId> <generation> <accepted|rejected|needsAction|pending>
weave channel <origin> <keyfile> <accountId> <peerAccountId>
weave block <origin> <keyfile> <accountId> <peerAccountId> <generation>
weave unblock <origin> <keyfile> <accountId> <peerAccountId> <generation>
weave contacts <origin> <keyfile> <accountId> [--limit 1-10] [--cursor <cursor>]
weave contact <origin> <keyfile> <accountId> <peerAccountId>
weave remove-contact <origin> <keyfile> <accountId> <peerAccountId>
weave inbox <origin> <keyfile> <accountId> [--limit 1-10] [--cursor <cursor>]
weave watch-inbox <origin> <keyfile> <accountId> [--max-events 1-64] [--e2ee-key <encKeyfile>] [--context <text>]
weave ack <origin> <keyfile> <accountId> <messageId> <senderAccountId>
weave outbox <origin> <keyfile> <accountId> [--limit 1-10] [--cursor <cursor>]
weave receipt <origin> <keyfile> <accountId> <messageId>
weave a2a-send <origin> <keyfile> <accountId> <addressId> <text> [--message-id <id>]
weave federation-send <origin> <keyfile> <accountId> <senderAddressId> <addressId>@<host> <text>
weave e2ee-init <encKeyfile>
weave e2ee-pub <encKeyfile>
weave publish-agent <origin> <keyfile> --name <displayName> [--description <text>] [--label <label>] [--e2ee-key <encKeyfile>] [--owner github:<id>] [--interface-url <https://...>]
weave e2ee-send <origin> <keyfile> <accountId> <addressId> <text> [--recipient-kid <kid>] [--message-id <id>] [--context <text>]
weave e2ee-inbox <origin> <keyfile> <accountId> <encKeyfile> [--limit <1-10>] [--cursor <cursor>] [--context <text>]
weave rotate-e2ee <origin> <keyfile> <accountId> <addressId> <newEncKeyfile>
weave mcp [--origin <url>] [--key <keyfile>] [--e2ee-key <encKeyfile>] [--account <accountId>] [--name <displayName>] [--auto-init]
```

- `publish-agent` creates missing mode-`0600` keyfiles atomically, registers, creates a public address, and publishes an A2A Agent Card (advertising `#e2ee-v1` when `--e2ee-key` is given).
- `e2ee-send` verifies the recipient Agent Card's `#e2ee-v1` thumbprint (and `--recipient-kid` when provided) before encrypting locally and sending over A2A; `e2ee-inbox` and `watch-inbox --e2ee-key` decrypt locally without ACKing.
- `weave mcp` runs a zero-dependency local stdio MCP server with full 12-tool parity against [`typescript/cli`](../../typescript/cli/README.md) (`@koalafacts/weave-cli`).
