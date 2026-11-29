/**
 * 云端 MinerU 解析通道的验收。
 *
 * 为什么单独一个脚本：这条通道同时决定了三件事 ——
 *   1. 渲染进程能不能借它访问内网（API 地址由主进程拼，存储地址要白名单）；
 *   2. 云端返回的 zip 能不能写出解压目录（zip-slip）；
 *   3. token 会不会漏进日志 / 返回值 / 错误信息。
 * 三种错法都很安静：能扫内网时完全没有症状，zip-slip 只在遇到恶意包时
 * 才发作，token 泄露更是看不见。所以必须可回归。
 *
 * 为什么不用 vitest：被验的是 electron/main.cjs —— 跑在主进程里的
 * CommonJS 文件，不能 import 到渲染进程的测试环境。这里与
 * verify-electron-proxy.cjs 同一套办法：**从源码里抽出函数原样执行**，
 * 不是复制一份改过名字的代码。复制出来的副本测的是副本，线上改了它也不会红。
 *
 * 用法：
 *   node scripts/verify-mineru-cloud.cjs           只跑离线判据
 *   node scripts/verify-mineru-cloud.cjs --live    再真跑一次云端解析
 *
 * --live 读 .tmp/mineru-token.txt（已 gitignore）。拿不到 token 时跳过
 * live 并退 0 —— 离线部分仍然要全过。输出全程过 redact：token 不落屏。
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { Transform, Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { randomUUID } = require('node:crypto');

const SRC = path.join(__dirname, '..', 'electron', 'main.cjs');
const src = fs.readFileSync(SRC, 'utf8');

let pass = 0;
let fail = 0;
/** 打出去的所有行，最后用它证明输出里没有 token */
const printed = [];
let secret = '';

/** 所有输出都走这里：先把 token 抹掉，再打印 */
function log(...args) {
  let line = args
    .map((arg) => (typeof arg === 'string' ? arg : JSON.stringify(arg)))
    .join(' ');
  if (secret) line = line.split(secret).join('***');
  printed.push(line);
  console.log(line);
}

