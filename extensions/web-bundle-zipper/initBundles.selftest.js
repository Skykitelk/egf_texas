/**
 * initBundles 解析与校验的自测。
 *
 * 目的：确认"填错名字"真的会被挑出来，而不是静默进产物、等上线后全员启动失败。
 *
 * 用法：node initBundles.selftest.js    （先在扩展目录跑一次 tsc）
 * 退出码 0 = 全过，1 = 有失败。
 */

const { normalizeInitBundles, filterInitBundles } = require('./dist/initBundles.js');

let pass = 0;
let fail = 0;
const ok = (name, cond, actual) => {
    if (cond) {
        pass += 1;
        console.log(`PASS  ${name}`);
    } else {
        fail += 1;
        console.log(`FAIL  ${name}` + (actual === undefined ? '' : `  ${JSON.stringify(actual)}`));
    }
};

// ---- 解析 ----
ok('解析：普通逗号分隔', JSON.stringify(normalizeInitBundles('main,internal,resources')) === '["main","internal","resources"]');
ok('解析：去空格', JSON.stringify(normalizeInitBundles(' main , internal ,resources ')) === '["main","internal","resources"]');
ok('解析：去空项（手滑多写逗号）', normalizeInitBundles('main,,internal,').length === 2);
ok('解析：去重且保序', JSON.stringify(normalizeInitBundles('main,internal,main')) === '["main","internal"]');
ok('解析：全空返回空数组', normalizeInitBundles('  ,  ,').length === 0);
ok('解析：空字符串不炸', Array.isArray(normalizeInitBundles('')) && normalizeInitBundles('').length === 0);

// ---- 过滤 ----
const table = { main: '0913f', internal: '15125', resources: '39cfe', battle: 'a1b2c' };

const r1 = filterInitBundles(['main', 'internal', 'resources'], table);
ok('过滤：全对时一个不删', r1.kept.length === 3 && r1.unknown.length === 0, r1);

const r2 = filterInitBundles(['main', 'mian', 'internal'], table);
ok('过滤：挑出错别字 mian', JSON.stringify(r2.unknown) === '["mian"]' && JSON.stringify(r2.kept) === '["main","internal"]', r2);

const r3 = filterInitBundles(['battle'], table);
ok('过滤：玩法包也能作为启动包（不是只认三个固定名）', JSON.stringify(r3.kept) === '["battle"]', r3);

const r4 = filterInitBundles(['nope1', 'nope2'], table);
ok('过滤：全错时 kept 为空、unknown 全在', r4.kept.length === 0 && r4.unknown.length === 2, r4);

const r5 = filterInitBundles(['main', 'internal'], null);
ok('过滤：没有版本表时原样保留（避免误伤）', JSON.stringify(r5.kept) === '["main","internal"]' && r5.unknown.length === 0, r5);

const r6 = filterInitBundles(['main', 'internal'], {});
ok('过滤：空表时原样保留', r6.kept.length === 2 && r6.unknown.length === 0, r6);

const r7 = filterInitBundles([], table);
ok('过滤：初始配置为空时不报错', r7.kept.length === 0 && r7.unknown.length === 0, r7);

const r8 = filterInitBundles(['x', 'main', 'y'], table);
ok('过滤：保留项维持原声明顺序', JSON.stringify(r8.kept) === '["main"]' && JSON.stringify(r8.unknown) === '["x","y"]', r8);

// ---- 组合：真实场景 ----
const declared = normalizeInitBundles('main,internal,resource,resources');
const real = filterInitBundles(declared, table);
ok('组合：resource 拼错被剔除，resources 留下', JSON.stringify(real.kept) === '["main","internal","resources"]' && JSON.stringify(real.unknown) === '["resource"]', real);

console.log(`\n结果：pass=${pass} fail=${fail}`);
process.exit(fail === 0 ? 0 : 1);