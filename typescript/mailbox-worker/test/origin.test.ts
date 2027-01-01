import assert from 'node:assert/strict';
import { test } from 'node:test';
import { start } from './harness.ts';
test('relay endpoint defaults to the real request origin and ignores forwarded host headers',async()=>{
    const h=await start();
    try {
        const a=await h.register();
        const response=await h.fetchAs(a,'https://actual.example.test/v1/addresses',{method:'POST',headers:{'Content-Type':'application/json','Forwarded':'host=attacker.example.test;proto=http','X-Forwarded-Host':'attacker.example.test','X-Forwarded-Proto':'http'},body:'{}'});
        assert.equal(response.status,200);const address=await response.json();
        assert.equal(await h.db.prepare('SELECT legacy_relay_endpoint FROM account_addresses WHERE address_id=?').bind(address.addressId).first('legacy_relay_endpoint'),'https://actual.example.test');
    } finally {await h.close();}
});
test('stale host bindings cannot replace the request origin or prevent registration',async()=>{
    for(const canonical of ['https://canonical.example.test','http://external.example.test','https://canonical.example.test/path','https://user:pass@canonical.example.test']){
        const h=await start({bindings:{WEAVE_HOST:canonical}});
        try {
            const a=await h.register();const response=await h.request('/v1/addresses',a,'POST',{});
            assert.equal(response.status,200);const address=await response.json();
            assert.equal(await h.db.prepare('SELECT legacy_relay_endpoint FROM account_addresses WHERE address_id=?').bind(address.addressId).first('legacy_relay_endpoint'),'http://localhost');
        } finally {await h.close();}
    }
});