function format(value) {
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function record(ok, name, detail) {
  if (ok) pass++;
  else fail++;
  log(`${ok ? 'PASS' : 'FAIL'}  ${name}  —  ${detail}`);
}

function check(name, actual, expected) {
  record(actual === expected, name, `实际 ${format(actual)}，期望 ${format(expected)}`);
}

/** 断言一个返回值是「失败且 kind 符合预期」 */
function checkKind(name, result, expectedKind) {
  const actual = result && result.ok === false ? result.kind : result && result.ok ? 'ok' : 'unknown';
  record(actual === expectedKind, name, `实际 ${actual}，期望 ${expectedKind}`);
}

// --------------------------------------------------------------------------
// 从 main.cjs 源码里抽函数 / 常量
// --------------------------------------------------------------------------

/** 从源码里配平花括号抽出一个函数定义的完整文本（async 也匹配） */
function extractFunction(name) {
  // 先找带 async 的写法：`async function` 里的 await 必须连同 async 一起抽出来
  let start = src.indexOf(`async function ${name}(`);
  if (start < 0) start = src.indexOf(`function ${name}(`);
  if (start < 0) throw new Error(`electron/main.cjs 里找不到 ${name}`);
  const braceStart = src.indexOf('{', start);
  let depth = 0;
  for (let i = braceStart; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') {
      depth--;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  throw new Error(`${name} 的函数体没有闭合`);
}

/** 抽一行 const 声明。这些常量在 main.cjs 里刻意写成单行，便于这里抽取 */
function extractConst(name) {
  const marker = `const ${name} = `;
  const start = src.indexOf(marker);
  if (start < 0) throw new Error(`electron/main.cjs 里找不到常量 ${name}`);
  const end = src.indexOf(';\n', start);
  if (end < 0) throw new Error(`常量 ${name} 没有结束分号`);
  return src.slice(start, end + 1);
}

const CONST_NAMES = [
  'MINERU_CLOUD_API_ORIGIN',
  'MINERU_CLOUD_ZIP_HOST_SUFFIXES',
  'MINERU_CLOUD_SUBMIT_TIMEOUT_MS',
  'MINERU_CLOUD_STATUS_TIMEOUT_MS',
  'MINERU_CLOUD_TRANSFER_TIMEOUT_MS',
  'MINERU_CLOUD_MAX_STATUS_BYTES',
  'MINERU_CLOUD_MAX_ENTRIES',
  'MINERU_CLOUD_MAX_ENTRY_BYTES',
  'MINERU_CLOUD_MAX_TOTAL_BYTES',
  'MINERU_CLOUD_IMAGE_MIME',
];

const FUNCTION_NAMES = [
  'isPrivateHost',
  'redactMineruToken',
  'checkMineruCloudZipUrl',
  'safeEntryPath',
  'readCloudResponseText',
  'mineruCloudNetworkError',
  'mineruCloudSubmitUrl',
  'mineruCloudStatusUrl',
  'mineruCloudSubmit',
  'mineruCloudStatus',
  'extractCloudZip',
  'walkExtractedFiles',
  'listExtractedImages',
  'mineruCloudDownload',
  'readCloudFigure',
];

/**
 * 把抽出来的代码拼成一个模块执行。
 *
 * `app` 传 undefined 是有意的：download / readFigure 只有在**没有**注入
 * rootDir 时才会碰 app.getPath，而验收脚本永远注入 rootDir，所以那条分支
 * 不会执行。这样脚本不需要启动 Electron 也能跑真实解压。
 *
 * `fetch` 可注入：判据八要看「真正发出去的请求体」，靠桩函数记录调用；
 * 不注入时用全局 fetch，与线上同一条路径。
 *
 * @param {{ fetch?: typeof fetch }} [overrides]
 */
function loadModule(overrides = {}) {
  const code = [
    ...CONST_NAMES.map(extractConst),
    ...FUNCTION_NAMES.map(extractFunction),
    `module.exports = { ${FUNCTION_NAMES.join(', ')} };`,
  ].join('\n');

  const mod = { exports: {} };
  const factory = new Function(
    'module',
    'exports',
    'fs',
    'path',
    'zlib',
    'pipeline',
    'Transform',
    'Readable',
    'app',
    'fetch',
    code,
  );
  factory(
    mod,
    mod.exports,
    fs,
    path,
    zlib,
    pipeline,
    Transform,
    Readable,
    undefined,
    overrides.fetch ?? globalThis.fetch,
  );
  return mod.exports;
}

/**
 * 记录调用并返回固定响应的 fetch 桩。
 *
 * 为什么要桩而不用真网络：判据断言的是「请求体里有没有 page_ranges 这个键」，
 * 真发出去只能看到云端接受或拒绝，看不到键在不在；而非法值那几条要证明
 * 「一个请求都没发」，这只能靠计数。桩回一个白名单内的预签名地址，让流程
 * 一路走到 PUT，于是「合法值时确实只发了 POST + PUT 两条请求」也能一起断言。
 */
const STUB_PUT_URL = 'https://mineru.oss-cn-shanghai.aliyuncs.com/obj/stub.pdf?Signature=stub';

function makeFetchStub() {
  const calls = [];
  const stub = async (url, init) => {
    const call = { url: String(url), init: init || {} };
    calls.push(call);

    if (call.url.includes('/file-urls/batch')) {
      return new Response(
        JSON.stringify({
          code: 0,
          msg: 'ok',
          trace_id: 'stub-trace',
          data: { batch_id: 'stub-batch-id', file_urls: [STUB_PUT_URL] },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }

    return new Response('', { status: 200 });
  };
  return { stub, calls };
}

// --------------------------------------------------------------------------
// 合成一个 zip，用来真跑一次解压（含恶意 entry 名）
// --------------------------------------------------------------------------

/**
 * 手写一个 method 0（store）的 zip。
 *
 * 为什么自己拼而不用 jszip：故意构造 `..`、反斜杠、盘符这些恶意名字，
 * 而打包库通常会「帮忙」规范化路径 —— 那正好测不到要测的东西。
 * 结构只用了 zip 的最小子集，主进程的解析器读得懂。
 */
function makeStoreZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    const data = Buffer.from(entry.data ?? '', 'utf8');

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); // 本地头签名
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0x0800, 6); // UTF-8 名字
    local.writeUInt16LE(0, 8); // method = store
    local.writeUInt32LE(0, 14); // crc（解析器不校验）
    local.writeUInt32LE(data.length, 18); // 压缩后
    local.writeUInt32LE(data.length, 22); // 解压后
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, name, data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); // 中央目录签名
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(0, 10); // method = store
    central.writeUInt32LE(0, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42); // 本地头偏移
    centralParts.push(central, name);

    offset += 30 + name.length + data.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, centralDir, eocd]);
}

function walkFiles(root) {
  const out = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) out.push(full);
    }
  };
  walk(root);
  return out;
}

// --------------------------------------------------------------------------
// 离线判据
// --------------------------------------------------------------------------

