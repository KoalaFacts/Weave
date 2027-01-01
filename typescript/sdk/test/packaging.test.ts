import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';

const packageRoot = new URL('../', import.meta.url);
const repoRoot = new URL('../../../', import.meta.url);

test('packaging_SdkManifestAndLicense_ArePureLibrary', () => {
    const pkg = JSON.parse(readFileSync(new URL('package.json', packageRoot), 'utf8')) as {
        name: string;
        private: boolean;
        license: string;
        homepage: string;
        bugs: { url: string };
        keywords: string[];
        publishConfig: { access: string; provenance: boolean };
        bin?: Record<string, string>;
        exports: Record<string, { types: string; import: string }>;
        files: string[];
    };
    assert.equal(pkg.name, '@koalafacts/weave-sdk');
    assert.equal(pkg.private, true);
    assert.equal(pkg.license, 'Apache-2.0');
    assert.equal(pkg.homepage, 'https://github.com/KoalaFacts/Weave#readme');
    assert.equal(pkg.bugs.url, 'https://github.com/KoalaFacts/Weave/issues');
    assert.ok(Array.isArray(pkg.keywords) && pkg.keywords.includes('weave') && pkg.keywords.includes('sdk'));
    assert.deepEqual(pkg.publishConfig, { access: 'public', provenance: true });
    assert.equal(pkg.bin, undefined, 'SDK must remain a pure library with no CLI bin');
    assert.equal(existsSync(new URL('src/cli.ts', packageRoot)), false, 'SDK must not contain src/cli.ts');
    assert.equal(pkg.exports['.']?.import, './dist/index.js');
    assert.equal(pkg.exports['.']?.types, './dist/index.d.ts');
    for (const entry of ['dist/', 'README.md', 'LICENSE']) {
        assert.ok(pkg.files.includes(entry), `files must include ${entry}`);
    }
    assert.ok(existsSync(new URL('README.md', packageRoot)), 'README.md must exist');
    assert.equal(readFileSync(new URL('LICENSE', packageRoot), 'utf8'), readFileSync(new URL('LICENSE', repoRoot), 'utf8'));
});
