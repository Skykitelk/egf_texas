import "./abort-limit";
import { createHash } from "node:crypto";
import { setMaxListeners } from "node:events";
import fs from "node:fs";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import {
    CopyObjectCommand,
    GetObjectCommand,
    ListObjectsV2Command,
    PutObjectCommand,
    S3Client,
} from "@aws-sdk/client-s3";
import { Upload } from "@aws-sdk/lib-storage";
import { NodeHttpHandler } from "@smithy/node-http-handler";
import type { NodeJsClient } from "@smithy/types";
import type { AppConfig, LogLevel, ProgressPayload } from "../shared/types";
import {
    ConcurrencyRamp,
    copySource,
    decideAction,
    decideCopyFailure,
    formatBytes,
    formatProgressText,
    isZipPath,
    normalizePrefix,
    retryLimit,
    toObjectKey,
} from "../shared/transfer";
import {
    buildVersionInfo,
    parseVersionInfo,
    serializeVersionInfo,
    VERSION_INFO_FILE,
} from "../shared/version-info";
import { resolveCredential } from "../shared/credentials";

// Creator 3.8 自带 Node 20，无法升到 SDK 以后要求的 Node 22。这个开关是 SDK 自己提供的。
process.env.AWS_SDK_JS_NODE_VERSION_SUPPORT_WARNING_DISABLED = "true";

function allowManyAbortListeners(signal: AbortSignal): void {
    setMaxListeners(0, signal);
}

const abortFans = new WeakMap<AbortSignal, Set<() => void>>();

function listenAbort(signal: AbortSignal, listener: () => void): () => void {
    if (signal.aborted) {
        listener();
        return () => undefined;
    }
    let listeners = abortFans.get(signal);
    if (!listeners) {
        listeners = new Set();
        abortFans.set(signal, listeners);
        signal.addEventListener("abort", () => {
            const current = abortFans.get(signal);
            abortFans.delete(signal);
            if (!current) {
                return;
            }
            for (const item of current) {
                item();
            }
        }, { once: true });
    }
    listeners.add(listener);
    return () => {
        listeners?.delete(listener);
    };
}

const COPY_CONCURRENCY = 16;
const COPY_CONCURRENCY_MAX = 256;
const COPY_CONCURRENCY_MIN = 16;
const PLAIN_CONCURRENCY = 16;
const PLAIN_CONCURRENCY_MAX = 192;
const PLAIN_CONCURRENCY_MIN = 16;
const ZIP_CONCURRENCY = 2;
const ZIP_CONCURRENCY_MAX = 4;
const ZIP_CONCURRENCY_MIN = 1;
const PART_CONCURRENCY = 6;
const IO_CONCURRENCY = 96;
const SCAN_CONCURRENCY = 48;
const ATTEMPTS = retryLimit("upload", false);
const STALE_ATTEMPTS = retryLimit("upload", true);
const PRESSURE_PAUSE_MS = 400;
const MULTIPART_THRESHOLD = 16 * 1024 * 1024;
const PART_SIZE = 16 * 1024 * 1024;
const SOCKET_TIMEOUT_MS = 300_000;
const PREVIOUS_HEADER_TIMEOUT_MS = 20_000;
const PREVIOUS_IDLE_TIMEOUT_MS = 20_000;
const HASH_BUFFER_LIMIT = 1024 * 1024;
const LOG_EVERY = 1000;
const SKIP_NAMES = new Set([".DS_Store", "Thumbs.db"]);

/**
 * 不随站点发布的目录。
 * 注意：androidWVAdjust/ 虽然名字像原生侧配置，但 index.html 里会 loadScript
 * （adjust.js / adjust_event.js / ...），漏传会让 Android WebView 的归因脚本 404，
 * 因此必须照常上传。这里只留真正的系统垃圾目录。
 */
const IGNORE_PREFIXES: string[] = [];

function isIgnoredPath(relative: string): boolean {
    return IGNORE_PREFIXES.some(
        (prefix) => relative === prefix.replace(/\/$/, "") || relative.startsWith(prefix),
    );
}

/**
 * 入口类文件没有内容 hash（index.html / bz-publish.json / sw.js / manifest.webmanifest），
 * 缓存住就会让用户继续用旧入口：新版 zip 已上线、页面还指着旧批号。
 * 这四个文件在上传/复制时显式写 no-cache（浏览器每次回源校验，命中 304 时省掉正文；
 * 边缘按 no-cache 视为不可缓存）。若某些 WebView 表现异常，可加 no-store 彻底不落盘。
 * 其余文件都有内容指纹，交给桶策略长缓存；不在这里逐路径写头。
 */
const NO_CACHE_FILES: ReadonlySet<string> = new Set([
    "index.html",
    "bz-publish.json",
    "sw.js",
    "manifest.webmanifest",
]);
const NO_CACHE_CONTROL = "no-cache, must-revalidate";

function noCacheFor(relative: string): string | undefined {
    const clean = relative.replace(/^\.?\/+/, "").replace(/\\/g, "/");
    return NO_CACHE_FILES.has(clean) ? NO_CACHE_CONTROL : undefined;
}

const MIME_TYPES: Record<string, string> = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".svg": "image/svg+xml",
    ".json": "application/json",
    ".js": "application/javascript",
    ".mjs": "application/javascript",
    ".css": "text/css",
    ".html": "text/html",
    ".txt": "text/plain",
    ".xml": "application/xml",
    ".plist": "application/xml",
    ".zip": "application/zip",
    ".gz": "application/gzip",
    ".mp3": "audio/mpeg",
    ".ogg": "audio/ogg",
    ".wav": "audio/wav",
    ".mp4": "video/mp4",
    ".wasm": "application/wasm",
    ".ttf": "font/ttf",
    ".otf": "font/otf",
    ".woff": "font/woff",
    ".woff2": "font/woff2",
    ".webmanifest": "application/manifest+json",
};

interface LocalFile {
    path: string;
    relative: string;
    size: number;
    md5: string;
    body?: Buffer;
}

interface RemoteFile {
    key: string;
    md5: string | null;
}

interface PlannedItem {
    file: LocalFile;
    destKey: string;
    sourceKey: string;
    /** 复制来源对象的 MD5（来自上一版本清单），用于写真实的 version-info */
    remoteMd5?: string | null;
}

interface UploadPlan {
    key: string;
    files: LocalFile[];
    copies: PlannedItem[];
    plainUploads: PlannedItem[];
    zipUploads: PlannedItem[];
    skipped: number;
    skippedBytes: number;
    contentBytes: number;
}

let cachedPlan: UploadPlan | null = null;

/**
 * 前版本目录和现版本目录不能是同一个：那样"未变文件"会从自己复制到自己，
 * S3 会直接报 Illegal copy，或者在原地覆盖，落成一份内容与元数据对不上的产物。
 * 这类笔误在配置里很常见（改版本号时只改了一个字段），所以直接挡在入口。
 */
function assertDistinctPrefixes(previousPrefix: string, currentPrefix: string): void {
    if (!previousPrefix || !currentPrefix) {
        return;
    }
    if (previousPrefix.replace(/\\/g, "/").replace(/\/+$/, "") === currentPrefix.replace(/\\/g, "/").replace(/\/+$/, "")) {
        throw new Error(`前版本目录与现版本目录相同（${currentPrefix}），请把现版本改成新目录`);
    }
}

/**
 * 产物指纹：预检之后用户回去重新构建，目录还是那个目录、前缀一个字没改，
 * 但里面的文件全换了。只按路径比对会让**旧计划被复用** ——
 * 当时判过 skip 的文件不会再传，S3 上留下的就是上一版内容；
 * 当时判过 upload 的文件则会拿旧 md5 去校验新内容，直接报不一致。
 *
 * 把 bz-publish.json 的批号 + 大小 + mtime 编进 key：一构建就换 key，计划自然作废。
 * 读的是 5 KB 的小文件，两次调用之间若正好又构建了，那本来就该作废。
 */
function artifactFingerprint(localDir: string): string {
    try {
        const file = path.join(localDir, "bz-publish.json");
        const stat = fs.statSync(file);
        const raw = fs.readFileSync(file, "utf8");
        const v = String((JSON.parse(raw) as { v?: string }).v || "");
        return `${v}:${stat.size}:${Math.round(stat.mtimeMs)}`;
    } catch {
        return "no-manifest";
    }
}

