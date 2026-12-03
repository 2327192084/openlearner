/**
 * 验证打包产物里到底是哪个版本的代码。
 *
 * 起因：用户截图里出现「暂不可用，P5 接入」这句已被删除的文案，
 * 说明他运行的是旧打包版本。只看文件时间戳不够可靠，
 * 这里直接从 asar 里把 JS 抽出来，检查关键代码特征在不在。
 */

const asar = require('@electron/asar');
const path = require('node:path');

const asarPath = path.join(__dirname, '..', 'release', 'win-unpacked', 'resources', 'app.asar');

const entries = asar.listPackage(asarPath);

/*
 * 主 bundle 取**最大的**那个 `assets/index-*.js`。
 *
 * 原来用的是 `find()`——第一个命中就算。0.41.0 加了云端解析的懒加载分片后，
 * `index-*.js` 有两个（24KB 的入口分片与 2.1MB 的主 bundle），`listPackage`
 * 的顺序先给出小的那个，于是脚本抽了 24KB 的壳去查关键字，六项全 FAIL，
 * 打出来的包看着像旧的。按体积取最大才稳。
 */
const candidates = entries.filter((f) => /assets[\\/]index-.*\.js$/.test(f) && !/pdf/.test(f));
let rel = null;
let js = '';
for (const f of candidates) {
  const relPath = f.replace(/^[\\/]+/, '');
  const text = asar.extractFile(asarPath, relPath).toString('utf8');
  if (text.length > js.length) {
    rel = relPath;
    js = text;
  }
}

if (!rel) {
  console.error('找不到主 bundle');
  process.exit(1);
}

console.log(`主 bundle: ${rel}`);
console.log(`大小: ${(js.length / 1024 / 1024).toFixed(2)} MB\n`);

const checks = [
  ['P5 真实调用（chat/completions）', 'chat/completions', 'want'],
  ['P5 测试连接按钮', '测试连接', 'want'],
  ['新徽标（示例后端·非 AI）', '示例后端·非 AI', 'want'],
  ['cMap 配置（cmaps/）', 'cmaps/', 'want'],
  /*
   * 这条原来查「本地文字识别」—— 5399e35（OCR 接进界面 + 清理过期文案）
   * 把这句文案换成引擎卡里的「本地 MinerU」，从此这个关键字在包里恒为 0，
   * 脚本每次都以 exit 1 结尾，等于这条闸门一直在报假警。
   */
  ['扫描件路线①（本地 MinerU）', '本地 MinerU', 'want'],
  ['扫描件路线②（看图模型）', '看图模型', 'want'],
  ['云端解析入口（MinerU 云端解析）', 'MinerU 云端解析', 'want'],
  ['云端解析上传域名（mineru.net）', 'mineru.net', 'want'],
  ['云端解析来源标记（mineru-cloud-vlm）', 'mineru-cloud-vlm', 'want'],
  /* 资料删除的两个选项（0.41.2）：主按钮「只删资料」+ 有产物时的第二个动作 */
  ['资料删除主按钮（只删资料）', '只删资料', 'want'],
  ['资料删除第二动作（连关联产物一起删）', '连关联产物一起删', 'want'],
  /*
   * 生成 PPT（0.41.3）。功能一直在 src/pages/slides，但换 v2 壳时没进页面注册表，
   * 「功能在、入口没了」，用户点遍侧栏也找不到。三条盯的就是它真的接回去了：
   * 导航项名 + 生成按钮 + 大纲页里的一句特有文案（少一个都说明页面没进包）。
   */
  ['生成 PPT 入口（导航注册表）', '生成 PPT', 'want'],
  ['生成 PPT 按钮（生成学习 PPT 大纲）', '生成学习 PPT 大纲', 'want'],
  ['生成 PPT 大纲页（标记为已定稿）', '标记为已定稿', 'want'],
  ['旧占位文案（应已删除）', '暂不可用，P5 接入', 'avoid'],
  ['旧占位文案变体（应已删除）', 'P5 接入', 'avoid'],
];

let bad = 0;
for (const [label, kw, kind] of checks) {
  const n = js.split(kw).length - 1;
  const ok = kind === 'want' ? n > 0 : n === 0;
  if (!ok) bad += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}: ${n} 处`);
}

// cMap 资源是否也在包里
const cmapCount = entries.filter((f) => /cmaps[\\/].*\.bcmap$/.test(f)).length;
console.log(`\ncMap 文件在 asar 里: ${cmapCount} 个 ${cmapCount > 100 ? 'PASS' : 'FAIL'}`);
if (cmapCount <= 100) bad += 1;

console.log(`\n结论: ${bad === 0 ? '这个包是包含 P5 的新版本' : `有 ${bad} 项不符，包是旧的或构建不完整`}`);
process.exit(bad === 0 ? 0 : 1);
