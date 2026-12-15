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
exports.throwError = void 0;
exports.load = load;
exports.onBeforeBuild = onBeforeBuild;
exports.onBeforeBuildAssets = onBeforeBuildAssets;
exports.onAfterBuildAssets = onAfterBuildAssets;
exports.onBeforeCompressSettings = onBeforeCompressSettings;
exports.onAfterCompressSettings = onAfterCompressSettings;
exports.onAfterBuild = onAfterBuild;
exports.unload = unload;
const fs_1 = __importDefault(require("fs"));
const path_1 = __importDefault(require("path"));
const crypto_1 = __importDefault(require("crypto"));
const child_process_1 = require("child_process");
const md5Check_1 = require("./md5Check");
const bundleReuse_1 = require("./bundleReuse");
const initBundles_1 = require("./initBundles");
const zipUtils_1 = require("./zipUtils");
const shellManifest_1 = require("./shellManifest");
const verifyBuild_1 = require("./verifyBuild");
// import { zipDirectoryToFile, zipPublishSplit } from './zipUtils'; // 启用 web.zip 打包时取消注释
let settings;
let bundleVers;
/** Shell 缓存总开关。属于代码级常量，不进构建面板，避免配置项越加越多。 */
const SHELL_CACHE_ENABLED = true;
function log(...arg) {
    return console.log(`[${md5Check_1.PACKAGE_NAME}] `, ...arg);
}
/** 取当前 git 提交短 hash，用于发布追溯；构建环境没有 git 时返回空串 */
function gitCwd() {
    var _a, _b;
    return (((_b = (_a = globalThis.Editor) === null || _a === void 0 ? void 0 : _a.Project) === null || _b === void 0 ? void 0 : _b.path) ||
        process.cwd());
}
/** 取当前 git 提交短 hash，用于发布追溯；构建环境没有 git 时返回空串 */
function gitCommit() {
    try {
        return (0, child_process_1.execSync)('git rev-parse --short HEAD', {
            cwd: gitCwd(),
            timeout: 2000,
            stdio: ['ignore', 'pipe', 'ignore'],
        })
            .toString()
            .trim();
    }
    catch (_a) {
        return '';
    }
}
/**
 * 工作区是否有未提交改动。
 *
 * 有改动时 hash 只代表 HEAD，不代表这次真正构建的代码 —— 出问题时按 releaseId
 * 去 checkout 那个提交，会拿到完全不一样的内容。所以要把 dirty 标出来。
 */
function gitDirty() {
    try {
        const out = (0, child_process_1.execSync)('git status --porcelain', {
            cwd: gitCwd(),
            timeout: 2000,
            stdio: ['ignore', 'pipe', 'ignore'],
        })
            .toString()
            .trim();
        return out.length > 0;
    }
    catch (_a) {
        return false;
    }
}
function ensureMd5CacheEnabled(options) {
    return __awaiter(this, void 0, void 0, function* () {
        if (!(0, md5Check_1.needsMd5CacheWarning)(options)) {
            return;
        }
        try {
            yield Editor.Dialog.error(md5Check_1.MD5_REQUIRED_MESSAGE, { title: 'H5 Bundle Zipper' });
        }
        catch (_a) {
            // 构建进程可能无法弹出对话框，仍通过 throw 终止构建
        }
        throw new Error(md5Check_1.MD5_REQUIRED_MESSAGE);
    });
}
exports.throwError = true;
function load() {
    return __awaiter(this, void 0, void 0, function* () {
        console.log(`[${md5Check_1.PACKAGE_NAME}] Load in builder.`);
    });
}
function onBeforeBuild(options) {
    return __awaiter(this, void 0, void 0, function* () {
        yield ensureMd5CacheEnabled(options);
    });
}
function onBeforeBuildAssets(_options) {
    return __awaiter(this, void 0, void 0, function* () {
        // log(`${PACKAGE_NAME}`, 'onBeforeBuildAssets');
    });
}
function onAfterBuildAssets(_options) {
    return __awaiter(this, void 0, void 0, function* () {
        // log(`${PACKAGE_NAME}`, 'onAfterBuildAssets');
    });
}
function onBeforeCompressSettings(options, _result) {
    return __awaiter(this, void 0, void 0, function* () {
        const pkgOptions = (0, md5Check_1.getPkgOptions)(options);
        log('onBeforeCompressSettings', pkgOptions);
    });
}
function onAfterCompressSettings(_options, result) {
    return __awaiter(this, void 0, void 0, function* () {
        log('onAfterCompressSettings start');
        if (result.settings) {
            settings = result.settings;
        }
        else {
            const settingsString = fs_1.default.readFileSync(result.paths.settings).toString();
            settings = JSON.parse(settingsString);
        }
        bundleVers = settings.bundleVers || settings['assets'].bundleVers;
        const bundleCount = bundleVers ? Object.keys(bundleVers).length : 0;
        log('onAfterCompressSettings done', `bundleVers: ${bundleCount} bundles`);
    });
}
/**
 * 压缩单个 Bundle 为 {bundle}.{ver}.zip（流式写入，低内存占用）
 */
