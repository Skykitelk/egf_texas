import fs from 'fs';
import path from 'path';
import crypto from 'crypto';

/**
 * Shell 清单：启动期一定会请求、且内容随构建变化的一批文件。
 * 由 SW 用 cache-first 常驻，第二次启动直接从磁盘拿，不再发请求。
 *
 * 纳入范围（主体是"文件名里带内容 hash"的，URL 本身就是内容指纹，缓存永不脏）：
 * - cocos-js/  引擎
 * - src/       入口与 systemjs bundle
 * - lib/       插件运行时脚本
 * - 根目录 hash 名 js/css/json（index.*.js、application.*.js、settings.*.json …）
 * - img/       固定名图片，靠清单里的 md5 做 key，清单变则自动失效
 *
 * 明确排除：index.html、bz-publish.json、sw.js、manifest.webmanifest、
 * assets/**（已由 bundle zip 管理）、androidWVAdjust/（固定名且非启动关键）。
 */
export type ShellEntry = { p: string; m: string; i?: 1 };

export type ShellManifest = {
    entries: ShellEntry[];
    total: number;
    skipped: number;
};

const SHELL_DIRS = ['cocos-js', 'src', 'lib', 'img'];
const SHELL_ROOT_RE = /^[^/]+\.[0-9a-f]{5,40}\.(?:js|css|json)$/i;
const HASHED_NAME_RE = /\.[0-9a-f]{5,40}\.(?:js|css|json)$/i;
/** 总量上限：超过就丢弃后续文件（按路径排序，先小后大），避免单次缓存挤爆配额 */
export const SHELL_MAX_TOTAL = 24 * 1024 * 1024;

function md5File(file: string) {
    return crypto.createHash('md5').update(fs.readFileSync(file)).digest('hex');
}

function walkFiles(root: string, rel: string, out: string[]) {
    const abs = rel ? path.join(root, rel) : root;
    let entries: fs.Dirent[];
    try {
        entries = fs.readdirSync(abs, { withFileTypes: true });
    } catch (_) {
        return;
    }
    for (const ent of entries) {
        const childRel = rel ? `${rel}/${ent.name}` : ent.name;
        if (ent.isDirectory()) {
            walkFiles(root, childRel, out);
        } else if (ent.isFile()) {
            out.push(childRel);
        }
    }
}

/**
 * 扫描构建产物，生成 shell 清单。
 * 必须在 lib/*.js 与 index.html 全部落盘后调用，否则算到的 md5 是旧内容。
 */
export function collectShellFiles(dest: string, maxTotal = SHELL_MAX_TOTAL): ShellManifest {
    const candidates: string[] = [];
    for (const dir of SHELL_DIRS) {
        walkFiles(dest, dir, candidates);
    }
    try {
        const rootEntries = fs.readdirSync(dest, { withFileTypes: true });
        for (const ent of rootEntries) {
            if (ent.isFile() && SHELL_ROOT_RE.test(ent.name)) {
                candidates.push(ent.name);
            }
        }
    } catch (_) {}

    const entries: ShellEntry[] = [];
    let total = 0;
    let skipped = 0;
    for (const rel of candidates.sort()) {
        const abs = path.join(dest, rel);
        let size = 0;
        try {
            size = fs.statSync(abs).size;
        } catch (_) {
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
        const entry: ShellEntry = { p: rel, m: md5File(abs) };
        if (HASHED_NAME_RE.test(rel)) {
            entry.i = 1;
        }
        entries.push(entry);
    }
    return { entries, total, skipped };
}

/** 清单指纹：只含 路径 + 内容 md5，用于日志/诊断与后续灰度开关 */
export function shellFingerprint(entries: ShellEntry[]) {
    const hash = crypto.createHash('md5');
    hash.update(entries.map((e) => `${e.p}:${e.m}`).join('|'));
    return hash.digest('hex').substring(0, 6).toLowerCase();
}