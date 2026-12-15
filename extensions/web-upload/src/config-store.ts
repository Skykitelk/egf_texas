import { mkdir, readFile, rename, writeFile } from "fs/promises";
import path from "path";
import {
    activateProfile,
    activeConfig,
    createProfile,
    deleteProfile,
    newProfileId,
    replaceProfile,
    summariesOf,
    trimConfig,
    unusedProfileId,
    upsertProfile,
    exportFileName,
    parseSharedConfigText,
    serializeSharedConfig,
    type ConfigState,
    type ProfileLibrary,
    type StoredProfile,
} from "./shared/profiles";
import type { AppConfig } from "./shared/types";

function projectPath(): string {
    const root = Editor.Project?.path;
    if (!root) {
        throw new Error("当前没有打开的 Cocos 项目");
    }
    return root;
}

function storeFile(): string {
    return path.join(projectPath(), "config", "web-upload.json");
}

interface S3Record {
    /** 配置项唯一标识，选中项靠它定位，不靠 name */
    id: string;
    name: string;
    accessKeyId: string;
    secretAccessKey: string;
    region: string;
    bucket: string;
    distributionId: string;
}

interface Directories {
    localDir: string;
    previousPrefix: string;
    currentPrefix: string;
}

interface StoreFile {
    /** 当前选中的配置项 id（老文件里这里存的是 name，读入时自动迁移） */
    active: string;
    directories: Directories;
    configs: S3Record[];
}

export function defaultConfig(): AppConfig {
    const root = Editor.Project?.path ?? "";
    return {
        accessKeyId: "",
        secretAccessKey: "",
        region: "us-west-2",
        bucket: "u2joy",
        distributionId: "E331RZXW1ZX7JK",
        localDir: root ? path.join(root, "build", "web-mobile") : "",
        previousPrefix: "",
        currentPrefix: "app2/h5/v37",
    };
}

function defaultDirectories(): Directories {
    const config = defaultConfig();
    return {
        localDir: config.localDir,
        previousPrefix: config.previousPrefix,
        currentPrefix: config.currentPrefix,
    };
}

function s3Record(id: string, name: string, config: AppConfig): S3Record {
    const trimmed = trimConfig(config);
    return {
        id,
        name,
        accessKeyId: trimmed.accessKeyId,
        secretAccessKey: trimmed.secretAccessKey,
        region: trimmed.region,
        bucket: trimmed.bucket,
        distributionId: trimmed.distributionId,
    };
}

function withoutDirectories(config: AppConfig): AppConfig {
    return {
        ...trimConfig(config),
        localDir: "",
        previousPrefix: "",
        currentPrefix: "",
    };
}

function withDirectories(config: AppConfig, directories: Directories): AppConfig {
    return {
        ...trimConfig(config),
        localDir: directories.localDir,
        previousPrefix: directories.previousPrefix,
        currentPrefix: directories.currentPrefix,
    };
}

function readDirectories(raw: Partial<StoreFile>, embedded: Partial<AppConfig> | null): Directories {
    const fallback = defaultDirectories();
    const source = raw.directories && typeof raw.directories === "object" ? raw.directories : embedded;
    return {
        localDir: typeof source?.localDir === "string" ? source.localDir.trim() : fallback.localDir,
        previousPrefix: typeof source?.previousPrefix === "string" ? source.previousPrefix.trim() : fallback.previousPrefix,
        currentPrefix: typeof source?.currentPrefix === "string" ? source.currentPrefix.trim() : fallback.currentPrefix,
    };
}

interface StoreData {
    library: ProfileLibrary;
    directories: Directories;
    /** 读到的是旧格式（configs 缺 id，或 active 存的是 name），需要回写一次落成新格式 */
    migrated: boolean;
}

function nextFreeId(used: Set<string>): string {
    for (let attempt = 0; attempt < 8; attempt += 1) {
        const id = newProfileId();
        if (!used.has(id)) {
            return id;
        }
    }
    return `p_${used.size}${Date.now().toString(36)}`;
}

