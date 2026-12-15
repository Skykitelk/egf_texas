/**
 * UA 垫片行为自测
 *
 * 被测对象不是插件代码，而是构建模板 `build-templates/web-mobile/index.ejs` 里
 * 的 `__bzSimpleUAResult()` 与 `getBrowserDeviceInfo()`。这两段一旦写坏，
 * 插件自己发现不了（它们不进 lib/、也不进 zip），所以单独拉出来测。
 *
 * 覆盖两条历史坑：
 *  1. iOS 版本号里的下划线必须变成点号。模板里若写裸点号字符串，Cocos 构建会
 *     把它当成「当前目录」路径，替换成入口脚本名 → 版本号变成乱码。现已改用
 *     String.fromCharCode(46)，本测试锁住这个语义。
 *  2. 游戏侧调用是 `window.getBrowserDeviceInfo().then(...)`，没有 .catch()。
 *     所以 UAParser 缺失 / 形状不对 / 构造抛错 / 返回值缺字段，都必须自己兜住，
 *     不能把异常漏成未捕获的 Promise rejection。
 *
 * 用法：cd extensions/web-bundle-zipper && node uaShim.selftest.js
 */
const fs = require('fs');
const path = require('path');

const SRC = path.resolve(__dirname, '../../build-templates/web-mobile/index.ejs');

let pass = 0;
let fail = 0;
const ok = (name, cond, extra) => {
    if (cond) {
        pass += 1;
        console.log('  PASS ' + name);
    } else {
        fail += 1;
        console.log('  FAIL ' + name, extra === undefined ? '' : JSON.stringify(extra));
    }
};

/** 从模板里抽出两段函数源码，注入假的 window / navigator 后编译执行 */
function load(ua) {
    const src = fs.readFileSync(SRC, 'utf8');
    const start = src.indexOf('function __bzSimpleUAResult');
    if (start < 0) {
        throw new Error('模板里找不到 __bzSimpleUAResult，模板结构变了？');
    }
    const end = src.indexOf('</script>', start);
    const code = src.slice(start, end);
    const fakeWindow = { screen: { width: 390, height: 844 }, devicePixelRatio: 3 };
    const fakeNavigator = { userAgent: ua, language: 'en-US' };
    const api = new Function(
        'window',
        'navigator',
        code + '\n; return { simple: __bzSimpleUAResult, info: getBrowserDeviceInfo };',
    )(fakeWindow, fakeNavigator);
    return { win: fakeWindow, api };
}

(async () => {
    console.log('模板：' + SRC);

    // ── 兜底函数本身的解析质量 ─────────────────────────────
    {
        const { api } = load('Mozilla/5.0 (iPhone; CPU iPhone OS 17_2 like Mac OS X) AppleWebKit/605.1.15');
        const r = api.simple();
        ok('iOS 17_2 → 17.2', r.os.version === '17.2', r.os.version);
        ok('iOS 版本号里不含脚本名', !/index\./.test(r.os.version), r.os.version);
        ok('iOS 机型识别', r.device.model === 'iPhone', r.device.model);
    }
    {
        const { api } = load('Mozilla/5.0 (Linux; Android 13; SM-G991B Build/TP1A) AppleWebKit/537.36');
        const r = api.simple();
        ok('Android 版本号', r.os.version === '13', r.os.version);
        ok('Android 机型', r.device.model === 'SM-G991B', r.device.model);
    }
    {
        const { api } = load('Mozilla/5.0 (Windows NT 10.0; Win64; x64)');
        ok('Windows 识别', api.simple().os.name === 'Windows');
    }

    // ── UAParser 各种坏形状都不能把异常漏出去 ──────────────
    {
        const { api } = load('Mozilla/5.0 (iPhone; CPU iPhone OS 16_4 like Mac OS X)');
        const r = await api.info();
        ok('UAParser 缺失 → 兜底，不抛', r.systemName === 'iOS' && r.systemVersion === '16.4', r);
    }
    {
        const { win, api } = load('Mozilla/5.0 (iPhone; CPU iPhone OS 15_7 like Mac OS X)');
        win.UAParser = function () {};
        let threw = null;
        let r;
        try {
            r = await api.info();
        } catch (e) {
            threw = String(e && e.message);
        }
        ok('UAParser 是空函数 → 不抛', threw === null, threw);
        ok('UAParser 是空函数 → 退回兜底', r && r.systemVersion === '15.7', r && r.systemVersion);
    }
    {
        const { win, api } = load('Mozilla/5.0 (iPhone; CPU iPhone OS 14_2 like Mac OS X)');
        win.UAParser = function () {
            throw new Error('boom');
        };
        let threw = null;
        let r;
        try {
            r = await api.info();
        } catch (e) {
            threw = String(e && e.message);
        }
        ok('UAParser 构造抛错 → 不外泄', threw === null, threw);
        ok('UAParser 构造抛错 → 退回兜底', r && r.systemVersion === '14.2', r && r.systemVersion);
    }
    {
        const { win, api } = load('Mozilla/5.0 (iPhone; CPU iPhone OS 13_3 like Mac OS X)');
        win.UAParser = function () {};
        win.UAParser.prototype.getResult = function () {
            return { browser: {} };
        };
        ok('返回值缺 os/device → 退回兜底', (await api.info()).systemVersion === '13.3');
    }
    {
        const { win, api } = load('Mozilla/5.0 (whatever)');
        win.UAParser = function () {};
        win.UAParser.prototype.getResult = function () {
            return { os: { name: 'iOS', version: '18.1' }, device: { model: 'iPhone 16', vendor: 'Apple' } };
        };
        const r = await api.info();
        ok('正常 UAParser 结果被采用', r.systemName === 'iOS' && r.systemVersion === '18.1' && r.deviceModel === 'iPhone 16', r);
    }
    {
        const { win, api } = load('Mozilla/5.0 (whatever2)');
        win.UAParser = function () {};
        win.UAParser.prototype.getResult = function () {
            return { os: { name: 'Android', version: '14' }, device: { vendor: 'Samsung' } };
        };
        ok('device 只有 vendor 时取 vendor', (await api.info()).deviceModel === 'Samsung');
    }

    // ── 屏幕换算 ─────────────────────────────────────────
    {
        const { api } = load('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)');
        const r = await api.info();
        ok('屏幕宽按 DPR 换算 390×3', r.screenWidth === 1170, r.screenWidth);
        ok('DPI 读取', r.dpi === 3, r.dpi);
    }

    // ── 模板层面：不允许出现会被构建改写的裸点号字面量 ──────
    {
        const src = fs.readFileSync(SRC, 'utf8');
        const bareDots = (src.split("'.'").length - 1) + (src.split('"."').length - 1);
        ok('模板里没有裸点号字面量（会被 Cocos 当路径改写）', bareDots === 0, bareDots);
    }

    console.log(fail ? `\n${fail} 项失败` : `\n全部 ${pass} 项通过`);
    process.exit(fail ? 1 : 0);
})();
