/**
 * 页面启动：版本校验、Update Now、SW/页面拦截、bootGame
 * 依赖注入：WebBundleZipper.initBundles / allBundles / runtimeVersion / cdnAddress / writeJS / writeJSON / writeImport
 */
(function (global) {
    const api = function () {
        if (!global.WebBundleZipper) {
            global.WebBundleZipper = {};
        }
        return global.WebBundleZipper;
    };
    const R = function () {
        return api().Runtime || {};
    };
    const S = function () {
        return api().Storage;
    };
    const log = function () {
        return R().Logger || console;
    };

    let hasBoot = false;
    /** 首次启动安装失败的那一个包：{bundle, version, reason, message} */
    let lastInitFailure = null;
    let updatePromptShown = false;

    function getRuntimeVersion() {
        const c = api();
        if (c.runtimeVersion) {
            return c.runtimeVersion;
        }
        return c.swVersion || '';
    }

    function getAllBundles() {
        const c = api();
        return c.allBundles || {};
    }

    function getInitBundles() {
        const c = api();
        return Array.isArray(c.initBundles) ? c.initBundles.slice() : [];
    }

    /**
     * 用远端 bz-publish.json 的 allBundles 覆盖内存里的内联表。
     *
     * 为什么需要：批号能告诉你"有新版本"，但不能告诉你"哪些包变了"。
     * 分档判断需要拿到"线上应该是什么样"的完整表，才能区分引擎/lib/init/玩法包；
     * 而且 index.html 可能还是缓存里的旧表，靠它比快照会得出"我是最新"的假结论。
     * 表来自 no-store 的 bz-publish.json，"表新、HTML 旧"也安全。
     *
     * 信任条件：远端表必须包含全部 initBundles（缺任一项说明部署不完整或
     * 协议不匹配），否则放弃覆盖，保留内联表按老逻辑走。
     */
    let embeddedBundlesCache = null;

    /**
     * 内联表的只读快照。第一次调用必须发生在任何 applyRemoteBundles 之前
     * （ensurePublishVersion 入口就会预热），否则拿到的可能已经是远端表。
     */
    function embeddedBundles() {
        if (!embeddedBundlesCache) {
            const src = getAllBundles();
            const copy = {};
            for (const name in src) {
                if (Object.prototype.hasOwnProperty.call(src, name)) {
                    copy[name] = src[name];
                }
            }
            embeddedBundlesCache = copy;
        }
        return embeddedBundlesCache;
    }

    /**
     * 把内存里的表回滚成内联表。
     *
     * 为什么必须有这一步：内联表被远端表覆盖之后，"继续用旧版本启动"是做不到的
     * ——ensureInitBundlesInstalled 会按新表去找新版本的 zip，那是还没传上去的
     * 目录，只会 404，最后落到启动失败白屏。所以探测失败必须连表一起回滚。
     */
    function restoreEmbeddedBundles() {
        const src = embeddedBundles();
        const cur = getAllBundles();
        let changed = 0;
        for (const name in src) {
            if (cur[name] !== src[name]) {
                cur[name] = src[name];
                changed += 1;
            }
        }
        for (const name in cur) {
            if (!Object.prototype.hasOwnProperty.call(src, name)) {
                delete cur[name];
                changed += 1;
            }
        }
        return changed;
    }

    const NOT_READY_KEY = 'BundleZipper.notReadyUntil';
    const NOT_READY_COUNT_KEY = 'BundleZipper.notReadyCount';
    const NOT_READY_WINDOW = 600000;
    const NOT_READY_WINDOW_MAX = 1800000;

    /**
     * 标记"新版本还没生效"。
     *
     * 过去固定 10 分钟，发版时 CDN 传播慢的话，用户会体验到"每 10 分钟弹一次更新、
     * 每次都失败"。改成按命中次数退避：10 → 20 → 30 分钟封顶，
     * 一旦批号对上（clearNotReady）立刻清零，恢复正常灵敏度。
     */
    function markNotReady(v) {
        try {
            const store = global.sessionStorage;
            if (!store) return;
            const prev = Number(store.getItem(NOT_READY_COUNT_KEY) || 0);
            const next = Math.min(prev + 1, 8);
            const windowMs = Math.min(NOT_READY_WINDOW * next, NOT_READY_WINDOW_MAX);
            store.setItem(NOT_READY_COUNT_KEY, String(next));
            store.setItem(NOT_READY_KEY, String(Date.now() + windowMs));
            if (v) store.setItem(NOT_READY_KEY + '.v', String(v));
            log().info('markNotReady', 'window=' + Math.round(windowMs / 60000) + 'min', 'count=' + next);
        } catch (_) {}
    }

    function clearNotReady() {
        try {
            const store = global.sessionStorage;
            if (!store) return;
            store.removeItem(NOT_READY_KEY);
            store.removeItem(NOT_READY_KEY + '.v');
            store.removeItem(NOT_READY_COUNT_KEY);
        } catch (_) {}
    }

    function recentNotReady() {
        try {
            const store = global.sessionStorage;
            if (!store) return false;
            return Number(store.getItem(NOT_READY_KEY) || 0) > Date.now();
        } catch (_) {
            return false;
        }
    }

    function applyRemoteBundles(table) {
        if (!table || typeof table !== 'object') {
            return false;
        }
        const initList = getInitBundles();
        for (let i = 0; i < initList.length; i++) {
            const name = initList[i];
            if (typeof table[name] !== 'string' || !table[name]) {
                log().warn('remote allBundles missing init bundle, keep embedded table', name);
                return false;
            }
        }
        const cur = getAllBundles();
        let changed = 0;
        for (const name in table) {
            if (!Object.prototype.hasOwnProperty.call(table, name)) {
                continue;
            }
            const ver = table[name];
            if (typeof ver !== 'string' || !ver || cur[name] === ver) {
                continue;
            }
            cur[name] = ver;
            changed++;
        }
        if (changed > 0) {
            log().info('bundles table refreshed from bz-publish.json', changed + ' entries');
        }
        return true;
    }

    function getPublishVersion() {
        const c = api();
        return c.publishVersion ? String(c.publishVersion) : '';
    }

    function getEngineVersion() {
        const c = api();
        return c.engineVersion ? String(c.engineVersion) : '';
    }

    function getWriteJS() {
        const c = api();
        return c.writeJS || [];
    }

    function getWriteJSON() {
        const c = api();
        return c.writeJSON || '';
    }

    function getWriteImport() {
        const c = api();
        return c.writeImport || '';
    }

    function getUi() {
        return api().UI || null;
    }

    /**
     * 取玩家可见文案（默认英文，可在 ui-text.json / WebBundleZipper.uiText 里改）。
     * UI 模块没加载时退回键名，绝不因为文案缺失把启动卡住。
     */
    /**
     * 把错误对象翻成"看得懂 + 能定位"的一句话：说清是哪一类失败，并把
     * HTTP 状态码这类关键线索带上。完整 URL / 堆栈仍然只进日志。
     */
    function failReason(err) {
        if (err && err.bzCrcMismatch) {
            return txt('failReasonCrc');
        }
        const raw = String((err && err.message) || err || '');
        // 404 分支的消息是 'zip download 404 (...)'，不带 failed:，两种形态都要认，
        // 否则会掉进 failReasonUnknown 把原始长串（含 URL/中文）直接甩给玩家。
        const http = /zip download (?:failed:?\s*)?(\d{3})\b/.exec(raw);
        if (http) {
            return txt('failReasonHttp', { status: http[1] });
        }
        if (/exceeded hard cap|connect timeout|zip download stalled|timeout/i.test(raw)) {
            return txt('failReasonTimeout');
        }
        if (/quota|memory cap|device cache unavailable/i.test(raw)) {
            return txt('failReasonStorage');
        }
        // "zip 后其实是一张 404/500 的 HTML 页" 也归到解包失败，比抛原始 fflate 文案好读
        if (/unzip|invalid zip|zip data|unexpected end of/i.test(raw)) {
            return txt('failReasonUnzip');
        }
        if (/Resource check failed/i.test(raw)) {
            return txt('failReasonCrc');
        }
        // 装完了但条数不够（典型：zip 地址返回了一张 404 HTML 页）
        if (/bundle incomplete|install finished but/i.test(raw)) {
            return txt('failReasonIncomplete');
        }
        if (/network error|aborted|Failed to fetch|ECONN|socket/i.test(raw)) {
            return txt('failReasonNetwork');
        }
        return txt('failReasonUnknown', { reason: raw.slice(0, 80) });
    }

    function errorText(err) {
        return failReason(err);
    }

    function txt(key, vars) {
        const ui = getUi();
        if (ui && typeof ui.t === 'function') {
            try {
                return ui.t(key, vars);
            } catch (_) {}
        }
        return key;
    }

    function canUseServiceWorker() {
        // 别写成 'serviceWorker' in navigator：有的内嵌 WebView 会把这个属性
        // 定义成 undefined（属性在、值为空），那样后面的 .addEventListener 会直接抛错。
        if (!navigator.serviceWorker) {
            return false;
        }
        if (!global.isSecureContext && location.hostname !== 'localhost' && location.hostname !== '127.0.0.1') {
            return false;
        }
        if (location.protocol === 'file:') {
            return false;
        }
        return true;
    }

    function initBundlesSnapshot() {
        const all = getAllBundles();
        const map = {};
        const list = getInitBundles();
        for (let i = 0; i < list.length; i++) {
            if (all[list[i]]) {
                map[list[i]] = all[list[i]];
            }
        }
        return map;
    }

    function desiredSnapshot() {
        const snap = R().buildConfirmedSnapshot(getRuntimeVersion(), getInitBundles(), getAllBundles());
        // schema 2：把「引擎」「init 包」单独立成维度，才能区分 4 种更新档位
        snap.schema = 2;
        snap.engineFp = getEngineVersion();
        snap.initFp = R().fingerprintBundles(initBundlesSnapshot());
        snap.ackedAt = Date.now();
        return snap;
    }

    /**
     * 更新档位。版本发布不频繁，所以任何档位都让用户看到一次提示：
     * - shell   引擎 / src 入口变（S）→ 弹框
     * - runtime lib 脚本变（R）      → 弹框
     * - init    main/internal/resources 变（I）→ 弹框（不判断包体大小）
     * - data    只有非 init 玩法包变 → 弹框（内容变了就告知，下载仍在用到时才发生）
     * - full    老快照（无 schema）  → 先试静默，失败再弹框（首次进入不打扰）
     *
     * 优先级 shell > runtime > init > data：同时多维变化时按最高档处理。
     */
    function classifyUpdate(desired, confirmed) {
        if (!confirmed || confirmed.schema !== 2) {
            return 'full';
        }
        if ((desired.engineFp || '') !== (confirmed.engineFp || '')) {
            return 'shell';
        }
        if ((desired.runtimeVersion || '') !== (confirmed.runtimeVersion || '')) {
            return 'runtime';
        }
        if ((desired.initFp || '') !== (confirmed.initFp || '')) {
            return 'init';
        }
        if ((desired.allBundlesFp || '') !== (confirmed.allBundlesFp || '')) {
            return 'data';
        }
        return 'none';
    }

    async function syncMetaSnapshot(desired) {
        // 单次原子改写，避免 installed/fileCounts 分两次读产生覆盖竞态
        const store = S();
        if (!store) {
            return;
        }
        const patch = function (meta) {
            const next = (meta && typeof meta === 'object') ? meta : {};
            next.installed = next.installed || {};
            next.fileCounts = next.fileCounts || {};
            next.runtimeVersion = (desired && desired.runtimeVersion) || getRuntimeVersion();
            next.initBundles = (desired && desired.initBundles) || {};
            next.allBundlesFp = (desired && desired.allBundlesFp) || '';
            next.updatedAt = Date.now();
            return next;
        };
        if (typeof store.updateMeta === 'function') {
            await store.updateMeta(patch);
            return;
        }
        // 老版本 storage 适配层（没有 updateMeta）时退回原来的读-改-写
        const prev = (store.readMeta && (await store.readMeta())) || {};
        await store.writeMeta(patch(prev));
    }

    async function ensureInitBundlesInstalled(options) {
        options = options || {};
        const progressUi = options.progressUi || null;
        const useInitLoadingUi = !progressUi && options.useInitLoadingUi !== false;
        const strict = !!options.strict;
        const ui = getUi();
        const initList = getInitBundles();
        const bundles = getAllBundles();
        const installer = api().Installer;
        const failures = [];
        lastInitFailure = null;
        if (!installer || !installer.installBundleAndWait) {
            log().error('installer unavailable, refuse to boot without zip cache');
            if (strict) {
                throw new Error('installer unavailable');
            }
            return false;
        }
        const todo = [];
        for (let i = 0; i < initList.length; i++) {
            const name = initList[i];
            if (!bundles[name]) {
                log().error('initBundle missing from allBundles', name);
                failures.push(name + ': not in allBundles');
                if (!lastInitFailure) {
                    lastInitFailure = { bundle: name, version: '-', reason: txt('failReasonMissing') };
                }
                continue;
            }
            todo.push(name);
        }
        if (!todo.length && !failures.length) {
            return true;
        }

        if (useInitLoadingUi && ui && ui.showInitBundlesLoading) {
            ui.showInitBundlesLoading();
        }

        log().info('ensureInitBundlesInstalled', todo.join(','));
        const root = api();
        const prevProgress = root.onBundleInstallProgress;

        function reportProgress(index, bundleName, bundleProgress) {
            const p = Math.max(0, Math.min(1, Number(bundleProgress) || 0));
            const overall01 = (index + p) / Math.max(todo.length, 1);
            const percent = Math.round(overall01 * 100);
            const status = txt('loadingBundle', {
                bundle: bundleName,
                index: index + 1,
                total: todo.length,
            });
            const detail = Math.round(p * 100) + '%';
            if (useInitLoadingUi && ui && ui.setInitBundlesProgress) {
                ui.setInitBundlesProgress(percent, status, detail);
            }
            if (progressUi && progressUi.setRuntimeUpdateProgress) {
                progressUi.setRuntimeUpdateProgress(20 + Math.round(overall01 * 70));
            }
            if (progressUi && progressUi.setRuntimeUpdateStatus) {
                progressUi.setRuntimeUpdateStatus(status);
            }
        }

        try {
            for (let i = 0; i < todo.length; i++) {
                const name = todo[i];
                reportProgress(i, name, 0);
                root.onBundleInstallProgress = function (bundleName, progress) {
                    if (typeof prevProgress === 'function') {
                        prevProgress(bundleName, progress);
                    }
                    if (bundleName === name) {
                        reportProgress(i, name, progress);
                    }
                };
                if (await S().hasCompleteBundle(name, bundles[name])) {
                    log().info('initBundle already installed', name, bundles[name]);
                    reportProgress(i, name, 1);
                    continue;
                }
                const startedInstall = Date.now();
                try {
                    await installer.installBundleAndWait(name);
                    if (!(await S().hasCompleteBundle(name, bundles[name]))) {
                        throw new Error('install finished but bundle incomplete: ' + name);
                    }
                    reportProgress(i, name, 1);
                    track('install', {
                        bundle: name,
                        version: bundles[name],
                        ok: true,
                        ms: Date.now() - startedInstall,
                        retry: false,
                    });
                } catch (firstErr) {
                    // 断网/超时这种瞬时失败很常见，自动重试。
                    // 以前只重试一次、间隔 800ms：WiFi 切 4G、边缘节点抖 2-3 秒时
                    // 两次尝试全落在故障窗口里，直接判死（实测 3 秒 5xx 必挂）。
                    // 现在给两次重试、间隔 0.8s → 2.6s，累计最长多等 3.4s，只在失败时才付出。
                    const retryDelays = [800, 2600];
                    let recovered = false;
                    let lastErr = firstErr;
                    for (let attempt = 0; attempt < retryDelays.length && !recovered; attempt++) {
                        // 404/403 是永久错误：同一个 URL 再请求也是一样的结果，
                        // 重试只是把失败提示往后拖 3.4s 并多打 2 次 404。
                        // 408/429 例外，它们是"稍后再试"的意思。
                        const perm = /zip download (?:failed:?\s*)?(4\d{2})\b/.exec(
                            String((lastErr && lastErr.message) || lastErr),
                        );
                        if (perm && perm[1] !== '408' && perm[1] !== '429') {
                            log().error('permanent HTTP ' + perm[1] + ', skip retry', name);
                            break;
                        }
                        log().warn('initBundle install failed, retry #' + (attempt + 1) + ' from scratch', name, lastErr);
                        try {
                            // 顺序改成"先装后删"后，磁盘峰值 = 旧版本 + 新版本。
                            // 空间本来就紧的设备会在这里 quota 失败，所以重试前先收敛一次旧版本，
                            // 相当于"空间不够时回退成先删后装"。
                            const msg = String((lastErr && lastErr.message) || lastErr);
                            const quotaLike =
                                (R().isQuotaError && R().isQuotaError(lastErr)) ||
                                /quota|device cache unavailable|memory cap/i.test(msg);
                            if (quotaLike) {
                                const freed = await S().purgeStaleVersions(getAllBundles());
                                log().info('quota retry: purged stale before retry', freed.length);
                            }
                            await new Promise(function (r) {
                                setTimeout(r, retryDelays[attempt]);
                            });
                            await installer.installBundleAndWait(name);
                            if (!(await S().hasCompleteBundle(name, bundles[name]))) {
                                throw new Error('install finished but bundle incomplete: ' + name);
                            }
                            recovered = true;
                            reportProgress(i, name, 1);
                            log().info('initBundle install recovered on retry', name, 'attempt=' + (attempt + 1));
                            track('install', {
                                bundle: name,
                                version: bundles[name],
                                ok: true,
                                ms: Date.now() - startedInstall,
                                retry: true,
                                attempt: attempt + 1,
                            });
                        } catch (err) {
                            lastErr = err;
                        }
                    }
                    if (!recovered) {
                        if (!lastInitFailure) {
                            lastInitFailure = {
                                bundle: name,
                                version: bundles[name] || '-',
                                reason: failReason(lastErr),
                                message: String((lastErr && lastErr.message) || lastErr).slice(0, 300),
                            };
                        }
                        failures.push(name + ': ' + (lastErr && lastErr.message ? lastErr.message : lastErr));
                        log().error('initBundle install failed', name, lastErr);
                        track('install', {
                            bundle: name,
                            version: bundles[name],
                            ok: false,
                            ms: Date.now() - startedInstall,
                            retry: true,
                            error: String((lastErr && lastErr.message) || lastErr).slice(0, 160),
                        });
                    }
                }
            }
            if (strict && failures.length) {
                throw new Error('initBundles failed: ' + failures.join('; '));
            }
            if (failures.length) {
                log().error('initBundles failed', failures.join('; '));
                return false;
            }
            if (useInitLoadingUi && ui && ui.setInitBundlesProgress) {
                ui.setInitBundlesProgress(100, 'Resources ready', 'Waiting for game...');
            }
            return true;
        } finally {
            root.onBundleInstallProgress = prevProgress;
        }
    }

    /**
     * 轻量打点：只留最近 60 条，默认只在控制台/内存里。
     *
     * 线上排查"某个机型装不上 / 某个包总是 miss"时，没数据只能靠用户截图。
     * 这里不引入任何上报 SDK：业务方想接，挂一个
     * `window.__bzTelemetrySink = (record) => {...}` 即可，不挂就零副作用。
     */
    const TELEMETRY_LIMIT = 60;
    const telemetryEvents = [];

    function track(name, payload) {
        try {
            const record = Object.assign({ name: name, at: Date.now() }, payload || {});
            telemetryEvents.push(record);
            if (telemetryEvents.length > TELEMETRY_LIMIT) {
                telemetryEvents.shift();
            }
            const sink = global.__bzTelemetrySink;
            if (typeof sink === 'function') {
                sink(record);
            }
        } catch (_) {}
    }

    function telemetry() {
        return telemetryEvents.slice();
    }

    function canPersistConfirmedSnapshot() {
        try {
            if (typeof global.localStorage === 'undefined') {
                return false;
            }
            const k = 'BundleZipper.lsProbe';
            global.localStorage.setItem(k, '1');
            const ok = global.localStorage.getItem(k) === '1';
            global.localStorage.removeItem(k);
            return ok;
        } catch (_) {
            return false;
        }
    }

    function withTimeout(promise, ms, label) {
        return new Promise(function (resolve, reject) {
            let done = false;
            const timer = setTimeout(function () {
                if (done) {
                    return;
                }
                done = true;
                reject(new Error((label || 'operation') + ' timeout after ' + ms + 'ms'));
            }, ms);
            Promise.resolve(promise).then(
                function (value) {
                    if (done) {
                        return;
                    }
                    done = true;
                    clearTimeout(timer);
                    resolve(value);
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

    function fetchWithTimeout(url, options, ms) {
        const timeout = typeof ms === 'number' ? ms : 5000;
        if (typeof AbortController !== 'undefined' && typeof fetch === 'function') {
            const ctrl = new AbortController();
            const opts = Object.assign({}, options || {});
            opts.signal = ctrl.signal;
            const timer = setTimeout(function () {
                try {
                    ctrl.abort();
                } catch (_) {}
            }, timeout);
            return fetch(url, opts).then(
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
        // 旧 WebView：XHR.timeout 可真正掐断
        return new Promise(function (resolve, reject) {
            try {
                const xhr = new XMLHttpRequest();
                xhr.open('GET', url, true);
                xhr.timeout = timeout;
                xhr.responseType = 'text';
                xhr.onload = function () {
                    const status = xhr.status || 0;
                    const body = xhr.responseText || '';
                    resolve(
                        new Response(body, {
                            status: status >= 200 && status < 600 ? status : 200,
                            statusText: xhr.statusText || '',
                            headers: { 'Content-Type': 'text/plain' },
                        }),
                    );
                };
                xhr.onerror = function () {
                    reject(new Error('fetchWithTimeout network error'));
                };
                xhr.ontimeout = function () {
                    reject(new Error('fetchWithTimeout timeout after ' + timeout + 'ms'));
                };
                xhr.send();
            } catch (err) {
                reject(err);
            }
        });
    }

    async function needsUpdate() {
        // 刚判过"新版本还没传完"：这次直接用内联表的快照，不弹框。
        // 否则 confirmed 是新版本、desired 是回滚后的旧版本，两张快照必然不等，
        // 每开一次页面就要用户点一次"更新"，点了又失败。
        if (recentNotReady()) {
            restoreEmbeddedBundles();
            log().warn('release not ready recently; skip update prompt');
            return { needed: false, desired: desiredSnapshot() };
        }
        const desired = desiredSnapshot();
        const confirmed = R().readConfirmedSnapshot();
        if (!confirmed || !R().snapshotsEqual(confirmed, desired)) {
            // localStorage 不可用时弹 Update 也无法落确认 → 只会循环；改为静默清理后继续
            if (!canPersistConfirmedSnapshot()) {
                log().warn('localStorage unavailable; skip update modal');
                try {
                    await S().purgeStaleVersions(getAllBundles());
                } catch (_) {}
                return { needed: false, desired: desired };
            }
            if (!confirmed) {
                // 首次：若本地已有过期缓存，也需要 Update；否则可直接确认当前快照
                let stale = [];
                try {
                    stale = await S().listStaleCacheKeys(getAllBundles());
                } catch (err) {
                    log().warn('listStaleCacheKeys failed on first run', err);
                    stale = [];
                }
                if (stale.length) {
                    log().info('update needed: first run with stale caches', stale.length);
                    return { needed: true, kind: 'full', reason: 'stale-on-first-run', desired: desired };
                }
                // 首次无脏缓存：直接写入确认快照，不弹窗（随后仍会预装 initBundles）
                R().writeConfirmedSnapshot(desired);
                try {
                    assertConfirmedSnapshotPersisted(desired);
                } catch (err) {
                    log().warn('first run silent confirm failed', err);
                    return { needed: false, desired: desired };
                }
                await syncMetaSnapshot(desired);
                log().info('first run: snapshot confirmed silently');
                return { needed: false, desired: desired };
            }
            const kind = classifyUpdate(desired, confirmed);
            log().info('update needed: snapshot mismatch', 'kind=' + kind);
            // data 档也要弹框：内容变了就告知用户（发版不频繁）
            return { needed: kind !== 'none', kind: kind, reason: 'snapshot-mismatch', desired: desired };
        }

        // 快照已确认：残留旧 cache 只静默清理，绝不弹 Update（否则会循环弹窗）
        let stale = [];
        try {
            stale = await S().listStaleCacheKeys(getAllBundles());
        } catch (err) {
            log().warn('listStaleCacheKeys failed', err);
            stale = [];
        }
        if (stale.length) {
            log().info('silent purge stale caches (snapshot already confirmed)', stale.length);
            try {
                await S().purgeStaleVersions(getAllBundles());
            } catch (err) {
                log().warn('silent purge stale failed', err);
            }
        }
        return { needed: false, kind: 'none', desired: desired };
    }

    /** ensurePublishVersion 探到的新批号；reload 时带上它，一次换掉 HTML */
    let pendingReleaseV = '';

    function reloadToPendingRelease() {
        if (!pendingReleaseV) {
            location.reload();
            return;
        }
        try {
            const url = new URL(location.href);
            url.searchParams.set('bzv', pendingReleaseV);
            url.searchParams.delete('_bzforce');
            url.searchParams.delete('_bzts');
            location.replace(url.href);
        } catch (_) {
            location.reload();
        }
    }

    /**
     * 最多强制刷新一次，用 sessionStorage 记时间戳做熔断。
     *
     * 不用 URL 参数的原因：参数会一直留在地址栏，用户复制/分享出去后，
     * 下一个人的"一次性刷新"额度会被提前消耗掉。sessionStorage 跟着标签走，
     * 刷新后仍在（同一标签），所以既能挡住循环，又不会污染链接。
     * 拿不到 sessionStorage 时退回 URL 熔断。
     *
     * @returns {boolean} true 表示已经发起跳转，调用方应立即 return
     */
    const FORCE_RELOAD_KEY = 'BundleZipper.forceReloadAt:';

    function forceReloadOnce(key, windowMs) {
        const now = Date.now();
        const span = typeof windowMs === 'number' ? windowMs : 300000;
        try {
            const store = global.sessionStorage;
            if (store) {
                const name = FORCE_RELOAD_KEY + key;
                const last = Number(store.getItem(name) || 0);
                if (last && now - last < span) {
                    return false;
                }
                store.setItem(name, String(now));
                log().warn('force reload once', key);
                location.reload();
                return true;
            }
        } catch (_) {}
        try {
            const url = new URL(location.href);
            if (url.searchParams.get('_bzr') === '1') {
                return false;
            }
            url.searchParams.set('_bzr', '1');
            log().warn('force reload once (url fallback)', key);
            location.replace(url.href);
            return true;
        } catch (_) {
            return false;
        }
    }

    /**
     * 清掉"只应该生效一次"的地址栏熔断参数。
     *
     * _bzforce / _bzts / _bzr 都是防刷新循环用的一次性标记，但过去只有
     * reloadToPendingRelease 会删它们，正常启动路径不删，于是永久留在地址栏：
     * 下一次真的需要强刷时，ensurePublishVersion 看到 hasForce 就直接放弃，
     * 等于把以后所有的强刷能力一次性烧掉了。
     *
     * replaceState 不产生历史记录、也不触发导航，比再 reload 一次干净。
     */
    const ONESHOT_URL_FLAGS = ['_bzforce', '_bzr'];
    // _bzts 单独处理：它带时间戳，是"表不一致就刷新一次"的熔断。
    // 如果跟其它标记一样进来就删，刷新回来立刻被清掉，下一轮判断又触发刷新 —— 死循环。
    const BZTS_FLAG = '_bzts';
    const BZTS_COOLDOWN_MS = 5 * 60 * 1000;

    function cleanupUrlFlags() {
        try {
            if (!global.history || typeof global.history.replaceState !== 'function') {
                return false;
            }
            const u = new URL(location.href);
            let dirty = false;
            for (let i = 0; i < ONESHOT_URL_FLAGS.length; i++) {
                const k = ONESHOT_URL_FLAGS[i];
                if (u.searchParams.has(k)) {
                    u.searchParams.delete(k);
                    dirty = true;
                }
            }
            if (u.searchParams.has(BZTS_FLAG)) {
                const stamp = Number(u.searchParams.get(BZTS_FLAG) || 0);
                // 只有过期（或值不可解析）才清：刷新回来 5 分钟内必须留着它，
                // 否则 reloadIfPageSwBundlesMismatch 会认不出来"已经刷过了"。
                if (!stamp || Date.now() - stamp > BZTS_COOLDOWN_MS || Date.now() < stamp) {
                    u.searchParams.delete(BZTS_FLAG);
                    dirty = true;
                }
            }
            if (!dirty) {
                return false;
            }
            global.history.replaceState(global.history.state, '', u.href);
            log().info('cleaned one-shot url flags');
            return true;
        } catch (err) {
            log().warn('cleanupUrlFlags failed', err);
            return false;
        }
    }

    function assertConfirmedSnapshotPersisted(snap) {
        const verify = R().readConfirmedSnapshot();
        if (!R().snapshotsEqual(verify, snap)) {
            throw new Error('failed to persist update confirmation (localStorage?)');
        }
    }

    /**
     * 装包前的可用性探测。
     *
     * 场景：index.html 是旧版本（边缘 1 秒窗口 / 用户浏览器缓存），而 bz-publish.json
     * 已经是新版本 → 表被覆盖成新版本 → 会去下一批新版本 zip。如果这时候 OriginPath
     * 还没有切过去，就是 404 + 启动失败的死循环。
     *
     * 所以先 HEAD 一次：拿不到就把这一轮当成「新版本还没生效」，不删缓存、不动状态，
     * 继续用当前版本启动，过一会儿刷新即可。
     */
    const PROBE_TIMEOUT_MS = 6000;

    function probeOneZip(url) {
        return new Promise(function (resolve) {
            let settled = false;
            const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
            function finish(ok, via) {
                if (settled) {
                    return;
                }
                settled = true;
                clearTimeout(timer);
                resolve({ ok: ok, via: via });
            }
            const timer = setTimeout(function () {
                try {
                    if (ctrl) {
                        ctrl.abort();
                    }
                } catch (_) {}
                finish(false, 'timeout');
            }, PROBE_TIMEOUT_MS);
            const signal = ctrl ? ctrl.signal : undefined;
            fetch(url, { method: 'HEAD', cache: 'no-store', signal: signal })
                .then(function (resp) {
                    if (resp && resp.ok) {
                        finish(true, 'head');
                        return;
                    }
                    // 部分 CDN / OAC 对 HEAD 不友好，用 1 字节 Range 再确认一次
                    const status = resp ? resp.status : 0;
                    if (status === 403 || status === 405 || status === 501) {
                        return fetch(url, {
                            method: 'GET',
                            cache: 'no-store',
                            headers: { Range: 'bytes=0-0' },
                            signal: signal,
                        }).then(function (r2) {
                            const ok2 = !!(r2 && (r2.ok || r2.status === 206));
                            finish(ok2, 'range-' + (r2 ? r2.status : 0));
                        });
                    }
                    finish(false, 'head-' + status);
                })
                .catch(function (err) {
                    finish(false, 'error:' + (err && err.message ? err.message : err));
                });
        });
    }

    async function probeReleaseRemotes(names) {
        const bundles = getAllBundles();
        const cdn = api().cdnAddress || '';
        const targets = [];
        for (let i = 0; i < names.length; i++) {
            const name = names[i];
            const version = bundles[name];
            if (!version) {
                continue;
            }
            if (await S().hasCompleteBundle(name, version)) {
                continue;
            }
            targets.push({ name: name, url: R().zipUrlForBundle(name, version, cdn) });
        }
        if (!targets.length) {
            return { ok: true, missing: [], missing404: false, results: [] };
        }
        const results = await Promise.all(
            targets.map(function (item) {
                return probeOneZip(item.url).then(function (r) {
                    return { name: item.name, url: item.url, ok: r.ok, via: r.via };
                });
            }),
        );
        const missing = [];
        let missing404 = 0;
        for (let i = 0; i < results.length; i++) {
            if (!results[i].ok) {
                missing.push(results[i].name);
                // 404 = 目录/版本不存在（旧 HTML 拼出了新路径），刷新 HTML 就能修复；
                // timeout / 网络错误则刷新没用，只能等网络恢复。
                if (/-(404|403)$/.test(String(results[i].via || ''))) {
                    missing404 += 1;
                }
            }
        }
        if (missing.length) {
            log().warn(
                'release not ready',
                'missing=' + missing.join(','),
                results
                    .filter(function (r) {
                        return !r.ok;
                    })
                    .map(function (r) {
                        return r.name + ':' + r.via;
                    })
                    .join(' '),
            );
        }
        return { ok: missing.length === 0, missing: missing, missing404: missing404 === missing.length && missing.length > 0, results: results };
    }

    async function performUpdate(desired, options) {
        const quiet = !!(options && options.quiet);
        const ui = getUi();
        let quietOverlay = null;
        if (quiet) {
            // 静默更新：只有确实慢了才把进度条亮出来，避免打断用户
            quietOverlay = setTimeout(function () {
                try {
                    if (ui && ui.showRuntimeUpdateOverlay) {
                        ui.showRuntimeUpdateOverlay();
                    }
                    if (ui && ui.setRuntimeUpdateProgress) {
                        ui.setRuntimeUpdateProgress(30);
                    }
                } catch (_) {}
            }, 1000);
        } else if (ui && ui.showRuntimeUpdateOverlay) {
            ui.showRuntimeUpdateOverlay();
        }
        if (!quiet && ui && ui.setRuntimeUpdateProgress) {
            ui.setRuntimeUpdateProgress(5);
        }

        try {
            // 顺序很重要：先确认新版本资源真的可达，再装，最后才删旧缓存。
            // 旧顺序「先 purge 再装」在弱网下会变成：旧包已删、新包没下成 →
            // 下次启动仍然 needsUpdate → 再删一次已经没东西 → 永远装不上。
            // key 里带版本号，新旧包本来可以共存，所以「先装后删」没有副作用。
            const probe = await probeReleaseRemotes(getInitBundles());
            if (!probe.ok) {
                const notReady = new Error('新版本资源尚未生效: ' + probe.missing.join(','));
                notReady.bzCode = 'release-not-ready';
                notReady.bzMissing404 = !!probe.missing404;
                throw notReady;
            }
            if (ui && ui.setRuntimeUpdateProgress) {
                ui.setRuntimeUpdateProgress(15);
            }

            await ensureInitBundlesInstalled({
                progressUi: quiet ? null : ui,
                useInitLoadingUi: false,
                strict: true,
            });

            // 新包已经落盘，再收敛旧版本（含变了的玩法包旧版本）。
            // 但别的标签页可能还在用旧版本跑游戏：此时删掉旧缓存，
            // 它们下次请求资源会 miss（有散文件兜底，不会白屏，但会突然变慢）。
            // 所以有别的活标签就先不收敛，留给下次冷启清理。
            let otherTabs = false;
            try {
                otherTabs = S().hasOtherLiveTabs ? await S().hasOtherLiveTabs() : false;
            } catch (_) {
                otherTabs = false;
            }
            let purged = [];
            if (otherTabs) {
                log().info('skip purge: other live tabs still on old version');
            } else {
                purged = await S().purgeStaleVersions(getAllBundles());
                log().info('update purged after install', purged.length);
            }
            if (ui && ui.setRuntimeUpdateProgress) {
                ui.setRuntimeUpdateProgress(20);
            }

            const snap = desired || desiredSnapshot();
            R().writeConfirmedSnapshot(snap);
            assertConfirmedSnapshotPersisted(snap);
            await syncMetaSnapshot(snap);
            if (ui && ui.setRuntimeUpdateProgress) {
                ui.setRuntimeUpdateProgress(100);
            }
        } catch (err) {
            if (quietOverlay) {
                clearTimeout(quietOverlay);
                quietOverlay = null;
            }
            if (quiet && ui && ui.hideRuntimeUpdateOverlay) {
                try {
                    ui.hideRuntimeUpdateOverlay();
                } catch (_) {}
            }
            throw err;
        }
        if (quietOverlay) {
            clearTimeout(quietOverlay);
            quietOverlay = null;
        }

        // 确认已落盘：SW 步骤失败/超时不得挡住 reload（否则像卡死）
        if (canUseServiceWorker()) {
            try {
                await withTimeout(
                    (async function () {
                        const reg = await registerSw({ activateWaiting: true });
                        if (reg) {
                            await activateWaitingWorker(reg, 5000);
                        }
                    })(),
                    20000,
                    'SW register during update',
                );
            } catch (err) {
                log().warn('SW step after update skipped', err);
            }
        }

        log().info('update complete, reloading', pendingReleaseV ? 'bzv=' + pendingReleaseV : 'bzv=(same)');
        reloadToPendingRelease();
    }

    const SILENT_UPDATE_FLAG = 'BundleZipper.silentUpdateTried';

    function silentUpdateTried() {
        try {
            return !!(global.sessionStorage && sessionStorage.getItem(SILENT_UPDATE_FLAG));
        } catch (_) {
            return true;
        }
    }

    function markSilentUpdateTried() {
        try {
            if (global.sessionStorage) {
                sessionStorage.setItem(SILENT_UPDATE_FLAG, '1');
            }
        } catch (_) {}
    }

    function clearSilentUpdateTried() {
        try {
            if (global.sessionStorage) {
                sessionStorage.removeItem(SILENT_UPDATE_FLAG);
            }
        } catch (_) {}
    }

    /**
     * 静默更新条件：不需要下载大包。
     * - init 包都已装好（纯运行时/索引变化）：只清缓存 + reload，用户无感；
     * - 只有 main 需要更新（代码/配置，几百 KB 级）：也静默；
     * - resources/internal 等大包变化：仍然走弹窗，避免用户无预期地等很久。
     */
    async function canUpdateSilently() {
        if (silentUpdateTried()) {
            return false;
        }
        if (!S() || !S().hasCompleteBundle) {
            return false;
        }
        const bundles = getAllBundles();
        const stale = [];
        const list = getInitBundles();
        for (let i = 0; i < list.length; i++) {
            const name = list[i];
            if (!bundles[name]) {
                return false;
            }
            if (!(await S().hasCompleteBundle(name, bundles[name]))) {
                stale.push(name);
            }
        }
        if (stale.length === 0) {
            return true;
        }
        return stale.length === 1 && stale[0] === 'main';
    }

    async function trySilentUpdate(check) {
        if (!(await canUpdateSilently())) {
            return false;
        }
        markSilentUpdateTried();
        log().info('silent update start');
        try {
            await performUpdate(check.desired, { quiet: true });
            return true;
        } catch (err) {
            log().warn('silent update failed, fallback to modal', err);
            clearSilentUpdateTried();
            return false;
        }
    }

    /**
     * 更新连续失败后的最后兜底：判定"现在能不能直接进游戏"。
     *
     * 优先回滚到页面内联的版本（通常是旧版本，包大多还在本地）；
     * 内联版本的包不齐时，再看新版本的包是否已经装全（对应"装完之后、
     * 记账之前失败"的情况，此时新包完整、只是快照没写下去）。
     *
     * 目的：新版本因为配额满 / 弱网 / CDN 边缘没生效而装不上时，用户不能
     * 被永远困在"重试"按钮上 —— 那个弹窗只有一个按钮，刷新后又回到同一个
     * 弹窗，等于彻底进不去游戏。先进旧版本，下次启动再更新。
     */
    async function fallbackBootAfterUpdateFailure() {
        try {
            const emb = embeddedBundles();
            const list = getInitBundles() || [];
            if (!list.length || !S() || !S().hasCompleteBundle) {
                return false;
            }
            let embReady = true;
            for (let i = 0; i < list.length; i++) {
                const name = list[i];
                const v = emb[name];
                if (!v || !(await S().hasCompleteBundle(name, v))) {
                    embReady = false;
                    break;
                }
            }
            if (embReady) {
                restoreEmbeddedBundles();
                log().info('fallback: rolled back to embedded release');
                return true;
            }
            // 内联版本的包已被清掉（例如 purge 之后才失败）：退而求其次，
            // 只要当前表（新版本）的 init 包已经完整，同样能启动。
            const cur = getAllBundles();
            for (let i = 0; i < list.length; i++) {
                const name = list[i];
                if (!cur[name] || !(await S().hasCompleteBundle(name, cur[name]))) {
                    return false;
                }
            }
            log().info('fallback: current release already complete, boot as is');
            return true;
        } catch (err) {
            log().warn('fallbackBootAfterUpdateFailure check failed', err);
            return false;
        }
    }

    async function promptAndUpdate(check) {
        if (updatePromptShown) {
            return false;
        }
        updatePromptShown = true;
        let updateFailCount = 0;
        const ui = getUi();
        if (ui && ui.ensureDom) {
            ui.ensureDom();
        }
        // Modal 只有一个按钮；点下去就进入更新流程。
        // 但弹框建不出来时（DOM 被清、body 还没就绪）不能当成「用户同意了」：
        // 那会静默下几十 MB 流量。这里宁可停在旧版本，玩家刷新一次就能拿到新版本。
        const agreed = ui && ui.showRuntimeUpdateModal ? await ui.showRuntimeUpdateModal() : true;
        if (agreed === false) {
            log().warn('update modal unavailable, keep current version');
            updatePromptShown = false;
            return false;
        }

        // Retry：等用户点按钮后再跑 performUpdate；失败不 throw，避免 bootGame 盖在失败层下
        const updateStartedAt = Date.now();
        while (true) {
            try {
                await performUpdate(check.desired);
                track('update', {
                    kind: (check && check.kind) || '',
                    ok: true,
                    ms: Date.now() - updateStartedAt,
                });
                return true;
            } catch (err) {
                log().error('update failed', err);
                // 新版本还没生效（CDN 未切换 / 边缘还在发旧 HTML）：重试没有意义，
                // 也不要清缓存 —— 直接继续用当前版本启动，提示用户稍后刷新。
                track('update', {
                    kind: (check && check.kind) || '',
                    ok: false,
                    ms: Date.now() - updateStartedAt,
                    code: (err && err.bzCode) || '',
                    error: String((err && err.message) || err).slice(0, 160),
                });
                if (err && err.bzCode === 'release-not-ready') {
                    if (ui && ui.hideRuntimeUpdateOverlay) {
                        ui.hideRuntimeUpdateOverlay();
                    }
                    // 先把内存表回滚成内联表：否则继续启动会按新表去找还没上传的
                    // zip，一路 404，最后变成启动失败白屏。
                    markNotReady(pendingReleaseV);
                    restoreEmbeddedBundles();
                    // 404/403 说明"旧 HTML 用新表拼出了新版本的路径"，
                    // 而 index.html 是 no-cache 的，强制重载一次基本就能拿到新表。
                    // reload 后若仍是旧 HTML，recentNotReady 会在 10 分钟内直接
                    // 用内联表启动，不会反复弹框。
                    if (err.bzMissing404 && forceReloadOnce('release404')) {
                        return true;
                    }
                    if (ui && ui.showUpdateToast) {
                        ui.showUpdateToast(txt('releaseNotReady'), 5000);
                    }
                    updatePromptShown = false;
                    return false;
                }

                // 连续失败两次：放弃这次更新，直接用现有可用版本进游戏。
                // 「重试」是唯一按钮，不降级就会变成死循环：点重试 → 失败 → 再点，
                // 或者关页面重进 → needsUpdate 仍为 true → 又弹同一个框。
                updateFailCount += 1;
                if (updateFailCount >= 2) {
                    const canBoot = await fallbackBootAfterUpdateFailure();
                    if (canBoot) {
                        log().warn(
                            'update failed twice, boot with available release',
                            updateFailCount,
                        );
                        track('update', {
                            kind: (check && check.kind) || '',
                            ok: false,
                            fallback: true,
                            reason: String((err && err.message) || err).slice(0, 120),
                        });
                        if (ui && ui.hideRuntimeUpdateOverlay) {
                            try {
                                ui.hideRuntimeUpdateOverlay();
                            } catch (_) {}
                        }
                        if (ui && ui.showUpdateToast) {
                            ui.showUpdateToast(txt('updateFallback'), 6000);
                        }
                        updatePromptShown = false;
                        return false;
                    }
                }
                if (ui && ui.showRuntimeUpdateError) {
                    try {
                        await ui.showRuntimeUpdateError(
                            txt('updateFailedWithReason', { reason: errorText(err) }),
                        );
                        continue;
                    } catch (uiErr) {
                        log().error('update retry UI unavailable', uiErr);
                        if (ui && ui.hideRuntimeUpdateOverlay) {
                            ui.hideRuntimeUpdateOverlay();
                        }
                        updatePromptShown = false;
                        return false;
                    }
                }
                if (ui && ui.hideRuntimeUpdateOverlay) {
                    ui.hideRuntimeUpdateOverlay();
                }
                updatePromptShown = false;
                return false;
            }
        }
    }

    /**
     * 预装遮罩的失败态兜底。
     *
     * 旧实现是"90 秒到点无条件藏遮罩"，本意是防止业务忘记关，但它分不清
     * "启动成功、遮罩残留"和"还在装 / 已经失败"。实测：瞬时 5xx 之后重试
     * 装大包要几分钟，90 秒遮罩一藏，页面就变纯黑屏 —— 既没文案也没按钮，
     * 用户只能自己猜着刷新。
     *
     * 现在的规则：
     * - 90s 已 boot：遮罩是残留，收掉；
     * - 90s 没 boot：保留遮罩，把 detail 换成"还在装"的提示，继续等；
     * - 240s 还没 boot：判定启动超时，切成失败态（文案 + 重新加载按钮）。
     */
    function armInitLoadingFailsafe() {
        setTimeout(function () {
            try {
                const u = getUi();
                if (hasBoot) {
                    if (u && u.closeInitBundlesLoading) {
                        u.closeInitBundlesLoading();
                    } else if (api().closeInitBundlesLoading) {
                        api().closeInitBundlesLoading();
                    }
                    return;
                }
                // 已经是失败态：文案和按钮都摆好了，别被"还在装"的提示盖掉
                // （否则会出现"安装失败"和"正在继续安装"同时显示的矛盾文案）
                const maskEl = global.document.getElementById('bz-init-bundles-loading');
                if (maskEl && maskEl.classList.contains('bz-init-failed')) {
                    return;
                }
                slowLoadingHint();
                setTimeout(function () {
                    try {
                        if (hasBoot) {
                            return;
                        }
                        showStartupFailure(txt('startupTimeout'));
                    } catch (_) {}
                }, 150000);
            } catch (_) {}
        }, 90000);
    }

    function slowLoadingHint() {
        try {
            const ui = getUi();
            if (!ui || !ui.setInitBundlesProgress) {
                return;
            }
            const el = global.document.getElementById('bz-init-bundles-loading');
            if (!el || el.classList.contains('bz-hidden')) {
                return;
            }
            const bar = el.querySelector('.bz-init-progress span');
            const current = bar ? parseFloat(bar.style.width) || 0 : 0;
            ui.setInitBundlesProgress(current, null, txt('slowNetwork'));
        } catch (_) {}
    }

    /** 把"哪个包 + 哪个版本 + 什么原因"拼成失败态的第二行 */
    function initFailDetail() {
        const f = lastInitFailure;
        if (!f) {
            return '';
        }
        return txt('initFailDetail', {
            bundle: f.bundle,
            version: f.version || '-',
            reason: f.reason,
        });
    }

    function showStartupFailure(message, detail) {
        const text = String(message || txt('startupFailed'));
        const sub = String(detail || '');
        log().error(text + (sub ? ' — ' + sub : ''));
        if (lastInitFailure && lastInitFailure.message) {
            log().error('first failing bundle detail:', lastInitFailure.message);
        }
        const ui = getUi();
        // 优先用"失败态遮罩"：文案 + 一个真的能点的重新加载按钮。
        // 之前只写 setInitBundlesProgress，而 90s 兜底会把遮罩整块藏掉，
        // 结果是纯黑屏；overlay 里的 Retry 又在隐藏层里点不到。
        let shown = false;
        if (ui && ui.setInitBundlesFailed) {
            try {
                ui.setInitBundlesFailed(text, sub);
                shown = true;
            } catch (_) {}
        }
        if (!shown && ui && ui.setInitBundlesProgress) {
            try {
                ui.setInitBundlesProgress(0, sub ? text + ' — ' + sub : text, '');
            } catch (_) {}
        }
        if (ui && ui.showRuntimeUpdateError) {
            try {
                const pending = ui.showRuntimeUpdateError(sub ? text + ' — ' + sub : text);
                // 这个 Promise 要等用户点重试才 settle；这里不接返回值，
                // 万一 UI 元素缺失内部 reject，会变成 unhandled rejection
                if (pending && typeof pending.catch === 'function') {
                    pending.catch(function () {});
                }
            } catch (_) {}
        }
    }

    function bootGame(reason) {
        if (hasBoot) {
            return;
        }
        hasBoot = true;
        if (reason) {
            log().warn('bootGame:', reason);
        } else {
            log().info('bootGame: starting Cocos engine');
        }

        function resolveEngineUrl(path) {
            return new URL(path, window.location.href).href;
        }

        function hideSplash() {
            const splash = document.getElementById('splashScreen');
            if (splash) {
                splash.style.display = 'none';
            }
        }

        function appendScriptOnce(src, attempt) {
            const scriptUrl = resolveEngineUrl(src);
            // 重试带一次 cache-bust：部分内嵌 WebView 会把失败的请求也缓存住，
            // 不带新参数重试会立刻再失败一次
            const finalUrl =
                attempt > 0
                    ? scriptUrl +
                      (scriptUrl.indexOf('?') >= 0 ? '&' : '?') +
                      'bzrtry=' +
                      attempt +
                      '_' +
                      Date.now()
                    : scriptUrl;
            return new Promise(function (resolve, reject) {
                const timer = setTimeout(function () {
                    reject(new Error('Script load timeout: ' + finalUrl));
                }, 60000);
                const scriptEl = document.createElement('script');
                scriptEl.charset = 'utf-8';
                scriptEl.type = 'text/javascript';
                scriptEl.src = finalUrl;
                const cleanup = function () {
                    clearTimeout(timer);
                    try {
                        if (scriptEl.parentNode) {
                            scriptEl.parentNode.removeChild(scriptEl);
                        }
                    } catch (_) {}
                };
                scriptEl.onload = function () {
                    clearTimeout(timer);
                    resolve();
                };
                scriptEl.onerror = function () {
                    cleanup();
                    reject(new Error('Failed to load script: ' + finalUrl));
                };
                document.head.appendChild(scriptEl);
            });
        }

        function appendScript(src) {
            return appendScriptOnce(src, 0).catch(function (err) {
                // 引擎脚本一次失败就整页白屏。移动端弱网、切后台、地铁进隧道都很常见，
                // 给一次重试机会；确实离线就不要再干等 60 秒。
                if (typeof navigator !== 'undefined' && navigator.onLine === false) {
                    throw err;
                }
                log().warn('engine script retry once', src, err);
                return new Promise(function (r) {
                    setTimeout(r, 800);
                }).then(function () {
                    return appendScriptOnce(src, 1);
                });
            });
        }

        function registerImportMapScript() {
            const writeJSON = getWriteJSON();
            if (!writeJSON) {
                return Promise.resolve();
            }
            const mapUrl = resolveEngineUrl(writeJSON);
            const importMapEl = document.createElement('script');
            importMapEl.type = 'systemjs-importmap';
            importMapEl.charset = 'utf-8';
            importMapEl.src = mapUrl;
            document.head.appendChild(importMapEl);
            if (typeof System === 'undefined' || !System.prepareImport) {
                return Promise.reject(new Error('System.prepareImport is not available'));
            }
            return System.prepareImport();
        }

        function runSystemImport() {
            const writeImport = getWriteImport();
            if (!writeImport) {
                return Promise.resolve();
            }
            if (typeof System === 'undefined' || !System.import) {
                return Promise.reject(new Error('System.import is not available'));
            }
            const match = writeImport.match(/System\.import\s*\(\s*['"]([^'"]+)['"]\s*\)/);
            if (!match) {
                return Promise.reject(new Error('invalid writeImport: ' + writeImport));
            }
            const entryUrl = new URL(match[1], window.location.href).href;
            return System.import(entryUrl);
        }

        const jsFiles = getWriteJS();
        let chain = Promise.resolve();
        for (let i = 0; i < jsFiles.length; i++) {
            (function (src) {
                chain = chain.then(function () {
                    return appendScript(src);
                });
            })(jsFiles[i]);
        }
        chain
            .then(function () {
                return registerImportMapScript();
            })
            .then(function () {
                return runSystemImport();
            })
            .catch(function (err) {
                log().error('engine script load failed:', err);
                return runSystemImport().catch(function (importErr) {
                    log().error('engine entry import failed:', importErr);
                    // 两段都失败：这里以前只打日志，然后照样把 splash 藏掉，
                    // 用户看到的是"进度条走完 → 纯背景色 → 什么都不发生"。
                    // 现在给出可见的错误层（#bz-runtime-update-overlay, z-index 100000）
                    showStartupFailure(txt('engineLoadFailed'));
                    throw importErr;
                });
            })
            .then(function () {
                hideSplash();
            })
            .catch(function (err) {
                // 走到这里说明引擎起不来：错误层已经在上面显示，
                // 仍然要收掉 splash，否则 splash 会一直盖在上面让人以为还在加载
                log().error('bootGame aborted:', err);
                hideSplash();
            });

        // 预装遮罩的兜底收尾：成功启动就收掉，没启动起来则不许藏（见 armInitLoadingFailsafe）
        armInitLoadingFailsafe();
    }

    async function unregisterStaleServiceWorkers(keepScopeHref) {
        if (!navigator.serviceWorker || !navigator.serviceWorker.getRegistrations) {
            return { unregistered: 0, needReload: false };
        }
        const regs = await navigator.serviceWorker.getRegistrations();
        const keep = new URL(keepScopeHref, location.origin);
        let keepPath = keep.pathname;
        if (!keepPath.endsWith('/')) {
            keepPath += '/';
        }

        function scopesEqual(scopeHref) {
            try {
                const s = new URL(scopeHref, location.origin);
                let p = s.pathname;
                if (!p.endsWith('/')) {
                    p += '/';
                }
                return s.origin === keep.origin && p === keepPath;
            } catch (_) {
                return false;
            }
        }

        function isOurSw(reg) {
            const workers = [reg.active, reg.waiting, reg.installing].filter(Boolean);
            for (let i = 0; i < workers.length; i++) {
                if (/\/sw\.js(\?|$)/i.test(workers[i].scriptURL || '')) {
                    return true;
                }
            }
            return false;
        }

        const controller = navigator.serviceWorker.controller;
        let unregistered = 0;
        let needReload = false;

        for (let i = 0; i < regs.length; i++) {
            const reg = regs[i];
            if (scopesEqual(reg.scope)) {
                continue;
            }
            // 只清理本插件的 sw.js，避免误伤同域其它业务 SW
            if (!isOurSw(reg)) {
                continue;
            }
            if (
                controller &&
                reg.active &&
                controller.scriptURL === reg.active.scriptURL
            ) {
                needReload = true;
            }
            try {
                const ok = await reg.unregister();
                if (ok) {
                    unregistered++;
                    log().info('unregistered stale SW', reg.scope);
                }
            } catch (err) {
                log().warn('unregister stale SW failed', reg.scope, err);
            }
        }
        return { unregistered: unregistered, needReload: needReload };
    }

    /**
     * 激活 waiting SW，并尽量等到 controllerchange，避免 reload 仍由旧 SW 控制
     */
    async function activateWaitingWorker(reg, timeoutMs) {
        if (!reg) {
            return false;
        }
        const waiting = reg.waiting;
        if (!waiting) {
            return false;
        }
        const timeout = typeof timeoutMs === 'number' ? timeoutMs : 8000;
        await new Promise(function (resolve) {
            let done = false;
            function finish() {
                if (done) {
                    return;
                }
                done = true;
                try {
                    navigator.serviceWorker.removeEventListener('controllerchange', onChange);
                } catch (_) {}
                resolve();
            }
            function onChange() {
                finish();
            }
            navigator.serviceWorker.addEventListener('controllerchange', onChange);
            try {
                waiting.postMessage({ what: 'skipWaiting' });
            } catch (_) {
                finish();
                return;
            }
            setTimeout(finish, timeout);
        });
        return true;
    }

    async function registerSw(options) {
        options = options || {};
        // publishVersion 随 Bundle/配置变；runtimeVersion 仅脚本变。用前者避免旧 sw.js 粘住 knownBundles
        const bust = getPublishVersion() || getRuntimeVersion();
        const scopePath = R().resolveBaseRoute();
        const scopeHref = new URL(scopePath, location.origin).href;
        let swUrl = scopePath + 'sw.js?v=' + encodeURIComponent(bust);
        // debug 只看页面 ?bzdebug=1，不要写进 sw.js URL（否则关掉后仍会粘在 SW location 上）

        // 换部署路径后同 origin 可能残留多个 sw.js；只保留当前 scope
        const cleanup = await unregisterStaleServiceWorkers(scopeHref);
        if (cleanup.unregistered) {
            log().info('stale SW cleaned', cleanup.unregistered);
        }

        const reg = await withTimeout(
            navigator.serviceWorker.register(swUrl, {
                scope: scopePath,
                // 默认 updateViaCache='imports'，SW 主脚本仍按 HTTP 缓存规则处理。
                // 我们的 sw.js 是 no-cache 的，但边缘/中间缓存仍可能给出旧副本，
                // 发版后就出现"HTML 是新的、SW 还是旧的"。置为 none 强制每次校验。
                updateViaCache: 'none',
            }),
            15000,
            'serviceWorker.register',
        );
        if (reg.installing) {
            await new Promise(function (resolve) {
                const w = reg.installing;
                w.addEventListener('statechange', function () {
                    if (w.state === 'installed' || w.state === 'activated') {
                        resolve();
                    }
                });
                setTimeout(resolve, 10000);
            });
        }
        // 更新安装完成后可能停在 waiting：只有「马上要 reload」的调用方才主动激活。
        // 日常启动不激活 —— 否则旧 SW 被终止，老页面会短暂失去 controller。
        if (options.activateWaiting) {
            try {
                await activateWaitingWorker(reg, 5000);
            } catch (_) {}
        }
        if (!navigator.serviceWorker.controller && reg.active) {
            log().info('SW registered, waiting for controller on next navigation');
        }

        // 若刚注销的是正在控制页面的旧 scope SW，需要 reload 一次让当前 SW 接管
        // 熔断用 URL ?_bzsw=1，避免 sessionStorage 不可用时死循环
        if (cleanup.needReload) {
            let urlObj = null;
            try {
                urlObj = new URL(location.href);
            } catch (_) {}
            if (urlObj && urlObj.searchParams.get('_bzsw') === '1') {
                try {
                    urlObj.searchParams.delete('_bzsw');
                    history.replaceState(null, '', urlObj.href);
                } catch (_) {}
                log().warn('SW scope reload already attempted; continue without second reload');
            } else {
                log().info('reloading to activate current SW scope', scopeHref);
                try {
                    if (urlObj) {
                        urlObj.searchParams.set('_bzsw', '1');
                        location.replace(urlObj.href);
                    } else {
                        location.reload();
                    }
                } catch (_) {
                    location.reload();
                }
                return null;
            }
        } else {
            try {
                const u = new URL(location.href);
                if (u.searchParams.has('_bzsw')) {
                    u.searchParams.delete('_bzsw');
                    history.replaceState(null, '', u.href);
                }
            } catch (_) {}
        }

        log().info('SW active scope=', reg.scope);
        return reg;
    }

    /**
     * 线上自检：控制台执行 BundleZipper.shellReport()
     * 返回 { total, immutable, fixed, cached }，用于确认 shell 缓存是否真的铺满。
     */
    function shellReport(timeoutMs) {
        timeoutMs = timeoutMs || 2000;
        return new Promise(function (resolve) {
            if (!navigator.serviceWorker || !navigator.serviceWorker.controller) {
                resolve(null);
                return;
            }
            const id = 'bz-shell-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);
            let done = false;
            function finish(report) {
                if (done) {
                    return;
                }
                done = true;
                try {
                    navigator.serviceWorker.removeEventListener('message', onMsg);
                } catch (_) {}
                resolve(report || null);
            }
            function onMsg(event) {
                const data = event.data || {};
                if (data.what === 'shellReport' && data.id === id) {
                    finish(data.report || null);
                }
            }
            navigator.serviceWorker.addEventListener('message', onMsg);
            try {
                navigator.serviceWorker.controller.postMessage({ what: 'shellReport', id: id });
            } catch (_) {
                finish(null);
                return;
            }
            setTimeout(function () {
                finish(null);
            }, timeoutMs);
        });
    }

    function askSwKnownBundlesFp(timeoutMs) {
        timeoutMs = timeoutMs || 3000;
        return new Promise(function (resolve) {
            if (!navigator.serviceWorker || !navigator.serviceWorker.controller) {
                resolve('');
                return;
            }
            const id = 'bz-fp-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);
            let done = false;
            function finish(fp) {
                if (done) {
                    return;
                }
                done = true;
                try {
                    navigator.serviceWorker.removeEventListener('message', onMsg);
                } catch (_) {}
                resolve(fp || '');
            }
            function onMsg(event) {
                const data = event.data || {};
                if (data.what === 'knownBundles' && data.id === id) {
                    finish(data.fp || '');
                }
            }
            navigator.serviceWorker.addEventListener('message', onMsg);
            try {
                navigator.serviceWorker.controller.postMessage({ what: 'getKnownBundles', id: id });
            } catch (_) {
                finish('');
                return;
            }
            setTimeout(function () {
                finish('');
            }, timeoutMs);
        });
    }

    /** 绕过缓存拉最新 sw.js，解析其中 knownBundles 指纹 */
    async function fetchDeployedBundlesFp() {
        try {
            const scopePath = R().resolveBaseRoute ? R().resolveBaseRoute() : './';
            const swUrl = scopePath + 'sw.js?_bzfp=' + Date.now();
            const resp = await fetchWithTimeout(swUrl, { cache: 'no-store' }, 4000);
            if (!resp || !resp.ok) {
                return '';
            }
            const text = await resp.text();
            const m = text.match(/knownBundles:\s*(\{[\s\S]*?\})\s*,\s*initBundles:/);
            if (!m) {
                return '';
            }
            const bundles = JSON.parse(m[1]);
            return R().fingerprintBundles ? R().fingerprintBundles(bundles) : '';
        } catch (err) {
            log().debug && log().debug('fetchDeployedBundlesFp failed', err);
            return '';
        }
    }

    /**
     * 重新部署后若浏览器缓存了旧 index.html，页面 allBundles 会与新 sw.js 不一致，
     * 进而去拉已下线的 {bundle}.{oldMd5}.zip → 404。检测到则强制绕过缓存刷新一次。
     * 熔断用 URL ?_bzts=（不依赖 sessionStorage，兼容无痕/WebView）。
     */
    async function reloadIfPageSwBundlesMismatch() {
        // 刚判定过"新版本还没生效"就不要再图一致性地 reload 了：
        // 这时远端表比内联表新是正常的，刷多少次都一样。
        if (recentNotReady()) {
            return false;
        }
        const pageFp = R().fingerprintBundles ? R().fingerprintBundles(getAllBundles()) : '';
        if (!pageFp) {
            return false;
        }
        let deployFp = await fetchDeployedBundlesFp();
        if (!deployFp) {
            deployFp = await askSwKnownBundlesFp();
        }
        if (!deployFp || deployFp === pageFp) {
            return false;
        }
        let urlObj;
        try {
            urlObj = new URL(location.href);
        } catch (_) {
            return false;
        }
        if (urlObj.searchParams.has('_bzts')) {
            log().error(
                'page/deploy allBundles mismatch after reload; check deploy. pageFp=',
                pageFp,
                'deployFp=',
                deployFp,
            );
            return false;
        }
        log().warn(
            'stale index.html suspected (allBundles != deployed sw.js), reloading. pageFp=',
            pageFp,
            'deployFp=',
            deployFp,
        );
        try {
            urlObj.searchParams.set('_bzts', String(Date.now()));
            location.replace(urlObj.href);
        } catch (_) {
            location.reload();
        }
        return true;
    }

    function installSwDebugLogBridge() {
        if (!navigator.serviceWorker || global.__bundleZipperSwDebugBridge) {
            return;
        }
        global.__bundleZipperSwDebugBridge = true;
        navigator.serviceWorker.addEventListener('message', function (event) {
            const data = event.data || {};
            if (data.what !== 'bzDebugLog' || !data.args) {
                return;
            }
            if (!/[?&]bzdebug=1(?:&|$)/.test(location.search || '')) {
                return;
            }
            try {
                console.log.apply(console, ['[BundleZipper][debug]'].concat(data.args));
            } catch (_) {}
        });
    }

    async function controllerMatchesPage() {
        if (!global.navigator || !navigator.serviceWorker || !navigator.serviceWorker.controller) {
            return false;
        }
        const pageFp = R().fingerprintBundles ? R().fingerprintBundles(getAllBundles()) : '';
        if (!pageFp) {
            return false;
        }
        const swFp = await askSwKnownBundlesFp(1500);
        return !!swFp && swFp === pageFp;
    }

    async function syncNetworkInterceptMode(preferSw) {
        const spill = !!(S() && S().hasSessionSpill && S().hasSessionSpill());
        // memory 持久层与 SW 进程隔离：绝不能 defer 给 SW
        const memoryStore = !!(S() && S().getStorageKind && S().getStorageKind() === 'memory');
        const matched = preferSw ? await controllerMatchesPage() : false;
        const defer = !!matched && !spill && !memoryStore;
        const network = api().Network;
        if (!network) {
            return defer;
        }
        if (defer) {
            network.setDeferToServiceWorker(true);
            log().info('network intercept deferred to SW');
        } else {
            // 版本不一致、session spill、memory、无 controller：必须走页面拦截
            network.install({ deferToServiceWorker: false });
            network.setDeferToServiceWorker(false);
            if (preferSw && navigator.serviceWorker && navigator.serviceWorker.controller && !matched) {
                log().info('network intercept kept on page (SW version table differs)');
            } else if (spill) {
                log().info('network intercept forced to page (session spill)');
            } else if (memoryStore) {
                log().info('network intercept forced to page (memory storage)');
            }
        }
        return defer;
    }

    /**
     * 无 SW 时的第一点优化：提前建连。
     *
     * 页面模式拦不到 parser 插入的 <script src>，那批请求的顺序改不了，
     * 但 TLS 握手可以提前 —— 给静态资源域名挂 preconnect / dns-prefetch，
     * 首屏那 40 个 shell 文件的第一个请求就能省掉一次 DNS + 握手。
     */
    function injectCdnHints() {
        try {
            const doc = global.document;
            if (!doc || !doc.head) {
                return;
            }
            const raw = api().cdnAddress || '';
            if (!raw) {
                return;
            }
            const origin = new URL(raw, location.href).origin;
            if (!origin || origin === location.origin) {
                return;
            }
            const marker = 'bz-cdn-hint';
            if (doc.querySelector('link[data-' + marker + ']')) {
                return;
            }
            const frag = doc.createDocumentFragment();
            ['preconnect', 'dns-prefetch'].forEach(function (rel) {
                const link = doc.createElement('link');
                link.rel = rel;
                link.href = origin;
                link.setAttribute('data-' + marker, '1');
                if (rel === 'preconnect') {
                    link.crossOrigin = 'anonymous';
                }
                frag.appendChild(link);
            });
            doc.head.appendChild(frag);
            log().info('cdn hints injected', origin);
        } catch (_) {}
    }

    async function startPageMode() {
        log().info('mode: page intercept', 'storage=', S().getStorageKind());
        injectCdnHints();
        // 无 SW 时也尽量用线上 sw.js（若存在）或跳过；page 模式主要靠 no-cache meta
        try {
            if (await reloadIfPageSwBundlesMismatch()) {
                return;
            }
        } catch (_) {}
        await syncNetworkInterceptMode(false);
        const ready = await ensureInitBundlesInstalled({ useInitLoadingUi: true });
        if (!ready) {
            showStartupFailure(txt('initInstallFailed'), initFailDetail());
            return;
        }
        await syncNetworkInterceptMode(false);
        await syncMetaSnapshot(desiredSnapshot());
        bootGame();
    }

    async function startSwMode() {
        log().info('mode: service worker', 'storage=', S().getStorageKind());
        try {
            const reg = await registerSw();
            if (!reg) {
                // 已触发 scope reload，勿继续预装/boot
                return;
            }
            if (await reloadIfPageSwBundlesMismatch()) {
                return;
            }
            const ready = await ensureInitBundlesInstalled({ useInitLoadingUi: true });
            if (!ready) {
                showStartupFailure(txt('initInstallFailed'), initFailDetail());
                return;
            }
            // 只有版本表和当前页面一致的 SW 才能接管，否则继续页面拦截
            await syncNetworkInterceptMode(!!navigator.serviceWorker.controller);
        } catch (err) {
            log().warn('SW register failed, fallback page mode', err);
            return startPageMode();
        }
        await syncMetaSnapshot(desiredSnapshot());
        bootGame();
    }

    // 便于自测/线上排查：BundleZipper.classifyUpdate(desired, confirmed)
    api().classifyUpdate = classifyUpdate;
    api().desiredSnapshot = desiredSnapshot;
    // 便于自测：BundleZipper.applyRemoteBundles({main:'..'}) 手动覆盖内联表
    api().applyRemoteBundles = applyRemoteBundles;
    api().getAllBundles = getAllBundles;
    // 便于线上自检：BundleZipper.shellReport() 查看 shell 缓存铺了多少
    api().shellReport = shellReport;
    // 便于线上自检：BundleZipper.telemetry() 取最近 60 条安装/更新事件
    api().telemetry = telemetry;
    // 便于自测：BundleZipper.checkPublishVersion() 手动跑一次批号校验
    api().checkPublishVersion = ensurePublishVersion;

    /**
     * 发布版本号刷新：
     * - 构建写入 bz-publish.json（每次部署内容变则 v 变）
     * - 启动时 no-store 拉取远程，比对 v / allBundles / URL ?bzv=
     * - 不一致则 location.replace 到 ?bzv=<新v>（保留其它 query）
     * - CDN 忽略 query 时追加一次 _bzforce 时间戳强刷
     * @returns {Promise<boolean>} true 表示已发起跳转，调用方应停止后续逻辑
     */
    async function ensurePublishVersion() {
        embeddedBundles();
        const embedded = getPublishVersion();
        const pageFp = R().fingerprintBundles
            ? R().fingerprintBundles(getAllBundles())
            : '';

        let remoteV = '';
        let remoteFp = '';
        let remoteData = null;
        try {
            const base = R().resolveBaseRoute ? R().resolveBaseRoute() : './';
            const url = base + 'bz-publish.json?_=' + Date.now();
            const resp = await fetchWithTimeout(url, { cache: 'no-store' }, 5000);
            if (resp && resp.ok) {
                remoteData = await resp.json();
                remoteV = remoteData && remoteData.v ? String(remoteData.v) : '';
                if (remoteData && remoteData.allBundles && R().fingerprintBundles) {
                    remoteFp = R().fingerprintBundles(remoteData.allBundles);
                }
            }
        } catch (err) {
            log().warn('fetch bz-publish.json failed', err);
        }

        const targetV = remoteV || embedded;
        if (!targetV) {
            return false;
        }

        let urlObj;
        try {
            urlObj = new URL(location.href);
        } catch (_) {
            return false;
        }
        const urlV = urlObj.searchParams.get('bzv') || '';
        const hasForce = urlObj.searchParams.has('_bzforce');

        // 判"是否需要换 HTML"只看内容：内联批号 vs 远端批号。
        // 以前把 urlV !== targetV 也算进来，导致"URL 里没有 bzv 参数"被误判成
        // 发布了新版本（日志会打出 embedded= remote= 一模一样的假警报），
        // 每次都白记一个 pendingReleaseV。只有拉不到远端时才退回看 URL。
        const versionMismatch = remoteV
            ? remoteV !== embedded
            : urlV !== targetV;

        // 批号覆盖全量表：批号一致 = 线上没有任何内容变化。
        // 仍然用远端表覆盖内联表（防御 HTML 被缓存的情况，幂等、无副作用）。
        if (!versionMismatch) {
            clearNotReady();
            // 批号已经对上了：把上一轮强刷留下的标记摘掉，
            // 否则以后遇到"CDN 忽略 query"再想强刷会被 hasForce 熔断直接放弃
            cleanupUrlFlags();
            if (remoteData && remoteData.allBundles) {
                applyRemoteBundles(remoteData.allBundles);
            }
            return false;
        }

        // 刚探测过"新版本还没传上来"（10 分钟内）：直接用内联表启动，
        // 既不弹框也不 reload，避免每次开页面都闪一下更新提示。
        if (recentNotReady()) {
            restoreEmbeddedBundles();
            log().warn('release not ready recently, stay on embedded bundles');
            return false;
        }

        // 表先覆盖：这样后面的分档判断拿到的是"线上应该是什么样"，
        // 才能区分是引擎/lib/init 变了，还是只有玩法包变了。
        if (remoteData && remoteData.allBundles) {
            applyRemoteBundles(remoteData.allBundles);
        }

        // 批号不一致：不在这里直接跳转。
        // 直接跳 = 用户先看到一次无声刷新，然后才轮到弹框，等于两次重载。
        // 改成记下目标批号，由分档后的更新流程统一处理：
        //   弹框 → 安装/记账 → reload 时带上新 bzv，一次性换掉 HTML。
        if (urlV !== targetV) {
            pendingReleaseV = targetV;
            log().info(
                'new release detected, defer reload to update flow',
                'embedded=',
                embedded || '(none)',
                'remote=',
                remoteV || '(none)',
                'url bzv=',
                urlV || '(none)',
                '→',
                targetV,
            );
            return false;
        }

        // 走到这里说明 URL 上的 bzv 已经是目标批号，但 HTML 内联的批号仍不一致，
        // 即"CDN 忽略了 query、HTML 还是旧的"。此时表已覆盖，功能上是安全的，
        // 只做一次 _bzforce 强刷尝试，失败就放弃（避免无限刷新）。
        //
        // URL 熔断（不依赖 sessionStorage）：bzv 已对且强刷过仍不一致 → 放弃
        if (urlV === targetV && hasForce) {
            log().error(
                'publishVersion still mismatched after forced reload',
                'embedded=',
                embedded,
                'remote=',
                remoteV,
                'url=',
                urlV,
                'pageFp=',
                pageFp,
                'remoteFp=',
                remoteFp,
            );
            return false;
        }

        if (urlV === targetV && !hasForce) {
            urlObj.searchParams.set('bzv', targetV);
            urlObj.searchParams.set('_bzforce', String(Date.now()));
            urlObj.searchParams.delete('_bzts');
            log().warn('publishVersion mismatch persists, force bust with _bzforce', targetV);
            try {
                location.replace(urlObj.href);
            } catch (_) {
                location.reload();
            }
            return true;
        }

        return false;
    }

    async function start() {
        const ui = getUi();
        if (ui && ui.ensureDom) {
            ui.ensureDom();
        }

        // 启动全程兜底：即使卡在 storage/预装，也不让遮罩在手机上永久盖住
        armInitLoadingFailsafe();

        installSwDebugLogBridge();

        // 先做发布版本校验，避免带着旧 index.html 去装已下线的 zip
        try {
            if (await ensurePublishVersion()) {
                return;
            }
        } catch (err) {
            log().warn('ensurePublishVersion failed', err);
        }

        if (!S() || !S().resolvePersistent) {
            showStartupFailure(txt('storageUnavailable'));
            return;
        }

        await S().resolvePersistent();
        // resolvePersistent 是三层降级（Cache API → IndexedDB → 内存），永远不会返回空，
        // 所以上面那句 showStartupFailure 基本是死代码。真正要告诉用户的是"降级到了内存"：
        // 功能上能跑，但刷新即丢，每次冷启都要重下 resources（61 MB）。
        const storageKind = S().getStorageKind ? S().getStorageKind() : '';
        if (storageKind === 'memory') {
            log().warn('storage fell back to memory; every cold start will re-download bundles');
            const memUi = getUi();
            if (memUi && memUi.showUpdateToast) {
                try {
                    memUi.showUpdateToast(txt('cacheUnavailable'), 6000);
                } catch (_) {}
            }
            track('storage', { kind: 'memory' });
        }
        // 优先用 Web Locks 表示"这个标签还活着"；不支持时才退回 localStorage 心跳
        const presenceLock = !!(S().startTabPresence && S().startTabPresence());
        if (!presenceLock && S().touchThisTab) {
            S().touchThisTab();
            setInterval(function () {
                try {
                    S().touchThisTab();
                } catch (_) {}
            }, 5000);
        }
        try {
            await S().migrateAbsoluteKeysToStable();
        } catch (err) {
            log().warn('migrateAbsoluteKeysToStable failed', err);
        }
        log().info(
            'startup',
            'runtimeVersion=',
            getRuntimeVersion(),
            'publishVersion=',
            getPublishVersion(),
            'initBundles=',
            getInitBundles().join(',') || '(empty)',
            'storage=',
            S().getStorageKind() || '(pending)',
        );
        track('startup', {
            runtimeVersion: getRuntimeVersion(),
            publishVersion: getPublishVersion(),
            storage: S().getStorageKind() || '(pending)',
            sw: canUseServiceWorker(),
        });

        // 检查更新失败不能拖垮启动：内联表 + 已有缓存足以把游戏跑起来。
        // 以前这里没有保护，listStaleCacheKeys 之类的存储调用一旦抛错就会
        // 一路冒到最外层 catch，变成"启动失败"白屏 —— 一次存储抖动就该降级，
        // 不该让玩家进不去游戏。
        let check = { needed: false, kind: 'none' };
        try {
            check = await needsUpdate();
        } catch (err) {
            log().warn('needsUpdate failed, start with embedded bundles', err);
            track('updateCheckError', {
                message: err && err.message ? String(err.message).slice(0, 120) : String(err),
            });
            try {
                restoreEmbeddedBundles();
            } catch (_) {}
            check = { needed: false, kind: 'none' };
        }
        if (check.needed) {
            // 任何内容变化（含玩法包）都弹框：发版不频繁，让用户知道自己在更新什么。
            // 只有 full（老快照 / 首启脏缓存）保留"先试静默"的迁移路径，避免首次进入就弹窗。
            if (check.kind === 'full') {
                const silent = await trySilentUpdate(check);
                if (silent) {
                    return;
                }
            }
            const reloading = await promptAndUpdate(check);
            if (reloading) {
                return;
            }
        }

        if (canUseServiceWorker()) {
            await startSwMode();
        } else {
            await startPageMode();
        }
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', function () {
            start().catch(function (err) {
                showStartupFailure(txt('startupFailedWithReason', { reason: errorText(err) }));
            });
        });
    } else {
        start().catch(function (err) {
            showStartupFailure(txt('startupFailedWithReason', { reason: errorText(err) }));
        });
    }
})(window);