function planKey(config: AppConfig): string {
    return [
        path.resolve(config.localDir.trim()),
        normalizePrefix(config.currentPrefix),
        normalizePrefix(config.previousPrefix),
        config.bucket.trim(),
        artifactFingerprint(config.localDir.trim()),
    ].join("\0");
}

function clonePlanItems(items: PlannedItem[]): PlannedItem[] {
    return items.map((item) => ({
        file: item.file,
        destKey: item.destKey,
        sourceKey: item.sourceKey,
        remoteMd5: item.remoteMd5,
    }));
}

export interface UploadHooks {
    log: (level: LogLevel, message: string) => void;
    progress: (progress: ProgressPayload) => void;
    signal: AbortSignal;
    /**
     * 断点续传：丢弃上一次的比对结果，重新读远端再算一遍。
     *
     * "暂停"本质是 abort，已传完的文件留在 S3 上；继续时必须重新比对，
     * 否则复用旧计划会把已经传过的文件再传一遍（内容不错，但白跑流量）。
     */
    resume?: boolean;
}

interface Stats {
    phase: ProgressPayload["phase"];
    total: number;
    done: number;
    uploaded: number;
    copied: number;
    skipped: number;
    failed: number;
    bytes: number;
    bytesTotal: number;
    copyDone: number;
    copyTotal: number;
    plainDone: number;
    plainTotal: number;
    zipDone: number;
    zipTotal: number;
}

const FATAL_ERROR_NAMES = new Set([
    "AccessDenied",
    "InvalidAccessKeyId",
    "SignatureDoesNotMatch",
    "NoSuchBucket",
    "PermanentRedirect",
    "AuthorizationHeaderMalformed",
    "AllAccessDisabled",
    "AccountProblem",
    "ExpiredToken",
    "InvalidToken",
]);

function contentTypeOf(filePath: string): string {
    return MIME_TYPES[path.extname(filePath).toLowerCase()] ?? "application/octet-stream";
}

/**
 * 只负责按版本上传：Content-Type 由本地文件推断，缓存策略交给存储桶统一设置，
 * 这里不写 Cache-Control（写了反而会和桶策略打架）。
 */

function errorMessage(error: unknown): string {
    return nestedErrors(error)
        .map((item) => item instanceof Error ? item.message : "")
        .filter((message) => message.length > 0)
        .join(": ") || String(error);
}

function errorName(error: unknown): string {
    if (typeof error === "object" && error !== null && "name" in error) {
        return String(error.name);
    }
    return "";
}

function nestedErrors(error: unknown): unknown[] {
    const found: unknown[] = [];
    let current: unknown = error;
    for (let depth = 0; depth < 4 && current !== undefined && current !== null; depth += 1) {
        found.push(current);
        if (typeof current !== "object" || !("cause" in current)) {
            break;
        }
        current = (current as { cause?: unknown }).cause;
    }
    return found;
}

function errorCode(error: unknown): string {
    for (const item of nestedErrors(error)) {
        if (typeof item === "object" && item !== null && "code" in item && item.code) {
            return String(item.code);
        }
    }
    return "";
}

function httpStatus(error: unknown): number | undefined {
    if (typeof error !== "object" || error === null || !("$metadata" in error)) {
        return undefined;
    }
    const metadata = error.$metadata;
    if (typeof metadata !== "object" || metadata === null || !("httpStatusCode" in metadata)) {
        return undefined;
    }
    return typeof metadata.httpStatusCode === "number" ? metadata.httpStatusCode : undefined;
}

function isAbort(error: unknown, signal: AbortSignal): boolean {
    return signal.aborted || errorName(error) === "AbortError";
}

function isFatalError(error: unknown): boolean {
    const status = httpStatus(error);
    return FATAL_ERROR_NAMES.has(errorName(error)) || status === 401 || status === 403;
}

class FatalTransferError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "FatalTransferError";
    }
}

let pressureUntil = 0;

function noteConnectionPressure(): void {
    pressureUntil = Math.max(pressureUntil, Date.now() + PRESSURE_PAUSE_MS);
}

async function waitOutPressure(signal: AbortSignal): Promise<void> {
    const wait = pressureUntil - Date.now();
    if (wait > 0) {
        await sleep(Math.min(wait, PRESSURE_PAUSE_MS), signal);
    }
}

function retryDelayMs(attempt: number): number {
    const base = Math.min(300 * 2 ** (attempt - 1), 8000);
    return base + Math.floor(Math.random() * 200);
}

function staleDelayMs(attempt: number): number {
    const base = Math.min(200 * 2 ** (attempt - 1), 4_000);
    return base + Math.floor(Math.random() * 120);
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
    if (signal.aborted) {
        return Promise.reject(new DOMException("已取消", "AbortError"));
    }
    return new Promise((resolve, reject) => {
        let stop = (): void => undefined;
        const timer = setTimeout(() => {
            stop();
            resolve();
        }, ms);
        const onAbort = () => {
            clearTimeout(timer);
            reject(new DOMException("已取消", "AbortError"));
        };
        stop = listenAbort(signal, onAbort);
    });
}

function isMissingSource(error: unknown): boolean {
    if (httpStatus(error) === 404) {
        return true;
    }
    const name = errorName(error);
    return name === "NoSuchKey" || name === "NotFound";
}

function isStaleConnection(error: unknown): boolean {
    const code = errorCode(error);
    if (code === "ECONNRESET" || code === "EPIPE" || code === "ECONNABORTED" || code === "ERR_STREAM_PREMATURE_CLOSE") {
        return true;
    }
    const message = errorMessage(error).toLowerCase();
    return message.includes("socket hang up")
        || message.includes("socket is closed")
        || message.includes("socket closed")
        || message.includes("econnreset")
        || message.includes("epipe")
        || message.includes("other side closed");
}

function isThrottleError(error: unknown): boolean {
    const status = httpStatus(error);
    if (status === 429 || status === 500 || status === 502 || status === 503 || status === 504) {
        return true;
    }
    const name = errorName(error);
    if (
        name === "TimeoutError"
        || name === "SlowDown"
        || name === "RequestTimeout"
        || name === "ServiceUnavailable"
        || name === "NetworkingError"
    ) {
        return true;
    }
    const message = errorMessage(error).toLowerCase();
    return message.includes("etimedout")
        || message.includes("throttl")
        || message.includes("slow down");
}

class AdaptiveGate {
    private inFlight = 0;
    private readonly waiters: Array<() => void> = [];
    private lastCool = 0;
    private readonly ramp: ConcurrencyRamp;

    constructor(ramp: ConcurrencyRamp) {
        this.ramp = ramp;
    }

    get limit(): number {
        return this.ramp.limit;
    }

    hold(limit: number): void {
        this.ramp.hold(limit);
        this.admit();
    }

    acquire(signal?: AbortSignal): Promise<void> {
        if (signal?.aborted) {
            return Promise.reject(new DOMException("已取消", "AbortError"));
        }
        if (this.inFlight < this.limit) {
            this.inFlight += 1;
            return Promise.resolve();
        }
        return new Promise((resolve, reject) => {
            let stop = (): void => undefined;
            const admit = () => {
                stop();
                resolve();
            };
            const onAbort = () => {
                const index = this.waiters.indexOf(admit);
                if (index >= 0) {
                    this.waiters.splice(index, 1);
                }
                reject(new DOMException("已取消", "AbortError"));
            };
            this.waiters.push(admit);
            if (signal) {
                stop = listenAbort(signal, onAbort);
            }
        });
    }

    private admit(): void {
        while (this.waiters.length > 0 && this.inFlight < this.limit) {
            this.inFlight += 1;
            this.waiters.shift()?.();
        }
    }

    succeed(): void {
        this.inFlight = Math.max(0, this.inFlight - 1);
        this.ramp.succeed();
        this.admit();
    }

    overloaded(): void {
        this.inFlight = Math.max(0, this.inFlight - 1);
        this.ramp.overload();
        this.admit();
    }

    cooled(): void {
        this.inFlight = Math.max(0, this.inFlight - 1);
        const now = Date.now();
        if (now - this.lastCool > 400) {
            this.lastCool = now;
            this.ramp.cool();
        } else {
            this.ramp.forget();
        }
        this.admit();
    }

    release(): void {
        this.inFlight = Math.max(0, this.inFlight - 1);
        this.admit();
    }
}

