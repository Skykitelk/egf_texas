import type { AppConfig } from "./types";

export interface ProfileSummary {
    id: string;
    name: string;
    bucket: string;
    region: string;
    currentPrefix: string;
    updatedAt: string;
}

export interface StoredProfile {
    id: string;
    name: string;
    updatedAt: string;
    config: AppConfig;
}

export interface ProfileLibrary {
    activeId: string;
    profiles: StoredProfile[];
}

export interface ConfigState {
    config: AppConfig;
    profiles: ProfileSummary[];
    activeId: string;
}

const CONFIG_KEYS = [
    "accessKeyId",
    "secretAccessKey",
    "region",
    "bucket",
    "distributionId",
    "localDir",
    "previousPrefix",
    "currentPrefix",
] as const;

export function trimConfig(config: AppConfig): AppConfig {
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

export function summariesOf(library: ProfileLibrary): ProfileSummary[] {
    return library.profiles.map((profile) => ({
        id: profile.id,
        name: profile.name,
        bucket: profile.config.bucket,
        region: profile.config.region,
        currentPrefix: profile.config.currentPrefix,
        updatedAt: profile.updatedAt,
    }));
}

export function activeConfig(library: ProfileLibrary): AppConfig {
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
export function newProfileId(): string {
    return `p_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

/** 在已有配置里取一个没被占用的 id */
export function unusedProfileId(library: ProfileLibrary): string {
    const used = new Set(library.profiles.map((profile) => profile.id));
    for (let attempt = 0; attempt < 8; attempt += 1) {
        const id = newProfileId();
        if (!used.has(id)) {
            return id;
        }
    }
    return `p_${used.size}${Date.now().toString(36)}`;
}

export function exportFileName(name: string): string {
    const cleaned = name
        .trim()
        .replace(/[\\/:*?"<>|\u0000-\u001f]/g, "-")
        .replace(/^\.+/, "")
        .slice(0, 80);
    return `${cleaned || "s3-config"}.json`;
}

export function upsertProfile(
    library: ProfileLibrary,
    name: string,
    config: AppConfig,
    idFactory: () => string,
    now = new Date().toISOString(),
): ProfileLibrary {
    const trimmedName = name.trim();
    if (!trimmedName) {
        throw new Error("请填写配置名称");
    }
    const existing = library.profiles.find((profile) => profile.name === trimmedName);
    const profile: StoredProfile = {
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

export function createProfile(
    library: ProfileLibrary,
    name: string,
    config: AppConfig,
    idFactory: () => string,
    now = new Date().toISOString(),
): ProfileLibrary {
    const trimmedName = name.trim();
    if (!trimmedName) {
        throw new Error("请填写配置名称");
    }
    if (library.profiles.some((profile) => profile.name === trimmedName)) {
        throw new Error("已有同名配置");
    }
    return upsertProfile(library, trimmedName, config, idFactory, now);
}

export function replaceProfile(
    library: ProfileLibrary,
    id: string,
    name: string,
    config: AppConfig,
    now = new Date().toISOString(),
): ProfileLibrary {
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

export function deleteProfile(library: ProfileLibrary, id: string): ProfileLibrary {
    if (!library.profiles.some((profile) => profile.id === id)) {
        throw new Error("应用内找不到这份配置");
    }
    const profiles = library.profiles.filter((profile) => profile.id !== id);
    const activeId = profiles.some((profile) => profile.id === library.activeId)
        ? library.activeId
        : profiles[0]?.id ?? "";
    return { activeId, profiles };
}

export function activateProfile(library: ProfileLibrary, id: string): ProfileLibrary {
    if (!library.profiles.some((profile) => profile.id === id)) {
        throw new Error("应用内找不到这份配置");
    }
    return { ...library, activeId: id };
}

export function serializeSharedConfig(name: string, config: AppConfig): string {
    return `${JSON.stringify({
        kind: "upload-to-s3-config",
        name: name.trim(),
        config: trimConfig(config),
    }, null, 2)}\n`;
}

export function parseSharedConfigText(
    text: string,
    fallbackName = "",
    requireCredentials = true,
): { name: string; config: AppConfig } {
    let raw: unknown;
    try {
        raw = JSON.parse(text.replace(/^\uFEFF/, ""));
    } catch {
        throw new Error("配置文件不是有效的 JSON");
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        throw new Error("配置文件不是 JSON 对象");
    }
    const record = raw as Record<string, unknown>;
    const nested = record.config;
    const source = nested && typeof nested === "object" && !Array.isArray(nested)
        ? nested as Record<string, unknown>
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

export function normalizeLibrary(raw: unknown): ProfileLibrary | null {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        return null;
    }
    const record = raw as { activeId?: unknown; profiles?: unknown };
    if (!Array.isArray(record.profiles)) {
        return null;
    }
    if (record.profiles.length === 0) {
        return { activeId: "", profiles: [] };
    }
    const profiles: StoredProfile[] = [];
    for (const item of record.profiles) {
        if (!item || typeof item !== "object" || Array.isArray(item)) {
            continue;
        }
        const profile = item as Partial<StoredProfile>;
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
        } catch {
            continue;
        }
    }
    if (profiles.length === 0) {
        return null;
    }
    const activeId = typeof record.activeId === "string" && profiles.some((profile) => profile.id === record.activeId)
        ? record.activeId
        : profiles[0]!.id;
    return { activeId, profiles };
}

function emptyConfig(): AppConfig {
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
