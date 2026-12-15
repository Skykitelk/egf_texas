export const VERSION_INFO_FILE = "version-info.json";

export interface VersionEntry {
    path: string;
    md5: string;
}

export function buildVersionInfo(files: Array<{ relative: string; md5: string }>): VersionEntry[] {
    return files
        .filter((file) => file.relative !== VERSION_INFO_FILE && file.relative !== "")
        .map((file) => ({ path: file.relative, md5: file.md5.toLowerCase() }))
        .sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0);
}

export function serializeVersionInfo(entries: VersionEntry[]): string {
    return `${JSON.stringify({ files: entries }, null, 2)}\n`;
}

export function parseVersionInfo(text: string): Map<string, string> {
    let raw: unknown;
    try {
        raw = JSON.parse(text);
    } catch {
        throw new Error("版本信息不是有效的 JSON");
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        throw new Error("版本信息缺少 files");
    }
    const files = (raw as { files?: unknown }).files;
    if (!Array.isArray(files)) {
        throw new Error("版本信息缺少 files");
    }
    const entries = new Map<string, string>();
    for (const item of files) {
        if (!item || typeof item !== "object" || Array.isArray(item)) {
            throw new Error("版本信息条目无效");
        }
        const filePath = (item as { path?: unknown }).path;
        const md5 = (item as { md5?: unknown }).md5;
        if (typeof filePath !== "string" || filePath === "" || filePath === VERSION_INFO_FILE) {
            throw new Error("版本信息条目无效");
        }
        if (typeof md5 !== "string" || !/^[a-f0-9]{32}$/i.test(md5)) {
            throw new Error("版本信息条目无效");
        }
        entries.set(filePath, md5.toLowerCase());
    }
    return entries;
}
