import assert from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
    assignBundleVersions,
    fingerprintBundleDir,
    loadBundleCache,
    md5File,
    planBundle,
    prepareBundleVersions,
    saveBundleCache,
    stableStringify,
    storePackedZip,
} from './bundleReuse';

async function main() {
    assert.strictEqual(stableStringify({ b: 1, a: { d: 2, c: 3 } }), '{"a":{"c":3,"d":2},"b":1}');

    const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'bundle-reuse-'));
    const bundleDir = path.join(root, 'hall');
    await fs.promises.mkdir(path.join(bundleDir, 'import'), { recursive: true });
    await fs.promises.writeFile(path.join(bundleDir, 'import', 'a.txt'), 'same');
    await fs.promises.writeFile(
        path.join(bundleDir, 'config.newver.json'),
        JSON.stringify({ name: 'hall', uuids: ['u1'], versions: { import: [0, 'abc'] } }),
    );
    const first = await fingerprintBundleDir(bundleDir);
    await fs.promises.writeFile(
        path.join(bundleDir, 'config.newver.json'),
        JSON.stringify({ versions: { import: [0, 'abc'] }, uuids: ['u1'], name: 'hall' }),
    );
    const reordered = await fingerprintBundleDir(bundleDir);
    assert.strictEqual(reordered, first);

    await fs.promises.writeFile(path.join(bundleDir, 'import', 'a.txt'), 'changed');
    const changed = await fingerprintBundleDir(bundleDir);
    assert.notStrictEqual(changed, first);
    await fs.promises.writeFile(path.join(bundleDir, 'import', 'a.txt'), 'same');

    const cacheDir = path.join(root, 'cache');
    const assetsDir = path.join(root, 'assets');
    const zipPath = path.join(assetsDir, 'hall.ccccc.zip');
    await fs.promises.mkdir(assetsDir, { recursive: true });
    await fs.promises.writeFile(zipPath, 'previous-zip-bytes');
    const entry = await storePackedZip(cacheDir, 'hall', 'ccccc', first, zipPath);
    saveBundleCache(cacheDir, { bundles: { hall: entry } });
    assert.strictEqual((await md5File(path.join(cacheDir, 'zips', 'hall.zip'))), entry.zipMd5);

    const freshDir = path.join(root, 'fresh');
    const freshBundle = path.join(freshDir, 'hall');
    await fs.promises.mkdir(path.join(freshBundle, 'import'), { recursive: true });
    await fs.promises.writeFile(path.join(freshBundle, 'import', 'a.txt'), 'same');
    await fs.promises.writeFile(
        path.join(freshBundle, 'config.fffff.json'),
        JSON.stringify({ uuids: ['u1'], name: 'hall', versions: { import: [0, 'abc'] } }),
    );
    const settingsPath = path.join(root, 'settings.json');
    const settings = { assets: { bundleVers: { hall: 'fffff', main: '11111' } } };
    await fs.promises.writeFile(settingsPath, JSON.stringify(settings));

    const prepared = await prepareBundleVersions({
        assetsDir: freshDir,
        cacheDir,
        bundleVers: { hall: 'fffff', main: '11111' },
        settings,
        settingsPath,
    });
    assert.strictEqual(prepared.versions.hall, 'ccccc');
    assert.strictEqual(prepared.versions.main, '11111');
    assert.deepStrictEqual(prepared.reused, ['hall']);
    assert.ok(fs.existsSync(path.join(freshDir, 'hall.ccccc.zip')));
    assert.strictEqual(fs.readFileSync(path.join(freshDir, 'hall.ccccc.zip'), 'utf8'), 'previous-zip-bytes');
    assert.ok(fs.existsSync(path.join(freshBundle, 'config.ccccc.json')));
    assert.ok(!fs.existsSync(path.join(freshBundle, 'config.fffff.json')));
    const written = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    assert.strictEqual(written.assets.bundleVers.hall, 'ccccc');
    assert.strictEqual(written.assets.bundleVers.main, '11111');

    await fs.promises.writeFile(path.join(freshBundle, 'import', 'a.txt'), 'edited');
    const again = await prepareBundleVersions({
        assetsDir: freshDir,
        cacheDir,
        bundleVers: { hall: '99999' },
        settings: { assets: { bundleVers: { hall: '99999' } } },
    });
    assert.strictEqual(again.versions.hall, '99999');
    assert.deepStrictEqual(again.reused, []);
    assert.strictEqual(again.plans[0].reason, 'changed');

    const noCache = planBundle({
        bundle: 'main',
        cocosVersion: 'abcde',
        fingerprint: 'fp',
        cached: undefined,
        zipReady: false,
    });
    assert.strictEqual(noCache.reuse, false);
    assert.strictEqual(noCache.reason, 'no-cache');

    const loaded = loadBundleCache(cacheDir);
    assert.strictEqual(loaded.bundles.hall.version, 'ccccc');
    assert.strictEqual(assignBundleVersions(undefined, { hall: '1' }), false);

    await fs.promises.rm(root, { recursive: true, force: true });
    console.log('bundleReuse tests passed');
}

main().catch((error) => {
    console.error(error);
    process.exit(1);
});
