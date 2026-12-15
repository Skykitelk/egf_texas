/**
 * 页面拦截模式（无 SW）极限场景真机自测 —— 测的是 build/web-mobile 里真实产物
 *
 * 场景：iOS WKWebView / 微信内嵌浏览器 / SW 注册失败 → 走 patchFetch、patchXhr、
 * patchDomLoaders(img/script/audio/source/video)、patchStyleInsertion 这条页面侧链路。
 * 做法：serviceWorkers:'block' 彻底禁用 SW。
 *
 * 跑法：node e2e.page.selftest.js
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { chromium } = require(path.join(__dirname, '../../node_modules/playwright'));

const ROOT = path.join(__dirname, '../../build/web-mobile');
const PORT = 8941;
const BASE = 'http://localhost:' + PORT;
const PROFILE = path.join(os.tmpdir(), 'bz-page-profile');
const PROFILE_SLOW = path.join(os.tmpdir(), 'bz-page-profile-slow');
const PROFILE_RETRY = path.join(os.tmpdir(), 'bz-page-profile-retry');
const PROFILE_RESUME = path.join(os.tmpdir(), 'bz-page-profile-resume');

const MIME = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.wasm': 'application/wasm',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.mp3': 'audio/mpeg',
    '.ttf': 'font/ttf',
    '.bin': 'application/octet-stream',
    '.zip': 'application/zip',
};

/** 服务端命中计数：验证"发了几次真网络请求" */
const hits = Object.create(null);
const server404 = [];

function startServer() {
    const server = http.createServer((req, res) => {
        const pathname = decodeURIComponent(req.url.split('?')[0]);
        hits[pathname] = (hits[pathname] || 0) + 1;
        const file = path.join(ROOT, pathname === '/' ? '/index.html' : pathname);
        if (!file.startsWith(ROOT)) {
            return res.writeHead(403).end();
        }
        fs.stat(file, (err, st) => {
            if (err || !st.isFile()) {
                server404.push(pathname);
                return res.writeHead(404).end('nf');
            }
            res.writeHead(200, {
                'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
                'Content-Length': st.size,
                'Cache-Control': 'no-cache',
            });
            fs.createReadStream(file).pipe(res);
        });
    });
    return new Promise((r) => server.listen(PORT, () => r(server)));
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

function collectPngs(limit) {
    const out = [];
    (function walk(dir, rel) {
        if (out.length >= limit) return;
        for (const f of fs.readdirSync(dir)) {
            if (out.length >= limit) return;
            const full = path.join(dir, f);
            const r = rel ? rel + '/' + f : f;
            if (fs.statSync(full).isDirectory()) walk(full, r);
            else if (/\.png$/i.test(f)) out.push('/assets/resources/' + r);
        }
    })(path.join(ROOT, 'assets/resources'), '');
    return out;
}

const BLOB_HOOK = () => {
    window.__bzBlob = { created: 0, revoked: 0, urls: [] };
    const c = URL.createObjectURL.bind(URL);
    const r = URL.revokeObjectURL.bind(URL);
    URL.createObjectURL = function (b) {
        window.__bzBlob.created++;
        const u = c(b);
        window.__bzBlob.urls.push(u);
        return u;
    };
    URL.revokeObjectURL = function (u) {
        window.__bzBlob.revoked++;
        return r(u);
    };
};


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
        if (/adjust\.com|openfpcdn\.io/.test(url)) {
            return route.abort();
        }
        return route.continue();
    });
}

async function openCtx(profile, opts, clean) {
    if (clean !== false) {
        fs.rmSync(profile, { recursive: true, force: true });
    }
    const ctx = await chromium.launchPersistentContext(profile, Object.assign({
        headless: true,
        serviceWorkers: 'block',
        args: ['--no-sandbox', '--disable-gpu'],
    }, opts || {}));
    await ctx.addInitScript(BLOB_HOOK);
    await isolateExternals(ctx);
    return ctx;
}

async function installedCount(page) {
    return page.evaluate(async () => {
        const ks = await caches.keys();
        const mk = ks.find((k) => k.indexOf('_meta_') >= 0);
        if (!mk) return 0;
        const r = await (await caches.open(mk)).match('https://bundle-zipper.local/__meta__');
        return r ? Object.keys((await r.json()).installed || {}).length : 0;
    });
}

