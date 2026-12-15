/**
 * Service Worker：仅拦截 Bundle 资源请求
 *
 * 明细日志：页面地址带 ?bzdebug=1 时输出（与页面拦截相同风格）。
 * SW 自身 location 是 sw.js，因此还会检查受控页面 URL，并把日志 postMessage 到页面控制台。
 */
(function (global) {
    let knownBundles = {};
    let initBundleList = [];
    let swVersion = '';
    /** Shell 清单：启动期文件，cache-first 常驻 */
    let shellEntries = [];
    const SHELL_CACHE = '__bz_shell__';
    /** @type {boolean|null} */
    let debugFlagCache = null;
    let debugFlagCacheAt = 0;
    let debugFlagCacheKey = '';

    function api() {
        if (!global.WebBundleZipper) {
            global.WebBundleZipper = {};
        }
        return global.WebBundleZipper;
    }

    function R() {
        return api().Runtime || {};
    }

    function S() {
        return api().Storage;
    }

    function log() {
        return R().Logger || console;
    }

    function clientHasBzDebug1(clientUrl) {
        try {
            return /[?&]bzdebug=1(?:&|$)/.test(new URL(clientUrl).search || '');
        } catch (_) {
            return false;
        }
    }

    /**
     * 仅认「页面」地址栏 ?bzdebug=1。
     * 不要看 sw.js 自身 query：注册时若曾带 bzdebug=1 会粘住，导致页面已是 bzdebug=0 仍打 debug。
     */
    async function isSwDebugEnabled() {
        if (!global.clients || !global.clients.matchAll) {
            return false;
        }
        let list;
        try {
            list = await global.clients.matchAll({
                type: 'window',
                includeUncontrolled: true,
            });
        } catch (_) {
            return false;
        }
        let enabled = false;
        const keyParts = [];
        for (let i = 0; i < list.length; i++) {
            const u = list[i].url || '';
            keyParts.push(u);
            if (clientHasBzDebug1(u)) {
                enabled = true;
            }
        }
        const key = keyParts.join('\n');
        const now = Date.now();
        if (debugFlagCache !== null && key === debugFlagCacheKey && now - debugFlagCacheAt < 1000) {
            return debugFlagCache;
        }
        debugFlagCache = enabled;
        debugFlagCacheAt = now;
        debugFlagCacheKey = key;
        return enabled;
    }

    async function swDebugLog() {
        if (!(await isSwDebugEnabled())) {
            return;
        }
        const args = Array.prototype.slice.call(arguments);
        try {
            console.log.apply(console, ['[BundleZipper][debug]'].concat(args));
        } catch (_) {}
        // 同步打到页面控制台（用户通常只看页面 DevTools）
        try {
            if (!global.clients || !global.clients.matchAll) {
                return;
            }
            const list = await global.clients.matchAll({
                type: 'window',
                includeUncontrolled: true,
            });
            for (let i = 0; i < list.length; i++) {
                try {
                    list[i].postMessage({ what: 'bzDebugLog', args: args });
                } catch (_) {}
            }
        } catch (_) {}
    }

    /** 兜底回源可能刷屏：每个 URL 只告警一次，最多记 50 条 */
    const warnedUrls = Object.create(null);
    let warnedCount = 0;
    /**
     * 兜底统计：线上应该恒为 0。非 0 说明有请求没被拦截/没进缓存，
     * 需要按 url 去查是哪个包、哪条路径漏了。
     */
    const fallbackStats = { hits: 0, samples: [] };
    function noteFallback(url) {
        fallbackStats.hits += 1;
        if (fallbackStats.samples.length < 20 && fallbackStats.samples.indexOf(url) < 0) {
            fallbackStats.samples.push(url);
        }
    }
    function warnOnce(url, ...args) {
        if (warnedUrls[url]) {
            return;
        }
        if (warnedCount >= 50) {
            return;
        }
        warnedUrls[url] = true;
        warnedCount += 1;
        log().warn.apply(log(), args);
    }

    async function isBundleInstalled(bundleName) {
        const wanted = knownBundles[bundleName];
        if (!wanted || !S() || !S().hasCompleteBundle) {
            return false;
        }
        return S().hasCompleteBundle(bundleName, wanted);
    }

    async function handleFetch(request) {
        const url = request.url;
        if (!R().shouldInterceptAssetUrl(url, knownBundles)) {
            return fetch(request);
        }
        const bundleName = R().resolveBundleFromUrl(url, knownBundles);
        const version = bundleName ? knownBundles[bundleName] : '';
        const cached = await S().matchUrl(url, {
            cacheName:
                bundleName && version && R().buildCacheName
                    ? R().buildCacheName(bundleName, version)
                    : null,
        });
        if (cached) {
            await swDebugLog('SW intercept cache hit', url);
            return cached;
        }
        const cacheName =
            bundleName && version && R().buildCacheName
                ? R().buildCacheName(bundleName, version)
                : '';
        const installed = bundleName ? await isBundleInstalled(bundleName) : false;
        // 兜底：构建产物里保留了 assets/{bundle}/ 散文件，这里直接回源，
        // 避免"拦截漏掉一个请求"就整页白屏。只有网络也没有时才会真的 404。
        noteFallback(url);
        warnOnce(
            url,
            'SW 缓存未命中，回源散文件（兜底）',
            'bundle=' + (bundleName || ''),
            'version=' + (version || ''),
            'cache=' + cacheName,
            'installed=' + installed,
            'url=' + url,
        );
        try {
            return await fetch(request);
        } catch (err) {
            log().error('SW 兜底回源失败', url, err);
            return new Response('', { status: 504, statusText: 'Gateway Timeout' });
        }
    }

    /**
     * ===== Shell 缓存 =====
     *
     * 目的：把启动期那一批文件（引擎 / src / lib / 根目录 hash 文件 / img）
     * 从"每次启动发请求"变成"第二次启动读磁盘"。
     *
     * 安全前提：
     * - 主体是 hash 名文件，文件名就是内容指纹，同一 URL 不可能对应两份内容，
     *   所以 cache-first 永远不会给出旧内容；
     * - img/ 是固定名，用清单里的 md5 拼进缓存 key（?bzmd5=xxx），
     *   清单变了 key 就变，等价于按内容校验；
     * - 淘汰按清单收敛：缓存里不在清单内的条目全部删除，不会无限膨胀；
     * - 写入失败（配额满）只记日志，绝不影响页面加载。
     */
    function buildShellIndex(shell) {
        if (!Array.isArray(shell)) {
            return [];
        }
        const out = [];
        for (let i = 0; i < shell.length; i++) {
            const e = shell[i];
            if (!e || typeof e.p !== 'string' || !e.p) {
                continue;
            }
            out.push({ p: e.p.replace(/^\.?\//, ''), m: String(e.m || ''), i: !!e.i });
        }
        return out;
    }

    /**
     * 按路径后缀匹配清单项；hash 名唯一，后缀匹配不受部署前缀（v47/v48、CDN 域名）影响。
     *
     * 必须排除 bundle 内的资源：清单里有 `img/logo.png`，而
     * `/assets/main/img/logo.png` 同样以 `/img/logo.png` 结尾 —— 只做后缀匹配
     * 会把它当成根目录那张图返回：页面不报错、也不白屏，但显示的是错误内容，
     * 属于最难排查的一类问题。
     *
     * 判据：去掉后缀后剩下的前缀里只要出现 `/assets/`，就说明这是 bundle 内资源。
     * shell 文件都在部署根（cocos-js/、src/、lib/、img/、根目录 hash 文件），
     * 前缀只会是部署目录本身，不含 `/assets/`。
     */
    function shellMatchPath(pathname) {
        if (!pathname) {
            return null;
        }
        for (let i = 0; i < shellEntries.length; i++) {
            const e = shellEntries[i];
            const tail = '/' + e.p;
            if (pathname.length < tail.length) {
                continue;
            }
            if (pathname.substring(pathname.length - tail.length) !== tail) {
                continue;
            }
            const prefix = pathname.substring(0, pathname.length - tail.length);
            if (prefix.indexOf('/assets/') >= 0) {
                continue;
            }
            return e;
        }
        return null;
    }

    /**
     * 缓存 key：用合成域名 + 清单里的相对路径，**故意丢掉部署前缀**。
     *
     * 为什么：部署目录是按版本号分层的（app2/h5/v47、v48 …），如果 key 里带前缀，
     * 每次发版所有 shell 文件都会换 URL，缓存等于白存，还得重下 6~7MB。
     * 相对路径 + 内容 hash 名才是稳定的身份：
     * - hash 名文件：同名 ⇒ 同内容，直接用相对路径做 key；
     * - 固定名文件（img/、*.bin）：把清单 md5 编进 key，内容变了 key 就变。
     */
    const SHELL_KEY_BASE = 'https://bz-shell.local/';

    function shellCacheKey(entry) {
        return entry.i
            ? SHELL_KEY_BASE + entry.p
            : SHELL_KEY_BASE + entry.p + '?bzmd5=' + entry.m;
    }

    async function handleShell(request) {
        if (!shellEntries.length || typeof caches === 'undefined') {
            return fetch(request);
        }
        let pathname = '';
        try {
            pathname = new URL(request.url).pathname;
        } catch (_) {
            return fetch(request);
        }
        const entry = shellMatchPath(pathname);
        const key = entry ? shellCacheKey(entry) : '';
        if (!entry || !key) {
            return fetch(request);
        }

        let cache = null;
        try {
            cache = await caches.open(SHELL_CACHE);
        } catch (_) {
            cache = null;
        }
        if (cache) {
            try {
                const hit = await cache.match(key);
                if (hit) {
                    await swDebugLog('SW shell cache hit', entry.p);
                    return hit;
                }
            } catch (_) {}
        }

        let resp;
        try {
            resp = await fetch(request);
        } catch (err) {
            log().error('SW shell fetch failed', entry.p, err);
            if (cache) {
                try {
                    const stale = await cache.match(key);
                    if (stale) {
                        return stale;
                    }
                } catch (_) {}
            }
            return new Response('', { status: 504, statusText: 'Gateway Timeout' });
        }

        const cacheable =
            cache && resp && (resp.ok || resp.type === 'opaque') && resp.status !== 206 && !resp.headers.get('content-range');
        if (cacheable) {
            try {
                await cache.put(key, resp.clone());
                await swDebugLog('SW shell cached', entry.p);
            } catch (err) {
                // QuotaExceededError 很常见（Bundle zip 缓存占大头），降级为不缓存
                log().warn('SW shell cache put failed, skip caching', entry.p, err && err.name);
            }
        }
        return resp;
    }

    /** 按当前清单收敛：不在清单内（或 md5 key 已过期）的条目删除 */
    async function pruneShellCache() {
        if (!shellEntries.length || typeof caches === 'undefined') {
            return 0;
        }
        let cache;
        try {
            cache = await caches.open(SHELL_CACHE);
        } catch (_) {
            return 0;
        }
        let keys;
        try {
            keys = await cache.keys();
        } catch (_) {
            return 0;
        }
        let removed = 0;
        for (let i = 0; i < keys.length; i++) {
            const req = keys[i];
            let u;
            try {
                u = new URL(req.url);
            } catch (_) {
                continue;
            }
            const entry = shellMatchPath(u.pathname);
            const expected = entry ? shellCacheKey(entry) : '';
            if (!expected || expected !== req.url) {
                try {
                    await cache.delete(req);
                    removed += 1;
                } catch (_) {}
            }
        }
        if (removed > 0) {
            log().info('SW shell cache pruned', removed + ' stale entries');
        }
        return removed;
    }

    /** 线上自检：BundleZipper 里 postMessage {what:'shellReport'} 可拿到命中情况 */
    async function shellReport() {
        const report = { total: shellEntries.length, immutable: 0, fixed: 0, cached: 0 };
        for (let i = 0; i < shellEntries.length; i++) {
            if (shellEntries[i].i) {
                report.immutable += 1;
            } else {
                report.fixed += 1;
            }
        }
        if (typeof caches === 'undefined' || !shellEntries.length) {
            return report;
        }
        try {
            const cache = await caches.open(SHELL_CACHE);
            const keys = await cache.keys();
            for (let i = 0; i < keys.length; i++) {
                let u;
                try {
                    u = new URL(keys[i].url);
                } catch (_) {
                    continue;
                }
                const entry = shellMatchPath(u.pathname);
                if (entry && shellCacheKey(entry) === keys[i].url) {
                    report.cached += 1;
                }
            }
        } catch (_) {}
        return report;
    }

    function init(options) {
        options = options || {};
        swVersion = global.BUNDLE_ZIPPER_SW_VERSION || options.swVersion || '';
        knownBundles = options.knownBundles || {};
        initBundleList = options.initBundles || [];
        shellEntries = buildShellIndex(options.shell);

        global.addEventListener('install', function (event) {
            // 不在这里自动 skipWaiting。
            //
            // 原因：skipWaiting 一旦生效，旧 SW 立刻变 redundant 被终止，
            // 正开着的老页面会短暂失去 controller —— 后续按需加载的玩法包
            // 请求不再被拦截，会去回源「新版本」的散文件，和内存里的旧引擎混用。
            // 由页面在「即将 reload」时发 skipWaiting，才没有这个空窗。
            event.waitUntil(Promise.resolve());
        });

        global.addEventListener('activate', function (event) {
            event.waitUntil(
                (async function () {
                    // 不 claim。已打开的页面继续用旧 SW，直到自己刷新。
                    await S().resolvePersistent();
                    debugFlagCache = null;
                    // 新清单激活后立刻收敛 shell 缓存，避免历史版本堆积占配额
                    try {
                        await pruneShellCache();
                    } catch (err) {
                        log().warn('SW shell prune failed', err);
                    }
                    log().info('SW activate', swVersion);
                })(),
            );
        });

        global.addEventListener('fetch', function (event) {
            const request = event.request;
            if (request.method !== 'GET') {
                return;
            }
            // 顺序很重要：先判 bundle 资源，再判 shell。
            // 反过来（旧顺序）会让 `/assets/{bundle}/img/logo.png` 这类路径
            // 先被 shell 的后缀匹配抓走，返回根目录的同名文件。
            // shellMatchPath 内部已经排除了 /assets/ 前缀，这里是第二道保险。
            if (R().shouldInterceptAssetUrl(request.url, knownBundles)) {
                event.respondWith(handleFetch(request));
                return;
            }
            if (shellEntries.length) {
                let shellHit = null;
                try {
                    shellHit = shellMatchPath(new URL(request.url).pathname);
                } catch (_) {
                    shellHit = null;
                }
                if (shellHit) {
                    event.respondWith(handleShell(request));
                }
            }
        });

        global.addEventListener('message', function (event) {
            const data = event.data || {};
            const client = event.source;
            if (!client) {
                return;
            }
            event.waitUntil(
                (async function () {
                    if (data.what === 'skipWaiting') {
                        await global.skipWaiting();
                        return;
                    }
                    if (data.what === 'getSwVersion') {
                        client.postMessage({ what: 'swVersion', id: data.id, version: swVersion });
                        return;
                    }
                    if (data.what === 'getKnownBundles') {
                        client.postMessage({
                            what: 'knownBundles',
                            id: data.id,
                            bundles: knownBundles,
                            fp: R().fingerprintBundles
                                ? R().fingerprintBundles(knownBundles)
                                : '',
                        });
                        return;
                    }
                    if (data.what === 'fallbackReport') {
                        client.postMessage({
                            what: 'fallbackReport',
                            id: data.id,
                            hits: fallbackStats.hits,
                            samples: fallbackStats.samples.slice(),
                        });
                        return;
                    }
                    if (data.what === 'purgeStale') {
                        // 只用 SW 内嵌 knownBundles，忽略客户端传入（防 {} 清空全部缓存）
                        const purged = await S().purgeStaleVersions(knownBundles);
                        client.postMessage({ what: 'purgeStaleDone', id: data.id, purged: purged });
                        return;
                    }
                    if (data.what === 'shellReport') {
                        const report = await shellReport();
                        client.postMessage({ what: 'shellReport', id: data.id, report: report });
                    }
                })(),
            );
        });

        log().info('SW init', 'swVersion=', swVersion, 'bundles=', Object.keys(knownBundles).length);
    }

    api().SW = {
        init: init,
        fallbackReport: function () {
            return { hits: fallbackStats.hits, samples: fallbackStats.samples.slice() };
        },
        shellReport: shellReport,
        /**
         * 仅供 runtime.selftest.js 断言。
         * shellMatchPath 是"错了也不报错、只返回错内容"的函数，必须能被单测覆盖。
         */
        _test: {
            shellMatchPath: shellMatchPath,
            setShellEntries: function (list) {
                shellEntries = Array.isArray(list) ? list.slice() : [];
            },
            getShellEntries: function () {
                return shellEntries.slice();
            },
        },
    };
})(self);
