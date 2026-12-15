# Web Bundle Zipper — 业务层使用文档

适用版本：`1.0.33+`（Bundle 复用从 `1.0.42` 起）  
适用平台：Cocos Creator 3.8 · `web-mobile`  
插件目录：`extensions/web-bundle-zipper`

> 业务与配置统一挂在 `window.WebBundleZipper` 下（含内部模块 `Runtime` / `Storage` / `Installer` / `Network` / `UI` / `SW`），避免顶层全局污染。

---

## 1. 插件做什么

构建时把每个 Asset Bundle 打成 `assets/{bundle}.{md5}.zip`。  
运行时：

1. 启动预装配置的 **initBundles**（下载 zip → fflate 解压 → 写入本地缓存）
2. 拦截游戏对 Bundle 资源的网络请求，优先走本地缓存（对齐引擎：XHR / fetch / `Image.src` / `Script.src` / `Audio.src`；有 SW 时由 SW 拦截）
3. 业务层可随时 `installBundle` 安装其它 Bundle（如 `lobby`）

**只处理** `assets/` 下的业务 Bundle。引擎脚本（`src/`*、*`cocos-js/` 等）不缓存、不拦截。

---



## 2. 构建侧准备（策划/程序一次配置）

1. 构建平台选 **web-mobile**
2. 勾选 **MD5 Cache**（必须）
3. 构建面板启用插件 **ableExtension**
4. 配置项建议：


| 配置项                      | 建议                             | 说明           |
| ------------------------ | ------------------------------ | ------------ |
| 初始缓存 Bundle（initBundles） | 如 `main,internal`（完全按填写，不自动追加） | 启动时预装，进游戏前完成 |
| 加速地址                     | 可选 CDN 根地址                     | 资源与站点分离时填写   |


构建成功后，`index.html` 会注入（示例）：

```js
window.WebBundleZipper = window.WebBundleZipper || {};
(function (W) {
  W.initBundles = ["main","internal"];
  W.allBundles = { "internal":"9e58a", "lobby":"13877", "main":"26bdb", "resources":"e4c05" };
  W.runtimeVersion = "...";
  W.publishVersion = "...";
  // ...
})(window.WebBundleZipper);
```

业务层一般**不需要**读配置字段；按需安装时用 Bundle 名即可。访问方式：`window.WebBundleZipper.xxx`。

### 构建后自检（自动执行，失败会阻断构建）

`onAfterBuild` 的最后一步会跑一遍产物自检（`source/verifyBuild.ts`），共十组：

| 编号 | 内容 |
|---|---|
| CV01 / CV02 | `publishVersion` 三处、`runtimeVersion` 四处一致 |
| CV03 | `index.html` 内联表 / `bz-publish.json` / `sw.js` 三张版本表完全相同 |
| CV04 | `lib/` 文件名里的 hash 等于文件内容 md5 |
| CV05 | `sw.js` 的 `importScripts` 目标文件都在 |
| CV06 | shell 清单里每个文件都真实存在 |
| CV07 / CV08 | `img/*`、`src/effect.bin` 都在 shell 清单里 |
| CV09 | 版本表里每个 bundle 都有 zip，且文件头是 `PK` |
| CV10 | `initBundles` 都在版本表里 |

通过时日志：`[web_bundle_zipper] verify passed 11 checks 22ms`
失败时逐条 `[verify error] [CVxx] …`，随后构建面板标红、构建终止。

看到失败先看 `CV` 编号，对照上表定位。**不要绕过它直接去上传** —— 上传插件不读自检结果，只认目录里有什么文件。完整说明见 `docs/Web发布与更新链路.md` 第 0 段。

### 未改动的 Bundle 沿用上一版 zip

Cocos 的 `bundleVers` 是 `config.json` 的哈希。包内资源没变时，这个哈希仍可能变化，zip 文件名会从 `assets/hall.a1b2c.zip` 变成 `assets/hall.f9e01.zip`。上传工具按完整路径和整文件 MD5 对比，对不上上一版就会把整个 zip 重新上传。

从 `1.0.42` 起，插件在打包前为每个 Bundle 计算稳定指纹：

- 除根目录 `config.*.json` 以外的文件：按相对路径排序，记录路径、大小和内容 MD5
- `config.*.json`：解析后按键名递归排序再计算 MD5

指纹与本机缓存一致时：

