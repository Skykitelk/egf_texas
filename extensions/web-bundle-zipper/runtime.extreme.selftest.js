/**
 * 极限场景运行时自测：断网 / 弱网 / 中途大退后重入 / 多标签 / 取消请求
 *
 * 与 runtime.selftest.js 的分工：
 * - runtime.selftest.js 做静态契约断言（源码里是否还有某个实现）；
 * - 本文件真的把三个运行时脚本装进假的 CacheStorage / XHR 里跑一遍行为。
 *
 * 依赖：Node 18+（全局 Response / ReadableStream）、系统 `zip` 命令、fflate。
 * 用法：cd extensions/web-bundle-zipper && node runtime.extreme.selftest.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const { execSync } = require('child_process');

const FILES = path.join(__dirname, 'files');
let pass = 0;
let fail = 0;

function ok(name, cond, extra) {
    if (cond) {
        pass++;
        console.log('  PASS  ' + name);
    } else {
        fail++;
        console.log('  FAIL  ' + name + (extra ? '  [' + extra + ']' : ''));
    }
}

function loadScript(file) {
    vm.runInThisContext(fs.readFileSync(path.join(FILES, file), 'utf8'), { filename: file });
}

/* ---------------------------------------------------------------- 公共假件 */

function makeCaches(onPut) {
    const stores = new Map();
    return {
        async open(name) {
            if (!stores.has(name)) stores.set(name, new Map());
            const bucket = stores.get(name);
            return {
                async put(req, res) {
                    if (onPut) onPut(name);
                    bucket.set(keyOf(req), res.clone());
                },
                async match(req) {
                    const hit = bucket.get(keyOf(req));
                    return hit ? hit.clone() : undefined;
                },
                async delete(req) {
                    return bucket.delete(keyOf(req));
                },
                async keys() {
                    return [...bucket.keys()];
                },
            };
        },
        async has(name) {
            return stores.has(name) && stores.get(name).size > 0;
        },
        async delete(name) {
            return stores.delete(name);
        },
        async keys() {
            return [...stores.keys()];
        },
        _stores: stores,
    };
}

function keyOf(req) {
    return typeof req === 'string' ? req : req.url;
}

function resetGlobals(caches) {
    global.caches = caches;
    global.self = global;
    global.window = global;
    global.location = { origin: 'https://game.test', href: 'https://game.test/index.html', search: '' };
}

/* ------------------------------------------------ A. 续装 + meta 串行化 */

