"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.methods = void 0;
exports.load = load;
exports.unload = unload;
require("./preload");
require("./core/abort-limit");
const config_store_1 = require("./config-store");
const uploader_1 = require("./core/uploader");
const publish_1 = require("./core/publish");
const PACKAGE_NAME = "web-upload";
let currentAbort = null;
let publishAbort = null;
let liveAbort = null;
const LIVE_QUERY_TIMEOUT_MS = 20000;
function stamp(message) {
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
let pendingLogs = [];
let pendingProgress = null;
let logTimer = null;
let progressTimer = null;
function flushLog() {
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
function scheduleLogFlush() {
    if (logTimer) {
        return;
    }
    logTimer = setTimeout(flushLog, LOG_INTERVAL_MS);
}
function flushProgress() {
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
function scheduleProgressFlush() {
    if (progressTimer) {
        return;
    }
    progressTimer = setTimeout(flushProgress, PROGRESS_INTERVAL_MS);
}
function sendLog(level, message) {
    if (pendingLogs.length < LOG_QUEUE_LIMIT) {
        pendingLogs.push({ level, message: stamp(message) });
    }
    scheduleLogFlush();
}
function sendProgress(progress) {
    pendingProgress = progress;
    scheduleProgressFlush();
}
function firstPath(result) {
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
async function runPreview(config, controller) {
    try {
        const result = await (0, uploader_1.previewUpload)(config, {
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
    }
    catch (error) {
        const aborted = controller.signal.aborted;
        const message = aborted ? "预检测已停止" : (error instanceof Error ? error.message : String(error));
        if (!aborted) {
            sendLog("error", message);
        }
        else {
            sendLog("warn", message);
        }
        flushProgress();
        flushLog();
        Editor.Message.send(PACKAGE_NAME, "preview-finished", false, message);
    }
}
async function runTask(config, controller, resume) {
    try {
        await (0, config_store_1.rememberSession)(config);
        const result = await (0, uploader_1.runUpload)(config, {
            signal: controller.signal,
            log: sendLog,
            progress: sendProgress,
            resume,
        });
        flushProgress();
        flushLog();
        Editor.Message.send(PACKAGE_NAME, "finished", result.ok, result.summary);
    }
    catch (error) {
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
function publishStage(stage, detail, percent) {
    Editor.Message.send(PACKAGE_NAME, "publish-progress", { stage, detail, percent });
}
async function runPublish(config, controller, onlyInvalidate) {
    try {
        publishStage("verify", onlyInvalidate ? "准备失效" : "校验远端产物", 5);
        const result = onlyInvalidate
            ? await (0, publish_1.invalidateOnly)(config, { signal: controller.signal, log: sendLog })
            : await (0, publish_1.publishRelease)(config, {
                signal: controller.signal,
                log: sendLog,
                onStage: publishStage,
            });
        flushLog();
        Editor.Message.send(PACKAGE_NAME, "publish-finished", result.ok, result.message, !!result.partial);
    }
    catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        sendLog("error", message);
        flushLog();
        Editor.Message.send(PACKAGE_NAME, "publish-finished", false, message);
    }
}
exports.methods = {
    showPanel() {
        Editor.Panel.open(PACKAGE_NAME);
    },
    loadState() {
        return (0, config_store_1.loadState)();
    },
    saveDirectories(directories) {
        return (0, config_store_1.saveDirectories)(directories);
    },
    loadProfile(id) {
        return (0, config_store_1.loadNamedProfile)(id);
    },
    createProfile(name, config) {
        return (0, config_store_1.createNamedProfile)(name, config);
    },
    replaceProfile(id, name, config) {
        return (0, config_store_1.replaceNamedProfile)(id, name, config);
    },
    deleteProfile(id) {
        return (0, config_store_1.deleteNamedProfile)(id);
    },
    useProfile(id) {
        return (0, config_store_1.useNamedProfile)(id);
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
        return { canceled: false, state: await (0, config_store_1.importConfigFile)(filePath) };
    },
    async exportProfile(id) {
        const selected = await Editor.Dialog.select({
            title: "选择导出目录",
            type: "directory",
        });
        const directory = firstPath(selected);
        if (!directory) {
            return { canceled: true, path: "" };
        }
        const filePath = await (0, config_store_1.exportNamedProfile)(id, directory);
        return { canceled: false, path: filePath };
    },
    async chooseDirectory(startingFolder) {
        const selected = await Editor.Dialog.select({
            title: "选择本地目录",
            type: "directory",
            path: startingFolder || undefined,
        });
        return { path: firstPath(selected) };
    },
    previewUpload(config) {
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
    startUpload(config, options) {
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
        return { ok: true };
    },
    /**
     * 发布：切 OriginPath → 等 Deployed → 失效。
     * 与上传共用同一份配置，但用独立的任务句柄：发布不能被"暂停上传"打断。
     */
    publish(config, options) {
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
    async queryLive(config) {
        // CloudFront 偶尔会挂住不回包，早先这里没有任何超时也没有句柄，
        // 面板会永远停在"查询中"，只能重启编辑器。给 20s 上限并挂到 unload。
        if (liveAbort) {
            return { ok: false, message: "上一条查询还没结束", localVersion: "" };
        }
        const controller = new AbortController();
        liveAbort = controller;
        const timer = setTimeout(() => controller.abort(), LIVE_QUERY_TIMEOUT_MS);
        try {
            return await (0, publish_1.queryLive)(config, {
                signal: controller.signal,
                log: (level, message) => {
                    if (level === "error") {
                        console.error(message);
                    }
                },
            });
        }
        catch (error) {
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
        }
        finally {
            clearTimeout(timer);
            if (liveAbort === controller) {
                liveAbort = null;
            }
        }
    },
};
function load() {
    console.log("web-upload 已加载");
}
function unload() {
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
