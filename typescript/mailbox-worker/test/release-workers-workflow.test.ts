import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';

const deployWorkflowPath = new URL('../../../.github/workflows/deploy-demo.yml', import.meta.url);
const releaseWorkflowPath = new URL('../../../.github/workflows/release-workers.yml', import.meta.url);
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

test('ci-mailbox-worker.yml runs npm test on push to main and ignores pure-docs PRs only', () => {
    const ci = readFileSync(ciMailboxWorkflowPath, 'utf8');
    assert.match(ci, /push:\s*\n\s*branches: \[main\][\s\S]*npm test/);
    assert.match(ci, /pull_request:\s*\n\s*branches: \[main\]\s*\n\s*paths-ignore:[\s\S]*?'docs\/\*\*'/);
    const pushSection = ci.split(/\n  push:/)[1]?.split(/\n  merge_group:/)[0] ?? '';
    assert.ok(pushSection.includes('branches: [main]'), 'push section must target main');
    assert.doesNotMatch(pushSection, /paths(-ignore)?:/, 'push to main must remain unconditional');
});
