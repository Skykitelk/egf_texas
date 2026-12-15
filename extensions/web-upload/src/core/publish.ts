import { createHash, createHmac } from "crypto";
import https from "https";
import { readFileSync } from "fs";
import { join } from "path";
import { HeadObjectCommand, GetObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { SignatureV4 } from "@smithy/signature-v4";
import type { AppConfig, LiveInfo, LogLevel } from "../shared/types";
import { resolveCredential } from "../shared/credentials";
import { invalidateIndexFiles } from "./invalidate";

/**
 * 发布：把「切 OriginPath → 等 Deployed → 失效」串成一个动作。
 *
 * 为什么必须由工具来做：这三步有严格先后顺序，手工点控制台最常犯的错是
 * 「切完立刻失效」—— 此时边缘还没拿到新配置，失效完成后旧 index.html 又会被
 * 重新填回缓存，结果就是"发了版但用户还是旧页面"。
 *
 * 安全性上做了三件事：
 * 1. 先校验远端对象：{currentPrefix}/bz-publish.json 的批号必须和本地一致，
 *    挡掉"只传了一半就发布"；
 * 2. 只改 Origin 的 OriginPath 一个字段，其余配置原样回写（带 If-Match 防并发覆盖）；
 * 3. 改完立刻回读确认，再等 Deployed，最后才失效。
 */

/** 与 SigV4 兼容的 SHA256/HMAC：借 Node 的 crypto，不再引入 @aws-crypto/sha256-js */
class Sha256 {
    private hash: ReturnType<typeof createHash> | ReturnType<typeof createHmac>;

    constructor(secret?: string | Uint8Array) {
        this.hash = secret ? createHmac("sha256", Buffer.from(secret as Uint8Array)) : createHash("sha256");
    }

    update(data: Uint8Array | string): this {
        this.hash.update(data as never);
        return this;
    }

    async digest(): Promise<Uint8Array> {
        return new Uint8Array(this.hash.digest());
    }

    async reset(): Promise<void> {
        // 一次性使用
    }
}

const CF_HOST = "cloudfront.amazonaws.com";
const CF_API = "2020-05-31";
const POLL_INTERVAL_MS = 10_000;
const DEPLOY_TIMEOUT_MS = 20 * 60 * 1000;
/** Deployed 之后发现 OriginPath 不对，最多再复查几次（防止读到刚好在切换瞬间的旧配置） */
const DEPLOY_CONFIRM_TRIES = 3;

export interface PublishHooks {
    signal: AbortSignal;
    log: (level: LogLevel, message: string) => void;
    /** 进度回调：stage 是 verify / switch / deploy / invalidate / done */
    onStage?: (stage: string, detail: string, percent: number) => void;
}

export interface PublishResult {
    ok: boolean;
    message: string;
    originPath?: string;
    invalidation?: string;
    /**
     * 半完成：分发已经切到新目录、也部署完成，但入口文件缓存没刷成功。
     * 这一版对没有缓存的访客已经生效，对拿着旧 index.html 的玩家未必。
     * 不能当成完整发布：面板要留在「可再点一次发布」的状态，也不推进前版本。
     */
    partial?: boolean;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
        if (signal.aborted) {
            reject(new Error("已取消"));
            return;
        }
        const timer = setTimeout(() => {
            signal.removeEventListener("abort", onAbort);
            resolve();
        }, ms);
        const onAbort = () => {
            clearTimeout(timer);
            reject(new Error("已取消"));
        };
        signal.addEventListener("abort", onAbort, { once: true });
    });
}

function normalizePrefix(value: string): string {
    return (value || "").trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
}