function createFreshAgent(maxSockets: number): https.Agent {
    const agent = new https.Agent({
        keepAlive: true,
        keepAliveMsecs: 1_000,
        maxSockets,
        maxFreeSockets: Math.min(24, maxSockets),
        scheduling: "lifo",
    });
    const pooled = agent as https.Agent & {
        keepSocketAlive?: (socket: import("node:net").Socket) => boolean;
    };
    pooled.keepSocketAlive = (socket) => {
        const netSocket = socket as net.Socket;
        if (netSocket.destroyed || netSocket.readyState !== "open") {
            return false;
        }
        netSocket.setKeepAlive(true, 1_000);
        netSocket.unref();
        return true;
    };
    return agent;
}

function createClient(config: AppConfig, maxSockets: number): NodeJsClient<S3Client> {
    return new S3Client({
        region: config.region.trim(),
        credentials: {
            // 支持 env:NAME / awsprofile:NAME 占位符，配置里不必落明文
            accessKeyId: resolveCredential(config.accessKeyId, "id"),
            secretAccessKey: resolveCredential(config.secretAccessKey, "secret"),
        },
        requestChecksumCalculation: "WHEN_REQUIRED",
        responseChecksumValidation: "WHEN_REQUIRED",
        maxAttempts: 1,
        requestHandler: new NodeHttpHandler({
            httpsAgent: createFreshAgent(maxSockets),
            connectionTimeout: 20_000,
            socketTimeout: SOCKET_TIMEOUT_MS,
        }),
    }) as NodeJsClient<S3Client>;
}

export async function collectFiles(root: string, signal: AbortSignal): Promise<LocalFile[]> {
    const discovered: Array<{ path: string; relative: string }> = [];
    const dirs = [root];
    let cursor = 0;
    let active = 0;
    let failed: unknown = null;

    await new Promise<void>((resolve, reject) => {
        const finish = () => {
            if (active !== 0) {
                return;
            }
            if (!failed && !signal.aborted && cursor < dirs.length) {
                return;
            }
            if (signal.aborted) {
                reject(new DOMException("已取消", "AbortError"));
                return;
            }
            if (failed) {
                reject(failed);
                return;
            }
            resolve();
        };

        const launch = () => {
            if (failed || signal.aborted) {
                finish();
                return;
            }
            while (active < SCAN_CONCURRENCY && cursor < dirs.length) {
                const dir = dirs[cursor]!;
                cursor += 1;
                active += 1;
                fs.promises.readdir(dir, { withFileTypes: true }).then((entries) => {
                    for (const entry of entries) {
                        if (SKIP_NAMES.has(entry.name) || (entry.name === VERSION_INFO_FILE && dir === root)) {
                            continue;
                        }
                        const fullPath = path.join(dir, entry.name);
                        const relative = path.relative(root, fullPath).split(path.sep).join("/");
                        if (isIgnoredPath(relative)) {
                            continue;
                        }
                        if (entry.isDirectory()) {
                            dirs.push(fullPath);
                            continue;
                        }
                        if (!entry.isFile()) {
                            continue;
                        }
                        discovered.push({
                            path: fullPath,
                            relative,
                        });
                    }
                }).catch((error: unknown) => {
                    if (!failed) {
                        failed = error;
                    }
                }).finally(() => {
                    active -= 1;
                    launch();
                    finish();
                });
            }
            finish();
        };
        launch();
    });

    const files = new Array<LocalFile>(discovered.length);
    let index = 0;
    let statFailed: unknown = null;
    const lanes = Math.min(IO_CONCURRENCY, discovered.length);
    if (lanes === 0) {
        return files;
    }
    await Promise.all(Array.from({ length: lanes }, async () => {
        for (;;) {
            if (signal.aborted || statFailed) {
                return;
            }
            const current = index;
            index += 1;
            const item = discovered[current];
            if (!item) {
                return;
            }
            try {
                const stat = await fs.promises.stat(item.path);
                files[current] = {
                    path: item.path,
                    relative: item.relative,
                    size: stat.size,
                    md5: "",
                };
            } catch (error) {
                if (!statFailed) {
                    statFailed = error;
                }
            }
        }
    }));
    if (signal.aborted) {
        throw new DOMException("已取消", "AbortError");
    }
    if (statFailed) {
        throw statFailed instanceof Error ? statFailed : new Error(errorMessage(statFailed));
    }
    return files;
}

function md5FileContents(filePath: string): Promise<string> {
    const hash = createHash("md5");
    return new Promise((resolve, reject) => {
        const stream = fs.createReadStream(filePath, { highWaterMark: HASH_BUFFER_LIMIT });
        stream.on("data", (chunk) => hash.update(chunk));
        stream.on("error", reject);
        stream.on("end", () => resolve(hash.digest("hex")));
    });
}

async function md5File(filePath: string, signal: AbortSignal): Promise<string> {
    const hash = createHash("md5");
    await new Promise<void>((resolve, reject) => {
        const stream = fs.createReadStream(filePath, { highWaterMark: HASH_BUFFER_LIMIT });
        const fail = (error: Error) => {
            stream.destroy();
            reject(error);
        };
        if (signal.aborted) {
            fail(new DOMException("已取消", "AbortError"));
            return;
        }
        const stop = listenAbort(signal, () => fail(new DOMException("已取消", "AbortError")));
        stream.on("data", (chunk) => {
            hash.update(chunk);
        });
        stream.on("error", (error) => {
            stop();
            reject(error);
        });
        stream.on("end", () => {
            stop();
            resolve();
        });
    });
    return hash.digest("hex");
}

async function hashOne(file: LocalFile, signal: AbortSignal): Promise<void> {
    if (file.size <= HASH_BUFFER_LIMIT) {
        const body = await fs.promises.readFile(file.path);
        file.size = body.length;
        file.md5 = createHash("md5").update(body).digest("hex");
        return;
    }
    file.md5 = await md5File(file.path, signal);
}

export async function hashFiles(files: LocalFile[], signal: AbortSignal, onHashed: () => void): Promise<void> {
    let cursor = 0;
    const lanes = Math.min(IO_CONCURRENCY, files.length);
    if (lanes === 0) {
        return;
    }
    await Promise.all(Array.from({ length: lanes }, async () => {
        for (;;) {
            if (signal.aborted) {
                return;
            }
            const index = cursor;
            cursor += 1;
            const file = files[index];
            if (!file) {
                return;
            }
            await hashOne(file, signal);
            onHashed();
        }
    }));
    if (signal.aborted) {
        throw new DOMException("已取消", "AbortError");
    }
}

async function readObjectBody(
    body: AsyncIterable<Uint8Array>,
    signal: AbortSignal,
    onProgress: (received: number) => void,
): Promise<Buffer> {
    const chunks: Buffer[] = [];
    let received = 0;
    let lastData = Date.now();
    const readable = body as AsyncIterable<Uint8Array> & { destroy?: (error?: Error) => void };
    const idle = setInterval(() => {
        if (Date.now() - lastData < PREVIOUS_IDLE_TIMEOUT_MS) {
            return;
        }
        readable.destroy?.(new Error(`下载前版本信息时 ${PREVIOUS_IDLE_TIMEOUT_MS / 1000}s 没有新数据，已接收 ${formatBytes(received)}`));
    }, 1_000);
    const stopAbort = listenAbort(signal, () => {
        readable.destroy?.(new DOMException("已取消", "AbortError"));
    });
    try {
        for await (const chunk of readable) {
            if (signal.aborted) {
                throw new DOMException("已取消", "AbortError");
            }
            const buf = Buffer.from(chunk);
            chunks.push(buf);
            received += buf.length;
            lastData = Date.now();
            onProgress(received);
        }
    } finally {
        clearInterval(idle);
        stopAbort();
    }
    return Buffer.concat(chunks);
}