function verifyTokenRedaction(api) {
  log('\n=== 判据一：token 必须能被抹掉（否则会漏进日志与错误信息） ===');

  check('token 在开头', api.redactMineruToken('abcdefgh tail', 'abcdefgh'), '*** tail');
  check('token 在中间', api.redactMineruToken('head abcdefgh tail', 'abcdefgh'), 'head *** tail');
  check('token 在结尾', api.redactMineruToken('head abcdefgh', 'abcdefgh'), 'head ***');
  check(
    'token 出现多次全替换',
    api.redactMineruToken('abcdefgh + abcdefgh', 'abcdefgh'),
    '*** + ***',
  );
  check(
    'token 带正则元字符（不能拼进正则）',
    api.redactMineruToken('Bearer tok+en*X end', 'tok+en*X'),
    'Bearer *** end',
  );
  check('空 token 不改文本', api.redactMineruToken('原样返回', ''), '原样返回');
  check('token 前面的文本保留', api.redactMineruToken('prefix:secret', 'secret'), 'prefix:***');
}

function verifyStorageUrl(api) {
  log('\n=== 判据二：存储地址白名单（该放行的放行、该拒的拒） ===');

  const cases = [
    ['openxlab 的 CDN', 'https://cdn-mineru.openxlab.org.cn/pdf/abc.zip', 'allow'],
    ['aliyuncs 预签名 PUT', 'https://mineru.oss-cn-shanghai.aliyuncs.com/obj/x.pdf?Signature=1', 'allow'],
    ['后缀精确等于 aliyuncs.com', 'https://aliyuncs.com/x.zip', 'allow'],
    ['仿冒域 evil-aliyuncs.com', 'https://evil-aliyuncs.com/x.zip', 'forbidden-host'],
    ['把白名单域名当前缀', 'https://openxlab.org.cn.evil.example/x.zip', 'forbidden-host'],
    ['随便一个公网域', 'https://example.com/x.zip', 'forbidden-host'],
    ['内网 192.168', 'https://192.168.1.5/x.zip', 'forbidden-host'],
    ['云厂商元数据 169.254', 'https://169.254.169.254/x.zip', 'forbidden-host'],
    ['IPv6 唯一本地 fc00::', 'https://[fc00::1]/x.zip', 'forbidden-host'],
    ['明文 http', 'http://cdn-mineru.openxlab.org.cn/x.zip', 'invalid-url'],
    ['file: 协议', 'file:///E:/secret/x.zip', 'invalid-url'],
    ['根本不是 URL', 'not-a-url', 'invalid-url'],
  ];

  for (const [name, url, expected] of cases) {
    const result = api.checkMineruCloudZipUrl(url);
    const actual = result.ok ? 'allow' : result.kind;
    record(actual === expected, name, `实际 ${actual}${result.ok ? '' : `（${result.message}）`}，期望 ${expected}`);
  }
}

function verifySafeEntryPath(api, sandbox) {
  log('\n=== 判据三：zip-slip 路径（含 `..` / 反斜杠 / 盘符 / 绝对路径） ===');

  const root = path.join(sandbox, 'extract-root');
  fs.mkdirSync(root, { recursive: true });
  const resolvedRoot = path.resolve(root);

  const hostile = [
    '../evil.txt',
    '..\\evil.txt',
    'a/../../evil.txt',
    'images/../../evil.png',
    '/etc/passwd',
    'C:/Windows/evil.txt',
    'C:\\Windows\\evil.txt',
    'a/..b/c',
    '',
  ];
  for (const name of hostile) {
    const result = api.safeEntryPath(root, name);
    record(
      result.ok === false && result.kind === 'forbidden-path',
      `挡住越界 entry ${JSON.stringify(name)}`,
      result.ok ? `实际放行到 ${result.target}` : `实际 ${result.kind}`,
    );
  }

  for (const name of ['images/a.jpg', 'full.md', 'aaaabbbb_content_list.json', 'images/sub/b.png']) {
    const result = api.safeEntryPath(root, name);
    const inside = result.ok && result.target.startsWith(resolvedRoot + path.sep);
    record(inside, `放行正常 entry ${name}`, result.ok ? `解析为 ${result.target}` : `实际 ${result.kind}`);
  }
}

