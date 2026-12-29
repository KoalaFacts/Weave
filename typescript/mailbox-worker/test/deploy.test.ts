import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync, existsSync } from 'node:fs';
import { basename } from 'node:path';
import { deploy, deploymentConfig } from '../scripts/deploy.ts';
import { start } from './harness.ts';
import { completedMigration } from '../scripts/completed-migration.ts';
import { createMissingSchema, planLatestSchema } from '../scripts/latest-schema.ts';
const base=JSON.parse(readFileSync(new URL('../wrangler.jsonc',import.meta.url)));
const database={uuid:'11111111-2222-3333-4444-555555555555',name:'synthetic-weave'};
const version='aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const env={CLOUDFLARE_ACCOUNT_ID:'a'.repeat(32),CLOUDFLARE_API_TOKEN:'synthetic-deploy-token'};
const dbBinding={name:'db',type:'d1',id:database.uuid};
function fixture({status=200,failAt=0,bindingResult=[dbBinding],databaseResult=database,settings={},extraEnv={}}={}){
    const requests=[],commands=[],paths=[],configs=[],events=[];
    const f={requests,commands,paths,configs,events,closed:false};
    f.options={env:{...env,...extraEnv},fetchImpl:async(url,options)=>{
        requests.push(url);assert.equal(options.redirect,'error');assert.equal(options.headers.Authorization,'Bearer '+env.CLOUDFLARE_API_TOKEN);
        let result;
        if(url.endsWith('/workers/subdomain'))result={subdomain:'weave-389'};
        else if(url.includes('/versions/'))result={id:version,resources:{bindings:[...bindingResult,...Object.entries({...base.vars,MAINTENANCE_MODE:'false'}).map(([name,text])=>({name,type:'plain_text',text}))]}};
        else if(url.endsWith('/settings'))result={bindings:commands.length?[...bindingResult,...Object.entries({...base.vars,MAINTENANCE_MODE:events.filter(e=>e==='maintenance'||e==='active').at(-1)==='maintenance'?'true':'false',...settings}).filter(([,value])=>value!==undefined).map(([name,text])=>({name,type:'plain_text',text}))]:bindingResult};
        else result=databaseResult;
        return {ok:status===200,status,json:async()=>({success:true,result})};
    },run:args=>{
        commands.push(args.slice(0,-2));paths.push(args.at(-1));events.push(basename(args.at(-1),'.json'));
        const config=readFileSync(args.at(-1),'utf8');assert.ok(!config.includes(env.CLOUDFLARE_API_TOKEN));configs.push(JSON.parse(config));
        return {status:commands.length===failAt?1:0,stdout:events.at(-1)==='recovery'?'Worker Version ID: '+version+'\n':''};
    },buildBundles:async()=>({index:'a'.repeat(64),recovery:'b'.repeat(64)}),openDatabase:async path=>{
        const config=JSON.parse(readFileSync(path));assert.equal(config.d1_databases[0].remote,true);assert.equal(config.d1_databases[0].database_id,database.uuid);
        assert.ok(!JSON.stringify(config).includes(env.CLOUDFLARE_API_TOKEN));
        return {db:{prepare:()=>({all:async()=>({results:['mailbox_records','mailbox_revision','mailbox_guard'].map(name=>({name}))})})},close:async()=>{f.closed=true;}};
    },verifyMigration:async()=>{events.push('migration');return {alreadyCompleted:true,checksum:completedMigration.checksum};},planSchema:async()=>({statements:[],preservedUnmanagedTables:['d1_migrations']}),applySchema:async()=>{events.push('schema');}};
    return f;
}
test('deployment configuration targets only the existing Worker and retains demo limits',()=>{
    const config=deploymentConfig(base,env);assert.equal(config.name,'demo');assert.equal(config.d1_databases[0].binding,'db');assert.equal(config.workers_dev,true);assert.equal(base.preview_urls,false);assert.equal(config.preview_urls,false);assert.equal(config.vars.WEAVE_HOST,undefined);assert.equal(config.d1_databases[0].migrations_dir,undefined);
    assert.throws(()=>deploymentConfig(base,{...env,CLOUDFLARE_ACCOUNT_ID:''}),/CLOUDFLARE_ACCOUNT_ID/);
});
test('checked-in configuration carries no registration or cleanup settings and ignores inherited ones',()=>{
    for(const name of ['CLEANUP_MAX_MESSAGES','CLEANUP_TIME_BUDGET_MS','REGISTRATION_ENABLED'])assert.equal(name in base.vars,false,name);
    const config=deploymentConfig(base,{...env,WEAVE_HOST:'https://stale.example.test',CLEANUP_MAX_MESSAGES:'128',WEAVE_CLEANUP_MAX_MESSAGES:'128'});
    assert.deepEqual(config.vars,base.vars);assert.equal(config.vars.WEAVE_HOST,undefined);
});
test('deployment pauses all work, verifies the completed migration and schema, retains recovery before activating',async()=>{
    const f=fixture();const result=await deploy(f.options);
    assert.deepEqual(f.events,['migration','maintenance','schema','recovery','active']);
    assert.deepEqual(f.commands,[['deploy','--keep-vars','--no-bundle'],['versions','upload','--keep-vars','--no-bundle','--tag','schema-recovery'],['deploy','--keep-vars','--no-bundle']]);
    assert.equal(f.requests.length,6);assert.equal(result.recoveryVersion,version);assert.match(result.recoveryCommand,/@100% --yes$/);
    assert.deepEqual(f.configs.map(c=>c.vars.MAINTENANCE_MODE),['true','false','false']);assert.ok(f.configs[1].main.replaceAll('\\','/').endsWith('/dist/recovery.js'));
    assert.ok(f.paths.every(path=>!existsSync(path)));assert.equal(f.closed,true);
});
for(const name of Object.keys({...base.vars,MAINTENANCE_MODE:'true'}))for(const value of ['unexpected',undefined])test(`unverified maintenance ${name} ${value??'missing'} prevents database work`,async()=>{
    const f=fixture({settings:{[name]:value}});await assert.rejects(deploy(f.options),/not confirmed against configuration/);assert.deepEqual(f.events,['migration','maintenance']);assert.equal(f.closed,true);
});
test('unverified active settings reports the completed deployment and never selects the old schema',async()=>{
    const f=fixture(),fetch=f.options.fetchImpl;f.options.fetchImpl=async(...args)=>{const r=await fetch(...args);return f.commands.length===3?{...r,ok:false,status:403}:r;};
    await assert.rejects(deploy(f.options),/HTTP 403.*active deployment completed/);assert.equal(f.commands.length,3);assert.equal(f.closed,true);
});
for(const failAt of [1,2,3])test(`command failure ${failAt} stops subsequent operations and preserves the reported stage`,async()=>{
    const f=fixture({failAt});await assert.rejects(deploy(f.options),/failed; stopping.*Last confirmed stage/);assert.equal(f.commands.length,failAt);assert.ok(f.paths.every(path=>!existsSync(path)));assert.equal(f.closed,true);
});
test('verifyMigration failure stops before maintenance or any Worker command',async()=>{
    const f=fixture();f.options.verifyMigration=async()=>{throw Error('synthetic interrupted verifyMigration');};
    await assert.rejects(deploy(f.options),/synthetic interrupted/);assert.equal(f.commands.length,0);assert.equal(f.closed,true);
});
for(const stage of ['applySchema','planSchema'])test(`${stage} failure fails closed without uploading active code`,async()=>{
    const f=fixture();f.options[stage]=async()=>{throw Error('synthetic interrupted '+stage);};
    await assert.rejects(deploy(f.options),/synthetic interrupted/);
    assert.equal(f.commands.length,stage==='planSchema'?0:1,
        'read-only schema drift must not take the live Worker into maintenance');
    assert.equal(f.closed,true);
});
test('maintain mode refuses incompatible existing D1 before changing the live Worker',async()=>{
    const h=await start(),f=fixture();
    try{
        // A real Miniflare D1 table whose shape differs from the reviewed target.
        // planLatestSchema must reject it while the deployed Worker remains active.
        await h.db.prepare('ALTER TABLE accounts ADD COLUMN unexpected_old_shape TEXT').run();
        f.options.openDatabase=async()=>({db:h.db,close:async()=>{f.closed=true;}});
        f.options.planSchema=planLatestSchema;
        await assert.rejects(deploy(f.options),/accounts|schema|column|drift/i);
        assert.equal(f.commands.length,0,'never deploy maintenance on known incompatible schema');
        assert.deepEqual(f.events,['migration']);
        assert.equal(await h.db.prepare("SELECT count(*) n FROM pragma_table_info('accounts') WHERE name='unexpected_old_shape'").first('n'),1);
        assert.equal(f.closed,true);
    }finally{await h.close();}
});
test('missing recovery version prevents active deployment',async()=>{
    const f=fixture(),run=f.options.run;f.options.run=args=>({...run(args),stdout:''});await assert.rejects(deploy(f.options),/Recovery version identifier missing/);assert.equal(f.commands.length,2);
});
test('recovery version API identity mismatch prevents active deployment',async()=>{
    const f=fixture(),fetch=f.options.fetchImpl;f.options.fetchImpl=async(...args)=>{const r=await fetch(...args);return args[0].includes('/versions/')?{...r,json:async()=>({success:true,result:{id:'other'}})}:r;};
    await assert.rejects(deploy(f.options),/Recovery version identity mismatch/);assert.equal(f.commands.length,2);
    assert.equal(JSON.parse(readFileSync(new URL('../test-results/deployment/result.json',import.meta.url),'utf8')).recoveryVersion,undefined);
});
for(const status of [401,403,404])test(`HTTP ${status} stops without retry or mutation`,async()=>{
    const f=fixture({status});await assert.rejects(deploy(f.options),new RegExp('HTTP '+status));assert.equal(f.requests.length,1);assert.equal(f.commands.length,0);
});
for(const bindingResult of [[],{},[{...dbBinding,id:'../other'}],[{...dbBinding,id:'00000000-0000-0000-0000-000000000000'}],[{...dbBinding,type:'kv_namespace'}],[dbBinding,dbBinding]])test('invalid or ambiguous D1 discovery stops before mutation '+JSON.stringify(bindingResult),async()=>{
    const f=fixture({bindingResult});await assert.rejects(deploy(f.options),/existing D1 binding named db/);assert.equal(f.requests.length,2);assert.equal(f.commands.length,0);
});
for(const databaseResult of [{...database,uuid:'22222222-3333-4444-5555-666666666666'},{...database,name:''},{...database,name:'../other'}])test('database identity mismatch stops before mutation '+JSON.stringify(databaseResult),async()=>{
    const f=fixture({databaseResult});await assert.rejects(deploy(f.options),/Existing D1 identity/);assert.equal(f.commands.length,0);
});
for(const requestNumber of [2,3])for(const status of [401,403,404])test(`discovery ${requestNumber} HTTP ${status} stops without retry`,async()=>{
    const f=fixture(),fetch=f.options.fetchImpl;f.options.fetchImpl=async(...args)=>{const r=await fetch(...args);return f.requests.length===requestNumber?{...r,ok:false,status}:r;};
    await assert.rejects(deploy(f.options),new RegExp('HTTP '+status));assert.equal(f.requests.length,requestNumber);assert.equal(f.commands.length,0);
});
test('maintain mode on actual D1 verifies the completed ledger without converting or rewriting it',async()=>{
    const h=await start(),f=fixture();
    try{
        await h.db.prepare('INSERT INTO data_migrations(script_id,checksum,created_at,updated_at,completed_at) VALUES(?,?,1,1,?)')
            .bind(completedMigration.scriptId,completedMigration.checksum,'123').run();
        const before=(await h.db.prepare('SELECT * FROM data_migrations').all()).results;
        f.options.openDatabase=async()=>({db:h.db,close:async()=>{}});delete f.options.verifyMigration;f.options.applySchema=createMissingSchema;f.options.planSchema=planLatestSchema;
        const result=await deploy(f.options);
        assert.deepEqual(result.conversion,{alreadyCompleted:true,checksum:completedMigration.checksum,completedAt:'123'});assert.equal(result.schemaPlan.statements.length,0);
        assert.deepEqual((await h.db.prepare('SELECT * FROM data_migrations').all()).results,before);
    }finally{await h.close();}
});
for(const [name,options] of [['missing ledger table',{legacy:true}],['missing record',{}]])test('maintain mode refuses '+name+' on actual D1 and never converts',async()=>{
    const h=await start(options),f=fixture();
    try{
        f.options.openDatabase=async()=>({db:h.db,close:async()=>{}});delete f.options.verifyMigration;f.options.applySchema=createMissingSchema;f.options.planSchema=planLatestSchema;
        await assert.rejects(deploy(f.options),/completed migration/i);assert.deepEqual(f.events,[]);assert.equal(f.commands.length,0);
        assert.equal(await h.db.prepare("SELECT count(*) n FROM sqlite_master WHERE type='table' AND name='data_migrations'").first('n'),options.legacy?0:1);
    }finally{await h.close();}
});

