import crypto from 'crypto';
import fs from 'fs';
import path from 'path';

export interface BundleCacheEntry {
    version: string;
    fingerprint: string;
    zipMd5: string;
}

export interface BundleCache {
    /** zip 生成格式版本：格式变更（如改为可复现压缩）时强制重新打包 */
    format?: number;
    bundles: Record<string, BundleCacheEntry>;
}

/** 当前 zip 格式版本。2 = 排序 + 固定时间戳的可复现 zip */
export const ZIP_FORMAT = 2;

export interface BundlePlan {
    bundle: string;
    version: string;
    fingerprint: string;
    reuse: boolean;
    reason: 'reuse' | 'changed' | 'no-cache' | 'missing-zip' | 'zip-mismatch';
}

const CONFIG_FILE = /^config(?:\.[^.]+)?\.json$/i;

export function md5Text(content: string | Buffer): string {
    return crypto.createHash('md5').update(content).digest('hex');
}

export function md5File(filePath: string): Promise<string> {
    return new Promise((resolve, reject) => {
        const hash = crypto.createHash('md5');
        const stream = fs.createReadStream(filePath);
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
export function stableStringify(value: unknown): string {
    return JSON.stringify(sortKeys(value));
}

function sortKeys(value: unknown): unknown {
    if (Array.isArray(value)) {
        return value.map((item) => sortKeys(item));
    }
    if (!value || typeof value !== 'object') {
        return value;
    }
    const source = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(source).sort()) {
        sorted[key] = sortKeys(source[key]);
    }
    return sorted;
}

export function cacheZipPath(cacheDir: string, bundle: string): string {
    return path.join(cacheDir, 'zips', `${bundle}.zip`);
}

export function loadBundleCache(cacheDir: string): BundleCache {
    const indexPath = path.join(cacheDir, 'index.json');
    if (!fs.existsSync(indexPath)) {
        return { format: ZIP_FORMAT, bundles: {} };
    }
    let raw: BundleCache;
    try {
        raw = JSON.parse(fs.readFileSync(indexPath, 'utf8')) as BundleCache;
    } catch {
        return { format: ZIP_FORMAT, bundles: {} };
    }
    if (!raw || typeof raw !== 'object' || !raw.bundles || typeof raw.bundles !== 'object') {
        return { format: ZIP_FORMAT, bundles: {} };
    }
    if (raw.format !== ZIP_FORMAT) {
        // 旧格式缓存：zip 字节不可复现，全部重新打包
        return { format: ZIP_FORMAT, bundles: {} };
    }
    return raw;
}

export function saveBundleCache(cacheDir: string, cache: BundleCache): void {
    fs.mkdirSync(cacheDir, { recursive: true });
    const indexPath = path.join(cacheDir, 'index.json');
    const tempPath = `${indexPath}.tmp`;
    fs.writeFileSync(tempPath, JSON.stringify({ format: ZIP_FORMAT, bundles: cache.bundles }, null, 2));
    fs.renameSync(tempPath, indexPath);
}

export async function fingerprintBundleDir(bundleDir: string): Promise<string> {
    const files = await listFiles(bundleDir);
    const assets: Array<{ path: string; size: number; md5: string }> = [];
    const configParts: string[] = [];
    for (const fullPath of files) {
        const relative = path.relative(bundleDir, fullPath).split(path.sep).join('/');
        const baseName = path.posix.basename(relative);
        if (relative.indexOf('/') < 0 && CONFIG_FILE.test(baseName)) {
            const parsed = JSON.parse(fs.readFileSync(fullPath, 'utf8')) as unknown;
            configParts.push(stableStringify(parsed));
            continue;
        }
        const stat = await fs.promises.stat(fullPath);
        assets.push({
            path: relative,
            size: stat.size,
            md5: await md5File(fullPath),
        });
    }
    assets.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
    configParts.sort();
    const assetsHash = md5Text(JSON.stringify(assets));
    const configHash = md5Text(configParts.join('\n'));
    return md5Text(`${assetsHash}\n${configHash}`);
}

async function listFiles(dir: string): Promise<string[]> {
    const out: string[] = [];
    if (!fs.existsSync(dir)) {
        return out;
    }
    const names = (await fs.promises.readdir(dir)).sort();
    for (const name of names) {
        const fullPath = path.join(dir, name);
        const stat = await fs.promises.stat(fullPath);
        if (stat.isDirectory()) {
            out.push(...(await listFiles(fullPath)));
        } else if (stat.isFile()) {
            out.push(fullPath);
        }
    }
    return out;
}

export function planBundle(input: {
    bundle: string;
    cocosVersion: string;
    fingerprint: string;
    cached: BundleCacheEntry | undefined;
    zipReady: boolean;
}): BundlePlan {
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

export function renameBundleConfig(bundleDir: string, fromVersion: string, toVersion: string): void {
    if (!fromVersion || fromVersion === toVersion) {
        return;
    }
    const fromName = `config.${fromVersion}.json`;
    const toName = `config.${toVersion}.json`;
    const fromPath = path.join(bundleDir, fromName);
    if (!fs.existsSync(fromPath)) {
        return;
    }
    const toPath = path.join(bundleDir, toName);
    if (fs.existsSync(toPath)) {
        fs.unlinkSync(toPath);
    }
    fs.renameSync(fromPath, toPath);
}

/** 把最终版本号写回 settings 对象。返回是否有字段被改过。 */
export function assignBundleVersions(settings: Record<string, any> | undefined, versions: Record<string, string>): boolean {
    if (!settings) {
        return false;
    }
    let changed = false;
    const apply = (holder: Record<string, any> | undefined) => {
        const current = holder?.bundleVers;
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

export function projectCacheDir(): string {
    const editorPath = (globalThis as { Editor?: { Project?: { path?: string } } }).Editor?.Project?.path;
    const root = editorPath || path.resolve(__dirname, '../../..');
    return path.join(root, 'local', 'web-bundle-zipper-cache');
}

export async function placeReusedZip(cacheDir: string, assetsDir: string, bundle: string, version: string): Promise<void> {
    const source = cacheZipPath(cacheDir, bundle);
    const target = path.join(assetsDir, `${bundle}.${version}.zip`);
    await fs.promises.mkdir(path.dirname(target), { recursive: true });
    await fs.promises.copyFile(source, target);
}

export async function prepareBundleVersions(input: {
    assetsDir: string;
    cacheDir: string;
    bundleVers: Record<string, string>;
    settings?: Record<string, any>;
    settingsPath?: string;
}): Promise<{ versions: Record<string, string>; plans: BundlePlan[]; reused: string[] }> {
    const cache = loadBundleCache(input.cacheDir);
    const versions: Record<string, string> = { ...input.bundleVers };
    const plans: BundlePlan[] = [];
    const reused: string[] = [];

    for (const bundle of Object.keys(input.bundleVers).sort()) {
        const cocosVersion = input.bundleVers[bundle];
        const bundleDir = path.join(input.assetsDir, bundle);
        let fingerprint = '';
        try {
            fingerprint = await fingerprintBundleDir(bundleDir);
        } catch {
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
        if (cached && fs.existsSync(zipPath)) {
            zipReady = (await md5File(zipPath)) === cached.zipMd5;
        }
        const plan = planBundle({
            bundle,
            cocosVersion,
            fingerprint,
            cached,
            zipReady,
        });
        if (!plan.reuse && cached && cached.fingerprint === fingerprint && fs.existsSync(zipPath) && !zipReady) {
            plan.reason = 'zip-mismatch';
        }
        plans.push(plan);
        versions[bundle] = plan.version;
        if (!plan.reuse) {
            continue;
        }
        await placeReusedZip(input.cacheDir, input.assetsDir, bundle, plan.version);
        renameBundleConfig(bundleDir, cocosVersion, plan.version);
        reused.push(bundle);
    }

    assignBundleVersions(input.settings, versions);
    if (input.settingsPath && fs.existsSync(input.settingsPath)) {
        const onDisk = JSON.parse(fs.readFileSync(input.settingsPath, 'utf8')) as Record<string, any>;
        if (assignBundleVersions(onDisk, versions)) {
            fs.writeFileSync(input.settingsPath, JSON.stringify(onDisk));
        }
    }
    return { versions, plans, reused };
}

export async function rememberPackedBundles(input: {
    cacheDir: string;
    assetsDir: string;
    plans: BundlePlan[];
}): Promise<void> {
    const cache = loadBundleCache(input.cacheDir);
    let changed = false;
    for (const plan of input.plans) {
        if (plan.reuse || !plan.fingerprint) {
            continue;
        }
        const zipPath = path.join(input.assetsDir, `${plan.bundle}.${plan.version}.zip`);
        cache.bundles[plan.bundle] = await storePackedZip(
            input.cacheDir,
            plan.bundle,
            plan.version,
            plan.fingerprint,
            zipPath,
        );
        changed = true;
    }
    if (changed) {
        saveBundleCache(input.cacheDir, cache);
    }
}

export async function storePackedZip(
    cacheDir: string,
    bundle: string,
    version: string,
    fingerprint: string,
    zipPath: string,
): Promise<BundleCacheEntry> {
    const zipMd5 = await md5File(zipPath);
    const destDir = path.join(cacheDir, 'zips');
    await fs.promises.mkdir(destDir, { recursive: true });
    const dest = cacheZipPath(cacheDir, bundle);
    const temp = `${dest}.tmp`;
    await fs.promises.copyFile(zipPath, temp);
    await fs.promises.rename(temp, dest);
    return { version, fingerprint, zipMd5 };
}
