import type { ProgressPayload } from "./types";

export type TransferAction = "copy" | "upload" | "skip";

export function normalizePrefix(prefix: string): string {
    return prefix
        .trim()
        .replace(/\\/g, "/")
        .replace(/^\/+|\/+$/g, "")
        .replace(/\/+/g, "/");
}

export function toObjectKey(prefix: string, relative: string): string {
    const cleanPrefix = normalizePrefix(prefix);
    const cleanRelative = relative.replace(/\\/g, "/").replace(/^\/+/, "");
    return cleanPrefix ? `${cleanPrefix}/${cleanRelative}` : cleanRelative;
}

export function relativeFromKey(prefix: string, key: string): string | null {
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

export function plainMd5(etag: string | undefined): string | null {
    if (!etag) {
        return null;
    }
    const value = etag.replace(/"/g, "").trim().toLowerCase();
    return /^[a-f0-9]{32}$/.test(value) ? value : null;
}

export const COPY_RETRY_ATTEMPTS = 8;
export const COPY_STALE_RETRY_ATTEMPTS = 12;
export const UPLOAD_RETRY_ATTEMPTS = 4;
export const UPLOAD_STALE_RETRY_ATTEMPTS = 6;

export function retryLimit(kind: "copy" | "upload", stale: boolean): number {
    if (kind === "copy") {
        return stale ? COPY_STALE_RETRY_ATTEMPTS : COPY_RETRY_ATTEMPTS;
    }
    return stale ? UPLOAD_STALE_RETRY_ATTEMPTS : UPLOAD_RETRY_ATTEMPTS;
}

export type CopyFailure = "retry-later" | "upload" | "fail";

export function decideCopyFailure(input: {
    stale: boolean;
    missingSource: boolean;
    finalAttempt: boolean;
}): CopyFailure {
    if (input.missingSource) {
        return "upload";
    }
    if (!input.finalAttempt) {
        return "retry-later";
    }
    return input.stale ? "fail" : "upload";
}

export function decideAction(input: {
    remoteAvailable: boolean;
    remoteMd5: string | null;
    localMd5: string;
    sourceKey: string;
    destKey: string;
    relative?: string;
    remoteHasPath?: boolean;
}): TransferAction {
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

export function displayedPercent(progress: Pick<ProgressPayload, "phase" | "total" | "done" | "bytes" | "bytesTotal">): number {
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

export function isZipPath(relative: string): boolean {
    return relative.replace(/\\/g, "/").toLowerCase().endsWith(".zip");
}

export function formatDuration(ms: number): string {
    const total = Math.max(0, Math.floor((Number.isFinite(ms) ? ms : 0) / 1000));
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    const seconds = total % 60;
    const pad = (value: number) => String(value).padStart(2, "0");
    return `${pad(hours)}:${pad(minutes)}:${pad(seconds)}`;
}

export function formatProgressText(progress: Pick<
    ProgressPayload,
    | "bytes"
    | "bytesTotal"
    | "copyDone"
    | "copyTotal"
    | "plainDone"
    | "plainTotal"
    | "zipDone"
    | "zipTotal"
    | "bytesPerSecond"
    | "elapsedMs"
>): string {
    return `复制数量 ${progress.copyDone}/${progress.copyTotal}，非zip数量 ${progress.plainDone}/${progress.plainTotal}，zip数量 ${progress.zipDone}/${progress.zipTotal}，当前速率 ${formatBytes(progress.bytesPerSecond)}/s，总大小 ${formatBytes(progress.bytes)}/${formatBytes(progress.bytesTotal)}，总耗时 ${formatDuration(progress.elapsedMs)}`;
}

export interface RampPace {
    step: number;
    every: number;
    drop: number;
}

export function wideRampPace(limit: number): RampPace {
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

export class ConcurrencyRamp {
    limit: number;
    private ceiling: number;
    private successes = 0;
    private held = false;

    constructor(
        private readonly min: number,
        start: number,
        private readonly max: number,
        private readonly pace: (limit: number) => RampPace = wideRampPace,
        private readonly probeMultiplier = 4,
    ) {
        this.limit = Math.min(max, Math.max(min, start));
        this.ceiling = max;
    }

    succeed(times = 1): void {
        for (let i = 0; i < times; i += 1) {
            this.succeedOnce();
        }
    }

    forget(): void {
        this.successes = 0;
    }

    cool(): void {
        this.successes = 0;
        if (this.held) {
            return;
        }
        const next = Math.max(this.min, this.limit - this.pace(this.limit).drop);
        this.limit = next;
        this.ceiling = next;
    }

    overload(): void {
        this.successes = 0;
        if (this.held) {
            return;
        }
        const next = Math.max(this.min, Math.floor(this.limit * 0.75));
        this.limit = next;
        this.ceiling = next;
    }

    hold(limit: number): void {
        const next = Math.min(this.max, Math.max(this.min, limit));
        this.limit = next;
        this.ceiling = next;
        this.successes = 0;
        this.held = true;
    }

    private succeedOnce(): void {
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

export function formatBytes(bytes: number): string {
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

export function copySource(bucket: string, key: string): string {
    const encodedKey = key.split("/").map((part) => encodeURIComponent(part)).join("/");
    return `${bucket}/${encodedKey}`;
}
