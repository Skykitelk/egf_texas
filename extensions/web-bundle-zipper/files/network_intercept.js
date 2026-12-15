/**
 * 页面网络拦截：无 SW 时等价于 SW fetch 拦截
 *
 * 对齐本地 Cocos Creator 3.8.5 asset-manager / pal-audio：
 * - download-file.ts      → XMLHttpRequest（json/text/bin/astc/.cconb 等）
 * - download-dom-image.ts → new Image(); img.src = url
 *   （asset-manager.allowImageBitmap 默认 false，图片主路径是 DOM Image，而非 XHR blob）
 * - download-script.ts    → script.src = url（bundle index.*.js）；先赋 src 再绑 load/error
 * - pal/audio/web/player-dom.ts → HTMLAudioElement.src
 * - pal/audio/web/player-web.ts → XMLHttpRequest
 * - allowImageBitmap=true 时图片走 XHR blob → 已由 XHR 拦截覆盖
 * - 2d/utils/font-loader.ts → <style> @font-face { src:url(...) }（.ttf/.woff/.eot/.otf/.ttc/.svg/.font）
 * - video/video-downloader.ts → XMLHttpRequest
 * - video/video-player-impl-web.ts → HTMLSourceElement.src
 *
 * 仅拦截已识别 Bundle 资源；回写仅当 Bundle 已安装
 */
