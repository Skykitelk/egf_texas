import "./preload";
import "./core/abort-limit";
import type { AppConfig, LiveInfo, LogLevel, ProgressPayload } from "./shared/types";
import {
    createNamedProfile,
    deleteNamedProfile,
    exportNamedProfile,
    importConfigFile,
    loadNamedProfile,
    loadState,
    rememberSession,
    saveDirectories,
    replaceNamedProfile,
    useNamedProfile,
} from "./config-store";
import { previewUpload, runUpload } from "./core/uploader";
import { invalidateOnly, publishRelease, queryLive } from "./core/publish";

const PACKAGE_NAME = "web-upload";

let currentAbort: AbortController | null = null;
let publishAbort: AbortController | null = null;
let liveAbort: AbortController | null = null;
const LIVE_QUERY_TIMEOUT_MS = 20_000;

function stamp(message: string): string {
    const now = new Date();
    const hh = String(now.getHours()).padStart(2, "0");
    const mm = String(now.getMinutes()).padStart(2, "0");
    const ss = String(now.getSeconds()).padStart(2, "0");
    return `${hh}:${mm}:${ss}  ${message}`;
}

const LOG_INTERVAL_MS = 1000;
const PROGRESS_INTERVAL_MS = 500;

/**
 * 日志要排队发，不能只留最后一条：上传开始时经常连着打好几条，
 * 单变量会让前一条被后一条覆盖掉，排障时就少信息了。
 */
const LOG_QUEUE_LIMIT = 2000;
let pendingLogs: Array<{ level: LogLevel; message: string }> = [];
let pendingProgress: ProgressPayload | null = null;
let logTimer: ReturnType<typeof setTimeout> | null = null;
let progressTimer: ReturnType<typeof setTimeout> | null = null;

function flushLog(): void {
    if (logTimer) {
        clearTimeout(logTimer);
        logTimer = null;
    }
    if (pendingLogs.length === 0) {
        return;
    }
    const items = pendingLogs;
    pendingLogs = [];
    for (const item of items) {
        Editor.Message.send(PACKAGE_NAME, "log", item.level, item.message);
    }
}

function scheduleLogFlush(): void {
    if (logTimer) {
        return;
    }
    logTimer = setTimeout(flushLog, LOG_INTERVAL_MS);
}

function flushProgress(): void {
    if (progressTimer) {
        clearTimeout(progressTimer);
        progressTimer = null;
    }
    if (!pendingProgress) {
        return;
    }
    const progress = pendingProgress;
    pendingProgress = null;
    Editor.Message.send(PACKAGE_NAME, "progress", progress);
}

function scheduleProgressFlush(): void {
    if (progressTimer) {
        return;
    }
    progressTimer = setTimeout(flushProgress, PROGRESS_INTERVAL_MS);
}

function sendLog(level: LogLevel, message: string): void {
    if (pendingLogs.length < LOG_QUEUE_LIMIT) {
        pendingLogs.push({ level, message: stamp(message) });
    }
    scheduleLogFlush();
}

function sendProgress(progress: ProgressPayload): void {
    pendingProgress = progress;
    scheduleProgressFlush();
}

function firstPath(result: { canceled?: boolean; filePaths?: string[] } | string[] | null | undefined): string {
    if (!result) {
        return "";
    }
    if (Array.isArray(result)) {
        return result[0] ?? "";
    }
    if (result.canceled) {
        return "";
    }
    return result.filePaths?.[0] ?? "";
}

async function runPreview(config: AppConfig, controller: AbortController): Promise<void> {
    try {
        const result = await previewUpload(config, {
            signal: controller.signal,
            log: sendLog,
            progress: sendProgress,
        });
        flushProgress();
        flushLog();
        if (result.ok && !(config.distributionId || "").trim()) {
            sendLog("warn", "未填 Distribution ID：这一版可以上传，但发布（切 OriginPath 并失效）做不了。");
            flushLog();
        }
        Editor.Message.send(PACKAGE_NAME, "preview-finished", result.ok, result.summary);
    } catch (error) {
        const aborted = controller.signal.aborted;
        const message = aborted ? "预检测已停止" : (error instanceof Error ? error.message : String(error));
        if (!aborted) {
            sendLog("error", message);
        } else {
            sendLog("warn", message);
        }
        flushProgress();
        flushLog();
        Editor.Message.send(PACKAGE_NAME, "preview-finished", false, message);
    }
}

async function runTask(
    config: AppConfig,
    controller: AbortController,
    resume: boolean,
): Promise<void> {
    try {
        await rememberSession(config);
        const result = await runUpload(config, {
            signal: controller.signal,
            log: sendLog,
            progress: sendProgress,
            resume,
        });
        flushProgress();
        flushLog();
        Editor.Message.send(PACKAGE_NAME, "finished", result.ok, result.summary);
    } catch (error) {
        const aborted = controller.signal.aborted;
        const message = error instanceof Error ? error.message : String(error);
        if (aborted) {
            sendLog("warn", "已停止");
            flushProgress();
            flushLog();
            Editor.Message.send(PACKAGE_NAME, "finished", false, "已停止");
            return;
        }
        sendLog("error", message);
        flushProgress();
        flushLog();
        Editor.Message.send(PACKAGE_NAME, "finished", false, message);
    }
}

function publishStage(stage: string, detail: string, percent: number): void {
    Editor.Message.send(PACKAGE_NAME, "publish-progress", { stage, detail, percent });
}