- zip 使用上一版的原始字节，文件名仍是上一版的 `assets/{bundle}.{旧版本}.zip`
- settings 里的 `bundleVers`、`allBundles`、`sw.js` 的 `knownBundles`、`bz-publish.json` 都写回这个旧版本号
- 包目录里的 `config.{新版本}.json` 会改名为 `config.{旧版本}.json`；
- **`assets/{bundle}/` 散文件默认保留**，作为拦截器没命中时的回源兜底（见下文"散文件兜底"）。只有构建选项 `keepLooseFiles: false` 才会在 zip 确认存在后删除散目录

指纹不一致，或本机还没有该 Bundle 的缓存时，按 Cocos 本次版本号重新打包。

缓存目录：`local/web-bundle-zipper-cache/`（`index.json` 加 `zips/{bundle}.zip`）。它在项目的 `local/` 下，不进版本库。构建日志里 `bundle <name>: reuse` 表示沿用，`changed` / `no-cache` 表示本次会重新打包。`bz-publish.json` 的 `reusedBundles` 列出沿用的包名。

上传侧不用改。路径和 MD5 都与上一版相同时，现有上传工具会做桶内复制。第一次启用、换了构建机，或删掉缓存目录后，下一版会重新上传这些 zip，并重新建立缓存。缓存要留在实际拿去上传的那台构建机上。

---



## 3. 启动流程（业务必须知道）

```
打开页面
  → 插件版本校验（必要时弹「OK」更新）
  → 显示「Loading resources」全屏进度条
  → 预装 initBundles（main / internal …）
  → bootGame（启动 Cocos 引擎）
  → 业务代码运行
  → 【业务调用】WebBundleZipper.closeInitBundlesLoading()  ← 关掉预装进度条
```

要点：

- 预装进度条**不会自动关闭**
- 引擎已启动、首场景可交互后，由业务关闭



### TypeScript 示例（推荐挂在主入口）

```typescript
// assets/scripts/main.ts 或首个常驻组件 onLoad / start

type WebBundleZipperApi = {
    closeInitBundlesLoading?: () => void;
    installBundle?: (bundleName: string) => void;
    checkBundleVersion?: (bundleName: string) => Promise<0 | 1>;
    cleanBundle?: (bundleName: string) => void;
    cleanAllBundles?: () => void;
    onBundleInstallProgress?: (bundleName: string, progress: number) => void;
    onBundleInstallSuccess?: (bundleName: string) => void;
    onBundleInstallError?: (bundleName: string, error: Error) => void;
    onBundlesCleanFinish?: () => void;
};

declare global {
    interface Window {
        WebBundleZipper?: WebBundleZipperApi;
    }
}

function bz(): WebBundleZipperApi {
    return window.WebBundleZipper || {};
}

@ccclass('main')
export class main extends Component {
    start() {
        this.scheduleOnce(() => {
            bz().closeInitBundlesLoading?.();
        }, 0);
    }
}
```

更稳妥的时机示例：

- 首个大厅场景 `onLoad` / `onEnable`
- 登录完成、可点击主界面时
- 自定义 Splash 结束回调里

```typescript
function hideBundleLoading() {
    window.WebBundleZipper?.closeInitBundlesLoading?.();
}
```

非 Web 或未启用插件时，`window.WebBundleZipper` 可能不存在，务必用可选链或判断。

---



## 4. 全局 API 一览

全部挂在 `window.WebBundleZipper` 上（下文简称 `W`）。


| API                           | 类型                           | 说明                                 |
| ----------------------------- | ---------------------------- | ---------------------------------- |
| `W.installBundle(name)`       | `(name: string) => void`     | **同步触发**安装；结果只走回调，不返回 Promise      |
| `W.checkBundleVersion(name)`  | `(name: string) => Promise<0 | 1>`                                |
| `W.onBundleInstallProgress`   | `(name, progress) => void`   | `progress ∈ [0,1]`                 |
| `W.onBundleInstallSuccess`    | `(name) => void`             | 解压写入完成                             |
| `W.onBundleInstallError`      | `(name, error) => void`      | 失败                                 |
| `W.cleanBundle(name)`         | `(name: string) => void`     | 删除该 Bundle 所有版本缓存                  |
| `W.cleanAllBundles()`         | `() => void`                 | 清空插件管理的全部 Bundle 缓存                |
| `W.onBundlesCleanFinish`      | `() => void`                 | `cleanAllBundles` 结束后（成功/失败都会尽量调用） |
| `W.closeInitBundlesLoading()` | `() => void`                 | 关闭启动预装进度层                          |


