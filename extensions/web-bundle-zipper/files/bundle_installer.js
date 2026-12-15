/**
 * Bundle 安装器：同步触发 installBundle，结果走回调
 * 同一 Bundle 并发安装共享同一 Promise，避免 hang / 回调互踩
 */
(function (global) {
    /** @type {Record<string, Promise<void>>} */
    const inflight = Object.create(null);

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

    /**
     * 安静地取消流读取器。
     *
     * reader.cancel() 返回 Promise：流已经 errored（断流、TCP 半开、CDN 掐连接）时
     * 它是 reject 的，try/catch 接不住 → 变成 unhandledrejection。
     * 弱网下几乎必然触发，会污染错误监控（有些容器把它算成崩溃），必须显式吞掉。
     */
    function cancelReaderQuietly(reader) {
        if (!reader || typeof reader.cancel !== 'function') {
            return;
        }
        try {
            const p = reader.cancel();
            if (p && typeof p.then === 'function') {
                p.then(
                    function () {},
                    function () {},
                );
            }
        } catch (_) {}
    }

    function getAllBundles() {
        return api().allBundles || {};
    }

    function getInitBundles() {
        const list = api().initBundles;
        return Array.isArray(list) ? list : [];
    }

    function getCdnAddress() {
        return api().cdnAddress || '';
    }

    function emitProgress(name, progress) {
        try {
            if (typeof api().onBundleInstallProgress === 'function') {
                api().onBundleInstallProgress(name, progress);
            }
        } catch (err) {
            log().warn('onBundleInstallProgress error', err);
        }
    }

    function emitSuccess(name) {
        try {
            if (typeof api().onBundleInstallSuccess === 'function') {
                api().onBundleInstallSuccess(name);
            }
        } catch (err) {
            log().warn('onBundleInstallSuccess error', err);
        }
    }

    function emitError(name, error) {
        const err = error instanceof Error ? error : new Error(String(error || 'install failed'));
        try {
            if (typeof api().onBundleInstallError === 'function') {
                api().onBundleInstallError(name, err);
            }
        } catch (cbErr) {
            log().warn('onBundleInstallError error', cbErr);
        }
    }

    function emitCleanFinish() {
        try {
            if (typeof api().onBundlesCleanFinish === 'function') {
                api().onBundlesCleanFinish();
            }
        } catch (err) {
            log().warn('onBundlesCleanFinish error', err);
        }
    }

    function unzipWithFflate(buffer) {
        return new Promise(function (resolve, reject) {
            if (!global.fflate || !global.fflate.unzip) {
                reject(new Error('fflate.unzip unavailable'));
                return;
            }
            const u8 = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
            global.fflate.unzip(u8, function (err, files) {
                if (err) {
                    reject(err);
                    return;
                }
                resolve(files || {});
            });
        });
    }

    /**
     * 下载超时策略（三档）。
     *
     * 旧实现用"总时长 120 秒"，在真实移动网络上是有问题的：resources 包 61 MB，
     * 要在 120 秒内跑完需要稳定 500 KB/s 以上，玩法包最大 189 MB 更是需要 1.5 MB/s。
     * 地铁 / 电梯 / 地下车库 / 老小区达不到，结果就是必然超时 —— 装了断、断了装，
     * 最后 showStartupFailure 白屏，用户永远进不去。
     *
     * 所以改成：
     * - CONNECT_TIMEOUT_MS：只保护"建连 + 首字节"，超时就重试；
     * - IDLE_TIMEOUT_MS：多久没收到新数据才算断（每收到一块就重置），
     *   这才是真正的"网络坏了"判据；
     * - HARD_CAP_MS：兜底上限，防止服务端慢速滴灌把页面挂死半小时以上。
     */
    const CONNECT_TIMEOUT_MS = 30000;
    const IDLE_TIMEOUT_MS = 60000;
    const HARD_CAP_MS = 30 * 60 * 1000;

    async function downloadZip(url, onProgress) {
        function downloadViaXhr() {
            return new Promise(function (resolve, reject) {
                const xhr = new XMLHttpRequest();
                const startedAt = Date.now();
                let settled = false;
                let idleTimer = null;

                function finish(fn, arg) {
                    if (settled) {
                        return;
                    }
                    settled = true;
                    if (idleTimer) {
                        clearTimeout(idleTimer);
                        idleTimer = null;
                    }
                    fn(arg);
                }

                // 空闲看门狗：只要还在收数据就一直续命
                function bumpIdle() {
                    if (idleTimer) {
                        clearTimeout(idleTimer);
                    }
                    idleTimer = setTimeout(function () {
                        try {
                            xhr.abort();
                        } catch (_) {}
                        finish(
                            reject,
                            new Error('zip download stalled (no data for ' + IDLE_TIMEOUT_MS + 'ms): ' + url),
                        );
                    }, IDLE_TIMEOUT_MS);
                }

                xhr.open('GET', url, true);
                xhr.responseType = 'arraybuffer';
                // 刻意不设 xhr.timeout：那是总时长，正是本次要修的问题
                xhr.onload = function () {
                    if (xhr.status >= 200 && xhr.status < 300) {
                        if (onProgress) {
                            onProgress(0.85);
                        }
                        finish(resolve, xhr.response);
                        return;
                    }
                    if (xhr.status === 404) {
                        finish(
                            reject,
                            new Error(
                                'zip download 404 (bundle missing on server; index.html may be stale, hard refresh to recover): ' +
                                    xhr.status +
                                    ' ' +
                                    url,
                            ),
                        );
                        return;
                    }
                    finish(reject, new Error('zip download failed: ' + xhr.status + ' ' + url));
                };
                xhr.onerror = function () {
                    finish(reject, new Error('zip download network error: ' + url));
                };
                xhr.onabort = function () {
                    finish(reject, new Error('zip download aborted: ' + url));
                };
                xhr.onprogress = function (ev) {
                    bumpIdle();
                    if (Date.now() - startedAt > HARD_CAP_MS) {
                        try {
                            xhr.abort();
                        } catch (_) {}
                        finish(reject, new Error('zip download exceeded hard cap: ' + url));
                        return;
                    }
                    if (!onProgress || !ev || !ev.lengthComputable || !ev.total) {
                        return;
                    }
                    onProgress(Math.min(0.85, ev.loaded / ev.total));
                };
                bumpIdle();
                xhr.send();
            });
        }

        // 旧 WebView 无 AbortController / 无 stream：走 XHR（内部同样用空闲看门狗）
        if (typeof AbortController === 'undefined' || typeof fetch === 'undefined') {
            return downloadViaXhr();
        }

        const ctrl = new AbortController();
        const connectTimer = setTimeout(function () {
            try {
                ctrl.abort();
            } catch (_) {}
        }, CONNECT_TIMEOUT_MS);
        let response;
        try {
            response = await fetch(url, {
                cache: 'no-store',
                signal: ctrl.signal,
            });
        } catch (err) {
            clearTimeout(connectTimer);
            if (err && err.name === 'AbortError') {
                throw new Error('zip download connect timeout after ' + CONNECT_TIMEOUT_MS + 'ms: ' + url);
            }
            // fetch 异常时回退 XHR（部分 WebView fetch 不稳）
            try {
                return await downloadViaXhr();
            } catch (xhrErr) {
                throw err;
            }
        }
        // 拿到响应头就停止建连计时，之后的耗时由空闲超时管
        clearTimeout(connectTimer);
        if (!response.ok) {
            if (response.status === 404) {
                throw new Error(
                    'zip download 404 (bundle missing on server; index.html may be stale, hard refresh to recover): ' +
                        response.status +
                        ' ' +
                        url,
                );
            }
            throw new Error('zip download failed: ' + response.status + ' ' + url);
        }
        const total = Number(response.headers.get('content-length') || 0);
        if (!response.body || !response.body.getReader) {
            // 无法分块读取，只能整体等：用硬上限而不是 120 秒
            let capTimer = null;
            const capPromise = new Promise(function (_, reject) {
                capTimer = setTimeout(function () {
                    reject(new Error('zip download exceeded hard cap: ' + url));
                }, HARD_CAP_MS);
            });
            let buf;
            try {
                buf = await Promise.race([response.arrayBuffer(), capPromise]);
            } finally {
                if (capTimer) {
                    clearTimeout(capTimer);
                }
            }
            if (onProgress) {
                onProgress(0.85);
            }
            return buf;
        }
        const reader = response.body.getReader();
        const chunks = [];
        let received = 0;
        let abortedBy = '';

        // 与 streamZip 同理：read() 挂起时循环顶部的检查执行不到，
        // 必须用独立定时器 abort() 才能让 pending 的 read() 立刻 reject。
        let idleTimer = setTimeout(function () {
            abortedBy = 'idle';
            try {
                ctrl.abort();
            } catch (_) {}
        }, IDLE_TIMEOUT_MS);
        const capTimer = setTimeout(function () {
            abortedBy = 'hard';
            try {
                ctrl.abort();
            } catch (_) {}
        }, HARD_CAP_MS);

        function bumpIdle() {
            if (abortedBy) {
                return;
            }
            clearTimeout(idleTimer);
            idleTimer = setTimeout(function () {
                abortedBy = 'idle';
                try {
                    ctrl.abort();
                } catch (_) {}
            }, IDLE_TIMEOUT_MS);
        }

        try {
            while (true) {
                const result = await reader.read();
                if (result.done) {
                    break;
                }
                chunks.push(result.value);
                received += result.value.byteLength;
                bumpIdle();
                if (onProgress) {
                    if (total > 0) {
                        onProgress(Math.min(0.85, received / total));
                    } else {
                        onProgress(Math.min(0.7, received / (received + 512 * 1024)));
                    }
                }
            }
        } catch (err) {
            if (abortedBy === 'idle') {
                throw new Error(
                    'zip download stalled (no data for ' + IDLE_TIMEOUT_MS + 'ms): ' + url,
                );
            }
            if (abortedBy === 'hard') {
                throw new Error('zip download exceeded hard cap: ' + url);
            }
            throw err;
        } finally {
            clearTimeout(idleTimer);
            clearTimeout(capTimer);
            cancelReaderQuietly(reader);
        }
        const out = new Uint8Array(received);
        let offset = 0;
        for (let i = 0; i < chunks.length; i++) {
            out.set(chunks[i], offset);
            offset += chunks[i].byteLength;
        }
        if (onProgress) {
            onProgress(0.85);
        }
        return out.buffer;
    }

    function normalizeRelativeName(bundleName, rawName) {
        let relative = String(rawName || '')
            .replace(/^\/+/, '')
            .replace(/\\/g, '/');
        if (!relative || /\/$/.test(relative)) {
            return '';
        }
        const prefix = bundleName + '/';
        if (relative.indexOf(prefix) === 0) {
            relative = relative.substring(prefix.length);
        }
        if (!relative) {
            return '';
        }
        const segs = relative.split('/');
        for (let s = 0; s < segs.length; s++) {
            if (!segs[s] || segs[s] === '.' || segs[s] === '..') {
                return '';
            }
        }
        const url = R().resourceUrlInBundle(bundleName, relative);
        if (!url) {
            return '';
        }
        if (R().toStableCachePath) {
            const stable = R().toStableCachePath(url);
            const expectPrefix = '/assets/' + bundleName + '/';
            if (!stable || stable.indexOf(expectPrefix) !== 0) {
                return '';
            }
        }
        return relative;
    }

    /**
     * 写一个 zip 条目到缓存。
     * @returns {Promise<'persistent'|'session'|'skipped'>}
     */
    async function storeZipEntry(bundleName, version, rawName, data, options) {
        const relative = normalizeRelativeName(bundleName, rawName);
        if (!relative) {
            log().warn('skip unsafe zip entry', bundleName, rawName);
            return 'skipped';
        }
        const url = R().resourceUrlInBundle(bundleName, relative);
        // 不做条目级续装：中断的包在 installBundleAsync 里已经整包清空，
        // 这里一律从头写。省掉每轮几千次缓存探测，也不会留下"半新半旧"的目录。
        const mime = R().getFileMime(relative);
        const response = new Response(data, {
            status: 200,
            headers: {
                'Content-Type': mime,
                'Content-Length': String(data.byteLength || data.length || 0),
            },
        });
        const where = await S().putUrl(url, response, bundleName, version, {
            initBundles: getInitBundles(),
        });
        return where === 'persistent' ? 'persistent' : 'session';
    }

    /**
     * 整包解压后逐条落盘（旧 WebView / 无流式支持的兜底路径）
     * @returns {Promise<{ allPersistent: boolean, fileCount: number }>}
     */
    async function writeUnzippedFiles(bundleName, version, files, options) {
        const names = Object.keys(files);
        let allPersistent = true;
        let written = 0;
        // fileCount 存的是"这个包一共有多少条目"，不是"这一轮写了多少"。
        // 断点续装时本轮只写剩下的一小半，如果按写入数登记，
        // hasCompleteBundle 就会拿"已装 10 个"去和"一共 2561 个"比，
        // 永远判不完整，每次冷启都重装。
        let total = 0;
        for (let i = 0; i < names.length; i++) {
            const data = files[names[i]];
            const where = await storeZipEntry(bundleName, version, names[i], data, options);
            // 尽早释放解压条目，降低低端机峰值内存
            try {
                delete files[names[i]];
            } catch (_) {}
            if (where === 'skipped') {
                continue;
            }
            total++;
            if (where !== 'persistent') {
                allPersistent = false;
            }
            written++;
            emitProgress(bundleName, 0.85 + (0.14 * written) / Math.max(names.length, 1));
        }
        return { allPersistent: allPersistent, fileCount: total };
    }

    function canStreamUnzip() {
        return !!(
            global.fflate &&
            global.fflate.Unzip &&
            global.fflate.UnzipInflate &&
            typeof ReadableStream !== 'undefined' &&
            typeof fetch === 'function' &&
            typeof AbortController !== 'undefined'
        );
    }

    function concatChunks(chunks, size) {
        if (chunks.length === 1) {
            return chunks[0];
        }
        const out = new Uint8Array(size);
        let offset = 0;
        for (let i = 0; i < chunks.length; i++) {
            out.set(chunks[i], offset);
            offset += chunks[i].length;
        }
        return out;
    }

    function sleep(ms) {
        return new Promise(function (resolve) {
            setTimeout(resolve, ms);
        });
    }

    // ------------------------------------------------------------------
    // 逐条 CRC 校验
    //
    // 为什么要有：hasCompleteBundle 只比"条数"。CDN 回了半截、中间某个字节被
    // 改掉但长度没变、或者边下边解时某一层静默错位，条数一样对得上，会被当成
    // "装完了"，最后在游戏里表现为某个 prefab / json 解析失败，极难查。
    // CRC 就是每条内容的指纹：解压时顺带算一遍，和 zip 里登记的值一比就露馅。
    //
    // 为什么不能"解压时顺手比"：
    //   1) fflate 流式 Unzip 的 onfile(file) 只给 name/compression/start/
    //      terminate/size/originalSize，file.crc 是 undefined（真实产物实测）；
    //   2) 构建侧 archiver 用 data descriptor 写条目（本地头 flag bit3=1，
    //      CRC 字段恒为 0），所以本地头也读不到。
    // 唯一稳定来源是 zip 末尾的中央目录：流式路径用 4MB 滚动尾窗接住，
    // 整包兜底路径直接从内存里的完整 buffer 读。
    // ------------------------------------------------------------------

    let CRC_TABLES = null;

    /**
     * 8 张 256 项表（slice-by-8）：一次吃 8 字节，实测 931MB/s，
     * 是逐字节实现的 2.5 倍。resources 包解压后 70MB，逐字节要 370ms，
     * 这里 ~80ms，手机上也不会变成新的卡顿点。
     */
    function crcTables() {
        if (CRC_TABLES) {
            return CRC_TABLES;
        }
        const t0 = new Int32Array(256);
        for (let n = 0; n < 256; n++) {
            let c = n;
            for (let k = 0; k < 8; k++) {
                c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
            }
            t0[n] = c;
        }
        const tables = [t0];
        for (let s = 1; s < 8; s++) {
            const prev = tables[s - 1];
            const next = new Int32Array(256);
            for (let n = 0; n < 256; n++) {
                next[n] = (prev[n] >>> 8) ^ t0[prev[n] & 0xff];
            }
            tables.push(next);
        }
        CRC_TABLES = tables;
        return tables;
    }

    function crc32Init() {
        return -1;
    }

    function crc32Update(state, bytes) {
        const t = crcTables();
        const t0 = t[0];
        const t1 = t[1];
        const t2 = t[2];
        const t3 = t[3];
        const t4 = t[4];
        const t5 = t[5];
        const t6 = t[6];
        const t7 = t[7];
        let c = state;
        let i = 0;
        const n = bytes.length;
        while (n - i >= 8) {
            const v = (bytes[i] | (bytes[i + 1] << 8) | (bytes[i + 2] << 16) | (bytes[i + 3] << 24)) ^ c;
            c =
                t7[v & 0xff] ^
                t6[(v >>> 8) & 0xff] ^
                t5[(v >>> 16) & 0xff] ^
                t4[(v >>> 24) & 0xff] ^
                t3[bytes[i + 4]] ^
                t2[bytes[i + 5]] ^
                t1[bytes[i + 6]] ^
                t0[bytes[i + 7]];
            i += 8;
        }
        for (; i < n; i++) {
            c = t0[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
        }
        return c;
    }

    function crc32Final(state) {
        return (state ^ -1) >>> 0;
    }

    function rd16(u8, off) {
        return u8[off] | (u8[off + 1] << 8);
    }

    function rd32(u8, off) {
        return (u8[off] | (u8[off + 1] << 8) | (u8[off + 2] << 16) | (u8[off + 3] << 24)) >>> 0;
    }

    /** 按 zip 的通用标志位解文件名，和 fflate 解码口径保持一致，否则条目名对不上 */
    function decodeZipName(bytes, flags) {
        if (flags & 0x800 && typeof TextDecoder !== 'undefined') {
            try {
                return new TextDecoder('utf-8').decode(bytes);
            } catch (_) {}
        }
        let out = '';
        for (let i = 0; i < bytes.length; i++) {
            out += String.fromCharCode(bytes[i]);
        }
        return out;
    }

    function findEocdOffset(u8) {
        const floor = Math.max(0, u8.length - 65557);
        for (let i = u8.length - 22; i >= floor; i--) {
            if (u8[i] === 0x50 && u8[i + 1] === 0x4b && u8[i + 2] === 0x05 && u8[i + 3] === 0x06) {
                return i;
            }
        }
        return -1;
    }

    /**
     * 解析 zip 中央目录，拿到"条目名 → CRC32"。
     * @param {Uint8Array} u8 文件尾部若干字节（可能不是从 0 开始）
     * @param {number} zipSize 整个 zip 的字节数，用来把"文件偏移"换算成"窗口内偏移"
     * @returns {Map<string, number>|null} 解析不了返回 null（调用方降级，不报错）
     */
    function parseCentralDirectory(u8, zipSize) {
        if (!u8 || !u8.length || !(zipSize > 0)) {
            return null;
        }
        const base = zipSize - u8.length;
        const eocd = findEocdOffset(u8);
        if (eocd < 0) {
            return null;
        }
        let count = rd16(u8, eocd + 10);
        let cdOffset = rd32(u8, eocd + 16);
        // zip64：本项目的包远小于 4GB，真遇到就放弃校验而不是猜
        if (count === 0xffff || cdOffset === 0xffffffff) {
            return null;
        }
        let p = cdOffset - base;
        if (p < 0 || p >= u8.length) {
            return null;
        }
        const entries = new Map();
        for (let i = 0; i < count; i++) {
            if (p + 46 > u8.length || rd32(u8, p) !== 0x02014b50) {
                return null;
            }
            const flags = rd16(u8, p + 8);
            const crc = rd32(u8, p + 16);
            const nameLen = rd16(u8, p + 28);
            const extraLen = rd16(u8, p + 30);
            const commentLen = rd16(u8, p + 32);
            if (p + 46 + nameLen > u8.length) {
                return null;
            }
            entries.set(decodeZipName(u8.subarray(p + 46, p + 46 + nameLen), flags), crc);
            p += 46 + nameLen + extraLen + commentLen;
        }
        return entries.size ? entries : null;
    }

    /**
     * 只保留最后 limit 字节的滚动窗口。不复制数据，只丢老片段，
     * 61MB 的包也只额外占 4MB 内存。
     */
    function createTailBuffer(limit) {
        const parts = [];
        let inWindow = 0;
        let total = 0;
        return {
            push: function (chunk) {
                if (!chunk || !chunk.length) {
                    return;
                }
                total += chunk.length;
                inWindow += chunk.length;
                parts.push(chunk);
                while (parts.length > 1 && inWindow - parts[0].length >= limit) {
                    inWindow -= parts[0].length;
                    parts.shift();
                }
            },
            size: function () {
                return total;
            },
            view: function () {
                if (!parts.length) {
                    return new Uint8Array(0);
                }
                if (parts.length === 1) {
                    return parts[0];
                }
                const out = new Uint8Array(inWindow);
                let offset = 0;
                for (let i = 0; i < parts.length; i++) {
                    out.set(parts[i], offset);
                    offset += parts[i].length;
                }
                return out;
            },
        };
    }

    /**
     * 拿"解压时算出的 CRC"和"zip 里登记的 CRC"逐条比。
     * 三种结果：
     *   ok          —— 比对过，全对
     *   mismatch    —— 至少一条对不上，包是坏的
     *   unavailable —— 中央目录读不到 / 条目名一个都没对上（编码差异等），
     *                  只记 warn 不阻断，绝不因为校验器自己的问题把用户挡在门外
     */
    function verifyBundleCrc(zipTail, zipSize, computed) {
        if (!computed || !computed.size) {
            return { status: 'unavailable', reason: 'no-entries', checked: 0 };
        }
        const entries = parseCentralDirectory(zipTail, zipSize);
        if (!entries) {
            return { status: 'unavailable', reason: 'central-directory-not-readable', checked: 0 };
        }
        const mismatched = [];
        let matched = 0;
        computed.forEach(function (crc, name) {
            if (!entries.has(name)) {
                return;
            }
            matched += 1;
            if ((entries.get(name) >>> 0) !== (crc >>> 0)) {
                mismatched.push(name);
            }
        });
        if (!matched) {
            return { status: 'unavailable', reason: 'names-not-matched', checked: 0 };
        }
        return {
            status: mismatched.length ? 'mismatch' : 'ok',
            checked: matched,
            total: entries.size,
            mismatched: mismatched,
        };
    }

    /**
     * 只清掉"坏掉的那个版本"。
     *
     * 不能直接 deleteBundleAllVersions：发版时用户正在跑旧版本（比如 v46），
     * 新版本 v49 的 zip 在 CDN 上是坏的 —— 全删会把 v46 也删掉，
     * 之后的降级启动就得把 61MB 重新下一遍，弱网等于把用户锁在门外。
     */
    async function purgeBadVersion(bundleName, version) {
        const key = R().buildCacheName(bundleName, version);
        let cleared = false;
        try {
            const store = await S().resolvePersistent();
            if (store && key && typeof store.has === 'function' && (await store.has(key))) {
                await store.delete(key);
                cleared = true;
            }
        } catch (err) {
            log().warn('purge bad version (persistent) failed', bundleName, err);
        }
        try {
            const session = S().ensureSession ? S().ensureSession() : null;
            if (session && key && typeof session.has === 'function' && (await session.has(key))) {
                await session.delete(key);
                cleared = true;
            }
        } catch (err) {
            log().warn('purge bad version (session) failed', bundleName, err);
        }
        // installed 记录只在"它指的正是这个坏版本"时才清；
        // 指着旧版本就留着，旧版本还能照常启动。
        try {
            const map = S().getInstalledMap ? await S().getInstalledMap() : null;
            if (map && map[bundleName] === version) {
                await S().setInstalledVersion(bundleName, null);
            }
        } catch (err) {
            log().warn('purge bad version (installed map) failed', bundleName, err);
        }
        return cleared;
    }

    /** 坏包要连缓存一起清掉：否则下一轮续装会把坏条目当"已落盘"跳过，永远修不好 */
    async function failBundleCrc(bundleName, version, verdict) {
        const names = verdict.mismatched || [];
        const head = names.slice(0, 5).join(', ');
        // 给用户看的文案不能是英文技术串（运行时更新的弹框会直接显示 message），
        // 技术细节另外挂在 bzDetail 上，只进日志与打点。
        const err = new Error('Resource check failed, please re-download');
        err.bzCrcMismatch = true;
        err.bzBadEntries = names.slice(0, 20);
        err.bzDetail =
            'bundle crc mismatch: ' + names.length + ' of ' + verdict.checked + ' entries, first=' + head;
        try {
            if (api().Network && typeof api().Network.dropBundleUrls === 'function') {
                api().Network.dropBundleUrls(bundleName);
            }
            await purgeBadVersion(bundleName, version);
            log().warn('crc mismatch, bad version purged', bundleName, version, err.bzDetail);
        } catch (e) {
            log().warn('crc mismatch, purge failed', bundleName, e);
        }
        return err;
    }

    /**
     * 边下载边解压边落盘：压缩流不整体驻留内存，
     * 峰值从"zip + 全部解压结果"降到"单个最大条目 + 有限窗口"。
     */
    async function unzipToCacheStream(bundleName, version, url, options) {
        const fflate = global.fflate;
        const uz = new fflate.Unzip();
        // 用同步 inflate：AsyncUnzipInflate 会给每个条目起一个 Web Worker，
        // 千级文件反而更慢，而且部分 WebView 禁用 blob worker；同步版本按块解压，单块开销很小。
        uz.register(fflate.UnzipInflate);

        // 已解压但还没写进缓存的字节数；超过窗口就暂停读网络
        const MAX_INFLIGHT = 32 * 1024 * 1024;
        let inflight = 0;
        let failure = null;
        let chain = Promise.resolve();
        let seen = 0;
        let wrote = 0;
        let settled = 0;
        let allPersistent = true;
        // 逐条 CRC 校验用的两样东西：末尾 4MB 原始字节（用来读中央目录），
        // 和"条目名 → 解压后算出的 CRC"。2561 条的包也只多占几百 KB。
        const tail = createTailBuffer(4 * 1024 * 1024);
        const computedCrc = new Map();

        uz.onfile = function (file) {
            const entryName = file.name || '';
            if (!entryName || /\/$/.test(entryName)) {
                return;
            }
            seen += 1;
            let chunks = [];
            let size = 0;
            let crcState = crc32Init();
            file.ondata = function (err, chunk, final) {
                if (failure) {
                    return;
                }
                if (err) {
                    failure = err;
                    return;
                }
                if (chunk && chunk.length) {
                    chunks.push(chunk);
                    size += chunk.length;
                    crcState = crc32Update(crcState, chunk);
                }
                if (!final) {
                    return;
                }
                computedCrc.set(entryName, crc32Final(crcState));
                const data = concatChunks(chunks, size);
                chunks = null;
                inflight += size;
                const entrySize = size;
                chain = chain
                    .then(function () {
                        return storeZipEntry(bundleName, version, entryName, data, options);
                    })
                    .then(
                        function (where) {
                            if (where === 'skipped') {
                                return;
                            }
                            settled += 1;
                            if (where !== 'persistent') {
                                allPersistent = false;
                            }
                            wrote += 1;
                            emitProgress(
                                bundleName,
                                0.85 + 0.14 * Math.min(1, wrote / Math.max(seen, wrote)),
                            );
                        },
                        function (e) {
                            failure = failure || e;
                        },
                    )
                    .then(function () {
                        inflight -= entrySize;
                    });
            };
            file.start();
        };

        // fflate 的 Unzip.push 内部是"每解析出一个条目就递归调用自身"，
        // 所以递归深度 ≈ 这一块里能装下多少条目。网络流给的是 MB 级大块，
        // resources 这种 61 MB / 2561 条目的包会直接把调用栈打爆：
        // RangeError: Maximum call stack size exceeded。
        // 统一切成 16 KB 小片喂进去（实测 64KB→448 层、16KB→122 层），
        // 手机内核的栈更浅，留足余量。
        const UNZIP_SLICE = 16 * 1024;
        function feedUnzip(chunk, final) {
            if (chunk && chunk.length) {
                // 同一份原始字节既喂给解压器，也留进尾窗（读中央目录用）
                tail.push(chunk);
                for (let i = 0; i < chunk.length; i += UNZIP_SLICE) {
                    const end = Math.min(i + UNZIP_SLICE, chunk.length);
                    uz.push(chunk.subarray(i, end), false);
                }
            }
            if (final) {
                uz.push(new Uint8Array(0), true);
            }
        }

        async function pump(chunk, final) {
            if (failure) {
                throw failure;
            }
            feedUnzip(chunk, final);
            let waited = 0;
            let lastSettled = settled;
            while (inflight > MAX_INFLIGHT && !failure) {
                if (waited > 120000) {
                    throw new Error('unzip write stalled: ' + bundleName);
                }
                await sleep(16);
                waited += 16;
                // 只要落盘还在推进就不算停摆：低端机 / 大包写入慢是正常的，
                // 按"绝对等待 120s"判死会把慢速但正常的安装误杀。
                if (settled !== lastSettled) {
                    lastSettled = settled;
                    waited = 0;
                }
            }
            if (failure) {
                throw failure;
            }
        }

        await streamZip(url, function (p) {
            emitProgress(bundleName, p);
        }, pump);
        await pump(new Uint8Array(0), true);
        await chain;
        if (failure) {
            throw failure;
        }
        // 逐条 CRC 校验：所有条目都是这一轮真正解压出来的（续装跳过的只是"写盘"，
        // 解压照样走了一遍），所以这里覆盖的是整包内容，不只是补装的那部分。
        const verdict = verifyBundleCrc(tail.view(), tail.size(), computedCrc);
        if (verdict.status === 'mismatch') {
            throw await failBundleCrc(bundleName, version, verdict);
        }
        if (verdict.status === 'ok') {
            log().info('crc ok', bundleName, 'entries=' + verdict.checked + '/' + verdict.total);
        } else {
            log().warn('crc unavailable, skip verify', bundleName, verdict.reason || '');
        }
        // 同 writeUnzippedFiles：登记该包的总条目数，hasCompleteBundle 用它判完整。
        return {
            allPersistent: allPersistent,
            fileCount: Math.max(settled, wrote),
            crc: verdict.status,
        };
    }

    /**
     * 流式下载：能读流就分块喂给 pump，旧 WebView 退回 XHR 整包再分块喂
     *
     * 超时语义见 downloadZip 上方的说明：建连 / 空闲 / 硬上限三档，
     * 不用"总时长"，否则大包在弱网必然超时。
     */
    async function streamZip(url, onProgress, pump) {
        if (typeof ReadableStream === 'undefined' || typeof fetch !== 'function' || typeof AbortController === 'undefined') {
            const buffer = await downloadZip(url, onProgress);
            const all = new Uint8Array(buffer);
            const step = 256 * 1024;
            for (let i = 0; i < all.length; i += step) {
                const end = Math.min(i + step, all.length);
                await pump(all.subarray(i, end), end >= all.length);
            }
            if (!all.length) {
                await pump(new Uint8Array(0), true);
            }
            return;
        }

        const ctrl = new AbortController();
        const connectTimer = setTimeout(function () {
            try {
                ctrl.abort();
            } catch (_) {}
        }, CONNECT_TIMEOUT_MS);
        let response;
        try {
            response = await fetch(url, { cache: 'no-store', signal: ctrl.signal });
        } catch (err) {
            clearTimeout(connectTimer);
            if (err && err.name === 'AbortError') {
                throw new Error('zip download connect timeout after ' + CONNECT_TIMEOUT_MS + 'ms: ' + url);
            }
            // fetch 不可用时退回 XHR 整包
            const buffer = await downloadZip(url, onProgress);
            const all = new Uint8Array(buffer);
            const step = 256 * 1024;
            for (let i = 0; i < all.length; i += step) {
                const end = Math.min(i + step, all.length);
                await pump(all.subarray(i, end), end >= all.length);
            }
            if (!all.length) {
                await pump(new Uint8Array(0), true);
            }
            return;
        }
        // 关键修复：拿到响应头就停掉建连计时器。
        // 旧实现把这个 120s 计时器一直挂到 finally，等于给整包又加了一道总时长上限。
        clearTimeout(connectTimer);
        if (!response.ok) {
            if (response.status === 404) {
                throw new Error(
                    'zip download 404 (bundle missing on server; index.html may be stale, hard refresh to recover): ' +
                        response.status +
                        ' ' +
                        url,
                );
            }
            throw new Error('zip download failed: ' + response.status + ' ' + url);
        }
        if (!response.body || !response.body.getReader) {
            const buffer = await response.arrayBuffer();
            const all = new Uint8Array(buffer);
            const step = 256 * 1024;
            for (let i = 0; i < all.length; i += step) {
                const end = Math.min(i + step, all.length);
                await pump(all.subarray(i, end), end >= all.length);
            }
            if (!all.length) {
                await pump(new Uint8Array(0), true);
            }
            return;
        }

        const total = Number(response.headers.get('content-length') || 0);
        const reader = response.body.getReader();
        const startedAt = Date.now();
        let lastDataAt = startedAt;
        let received = 0;
        let abortedBy = '';

        // 超时看门狗必须独立于 read() 循环。
        // 旧实现把空闲检查写在循环顶部，可 `await reader.read()` 本身会挂起：
        // 移动网络从 WiFi 切到 4G、TCP 半开、边缘节点掐连接时，read() 可能
        // 永远不 resolve，循环顶部的 IDLE/HARD_CAP 检查**一次都执行不到**，
        // 表现就是进度条永远停在那里，刷新后重装又卡在同一个包。
        // 这里改成定时器直接 abort()：pending 的 read() 会立刻 reject，
        // 控制权回到 catch，能正常报错、重试、降级。
        let idleTimer = setTimeout(function () {
            abortedBy = 'idle';
            try {
                ctrl.abort();
            } catch (_) {}
        }, IDLE_TIMEOUT_MS);
        const hardTimer = setTimeout(function () {
            abortedBy = 'hard';
            try {
                ctrl.abort();
            } catch (_) {}
        }, HARD_CAP_MS);

        function bumpIdle() {
            if (abortedBy) {
                return;
            }
            clearTimeout(idleTimer);
            idleTimer = setTimeout(function () {
                abortedBy = 'idle';
                try {
                    ctrl.abort();
                } catch (_) {}
            }, IDLE_TIMEOUT_MS);
        }

        try {
            for (;;) {
                const result = await reader.read();
                if (result.done) {
                    break;
                }
                received += result.value.byteLength;
                lastDataAt = Date.now();
                if (onProgress) {
                    if (total > 0) {
                        onProgress(Math.min(0.85, (received / total) * 0.85));
                    } else {
                        onProgress(Math.min(0.7, received / (received + 512 * 1024)));
                    }
                }
                // 背压等待（等磁盘写完）不是"网络空闲"，这段时间不能算进空闲超时，
                // 否则低端机写 32 MB 会被误判成断流。
                clearTimeout(idleTimer);
                try {
                    await pump(result.value, false);
                } finally {
                    bumpIdle();
                }
            }
        } catch (err) {
            if (abortedBy === 'idle') {
                throw new Error(
                    'zip download stalled (no data for ' + IDLE_TIMEOUT_MS + 'ms): ' + url,
                );
            }
            if (abortedBy === 'hard') {
                throw new Error('zip download exceeded hard cap: ' + url);
            }
            throw err;
        } finally {
            clearTimeout(connectTimer);
            clearTimeout(idleTimer);
            clearTimeout(hardTimer);
            // 提前退出（报错/超时）时连接还开着，显式取消，避免半开连接挂着
            cancelReaderQuietly(reader);
        }
    }

    /**
     * 收敛同一个 bundle 的旧版本缓存。
     *
     * 抽成独立函数是因为它有两个调用点：
     * 1. 装完包之后；
     * 2. 命中 hasCompleteBundle 直接返回时。
     *
     * 旧实现只在第 1 条路径清理，于是"版本切换 + 别的标签开着"这种常见组合
     * （那一轮otherTabs 为真、跳过清理）会在下次冷启时因为 #2 直接 return，
     * 旧版本目录永远留着 —— 单包 189 MB，累积几版就是几百 MB，
     * 配额一满就把写入降级到 session，性能链一路往下掉。
     */
    async function pruneOtherVersions(bundleName, version) {
        const otherTabs = S().hasOtherLiveTabs ? await S().hasOtherLiveTabs() : true;
        if (otherTabs) {
            log().info('keep old bundle versions, other tabs open', bundleName);
            return 0;
        }
        // 注意：局部变量不要叫 api，会遮蔽模块级的 api()
        const store = await S().resolvePersistent();
        const session = S().ensureSession();
        const keys = (await store.keys()).concat(await session.keys());
        const keep = R().buildCacheName(bundleName, version);
        let removed = 0;
        for (let i = 0; i < keys.length; i++) {
            const parsed = R().parseCacheKey(keys[i]);
            if (parsed && parsed.name === bundleName && keys[i] !== keep) {
                try {
                    await store.delete(keys[i]);
                    await session.delete(keys[i]);
                    removed += 1;
                } catch (err) {
                    log().warn('prune old bundle version failed', keys[i], err);
                }
            }
        }
        if (removed) {
            log().info('pruned old bundle versions', bundleName, 'keep=', keep, 'removed=', removed);
        }
        return removed;
    }

    /**
     * 这个版本在缓存里已经落了多少条目。
     *
     * 用途：判断上一次安装是不是被中断了（大退、杀进程、断网、电尽）。
     * 中断时缓存里会留下"写了一半"的条目，而 installed 记录还没写。
     * 现在的策略是：只要查到残留就整包清空重装，不再做条目级续装。
     */
    async function cachedEntryCount(bundleName, version) {
        try {
            const api = await S().resolvePersistent();
            const cacheName = R().buildCacheName(bundleName, version);
            if (!(await api.has(cacheName))) {
                return 0;
            }
            const cache = await api.open(cacheName);
            if (!cache.keys) {
                return 0;
            }
            const keys = await cache.keys();
            return keys ? keys.length : 0;
        } catch (_) {
            return 0;
        }
    }

    async function installBundleAsync(bundleName, options) {
        await S().resolvePersistent();
        const bundles = getAllBundles();
        const version = bundles[bundleName];
        if (!version) {
            throw new Error('bundle not in allBundles: ' + bundleName);
        }
        if (await S().hasCompleteBundle(bundleName, version)) {
            emitProgress(bundleName, 1);
            // 已是最新且完整：仍然要收敛旧版本，否则残留永远等不到清理
            try {
                await pruneOtherVersions(bundleName, version);
            } catch (err) {
                log().warn('pruneOtherVersions (already installed) failed', bundleName, err);
            }
            return;
        }
        // 走到这里说明"没装完整"。上一轮留下的半截缓存（大退、杀进程、断网、
        // 解包写盘中断）一律丢弃重装：条目级续装要逐条探测 + 全包 CRC 才算完，
        // 快网下反而比清空重下慢，半新半旧的目录排查时也更容易误导。
        // 先删后装还能顺手释放配额，避免"越补越挤"。
        const partial = await cachedEntryCount(bundleName, version);
        const runOptions = options;
        if (partial > 0) {
            const cacheName = R().buildCacheName(bundleName, version);
            log().info('discard partial install', bundleName, version, 'cached=' + partial);
            try {
                const store = await S().resolvePersistent();
                await store.delete(cacheName);
            } catch (err) {
                log().warn('discard partial cache failed', bundleName, err);
            }
            try {
                const session = S().ensureSession ? S().ensureSession() : null;
                if (session) {
                    await session.delete(cacheName);
                }
            } catch (_) {}
        }
        if (api().Network && typeof api().Network.dropBundleUrls === 'function') {
            api().Network.dropBundleUrls(bundleName);
        }
        const url = R().zipUrlForBundle(bundleName, version, getCdnAddress());
        log().info('installBundle start', bundleName, version, url);
        emitProgress(bundleName, 0);
        let writeResult;
        if (canStreamUnzip()) {
            writeResult = await unzipToCacheStream(bundleName, version, url, runOptions);
        } else {
            let buffer = await downloadZip(url, function (p) {
                emitProgress(bundleName, p);
            });
            emitProgress(bundleName, 0.88);
            let files = await unzipWithFflate(buffer);
            // 整包已经在内存里：直接从头读中央目录，做和流式路径一样的逐条校验
            const computedCrc = new Map();
            const crcNames = Object.keys(files);
            for (let i = 0; i < crcNames.length; i++) {
                computedCrc.set(crcNames[i], crc32Final(crc32Update(crc32Init(), files[crcNames[i]])));
            }
            const verdict = verifyBundleCrc(new Uint8Array(buffer), buffer.byteLength, computedCrc);
            buffer = null;
            if (verdict.status === 'mismatch') {
                throw await failBundleCrc(bundleName, version, verdict);
            }
            writeResult = await writeUnzippedFiles(bundleName, version, files, runOptions);
            files = null;
        }
        emitProgress(bundleName, 0.99);
        // 清掉该 bundle 其它版本（与本函数开头"已装完"分支共用同一套逻辑）
        await pruneOtherVersions(bundleName, version);
        if (!writeResult.allPersistent) {
            // session-only：本页可读（须走页面拦截）；仍写入 fileCounts，刷新后无 cache 会清掉 installed
            if (S().markSessionSpill) {
                S().markSessionSpill();
            }
            await S().setInstalledVersion(bundleName, version, { fileCount: writeResult.fileCount });
            log().warn(
                'installBundle session-only (quota), marked for this page',
                bundleName,
                version,
                'files=',
                writeResult.fileCount,
            );
            emitProgress(bundleName, 1);
            return;
        }
        await S().setInstalledVersion(bundleName, version, { fileCount: writeResult.fileCount });
        emitProgress(bundleName, 1);
        log().info('installBundle done', bundleName, version, 'files=', writeResult.fileCount);
    }

    /**
     * 共享安装 Promise：并发 install / AndWait 不会 hang，也不劫持全局回调
     */
    function runInstall(bundleName, options) {
        const name = String(bundleName || '').trim();
        if (!name) {
            const err = new Error('bundleName is empty');
            emitError('(empty)', err);
            return Promise.reject(err);
        }
        if (inflight[name]) {
            return inflight[name];
        }
        const task = Promise.resolve()
            .then(function () {
                return installBundleAsync(name, options);
            })
            .then(function () {
                emitSuccess(name);
            })
            .catch(function (err) {
                log().error('installBundle failed', name, err);
                emitError(name, err);
                throw err;
            })
            .then(
                function () {
                    delete inflight[name];
                },
                function (err) {
                    delete inflight[name];
                    throw err;
                },
            );
        inflight[name] = task;
        return task;
    }

    function installBundle(bundleName) {
        runInstall(bundleName).catch(function () {
            // 错误已通过 onBundleInstallError 抛出；同步 API 吞掉 rejection
        });
    }

    function cleanBundle(bundleName) {
        const name = String(bundleName || '').trim();
        Promise.resolve()
            .then(function () {
                if (api().Network && typeof api().Network.dropBundleUrls === 'function') {
                    api().Network.dropBundleUrls(name);
                }
                return S().deleteBundleAllVersions(name);
            })
            .then(function () {
                log().info('cleanBundle done', name);
            })
            .catch(function (err) {
                log().warn('cleanBundle failed', name, err);
            });
    }

    function cleanAllBundles() {
        Promise.resolve()
            .then(function () {
                return S().deleteAllBundles();
            })
            .then(function () {
                log().info('cleanAllBundles done');
                emitCleanFinish();
            })
            .catch(function (err) {
                log().warn('cleanAllBundles failed', err);
                emitCleanFinish();
            });
    }

    /**
     * 检查 Bundle 是否已缓存当前构建的最新版本
     * @returns {Promise<0|1>} 0=已有最新缓存；1=需要执行 installBundle
     */
    function checkBundleVersion(bundleName) {
        const name = String(bundleName || '').trim();
        return Promise.resolve()
            .then(function () {
                if (!name) {
                    return 1;
                }
                const bundles = getAllBundles();
                const version = bundles[name];
                if (!version) {
                    log().warn('checkBundleVersion: bundle not in allBundles', name);
                    return 1;
                }
                return S()
                    .resolvePersistent()
                    .then(function () {
                        return S().hasCompleteBundle(name, version);
                    })
                    .then(function (ok) {
                        return ok ? 0 : 1;
                    });
            })
            .catch(function (err) {
                log().warn('checkBundleVersion failed', name, err);
                return 1;
            });
    }

    /**
     * 供 Update / init 预装等待完成（与 installBundle 共享同一 Promise）
     */
    function installBundleAndWait(bundleName, options) {
        return runInstall(bundleName, options);
    }

    // 全部挂到 WebBundleZipper，避免顶层全局污染
    const root = api();
    root.Installer = {
        installBundle: installBundle,
        installBundleAndWait: installBundleAndWait,
        checkBundleVersion: checkBundleVersion,
        cleanBundle: cleanBundle,
        cleanAllBundles: cleanAllBundles,
        // 仅供自测与排障：逐条 CRC 校验的内部件，运行时链路不依赖这些入口
        __crc: {
            crc32: function (u8) {
                return crc32Final(crc32Update(crc32Init(), u8));
            },
            parseCentralDirectory: parseCentralDirectory,
            verifyBundleCrc: verifyBundleCrc,
            createTailBuffer: createTailBuffer,
        },
    };
    root.installBundle = installBundle;
    root.checkBundleVersion = checkBundleVersion;
    root.cleanBundle = cleanBundle;
    root.cleanAllBundles = cleanAllBundles;
})(typeof window !== 'undefined' ? window : self);