function zipBundle(rootPath, bundle, ver) {
    return __awaiter(this, void 0, void 0, function* () {
        const bundleDir = path_1.default.join(rootPath, bundle);
        const outZipPath = path_1.default.join(rootPath, `${bundle}.${ver}.zip`);
        const t0 = Date.now();
        log(`zip bundle start: ${bundle}.${ver}.zip`);
        yield (0, zipUtils_1.zipDirectoryToFile)(bundleDir, outZipPath, bundle);
        const sizeMb = (fs_1.default.statSync(outZipPath).size / 1024 / 1024).toFixed(2);
        log(`zip bundle done: ${bundle}.${ver}.zip`, `${sizeMb} MB`, `${Date.now() - t0}ms`);
    });
}
/** 压缩尚未复用的 Bundle。复用的包已经放好上一版 zip。 */
function zipAllBundles(rootPath, versions, reused) {
    return __awaiter(this, void 0, void 0, function* () {
        const names = Object.keys(versions).filter((bundle) => !reused.has(bundle));
        log(`zip all bundles start: ${names.length} bundles, reused ${reused.size}`);
        const t0 = Date.now();
        // 限制并发：全量重打（如缓存格式升级）时 90+ 个包同时压缩会打满 CPU 和内存
        const limit = 4;
        let cursor = 0;
        const lanes = Math.min(limit, names.length);
        const worker = () => __awaiter(this, void 0, void 0, function* () {
            while (cursor < names.length) {
                const index = cursor++;
                const bundle = names[index];
                yield zipBundle(rootPath, bundle, versions[bundle]);
            }
        });
        yield Promise.all(Array.from({ length: lanes }, () => worker()));
        log(`zip all bundles done`, `${names.length} bundles`, `${Date.now() - t0}ms`);
    });
}
/**
 * 删除 assets/{bundle}/ 散文件目录，只保留 zip。
 * 默认不再调用：散文件是拦截器兜底用的，删掉之后任何没被拦到的请求都会 404。
 * 只有显式把 keepLooseFiles 设为 false 才走这里。
 */