async function readPreviousVersion(
    client: NodeJsClient<S3Client>,
    bucket: string,
    prefix: string,
    signal: AbortSignal,
    log: UploadHooks["log"],
    linkAbort = true,
): Promise<{ entries: Map<string, string>; fileMd5: string }> {
    const key = toObjectKey(prefix, VERSION_INFO_FILE);
    let lastError: unknown;
    for (let attempt = 1; attempt <= ATTEMPTS; attempt += 1) {
        if (signal.aborted) {
            throw new DOMException("已取消", "AbortError");
        }
        const headerControl = new AbortController();
        const started = Date.now();
        const timer = setTimeout(() => headerControl.abort(), PREVIOUS_HEADER_TIMEOUT_MS);
        const heartbeat = setInterval(() => {
            const waited = Math.max(1, Math.round((Date.now() - started) / 1000));
            log("info", `仍在等待前版本信息响应，已等待 ${waited}s`);
        }, 5_000);
        const stopAbortHeader = linkAbort ? listenAbort(signal, () => headerControl.abort()) : () => undefined;
        let reported = 0;
        try {
            const output = await client.send(new GetObjectCommand({
                Bucket: bucket,
                Key: key,
            }), linkAbort ? { abortSignal: headerControl.signal } : undefined);
            clearInterval(heartbeat);
            if (!output.Body) {
                throw new Error("前版本信息为空");
            }
            const total = output.ContentLength ?? 0;
            log("info", `前版本信息 ${formatBytes(total)}，开始下载`);
            const bytes = await readObjectBody(output.Body, signal, (received) => {
                if (received - reported < 512 * 1024 && received !== total) {
                    return;
                }
                reported = received;
                const suffix = total > 0 ? ` / ${formatBytes(total)}` : "";
                log("info", `前版本信息已下载 ${formatBytes(received)}${suffix}`);
            });
            return {
                entries: parseVersionInfo(bytes.toString("utf8")),
                fileMd5: createHash("md5").update(bytes).digest("hex"),
            };
        } catch (error) {
            if (signal.aborted) {
                throw new DOMException("已取消", "AbortError");
            }
            if (isFatalError(error)) {
                throw new FatalTransferError(errorMessage(error));
            }
            if (errorName(error) === "NoSuchKey" || httpStatus(error) === 404) {
                throw error;
            }
            lastError = error;
            if (attempt >= ATTEMPTS) {
                break;
            }
            const delay = retryDelayMs(attempt);
            const timedOut = headerControl.signal.aborted;
            log("warn", timedOut
                ? `前版本信息 ${PREVIOUS_HEADER_TIMEOUT_MS / 1000}s 内没有响应，${delay}ms 后重试`
                : `读取前版本信息第 ${attempt} 次失败，${delay}ms 后重试: ${errorMessage(error)}`);
            await sleep(delay, signal);
        } finally {
            clearTimeout(timer);
            clearInterval(heartbeat);
            stopAbortHeader();
        }
    }
    throw lastError instanceof Error ? lastError : new Error(errorMessage(lastError));
}

async function withRetry(
    label: string,
    signal: AbortSignal,
    log: UploadHooks["log"],
    run: () => Promise<void>,
    options?: {
        attempts?: number;
        staleAttempts?: number;
        stop?: (error: unknown) => boolean;
    },
): Promise<void> {
    const attempts = options?.attempts ?? ATTEMPTS;
    const staleAttempts = options?.staleAttempts ?? STALE_ATTEMPTS;
    let lastError: unknown;
    for (let attempt = 1; attempt <= Math.max(attempts, staleAttempts); attempt += 1) {
        if (signal.aborted) {
            throw new DOMException("已取消", "AbortError");
        }
        await waitOutPressure(signal);
        try {
            await run();
            return;
        } catch (error) {
            if (isAbort(error, signal)) {
                throw error;
            }
            if (isFatalError(error)) {
                throw new FatalTransferError(errorMessage(error));
            }
            if (options?.stop?.(error)) {
                throw error instanceof Error ? error : new Error(errorMessage(error));
            }
            lastError = error;
            const stale = isStaleConnection(error);
            const limit = stale ? staleAttempts : attempts;
            if (attempt >= limit) {
                break;
            }
            if (stale && attempt === 1) {
                await sleep(80 + Math.floor(Math.random() * 80), signal);
                continue;
            }
            if (stale) {
                noteConnectionPressure();
            }
            const delay = stale ? staleDelayMs(attempt) : retryDelayMs(attempt);
            if (!stale || attempt > 1) {
                log("warn", `${label} 第 ${attempt} 次失败，${delay}ms 后重试: ${errorMessage(error)}`);
            }
            await sleep(delay, signal);
        }
    }
    throw lastError instanceof Error ? lastError : new Error(errorMessage(lastError));
}

async function copyRemote(
    client: NodeJsClient<S3Client>,
    bucket: string,
    sourceKey: string,
    destKey: string,
    signal: AbortSignal,
    options?: { cacheControl?: string; contentType?: string; metadataMd5?: string | null },
): Promise<void> {
    // 默认纯复制：不重写元数据，源对象的 Content-Type / 缓存头 / 自定义元数据原样继承。
    // 入口类文件例外：必须 REPLACE 才能带上 no-store，否则复制会继承"长缓存"。
    const cacheControl = options?.cacheControl;
    if (!cacheControl) {
        await client.send(new CopyObjectCommand({
            Bucket: bucket,
            Key: destKey,
            CopySource: copySource(bucket, sourceKey),
        }), { abortSignal: signal });
        return;
    }
    const metadata: Record<string, string> = {};
    const md5 = options?.metadataMd5;
    if (md5 && /^[a-f0-9]{32}$/.test(md5)) {
        metadata.md5 = md5;
    }
    await client.send(new CopyObjectCommand({
        Bucket: bucket,
        Key: destKey,
        CopySource: copySource(bucket, sourceKey),
        MetadataDirective: "REPLACE",
        CacheControl: cacheControl,
        ContentType: options?.contentType || "application/octet-stream",
        Metadata: metadata,
    }), { abortSignal: signal });
}

async function uploadLocal(
    client: NodeJsClient<S3Client>,
    bucket: string,
    destKey: string,
    file: LocalFile,
    md5: string,
    body: Buffer | null,
    signal: AbortSignal,
    onBytes?: (loaded: number) => void,
): Promise<void> {
    const contentType = contentTypeOf(file.path);
    const cacheControl = noCacheFor(file.relative);
    if (body) {
        await client.send(new PutObjectCommand({
            Bucket: bucket,
            Key: destKey,
            Body: body,
            ContentLength: body.length,
            ContentType: contentType,
            ContentMD5: Buffer.from(md5, "hex").toString("base64"),
            Metadata: { md5 },
            ...(cacheControl ? { CacheControl: cacheControl } : {}),
        }), { abortSignal: signal });
        return;
    }

    const upload = new Upload({
        client,
        params: {
            Bucket: bucket,
            Key: destKey,
            Body: fs.createReadStream(file.path, { highWaterMark: PART_SIZE }),
            ContentLength: file.size,
            ContentType: contentType,
            Metadata: { md5 },
            ...(cacheControl ? { CacheControl: cacheControl } : {}),
        },
        queueSize: PART_CONCURRENCY,
        partSize: PART_SIZE,
        leavePartsOnError: false,
    });
    if (onBytes) {
        upload.on("httpUploadProgress", (progress) => {
            onBytes(progress.loaded ?? 0);
        });
    }
    const abortUpload = () => {
        void upload.abort().catch(() => undefined);
    };
    if (signal.aborted) {
        abortUpload();
        throw new DOMException("已取消", "AbortError");
    }
    const stopAbortUpload = listenAbort(signal, abortUpload);
    try {
        await upload.done();
    } finally {
        stopAbortUpload();
    }
}

/**
 * 列出目标目录里已经存在的对象，当作「续传基准」。
 *
 * 暂停后再点继续，上一次已经传完的文件就躺在 currentPrefix 下面。但如果没有前版本清单，
 * 比对逻辑会认为「远端什么都没有」，把所有文件重传一遍（4 GB 级别的目录等于白跑）。
 * 这里把目标目录自己的列表当成一份清单：
 *   - zip 是内容寻址的（文件名里带内容指纹），key 相同即内容相同，直接 skip；
 *   - 散文件的 ETag 在单段上传时就是 MD5，能和本地 MD5 严格比对，不会误跳过内容变了的文件；
 *   - 分片上传的 ETag 形如 `md5-N`，比对不上，会自动重传，偏保守但安全。
 *
 * 缺 s3:ListBucket 权限时返回空表、降级成全部上传，正确性不受影响。
 */
