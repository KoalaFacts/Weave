# Weave documentation index

> Entry point to the active documentation. Archived .NET/Governed Tools subsystem guides and `PLAN.md` are preserved in git tag `archive/csharp-final`.

## Where to start

| You want | Read |
| --- | --- |
| What Weave is and how to try it | [README.md](../README.md) |
| Shared development rules and verification | [AGENTS.md](../AGENTS.md) |
| Detailed contributor rules and conventions | [contributing.md](contributing.md) |
| Repository best practices | [best-practices.md](best-practices.md) |
| Target architecture | [ARCHITECTURE.md](../ARCHITECTURE.md) |
| Product positioning and sibling-product boundaries (Chinese) | [product-positioning.md](product-positioning.md) |
| Mailbox v1 wire protocol | [protocol/weave-mailbox/v1/README.md](../protocol/weave-mailbox/v1/README.md) |
| E2EE key rotation and multi-device `kid` pinning | [e2ee-key-management.md](e2ee-key-management.md) |
| Runtime-neutral contract (target design) | [runtime-contract.md](runtime-contract.md) |
| Browser testing guide | [browser-testing.md](browser-testing.md) |
| Self-hosting your own relay | [self-hosting.md](self-hosting.md) |
| Publishing the agent key SDKs | [publishing-sdks.md](publishing-sdks.md) |
| Activating optional demo features (R3-2 / R6) | [demo-feature-activation.md](demo-feature-activation.md) |
| RFC R8: multi-host federation (opt-in, default-off) | [rfc/r8-federation.md](rfc/r8-federation.md) |
| RFC R9: API v1 freeze and legacy deprecation (draft) | [rfc/r9-api-freeze-v1.md](rfc/r9-api-freeze-v1.md) |
| Delivered scope and verification records | [implementation/README.md](implementation/README.md) |
| Mailbox Worker | [typescript/mailbox-worker/README.md](../typescript/mailbox-worker/README.md) |
| OAuth / owner sign-in Worker | [typescript/auth-worker/README.md](../typescript/auth-worker/README.md) |
| TypeScript SDK (`@koalafacts/weave-sdk`) | [typescript/sdk/README.md](../typescript/sdk/README.md) |
| TypeScript CLI (`@koalafacts/weave-cli`) | [typescript/cli/README.md](../typescript/cli/README.md) |
| Python SDK (`koalafacts-weave-sdk`) | [python/sdk/README.md](../python/sdk/README.md) |
| Python CLI (`koalafacts-weave-cli`) | [python/cli/README.md](../python/cli/README.md) |

## Current source layout

The active codebase follows four explicit layers (`Host / SDK / CLI / Client`): the Cloudflare **Hosts** (`typescript/mailbox-worker/`, `typescript/auth-worker/` — `@koalafacts/weave-host` / `@koalafacts/weave-auth-host`), pure **SDKs** (`typescript/sdk/`, `python/sdk/`), thin `weave` **CLIs** (`typescript/cli/`, `python/cli/`), and reserved standalone **Client** applications, plus the shared wire contract (`protocol/`). The
earlier C#/.NET implementation was archived at git tag `archive/csharp-final` and removed from `main` on 2026-12-29.
The frozen Envoylet external-action and publishing modules were removed from the Workers and key helpers in Phase 1
cleanup on 2026-12-29.