---



## 5. 按需安装 Bundle（核心用法）



### 5.1 推荐顺序

```
1. checkBundleVersion('lobby')  → 0 则直接 loadBundle；1 则继续
2. 设置 onBundleInstallProgress / Success / Error（可选但建议）
3. installBundle('lobby')
4. 等 Success（或 progress === 1）
5. assetManager.loadBundle('lobby', ...)
```

**先 install 再 loadBundle**，否则首次仍会打大量零散 HTTP，缓存也写不完整。

```typescript
async function ensureBundleReady(bundleName: string): Promise<void> {
    const W = window.WebBundleZipper;
    if (typeof W?.checkBundleVersion !== 'function') return;
    const need = await W.checkBundleVersion(bundleName);
    if (need === 0) return;
    await new Promise<void>((resolve, reject) => {
        const prevOk = W.onBundleInstallSuccess;
        const prevErr = W.onBundleInstallError;
        W.onBundleInstallSuccess = (name) => {
            prevOk?.(name);
            if (name === bundleName) {
                W.onBundleInstallSuccess = prevOk;
                W.onBundleInstallError = prevErr;
                resolve();
            }
        };
        W.onBundleInstallError = (name, err) => {
            prevErr?.(name, err);
            if (name === bundleName) {
                W.onBundleInstallSuccess = prevOk;
                W.onBundleInstallError = prevErr;
                reject(err);
            }
        };
        W.installBundle?.(bundleName);
    });
}
```



### 5.2 完整示例

```typescript
import { assetManager, AssetManager } from 'cc';

function installThenLoadBundle(bundleName: string): Promise<AssetManager.Bundle> {
    return new Promise((resolve, reject) => {
        const W = window.WebBundleZipper;
        if (typeof W?.installBundle !== 'function') {
            // 非 Web / 插件未启用：直接 loadBundle
            assetManager.loadBundle(bundleName, (err, bundle) => {
                if (err || !bundle) reject(err || new Error('loadBundle failed'));
                else resolve(bundle);
            });
            return;
        }

        const prevProgress = W.onBundleInstallProgress;
        const prevSuccess = W.onBundleInstallSuccess;
        const prevError = W.onBundleInstallError;

        const restore = () => {
            W.onBundleInstallProgress = prevProgress;
            W.onBundleInstallSuccess = prevSuccess;
            W.onBundleInstallError = prevError;
        };

        W.onBundleInstallProgress = (name, progress) => {
            prevProgress?.(name, progress);
            if (name === bundleName) {
                // 更新业务自己的 UI 进度条
                // ui.setProgress(progress);
            }
        };

        W.onBundleInstallSuccess = (name) => {
            prevSuccess?.(name);
            if (name !== bundleName) return;
            restore();
            assetManager.loadBundle(bundleName, (err, bundle) => {
                if (err || !bundle) reject(err || new Error('loadBundle failed'));
                else resolve(bundle);
            });
        };

        W.onBundleInstallError = (name, error) => {
            prevError?.(name, error);
            if (name !== bundleName) return;
            restore();
            reject(error);
        };

        // 同步触发；已缓存最新版时会立刻 Success
        W.installBundle(bundleName);
    });
}

// 使用
async function enterLobby() {
    try {
        const bundle = await installThenLoadBundle('lobby');
        // bundle.load('prefab/Lobby', Prefab, ...)
    } catch (e) {
        console.error('lobby install/load failed', e);
    }
}
```



### 5.3 注意点

1. `installBundle` **不返回 Promise**
  结果只通过 `onBundleInstallSuccess` / `onBundleInstallError` 通知。上面示例用临时回调包成了 Promise，便于 `async/await`。
2. **同名并发会合并**
  多次快速调用 `installBundle('lobby')`，内部只跑一次安装；但 Success/Error 仍按回调通知。临时改写全局回调时注意与其它逻辑冲突（示例里用 `prev*` 链式调用更安全）。
3. **已是最新 MD5**
  不会重复下载，几乎立刻 `progress=1` + Success。
4. **未 install 的 Bundle**
  缓存没命中时现在会**回源拉散文件**（兜底），但不会把回源结果写进 bundle 缓存；只有 zip 安装才会写缓存。构建时若把 `keepLooseFiles` 设为 `false`，散文件不存在，回源会 404。