const completedChecksum=completedMigration.checksum;
async function completedFixture({legacy=false,checksum=completedChecksum,completed='123',record=true,bindingResult=[dbBinding]}={}){
    const h=await start({legacy}),f=fixture({bindingResult,extraEnv:{WEAVE_DEPLOY_DATABASE_MODE:'completed-only'}}),sql=[];
    if(record&&!legacy)await h.db.prepare('INSERT INTO data_migrations(script_id,checksum,created_at,updated_at,completed_at) VALUES(?,?,1,1,?)')
        .bind('normalize-mailbox-records',checksum,completed).run();
    f.options.openDatabase=async()=>({db:{prepare:query=>{sql.push(query);return h.db.prepare(query);},batch:statements=>h.db.batch(statements)},close:async()=>{f.closed=true;}});
    f.options.planSchema=planLatestSchema;
    f.options.verifyMigration=async()=>{throw Error('Unexpected maintain-mode migration check');};
    f.options.applySchema=async()=>{throw Error('Unexpected schema application');};
    return Object.assign(f,{h,sql,writes:()=>sql.filter(query=>!query.startsWith('SELECT ')&&!query.startsWith('PRAGMA '))});
}
// The preflight and ledger-check validations each plan once; change the live
// database just after the preflight plan, as a concurrent administrator could.
function afterPreflight(f,change){
    let plans=0;
    f.options.planSchema=async db=>{const plan=await planLatestSchema(db);if(++plans===1)await change();return plan;};
}
for(const mode of ['','unknown','COMPLETED-ONLY'])test('invalid explicit database mode stops before external operations: '+JSON.stringify(mode),async()=>{
    const f=fixture({extraEnv:{WEAVE_DEPLOY_DATABASE_MODE:mode}});
    await assert.rejects(deploy(f.options),/database mode/i);assert.equal(f.requests.length,0);assert.equal(f.commands.length,0);
});
for(const [name,options] of [
    ['missing table',{legacy:true}],['missing record',{record:false}],['incomplete record',{completed:null}],['checksum mismatch',{checksum:'b'.repeat(64)}]
])test('completed-only refuses '+name+' before any deployment or writes',async()=>{
    const f=await completedFixture(options);
    try{await assert.rejects(deploy(f.options),/completed migration/i);assert.equal(f.commands.length,0);assert.deepEqual(f.writes(),[]);assert.equal(f.closed,true);}
    finally{await f.h.close();}
});
test('completed-only refuses missing schema objects before any deployment or writes',async()=>{
    const f=await completedFixture();
    try{
        await f.h.db.prepare('DROP INDEX messages_identity').run();
        await assert.rejects(deploy(f.options),/empty schema plan/i);assert.equal(f.commands.length,0);assert.deepEqual(f.writes(),[]);
        assert.equal(await f.h.db.prepare("SELECT count(*) n FROM sqlite_master WHERE name='messages_identity'").first('n'),0);
    }finally{await f.h.close();}
});
for(const stage of ['preflight','before-ledger-check','after-ledger-check','before-active'])test('completed-only refuses a migration write gate at '+stage,async()=>{
    const f=await completedFixture(),run=f.options.run,open=f.options.openDatabase;
    const addGate=()=>f.h.db.prepare("CREATE TRIGGER data_migration_write_gate BEFORE INSERT ON mailbox_guard BEGIN SELECT RAISE(ABORT,'data_migration_in_progress'); END").run();
    try{
        if(stage==='preflight')await addGate();
        if(stage==='before-ledger-check')afterPreflight(f,addGate);
        if(stage==='before-active')f.options.run=async args=>{const result=run(args);if(f.events.at(-1)==='recovery')await addGate();return result;};
        if(stage==='after-ledger-check')f.options.openDatabase=async()=>{
            const connection=await open(),batch=connection.db.batch;
            connection.db.batch=async statements=>{const result=await batch(statements);await addGate();return result;};return connection;
        };
        await assert.rejects(deploy(f.options),/migration write gate/i);
        assert.deepEqual(f.events,stage==='before-active'?['recovery']:[]);
        assert.equal(f.writes().length,['preflight','before-ledger-check'].includes(stage)?0:1);
        assert.equal(await f.h.db.prepare("SELECT count(*) n FROM sqlite_master WHERE type='trigger' AND name='data_migration_write_gate'").first('n'),1);
        await assert.rejects(f.h.db.prepare('INSERT INTO mailbox_guard(ok,created_at,updated_at) VALUES(1,1,1)').run(),/data_migration_in_progress/);
    }finally{await f.h.close();}
});
test('completed-only deploys on actual D1 without pausing, with one ledger check and no maintain-mode check or schema writes',async()=>{
    const f=await completedFixture();
    try{
        const before=(await f.h.db.prepare('SELECT * FROM data_migrations').all()).results,revision=(await f.h.db.prepare('SELECT * FROM mailbox_revision').all()).results;
        const result=await deploy(f.options);
        assert.equal(result.databaseMode,'completed-only');assert.equal(result.conversion.alreadyCompleted,true);assert.equal(result.conversion.checksum,completedChecksum);
        assert.deepEqual(f.events,['recovery','active']);assert.equal(result.schemaPlan.statements.length,0);
        assert.deepEqual(f.configs.map(c=>c.vars.MAINTENANCE_MODE),['false','false'],'a completed-only release never serves maintenance');
        assert.equal(f.writes().length,1);assert.match(f.writes()[0],/^CREATE TABLE IF NOT EXISTS `data_migrations`/);
        assert.deepEqual((await f.h.db.prepare('SELECT * FROM data_migrations').all()).results,before);
        assert.deepEqual((await f.h.db.prepare('SELECT * FROM mailbox_revision').all()).results,revision);
    }finally{await f.h.close();}
});
for(const kind of ['ledger','schema'])test('completed-only stops before the ledger check if '+kind+' changed after preflight',async()=>{
    const f=await completedFixture();
    afterPreflight(f,()=>f.h.db.prepare(kind==='ledger'?'UPDATE data_migrations SET completed_at=NULL':'DROP INDEX messages_identity').run());
    try{
        await assert.rejects(deploy(f.options),kind==='ledger'?/completed migration/i:/empty schema plan/i);
        assert.deepEqual(f.events,[]);assert.deepEqual(f.writes(),[]);
    }finally{await f.h.close();}
});
for(const sql of ['DELETE FROM data_migrations','PRAGMA user_version=1','PRAGMA table_info("accounts"); DELETE FROM accounts','SELECT * FROM accounts'])test('completed-only planner cannot dispatch unexpected SQL: '+sql,async()=>{
    const f=await completedFixture();
    f.options.planSchema=async db=>{await db.prepare(sql).all();return {statements:[],preservedUnmanagedTables:[]};};
    try{await assert.rejects(deploy(f.options),/restricted deployment/i);assert.equal(f.commands.length,0);assert.ok(!f.sql.includes(sql));}
    finally{await f.h.close();}
});
test('completed-only metadata statements never expose run or a raw statement after bind',async()=>{
    const f=await completedFixture(),plan=f.options.planSchema;
    f.options.planSchema=async db=>{
        const statement=db.prepare("SELECT name FROM sqlite_master WHERE type='table'");
        assert.equal(statement.run,undefined);assert.equal(statement.bind().run,undefined);
        await assert.rejects(async()=>db.batch([]),/restricted deployment/i);
        return plan(db);
    };
    try{await deploy(f.options);assert.deepEqual(f.events,['recovery','active']);}
    finally{await f.h.close();}
});
for(const kind of ['ledger','schema'])test('completed-only stops after the permitted ledger check when '+kind+' changes',async()=>{
    const f=await completedFixture(),open=f.options.openDatabase;
    f.options.openDatabase=async()=>{
        const connection=await open(),batch=connection.db.batch;
        connection.db.batch=async statements=>{const result=await batch(statements);await f.h.db.prepare(kind==='ledger'?'UPDATE data_migrations SET completed_at=NULL':'DROP INDEX messages_identity').run();return result;};
        return connection;
    };
    try{
        await assert.rejects(deploy(f.options),kind==='ledger'?/completed migration/i:/empty schema plan/i);assert.deepEqual(f.events,[]);
        assert.equal(f.writes().length,1);assert.match(f.writes()[0],/^CREATE TABLE IF NOT EXISTS `data_migrations`/);
    }finally{await f.h.close();}
});
for(const kind of ['ledger','schema'])test('completed-only retains recovery evidence when final '+kind+' validation fails',async()=>{
    const f=await completedFixture(),run=f.options.run;
    f.options.run=async args=>{const result=run(args);if(f.events.at(-1)==='recovery')await f.h.db.prepare(kind==='ledger'?'UPDATE data_migrations SET completed_at=NULL':'DROP INDEX messages_identity').run();return result;};
    try{
        await assert.rejects(deploy(f.options),kind==='ledger'?/completed migration/i:/empty schema plan/i);assert.deepEqual(f.events,['recovery']);assert.equal(f.writes().length,1);
        const report=JSON.parse(readFileSync(new URL('../test-results/deployment/result.json',import.meta.url),'utf8'));
        assert.equal(report.recoveryVersion,version);assert.equal(report.recoveryCommand,'wrangler versions deploy '+version+'@100% --yes');
        assert.equal(report.phase,'schema-aware recovery version retained; previous version still serving');assert.equal(report.finishedAt,undefined);
        assert.match(report.failure,kind==='ledger'?/completed migration/i:/empty schema plan/i);
    }finally{await f.h.close();}
});
for(const evidence of ['changed','missing','failed'])test('completed-only requires successful zero-change evidence from the ledger check: '+evidence,async()=>{
    const f=await completedFixture(),open=f.options.openDatabase;
    f.options.openDatabase=async()=>{
        const connection=await open(),batch=connection.db.batch;
        connection.db.batch=async statements=>{const result=await batch(statements);return result.map(item=>evidence==='changed'?{...item,meta:{...item.meta,changed_db:true}}:evidence==='missing'?{...item,meta:undefined}:{...item,success:false});};
        return connection;
    };
    try{await assert.rejects(deploy(f.options),/did not confirm zero changes/);assert.deepEqual(f.events,[]);assert.equal(f.writes().length,1);}
    finally{await f.h.close();}
});


