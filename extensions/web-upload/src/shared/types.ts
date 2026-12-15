export interface AppConfig {
    accessKeyId: string;
    secretAccessKey: string;
    region: string;
    bucket: string;
    distributionId: string;
    localDir: string;
    previousPrefix: string;
    currentPrefix: string;
}

export interface ProgressPayload {
    phase: "scan" | "list" | "transfer" | "done";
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
    bytesPerSecond: number;
    elapsedMs: number;
}

export type LogLevel = "info" | "warn" | "error";

/**
 * 「当前线上」查询结果。
 * 全部字段都是能读就读、读不到留空，任何一项失败都不影响其它项——
 * 目的是让人一眼看出 CloudFront 现在在服务哪个目录、那个目录里是哪一版。
 */
export interface LiveInfo {
    ok: boolean;
    message: string;
    distributionId: string;
    /** Deployed / InProgress 等 */
    distributionStatus: string;
    /** CloudFront 当前指向的目录，带前导斜杠；空表示 S3 根 */
    originPath: string;
    /** 去掉斜杠的前缀，例如 app2/h5/v46 */
    prefix: string;
    publishVersion: string;
    /** ISO 时间串，空表示读不到 */
    builtAt: string;
    engineVersion: string;
    runtimeVersion: string;
    bundleCount: number;
    initBundles: string[];
    looseFiles: boolean;
    /** 完成标记里的批号 / 文件数 / 写入时间 */
    doneVersion: string;
    doneFiles: number;
    doneAt: string;
    /** 线上目录是否就是配置里的现版本目录 */
    matchesCurrent: boolean;
    /** 线上批号是否等于本地构建批号 */
    matchesLocalBuild: boolean;
    localVersion: string;
}

export type { ConfigState, ProfileSummary } from "./profiles";