async function verifyZipExtraction(api, sandbox) {
  log('\n=== 判据四：真实解压一次合成 zip（恶意名字不得写出目录） ===');

  const zipDir = path.join(sandbox, 'zip-test');
  fs.mkdirSync(zipDir, { recursive: true });
  const zipPath = path.join(zipDir, 'evil.zip');
  const outDir = path.join(zipDir, 'out');

  fs.writeFileSync(
    zipPath,
    makeStoreZip([
      { name: '../evil-one.txt', data: 'escaped' },
      { name: 'a/../../evil-two.txt', data: 'escaped' },
      { name: '..\\evil-three.txt', data: 'escaped' },
      { name: 'C:/Windows/evil-four.txt', data: 'escaped' },
      { name: '/abs/evil-five.txt', data: 'escaped' },
      { name: 'full.md', data: '# 正文\n' },
      { name: 'sub/ok.md', data: 'ok\n' },
      { name: 'images/ok.png', data: 'not-really-a-png' },
    ]),
  );

  const result = await api.extractCloudZip(zipPath, outDir);
  record(result.ok === true, '合成 zip 能正常解压', result.ok ? `entries=${result.entries}` : `实际 ${result.kind}：${result.message}`);

  if (!result.ok) return;

  check('解压出的文件数（3 个正常文件）', result.entries, 3);
  check('被跳过的恶意 entry 数', result.skipped.length, 5);
  for (const name of ['../evil-one.txt', 'a/../../evil-two.txt', '..\\evil-three.txt', 'C:/Windows/evil-four.txt', '/abs/evil-five.txt']) {
    record(result.skipped.includes(name), `skipped 里记下 ${JSON.stringify(name)}`, `实际 ${JSON.stringify(result.skipped)}`);
  }

  record(fs.existsSync(path.join(outDir, 'full.md')), '正常文件落盘 full.md', '应存在');
  record(fs.existsSync(path.join(outDir, 'sub', 'ok.md')), '正常子目录落盘 sub/ok.md', '应存在');
  record(fs.existsSync(path.join(outDir, 'images', 'ok.png')), '图片落盘 images/ok.png', '应存在');

  // 扫描范围排除 zip 本身：它自己的文件名里就有 evil，不算「被写出」
  const escaped = walkFiles(zipDir).filter(
    (full) => full !== zipPath && path.basename(full).includes('evil'),
  );
  record(escaped.length === 0, '没有任何越界文件被写出', escaped.length ? `实际写出 ${escaped.join(', ')}` : '一个都没有');

  const images = api.listExtractedImages(outDir);
  check('listExtractedImages 只认 images/ 下的图片', images.length, 1);
  record(
    images.length === 1 && images[0].name === 'images/ok.png',
    '图片 name 是相对路径（页面要回传给取图通道）',
    images.length ? images[0].name : '（空）',
  );
}

async function verifyUrlAssembly(api) {
  log('\n=== 判据五：API 地址由主进程拼，渲染进程拼不出别的接口 ===');

  check('申请上传地址', api.mineruCloudSubmitUrl(), 'https://mineru.net/api/v4/file-urls/batch');
  check(
    '状态查询地址',
    api.mineruCloudStatusUrl('abc-DEF-12345678'),
    'https://mineru.net/api/v4/extract-results/batch/abc-DEF-12345678',
  );

  checkKind('状态查询拒绝路径穿越的 batchId', await api.mineruCloudStatus({ batchId: '../../x', token: 't' }), 'invalid-batch');
  checkKind('状态查询拒绝过短的 batchId', await api.mineruCloudStatus({ batchId: 'abc', token: 't' }), 'invalid-batch');
  checkKind('状态查询拒绝带斜杠的 batchId', await api.mineruCloudStatus({ batchId: 'abc/def/ghij', token: 't' }), 'invalid-batch');
  checkKind('状态查询要求 token', await api.mineruCloudStatus({ batchId: 'abcdefghij', token: '' }), 'invalid-request');
}

async function verifyParamGuards(api) {
  log('\n=== 判据六：参数不合规时必须在发请求之前就返回 ===');

  checkKind('submit 没有 token', await api.mineruCloudSubmit({}), 'invalid-request');
  checkKind('submit 没有文件名', await api.mineruCloudSubmit({ token: 't' }), 'invalid-request');
  checkKind(
    'submit 文件名带路径分隔符',
    await api.mineruCloudSubmit({ token: 't', filename: '../a.pdf', dataId: 'abcdefgh1234', bytes: new Uint8Array([1]) }),
    'invalid-request',
  );
  checkKind(
    'submit 的 data_id 形状不对',
    await api.mineruCloudSubmit({ token: 't', filename: 'a.pdf', dataId: 'bad id', bytes: new Uint8Array([1]) }),
    'invalid-request',
  );
  checkKind(
    'submit 没有文件字节',
    await api.mineruCloudSubmit({ token: 't', filename: 'a.pdf', dataId: 'abcdefgh1234' }),
    'invalid-request',
  );

  checkKind('download 没有 zipUrl', await api.mineruCloudDownload({}), 'invalid-url');
  checkKind(
    'download 拒绝非白名单域',
    await api.mineruCloudDownload({ zipUrl: 'https://example.com/x.zip' }),
    'forbidden-host',
  );
  checkKind(
    'download 拒绝明文 http',
    await api.mineruCloudDownload({ zipUrl: 'http://cdn-mineru.openxlab.org.cn/x.zip' }),
    'invalid-url',
  );
}

