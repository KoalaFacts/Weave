import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';

const deployWorkflowPath = new URL('../../../.github/workflows/deploy-demo.yml', import.meta.url);
const releaseWorkflowPath = new URL('../../../.github/workflows/release-workers.yml', import.meta.url);
const releaseSdksWorkflowPath = new URL('../../../.github/workflows/release-sdks.yml', import.meta.url);
const ciMailboxWorkflowPath = new URL('../../../.github/workflows/ci-mailbox-worker.yml', import.meta.url);

test('deploy-demo.yml is retired and release-workers.yml is manual-only on main', () => {
    assert.equal(existsSync(deployWorkflowPath), false, 'deploy-demo.yml must stay retired in favor of Cloudflare Workers Builds');
    assert.ok(existsSync(releaseWorkflowPath), 'release-workers.yml must exist');

    const release = readFileSync(releaseWorkflowPath, 'utf8');
    assert.match(release, /\bworkflow_dispatch:/);
    assert.doesNotMatch(release, /\bworkflow_run:/, 'release-workers.yml must not wait on retired Deploy / demo Workers');
    assert.doesNotMatch(release, /Deploy \/ demo Workers/);
    assert.match(release, /if:\s*github\.ref == 'refs\/heads\/main'/);
    assert.match(release, /git -C tool merge-base --is-ancestor "\$WEAVE_RELEASE_SHA" origin\/main/);
    assert.match(release, /^permissions:\s*\n\s*contents: read/m);
    assert.match(release, /^  record:[\s\S]*?permissions:\s*\n\s*contents: write/m);
    assert.doesNotMatch(release, /deployments: read/);
    assert.doesNotMatch(release, /WEAVE_RELEASE_IF_DEPLOYED/);
    assert.match(release, /node tool\/typescript\/mailbox-worker\/scripts\/tag-release\.ts/);
});

test('release-sdks.yml is manual-only on main, defaults to dry-run, and uses OIDC without static tokens', () => {
    assert.ok(existsSync(releaseSdksWorkflowPath), 'release-sdks.yml must exist');
    const workflow = readFileSync(releaseSdksWorkflowPath, 'utf8');
    assert.match(workflow, /\bworkflow_dispatch:/);
    assert.doesNotMatch(workflow, /\b(push|pull_request|workflow_run|schedule):/);
    assert.match(workflow, /if:\s*github\.ref == 'refs\/heads\/main'/);
    assert.match(workflow, /default:\s*dry-run/);
    assert.match(workflow, /git -C tool merge-base --is-ancestor "\$WEAVE_RELEASE_SHA" origin\/main/);
    assert.match(workflow, /^permissions:\s*\n\s*contents: read/m);
    assert.match(workflow, /^  publish-npm:[\s\S]*?environment:\s*npm-publish[\s\S]*?id-token:\s*write/m);
    assert.match(workflow, /^  publish-pypi:[\s\S]*?environment:\s*pypi-publish[\s\S]*?id-token:\s*write/m);
    assert.match(workflow, /pkg\.private === true/);
    assert.match(workflow, /npm publish --workspace=@koalafacts\/weave-sdk --provenance --access public/);
    assert.match(workflow, /npm publish --workspace=@koalafacts\/weave-cli --provenance --access public/);
    assert.match(workflow, /pypa\/gh-action-pypi-publish@[0-9a-f]{40}/);
    assert.doesNotMatch(workflow, /NPM_TOKEN|NODE_AUTH_TOKEN|PYPI_API_TOKEN|TWINE_PASSWORD/);
});

test('ci-mailbox-worker.yml runs sharded Worker tests, typecheck, audit, and browser checks on push to main and ignores pure-docs PRs only', () => {
    const ci = readFileSync(ciMailboxWorkflowPath, 'utf8');
    assert.match(ci, /push:\s*\n\s*branches: \[main\]/);
    assert.match(ci, /pull_request:\s*\n\s*branches: \[main\]\s*\n\s*paths-ignore:[\s\S]*?'docs\/\*\*'/);
    const pushSection = ci.split(/\n  push:/)[1]?.split(/\n  merge_group:/)[0] ?? '';
    assert.ok(pushSection.includes('branches: [main]'), 'push section must target main');
    assert.doesNotMatch(pushSection, /paths(-ignore)?:/, 'push to main must remain unconditional');
    assert.match(ci, /shard:\s*\[1,\s*2,\s*3\]/);
    assert.match(ci, /export LC_ALL=C/);
    assert.match(ci, /npm run test:files -- --test-shard=\$\{\{\s*matrix\.shard\s*\}\}\/3 test\/\*\.test\.ts/);
    assert.match(ci, /npm run typecheck/);
    assert.match(ci, /npm run test:marketplace/);
    assert.match(ci, /npm audit --audit-level=high/);
    assert.match(ci, /test\/browser\/\*\.browser\.ts/);
});
