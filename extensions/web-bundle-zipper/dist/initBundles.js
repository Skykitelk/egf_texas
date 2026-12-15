"use strict";
/**
 * initBundles 的解析与校验（纯函数，好测）。
 *
 * 这个值决定「进游戏之前必须先装哪几个包」。填错一个名字的代价不是"多装一个包"，
 * 而是线上全员启动失败：运行时会把它记成 failure，冷启直接弹「启动资源加载失败」。
 * 所以必须在构建期就挑出不存在的名字，别让它进产物。
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.normalizeInitBundles = normalizeInitBundles;
exports.filterInitBundles = filterInitBundles;
/** 逗号分隔 → 去空格、去空项、去重（保持原顺序）。 */
function normalizeInitBundles(value) {
    const initBundles = String(value || '')
        .split(',')
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
    const result = [];
    for (const bundleName of initBundles) {
        if (result.indexOf(bundleName) < 0) {
            result.push(bundleName);
        }
    }
    return result;
}
/**
 * 按构建产物的 bundle 表过滤掉不存在的名字。
 *
 * 表为空（没有版本信息可对照）时原样返回，避免在"拿不到表"的情况下误伤配置。
 */
function filterInitBundles(declared, bundleVers) {
    const table = bundleVers || {};
    if (Object.keys(table).length === 0) {
        return { kept: declared.slice(), unknown: [] };
    }
    const kept = [];
    const unknown = [];
    for (const name of declared) {
        if (table[name]) {
            kept.push(name);
        }
        else {
            unknown.push(name);
        }
    }
    return { kept, unknown };
}
