/**
 * 存储适配：持久层 Cache API → IndexedDB → Memory，外加会话临时层
 * 配额满时整 Bundle 从持久挤到会话临时
 */
(function (global) {
    const DB_NAME = 'bundle_zipper_storage_v1';
    const DB_VERSION = 1;
    const STORE = 'entries';
    const KEY_SEP = '\x1e';

    let persistentApi = null;
    let sessionApi = null;
    let accessOrder = [];
    /** 本页生命周期内是否发生过持久→session 挤出（SW 看不到页面 memory） */
    let sessionSpillActive = false;

    function markSessionSpill() {
        sessionSpillActive = true;
        const network = api().Network;
        if (network && network.install && network.setDeferToServiceWorker) {
            network.install({ deferToServiceWorker: false });
            network.setDeferToServiceWorker(false);
            log().info('session spill, keep page intercept');
        }
    }

    function hasSessionSpill() {
        return sessionSpillActive;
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

    function log() {
        return R().Logger || console;
    }

    function requestKey(request) {
        if (typeof request === 'string') {
            return request;
        }
        if (request && request.url) {
            return request.url;
        }
        return String(request);
    }

    function headersToPlain(headers) {
        const out = [];
        if (!headers || !headers.forEach) {
            return out;
        }
        headers.forEach(function (value, name) {
            out.push([name, value]);
        });
        return out;
    }

    function plainToHeaders(pairs) {
        const headers = new Headers();
        if (!pairs) {
            return headers;
        }
        for (let i = 0; i < pairs.length; i++) {
            headers.append(pairs[i][0], pairs[i][1]);
        }
        return headers;
    }

    function entryToResponse(entry) {
        return new Response(entry.body, {
            status: entry.status || 200,
            statusText: entry.statusText || 'OK',
            headers: plainToHeaders(entry.headers),
        });
    }

    async function responseToEntry(response) {
        return {
            body: await response.arrayBuffer(),
            status: response.status,
            statusText: response.statusText,
            headers: headersToPlain(response.headers),
        };
    }

    function touchAccess(cacheName) {
        const idx = accessOrder.indexOf(cacheName);
        if (idx >= 0) {
            accessOrder.splice(idx, 1);
        }
        accessOrder.push(cacheName);
    }

    /**
     * 会话层（内存）总容量上限。
     *
     * session 是"配额满了就往这里挤"的兜底，本身没有任何回收机制：
     * 不设上限的话，Cache Storage 只给 1 GB 左右的设备（如 iOS）
     * 会把 61 MB 的 resources 甚至 188 MB 的玩法包整个读进内存，
     * 结果不是安装失败，而是浏览器直接把整页杀掉 —— 用户看到的是白屏。
     *
     * 上限 1024 MB：能放下 init 包 + 四五个大玩法包，几乎覆盖"配额满了还想继续玩"的场景；
     * 仍然是个硬阈值，超过就清掉别的包腾地方，还超就明确失败，不会无限吃内存。
     * 注意这个值已经明显高于低端机（2 GB RAM）的可用 JS 堆，真机若出现 OOM / 页面被回收，
     * 优先按设备内存（navigator.deviceMemory）单独降档，而不是整体下调。
     */
    const SESSION_MAX_BYTES = 1024 * 1024 * 1024;

    /**
     * 会话层实际生效的上限。
     *
     * 1024 MB 是给正常机器的（4 GB 以上），但低端机上这个阈值永远走不到 ——
     * 光 resources 一个包解压峰值就够把标签页顶掉，结果不是"被上限拦住"，
     * 而是浏览器直接把页面回收，用户看到白屏，日志里什么也留不下。
     *
     * navigator.deviceMemory 是设备内存档位（0.25/0.5/1/2/4/8），不是可用堆，
     * 但 2 GB 及以下的机器按 512 MB 收敛明显更安全；取不到这个 API 时保持 1024 MB。
     */
    function sessionMaxBytes() {
        try {
            const dm = Number(global.navigator && global.navigator.deviceMemory);
            if (dm > 0 && dm <= 2) {
                return 512 * 1024 * 1024;
            }
        } catch (_) {}
        return SESSION_MAX_BYTES;
    }

    function createMemoryCachesApi() {
        const stores = Object.create(null);
        let usedBytes = 0;
        let capLogged = false;

        function bucketBytes(bucket) {
            let total = 0;
            if (!bucket) {
                return 0;
            }
            for (const key in bucket) {
                if (Object.prototype.hasOwnProperty.call(bucket, key)) {
                    total += bucket[key] && bucket[key].bytes ? bucket[key].bytes : 0;
                }
            }
            return total;
        }

        function getBucket(name) {
            if (!stores[name]) {
                stores[name] = Object.create(null);
            }
            return stores[name];
        }

        return {
            kind: 'memory',
            async open(name) {
                const bucket = getBucket(name);
                return {
                    async match(request) {
                        const entry = bucket[requestKey(request)];
                        return entry ? entryToResponse(entry) : undefined;
                    },
                    async put(request, response) {
                        const entry = await responseToEntry(response);
                        entry.bytes = entry.body && entry.body.byteLength ? entry.body.byteLength : 0;
                        const key = requestKey(request);
                        const prev = bucket[key];
                        const delta = entry.bytes - (prev && prev.bytes ? prev.bytes : 0);
                        const maxBytes = sessionMaxBytes();
                        if (!capLogged) {
                            capLogged = true;
                            if (maxBytes !== SESSION_MAX_BYTES) {
                                log().info(
                                    'session cap downgraded for low-memory device',
                                    Math.round(maxBytes / 1048576) + 'MB',
                                );
                            }
                        }
                        if (delta > 0 && usedBytes + delta > maxBytes) {
                            // 先腾掉别的包（session 本来就是最后兜底，丢弃可接受）
                            for (const other in stores) {
                                if (!Object.prototype.hasOwnProperty.call(stores, other) || other === name) {
                                    continue;
                                }
                                usedBytes -= bucketBytes(stores[other]);
                                delete stores[other];
                                if (usedBytes + delta <= maxBytes) {
                                    break;
                                }
                            }
                        }
                        if (delta > 0 && usedBytes + delta > maxBytes) {
                            const err = new Error(
                                'device cache unavailable, memory cap ' +
                                    Math.round(maxBytes / 1048576) +
                                    ' MB exceeded',
                            );
                            err.name = 'QuotaExceededError';
                            throw err;
                        }
                        bucket[key] = entry;
                        usedBytes += delta;
                    },
                    async keys() {
                        return Object.keys(bucket);
                    },
                    async delete(request) {
                        const key = requestKey(request);
                        const prev = bucket[key];
                        if (prev && prev.bytes) {
                            usedBytes -= prev.bytes;
                        }
                        delete bucket[key];
                        return true;
                    },
                };
            },
            async has(name) {
                const bucket = stores[name];
                return !!(bucket && Object.keys(bucket).length);
            },
            async delete(name) {
                usedBytes -= bucketBytes(stores[name]);
                delete stores[name];
                return true;
            },
            async keys() {
                return Object.keys(stores);
            },
            _dumpBucket(name) {
                return stores[name] || null;
            },
            _setBucket(name, bucket) {
                usedBytes -= bucketBytes(stores[name]);
                stores[name] = bucket || Object.create(null);
                usedBytes += bucketBytes(stores[name]);
            },
            _usedBytes() {
                return usedBytes;
            },
        };
    }

    function openIndexedDB() {
        return new Promise(function (resolve, reject) {
            if (!global.indexedDB) {
                reject(new Error('IndexedDB unavailable'));
                return;
            }
            let settled = false;
            const timer = setTimeout(function () {
                if (settled) {
                    return;
                }
                settled = true;
                reject(new Error('IndexedDB open timeout'));
            }, 5000);
            const req = global.indexedDB.open(DB_NAME, DB_VERSION);
            req.onerror = function () {
                if (settled) {
                    return;
                }
                settled = true;
                clearTimeout(timer);
                reject(req.error || new Error('IndexedDB open failed'));
            };
            req.onupgradeneeded = function () {
                const db = req.result;
                if (!db.objectStoreNames.contains(STORE)) {
                    db.createObjectStore(STORE);
                }
            };
            req.onsuccess = function () {
                if (settled) {
                    try {
                        req.result.close();
                    } catch (_) {}
                    return;
                }
                settled = true;
                clearTimeout(timer);
                resolve(req.result);
            };
        });
    }

    function idbKey(cacheName, url) {
        return cacheName + KEY_SEP + url;
    }

    /**
     * IDB 的键是 "cacheName\x1eurl"。按前缀查必须用 KeyRange，不能全库游标扫：
     * 一个 resources 包 2561 条、整库上万条，全库扫一次是几万次 cursor 步进，
     * 低端机（页面拦截 + IDB 后端）上是秒级开销，而且每次冷启要扫好几遍。
     * 字符串键按 UTF-16 序比较，prefix + \uffff 就是"所有以 prefix 开头的键"的上界。
     */
    function idbPrefixRange(prefix) {
        try {
            if (typeof IDBKeyRange === 'undefined') {
                return undefined;
            }
            return IDBKeyRange.bound(prefix, prefix + '\uffff');
        } catch (_) {
            return undefined;
        }
    }

    function idbRun(db, mode, fn) {
        return new Promise(function (resolve, reject) {
            const tx = db.transaction(STORE, mode);
            const store = tx.objectStore(STORE);
            fn(store, tx, resolve, reject);
            tx.onerror = function () {
                reject(tx.error || new Error('IndexedDB transaction failed'));
            };
        });
    }

    function createIndexedDBCachesApi(db) {
        // "有哪些 cache" 是列全库键才能得到的，安装一个包会被连续问好几次。
        // 1 秒内复用同一份结果，写入/删除时立即失效。
        let namesCache = null;
        let namesCacheAt = 0;
        const invalidateNames = function () {
            namesCache = null;
            namesCacheAt = 0;
        };
        return {
            kind: 'indexeddb',
            _invalidateNames: invalidateNames,
            async open(name) {
                const cacheName = name;
                return {
                    async match(request) {
                        const key = idbKey(cacheName, requestKey(request));
                        const entry = await idbRun(db, 'readonly', function (store, tx, resolve, reject) {
                            const req = store.get(key);
                            req.onsuccess = function () {
                                resolve(req.result || null);
                            };
                            req.onerror = function () {
                                reject(req.error);
                            };
                        });
                        return entry ? entryToResponse(entry) : undefined;
                    },
                    async put(request, response) {
                        invalidateNames();
                        const key = idbKey(cacheName, requestKey(request));
                        const entry = await responseToEntry(response);
                        await idbRun(db, 'readwrite', function (store, tx, resolve, reject) {
                            const req = store.put(entry, key);
                            req.onsuccess = function () {
                                resolve();
                            };
                            req.onerror = function () {
                                reject(req.error);
                            };
                        });
                    },
                    async delete(request) {
                        const key = idbKey(cacheName, requestKey(request));
                        await idbRun(db, 'readwrite', function (store, tx, resolve, reject) {
                            const req = store.delete(key);
                            req.onsuccess = function () {
                                resolve(true);
                            };
                            req.onerror = function () {
                                reject(req.error);
                            };
                        });
                        return true;
                    },
                    async count() {
                        const prefix = cacheName + KEY_SEP;
                        return idbRun(db, 'readonly', function (store, tx, resolve, reject) {
                            const req = store.count(idbPrefixRange(prefix));
                            req.onsuccess = function () {
                                resolve(req.result || 0);
                            };
                            req.onerror = function () {
                                reject(req.error);
                            };
                        });
                    },
                    async keys() {
                        const prefix = cacheName + KEY_SEP;
                        return idbRun(db, 'readonly', function (store, tx, resolve, reject) {
                            const keys = [];
                            const req = store.openCursor(idbPrefixRange(prefix));
                            req.onsuccess = function () {
                                const cursor = req.result;
                                if (!cursor) {
                                    resolve(keys);
                                    return;
                                }
                                const fullKey = String(cursor.key);
                                if (fullKey.indexOf(prefix) === 0) {
                                    keys.push(fullKey.substring(prefix.length));
                                }
                                cursor.continue();
                            };
                            req.onerror = function () {
                                reject(req.error);
                            };
                        });
                    },
                };
            },
            async has(name) {
                const prefix = name + KEY_SEP;
                return idbRun(db, 'readonly', function (store, tx, resolve, reject) {
                    const req = store.openCursor(idbPrefixRange(prefix));
                    req.onsuccess = function () {
                        const cursor = req.result;
                        if (!cursor) {
                            resolve(false);
                            return;
                        }
                        resolve(String(cursor.key).indexOf(prefix) === 0);
                    };
                    req.onerror = function () {
                        reject(req.error);
                    };
                });
            },
            async delete(name) {
                invalidateNames();
                const prefix = name + KEY_SEP;
                await idbRun(db, 'readwrite', function (store, tx, resolve, reject) {
                    const req = store.openCursor(idbPrefixRange(prefix));
                    req.onsuccess = function () {
                        const cursor = req.result;
                        if (!cursor) {
                            resolve();
                            return;
                        }
                        if (String(cursor.key).indexOf(prefix) === 0) {
                            cursor.delete();
                        }
                        cursor.continue();
                    };
                    req.onerror = function () {
                        reject(req.error);
                    };
                    tx.oncomplete = function () {
                        resolve();
                    };
                });
                return true;
            },
            async keys() {
                if (namesCache && Date.now() - namesCacheAt < 1000) {
                    return namesCache.slice();
                }
                const cacheNames = Object.create(null);
                await idbRun(db, 'readonly', function (store, tx, resolve, reject) {
                    const req = store.openCursor();
                    req.onsuccess = function () {
                        const cursor = req.result;
                        if (!cursor) {
                            resolve();
                            return;
                        }
                        const fullKey = String(cursor.key);
                        const sep = fullKey.indexOf(KEY_SEP);
                        if (sep > 0) {
                            cacheNames[fullKey.substring(0, sep)] = true;
                        }
                        cursor.continue();
                    };
                    req.onerror = function () {
                        reject(req.error);
                    };
                    tx.oncomplete = function () {
                        resolve();
                    };
                });
                namesCache = Object.keys(cacheNames);
                namesCacheAt = Date.now();
                return namesCache.slice();
            },
        };
    }

    function wrapNativeCachesApi(caches) {
        return {
            kind: 'cache',
            open: caches.open.bind(caches),
            has: caches.has.bind(caches),
            delete: caches.delete.bind(caches),
            keys: caches.keys.bind(caches),
        };
    }

    async function probeNativeCaches() {
        if (!global.caches || !global.caches.open) {
            return null;
        }
        try {
            await global.caches.open('__bundle_zipper_probe__');
            await global.caches.delete('__bundle_zipper_probe__');
            return wrapNativeCachesApi(global.caches);
        } catch (_) {
            return null;
        }
    }

    async function probeIndexedDB() {
        try {
            const db = await openIndexedDB();
            await idbRun(db, 'readwrite', function (store, tx, resolve, reject) {
                const req = store.put(
                    { body: new ArrayBuffer(0), headers: [], status: 200, statusText: 'OK' },
                    '__probe__',
                );
                req.onsuccess = function () {
                    resolve();
                };
                req.onerror = function () {
                    reject(req.error);
                };
                tx.oncomplete = function () {
                    idbRun(db, 'readwrite', function (store2) {
                        store2.delete('__probe__');
                    })
                        .then(resolve)
                        .catch(resolve);
                };
            });
            return createIndexedDBCachesApi(db);
        } catch (_) {
            return null;
        }
    }

    async function resolvePersistent(force) {
        if (persistentApi && !force) {
            return persistentApi;
        }
        const native = await probeNativeCaches();
        if (native) {
            persistentApi = native;
            log().info('storage persistent=', native.kind);
            return persistentApi;
        }
        const idb = await probeIndexedDB();
        if (idb) {
            persistentApi = idb;
            log().info('storage persistent=', idb.kind);
            return persistentApi;
        }
        persistentApi = createMemoryCachesApi();
        log().info('storage persistent=memory');
        return persistentApi;
    }

    function ensureSession() {
        if (!sessionApi) {
            sessionApi = createMemoryCachesApi();
        }
        return sessionApi;
    }

    async function readMeta() {
        const api = await resolvePersistent();
        const rt = R();
        const cache = await api.open(rt.META_CACHE || '__bundle_zipper_meta__');
        const resp = await cache.match(rt.META_URL || 'https://bundle-zipper.local/__meta__');
        if (!resp) {
            return { installed: {}, updatedAt: 0 };
        }
        try {
            return await resp.json();
        } catch (_) {
            return { installed: {}, updatedAt: 0 };
        }
    }

    async function writeMeta(meta) {
        const api = await resolvePersistent();
        const rt = R();
        const cache = await api.open(rt.META_CACHE || '__bundle_zipper_meta__');
        const body = JSON.stringify(meta || { installed: {}, updatedAt: Date.now() });
        await cache.put(
            rt.META_URL || 'https://bundle-zipper.local/__meta__',
            new Response(body, { headers: { 'Content-Type': 'application/json' } }),
        );
    }

    async function getInstalledMap() {
        const meta = await readMeta();
        return (meta && meta.installed) || {};
    }

    /**
     * meta 的唯一写入口：串行化的 read-modify-write。
     *
     * 直接各写各的会丢更新：安装 A 包时读 meta → 同时另一处（syncMetaSnapshot /
     * purge / 另一个包的安装）也读同一份 → 后写的把先写的 installed 覆盖掉 →
     * 下次冷启判定"没装过" → 61 MB 白重下一遍。
     * 这里用一条 Promise 链把同页内的所有 meta 改写排成队。跨标签页仍有理论竞争，
     * 代价只是多重装一次，不会产生错误内容。
     */
    let metaChain = Promise.resolve();

    function updateMeta(mutator) {
        function runOnce() {
            return (async function () {
                const meta = (await readMeta()) || {};
                const next = (await mutator(meta)) || meta;
                await writeMeta(next);
                return next;
            })();
        }
        const run = metaChain.then(runOnce, runOnce);
        metaChain = run.then(
            function () {},
            function () {},
        );
        return run;
    }

    function setInstalledVersion(bundleName, version, extras) {
        return updateMeta(function (meta) {
            if (!meta.installed) {
                meta.installed = {};
            }
            if (!meta.fileCounts) {
                meta.fileCounts = {};
            }
            if (version) {
                meta.installed[bundleName] = version;
                if (extras && typeof extras.fileCount === 'number') {
                    meta.fileCounts[bundleName] = extras.fileCount;
                }
            } else {
                delete meta.installed[bundleName];
                delete meta.fileCounts[bundleName];
            }
            meta.updatedAt = Date.now();
            return meta;
        });
    }

    function entryKey(requestOrUrl) {
        if (typeof requestOrUrl === 'string') {
            return requestOrUrl;
        }
        if (requestOrUrl && requestOrUrl.url) {
            return requestOrUrl.url;
        }
        return String(requestOrUrl);
    }

    async function matchInSingleCache(cache, requestUrl, storageKind) {
        const preferred =
            (R().toStorageEntryKey && R().toStorageEntryKey(requestUrl, storageKind)) ||
            (R().toStableCachePath && R().toStableCachePath(requestUrl)) ||
            '';
        const pathKey = R().toStableCachePath ? R().toStableCachePath(requestUrl) : '';
        const stableUrl = R().toStableCacheUrl ? R().toStableCacheUrl(requestUrl) : '';
        const absolute = R().normalizeRequestUrl ? R().normalizeRequestUrl(requestUrl) : requestUrl;
        const tryKeys = [];
        function pushKey(k) {
            if (k && tryKeys.indexOf(k) < 0) {
                tryKeys.push(k);
            }
        }
        pushKey(preferred);
        pushKey(pathKey);
        pushKey(stableUrl);
        pushKey(absolute);

        for (let i = 0; i < tryKeys.length; i++) {
            const hit = await cache.match(tryKeys[i]);
            if (!hit) {
                continue;
            }
            if (preferred && tryKeys[i] !== preferred) {
                try {
                    await cache.put(preferred, hit.clone());
                    if (cache.delete) {
                        await cache.delete(tryKeys[i]);
                    }
                } catch (_) {}
            }
            return hit;
        }

        if (!cache.keys || !R().cacheUrlsReferSameAsset) {
            return null;
        }
        try {
            const keys = await cache.keys();
            for (let i = 0; i < keys.length; i++) {
                const keyUrl = entryKey(keys[i]);
                if (!R().cacheUrlsReferSameAsset(keyUrl, requestUrl)) {
                    continue;
                }
                const hit = await cache.match(keys[i]);
                if (!hit) {
                    continue;
                }
                if (preferred) {
                    try {
                        await cache.put(preferred, hit.clone());
                        if (cache.delete && keyUrl !== preferred) {
                            await cache.delete(keys[i]);
                        }
                    } catch (_) {}
                }
                return hit;
            }
        } catch (_) {}
        return null;
    }

    async function matchUrl(url, options) {
        options = options || {};
        const preferName = options.cacheName || null;
        // 只认持久层：断点续装时用来判断"这条真的落盘了"，
        // 不能把上一轮 spill 到内存的条目误判成已安装。
        const persistentOnly = !!options.persistentOnly;
        const api = await resolvePersistent();
        const kind = api.kind || '';
        const session = ensureSession();

        async function matchNamed(cacheName) {
            if (!cacheName) {
                return null;
            }
            if (await api.has(cacheName)) {
                const cache = await api.open(cacheName);
                const hit = await matchInSingleCache(cache, url, kind);
                if (hit) {
                    touchAccess(cacheName);
                    return hit.clone();
                }
            }
            if (session && !persistentOnly && (await session.has(cacheName))) {
                const cache = await session.open(cacheName);
                const hit = await matchInSingleCache(cache, url, 'memory');
                if (hit) {
                    return hit.clone();
                }
            }
            return null;
        }

        // 优先只查当前构建 version，避免旧版 cache 先命中
        if (preferName) {
            return matchNamed(preferName);
        }

        const keys = await api.keys();
        for (let i = 0; i < keys.length; i++) {
            const key = keys[i];
            if (!R().isManagedCacheKey || !R().isManagedCacheKey(key)) {
                continue;
            }
            if (key === (R().META_CACHE || '__bundle_zipper_meta__')) {
                continue;
            }
            const cache = await api.open(key);
            const hit = await matchInSingleCache(cache, url, kind);
            if (hit) {
                touchAccess(key);
                return hit.clone();
            }
        }
        const sKeys = persistentOnly ? [] : await session.keys();
        for (let j = 0; j < sKeys.length; j++) {
            const sKey = sKeys[j];
            const cache = await session.open(sKey);
            const hit = await matchInSingleCache(cache, url, 'memory');
            if (hit) {
                return hit.clone();
            }
        }
        return null;
    }

    /** 单包超过这个条目数就不再整包搬到 session：搬的成本比重新下载还高 */
    const SPILL_FILE_LIMIT = 600;
    /** 每搬这么多条让出一次主线程，避免长任务卡住输入与渲染 */
    const SPILL_YIELD_EVERY = 100;

    async function copyCacheToSession(cacheName) {
        const api = await resolvePersistent();
        const session = ensureSession();
        if (!(await api.has(cacheName))) {
            return;
        }
        const src = await api.open(cacheName);
        const urls = await src.keys();
        // resources 这种 2561 条 / 61 MB 的包，整包逐个 put 是一个几十秒的长任务，
        // 低端机上表现为界面完全卡死 —— 比"少了几个缓存"严重得多。
        // 超过阈值就直接放弃搬移：让上层按 miss 回源散文件兜底（有产物兜底，不会白屏），
        // 下次冷启重装即可。注意这里不 markSessionSpill：没有数据进内存，
        // 页面拦截没必要因为这次淘汰被强制打开。
        if (urls.length > SPILL_FILE_LIMIT) {
            try {
                await api.delete(cacheName);
            } catch (_) {}
            log().warn('bundle too large to spill, dropped:', cacheName, 'files=' + urls.length);
            return;
        }
        const dst = await session.open(cacheName);
        for (let i = 0; i < urls.length; i++) {
            const u = typeof urls[i] === 'string' ? urls[i] : urls[i].url || String(urls[i]);
            const resp = await src.match(u);
            if (resp) {
                await dst.put(u, resp.clone());
            }
            if ((i + 1) % SPILL_YIELD_EVERY === 0) {
                await new Promise(function (r) {
                    setTimeout(r, 0);
                });
            }
        }
        await api.delete(cacheName);
        markSessionSpill();
        log().info('bundle spilled to session cache', cacheName);
    }

    async function pickEvictionCandidate(protectCacheName, initBundles) {
        const api = await resolvePersistent();
        const keys = await api.keys();
        const initSet = Object.create(null);
        const list = initBundles || [];
        for (let i = 0; i < list.length; i++) {
            initSet[list[i]] = true;
        }
        const candidates = [];
        for (let i = 0; i < keys.length; i++) {
            const key = keys[i];
            if (key === protectCacheName || key === (R().META_CACHE || '__bundle_zipper_meta__')) {
                continue;
            }
            if (R().isLegacyEngineCacheKey && R().isLegacyEngineCacheKey(key)) {
                candidates.push({ key: key, score: -1 });
                continue;
            }
            const parsed = R().parseCacheKey ? R().parseCacheKey(key) : null;
            if (!parsed) {
                continue;
            }
            const isInit = !!initSet[parsed.name];
            const orderIdx = accessOrder.indexOf(key);
            candidates.push({
                key: key,
                score: (isInit ? 100000 : 0) + (orderIdx >= 0 ? orderIdx : 0),
            });
        }
        if (!candidates.length) {
            return null;
        }
        candidates.sort(function (a, b) {
            return a.score - b.score;
        });
        return candidates[0].key;
    }

    async function putUrl(url, response, bundleName, version, options) {
        options = options || {};
        const api = await resolvePersistent();
        const entryKeyValue =
            (R().toStorageEntryKey && R().toStorageEntryKey(url, api.kind)) ||
            (R().toStableCachePath && R().toStableCachePath(url)) ||
            (R().normalizeRequestUrl ? R().normalizeRequestUrl(url) : url);
        const cacheName = R().buildCacheName(bundleName, version);
        const cache = await api.open(cacheName);
        try {
            await cache.put(entryKeyValue, response.clone());
            touchAccess(cacheName);
            // memory「持久层」实际仅本页可见，按 session 语义返回，驱动页面拦截
            if (api.kind === 'memory') {
                markSessionSpill();
                return 'session';
            }
            return 'persistent';
        } catch (err) {
            if (!(R().isQuotaError && R().isQuotaError(err))) {
                throw err;
            }
            log().warn('quota exceeded on put, evicting bundles');
            let attempts = 0;
            while (attempts < 8) {
                attempts++;
                const victim = await pickEvictionCandidate(cacheName, options.initBundles || []);
                if (!victim) {
                    break;
                }
                await copyCacheToSession(victim);
                try {
                    await cache.put(entryKeyValue, response.clone());
                    touchAccess(cacheName);
                    if (api.kind === 'memory') {
                        markSessionSpill();
                        return 'session';
                    }
                    return 'persistent';
                } catch (err2) {
                    if (!(R().isQuotaError && R().isQuotaError(err2))) {
                        throw err2;
                    }
                }
            }
            const session = ensureSession();
            const sessionKey =
                (R().toStorageEntryKey && R().toStorageEntryKey(url, 'memory')) || entryKeyValue;
            const sc = await session.open(cacheName);
            await sc.put(sessionKey, response.clone());
            markSessionSpill();
            log().warn('put fell back to session only', cacheName);
            return 'session';
        }
    }

    async function deleteBundleAllVersions(bundleName) {
        const api = await resolvePersistent();
        const session = ensureSession();
        const keys = (await api.keys()).concat(await session.keys());
        const seen = Object.create(null);
        for (let i = 0; i < keys.length; i++) {
            const key = keys[i];
            if (seen[key]) {
                continue;
            }
            seen[key] = true;
            const parsed = R().parseCacheKey ? R().parseCacheKey(key) : null;
            if (parsed && parsed.name === bundleName) {
                await api.delete(key);
                await session.delete(key);
            }
        }
        const installed = await getInstalledMap();
        if (installed[bundleName]) {
            await setInstalledVersion(bundleName, null);
        }
    }

    async function deleteAllBundles() {
        const api = await resolvePersistent();
        const session = ensureSession();
        const keys = await api.keys();
        for (let i = 0; i < keys.length; i++) {
            const key = keys[i];
            if (R().isManagedCacheKey && R().isManagedCacheKey(key)) {
                await api.delete(key);
            } else if (R().isLegacyEngineCacheKey && R().isLegacyEngineCacheKey(key)) {
                await api.delete(key);
            }
        }
        const sKeys = await session.keys();
        for (let j = 0; j < sKeys.length; j++) {
            await session.delete(sKeys[j]);
        }
        await updateMeta(function () {
            return { installed: {}, fileCounts: {}, updatedAt: Date.now() };
        });
    }

    /**
     * 心跳条目多久算过期。清理和判定必须用同一个值：
     * 原来清理写 20s、判定写 5min，判定函数内部会先调 touchThisTab()，
     * 于是「第一次判 true 顺手把 60 秒没心跳的后台标签删了，第二次就判 false」，
     * 两个阈值自相矛盾，等于把 5 分钟的宽容完全作废。
     */
    const TAB_HEARTBEAT_TTL_MS = 300000;

    function touchThisTab() {
        const id = thisTabId();
        const map = readTabMap();
        if (!id || !map) {
            return;
        }
        const now = Date.now();
        map[id] = now;
        for (const key in map) {
            if (!Object.prototype.hasOwnProperty.call(map, key)) {
                continue;
            }
            if (now - Number(map[key] || 0) > TAB_HEARTBEAT_TTL_MS) {
                delete map[key];
            }
        }
        try {
            global.localStorage.setItem(TAB_STORAGE_KEY, JSON.stringify(map));
        } catch (_) {}
    }

    function hasOtherLiveTabsByHeartbeat() {
        const id = thisTabId();
        const map = readTabMap();
        // 无法判断时按「还有别的页面」处理，避免删掉它们正在用的旧缓存。
        if (!id || !map) {
            return true;
        }
        touchThisTab();
        const now = Date.now();
        for (const key in map) {
            if (!Object.prototype.hasOwnProperty.call(map, key) || key === id) {
                continue;
            }
            // 阈值必须大于「后台标签的定时器节流间隔」。
            // Chrome/Safari 会把后台页面的 setInterval 压到 1 分钟一次，
            // 原来写 20s 会把还活着的后台标签判成已关闭，进而删掉它们正在用的缓存。
            // 90s 仍然偏紧：Chrome 对后台标签的 timer 节流到 1 分钟一次是常态，
            // iOS 上被冻结的标签可能十几分钟才醒一次。误删的代价是另一个标签拿不到
            // 资源（回源到新版本目录 → 旧引擎配新资源），误留的代价只是磁盘多占几分钟。
            // 两者不对等，所以取 5 分钟。
            // Web Locks 可用时走锁，这里只是老内核（iOS < 15.4）的兜底。
            if (now - Number(map[key] || 0) <= TAB_HEARTBEAT_TTL_MS) {
                return true;
            }
        }
        return false;
    }

    /**
     * 用 Web Locks 表示"这个标签还活着"：持有一把永不释放的锁。
     * 标签关闭/崩溃时浏览器自动回收锁，不像 localStorage 心跳会被后台节流骗过去。
     */
    const TAB_LOCK_PREFIX = 'bz-tab:';
    let tabLockStarted = false;

    function locksUsable() {
        return !!(
            typeof global.document !== 'undefined' &&
            global.navigator &&
            global.navigator.locks &&
            typeof global.navigator.locks.request === 'function' &&
            typeof global.navigator.locks.query === 'function'
        );
    }

    function startTabPresence() {
        if (tabLockStarted) {
            return true;
        }
        if (!locksUsable()) {
            return false;
        }
        const id = thisTabId();
        if (!id) {
            return false;
        }
        tabLockStarted = true;
        try {
            global.navigator.locks
                .request(TAB_LOCK_PREFIX + id, function () {
                    // 永不 resolve：锁持有到页面销毁
                    return new Promise(function () {});
                })
                .catch(function (err) {
                    tabLockStarted = false;
                    log().warn('tab presence lock failed', err);
                });
        } catch (err) {
            tabLockStarted = false;
            log().warn('tab presence lock threw', err);
            return false;
        }
        return true;
    }

    async function hasOtherLiveTabs() {
        if (locksUsable()) {
            try {
                const snapshot = await global.navigator.locks.query();
                const held = (snapshot && snapshot.held) || [];
                const mine = TAB_LOCK_PREFIX + thisTabId();
                for (let i = 0; i < held.length; i++) {
                    const name = String(held[i].name || '');
                    if (name.indexOf(TAB_LOCK_PREFIX) !== 0) {
                        continue;
                    }
                    if (name !== mine) {
                        return true;
                    }
                }
                return false;
            } catch (err) {
                log().warn('locks.query failed, fallback to heartbeat', err);
            }
        }
        return hasOtherLiveTabsByHeartbeat();
    }

    const TAB_STORAGE_KEY = 'BundleZipper.tabs';

    function thisTabId() {
        try {
            if (!global.sessionStorage) {
                return '';
            }
            let id = global.sessionStorage.getItem('bzTabId');
            if (!id) {
                id = String(Date.now()) + '-' + Math.random().toString(36).slice(2);
                global.sessionStorage.setItem('bzTabId', id);
            }
            return id;
        } catch (_) {
            return '';
        }
    }

    function readTabMap() {
        try {
            if (!global.localStorage) {
                return null;
            }
            const raw = global.localStorage.getItem(TAB_STORAGE_KEY);
            if (!raw) {
                return {};
            }
            const map = JSON.parse(raw);
            return map && typeof map === 'object' ? map : {};
        } catch (_) {
            return null;
        }
    }

    /** 受管前缀但解析不出 {name,version} 的孤儿 key；meta 不算（它本来就没有版本段） */
    function isOrphanManagedKey(key) {
        if (!R().isManagedCacheKey || !R().isManagedCacheKey(key)) {
            return false;
        }
        return key !== (R().META_CACHE || '__bundle_zipper_meta__');
    }

    async function purgeStaleVersions(allBundles) {
        if (await hasOtherLiveTabs()) {
            log().info('skip purgeStaleVersions, other tabs still open');
            return [];
        }
        const api = await resolvePersistent();
        const session = ensureSession();
        const wanted = allBundles || {};
        const keys = (await api.keys()).concat(await session.keys());
        const seen = Object.create(null);
        const purged = [];
        for (let i = 0; i < keys.length; i++) {
            const key = keys[i];
            if (seen[key]) {
                continue;
            }
            seen[key] = true;
            if (R().isLegacyEngineCacheKey && R().isLegacyEngineCacheKey(key)) {
                await api.delete(key);
                await session.delete(key);
                purged.push(key);
                continue;
            }
            const parsed = R().parseCacheKey ? R().parseCacheKey(key) : null;
            if (!parsed) {
                // 前缀能对上却解析不出 {name,version} 的，是历史版本写坏的 key：
                // 运行时永远不会再命中它，留着只占手机配额，直接删。
                if (isOrphanManagedKey(key)) {
                    await api.delete(key);
                    await session.delete(key);
                    purged.push(key);
                }
                continue;
            }
            if (!wanted[parsed.name] || wanted[parsed.name] !== parsed.version) {
                await api.delete(key);
                await session.delete(key);
                purged.push(key);
            }
        }
        const meta = await readMeta();
        const installed = (meta && meta.installed) || {};
        const fileCounts = (meta && meta.fileCounts) || {};
        let changed = false;
        for (const name in installed) {
            if (!Object.prototype.hasOwnProperty.call(installed, name)) {
                continue;
            }
            if (!wanted[name] || wanted[name] !== installed[name]) {
                delete installed[name];
                delete fileCounts[name];
                changed = true;
            }
        }
        if (changed) {
            await updateMeta(function (fresh) {
                const ins = (fresh && fresh.installed) || {};
                const counts = (fresh && fresh.fileCounts) || {};
                for (const name in ins) {
                    if (!Object.prototype.hasOwnProperty.call(ins, name)) {
                        continue;
                    }
                    if (!wanted[name] || wanted[name] !== ins[name]) {
                        delete ins[name];
                        delete counts[name];
                    }
                }
                fresh.installed = ins;
                fresh.fileCounts = counts;
                fresh.updatedAt = Date.now();
                return fresh;
            });
        }
        return purged;
    }

    async function listStaleCacheKeys(allBundles) {
        const api = await resolvePersistent();
        const session = ensureSession();
        const wanted = allBundles || {};
        const keys = (await api.keys()).concat(await session.keys());
        const seen = Object.create(null);
        const stale = [];
        for (let i = 0; i < keys.length; i++) {
            const key = keys[i];
            if (seen[key]) {
                continue;
            }
            seen[key] = true;
            if (R().isLegacyEngineCacheKey && R().isLegacyEngineCacheKey(key)) {
                stale.push(key);
                continue;
            }
            const parsed = R().parseCacheKey ? R().parseCacheKey(key) : null;
            if (!parsed) {
                // 与 purgeStaleVersions 保持一致：解析不出的受管 key 也算 stale
                if (isOrphanManagedKey(key)) {
                    stale.push(key);
                }
                continue;
            }
            if (!wanted[parsed.name] || wanted[parsed.name] !== parsed.version) {
                stale.push(key);
            }
        }
        return stale;
    }

    async function hasCompleteBundle(bundleName, version) {
        if (!bundleName || !version) {
            return false;
        }
        const meta = await readMeta();
        const installed = (meta && meta.installed) || {};
        const cacheName = R().buildCacheName
            ? R().buildCacheName(bundleName, version)
            : bundleName + '@' + version;
        try {
            const api = await resolvePersistent();
            const session = ensureSession();
            const inPersistent = await api.has(cacheName);
            const inSession = !!(session && (await session.has(cacheName)));
            if (!inPersistent && !inSession) {
                if (installed[bundleName] === version) {
                    await setInstalledVersion(bundleName, null);
                }
                return false;
            }

            const cache = inPersistent
                ? await api.open(cacheName)
                : await session.open(cacheName);
            if (!cache.keys) {
                // 无法枚举：仅当已登记且有 fileCounts 时信 meta（仍无法验数量则保守 false）
                return false;
            }
            // IDB 后端有 count(range)：O(log n)，不用把 2561 个键全读出来。
            let count = 0;
            if (typeof cache.count === 'function') {
                count = await cache.count();
            } else {
                const keys = await cache.keys();
                count = keys && keys.length ? keys.length : 0;
            }
            if (!count) {
                if (installed[bundleName] === version) {
                    await setInstalledVersion(bundleName, null);
                }
                return false;
            }
            // 必须有 fileCounts 且数量达标，才认完整（避免中断安装留下几个文件就跳过重装）
            const expected =
                meta.fileCounts && typeof meta.fileCounts[bundleName] === 'number'
                    ? meta.fileCounts[bundleName]
                    : 0;
            if (expected <= 0 || count < expected) {
                if (expected > 0 && count < expected) {
                    log().warn(
                        'hasCompleteBundle incomplete file count',
                        bundleName,
                        count,
                        '<',
                        expected,
                    );
                }
                if (installed[bundleName] === version && inPersistent) {
                    await setInstalledVersion(bundleName, null);
                }
                return false;
            }
            // 已登记最新版，或本页 session 已有完整内容（配额 spill / session-only）
            if (installed[bundleName] === version || inSession) {
                return true;
            }
            return false;
        } catch (err) {
            log().warn('hasCompleteBundle check failed', bundleName, err);
            return false;
        }
    }

    /**
     * 将旧绝对 URL / 稳定 origin URL 迁移为当前后端偏好键
     * IndexedDB/Memory：/assets/...
     * Cache API：https://bundle-zipper.local/assets/...
     */
    async function migrateAbsoluteKeysToStable() {
        if (!R().toStorageEntryKey && !R().toStableCachePath) {
            return { migrated: 0 };
        }
        let migrated = 0;
        async function migrateApi(api, kind) {
            if (!api) {
                return;
            }
            const cacheNames = await api.keys();
            for (let i = 0; i < cacheNames.length; i++) {
                const cacheName = cacheNames[i];
                if (!R().isManagedCacheKey || !R().isManagedCacheKey(cacheName)) {
                    continue;
                }
                if (cacheName === (R().META_CACHE || '__bundle_zipper_meta__')) {
                    continue;
                }
                const cache = await api.open(cacheName);
                if (!cache.keys) {
                    continue;
                }
                const urls = await cache.keys();
                for (let j = 0; j < urls.length; j++) {
                    const oldUrl = entryKey(urls[j]);
                    const preferred =
                        (R().toStorageEntryKey && R().toStorageEntryKey(oldUrl, kind)) ||
                        (R().toStableCachePath && R().toStableCachePath(oldUrl)) ||
                        '';
                    if (!preferred || preferred === oldUrl) {
                        continue;
                    }
                    try {
                        const resp = await cache.match(urls[j]);
                        if (!resp) {
                            continue;
                        }
                        const existing = await cache.match(preferred);
                        if (!existing) {
                            await cache.put(preferred, resp.clone());
                        }
                        if (cache.delete) {
                            await cache.delete(urls[j]);
                        }
                        migrated++;
                    } catch (err) {
                        log().warn('migrate cache key failed', oldUrl, err);
                    }
                }
            }
        }
        const persistent = await resolvePersistent();
        await migrateApi(persistent, persistent.kind || 'indexeddb');
        await migrateApi(ensureSession(), 'memory');
        if (migrated) {
            log().info('migrated cache keys to stable path form', migrated);
        }
        return { migrated: migrated };
    }

    api().Storage = {
        resolvePersistent: resolvePersistent,
        ensureSession: ensureSession,
        getStorageKind: function () {
            return persistentApi ? persistentApi.kind : '';
        },
        readMeta: readMeta,
        writeMeta: writeMeta,
        updateMeta: updateMeta,
        getInstalledMap: getInstalledMap,
        setInstalledVersion: setInstalledVersion,
        matchUrl: matchUrl,
        putUrl: putUrl,
        deleteBundleAllVersions: deleteBundleAllVersions,
        deleteAllBundles: deleteAllBundles,
        purgeStaleVersions: purgeStaleVersions,
        listStaleCacheKeys: listStaleCacheKeys,
        hasCompleteBundle: hasCompleteBundle,
        migrateAbsoluteKeysToStable: migrateAbsoluteKeysToStable,
        createMemoryCachesApi: createMemoryCachesApi,
        hasSessionSpill: hasSessionSpill,
        markSessionSpill: markSessionSpill,
        touchThisTab: touchThisTab,
        startTabPresence: startTabPresence,
        hasOtherLiveTabs: hasOtherLiveTabs,
    };
})(typeof self !== 'undefined' ? self : window);