---



## 6. 清理缓存

```typescript
const W = window.WebBundleZipper;

// 清某一个 Bundle 的全部版本
W?.cleanBundle?.('lobby');

// 清插件管理的全部 Bundle（最终兜底）
if (W) {
    W.onBundlesCleanFinish = () => {
        console.log('all bundle caches cleaned');
    };
    W.cleanAllBundles?.();
}
```

一般业务用不到。版本更新由插件启动时的 Update Now / 静默清理处理。  
客户端资源错乱时，可提供「清除缓存」按钮调用 `cleanAllBundles()`，再刷新页面。

---



## 7. Update（用户可见行为）

弹框**仅「OK」一键**（无取消/稍后）。以下任一情况会弹出：

1. 插件运行时脚本变更（`runtimeVersion`）
2. `initBundles` 列表或 MD5 变更
3. 相对已确认快照，构建清单整体指纹变化

用户点「OK」后：清理过期缓存 → 重装 initBundles → 写确认快照 → **reload**。  
若快照已确认但本地仍有残留旧 cache，会**静默清理**，不再弹窗（避免循环弹 Update）。  
业务层通常**不用写代码**；确保 reload 后仍会走你的 `closeInitBundlesLoading()` 即可。

### 自定义界面文案（含按钮）

玩家能看到的每一句文案都由 `files/runtime_update_ui.js` 里的 `DEFAULT_TEXT` 提供，默认英文。要改语言或措辞：

1. 复制 `ui-text.example.json` 为 `ui-text.json`（放在扩展目录，和 `files/` 同级）
2. 只写要改的键，没写的继续用默认英文
3. 重新构建 web 工程 —— 构建时会把 JSON 内联成 `window.WebBundleZipper.uiText`

```json
{
  "updateAvailable": "发现新版本，请更新后继续游戏",
  "updateNowButton": "知道了",
  "reloadButton": "重新加载",
  "initInstallFailed": "启动资源加载失败，请检查网络后重试"
}
```

可用键（30 个）分三组：

- 流程文案：`updateAvailable`、`updateNowButton`、`updateOfflineHint`、`updating`、`updateFailed`、`updateFailedWithReason`、`retryButton`、`reloadButton`、`loadingResources`、`loadingBundle`、`slowNetwork`、`releaseNotReady`、`updateFallback`
- 失败标题：`startupFailed`、`startupFailedWithReason`、`initInstallFailed`、`startupTimeout`、`engineLoadFailed`、`storageUnavailable`、`cacheUnavailable`
- 失败原因（失败态第二行）：`initFailDetail`、`failReasonHttp`、`failReasonTimeout`、`failReasonNetwork`、`failReasonStorage`、`failReasonUnzip`、`failReasonCrc`、`failReasonMissing`、`failReasonIncomplete`、`failReasonUnknown`

占位符：`loadingBundle` 用 `{bundle}` `{index}` `{total}`，`startupFailedWithReason` / `updateFailedWithReason` / `failReasonUnknown` 用 `{reason}`，`failReasonHttp` 用 `{status}`，`initFailDetail` 用 `{bundle}` `{version}` `{reason}`。

失败态默认长这样，第二行是给玩家和客服都能用的定位信息：

```
Failed to load startup resources
main 0913f · download failed, HTTP 500
[ Reload ]
```

原因按优先级归类：CRC 坏包 → HTTP 状态码 → 超时 / 慢到硬上限 → 存储不足 → 解包失败（含 zip 其实是 HTML 页）→ 条数不足 → 断网 → 其他（带原始消息前 80 字）。完整 URL、堆栈只进控制台日志。

JSON 写坏时构建日志会告警并退回默认文案，不会阻断构建。运行时也可以在任何脚本之前设 `window.WebBundleZipper.uiText = {...}`。

### 移动端 / WebView 注意

- 发布刷新熔断依赖 URL 参数（`bzv` / `_bzforce` / `_bzts`），**不依赖** sessionStorage（兼容无痕模式）
- Cache/IDB 不可用落到 memory 时，强制走**页面拦截**（不 defer SW）
- 页面拦截的 blob URL 有 LRU 上限，降低低端机 OOM 风险
- 正式环境请用 **HTTPS**；CDN 与页面同 scheme

---



## 8. 存储与环境差异（排查用）