const existingAuthService=[
    dbBinding,
    {name:'AUTH_SERVER',type:'service',service:'approved-auth-worker'},
    {name:'OAUTH_ISSUER',type:'plain_text',text:'https://auth.weave.example'},
    {name:'OAUTH_RESOURCE',type:'plain_text',text:'https://demo.weave-389.workers.dev/mcp'}
];
test('existing operator-provisioned OAuth Service Binding survives maintenance, recovery and active deploy without provisioning',async()=>{
    const f=fixture({bindingResult:existingAuthService});
    const result=await deploy(f.options);
    assert.equal(result.worker,'demo');
    assert.deepEqual(f.events,['migration','maintenance','schema','recovery','active']);
    for(const config of f.configs){
        assert.deepEqual(config.services,[{binding:'AUTH_SERVER',service:'approved-auth-worker'}]);
        assert.equal(config.vars.OAUTH_ISSUER,undefined,'Do not materialize operator OAuth settings into temporary config');
        assert.equal(config.vars.OAUTH_RESOURCE,undefined,'Do not materialize operator OAuth settings into temporary config');
    }
    assert.equal(f.commands.length,3);
    assert.equal(f.closed,true);
});
test('completed-only release preserves Cloudflare default production OAuth binding and existing D1 state',async()=>{
    // Cloudflare reports a binding to the default Worker as environment: 'production'
    // after the first approved OAuth rollout. This is the real release preflight.
    const bindingResult=existingAuthService.map(binding=>binding.name==='AUTH_SERVER'
        ?{...binding,environment:'production'}:binding);
    const f=await completedFixture({bindingResult});
    try{
        const before=(await f.h.db.prepare('SELECT * FROM data_migrations').all()).results;
        const result=await deploy(f.options);
        assert.equal(result.databaseMode,'completed-only');
        assert.deepEqual(f.events,['recovery','active']);
        for(const config of f.configs){
            assert.deepEqual(config.services,[{binding:'AUTH_SERVER',service:'approved-auth-worker'}]);
            assert.equal(config.vars.OAUTH_ISSUER,undefined);
            assert.equal(config.vars.OAUTH_RESOURCE,undefined);
        }
        assert.deepEqual((await f.h.db.prepare('SELECT * FROM data_migrations').all()).results,before);
        assert.equal(f.writes().length,1,'Only an IF NOT EXISTS zero-change ledger check is permitted');
    }finally{await f.h.close();}
});
test('lost existing OAuth Service Binding after maintenance stops before any D1 migration check or schema write',async()=>{
    const f=fixture({bindingResult:existingAuthService}),original=f.options.fetchImpl;
    f.options.fetchImpl=async (...args)=>{
        const response=await original(...args);
        if(args[0].endsWith('/settings')&&f.commands.length>0){
            const payload=await response.json();
            payload.result.bindings=payload.result.bindings.filter(binding=>binding.name!=='AUTH_SERVER');
            return {...response,json:async()=>payload};
        }
        return response;
    };
    await assert.rejects(deploy(f.options),/AUTH_SERVER.*not confirmed|OAuth Service Binding.*not confirmed/i);
    assert.deepEqual(f.events,['migration','maintenance']);
    assert.equal(f.closed,true);
});
test('OAuth issuer or resource lost after maintenance stops before the D1 migration check',async()=>{
    for(const missing of ['OAUTH_ISSUER','OAUTH_RESOURCE']){
        const f=fixture({bindingResult:existingAuthService}),original=f.options.fetchImpl;
        f.options.fetchImpl=async (...args)=>{
            const response=await original(...args);
            if(args[0].endsWith('/settings')&&f.commands.length>0){
                const payload=await response.json();
                payload.result.bindings=payload.result.bindings.filter(binding=>binding.name!==missing);
                return {...response,json:async()=>payload};
            }
            return response;
        };
        await assert.rejects(deploy(f.options),/OAuth.*not confirmed/i);
        assert.deepEqual(f.events,['migration','maintenance']);
    }
});
test('untrusted or malformed Service Bindings cannot be smuggled into a code-only demo release',async()=>{
    for(const bindingResult of [
        [dbBinding,{name:'NOT_OAUTH',type:'service',service:'foreign'}],
        [...existingAuthService.map(b=>b.name==='AUTH_SERVER'?{...b,service:'../bad-target'}:b)],
        [...existingAuthService.map(b=>b.name==='AUTH_SERVER'?{...b,service:'demo'}:b)],
        [...existingAuthService.map(b=>b.name==='AUTH_SERVER'?{...b,environment:'unreviewed'}:b)],
        [...existingAuthService.map(b=>b.name==='AUTH_SERVER'?{...b,entrypoint:'../bad'}:b)]
    ]){
        const f=fixture({bindingResult});
        await assert.rejects(deploy(f.options),/Service Binding|service binding|OAuth|Unexpected existing resource bindings/);
        assert.equal(f.commands.length,0);
    }
});

test('a previously approved OAuth Service Binding can use default or named RPC entrypoint',async()=>{
    for(const entrypoint of [undefined,'AuthServer']){
        const bindingResult=existingAuthService.map(b=>
            b.name==='AUTH_SERVER'&&entrypoint?{...b,entrypoint}:b);
        const f=fixture({bindingResult});
        await deploy(f.options);
        for(const config of f.configs){
            assert.deepEqual(config.services,[{binding:'AUTH_SERVER',service:'approved-auth-worker',...(entrypoint?{entrypoint}:{})}]);
        }
        assert.deepEqual(f.events,['migration','maintenance','schema','recovery','active']);
    }
});


const firstPartyIssuer='https://weave-auth-demo.weave-389.workers.dev';
const firstPartyResource='https://demo.weave-389.workers.dev/mcp';
const preapprovedResource=[dbBinding];
const preapprovedIssuer=[
    {name:'OAUTH_ISSUER',type:'plain_text',text:firstPartyIssuer},
    {name:'OAUTH_RESOURCE',type:'plain_text',text:firstPartyResource},
    {name:'GITHUB_CLIENT_ID',type:'plain_text',text:'Iv23liPublicClientId'},
    {name:'GITHUB_CLIENT_SECRET',type:'secret_text'},
    {name:'HUMAN_SESSION_KEY',type:'secret_text'},
    {name:'MAILBOX',type:'service',service:'demo',entrypoint:'HumanDirectory'},
    {name:'OAUTH_KV',type:'kv_namespace',namespace_id:'b'.repeat(32)},
    {name:'CONSENT_NONCES',type:'durable_object_namespace',class_name:'ConsentNonce'}
];
const validFirstPartyIssuerMetadata={
    issuer:firstPartyIssuer,client_id_metadata_document_supported:true,
    code_challenge_methods_supported:['S256'],
    authorization_response_iss_parameter_supported:true,
    authorization_endpoint:firstPartyIssuer+'/authorize',
    token_endpoint:firstPartyIssuer+'/oauth/token',
    response_types_supported:['code'],grant_types_supported:['authorization_code']
};
const validFirstPartyResourceMetadata={
    resource:firstPartyResource,authorization_servers:[firstPartyIssuer],
    scopes_supported:['weave:messages.send','weave:messages.ack']
};
const validFirstPartyClientMetadata={
    client_id:'https://demo.weave-389.workers.dev/oauth-client-metadata.json',
    redirect_uris:['http://127.0.0.1/callback'],token_endpoint_auth_method:'none',
    grant_types:['authorization_code'],response_types:['code']
};
function firstPartyBootstrap({bindings=preapprovedResource,asBindings=preapprovedIssuer,publicStatus=200,
    metadata=validFirstPartyIssuerMetadata,flag='true',resourceStatus=200,clientStatus=200,
    resourceMetadata=validFirstPartyResourceMetadata,clientMetadata=validFirstPartyClientMetadata,serviceEnvironment=undefined}={}){
    const f=fixture({bindingResult:bindings,extraEnv:{WEAVE_APPROVED_FIRST_PARTY_OAUTH_BINDING:flag}});
    const original=f.options.fetchImpl;
    f.options.fetchImpl=async (url,options)=>{
        if(url.endsWith('/workers/scripts/weave-auth-demo/settings')){
            f.requests.push(url);
            assert.equal(options.headers.Authorization,'Bearer '+env.CLOUDFLARE_API_TOKEN);
            return {ok:true,status:200,json:async()=>({success:true,result:{bindings:serviceEnvironment===undefined?asBindings:
                asBindings.map(b=>b.type==='service'?{...b,environment:serviceEnvironment}:b)}})};
        }
        if(url===firstPartyIssuer+'/.well-known/oauth-authorization-server'){
            f.requests.push(url);
            assert.equal(options.headers?.Authorization,undefined,'Never send the Cloudflare API token to the public issuer');
            return Response.json(metadata,{status:publicStatus});
        }
        if(url==='https://demo.weave-389.workers.dev/.well-known/oauth-protected-resource/mcp'){
            f.requests.push(url);
            assert.equal(options.headers?.Authorization,undefined,'Never send a Cloudflare token to public resource metadata');
            return Response.json(resourceMetadata,{status:resourceStatus});
        }
        if(url==='https://demo.weave-389.workers.dev/oauth-client-metadata.json'){
            f.requests.push(url);
            assert.equal(options.headers?.Authorization,undefined,'Never send a Cloudflare token to public client metadata');
            return Response.json(clientMetadata,{status:clientStatus});
        }
        const response=await original(url,options);
        // Mirror Cloudflare's post-upload report; assertions also inspect the
        // actual generated Wrangler configs, not just this simulated response.
        if(f.commands.length && flag==='true' &&
            (url.endsWith('/workers/scripts/demo/settings')||url.includes('/workers/scripts/demo/versions/'))){
            const payload=await response.json(),target=url.includes('/versions/')
                ?payload.result.resources.bindings:payload.result.bindings;
            if(!target.some(binding=>binding.name==='AUTH_SERVER'))
                target.push({name:'AUTH_SERVER',type:'service',service:'weave-auth-demo',
                    ...(serviceEnvironment===undefined?{}:{environment:serviceEnvironment})});
            for(const [name,text] of [['OAUTH_ISSUER',firstPartyIssuer],['OAUTH_RESOURCE',firstPartyResource]])
                if(!target.some(binding=>binding.name===name))target.push({name,type:'plain_text',text});
            return {...response,json:async()=>payload};
        }
        return response;
    };
    return f;
}
test('explicit one-time first-party bootstrap attaches the approved existing AS in every maintenance/recovery/active stage',async()=>{
    const f=firstPartyBootstrap();
    await deploy(f.options);
    assert.deepEqual(f.events,['migration','maintenance','schema','recovery','active']);
    assert.ok(f.requests.some(url=>url.endsWith('/workers/scripts/weave-auth-demo/settings')));
    assert.ok(f.requests.includes(firstPartyIssuer+'/.well-known/oauth-authorization-server'));
    assert.ok(f.requests.includes('https://demo.weave-389.workers.dev/.well-known/oauth-protected-resource/mcp'),
        'Successful OAuth rollout must prove real resource discovery after activation');
    assert.ok(f.requests.includes('https://demo.weave-389.workers.dev/oauth-client-metadata.json'),
        'Successful OAuth rollout must prove the public CIMD client after activation');
    for(const config of f.configs){
        assert.deepEqual(config.services,[{binding:'AUTH_SERVER',service:'weave-auth-demo'}],
            'The shipped AuthServer is a default export; the service binding MUST NOT select an absent named entrypoint.');
        assert.equal(config.vars.OAUTH_ISSUER,firstPartyIssuer);
        assert.equal(config.vars.OAUTH_RESOURCE,firstPartyResource);
        assert.equal(JSON.stringify(config).includes('GITHUB_CLIENT_SECRET'),false);
        assert.equal(JSON.stringify(config).includes('HUMAN_SESSION_KEY'),false);
    }
    assert.equal(f.closed,true);
});
test('completed-only first-party bootstrap still stages its new bindings under maintenance',async()=>{
    const f=firstPartyBootstrap(),completed=await completedFixture();
    f.options.env.WEAVE_DEPLOY_DATABASE_MODE='completed-only';
    for(const key of ['openDatabase','planSchema','verifyMigration','applySchema'])f.options[key]=completed.options[key];
    try{
        await deploy(f.options);
        assert.deepEqual(f.events,['maintenance','recovery','active']);
        assert.deepEqual(f.configs.map(c=>c.vars.MAINTENANCE_MODE),['true','false','false']);
        assert.equal(completed.writes().length,1);
    }finally{await completed.h.close();}
});
test('approved first-party rollout can preserve the exact preinstalled OAuth service binding',async()=>{
    // Real protected demo releases already report AUTH_SERVER -> weave-auth-demo even
    // though their explicit OAuth activation selector was false. This must not
    // deadlock the one-time separately approved activation when the AS is ready.
    const bindings=[...preapprovedResource,
        {name:'AUTH_SERVER',type:'service',service:'weave-auth-demo',environment:'production'},
        {name:'OAUTH_ISSUER',type:'plain_text',text:firstPartyIssuer},
        {name:'OAUTH_RESOURCE',type:'plain_text',text:firstPartyResource}];
    const f=firstPartyBootstrap({bindings});
    await deploy(f.options);
    assert.deepEqual(f.events,['migration','maintenance','schema','recovery','active']);
    assert.ok(f.requests.some(url=>url.endsWith('/workers/scripts/weave-auth-demo/settings')),
        'Do not trust the old binding without verifying the live issuer');
    assert.ok(f.requests.includes(firstPartyIssuer+'/.well-known/oauth-authorization-server'));
    assert.ok(f.requests.includes('https://demo.weave-389.workers.dev/.well-known/oauth-protected-resource/mcp'));
    for(const config of f.configs){
        assert.deepEqual(config.services,[{binding:'AUTH_SERVER',service:'weave-auth-demo'}]);
        assert.equal(config.vars.OAUTH_ISSUER,firstPartyIssuer);
        assert.equal(config.vars.OAUTH_RESOURCE,firstPartyResource);
    }
});
test('explicit first-party rollout refuses existing foreign, mixed or ambiguous OAuth bindings before any upload',async()=>{
    const approved=[
        ...preapprovedResource,
        {name:'AUTH_SERVER',type:'service',service:'weave-auth-demo',environment:'production'},
        {name:'OAUTH_ISSUER',type:'plain_text',text:firstPartyIssuer},
        {name:'OAUTH_RESOURCE',type:'plain_text',text:firstPartyResource}
    ];
    const cases=[
        approved.map(binding=>binding.name==='AUTH_SERVER'?{...binding,entrypoint:'ForeignEntrypoint'}:binding),
        approved.map(binding=>binding.name==='AUTH_SERVER'?{...binding,environment:'staging'}:binding),
        approved.map(binding=>binding.name==='OAUTH_ISSUER'?{...binding,text:'https://other.example'}:binding),
        approved.map(binding=>binding.name==='OAUTH_RESOURCE'?{...binding,text:'https://other.example/mcp'}:binding),
        [...approved,{name:'OAUTH_ISSUER',type:'plain_text',text:firstPartyIssuer}]
    ];
    for(const bindings of cases){
        const f=firstPartyBootstrap({bindings});
        await assert.rejects(deploy(f.options),/outside the approved target|differs from approved values|not preapproved/);
        assert.equal(f.commands.length,0,'Reject prior to maintenance and all D1/Worker writes');
        assert.equal(f.requests.some(url=>url.endsWith('/workers/scripts/weave-auth-demo/settings')),false,
            'Ambiguous or unauthorized resource binding must be rejected before issuer lookup');
    }
});
test('first-party bootstrap accepts the default production environment Cloudflare reports on service bindings',async()=>{
    // The live settings API reports "environment":"production" for a binding to a Worker's default environment.
    const f=firstPartyBootstrap({serviceEnvironment:'production'});
    await deploy(f.options);
    assert.deepEqual(f.events,['migration','maintenance','schema','recovery','active']);
});
test('OAuth binding bootstrap fails closed before maintenance when preapproved infrastructure or public issuer is absent',async()=>{
    // Each case names the refusal it must hit, so a case cannot pass by failing for an unrelated reason.
    const resourcePolicy=/Resource OAuth bootstrap secrets are not preapproved/;
    const incompleteAs=/Approved OAuth authorization Worker has incomplete live bindings/;
    const issuerMetadata=/Approved OAuth issuer lacks the expected authorization-code, CIMD and PKCE metadata/;
    const cases=[
        [firstPartyBootstrap({bindings:[...preapprovedResource,{name:'OAUTH_ISSUER',type:'plain_text',text:firstPartyIssuer}]}),resourcePolicy],
        // Human sign-in prerequisites on the AS: GitHub app, session key and the HumanDirectory binding.
        ...['GITHUB_CLIENT_ID','GITHUB_CLIENT_SECRET','HUMAN_SESSION_KEY','MAILBOX'].map(name=>
            [firstPartyBootstrap({asBindings:preapprovedIssuer.filter(x=>x.name!==name)}),incompleteAs]),
        [firstPartyBootstrap({asBindings:preapprovedIssuer.map(x=>x.name==='GITHUB_CLIENT_SECRET'?{...x,type:'plain_text',text:'leaked'}:x)}),incompleteAs],
        [firstPartyBootstrap({asBindings:preapprovedIssuer.map(x=>x.name==='GITHUB_CLIENT_ID'?{...x,text:'bad id'}:x)}),incompleteAs],
        [firstPartyBootstrap({asBindings:[...preapprovedIssuer,{name:'HUMAN_SESSION_KEY',type:'secret_text'}]}),incompleteAs],
        [firstPartyBootstrap({asBindings:preapprovedIssuer.map(x=>x.name==='MAILBOX'?{...x,entrypoint:undefined}:x)}),incompleteAs],
        [firstPartyBootstrap({asBindings:preapprovedIssuer.map(x=>x.name==='MAILBOX'?{...x,service:'other-worker'}:x)}),incompleteAs],
        [firstPartyBootstrap({asBindings:preapprovedIssuer.map(x=>x.name==='MAILBOX'?{...x,environment:'staging'}:x)}),incompleteAs],
        [firstPartyBootstrap({asBindings:preapprovedIssuer.filter(x=>x.name!=='OAUTH_KV')}),incompleteAs],
        [firstPartyBootstrap({asBindings:preapprovedIssuer.map(x=>x.name==='OAUTH_KV'?{...x,namespace_id:'bad'}:x)}),incompleteAs],
        [firstPartyBootstrap({asBindings:preapprovedIssuer.filter(x=>x.name!=='CONSENT_NONCES')}),incompleteAs],
        [firstPartyBootstrap({publicStatus:401}),/Approved OAuth issuer metadata unavailable or not JSON \(HTTP 401\)/],
        [firstPartyBootstrap({metadata:{issuer:'https://untrusted.example',client_id_metadata_document_supported:true,code_challenge_methods_supported:['S256']}}),issuerMetadata],
        [firstPartyBootstrap({metadata:{issuer:firstPartyIssuer,client_id_metadata_document_supported:false,code_challenge_methods_supported:['S256']}}),issuerMetadata],
        [firstPartyBootstrap({flag:'tru'}),/Invalid first-party OAuth bootstrap permission/],
        [firstPartyBootstrap({bindings:[...preapprovedResource,{name:'AUTH_SERVER',type:'service',service:'other'}]}),
            /First-party OAuth bootstrap already has a Service Binding/]
    ];
    for(const [f,expected] of cases){
        await assert.rejects(deploy(f.options),expected);
        assert.equal(f.commands.length,0,'No maintenance, D1 or active upload may start on a failed preflight');
    }
});
test('OAuth binding bootstrap verifies the new Service Binding immediately after maintenance before writing to D1',async()=>{
    const f=firstPartyBootstrap(),original=f.options.fetchImpl;
    f.options.fetchImpl=async (url,options)=>{
        const response=await original(url,options);
        if(url.endsWith('/workers/scripts/demo/settings')&&f.commands.length===1){
            const payload=await response.json();
            payload.result.bindings=payload.result.bindings.filter(binding=>binding.name!=='AUTH_SERVER');
            return {...response,json:async()=>payload};
        }
        return response;
    };
    await assert.rejects(deploy(f.options),/AUTH_SERVER.*not confirmed|OAuth Service Binding.*not confirmed/i);
    assert.deepEqual(f.events,['migration','maintenance']);
});
test('ordinary demo deploy does not bootstrap even with a preinstalled proof secret',async()=>{
    const f=fixture({bindingResult:preapprovedResource});
    await deploy(f.options);
    assert.ok(f.configs.every(c=>!('services' in c)&&c.vars.OAUTH_ISSUER===undefined));
});

