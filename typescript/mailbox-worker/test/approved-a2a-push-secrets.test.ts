import assert from 'node:assert/strict';
import { test } from 'node:test';
import { latestSchemaStatements } from '../scripts/latest-schema.ts';
import { approvedA2aPushSecretsStatements, a2aPushSecretsChange } from '../scripts/approved-a2a-push-secrets.ts';
import { approvedExternalActionSettlementsStatements, externalActionSettlementsChange } from '../scripts/approved-external-action-settlements.ts';
import { approvedPlan } from '../scripts/approved-schema-change.ts';

const [table, index] = approvedA2aPushSecretsStatements;
const [settlementsTable, settlementsIndex] = approvedExternalActionSettlementsStatements;

test('the pinned approved statements are exactly what src/schema.ts generates for a2a_push_secrets', async () => {
    const generated = (await latestSchemaStatements()).filter(sql => /[`"]a2a_push_secrets[`"]/.test(sql.split('\n')[0]));
    assert.deepEqual(generated, [...approvedA2aPushSecretsStatements]);
});

test('the a2a_push_secrets opt-in accepts both statements, or only the index, and returns the approved text', () => {
    assert.deepEqual(a2aPushSecretsChange.plan([]), []);
    assert.deepEqual(a2aPushSecretsChange.plan([table, index]), [table, index]);
    assert.deepEqual(a2aPushSecretsChange.plan([index.toLowerCase()]), [index]);
});

for (const [name, statements] of [
    ['another approved table', [settlementsTable]],
    ['the index before the table', [index, table]],
    ['a relaxed secret hex check', [table.replace('length(secret_hex)=64', 'length(secret_hex)>=16'), index]],
    ['a nullable secret', [table.replace('`secret_hex` text NOT NULL', '`secret_hex` text'), index]],
    ['a default include_payload of 1', [table.replace('DEFAULT 0', 'DEFAULT 1'), index]],
    ['an unrestricted include_payload', [table.replace('CHECK(include_payload IN (0,1))', 'CHECK(include_payload IS NOT NULL)'), index]],
    ['a unique index', [table, index.replace('CREATE INDEX', 'CREATE UNIQUE INDEX')]],
    ['a cascading foreign key on the address', [table.replace('(`address_id`) ON UPDATE no action ON DELETE restrict', '(`address_id`) ON UPDATE no action ON DELETE cascade'), index]],
    ['a cascading foreign key on the account', [table.replace('(`account_id`) ON UPDATE no action ON DELETE restrict', '(`account_id`) ON UPDATE no action ON DELETE cascade'), index]]
] as [string, string[]][]) test('the a2a_push_secrets opt-in refuses ' + name, () => {
    assert.throws(() => a2aPushSecretsChange.plan(statements), /approved a2a_push_secrets schema \(table and index\)/);
});

test('combined with external_action_settlements: each statement must belong to an enabled change', () => {
    const both = [externalActionSettlementsChange, a2aPushSecretsChange];
    assert.deepEqual(approvedPlan([settlementsTable, table, settlementsIndex, index], both), [settlementsTable, table, settlementsIndex, index]);
    assert.throws(() => approvedPlan([settlementsTable, settlementsIndex, table, index], [a2aPushSecretsChange]), /approved a2a_push_secrets schema/);
    assert.throws(() => approvedPlan([table, index], [externalActionSettlementsChange]), /approved external_action_settlements schema/);
    assert.throws(() => approvedPlan([table], []), /empty schema plan/);
});

test('the a2a_push_secrets opt-in value and workflow gate follow the same rules as the other approved changes', () => {
    for (const value of [undefined, '', 'false']) assert.equal(a2aPushSecretsChange.optIn(value), false);
    assert.equal(a2aPushSecretsChange.optIn('true'), true);
    for (const value of ['TRUE', '1', 'yes']) assert.throws(() => a2aPushSecretsChange.optIn(value), /Invalid a2a_push_secrets schema opt-in/);
    const approved = {eventName: 'workflow_dispatch', ref: 'refs/heads/main', configurationScope: 'production', firstPartyOAuth: 'false', enabled: 'true'};
    assert.equal(a2aPushSecretsChange.validateRelease(approved), true);
    assert.equal(a2aPushSecretsChange.validateRelease({...approved, enabled: 'false'}), false);
    for (const fields of [{eventName: 'issue_comment'}, {ref: 'refs/heads/feature'}, {configurationScope: 'repository'}, {firstPartyOAuth: 'true'}])
        assert.throws(() => a2aPushSecretsChange.validateRelease({...approved, ...fields}), /a2a_push_secrets schema opt-in requires a manual main dispatch/);
});
