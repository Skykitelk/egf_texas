import { readFileSync } from "fs";
import os from "os";
import path from "path";

/**
 * 凭据解析：配置文件里可以写真实值，也可以写占位符。
 *
 * 支持三种形式（按优先级）：
 *   1. env:NAME           → 读 process.env.NAME
 *   2. awsprofile:NAME    → 读 `~/.aws/credentials` 里 [NAME] 段
 *   3. awsprofile:        → 读 `~/.aws/credentials` 里 [default] 段
 *   4. 其他                → 原样返回（兼容老配置里的明文）
 *
 * 只在"用"的时候解析，不写回配置文件：
 * 配置里永远保留占位符，密钥不会因为一次保存被落盘成明文。
 */
export type CredentialKind = "id" | "secret";

interface AwCredentials {
    accessKeyId: string;
    secretAccessKey: string;
}

const profileCache = new Map<string, AwCredentials | null>();

function readAwsProfile(name: string): AwCredentials | null {
    if (profileCache.has(name)) {
        return profileCache.get(name) ?? null;
    }
    let result: AwCredentials | null = null;
    try {
        const file = path.join(os.homedir(), ".aws", "credentials");
        const text = readFileSync(file, "utf8");
        let current = "";
        let id = "";
        let secret = "";
        for (const line of text.split(/\r?\n/)) {
            const trimmed = line.trim();
            if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith(";")) {
                continue;
            }
            const section = /^\[(.+)\]$/.exec(trimmed);
            if (section) {
                if (current === name && id && secret) {
                    result = { accessKeyId: id, secretAccessKey: secret };
                    break;
                }
                current = section[1].trim();
                id = "";
                secret = "";
                continue;
            }
            const eq = trimmed.indexOf("=");
            if (eq <= 0) {
                continue;
            }
            const key = trimmed.slice(0, eq).trim().toLowerCase();
            const value = trimmed.slice(eq + 1).trim();
            if (key === "aws_access_key_id") {
                id = value;
            } else if (key === "aws_secret_access_key") {
                secret = value;
            }
        }
        if (!result && current === name && id && secret) {
            result = { accessKeyId: id, secretAccessKey: secret };
        }
    } catch {
        result = null;
    }
    profileCache.set(name, result);
    return result;
}

export function resolveCredential(raw: string, kind: CredentialKind): string {
    const value = String(raw ?? "").trim();
    if (!value) {
        return "";
    }
    if (value.startsWith("env:")) {
        const name = value.slice(4).trim();
        return name ? String(process.env[name] ?? "").trim() : "";
    }
    if (value.startsWith("awsprofile:")) {
        const name = value.slice("awsprofile:".length).trim() || "default";
        const profile = readAwsProfile(name);
        if (!profile) {
            return "";
        }
        return kind === "id" ? profile.accessKeyId : profile.secretAccessKey;
    }
    return value;
}

/** 配置里是否使用了占位符（用于面板提示，不暴露真值） */
export function isCredentialPlaceholder(raw: string): boolean {
    const value = String(raw ?? "").trim();
    return value.startsWith("env:") || value.startsWith("awsprofile:");
}