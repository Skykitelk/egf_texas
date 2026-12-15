"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.defaultConfig = defaultConfig;
exports.loadState = loadState;
exports.saveDirectories = saveDirectories;
exports.rememberSession = rememberSession;
exports.loadNamedProfile = loadNamedProfile;
exports.createNamedProfile = createNamedProfile;
exports.replaceNamedProfile = replaceNamedProfile;
exports.deleteNamedProfile = deleteNamedProfile;
exports.useNamedProfile = useNamedProfile;
exports.importConfigFile = importConfigFile;
exports.exportNamedProfile = exportNamedProfile;
const promises_1 = require("fs/promises");
const path_1 = __importDefault(require("path"));
const profiles_1 = require("./shared/profiles");
function projectPath() {
    const root = Editor.Project?.path;
    if (!root) {
        throw new Error("当前没有打开的 Cocos 项目");
    }
    return root;
}
function storeFile() {
    return path_1.default.join(projectPath(), "config", "web-upload.json");
}
function defaultConfig() {
    const root = Editor.Project?.path ?? "";
    return {
        accessKeyId: "",
        secretAccessKey: "",
        region: "us-west-2",
        bucket: "u2joy",
        distributionId: "E331RZXW1ZX7JK",
        localDir: root ? path_1.default.join(root, "build", "web-mobile") : "",
        previousPrefix: "",
        currentPrefix: "app2/h5/v37",
    };
}
function defaultDirectories() {
    const config = defaultConfig();
    return {
        localDir: config.localDir,
        previousPrefix: config.previousPrefix,
        currentPrefix: config.currentPrefix,
    };
}
function s3Record(id, name, config) {
    const trimmed = (0, profiles_1.trimConfig)(config);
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
function withoutDirectories(config) {
    return {
        ...(0, profiles_1.trimConfig)(config),
        localDir: "",
        previousPrefix: "",
        currentPrefix: "",
    };
}
function withDirectories(config, directories) {
    return {
        ...(0, profiles_1.trimConfig)(config),
        localDir: directories.localDir,
        previousPrefix: directories.previousPrefix,
        currentPrefix: directories.currentPrefix,
    };
}
function readDirectories(raw, embedded) {
    const fallback = defaultDirectories();
    const source = raw.directories && typeof raw.directories === "object" ? raw.directories : embedded;
    return {
        localDir: typeof source?.localDir === "string" ? source.localDir.trim() : fallback.localDir,
        previousPrefix: typeof source?.previousPrefix === "string" ? source.previousPrefix.trim() : fallback.previousPrefix,
        currentPrefix: typeof source?.currentPrefix === "string" ? source.currentPrefix.trim() : fallback.currentPrefix,
    };
}
function nextFreeId(used) {
    for (let attempt = 0; attempt < 8; attempt += 1) {
        const id = (0, profiles_1.newProfileId)();
        if (!used.has(id)) {
            return id;
        }
    }
    return `p_${used.size}${Date.now().toString(36)}`;
}
function storeFromRaw(raw) {
    if (!raw || !Array.isArray(raw.configs)) {
        return null;
    }
    const profiles = [];
    const sourceById = new Map();
    const used = new Set();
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
            config: withoutDirectories((0, profiles_1.trimConfig)({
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
    }
    else {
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
async function readStore() {
    let text;
    try {
        text = await (0, promises_1.readFile)(storeFile(), "utf8");
    }
    catch {
        // 文件不存在（首次使用），按"没有配置"处理
        return null;
    }
    try {
        return storeFromRaw(JSON.parse(text));
    }
    catch {
        // 文件存在但内容坏了：留一份原件再走默认值，
        // 否则后面任何一次保存都会把它彻底覆盖，密钥就找不回来了
        try {
            await (0, promises_1.writeFile)(`${storeFile()}.bad-${Date.now()}`, text, "utf8");
        }
        catch {
            /* 备份失败也要继续，不能卡住面板 */
        }
        return null;
    }
}
let storeQueue = Promise.resolve();
function enqueueStore(work) {
    const run = storeQueue.then(work, work);
    storeQueue = run.then(() => undefined, () => undefined);
    return run;
}
async function writeStoreNow(library, directories) {
    const filePath = storeFile();
    await (0, promises_1.mkdir)(path_1.default.dirname(filePath), { recursive: true });
    const body = {
        // 只记 id，改配置名不会让"当前选中"丢失
        active: library.activeId,
        directories,
        configs: library.profiles.map((profile) => s3Record(profile.id, profile.name, profile.config)),
    };
    // 先写临时文件再 rename：rename 是原子的，崩在中途也不会留下一份解析不了的配置
    const temp = `${filePath}.tmp`;
    await (0, promises_1.writeFile)(temp, `${JSON.stringify(body, null, 2)}\n`, "utf8");
    await (0, promises_1.rename)(temp, filePath);
}
function writeStore(library, directories) {
    return enqueueStore(() => writeStoreNow(library, directories));
}
async function ensureStore() {
    const existing = await readStore();
    if (existing) {
        return existing;
    }
    return {
        library: (0, profiles_1.upsertProfile)({ activeId: "", profiles: [] }, "默认", withoutDirectories(defaultConfig()), () => (0, profiles_1.newProfileId)()),
        directories: defaultDirectories(),
        migrated: false,
    };
}
function toState(library, config) {
    return {
        config: (0, profiles_1.trimConfig)(config),
        profiles: (0, profiles_1.summariesOf)(library),
        activeId: library.activeId,
    };
}
function clearedConfig(directories) {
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
function shownConfig(library, directories) {
    if (library.profiles.length === 0) {
        return clearedConfig(directories);
    }
    return withDirectories((0, profiles_1.activeConfig)(library), directories);
}
async function loadState() {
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
        }
        catch {
            /* 迁移写盘失败不影响本次使用，下次有保存动作时再写 */
        }
    }
    return toState(existing.library, shownConfig(existing.library, existing.directories));
}
function saveDirectories(directories) {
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
async function rememberSession(config) {
    const store = await ensureStore();
    await writeStore(store.library, {
        localDir: config.localDir.trim(),
        previousPrefix: config.previousPrefix.trim(),
        currentPrefix: config.currentPrefix.trim(),
    });
}
async function loadNamedProfile(id) {
    const store = await ensureStore();
    const profile = store.library.profiles.find((item) => item.id === id);
    if (!profile) {
        throw new Error("应用内找不到这份配置");
    }
    return { name: profile.name, config: withDirectories(profile.config, store.directories) };
}
async function createNamedProfile(name, config) {
    const store = await ensureStore();
    const library = (0, profiles_1.createProfile)(store.library, name, withoutDirectories(config), () => (0, profiles_1.unusedProfileId)(store.library));
    await writeStore(library, store.directories);
    return toState(library, shownConfig(library, store.directories));
}
async function replaceNamedProfile(id, name, config) {
    const store = await ensureStore();
    // id 与 name 解耦：改名只改 name，id 不变，选中项也就不会跟着漂
    const library = (0, profiles_1.replaceProfile)(store.library, id, name, withoutDirectories(config));
    await writeStore(library, store.directories);
    return toState(library, shownConfig(library, store.directories));
}
async function deleteNamedProfile(id) {
    const store = await ensureStore();
    const library = (0, profiles_1.deleteProfile)(store.library, id);
    await writeStore(library, store.directories);
    return toState(library, shownConfig(library, store.directories));
}
async function useNamedProfile(id) {
    const store = await ensureStore();
    const library = (0, profiles_1.activateProfile)(store.library, id);
    await writeStore(library, store.directories);
    return toState(library, shownConfig(library, store.directories));
}
async function importConfigFile(filePath) {
    const store = await ensureStore();
    const text = await (0, promises_1.readFile)(filePath, "utf8");
    const fallbackName = path_1.default.basename(filePath, path_1.default.extname(filePath));
    const parsed = (0, profiles_1.parseSharedConfigText)(text, fallbackName);
    const library = (0, profiles_1.upsertProfile)(store.library, parsed.name, withoutDirectories(parsed.config), () => (0, profiles_1.unusedProfileId)(store.library));
    await writeStore(library, store.directories);
    return toState(library, shownConfig(library, store.directories));
}
async function exportNamedProfile(id, directory) {
    const store = await ensureStore();
    const profile = store.library.profiles.find((item) => item.id === id);
    if (!profile) {
        throw new Error("应用内找不到这份配置");
    }
    const filePath = path_1.default.join(directory, (0, profiles_1.exportFileName)(profile.name || profile.config.bucket));
    await (0, promises_1.writeFile)(filePath, (0, profiles_1.serializeSharedConfig)(profile.name, withoutDirectories(profile.config)), "utf8");
    return filePath;
}