function verifyFigureChannel(api, sandbox) {
  log('\n=== 判据七：取图通道不能变成「读任意文件」 ===');

  const rootDir = path.join(sandbox, 'cloud-root');
  const jobDir = path.join(rootDir, 'batch-1234', 'extracted');
  fs.mkdirSync(path.join(jobDir, 'images'), { recursive: true });

  // 1x1 的 PNG，用来验证真的读到了图片字节
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  );
  fs.writeFileSync(path.join(jobDir, 'images', 'a.png'), png);
  fs.writeFileSync(path.join(sandbox, 'outside.png'), png);

  const ok = api.readCloudFigure({ dir: jobDir, name: 'images/a.png' }, { rootDir });
  record(
    ok.ok === true && typeof ok.dataUri === 'string' && ok.dataUri.startsWith('data:image/png;base64,'),
    '正常图片返回 data URI',
    ok.ok ? ok.dataUri.slice(0, 32) : `实际 ${ok.kind}`,
  );

  checkKind(
    'name 里的 .. 被挡',
    api.readCloudFigure({ dir: jobDir, name: '../outside.png' }, { rootDir }),
    'forbidden-path',
  );
  checkKind(
    'name 里的嵌套 .. 被挡',
    api.readCloudFigure({ dir: jobDir, name: 'images/../../outside.png' }, { rootDir }),
    'forbidden-path',
  );
  checkKind(
    '目录不在 mineru-cloud 根里的人被挡',
    api.readCloudFigure({ dir: sandbox, name: 'outside.png' }, { rootDir }),
    'forbidden-path',
  );
  checkKind(
    '不支持的扩展名被挡',
    api.readCloudFigure({ dir: jobDir, name: 'images/a.txt' }, { rootDir }),
    'unsupported-image',
  );
  checkKind('缺参数', api.readCloudFigure({}, { rootDir }), 'invalid-request');
}

// --------------------------------------------------------------------------
// live：真跑一次 申请 → 轮询 → 下载 → 解压
// --------------------------------------------------------------------------