test('first-party issuer metadata read timeout rejects a stalled body before maintenance', {timeout:6500},async()=>{
    const f=firstPartyBootstrap(),original=f.options.fetchImpl;
    f.options.fetchImpl=async (url,options)=>{
        if(url===firstPartyIssuer+'/.well-known/oauth-authorization-server'){
            f.requests.push(url);
            return new Response(new ReadableStream<Uint8Array>({
                start(controller){controller.enqueue(new TextEncoder().encode('{"issuer":"'));},
                cancel(){return new Promise<void>(()=>{});}
            }),{headers:{'Content-Type':'application/json'}});
        }
        return original(url,options);
    };
    await assert.rejects(deploy(f.options),/issuer metadata|JSON|unavailable/i);
    assert.equal(f.commands.length,0,'No D1/Worker operation may start on a stalled issuer metadata body');
});
test('first-party issuer metadata invalid MIME rejects without waiting for a stalled cancel', {timeout:6500},async()=>{
    const f=firstPartyBootstrap(),original=f.options.fetchImpl;
    f.options.fetchImpl=async (url,options)=>{
        if(url===firstPartyIssuer+'/.well-known/oauth-authorization-server'){
            f.requests.push(url);
            return new Response(new ReadableStream<Uint8Array>({
                cancel(){return new Promise<void>(()=>{});}
            }),{headers:{'Content-Type':'text/plain'}});
        }
        return original(url,options);
    };
    await assert.rejects(deploy(f.options),/issuer metadata unavailable or not JSON/i);
    assert.equal(f.commands.length,0,'Invalid MIME must fail before maintenance');
});

test('approved first-party AS metadata must expose a viable same-origin code and PKCE issuer before any upload',async()=>{
    for(const metadata of [
        {...validFirstPartyIssuerMetadata,authorization_endpoint:undefined},
        {...validFirstPartyIssuerMetadata,authorization_endpoint:'https://foreign.example/authorize'},
        {...validFirstPartyIssuerMetadata,authorization_endpoint:firstPartyIssuer+'/authorize?redirect=evil'},
        {...validFirstPartyIssuerMetadata,token_endpoint:undefined},
        {...validFirstPartyIssuerMetadata,token_endpoint:'http://weave-auth-demo.weave-389.workers.dev/oauth/token'},
        {...validFirstPartyIssuerMetadata,token_endpoint:'https://foreign.example/oauth/token'},
        {...validFirstPartyIssuerMetadata,response_types_supported:['token']},
        {...validFirstPartyIssuerMetadata,grant_types_supported:['refresh_token']},
        {...validFirstPartyIssuerMetadata,authorization_response_iss_parameter_supported:false}
    ]){
        const f=firstPartyBootstrap({metadata});
        await assert.rejects(deploy(f.options),/issuer|authorization|token|PKCE|metadata/i);
        assert.equal(f.commands.length,0,'Bad discovery may not take down a running public demo');
    }
});
test('approved AS binding rollout verifies public resource discovery and CIMD before reporting success',async()=>{
    for(const variant of [
        {resourceStatus:404},
        {resourceMetadata:{...validFirstPartyResourceMetadata,resource:'https://foreign.example/mcp'}},
        {resourceMetadata:{...validFirstPartyResourceMetadata,authorization_servers:['https://foreign.example']}},
        {clientStatus:404},
        {clientMetadata:{...validFirstPartyClientMetadata,client_id:'https://foreign.example/metadata.json'}},
        {clientMetadata:{...validFirstPartyClientMetadata,redirect_uris:['https://other.example/callback']}}
    ]){
        const f=firstPartyBootstrap(variant);
        await assert.rejects(deploy(f.options),/public OAuth|resource metadata|client metadata|CIMD/i);
        assert.equal(f.commands.length,3,'Public metadata check runs only after versioned deployment and setting verification');
        assert.equal(f.closed,true);
    }
});

test('ordinary releases carry no Access trial or OAuth identity-link settings',async()=>{
    const f=fixture({extraEnv:{WEAVE_APPROVED_ACCESS_TRIAL_APPLICATION:'e9be571a-dae4-466c-8fe1-bf3c74cf878e'}});
    const requested:string[]=[];const original=f.options.fetchImpl;
    f.options.fetchImpl=async(url,options)=>{requested.push(String(url));return original(url,options);};
    await deploy(f.options);
    assert.ok(f.configs.every(config=>Object.keys(config.vars).every(name=>!/^ACCESS_TRIAL_|^OAUTH_IDENTITY_LINKS_/.test(name))));
    assert.ok(requested.every(url=>!url.includes('/access/')),'The retired trial input must not trigger Access API calls');
});
const mediaBucket={name:'EXTERNAL_MEDIA',type:'r2_bucket',bucket_name:'weave-external-media'};
test('a redeploy keeps the declared external media bucket binding',async()=>{
    assert.deepEqual(base.r2_buckets,[{binding:'EXTERNAL_MEDIA',bucket_name:'weave-external-media'}]);
    const f=fixture({bindingResult:[dbBinding,mediaBucket]});await deploy(f.options);
    assert.equal(f.commands.length,3);
    assert.ok(f.configs.every(config=>JSON.stringify(config.r2_buckets)===JSON.stringify(base.r2_buckets)),'every upload declares the same bucket');
});
for(const [label,bucket] of [['another bucket',{...mediaBucket,bucket_name:'someone-elses-bucket'}],['an undeclared binding',{...mediaBucket,name:'OTHER_MEDIA'}]])
    test(`a redeploy refuses ${label} before any mutation`,async()=>{
        const f=fixture({bindingResult:[dbBinding,bucket]});
        await assert.rejects(deploy(f.options),/Unexpected existing resource bindings/);
        assert.equal(f.commands.length,0);
    });

