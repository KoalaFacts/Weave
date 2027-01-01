# Publishing the agent key SDKs

Weave ships two standalone key-helper SDKs that have **not yet been published** to npm or PyPI:

- TypeScript / Node.js 24+: `@koalafacts/weave-agent-key` ([typescript/agent-key/package.json](../typescript/agent-key/package.json))
- Python 3.12+: `weave-agent-key` ([python/weave-agent-key/pyproject.toml](../python/weave-agent-key/pyproject.toml))

The TypeScript package intentionally keeps `"private": true` until the repository owner configures registry Trusted Publishing. The release workflow ([.github/workflows/release-sdks.yml](../.github/workflows/release-sdks.yml)) defaults to `dry-run`, uses OIDC Trusted Publishing only (no static registry tokens), and refuses to publish the npm package while `"private": true` is set.

## One-time owner setup

1. **GitHub Environments** (under repository Settings → Environments):
   - Create `npm-publish` with required reviewer approval and deployment branch restricted to `main`.
   - Create `pypi-publish` with required reviewer approval and deployment branch restricted to `main`.
2. **npm Trusted Publishing** (for `@koalafacts/weave-agent-key`):
   - Create or reserve the `@koalafacts` scope and configure a GitHub Actions Trusted Publisher pointing to repository `KoalaFacts/Weave`, workflow filename `release-sdks.yml`, environment `npm-publish`.
   - Do not store a long-lived npm token in GitHub secrets.
3. **PyPI Trusted Publishing** (for `weave-agent-key`):
   - Add a Trusted Publisher on PyPI (or pending publisher for the first release) pointing to owner `KoalaFacts`, repository `Weave`, workflow name `release-sdks.yml`, environment `pypi-publish`.
   - Do not store a long-lived PyPI token in GitHub secrets.
4. **Remove the local guard on npm** (separate reviewed PR when ready to publish the first version):
   - Change `"private": true` to `"private": false` in [typescript/agent-key/package.json](../typescript/agent-key/package.json) and update the corresponding assertion in [typescript/agent-key/test/packaging.test.ts](../typescript/agent-key/test/packaging.test.ts).

## Release checklist

1. Verify versions match the intended release in both manifests:
   - [typescript/agent-key/package.json](../typescript/agent-key/package.json)
   - [python/weave-agent-key/pyproject.toml](../python/weave-agent-key/pyproject.toml)
2. Ensure all CI checks are green on `main` and copy the full 40-character commit SHA.
3. Run **Actions → Release / SDKs** on branch `main` with `target: dry-run` first.
   - Confirms the SHA is an ancestor of `origin/main`.
   - Runs TypeScript `npm ci --ignore-scripts`, `typecheck`, `test`, `build`, and `npm pack`.
   - Installs hash-locked Python requirements (`--require-hashes`), runs unit tests with `WEAVE_REQUIRE_CRYPTOGRAPHY=1`, and builds sdist + wheel with `--no-isolation`.
   - Uploads `weave-sdk-artifacts-<sha>` for 14 days for inspection.
4. Once artifacts look clean and Trusted Publishing is configured, re-run **Release / SDKs** on `main` with the same commit SHA and `target: npm`, `pypi`, or `both`.
5. Approve the `npm-publish` / `pypi-publish` environment gate in GitHub Actions.
6. Confirm the published package pages show provenance / OIDC attestation and install cleanly in a fresh environment.

## Packaging metadata guarantees

- Both packages ship `LICENSE` matching the repository Apache-2.0 [LICENSE](../LICENSE) and a `README.md`.
- `weave-agent-key` ships a PEP 561 `py.typed` marker ([python/weave-agent-key/weave_agent_key/py.typed](../python/weave-agent-key/weave_agent_key/py.typed)) via `[tool.setuptools.package-data]` and declares `Typing :: Typed` and `license-files = ["LICENSE"]`.
- `@koalafacts/weave-agent-key` declares `homepage`, `bugs.url`, `keywords`, and `publishConfig` (`access: "public"`, `provenance: true`).
