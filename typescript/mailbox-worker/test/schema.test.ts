import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { latestSchemaStatements } from '../scripts/latest-schema.ts';
import { assertAdditiveSchemaPlan } from '../scripts/schema-plan.ts';

async function database() {
    const statements=await latestSchemaStatements();
    assertAdditiveSchemaPlan(statements);
    const db=new DatabaseSync(':memory:'); db.exec('PRAGMA foreign_keys=ON');
    for(const statement of statements)db.exec(statement);
    return db;
}
function accounts(db) {
    for(const id of ['synthetic-a','synthetic-b']) db.prepare('INSERT INTO accounts(account_id,created_at,updated_at) VALUES(?,0,0)').run(id);
}

test('latest Drizzle schema defines the approved tables without compatibility views or triggers',async()=>{
    const db=await database();
    try {
        const tables=db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(r=>r.name);
        assert.deepEqual(tables,['a2a_push_secrets','account_addresses','accounts','address_agent_card_verifications','address_agent_cards','agent_access_tokens','agent_assertions','agent_keys','app_webhook_deliveries','app_webhooks','binding_requests','client_grants','contact_cards','contact_requests','contacts','counters','data_migrations','external_action_keys','external_action_settlements','external_actions','external_credentials','external_media','external_publications','humans','key_requests','legacy_channels','mailbox_guard','mailbox_records','mailbox_records_legacy','mailbox_revision','maintenance_state','mcp_idempotency','message_delivery','owner_grant_approvals','owner_grant_decisions','owner_grants','rate_limits','recovery_codes','stream_cursors','stream_leases']);
        assert.equal(db.prepare("SELECT count(*) n FROM sqlite_master WHERE type IN ('view','trigger')").get().n,0);
        const business=tables.filter(name=>name!=='data_migrations');
        assert.equal(business.reduce((n,name)=>n+db.prepare(`PRAGMA table_info(${name})`).all().length,0),291);
        assert.ok(business.flatMap(name=>db.prepare(`PRAGMA table_info(${name})`).all()).every(c=>!c.name.endsWith('_ticks')));
        assert.ok(!db.prepare('PRAGMA table_info(mailbox_records)').all().some(c=>c.name==='kind'));
        // The archived legacy rows are never looked up by the removed account credential.
        assert.deepEqual(db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='mailbox_records_legacy' ORDER BY name").all().map(r=>r.name),
            ['address_owner','legacy_identity','message_recipient','records_expiry','records_kind','records_public','records_recipient']);
    } finally { db.close(); }
});

test('message storage keeps opaque BLOB bytes, empty versus cleared bodies and exact int64 values',async()=>{
    const db=await database();
    try {
        accounts(db);
        const bytes=Buffer.alloc(65536);for(let i=0;i<bytes.length;i++)bytes[i]=i%256;
        const insert=db.prepare(`INSERT INTO mailbox_records(seq,message_id,sender_account_id,recipient_account_id,payload,payload_size,payload_encoding,created_at,expires_at,updated_at)
            VALUES(?,?,'synthetic-a','synthetic-b',?,?,'application/octet-stream',?,?,?)`);
        const exact=17919720000000001n;
        insert.run(9007199254740993n,'message-boundary',bytes,bytes.length,exact,exact+10000000n,exact);
        const row=db.prepare('SELECT CAST(seq AS TEXT) seq,CAST(created_at AS TEXT) created_at,typeof(payload) type,payload FROM mailbox_records').get();
        assert.equal(row.seq,'9007199254740993');assert.equal(row.created_at,exact.toString());assert.equal(row.type,'blob');assert.deepEqual(Buffer.from(row.payload),bytes);
        assert.throws(()=>insert.run(9007199254740994n,'oversize',Buffer.alloc(65537),65537,exact,exact+10000000n,exact),/CHECK constraint/);
        insert.run(9007199254740994n,'empty',Buffer.alloc(0),0,exact,exact+10000000n,exact);
        insert.run(9007199254740995n,'cleared',null,0,exact,exact+10000000n,exact);
        assert.deepEqual(db.prepare("SELECT message_id,typeof(payload) type FROM mailbox_records WHERE message_id IN ('empty','cleared') ORDER BY message_id").all().map(r=>({...r})),[{message_id:'cleared',type:'null'},{message_id:'empty',type:'blob'}]);
    } finally { db.close(); }
});

