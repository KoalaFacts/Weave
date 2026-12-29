import { getPlatformProxy } from 'wrangler';
import { initializeDatabase, createMissingSchema, planLatestSchema, type StorageDatabase } from './latest-schema.ts';
import { nowUtc } from '../src/core/time.ts';

const command=process.argv[2];
if(!['initialize','plan','apply'].includes(command))throw Error('Use initialize, plan or apply. Stop local dev before changing storage. This command never uses remote bindings.');
const proxy=await getPlatformProxy<{db:StorageDatabase}>({configPath:new URL('../wrangler.jsonc',import.meta.url).pathname,remoteBindings:false,envFiles:[]});
try{
    const db=proxy.env.db;
    if(command==='initialize')await initializeDatabase(db,nowUtc());
    else if(command==='plan')console.log(JSON.stringify(await planLatestSchema(db),null,2));
    else console.log('Applied missing schema objects: '+await createMissingSchema(db));
}finally{await proxy.dispose();}