// Owner-approved schema-366: the additive external_action_keys table and its unique index. Production D1 predates
// it, so these tests drop both from a real Miniflare D1 and run the opted-in completed-only release against it.
const keysOptIn={WEAVE_APPROVED_EXTERNAL_ACTION_KEYS_SCHEMA:'true'};
async function generatedKeysStatements(){
    const {latestSchemaStatements}=await import('../scripts/latest-schema.ts');
    return (await latestSchemaStatements()).filter(sql=>/^CREATE (?:TABLE `external_action_keys`|UNIQUE INDEX "external_action_keys_action")/.test(sql));
}
async function withoutKeysTable(f){
    await f.h.db.prepare('DROP INDEX external_action_keys_action').run();
    await f.h.db.prepare('DROP TABLE external_action_keys').run();
}
const keysObjects=f=>f.h.db.prepare("SELECT type,name FROM sqlite_master WHERE tbl_name='external_action_keys' AND sql IS NOT NULL ORDER BY type DESC").all().then(r=>r.results.map(x=>x.type+':'+x.name));
async function keysFixture(extraEnv=keysOptIn){
    const f=await completedFixture();Object.assign(f.options.env,extraEnv);await withoutKeysTable(f);return f;
}
test('opted-in completed-only release applies exactly the approved external_action_keys table and index on actual D1',async()=>{
    const f=await keysFixture(),approved=await generatedKeysStatements();
    try{
        const before=(await f.h.db.prepare('SELECT * FROM data_migrations').all()).results;
        const result=await deploy(f.options);
        assert.deepEqual(result.approvedSchemaApplied,approved);
        assert.equal(result.schemaPlan.statements.length,0,'the plan is empty after the approved statements');
        assert.deepEqual(f.events,['recovery','active'],'the serving version never reads the new table, so no pause');
        assert.equal(f.writes().length,3);assert.match(f.writes()[0],/^CREATE TABLE IF NOT EXISTS `data_migrations`/);
        assert.deepEqual(f.writes().slice(1),approved,'the approved statements, and nothing else, are written');
        assert.deepEqual(await keysObjects(f),['table:external_action_keys','index:external_action_keys_action']);
        const index=(await f.h.db.prepare('PRAGMA index_list("external_action_keys")').all()).results.find(i=>i.name==='external_action_keys_action');
        assert.equal(index.unique,1);
        assert.deepEqual((await planLatestSchema(f.h.db)).statements,[]);
        assert.deepEqual((await f.h.db.prepare('SELECT * FROM data_migrations').all()).results,before);
        const report=JSON.parse(readFileSync(new URL('../test-results/deployment/result.json',import.meta.url),'utf8'));
        assert.deepEqual(report.approvedSchemaApplied,approved);assert.equal(report.phase,'active deployment verified');
    }finally{await f.h.close();}
});
test('opted-in release re-run on a database that already has the approved table is the ordinary completed-only path',async()=>{
    const f=await keysFixture();
    try{
        await deploy(f.options);
        const writes=f.writes().length,events=f.events.length;
        const again=await deploy(f.options);
        assert.deepEqual(again.approvedSchemaApplied,[]);
        assert.deepEqual(f.events.slice(events),['recovery','active']);
        assert.equal(f.writes().length,writes+1,'only the zero-change ledger check');
        assert.match(f.writes().at(-1),/^CREATE TABLE IF NOT EXISTS `data_migrations`/);
    }finally{await f.h.close();}
});
test('completed-only without the opt-in still refuses the missing external_action_keys table before any deployment or writes',async()=>{
    for(const extraEnv of [{},{WEAVE_APPROVED_EXTERNAL_ACTION_KEYS_SCHEMA:'false'}]){
        const f=await keysFixture(extraEnv);
        try{
            await assert.rejects(deploy(f.options),/empty schema plan/i);
            assert.equal(f.commands.length,0);assert.deepEqual(f.writes(),[]);assert.deepEqual(await keysObjects(f),[]);
        }finally{await f.h.close();}
    }
});
test('opted-in release refuses a plan with any other missing schema object before any deployment or writes',async()=>{
    const f=await keysFixture();
    try{
        await f.h.db.prepare('DROP INDEX messages_identity').run();
        await assert.rejects(deploy(f.options),/approved external_action_keys/i);
        assert.equal(f.commands.length,0);assert.deepEqual(f.writes(),[]);assert.deepEqual(await keysObjects(f),[]);
    }finally{await f.h.close();}
});
for(const [name,alter] of [
    ['CHECK expressions replaced',sql=>sql.replace(/CHECK\(length\(idempotency_key\)[^\n]*\)(?=,\n)/,'CHECK(1)')],
    ['an extra UNIQUE constraint',sql=>sql.replace('PRIMARY KEY(','UNIQUE(`created_at`),\n\tPRIMARY KEY(')],
    ['a column default',sql=>sql.replace('`created_at` integer NOT NULL','`created_at` integer DEFAULT 0 NOT NULL')],
    ['a non-unique index',sql=>sql.replace('CREATE UNIQUE INDEX','CREATE INDEX')],
    ['another index column',sql=>sql.replace('("action_id")','("action_id","created_at")')]
])test('opted-in release refuses a generated plan with '+name+' that keeps the approved names',async()=>{
    const f=await keysFixture();
    f.options.planSchema=async db=>{const plan=await planLatestSchema(db);return {...plan,statements:plan.statements.map(alter)};};
    try{
        const statements=(await planLatestSchema(f.h.db)).statements;
        assert.notDeepEqual(statements.map(alter),statements,'the mutation must change the plan');
        await assert.rejects(deploy(f.options),/approved external_action_keys/i);
        assert.equal(f.commands.length,0);assert.deepEqual(f.writes(),[]);assert.deepEqual(await keysObjects(f),[]);
    }finally{await f.h.close();}
});
for(const [name,table,index,pattern] of [
    ['an extra UNIQUE constraint',sql=>sql.replace('PRIMARY KEY(','UNIQUE(`created_at`),\n\tPRIMARY KEY('),sql=>sql,/existing external_action_keys table differs/],
    ['an extra index on the table',sql=>sql,sql=>sql+' CREATE INDEX "external_action_keys_extra" ON "external_action_keys" ("created_at");',/unapproved index/],
    // The general planner already refuses a changed index under an expected name.
    ['a non-unique approved index name',sql=>sql,sql=>sql.replace('CREATE UNIQUE INDEX','CREATE INDEX'),/Existing index differs from the latest schema: external_action_keys_action/]
])test('opted-in release refuses an existing external_action_keys with '+name+' before any deployment or writes',async()=>{
    const f=await keysFixture(),[createTable,createIndex]=await generatedKeysStatements();
    try{
        await f.h.db.prepare(table(createTable)).run();
        for(const sql of index(createIndex).split(/;\s*/).filter(Boolean))await f.h.db.prepare(sql).run();
        await assert.rejects(deploy(f.options),pattern);
        assert.equal(f.commands.length,0);assert.deepEqual(f.writes(),[]);
    }finally{await f.h.close();}
});
test('opted-in release stops before the ledger check when the plan changes after preflight',async()=>{
    const f=await keysFixture();
    afterPreflight(f,()=>f.h.db.prepare('DROP INDEX messages_identity').run());
    try{
        await assert.rejects(deploy(f.options),/approved external_action_keys/i);
        assert.deepEqual(f.events,[]);assert.deepEqual(f.writes(),[]);assert.deepEqual(await keysObjects(f),[]);
    }finally{await f.h.close();}
});
test('opted-in release stops before the ledger check when another operator creates the table after preflight',async()=>{
    const f=await keysFixture(),[createTable]=await generatedKeysStatements();
    afterPreflight(f,()=>f.h.db.prepare(createTable).run());
    try{
        await assert.rejects(deploy(f.options),/changed after preflight/i);
        assert.deepEqual(f.events,[]);assert.deepEqual(f.writes(),[]);assert.deepEqual(await keysObjects(f),['table:external_action_keys']);
    }finally{await f.h.close();}
});
for(const evidence of ['failed','missing'])test('opted-in release requires confirmed success of the approved schema batch: '+evidence,async()=>{
    const f=await keysFixture(),open=f.options.openDatabase;
    f.options.openDatabase=async()=>{
        const connection=await open(),batch=connection.db.batch;
        connection.db.batch=async statements=>{const result=await batch(statements);
            return statements.length===2?(evidence==='failed'?result.map(item=>({...item,success:false})):result.slice(1)):result;};
        return connection;
    };
    try{await assert.rejects(deploy(f.options),/approved external_action_keys schema batch/i);assert.deepEqual(f.events,[],'no recovery or active upload');}
    finally{await f.h.close();}
});
for(const [name,extraEnv,pattern] of [
    ['an ambiguous value',{WEAVE_APPROVED_EXTERNAL_ACTION_KEYS_SCHEMA:'yes',WEAVE_DEPLOY_DATABASE_MODE:'completed-only'},/Invalid external_action_keys schema opt-in/],
    ['maintain mode',{WEAVE_APPROVED_EXTERNAL_ACTION_KEYS_SCHEMA:'true',WEAVE_DEPLOY_DATABASE_MODE:'maintain'},/completed-only/i],
    ['the OAuth bootstrap',{WEAVE_APPROVED_EXTERNAL_ACTION_KEYS_SCHEMA:'true',WEAVE_DEPLOY_DATABASE_MODE:'completed-only',WEAVE_APPROVED_FIRST_PARTY_OAUTH_BINDING:'true'},/OAuth/i]
])test('external_action_keys opt-in with '+name+' stops before any external operation',async()=>{
    const f=fixture({extraEnv});
    await assert.rejects(deploy(f.options),pattern);assert.equal(f.requests.length,0);assert.equal(f.commands.length,0);
});