async function suiteResume() {
    console.log('\n[A] 中途大退后重入 / meta 并发');

    let putCount = 0;
    const caches = makeCaches((name) => {
        if (name.indexOf('_meta_') < 0) putCount++;
    });
    resetGlobals(caches);

    /* 造一个 40 条目的小 zip */
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bz-zip-'));
    fs.mkdirSync(path.join(tmp, 'main'), { recursive: true });
    for (let i = 0; i < 40; i++) {
        fs.writeFileSync(path.join(tmp, 'main', 'f' + i + '.txt'), 'payload-' + i + '-' + 'x'.repeat(200));
    }
    execSync('cd ' + JSON.stringify(tmp) + ' && zip -qr test.zip main', { stdio: 'ignore' });
    const zipBuf = fs.readFileSync(path.join(tmp, 'test.zip'));
    fs.rmSync(tmp, { recursive: true, force: true });

    global.fetch = async function (url, init) {
        if (init && init.signal && init.signal.aborted) {
            const err = new Error('aborted');
            err.name = 'AbortError';
            throw err;
        }
        return new Response(zipBuf);
    };

    loadScript('bundle_runtime.js');
    loadScript('storage_adapter.js');
    loadScript('bundle_installer.js');

    try {
        const fflate = require('fflate');
        global.fflate = fflate;
    } catch (_) {
        console.log('  SKIP  A 套件（缺 fflate）');
        return;
    }

    const BZ = global.WebBundleZipper;
    BZ.allBundles = { main: 'v1' };
    BZ.initBundles = ['main'];
    BZ.cdnAddress = 'https://game.test';
    const S = BZ.Storage;
    const install = (n, o) => BZ.Installer.installBundleAndWait(n, o);
    const cacheName = BZ.Runtime.buildCacheName('main', 'v1');
    const bucketOf = () => caches._stores.get(cacheName);

    /* A1 全新安装 */
    putCount = 0;
    await install('main');
    let meta = await S.readMeta();
    ok('A1 首次安装写满 40 条', bucketOf().size === 40, 'size=' + bucketOf().size);
    ok('A1 installed 记为 v1', meta.installed.main === 'v1');
    ok('A1 fileCount 记 40', meta.fileCounts.main === 40, 'fc=' + meta.fileCounts.main);

    /* A2 大退：缓存都在，installed 没来得及写（没登记就没法证明完整 → 清空重写） */
    await S.writeMeta({ installed: {}, fileCounts: {}, updatedAt: Date.now() });
    putCount = 0;
    await install('main');
    meta = await S.readMeta();
    ok('A2 重入清空重写 40 条', putCount === 40, 'put=' + putCount);
    ok('A2 installed 补齐', meta.installed.main === 'v1');
    ok('A2 fileCount 仍为 40', meta.fileCounts.main === 40, 'fc=' + meta.fileCounts.main);

    /* A3 写到一半被杀：40 条里只有 30 条落盘 → 清空后全量重下重写 */
    const keys = [...bucketOf().keys()];
    for (let i = 30; i < keys.length; i++) bucketOf().delete(keys[i]);
    await S.writeMeta({ installed: {}, fileCounts: {}, updatedAt: Date.now() });
    putCount = 0;
    await install('main');
    meta = await S.readMeta();
    ok('A3 清空后重写 40 条（不再只补缺的 10 条）', putCount === 40, 'put=' + putCount);
    ok('A3 补完 40 条', bucketOf().size === 40, 'size=' + bucketOf().size);
    ok('A3 fileCount 记总条目数', meta.fileCounts.main === 40, 'fc=' + meta.fileCounts.main);
    ok('A3 判定为完整', await S.hasCompleteBundle('main', 'v1'));

    /* A4 零星残留同样清空重写（不再有 24 条阈值那套判断） */
    const keys2 = [...bucketOf().keys()];
    for (let i = 5; i < keys2.length; i++) bucketOf().delete(keys2[i]);
    await S.writeMeta({ installed: {}, fileCounts: {}, updatedAt: Date.now() });
    putCount = 0;
    await install('main');
    meta = await S.readMeta();
    ok('A4 少量残留也重写 40 条', putCount === 40, 'put=' + putCount);
    ok('A4 结果正确', bucketOf().size === 40 && meta.fileCounts.main === 40);

    /* A5 meta 并发写不丢更新 */
    await S.writeMeta({ installed: {}, fileCounts: {}, updatedAt: Date.now() });
    await Promise.all([
        S.setInstalledVersion('a', 'v1', { fileCount: 10 }),
        S.setInstalledVersion('b', 'v1', { fileCount: 20 }),
        S.setInstalledVersion('c', 'v1', { fileCount: 30 }),
        S.updateMeta((m) => {
            m.allBundlesFp = 'fp-x';
            return m;
        }),
    ]);
    meta = await S.readMeta();
    ok('A5 三个包登记都在', !!(meta.installed.a && meta.installed.b && meta.installed.c), JSON.stringify(meta.installed));
    ok(
        'A5 fileCounts 都在',
        meta.fileCounts.a === 10 && meta.fileCounts.b === 20 && meta.fileCounts.c === 30,
        JSON.stringify(meta.fileCounts),
    );
    ok('A5 旁路字段未被覆盖', meta.allBundlesFp === 'fp-x');

    /* A6 全清 */
    await S.deleteAllBundles();
    meta = await S.readMeta();
    ok('A6 deleteAllBundles 清空 installed', Object.keys(meta.installed || {}).length === 0);

    /* A7 一次失败不阻断后续 */
    await S.updateMeta(() => {
        throw new Error('boom');
    }).catch(() => {});
    await S.setInstalledVersion('after', 'v9', { fileCount: 3 });
    meta = await S.readMeta();
    ok('A7 失败后链仍可用', meta.installed.after === 'v9');
}

/* ------------------------------------------------------ B. XHR abort */