function storeFromRaw(raw: Partial<StoreFile> | null): StoreData | null {
    if (!raw || !Array.isArray(raw.configs)) {
        return null;
    }
    const profiles: StoredProfile[] = [];
    const sourceById = new Map<string, Partial<S3Record>>();
    const used = new Set<string>();
    let migrated = false;

    for (const item of raw.configs) {
        if (!item || typeof item !== "object" || typeof item.name !== "string" || !item.name.trim()) {
            continue;
        }
        const name = item.name.trim();
        let id = typeof item.id === "string" ? item.id.trim() : "";
        if (!id || used.has(id)) {
            // 老文件没有 id，或 id 撞了：补一个，稍后回写固化
            id = nextFreeId(used);
            migrated = true;
        }
        used.add(id);
        sourceById.set(id, item);
        profiles.push({
            id,
            name,
            updatedAt: "",
            config: withoutDirectories(trimConfig({
                localDir: "",
                previousPrefix: "",
                currentPrefix: "",
                ...item,
            })),
        });
    }
    if (profiles.length === 0 && raw.configs.length > 0) {
        return null;
    }

    const activeRaw = typeof raw.active === "string" ? raw.active.trim() : "";
    let activeId = "";
    if (activeRaw && profiles.some((profile) => profile.id === activeRaw)) {
        activeId = activeRaw;
    } else {
        // 兼容老文件：active 里存的是 name
        const byName = activeRaw ? profiles.find((profile) => profile.name === activeRaw) : undefined;
        activeId = byName?.id ?? profiles[0]?.id ?? "";
        if (activeId !== activeRaw) {
            // 只有真改写了选中项才需要回写，空配置不会每次启动都写一遍
            migrated = true;
        }
    }

    return {
        library: { activeId, profiles },
        directories: readDirectories(raw, sourceById.get(activeId) ?? raw.configs[0] ?? null),
        migrated,
    };
}

async function readStore(): Promise<StoreData | null> {
    let text: string;
    try {
        text = await readFile(storeFile(), "utf8");
    } catch {
        // 文件不存在（首次使用），按"没有配置"处理
        return null;
    }
    try {
        return storeFromRaw(JSON.parse(text) as Partial<StoreFile>);
    } catch {
        // 文件存在但内容坏了：留一份原件再走默认值，
        // 否则后面任何一次保存都会把它彻底覆盖，密钥就找不回来了
        try {
            await writeFile(`${storeFile()}.bad-${Date.now()}`, text, "utf8");
        } catch {
            /* 备份失败也要继续，不能卡住面板 */
        }
        return null;
    }
}

let storeQueue: Promise<void> = Promise.resolve();

function enqueueStore<T>(work: () => Promise<T>): Promise<T> {
    const run = storeQueue.then(work, work);
    storeQueue = run.then(() => undefined, () => undefined);
    return run;
}

async function writeStoreNow(library: ProfileLibrary, directories: Directories): Promise<void> {
    const filePath = storeFile();
    await mkdir(path.dirname(filePath), { recursive: true });
    const body: StoreFile = {
        // 只记 id，改配置名不会让"当前选中"丢失
        active: library.activeId,
        directories,
        configs: library.profiles.map((profile) => s3Record(profile.id, profile.name, profile.config)),
    };
    // 先写临时文件再 rename：rename 是原子的，崩在中途也不会留下一份解析不了的配置
    const temp = `${filePath}.tmp`;
    await writeFile(temp, `${JSON.stringify(body, null, 2)}\n`, "utf8");
    await rename(temp, filePath);
}

function writeStore(library: ProfileLibrary, directories: Directories): Promise<void> {
    return enqueueStore(() => writeStoreNow(library, directories));
}

async function ensureStore(): Promise<StoreData> {
    const existing = await readStore();
    if (existing) {
        return existing;
    }
    return {
        library: upsertProfile(
            { activeId: "", profiles: [] },
            "默认",
            withoutDirectories(defaultConfig()),
            () => newProfileId(),
        ),
        directories: defaultDirectories(),
        migrated: false,
    };
}

function toState(library: ProfileLibrary, config: AppConfig): ConfigState {
    return {
        config: trimConfig(config),
        profiles: summariesOf(library),
        activeId: library.activeId,
    };
}

function clearedConfig(directories: Directories): AppConfig {
    return withDirectories({
        accessKeyId: "",
        secretAccessKey: "",
        region: "",
        bucket: "",
        distributionId: "",
        localDir: "",
        previousPrefix: "",
        currentPrefix: "",
    }, directories);
}

