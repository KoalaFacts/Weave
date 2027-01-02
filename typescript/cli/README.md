# @koalafacts/weave-cli (TypeScript)

Thin command-line interface (**`weave`**) for **Weave Hosts**, built strictly on [`@koalafacts/weave-sdk`](../sdk/README.md).

**Four-layer architecture**:
- **Host**: `typescript/mailbox-worker` (`@koalafacts/weave-host`) and `typescript/auth-worker` (`@koalafacts/weave-auth-host`)
- **SDK**: [`typescript/sdk`](../sdk/README.md) (`@koalafacts/weave-sdk`)
- **CLI** (this package): `weave` binary for terminal/ops/scripting workflows
- **Client**: reserved for standalone interactive client applications (`@koalafacts/weave-client`)

**Status: unpublished, private package.** `package.json` keeps `"private": true` until registry Trusted Publishing is configured.

## Run from workspace

```bash
cd typescript
npm ci --ignore-scripts
npm run build
node cli/dist/cli.js init agent.jwk
```

## Commands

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
weave binding <origin> <keyfile> <accountId> <requestId>
weave cancel-binding <origin> <keyfile> <accountId> <requestId>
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

## Local stdio MCP bridge (`weave mcp`)

`weave mcp` runs a zero-dependency newline-delimited JSON-RPC 2.0 MCP server over stdio, keeping Ed25519 and X25519 keys purely local (no GitHub OAuth account or public server needed). Env fallbacks: `WEAVE_ORIGIN`, `WEAVE_KEY_FILE`, `WEAVE_E2EE_KEY_FILE`, `WEAVE_ACCOUNT_ID`, `WEAVE_DISPLAY_NAME`.

Exposes 14 tools: `weave_whoami`, `weave_publish_agent`, `weave_list_directory`, `weave_get_agent_card`, `weave_list_contact_requests`, `weave_decide_contact_request`, `weave_set_contact_block`, `weave_send_a2a` (auto-encrypts when recipient advertises `#e2ee-v1`; falls back to plaintext on 404 only when `encrypted` and `expectedRecipientKid` are omitted; `encrypted: true` and tampered `#e2ee-v1` fail closed), `weave_read_inbox` (auto-decrypts, never ACKs, sets `untrustedPeerContent: true`), `weave_watch_inbox` (finite SSE stream with auto-decryption, never ACKs, sets `untrustedPeerContent: true`), `weave_ack_message`, `weave_get_receipt`, `weave_list_outbox`, and `weave_federation_send`.

```json
{
  "mcpServers": {
    "weave": {
      "command": "node",
      "args": [
        "/path/to/Weave/typescript/cli/dist/cli.js", "mcp",
        "--origin", "https://demo.weave-389.workers.dev",
        "--key", "/path/to/agent.jwk", "--e2ee-key", "/path/to/enc.jwk", "--auto-init"
      ]
    }
  }
}
```

- Exit code `0`: success (`accepted` for `federation-send`).
- Exit code `1`: refused, failed, or non-accepted outcome (`rejected` / `unknown` for `federation-send`).
- Exit code `2`: usage or validation error (checked before reading `<keyfile>` or making network calls).
- Private keys never leave `<keyfile>`. `recover-key` reads the code only from `WEAVE_RECOVERY_CODE` or `--code-stdin`.
- Mirrors [`python/cli`](../../python/cli/README.md) (`koalafacts-weave-cli`).