| 环境                           | 常见表现                                          |
| ---------------------------- | --------------------------------------------- |
| `http://127.0.0.1` / `https` | 优先 **Cache API**（Application → Cache Storage） |
| `http://192.168.x.x`         | Cache/SW 常不可用 → 降级 **IndexedDB**              |
| 都不可用                         | 会话 **内存**（刷新丢失）                               |


控制台可搜：

```
[BundleZipper] storage persistent=cache|indexeddb|memory
[BundleZipper] installBundle start ...
[BundleZipper] installBundle done ...
```

开启更细日志（拦截命中 / write-through 等，含页面拦截与 SW 模式）：

- **仅支持**地址栏加 `?bzdebug=1` 后刷新  
例如：`https://host/web-mobile/index.html?bzv=xxx&bzdebug=1`
- 开启后控制台会出现 `[BundleZipper][debug]` 前缀日志  
（页面：`page intercept cache hit`；SW：`SW intercept cache hit`）

关闭：去掉 URL 中的 `bzdebug=1` 后刷新。

说明：未开 debug 时，你只会看到 `page XXX intercept installed` 这类安装日志，看不到每次资源拦截明细。

### 发布版本号（`bzv`）

每次构建会生成：

- `index.html` 内嵌 `WebBundleZipper.publishVersion`
- 根目录 `bz-publish.json`（`{ "v": "..." }`）

启动时用 `cache: 'no-store'` 拉取 `bz-publish.json`，若与页面内嵌版本或 URL 中的 `bzv` 不一致，会自动跳转到：

`...?bzv=<新版本>`

用查询参数破坏旧 `index.html` 缓存，避免重新部署后仍去下载已下线的 `{bundle}.{旧md5}.zip`。

若 CDN **忽略 query**，首次 `bzv` 跳转后仍可能是旧页：插件会再带 `_bzforce=时间戳` 强刷一次。  
运维建议：对 `bz-publish.json`、`index.html` 配置短缓存/`no-cache`，或发版时 purge。

## 9. 推荐业务接入清单

- [ ] 首场景就绪后调用 `WebBundleZipper.closeInitBundlesLoading()`
- [ ] 远程/按需 Bundle：统一走「installBundle → Success → loadBundle」
- [ ] 给 `installBundle` 做业务进度 UI（可选，与启动全屏进度分开）
- [ ] 非 Web 平台对 `window.WebBundleZipper?.installBundle` 做存在性判断
- [ ] 正式环境用 HTTPS 或至少 `127.0.0.1` 验证 Cache/SW；局域网 IP 仅作降级联调

---



## 10. 常见问题

**Q: 资源没改，版本更新仍上传了全部 Bundle zip？**  
A: 看构建日志。`no-cache` 表示这台机器还没有 `local/web-bundle-zipper-cache`，这一版会重新打包并上传，成功后才会复用。`changed` 表示指纹变了（包内文件或 config 内容有变化）。`reuse` 才表示 zip 字节和版本号沿用上一版，上传时应走复制。不要在上传完成前删掉该缓存。

**Q: 进度条一直不关？**  
A: 必须业务调用 `WebBundleZipper.closeInitBundlesLoading()`，插件不会在 `bootGame` 后自动关。

**Q:** `loadBundle` **后仍大量小文件请求？**  
A: 可能没先 `installBundle`，或装的不是当前 `allBundles` 里的 MD5 版本；看 Network 是否有对应 `assets/{name}.{md5}.zip`。

**Q: 换部署路径后出现多个 Service Worker？**  
A: `1.0.20+` 启动时会注销同 origin 下、非当前 scope 的本插件 `sw.js`，只保留当前部署路径对应的 SW；若旧 SW 正在控制页面，会自动 reload 一次完成接管。

**Q: 能否** `await installBundle()`**？**  
A: 原生 API 是同步触发 + 回调。用本文第 5.2 节封装成 Promise 即可。

---



## 11. 最小接入模板（可直接拷）