async function suiteXhr() {
    console.log('\n[B] 取消请求 / 断网回源');

    let sendCalls = 0;
    class FakeXHR {
        constructor() {
            this.__events = {};
            this.responseType = '';
            this.withCredentials = false;
            this.timeout = 0;
        }
        addEventListener(t, fn) {
            (this.__events[t] = this.__events[t] || []).push(fn);
        }
        removeEventListener(t, fn) {
            const list = this.__events[t] || [];
            const i = list.indexOf(fn);
            if (i >= 0) list.splice(i, 1);
        }
        dispatchEvent(e) {
            (this.__events[e.type] || []).slice().forEach((fn) => fn.call(this, e));
            return true;
        }
        open() {
            this.__nativeAborted = false;
        }
        send() {
            sendCalls++;
            setTimeout(() => {
                if (!this.__nativeAborted) this.dispatchEvent(new Event('load'));
            }, 5);
        }
        abort() {
            this.__nativeAborted = true;
        }
        setRequestHeader() {}
        overrideMimeType() {}
    }

    /* 每个套件都需要干净的模块状态，所以这里重新装一遍脚本 */
    resetGlobals(makeCaches());
    global.XMLHttpRequest = FakeXHR;
    global.URL.createObjectURL = () => 'blob:fake';
    global.URL.revokeObjectURL = () => {};
    global.fetch = async () => new Response('asset-body', { status: 200 });

    const modules = ['bundle_runtime.js', 'storage_adapter.js', 'network_intercept.js'];
    /* 已加载过的脚本会再次执行并重建 WebBundleZipper 的 Network/Storage，行为一致 */
    for (const m of modules) loadScript(m);

    const BZ = global.WebBundleZipper;
    BZ.allBundles = { main: 'v1' };
    BZ.initBundles = ['main'];
    BZ.cdnAddress = 'https://game.test';

    const url = 'https://game.test/assets/main/tex/a.png';
    await BZ.Storage.putUrl(url, new Response('cached', { status: 200 }), 'main', 'v1', { initBundles: ['main'] });
    BZ.Network.install({});

    /* B1 正常路径 */
    sendCalls = 0;
    let loaded = 0;
    let errored = 0;
    const x1 = new XMLHttpRequest();
    x1.addEventListener('load', () => loaded++);
    x1.addEventListener('error', () => errored++);
    x1.open('GET', url, true);
    x1.send();
    await new Promise((r) => setTimeout(r, 120));
    ok('B1 正常路径触发 load 一次', loaded === 1 && errored === 0, 'load=' + loaded + ' error=' + errored);
    ok('B1 只回填一次', sendCalls === 1, 'send=' + sendCalls);

    /* B2 abort 后不得再回调 */
    sendCalls = 0;
    loaded = 0;
    errored = 0;
    const x2 = new XMLHttpRequest();
    x2.addEventListener('load', () => loaded++);
    x2.addEventListener('error', () => errored++);
    x2.open('GET', url, true);
    x2.send();
    x2.abort();
    await new Promise((r) => setTimeout(r, 120));
    ok('B2 abort 后不触发 load', loaded === 0, 'load=' + loaded);
    ok('B2 abort 后不触发 error', errored === 0, 'error=' + errored);
    ok('B2 abort 后不再回填', sendCalls === 0, 'send=' + sendCalls);

    /* B3 cancel 之后的新请求不受影响 */
    loaded = 0;
    const x3 = new XMLHttpRequest();
    x3.addEventListener('load', () => loaded++);
    x3.open('GET', url, true);
    x3.send();
    x3.abort();
    await new Promise((r) => setTimeout(r, 40));
    const x4 = new XMLHttpRequest();
    x4.addEventListener('load', () => loaded++);
    x4.open('GET', url, true);
    x4.send();
    await new Promise((r) => setTimeout(r, 120));
    ok('B3 取消后新请求照常工作', loaded === 1, 'load=' + loaded);

    /* B4 未命中缓存（回源）路径同样支持取消 */
    loaded = 0;
    const x5 = new XMLHttpRequest();
    x5.addEventListener('load', () => loaded++);
    x5.open('GET', 'https://game.test/assets/main/tex/miss.png', true);
    x5.send();
    x5.abort();
    await new Promise((r) => setTimeout(r, 120));
    ok('B4 回源路径取消同样生效', loaded === 0, 'load=' + loaded);
}

(async function () {
    console.log('Bundle Zipper 极限场景自测');
    await suiteResume();
    await suiteXhr();
    console.log('\n' + pass + ' passed, ' + fail + ' failed');
    process.exit(fail === 0 ? 0 : 1);
})().catch((err) => {
    console.error('CRASH', err);
    process.exit(2);
});