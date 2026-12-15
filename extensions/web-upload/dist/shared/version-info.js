"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.VERSION_INFO_FILE = void 0;
exports.buildVersionInfo = buildVersionInfo;
exports.serializeVersionInfo = serializeVersionInfo;
exports.parseVersionInfo = parseVersionInfo;
exports.VERSION_INFO_FILE = "version-info.json";
function buildVersionInfo(files) {
    return files
        .filter((file) => file.relative !== exports.VERSION_INFO_FILE && file.relative !== "")
        .map((file) => ({ path: file.relative, md5: file.md5.toLowerCase() }))
        .sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0);
}
function serializeVersionInfo(entries) {
    return `${JSON.stringify({ files: entries }, null, 2)}\n`;
}
function parseVersionInfo(text) {
    let raw;
    try {
        raw = JSON.parse(text);
    }
    catch {
        throw new Error("版本信息不是有效的 JSON");
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        throw new Error("版本信息缺少 files");
    }
    const files = raw.files;
    if (!Array.isArray(files)) {
        throw new Error("版本信息缺少 files");
    }
    const entries = new Map();
    for (const item of files) {
        if (!item || typeof item !== "object" || Array.isArray(item)) {
            throw new Error("版本信息条目无效");
        }
        const filePath = item.path;
        const md5 = item.md5;
        if (typeof filePath !== "string" || filePath === "" || filePath === exports.VERSION_INFO_FILE) {
            throw new Error("版本信息条目无效");
        }
        if (typeof md5 !== "string" || !/^[a-f0-9]{32}$/i.test(md5)) {
            throw new Error("版本信息条目无效");
        }
        entries.set(filePath, md5.toLowerCase());
    }
    return entries;
}