```typescript
/** 关闭启动预装进度 */
export function closeInitLoading() {
    window.WebBundleZipper?.closeInitBundlesLoading?.();
}

/** 安装并加载 Bundle */
export function loadCachedBundle(bundleName: string): Promise<import('cc').AssetManager.Bundle> {
    const { assetManager } = require('cc') as typeof import('cc');
    return new Promise((resolve, reject) => {
        const finishLoad = () => {
            assetManager.loadBundle(bundleName, (err, bundle) => {
                if (err || !bundle) reject(err || new Error('loadBundle failed: ' + bundleName));
                else resolve(bundle);
            });
        };

        const W = window.WebBundleZipper;
        if (typeof W?.installBundle !== 'function') {
            finishLoad();
            return;
        }

        const prevS = W.onBundleInstallSuccess;
        const prevE = W.onBundleInstallError;
        W.onBundleInstallSuccess = (name) => {
            prevS?.(name);
            if (name !== bundleName) return;
            W.onBundleInstallSuccess = prevS;
            W.onBundleInstallError = prevE;
            finishLoad();
        };
        W.onBundleInstallError = (name, err) => {
            prevE?.(name, err);
            if (name !== bundleName) return;
            W.onBundleInstallSuccess = prevS;
            W.onBundleInstallError = prevE;
            reject(err);
        };
        W.installBundle(bundleName);
    });
}
```

使用：

```typescript
// 游戏可交互时
closeInitLoading();

// 进大厅
const lobby = await loadCachedBundle('lobby');
```



## 散文件兜底（keepLooseFiles，默认开启）

拦截只能覆盖"能被拦到的请求"。页面模式下要 patch `fetch` / `XHR` / DOM `src` / CSS `url()`，遇到 canvas 取像素、WebAudio、动态 `import()` 之类的路径仍可能漏；SW 模式下未受控页面也不会被拦。

所以产物默认**同时保留 zip 和 `assets/{bundle}/` 散文件**：

- 命中缓存 → 从缓存返回，和以前完全一样；
- 未命中 → 回源拉 `assets/{bundle}/...` 散文件，记一条 `warn`（同一 URL 只打一次，最多 50 条）；
- 只有回源也失败，才会真的 404。

### 怎么知道兜底有没有被触发

兜底本身应该"永远用不到"。真用了，就是拦截有漏网。两处都能查：

```js
// 页面拦截（页面模式）
BundleZipper.Network.fallbackReport();
// { hits: 3, samples: ['https://.../assets/hall/index.0f455.js', ...] }
```

```js
// Service Worker：在 SW 控制台或页面里发消息
navigator.serviceWorker.controller.postMessage({ what: 'fallbackReport', id: 1 });
// 回包 { what: 'fallbackReport', hits: 3, samples: [...] }
```

`hits` 在生产环境应为 0。非 0 时按 `samples` 里的 URL 定位是哪个 bundle、哪条加载路径没被拦住（常见是 WebWorker 内 fetch、`new Image()` 直接设 `src`、或 `.wasm` 之类的非标准扩展名）。

代价是构建目录从约 2 GB 变成约 4 GB，每个发布前缀在桶里也占约 4 GB。不需要兜底时，在构建 profile 里加 `"keepLooseFiles": false` 即可回到"只传 zip"的老行为。`bz-publish.json` 的 `looseFiles` 字段记录本次是否保留。



## 版本切换：CloudFront origin path（`stable.json` 已移除）

发布目录是带版本号的前缀（`app2/h5/v48/`），入口 HTML 固定指向某一版。**切流动作由 CloudFront 的 origin path 完成**：发版后把 distribution 的 origin path 从 `/app2/h5/v47` 改成 `/app2/h5/v48`，新访客拿到的就是新版本入口。

12-07 之前这里还有一套 `stable.json` 指针（父目录 JSON 记录"当前对外版本"，运行时 `ensureStableVersion()` 自己读、自己跳），现已整条删除：

- 它和 origin path 是两套"当前版本"真相，不同步就互相打架；
- 每次冷启动多一次 `no-store` 请求 + 一次目标探测，都压在启动关键路径上；
- 回滚真正要动的仍然是 CloudFront，指针没带来额外能力。

删除涉及：`bootstrap.js` 的 `currentVersionDir` / `stableRedirectAllowed` / `redirectToVersion` / `ensureStableVersion` 与 `start()` 里的调用、`?bzversion=` 和 `_bzstable` 参数；`web-upload` 的 `src/core/stable.ts`、`AppConfig.promoteStable` 字段与面板勾选框。

**别删错的地方**：`bundle_runtime.js` 的 `toStableCachePath` / `toStableCacheUrl` / `migrateAbsoluteKeysToStable` 与指针无关，它们是**缓存 key 归一化**（把带版本前缀的路径折成稳定形式，让 v47 → v48 后 Cache Storage 继续命中）。删了会让所有老用户重下全量包。

