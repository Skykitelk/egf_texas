"use strict";
var __awaiter = (this && this.__awaiter) || function (thisArg, _arguments, P, generator) {
    function adopt(value) { return value instanceof P ? value : new P(function (resolve) { resolve(value); }); }
    return new (P || (P = Promise))(function (resolve, reject) {
        function fulfilled(value) { try { step(generator.next(value)); } catch (e) { reject(e); } }
        function rejected(value) { try { step(generator["throw"](value)); } catch (e) { reject(e); } }
        function step(result) { result.done ? resolve(result.value) : adopt(result.value).then(fulfilled, rejected); }
        step((generator = generator.apply(thisArg, _arguments || [])).next());
    });
};
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.ZIP_FORMAT = void 0;
exports.md5Text = md5Text;
exports.md5File = md5File;
exports.stableStringify = stableStringify;
exports.cacheZipPath = cacheZipPath;
exports.loadBundleCache = loadBundleCache;
exports.saveBundleCache = saveBundleCache;
exports.fingerprintBundleDir = fingerprintBundleDir;
exports.planBundle = planBundle;
exports.renameBundleConfig = renameBundleConfig;
exports.assignBundleVersions = assignBundleVersions;
exports.projectCacheDir = projectCacheDir;
exports.placeReusedZip = placeReusedZip;
exports.prepareBundleVersions = prepareBundleVersions;
exports.rememberPackedBundles = rememberPackedBundles;
exports.storePackedZip = storePackedZip;
const crypto_1 = __importDefault(require("crypto"));
const fs_1 = __importDefault(require("fs"));
const path_1 = __importDefault(require("path"));
/** 当前 zip 格式版本。2 = 排序 + 固定时间戳的可复现 zip */
exports.ZIP_FORMAT = 2;
const CONFIG_FILE = /^config(?:\.[^.]+)?\.json$/i;
function md5Text(content) {
    return crypto_1.default.createHash('md5').update(content).digest('hex');
}
function md5File(filePath) {
    return new Promise((resolve, reject) => {
        const hash = crypto_1.default.createHash('md5');
        const stream = fs_1.default.createReadStream(filePath);
        stream.on('data', (chunk) => hash.update(chunk));
        stream.on('end', () => {
            stream.destroy();
            resolve(hash.digest('hex'));
        });
        stream.on('error', (error) => {
            stream.destroy();
            reject(error);
        });
    });
}
/** 对象键递归排序，数组顺序保持不变。 */
function stableStringify(value) {
    return JSON.stringify(sortKeys(value));
}
function sortKeys(value) {
    if (Array.isArray(value)) {
        return value.map((item) => sortKeys(item));
    }
    if (!value || typeof value !== 'object') {
        return value;
    }
    const source = value;
    const sorted = {};
    for (const key of Object.keys(source).sort()) {
        sorted[key] = sortKeys(source[key]);
    }
    return sorted;
}
function cacheZipPath(cacheDir, bundle) {
    return path_1.default.join(cacheDir, 'zips', `${bundle}.zip`);
}
function loadBundleCache(cacheDir) {
    const indexPath = path_1.default.join(cacheDir, 'index.json');
    if (!fs_1.default.existsSync(indexPath)) {
        return { format: exports.ZIP_FORMAT, bundles: {} };
    }
    let raw;
    try {
        raw = JSON.parse(fs_1.default.readFileSync(indexPath, 'utf8'));
    }
    catch (_a) {
        return { format: exports.ZIP_FORMAT, bundles: {} };
    }
    if (!raw || typeof raw !== 'object' || !raw.bundles || typeof raw.bundles !== 'object') {
        return { format: exports.ZIP_FORMAT, bundles: {} };
    }
    if (raw.format !== exports.ZIP_FORMAT) {
        // 旧格式缓存：zip 字节不可复现，全部重新打包
        return { format: exports.ZIP_FORMAT, bundles: {} };
    }
    return raw;
}
function saveBundleCache(cacheDir, cache) {
    fs_1.default.mkdirSync(cacheDir, { recursive: true });
    const indexPath = path_1.default.join(cacheDir, 'index.json');
    const tempPath = `${indexPath}.tmp`;
    fs_1.default.writeFileSync(tempPath, JSON.stringify({ format: exports.ZIP_FORMAT, bundles: cache.bundles }, null, 2));
    fs_1.default.renameSync(tempPath, indexPath);
}
function fingerprintBundleDir(bundleDir) {
    return __awaiter(this, void 0, void 0, function* () {
        const files = yield listFiles(bundleDir);
        const assets = [];
        const configParts = [];
        for (const fullPath of files) {
            const relative = path_1.default.relative(bundleDir, fullPath).split(path_1.default.sep).join('/');
            const baseName = path_1.default.posix.basename(relative);
            if (relative.indexOf('/') < 0 && CONFIG_FILE.test(baseName)) {
                const parsed = JSON.parse(fs_1.default.readFileSync(fullPath, 'utf8'));
                configParts.push(stableStringify(parsed));
                continue;
            }
            const stat = yield fs_1.default.promises.stat(fullPath);
            assets.push({
                path: relative,
                size: stat.size,
                md5: yield md5File(fullPath),
            });
        }
        assets.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
        configParts.sort();
        const assetsHash = md5Text(JSON.stringify(assets));
        const configHash = md5Text(configParts.join('\n'));
        return md5Text(`${assetsHash}\n${configHash}`);
    });
}
function listFiles(dir) {
    return __awaiter(this, void 0, void 0, function* () {
        const out = [];
        if (!fs_1.default.existsSync(dir)) {
            return out;
        }
        const names = (yield fs_1.default.promises.readdir(dir)).sort();
        for (const name of names) {
            const fullPath = path_1.default.join(dir, name);
            const stat = yield fs_1.default.promises.stat(fullPath);
            if (stat.isDirectory()) {
                out.push(...(yield listFiles(fullPath)));
            }
            else if (stat.isFile()) {
                out.push(fullPath);
            }
        }
        return out;
    });
}
function planBundle(input) {
    const cached = input.cached;
    if (!cached || !cached.version || !cached.fingerprint || !cached.zipMd5) {
        return {
            bundle: input.bundle,
            version: input.cocosVersion,
            fingerprint: input.fingerprint,
            reuse: false,
            reason: 'no-cache',
        };
    }
    if (cached.fingerprint !== input.fingerprint) {
        return {
            bundle: input.bundle,
            version: input.cocosVersion,
            fingerprint: input.fingerprint,
            reuse: false,
            reason: 'changed',
        };
    }
    if (!input.zipReady) {
        return {
            bundle: input.bundle,
            version: input.cocosVersion,
            fingerprint: input.fingerprint,
            reuse: false,
            reason: 'missing-zip',
        };
    }
    return {
        bundle: input.bundle,
        version: cached.version,
        fingerprint: input.fingerprint,
        reuse: true,
        reason: 'reuse',
    };
}
function renameBundleConfig(bundleDir, fromVersion, toVersion) {
    if (!fromVersion || fromVersion === toVersion) {
        return;
    }
    const fromName = `config.${fromVersion}.json`;
    const toName = `config.${toVersion}.json`;
    const fromPath = path_1.default.join(bundleDir, fromName);
    if (!fs_1.default.existsSync(fromPath)) {
        return;
    }
    const toPath = path_1.default.join(bundleDir, toName);
    if (fs_1.default.existsSync(toPath)) {
        fs_1.default.unlinkSync(toPath);
    }
    fs_1.default.renameSync(fromPath, toPath);
}
/** 把最终版本号写回 settings 对象。返回是否有字段被改过。 */
function assignBundleVersions(settings, versions) {
    if (!settings) {
        return false;
    }
    let changed = false;
    const apply = (holder) => {
        const current = holder === null || holder === void 0 ? void 0 : holder.bundleVers;
        if (!current || typeof current !== 'object') {
            return;
        }
        for (const name of Object.keys(versions)) {
            if (current[name] !== versions[name]) {
                current[name] = versions[name];
                changed = true;
            }
        }
    };
    apply(settings);
    apply(settings.assets);
    return changed;
}
function projectCacheDir() {
    var _a, _b;
    const editorPath = (_b = (_a = globalThis.Editor) === null || _a === void 0 ? void 0 : _a.Project) === null || _b === void 0 ? void 0 : _b.path;
    const root = editorPath || path_1.default.resolve(__dirname, '../../..');
    return path_1.default.join(root, 'local', 'web-bundle-zipper-cache');
}
function placeReusedZip(cacheDir, assetsDir, bundle, version) {
    return __awaiter(this, void 0, void 0, function* () {
        const source = cacheZipPath(cacheDir, bundle);
        const target = path_1.default.join(assetsDir, `${bundle}.${version}.zip`);
        yield fs_1.default.promises.mkdir(path_1.default.dirname(target), { recursive: true });
        yield fs_1.default.promises.copyFile(source, target);
    });
}
function prepareBundleVersions(input) {
    return __awaiter(this, void 0, void 0, function* () {
        const cache = loadBundleCache(input.cacheDir);
        const versions = Object.assign({}, input.bundleVers);
        const plans = [];
        const reused = [];
        for (const bundle of Object.keys(input.bundleVers).sort()) {
            const cocosVersion = input.bundleVers[bundle];
            const bundleDir = path_1.default.join(input.assetsDir, bundle);
            let fingerprint = '';
            try {
                fingerprint = yield fingerprintBundleDir(bundleDir);
            }
            catch (_a) {
                plans.push({
                    bundle,
                    version: cocosVersion,
                    fingerprint: '',
                    reuse: false,
                    reason: 'changed',
                });
                continue;
            }
            const cached = cache.bundles[bundle];
            const zipPath = cacheZipPath(input.cacheDir, bundle);
            let zipReady = false;
            if (cached && fs_1.default.existsSync(zipPath)) {
                zipReady = (yield md5File(zipPath)) === cached.zipMd5;
            }
            const plan = planBundle({
                bundle,
                cocosVersion,
                fingerprint,
                cached,
                zipReady,
            });
            if (!plan.reuse && cached && cached.fingerprint === fingerprint && fs_1.default.existsSync(zipPath) && !zipReady) {
                plan.reason = 'zip-mismatch';
            }
            plans.push(plan);
            versions[bundle] = plan.version;
            if (!plan.reuse) {
                continue;
            }
            yield placeReusedZip(input.cacheDir, input.assetsDir, bundle, plan.version);
            renameBundleConfig(bundleDir, cocosVersion, plan.version);
            reused.push(bundle);
        }
        assignBundleVersions(input.settings, versions);
        if (input.settingsPath && fs_1.default.existsSync(input.settingsPath)) {
            const onDisk = JSON.parse(fs_1.default.readFileSync(input.settingsPath, 'utf8'));
            if (assignBundleVersions(onDisk, versions)) {
                fs_1.default.writeFileSync(input.settingsPath, JSON.stringify(onDisk));
            }
        }
        return { versions, plans, reused };
    });
}
function rememberPackedBundles(input) {
    return __awaiter(this, void 0, void 0, function* () {
        const cache = loadBundleCache(input.cacheDir);
        let changed = false;
        for (const plan of input.plans) {
            if (plan.reuse || !plan.fingerprint) {
                continue;
            }
            const zipPath = path_1.default.join(input.assetsDir, `${plan.bundle}.${plan.version}.zip`);
            cache.bundles[plan.bundle] = yield storePackedZip(input.cacheDir, plan.bundle, plan.version, plan.fingerprint, zipPath);
            changed = true;
        }
        if (changed) {
            saveBundleCache(input.cacheDir, cache);
        }
    });
}
function storePackedZip(cacheDir, bundle, version, fingerprint, zipPath) {
    return __awaiter(this, void 0, void 0, function* () {
        const zipMd5 = yield md5File(zipPath);
        const destDir = path_1.default.join(cacheDir, 'zips');
        yield fs_1.default.promises.mkdir(destDir, { recursive: true });
        const dest = cacheZipPath(cacheDir, bundle);
        const temp = `${dest}.tmp`;
        yield fs_1.default.promises.copyFile(zipPath, temp);
        yield fs_1.default.promises.rename(temp, dest);
        return { version, fingerprint, zipMd5 };
    });
}
