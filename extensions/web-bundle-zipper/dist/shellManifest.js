"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.SHELL_MAX_TOTAL = void 0;
exports.collectShellFiles = collectShellFiles;
exports.shellFingerprint = shellFingerprint;
const fs_1 = __importDefault(require("fs"));
const path_1 = __importDefault(require("path"));
const crypto_1 = __importDefault(require("crypto"));
const SHELL_DIRS = ['cocos-js', 'src', 'lib', 'img'];
const SHELL_ROOT_RE = /^[^/]+\.[0-9a-f]{5,40}\.(?:js|css|json)$/i;
const HASHED_NAME_RE = /\.[0-9a-f]{5,40}\.(?:js|css|json)$/i;
/** 总量上限：超过就丢弃后续文件（按路径排序，先小后大），避免单次缓存挤爆配额 */
exports.SHELL_MAX_TOTAL = 24 * 1024 * 1024;
function md5File(file) {
    return crypto_1.default.createHash('md5').update(fs_1.default.readFileSync(file)).digest('hex');
}
function walkFiles(root, rel, out) {
    const abs = rel ? path_1.default.join(root, rel) : root;
    let entries;
    try {
        entries = fs_1.default.readdirSync(abs, { withFileTypes: true });
    }
    catch (_) {
        return;
    }
    for (const ent of entries) {
        const childRel = rel ? `${rel}/${ent.name}` : ent.name;
        if (ent.isDirectory()) {
            walkFiles(root, childRel, out);
        }
        else if (ent.isFile()) {
            out.push(childRel);
        }
    }
}
/**
 * 扫描构建产物，生成 shell 清单。
 * 必须在 lib/*.js 与 index.html 全部落盘后调用，否则算到的 md5 是旧内容。
 */
function collectShellFiles(dest, maxTotal = exports.SHELL_MAX_TOTAL) {
    const candidates = [];
    for (const dir of SHELL_DIRS) {
        walkFiles(dest, dir, candidates);
    }
    try {
        const rootEntries = fs_1.default.readdirSync(dest, { withFileTypes: true });
        for (const ent of rootEntries) {
            if (ent.isFile() && SHELL_ROOT_RE.test(ent.name)) {
                candidates.push(ent.name);
            }
        }
    }
    catch (_) { }
    const entries = [];
    let total = 0;
    let skipped = 0;
    for (const rel of candidates.sort()) {
        const abs = path_1.default.join(dest, rel);
        let size = 0;
        try {
            size = fs_1.default.statSync(abs).size;
        }
        catch (_) {
            continue;
        }
        if (!size) {
            continue;
        }
        if (total + size > maxTotal) {
            skipped += 1;
            continue;
        }
        total += size;
        const entry = { p: rel, m: md5File(abs) };
        if (HASHED_NAME_RE.test(rel)) {
            entry.i = 1;
        }
        entries.push(entry);
    }
    return { entries, total, skipped };
}
/** 清单指纹：只含 路径 + 内容 md5，用于日志/诊断与后续灰度开关 */
function shellFingerprint(entries) {
    const hash = crypto_1.default.createHash('md5');
    hash.update(entries.map((e) => `${e.p}:${e.m}`).join('|'));
    return hash.digest('hex').substring(0, 6).toLowerCase();
}