// Owner-approved owner_grants (AI-2, 2026-11-17): a second approved change with its own opt-in.
const grantsOptIn={WEAVE_APPROVED_OWNER_GRANTS_SCHEMA:'true'};
async function generatedGrantsStatements(){
    const {latestSchemaStatements}=await import('../scripts/latest-schema.ts');
    return (await latestSchemaStatements()).filter(sql=>/^CREATE (?:TABLE `owner_grants`|INDEX "owner_grants_human")/.test(sql));
}
async function withoutGrantsTable(f){
    await f.h.db.prepare('DROP INDEX owner_grants_human').run();
    await f.h.db.prepare('DROP TABLE owner_grants').run();
}
const grantsObjects=f=>f.h.db.prepare("SELECT type,name FROM sqlite_master WHERE tbl_name='owner_grants' AND sql IS NOT NULL ORDER BY type DESC").all().then(r=>r.results.map(x=>x.type+':'+x.name));
test('opted-in completed-only release applies exactly the approved owner_grants table and index on actual D1',async()=>{
    const f=await completedFixture(),approved=await generatedGrantsStatements();
    Object.assign(f.options.env,grantsOptIn);await withoutGrantsTable(f);
    try{
        const result=await deploy(f.options);
        assert.deepEqual(result.approvedSchemaApplied,approved);
        assert.deepEqual(f.events,['recovery','active']);
        assert.deepEqual(f.writes().slice(1),approved,'the approved statements, and nothing else, are written');
        assert.deepEqual(await grantsObjects(f),['table:owner_grants','index:owner_grants_human']);
        assert.deepEqual((await planLatestSchema(f.h.db)).statements,[]);
    }finally{await f.h.close();}
});
test('both opt-ins apply both approved changes in one batch, in plan order',async()=>{
    const f=await completedFixture(),keys=await generatedKeysStatements(),grants=await generatedGrantsStatements();
    Object.assign(f.options.env,keysOptIn,grantsOptIn);await withoutKeysTable(f);await withoutGrantsTable(f);
    try{
        const plan=(await planLatestSchema(f.h.db)).statements;
        assert.deepEqual([...plan].sort(),[...keys,...grants].sort());
        const result=await deploy(f.options);
        assert.deepEqual(result.approvedSchemaApplied,plan);
        assert.deepEqual(await keysObjects(f),['table:external_action_keys','index:external_action_keys_action']);
        assert.deepEqual(await grantsObjects(f),['table:owner_grants','index:owner_grants_human']);
    }finally{await f.h.close();}
});
for(const [name,env,missing,pattern] of [
    ['only the external_action_keys opt-in while owner_grants is missing',keysOptIn,'grants',/approved external_action_keys/i],
    ['only the owner_grants opt-in while external_action_keys is missing',grantsOptIn,'keys',/approved owner_grants/i],
    ['no opt-in while owner_grants is missing',{},'grants',/empty schema plan/i]
])test('completed-only with '+name+' refuses before any deployment or writes',async()=>{
    const f=await completedFixture();Object.assign(f.options.env,env);
    if(missing==='grants')await withoutGrantsTable(f);else await withoutKeysTable(f);
    try{
        await assert.rejects(deploy(f.options),pattern);
        assert.equal(f.commands.length,0);assert.deepEqual(f.writes(),[]);
    }finally{await f.h.close();}
});
test('opted-in release refuses an existing owner_grants table with an extra index before any deployment or writes',async()=>{
    const f=await completedFixture();Object.assign(f.options.env,grantsOptIn);
    try{
        await f.h.db.prepare('CREATE INDEX "owner_grants_extra" ON "owner_grants" ("created_at")').run();
        await assert.rejects(deploy(f.options),/existing owner_grants table has an unapproved index/);
        assert.equal(f.commands.length,0);assert.deepEqual(f.writes(),[]);
    }finally{await f.h.close();}
});
for(const [name,extraEnv,pattern] of [
    ['an ambiguous value',{WEAVE_APPROVED_OWNER_GRANTS_SCHEMA:'yes',WEAVE_DEPLOY_DATABASE_MODE:'completed-only'},/Invalid owner_grants schema opt-in/],
    ['maintain mode',{WEAVE_APPROVED_OWNER_GRANTS_SCHEMA:'true',WEAVE_DEPLOY_DATABASE_MODE:'maintain'},/completed-only/i],
    ['the OAuth bootstrap',{WEAVE_APPROVED_OWNER_GRANTS_SCHEMA:'true',WEAVE_DEPLOY_DATABASE_MODE:'completed-only',WEAVE_APPROVED_FIRST_PARTY_OAUTH_BINDING:'true'},/OAuth/i]
])test('owner_grants opt-in with '+name+' stops before any external operation',async()=>{
    const f=fixture({extraEnv});
    await assert.rejects(deploy(f.options),pattern);assert.equal(f.requests.length,0);assert.equal(f.commands.length,0);
});

// Owner-approved app_webhooks (push webhook W1, 2026-11-23): a third approved change with its own opt-in.
const webhooksOptIn={WEAVE_APPROVED_APP_WEBHOOKS_SCHEMA:'true'};
async function generatedWebhooksStatements(){
    const {latestSchemaStatements}=await import('../scripts/latest-schema.ts');
    return (await latestSchemaStatements()).filter(sql=>/^CREATE (?:TABLE `app_webhooks`|INDEX "app_webhooks_grant")/.test(sql));
}
async function withoutWebhooksTable(f){
    await f.h.db.prepare('DROP INDEX app_webhooks_grant').run();
    await f.h.db.prepare('DROP TABLE app_webhooks').run();
}
const webhooksObjects=f=>f.h.db.prepare("SELECT type,name FROM sqlite_master WHERE tbl_name='app_webhooks' AND sql IS NOT NULL ORDER BY type DESC").all().then(r=>r.results.map(x=>x.type+':'+x.name));
test('opted-in completed-only release applies exactly the approved app_webhooks table and index on actual D1',async()=>{
    const f=await completedFixture(),approved=await generatedWebhooksStatements();
    Object.assign(f.options.env,webhooksOptIn);await withoutWebhooksTable(f);
    try{
        const result=await deploy(f.options);
        assert.deepEqual(result.approvedSchemaApplied,approved);
        assert.deepEqual(f.writes().slice(1),approved,'the approved statements, and nothing else, are written');
        assert.deepEqual(await webhooksObjects(f),['table:app_webhooks','index:app_webhooks_grant']);
        assert.deepEqual((await planLatestSchema(f.h.db)).statements,[]);
    }finally{await f.h.close();}
});
test('the owner_grants and app_webhooks opt-ins together apply both tables in one batch',async()=>{
    const f=await completedFixture(),grants=await generatedGrantsStatements(),webhooks=await generatedWebhooksStatements();
    Object.assign(f.options.env,grantsOptIn,webhooksOptIn);await withoutWebhooksTable(f);await withoutGrantsTable(f);
    try{
        const plan=(await planLatestSchema(f.h.db)).statements;
        assert.deepEqual([...plan].sort(),[...grants,...webhooks].sort());
        const result=await deploy(f.options);
        assert.deepEqual(result.approvedSchemaApplied,plan);
        assert.deepEqual(await grantsObjects(f),['table:owner_grants','index:owner_grants_human']);
        assert.deepEqual(await webhooksObjects(f),['table:app_webhooks','index:app_webhooks_grant']);
    }finally{await f.h.close();}
});
for(const [name,env,pattern] of [
    ['only the owner_grants opt-in while app_webhooks is missing',grantsOptIn,/approved owner_grants/i],
    ['no opt-in while app_webhooks is missing',{},/empty schema plan/i]
])test('completed-only with '+name+' refuses before any deployment or writes',async()=>{
    const f=await completedFixture();Object.assign(f.options.env,env);await withoutWebhooksTable(f);
    try{
        await assert.rejects(deploy(f.options),pattern);
        assert.equal(f.commands.length,0);assert.deepEqual(f.writes(),[]);
    }finally{await f.h.close();}
});
test('the app_webhooks opt-in alone refuses while owner_grants is also missing, before any deployment or writes',async()=>{
    const f=await completedFixture();Object.assign(f.options.env,webhooksOptIn);await withoutWebhooksTable(f);await withoutGrantsTable(f);
    try{
        await assert.rejects(deploy(f.options),/approved app_webhooks/i);
        assert.equal(f.commands.length,0);assert.deepEqual(f.writes(),[]);
    }finally{await f.h.close();}
});
test('opted-in release refuses an existing app_webhooks table with an extra index before any deployment or writes',async()=>{
    const f=await completedFixture();Object.assign(f.options.env,webhooksOptIn);
    try{
        await f.h.db.prepare('CREATE INDEX "app_webhooks_extra" ON "app_webhooks" ("created_at")').run();
        await assert.rejects(deploy(f.options),/existing app_webhooks table has an unapproved index/);
        assert.equal(f.commands.length,0);assert.deepEqual(f.writes(),[]);
    }finally{await f.h.close();}
});
for(const [name,extraEnv,pattern] of [
    ['an ambiguous value',{WEAVE_APPROVED_APP_WEBHOOKS_SCHEMA:'yes',WEAVE_DEPLOY_DATABASE_MODE:'completed-only'},/Invalid app_webhooks schema opt-in/],
    ['maintain mode',{WEAVE_APPROVED_APP_WEBHOOKS_SCHEMA:'true',WEAVE_DEPLOY_DATABASE_MODE:'maintain'},/completed-only/i],
    ['the OAuth bootstrap',{WEAVE_APPROVED_APP_WEBHOOKS_SCHEMA:'true',WEAVE_DEPLOY_DATABASE_MODE:'completed-only',WEAVE_APPROVED_FIRST_PARTY_OAUTH_BINDING:'true'},/OAuth/i]
])test('app_webhooks opt-in with '+name+' stops before any external operation',async()=>{
    const f=fixture({extraEnv});
    await assert.rejects(deploy(f.options),pattern);assert.equal(f.requests.length,0);assert.equal(f.commands.length,0);
});

// Owner-approved app_webhook_deliveries (push webhook W2, 2026-11-23): a fourth approved change with its own opt-in.
const deliveriesOptIn={WEAVE_APPROVED_APP_WEBHOOK_DELIVERIES_SCHEMA:'true'};
async function generatedDeliveriesStatements(){
    const {latestSchemaStatements}=await import('../scripts/latest-schema.ts');
    return (await latestSchemaStatements()).filter(sql=>/^CREATE (?:TABLE `app_webhook_deliveries`|INDEX "app_webhook_deliveries_due")/.test(sql));
}
async function withoutDeliveriesTable(f){
    await f.h.db.prepare('DROP INDEX app_webhook_deliveries_due').run();
    await f.h.db.prepare('DROP TABLE app_webhook_deliveries').run();
}
const deliveriesObjects=f=>f.h.db.prepare("SELECT type,name FROM sqlite_master WHERE tbl_name='app_webhook_deliveries' AND sql IS NOT NULL ORDER BY type DESC").all().then(r=>r.results.map(x=>x.type+':'+x.name));
test('opted-in completed-only release applies exactly the approved app_webhook_deliveries table and index on actual D1',async()=>{
    const f=await completedFixture(),approved=await generatedDeliveriesStatements();
    Object.assign(f.options.env,deliveriesOptIn);await withoutDeliveriesTable(f);
    try{
        const result=await deploy(f.options);
        assert.deepEqual(result.approvedSchemaApplied,approved);
        assert.deepEqual(f.writes().slice(1),approved,'the approved statements, and nothing else, are written');
        assert.deepEqual(await deliveriesObjects(f),['table:app_webhook_deliveries','index:app_webhook_deliveries_due']);
        assert.deepEqual((await planLatestSchema(f.h.db)).statements,[]);
    }finally{await f.h.close();}
});
test('the app_webhooks and app_webhook_deliveries opt-ins together apply both tables in one batch',async()=>{
    const f=await completedFixture(),webhooks=await generatedWebhooksStatements(),deliveries=await generatedDeliveriesStatements();
    Object.assign(f.options.env,webhooksOptIn,deliveriesOptIn);await withoutDeliveriesTable(f);await withoutWebhooksTable(f);
    try{
        const plan=(await planLatestSchema(f.h.db)).statements;
        assert.deepEqual([...plan].sort(),[...webhooks,...deliveries].sort());
        const result=await deploy(f.options);
        assert.deepEqual(result.approvedSchemaApplied,plan);
        assert.deepEqual(await webhooksObjects(f),['table:app_webhooks','index:app_webhooks_grant']);
        assert.deepEqual(await deliveriesObjects(f),['table:app_webhook_deliveries','index:app_webhook_deliveries_due']);
    }finally{await f.h.close();}
});
for(const [name,env,pattern] of [
    ['only the app_webhooks opt-in while app_webhook_deliveries is missing',webhooksOptIn,/approved app_webhooks/i],
    ['no opt-in while app_webhook_deliveries is missing',{},/empty schema plan/i]
])test('completed-only with '+name+' refuses before any deployment or writes',async()=>{
    const f=await completedFixture();Object.assign(f.options.env,env);await withoutDeliveriesTable(f);
    try{
        await assert.rejects(deploy(f.options),pattern);
        assert.equal(f.commands.length,0);assert.deepEqual(f.writes(),[]);
    }finally{await f.h.close();}
});
test('the app_webhook_deliveries opt-in alone refuses while app_webhooks is also missing, before any deployment or writes',async()=>{
    const f=await completedFixture();Object.assign(f.options.env,deliveriesOptIn);await withoutDeliveriesTable(f);await withoutWebhooksTable(f);
    try{
        await assert.rejects(deploy(f.options),/approved app_webhook_deliveries/i);
        assert.equal(f.commands.length,0);assert.deepEqual(f.writes(),[]);
    }finally{await f.h.close();}
});
test('opted-in release refuses an existing app_webhook_deliveries table with an extra index before any deployment or writes',async()=>{
    const f=await completedFixture();Object.assign(f.options.env,deliveriesOptIn);
    try{
        await f.h.db.prepare('CREATE INDEX "app_webhook_deliveries_extra" ON "app_webhook_deliveries" ("action_id")').run();
        await assert.rejects(deploy(f.options),/existing app_webhook_deliveries table has an unapproved index/);
        assert.equal(f.commands.length,0);assert.deepEqual(f.writes(),[]);
    }finally{await f.h.close();}
});
for(const [name,extraEnv,pattern] of [
    ['an ambiguous value',{WEAVE_APPROVED_APP_WEBHOOK_DELIVERIES_SCHEMA:'yes',WEAVE_DEPLOY_DATABASE_MODE:'completed-only'},/Invalid app_webhook_deliveries schema opt-in/],
    ['maintain mode',{WEAVE_APPROVED_APP_WEBHOOK_DELIVERIES_SCHEMA:'true',WEAVE_DEPLOY_DATABASE_MODE:'maintain'},/completed-only/i],
    ['the OAuth bootstrap',{WEAVE_APPROVED_APP_WEBHOOK_DELIVERIES_SCHEMA:'true',WEAVE_DEPLOY_DATABASE_MODE:'completed-only',WEAVE_APPROVED_FIRST_PARTY_OAUTH_BINDING:'true'},/OAuth/i]
])test('app_webhook_deliveries opt-in with '+name+' stops before any external operation',async()=>{
    const f=fixture({extraEnv});
    await assert.rejects(deploy(f.options),pattern);assert.equal(f.requests.length,0);assert.equal(f.commands.length,0);
});