async function runLive(api) {
  log('\n=== live：真实云端解析 ===');

  const tokenPath = path.join(__dirname, '..', '.tmp', 'mineru-token.txt');
  if (!fs.existsSync(tokenPath)) {
    log('跳过 live：无 token');
    return;
  }

  secret = fs.readFileSync(tokenPath, 'utf8').trim();
  if (!secret) {
    log('跳过 live：token 文件是空的');
    return;
  }

  const fixture = path.join(__dirname, '..', 'src', 'test', 'fixtures', 'scanned.pdf');
  if (!fs.existsSync(fixture)) {
    record(false, 'live 需要 src/test/fixtures/scanned.pdf', '文件不存在');
    return;
  }

  const bytes = fs.readFileSync(fixture);
  const dataId = randomUUID();

  log(`上传 ${path.basename(fixture)}（${bytes.length} 字节），data_id=${dataId}`);

  const submitted = await api.mineruCloudSubmit({
    bytes: new Uint8Array(bytes),
    filename: 'scanned.pdf',
    dataId,
    token: secret,
  });
  record(
    submitted.ok === true,
    'live submit（申请地址 + PUT）',
    submitted.ok ? `putStatus=${submitted.putStatus}` : `实际 ${submitted.kind}：${submitted.message}`,
  );
  if (!submitted.ok) return;

  let batchId = '';
  try {
    const parsed = JSON.parse(submitted.raw);
    batchId = parsed && parsed.data && parsed.data.batch_id ? String(parsed.data.batch_id) : '';
  } catch {
    /* 下面统一判失败 */
  }
  record(/^[A-Za-z0-9-]{8,64}$/.test(batchId), 'submit 响应里有 batch_id', batchId || '（空）');
  if (!batchId) return;

  log(`batchId=${batchId}`);

  const deadline = Date.now() + 8 * 60 * 1000;
  let state = '';
  let errMsg = '';
  let zipUrl = '';
  let lastState = '';

  while (Date.now() < deadline) {
    const status = await api.mineruCloudStatus({ batchId, token: secret });
    if (!status.ok) {
      log(`状态查询失败：${status.kind} ${status.message || ''}`.trim());
    } else {
      let item = null;
      try {
        const parsed = JSON.parse(status.raw);
        const list = parsed && parsed.data && parsed.data.extract_result;
        if (Array.isArray(list) && list.length) item = list[0];
      } catch {
        /* 下面按「没有状态」处理 */
      }

      state = item && item.state ? String(item.state) : '';
      errMsg = item && item.err_msg ? String(item.err_msg) : '';
      // 只有状态变了才打一行，避免 8 分钟刷屏
      if (state !== lastState) {
        log(`state=${state || '（无）'}（HTTP ${status.httpStatus}）`);
        lastState = state;
      }

      if (state === 'done') {
        zipUrl = item && item.full_zip_url ? String(item.full_zip_url) : '';
        break;
      }
      if (state === 'failed') break;
    }

    await new Promise((resolve) => setTimeout(resolve, 5000));
  }

  record(state === 'done', 'live 轮询到 done', state ? `state=${state}` : '超时仍没有状态');
  if (state === 'failed') record(false, '云端解析失败', errMsg || '（没有 err_msg）');
  record(Boolean(zipUrl), 'done 响应里带 full_zip_url', zipUrl ? '有' : '没有');
  if (state !== 'done' || !zipUrl) return;

  const rootDir = path.join(os.tmpdir(), 'openleaner-mineru-cloud-verify');
  const downloaded = await api.mineruCloudDownload({ zipUrl, token: secret, batchId }, { rootDir });
  record(
    downloaded.ok === true,
    'live download（落盘 + 解压）',
    downloaded.ok ? `entries=${downloaded.entries}` : `实际 ${downloaded.kind}：${downloaded.message}`,
  );
  if (!downloaded.ok) return;

  log(`解压目录：${downloaded.dir}`);
  log(`解压出的文件（${downloaded.entries} 个）：`);
  for (const full of walkFiles(downloaded.dir)) {
    log(`  ${path.relative(downloaded.dir, full)}`);
  }
  if (downloaded.skipped.length) log(`被跳过的 entry：${downloaded.skipped.join(', ')}`);
  log(`images：${downloaded.images.map((item) => item.name).join(', ') || '（无）'}`);
  log(`contentList：${downloaded.contentList.map((item) => item.name).join(', ') || '（无）'}`);

  record(downloaded.contentList.length >= 1, 'live 有 contentList 文件', `实际 ${downloaded.contentList.length} 个`);

  let textBlocks = 0;
  for (const file of downloaded.contentList) {
    let blocks = null;
    try {
      blocks = JSON.parse(file.text);
    } catch {
      record(false, `contentList 可解析为 JSON：${file.name}`, '解析失败');
      continue;
    }
    const isArray = Array.isArray(blocks);
    record(isArray, `contentList 是数组：${file.name}`, isArray ? `共 ${blocks.length} 块` : typeof blocks);
    if (!isArray) continue;
    const texts = blocks.filter(
      (block) => block && block.type === 'text' && typeof block.text === 'string' && block.text.trim(),
    );
    textBlocks += texts.length;
    if (texts.length) {
      const preview = texts[0].text.replace(/\s+/g, ' ').slice(0, 80);
      log(`  第一条 text 块预览：${preview}`);
    }
  }
  record(textBlocks >= 1, 'contentList 里至少解析出 1 条 text 块', `实际 ${textBlocks} 条`);

  if (downloaded.images.length) {
    const figure = api.readCloudFigure(
      { dir: downloaded.dir, name: downloaded.images[0].name },
      { rootDir },
    );
    record(
      figure.ok === true && figure.dataUri.startsWith('data:image/'),
      'live 取图通道能读到结果里的插图',
      figure.ok ? `${figure.mimeType} / ${figure.byteSize} 字节` : `实际 ${figure.kind}`,
    );
  }
}

// --------------------------------------------------------------------------
// 入口
// --------------------------------------------------------------------------

/**
 * 判据七：preload 的云端桥签名要和渲染侧的类型一致。
 *
 * 2026-11-29 真跑抓到的 bug：这里曾写成 `readFigure: (dir, name) => invoke(..., {dir, name})`
 * 两个位置参数，而渲染侧按 `readFigure({dir, name})` 传**一个对象**，主进程收到
 * `{dir: {dir, name}, name: undefined}`，每张图都回「缺少图片目录或文件名」——
 * 89 张插图一张都没取回来，正文却一切正常，单测也全绿（测试用的是假传输层）。
 *
 * 这条判据不改 preload，只读源码比对签名，防止同样的错再写一遍。
 */