(function (global) {
    let deferToSw = false;
    let originalFetch = null;
    let xhrOpen = null;
    let xhrSend = null;
    let xhrAbort = null;
    let xhrSetRequestHeader = null;
    let xhrOverrideMimeType = null;

    /** @type {Record<string, Promise<Response>>} */
    const inflightByUrl = Object.create(null);
    /** 同源资源 blob: URL 复用。Image/Audio 永不 revoke（仍被引擎引用）；仅 Script 走 LRU */
    /** @type {Record<string, string>} */
    const objectUrlByAsset = Object.create(null);
    /** @type {string[]} */
    const scriptUrlOrder = [];
    const SCRIPT_URL_LIMIT = 80;

    /**
     * 图片/音频的 blob URL 也要有上限。
     *
     * 以前只对 Script 做 LRU，Image/Audio 永不回收（担心引擎还持有元素）。
     * 代价是页面模式下每加载一张图就永久留一份 Blob：一局游戏反复切场景、
     * 加载几百上千张图，内存只增不减，iOS WebView 上会直接 OOM 被杀。
     * 现在加上限 + 空闲窗口：超过 600 条或 160 MB 才动手，且只淘汰 60 秒内
     * 没被再次使用的，正常一屏根本碰不到；真被淘汰了也只是下次重建一次 blob。
     */
    const IMAGE_URL_LIMIT = 600;
    const IMAGE_URL_BUDGET_BYTES = 160 * 1024 * 1024;
    const IMAGE_URL_MIN_IDLE_MS = 60000;
    const imageUrlOrder = [];
    /** @type {Record<string, {bytes:number, at:number}>} */
    const imageUrlMeta = Object.create(null);
    let imageUrlBytes = 0;

    function touchImageUrl(key) {
        if (!imageUrlMeta[key]) {
            return;
        }
        imageUrlMeta[key].at = Date.now();
        const idx = imageUrlOrder.indexOf(key);
        if (idx >= 0) {
            imageUrlOrder.splice(idx, 1);
        }
        imageUrlOrder.push(key);
    }

    function dropImageUrlEntry(key) {
        const url = objectUrlByAsset[key];
        const meta = imageUrlMeta[key];
        delete objectUrlByAsset[key];
        delete imageUrlMeta[key];
        const idx = imageUrlOrder.indexOf(key);
        if (idx >= 0) {
            imageUrlOrder.splice(idx, 1);
        }
        if (meta) {
            imageUrlBytes -= meta.bytes || 0;
        }
        if (url) {
            try {
                URL.revokeObjectURL(url);
            } catch (_) {}
        }
    }

    function evictImageUrls(keepKey) {
        if (imageUrlOrder.length <= IMAGE_URL_LIMIT && imageUrlBytes <= IMAGE_URL_BUDGET_BYTES) {
            return;
        }
        const now = Date.now();
        // 从最久未使用的开始，跳过刚用过的；一轮最多清 200 个，避免单次卡顿
        let guard = 0;
        while (
            (imageUrlOrder.length > IMAGE_URL_LIMIT || imageUrlBytes > IMAGE_URL_BUDGET_BYTES) &&
            guard < 200
        ) {
            guard += 1;
            let victim = null;
            for (let i = 0; i < imageUrlOrder.length; i++) {
                const k = imageUrlOrder[i];
                if (k === keepKey) {
                    continue;
                }
                const meta = imageUrlMeta[k];
                if (meta && now - meta.at < IMAGE_URL_MIN_IDLE_MS) {
                    continue;
                }
                victim = k;
                break;
            }
            if (!victim) {
                break;
            }
            dropImageUrlEntry(victim);
        }
    }

    function isScriptElement(element) {
        return !!(
            element &&
            (element.tagName === 'SCRIPT' ||
                (global.HTMLScriptElement && element instanceof global.HTMLScriptElement))
        );
    }

    function rememberObjectUrl(key, blobUrl, canRevoke, bytes) {
        if (objectUrlByAsset[key]) {
            if (canRevoke) {
                const idx = scriptUrlOrder.indexOf(key);
                if (idx >= 0) {
                    scriptUrlOrder.splice(idx, 1);
                }
                scriptUrlOrder.push(key);
            } else {
                touchImageUrl(key);
            }
            return objectUrlByAsset[key];
        }
        objectUrlByAsset[key] = blobUrl;
        if (!canRevoke) {
            imageUrlMeta[key] = { bytes: Number(bytes) || 0, at: Date.now() };
            imageUrlOrder.push(key);
            imageUrlBytes += Number(bytes) || 0;
            evictImageUrls(key);
            return blobUrl;
        }
        scriptUrlOrder.push(key);
        while (scriptUrlOrder.length > SCRIPT_URL_LIMIT) {
            const oldKey = scriptUrlOrder.shift();
            if (!oldKey || oldKey === key) {
                continue;
            }
            const oldUrl = objectUrlByAsset[oldKey];
            delete objectUrlByAsset[oldKey];
            if (oldUrl) {
                try {
                    URL.revokeObjectURL(oldUrl);
                } catch (_) {}
            }
        }
        return blobUrl;
    }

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

    function getAllBundles() {
        return api().allBundles || {};
    }

    function getInitBundles() {
        const list = api().initBundles;
        return Array.isArray(list) ? list : [];
    }

    /**
     * 规范化拦截用 URL：绝对化、去 hash、去掉引擎编辑器防缓存 _t
     *（utilities.urlAppendTimestamp 仅编辑器预览会加）
     */
    function canonicalizeUrl(url) {
        try {
            const u = new URL(String(url), global.location.href);
            u.hash = '';
            if (u.searchParams && u.searchParams.has('_t')) {
                u.searchParams.delete('_t');
            }
            // 清理空 search
            if (u.search === '?') {
                u.search = '';
            }
            return u.href;
        } catch (_) {
            return String(url || '');
        }
    }

    function assetKeyForUrl(url) {
        let path = '';
        if (R().toStableCachePath) {
            path = R().toStableCachePath(url) || '';
        }
        if (!path) {
            path = canonicalizeUrl(url);
        }
        const bundles = getAllBundles();
        const bundleName = R().resolveBundleFromUrl ? R().resolveBundleFromUrl(url, bundles) : '';
        const version = bundleName && bundles[bundleName] ? bundles[bundleName] : '';
        return version ? path + '@' + version : path;
    }

    function shouldSkipUrl(url) {
        if (url == null || url === '') {
            return true;
        }
        const s = String(url);
        if (/^(blob:|data:|javascript:|about:)/i.test(s)) {
            return true;
        }
        return false;
    }

    function failElementLoad(element) {
        try {
            element.dispatchEvent(new Event('error'));
        } catch (_) {}
    }

    function dropBundleUrls(bundleName) {
        const marker = '/assets/' + bundleName + '/';
        const keys = Object.keys(objectUrlByAsset);
        for (let i = 0; i < keys.length; i++) {
            if (keys[i].indexOf(marker) < 0) {
                continue;
            }
            const blobUrl = objectUrlByAsset[keys[i]];
            const trackedImage = !!imageUrlMeta[keys[i]];
            dropImageUrlEntry(keys[i]);
            const idx = scriptUrlOrder.indexOf(keys[i]);
            if (idx >= 0) {
                scriptUrlOrder.splice(idx, 1);
            }
            if (blobUrl && !trackedImage) {
                try {
                    URL.revokeObjectURL(blobUrl);
                } catch (_) {}
            }
        }
    }

    async function handleRequestInner(url, doNetwork) {
        const bundles = getAllBundles();
        if (!R().shouldInterceptAssetUrl(url, bundles)) {
            return doNetwork();
        }
        const bundleName = R().resolveBundleFromUrl(url, bundles);
        const version = bundleName ? bundles[bundleName] : '';
        const cached = await S().matchUrl(url, {
            cacheName:
                bundleName && version && R().buildCacheName
                    ? R().buildCacheName(bundleName, version)
                    : null,
        });
        if (cached) {
            log().debug('page intercept cache hit', url);
            return cached;
        }
        const cacheName =
            bundleName && version && R().buildCacheName
                ? R().buildCacheName(bundleName, version)
                : '';
        // 兜底：产物里保留了 assets/{bundle}/ 散文件，缓存没命中就回源，
        // 页面模式下拦截不可能做到 100%（还有 canvas、WebAudio、动态 import 等路径）。
        noteFallback(url);
        warnOnce(
            url,
            '页面拦截未命中，回源散文件（兜底）',
            'bundle=' + (bundleName || ''),
            'version=' + (version || ''),
            'cache=' + cacheName,
            'url=' + url,
        );
        try {
            return await doNetwork();
        } catch (err) {
            log().error('页面拦截兜底回源失败', url, err);
            return new Response('', { status: 504, statusText: 'Gateway Timeout' });
        }
    }

    /**
     * 同 URL 并发合并：先把 Response 固化为可多次 materialize 的快照，
     * 避免第一个消费者读 body 后其它 waiter clone 失败。
     */
    /** 兜底回源可能刷屏：每个 URL 只告警一次，最多记 50 条 */
    const warnedUrls = Object.create(null);
    let warnedCount = 0;
    /** 兜底统计：线上应该恒为 0，非 0 就说明拦截漏了哪条路径 */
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

    function handleRequest(url, doNetwork) {
        const key = canonicalizeUrl(url);
        const existing = inflightByUrl[key];
        if (existing) {
            existing.consumers += 1;
            return existing.promise.then(materializeResponseSnapshot);
        }

        const entry = { consumers: 1, promise: null };
        entry.promise = Promise.resolve()
            .then(function () {
                return handleRequestInner(key, doNetwork);
            })
            .then(
                function (resp) {
                    delete inflightByUrl[key];
                    // 只有一个消费者：直接把 Response 交出去，不读 body 也不复制。
                    // 每个资源都 snapshot 一次会让峰值内存翻倍（大 mp3 / bundle js 上很明显）。
                    if (entry.consumers <= 1) {
                        return { __direct: true, response: resp };
                    }
                    return snapshotResponse(resp);
                },
                function (err) {
                    delete inflightByUrl[key];
                    throw err;
                },
            );
        inflightByUrl[key] = entry;
        return entry.promise.then(function (snap) {
            return snap && snap.__direct ? snap.response : materializeResponseSnapshot(snap);
        });
    }

    async function snapshotResponse(resp) {
        if (!resp) {
            return null;
        }
        const headerPairs = [];
        try {
            if (resp.headers && resp.headers.forEach) {
                resp.headers.forEach(function (value, name) {
                    headerPairs.push([name, value]);
                });
            }
        } catch (_) {}
        let body = null;
        try {
            body = await resp.arrayBuffer();
        } catch (err) {
            log().warn('snapshotResponse read body failed', err);
            throw err;
        }
        return {
            status: resp.status,
            statusText: resp.statusText || '',
            ok: !!resp.ok,
            headers: headerPairs,
            body: body,
        };
    }

    function materializeResponseSnapshot(snap) {
        if (!snap) {
            return null;
        }
        const headers = new Headers();
        const pairs = snap.headers || [];
        for (let i = 0; i < pairs.length; i++) {
            try {
                headers.append(pairs[i][0], pairs[i][1]);
            } catch (_) {}
        }
        // 每次拷贝一份 body，避免多消费者共享同一 ArrayBuffer
        const bodyCopy =
            snap.body && snap.body.byteLength >= 0
                ? snap.body.slice(0)
                : snap.body;
        // status 0（opaque/网络失败）不能用 ||200，否则会把失败变成成功
        let status = Number(snap.status);
        if (!Number.isFinite(status) || status < 200 || status > 599) {
            status = 502;
        }
        return new Response(bodyCopy, {
            status: status,
            statusText: snap.statusText || (status === 502 ? 'Bad Gateway' : ''),
            headers: headers,
        });
    }

    function networkFetch(url, init) {
        const timeoutMs = 60000;
        const fetchFn = originalFetch
            ? originalFetch
            : typeof fetch === 'function'
              ? fetch.bind(global)
              : null;
        if (!fetchFn) {
            return Promise.reject(new Error('fetch unavailable'));
        }
        if (typeof AbortController !== 'undefined') {
            const ctrl = new AbortController();
            const timer = setTimeout(function () {
                try {
                    ctrl.abort();
                } catch (_) {}
            }, timeoutMs);
            const opts = Object.assign({}, init || {}, { signal: ctrl.signal });
            return fetchFn(url, opts).then(
                function (resp) {
                    clearTimeout(timer);
                    return resp;
                },
                function (err) {
                    clearTimeout(timer);
                    throw err;
                },
            );
        }
        return new Promise(function (resolve, reject) {
            let done = false;
            const timer = setTimeout(function () {
                if (done) {
                    return;
                }
                done = true;
                reject(new Error('networkFetch timeout after ' + timeoutMs + 'ms'));
            }, timeoutMs);
            fetchFn(url, init || {}).then(
                function (resp) {
                    if (done) {
                        return;
                    }
                    done = true;
                    clearTimeout(timer);
                    resolve(resp);
                },
                function (err) {
                    if (done) {
                        return;
                    }
                    done = true;
                    clearTimeout(timer);
                    reject(err);
                },
            );
        });
    }

    function ensureBlobMime(blob, element) {
        if (!blob) {
            return blob;
        }
        if (!isScriptElement(element)) {
            return blob;
        }
        const type = String(blob.type || '').toLowerCase();
        if (
            type &&
            type !== 'application/octet-stream' &&
            type.indexOf('javascript') >= 0
        ) {
            return blob;
        }
        // download-script 需要可执行脚本 MIME，否则部分浏览器拒绝跑 blob: script
        return blob.arrayBuffer().then(function (buf) {
            return new Blob([buf], { type: 'text/javascript' });
        });
    }

    function objectUrlFromResponse(response, url, element) {
        const key = assetKeyForUrl(url);
        if (objectUrlByAsset[key]) {
            if (!isScriptElement(element)) {
                touchImageUrl(key);
            }
            return Promise.resolve(objectUrlByAsset[key]);
        }
        const canRevoke = isScriptElement(element);
        return response.blob().then(function (blob) {
            return Promise.resolve(ensureBlobMime(blob, element)).then(function (finalBlob) {
                if (objectUrlByAsset[key]) {
                    return objectUrlByAsset[key];
                }
                const blobUrl = URL.createObjectURL(finalBlob);
                return rememberObjectUrl(key, blobUrl, canRevoke, finalBlob.size);
            });
        });
    }

    /**
     * 将 DOM 资源 src 改写为缓存 blob URL（Image / Script / Audio）
     * 注意：3.8.5 download-script 在绑 load 前就赋 src；我们异步改写，
     * 监听器会在真正触发 load 前注册完毕。
     */
    function rewriteDomSrc(element, url, nativeSetter) {
        if (deferToSw || shouldSkipUrl(url)) {
            nativeSetter.call(element, url);
            return;
        }
        const bundles = getAllBundles();
        if (!R().shouldInterceptAssetUrl(url, bundles)) {
            nativeSetter.call(element, url);
            return;
        }

        const absUrl = canonicalizeUrl(url);
        const key = assetKeyForUrl(absUrl);
        if (objectUrlByAsset[key]) {
            if (!isScriptElement(element)) {
                touchImageUrl(key);
            }
            nativeSetter.call(element, objectUrlByAsset[key]);
            return;
        }

        handleRequest(absUrl, function () {
            return networkFetch(absUrl);
        })
            .then(function (response) {
                if (!response || !response.ok) {
                    throw new Error('dom src fetch failed');
                }
                return objectUrlFromResponse(response, absUrl, element);
            })
            .then(function (blobUrl) {
                nativeSetter.call(element, blobUrl);
            })
            .catch(function (err) {
                log().warn('dom src intercept failed', url, err);
                failElementLoad(element);
            });
    }

    function findSrcAccessor(proto) {
        let p = proto;
        while (p && p !== Object.prototype) {
            const desc = Object.getOwnPropertyDescriptor(p, 'src');
            if (desc && typeof desc.set === 'function' && typeof desc.get === 'function') {
                return desc;
            }
            p = Object.getPrototypeOf(p);
        }
        return null;
    }

    function patchSrcProperty(proto, flagName, label) {
        if (!proto || global[flagName]) {
            return;
        }
        const desc = findSrcAccessor(proto);
        if (!desc) {
            log().warn('cannot patch ' + label + '.src: no accessor');
            return;
        }
        // 某些内核/内嵌 WebView 的 src 访问器不可重定义，失败只能降级，不能拖垮启动
        try {
            Object.defineProperty(proto, 'src', {
                configurable: true,
                enumerable: desc.enumerable !== false,
                get: function () {
                    return desc.get.call(this);
                },
                set: function (url) {
                    rewriteDomSrc(this, url, desc.set);
                },
            });
        } catch (err) {
            log().warn('cannot patch ' + label + '.src: ' + (err && err.message ? err.message : err));
            return;
        }
        global[flagName] = true;
        log().info('page ' + label + '.src intercept installed');
    }

    function patchSetAttributeSrc(proto, flagName, label) {
        if (!proto || !proto.setAttribute || global[flagName]) {
            return;
        }
        global[flagName] = true;
        const originalSetAttribute = proto.setAttribute;
        proto.setAttribute = function (name, value) {
            if (String(name).toLowerCase() === 'src') {
                const el = this;
                rewriteDomSrc(el, value, function (nextUrl) {
                    originalSetAttribute.call(el, 'src', nextUrl);
                });
                return;
            }
            return originalSetAttribute.apply(this, arguments);
        };
        log().info('page ' + label + '.setAttribute(src) intercept installed');
    }

    function patchFetch() {
        if (!global.fetch || global.__bundleZipperFetchPatched) {
            return;
        }
        originalFetch = global.fetch.bind(global);
        global.__bundleZipperFetchPatched = true;
        global.fetch = function (input, init) {
            if (deferToSw) {
                return originalFetch(input, init);
            }
            const method = String(
                (init && init.method) ||
                    (input && typeof input === 'object' && input.method) ||
                    'GET',
            ).toUpperCase();
            if (method !== 'GET') {
                return originalFetch(input, init);
            }
            const url =
                typeof input === 'string'
                    ? input
                    : input && input.url
                      ? input.url
                      : String(input);
            return handleRequest(canonicalizeUrl(url), function () {
                return originalFetch(input, init);
            });
        };
        log().info('page fetch intercept installed');
    }

    function patchXhr() {
        if (!global.XMLHttpRequest || !global.XMLHttpRequest.prototype) {
            return;
        }
        if (global.__bundleZipperXhrPatched) {
            return;
        }
        global.__bundleZipperXhrPatched = true;
        const proto = global.XMLHttpRequest.prototype;
        xhrOpen = proto.open;
        xhrSend = proto.send;
        xhrAbort = proto.abort;
        xhrSetRequestHeader = proto.setRequestHeader;
        xhrOverrideMimeType = proto.overrideMimeType;

        proto.open = function (method, url) {
            this.__bzMethod = method;
            this.__bzUrl = url;
            // download-file.ts 始终 async=true
            this.__bzAsync = arguments.length < 3 || arguments[2] !== false;
            this.__bzHeaders = null;
            this.__bzMime = null;
            this.__bzAborted = false;
            return xhrOpen.apply(this, arguments);
        };

        // 业务（Cocos 下载器切场景时会调用）abort 必须立刻生效。
        // 拦截链路里 xhr 还没真正 send（要等缓存/网络回来才知道怎么回填），
        // 只调原生 abort 是空操作 —— 请求会照跑完，然后在"已取消"的 xhr 上
        // 触发 load 回调，业务侧状态已清理，容易拿到失效对象。
        proto.abort = function () {
            this.__bzAborted = true;
            try {
                return xhrAbort.apply(this, arguments);
            } catch (_) {
                return undefined;
            }
        };

        proto.setRequestHeader = function (name, value) {
            if (!this.__bzHeaders) {
                this.__bzHeaders = {};
            }
            this.__bzHeaders[name] = value;
            return xhrSetRequestHeader.apply(this, arguments);
        };

        if (typeof xhrOverrideMimeType === 'function') {
            proto.overrideMimeType = function (mime) {
                this.__bzMime = mime;
                return xhrOverrideMimeType.apply(this, arguments);
            };
        }

        proto.send = function (body) {
            const xhr = this;
            if (deferToSw || String(xhr.__bzMethod || 'GET').toUpperCase() !== 'GET') {
                return xhrSend.apply(xhr, arguments);
            }
            if (xhr.__bzAsync === false) {
                return xhrSend.apply(xhr, arguments);
            }
            const rawUrl = xhr.__bzUrl;
            const bundles = getAllBundles();
            if (!R().shouldInterceptAssetUrl(rawUrl, bundles)) {
                return xhrSend.apply(xhr, arguments);
            }

            const url = canonicalizeUrl(rawUrl);
            const fetchInit = {};
            if (xhr.withCredentials) {
                fetchInit.credentials = 'include';
            }
            if (xhr.__bzHeaders) {
                fetchInit.headers = xhr.__bzHeaders;
            }

            handleRequest(url, function () {
                return networkFetch(url, fetchInit);
            })
                .then(function (response) {
                    if (xhr.__bzAborted) {
                        // 期间被 abort：结果直接丢弃，不要再 open/send 一次
                        return;
                    }
                    if (!response || !response.ok) {
                        throw new Error('xhr intercept bad response');
                    }
                    const blobKey = assetKeyForUrl(url);
                    return objectUrlFromResponse(response, url, null).then(function (blobUrl) {
                        if (xhr.__bzAborted) {
                            return;
                        }
                        const prevType = xhr.responseType;
                        const prevCred = xhr.withCredentials;
                        const prevTimeout = xhr.timeout;
                        const prevMime = xhr.__bzMime;
                        // open() 会重置 XHR；必须恢复 responseType / mime
                        //（download-file 依赖 xhrResponseType=json|arraybuffer|blob|text）
                        xhrOpen.call(xhr, 'GET', blobUrl, true);
                        // 数据读进 xhr 后立刻释放这个 blob URL：XHR 每下载一个资源就
                        // createObjectURL 一个，若一直驻留，页面模式内存会随下载量单调增长。
                        // 只释放本次创建的那个（同 URL 可能正被 <img>/<audio> 复用）。
                        const releaseBlob = function () {
                            if (objectUrlByAsset[blobKey] === blobUrl) {
                                dropImageUrlEntry(blobKey);
                            }
                        };
                        xhr.addEventListener('loadend', releaseBlob, { once: true });
                        try {
                            if (prevType) {
                                xhr.responseType = prevType;
                            }
                            xhr.withCredentials = prevCred;
                            if (typeof prevTimeout === 'number' && prevTimeout > 0) {
                                xhr.timeout = prevTimeout;
                            }
                            if (prevMime && xhr.overrideMimeType) {
                                xhr.overrideMimeType(prevMime);
                            }
                        } catch (_) {}
                        xhrSend.call(xhr);
                    });
                })
                .catch(function (err) {
                    if (xhr.__bzAborted) {
                        return;
                    }
                    log().warn('xhr intercept failed', url, err);
                    try {
                        xhr.dispatchEvent(new Event('error'));
                    } catch (_) {}
                });
        };
        log().info('page XHR intercept installed');
    }

    function patchDomLoaders() {
        // 3.8.5：allowImageBitmap 默认 false → 主路径 HTMLImageElement.src
        if (global.HTMLImageElement) {
            patchSrcProperty(
                global.HTMLImageElement.prototype,
                '__bundleZipperImageSrcPatched',
                'HTMLImageElement',
            );
            patchSetAttributeSrc(
                global.HTMLImageElement.prototype,
                '__bundleZipperImageAttrPatched',
                'HTMLImageElement',
            );
        }
        // 3.8.5：download-script → HTMLScriptElement.src（bundle index.*.js）
        if (global.HTMLScriptElement) {
            patchSrcProperty(
                global.HTMLScriptElement.prototype,
                '__bundleZipperScriptSrcPatched',
                'HTMLScriptElement',
            );
            patchSetAttributeSrc(
                global.HTMLScriptElement.prototype,
                '__bundleZipperScriptAttrPatched',
                'HTMLScriptElement',
            );
        }
        // pal/audio/web/player-dom.ts → HTMLAudioElement.src
        if (global.HTMLAudioElement) {
            patchSrcProperty(
                global.HTMLAudioElement.prototype,
                '__bundleZipperAudioSrcPatched',
                'HTMLAudioElement',
            );
            patchSetAttributeSrc(
                global.HTMLAudioElement.prototype,
                '__bundleZipperAudioAttrPatched',
                'HTMLAudioElement',
            );
        }
        // video-player-impl-web.ts → <source src>
        if (global.HTMLSourceElement) {
            patchSrcProperty(
                global.HTMLSourceElement.prototype,
                '__bundleZipperSourceSrcPatched',
                'HTMLSourceElement',
            );
            patchSetAttributeSrc(
                global.HTMLSourceElement.prototype,
                '__bundleZipperSourceAttrPatched',
                'HTMLSourceElement',
            );
        }
        if (global.HTMLVideoElement) {
            patchSrcProperty(
                global.HTMLVideoElement.prototype,
                '__bundleZipperVideoSrcPatched',
                'HTMLVideoElement',
            );
            patchSetAttributeSrc(
                global.HTMLVideoElement.prototype,
                '__bundleZipperVideoAttrPatched',
                'HTMLVideoElement',
            );
        }
    }

    function stripInterceptCssUrls(cssText) {
        const bundles = getAllBundles();
        return String(cssText || '').replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/gi, function (full, _quote, raw) {
            const abs = canonicalizeUrl(String(raw || '').trim());
            if (!abs || !R().shouldInterceptAssetUrl(abs, bundles)) {
                return full;
            }
            return 'url("data:,")';
        });
    }

    function collectInterceptCssUrls(cssText) {
        const bundles = getAllBundles();
        const found = [];
        const seen = Object.create(null);
        const re = /url\(\s*(['"]?)([^'")]+)\1\s*\)/gi;
        let match;
        while ((match = re.exec(String(cssText || '')))) {
            const raw = String(match[2] || '').trim();
            if (!raw || shouldSkipUrl(raw)) {
                continue;
            }
            const abs = canonicalizeUrl(raw);
            if (!R().shouldInterceptAssetUrl(abs, bundles) || seen[abs]) {
                continue;
            }
            seen[abs] = true;
            found.push(abs);
        }
        return found;
    }

    function replaceCssAssetUrl(cssText, absUrl, blobUrl) {
        return String(cssText).replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/gi, function (full, _quote, raw) {
            if (canonicalizeUrl(String(raw || '').trim()) !== absUrl) {
                return full;
            }
            return 'url("' + blobUrl + '")';
        });
    }

    function fontMimeFromUrl(url) {
        const path = String(url || '').split('?')[0].split('#')[0].toLowerCase();
        if (path.endsWith('.woff2')) {
            return 'font/woff2';
        }
        if (path.endsWith('.woff')) {
            return 'font/woff';
        }
        if (path.endsWith('.ttf')) {
            return 'font/ttf';
        }
        if (path.endsWith('.otf')) {
            return 'font/otf';
        }
        if (path.endsWith('.eot')) {
            return 'application/vnd.ms-fontobject';
        }
        if (path.endsWith('.svg')) {
            return 'image/svg+xml';
        }
        return '';
    }

    function isStyleElement(node) {
        return !!(
            node &&
            (node.tagName === 'STYLE' ||
                (global.HTMLStyleElement && node instanceof global.HTMLStyleElement))
        );
    }

    /**
     * font-loader 在插入 DOM 前写好 @font-face。先换成缓存 blob，再真正插入，
     * 避免浏览器按原 url 去拉散文件。
     */
    function rewriteStyleElement(styleEl) {
        const targets = collectInterceptCssUrls(styleEl.textContent || '');
        if (!targets.length) {
            return Promise.resolve(false);
        }
        let next = styleEl.textContent || '';
        return Promise.all(
            targets.map(function (absUrl) {
                return handleRequest(absUrl, function () {
                    return networkFetch(absUrl);
                })
                    .then(function (response) {
                        if (!response || !response.ok) {
                            throw new Error('font css fetch failed');
                        }
                        return response.blob().then(function (blob) {
                            const mime = fontMimeFromUrl(absUrl);
                            const typed =
                                mime && (!blob.type || blob.type === 'application/octet-stream')
                                    ? new Blob([blob], { type: mime })
                                    : blob;
                            return objectUrlFromResponse(
                                new Response(typed, {
                                    status: 200,
                                    headers: { 'Content-Type': typed.type || mime || 'application/octet-stream' },
                                }),
                                absUrl,
                                styleEl,
                            );
                        });
                    })
                    .then(function (blobUrl) {
                        next = replaceCssAssetUrl(next, absUrl, blobUrl);
                    });
            }),
        ).then(function () {
            styleEl.textContent = next;
            return true;
        });
    }

    function patchStyleInsertion() {
        if (global.__bundleZipperStylePatched || !global.Node || !global.Node.prototype) {
            return;
        }
        global.__bundleZipperStylePatched = true;
        const proto = global.Node.prototype;
        const origAppend = proto.appendChild;
        const origInsert = proto.insertBefore;

        function placeStyle(node, insert) {
            if (deferToSw || !isStyleElement(node) || node.__bzStyleBypass || node.__bzStyleQueued) {
                return insert();
            }
            if (!collectInterceptCssUrls(node.textContent || '').length) {
                return insert();
            }
            node.__bzStyleQueued = true;
            rewriteStyleElement(node).then(
                function () {
                    node.__bzStyleQueued = false;
                    insert();
                },
                function (err) {
                    node.__bzStyleQueued = false;
                    node.__bzStyleBypass = true;
                    log().warn('font css intercept failed', err);
                    try {
                        node.textContent = stripInterceptCssUrls(node.textContent || '');
                        insert();
                    } finally {
                        node.__bzStyleBypass = false;
                    }
                },
            );
            return node;
        }

        proto.appendChild = function (node) {
            const parent = this;
            return placeStyle(node, function () {
                return origAppend.call(parent, node);
            });
        };
        proto.insertBefore = function (node, ref) {
            const parent = this;
            return placeStyle(node, function () {
                return origInsert.call(parent, node, ref);
            });
        };
        log().info('page style @font-face intercept installed');
    }

    /** 任一补丁装不上都只降级，绝不把异常抛回 start()（否则整个启动会失败） */
    function safePatch(label, fn) {
        try {
            fn();
        } catch (err) {
            log().warn('page intercept ' + label + ' failed: ' + (err && err.message ? err.message : err));
        }
    }

    function installPatches() {
        safePatch('fetch', patchFetch);
        safePatch('xhr', patchXhr);
        safePatch('dom', patchDomLoaders);
        safePatch('style', patchStyleInsertion);
    }

    function install(options) {
        options = options || {};
        deferToSw = !!options.deferToServiceWorker;
        if (deferToSw) {
            log().info('page network intercept deferred to SW');
            return;
        }
        installPatches();
    }

    function setDeferToServiceWorker(enabled) {
        deferToSw = !!enabled;
        if (!deferToSw) {
            installPatches();
        }
    }

    api().Network = {
        install: install,
        /** 拦截漏网统计：BundleZipper.Network.fallbackReport() 即可看 */
        fallbackReport: function () {
            return { hits: fallbackStats.hits, samples: fallbackStats.samples.slice() };
        },
        setDeferToServiceWorker: setDeferToServiceWorker,
        handleRequest: handleRequest,
        dropBundleUrls: dropBundleUrls,
    };
})(typeof window !== 'undefined' ? window : self);
