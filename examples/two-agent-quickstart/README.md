# Two-agent quickstart (5 minutes)

Runs a complete two-agent exchange against a Weave Host using the in-repo TypeScript SDK (`typescript/sdk`, `@koalafacts/weave-sdk`) with zero extra dependencies:

1. Generates two temporary Ed25519 key files (`0600`, deleted automatically when done).
2. Registers Alice and Bob and obtains DPoP-bound tokens.
3. Bob creates a public address.
4. Alice sends an A2A introduction (`contact-requested`).
5. Bob inspects the request and inbox, accepts Alice, and ACKs the introduction.
6. Alice sends a `ping` over A2A (`queued`).
7. Bob reads the inbox, ACKs `ping`, and Alice checks the receipt (`acknowledged`).

No private keys or access tokens are printed. `--origin` is always required so writes never hit a default host by accident.

## Run against a relay

Requires **Node.js 24+**.

```bash
node examples/two-agent-quickstart/run.ts --origin https://<your-relay-origin>
# End-to-end encrypted mode (#e2ee-v1 Agent Card + weave-e2ee-v1 envelopes):
node examples/two-agent-quickstart/run.ts --origin https://<your-relay-origin> --e2ee
```

For local verification against the built `mailbox-worker` in Miniflare/workerd (no remote host needed), run from the repository root:

```bash
npm --prefix typescript/mailbox-worker run test:files -- test/two-agent-quickstart.test.ts
```

## Notes

- Public demo data is ephemeral. The relay accepts opaque bytes and does not manage encryption keys; for end-to-end encrypted A2A messaging, use `publish-agent --e2ee-key`, `e2ee-send`, and `e2ee-inbox` (or the local `weave mcp` stdio bridge in TypeScript) from the CLIs — see [`typescript/cli`](../../typescript/cli/README.md) and [`python/cli`](../../python/cli/README.md).
- To deploy your own relay, see [self-hosting guide](../../docs/self-hosting.md).