function verifyPreloadBridgeShape() {
  log('\n=== 判据七：preload 的 mineruCloud 签名与渲染侧一致 ===');
  const src = fs.readFileSync(path.join(__dirname, '..', 'electron', 'preload.cjs'), 'utf8');
  const start = src.indexOf('mineruCloud:');
  record(start >= 0, 'preload 里有 mineruCloud 桥', start >= 0 ? '找到' : '没找到');
  if (start < 0) return;
  const block = src.slice(start, start + 4000);

  const line = (block.match(/readFigure:[^\n]*/) ?? ['（没找到 readFigure）'])[0];
  record(
    /readFigure:\s*\(\s*request\s*\)/.test(block),
    'readFigure 收一个对象参数（不是 (dir, name) 两个位置参数）',
    line.slice(0, 70),
  );
  record(
    block.includes('input.dir') && block.includes('input.name'),
    'readFigure 把 dir / name 从那个对象里取出来再发给主进程',
    block.includes('input.dir') ? '取的是对象字段' : '没取对象字段',
  );
}

/**
 * 判据八：分片解析的 page_ranges 要原样进请求体，且不许「带个空串冒充没给」。
 *
 * 背景（2026-11-30 真 Token 实测）：云端接受 `files[0].page_ranges`，
 * 解析完的 `page_idx` 是**相对本段**的 0..n-1；而不带这个键就是「解析整篇」。
 * 两种语义必须分得开 —— 发一个 `page_ranges: ""` 会被云端当坏输入，
 * 这个错在主进程里看不见，只会表现成「提交被拒、也没有说明」。
 */
