"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.ConcurrencyRamp = exports.UPLOAD_STALE_RETRY_ATTEMPTS = exports.UPLOAD_RETRY_ATTEMPTS = exports.COPY_STALE_RETRY_ATTEMPTS = exports.COPY_RETRY_ATTEMPTS = void 0;
exports.normalizePrefix = normalizePrefix;
exports.toObjectKey = toObjectKey;
exports.relativeFromKey = relativeFromKey;
exports.plainMd5 = plainMd5;
exports.retryLimit = retryLimit;
exports.decideCopyFailure = decideCopyFailure;
exports.decideAction = decideAction;
exports.displayedPercent = displayedPercent;
exports.isZipPath = isZipPath;
exports.formatDuration = formatDuration;
exports.formatProgressText = formatProgressText;
exports.wideRampPace = wideRampPace;
exports.formatBytes = formatBytes;
exports.copySource = copySource;
function normalizePrefix(prefix) {
    return prefix
        .trim()
        .replace(/\\/g, "/")
        .replace(/^\/+|\/+$/g, "")
        .replace(/\/+/g, "/");
}
function toObjectKey(prefix, relative) {
    const cleanPrefix = normalizePrefix(prefix);
    const cleanRelative = relative.replace(/\\/g, "/").replace(/^\/+/, "");
    return cleanPrefix ? `${cleanPrefix}/${cleanRelative}` : cleanRelative;
}
function relativeFromKey(prefix, key) {
    const cleanPrefix = normalizePrefix(prefix);
    if (!cleanPrefix) {
        return key;
    }
    const head = `${cleanPrefix}/`;
    if (!key.startsWith(head) || key.length === head.length) {
        return null;
    }
    return key.slice(head.length);
}
function plainMd5(etag) {
    if (!etag) {
        return null;
    }
    const value = etag.replace(/"/g, "").trim().toLowerCase();
    return /^[a-f0-9]{32}$/.test(value) ? value : null;
}
exports.COPY_RETRY_ATTEMPTS = 8;
exports.COPY_STALE_RETRY_ATTEMPTS = 12;
exports.UPLOAD_RETRY_ATTEMPTS = 4;
exports.UPLOAD_STALE_RETRY_ATTEMPTS = 6;
function retryLimit(kind, stale) {
    if (kind === "copy") {
        return stale ? exports.COPY_STALE_RETRY_ATTEMPTS : exports.COPY_RETRY_ATTEMPTS;
    }
    return stale ? exports.UPLOAD_STALE_RETRY_ATTEMPTS : exports.UPLOAD_RETRY_ATTEMPTS;
}
function decideCopyFailure(input) {
    if (input.missingSource) {
        return "upload";
    }
    if (!input.finalAttempt) {
        return "retry-later";
    }
    return input.stale ? "fail" : "upload";
}
function decideAction(input) {
    if (!input.remoteAvailable) {
        return "upload";
    }
    // Bundle zip 是内容寻址的：文件名里的 {bundle}.{version} 就是内容指纹，同名即同内容。
    // zip 头里会写条目时间，字节天然不稳定，继续按 MD5 比对会导致每次发布全量重传。
    if (input.remoteHasPath && input.relative && isZipPath(input.relative)) {
        return input.sourceKey === input.destKey ? "skip" : "copy";
    }
    if (input.remoteMd5 !== null && input.remoteMd5 === input.localMd5.toLowerCase()) {
        return input.sourceKey === input.destKey ? "skip" : "copy";
    }
    return "upload";
}
function displayedPercent(progress) {
    const ratio = progress.bytesTotal > 0
        ? progress.bytes / progress.bytesTotal
        : progress.total > 0
            ? progress.done / progress.total
            : progress.phase === "done" ? 1 : 0;
    const percent = Math.min(100, Math.max(0, ratio * 100));
    if (progress.phase !== "done") {
        return Math.min(99, percent);
    }
    return percent;
}
function isZipPath(relative) {
    return relative.replace(/\\/g, "/").toLowerCase().endsWith(".zip");
}
function formatDuration(ms) {
    const total = Math.max(0, Math.floor((Number.isFinite(ms) ? ms : 0) / 1000));
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    const seconds = total % 60;
    const pad = (value) => String(value).padStart(2, "0");
    return `${pad(hours)}:${pad(minutes)}:${pad(seconds)}`;
}
function formatProgressText(progress) {
    return `复制数量 ${progress.copyDone}/${progress.copyTotal}，非zip数量 ${progress.plainDone}/${progress.plainTotal}，zip数量 ${progress.zipDone}/${progress.zipTotal}，当前速率 ${formatBytes(progress.bytesPerSecond)}/s，总大小 ${formatBytes(progress.bytes)}/${formatBytes(progress.bytesTotal)}，总耗时 ${formatDuration(progress.elapsedMs)}`;
}
function wideRampPace(limit) {
    if (limit < 48) {
        return { step: 8, every: 24, drop: 8 };
    }
    if (limit < 96) {
        return { step: 8, every: 40, drop: 8 };
    }
    if (limit < 160) {
        return { step: 4, every: 64, drop: 8 };
    }
    return { step: 4, every: 96, drop: 8 };
}
class ConcurrencyRamp {
    constructor(min, start, max, pace = wideRampPace, probeMultiplier = 4) {
        this.min = min;
        this.max = max;
        this.pace = pace;
        this.probeMultiplier = probeMultiplier;
        this.successes = 0;
        this.held = false;
        this.limit = Math.min(max, Math.max(min, start));
        this.ceiling = max;
    }
    succeed(times = 1) {
        for (let i = 0; i < times; i += 1) {
            this.succeedOnce();
        }
    }
    forget() {
        this.successes = 0;
    }
    cool() {
        this.successes = 0;
        if (this.held) {
            return;
        }
        const next = Math.max(this.min, this.limit - this.pace(this.limit).drop);
        this.limit = next;
        this.ceiling = next;
    }
    overload() {
        this.successes = 0;
        if (this.held) {
            return;
        }
        const next = Math.max(this.min, Math.floor(this.limit * 0.75));
        this.limit = next;
        this.ceiling = next;
    }
    hold(limit) {
        const next = Math.min(this.max, Math.max(this.min, limit));
        this.limit = next;
        this.ceiling = next;
        this.successes = 0;
        this.held = true;
    }
    succeedOnce() {
        if (this.held || this.limit >= this.max) {
            return;
        }
        this.successes += 1;
        const pace = this.pace(this.limit);
        const pinned = this.limit >= this.ceiling && this.ceiling < this.max;
        const needed = pinned ? pace.every * this.probeMultiplier : pace.every;
        if (this.successes < needed) {
            return;
        }
        this.successes = 0;
        const raised = Math.min(this.max, this.limit + pace.step);
        if (this.limit < this.ceiling) {
            this.limit = Math.min(this.ceiling, raised);
            return;
        }
        this.ceiling = Math.min(this.max, this.ceiling + pace.step);
        this.limit = raised;
    }
}
exports.ConcurrencyRamp = ConcurrencyRamp;
function formatBytes(bytes) {
    if (!Number.isFinite(bytes) || bytes < 1024) {
        return `${Math.max(0, Math.round(bytes))} B`;
    }
    const units = ["KB", "MB", "GB", "TB"];
    let value = bytes / 1024;
    let index = 0;
    while (value >= 1024 && index < units.length - 1) {
        value /= 1024;
        index += 1;
    }
    const unit = units[index] ?? "TB";
    return `${value.toFixed(value >= 100 ? 0 : 1)} ${unit}`;
}
function copySource(bucket, key) {
    const encodedKey = key.split("/").map((part) => encodeURIComponent(part)).join("/");
    return `${bucket}/${encodedKey}`;
}
