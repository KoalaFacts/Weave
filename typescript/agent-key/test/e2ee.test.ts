import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
    createEncryptionKey, decryptPayload, E2eeError, e2eeMediaType, encryptPayload, encryptionThumbprint,
    loadEncryptionKey,
} from '../src/e2ee.ts';
import { KeyFileError } from '../src/key.ts';

const decoder = new TextDecoder();
const vectorsPath = new URL('../../../protocol/weave-mailbox/v1/e2ee-vectors.json', import.meta.url);

async function withDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
    const dir = await mkdtemp(join(tmpdir(), 'weave-e2ee-'));
    try { return await fn(dir); } finally { await rm(dir, {recursive: true, force: true}); }
}

test('createEncryptionKey and loadEncryptionKey round-trip and reject overwrite or bad keys', () => withDir(async dir => {
    const path = join(dir, 'enc.jwk');
    const created = await createEncryptionKey(path);
    assert.equal(created.publicJwk.crv, 'X25519');
    assert.equal(created.publicJwk.kty, 'OKP');
    assert.equal(await encryptionThumbprint(created.publicJwk), created.kid);
    const loaded = await loadEncryptionKey(path);
    assert.equal(loaded.kid, created.kid);
    assert.deepEqual(loaded.publicJwk, created.publicJwk);
    await assert.rejects(createEncryptionKey(path), KeyFileError);

    const mismatched = JSON.parse(await readFile(path, 'utf8'));
    mismatched.x = Buffer.alloc(32, 7).toString('base64url');
    const badPath = join(dir, 'bad.jwk');
    await writeFile(badPath, JSON.stringify(mismatched), {mode: 0o600});
    await assert.rejects(loadEncryptionKey(badPath), KeyFileError);

    const wrongCrv = join(dir, 'ed.jwk');
    await writeFile(wrongCrv, JSON.stringify({...mismatched, crv: 'Ed25519'}), {mode: 0o600});
    await assert.rejects(loadEncryptionKey(wrongCrv), KeyFileError);
}));

test('loadEncryptionKey refuses group/other-readable files on POSIX', {skip: process.platform === 'win32' ? 'POSIX file modes are not enforced on Windows' : false}, () => withDir(async dir => {
    const path = join(dir, 'enc.jwk');
    await createEncryptionKey(path);
    await chmod(path, 0o644);
    await assert.rejects(loadEncryptionKey(path), KeyFileError);
}));

test('encryptPayload and decryptPayload round-trip with and without context and fail closed on tampering', () => withDir(async dir => {
    assert.equal(e2eeMediaType, 'application/vnd.weave.e2ee.v1+json');
    const alicePath = join(dir, 'alice.jwk');
    const bobPath = join(dir, 'bob.jwk');
    await createEncryptionKey(alicePath);
    await createEncryptionKey(bobPath);
    const alice = await loadEncryptionKey(alicePath);
    const bob = await loadEncryptionKey(bobPath);

    const plain = 'hello end-to-end encrypted world';
    const env = await encryptPayload(bob.publicJwk, plain);
    assert.equal(env.v, 1);
    assert.equal(env.alg, 'X25519-HKDF-SHA256-AES256GCM');
    assert.equal(env.kid, bob.kid);
    assert.equal(JSON.stringify(env).includes(plain), false);
    assert.equal(decoder.decode(await decryptPayload(bob, env)), plain);

    const ctxEnv = await encryptPayload(bob.publicJwk, plain, {context: 'thread-42'});
    assert.equal(decoder.decode(await decryptPayload(bob, ctxEnv, {context: 'thread-42'})), plain);
    await assert.rejects(decryptPayload(bob, ctxEnv), E2eeError);
    await assert.rejects(decryptPayload(bob, ctxEnv, {context: 'wrong'}), E2eeError);
    await assert.rejects(decryptPayload(alice, env), E2eeError);

    // Tamper ciphertext, IV, ephemeral public key, and metadata.
    const ctBytes = Buffer.from(env.ct, 'base64url');
    ctBytes[0] = ctBytes[0]! ^ 1;
    await assert.rejects(decryptPayload(bob, {...env, ct: ctBytes.toString('base64url')}), E2eeError);
    const ivBytes = Buffer.from(env.iv, 'base64url');
    ivBytes[0] = ivBytes[0]! ^ 1;
    await assert.rejects(decryptPayload(bob, {...env, iv: ivBytes.toString('base64url')}), E2eeError);
    const epkBytes = Buffer.from(env.epk.x, 'base64url');
    epkBytes[0] = epkBytes[0]! ^ 1;
    await assert.rejects(decryptPayload(bob, {...env, epk: {...env.epk, x: epkBytes.toString('base64url')}}), E2eeError);
    await assert.rejects(decryptPayload(bob, {...env, v: 2}), E2eeError);
    await assert.rejects(decryptPayload(bob, {...env, extra: true}), E2eeError);
}));

test('decryptPayload verifies shared cross-language vectors', () => withDir(async dir => {
    const vectors = JSON.parse(await readFile(vectorsPath, 'utf8'));
    const path = join(dir, 'vec.jwk');
    await writeFile(path, JSON.stringify(vectors.recipientPrivateJwk), {mode: 0o600});
    const key = await loadEncryptionKey(path);
    assert.equal(key.kid, vectors.kid);
    for (const c of vectors.cases) {
        const plain = await decryptPayload(key, c.envelope, c.context ? {context: c.context} : {});
        assert.equal(decoder.decode(plain), c.plaintext, c.name);
    }
}));