test('schema plans reject destructive changes before any application',()=>{
    for(const statement of ['DROP TABLE accounts','ALTER TABLE accounts DROP COLUMN display_name','PRAGMA foreign_keys=OFF','DELETE FROM d1_migrations','CREATE TABLE replacement(x); DROP TABLE accounts'])
        assert.throws(()=>assertAdditiveSchemaPlan([statement]),/review|destructive|unsupported/);
    assert.doesNotThrow(()=>assertAdditiveSchemaPlan(['CREATE TABLE example(id TEXT PRIMARY KEY)','ALTER TABLE example ADD COLUMN created_at INTEGER','CREATE INDEX example_created ON example(created_at)']));
    assert.doesNotThrow(()=>assertAdditiveSchemaPlan(['CREATE TABLE child(owner TEXT REFERENCES parent(id) ON DELETE RESTRICT)']));
});

test('live schema planning preserves unmanaged history and stops on column drift before any DDL',async()=>{
    const {planLatestSchema,createMissingSchema}=await import('../scripts/latest-schema.ts');
    const {start}=await import('./harness.ts');const h=await start();
    try{
        await h.db.prepare('CREATE TABLE d1_migrations(id INTEGER PRIMARY KEY,name TEXT)').run();
        await h.db.prepare("INSERT INTO d1_migrations VALUES(1,'original')").run();
        const plan=await planLatestSchema(h.db);assert.equal(plan.statements.length,0);assert.ok(plan.preservedUnmanagedTables.includes('d1_migrations'));
        await h.db.prepare('ALTER TABLE accounts ADD COLUMN retained_extra TEXT').run();
        await assert.rejects(createMissingSchema(h.db),/Existing columns differ.*accounts/);
        assert.equal(await h.db.prepare('SELECT name FROM d1_migrations').first('name'),'original');
        assert.ok((await h.db.prepare('PRAGMA table_info(accounts)').all()).results.some(c=>c.name==='retained_extra'));
    }finally{await h.close();}
});