### 切流 / 回滚 checklist

1. 上传完成（增量传输 + 自动失效 `index.html` / `bz-publish.json` / `sw.js` / `manifest.webmanifest`）；
2. CloudFront 改 origin path 指向新版本目录（控制台或 `aws cloudfront update-distribution` 改 `OriginPath`）；
3. 打开首页核对：`index.html` 内联的 `publishVersion` 与 `bz-publish.json` 的 `v` 相同，控制台无 `publishVersion mismatch`；
4. 回滚 = origin path 指回上一版目录 + 再失效一次入口文件。已在新版本里跑着的会话不被打断，缓存按 `{bundle}.{version}` 隔离，回滚不会重新下载大包。

### 调试

```js
BundleZipper.api().checkPublishVersion();   // 手动跑一次版号校验，返回 true 表示"已决定重载"
BundleZipper.api().classifyUpdate();        // 看当前会走哪一档（shell / runtime / init / data / none）
```

---

## 多标签存活判定（Web Locks）

以前判断"还有没有别的标签在跑"，靠 `localStorage` 里每 5 s 一次的存活心跳（`BundleZipper.tabs`，20 s 过期）。问题有两个：心跳写得太频繁，而且标签崩掉/被冻结后要等 20 s 才认为它死了，这期间不敢清理旧版本缓存。

现在优先用 Web Locks：

- 每个标签启动时 `navigator.locks.request('bz-tab:' + 随机id, () => new Promise(() => {}))`，**永久持有**这把锁，标签页被关掉/崩溃时浏览器自动释放；
- 判断时 `navigator.locks.query()` 枚举 `held` 里的 `bz-tab:*`，出现非本标签的锁名就说明还有别的标签活着；
- 拿不到 `navigator.locks`（老 WebView、Service Worker 环境）→ 自动回落到原来的心跳逻辑，行为不变。

Service Worker 里没有 `document`，强制走心跳，不会误判。

对业务的影响：清理旧版本缓存（`purgeStaleVersions`）会更"敢"删——判定从"20 s 内有没有心跳"变成"现在有没有别人真的拿着锁"。

### 缓存保留策略：只留当前版本

手机配额有限，所以定案为**只保留新版本要用的缓存，不为回滚保留旧版本**。判据就是缓存名 `__bundle_zipper__.{bundle}.{version}` 与当前版本表逐条比对：

| 情况 | 处理 |
|---|---|
| `name` 与 `version` 都和当前表一致 | 保留（当前版本要读） |
| 表里没有这个 `name`，或版本不同 | 删除 |
| 受管前缀但解析不出 `{name,version}` 的孤儿 key | 删除（运行时永不命中） |
| `__bundle_zipper_meta__` | 保留（索引本身） |

删除发生在三处：确认更新后、装新包之前（先腾空间再下载）；日常启动时发现 stale 就静默清一次；首启有脏缓存时同样清一次。**唯一例外**是别的标签还活着（`hasOtherLiveTabs()`）——整轮跳过，避免把正在用的包删掉让那个标签重下；所有标签关掉后的下一次冷启动会补删。

配额真的写满时还有一层兜底：`put` 抛 `QuotaExceededError` → 按 LRU 把非 init 包挤到 session 层（`initBundles` 有保护分），仍失败则降级为仅本次会话可用。

因为 key 带内容 hash，"只留当前版本"并不会让回滚变贵：v47 → v48 只改了 `main`，正向升级和回滚都只动这 352 KB，其余 92 个包两版同名同 key。

---

## 大包安装的内存（流式解压）

老路径是 `fetch → arrayBuffer（整个 zip 进内存）→ fflate.unzip（整包解压出全部条目）→ 逐条写缓存`，`game1261` 这种 189 MB 的包，峰值要同时压着 **189 MB 压缩包 + 191 MB 解压结果**，低端机直接 OOM。

现在改成流式：

```
fetch → response.body.getReader() 分块（默认 64 KB）
      → fflate.Unzip + UnzipInflate 边收边解
      → 每个条目解完立刻写缓存（串行，避免并发写把内存顶上去）
      → 在途字节超过 MAX_INFLIGHT = 32 MB 就暂停喂数据（背压）
```

