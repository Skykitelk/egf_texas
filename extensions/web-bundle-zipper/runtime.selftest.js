/**
 * 运行时回归自测。
 *
 * 两类断言：
 * A. 行为断言：用 vm 真正加载 files/bundle_runtime.js，跑纯函数
 *    （URL 归一化 / 包名解析 / 缓存键 / 快照比较）。这些是缓存命中的地基，
 *    改错了不会报错，只会静默全线 miss 或命中错内容。
 * B. 契约断言：检查本轮四处修复的技术特征还在，防止以后被改回去。
 *
 * 跑：node runtime.selftest.js
 */
"use strict";

const fs = require("fs");
const path = require("path");
const vm = require("vm");

let pass = 0;
let fail = 0;

function ok(name, cond, detail) {
    if (cond) {
        pass += 1;
        console.log("  PASS  " + name);
    } else {
        fail += 1;
        console.log("  FAIL  " + name + (detail ? "  → " + detail : ""));
    }
}

function eq(name, actual, expected) {
    const a = JSON.stringify(actual);
    const e = JSON.stringify(expected);
    ok(name, a === e, "got " + a + ", want " + e);
}

function readFile(rel) {
    return fs.readFileSync(path.join(__dirname, rel), "utf8");
}

// ---------------------------------------------------------------- A. 行为断言

function makeRuntime() {
    const stub = {
        location: {
            href: "https://game.example.com/app2/h5/v48/index.html",
            pathname: "/app2/h5/v48/index.html",
            search: "",
            origin: "https://game.example.com",
        },
        navigator: {},
    };
    const ctx = {
        self: stub,
        window: stub,
        console,
        URL,
        URLSearchParams,
        Response,
        Headers,
        DOMException,
        setTimeout,
        clearTimeout,
    };
    vm.createContext(ctx);
    vm.runInContext(readFile("files/bundle_runtime.js"), ctx);
    return stub.WebBundleZipper.Runtime;
}

console.log("[A] bundle_runtime 行为");

const R = makeRuntime();

// A1/A2 部署前缀无关性：换版本、换域名都不能换缓存键，否则每次发版等于全量重下
eq(
    "A1 稳定缓存键丢掉部署前缀 (v48)",
    R.toStableCachePath("https://cdn.x.com/app2/h5/v48/assets/main/a.png"),
    "/assets/main/a.png",
);
eq(
    "A2 两个版本落到同一个键 (v46 == v48)",
    R.toStableCachePath("https://cdn.x.com/app2/h5/v46/assets/main/a.png"),
    R.toStableCachePath("https://cdn.x.com/app2/h5/v48/assets/main/a.png"),
);

// A3 包名解析：正常 / zip / 未登记包 / 非资源路径
eq("A3a 正常资源 → 包名", R.resolveBundleFromUrl("/assets/hall/x.png", { hall: "1" }), "hall");
eq("A3b zip 不算资源", R.resolveBundleFromUrl("/assets/hall.abc123.zip", { hall: "1" }), null);
eq("A3c 未登记包被拒", R.resolveBundleFromUrl("/assets/nope/x.png", { hall: "1" }), null);
eq("A3d 入口文件不是资源", R.resolveBundleFromUrl("/index.html", { hall: "1" }), null);

// A4 缓存名往返
const cn = R.buildCacheName("main", "24b5e");
eq("A4 缓存名往返", R.parseCacheKey(cn), { name: "main", version: "24b5e" });

// A5 路径穿越必须被拒（zip 里的条目名不可信）
eq("A5a 拒绝 ../", R.resourceUrlInBundle("main", "../etc/passwd"), "");
eq("A5b 拒绝中途 ..", R.resourceUrlInBundle("main", "a/../../b"), "");
eq("A5c 正常相对路径可用", R.resourceUrlInBundle("main", "dir/x.png").indexOf("/assets/main/dir/x.png") > 0, true);

// A6 指纹与顺序无关：allBundles 的 key 顺序变了不能算"新版本"
eq(
    "A6 指纹与 key 顺序无关",
    R.fingerprintBundles({ b: "2", a: "1" }),
    R.fingerprintBundles({ a: "1", b: "2" }),
);