async function listCurrentSnapshot(
    client: NodeJsClient<S3Client>,
    bucket: string,
    currentPrefix: string,
    signal: AbortSignal,
    log: UploadHooks["log"],
): Promise<Map<string, RemoteFile>> {
    const snapshot = new Map<string, RemoteFile>();
    const base = `${normalizePrefix(currentPrefix)}/`;
    let token: string | undefined;
    let pages = 0;
    for (;;) {
        if (signal.aborted) {
            throw new DOMException("已取消", "AbortError");
        }
        let page;
        try {
            page = await client.send(new ListObjectsV2Command({
                Bucket: bucket,
                Prefix: base,
                MaxKeys: 1000,
                ContinuationToken: token,
            }), { abortSignal: signal });
        } catch (error) {
            if (isAbort(error, signal)) {
                throw error;
            }
            // 凭证 / bucket 这类"配错了"必须立刻停，别让它伪装成"目录是空的"
            const name = errorName(error);
            if (name === "NoSuchBucket" || name === "InvalidAccessKeyId" || name === "SignatureDoesNotMatch" || name === "PermanentRedirect") {
                throw new FatalTransferError(errorMessage(error));
            }
            // 其余（典型是 AccessDenied：账号只有对象权限、没有 ListBucket）
            // 只是"续传优化"失效，降级成全部上传，绝不挡住整次上传
            log(
                "warn",
                `列不出目标目录 ${currentPrefix}（${errorMessage(error)}），无法识别已传文件，本次按全部上传处理。若是权限问题，给这个账号补 s3:ListBucket`,
            );
            return new Map();
        }
        for (const item of page.Contents || []) {
            const key = item.Key || "";
            if (!key || key.endsWith("/")) {
                continue;
            }
            const relative = key.slice(base.length);
            if (!relative) {
                continue;
            }
            snapshot.set(relative, {
                key,
                md5: (item.ETag || "").replace(/"/g, "").toLowerCase() || null,
            });
        }
        pages += 1;
        if (!page.IsTruncated || !page.NextContinuationToken) {
            break;
        }
        token = page.NextContinuationToken;
        if (pages % 10 === 0) {
            log("info", `已列出目标目录 ${snapshot.size} 个对象，继续…`);
        }
    }
    return snapshot;
}

async function loadRemote(
    client: NodeJsClient<S3Client>,
    bucket: string,
    previousPrefix: string,
    hooks: UploadHooks,
    linkAbort = true,
    currentPrefix = "",
): Promise<{ available: boolean; remote: Map<string, RemoteFile>; message: string }> {
    const remote = new Map<string, RemoteFile>();
    const notes: string[] = [];
    let previousOk = false;
    if (previousPrefix) {
        hooks.log("info", `读取前版本 s3://${bucket}/${toObjectKey(previousPrefix, VERSION_INFO_FILE)}`);
        try {
            const previous = await readPreviousVersion(client, bucket, previousPrefix, hooks.signal, hooks.log, linkAbort);
            remote.set(VERSION_INFO_FILE, {
                key: toObjectKey(previousPrefix, VERSION_INFO_FILE),
                md5: previous.fileMd5,
            });
            for (const [relative, md5] of previous.entries) {
                remote.set(relative, {
                    key: toObjectKey(previousPrefix, relative),
                    md5,
                });
            }
            previousOk = true;
            notes.push(`前版本 ${previous.entries.size} 个条目`);
        } catch (error) {
            if (isAbort(error, hooks.signal) || error instanceof FatalTransferError) {
                throw error;
            }
            // 前版本读不到不该拖累续传：继续用目标目录自己的列表判断
            hooks.log(
                "warn",
                `前版本 ${previousPrefix} 读不到（${errorMessage(error)}），改为按目标目录已有的对象比对`,
            );
            notes.push("前版本不可用");
        }
    }
    let snapshotCount = 0;
    if (currentPrefix) {
        const snapshot = await listCurrentSnapshot(client, bucket, currentPrefix, hooks.signal, hooks.log);
        // 目标目录优先：它就是这次要写的地方，已存在即已传
        for (const [relative, item] of snapshot) {
            remote.set(relative, item);
        }
        snapshotCount = snapshot.size;
        if (snapshotCount > 0) {
            notes.push(`目标目录已有 ${snapshotCount} 个对象（可续传）`);
        }
    }
    const available = previousOk || snapshotCount > 0;
    if (!notes.length) {
        notes.push("目标目录为空");
    }
    return {
        available,
        remote,
        message: available
            ? `${notes.join("，")}，开始按 MD5 对比，已传过的直接跳过`
            : `${notes.join("，")}，本地文件全部上传`,
    };
}

export interface UploadResult {
    ok: boolean;
    summary: string;
}

export interface PreviewResult {
    ok: boolean;
    summary: string;
    fileCount: number;
    totalBytes: number;
    copyCount: number;
    copyBytes: number;
    plainCount: number;
    plainBytes: number;
    zipCount: number;
    zipBytes: number;
    skipCount: number;
    skipBytes: number;
    failed: number;
}

export async function previewUpload(config: AppConfig, hooks: UploadHooks): Promise<PreviewResult> {
    allowManyAbortListeners(hooks.signal);
    const localDir = path.resolve(config.localDir.trim());
    const currentPrefix = normalizePrefix(config.currentPrefix);
    const previousPrefix = normalizePrefix(config.previousPrefix);
    const stat = await fs.promises.stat(localDir);
    if (!stat.isDirectory()) {
        throw new Error(`不是目录: ${localDir}`);
    }
    if (!currentPrefix) {
        throw new Error("请填写现版本目录");
    }
    assertDistinctPrefixes(previousPrefix, currentPrefix);

    cachedPlan = null;
    hooks.log("info", `预检测：扫描本地目录 ${localDir}`);
    const client = createClient(config, 8);
    try {
        let remoteFailure: unknown = null;
        const remoteTask = loadRemote(client, config.bucket.trim(), previousPrefix, hooks, false, currentPrefix).then(
            (value) => value,
            (error: unknown) => {
                if (isAbort(error, hooks.signal) || error instanceof FatalTransferError) {
                    remoteFailure = error;
                    return null;
                }
                return {
                    available: false,
                    remote: new Map<string, RemoteFile>(),
                    message: `获取前版本失败，改为全部本地上传: ${errorMessage(error)}`,
                };
            },
        );
        const files = await collectFiles(localDir, hooks.signal);
        const totalBytes = files.reduce((sum, file) => sum + file.size, 0);
        hooks.log("info", `预检测：本地共 ${files.length} 个文件，${formatBytes(totalBytes)}`);
        hooks.progress({
            phase: "list",
            total: files.length,
            done: 0,
            uploaded: 0,
            copied: 0,
            skipped: 0,
            failed: 0,
            bytes: 0,
            bytesTotal: totalBytes,
            copyDone: 0,
            copyTotal: 0,
            plainDone: 0,
            plainTotal: 0,
            zipDone: 0,
            zipTotal: 0,
            bytesPerSecond: 0,
            elapsedMs: 0,
        });
        const loaded = await remoteTask;
        if (remoteFailure) {
            throw remoteFailure;
        }
        const remoteAvailable = loaded?.available ?? false;
        const remote = loaded?.remote ?? new Map<string, RemoteFile>();
        if (loaded?.message) {
            // 「目标目录为空，全部上传」是首次上传的正常路径，不该报成警告；
            // 真正的前版本读取失败已经在 loadRemote 里单独 warn 过了
            hooks.log("info", loaded.message);
        }

        let copyCount = 0;
        let copyBytes = 0;
        let plainCount = 0;
        let plainBytes = 0;
        let zipCount = 0;
        let zipBytes = 0;
        let skipCount = 0;
        let skipBytes = 0;
        let failed = 0;
        const copies: PlannedItem[] = [];
        const plainUploads: PlannedItem[] = [];
        const zipUploads: PlannedItem[] = [];
        let classified = 0;
        let doneBytes = 0;
        const startedAt = Date.now();
        let lastProgressAt = 0;
        const emitPreviewProgress = (force = false) => {
            const now = Date.now();
            if (!force && now - lastProgressAt < 200) {
                return;
            }
            lastProgressAt = now;
            hooks.progress({
                phase: "transfer",
                total: files.length,
                done: classified,
                uploaded: 0,
                copied: 0,
                skipped: skipCount,
                failed,
                bytes: doneBytes,
                bytesTotal: totalBytes,
                copyDone: 0,
                copyTotal: copyCount,
                plainDone: 0,
                plainTotal: plainCount,
                zipDone: 0,
                zipTotal: zipCount,
                bytesPerSecond: doneBytes / Math.max((now - startedAt) / 1000, 0.001),
                elapsedMs: now - startedAt,
            });
        };
        hooks.log("info", `预检测：开始对比 MD5，共 ${files.length} 个文件`);
        await runPool(IO_CONCURRENCY, files, async (file) => {
            if (hooks.signal.aborted) {
                return;
            }
            try {
                if (hooks.signal.aborted) {
                    return;
                }
                if (file.size <= HASH_BUFFER_LIMIT) {
                    const body = await fs.promises.readFile(file.path);
                    file.size = body.length;
                    file.md5 = createHash("md5").update(body).digest("hex");
                } else {
                    file.md5 = await md5FileContents(file.path);
                }
                const destKey = toObjectKey(currentPrefix, file.relative);
                const previous = remote.get(file.relative) ?? null;
                const action = decideAction({
                    remoteAvailable,
                    remoteMd5: previous?.md5 ?? null,
                    localMd5: file.md5,
                    sourceKey: previous?.key ?? "",
                    destKey,
                    relative: file.relative,
                    remoteHasPath: !!previous,
                });
                const sourceKey = previous?.key ?? "";
                if (action === "skip") {
                    skipCount += 1;
                    skipBytes += file.size;
                } else if (action === "copy") {
                    copyCount += 1;
                    copyBytes += file.size;
                    copies.push({ file, destKey, sourceKey });
                } else if (isZipPath(file.relative)) {
                    zipCount += 1;
                    zipBytes += file.size;
                    zipUploads.push({ file, destKey, sourceKey: "" });
                } else {
                    plainCount += 1;
                    plainBytes += file.size;
                    plainUploads.push({ file, destKey, sourceKey: "" });
                }
            } catch (error) {
                if (isAbort(error, hooks.signal)) {
                    return;
                }
                failed += 1;
                hooks.log("error", `预检测失败 ${file.relative}: ${errorMessage(error)}`);
            } finally {
                classified += 1;
                doneBytes += file.size;
                if (classified % LOG_EVERY === 0 || classified === files.length) {
                    hooks.log("info", `预检测已对比 ${classified}/${files.length}，复制 ${copyCount}，非 zip ${plainCount}，zip ${zipCount}，跳过 ${skipCount}`);
                }
                emitPreviewProgress(classified === files.length);
            }
        }, () => hooks.signal.aborted);
        if (hooks.signal.aborted) {
            throw new DOMException("已取消", "AbortError");
        }
        const summary = [
            `复制 ${copyCount} 个，${formatBytes(copyBytes)}`,
            `非 zip 上传 ${plainCount} 个，${formatBytes(plainBytes)}`,
            `zip 上传 ${zipCount} 个，${formatBytes(zipBytes)}`,
            `跳过 ${skipCount} 个，${formatBytes(skipBytes)}`,
            `本地总大小 ${formatBytes(totalBytes)}`,
            failed > 0 ? `对比失败 ${failed} 个` : "",
            "上传时还会额外写入并上传 version-info.json",
        ].filter(Boolean).join("；");
        hooks.log(failed > 0 ? "warn" : "info", `预检测完成：${summary}`);
        if (failed === 0) {
            cachedPlan = {
                key: planKey(config),
                files,
                copies,
                plainUploads,
                zipUploads,
                skipped: skipCount,
                skippedBytes: skipBytes,
                contentBytes: totalBytes,
            };
        }
        return {
            ok: failed === 0,
            summary,
            fileCount: files.length,
            totalBytes,
            copyCount,
            copyBytes,
            plainCount,
            plainBytes,
            zipCount,
            zipBytes,
            skipCount,
            skipBytes,
            failed,
        };
    } finally {
        client.destroy();
    }
}

/** 上传完成后落在 S3 上的完成标记：发布时靠它判断"这一版真的传完了" */
const DONE_MARKER = ".web-upload-done.json";

async function writeDoneMarker(
    config: AppConfig,
    client: S3Client,
    stats: Stats,
    hooks: UploadHooks,
): Promise<void> {
    try {
        const raw = fs.readFileSync(path.join(config.localDir, "bz-publish.json"), "utf8");
        const parsed = JSON.parse(raw) as { v?: string; builtAt?: string };
        const body = JSON.stringify({
            v: String(parsed.v || ""),
            builtAt: parsed.builtAt || "",
            files: stats.total,
            uploaded: stats.uploaded,
            copied: stats.copied,
            skipped: stats.skipped,
            bytes: stats.bytes,
            at: new Date().toISOString(),
        });
        const key = `${normalizePrefix(config.currentPrefix)}/${DONE_MARKER}`;
        await client.send(
            new PutObjectCommand({
                Bucket: config.bucket,
                Key: key,
                Body: body,
                ContentType: "application/json",
                CacheControl: "no-store",
            }),
        );
        hooks.log("info", `已写入完成标记 ${key}（发布时会校验它）`);
    } catch (error) {
        // 标记只是"发布门禁"的辅助证据，写不进去不该让上传失败
        const message = error instanceof Error ? error.message : String(error);
        hooks.log("warn", `完成标记写入失败，不影响本次上传：${message}`);
    }
}

export async function runUpload(config: AppConfig, hooks: UploadHooks): Promise<UploadResult> {
    allowManyAbortListeners(hooks.signal);
    if (hooks.resume) {
        // 继续上传：丢掉缓存计划，重新读远端确认哪些已经传完了
        cachedPlan = null;
    }
    const startedAt = Date.now();
    const stats: Stats = {
        phase: "scan",
        total: 0,
        done: 0,
        uploaded: 0,
        copied: 0,
        skipped: 0,
        failed: 0,
        bytes: 0,
        bytesTotal: 0,
        copyDone: 0,
        copyTotal: 0,
        plainDone: 0,
        plainTotal: 0,
        zipDone: 0,
        zipTotal: 0,
    };
    const failures: string[] = [];
    // transferOne 在闭包里赋值。初始值若是 null 字面量，控制流会把它收窄成 null，后面的真值分支会变成 never。
    let fatal = null as FatalTransferError | null;
    let lastProgressAt = 0;
    const partialBytes = new Map<string, number>();

    const liveBytes = () => {
        let extra = 0;
        for (const value of partialBytes.values()) {
            extra += value;
        }
        return stats.bytes + extra;
    };

    let rateSample = { at: startedAt, bytes: 0, perSecond: 0 };
    const progressSnapshot = (): ProgressPayload => {
        const now = Date.now();
        const bytes = liveBytes();
        const windowMs = now - rateSample.at;
        if (windowMs >= 1000) {
            rateSample = {
                at: now,
                bytes,
                perSecond: ((bytes - rateSample.bytes) * 1000) / windowMs,
            };
        }
        return {
            ...stats,
            bytes,
            bytesPerSecond: rateSample.perSecond,
            elapsedMs: now - startedAt,
        };
    };

    const emitProgress = (force = false) => {
        const now = Date.now();
        if (!force && now - lastProgressAt < 150) {
            return;
        }
        lastProgressAt = now;
        hooks.progress(progressSnapshot());
    };

    const localDir = path.resolve(config.localDir.trim());
    const currentPrefix = normalizePrefix(config.currentPrefix);
    const previousPrefix = normalizePrefix(config.previousPrefix);
    let copyClient: NodeJsClient<S3Client> | null = null;
    let uploadClient: NodeJsClient<S3Client> | null = null;

    try {
        const stat = await fs.promises.stat(localDir);
        if (!stat.isDirectory()) {
            throw new Error(`不是目录: ${localDir}`);
        }
        if (!currentPrefix) {
            throw new Error("请填写现版本目录");
        }
        assertDistinctPrefixes(previousPrefix, currentPrefix);

        copyClient = createClient(config, COPY_CONCURRENCY_MAX + 8);
        uploadClient = createClient(config, Math.max(PLAIN_CONCURRENCY_MAX, ZIP_CONCURRENCY_MAX * PART_CONCURRENCY) + 8);
        const reused = cachedPlan?.key === planKey(config) ? cachedPlan : null;
        let files: LocalFile[];
        let remoteAvailable = false;
        let remote = new Map<string, RemoteFile>();
        if (reused) {
            files = reused.files;
            stats.phase = "transfer";
            stats.total = files.length;
            stats.bytesTotal = reused.contentBytes;
            stats.skipped = reused.skipped;
            stats.bytes = reused.skippedBytes;
            stats.done = reused.skipped;
            stats.copyTotal = reused.copies.length;
            stats.plainTotal = reused.plainUploads.length;
            stats.zipTotal = reused.zipUploads.length;
            hooks.log("info", `沿用预检测结果，不再下载前版本，也不再对比 MD5。复制 ${reused.copies.length} 个，非 zip ${reused.plainUploads.length} 个，zip ${reused.zipUploads.length} 个，跳过 ${reused.skipped} 个`);
            emitProgress(true);
        } else {
            hooks.log("info", `扫描本地目录 ${localDir}`);
            emitProgress(true);
            let remoteFailure: unknown = null;
            const remoteTask = loadRemote(copyClient, config.bucket.trim(), previousPrefix, hooks, true, currentPrefix).then(
                (value) => value,
                (error: unknown) => {
                    if (isAbort(error, hooks.signal) || error instanceof FatalTransferError) {
                        remoteFailure = error;
                        return null;
                    }
                    return {
                        available: false,
                        remote: new Map<string, RemoteFile>(),
                        message: `获取前版本失败，改为全部本地上传: ${errorMessage(error)}`,
                    };
                },
            );
            files = await collectFiles(localDir, hooks.signal);
            stats.done = 0;
            stats.total = files.length;
            stats.phase = "list";
            emitProgress(true);
            const contentBytes = files.reduce((sum, file) => sum + file.size, 0);
            stats.bytesTotal = contentBytes;
            hooks.log("info", `本地共 ${files.length} 个文件，${formatBytes(contentBytes)}`);

            const loaded = await remoteTask;
            if (remoteFailure) {
                throw remoteFailure;
            }
            remoteAvailable = loaded?.available ?? false;
            remote = loaded?.remote ?? new Map<string, RemoteFile>();
            if (loaded?.message) {
                hooks.log(loaded.available ? "info" : "warn", loaded.message);
            }

            stats.phase = "transfer";
            stats.total = files.length;
            emitProgress(true);
        }
        const ioGate = new AdaptiveGate(new ConcurrencyRamp(IO_CONCURRENCY, IO_CONCURRENCY, IO_CONCURRENCY));
        const copyGate = new AdaptiveGate(new ConcurrencyRamp(COPY_CONCURRENCY_MIN, COPY_CONCURRENCY, COPY_CONCURRENCY_MAX));
        const plainGate = new AdaptiveGate(new ConcurrencyRamp(PLAIN_CONCURRENCY_MIN, PLAIN_CONCURRENCY, PLAIN_CONCURRENCY_MAX));
        const zipGate = new AdaptiveGate(new ConcurrencyRamp(
            ZIP_CONCURRENCY_MIN,
            ZIP_CONCURRENCY,
            ZIP_CONCURRENCY_MAX,
            () => ({ step: 1, every: 2, drop: 1 }),
        ));
        hooks.log(
            "info",
            `写入现版本 s3://${config.bucket.trim()}/${currentPrefix}/。顺序是全部复制，然后全部非 zip，最后全部 zip。复制和非 zip 从 ${COPY_CONCURRENCY} 起步，连接稳定就逐步升高，复制最高 ${COPY_CONCURRENCY_MAX}，非 zip 最高 ${PLAIN_CONCURRENCY_MAX}；一旦断线就停在降下来的并发，不再立刻冲高。zip 并发 ${ZIP_CONCURRENCY_MIN}-${ZIP_CONCURRENCY_MAX}`,
        );

        const reportPace = () => {
            hooks.log(
                "info",
                `${formatProgressText(progressSnapshot())}，复制并发 ${copyGate.limit}，非zip并发 ${plainGate.limit}，zip并发 ${zipGate.limit}`,
            );
        };
        let lastPaceDone = 0;
        const maybePace = () => {
            if (stats.done - lastPaceDone >= LOG_EVERY) {
                lastPaceDone = stats.done;
                reportPace();
            }
        };

        const runGated = async (gate: AdaptiveGate, work: () => Promise<void>): Promise<void> => {
            await gate.acquire(hooks.signal);
            try {
                await work();
                gate.succeed();
            } catch (error) {
                if (isStaleConnection(error)) {
                    gate.cooled();
                } else if (isThrottleError(error)) {
                    gate.overloaded();
                } else {
                    gate.release();
                }
                throw error;
            }
        };

        const readBody = async (file: LocalFile): Promise<Buffer> => {
            await ioGate.acquire(hooks.signal);
            try {
                return await fs.promises.readFile(file.path);
            } finally {
                ioGate.release();
            }
        };

        const prepare = async (file: LocalFile): Promise<void> => {
            await ioGate.acquire(hooks.signal);
            try {
                if (file.size <= HASH_BUFFER_LIMIT) {
                    const body = await fs.promises.readFile(file.path);
                    file.size = body.length;
                    file.md5 = createHash("md5").update(body).digest("hex");
                    return;
                }
                file.md5 = await md5File(file.path, hooks.signal);
            } finally {
                ioGate.release();
            }
        };

        const noteFailure = (relative: string, error: unknown): void => {
            stats.failed += 1;
            stats.done += 1;
            if (error instanceof FatalTransferError) {
                if (failures.length < 30) {
                    failures.push(`${relative}: ${error.message}`);
                }
                if (!fatal) {
                    fatal = error;
                    hooks.log("error", `凭证或权限错误，已停止: ${error.message}`);
                }
                return;
            }
            const message = errorMessage(error);
            if (failures.length < 30) {
                failures.push(`${relative}: ${message}`);
                hooks.log("error", `失败 ${relative}: ${message}`);
            }
        };

        // version-info 记录的是"线上对象的 MD5"：复制过来的文件沿用源对象 MD5，
        // 上传的文件用本地 MD5。否则复制来的 zip 会记成本地字节的 hash，与线上不一致。
        const manifestMd5 = new Map<string, string>();
        const copies: PlannedItem[] = reused ? clonePlanItems(reused.copies) : [];
        const copyRetries: PlannedItem[] = [];
        const plainUploads: PlannedItem[] = reused ? clonePlanItems(reused.plainUploads) : [];
        const zipUploads: PlannedItem[] = reused ? clonePlanItems(reused.zipUploads) : [];
        const plainFallbacks: PlannedItem[] = [];
        const zipFallbacks: PlannedItem[] = [];

        const queueUpload = (item: PlannedItem, fallback: boolean): void => {
            if (isZipPath(item.file.relative)) {
                stats.zipTotal += 1;
                (fallback ? zipFallbacks : zipUploads).push(item);
                return;
            }
            stats.plainTotal += 1;
            (fallback ? plainFallbacks : plainUploads).push(item);
        };

        const classifyOne = async (file: LocalFile): Promise<void> => {
            if (fatal || hooks.signal.aborted) {
                return;
            }
            try {
                await prepare(file);
                manifestMd5.set(file.relative, file.md5);
                const destKey = toObjectKey(currentPrefix, file.relative);
                const previous = remote.get(file.relative) ?? null;
                const sourceKey = previous?.key ?? "";
                const action = decideAction({
                    remoteAvailable,
                    remoteMd5: previous?.md5 ?? null,
                    localMd5: file.md5,
                    sourceKey,
                    destKey,
                    relative: file.relative,
                    remoteHasPath: !!previous,
                });
                if (action === "skip") {
                    stats.skipped += 1;
                    stats.bytes += file.size;
                    stats.done += 1;
                    return;
                }
                const item = { file, destKey, sourceKey, remoteMd5: previous?.md5 ?? null };
                if (action === "copy") {
                    stats.copyTotal += 1;
                    copies.push(item);
                    return;
                }
                queueUpload(item, false);
            } catch (error) {
                if (isAbort(error, hooks.signal)) {
                    return;
                }
                if (isFatalError(error)) {
                    noteFailure(file.relative, new FatalTransferError(errorMessage(error)));
                    return;
                }
                noteFailure(file.relative, error);
            }
        };

        const copyOne = async (item: PlannedItem, finalAttempt = false): Promise<void> => {
            if (fatal || hooks.signal.aborted) {
                return;
            }
            try {
                const cacheControl = noCacheFor(item.file.relative);
                await withRetry(`复制 ${item.file.relative}`, hooks.signal, hooks.log, () => runGated(
                    copyGate,
                    () => copyRemote(
                        copyClient!,
                        config.bucket.trim(),
                        item.sourceKey,
                        item.destKey,
                        hooks.signal,
                        cacheControl
                            ? {
                                cacheControl,
                                contentType: contentTypeOf(item.file.path),
                                metadataMd5: item.remoteMd5 ?? item.file.md5,
                            }
                            : undefined,
                    ),
                ), {
                    attempts: retryLimit("copy", false),
                    staleAttempts: retryLimit("copy", true),
                    stop: isMissingSource,
                });
                if (item.remoteMd5 && /^[a-f0-9]{32}$/.test(item.remoteMd5)) {
                    manifestMd5.set(item.file.relative, item.remoteMd5);
                }
                stats.copied += 1;
                stats.copyDone += 1;
                stats.bytes += item.file.size;
                stats.done += 1;
            } catch (error) {
                if (isAbort(error, hooks.signal)) {
                    return;
                }
                if (error instanceof FatalTransferError) {
                    noteFailure(item.file.relative, error);
                    return;
                }
                const failure = decideCopyFailure({
                    stale: isStaleConnection(error),
                    missingSource: isMissingSource(error),
                    finalAttempt,
                });
                if (failure === "retry-later") {
                    copyRetries.push(item);
                    hooks.log("warn", isStaleConnection(error)
                        ? `复制连接中断，稍后低并发重试 ${item.file.relative}`
                        : `复制失败，稍后低并发重试 ${item.file.relative}: ${errorMessage(error)}`);
                    return;
                }
                if (failure === "fail") {
                    noteFailure(item.file.relative, error);
                    return;
                }
                hooks.log("warn", `复制失败，改为上传 ${item.file.relative}: ${errorMessage(error)}`);
                stats.copyTotal = Math.max(stats.copyDone, stats.copyTotal - 1);
                queueUpload(item, true);
            } finally {
                maybePace();
                emitProgress();
            }
        };

        const uploadOne = async (item: PlannedItem, gate: AdaptiveGate, kind: "plain" | "zip"): Promise<void> => {
            if (fatal || hooks.signal.aborted) {
                return;
            }
            const { file, destKey } = item;
            try {
                const body = file.body ?? (file.size <= HASH_BUFFER_LIMIT ? await readBody(file) : null);
                await withRetry(`上传 ${file.relative}`, hooks.signal, hooks.log, () => runGated(
                    gate,
                    () => {
                        partialBytes.delete(file.relative);
                        return uploadLocal(
                            uploadClient!,
                            config.bucket.trim(),
                            destKey,
                            file,
                            file.md5,
                            body,
                            hooks.signal,
                            (loaded) => {
                                partialBytes.set(file.relative, Math.min(loaded, file.size));
                                emitProgress();
                            },
                        );
                    },
                ));
                partialBytes.delete(file.relative);
                stats.uploaded += 1;
                stats.bytes += file.size;
                if (kind === "zip") {
                    stats.zipDone += 1;
                } else {
                    stats.plainDone += 1;
                }
                stats.done += 1;
            } catch (error) {
                partialBytes.delete(file.relative);
                if (isAbort(error, hooks.signal)) {
                    return;
                }
                noteFailure(file.relative, error);
            } finally {
                maybePace();
                emitProgress();
            }
        };

        const stop = () => fatal !== null || hooks.signal.aborted;
        if (!reused) {
            let classified = 0;
            hooks.log("info", `开始对比 MD5，共 ${files.length} 个文件`);
            await runPool(IO_CONCURRENCY, files, async (file) => {
                await classifyOne(file);
                classified += 1;
                if (classified % LOG_EVERY === 0 || classified === files.length) {
                    hooks.log("info", `已对比 ${classified}/${files.length}，复制 ${stats.copyTotal}，非 zip ${stats.plainTotal}，zip ${stats.zipTotal}，跳过 ${stats.skipped}`);
                    reportPace();
                }
                emitProgress();
            }, stop);
            if (hooks.signal.aborted) {
                throw new DOMException("已取消", "AbortError");
            }
        }

        if (!fatal) {
            hooks.log("info", `开始复制 ${copies.length} 个文件`);
            await runPool(COPY_CONCURRENCY_MAX, copies, (item) => copyOne(item, false), stop);
        }
        if (hooks.signal.aborted) {
            throw new DOMException("已取消", "AbortError");
        }
        if (!fatal && copyRetries.length > 0) {
            copyGate.hold(COPY_CONCURRENCY_MIN);
            const again = copyRetries.splice(0, copyRetries.length);
            hooks.log("info", `以 ${COPY_CONCURRENCY_MIN} 并发重试 ${again.length} 个复制`);
            await runPool(COPY_CONCURRENCY_MIN, again, (item) => copyOne(item, true), stop);
        }
        if (hooks.signal.aborted) {
            throw new DOMException("已取消", "AbortError");
        }
        plainUploads.push(...plainFallbacks);
        if (!fatal) {
            hooks.log("info", `开始上传非 zip ${plainUploads.length} 个文件`);
            await runPool(PLAIN_CONCURRENCY_MAX, plainUploads, (item) => uploadOne(item, plainGate, "plain"), stop);
        }
        if (hooks.signal.aborted) {
            throw new DOMException("已取消", "AbortError");
        }
        zipUploads.push(...zipFallbacks);
        if (!fatal) {
            hooks.log("info", `开始上传 zip ${zipUploads.length} 个文件`);
            await runPool(ZIP_CONCURRENCY_MAX, zipUploads, (item) => uploadOne(item, zipGate, "zip"), stop);
        }

        if (hooks.signal.aborted) {
            throw new DOMException("已取消", "AbortError");
        }
        if (!fatal && stats.failed === 0) {
            const manifest = buildVersionInfo(
                files
                    .map((file) => ({ relative: file.relative, md5: manifestMd5.get(file.relative) ?? file.md5 }))
                    .filter((entry) => /^[a-f0-9]{32}$/.test(entry.md5)),
            );
            const versionBytes = Buffer.from(serializeVersionInfo(manifest), "utf8");
            // 写到临时目录，不往构建产物里塞文件（collectFiles 会跳过它，但没必要弄脏产物）
            const versionPath = path.join(os.tmpdir(), `web-upload-${process.pid}-${VERSION_INFO_FILE}`);
            await fs.promises.writeFile(versionPath, versionBytes);
            hooks.log("info", `已准备 ${VERSION_INFO_FILE}，共 ${manifest.length} 个条目`);
            const versionMd5 = createHash("md5").update(versionBytes).digest("hex");
            stats.total += 1;
            stats.bytesTotal += versionBytes.length;
            stats.plainTotal += 1;
            emitProgress(true);
            await uploadOne({
                file: {
                    path: versionPath,
                    relative: VERSION_INFO_FILE,
                    size: versionBytes.length,
                    md5: versionMd5,
                    body: versionBytes,
                },
                destKey: toObjectKey(currentPrefix, VERSION_INFO_FILE),
                sourceKey: "",
            }, plainGate, "plain");
            await fs.promises.rm(versionPath, { force: true }).catch(() => undefined);
        } else if (stats.failed > 0) {
            hooks.log(
                "warn",
                `有 ${stats.failed} 个文件没传成功，本次不写 ${VERSION_INFO_FILE}。清单只记录确认落在 S3 上的内容，否则下一版会把这些文件当成"已存在"跳过。`,
            );
        }

        stats.phase = "done";
        emitProgress(true);
        const seconds = Math.max((Date.now() - startedAt) / 1000, 0.001);
        const summary = fatal
            ? `上传中断: ${fatal.message}`
            : `完成: 上传 ${stats.uploaded}，复制 ${stats.copied}，跳过 ${stats.skipped}，失败 ${stats.failed}，${formatBytes(stats.bytes)}，${seconds.toFixed(1)}s`;
        hooks.log(stats.failed > 0 || fatal ? "warn" : "info", summary);
        if (stats.failed > 0) {
            const listed = failures.length < stats.failed ? `，日志保留前 ${failures.length} 条` : "";
            hooks.log("error", `失败 ${stats.failed} 个文件${listed}`);
        }
        const result = { ok: stats.failed === 0 && fatal === null, summary };
        // 无论成败都作废预检计划：下一次上传会重新扫一遍目标目录，
        // 把这次已经传完的文件认出来跳过，而不是照着旧计划重传
        cachedPlan = null;
        if (result.ok) {
            await writeDoneMarker(config, uploadClient, stats, hooks);
        }
        return result;
    } finally {
        copyClient?.destroy();
        uploadClient?.destroy();
    }
}

async function runPool<T>(
    limit: number,
    items: T[],
    worker: (item: T) => Promise<void>,
    shouldStop: () => boolean,
): Promise<void> {
    if (items.length === 0) {
        return;
    }
    let cursor = 0;
    const lanes = Math.min(limit, items.length);
    await Promise.all(Array.from({ length: lanes }, async () => {
        for (;;) {
            if (shouldStop()) {
                return;
            }
            const index = cursor;
            cursor += 1;
            const item = items[index];
            if (!item) {
                return;
            }
            await worker(item);
        }
    }));
}

/** 仅供本地自测：验证「重新构建后旧计划必然作废」与「续传能认出已传文件」 */
export const __internals = { planKey, artifactFingerprint, loadRemote, listCurrentSnapshot };