async function verifyPageRanges() {
  log('\n=== 判据八：分片解析的 page_ranges（透传 / 不带 / 早退） ===');

  const base = {
    bytes: new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31]),
    filename: 'a.pdf',
    dataId: 'abcdefgh1234',
    token: 'tok-for-verify',
  };

  /** 跑一次 submit，把发出去的 POST 请求体捞出来 */
  const submitOnce = async (extra) => {
    const { stub, calls } = makeFetchStub();
    const api = loadModule({ fetch: stub });
    const result = await api.mineruCloudSubmit({ ...base, ...extra });

    const post = calls.find((call) => call.url.includes('/file-urls/batch'));
    let payload = null;
    if (post) {
      try {
        payload = JSON.parse(post.init.body);
      } catch {
        payload = null;
      }
    }
    const entry = payload && Array.isArray(payload.files) ? payload.files[0] : null;
    return { result, calls, payload, entry };
  };

  const hasRangeKey = (entry) =>
    Boolean(entry) && Object.prototype.hasOwnProperty.call(entry, 'page_ranges');

  // ---- 给了范围：键必须在，值原样 ----
  const single = await submitOnce({ pageRanges: '5-7' });
  record(
    single.result.ok === true && single.entry && single.entry.page_ranges === '5-7',
    '给了 "5-7" → 请求体 files[0].page_ranges === "5-7"',
    single.entry ? `实际 ${format(single.entry.page_ranges)}` : `没有 POST（${single.result.kind}）`,
  );

  const multi = await submitOnce({ pageRanges: '1-2,5' });
  record(
    multi.result.ok === true && multi.entry && multi.entry.page_ranges === '1-2,5',
    '多段 "1-2,5" 原样透传（不替渲染侧规范化）',
    multi.entry ? `实际 ${format(multi.entry.page_ranges)}` : `没有 POST（${multi.result.kind}）`,
  );

  const pageOnly = await submitOnce({ pageRanges: '3' });
  record(
    pageOnly.result.ok === true && pageOnly.entry && pageOnly.entry.page_ranges === '3',
    '单页 "3" 能通过（不带连字符也合法）',
    pageOnly.entry ? `实际 ${format(pageOnly.entry.page_ranges)}` : `没有 POST（${pageOnly.result.kind}）`,
  );

  const padded = await submitOnce({ pageRanges: '  5-7  ' });
  record(
    padded.entry && padded.entry.page_ranges === '5-7',
    '两端空白被裁掉（渲染侧从输入框取值容易带空格）',
    padded.entry ? `实际 ${format(padded.entry.page_ranges)}` : '没有 POST',
  );

  // ---- 请求体其余形状不能被这次改动带跑偏 ----
  record(
    single.payload &&
      Array.isArray(single.payload.files) &&
      single.payload.files.length === 1 &&
      single.entry.name === 'a.pdf' &&
      single.entry.data_id === 'abcdefgh1234' &&
      single.entry.is_ocr === true &&
      single.payload.model_version === 'vlm' &&
      single.payload.language === 'ch',
    '带 page_ranges 时请求体其余字段不变（name/data_id/is_ocr/model_version/language）',
    single.payload ? format(single.payload) : '没有请求体',
  );

  record(
    single.calls.length === 2 && single.calls[1].url === STUB_PUT_URL,
    '合法范围时只发 POST + PUT 两条请求',
    `实际 ${single.calls.length} 条：${single.calls.map((call) => call.init.method || '?').join(', ')}`,
  );

  const putHeaders = single.calls[1] ? single.calls[1].init.headers : null;
  record(
    !putHeaders || !Object.prototype.hasOwnProperty.call(putHeaders, 'Content-Type'),
    'PUT 仍然不带 Content-Type（带了 OSS 会 403）',
    putHeaders ? format(putHeaders) : '没有头',
  );

  // ---- 没给：键不能出现（undefined / null 显式给也算没给） ----
  const omitted = await submitOnce({});
  record(
    omitted.result.ok === true && !hasRangeKey(omitted.entry),
    '没给 pageRanges → 请求体里没有 page_ranges 这个键（整篇解析）',
    omitted.entry ? format(omitted.entry) : `没有 POST（${omitted.result.kind}）`,
  );

  const explicitUndefined = await submitOnce({ pageRanges: undefined });
  record(
    explicitUndefined.result.ok === true && !hasRangeKey(explicitUndefined.entry),
    '只传了 key、值是 undefined → 也不许带这个键',
    explicitUndefined.entry ? format(explicitUndefined.entry) : '没有 POST',
  );

  const explicitNull = await submitOnce({ pageRanges: null });
  record(
    explicitNull.result.ok === true && !hasRangeKey(explicitNull.entry),
    '传 null → 当作没给，不带这个键',
    explicitNull.entry ? format(explicitNull.entry) : '没有 POST',
  );

  // ---- 不合法：一个请求都不能发出去 ----
  const rejects = [
    ['"5-"（缺结束页）', '5-'],
    ['"abc"', 'abc'],
    ['空串 ""（不能当成"没给"）', ''],
    ['超长（201 个字符）', '1'.repeat(201)],
    ['非字符串（数字 5）', 5],
    ['开头的逗号 ",5"', ',5'],
    ['结尾的逗号 "5,"', '5,'],
    ['只有逗号 ","', ','],
    ['空格 " "', ' '],
  ];

  for (const [name, value] of rejects) {
    const attempt = await submitOnce({ pageRanges: value });
    record(
      attempt.result && attempt.result.ok === false && attempt.result.kind === 'invalid-request'
        && attempt.calls.length === 0,
      `非法值 ${name} → invalid-request 且一个请求都不发`,
      `实际 kind=${attempt.result && attempt.result.kind}，请求 ${attempt.calls.length} 条`,
    );
  }
}

async function main() {
  log('=== 云端 MinerU 通道验收（源码抽取执行） ===');

  let api;
  try {
    api = loadModule();
  } catch (err) {
    log(`FAIL  从 electron/main.cjs 抽取函数失败：${err.message}`);
    process.exit(1);
  }

  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'mineru-cloud-verify-'));
  try {
    verifyTokenRedaction(api);
    verifyStorageUrl(api);
    verifySafeEntryPath(api, sandbox);
    await verifyZipExtraction(api, sandbox);
    await verifyUrlAssembly(api);
    await verifyParamGuards(api);
    verifyFigureChannel(api, sandbox);
    verifyPreloadBridgeShape();
    await verifyPageRanges();

    if (process.argv.includes('--live')) {
      await runLive(api);
    } else {
      log('\n（未加 --live，跳过真实云端解析）');
    }

    // 最后一个断言留给自己：整段输出里不能出现 token
    record(
      !secret || !printed.some((line) => line.includes(secret)),
      '输出里没有出现 token',
      secret ? '已扫描全部输出行' : '（没有 token，跳过）',
    );
  } finally {
    fs.rmSync(sandbox, { recursive: true, force: true });
  }

  log(`\n${fail === 0 ? 'ALL PASS' : 'HAS FAILURE'}  通过 ${pass}，失败 ${fail}`);
  process.exit(fail === 0 ? 0 : 1);
}

main().catch((err) => {
  log(`\nHAS FAILURE  验收脚本自身出错：${err && err.stack ? err.stack : err}`);
  process.exit(1);
});
