"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.trimConfig = trimConfig;
exports.summariesOf = summariesOf;
exports.activeConfig = activeConfig;
exports.newProfileId = newProfileId;
exports.unusedProfileId = unusedProfileId;
exports.exportFileName = exportFileName;
exports.upsertProfile = upsertProfile;
exports.createProfile = createProfile;
exports.replaceProfile = replaceProfile;
exports.deleteProfile = deleteProfile;
exports.activateProfile = activateProfile;
exports.serializeSharedConfig = serializeSharedConfig;
exports.parseSharedConfigText = parseSharedConfigText;
exports.normalizeLibrary = normalizeLibrary;
const CONFIG_KEYS = [
    "accessKeyId",
    "secretAccessKey",
    "region",
    "bucket",
    "distributionId",
    "localDir",
    "previousPrefix",
    "currentPrefix",
];
function trimConfig(config) {
    return {
        accessKeyId: config.accessKeyId.trim(),
        secretAccessKey: config.secretAccessKey.trim(),
        region: config.region.trim(),
        bucket: config.bucket.trim(),
        distributionId: config.distributionId.trim(),
        localDir: config.localDir.trim(),
        previousPrefix: config.previousPrefix.trim(),
        currentPrefix: config.currentPrefix.trim(),
    };
}
function summariesOf(library) {
    return library.profiles.map((profile) => ({
        id: profile.id,
        name: profile.name,
        bucket: profile.config.bucket,
        region: profile.config.region,
        currentPrefix: profile.config.currentPrefix,
        updatedAt: profile.updatedAt,
    }));
}
function activeConfig(library) {
    const active = library.profiles.find((profile) => profile.id === library.activeId) ?? library.profiles[0];
    if (!active) {
        throw new Error("应用内没有配置");
    }
    return { ...active.config };
}
/**
 * 配置项的唯一标识：与 name 解耦，改名不换 id。
 * 用时间戳 + 随机段，避免同一毫秒内连续创建时撞号。
 */
function newProfileId() {
    return `p_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}
/** 在已有配置里取一个没被占用的 id */
function unusedProfileId(library) {
    const used = new Set(library.profiles.map((profile) => profile.id));
    for (let attempt = 0; attempt < 8; attempt += 1) {
        const id = newProfileId();
        if (!used.has(id)) {
            return id;
        }
    }
    return `p_${used.size}${Date.now().toString(36)}`;
}
function exportFileName(name) {
    const cleaned = name
        .trim()
        .replace(/[\\/:*?"<>|\u0000-\u001f]/g, "-")
        .replace(/^\.+/, "")
        .slice(0, 80);
    return `${cleaned || "s3-config"}.json`;
}
function upsertProfile(library, name, config, idFactory, now = new Date().toISOString()) {
    const trimmedName = name.trim();
    if (!trimmedName) {
        throw new Error("请填写配置名称");
    }
    const existing = library.profiles.find((profile) => profile.name === trimmedName);
    const profile = {
        id: existing?.id ?? idFactory(),
        name: trimmedName,
        updatedAt: now,
        config: trimConfig(config),
    };
    const profiles = existing
        ? library.profiles.map((item) => item.id === profile.id ? profile : item)
        : [...library.profiles, profile];
    return { activeId: profile.id, profiles };
}
function createProfile(library, name, config, idFactory, now = new Date().toISOString()) {
    const trimmedName = name.trim();
    if (!trimmedName) {
        throw new Error("请填写配置名称");
    }
    if (library.profiles.some((profile) => profile.name === trimmedName)) {
        throw new Error("已有同名配置");
    }
    return upsertProfile(library, trimmedName, config, idFactory, now);
}
function replaceProfile(library, id, name, config, now = new Date().toISOString()) {
    const trimmedName = name.trim();
    if (!trimmedName) {
        throw new Error("请填写配置名称");
    }
    if (!library.profiles.some((profile) => profile.id === id)) {
        throw new Error("应用内找不到这份配置");
    }
    if (library.profiles.some((profile) => profile.name === trimmedName && profile.id !== id)) {
        throw new Error("已有同名配置");
    }
    return {
        activeId: id,
        profiles: library.profiles.map((profile) => profile.id === id
            ? { id, name: trimmedName, updatedAt: now, config: trimConfig(config) }
            : profile),
    };
}
function deleteProfile(library, id) {
    if (!library.profiles.some((profile) => profile.id === id)) {
        throw new Error("应用内找不到这份配置");
    }
    const profiles = library.profiles.filter((profile) => profile.id !== id);
    const activeId = profiles.some((profile) => profile.id === library.activeId)
        ? library.activeId
        : profiles[0]?.id ?? "";
    return { activeId, profiles };
}
function activateProfile(library, id) {
    if (!library.profiles.some((profile) => profile.id === id)) {
        throw new Error("应用内找不到这份配置");
    }
    return { ...library, activeId: id };
}
function serializeSharedConfig(name, config) {
    return `${JSON.stringify({
        kind: "upload-to-s3-config",
        name: name.trim(),
        config: trimConfig(config),
    }, null, 2)}\n`;
}
function parseSharedConfigText(text, fallbackName = "", requireCredentials = true) {
    let raw;
    try {
        raw = JSON.parse(text.replace(/^\uFEFF/, ""));
    }
    catch {
        throw new Error("配置文件不是有效的 JSON");
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        throw new Error("配置文件不是 JSON 对象");
    }
    const record = raw;
    const nested = record.config;
    const source = nested && typeof nested === "object" && !Array.isArray(nested)
        ? nested
        : record;
    const config = emptyConfig();
    for (const key of CONFIG_KEYS) {
        const value = source[key];
        config[key] = typeof value === "string" ? value.trim() : "";
    }
    if (requireCredentials && (!config.accessKeyId || !config.secretAccessKey || !config.region || !config.bucket)) {
        throw new Error("配置文件缺少 accessKeyId、secretAccessKey、region 或 bucket");
    }
    const explicit = typeof record.name === "string" ? record.name.trim() : "";
    return {
        name: explicit || fallbackName.trim() || config.bucket,
        config,
    };
}
function normalizeLibrary(raw) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        return null;
    }
    const record = raw;
    if (!Array.isArray(record.profiles)) {
        return null;
    }
    if (record.profiles.length === 0) {
        return { activeId: "", profiles: [] };
    }
    const profiles = [];
    for (const item of record.profiles) {
        if (!item || typeof item !== "object" || Array.isArray(item)) {
            continue;
        }
        const profile = item;
        if (typeof profile.id !== "string" || typeof profile.name !== "string" || !profile.config) {
            continue;
        }
        try {
            const parsed = parseSharedConfigText(JSON.stringify({
                name: profile.name,
                config: profile.config,
            }), "", false);
            profiles.push({
                id: profile.id,
                name: parsed.name,
                updatedAt: typeof profile.updatedAt === "string" ? profile.updatedAt : "",
                config: parsed.config,
            });
        }
        catch {
            continue;
        }
    }
    if (profiles.length === 0) {
        return null;
    }
    const activeId = typeof record.activeId === "string" && profiles.some((profile) => profile.id === record.activeId)
        ? record.activeId
        : profiles[0].id;
    return { activeId, profiles };
}
function emptyConfig() {
    return {
        accessKeyId: "",
        secretAccessKey: "",
        region: "",
        bucket: "",
        distributionId: "",
        localDir: "",
        previousPrefix: "",
        currentPrefix: "",
    };
}