// A7 快照比较：忽略时间戳，只看内容
const base = { schema: 1, runtimeVersion: "r1", initBundles: { main: "m1" }, allBundlesFp: "fp" };
const withTs = Object.assign({}, base, { ackedAt: 123, updatedAt: 456 });
eq("A7a 时间戳不参与比较", R.snapshotsEqual(base, withTs), true);
eq(
    "A7b initBundles 变了就不等",
    R.snapshotsEqual(base, Object.assign({}, base, { initBundles: { main: "m2" } })),
    false,
);
eq(
    "A7c allBundlesFp 变了就不等",
    R.snapshotsEqual(base, Object.assign({}, base, { allBundlesFp: "fp2" })),
    false,
);

// ---------------------------------------------------------------- B. 契约断言

console.log("[B] 本轮修复的契约");

const installer = readFile("files/bundle_installer.js");
const bootstrap = readFile("files/bootstrap.js");
const ui = readFile("files/runtime_update_ui.js");

// B1 下载超时不再用"总时长 120 秒"
ok("B1a 不再有 timeoutMs = 120000", installer.indexOf("timeoutMs = 120000") < 0);
ok("B1b 不再设置 xhr.timeout", !/xhr\.timeout\s*=/.test(installer));
ok(
    "B1c 三档超时常量齐全",
    /CONNECT_TIMEOUT_MS\s*=\s*\d+/.test(installer) &&
        /IDLE_TIMEOUT_MS\s*=\s*\d+/.test(installer) &&
        /HARD_CAP_MS\s*=\s*\d+/.test(installer),
);
ok(
    "B1d 空闲超时按 IDLE_TIMEOUT_MS 计时（不是总时长）",
    /setTimeout\([\s\S]{0,240}IDLE_TIMEOUT_MS/.test(installer),
);
ok(
    "B1e 每收到数据就重置空闲计时",
    /lastDataAt\s*=\s*Date\.now\(\)/.test(installer),
);
// 建连计时器必须在判断 response.ok 之前就清掉，否则等于又加了一道总时长
const streamZipSrc = installer.slice(installer.indexOf("async function streamZip"));
const clearIdx = streamZipSrc.indexOf("clearTimeout(connectTimer)");
const okIdx = streamZipSrc.indexOf("if (!response.ok)");
ok(
    "B1f 拿到响应头先清建连计时器",
    clearIdx > 0 && okIdx > clearIdx,
    "clear@" + clearIdx + " ok@" + okIdx,
);

// B2 引擎加载失败要有可见提示
ok(
    "B2a 引擎失败调用 showStartupFailure",
    /engine entry import failed[\s\S]{0,400}showStartupFailure\(/.test(bootstrap),
);
ok("B2b 有统一的 hideSplash", /function hideSplash\(\)/.test(bootstrap));
ok("B2c bootGame 末尾有失败兜底 catch", /bootGame aborted/.test(bootstrap));

// B3 一次性 URL 标记会被清理
ok("B3a 定义 cleanupUrlFlags", /function cleanupUrlFlags\(\)/.test(bootstrap));
ok(
    "B3b 熔断标记各有清理路径",
    /ONESHOT_URL_FLAGS\s*=\s*\[[^\]]*_bzforce[^\]]*\]/.test(bootstrap) &&
        /ONESHOT_URL_FLAGS\s*=\s*\[[^\]]*_bzr/.test(bootstrap) &&
        // _bzts 不能进一次性列表（会被立刻清掉导致无限刷新），改由冷却期处理
        /BZTS_FLAG = '_bzts'/.test(bootstrap) &&
        /Date\.now\(\) - stamp > BZTS_COOLDOWN_MS/.test(bootstrap),
);
ok(
    "B3c 批号一致分支里清标记",
    /if\s*\(!versionMismatch\)\s*\{[\s\S]{0,300}cleanupUrlFlags\(\)/.test(bootstrap),
);

// B4 已装完也要收敛旧版本
ok("B4a 抽出 pruneOtherVersions", /function pruneOtherVersions\(/.test(bootstrap) === false && /function pruneOtherVersions\(/.test(installer));
const pruneCalls = (installer.match(/pruneOtherVersions\(bundleName,\s*version\)/g) || []).length;
ok("B4b 两个分支都收敛", pruneCalls >= 2, "calls=" + pruneCalls);

// B5 未就绪窗口按次数退避
ok("B5a 有封顶常量", /NOT_READY_WINDOW_MAX\s*=\s*\d+/.test(bootstrap));
ok("B5b 命中次数参与计算", /NOT_READY_COUNT_KEY/.test(bootstrap));
ok(
    "B5c 清零时一并清计数",
    /function clearNotReady\(\)[\s\S]{0,400}removeItem\(NOT_READY_COUNT_KEY\)/.test(bootstrap),
);

// B6 更新弹窗有超时文案兜底
ok("B6a 弹窗有超时提示", /noticeTimer\s*=\s*setTimeout\(/.test(ui));
const noticeBlock = (ui.match(/noticeTimer = setTimeout\(function \(\) \{[\s\S]*?\}, 60000\);/) || [""])[0];
ok(
    "B6b 超时只改文案不自动继续",
    noticeBlock.length > 0 &&
        noticeBlock.indexOf("resolve(") < 0 &&
        noticeBlock.indexOf("updateOfflineHint") >= 0 &&
        noticeBlock.indexOf("msg.textContent = t('updateOfflineHint')") >= 0,
    noticeBlock.length ? "block 内含 resolve() 或缺文案" : "没找到 60000 超时块",
);

// B7 内存降级有提示
ok("B7 内存降级提示", /storage fell back to memory/.test(bootstrap));

// ---------------------------------------------------------------- C. shell 路径匹配

function makeSw() {
    const stub = {
        location: {
            href: "https://game.example.com/app2/h5/v48/sw.js",
            pathname: "/app2/h5/v48/sw.js",
            origin: "https://game.example.com",
            search: "",
        },
        addEventListener: function () {},
        removeEventListener: function () {},
    };
    const ctx = {
        self: stub,
        console,
        URL,
        Response,
        Headers,
        Request,
        TextDecoder,
        setTimeout,
        clearTimeout,
        Promise,
        caches: {
            open: function () {
                return Promise.resolve(null);
            },
            keys: function () {
                return Promise.resolve([]);
            },
            has: function () {
                return Promise.resolve(false);
            },
            delete: function () {
                return Promise.resolve(false);
            },
            match: function () {
                return Promise.resolve(null);
            },
        },
    };
    vm.createContext(ctx);
    vm.runInContext(readFile("files/zipcacher.js"), ctx);
    return stub.WebBundleZipper.SW._test;
}

console.log("[C] shell 路径匹配");

const sw = makeSw();
sw.setShellEntries([{ p: "img/logo.png" }, { p: "cocos-js/cc.js" }, { p: "src/effect.bin" }, { p: "index.html" }]);

ok("C1 部署目录下的 shell 文件命中", sw.shellMatchPath("/app2/h5/v48/img/logo.png") !== null);
ok("C2 bundle 内同名图片不命中 shell", sw.shellMatchPath("/assets/main/img/logo.png") === null);
ok("C3 bundle 内同名 bin 不命中 shell", sw.shellMatchPath("/assets/game1261/src/effect.bin") === null);
ok("C4 根路径直接命中", sw.shellMatchPath("/img/logo.png") !== null);
ok("C5 带部署前缀的 bundle 路径不命中", sw.shellMatchPath("/app2/h5/v48/assets/main/img/logo.png") === null);
ok("C6 深层 shell 文件命中", sw.shellMatchPath("/app2/h5/v48/cocos-js/cc.js") !== null);
ok("C7 不相关路径不命中", sw.shellMatchPath("/other/thing.png") === null);
ok("C8 前缀相似但不同名不命中", sw.shellMatchPath("/app2/h5/v48/myimg/logo.png") === null);

// ---------------------------------------------------------------- D. 本轮修复的契约

console.log("[D] 本轮修复的契约");

const zipcacherSrc = readFile("files/zipcacher.js");
const storageSrc = readFile("files/storage_adapter.js");

const fetchBlock = zipcacherSrc.slice(zipcacherSrc.indexOf("global.addEventListener('fetch'"));
const assetIdx = fetchBlock.indexOf("shouldInterceptAssetUrl");
const shellIdx = fetchBlock.indexOf("shellMatchPath(new URL");
ok("D1 fetch 先判 bundle 再判 shell", assetIdx > 0 && shellIdx > assetIdx, "asset@" + assetIdx + " shell@" + shellIdx);
ok("D2 shellMatchPath 显式排除 /assets/", /prefix\.indexOf\('\/assets\/'\)\s*>=\s*0/.test(zipcacherSrc));
ok("D3 有 spill 条目上限常量", /SPILL_FILE_LIMIT\s*=\s*\d+/.test(storageSrc));
ok(
    "D4 超限直接丢弃不搬移",
    /urls\.length\s*>\s*SPILL_FILE_LIMIT[\s\S]{0,400}api\.delete\(cacheName\)/.test(storageSrc),
);
ok(
    "D5 搬移过程定期让出主线程",
    /SPILL_YIELD_EVERY/.test(storageSrc) && /setTimeout\(r,\s*0\)/.test(storageSrc),
);

// ---------------------------------------------------------------- E. 第三轮修复的契约

console.log("[E] 第三轮修复的契约");

// E1-E4：下载空闲超时必须独立于 read()，否则 read 挂起时检查永远执行不到
ok("E1 空闲/硬上限用独立定时器 abort", /abortedBy\s*=\s*'idle'/.test(installer) && /abortedBy\s*=\s*'hard'/.test(installer));
ok("E2 不再在循环顶部做空闲判断", !/now\s*-\s*lastDataAt\s*>\s*IDLE_TIMEOUT_MS/.test(installer));
ok(
    "E3 背压等待期间暂停空闲计时",
    /clearTimeout\(idleTimer\);[\s\S]{0,200}await pump\(result\.value/.test(installer),
);
ok(
    "E4 退出时取消 reader 并清两个定时器",
    /clearTimeout\(hardTimer\);[\s\S]{0,200}cancelReaderQuietly\(reader\)/.test(installer),
);
ok(
    "E4b reader.cancel 返回的 rejection 被吞掉（断流时否则会冒 unhandledrejection）",
    /function cancelReaderQuietly\(reader\)[\s\S]{0,700}p\.then\(/.test(installer),
);
ok(
    "E5 abort 后翻译成可读错误",
    /abortedBy\s*===\s*'idle'[\s\S]{0,200}zip download stalled/.test(installer) &&
        /abortedBy\s*===\s*'hard'[\s\S]{0,200}hard cap/.test(installer),
);

// E6-E8：更新连续失败要有降级出口，不能把用户困在"重试"按钮上
ok("E6 有降级启动函数", /function fallbackBootAfterUpdateFailure\(/.test(bootstrap));
ok(
    "E7 连续失败两次触发降级",
    /updateFailCount\s*>=\s*2[\s\S]{0,400}fallbackBootAfterUpdateFailure\(\)/.test(bootstrap),
);
ok(
    "E8 降级优先回滚内联表",
    /function fallbackBootAfterUpdateFailure[\s\S]{0,1200}restoreEmbeddedBundles\(\)/.test(bootstrap),
);

// ----------------------------------------------------------------
console.log("[F] 极限场景（断网/弱网/大退）相关契约");

const storage = readFile("files/storage_adapter.js");
const network = readFile("files/network_intercept.js");

// F1 中断安装后整包丢弃重装（用户口径：清空后全量重下，重新落盘）
ok(
    "F1a 安装前探测已落盘条目",
    /async function cachedEntryCount\(bundleName, version\)[\s\S]{0,400}cache\.keys\(\)/.test(installer),
);
ok(
    "F1b 查到残留就清空该版本缓存",
    /const partial = await cachedEntryCount\(bundleName, version\)/.test(installer) &&
        /if \(partial > 0\)/.test(installer) &&
        /discard partial install/.test(installer) &&
        /await store\.delete\(cacheName\)/.test(installer),
);
ok(
    "F1c 不再做条目级续装（resume/entryKeyIndex 全清）",
    !/RESUME_MIN_ENTRIES/.test(installer) &&
        !/buildEntryKeyIndex/.test(installer) &&
        !/options\.resume/.test(installer),
);
ok(
    "F1d 重试也不再带 resume，一律从头装",
    !/resume: true/.test(bootstrap) && !/with resume/.test(bootstrap),
);
ok(
    "F1e 停摆看门狗按落盘进展重置",
    /lastSettled/.test(installer) && /if \(settled !== lastSettled\)/.test(installer),
);
ok(
    "F1f init 包重试两次且带退避",
    /retryDelays = \[800, 2600\]/.test(bootstrap) && /for \(let attempt = 0; attempt < retryDelays\.length/.test(bootstrap),
);
ok(
    "F1g 启动失败给可点的重试入口",
    /function setInitBundlesFailed/.test(ui) &&
        /bz-init-retry/.test(ui) &&
        /ui\.setInitBundlesFailed/.test(bootstrap),
);
{
    const hooksSrc = fs.readFileSync(path.join(__dirname, "source/hooks.ts"), "utf8");
    ok(
        "F1l uiText 内联前转义 <，防止自定义文案里的 </script> 截断启动脚本",
        hooksSrc.indexOf("replace(/</g, '\\\\u003c')") >= 0,
    );
    ok(
        "F1m ui-text.json 解析失败不炸构建",
        /ui-text\.json 解析失败/.test(hooksSrc),
    );
}

ok(
    "F1i 404 文案不含中文（玩家可见文案一律英文）",
    !/zip download 404 \([^)]*[\u4e00-\u9fa5]/.test(installer),
    (installer.match(/zip download 404 \([^)]{0,40}/) || [])[0],
);
ok(
    "F1j failReason 认得 'zip download 404 (...)' 形态（否则落到 unknown 把原始长串甩给玩家）",
    bootstrap.includes("zip download (?:failed:?") && /const http = [\/]zip download/.test(bootstrap),
);
ok(
    "F1k 404/403 等永久错误不再重试",
    /permanent HTTP ' \+ perm\[1\]/.test(bootstrap) && /skip retry/.test(bootstrap),
);

ok(
    "F1h 90s 兜底不再无条件藏遮罩",
    /function armInitLoadingFailsafe/.test(bootstrap) &&
        /if \(hasBoot\) \{/.test(bootstrap) &&
        /txt\('startupTimeout'\)/.test(bootstrap),
);

// F2 meta 读-改-写必须串行，否则并发安装会互相覆盖 installed
ok("F2a 存在串行化的 meta 写入口", /let metaChain = Promise\.resolve\(\)/.test(storage) && /function updateMeta\(mutator\)/.test(storage));
ok("F2b 安装登记走串行入口", /function setInstalledVersion[\s\S]{0,200}return updateMeta\(/.test(storage));
ok("F2c 导出 updateMeta 供 bootstrap 复用", /updateMeta: updateMeta/.test(storage));
ok(
    "F2d bootstrap 优先用串行入口",
    /typeof store\.updateMeta === 'function'[\s\S]{0,120}await store\.updateMeta\(patch\)/.test(bootstrap),
);

// F3 XHR abort 必须真的取消，不能再回调已取消的请求
ok("F3a 保存原生 abort", /xhrAbort = proto\.abort/.test(network));
ok("F3b open 重置取消标记", /__bzAborted = false/.test(network));
ok("F3c abort 置位", /proto\.abort = function \(\)[\s\S]{0,120}__bzAborted = true/.test(network));
ok(
    "F3d 结果返回时丢弃",
    /if \(xhr\.__bzAborted\) \{[\s\S]{0,120}return;/.test(network) &&
        (network.match(/xhr\.__bzAborted/g) || []).length >= 3,
);

// F4 _bzts 刷新熔断不能被 cleanup 立刻清掉，否则会无限刷新
ok("F4a _bzts 不在一次性清理列表", !/ONESHOT_URL_FLAGS = \[[^\]]*_bzts/.test(bootstrap));
ok(
    "F4b _bzts 有冷却期",
    /BZTS_COOLDOWN_MS = 5 \* 60 \* 1000/.test(bootstrap) &&
        /Date\.now\(\) - stamp > BZTS_COOLDOWN_MS/.test(bootstrap),
);

// F5 多标签判定宁可保守：误删别人正在用的缓存比多占几分钟严重得多。
// 注意这条以前只看了「判定阈值 300000」，没看「清理阈值 20000」，
// 结果 bug 在断言全绿的情况下活了很久：判定函数内部先调 touchThisTab()，
// 20 秒以上的条目被删掉，5 分钟的宽容等于没写。现在要求两处共用一个常量。
ok(
    "F5 心跳清理与判定共用同一阈值，且不低于 5 分钟",
    /TAB_HEARTBEAT_TTL_MS = 300000/.test(storage) &&
        /now - Number\(map\[key\] \|\| 0\) > TAB_HEARTBEAT_TTL_MS/.test(storage) &&
        /now - Number\(map\[key\] \|\| 0\) <= TAB_HEARTBEAT_TTL_MS/.test(storage) &&
        !/> 20000\b/.test(storage),
    "清理=" + (/now - Number\(map\[key\] \|\| 0\) > (\d+)/.exec(storage) || [])[1],
);

ok(
    "F6 更新弹框建不出来时不放行更新（不能静默下几十 MB）",
    /if \(!modal \|\| !nowBtn\) \{[\s\S]{0,400}?resolve\(false\)/.test(ui) &&
        /const agreed = ui && ui\.showRuntimeUpdateModal/.test(bootstrap) &&
        /if \(agreed === false\)/.test(bootstrap),
);

ok(
    "F6b 连弹框 DOM 都建不出来时，返回 false 而不是把异常抛给启动流程",
    /try \{\s*ensureDom\(\);\s*\} catch \(_\) \{[\s\S]{0,200}?return Promise\.resolve\(false\)/.test(ui),
);

// F5b 行为级：touchThisTab() 不能把「60 秒没心跳」的后台标签清掉。
// 这是 F5 的实证版本 —— 阈值写成常量也可能被改成 20s，只有真跑一遍才看得见。
{
    const box = {};
    const lsFake = {
        getItem: (k) => (k in box ? String(box[k]) : null),
        setItem: (k, v) => {
            box[k] = String(v);
        },
        removeItem: (k) => {
            delete box[k];
        },
    };
    const ssFake = {
        getItem: (k) => (k === "bzTabId" ? "B" : null),
        setItem: () => {},
        removeItem: () => {},
    };
    const sandbox = {
        console,
        Date,
        Promise,
        setTimeout,
        clearTimeout,
        JSON,
        Math,
        Number,
        String,
        Object,
        Array,
        Error,
        localStorage: lsFake,
        sessionStorage: ssFake,
        navigator: {},
        document: { getElementById: () => null, createElement: () => ({ style: {} }) },
        location: { href: "https://game.example.com/app2/h5/v50/index.html" },
        fetch: () => Promise.reject(new Error("no net")),
    };
    sandbox.window = sandbox;
    sandbox.self = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(storage, sandbox, { filename: "storage_adapter.js" });
    sandbox.WebBundleZipper = sandbox.WebBundleZipper || {};
    sandbox.WebBundleZipper.Runtime = sandbox.WebBundleZipper.Runtime || {};
    sandbox.WebBundleZipper.Network = sandbox.WebBundleZipper.Network || {};

    const now = Date.now();
    box["BundleZipper.tabs"] = JSON.stringify({ A: now - 60000, B: now });
    sandbox.WebBundleZipper.Storage.touchThisTab();
    const after = JSON.parse(box["BundleZipper.tabs"] || "{}");
    ok(
        "F5b 60 秒没心跳的后台标签不会被 touchThisTab 清掉",
        after.A !== undefined,
        box["BundleZipper.tabs"],
    );

    box["BundleZipper.tabs"] = JSON.stringify({ A: now - 600000, B: now });
    sandbox.WebBundleZipper.Storage.touchThisTab();
    const after2 = JSON.parse(box["BundleZipper.tabs"] || "{}");
    ok("F5c 真死掉的标签（10 分钟）仍会被清掉", after2.A === undefined, box["BundleZipper.tabs"]);
}

// ----------------------------------------------------------------
console.log("[G] 逐条 CRC 校验（内容指纹）");

// 真跑一遍：node 侧造一个 zip，加载 files/bundle_installer.js 的内部件验证算法与判定
const fflate = require("fflate");
const zlib = require("zlib");
const crcCtx = {
    console,
    setTimeout,
    clearTimeout,
    TextDecoder,
    Uint8Array,
    Int32Array,
    Map,
    Promise,
    Response,
    Headers,
};
crcCtx.self = crcCtx;
crcCtx.window = crcCtx;
vm.createContext(crcCtx);
vm.runInContext(readFile("files/bundle_installer.js"), crcCtx);
const crcTool = crcCtx.self.WebBundleZipper.Installer.__crc;

const payload = Buffer.from("cash spin payload 0123456789 abcdefghij");
const tiny = new Uint8Array([1, 2, 3, 4, 5]);
const zip = fflate.zipSync({ "main/a.json": new Uint8Array(payload), "main/b.bin": tiny }, { level: 0 });

ok("G1 crc32 与 zlib 一致", crcTool.crc32(new Uint8Array(payload)) === zlib.crc32(payload));
ok("G2 空数据 CRC 为 0", crcTool.crc32(new Uint8Array(0)) === 0);

const dir = crcTool.parseCentralDirectory(zip, zip.length);
ok("G3 中央目录可解析出全部条目", dir && dir.size === 2, dir ? "size=" + dir.size : "null");
ok("G4 中央目录 CRC 与实算一致", dir && dir.get("main/a.json") === zlib.crc32(payload) && dir.get("main/b.bin") === zlib.crc32(Buffer.from(tiny)));

const good = new Map([
    ["main/a.json", zlib.crc32(payload)],
    ["main/b.bin", zlib.crc32(Buffer.from(tiny))],
]);
ok("G5 全对判 ok", crcTool.verifyBundleCrc(zip, zip.length, good).status === "ok");

const tampered = new Map(good);
tampered.set("main/b.bin", (good.get("main/b.bin") ^ 0xff) >>> 0);
const bad = crcTool.verifyBundleCrc(zip, zip.length, tampered);
ok(
    "G6 改一条判 mismatch 并点名",
    bad.status === "mismatch" && bad.mismatched.length === 1 && bad.mismatched[0] === "main/b.bin",
    JSON.stringify(bad),
);
ok("G7 mismatch 时报出比对条数", bad.checked === 2, "checked=" + bad.checked);
ok(
    "G8 中央目录读不到时降级 unavailable（不误杀）",
    crcTool.verifyBundleCrc(new Uint8Array(64), 64, good).status === "unavailable",
);
ok(
    "G9 条目名全对不上时降级 unavailable",
    crcTool.verifyBundleCrc(zip, zip.length, new Map([["main/zzz.bin", 1]])).status === "unavailable",
);

// 尾窗：只保留最后一段也要能拼出完整中央目录
const tail = crcTool.createTailBuffer(1024 * 1024);
for (let i = 0; i < zip.length; i += 37) {
    tail.push(zip.subarray(i, Math.min(i + 37, zip.length)));
}
ok("G10 滚动尾窗能还原完整字节", tail.size() === zip.length && tail.view().length === zip.length);
ok(
    "G11 尾窗字节可解析中央目录",
    (crcTool.parseCentralDirectory(tail.view(), tail.size()) || new Map()).size === 2,
);
const small = crcTool.createTailBuffer(40);
for (let i = 0; i < zip.length; i += 64) small.push(zip.subarray(i, Math.min(i + 64, zip.length)));
ok(
    "G12 窗口不够时返回不可解析而不是乱判",
    crcTool.verifyBundleCrc(small.view(), small.size(), good).status === "unavailable",
);

// 契约：这些技术特征不能被改回去
ok("G13 用 slice-by-8 表（速度）", /for \(let s = 1; s < 8; s\+\+\)/.test(installer) && /t7\[v & 0xff\]/.test(installer));
ok(
    "G14 流式路径保留原始字节尾窗",
    /createTailBuffer\(4 \* 1024 \* 1024\)/.test(installer) && /tail\.push\(chunk\)/.test(installer),
);
ok(
    "G15 解压时逐条累加 CRC",
    /let crcState = crc32Init\(\)/.test(installer) && /computedCrc\.set\(entryName, crc32Final\(crcState\)\)/.test(installer),
);
ok(
    "G16 收尾用中央目录比对",
    /verifyBundleCrc\(tail\.view\(\), tail\.size\(\), computedCrc\)/.test(installer),
);
ok(
    "G17 坏包只清坏版本、不误伤旧版本，再抛错",
    /async function purgeBadVersion\(bundleName, version\)/.test(installer) &&
        /if \(map && map\[bundleName\] === version\)/.test(installer) &&
        /await purgeBadVersion\(bundleName, version\)/.test(installer) &&
        !/S\(\)\.deleteBundleAllVersions\(bundleName\)/.test(installer) &&
        /throw await failBundleCrc/.test(installer),
);
ok(
    "G17b 坏包 message 是英文、技术细节走 bzDetail，玩家文案由 UI 词表兜底",
    /new Error\('Resource check failed/.test(installer) &&
        /err\.bzDetail =/.test(installer) &&
        /bzCrcMismatch/.test(installer),
);
ok(
    "G18 校验器自身失败只降级不阻断",
    /crc unavailable, skip verify/.test(installer),
);
ok(
    "G19 整包兜底路径也校验",
    /verifyBundleCrc\(new Uint8Array\(buffer\), buffer\.byteLength, computedCrc\)/.test(installer),
);
ok(
    "G20 install 结果带 crc 状态便于观测",
    /crc: verdict\.status/.test(installer),
);

// ----------------------------------------------------------------

console.log("");
console.log(pass + " passed, " + fail + " failed");
process.exit(fail === 0 ? 0 : 1);