async function waitInstalled(page, n, timeout) {
    const end = Date.now() + (timeout || 180000);
    let c = 0;
    while (Date.now() < end) {
        c = await installedCount(page);
        if (c >= n) return c;
        await page.waitForTimeout(300);
    }
    return c;
}

async function waitEngine(page, timeout) {
    const end = Date.now() + (timeout || 120000);
    while (Date.now() < end) {
        const st = await page.evaluate(() => ({
            cc: typeof window.cc !== 'undefined',
            fail: !!document.getElementById('bz-startup-failure'),
        }));
        if (st.cc || st.fail) return st;
        await page.waitForTimeout(300);
    }
    return { cc: false, fail: false, timeout: true };
}

(async () => {
    const server = await startServer();
    const pngs = collectPngs(800);

    // ---------- Group 7：引擎脚本首次失败自动重试（独立 profile） ----------
    console.log('[G7] 引擎脚本首次请求失败 → 自动重试');
    {
        const ctx = await openCtx(PROFILE_RETRY);
        let scriptHits = [];
        await ctx.route('**/src/polyfills.bundle*.js', (route) => {
            scriptHits.push(route.request().url());
            if (scriptHits.length === 1) return route.abort('failed');
            return route.continue();
        });
        const page = await ctx.newPage();
        const logs = [];
        page.on('console', (m) => logs.push(m.text()));
        await page.goto(BASE + '/index.html', { waitUntil: 'load', timeout: 90000 });
        const st = await waitEngine(page, 150000);
        ok('G7.1 出现重试日志', logs.some((t) => t.indexOf('engine script retry once') >= 0), 'hit=' + scriptHits.length);
        ok('G7.2 重试后引擎正常启动', st.cc && !st.fail, 'cc=' + st.cc + ' fail=' + st.fail);
        await ctx.close();
    }

    // ---------- 主 profile：冷启 / 持久化 ----------
    const ctx = await openCtx(PROFILE);
    const page = await ctx.newPage();
    const errs = [];
    let muteErrs = false;
    const NOISE = /app\.adjust\.com|ERR_INTERNET_DISCONNECTED|status of 400|status of 404|net::ERR_FAILED|net::ERR_ABORTED|Failed to fetch dynamically imported module|FingerprintJS|integrity/i;
    page.on('console', (m) => {
        if (m.type() === 'error' && !muteErrs && !NOISE.test(m.text())) errs.push(m.text().slice(0, 200));
    });
    page.on('pageerror', (e) => {
        const t = String(e);
        if (!muteErrs && !NOISE.test(t)) errs.push('pageerror:' + t.slice(0, 200));
    });

    console.log('\n[G1] 冷启与"大退再进入"');
    const zipHits = () => Object.keys(hits).filter((k) => /^\/assets\/[^/]+\.zip$/.test(k)).reduce((a, k) => a + hits[k], 0);
    const t0 = Date.now();
    const boot = await page.goto(BASE + '/index.html', { waitUntil: 'load', timeout: 90000 });
    const n1 = await waitInstalled(page, 3);
    const zip1 = zipHits();
    ok('G1.1 冷启装完 3 个 init 包', n1 >= 3, 'ms=' + (Date.now() - t0) + ' zip=' + zip1);
    const ctrl = await page.evaluate(() => !!navigator.serviceWorker.controller);
    ok('G1.2 确实没有 SW 接管（纯页面拦截）', ctrl === false);
    await waitEngine(page, 120000);

    const beforeReload = zipHits();
    const tReload = Date.now();
    await page.reload({ waitUntil: 'load', timeout: 90000 });
    await waitEngine(page, 120000);
    const zipReload = zipHits() - beforeReload;
    ok('G1.3 页面刷新（模拟大退）不再下载 zip', zipReload === 0, 'zip=' + zipReload + ' ms=' + (Date.now() - tReload));

    // 关掉整个浏览器再开（模拟杀进程）
    await ctx.close();
    const ctx2 = await openCtx(PROFILE, {}, false);
    const page2 = await ctx2.newPage();
    const beforeKill = zipHits();
    const tKill = Date.now();
    await page2.goto(BASE + '/index.html', { waitUntil: 'load', timeout: 90000 });
    const st2 = await waitEngine(page2, 120000);
    const zipKill = zipHits() - beforeKill;
    ok('G1.4 杀进程重进（新浏览器实例）zip 请求 0 次', zipKill === 0, 'zip=' + zipKill + ' ms=' + (Date.now() - tKill) + ' cc=' + st2.cc);
    await ctx2.close();

    // ---------- 以下都在同一个新页面里做拦截行为测试 ----------
    const ctx3 = await openCtx(PROFILE, {}, false);
    const p = await ctx3.newPage();
    const errs3 = [];
    p.on('console', (m) => {
        if (m.type() === 'error' && !muteErrs && !NOISE.test(m.text())) errs3.push(m.text().slice(0, 200));
    });
    p.on('pageerror', (e) => {
        const t = String(e);
        if (!NOISE.test(t)) errs3.push('pageerror:' + t.slice(0, 200));
    });
    await p.goto(BASE + '/index.html', { waitUntil: 'load', timeout: 90000 });
    await waitInstalled(p, 3);
    await waitEngine(p, 120000);

    {
        const tab2 = await ctx3.newPage();
        const b4 = zipHits();
        await tab2.goto(BASE + '/index.html', { waitUntil: 'load', timeout: 90000 });
        const n2 = await waitInstalled(tab2, 3, 60000);
        ok('G1.5 第二个标签页直接用已有缓存启动（zip 0 次）', zipHits() - b4 === 0 && n2 >= 3, 'zip=' + (zipHits() - b4));
        await tab2.close();
    }

    console.log('\n[G2] fetch / XHR 拦截正确性');
    const jsonUrl = '/assets/resources/config.39cfe.json';
    const f1 = await p.evaluate(async (u) => {
        const r = await fetch(u);
        const t = await r.text();
        return { status: r.status, len: t.length, head: t.slice(0, 12) };
    }, jsonUrl);
    ok('G2.1 fetch 命中缓存且内容完整', f1.status === 200 && f1.len > 1000, JSON.stringify(f1).slice(0, 90));

    const beforeConc = hits[jsonUrl] || 0;
    const conc = await p.evaluate(async (u) => {
        const rs = await Promise.all([1, 2, 3, 4, 5, 6].map(() => fetch(u).then((r) => r.text())));
        return { n: rs.length, same: rs.every((t) => t === rs[0]), len: rs[0].length };
    }, jsonUrl);
    const concHits = (hits[jsonUrl] || 0) - beforeConc;
    ok('G2.2 6 个并发同 URL 全部拿到相同内容', conc.n === 6 && conc.same, 'len=' + conc.len);
    ok('G2.3 并发全部走缓存，服务端 0 次请求', concHits === 0, 'hits=' + concHits);

    const xt = await p.evaluate((u) => new Promise((res) => {
        const x = new XMLHttpRequest();
        x.open('GET', u, true);
        x.onload = () => res({ status: x.status, len: (x.responseText || '').length });
        x.onerror = () => res({ status: -1 });
        setTimeout(() => res({ status: -2 }), 15000);
        x.send();
    }), jsonUrl);
    ok('G2.4 XHR(text) 返回 200 且长度一致', xt.status === 200 && xt.len === f1.len, JSON.stringify(xt));

    const png0 = pngs[0];
    const pngSize = fs.statSync(path.join(ROOT, png0)).size;
    const xab = await p.evaluate((u) => new Promise((res) => {
        const x = new XMLHttpRequest();
        x.open('GET', u, true);
        x.responseType = 'arraybuffer';
        x.onload = () => res({ status: x.status, bytes: x.response ? x.response.byteLength : -1 });
        x.onerror = () => res({ status: -1 });
        setTimeout(() => res({ status: -2 }), 15000);
        x.send();
    }), png0);
    ok('G2.5 XHR(arraybuffer) 字节数与磁盘文件一致', xab.status === 200 && xab.bytes === pngSize, 'got=' + xab.bytes + ' want=' + pngSize);

    const twice = await p.evaluate(async (u) => {
        const one = () => new Promise((res) => {
            const x = new XMLHttpRequest();
            x.open('GET', u, true);
            x.responseType = 'arraybuffer';
            x.onload = () => res(x.response ? x.response.byteLength : -1);
            x.onerror = () => res(-1);
            setTimeout(() => res(-2), 15000);
            x.send();
        });
        const snap = () => ({ c: window.__bzBlob.created, r: window.__bzBlob.revoked });
        const a0 = snap();
        await one();
        await new Promise((r) => setTimeout(r, 400));
        const a1 = snap();
        await one();
        await new Promise((r) => setTimeout(r, 400));
        const a2 = snap();
        return { d1c: a1.c - a0.c, d1r: a1.r - a0.r, d2c: a2.c - a1.c, d2r: a2.r - a1.r };
    }, pngs[4]);
    ok('G2.6 XHR 下完即释放（create 与 revoke 同步发生）', twice.d1c >= 1 && twice.d1r >= 1, JSON.stringify(twice));
    ok('G2.7 已释放的 blob 不会残留复用（第二次仍重新创建）', twice.d2c >= 1, 'd2c=' + twice.d2c);

    const ab = await p.evaluate((u) => new Promise((res) => {
        const x = new XMLHttpRequest();
        let fired = false;
        x.open('GET', u, true);
        x.onload = () => { fired = true; };
        x.send();
        x.abort();
        setTimeout(() => res({ fired }), 3000);
    }), pngs[1]);
    ok('G2.8 XHR abort 后不回调 load', ab.fired === false);

    const again = await p.evaluate((u) => new Promise((res) => {
        const x = new XMLHttpRequest();
        x.open('GET', u, true);
        x.responseType = 'arraybuffer';
        x.onload = () => res({ ok: true, bytes: x.response.byteLength });
        x.onerror = () => res({ ok: false });
        setTimeout(() => res({ ok: false, timeout: true }), 15000);
        x.send();
    }), pngs[1]);
    ok('G2.9 取消后立刻重发同一 URL 仍正常', again.ok && again.bytes > 0, JSON.stringify(again));

    console.log('\n[G3] DOM 元素改写（img / script / audio / CSS）');
    const img1 = await p.evaluate(async (u) => {
        const img = new Image();
        const r = await new Promise((res) => {
            img.onload = () => res({ ok: true, w: img.naturalWidth, h: img.naturalHeight });
            img.onerror = () => res({ ok: false });
            setTimeout(() => res({ ok: false, timeout: true }), 15000);
            img.src = u;
        });
        return Object.assign(r, { isBlob: String(img.src).indexOf('blob:') === 0 });
    }, png0);
    ok('G3.1 img.src 改写成 blob', img1.isBlob);
    ok('G3.2 图片正常解码', img1.ok && img1.w > 0, img1.w + 'x' + img1.h);

    const reuse = await p.evaluate(async (u) => {
        const before = window.__bzBlob.created;
        const img = new Image();
        await new Promise((res) => {
            img.onload = res;
            img.onerror = res;
            setTimeout(res, 8000);
            img.src = u;
        });
        return window.__bzBlob.created - before;
    }, png0);
    ok('G3.3 同 URL 第二次加载复用同一个 blob', reuse === 0, 'delta=' + reuse);

    const sc = await p.evaluate((u) => new Promise((res) => {
        const s = document.createElement('script');
        s.src = u;
        s.onload = () => res({ loaded: true, src: String(s.src).slice(0, 5) });
        s.onerror = () => res({ loaded: false, src: String(s.src).slice(0, 5) });
        setTimeout(() => res({ loaded: false, timeout: true }), 15000);
        document.head.appendChild(s);
    }), '/assets/resources/index.39cfe.js');
    ok('G3.4 动态 script 走拦截并成功加载', sc.loaded, 'src=' + sc.src);

    const mp3 = fs.readdirSync(path.join(ROOT, 'assets/resources/native/51')).find((f) => f.endsWith('.mp3'));
    const au = await p.evaluate((u) => new Promise((res) => {
        const a = document.createElement('audio');
        a.preload = 'metadata';
        a.onloadedmetadata = () => res({ ok: true, dur: Math.round(a.duration * 10) / 10, isBlob: String(a.src).indexOf('blob:') === 0 });
        a.onerror = () => res({ ok: false, isBlob: String(a.src).indexOf('blob:') === 0 });
        setTimeout(() => res({ ok: false, timeout: true }), 20000);
        a.src = u;
        document.body.appendChild(a);
        a.load();
    }), '/assets/resources/native/51/' + mp3);
    ok('G3.5 audio.src 改写为 blob 且能读到时长', au.ok && au.isBlob, 'dur=' + au.dur + 's');

    const css = await p.evaluate((u) => new Promise((res) => {
        const st = document.createElement('style');
        st.textContent = '@font-face{font-family:p1;src:url(' + u + ')}';
        document.head.appendChild(st);
        setTimeout(() => res({ txt: st.textContent }), 3000);
    }), pngs[2]);
    ok('G3.6 style 里绝对路径 url() 被改写', css.txt.indexOf('blob:') >= 0 && css.txt.indexOf(pngs[2]) < 0, css.txt.slice(0, 70));

    const cssRel = await p.evaluate((u) => new Promise((res) => {
        const st = document.createElement('style');
        st.textContent = '@font-face{font-family:p2;src:url(.' + u + ')}';
        document.head.appendChild(st);
        setTimeout(() => res({ txt: st.textContent }), 3000);
    }), pngs[3]);
    ok('G3.7 style 里相对路径 url() 也能改写', cssRel.txt.indexOf('blob:') >= 0, cssRel.txt.slice(0, 70));

    console.log('\n[G4] 断网');
    muteErrs = true;
    await ctx3.setOffline(true);
    const offCached = await p.evaluate(async (u) => {
        const r = await fetch(u, { cache: 'no-store' }).catch((e) => ({ err: String(e) }));
        return r.err ? { err: r.err } : { status: r.status, len: (await r.text()).length };
    }, jsonUrl);
    ok('G4.1 断网时已缓存资源仍返回 200', offCached.status === 200, JSON.stringify(offCached).slice(0, 80));

    const offImg = await p.evaluate((u) => new Promise((res) => {
        const img = new Image();
        img.onload = () => res({ ok: true, w: img.naturalWidth });
        img.onerror = () => res({ ok: false });
        setTimeout(() => res({ ok: false, timeout: true }), 10000);
        img.src = u;
    }), png0);
    ok('G4.2 断网时新 img 仍能显示已缓存图片', offImg.ok && offImg.w > 0, JSON.stringify(offImg));

    const offMiss = await p.evaluate(async () => {
        try {
            const r = await fetch('/assets/resources/__not_exist__.json', { cache: 'no-store' });
            return { status: r.status };
        } catch (e) {
            return { threw: String(e).slice(0, 60) };
        }
    });
    ok('G4.3 断网取未缓存资源：明确失败而不是挂死', offMiss.status >= 400 || !!offMiss.threw, JSON.stringify(offMiss));

    const alive = await p.evaluate(() => ({ cc: typeof window.cc !== 'undefined', body: !!document.body }));
    ok('G4.4 断网期间页面存活', alive.cc && alive.body);
    await ctx3.setOffline(false);
    muteErrs = false;

    console.log('\n[G5] blob 生命周期（反复切场景的内存）');
    const batch = async (arr) => p.evaluate(async (list) => {
        const t0 = window.__bzBlob.created;
        const tR = window.__bzBlob.revoked;
        let loaded = 0;
        for (const u of list) {
            const img = new Image();
            const okk = await new Promise((res) => {
                img.onload = () => res(true);
                img.onerror = () => res(false);
                setTimeout(() => res(false), 8000);
                img.src = u;
            });
            if (okk) loaded++;
        }
        return { loaded, created: window.__bzBlob.created - t0, revoked: window.__bzBlob.revoked - tR, live: window.__bzBlob.created - window.__bzBlob.revoked };
    }, arr);
    const r1 = await batch(pngs.slice(10, 390));
    ok('G5.1 第一轮 380 张全部加载', r1.loaded >= 378, 'loaded=' + r1.loaded + ' created=' + r1.created);
    console.log('  ...等待 65s 让第一批进入可淘汰窗口');
    await p.waitForTimeout(65000);
    const r2 = await batch(pngs.slice(390, 770));
    ok('G5.2 第二轮 380 张全部加载', r2.loaded >= 378, 'loaded=' + r2.loaded);
    ok('G5.3 旧 blob 被回收', r2.revoked > 0, 'revoked=' + r2.revoked);
    ok('G5.4 常驻 blob 受控（≤640）', r2.live <= 640, 'live=' + r2.live);
    const mem = await p.evaluate(() => (performance.memory ? Math.round(performance.memory.usedJSHeapSize / 1048576) : -1));
    ok('G5.5 JS heap 未失控', mem < 300, 'heap=' + mem + 'MB');
    ok('G5.6 全程无 console error', errs3.length === 0, errs3.slice(0, 2).join(' | '));
    await ctx3.close();

    // ---------- Group 6：弱网冷启（独立 profile） ----------
    console.log('\n[G6] 弱网 20Mbps / RTT 200ms 冷启');
    {
        const ctxSlow = await openCtx(PROFILE_SLOW);
        const pageSlow = await ctxSlow.newPage();
        const cdp = await ctxSlow.newCDPSession(pageSlow);
        await cdp.send('Network.enable');
        await cdp.send('Network.emulateNetworkConditions', {
            offline: false,
            latency: 200,
            downloadThroughput: (20 * 1024 * 1024) / 8,
            uploadThroughput: (5 * 1024 * 1024) / 8,
        });
        const before = zipHits();
        const tSlow = Date.now();
        await pageSlow.goto(BASE + '/index.html', { waitUntil: 'load', timeout: 180000 });
        const n = await waitInstalled(pageSlow, 3, 300000);
        const cost = Math.round((Date.now() - tSlow) / 1000);
        const zips = zipHits() - before;
        ok('G6.1 弱网下仍装完 3 包', n >= 3, cost + 's zip=' + zips);
        const stSlow = await waitEngine(pageSlow, 180000);
        ok('G6.2 弱网下引擎最终启动', stSlow.cc, 'cc=' + stSlow.cc);
        await ctxSlow.close();
    }

    // ---------- Group 8：装完但登记丢失 → 重进自动续装（页面模式） ----------
    console.log('\n[G8] 登记丢失后重进：清空残留后全量重下（不再做条目级续装）');
    {
        const ctxR = await openCtx(PROFILE_RESUME);
        const pr = await ctxR.newPage();
        const logsR = [];
        pr.on('console', (m) => logsR.push(m.text()));
        await pr.goto(BASE + '/index.html', { waitUntil: 'load', timeout: 90000 });
        await waitInstalled(pr, 3);
        await pr.evaluate(async () => {
            const ks = await caches.keys();
            const mk = ks.find((k) => k.indexOf('_meta_') >= 0);
            const c = await caches.open(mk);
            const r = await c.match('https://bundle-zipper.local/__meta__');
            const j = await r.json();
            j.installed = {};
            await c.put('https://bundle-zipper.local/__meta__', new Response(JSON.stringify(j), { headers: { 'content-type': 'application/json' } }));
        });
        const b8 = zipHits();
        const t8 = Date.now();
        await pr.reload({ waitUntil: 'load', timeout: 90000 });
        const n8 = await waitInstalled(pr, 3, 180000);
        const cost8 = Date.now() - t8;
        ok('G8.1 重进会重新拉 zip', zipHits() - b8 >= 3, 'zip=' + (zipHits() - b8));
        ok(
            'G8.2 残留被清空（discard partial install）',
            logsR.some((t) => t.indexOf('discard partial install') >= 0),
        );
        ok('G8.2b 不再出现旧的续装日志', !logsR.some((t) => t.indexOf('resume interrupted install') >= 0));
        ok('G8.3 状态重新补齐', n8 >= 3, 'ms=' + cost8);
        await ctxR.close();
    }

    server.close();
    [PROFILE, PROFILE_SLOW, PROFILE_RETRY, PROFILE_RESUME].forEach((d) => fs.rmSync(d, { recursive: true, force: true }));

    console.log('\n' + pass + ' passed, ' + fail + ' failed');
    console.log('服务端 404 次数：' + server404.length + (server404.length ? ' -> ' + server404.slice(0, 5).join(', ') : ''));
    process.exit(fail === 0 ? 0 : 1);
})().catch((e) => {
    console.error('CRASH', e);
    process.exit(2);
});