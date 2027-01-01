import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createEncryptionKey, decryptPayload, E2eeError, encryptPayload, loadEncryptionKey, type E2eeEnvelope } from '../src/e2ee.ts';

const SEED = Number.parseInt(process.env.WEAVE_CHAOS_SEED ?? '0x57ea7e01', 0) >>> 0;
function mulberry32(seed: number): () => number {
    let state = seed >>> 0;
    return () => {
        state = (state + 0x6d2b79f5) >>> 0;
        let t = Math.imul(state ^ (state >>> 15), 1 | state);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}
const ctx = (label: string) => `[seed=0x${SEED.toString(16)}] ${label}`;

function flipOneByte(b64url: string, index: number, mask = 0x01): string {
    const buf = Buffer.from(b64url, 'base64url');
    const pos = index % buf.length;
    buf[pos] = (buf[pos] ?? 0) ^ mask;
    return buf.toString('base64url');
}

async function assertE2eeRefused(fn: () => Promise<unknown>, label: string, secrets: string[]): Promise<void> {
    await assert.rejects(fn, (err: unknown) => {
        if (!(err instanceof E2eeError)) return false;
        for (const secret of secrets) {
            if (secret && err.message.includes(secret)) return false;
        }
        return true;
    }, ctx(label));
}

test('decryptPayload rejects 60+ seeded and structural mutations with E2eeError and no leaks', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'weave-e2ee-chaos-'));
    try {
        const bobPath = join(dir, 'bob.jwk');
        const evePath = join(dir, 'eve.jwk');
        await createEncryptionKey(bobPath);
        await createEncryptionKey(evePath);
        const bob = await loadEncryptionKey(bobPath);
        const eve = await loadEncryptionKey(evePath);

        const secretPlaintext = 'TOP-SECRET-CANARY-PAYLOAD-9f8e7d6c';
        const secrets = [secretPlaintext, bob.kid, eve.kid];
        const env: E2eeEnvelope = await encryptPayload(bob.publicJwk, secretPlaintext, {context: 'ctx-1'});
        const rng = mulberry32(SEED ^ 0x3333);

        // Positive control first.
        const decoded = new TextDecoder().decode(await decryptPayload(bob, env, {context: 'ctx-1'}));
        assert.equal(decoded, secretPlaintext);

        const structuralMutations: Array<[string, unknown, {context?: string}]> = [
            ['null-env', null, {context: 'ctx-1'}],
            ['array-env', [], {context: 'ctx-1'}],
            ['string-env', JSON.stringify(env), {context: 'ctx-1'}],
            ['v-0', {...env, v: 0}, {context: 'ctx-1'}],
            ['v-2', {...env, v: 2}, {context: 'ctx-1'}],
            ['v-str', {...env, v: '1'}, {context: 'ctx-1'}],
            ['wrong-alg', {...env, alg: 'AES-GCM'}, {context: 'ctx-1'}],
            ['wrong-kid', {...env, kid: eve.kid}, {context: 'ctx-1'}],
            ['wrong-context', env, {context: 'ctx-2'}],
            ['missing-context', env, {}],
            ['extra-field', {...env, extra: true}, {context: 'ctx-1'}],
            ['proto-field', JSON.parse(JSON.stringify(env).replace(/\}$/, ',"__proto__":{"polluted":1}}')), {context: 'ctx-1'}],
            ['constructor-field', {...env, constructor: 'bad'}, {context: 'ctx-1'}],
            ['missing-ct', {v: env.v, alg: env.alg, kid: env.kid, epk: env.epk, iv: env.iv}, {context: 'ctx-1'}],
            ['iv-empty', {...env, iv: ''}, {context: 'ctx-1'}],
            ['iv-11', {...env, iv: Buffer.alloc(11, 1).toString('base64url')}, {context: 'ctx-1'}],
            ['iv-13', {...env, iv: Buffer.alloc(13, 1).toString('base64url')}, {context: 'ctx-1'}],
            ['iv-padded', {...env, iv: env.iv + '='}, {context: 'ctx-1'}],
            ['ct-empty', {...env, ct: ''}, {context: 'ctx-1'}],
            ['ct-short-15', {...env, ct: Buffer.alloc(15, 2).toString('base64url')}, {context: 'ctx-1'}],
            ['ct-padded', {...env, ct: env.ct + '='}, {context: 'ctx-1'}],
            ['epk-all-zero', {...env, epk: {kty: 'OKP', crv: 'X25519', x: Buffer.alloc(32, 0).toString('base64url')}}, {context: 'ctx-1'}],
            ['epk-ed25519', {...env, epk: {kty: 'OKP', crv: 'Ed25519', x: env.epk.x}}, {context: 'ctx-1'}],
            ['epk-extra-d', {...env, epk: {...env.epk, d: Buffer.alloc(32, 9).toString('base64url')}}, {context: 'ctx-1'}],
        ];
        for (const [label, mutated, opts] of structuralMutations) {
            await assertE2eeRefused(() => decryptPayload(bob, mutated, opts), `structural/${label}`, secrets);
        }

        // Wrong recipient key.
        await assertE2eeRefused(() => decryptPayload(eve, env, {context: 'ctx-1'}), 'wrong-recipient', secrets);

        // 40 seeded bit-flip mutations across ct, iv, and epk.x.
        for (let i = 0; i < 40; i++) {
            const target = i % 3;
            const mask = 1 << Math.floor(rng() * 8);
            const idx = Math.floor(rng() * 128);
            const mutated: E2eeEnvelope = target === 0
                ? {...env, ct: flipOneByte(env.ct, idx, mask)}
                : target === 1
                    ? {...env, iv: flipOneByte(env.iv, idx, mask)}
                    : {...env, epk: {...env.epk, x: flipOneByte(env.epk.x, idx, mask)}};
            await assertE2eeRefused(() => decryptPayload(bob, mutated, {context: 'ctx-1'}), `bitflip-${i}/target=${target}`, secrets);
        }
    } finally {
        await rm(dir, {recursive: true, force: true});
    }
});
