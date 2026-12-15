"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.INVALIDATION_PATHS = void 0;
exports.buildInvalidationPaths = buildInvalidationPaths;
exports.invalidateIndexFiles = invalidateIndexFiles;
const crypto_1 = require("crypto");
const https_1 = __importDefault(require("https"));
const signature_v4_1 = require("@smithy/signature-v4");
const credentials_1 = require("../shared/credentials");
/**
 * 与 SigV4 兼容的 SHA256/HMAC 实现，直接借用 Node 的 crypto，
 * 避免为一次 CloudFront 调用再引入 @aws-crypto/sha256-js。
 */
class Sha256 {
    constructor(secret) {
        this.hash = secret ? (0, crypto_1.createHmac)("sha256", Buffer.from(secret)) : (0, crypto_1.createHash)("sha256");
    }
    update(data) {
        this.hash.update(data);
        return this;
    }
    async digest() {
        return new Uint8Array(this.hash.digest());
    }
    async reset() {
        // 一次性使用，无需复位
    }
}
/** 部署后必须失效的索引类文件：它们没有内容 hash，缓存住就会一直指向旧版本 */
const INDEX_FILES = ["index.html", "bz-publish.json", "sw.js", "manifest.webmanifest"];
/**
 * 固定名资源：名字里没有内容 hash，但内容会变。
 *
 * 危险点：CloudFront 的 Managed-CachingOptimized 策略是 `QueryStringsConfig: none`，
 * 也就是说运行时拼的 `?bzmd5=xxx` 只对 SW / 浏览器的缓存键有效，**边缘根本不区分**。
 * 于是「换了一张图」在边缘上最长要等 Default TTL（86400s）才会更新，
 * 而且只失效 4 个入口文件永远漏掉它们。
 *
 * 这里用通配符一次性覆盖：每条 invalidation 支持路径末尾的 `*`。
 *
 * `lib/*`：插件的 9 个运行时文件自带内容 hash（换内容换 URL，按理不该失效），
 * 但 `build-templates/web-mobile/lib/` 会被 Cocos 原样拷进产物，用户可以往里放
 * 任意固定名文件（例如 mini-game-sdk.js，走 dsbridge 的可变 SDK）。
 * 这类文件名字不变、内容会变，且 SW 回源用的是原始 URL（不带 ?bzmd5=），
 * 边缘不失效就会把旧内容写进新 key，等于"判定已更新、存的还是旧的"。
 * 通配失效的代价只是多一条路径，换来这类文件立刻生效。
 */
const FIXED_NAME_PATHS = ["img/*", "lib/*", "src/effect.bin"];
/**
 * 失效路径要跟着实际访问路径走：
 * - 站点以版本前缀访问（/app2/h5/v48/index.html）→ 失效带前缀的路径；
 * - 壳/落地页若映射到域名根 → 同时失效根路径。
 * 只失效根路径会打空炮，只失效前缀路径则会漏掉根入口。
 */
