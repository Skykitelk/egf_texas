"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.verifyBuildOutput = verifyBuildOutput;
const fs_1 = __importDefault(require("fs"));
const path_1 = __importDefault(require("path"));
const crypto_1 = __importDefault(require("crypto"));
const LIB_HASHED_RE = /^(.+)\.([0-9a-f]{6})\.(js|css)$/;
function md5(content) {
    return crypto_1.default.createHash('md5').update(content).digest('hex');
}
function readText(file) {
    try {
        return fs_1.default.readFileSync(file).toString();
    }
    catch (_) {
        return null;
    }
}
function readJson(file) {
    const text = readText(file);
    if (text === null) {
        return null;
    }
    try {
        return JSON.parse(text);
    }
    catch (_) {
        return null;
    }
}
/**
 * 从 src[start] 处的 { 或 [ 开始，按括号配平截出完整字面量。
 * 跳过字符串内的括号与转义字符：bundle 名和版本号是纯字母数字，不会嵌套，够用。
 */
function sliceBalanced(src, start) {
    const open = src[start];
    if (open !== '{' && open !== '[') {
        return null;
    }
    const close = open === '{' ? '}' : ']';
    let depth = 0;
    let inString = false;
    let quote = '';
    let escaped = false;
    for (let i = start; i < src.length; i += 1) {
        const ch = src[i];
        if (inString) {
            if (escaped) {
                escaped = false;
            }
            else if (ch === '\\') {
                escaped = true;
            }
            else if (ch === quote) {
                inString = false;
            }
            continue;
        }
        if (ch === '"' || ch === "'") {
            inString = true;
            quote = ch;
            continue;
        }
        if (ch === open) {
            depth += 1;
        }
        else if (ch === close) {
            depth -= 1;
            if (depth === 0) {
                return src.substring(start, i + 1);
            }
        }
    }
    return null;
}
/** 取 `W.<key> = <literal>` 里的字面量（字符串返回内容，对象/数组返回原文） */
function pickInline(html, key) {
    const m = new RegExp(`W\\.${key}\\s*=\\s*`).exec(html);
    if (!m) {
        return null;
    }
    const from = m.index + m[0].length;
    const ch = html[from];
    if (ch === '"' || ch === "'") {
        const end = html.indexOf(ch, from + 1);
        return end < 0 ? null : html.substring(from + 1, end);
    }
    return sliceBalanced(html, from);
}
/** 取 `marker: <literal>` 或 `const X = <literal>` 里冒号/等号后面的字面量 */
function pickAfter(src, marker) {
    const at = src.indexOf(marker);
    if (at < 0) {
        return null;
    }
    let i = at + marker.length;
    while (i < src.length && /\s/.test(src[i])) {
        i += 1;
    }
    const ch = src[i];
    if (ch === '"' || ch === "'") {
        const end = src.indexOf(ch, i + 1);
        return end < 0 ? null : src.substring(i + 1, end);
    }
    return sliceBalanced(src, i);
}
function parseJsonLiteral(literal) {
    if (literal === null) {
        return null;
    }
    try {
        return JSON.parse(literal);
    }
    catch (_) {
        return null;
    }
}
/** zip 头两字节是 "PK"，能抓到写了一半或 0 字节的坏包 */
function zipHeaderOk(file) {
    try {
        const fd = fs_1.default.openSync(file, 'r');
        try {
            const buf = Buffer.alloc(2);
            const read = fs_1.default.readSync(fd, buf, 0, 2, 0);
            return read === 2 && buf[0] === 0x50 && buf[1] === 0x4b;
        }
        finally {
            fs_1.default.closeSync(fd);
        }
    }
    catch (_) {
        return false;
    }
}
function listFiles(dir) {
    try {
        return fs_1.default
            .readdirSync(dir)
            .filter((name) => name.charAt(0) !== '.' && fs_1.default.statSync(path_1.default.join(dir, name)).isFile());
    }
    catch (_) {
        return [];
    }
}
/** 两个版本表的差异，返回人类可读的描述行 */
function diffTables(aName, a, bName, b) {
    const lines = [];
    const aKeys = Object.keys(a);
    const bKeys = Object.keys(b);
    const missing = aKeys.filter((k) => !(k in b));
    const extra = bKeys.filter((k) => !(k in a));
    const mismatch = aKeys.filter((k) => k in b && a[k] !== b[k]);
    if (missing.length) {
        lines.push(`${bName} 缺 ${missing.length} 个包：${missing.slice(0, 5).join(', ')}${missing.length > 5 ? ' …' : ''}`);
    }
    if (extra.length) {
        lines.push(`${bName} 多 ${extra.length} 个包：${extra.slice(0, 5).join(', ')}${extra.length > 5 ? ' …' : ''}`);
    }
    if (mismatch.length) {
        const sample = mismatch
            .slice(0, 3)
            .map((k) => `${k}: ${aName}=${a[k]} / ${bName}=${b[k]}`)
            .join('; ');
        lines.push(`${mismatch.length} 个包版本不一致：${sample}${mismatch.length > 3 ? ' …' : ''}`);
    }
    return lines;
}
function verifyBuildOutput(dest) {
    const t0 = Date.now();
    const errors = [];
    const warns = [];
    let checks = 0;
    const err = (code, message) => {
        errors.push({ level: 'error', code, message });
    };
    const warn = (code, message) => {
        warns.push({ level: 'warn', code, message });
    };
    const pass = () => {
        checks += 1;
    };
    const html = readText(path_1.default.join(dest, 'index.html'));
    const sw = readText(path_1.default.join(dest, 'sw.js'));
    const publish = readJson(path_1.default.join(dest, 'bz-publish.json'));
    // ── CV00 前置：三个入口文件必须可读可解析 ──────────────────
    if (html === null) {
        err('CV00', 'index.html 缺失或不可读（产物目录不完整？）');
    }
    if (sw === null) {
        err('CV00', 'sw.js 缺失或不可读');
    }
    if (publish === null) {
        err('CV00', 'bz-publish.json 缺失或不是合法 JSON');
    }
    if (html === null || sw === null || publish === null) {
        return {
            ok: false,
            checks,
            errors,
            warns,
            ms: Date.now() - t0,
        };
    }
    pass();
    // ── CV01 / CV02 版本号三处一致 ────────────────────────────
    const inlineV = pickInline(html, 'publishVersion');
    const inlineRuntime = pickInline(html, 'runtimeVersion');
    const inlineSw = pickInline(html, 'swVersion');
    const fileV = publish.v || null;
    const fileRuntime = publish.runtimeVersion || null;
    const swV = pickAfter(sw, 'BUNDLE_ZIPPER_PUBLISH_VERSION =');
    const swRuntime = pickAfter(sw, 'BUNDLE_ZIPPER_SW_VERSION =');
    const vList = [
        ['index.html W.publishVersion', inlineV],
        ['bz-publish.json v', fileV],
        ['sw.js BUNDLE_ZIPPER_PUBLISH_VERSION', swV],
    ];
    const vMissing = vList.filter((item) => !item[1]).map((item) => item[0]);
    if (vMissing.length) {
        err('CV01', `publishVersion 取不到：${vMissing.join('、')}`);
    }
    else {
        const uniq = vList.map((item) => item[1]).filter((v, i, arr) => arr.indexOf(v) === i);
        if (uniq.length > 1) {
            err('CV01', `publishVersion 三处不一致：${vList.map((item) => `${item[0]}=${item[1]}`).join(' | ')}`);
        }
        else {
            pass();
        }
    }
    const rList = [
        ['index.html W.runtimeVersion', inlineRuntime],
        ['index.html W.swVersion', inlineSw],
        ['bz-publish.json runtimeVersion', fileRuntime],
        ['sw.js BUNDLE_ZIPPER_SW_VERSION', swRuntime],
    ];
    const rMissing = rList.filter((item) => !item[1]).map((item) => item[0]);
    if (rMissing.length) {
        err('CV02', `runtimeVersion 取不到：${rMissing.join('、')}`);
    }
    else {
        const uniq = rList.map((item) => item[1]).filter((v, i, arr) => arr.indexOf(v) === i);
        if (uniq.length > 1) {
            err('CV02', `runtimeVersion 不一致：${rList.map((item) => `${item[0]}=${item[1]}`).join(' | ')}`);
        }
        else {
            pass();
        }
    }
    // ── CV03 三张版本表必须完全一致 ───────────────────────────
    const fileTable = publish.allBundles || {};
    const inlineTable = parseJsonLiteral(pickInline(html, 'allBundles'));
    const swTable = parseJsonLiteral(pickAfter(sw, 'knownBundles:'));
    if (!inlineTable) {
        err('CV03', 'index.html 里取不到 W.allBundles 版本表');
    }
    else if (!swTable) {
        err('CV03', 'sw.js 里取不到 knownBundles 版本表');
    }
    else {
        const lines = [
            ...diffTables('index.html 内联表', inlineTable, 'bz-publish.json', fileTable),
            ...diffTables('sw.js knownBundles', swTable, 'bz-publish.json', fileTable),
        ];
        if (lines.length) {
            err('CV03', `版本表不一致（bz-publish.json 有 ${Object.keys(fileTable).length} 个包）：\n  - ${lines.join('\n  - ')}`);
        }
        else {
            pass();
        }
    }
    // ── CV04 lib/ 文件名 hash == 内容 md5 ────────────────────
    const libDir = path_1.default.join(dest, 'lib');
    const libFiles = listFiles(libDir);
    if (!libFiles.length) {
        err('CV04', 'lib/ 为空，运行时脚本没有写入');
    }
    else {
        const bad = [];
        const unhashed = [];
        for (const name of libFiles) {
            const m = LIB_HASHED_RE.exec(name);
            if (!m) {
                unhashed.push(name);
                continue;
            }
            const actual = md5(fs_1.default.readFileSync(path_1.default.join(libDir, name))).substring(0, 6);
            if (actual !== m[2]) {
                bad.push(`${name}（名里 ${m[2]}，实际 ${actual}）`);
            }
        }
        if (unhashed.length) {
            // lib/ 允许存在固定名文件：build-templates/web-mobile/lib/ 会被 Cocos
            // 原样拷进产物，用户可以往里放自己的脚本（例如走 dsbridge 的 mini-game-sdk.js）。
            // 这类文件名字不变、内容会变，保护靠两点：
            //   1) 必须在 shell 清单里（SW 才能按 ?bzmd5= 区分内容）；
            //   2) 必须被发布失效覆盖（invalidate.ts 的 lib/* 通配）。
            // 少第 1 点就是真错误（SW 分不清新旧内容），只满足 1 则降级为警告。
            const shellEntriesForLib = parseJsonLiteral(pickAfter(sw, 'shell:')) || [];
            const shellLibPaths = {};
            for (const entry of shellEntriesForLib) {
                if (entry && entry.p) {
                    shellLibPaths[entry.p] = true;
                }
            }
            const notInShell = unhashed.filter((name) => !shellLibPaths[`lib/${name}`]);
            const inShell = unhashed.filter((name) => shellLibPaths[`lib/${name}`]);
            if (notInShell.length) {
                err('CV04', `lib/ 下固定名文件未进 shell 清单，SW 无法按内容区分新旧：${notInShell.join(', ')}`);
            }
            if (inShell.length) {
                warn('CV04', `lib/ 下固定名文件（依赖 lib/* 失效与清单 md5，改内容须重新发布）：${inShell.join(', ')}`);
            }
        }
        if (bad.length) {
            err('CV04', `lib/ 文件名 hash 与内容不符：${bad.join('; ')}`);
        }
        if (!unhashed.length && !bad.length) {
            pass();
        }
    }
    // ── CV05 importScripts 目标必须存在 ──────────────────────
    const importBlock = /importScripts\(([\s\S]*?)\)/.exec(sw);
    if (!importBlock) {
        err('CV05', 'sw.js 里没有 importScripts(...)');
    }
    else {
        const targets = (importBlock[1].match(/["']([^"']+)["']/g) || []).map((s) => s.substring(1, s.length - 1));
        if (!targets.length) {
            err('CV05', 'sw.js 的 importScripts 没有列出任何文件');
        }
        else {
            const missing = targets.filter((rel) => {
                const clean = rel.replace(/^\.\//, '');
                return !fs_1.default.existsSync(path_1.default.join(dest, clean));
            });
            if (missing.length) {
                err('CV05', `sw.js importScripts 指向不存在的文件：${missing.join(', ')}`);
            }
            else {
                pass();
            }
        }
    }
    // ── CV06 / CV07 / CV08 shell 清单 ────────────────────────
    const shellEntries = parseJsonLiteral(pickAfter(sw, 'shell:'));
    if (!shellEntries) {
        err('CV06', 'sw.js 里取不到 shell 清单（SW.init 的 shell 字段）');
    }
    else {
        const shellPaths = {};
        for (const entry of shellEntries) {
            if (entry && entry.p) {
                shellPaths[entry.p] = true;
            }
        }
        const shellList = Object.keys(shellPaths);
        // CV06 清单里的文件必须真实存在
        const gone = shellList.filter((rel) => !fs_1.default.existsSync(path_1.default.join(dest, rel)));
        if (gone.length) {
            err('CV06', `shell 清单指向不存在的文件 ${gone.length} 个：${gone.slice(0, 5).join(', ')}${gone.length > 5 ? ' …' : ''}`);
        }
        else {
            pass();
        }
        // CV07 img/ 下每个文件都要进清单：固定名，只能靠清单 md5 失效
        const imgDir = path_1.default.join(dest, 'img');
        const imgFiles = listFiles(imgDir);
        if (imgFiles.length) {
            const outOfShell = imgFiles.filter((name) => !shellPaths[`img/${name}`]);
            if (outOfShell.length) {
                err('CV07', `img/ 下有 ${outOfShell.length} 个文件不在 shell 清单里（固定名文件漏了会长期返回缓存旧图）：${outOfShell.join(', ')}`);
            }
            else {
                pass();
            }
        }
        else {
            warn('CV07', 'img/ 不存在或为空，PWA 图标可能没复制成功');
        }
        // CV08 src/effect.bin 同样固定名，必须在清单里
        const effectBin = path_1.default.join(dest, 'src/effect.bin');
        if (fs_1.default.existsSync(effectBin)) {
            const size = fs_1.default.statSync(effectBin).size;
            if (!size) {
                warn('CV08', 'src/effect.bin 存在但为 0 字节，不会进 shell 清单');
            }
            else if (!shellPaths['src/effect.bin']) {
                err('CV08', 'src/effect.bin 不在 shell 清单里（固定名文件，更新后用户会一直拿到旧内容）');
            }
            else {
                pass();
            }
        }
    }
    // ── CV09 版本表里每个包都要有合法 zip ────────────────────
    const assetsDir = path_1.default.join(dest, 'assets');
    const bundleNames = Object.keys(fileTable);
    if (!bundleNames.length) {
        err('CV09', 'bz-publish.json 的 allBundles 为空，没有可发布的包');
    }
    else {
        const missing = [];
        const corrupt = [];
        for (const name of bundleNames) {
            const zipPath = path_1.default.join(assetsDir, `${name}.${fileTable[name]}.zip`);
            if (!fs_1.default.existsSync(zipPath)) {
                missing.push(`${name}.${fileTable[name]}.zip`);
                continue;
            }
            if (!zipHeaderOk(zipPath)) {
                corrupt.push(`${name}.${fileTable[name]}.zip`);
            }
        }
        if (missing.length) {
            err('CV09', `${missing.length} 个 bundle 缺 zip：${missing.slice(0, 5).join(', ')}${missing.length > 5 ? ' …' : ''}`);
        }
        if (corrupt.length) {
            err('CV09', `${corrupt.length} 个 zip 头非法（可能写了一半）：${corrupt.slice(0, 5).join(', ')}${corrupt.length > 5 ? ' …' : ''}`);
        }
        if (!missing.length && !corrupt.length) {
            pass();
        }
    }
    // ── 附：initBundles 必须在版本表里 ───────────────────────
    const initBundles = publish.initBundles || [];
    const lostInit = initBundles.filter((name) => !fileTable[name]);
    if (lostInit.length) {
        err('CV10', `initBundles 里的包不在版本表里：${lostInit.join(', ')}`);
    }
    else {
        pass();
    }
    // ── CV11 UA 垫片的点号没被构建流程改写 ───────────────────
    // Cocos 构建会重写 HTML 里的相对路径字面量，模板里只写一个点号的字符串
    // 会被当成「当前目录」替换成入口脚本名（历史上成了 replace(/_/g, 'index.<hash>.js')）。
    // 后果仅限统计：iOS 版本号会变成 "17index.xxxxxxx.js2" 这种乱码，启动不受影响，
    // 因此这里只报警告，不拦构建。
    if (html.includes('__bzSimpleUAResult')) {
        const uaLine = /replace\(\/_\/g,\s*([^)]+)\)/.exec(html);
        const operand = uaLine ? uaLine[1].trim() : '';
        const looksLikeScriptName = /\.js['"]/.test(operand);
        if (looksLikeScriptName) {
            warn('CV11', `UA 垫片的点号被构建改写（现为 ${operand}），iOS 版本号统计会失真；模板应改用 String.fromCharCode(46)`);
        }
        else {
            pass();
        }
    }
    return {
        ok: errors.length === 0,
        checks,
        errors,
        warns,
        ms: Date.now() - t0,
    };
}
