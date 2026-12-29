import assert from 'node:assert/strict';
import { test } from 'node:test';
import { latestSchemaStatements } from '../scripts/latest-schema.ts';
import { approvedAgentCardVerificationsStatements, agentCardVerificationsChange } from '../scripts/approved-agent-card-verifications.ts';
import { approvedA2aPushSecretsStatements, a2aPushSecretsChange } from '../scripts/approved-a2a-push-secrets.ts';
import { approvedPlan } from '../scripts/approved-schema-change.ts';

const [table, index] = approvedAgentCardVerificationsStatements;
const [pushTable, pushIndex] = approvedA2aPushSecretsStatements;

test('the pinned approved statements are exactly what src/schema.ts generates for address_agent_card_verifications', async () => {
    const generated = (await latestSchemaStatements()).filter(sql => /[`"]address_agent_card_verifications[`"]/.test(sql.split('\n')[0]));
    assert.deepEqual(generated, [...approvedAgentCardVerificationsStatements]);
});

test('the address_agent_card_verifications opt-in accepts both statements, or only the index, and returns the approved text', () => {
    assert.deepEqual(agentCardVerificationsChange.plan([]), []);
    assert.deepEqual(agentCardVerificationsChange.plan([table, index]), [table, index]);
    assert.deepEqual(agentCardVerificationsChange.plan([index.toLowerCase()]), [index]);
});

for (const [name, statements] of [
    ['another approved table', [pushTable]],
    ['the index before the table', [index, table]],
    ['a relaxed method check', [table.replace("method='well-known'", 'method IS NOT NULL'), index]],
    ['a relaxed sha256 check', [table.replace('length(card_sha256)=64', 'length(card_sha256)>=16'), index]],
    ['a nullable verified_at', [table.replace('`verified_at` integer NOT NULL', '`verified_at` integer'), index]],
    ['a unique index', [table, index.replace('CREATE INDEX', 'CREATE UNIQUE INDEX')]],
    ['a cascading foreign key on the address', [table.replace('(`address_id`) ON UPDATE no action ON DELETE restrict', '(`address_id`) ON UPDATE no action ON DELETE cascade'), index]],
    ['a cascading foreign key on the account', [table.replace('(`account_id`) ON UPDATE no action ON DELETE restrict', '(`account_id`) ON UPDATE no action ON DELETE cascade'), index]]
] as [string, string[]][]) test('the address_agent_card_verifications opt-in refuses ' + name, () => {
    assert.throws(() => agentCardVerificationsChange.plan(statements), /approved address_agent_card_verifications schema \(table and index\)/);
});

test('combined with a2a_push_secrets: each statement must belong to an enabled change', () => {
    const both = [a2aPushSecretsChange, agentCardVerificationsChange];
    assert.deepEqual(approvedPlan([pushTable, table, pushIndex, index], both), [pushTable, table, pushIndex, index]);
    assert.throws(() => approvedPlan([pushTable, pushIndex, table, index], [agentCardVerificationsChange]), /approved address_agent_card_verifications schema/);
    assert.throws(() => approvedPlan([table, index], [a2aPushSecretsChange]), /approved a2a_push_secrets schema/);
    assert.throws(() => approvedPlan([table], []), /empty schema plan/);
});

test('the address_agent_card_verifications opt-in value and workflow gate follow the same rules as the other approved changes', () => {
    for (const value of [undefined, '', 'false']) assert.equal(agentCardVerificationsChange.optIn(value), false);
    assert.equal(agentCardVerificationsChange.optIn('true'), true);
    for (const value of ['TRUE', '1', 'yes']) assert.throws(() => agentCardVerificationsChange.optIn(value), /Invalid address_agent_card_verifications schema opt-in/);
    const approved = {eventName: 'workflow_dispatch', ref: 'refs/heads/main', configurationScope: 'production', firstPartyOAuth: 'false', enabled: 'true'};
    assert.equal(agentCardVerificationsChange.validateRelease(approved), true);
    assert.equal(agentCardVerificationsChange.validateRelease({...approved, enabled: 'false'}), false);
    for (const fields of [{eventName: 'issue_comment'}, {ref: 'refs/heads/feature'}, {configurationScope: 'repository'}, {firstPartyOAuth: 'true'}])
        assert.throws(() => agentCardVerificationsChange.validateRelease({...approved, ...fields}), /address_agent_card_verifications schema opt-in requires a manual main dispatch/);
});