function buildInvalidationPaths(prefix, extraPaths) {
    const clean = (prefix || "").trim().replace(/^\/+|\/+$/g, "");
    const seen = new Set();
    const paths = [];
    const push = (item) => {
        if (!seen.has(item)) {
            seen.add(item);
            paths.push(item);
        }
    };
    if (clean) {
        for (const file of INDEX_FILES) {
            push(`/${clean}/${file}`);
        }
        for (const item of FIXED_NAME_PATHS) {
            push(`/${clean}/${item}`);
        }
    }
    for (const file of INDEX_FILES) {
        push(`/${file}`);
    }
    for (const item of FIXED_NAME_PATHS) {
        push(`/${item}`);
    }
    for (const item of extraPaths || []) {
        const trimmed = item.trim();
        if (trimmed) {
            push(trimmed.startsWith("/") ? trimmed : `/${trimmed}`);
        }
    }
    return paths;
}
exports.INVALIDATION_PATHS = buildInvalidationPaths();
function escapeXml(value) {
    return value
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&apos;");
}
function buildBody(paths) {
    const items = paths.map((item) => `<Path>${escapeXml(item)}</Path>`).join("");
    const callerReference = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    return ('<?xml version="1.0" encoding="UTF-8"?>' +
        '<InvalidationBatch xmlns="http://cloudfront.amazonaws.com/doc/2020-05-31/">' +
        `<Paths><Quantity>${paths.length}</Quantity><Items>${items}</Items></Paths>` +
        `<CallerReference>${callerReference}</CallerReference>` +
        "</InvalidationBatch>");
}
async function postInvalidation(config, body, signal) {
    const host = "cloudfront.amazonaws.com";
    const path = `/2020-05-31/distribution/${config.distributionId.trim()}/invalidation`;
    const signer = new signature_v4_1.SignatureV4({
        credentials: {
            accessKeyId: (0, credentials_1.resolveCredential)(config.accessKeyId, "id"),
            secretAccessKey: (0, credentials_1.resolveCredential)(config.secretAccessKey, "secret"),
        },
        // CloudFront 是全局服务，SigV4 固定用 us-east-1
        region: "us-east-1",
        service: "cloudfront",
        sha256: Sha256,
    });
    const signed = await signer.sign({
        method: "POST",
        protocol: "https:",
        hostname: host,
        path,
        headers: {
            host,
            "content-type": "text/xml; charset=utf-8",
        },
        body,
    });
    return new Promise((resolve) => {
        const request = https_1.default.request({
            method: "POST",
            host,
            path,
            headers: signed.headers,
            timeout: 25000,
        }, (response) => {
            const chunks = [];
            response.on("data", (chunk) => chunks.push(chunk));
            response.on("end", () => {
                const status = response.statusCode ?? 0;
                const text = Buffer.concat(chunks).toString("utf8");
                if (status === 201 || status === 200) {
                    const id = /<Id>([^<]+)<\/Id>/.exec(text)?.[1] ?? "";
                    resolve({ ok: true, status, message: id ? `invalidation ${id}` : "已提交失效" });
                    return;
                }
                const code = /<Code>([^<]+)<\/Code>/.exec(text)?.[1] ?? "";
                const message = /<Message>([^<]+)<\/Message>/.exec(text)?.[1] ?? text.slice(0, 200);
                resolve({ ok: false, status, message: `${code || "HTTP " + status} ${message}`.trim() });
            });
        });
        const abort = () => {
            request.destroy(new Error("已取消"));
        };
        if (signal.aborted) {
            abort();
            resolve({ ok: false, status: 0, message: "已取消" });
            return;
        }
        signal.addEventListener("abort", abort, { once: true });
        request.on("timeout", () => {
            request.destroy(new Error("CloudFront 请求超时"));
        });
        request.on("error", (error) => {
            resolve({ ok: false, status: 0, message: error.message });
        });
        request.end(body);
    });
}
/**
 * 切完 OriginPath、等 CloudFront 部署完成后，刷新索引类文件与固定名路径。
 * 失败不阻断发布（非致命），但会打 warn 日志提示手动失效。
 */
async function invalidateIndexFiles(config, log, signal, prefix, extraPaths) {
    const distributionId = config.distributionId.trim();
    if (!distributionId) {
        log("info", "未配置 CloudFront Distribution ID，跳过缓存失效");
        return { ok: false, status: 0, message: "未配置 distributionId" };
    }
    const paths = buildInvalidationPaths(prefix || config.currentPrefix, extraPaths);
    log("info", `刷新 CloudFront: ${paths.join(", ")}`);
    try {
        const result = await postInvalidation(config, buildBody(paths), signal);
        if (result.ok) {
            log("info", `CloudFront 失效已提交（${result.message}），通常 10~60 秒生效`);
        }
        else {
            log("warn", `CloudFront 失效失败（${result.message}），请手动刷新 ${paths.join(", ")}`);
        }
        return result;
    }
    catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        log("warn", `CloudFront 失效失败（${message}），请手动刷新`);
        return { ok: false, status: 0, message };
    }
}