实测（同一 harness、`game1261.223eb.zip`，348 个条目 / 191 MB 解压后）：峰值 RSS 从 **441 MB 降到 260 MB**，解压结果不再整包驻留。

两个实现细节值得记一下：

- **必须用同步 `UnzipInflate`，不能用 `AsyncUnzipInflate`**。后者会为每个条目起一个 Web Worker（Node 里直接 `Worker is not defined`），千级文件反而更慢，而且部分 WebView 禁 blob worker。同步 inflate 按 64 KB 块跑，单块开销很小。
- 浏览器不支持 `response.body`（很老的 WebView）或者 `fetch` 被拦截层代理掉时，`canStreamUnzip()` 返回 false，自动退回原来的整包路径，功能不受影响，只是内存回到老样子。

进度回调不变，尾值是 `0.99 → 1`。

---

## 已删除的文件（别再去引用）

这三个文件从 `files/` 移除，构建时不再注入，仓库里也没有任何引用：

| 文件 | 原行数 | 为什么删 |
|---|---|---|
| `page_cacher.js` | 458 | 早期页面缓存实现，已被 `network_intercept.js` 取代 |
| `sw_register.js` | 1777 | Service Worker 注册 + 缓存管理的旧版本，现由 `zipcacher.js` 承担 |
| `bundle_cache_core.js` | 940 | 缓存核心的旧抽象，逻辑已并入 `storage_adapter.js` |

`files/` 现在只有 9 个 js：`bootstrap`、`bundle_runtime`、`storage_adapter`、`bundle_installer`、`network_intercept`、`runtime_update_ui`（+ css）、`pwa_install`、`zipcacher`、`fflate.min`。

如果外部有脚本按文件名去 fetch 这几个 lib，会 404 —— 检查一下有没有人手工拼过 `lib/page_cacher.<hash>.js`。

## 上线约束（12-09 加固后新增）

### 固定名资源必须走 invalidation

`img/*` 和 `src/effect.bin` 的文件名不含内容 hash，而游戏 distribution 的缓存策略是 `Managed-CachingOptimized`（`QueryStringsConfig: none`）。运行时拼的 `?bzmd5=` 只影响 SW / 浏览器缓存键，**CloudFront 边缘不区分查询串**，所以改图后边缘最长 24 小时仍发旧内容。

`web-upload` 的失效批次已经包含 `/{prefix}/img/*`、`/img/*`、`/{prefix}/src/effect.bin`、`/src/effect.bin`，每次发版 12 条。手工发布时别只失效 4 个入口文件。

### 更新顺序：先装后删

`performUpdate()` 现在的顺序是 **探测 → 装新 → 删旧 → 写快照**。不要在 `purgeStaleVersions()` 前后调换位置：先删的话，弱网装包失败会把用户卡进"每次启动都失败"的循环。

### 装包前的可用性探测

`probeReleaseRemotes()` 会对还没装好的 init 包发一次 `HEAD`（失败退化为 `Range: 0-0`）。返回不可达时抛 `bz-code: release-not-ready`，页面只弹一条 toast 并继续用旧版本启动 —— 这是为"旧 HTML + 新 bz-publish"的一秒窗口兜底。

### SW 生命周期

`install` 不再 `skipWaiting()`，新 SW 停在 waiting；只有 `performUpdate()` 末尾的 `registerSw({ activateWaiting: true })` 会激活它。这样老页面在 reload 前一直由旧 SW 服务，不会出现"失去 controller → 请求回源新版本散文件"的混用窗口。

### 会话层（内存）上限

session fallback 固定 1024 MB：超限先清别的包，单包本身超限就抛 `QuotaExceededError`，让安装明确失败并提示。不要把这个上限调大到接近设备内存 —— 那会把"安装失败"变成"整页被浏览器杀掉"。

### 凭据

`config/web-upload.json` 已从 git 索引移除并加入 `.gitignore`。配置里可以写：

- `env:S3_ACCESS_KEY_ID` / `env:S3_SECRET_ACCESS_KEY`
- `awsprofile:default`（读 `~/.aws/credentials`）

解析只发生在运行时，不会把真值写回配置文件。历史提交里已有旧的明文，建议轮换那对密钥。

### 自检

```js
BundleZipper.telemetry()      // 最近 60 条 startup / install / update 事件
BundleZipper.shellReport()    // shell 缓存铺了多少
window.__bzTelemetrySink = (r) => sendBeacon('/log', JSON.stringify(r));
```