function escapeRe(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

interface CfConfig {
    xml: string;
    etag: string;
    originId: string;
    originPath: string;
    originCount: number;
}

async function cfRequest(
    config: AppConfig,
    method: "GET" | "PUT",
    path: string,
    payload: string | null,
    extraHeaders: Record<string, string>,
    signal: AbortSignal,
): Promise<{ status: number; etag: string; body: string }> {
    const signer = new SignatureV4({
        credentials: {
            accessKeyId: resolveCredential(config.accessKeyId, "id"),
            secretAccessKey: resolveCredential(config.secretAccessKey, "secret"),
        },
        region: "us-east-1",
        service: "cloudfront",
        sha256: Sha256 as never,
    });

    const headers: Record<string, string> = { host: CF_HOST };
    if (payload !== null) {
        headers["content-type"] = "text/xml; charset=utf-8";
    }
    const signed = await signer.sign({
        method,
        protocol: "https:",
        hostname: CF_HOST,
        path,
        headers,
        body: payload === null ? undefined : payload,
    });

    return new Promise((resolve, reject) => {
        const request = https.request(
            {
                method,
                host: CF_HOST,
                path,
                headers: { ...(signed.headers as Record<string, string>), ...extraHeaders },
                timeout: 30_000,
            },
            (response) => {
                const chunks: Buffer[] = [];
                response.on("data", (chunk: Buffer) => chunks.push(chunk));
                response.on("end", () => {
                    resolve({
                        status: response.statusCode ?? 0,
                        etag: String(response.headers.etag || ""),
                        body: Buffer.concat(chunks).toString("utf8"),
                    });
                });
            },
        );
        const onAbort = () => request.destroy(new Error("已取消"));
        if (signal.aborted) {
            onAbort();
            reject(new Error("已取消"));
            return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
        request.on("timeout", () => request.destroy(new Error("CloudFront 请求超时")));
        request.on("error", (error: Error) => reject(error));
        request.end(payload === null ? undefined : payload);
    });
}

function xmlError(status: number, body: string): string {
    const code = /<Code>([^<]+)<\/Code>/.exec(body)?.[1] ?? "";
    const message = /<Message>([^<]+)<\/Message>/.exec(body)?.[1] ?? body.slice(0, 200);
    return `${code || "HTTP " + status} ${message}`.trim();
}

/** 读 distribution config，并解析出 origin（本项目只有 1 个 S3 origin） */
async function readConfig(config: AppConfig, signal: AbortSignal): Promise<CfConfig> {
    const distId = config.distributionId.trim();
    const res = await cfRequest(config, "GET", `/${CF_API}/distribution/${distId}/config`, null, {}, signal);
    if (res.status !== 200) {
        throw new Error(`读取分发配置失败：${xmlError(res.status, res.body)}`);
    }
    if (!res.etag) {
        // 没有 ETag 就无法做并发保护，宁可停下也不要盲目覆盖线上配置
        throw new Error("分发配置响应里没有 ETag，为避免覆盖并发修改已中止");
    }
    const ids = [...res.body.matchAll(/<Origin>(?:(?!<\/Origin>)[\s\S])*?<Id>([^<]+)<\/Id>/g)].map((m) => m[1]);
    if (!ids.length) {
        throw new Error("分发配置里没有找到 Origin");
    }
    if (ids.length > 1) {
        throw new Error(`分发里有 ${ids.length} 个 Origin，无法判断该切哪个，请手动处理`);
    }
    const originMatch = new RegExp(
        "<Origin>(?:(?!</Origin>)[\\s\\S])*?<Id>" + escapeRe(ids[0]) + "</Id>(?:(?!</Origin>)[\\s\\S])*?</Origin>",
    ).exec(res.body);
    const block = originMatch ? originMatch[0] : "";
    const originPath = (/<OriginPath>([\s\S]*?)<\/OriginPath>/.exec(block) || [])[1] || "";
    return {
        xml: res.body,
        etag: res.etag,
        originId: ids[0],
        originPath,
        originCount: ids.length,
    };
}

/** 只改目标 Origin 里的 OriginPath，其余字节原样保留 */
function patchOriginPath(xml: string, originId: string, want: string): { xml: string; changed: boolean } {
    const originRe = new RegExp(
        "<Origin>(?:(?!</Origin>)[\\s\\S])*?<Id>" + escapeRe(originId) + "</Id>(?:(?!</Origin>)[\\s\\S])*?</Origin>",
    );
    const found = originRe.exec(xml);
    if (!found) {
        throw new Error(`配置里找不到 Origin ${originId}，已放弃修改`);
    }
    const block = found[0];
    let next: string;
    if (/<OriginPath>[\s\S]*?<\/OriginPath>/.test(block)) {
        next = block.replace(/<OriginPath>[\s\S]*?<\/OriginPath>/, `<OriginPath>${want}</OriginPath>`);
    } else {
        // 按 CloudFront schema：OriginPath 紧跟 DomainName
        next = block.replace(/(<DomainName>[\s\S]*?<\/DomainName>)/, `$1<OriginPath>${want}</OriginPath>`);
    }
    if (next === block) {
        return { xml, changed: false };
    }
    return { xml: xml.slice(0, found.index) + next + xml.slice(found.index + block.length), changed: true };
}

async function readDistributionStatus(
    config: AppConfig,
    signal: AbortSignal,
): Promise<{ status: string; originPath: string }> {
    const distId = config.distributionId.trim();
    const res = await cfRequest(config, "GET", `/${CF_API}/distribution/${distId}`, null, {}, signal);
    if (res.status !== 200) {
        throw new Error(`查询分发状态失败：${xmlError(res.status, res.body)}`);
    }
    const status = (/<Status>([^<]+)<\/Status>/.exec(res.body) || [])[1] || "Unknown";
    const originPath = (/<OriginPath>([\s\S]*?)<\/OriginPath>/.exec(res.body) || [])[1] || "";
    return { status, originPath };
}

/** 读本地构建产物里的批号，用来和远端比对 */
function localPublishVersion(localDir: string): string {
    try {
        const raw = readFileSync(join(localDir, "bz-publish.json"), "utf8");
        const parsed = JSON.parse(raw) as { v?: string };
        return String(parsed.v || "");
    } catch {
        return "";
    }
}

function s3Client(config: AppConfig): S3Client {
    return new S3Client({
        region: config.region.trim(),
        credentials: {
            accessKeyId: resolveCredential(config.accessKeyId, "id"),
            secretAccessKey: resolveCredential(config.secretAccessKey, "secret"),
        },
        requestChecksumCalculation: "WHEN_REQUIRED",
        responseChecksumValidation: "WHEN_REQUIRED",
        maxAttempts: 2,
    });
}

/**
 * 发布前校验：远端 `currentPrefix` 下的产物必须是"这一版、而且完整"。
 *
 * 这一步是整套门禁里最关键的一环 —— 面板上的"上传完成"只是一个内存状态，
 * 编辑器重启、面板重开、甚至点到别人的配置，都可能让状态和实际情况脱节。
 * 只有真去 S3 读一遍，才能确认切过去之后用户拿到的是完整的新版本。
 */
async function verifyRemote(
    config: AppConfig,
    hooks: PublishHooks,
): Promise<{ ok: boolean; message: string }> {
    const prefix = normalizePrefix(config.currentPrefix);
    const localV = localPublishVersion(config.localDir);
    if (!localV) {
        return { ok: false, message: `本地 ${config.localDir}/bz-publish.json 读不到批号，无法校验` };
    }
    const client = s3Client(config);
    try {
    // 第一优先：完成标记。它由上传任务在所有文件成功后写入，是"这一版真传完了"的最强证据
    try {
        const marker = await client.send(
            new GetObjectCommand({ Bucket: config.bucket.trim(), Key: `${prefix}/.web-upload-done.json` }),
            { abortSignal: hooks.signal },
        );
        const parsed = JSON.parse((await marker.Body?.transformToString()) || "{}") as {
            v?: string;
            files?: number;
            at?: string;
        };
        const remoteV = String(parsed.v || "");
        if (remoteV !== localV) {
            return {
                ok: false,
                message: `远端完成标记是 ${remoteV || "(空)"}，本地是 ${localV}，说明这一版还没传完`,
            };
        }
        hooks.log(
            "info",
            `远端完成标记校验通过：${prefix} 批号 ${remoteV}，共 ${parsed.files ?? "?"} 个文件（${parsed.at || "时间未知"}）`,
        );
        return { ok: true, message: remoteV };
    } catch (error) {
        const status = (error as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode;
        if (status !== 404) {
            const message = error instanceof Error ? error.message : String(error);
            return { ok: false, message: `读取远端完成标记失败（HTTP ${status ?? "?"} ${message}）` };
        }
        // 老版本上传不会写标记：退回到入口文件校验，不让历史目录卡住
        hooks.log("warn", `远端没有完成标记（${prefix}），改用入口文件校验`);
    }

    try {
        const head = await client.send(
            new HeadObjectCommand({ Bucket: config.bucket.trim(), Key: `${prefix}/index.html` }),
            { abortSignal: hooks.signal },
        );
        if (!head.ContentLength) {
            return { ok: false, message: `远端 ${prefix}/index.html 是空文件` };
        }
    } catch (error) {
        const status = (error as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode;
        const message = error instanceof Error ? error.message : String(error);
        return {
            ok: false,
            message:
                status === 404
                    ? `远端 ${prefix}/index.html 不存在，这一版还没传上去`
                    : `远端 ${prefix}/index.html 读不到（HTTP ${status ?? "?"} ${message}）`,
        };
    }
    try {
        const object = await client.send(
            new GetObjectCommand({ Bucket: config.bucket.trim(), Key: `${prefix}/bz-publish.json` }),
            { abortSignal: hooks.signal },
        );
        const text = await object.Body?.transformToString();
        const remoteV = String((JSON.parse(text || "{}") as { v?: string }).v || "");
        if (!remoteV) {
            return { ok: false, message: `远端 ${prefix}/bz-publish.json 里没有批号` };
        }
        if (remoteV !== localV) {
            return {
                ok: false,
                message: `远端批号 ${remoteV} 与本地 ${localV} 不一致，先把这一版传完再发布`,
            };
        }
        hooks.log("info", `远端产物校验通过：${prefix} 批号 ${remoteV}`);
        return { ok: true, message: remoteV };
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return { ok: false, message: `读取远端 bz-publish.json 失败（${message}）` };
    }
    } finally {
        // 任何提前 return 都要销毁，否则每点一次发布就漏一个连接池
        client.destroy();
    }
}

async function waitDeployed(
    config: AppConfig,
    hooks: PublishHooks,
    wantPath: string,
): Promise<void> {
    const startedAt = Date.now();
    let lastStatus = "";
    let mismatchTries = 0;
    for (;;) {
        if (hooks.signal.aborted) {
            throw new Error("已取消（分发配置已提交，请到控制台确认最终状态）");
        }
        const info = await readDistributionStatus(config, hooks.signal);
        const waited = Math.round((Date.now() - startedAt) / 1000);
        if (info.status !== lastStatus) {
            lastStatus = info.status;
            hooks.log("info", `分发状态：${info.status}（已等待 ${waited}s，OriginPath=${info.originPath || "(空)"}）`);
        }
        // InProgress 时读到的是上一份已生效的部署配置，此时必然是旧前缀，
        // 在那时抛错会造成"配置其实改成功了，面板却报失败"——比真失败更误导人。
        // 所以只在「已部署」这个终态才比对。
        if (info.status === "Deployed") {
            const got = normalizePrefix(info.originPath);
            if (got === wantPath) {
                hooks.onStage?.("deploy", `等待 CloudFront 部署完成（${info.status} ${waited}s）`, 60);
                return;
            }
            // 空 OriginPath 不是"读不到"，它本身就是合法值（= 根目录）。
            // 以前这里用 `info.originPath &&` 短路，读到空值时既不比对也不报错，直接当成功 ——
            // 首次发布（原本指向根目录）或者回读被打断时，会把"其实还没切过去"报成发布成功。
            mismatchTries += 1;
            if (mismatchTries >= DEPLOY_CONFIRM_TRIES) {
                throw new Error(
                    `分发已部署完成，但回读的 OriginPath 是 ${info.originPath || "(空/根目录)"}，与预期 /${wantPath} 不一致。` +
                        `配置可能尚未生效，请到 CloudFront 控制台确认后再手动失效`,
                );
            }
            hooks.log(
                "warn",
                `分发状态 Deployed 但 OriginPath 回读为 ${info.originPath || "(空/根目录)"}，` +
                    `${Math.round(POLL_INTERVAL_MS / 1000)}s 后复查（${mismatchTries}/${DEPLOY_CONFIRM_TRIES}）`,
            );
            await sleep(POLL_INTERVAL_MS, hooks.signal);
            continue;
        }
        hooks.onStage?.("deploy", `等待 CloudFront 部署完成（${info.status} ${waited}s）`, 60);
        if (Date.now() - startedAt > DEPLOY_TIMEOUT_MS) {
            throw new Error("等待部署超时（20 分钟），请到控制台确认状态后再手动失效");
        }
        await sleep(POLL_INTERVAL_MS, hooks.signal);
    }
}

/** 仅供本地自测：验证只替换 OriginPath、不破坏其他字节 */
export const __internals = { patchOriginPath, normalizePrefix, readConfig, verifyRemote };

/**
 * 查询「当前线上」：CloudFront 现在指向哪个目录、那个目录里是哪一版。
 *
 * 只读，不动任何东西。设计原则是「能读多少读多少」：
 * CloudFront 读不到就直接报错返回；分支能查到但 bz-publish.json 缺失（比如传了一半），
 * 也照样把目录和状态显示出来，只把批号留空——这种半成品状态恰恰是最需要看见的。
 */
export async function queryLive(config: AppConfig, hooks: PublishHooks): Promise<LiveInfo> {
    const distributionId = (config.distributionId || "").trim();
    const localVersion = localPublishVersion(config.localDir);
    const current = normalizePrefix(config.currentPrefix);
    const base: LiveInfo = {
        ok: false,
        message: "",
        distributionId,
        distributionStatus: "",
        originPath: "",
        prefix: "",
        publishVersion: "",
        builtAt: "",
        engineVersion: "",
        runtimeVersion: "",
        bundleCount: 0,
        initBundles: [],
        looseFiles: false,
        doneVersion: "",
        doneFiles: 0,
        doneAt: "",
        matchesCurrent: false,
        matchesLocalBuild: false,
        localVersion,
    };
    if (!distributionId) {
        return { ...base, message: "未配置 CloudFront Distribution ID" };
    }

    const status = await readDistributionStatus(config, hooks.signal);
    const prefix = normalizePrefix(status.originPath);
    if (!prefix) {
        return {
            ...base,
            ok: true,
            distributionStatus: status.status,
            message: "线上指向 S3 根目录（OriginPath 为空），还没切到任何版本目录",
        };
    }

    const result: LiveInfo = {
        ...base,
        ok: true,
        distributionStatus: status.status,
        originPath: status.originPath,
        prefix,
        matchesCurrent: !!current && prefix === current,
    };

    const client = s3Client(config);
    try {
        try {
            const object = await client.send(
                new GetObjectCommand({ Bucket: config.bucket.trim(), Key: `${prefix}/bz-publish.json` }),
                { abortSignal: hooks.signal },
            );
            const parsed = JSON.parse((await object.Body?.transformToString()) || "{}") as {
                v?: string;
                builtAt?: number;
                engineVersion?: string;
                runtimeVersion?: string;
                allBundles?: Record<string, string>;
                initBundles?: string[];
                looseFiles?: boolean;
            };
            result.publishVersion = String(parsed.v || "");
            result.builtAt = parsed.builtAt ? new Date(Number(parsed.builtAt)).toISOString() : "";
            result.engineVersion = String(parsed.engineVersion || "");
            result.runtimeVersion = String(parsed.runtimeVersion || "");
            result.bundleCount = Object.keys(parsed.allBundles || {}).length;
            result.initBundles = Array.isArray(parsed.initBundles) ? parsed.initBundles : [];
            result.looseFiles = !!parsed.looseFiles;
        } catch (error) {
            const httpStatus = (error as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode;
            result.message =
                httpStatus === 404
                    ? `线上目录 ${prefix} 里没有 bz-publish.json，这一版可能只传了一半`
                    : `读取线上 bz-publish.json 失败：${error instanceof Error ? error.message : String(error)}`;
        }
        try {
            const marker = await client.send(
                new GetObjectCommand({ Bucket: config.bucket.trim(), Key: `${prefix}/.web-upload-done.json` }),
                { abortSignal: hooks.signal },
            );
            const parsed = JSON.parse((await marker.Body?.transformToString()) || "{}") as {
                v?: string;
                files?: number;
                at?: string;
            };
            result.doneVersion = String(parsed.v || "");
            result.doneFiles = Number(parsed.files || 0);
            result.doneAt = String(parsed.at || "");
        } catch {
            // 早期上传不写完成标记，缺它不是错误
        }
    } finally {
        client.destroy();
    }

    result.matchesLocalBuild = !!result.publishVersion && result.publishVersion === localVersion;
    if (!result.message) {
        result.message = result.matchesCurrent ? "线上就是现版本目录" : `线上是 ${prefix}`;
    }
    return result;
}

export async function publishRelease(config: AppConfig, hooks: PublishHooks): Promise<PublishResult> {
    const distId = (config.distributionId || "").trim();
    const current = normalizePrefix(config.currentPrefix);
    const previous = normalizePrefix(config.previousPrefix);
    if (!distId) {
        return { ok: false, message: "未配置 CloudFront Distribution ID" };
    }
    if (!current) {
        return { ok: false, message: "未填写现版本目录" };
    }
    if (previous && previous === current) {
        return { ok: false, message: `前版本与现版本都是 ${current}，请先把现版本改成新目录` };
    }

    hooks.onStage?.("verify", "校验远端产物", 5);
    const verified = await verifyRemote(config, hooks);
    if (!verified.ok) {
        return { ok: false, message: verified.message };
    }

    hooks.onStage?.("switch", "读取分发配置", 15);
    const before = await readConfig(config, hooks.signal);
    const live = normalizePrefix(before.originPath);
    hooks.log(
        "info",
        `当前 Origin ${before.originId} 的 OriginPath = ${before.originPath || "(空)"}，目标 /${current}`,
    );
    if (previous && live && live !== previous && live !== current) {
        hooks.log(
            "warn",
            `远端当前指向 /${live}，配置里写的前版本是 /${previous}。这次会从 /${live} 直接切到 /${current}，中间版本不会再上线，确认是这个意思再继续。`,
        );
    }

    if (live === current) {
        hooks.log("info", "OriginPath 已经是目标值，跳过切换");
    } else {
        const patched = patchOriginPath(before.xml, before.originId, `/${current}`);
        if (!patched.changed) {
            return { ok: false, message: "分发配置没有被修改（OriginPath 写入失败），已放弃" };
        }
        hooks.onStage?.("switch", "提交分发配置", 30);
        const put = await cfRequest(
            config,
            "PUT",
            `/${CF_API}/distribution/${distId}/config`,
            patched.xml,
            { "if-match": before.etag },
            hooks.signal,
        );
        if (put.status !== 200) {
            return { ok: false, message: `提交分发配置失败：${xmlError(put.status, put.body)}` };
        }
        hooks.log("info", `分发配置已提交，OriginPath → /${current}`);
    }

    hooks.onStage?.("deploy", "等待 CloudFront 部署完成", 50);
    await waitDeployed(config, hooks, current);
    hooks.log("info", "分发已部署完成（Deployed）");

    hooks.onStage?.("invalidate", "刷新入口文件缓存", 80);
    const invalidation = await invalidateIndexFiles(
        config,
        hooks.log,
        hooks.signal,
        current,
    );

    hooks.onStage?.("done", "发布完成", 100);
    if (!invalidation.ok) {
        return {
            ok: true,
            partial: true,
            message: `已切到 /${current} 并部署完成，但入口缓存没刷成功（${invalidation.message}）。再点一次「发布」可补失效，不会重复切换`,
            originPath: `/${current}`,
        };
    }
    return {
        ok: true,
        message: `已切到 /${current}，分发已部署，失效已提交（${invalidation.message}）`,
        originPath: `/${current}`,
        invalidation: invalidation.message,
    };
}

/** 只做失效（面板上保留一个独立入口，发布失败后可单独补） */
export async function invalidateOnly(
    config: AppConfig,
    hooks: PublishHooks,
): Promise<PublishResult> {
    const current = normalizePrefix(config.currentPrefix);
    const result = await invalidateIndexFiles(config, hooks.log, hooks.signal, current);
    return {
        ok: result.ok,
        message: result.ok ? `失效已提交（${result.message}）` : `失效失败（${result.message}）`,
    };
}