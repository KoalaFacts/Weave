/** The `a2a_push_secrets` table and its `account_id` index (owner-approved on 2026-12-30, option 1 on #607: per-address
 * HMAC-SHA256 signing secrets for A2A inbox wake pushes, R3-2), as one approved additive schema change
 * (approved-schema-change.ts). Applying it stays a per-run opt-in on a manual production dispatch. It references only
 * `account_addresses` and `accounts`, which every release already has.
 */
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {approvedSchemaChange, runReleaseGate} from './approved-schema-change.ts';

// The reviewed statements, byte for byte as `src/schema.ts` generates them; a test pins the generator to these.
export const approvedA2aPushSecretsStatements = [
    'CREATE TABLE `a2a_push_secrets` (\n' +
    '\t`address_id` text PRIMARY KEY NOT NULL,\n' +
    '\t`account_id` text NOT NULL,\n' +
    '\t`secret_hex` text NOT NULL,\n' +
    '\t`include_payload` integer DEFAULT 0 NOT NULL,\n' +
    '\t`created_at` integer NOT NULL,\n' +
    '\t`updated_at` integer NOT NULL,\n' +
    '\tFOREIGN KEY (`address_id`) REFERENCES `account_addresses`(`address_id`) ON UPDATE no action ON DELETE restrict,\n' +
    '\tFOREIGN KEY (`account_id`) REFERENCES `accounts`(`account_id`) ON UPDATE no action ON DELETE restrict,\n' +
    '\tCONSTRAINT "a2a_push_secrets_hex" CHECK(length(secret_hex)=64 AND secret_hex NOT GLOB \'*[^0-9a-f]*\'),\n' +
    '\tCONSTRAINT "a2a_push_secrets_include_payload" CHECK(include_payload IN (0,1)),\n' +
    '\tCONSTRAINT "a2a_push_secrets_updated" CHECK(updated_at>=created_at)\n' +
    ');\n',
    'CREATE INDEX "a2a_push_secrets_owner" ON "a2a_push_secrets" ("account_id");'
] as const;
export const a2aPushSecretsChange = approvedSchemaChange('a2a_push_secrets', 'a2a_push_secrets_owner', approvedA2aPushSecretsStatements);

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href)
    runReleaseGate(a2aPushSecretsChange, 'WEAVE_RELEASE_A2A_PUSH_SECRETS_SCHEMA');