// Owner-approved owner_grant_approvals (A1, 2026-11-23): a fifth approved change with its own opt-in.
const approvalsOptIn={WEAVE_APPROVED_OWNER_GRANT_APPROVALS_SCHEMA:'true'};
async function generatedApprovalsStatements(){
    const {latestSchemaStatements}=await import('../scripts/latest-schema.ts');
    return (await latestSchemaStatements()).filter(sql=>/^CREATE (?:TABLE `owner_grant_approvals`|INDEX "owner_grant_approvals_human")/.test(sql));
}
async function withoutApprovalsTable(f){
    await f.h.db.prepare('DROP INDEX owner_grant_approvals_human').run();
    await f.h.db.prepare('DROP TABLE owner_grant_approvals').run();
}
const approvalsObjects=f=>f.h.db.prepare("SELECT type,name FROM sqlite_master WHERE tbl_name='owner_grant_approvals' AND sql IS NOT NULL ORDER BY type DESC").all().then(r=>r.results.map(x=>x.type+':'+x.name));
test('opted-in completed-only release applies exactly the approved owner_grant_approvals table and index on actual D1',async()=>{
    const f=await completedFixture(),approved=await generatedApprovalsStatements();
    Object.assign(f.options.env,approvalsOptIn);await withoutApprovalsTable(f);
    try{
        const result=await deploy(f.options);
        assert.deepEqual(result.approvedSchemaApplied,approved);
        assert.deepEqual(f.writes().slice(1),approved,'the approved statements, and nothing else, are written');
        assert.deepEqual(await approvalsObjects(f),['table:owner_grant_approvals','index:owner_grant_approvals_human']);
        assert.deepEqual((await planLatestSchema(f.h.db)).statements,[]);
    }finally{await f.h.close();}
});
test('the owner_grants and owner_grant_approvals opt-ins together apply both tables in one batch',async()=>{
    const f=await completedFixture(),grants=await generatedGrantsStatements(),approvals=await generatedApprovalsStatements();
    Object.assign(f.options.env,grantsOptIn,webhooksOptIn,deliveriesOptIn,approvalsOptIn);
    await withoutApprovalsTable(f);await withoutDeliveriesTable(f);await withoutWebhooksTable(f);await withoutGrantsTable(f);
    try{
        const plan=(await planLatestSchema(f.h.db)).statements;
        assert.deepEqual([...plan].sort(),[...grants,...await generatedWebhooksStatements(),...await generatedDeliveriesStatements(),...approvals].sort());
        const result=await deploy(f.options);
        assert.deepEqual(result.approvedSchemaApplied,plan);
        assert.deepEqual(await grantsObjects(f),['table:owner_grants','index:owner_grants_human']);
        assert.deepEqual(await approvalsObjects(f),['table:owner_grant_approvals','index:owner_grant_approvals_human']);
    }finally{await f.h.close();}
});
for(const [name,env,pattern] of [
    ['only the owner_grants opt-in while owner_grant_approvals is missing',grantsOptIn,/approved owner_grants/i],
    ['no opt-in while owner_grant_approvals is missing',{},/empty schema plan/i]
])test('completed-only with '+name+' refuses before any deployment or writes',async()=>{
    const f=await completedFixture();Object.assign(f.options.env,env);await withoutApprovalsTable(f);
    try{
        await assert.rejects(deploy(f.options),pattern);
        assert.equal(f.commands.length,0);assert.deepEqual(f.writes(),[]);
    }finally{await f.h.close();}
});
test('the owner_grant_approvals opt-in alone refuses while owner_grants is also missing, before any deployment or writes',async()=>{
    const f=await completedFixture();Object.assign(f.options.env,approvalsOptIn);
    await withoutApprovalsTable(f);await withoutDeliveriesTable(f);await withoutWebhooksTable(f);await withoutGrantsTable(f);
    try{
        await assert.rejects(deploy(f.options),/approved owner_grant_approvals/i);
        assert.equal(f.commands.length,0);assert.deepEqual(f.writes(),[]);
    }finally{await f.h.close();}
});
test('opted-in release refuses an existing owner_grant_approvals table with an extra index before any deployment or writes',async()=>{
    const f=await completedFixture();Object.assign(f.options.env,approvalsOptIn);
    try{
        await f.h.db.prepare('CREATE INDEX "owner_grant_approvals_extra" ON "owner_grant_approvals" ("revoked_at")').run();
        await assert.rejects(deploy(f.options),/existing owner_grant_approvals table has an unapproved index/);
        assert.equal(f.commands.length,0);assert.deepEqual(f.writes(),[]);
    }finally{await f.h.close();}
});
for(const [name,extraEnv,pattern] of [
    ['an ambiguous value',{WEAVE_APPROVED_OWNER_GRANT_APPROVALS_SCHEMA:'yes',WEAVE_DEPLOY_DATABASE_MODE:'completed-only'},/Invalid owner_grant_approvals schema opt-in/],
    ['maintain mode',{WEAVE_APPROVED_OWNER_GRANT_APPROVALS_SCHEMA:'true',WEAVE_DEPLOY_DATABASE_MODE:'maintain'},/completed-only/i],
    ['the OAuth bootstrap',{WEAVE_APPROVED_OWNER_GRANT_APPROVALS_SCHEMA:'true',WEAVE_DEPLOY_DATABASE_MODE:'completed-only',WEAVE_APPROVED_FIRST_PARTY_OAUTH_BINDING:'true'},/OAuth/i]
])test('owner_grant_approvals opt-in with '+name+' stops before any external operation',async()=>{
    const f=fixture({extraEnv});
    await assert.rejects(deploy(f.options),pattern);assert.equal(f.requests.length,0);assert.equal(f.commands.length,0);
});

// Owner-approved owner_grant_decisions (A1-2, 2026-11-23): a sixth approved change with its own opt-in.
const decisionsOptIn={WEAVE_APPROVED_OWNER_GRANT_DECISIONS_SCHEMA:'true'};
async function generatedDecisionsStatements(){
    const {latestSchemaStatements}=await import('../scripts/latest-schema.ts');
    return (await latestSchemaStatements()).filter(sql=>/^CREATE (?:TABLE `owner_grant_decisions`|INDEX "owner_grant_decisions_grant")/.test(sql));
}
async function withoutDecisionsTable(f){
    await f.h.db.prepare('DROP INDEX owner_grant_decisions_grant').run();
    await f.h.db.prepare('DROP TABLE owner_grant_decisions').run();
}
const decisionsObjects=f=>f.h.db.prepare("SELECT type,name FROM sqlite_master WHERE tbl_name='owner_grant_decisions' AND sql IS NOT NULL ORDER BY type DESC").all().then(r=>r.results.map(x=>x.type+':'+x.name));
test('opted-in completed-only release applies exactly the approved owner_grant_decisions table and index on actual D1',async()=>{
    const f=await completedFixture(),approved=await generatedDecisionsStatements();
    Object.assign(f.options.env,decisionsOptIn);await withoutDecisionsTable(f);
    try{
        const result=await deploy(f.options);
        assert.deepEqual(result.approvedSchemaApplied,approved);
        assert.deepEqual(f.writes().slice(1),approved,'the approved statements, and nothing else, are written');
        assert.deepEqual(await decisionsObjects(f),['table:owner_grant_decisions','index:owner_grant_decisions_grant']);
        assert.deepEqual((await planLatestSchema(f.h.db)).statements,[]);
    }finally{await f.h.close();}
});
test('all six opt-ins together apply the owner grant, webhook and decision tables in one batch',async()=>{
    const f=await completedFixture(),grants=await generatedGrantsStatements(),decisions=await generatedDecisionsStatements();
    Object.assign(f.options.env,grantsOptIn,webhooksOptIn,deliveriesOptIn,approvalsOptIn,decisionsOptIn);
    await withoutDecisionsTable(f);await withoutApprovalsTable(f);await withoutDeliveriesTable(f);await withoutWebhooksTable(f);await withoutGrantsTable(f);
    try{
        const plan=(await planLatestSchema(f.h.db)).statements;
        assert.deepEqual([...plan].sort(),[...grants,...await generatedWebhooksStatements(),...await generatedDeliveriesStatements(),...await generatedApprovalsStatements(),...decisions].sort());
        const result=await deploy(f.options);
        assert.deepEqual(result.approvedSchemaApplied,plan);
        assert.deepEqual(await grantsObjects(f),['table:owner_grants','index:owner_grants_human']);
        assert.deepEqual(await decisionsObjects(f),['table:owner_grant_decisions','index:owner_grant_decisions_grant']);
    }finally{await f.h.close();}
});
for(const [name,env,pattern] of [
    ['only the owner_grant_approvals opt-in while owner_grant_decisions is missing',approvalsOptIn,/approved owner_grant_approvals/i],
    ['no opt-in while owner_grant_decisions is missing',{},/empty schema plan/i]
])test('completed-only with '+name+' refuses before any deployment or writes',async()=>{
    const f=await completedFixture();Object.assign(f.options.env,env);await withoutDecisionsTable(f);
    try{
        await assert.rejects(deploy(f.options),pattern);
        assert.equal(f.commands.length,0);assert.deepEqual(f.writes(),[]);
    }finally{await f.h.close();}
});
test('the owner_grant_decisions opt-in alone refuses while owner_grants is also missing, before any deployment or writes',async()=>{
    const f=await completedFixture();Object.assign(f.options.env,decisionsOptIn);
    await withoutDecisionsTable(f);await withoutApprovalsTable(f);await withoutDeliveriesTable(f);await withoutWebhooksTable(f);await withoutGrantsTable(f);
    try{
        await assert.rejects(deploy(f.options),/approved owner_grant_decisions/i);
        assert.equal(f.commands.length,0);assert.deepEqual(f.writes(),[]);
    }finally{await f.h.close();}
});
test('opted-in release refuses an existing owner_grant_decisions table with an extra index before any deployment or writes',async()=>{
    const f=await completedFixture();Object.assign(f.options.env,decisionsOptIn);
    try{
        await f.h.db.prepare('CREATE INDEX "owner_grant_decisions_extra" ON "owner_grant_decisions" ("decided_at")').run();
        await assert.rejects(deploy(f.options),/existing owner_grant_decisions table has an unapproved index/);
        assert.equal(f.commands.length,0);assert.deepEqual(f.writes(),[]);
    }finally{await f.h.close();}
});
for(const [name,extraEnv,pattern] of [
    ['an ambiguous value',{WEAVE_APPROVED_OWNER_GRANT_DECISIONS_SCHEMA:'yes',WEAVE_DEPLOY_DATABASE_MODE:'completed-only'},/Invalid owner_grant_decisions schema opt-in/],
    ['maintain mode',{WEAVE_APPROVED_OWNER_GRANT_DECISIONS_SCHEMA:'true',WEAVE_DEPLOY_DATABASE_MODE:'maintain'},/completed-only/i],
    ['the OAuth bootstrap',{WEAVE_APPROVED_OWNER_GRANT_DECISIONS_SCHEMA:'true',WEAVE_DEPLOY_DATABASE_MODE:'completed-only',WEAVE_APPROVED_FIRST_PARTY_OAUTH_BINDING:'true'},/OAuth/i]
])test('owner_grant_decisions opt-in with '+name+' stops before any external operation',async()=>{
    const f=fixture({extraEnv});
    await assert.rejects(deploy(f.options),pattern);assert.equal(f.requests.length,0);assert.equal(f.commands.length,0);
});