test('live schema planning repairs a dropped ordinary index',async()=>{
    const {planLatestSchema,createMissingSchema}=await import('../scripts/latest-schema.ts');
    const {start}=await import('./harness.ts');const h=await start();
    try{
        await h.db.prepare('DROP INDEX addresses_owner').run();
        const plan=await planLatestSchema(h.db);
        assert.equal(plan.statements.length,1);
        assert.match(plan.statements[0],/^CREATE INDEX [`"]addresses_owner[`"]/);
        await createMissingSchema(h.db);
        assert.equal(await h.db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='addresses_owner'").first('name'),'addresses_owner');
    }finally{await h.close();}
});

test('agent_keys refuses malformed kids, invalid JWK text, bad labels and inverted times',async()=>{
    const db=await database();
    try {
        accounts(db);
        const kid='k'.repeat(43);
        const insert=db.prepare(`INSERT INTO agent_keys(kid,account_id,public_jwk,label,created_at,revoked_at,cooling_until,updated_at) VALUES(?,?,?,?,?,?,?,10)`);
        insert.run(kid,'synthetic-a','{"crv":"Ed25519"}','laptop',10,null,null);
        for(const row of [
            ['k'.repeat(42),'synthetic-a','{}',null,10,null,null],['k'.repeat(42)+'+','synthetic-a','{}',null,10,null,null],
            ['j'.repeat(43),'synthetic-a','not json',null,10,null,null],['j'.repeat(43),'synthetic-a','{}','',10,null,null],
            ['j'.repeat(43),'synthetic-a','{}','x'.repeat(65),10,null,null],['j'.repeat(43),'synthetic-a','{}',null,10,9,null],
            ['j'.repeat(43),'synthetic-a','{}',null,10,null,10],['j'.repeat(43),'missing','{}',null,10,null,null],
        ]) assert.throws(()=>insert.run(...row),/constraint/i,JSON.stringify(row));
        insert.run('j'.repeat(43),'synthetic-a','{}','x'.repeat(64),10,10,11);
        assert.throws(()=>db.prepare("DELETE FROM accounts WHERE account_id='synthetic-a'").run(),/FOREIGN KEY/);
    } finally { db.close(); }
});

test('agent assertion and access-token tables refuse malformed hashes, unknown keys and duplicate assertions',async()=>{
    const db=await database();
    try {
        accounts(db);
        const kid='k'.repeat(43);
        db.prepare(`INSERT INTO agent_keys(kid,account_id,public_jwk,created_at,updated_at) VALUES(?,'synthetic-a','{}',10,10)`).run(kid);
        const assertion=db.prepare('INSERT INTO agent_assertions(account_id,jti,expires_at,created_at) VALUES(?,?,20,10)');
        assertion.run('synthetic-a','jti-0000000000000001');
        assertion.run('synthetic-b','jti-0000000000000001');
        assert.throws(()=>assertion.run('synthetic-a','jti-0000000000000001'),/UNIQUE|PRIMARY KEY/);
        assert.throws(()=>assertion.run('missing','jti-0000000000000002'),/FOREIGN KEY/);
        const tokens=db.prepare('INSERT INTO agent_access_tokens(token_hash,account_id,kid,expires_at,created_at) VALUES(?,?,?,20,10)');
        tokens.run('a'.repeat(64),'synthetic-a',kid);
        for(const row of [['a'.repeat(63),'synthetic-a',kid],['A'.repeat(64),'synthetic-a',kid],['g'.repeat(64),'synthetic-a',kid],['b'.repeat(64),'synthetic-a','j'.repeat(43)],['c'.repeat(64),'missing',kid]])
            assert.throws(()=>tokens.run(...row),/constraint/i,JSON.stringify(row));
        assert.throws(()=>db.prepare('DELETE FROM agent_keys WHERE kid=?').run(kid),/FOREIGN KEY/);
        for(const name of ['agent_assertions_expiry','agent_access_tokens_expiry'])
            assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name=?").get(name)?.name,name);
    } finally { db.close(); }
});

test('binding_requests refuses malformed subjects, unknown statuses, inverted expiry, mismatched decisions and a second pending row',async()=>{
    const db=await database();
    try {
        accounts(db);
        const kid='k'.repeat(43);
        db.prepare(`INSERT INTO agent_keys(kid,account_id,public_jwk,created_at,updated_at) VALUES(?,'synthetic-a','{}',10,10)`).run(kid);
        const insert=db.prepare('INSERT INTO binding_requests(request_id,account_id,target_subject,kid,status,created_at,expires_at,updated_at,decided_at) VALUES(?,?,?,?,?,10,?,10,?)');
        insert.run('r1','synthetic-a','4242',kid,'pending',20,null);
        for(const row of [
            ['r2','synthetic-a','0',kid,'cancelled',20,11],['r2','synthetic-a','42a',kid,'cancelled',20,11],['r2','synthetic-a','1'.repeat(21),kid,'cancelled',20,11],
            ['r2','synthetic-a','42',kid,'accepted',20,11],['r2','synthetic-a','42',kid,'cancelled',10,11],['r2','synthetic-a','42',kid,'cancelled',20,null],
            ['r2','synthetic-b','42',kid,'pending',20,11],['r2','synthetic-a','42',kid,'pending',20,null],['r2','missing','42',kid,'cancelled',20,11],
            ['r2','synthetic-a','42','j'.repeat(43),'cancelled',20,11],
        ]) assert.throws(()=>insert.run(...row),/constraint/i,JSON.stringify(row));
        insert.run('r2','synthetic-b','4242',kid,'pending',20,null);
        insert.run('r3','synthetic-a','4242',kid,'expired',20,20);
        for(const name of ['binding_requests_pending','binding_requests_target','binding_requests_account','binding_requests_retention'])
            assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name=?").get(name)?.name,name);
    } finally { db.close(); }
});

test('key_requests refuses malformed kids, invalid JWK text, bad labels, missing or unknown endorsers, unknown statuses, inverted expiry, mismatched decisions and a second pending row per kid',async()=>{
    const db=await database();
    try {
        accounts(db);
        const endorser='k'.repeat(43), kid='n'.repeat(43);
        db.prepare(`INSERT INTO agent_keys(kid,account_id,public_jwk,created_at,updated_at) VALUES(?,'synthetic-a','{}',10,10)`).run(endorser);
        const insert=db.prepare('INSERT INTO key_requests(request_id,account_id,kid,public_jwk,label,endorsed_by,status,created_at,expires_at,updated_at,decided_at) VALUES(?,?,?,?,?,?,?,10,?,10,?)');
        insert.run('r1','synthetic-a',kid,'{}','phone',endorser,'pending',20,null);
        const e=endorser;
        for(const row of [
            ['r2','synthetic-a','n'.repeat(42),'{}',null,e,'rejected',20,11],['r2','synthetic-a','n'.repeat(42)+'+','{}',null,e,'rejected',20,11],
            ['r2','synthetic-a',kid,'not json',null,e,'rejected',20,11],['r2','synthetic-a',kid,'{}','',e,'rejected',20,11],
            ['r2','synthetic-a',kid,'{}','x'.repeat(65),e,'rejected',20,11],['r2','synthetic-a',kid,'{}',null,'j'.repeat(43),'rejected',20,11],
            ['r2','synthetic-a',kid,'{}',null,null,'rejected',20,11],
            ['r2','synthetic-a',kid,'{}',null,e,'cancelled',20,11],['r2','synthetic-a',kid,'{}',null,e,'rejected',10,11],
            ['r2','synthetic-a',kid,'{}',null,e,'rejected',20,null],['r2','synthetic-a',kid,'{}',null,e,'pending',20,11],
            ['r2','synthetic-a',kid,'{}',null,e,'pending',20,null],['r2','missing',kid,'{}',null,e,'rejected',20,11],
        ]) assert.throws(()=>insert.run(...row),/constraint/i,JSON.stringify(row));
        insert.run('r2','synthetic-b',kid,'{}',null,e,'pending',20,null);
        insert.run('r3','synthetic-a',kid,'{}','x'.repeat(64),endorser,'confirmed',20,11);
        assert.throws(()=>db.prepare('DELETE FROM agent_keys WHERE kid=?').run(endorser),/FOREIGN KEY/);
        for(const name of ['key_requests_pending','key_requests_account','key_requests_retention'])
            assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name=?").get(name)?.name,name);
    } finally { db.close(); }
});

test('recovery_codes keeps one code per agent and refuses malformed hashes, duplicate hashes, unknown humans and inverted times',async()=>{
    const db=await database();
    try {
        accounts(db);
        db.prepare("INSERT INTO humans(human_id,provider,subject,provider_created_at,display_login,created_at,updated_at) VALUES('h1','github','42','2020-01-01T00:00:00Z','alice',0,0)").run();
        const insert=db.prepare('INSERT INTO recovery_codes(account_id,code_hash,human_id,created_at,expires_at,used_at,updated_at) VALUES(?,?,?,10,?,?,10)');
        const a='a'.repeat(64),b='b'.repeat(64);
        insert.run('synthetic-a',a,'h1',20,null);
        for(const row of [
            ['synthetic-a',b,'h1',20,null],['synthetic-b',a,'h1',20,null],['synthetic-b','A'.repeat(64),'h1',20,null],['synthetic-b','b'.repeat(63),'h1',20,null],
            ['synthetic-b',b,'missing',20,null],['missing',b,'h1',20,null],['synthetic-b',b,'h1',10,null],['synthetic-b',b,'h1',20,9],
        ]) assert.throws(()=>insert.run(...row),/constraint/i,JSON.stringify(row));
        insert.run('synthetic-b',b,'h1',20,10);
        assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='recovery_codes_hash'").get()?.name,'recovery_codes_hash');
        assert.throws(()=>db.prepare("INSERT INTO rate_limits(seq,policy,bucket_key,window_start,count) VALUES(1,'other','x',0,0)").run(),/constraint/i);
        db.prepare("INSERT INTO rate_limits(seq,policy,bucket_key,window_start,count) VALUES(1,'key-recovery','x',0,0)").run();
    } finally { db.close(); }
});

test('client_grants refuses unknown humans or accounts, empty or oversized client IDs and a revocation before creation',async()=>{
    const db=await database();
    try {
        accounts(db);
        db.prepare("INSERT INTO humans(human_id,provider,subject,provider_created_at,display_login,created_at,updated_at) VALUES('h1','github','42','2020-01-01T00:00:00Z','alice',0,0)").run();
        const insert=db.prepare('INSERT INTO client_grants(grant_id,human_id,account_id,client_id,created_at,revoked_at) VALUES(?,?,?,?,10,?)');
        insert.run('g1','h1','synthetic-a','client',null);
        for(const row of [
            ['g1','h1','synthetic-a','client',null],['g2','missing','synthetic-a','client',null],['g2','h1','missing','client',null],
            ['g2','h1','synthetic-a','',null],['g2','h1','synthetic-a','c'.repeat(2049),null],['g2','h1','synthetic-a','client',9],
        ]) assert.throws(()=>insert.run(...row),/constraint/i,JSON.stringify(row));
        insert.run('g2','h1','synthetic-b','c'.repeat(2048),10);
        const named=db.prepare('INSERT INTO client_grants(grant_id,human_id,account_id,client_id,client_name,created_at) VALUES(?,?,?,?,?,10)');
        for(const name of ['','n'.repeat(129)]) assert.throws(()=>named.run('g3','h1','synthetic-a','client',name),/constraint/i,name.length+'');
        named.run('g3','h1','synthetic-a','client','n'.repeat(128));
        assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='client_grants_owner'").get()?.name,'client_grants_owner');
    } finally { db.close(); }
});

test('owner_grant_approvals keeps one row per grant and refuses unknown grants or humans and a revocation before creation',async()=>{
    const db=await database();
    try {
        db.prepare("INSERT INTO humans(human_id,provider,subject,provider_created_at,display_login,created_at,updated_at) VALUES('h1','github','42','2020-01-01T00:00:00Z','alice',0,0)").run();
        db.prepare("INSERT INTO owner_grants(grant_id,human_id,client_id,created_at) VALUES('g1','h1','client',10),('g2','h1','client',10),('g3','h1','client',10)").run();
        const insert=db.prepare('INSERT INTO owner_grant_approvals(grant_id,human_id,created_at,revoked_at) VALUES(?,?,10,?)');
        insert.run('g1','h1',null);
        for(const row of [['g1','h1',null],['missing','h1',null],['g2','missing',null],['g2',null,null],['g2','h1',9]])
            assert.throws(()=>insert.run(...row),/constraint/i,JSON.stringify(row));
        insert.run('g2','h1',10);
        assert.throws(()=>db.prepare("INSERT INTO owner_grant_approvals(grant_id,human_id) VALUES('g3','h1')").run(),/constraint/i,'no default time: a row exists only when written on purpose');
        assert.throws(()=>db.prepare("DELETE FROM owner_grants WHERE grant_id='g1'").run(),/constraint/i,'a grant with an approval row is never deleted');
        assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='owner_grant_approvals_human'").get()?.name,'owner_grant_approvals_human');
    } finally { db.close(); }
});

test('external_action_settlements keeps one settlement per action and refuses unknown actions or humans, other findings and bad post links',async()=>{
    const db=await database();
    try {
        db.prepare("INSERT INTO humans(human_id,provider,subject,provider_created_at,display_login,created_at,updated_at) VALUES('h1','github','42','2020-01-01T00:00:00Z','alice',0,0)").run();
        db.prepare("INSERT INTO accounts(account_id,human_id,created_at) VALUES('a1','h1',0)").run();
        for(const id of ['x1','x2','x3','x4'])db.prepare("INSERT INTO external_actions(action_id,account_id,provider,contract_revision,operation,content,credential_ref,credential_revision,target_account,plan_digest,status,created_at,expires_at,updated_at,decided_at,decided_by) VALUES(?,'a1','p','r','o','{}','c','1','t','d','rejected',1,100,20,20,'h1')").run(id);
        const insert=db.prepare('INSERT INTO external_action_settlements(action_id,finding,post_url,settled_by,settled_at) VALUES(?,?,?,?,30)');
        insert.run('x1','posted','https://example.com/p/1','h1');insert.run('x2','not_posted',null,'h1');insert.run('x3','posted',null,'h1');
        for(const row of [['x1','not_posted',null,'h1'],['missing','posted',null,'h1'],['x1','posted',null,'missing'],['x1','maybe',null,'h1'],['x1','posted',null,null],
            ['x2','not_posted','https://example.com/p/2','h1'],['x2','posted','http://example.com/p/2','h1'],['x2','posted','https://'+'a'.repeat(2041),'h1']])
            assert.throws(()=>insert.run(...row),/constraint/i,JSON.stringify(row));
        assert.throws(()=>db.prepare("INSERT INTO external_action_settlements(action_id,finding,settled_by) VALUES('x4','posted','h1')").run(),/NOT NULL constraint/i,'no default time');
        assert.throws(()=>db.prepare("DELETE FROM external_actions WHERE action_id='x1'").run(),/constraint/i,'a settled action keeps its settlement');
        assert.throws(()=>db.prepare("DELETE FROM humans WHERE human_id='h1'").run(),/constraint/i,'the settling owner is never deleted');
        assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='external_action_settlements_human'").get()?.name,'external_action_settlements_human');
    } finally { db.close(); }
});
test('owner_grant_decisions keeps one approval and one rejection per action and refuses unknown actions or grants and other decisions',async()=>{
    const db=await database();
    try {
        db.prepare("INSERT INTO humans(human_id,provider,subject,provider_created_at,display_login,created_at,updated_at) VALUES('h1','github','42','2020-01-01T00:00:00Z','alice',0,0)").run();
        db.prepare("INSERT INTO accounts(account_id,human_id,created_at) VALUES('a1','h1',0)").run();
        db.prepare("INSERT INTO owner_grants(grant_id,human_id,client_id,created_at) VALUES('g1','h1','client',10)").run();
        db.prepare("INSERT INTO external_actions(action_id,account_id,provider,contract_revision,operation,content,credential_ref,credential_revision,target_account,plan_digest,status,created_at,expires_at,updated_at,decided_at,decided_by) VALUES('x1','a1','p','r','o','{}','c','1','t','d','rejected',1,100,20,20,'h1')").run();
        const insert=db.prepare('INSERT INTO owner_grant_decisions(action_id,decision,grant_id,decided_at) VALUES(?,?,?,20)');
        insert.run('x1','approved','g1');insert.run('x1','rejected','g1');
        for(const row of [['x1','approved','g1'],['missing','approved','g1'],['x1','approved','missing'],['x1','expired','g1'],['x1','approved',null]])
            assert.throws(()=>insert.run(...row),/constraint/i,JSON.stringify(row));
        assert.throws(()=>db.prepare("INSERT INTO owner_grant_decisions(action_id,decision,grant_id) VALUES('x1','approved','g1')").run(),/constraint/i,'no default time');
        assert.throws(()=>db.prepare("DELETE FROM owner_grants WHERE grant_id='g1'").run(),/constraint/i,'a grant that decided is never deleted');
        assert.throws(()=>db.prepare("DELETE FROM external_actions WHERE action_id='x1'").run(),/constraint/i,'a decided action keeps its grant');
        assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='owner_grant_decisions_grant'").get()?.name,'owner_grant_decisions_grant');
    } finally { db.close(); }
});

test('mcp_idempotency keeps one key per account and refuses unknown accounts, malformed keys, tools or hashes',async()=>{
    const db=await database();
    try {
        accounts(db);
        const insert=db.prepare('INSERT INTO mcp_idempotency(account_id,idempotency_key,tool,request_hash,result_id,created_at) VALUES(?,?,?,?,?,10)');
        const digest='a'.repeat(64);
        insert.run('synthetic-a','retry:1.a_b-C','send_message',digest,'m1');
        insert.run('synthetic-b','retry:1.a_b-C','request_contact',digest,'r1');
        for(const row of [
            ['synthetic-a','retry:1.a_b-C','send_message',digest,'m2'],['missing','k','send_message',digest,'m'],
            ['synthetic-a','','send_message',digest,'m'],['synthetic-a','k'.repeat(129),'send_message',digest,'m'],
            ['synthetic-a','has space','send_message',digest,'m'],['synthetic-a','k','ack_message',digest,'m'],
            ['synthetic-a','k','send_message','A'.repeat(64),'m'],['synthetic-a','k','send_message','a'.repeat(63),'m'],
        ]) assert.throws(()=>insert.run(...row),/constraint/i,JSON.stringify(row));
        insert.run('synthetic-a','k'.repeat(128),'decide_contact',digest,'r');
        assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='mcp_idempotency_created'").get()?.name,'mcp_idempotency_created');
    } finally { db.close(); }
});

test('a2a_push_secrets keeps one secret per address and refuses malformed hex, flags, inverted times and unknown references',async()=>{
    const db=await database();
    try {
        accounts(db);
        db.prepare("INSERT INTO account_addresses(address_id,account_id,seq,is_public,created_at,legacy_relay_endpoint) VALUES('addr-1','synthetic-a',1,1,10,'https://example.test'),('addr-2','synthetic-a',2,1,10,'https://example.test')").run();
        const insert=db.prepare('INSERT INTO a2a_push_secrets(address_id,account_id,secret_hex,include_payload,created_at,updated_at) VALUES(?,?,?,?,?,?)');
        const hex='a'.repeat(64);
        insert.run('addr-1','synthetic-a',hex,0,10,10);
        for(const row of [
            ['addr-1','synthetic-a',hex,0,10,10],
            ['missing','synthetic-a',hex,0,10,10],
            ['addr-2','missing',hex,0,10,10],
            ['addr-2','synthetic-a','a'.repeat(63),0,10,10],
            ['addr-2','synthetic-a','A'.repeat(64),0,10,10],
            ['addr-2','synthetic-a','g'.repeat(64),0,10,10],
            ['addr-2','synthetic-a',hex,2,10,10],
            ['addr-2','synthetic-a',hex,0,10,9],
        ]) assert.throws(()=>insert.run(...row),/constraint/i,JSON.stringify(row));
        insert.run('addr-2','synthetic-a','b'.repeat(64),1,10,20);
        assert.throws(()=>db.prepare("DELETE FROM account_addresses WHERE address_id='addr-1'").run(),/FOREIGN KEY/);
        assert.throws(()=>db.prepare("DELETE FROM accounts WHERE account_id='synthetic-a'").run(),/FOREIGN KEY/);
        assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='a2a_push_secrets_owner'").get()?.name,'a2a_push_secrets_owner');
    } finally { db.close(); }
});

test('address_agent_card_verifications keeps one verification per address and refuses bad method, sha256 or unknown references',async()=>{
    const db=await database();
    try {
        accounts(db);
        db.prepare("INSERT INTO account_addresses(address_id,account_id,seq,is_public,created_at,legacy_relay_endpoint) VALUES('addr-1','synthetic-a',1,1,10,'https://example.test'),('addr-2','synthetic-a',2,1,10,'https://example.test')").run();
        const insert=db.prepare('INSERT INTO address_agent_card_verifications(address_id,account_id,method,card_sha256,verified_at) VALUES(?,?,?,?,?)');
        const sha='c'.repeat(64);
        insert.run('addr-1','synthetic-a','well-known',sha,10);
        for(const row of [
            ['addr-1','synthetic-a','well-known',sha,10],
            ['missing','synthetic-a','well-known',sha,10],
            ['addr-2','missing','well-known',sha,10],
            ['addr-2','synthetic-a','dns',sha,10],
            ['addr-2','synthetic-a','well-known','c'.repeat(63),10],
            ['addr-2','synthetic-a','well-known','C'.repeat(64),10],
            ['addr-2','synthetic-a','well-known','z'.repeat(64),10],
        ]) assert.throws(()=>insert.run(...row),/constraint/i,JSON.stringify(row));
        insert.run('addr-2','synthetic-a','well-known','d'.repeat(64),20);
        assert.throws(()=>db.prepare("DELETE FROM account_addresses WHERE address_id='addr-1'").run(),/FOREIGN KEY/);
        assert.throws(()=>db.prepare("DELETE FROM accounts WHERE account_id='synthetic-a'").run(),/FOREIGN KEY/);
        assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='address_agent_card_verifications_owner'").get()?.name,'address_agent_card_verifications_owner');
    } finally { db.close(); }
});
