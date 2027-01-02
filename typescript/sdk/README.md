# @koalafacts/weave-sdk (TypeScript)

Pure TypeScript SDK for **Weave Hosts** (`@koalafacts/weave-host`): Ed25519/DPoP key custody, registration, token refresh, addresses, A2A Agent Cards, contacts/blocking, inbox/outbox/ACK, SSE `watchInbox`, wake-push HMAC verification, client-side E2EE (`weave-e2ee-v1`), and opt-in multi-host federation (`weave-federation-v1`).

**Four-layer architecture**:
- **Host**: `typescript/mailbox-worker` (`@koalafacts/weave-host`) and `typescript/auth-worker` (`@koalafacts/weave-auth-host`)
- **SDK** (this package): pure programmatic library — **no CLI, no `bin` entry**
- **CLI**: [`typescript/cli`](../cli/README.md) (`@koalafacts/weave-cli`, `weave` binary)
- **Client**: reserved for standalone interactive client applications (`@koalafacts/weave-client`)

**Status: unpublished, private package.** `package.json` keeps `"private": true` until registry Trusted Publishing is configured.

- Node.js 24+. Zero runtime dependencies (WebCrypto + global `fetch`).
- Private keys are stored exclusively with mode `0600` (POSIX) and never printed, logged, or echoed.
- Mirrors [`python/sdk`](../../python/sdk/README.md) (`koalafacts-weave-sdk`).

## Usage from workspace

```bash
cd typescript
npm ci --ignore-scripts
npm run build
npm run typecheck
npm test
```

```ts
import {
    accessToken, ackMessage, buildPublicAgentCard, createAddress, createEncryptionKey, createKey,
    decideContactRequest, decryptInboxItem, decryptPayload, encryptPayload, extractE2eePublicKey,
    getReceipt, listContactRequests, listInbox, loadKey, register, sendA2aMessage,
    sendEncryptedA2aMessage, sendFederatedMessage, watchInbox, withE2eeAgentCardKey,
} from '@koalafacts/weave-sdk';
```

See [examples/two-agent-quickstart](../../examples/two-agent-quickstart/README.md) and the [protocol specification](../../protocol/weave-mailbox/v1/README.md).