// Owner-approved external_action_settlements (#560 option 1, 2026-11-25): a seventh approved change with its own opt-in.
const settlementsOptIn={WEAVE_APPROVED_EXTERNAL_ACTION_SETTLEMENTS_SCHEMA:'true'};
async function generatedSettlementsStatements(){
    const {latestSchemaStatements}=await import('../scripts/latest-schema.ts');
    return (await latestSchemaStatements()).filter(sql=>/^CREATE (?:TABLE `external_action_settlements`|INDEX "external_action_settlements_human")/.test(sql));
}
async function withoutSettlementsTable(f){
    await f.h.db.prepare('DROP INDEX external_action_settlements_human').run();
    await f.h.db.prepare('DROP TABLE external_action_settlements').run();
}
const settlementsObjects=f=>f.h.db.prepare("SELECT type,name FROM sqlite_master WHERE tbl_name='external_action_settlements' AND sql IS NOT NULL ORDER BY type DESC").all().then(r=>r.results.map(x=>x.type+':'+x.name));
test('opted-in completed-only release applies exactly the approved external_action_settlements table and index on actual D1',async()=>{
    const f=await completedFixture(),approved=await generatedSettlementsStatements();
    Object.assign(f.options.env,settlementsOptIn);await withoutSettlementsTable(f);
    try{
        const result=await deploy(f.options);
        assert.deepEqual(result.approvedSchemaApplied,approved);
        assert.deepEqual(f.writes().slice(1),approved,'the approved statements, and nothing else, are written');
        assert.deepEqual(await settlementsObjects(f),['table:external_action_settlements','index:external_action_settlements_human']);
        assert.deepEqual((await planLatestSchema(f.h.db)).statements,[]);
    }finally{await f.h.close();}
});
for(const [name,env,pattern] of [
    ['only the owner_grant_decisions opt-in while external_action_settlements is missing',decisionsOptIn,/approved owner_grant_decisions/i],
    ['no opt-in while external_action_settlements is missing',{},/empty schema plan/i]
])test('completed-only with '+name+' refuses before any deployment or writes',async()=>{
    const f=await completedFixture();Object.assign(f.options.env,env);await withoutSettlementsTable(f);
    try{
        await assert.rejects(deploy(f.options),pattern);
        assert.equal(f.commands.length,0);assert.deepEqual(f.writes(),[]);
    }finally{await f.h.close();}
});
test('opted-in release refuses an existing external_action_settlements table with an extra index before any deployment or writes',async()=>{
    const f=await completedFixture();Object.assign(f.options.env,settlementsOptIn);
    try{
        await f.h.db.prepare('CREATE INDEX "external_action_settlements_extra" ON "external_action_settlements" ("settled_at")').run();
        await assert.rejects(deploy(f.options),/existing external_action_settlements table has an unapproved index/);
        assert.equal(f.commands.length,0);assert.deepEqual(f.writes(),[]);
    }finally{await f.h.close();}
});
for(const [name,extraEnv,pattern] of [
    ['an ambiguous value',{WEAVE_APPROVED_EXTERNAL_ACTION_SETTLEMENTS_SCHEMA:'yes',WEAVE_DEPLOY_DATABASE_MODE:'completed-only'},/Invalid external_action_settlements schema opt-in/],
    ['maintain mode',{WEAVE_APPROVED_EXTERNAL_ACTION_SETTLEMENTS_SCHEMA:'true',WEAVE_DEPLOY_DATABASE_MODE:'maintain'},/completed-only/i],
    ['the OAuth bootstrap',{WEAVE_APPROVED_EXTERNAL_ACTION_SETTLEMENTS_SCHEMA:'true',WEAVE_DEPLOY_DATABASE_MODE:'completed-only',WEAVE_APPROVED_FIRST_PARTY_OAUTH_BINDING:'true'},/OAuth/i]
])test('external_action_settlements opt-in with '+name+' stops before any external operation',async()=>{
    const f=fixture({extraEnv});
    await assert.rejects(deploy(f.options),pattern);assert.equal(f.requests.length,0);assert.equal(f.commands.length,0);
});

// Owner-approved a2a_push_secrets (#607 option 1, 2026-12-30): an eighth approved change with its own opt-in.
const pushSecretsOptIn={WEAVE_APPROVED_A2A_PUSH_SECRETS_SCHEMA:'true'};
async function generatedPushSecretsStatements(){
    const {latestSchemaStatements}=await import('../scripts/latest-schema.ts');
    return (await latestSchemaStatements()).filter(sql=>/^CREATE (?:TABLE `a2a_push_secrets`|INDEX "a2a_push_secrets_owner")/.test(sql));
}
async function withoutPushSecretsTable(f){
    await f.h.db.prepare('DROP INDEX a2a_push_secrets_owner').run();
    await f.h.db.prepare('DROP TABLE a2a_push_secrets').run();
}
const pushSecretsObjects=f=>f.h.db.prepare("SELECT type,name FROM sqlite_master WHERE tbl_name='a2a_push_secrets' AND sql IS NOT NULL ORDER BY type DESC").all().then(r=>r.results.map(x=>x.type+':'+x.name));
test('opted-in completed-only release applies exactly the approved a2a_push_secrets table and index on actual D1',async()=>{
    const f=await completedFixture(),approved=await generatedPushSecretsStatements();
    Object.assign(f.options.env,pushSecretsOptIn);await withoutPushSecretsTable(f);
    try{
        const result=await deploy(f.options);
        assert.deepEqual(result.approvedSchemaApplied,approved);
        assert.deepEqual(f.writes().slice(1),approved,'the approved statements, and nothing else, are written');
        assert.deepEqual(await pushSecretsObjects(f),['table:a2a_push_secrets','index:a2a_push_secrets_owner']);
        assert.deepEqual((await planLatestSchema(f.h.db)).statements,[]);
    }finally{await f.h.close();}
});
for(const [name,env,pattern] of [
    ['only the external_action_settlements opt-in while a2a_push_secrets is missing',settlementsOptIn,/approved external_action_settlements/i],
    ['no opt-in while a2a_push_secrets is missing',{},/empty schema plan/i]
])test('completed-only with '+name+' refuses before any deployment or writes',async()=>{
    const f=await completedFixture();Object.assign(f.options.env,env);await withoutPushSecretsTable(f);
    try{
        await assert.rejects(deploy(f.options),pattern);
        assert.equal(f.commands.length,0);assert.deepEqual(f.writes(),[]);
    }finally{await f.h.close();}
});
test('opted-in release refuses an existing a2a_push_secrets table with an extra index before any deployment or writes',async()=>{
    const f=await completedFixture();Object.assign(f.options.env,pushSecretsOptIn);
    try{
        await f.h.db.prepare('CREATE INDEX "a2a_push_secrets_extra" ON "a2a_push_secrets" ("created_at")').run();
        await assert.rejects(deploy(f.options),/existing a2a_push_secrets table has an unapproved index/);
        assert.equal(f.commands.length,0);assert.deepEqual(f.writes(),[]);
    }finally{await f.h.close();}
});
for(const [name,extraEnv,pattern] of [
    ['an ambiguous value',{WEAVE_APPROVED_A2A_PUSH_SECRETS_SCHEMA:'yes',WEAVE_DEPLOY_DATABASE_MODE:'completed-only'},/Invalid a2a_push_secrets schema opt-in/],
    ['maintain mode',{WEAVE_APPROVED_A2A_PUSH_SECRETS_SCHEMA:'true',WEAVE_DEPLOY_DATABASE_MODE:'maintain'},/completed-only/i],
    ['the OAuth bootstrap',{WEAVE_APPROVED_A2A_PUSH_SECRETS_SCHEMA:'true',WEAVE_DEPLOY_DATABASE_MODE:'completed-only',WEAVE_APPROVED_FIRST_PARTY_OAUTH_BINDING:'true'},/OAuth/i]
])test('a2a_push_secrets opt-in with '+name+' stops before any external operation',async()=>{
    const f=fixture({extraEnv});
    await assert.rejects(deploy(f.options),pattern);assert.equal(f.requests.length,0);assert.equal(f.commands.length,0);
});

// Owner-approved address_agent_card_verifications (#613 option 1, 2026-12-30): a ninth approved change with its own opt-in.
const cardVerificationsOptIn={WEAVE_APPROVED_AGENT_CARD_VERIFICATIONS_SCHEMA:'true'};
async function generatedCardVerificationsStatements(){
    const {latestSchemaStatements}=await import('../scripts/latest-schema.ts');
    return (await latestSchemaStatements()).filter(sql=>/^CREATE (?:TABLE `address_agent_card_verifications`|INDEX "address_agent_card_verifications_owner")/.test(sql));
}
async function withoutCardVerificationsTable(f){
    await f.h.db.prepare('DROP INDEX address_agent_card_verifications_owner').run();
    await f.h.db.prepare('DROP TABLE address_agent_card_verifications').run();
}
const cardVerificationsObjects=f=>f.h.db.prepare("SELECT type,name FROM sqlite_master WHERE tbl_name='address_agent_card_verifications' AND sql IS NOT NULL ORDER BY type DESC").all().then(r=>r.results.map(x=>x.type+':'+x.name));
test('opted-in completed-only release applies exactly the approved address_agent_card_verifications table and index on actual D1',async()=>{
    const f=await completedFixture(),approved=await generatedCardVerificationsStatements();
    Object.assign(f.options.env,cardVerificationsOptIn);await withoutCardVerificationsTable(f);
    try{
        const result=await deploy(f.options);
        assert.deepEqual(result.approvedSchemaApplied,approved);
        assert.deepEqual(f.writes().slice(1),approved,'the approved statements, and nothing else, are written');
        assert.deepEqual(await cardVerificationsObjects(f),['table:address_agent_card_verifications','index:address_agent_card_verifications_owner']);
        assert.deepEqual((await planLatestSchema(f.h.db)).statements,[]);
    }finally{await f.h.close();}
});
for(const [name,env,pattern] of [
    ['only the a2a_push_secrets opt-in while address_agent_card_verifications is missing',pushSecretsOptIn,/approved a2a_push_secrets/i],
    ['no opt-in while address_agent_card_verifications is missing',{},/empty schema plan/i]
])test('completed-only with '+name+' refuses before any deployment or writes',async()=>{
    const f=await completedFixture();Object.assign(f.options.env,env);await withoutCardVerificationsTable(f);
    try{
        await assert.rejects(deploy(f.options),pattern);
        assert.equal(f.commands.length,0);assert.deepEqual(f.writes(),[]);
    }finally{await f.h.close();}
});
test('opted-in release refuses an existing address_agent_card_verifications table with an extra index before any deployment or writes',async()=>{
    const f=await completedFixture();Object.assign(f.options.env,cardVerificationsOptIn);
    try{
        await f.h.db.prepare('CREATE INDEX "address_agent_card_verifications_extra" ON "address_agent_card_verifications" ("verified_at")').run();
        await assert.rejects(deploy(f.options),/existing address_agent_card_verifications table has an unapproved index/);
        assert.equal(f.commands.length,0);assert.deepEqual(f.writes(),[]);
    }finally{await f.h.close();}
});
for(const [name,extraEnv,pattern] of [
    ['an ambiguous value',{WEAVE_APPROVED_AGENT_CARD_VERIFICATIONS_SCHEMA:'yes',WEAVE_DEPLOY_DATABASE_MODE:'completed-only'},/Invalid address_agent_card_verifications schema opt-in/],
    ['maintain mode',{WEAVE_APPROVED_AGENT_CARD_VERIFICATIONS_SCHEMA:'true',WEAVE_DEPLOY_DATABASE_MODE:'maintain'},/completed-only/i],
    ['the OAuth bootstrap',{WEAVE_APPROVED_AGENT_CARD_VERIFICATIONS_SCHEMA:'true',WEAVE_DEPLOY_DATABASE_MODE:'completed-only',WEAVE_APPROVED_FIRST_PARTY_OAUTH_BINDING:'true'},/OAuth/i]
])test('address_agent_card_verifications opt-in with '+name+' stops before any external operation',async()=>{
    const f=fixture({extraEnv});
    await assert.rejects(deploy(f.options),pattern);assert.equal(f.requests.length,0);assert.equal(f.commands.length,0);
});
