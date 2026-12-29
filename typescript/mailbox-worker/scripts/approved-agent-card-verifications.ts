/** The `address_agent_card_verifications` table and its `account_id` index (owner-approved on 2026-12-30, option 1 on #613:
 * verified `/.well-known/agent-card.json` proofs bound to the canonical SHA-256 of the stored Agent Card, R6), as one
 * approved additive schema change (approved-schema-change.ts). Applying it stays a per-run opt-in on a manual production
 * dispatch. It references only `account_addresses` and `accounts`, which every release already has.
 */
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {approvedSchemaChange, runReleaseGate} from './approved-schema-change.ts';

// The reviewed statements, byte for byte as `src/schema.ts` generates them; a test pins the generator to these.
export const approvedAgentCardVerificationsStatements = [
    'CREATE TABLE `address_agent_card_verifications` (\n' +
    '\t`address_id` text PRIMARY KEY NOT NULL,\n' +
    '\t`account_id` text NOT NULL,\n' +
    '\t`method` text NOT NULL,\n' +
    '\t`card_sha256` text NOT NULL,\n' +
    '\t`verified_at` integer NOT NULL,\n' +
    '\tFOREIGN KEY (`address_id`) REFERENCES `account_addresses`(`address_id`) ON UPDATE no action ON DELETE restrict,\n' +
    '\tFOREIGN KEY (`account_id`) REFERENCES `accounts`(`account_id`) ON UPDATE no action ON DELETE restrict,\n' +
    '\tCONSTRAINT "address_agent_card_verifications_method" CHECK(method=\'well-known\'),\n' +
    '\tCONSTRAINT "address_agent_card_verifications_sha256" CHECK(length(card_sha256)=64 AND card_sha256 NOT GLOB \'*[^0-9a-f]*\')\n' +
    ');\n',
    'CREATE INDEX "address_agent_card_verifications_owner" ON "address_agent_card_verifications" ("account_id");'
] as const;
export const agentCardVerificationsChange = approvedSchemaChange('address_agent_card_verifications', 'address_agent_card_verifications_owner', approvedAgentCardVerificationsStatements);

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href)
    runReleaseGate(agentCardVerificationsChange, 'WEAVE_RELEASE_AGENT_CARD_VERIFICATIONS_SCHEMA');
