/**
 * verifyBuild 自测：验证"自检本身"能不能抓到问题。
 *
 * 自检代码最容易的失败方式不是漏写，而是**正则匹配不到却不报错**——
 * 于是永远输出 verify passed，等于没有。所以每个检查项都要造一次破坏，
 * 确认它真的会红。
 *
 * 用法：node verifyBuild.selftest.js    （先在扩展目录跑一次 tsc）
 * 退出码 0 = 全部符合预期，1 = 有场景没检出。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const { verifyBuildOutput } = require('./dist/verifyBuild.js');

const md5 = (buf) => crypto.createHash('md5').update(buf).digest('hex');
const ROOT = path.join(os.tmpdir(), 'bz-verify-selftest');

function makeFixture() {
    fs.rmSync(ROOT, { recursive: true, force: true });
    for (const dir of ['lib', 'img', 'src', 'assets']) {
        fs.mkdirSync(path.join(ROOT, dir), { recursive: true });
    }

    const libCode = 'console.log("runtime");';
    const libName = `bundle_runtime.${md5(libCode).slice(0, 6)}.js`;
    fs.writeFileSync(path.join(ROOT, 'lib', libName), libCode);

    fs.writeFileSync(path.join(ROOT, 'img/i1.png'), 'PNG1');
    fs.writeFileSync(path.join(ROOT, 'img/i2.png'), 'PNG2');
    fs.writeFileSync(path.join(ROOT, 'src/effect.bin'), 'EFFECT');
    fs.writeFileSync(path.join(ROOT, 'assets/main.aaaaaa.zip'), Buffer.from([0x50, 0x4b, 3, 4, 0, 0]));
    fs.writeFileSync(path.join(ROOT, 'assets/extra.bbbbbb.zip'), Buffer.from([0x50, 0x4b, 3, 4, 0, 0]));

    const table = { main: 'aaaaaa', extra: 'bbbbbb' };

    fs.writeFileSync(
        path.join(ROOT, 'bz-publish.json'),
        JSON.stringify(
            {
                v: '111111',
                runtimeVersion: '222222',
                engineVersion: '333333',
                allBundles: table,
                initBundles: ['main'],
            },
            null,
            2,
        ),
    );

    fs.writeFileSync(
        path.join(ROOT, 'index.html'),
        `<html><body><script>
(function (W) { W.allBundles = ${JSON.stringify(table)}; W.runtimeVersion = "222222"; W.swVersion = "222222"; W.publishVersion = "111111"; })(window.WebBundleZipper);
</script></body></html>`,
    );

    fs.writeFileSync(
        path.join(ROOT, 'sw.js'),
        `const BUNDLE_ZIPPER_SW_VERSION = "222222";
const BUNDLE_ZIPPER_PUBLISH_VERSION = "111111";
importScripts("./lib/${libName}");
(self.WebBundleZipper = self.WebBundleZipper || {}).SW.init({ swVersion: "222222", knownBundles: ${JSON.stringify(table)}, initBundles: ["main"], shell: [{"p":"src/effect.bin","m":"x"},{"p":"img/i1.png","m":"x"},{"p":"img/i2.png","m":"x"},{"p":"lib/${libName}","m":"x"}] });
`,
    );
}

function edit(file, fn) {
    const p = path.join(ROOT, file);
    fs.writeFileSync(p, fn(fs.readFileSync(p, 'utf8')));
}

const json = (file, fn) => {
    const p = path.join(ROOT, file);
    const obj = JSON.parse(fs.readFileSync(p, 'utf8'));
    fn(obj);
    fs.writeFileSync(p, JSON.stringify(obj));
};

const cases = [
    ['基线：产物完好，应通过', true, null, () => {}],
    ['CV01 publishVersion 三处不一致', false, 'CV01', () =>
        edit('index.html', (s) => s.replace('W.publishVersion = "111111"', 'W.publishVersion = "999999"'))],
    ['CV02 runtimeVersion 不一致', false, 'CV02', () =>
        edit('sw.js', (s) => s.replace('BUNDLE_ZIPPER_SW_VERSION = "222222"', 'BUNDLE_ZIPPER_SW_VERSION = "888888"'))],
    ['CV03 内联表少一个包', false, 'CV03', () =>
        edit('index.html', (s) => s.replace(/W\.allBundles = \{[^}]*\}/, 'W.allBundles = {"main":"aaaaaa"}'))],
    ['CV03 包的版本号不一致', false, 'CV03', () =>
        edit('sw.js', (s) => s.replace('"extra":"bbbbbb"', '"extra":"ffffff"'))],
    ['CV04 lib 内容被改', false, 'CV04', () => {
        const name = fs.readdirSync(path.join(ROOT, 'lib'))[0];
        fs.writeFileSync(path.join(ROOT, 'lib', name), 'console.log("CHANGED");');
    }],
    ['CV04 lib 固定名文件不在清单', false, 'CV04', () => {
        fs.writeFileSync(path.join(ROOT, 'lib/sdk-fixed.js'), 'console.log(1);');
    }],
    ['CV04 lib 固定名文件已在清单（放行）', true, null, () => {
        fs.writeFileSync(path.join(ROOT, 'lib/sdk-fixed.js'), 'console.log(1);');
        edit('sw.js', (s2) => s2.replace('shell: [', 'shell: [{"p":"lib/sdk-fixed.js","m":"abc123"},'));
    }],
    ['CV05 importScripts 指向不存在', false, 'CV05', () =>
        edit('sw.js', (s) => s.replace(/importScripts\("\.\/lib\/[^"]+"\)/, 'importScripts("./lib/ghost.ffffff.js")'))],
    ['CV06 shell 清单文件不存在', false, 'CV06', () => fs.unlinkSync(path.join(ROOT, 'img/i1.png'))],
    ['CV07 img 有文件漏进清单', false, 'CV07', () => fs.writeFileSync(path.join(ROOT, 'img/i3_new.png'), 'NEW')],
    ['CV08 effect.bin 不在清单', false, 'CV08', () =>
        edit('sw.js', (s) => s.replace('{"p":"src/effect.bin","m":"x"},', ''))],
    ['CV09 缺 zip', false, 'CV09', () => fs.unlinkSync(path.join(ROOT, 'assets/extra.bbbbbb.zip'))],
    ['CV09 zip 头非法', false, 'CV09', () =>
        fs.writeFileSync(path.join(ROOT, 'assets/main.aaaaaa.zip'), 'NOTAZIP')],
    ['CV10 initBundle 不在表里', false, 'CV10', () =>
        json('bz-publish.json', (o) => { o.initBundles = ['main', 'ghost']; })],
    ['CV00 bz-publish.json 损坏', false, 'CV00', () =>
        fs.writeFileSync(path.join(ROOT, 'bz-publish.json'), '{broken')],
];

let failed = 0;
for (const [name, expectOk, expectCode, mutate] of cases) {
    makeFixture();
    mutate();
    const report = verifyBuildOutput(ROOT);
    const codes = report.errors.map((e) => e.code);
    const hit = expectCode ? codes.indexOf(expectCode) >= 0 : true;
    const ok = report.ok === expectOk && hit;
    if (!ok) {
        failed += 1;
    }
    const flag = ok ? 'PASS' : 'FAIL';
    const detail = expectOk ? '产物完好' : `期望 ${expectCode}，实得 [${codes.join(',') || '无'}]`;
    console.log(`${flag}  ${name.padEnd(30)} ${detail}`);
}

// ── CV11：UA 垫片点号是否被构建流程改写（只警告，不拦构建）──
const uaWarnCases = [
    ['CV11 UA 垫片点号被改成脚本名', true, () =>
        edit('index.html', (s2) => s2 + '<script>function __bzSimpleUAResult(){}var v="1".replace(/_/g, \'index.abcdef.js\');</script>')],
    ['CV11 UA 垫片点号正常（不告警）', false, () =>
        edit('index.html', (s2) => s2 + '<script>function __bzSimpleUAResult(){}var v="1".replace(/_/g, String.fromCharCode(46));</script>')],
];
let uaFailed = 0;
for (const [name, expectWarn, mutate] of uaWarnCases) {
    makeFixture();
    mutate();
    const report = verifyBuildOutput(ROOT);
    const hasWarn = report.warns.some((w) => w.code === 'CV11');
    const ok = report.ok === true && hasWarn === expectWarn;
    if (!ok) {
        uaFailed += 1;
    }
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name.padEnd(30)} ${expectWarn ? '期望告警' : '期望无告警'}`);
}

fs.rmSync(ROOT, { recursive: true, force: true });
const total = failed + uaFailed;
console.log(total ? `\n${total} 个场景未达预期` : `\n全部 ${cases.length + uaWarnCases.length} 个场景符合预期`);
process.exit(total ? 1 : 0);