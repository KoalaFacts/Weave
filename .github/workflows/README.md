# GitHub Actions workflows

The repository has 5 current workflow YAML files (plus this README). Ordinary verification keeps its existing check identities where practical. Release and deployment workflows retain separate permissions and configured environment protections.

## Naming

File names are `<kind>-<subject>.yml` and each workflow's `name:` is `<Kind> / <subject>`, so the Actions sidebar, the file and the docs agree. Kinds: `ci` (verification on PRs and main) and `release`.

| File | Name in Actions |
| --- | --- |
| `ci-repo.yml` | CI / repo checks |
| `ci-mailbox-worker.yml` | CI / mailbox-worker |
| `ci-auth-worker.yml` | CI / auth-worker |
| `release-workers.yml` | Release / Workers |
| `release-sdks.yml` | Release / SDKs |

## Current workflows

| Workflow | Triggers | Purpose and checks |
| --- | --- | --- |
| [ci-repo.yml](ci-repo.yml) | Main push, PR to main, merge queue, manual | Playwright sandbox and version-pinning tests, TypeScript & Python SDK and CLI packages (`@koalafacts/weave-sdk`, `@koalafacts/weave-cli`, `koalafacts-weave-sdk`, `koalafacts-weave-cli`), documentation links and paths ([check-docs](../../scripts/docs/check-docs.ts)), and Dependency Review on PRs. |
| [ci-auth-worker.yml](ci-auth-worker.yml) | Main push and PR to main on authorization-Worker, mailbox-Worker source/scripts and OAuth example paths, manual | OAuth authorization Host (`@koalafacts/weave-auth-host`) isolated verification without deployment credentials: remote MCP pair example typecheck, strict mailbox Host typecheck and bundle, issuer and callback binding regressions, portable consent/sign-in tests and real workerd Durable Object tests, then anonymous read-only probe of the public demo's MCP endpoint. |
| [ci-mailbox-worker.yml](ci-mailbox-worker.yml) | Main push (always), PR to main (ignores pure docs/rules/Claude skill paths), merge queue | Host (`@koalafacts/weave-host`) API, D1, MCP, compatibility and real Playwright browser checks with Chromium protection; retains browser evidence. |
| [release-workers.yml](release-workers.yml) | Manual on main with a full commit SHA | Verify the selected SHA is an ancestor of `origin/main`, require both Hosts' `package.json` versions to agree, then tag `workers-v<version>` at it and publish a GitHub Release from that version's [CHANGELOG](../../CHANGELOG.md) section ([script](../../typescript/mailbox-worker/scripts/tag-release.ts)). It never moves a tag that names another commit, so an unbumped version fails here; a tag and release already at that commit are left as they are. |
| [release-sdks.yml](release-sdks.yml) | Manual on main with a full commit SHA and target (`dry-run` default) | Verify the selected SHA is an ancestor of `origin/main`, build/test/pack all four packages (`@koalafacts/weave-sdk`, `@koalafacts/weave-cli`, `koalafacts-weave-sdk`, `koalafacts-weave-cli`) and upload dry-run artifacts. When `target` is `npm`, `pypi`, or `both`, publish via OIDC Trusted Publishing (`npm-publish` / `pypi-publish` environments, no static tokens) and refuse npm publish while `private: true` is set. See [publishing-sdks.md](../../docs/publishing-sdks.md). |

Path-scoped workflows retain their original path filters. CI retains browser evidence for 14 days.

## Version pinning

All workflow jobs pin `ubuntu-24.04`, third-party GitHub Actions pin full 40-char commit SHAs, and Node.js / Python toolchains pin exact `X.Y.Z` versions. All npm packages with dependencies pin exact versions with committed lockfiles installed via `npm ci --ignore-scripts`, Python requirements are hash-locked and installed with `--require-hashes`, and any future container images must pin `@sha256:` digests. [test_version_pinning.py](../../scripts/tests/test_version_pinning.py) enforces these invariants in `CI / repo checks`.

## Retired workflows

- On 2026-12-29 the .NET / NuGet workflows (`ci-dotnet.yml`, `scan-dependencies.yml`, `release-dotnet.yml`, `publish-nuget.yml`) and their composite actions (`setup-dotnet`, `strict-nuget-audit`) were removed along with the C#/.NET tree (archived at git tag `archive/csharp-final`). Non-.NET checks from `ci-dotnet.yml` moved into [ci-repo.yml](ci-repo.yml).
- On 2026-12-06 `deploy-demo.yml` (`Deploy / demo Workers`, together with the `publish/demo` release branch and the `#236` `/weave-deploy-demo` comment trigger) was retired after moving demo Worker deployment to Cloudflare Workers Builds from `main`; the underlying deploy, update, verification and schema-gate scripts stay in the repository.
- On 2026-11-22 the owner removed ten optional C# acceptance, npm Echo plugin, and one-time operations workflows; git history keeps them.

## Deployment setup

Worker deployment runs through Cloudflare Workers Builds directly from `main`: `demo` runs `node scripts/deploy.ts` under `typescript/mailbox-worker` in `completed-only` database mode (`WEAVE_DEPLOY_DATABASE_MODE=completed-only`), and `weave-auth-demo` runs `node scripts/update-demo.ts` under `typescript/auth-worker` to update code while preserving existing settings and secrets. See [Worker deployment instructions](../../typescript/mailbox-worker/README.md#deploy-the-existing-worker-and-d1-database). Local CI/fixture success is not evidence of a successful remote deployment.

Browser installation and focused verification commands are documented in [browser testing](../../docs/browser-testing.md). Worker verification uses its pinned Node Playwright SDK. No workflow should return to direct Chrome startup or debugging-port polling.
