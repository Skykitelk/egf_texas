"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.resolveCredential = resolveCredential;
exports.isCredentialPlaceholder = isCredentialPlaceholder;
const fs_1 = require("fs");
const os_1 = __importDefault(require("os"));
const path_1 = __importDefault(require("path"));
const profileCache = new Map();
function readAwsProfile(name) {
    if (profileCache.has(name)) {
        return profileCache.get(name) ?? null;
    }
    let result = null;
    try {
        const file = path_1.default.join(os_1.default.homedir(), ".aws", "credentials");
        const text = (0, fs_1.readFileSync)(file, "utf8");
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
            }
            else if (key === "aws_secret_access_key") {
                secret = value;
            }
        }
        if (!result && current === name && id && secret) {
            result = { accessKeyId: id, secretAccessKey: secret };
        }
    }
    catch {
        result = null;
    }
    profileCache.set(name, result);
    return result;
}
function resolveCredential(raw, kind) {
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
function isCredentialPlaceholder(raw) {
    const value = String(raw ?? "").trim();
    return value.startsWith("env:") || value.startsWith("awsprofile:");
}
