/**
 * 真实浏览器端到端自测：冷启装包 / 杀进程重进 / 装了一半重入 / 断网 / 弱网
 *
 * 与另两个自测的分工：
 * - runtime.selftest.js         静态契约（源码里是否还有某个实现）
 * - runtime.extreme.selftest.js 假 CacheStorage + 假 XHR 的行为
 * - 本文件                       真 Chromium + 真 Cache API + 真 SW，跑 build 出来的产物
 *
 * 用法：cd extensions/web-bundle-zipper && node e2e.runtime.selftest.js
 * 前提：build/web-mobile 已构建；本机有 playwright（项目 node_modules 里）
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');

const ROOT = path.resolve(__dirname, '../../build/web-mobile');
const PORT = 8917;
const BASE = 'http://localhost:' + PORT;
const PROFILE = path.join(require('os').tmpdir(), 'bz-e2e-' + Date.now());

const MIME = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.wasm': 'application/wasm',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.webp': 'image/webp',
    '.svg': 'image/svg+xml',
    '.mp3': 'audio/mpeg',
    '.bin': 'application/octet-stream',
    '.zip': 'application/zip',
};

function startServer() {
    const server = http.createServer((req, res) => {
        const urlPath = decodeURIComponent(req.url.split('?')[0]);
        const file = path.join(ROOT, urlPath === '/' ? '/index.html' : urlPath);
        if (!file.startsWith(ROOT)) {
            res.writeHead(403).end();
            return;
        }
        fs.stat(file, (err, st) => {
            if (err || !st.isFile()) {
                res.writeHead(404).end('not found');
                return;
            }
            res.writeHead(200, {
                'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
                'Content-Length': st.size,
                'Cache-Control': 'no-cache',
                'Service-Worker-Allowed': '/',
            });
            fs.createReadStream(file).pipe(res);
        });
    });
    return new Promise((resolve) => server.listen(PORT, () => resolve(server)));
}

let pass = 0;
let fail = 0;
function ok(name, cond, extra) {
    if (cond) {
        pass++;
        console.log('  PASS  ' + name + (extra ? '  [' + extra + ']' : ''));
    } else {
        fail++;
        console.log('  FAIL  ' + name + (extra ? '  [' + extra + ']' : ''));
    }
}

async function dumpState(page) {
    return page.evaluate(async () => {
        const keys = await caches.keys();
        const entries = {};
        for (const k of keys) {
            const c = await caches.open(k);
            entries[k] = (await c.keys()).length;
        }
        const mk = keys.find((x) => x.indexOf('_meta_') >= 0);
        let meta = null;
        if (mk) {
            const c = await caches.open(mk);
            const r = await c.match('https://bundle-zipper.local/__meta__');
            meta = r ? await r.json() : null;
        }
        return { keys, entries, meta };
    });
}

function bundleCachesOf(st) {
    return st.keys.filter((k) => k.indexOf('__bundle_zipper__.') === 0 && k.indexOf('_meta_') < 0);
}

async function waitInstalled(page, timeout) {
    const end = Date.now() + (timeout || 180000);
    let last = null;
    while (Date.now() < end) {
        last = await dumpState(page);
        if (bundleCachesOf(last).length >= 3 && Object.keys((last.meta && last.meta.installed) || {}).length >= 3) {
            return last;
        }
        await page.waitForTimeout(300);
    }
    throw new Error('install timeout; keys=' + (last ? last.keys.join(',') : '?'));
}

const THIRD_PARTY_NOISE = /net::ERR_FAILED|net::ERR_ABORTED|Failed to fetch dynamically imported module|FingerprintJS|adjust\.com|integrity/i;

function track(page, sink) {
    page.on('request', (r) => {
        if (/\/assets\/[^/]+\.zip/.test(r.url())) sink.zip.push(r.url().split('/').pop());
    });
    page.on('console', (m) => {
        const t = m.text();
        if (/discard partial install/.test(t)) sink.resume++;
        if (/resume interrupted install/.test(t)) sink.resume++;
        if (m.type() === 'error' && !THIRD_PARTY_NOISE.test(t)) sink.errs.push(t.slice(0, 160));
    });
    page.on('pageerror', (e) => {
        const t = String(e);
        if (!THIRD_PARTY_NOISE.test(t)) sink.errs.push('pageerror:' + t.slice(0, 160));
    });
}


const UA_STUB =
    'window.UAParser=function(){this.getResult=function(){return {os:{name:"StubOS",version:"1.0"},' +
    'device:{model:"StubDevice",vendor:""},browser:{name:"StubBrowser",version:"1.0"},cpu:{architecture:""}};};};';

/**
 * 隔离三方域名。
 *
 * index.html 里挂着三个外部依赖（cdn.adjust.com 打点、cdn.myusaslots.com 的 UAParser、
 * openfpcdn.io 的指纹），任何一个慢都会拖住 load 甚至阻塞解析 —— 真机上这是真实风险，
 * 但测试不该依赖它们：统一给 UAParser 一个桩，其余返回空脚本，跑得快且结果稳定。
 */
