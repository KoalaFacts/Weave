# Publishing the Weave SDK and CLI packages

Weave separates its **four architectural layers** cleanly with the `koalafacts` prefix:

| Layer | TypeScript / npm | Python / PyPI | Directory |
| --- | --- | --- | --- |
| **Host** | `@koalafacts/weave-host` / `@koalafacts/weave-auth-host` (private, deployed on Cloudflare) | — | `typescript/mailbox-worker`, `typescript/auth-worker` |
| **SDK** (pure library) | `@koalafacts/weave-sdk` | `koalafacts-weave-sdk` | `typescript/sdk`, `python/sdk` |
| **CLI** (`weave` binary) | `@koalafacts/weave-cli` | `koalafacts-weave-cli` | `typescript/cli`, `python/cli` |
| **Client** (interactive apps) | reserved (`@koalafacts/weave-client`) | reserved (`koalafacts-weave-client`) | — |

The TypeScript SDK and CLI intentionally keep `"private": true` until npm Trusted Publishing is configured. The release workflow ([.github/workflows/release-sdks.yml](../.github/workflows/release-sdks.yml)) defaults to `dry-run`, uses OIDC Trusted Publishing only (no static registry tokens), and refuses to publish npm packages while `"private": true` is set.

## One-time owner setup

1. **GitHub Environments** (under repository Settings → Environments):
   - Create `npm-publish` with required reviewer approval and deployment branch restricted to `main`.
   - Create `pypi-publish` with required reviewer approval and deployment branch restricted to `main`.
2. **PyPI Trusted Publishing** (note: PyPI Organizations manage ownership/access, not package namespaces — package names stay flat globally):
   - Add pending publishers on PyPI for **both** `koalafacts-weave-sdk` and `koalafacts-weave-cli`, pointing to owner `KoalaFacts`, repository `Weave`, workflow name `release-sdks.yml`, environment `pypi-publish`.
   - Remove any retired pending publisher for the former `weave-agent-key` name.
   - Do not store a long-lived PyPI token in GitHub secrets.
3. **npm Trusted Publishing** (optional; for `@koalafacts/weave-sdk` and `@koalafacts/weave-cli`):
   - Configure GitHub Actions Trusted Publishers for both packages pointing to repository `KoalaFacts/Weave`, workflow filename `release-sdks.yml`, environment `npm-publish`.
   - Do not store a long-lived npm token in GitHub secrets.
4. **Remove the local guard on npm** (separate reviewed PR when ready to publish npm):
   - Change `"private": true` to `"private": false` in [typescript/sdk/package.json](../typescript/sdk/package.json) and [typescript/cli/package.json](../typescript/cli/package.json) and update the corresponding assertions in their `test/packaging.test.ts` files.

## Release checklist

1. Verify versions match across all four manifests (`0.1.0`):
   - [typescript/sdk/package.json](../typescript/sdk/package.json)
   - [typescript/cli/package.json](../typescript/cli/package.json)
   - [python/sdk/pyproject.toml](../python/sdk/pyproject.toml)
   - [python/cli/pyproject.toml](../python/cli/pyproject.toml)
2. Ensure all CI checks are green on `main` and copy the full 40-character commit SHA.
3. Run **Actions → Release / SDKs** on branch `main` with `target: dry-run` first.
   - Verifies the SHA is an ancestor of `origin/main`.
   - Runs TypeScript workspace `npm ci --ignore-scripts`, `build`, `typecheck`, `test`, and `npm pack` for both `@koalafacts/weave-sdk` and `@koalafacts/weave-cli`.
   - Installs hash-locked Python requirements (`--require-hashes`), runs both `python/sdk/tests` and `python/cli/tests` with `WEAVE_REQUIRE_CRYPTOGRAPHY=1`, and builds sdists + wheels with `--no-isolation`.
   - Uploads `weave-sdk-artifacts-<sha>` for 14 days for inspection.
4. Once artifacts look clean and Trusted Publishing is configured, re-run **Release / SDKs** on `main` with the same commit SHA and `target: npm`, `pypi`, or `both`.
5. Approve the `npm-publish` / `pypi-publish` environment gate in GitHub Actions.
6. Confirm the published package pages show provenance / OIDC attestation and install cleanly in a fresh environment.

## Packaging metadata guarantees

- All four packages ship `LICENSE` matching the repository Apache-2.0 [LICENSE](../LICENSE) and a `README.md`.
- Both Python packages ship PEP 561 `py.typed` markers ([python/sdk/koalafacts_weave_sdk/py.typed](../python/sdk/koalafacts_weave_sdk/py.typed), [python/cli/koalafacts_weave_cli/py.typed](../python/cli/koalafacts_weave_cli/py.typed)) via `[tool.setuptools.package-data]` and declare `Typing :: Typed` and `license-files = ["LICENSE"]`.
- Both TypeScript packages declare `homepage`, `bugs.url`, `keywords`, and `publishConfig` (`access: "public"`, `provenance: true`).