function shownConfig(library: ProfileLibrary, directories: Directories): AppConfig {
    if (library.profiles.length === 0) {
        return clearedConfig(directories);
    }
    return withDirectories(activeConfig(library), directories);
}

export async function loadState(): Promise<ConfigState> {
    const existing = await readStore();
    if (!existing) {
        const created = await ensureStore();
        await writeStore(created.library, created.directories);
        return toState(created.library, shownConfig(created.library, created.directories));
    }
    if (existing.migrated) {
        // 老格式（active 存 name / configs 无 id）读进来立刻落成新格式，
        // 否则每次启动都会重新生成 id，"当前选中"只能靠 name 兜底
        try {
            await writeStore(existing.library, existing.directories);
        } catch {
            /* 迁移写盘失败不影响本次使用，下次有保存动作时再写 */
        }
    }
    return toState(existing.library, shownConfig(existing.library, existing.directories));
}

export function saveDirectories(directories: Directories): Promise<ConfigState> {
    return enqueueStore(async () => {
        const store = await ensureStore();
        const next = {
            localDir: directories.localDir.trim(),
            previousPrefix: directories.previousPrefix.trim(),
            currentPrefix: directories.currentPrefix.trim(),
        };
        await writeStoreNow(store.library, next);
        return toState(store.library, shownConfig(store.library, next));
    });
}

export async function rememberSession(config: AppConfig): Promise<void> {
    const store = await ensureStore();
    await writeStore(store.library, {
        localDir: config.localDir.trim(),
        previousPrefix: config.previousPrefix.trim(),
        currentPrefix: config.currentPrefix.trim(),
    });
}

export async function loadNamedProfile(id: string): Promise<{ name: string; config: AppConfig }> {
    const store = await ensureStore();
    const profile = store.library.profiles.find((item) => item.id === id);
    if (!profile) {
        throw new Error("应用内找不到这份配置");
    }
    return { name: profile.name, config: withDirectories(profile.config, store.directories) };
}

export async function createNamedProfile(name: string, config: AppConfig): Promise<ConfigState> {
    const store = await ensureStore();
    const library = createProfile(
        store.library,
        name,
        withoutDirectories(config),
        () => unusedProfileId(store.library),
    );
    await writeStore(library, store.directories);
    return toState(library, shownConfig(library, store.directories));
}

export async function replaceNamedProfile(id: string, name: string, config: AppConfig): Promise<ConfigState> {
    const store = await ensureStore();
    // id 与 name 解耦：改名只改 name，id 不变，选中项也就不会跟着漂
    const library = replaceProfile(store.library, id, name, withoutDirectories(config));
    await writeStore(library, store.directories);
    return toState(library, shownConfig(library, store.directories));
}

export async function deleteNamedProfile(id: string): Promise<ConfigState> {
    const store = await ensureStore();
    const library = deleteProfile(store.library, id);
    await writeStore(library, store.directories);
    return toState(library, shownConfig(library, store.directories));
}

export async function useNamedProfile(id: string): Promise<ConfigState> {
    const store = await ensureStore();
    const library = activateProfile(store.library, id);
    await writeStore(library, store.directories);
    return toState(library, shownConfig(library, store.directories));
}

export async function importConfigFile(filePath: string): Promise<ConfigState> {
    const store = await ensureStore();
    const text = await readFile(filePath, "utf8");
    const fallbackName = path.basename(filePath, path.extname(filePath));
    const parsed = parseSharedConfigText(text, fallbackName);
    const library = upsertProfile(
        store.library,
        parsed.name,
        withoutDirectories(parsed.config),
        () => unusedProfileId(store.library),
    );
    await writeStore(library, store.directories);
    return toState(library, shownConfig(library, store.directories));
}

export async function exportNamedProfile(id: string, directory: string): Promise<string> {
    const store = await ensureStore();
    const profile = store.library.profiles.find((item) => item.id === id);
    if (!profile) {
        throw new Error("应用内找不到这份配置");
    }
    const filePath = path.join(directory, exportFileName(profile.name || profile.config.bucket));
    await writeFile(filePath, serializeSharedConfig(profile.name, withoutDirectories(profile.config)), "utf8");
    return filePath;
}