async function runPublish(
    config: AppConfig,
    controller: AbortController,
    onlyInvalidate: boolean,
): Promise<void> {
    try {
        publishStage("verify", onlyInvalidate ? "准备失效" : "校验远端产物", 5);
        const result = onlyInvalidate
            ? await invalidateOnly(config, { signal: controller.signal, log: sendLog })
            : await publishRelease(config, {
                  signal: controller.signal,
                  log: sendLog,
                  onStage: publishStage,
              });
        flushLog();
        Editor.Message.send(PACKAGE_NAME, "publish-finished", result.ok, result.message, !!result.partial);
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        sendLog("error", message);
        flushLog();
        Editor.Message.send(PACKAGE_NAME, "publish-finished", false, message);
    }
}

export const methods: { [key: string]: (...args: any[]) => any } = {
    showPanel() {
        Editor.Panel.open(PACKAGE_NAME);
    },
    loadState() {
        return loadState();
    },
    saveDirectories(directories: { localDir: string; previousPrefix: string; currentPrefix: string }) {
        return saveDirectories(directories);
    },
    loadProfile(id: string) {
        return loadNamedProfile(id);
    },
    createProfile(name: string, config: AppConfig) {
        return createNamedProfile(name, config);
    },
    replaceProfile(id: string, name: string, config: AppConfig) {
        return replaceNamedProfile(id, name, config);
    },
    deleteProfile(id: string) {
        return deleteNamedProfile(id);
    },
    useProfile(id: string) {
        return useNamedProfile(id);
    },
    async importConfig() {
        const selected = await Editor.Dialog.select({
            title: "导入配置",
            type: "file",
            extensions: "json",
            filters: [{ name: "JSON", extensions: ["json"] }],
        });
        const filePath = firstPath(selected);
        if (!filePath) {
            return { canceled: true, state: null };
        }
        return { canceled: false, state: await importConfigFile(filePath) };
    },
    async exportProfile(id: string) {
        const selected = await Editor.Dialog.select({
            title: "选择导出目录",
            type: "directory",
        });
        const directory = firstPath(selected);
        if (!directory) {
            return { canceled: true, path: "" };
        }
        const filePath = await exportNamedProfile(id, directory);
        return { canceled: false, path: filePath };
    },
    async chooseDirectory(startingFolder: string) {
        const selected = await Editor.Dialog.select({
            title: "选择本地目录",
            type: "directory",
            path: startingFolder || undefined,
        });
        return { path: firstPath(selected) };
    },
    previewUpload(config: AppConfig) {
        if (currentAbort) {
            return { started: false, message: "已有任务在进行" };
        }
        const controller = new AbortController();
        currentAbort = controller;
        void runPreview(config, controller).finally(() => {
            if (currentAbort === controller) {
                currentAbort = null;
            }
        });
        return { started: true, message: "" };
    },
    startUpload(config: AppConfig, options?: { resume?: boolean }) {
        if (currentAbort) {
            return { started: false, message: "已有上传任务在进行" };
        }
        const controller = new AbortController();
        currentAbort = controller;
        void runTask(config, controller, !!(options && options.resume)).finally(() => {
            if (currentAbort === controller) {
                currentAbort = null;
            }
        });
        return { started: true, message: "" };
    },
    cancelUpload() {
        currentAbort?.abort();
        return { ok: true as const };
    },
    /**
     * 发布：切 OriginPath → 等 Deployed → 失效。
     * 与上传共用同一份配置，但用独立的任务句柄：发布不能被"暂停上传"打断。
     */
    publish(config: AppConfig, options?: { onlyInvalidate?: boolean }) {
        if (publishAbort) {
            return { started: false, message: "已有发布任务在进行" };
        }
        if (!options?.onlyInvalidate && currentAbort) {
            return { started: false, message: "上传还在进行，先暂停或等它结束" };
        }
        const controller = new AbortController();
        publishAbort = controller;
        void runPublish(config, controller, !!(options && options.onlyInvalidate)).finally(() => {
            if (publishAbort === controller) {
                publishAbort = null;
            }
        });
        return { started: true, message: "" };
    },
    isUploading() {
        return { uploading: !!currentAbort, publishing: !!publishAbort };
    },
    /**
     * 查询「当前线上」：只读 CloudFront 配置 + 该目录的 bz-publish.json / 完成标记。
     * 不占用上传或发布的句柄，任何时刻点都能查，包括上传进行中。
     */
    async queryLive(config: AppConfig): Promise<Partial<LiveInfo>> {
        // CloudFront 偶尔会挂住不回包，早先这里没有任何超时也没有句柄，
        // 面板会永远停在"查询中"，只能重启编辑器。给 20s 上限并挂到 unload。
        if (liveAbort) {
            return { ok: false, message: "上一条查询还没结束", localVersion: "" };
        }
        const controller = new AbortController();
        liveAbort = controller;
        const timer = setTimeout(() => controller.abort(), LIVE_QUERY_TIMEOUT_MS);
        try {
            return await queryLive(config, {
                signal: controller.signal,
                log: (level: LogLevel, message: string) => {
                    if (level === "error") {
                        console.error(message);
                    }
                },
            });
        } catch (error) {
            const aborted = controller.signal.aborted;
            return {
                ok: false,
                message: aborted
                    ? `查询超时（${LIVE_QUERY_TIMEOUT_MS / 1000}s），请稍后重试`
                    : error instanceof Error
                      ? error.message
                      : String(error),
                localVersion: "",
            };
        } finally {
            clearTimeout(timer);
            if (liveAbort === controller) {
                liveAbort = null;
            }
        }
    },
};

export function load(): void {
    console.log("web-upload 已加载");
}

export function unload(): void {
    liveAbort?.abort();
    liveAbort = null;
    currentAbort?.abort();
    currentAbort = null;
    publishAbort?.abort();
    publishAbort = null;
    if (logTimer) {
        clearTimeout(logTimer);
        logTimer = null;
    }
    if (progressTimer) {
        clearTimeout(progressTimer);
        progressTimer = null;
    }
    pendingLogs = [];
    pendingProgress = null;
}