async function isolateExternals(ctx) {
    await ctx.route('**/*', (route) => {
        const url = route.request().url();
        if (url.indexOf('http://localhost:') === 0 || url.indexOf('data:') === 0) {
            return route.continue();
        }
        if (url.indexOf('ua-parser.min.js') >= 0) {
            return route.fulfill({ status: 200, contentType: 'text/javascript; charset=utf-8', body: UA_STUB });
        }
        // 只断这两家：adjust（带 SRI，桩过不了校验）与指纹 CDN。
        // 其余三方（游戏自己的接口）照常放行 —— 断掉会把业务请求也打挂，测出来的错不是运行时的错。
        if (/adjust\.com|openfpcdn\.io/.test(url)) {
            return route.abort();
        }
        return route.continue();
    });
}

async function newCtx() {
    return chromium.launchPersistentContext(PROFILE, {
        headless: true,
        args: ['--no-sandbox', '--disable-gpu'],
    }).then(async (ctx) => {
        await isolateExternals(ctx);
        return ctx;
    });
}

(async () => {
    if (!fs.existsSync(path.join(ROOT, 'index.html'))) {
        console.log('SKIP 找不到 ' + ROOT + '/index.html');
        process.exit(0);
    }
    const server = await startServer();
    console.log('静态服务 ' + BASE + ' → ' + ROOT);
    fs.rmSync(PROFILE, { recursive: true, force: true });

    /* 1. 冷启 */
    console.log('\n[1] 冷启装 init 包');
    let ctx = await newCtx();
    let page = await ctx.newPage();
    const r1 = { zip: [], resume: 0, errs: [] };
    track(page, r1);
    const t0 = Date.now();
    await page.goto(BASE + '/index.html', { waitUntil: 'load', timeout: 90000 });
    let st1 = null;
    try {
        st1 = await waitInstalled(page, 180000);
    } catch (_) {}
    ok('1 装完 3 个 init 包', !!st1, 'ms=' + (Date.now() - t0) + ' zip=' + r1.zip.length);
    ok('1 无 console error', r1.errs.length === 0, r1.errs.slice(0, 2).join(' | '));

    /* 2. 杀进程重进 */
    console.log('\n[2] 杀进程重进');
    await ctx.close();
    ctx = await newCtx();
    page = await ctx.newPage();
    const r2 = { zip: [], resume: 0, errs: [] };
    track(page, r2);
    const t1 = Date.now();
    await page.goto(BASE + '/index.html', { waitUntil: 'load', timeout: 90000 });
    let st2 = null;
    try {
        st2 = await waitInstalled(page, 90000);
    } catch (_) {}
    ok('2 重进可用', !!st2, 'ms=' + (Date.now() - t1));
    ok('2 不重下 init 包', r2.zip.length === 0, r2.zip.join(',') || 'none');

    /* 3. 缓存齐但 installed 丢失（大退在写 meta 之前） */
    console.log('\n[3] 缓存齐但登记丢失');
    if (st2) {
        await page.evaluate(async () => {
            const keys = await caches.keys();
            const k = keys.find((x) => x.indexOf('_meta_') >= 0);
            const c = await caches.open(k);
            const r = await c.match('https://bundle-zipper.local/__meta__');
            const meta = r ? await r.json() : {};
            meta.installed = {};
            meta.fileCounts = {};
            await c.put(
                'https://bundle-zipper.local/__meta__',
                new Response(JSON.stringify(meta), { headers: { 'Content-Type': 'application/json' } }),
            );
        });
        const r3 = { zip: [], resume: 0, errs: [] };
        track(page, r3);
        await page.reload({ waitUntil: 'load', timeout: 90000 });
        let st3 = null;
        try {
            st3 = await waitInstalled(page, 180000);
        } catch (_) {}
        ok('3 重载后恢复完整', !!st3, 'resume=' + r3.resume);
        ok('3 残留被清空重装（discard partial）', r3.resume >= 1, 'discard=' + r3.resume);
    } else {
        console.log('  SKIP  3 前置未达成');
    }

    /* 4. 断网 */
    console.log('\n[4] 断网');
    const sampleUrl = await page.evaluate(async () => {
        const keys = await caches.keys();
        const k = keys.find((x) => x.indexOf('__bundle_zipper__.resources') === 0);
        if (!k) return null;
        const c = await caches.open(k);
        const reqs = await c.keys();
        for (const r of reqs) {
            if (/\.(png|jpg|json|bin|plist)$/.test(r.url)) return r.url;
        }
        return reqs[0] ? reqs[0].url : null;
    });
    await ctx.setOffline(true);
    const served = await page.evaluate(async (u) => {
        if (!u) return 'no-sample';
        const local = u.replace('https://bundle-zipper.local', location.origin);
        try {
            const r = await fetch(local);
            return 'status:' + r.status;
        } catch (e) {
            return 'throw';
        }
    }, sampleUrl);
    ok('4 断网时已缓存资源仍可取', /status:200/.test(served), served);
    const alive = await page.evaluate(() => !!document.querySelector('canvas'));
    ok('4 断网后页面仍在', alive);
    await ctx.setOffline(false);

    /* 5. 恢复网络 */
    console.log('\n[5] 恢复网络后重载');
    const r5 = { zip: [], resume: 0, errs: [] };
    track(page, r5);
    await page.reload({ waitUntil: 'load', timeout: 90000 });
    let st5 = null;
    try {
        st5 = await waitInstalled(page, 90000);
    } catch (_) {}
    ok('5 恢复后可用', !!st5);
    ok('5 不重下', r5.zip.length === 0, r5.zip.join(',') || 'none');

    /* 6. 弱网：另起干净 profile，限速 20Mbps / 200ms */
    console.log('\n[6] 弱网冷启（20Mbps / RTT 200ms）');
    await ctx.close();
    const slowProfile = PROFILE + '-slow';
    fs.rmSync(slowProfile, { recursive: true, force: true });
    const ctx2 = await chromium.launchPersistentContext(slowProfile, {
        headless: true,
        args: ['--no-sandbox', '--disable-gpu'],
    });
    const page2 = await ctx2.newPage();
    const cdp = await ctx2.newCDPSession(page2);
    await cdp.send('Network.enable');
    await cdp.send('Network.emulateNetworkConditions', {
        offline: false,
        latency: 200,
        downloadThroughput: (20 * 1024 * 1024) / 8,
        uploadThroughput: (4 * 1024 * 1024) / 8,
    });
    const r6 = { zip: [], resume: 0, errs: [] };
    track(page2, r6);
    const t6 = Date.now();
    await page2.goto(BASE + '/index.html', { waitUntil: 'load', timeout: 120000 });
    let st6 = null;
    try {
        st6 = await waitInstalled(page2, 240000);
    } catch (_) {}
    ok('6 弱网也能装完', !!st6, 'ms=' + (Date.now() - t6) + ' zip=' + r6.zip.length);
    ok('6 弱网无 console error', r6.errs.length === 0, r6.errs.slice(0, 2).join(' | '));
    await ctx2.close();

    fs.rmSync(slowProfile, { recursive: true, force: true });
    fs.rmSync(PROFILE, { recursive: true, force: true });
    server.close();

    console.log('\n' + pass + ' passed, ' + fail + ' failed');
    process.exit(fail === 0 ? 0 : 1);
})().catch((e) => {
    console.error('CRASH', e);
    process.exit(2);
});