function removeLooseBundleDirs(rootPath, versions) {
    let removed = 0;
    for (const bundle of Object.keys(versions)) {
        const version = versions[bundle];
        const zipPath = path_1.default.join(rootPath, `${bundle}.${version}.zip`);
        const bundleDir = path_1.default.join(rootPath, bundle);
        if (!fs_1.default.existsSync(zipPath)) {
            log('warn: skip delete loose dir, zip missing', `${bundle}.${version}.zip`);
            continue;
        }
        if (!fs_1.default.existsSync(bundleDir)) {
            continue;
        }
        (0, zipUtils_1.removeDir)(bundleDir);
        removed += 1;
    }
    log('remove loose bundle dirs', `${removed} dirs`);
}
/** 取内容 MD5 前 6 位，用于 lib/ 运行时文件名缓存破坏 */
function easymd5(content) {
    const hash = crypto_1.default.createHash('md5');
    const md5 = hash.update(content).digest('hex');
    return md5.substring(0, 6).toLowerCase();
}
function libHashedFilename(stem, ext, content) {
    return `${stem}.${easymd5(content)}${ext}`;
}
const COCOS_ENGINE_MARKER = '<!-- COCOS_ENGINE_ENTRY -->';
function findCocosScriptStart(indexHtml, bodyStart) {
    const markerIndex = indexHtml.indexOf(COCOS_ENGINE_MARKER, bodyStart);
    if (markerIndex >= 0) {
        return markerIndex;
    }
    // Creator 默认模板：先加载 src/*.js，再 System.import；必须从第一个 src 脚本（或 Polyfills 注释）起截
    const polyfillComment = indexHtml.indexOf('<!-- Polyfills bundle.', bodyStart);
    if (polyfillComment >= 0) {
        return polyfillComment;
    }
    const bodyHtml = indexHtml.substring(bodyStart);
    const srcScriptMatch = bodyHtml.match(/<script[^>]*\ssrc=["'](?:\.\/)?src\/[^"']+\.js["'][^>]*>/i);
    if (srcScriptMatch && typeof srcScriptMatch.index === 'number') {
        return bodyStart + srcScriptMatch.index;
    }
    const systemImportIndex = indexHtml.indexOf('System.import(', bodyStart);
    if (systemImportIndex < 0) {
        return -1;
    }
    const scriptOpenIndex = indexHtml.lastIndexOf('<script', systemImportIndex);
    return scriptOpenIndex >= bodyStart ? scriptOpenIndex : systemImportIndex;
}
function resolveHashedAsset(buildDir, fileName) {
    const dot = fileName.lastIndexOf('.');
    if (dot < 0) {
        return fileName;
    }
    const base = fileName.slice(0, dot);
    const ext = fileName.slice(dot);
    try {
        const hit = fs_1.default
            .readdirSync(buildDir)
            .find((name) => name.startsWith(`${base}.`) && name.endsWith(ext) && name !== fileName);
        return hit || fileName;
    }
    catch (_a) {
        return fileName;
    }
}
function patchSplashLogoPaths(indexHtml, buildDir) {
    const logo2File = resolveHashedAsset(buildDir, 'logo2.png');
    const logoFile = resolveHashedAsset(buildDir, 'logo.png');
    return indexHtml.replace(/logo2\.png/g, logo2File).replace(/logo\.png/g, logoFile);
}
/** 刘海屏 safe-area 依赖 viewport-fit=cover */
function ensureViewportFitCover(indexHtml) {
    if (/viewport-fit\s*=\s*cover/i.test(indexHtml)) {
        return indexHtml;
    }
    if (/<meta[^>]+name\s*=\s*["']viewport["'][^>]*>/i.test(indexHtml)) {
        return indexHtml.replace(/(<meta[^>]+name\s*=\s*["']viewport["'][^>]*content\s*=\s*["'])([^"']*)(["'][^>]*>)/i, (_m, prefix, content, suffix) => {
            const trimmed = String(content || '')
                .trim()
                .replace(/[,;]\s*$/, '');
            return `${prefix}${trimmed}${trimmed ? ',' : ''}viewport-fit=cover${suffix}`;
        });
    }
    return indexHtml.replace(/<meta name="apple-touch-fullscreen" content="yes"\/>/, `<meta name="apple-touch-fullscreen" content="yes"/>
  <meta name="viewport" content="width=device-width,user-scalable=no,initial-scale=1,viewport-fit=cover"/>`);
}
function onAfterBuild(options, result) {
    return __awaiter(this, void 0, void 0, function* () {
        var _a, _b;
        const buildT0 = Date.now();
        const pkgOptions = (0, md5Check_1.getPkgOptions)(options);
        if (!(0, md5Check_1.isExtensionEnabled)(options)) {
            log('onAfterBuild skipped: extension disabled');
            return;
        }
        yield ensureMd5CacheEnabled(options);
        log('onAfterBuild start', result.dest);
        log('build options', {
            appName: pkgOptions.appName,
            initBundles: pkgOptions.initBundles,
            cdnAddress: pkgOptions.cdnAddress || '(same origin)',
        });
        // 复制 PWA 图标
        log('copy PWA icons...');
        fs_1.default.mkdirSync(path_1.default.join(result.dest, 'img/'), { recursive: true });
        const imgPaths = fs_1.default.readdirSync(path_1.default.join(__dirname, '../files/img/'));
        for (const fileName of imgPaths) {
            fs_1.default.copyFileSync(path_1.default.join(__dirname, '../files/img/' + fileName), path_1.default.join(result.dest, 'img/' + fileName));
        }
        log('copy PWA icons done', `${imgPaths.length} files`);
        // lib/ 目录在下方按内容 hash 写入运行时脚本
        fs_1.default.mkdirSync(path_1.default.join(result.dest, 'lib/'), { recursive: true });
        // 生成 PWA manifest（scope/start_url 使用相对路径，适配任意部署目录）
        const webmanifest = {
            name: pkgOptions.appName,
            short_name: pkgOptions.appShortName,
            id: './',
            display: 'fullscreen',
            scope: './',
            start_url: './index.html',
            theme_color: '#313131',
            background_color: '#313131',
            icons: [
                {
                    src: 'img/icon144.png',
                    sizes: '144x144',
                    type: 'image/png',
                },
                {
                    src: 'img/icon192.png',
                    sizes: '192x192',
                    type: 'image/png',
                    purpose: 'any',
                },
                {
                    src: 'img/icon512.png',
                    sizes: '512x512',
                    type: 'image/png',
                    purpose: 'any',
                },
                {
                    src: 'img/icon512_maskable.png',
                    sizes: '512x512',
                    type: 'image/png',
                    purpose: 'maskable',
                },
            ],
        };
        fs_1.default.writeFileSync(path_1.default.join(result.dest, 'manifest.webmanifest'), JSON.stringify(webmanifest));
        log('write manifest.webmanifest');
        // 改写 index.html：注入 PWA meta、进度条、SW 注册脚本
        log('patch index.html...');
        let indexHtml = fs_1.default.readFileSync(path_1.default.join(result.dest, 'index.html')).toString();
        indexHtml = indexHtml.replace(/<title>[\s\S]*?<\/title>/, () => `<title>${pkgOptions.appName}</title>
  <meta HTTP-EQUIV="pragma" CONTENT="no-cache">
  <meta HTTP-EQUIV="Cache-Control" CONTENT="no-cache, no-store, must-revalidate">
  <meta http-equiv="Cache" content="no-cache">
  <meta HTTP-EQUIV="expires" CONTENT="0">
  <meta name="apple-touch-fullscreen" content="yes"/>
  <link rel="apple-touch-icon" sizes="72x72" href="img/icon72.png"/>
  <link rel="apple-touch-icon" sizes="144x144" href="img/icon144.png"/>
  <link rel="apple-touch-icon" sizes="180x180" href="img/icon180.png"/>
  <link href="img/page-icon.png" rel="shortcut icon"/>
  <link rel="manifest" href="manifest.webmanifest">`);
        const declaredInitBundles = (0, initBundles_1.normalizeInitBundles)(pkgOptions.initBundles);
        let initBundles = declaredInitBundles;
        const assetsDir = path_1.default.join(result.dest, 'assets');
        let bundlePlans = [];
        let reusedBundles = [];
        if (bundleVers && Object.keys(bundleVers).length > 0) {
            const cacheDir = (0, bundleReuse_1.projectCacheDir)();
            const prepared = yield (0, bundleReuse_1.prepareBundleVersions)({
                assetsDir,
                cacheDir,
                bundleVers,
                settings,
                settingsPath: (_a = result.paths) === null || _a === void 0 ? void 0 : _a.settings,
            });
            bundleVers = prepared.versions;
            bundlePlans = prepared.plans;
            reusedBundles = prepared.reused;
            log('bundle reuse', `cache=${cacheDir}`, `reused=${reusedBundles.join(',') || '(none)'}`);
            for (const plan of bundlePlans) {
                log(`bundle ${plan.bundle}: ${plan.reason} version=${plan.version}`);
            }
        }
        // 校验并过滤 initBundles：填错一个名字的代价不是"多一个包"，而是线上全员启动失败。
        // 运行时有兜底（bootstrap 里 `initBundle missing from allBundles` 会被记成 failure，
        // 冷启直接弹「启动资源加载失败」），但那时已经上线了，只能在构建期拦住。
        // 过滤而不是报错，是为了让「手滑多写一个逗号/旧名字」不至于卡住整次构建；
        // 但如果一个都没剩下，说明配置整体写错了，必须让构建失败。
        if (bundleVers && Object.keys(bundleVers).length > 0) {
            const filtered = (0, initBundles_1.filterInitBundles)(declaredInitBundles, bundleVers);
            const unknown = filtered.unknown;
            initBundles = filtered.kept;
            for (const bundleName of unknown) {
                log('warn: initBundle 不存在于本次构建的 bundle 列表，已忽略', bundleName);
            }
            if (unknown.length > 0) {
                log('initBundles filtered', `declared=${declaredInitBundles.join(',') || '(empty)'}`, `kept=${initBundles.join(',') || '(none)'}`);
            }
            if (declaredInitBundles.length > 0 && initBundles.length === 0) {
                throw new Error('[H5 Bundle Zipper] initBundles 里没有一个名字能在构建产物里找到，已放弃构建：' +
                    `${declaredInitBundles.join(', ')}（可选值：${Object.keys(bundleVers).slice(0, 12).join(', ')}…）`);
            }
        }
        log('initBundles', initBundles);
        const bootstrapCode = fs_1.default.readFileSync(path_1.default.join(__dirname, '../files/bootstrap.js')).toString();
        const bodyStart = indexHtml.indexOf('<body>');
        const scriptStart = findCocosScriptStart(indexHtml, bodyStart >= 0 ? bodyStart : 0);
        const scriptEnd = indexHtml.lastIndexOf('</body>');
        if (bodyStart < 0 || scriptStart < 0 || scriptEnd < 0 || scriptStart >= scriptEnd) {
            throw new Error('[H5 Bundle Zipper] index.html structure not recognized, cannot inject scripts' +
                ` (bodyStart=${bodyStart}, scriptStart=${scriptStart}, scriptEnd=${scriptEnd})`);
        }
        const scriptHtml = indexHtml.substring(scriptStart, scriptEnd);
        // 从整个 body 扫描引擎脚本，避免截取起点偏后导致漏掉 src/*.js
        const scanHtml = indexHtml.substring(bodyStart, scriptEnd);
        const srcJSFiles = scanHtml.match(/src=["']([^"']+\.js)["']/g) || [];
        const srcJSONFiles = scanHtml.match(/src=["']([^"']+\.json)["']/g);
        const srcImportFiles = scanHtml.match(/System\.import\([^)]+\)/g);
        let jsArray = '[';
        for (const v of srcJSFiles) {
            const quote = v.includes("'") ? "'" : '"';
            const jsFileName = v.substring(`src=${quote}`.length, v.length - 1);
            if (!jsFileName.startsWith('src/') && !jsFileName.startsWith('./src/')) {
                continue;
            }
            if (jsArray.length > 1) {
                jsArray += ',';
            }
            jsArray += `"${jsFileName}"`;
        }
        jsArray += ']';
        if (jsArray === '[]') {
            const preview = scanHtml.replace(/\s+/g, ' ').slice(0, 300);
            throw new Error('[H5 Bundle Zipper] No Cocos engine scripts (src/*.js) found in index.html; cannot inject startup scripts. body preview: ' +
                preview);
        }
        if (!(srcJSONFiles === null || srcJSONFiles === void 0 ? void 0 : srcJSONFiles[0])) {
            throw new Error('[H5 Bundle Zipper] No SystemJS import map (src/*.json) found in index.html');
        }
        if (!(srcImportFiles === null || srcImportFiles === void 0 ? void 0 : srcImportFiles[0])) {
            throw new Error('[H5 Bundle Zipper] No System.import(...) entry found in index.html');
        }
        // 取第一个匹配到的路径（兼容单双引号）
        const firstJsonAttr = srcJSONFiles[0];
        const jsonQuote = firstJsonAttr.includes("'") ? "'" : '"';
        const jsonFileName = firstJsonAttr.substring(`src=${jsonQuote}`.length, firstJsonAttr.length - 1);
        const cdnAddress = (pkgOptions.cdnAddress || '').replace(/\/+$/, '');
        // 引擎/入口指纹：Cocos 版本、场景、脚本、项目设置一变，这些带 hash 的文件名就会变。
        // 覆盖 index.html 里**所有** script / json 入口，而不是只取 src/*.js 那一段：
        // 只改项目设置（settings.json 变化）或根目录的 application/index 时，
        // 也必须让批号动起来，否则用户收不到"发现新版本"的提示。
        const entryNames = [];
        for (const v of srcJSFiles) {
            const q = v.includes("'") ? "'" : '"';
            entryNames.push(v.substring(`src=${q}`.length, v.length - 1));
        }
        for (const v of srcJSONFiles) {
            const q = v.includes("'") ? "'" : '"';
            entryNames.push(v.substring(`src=${q}`.length, v.length - 1));
        }
        entryNames.sort();
        const engineVersion = easymd5([entryNames.join(','), (_b = srcImportFiles === null || srcImportFiles === void 0 ? void 0 : srcImportFiles[0]) !== null && _b !== void 0 ? _b : ''].join('|'));
        const cacherCode = fs_1.default.readFileSync(path_1.default.join(__dirname, '../files/zipcacher.js')).toString();
        const cacherHash = easymd5(cacherCode);
        const runtimeCode = fs_1.default.readFileSync(path_1.default.join(__dirname, '../files/bundle_runtime.js')).toString();
        const installerCode = fs_1.default
            .readFileSync(path_1.default.join(__dirname, '../files/bundle_installer.js'))
            .toString();
        const networkCode = fs_1.default
            .readFileSync(path_1.default.join(__dirname, '../files/network_intercept.js'))
            .toString();
        const fflateCode = fs_1.default.readFileSync(path_1.default.join(__dirname, '../files/fflate.min.js')).toString();
        const storageAdapterCode = fs_1.default
            .readFileSync(path_1.default.join(__dirname, '../files/storage_adapter.js'))
            .toString();
        const runtimeUpdateUiCode = fs_1.default
            .readFileSync(path_1.default.join(__dirname, '../files/runtime_update_ui.js'))
            .toString();
        const runtimeUpdateUiCssCode = fs_1.default
            .readFileSync(path_1.default.join(__dirname, '../files/runtime_update_ui.css'))
            .toString();
        const pwaInstallCode = fs_1.default.readFileSync(path_1.default.join(__dirname, '../files/pwa_install.js')).toString();
        // 玩家可见文案（含按钮）允许自定义：扩展目录放一份 ui-text.json 即可，
        // 构建时内联进 index.html 的 window.WebBundleZipper.uiText，覆盖默认英文。
        // 键名见 files/runtime_update_ui.js 里的 DEFAULT_TEXT。
        const uiTextPath = path_1.default.join(__dirname, '../ui-text.json');
        let uiTextObj = {};
        let uiTextLine = '';
        if (fs_1.default.existsSync(uiTextPath)) {
            try {
                const raw = JSON.parse(fs_1.default.readFileSync(uiTextPath).toString());
                if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
                    for (const key of Object.keys(raw)) {
                        if (typeof raw[key] === 'string' && raw[key]) {
                            uiTextObj[key] = raw[key];
                        }
                    }
                    if (Object.keys(uiTextObj).length) {
                        // 必须把 < 转义成 \u003c：这段是内联在 <script> 里的，
                        // 自定义文案里只要出现 </script> 就会提前闭合标签，整段启动逻辑直接失效。
                        // 顺带转掉 U+2028/2029，避免老引擎把行分隔符当换行。
                        const uiTextJson = JSON.stringify(uiTextObj)
                            .replace(/</g, '\\u003c')
                            .replace(/\u2028/g, '\\u2028')
                            .replace(/\u2029/g, '\\u2029');
                        uiTextLine = `  W.uiText = ${uiTextJson};\n`;
                        log('ui-text.json 覆盖文案', Object.keys(uiTextObj).join(','));
                    }
                }
            }
            catch (e) {
                log('[H5 Bundle Zipper] ui-text.json 解析失败，使用默认英文文案', String(e));
            }
        }
        // runtimeVersion 仅表示插件运行时脚本变更（不含引擎/站点资源）
        const runtimeVersion = easymd5(cacherHash +
            easymd5(runtimeCode) +
            easymd5(installerCode) +
            easymd5(networkCode) +
            easymd5(bootstrapCode) +
            easymd5(fflateCode) +
            easymd5(storageAdapterCode) +
            easymd5(runtimeUpdateUiCode) +
            easymd5(runtimeUpdateUiCssCode) +
            easymd5(pwaInstallCode));
        // 发布版本（批号）：runtime + engine + 全量 bundle 版本。
        // 覆盖全部内容（含非 init 玩法包）：
        // 版本发布不频繁，任何内容变化都应该让用户看到一次"发现新版本"，
        // 所以批号必须对整张表敏感——表里任何一项变，批号就变。
        const sortedBundleVers = {};
        for (const name of Object.keys(bundleVers || {}).sort()) {
            sortedBundleVers[name] = bundleVers[name];
        }
        // 批号的职责是「让已经打开的页面知道该更新了」，所以凡是会影响玩家用到的内容
        // 都必须进来。initBundles 单独算一维：它决定"进游戏前必须装哪几个包"，
        // 改了它但版本表没变时，老页面不会收到任何提示。
        // cdnAddress 同理：换域名后老页面还拿着旧地址下载。
        // shellFp 没有进来：shell 清单虽然排除了 index.html（不存在循环依赖），
        // 但要把它算进批号得把「算 shellFp」挪到「生成 index.html」之前，属于对
        // 产物落盘顺序的较大重排；而 shell 里几乎都是带内容 hash 的文件名，
        // URL 本身就是指纹，改了内容 index.html 的引用也跟着变。收益不抵风险，暂缓。
        const publishVersion = easymd5(runtimeVersion +
            engineVersion +
            JSON.stringify(initBundles) +
            JSON.stringify(cdnAddress) +
            JSON.stringify(sortedBundleVers));
        const libFflate = libHashedFilename('fflate', '.js', fflateCode);
        const libRuntime = libHashedFilename('bundle_runtime', '.js', runtimeCode);
        const libStorageAdapter = libHashedFilename('storage_adapter', '.js', storageAdapterCode);
        const libInstaller = libHashedFilename('bundle_installer', '.js', installerCode);
        const libNetwork = libHashedFilename('network_intercept', '.js', networkCode);
        const libRuntimeUpdateUi = libHashedFilename('runtime_update_ui', '.js', runtimeUpdateUiCode);
        const libPwaInstall = libHashedFilename('pwa_install', '.js', pwaInstallCode);
        const libRuntimeUpdateUiCss = libHashedFilename('runtime_update_ui', '.css', runtimeUpdateUiCssCode);
        const libZipcacher = libHashedFilename('zipcacher', '.js', cacherCode);
        let configjs = '<link rel="stylesheet" href="lib/' +
            libRuntimeUpdateUiCss +
            '">\n' +
            '<script type="text/javascript">\n' +
            'window.WebBundleZipper = window.WebBundleZipper || {};\n' +
            `(function (W) {\n` +
            `  W.initBundles = ${JSON.stringify(initBundles)};\n` +
            `  W.allBundles = ${JSON.stringify(bundleVers)};\n` +
            `  W.runtimeVersion = ${JSON.stringify(runtimeVersion)};\n` +
            `  W.engineVersion = ${JSON.stringify(engineVersion)};\n` +
            `  W.swVersion = ${JSON.stringify(runtimeVersion)};\n` +
            `  W.publishVersion = ${JSON.stringify(publishVersion)};\n` +
            `  W.cdnAddress = ${JSON.stringify(cdnAddress)};\n` +
            uiTextLine +
            '  W.writeJS = [];\n' +
            '  W.writeJSON = "";\n' +
            '  W.writeImport = "";\n' +
            '})(window.WebBundleZipper);\n' +
            '</script>\n' +
            `<script src="lib/${libFflate}"></script>\n` +
            `<script src="lib/${libRuntime}"></script>\n` +
            `<script src="lib/${libStorageAdapter}"></script>\n` +
            `<script src="lib/${libInstaller}"></script>\n` +
            `<script src="lib/${libNetwork}"></script>\n` +
            `<script src="lib/${libRuntimeUpdateUi}"></script>\n` +
            `<script src="lib/${libPwaInstall}"></script>\n`;
        // 注意：这里一律用函数形式替换。传字符串时，替换内容里的 $& / $' / $` / $1
        // 会被当成特殊替换模式，一旦命中就会把 config 拼坏、页面直接白屏。
        configjs = configjs.replace('W.writeJS = [];', () => `W.writeJS = ${jsArray};`);
        configjs = configjs.replace('W.writeJSON = "";', () => `W.writeJSON = ${JSON.stringify(jsonFileName)};`);
        if (srcImportFiles === null || srcImportFiles === void 0 ? void 0 : srcImportFiles[0]) {
            configjs = configjs.replace('W.writeImport = "";', () => `W.writeImport = ${JSON.stringify(srcImportFiles[0])};`);
        }
        indexHtml = indexHtml.replace(scriptHtml, () => configjs + '<script type="text/javascript">\n' + bootstrapCode + '\n</script>');
        indexHtml = patchSplashLogoPaths(indexHtml, result.dest);
        indexHtml = ensureViewportFitCover(indexHtml);
        fs_1.default.writeFileSync(path_1.default.join(result.dest, 'index.html'), indexHtml);
        log('patch index.html done', `writeJS=${jsArray}`, `writeJSON=${jsonFileName}`);
        // 哨兵：构建流程会改写 HTML 里的路径字面量，历史上把 UA 垫片里的 '.' 换成了
        // 入口脚本名（replace(/_/g, 'index.<hash>.js')），静默影响 iOS 版本号统计。
        if (/replace\(_\/g,\s*'index\.[0-9a-f]+\.js'\)/.test(indexHtml)) {
            log('[H5 Bundle Zipper] WARN: UA 垫片被构建流程改写（replace(/_/g, ".") 变成入口脚本名），iOS 版本号会失真，请检查 index.ejs');
        }
        // 压缩尚未复用的 Bundle；复用的 zip 在版本号确定前已经放好
        yield zipAllBundles(assetsDir, bundleVers || {}, new Set(reusedBundles));
        // 散文件默认保留：拦截器没命中时可以回源，作为兜底。
        // 只有 keepLooseFiles === false 才删，删之前仍以 zip 存在为前提。
        const keepLooseFiles = (pkgOptions === null || pkgOptions === void 0 ? void 0 : pkgOptions.keepLooseFiles) !== false;
        if (!keepLooseFiles && bundleVers && Object.keys(bundleVers).length > 0) {
            removeLooseBundleDirs(assetsDir, bundleVers);
        }
        else {
            log('keep loose bundle dirs (fallback for intercept miss)');
        }
        fs_1.default.writeFileSync(path_1.default.join(result.dest, 'lib/' + libFflate), fflateCode);
        fs_1.default.writeFileSync(path_1.default.join(result.dest, 'lib/' + libRuntime), runtimeCode);
        fs_1.default.writeFileSync(path_1.default.join(result.dest, 'lib/' + libStorageAdapter), storageAdapterCode);
        fs_1.default.writeFileSync(path_1.default.join(result.dest, 'lib/' + libInstaller), installerCode);
        fs_1.default.writeFileSync(path_1.default.join(result.dest, 'lib/' + libNetwork), networkCode);
        fs_1.default.writeFileSync(path_1.default.join(result.dest, 'lib/' + libRuntimeUpdateUi), runtimeUpdateUiCode);
        fs_1.default.writeFileSync(path_1.default.join(result.dest, 'lib/' + libRuntimeUpdateUiCss), runtimeUpdateUiCssCode);
        fs_1.default.writeFileSync(path_1.default.join(result.dest, 'lib/' + libPwaInstall), pwaInstallCode);
        fs_1.default.writeFileSync(path_1.default.join(result.dest, 'lib/' + libZipcacher), cacherCode);
        log('write runtime scripts', `runtimeVersion=${runtimeVersion}`, libZipcacher, libInstaller);
        // Shell 清单必须在 lib/*.js、index.html 全部落盘之后生成，否则 md5 是旧值。
        // 注意顺序：先 collect，再拿 shellFp，最后内联进 sw.js（bz-publish.json 不再带这份）。
        // Shell 缓存恒开启，不暴露构建面板开关；要临时关闭只能改这里的常量。
        const shellInfo = SHELL_CACHE_ENABLED
            ? (0, shellManifest_1.collectShellFiles)(result.dest)
            : { entries: [], total: 0, skipped: 0 };
        const shellFp = (0, shellManifest_1.shellFingerprint)(shellInfo.entries);
        log('shell manifest', `files=${shellInfo.entries.length}`, `size=${(shellInfo.total / 1024 / 1024).toFixed(1)}MB`, `shellFp=${shellFp}`, shellInfo.skipped > 0 ? `skipped=${shellInfo.skipped}(over cap)` : '');
        const releaseCommit = gitCommit();
        const releaseDirty = gitDirty();
        if (releaseDirty) {
            log('working tree is dirty: code built here is NOT exactly', releaseCommit);
        }
        fs_1.default.writeFileSync(path_1.default.join(result.dest, 'bz-publish.json'), JSON.stringify({
            v: publishVersion,
            runtimeVersion,
            engineVersion,
            releaseId: `${new Date().toISOString()}#${releaseCommit || 'nogit'}${releaseDirty ? '+dirty' : ''}`,
            gitCommit: releaseCommit,
            gitDirty: releaseDirty,
            initBundles,
            allBundles: bundleVers,
            // shell 清单只在 sw.js 里内联一份：SW 启动时直接拿，不额外请求；
            // bz-publish.json 里再放一份没人读，纯占体积，故不写。
            reusedBundles,
            looseFiles: keepLooseFiles,
            builtAt: Date.now(),
        }, null, 2));
        log('write bz-publish.json', `publishVersion=${publishVersion}`, `shellFp=${shellFp}`);
        fs_1.default.writeFileSync(path_1.default.join(result.dest, 'sw.js'), `const BUNDLE_ZIPPER_SW_VERSION = "${runtimeVersion}";
const BUNDLE_ZIPPER_PUBLISH_VERSION = "${publishVersion}";
importScripts("./lib/${libFflate}", "./lib/${libRuntime}", "./lib/${libStorageAdapter}", "./lib/${libZipcacher}");
(self.WebBundleZipper = self.WebBundleZipper || {}).SW.init({ swVersion: "${runtimeVersion}", knownBundles: ${JSON.stringify(bundleVers)}, initBundles: ${JSON.stringify(initBundles)}, shell: ${JSON.stringify(shellInfo.entries)} });
`);
        log('write sw.js');
        if (bundlePlans.length > 0) {
            yield (0, bundleReuse_1.rememberPackedBundles)({
                cacheDir: (0, bundleReuse_1.projectCacheDir)(),
                assetsDir,
                plans: bundlePlans,
            });
            log('bundle cache updated', (0, bundleReuse_1.projectCacheDir)());
        }
        log('skip web.zip pack (disabled for large projects)');
        // macOS 会在打包目录里留下 .DS_Store，清掉避免跟随上传
        for (const junk of ['.DS_Store', 'assets/.DS_Store']) {
            const junkPath = path_1.default.join(result.dest, junk);
            if (fs_1.default.existsSync(junkPath)) {
                fs_1.default.rmSync(junkPath, { force: true });
            }
        }
        // ── 产物自检（最后一步，所有文件都已落盘）──────────────────
        // 不通过就 throw：Cocos 构建面板标红，产物目录虽在，但明确标记为未通过。
        // 宁可这次构建"失败"，也不要带着坏包去上传、发布。
        const report = (0, verifyBuild_1.verifyBuildOutput)(result.dest);
        for (const item of report.warns) {
            log('verify warn', `[${item.code}]`, item.message);
        }
        if (!report.ok) {
            for (const item of report.errors) {
                log('verify error', `[${item.code}]`, item.message);
            }
            throw new Error(`[H5 Bundle Zipper] 产物自检未通过：${report.errors.length} 项错误` +
                `（${report.checks} 组通过，用时 ${report.ms}ms），明细见上方 [verify error] 日志。`);
        }
        log('verify passed', `${report.checks} checks`, report.warns.length ? `${report.warns.length} warns` : '', `${report.ms}ms`);
        log('onAfterBuild done', `${Date.now() - buildT0}ms`, result.dest);
    });
}
function unload() {
    console.log(`[${md5Check_1.PACKAGE_NAME}] Unload in builder.`);
}
