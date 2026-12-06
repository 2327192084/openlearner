/**
 * 启动**真正的打包产物**（release/win-unpacked/OpenLeaner.exe）验一遍界面。
 *
 * ## 为什么另起一个脚本，而不是用 verify-packaged.cjs
 *
 * `verify-packaged.cjs` 是 v1 那套壳写的（`.shell__link`、「资料库」标题、
 * 「创建学习库」按钮、7 条导航），v2 改版后它的选择器全对不上，现在跑必挂
 * 在「首屏不是白屏」与「导航 7 条」——那是脚本过期，不是包坏了（同一个包
 * 用本脚本一跑就起来）。它验的还有一半价值：把 asar 解出来看结构、数资源，
 * 那部分仍然会跑；界面部分以本脚本为准。
 *
 * ## 它验什么
 *
 * 1. exe 真的能启动，并加载 `app.asar/dist/index.html`（file://，生产路径）
 * 2. v2 外壳画出来了，侧栏入口点得通
 * 3. 「文档解析」页里三张引擎卡都在，第三张是「MinerU 云端解析」
 *    —— 这就是这次发版要证明的事：云端解析真的打进了包，不是只在源码里
 * 4. 新 profile 没填 Token 时，云端卡如实禁用并写原因（铁律⑦）
 * 5. exe 的 VersionInfo.FileVersion 与 package.json 一致
 *
 * 用干净的 `--user-data-dir` 跑，并在 IndexedDB 里放一个 `.skip-migration`
 * 占位文件：`migrateLegacyData()` 只看目录里有没有文件，有这个就跳过，
 * 免得把用户真实学习库复制进来（复制不改原库，但会让断言依赖「库里恰好有什么」）。
 *
 * 跑：node scripts/verify-packaged-launch.cjs
 */

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const EXE = path.join(ROOT, 'release', 'win-unpacked', 'OpenLeaner.exe');
const OUT = path.join(ROOT, '.verify-shots');
const PROFILE = path.join(OUT, 'pkg-launch-profile');
const PORT = 9941;
const LOG = path.join(OUT, 'log-packaged-launch.txt');

const results = [];
function say(line) {
  fs.mkdirSync(OUT, { recursive: true });
  fs.appendFileSync(LOG, `${line}\n`);
  console.log(line);
}
function rec(name, ok, detail = '') {
  results.push({ name, pass: ok, detail });
  say(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class Cdp {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(JSON.stringify(msg.error)));
        else resolve(msg.result);
      }
    });
  }
  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
      setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`CDP 超时: ${method}`));
        }
      }, 30000);
    });
  }
  async eval(expression) {
    const res = await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
      userGesture: true,
    });
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description ?? res.exceptionDetails.text);
    }
    return res.result.value;
  }
  async shot(name) {
    const { data } = await this.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(OUT, name), Buffer.from(data, 'base64'));
  }
}

async function attach() {
  for (let i = 0; i < 120; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
      const target = list.find((t) => t.type === 'page' && String(t.url).includes('app.asar'));
      if (target) {
        const ws = new WebSocket(target.webSocketDebuggerUrl);
        await new Promise((resolve, reject) => {
          ws.addEventListener('open', resolve, { once: true });
          ws.addEventListener('error', reject, { once: true });
        });
        const cdp = new Cdp(ws);
        await cdp.send('Page.enable');
        await cdp.send('Runtime.enable');
        return { cdp, url: target.url };
      }
    } catch {
      /* 还没起来 */
    }
    await sleep(500);
  }
  throw new Error('连不上打包产物的调试端口');
}

/** 等侧栏画出来（v2 的入口是 .nav-item） */
async function waitReady(cdp, timeoutMs = 40000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const n = await cdp.eval(`document.querySelectorAll('.nav-item').length`);
    if (n > 0) return n;
    await sleep(500);
  }
  return 0;
}

/** 点侧栏入口（分组默认收起，要先展开） */
async function nav(cdp, label) {
  await cdp.eval(`(() => {
    for (const g of document.querySelectorAll('.nav-group[aria-expanded="false"]')) g.click();
    return true;
  })()`);
  await sleep(400);
  for (let attempt = 0; attempt < 5; attempt++) {
    const ok = await cdp.eval(`(() => {
      const links = [...document.querySelectorAll('.nav-item, .shell__link')];
      const hit = links.find((a) => (a.innerText || '').trim().indexOf(${JSON.stringify(label)}) >= 0);
      if (!hit) return false;
      hit.click();
      return true;
    })()`);
    if (ok === true) {
      await sleep(900);
      return true;
    }
    await sleep(500);
  }
  return false;
}

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(LOG, '');
  say(`打包产物启动验收 ${new Date().toISOString()}`);

  if (!fs.existsSync(EXE)) {
    say(`找不到 ${EXE}，请先跑 npm run electron:pack`);
    process.exit(1);
  }

  // 1. exe 的资源版本
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const psOut = require('node:child_process').execFileSync(
    'powershell',
    [
      '-NoProfile',
      '-Command',
      `(Get-Item '${EXE}').VersionInfo.FileVersion`,
    ],
    { encoding: 'utf8' },
  ).trim();
  rec(
    'exe 的 VersionInfo.FileVersion 与 package.json 一致',
    psOut === pkg.version,
    `exe=${psOut} package.json=${pkg.version}`,
  );

  // 干净的 profile，且不让它迁移用户真实学习库
  fs.rmSync(PROFILE, { recursive: true, force: true });
  fs.mkdirSync(path.join(PROFILE, 'IndexedDB'), { recursive: true });
  fs.writeFileSync(path.join(PROFILE, 'IndexedDB', '.skip-migration'), 'verify');

  const app = spawn(
    EXE,
    [
      `--user-data-dir=${PROFILE}`,
      '--no-sandbox',
      `--remote-debugging-port=${PORT}`,
      '--window-size=1440,900',
    ],
    { stdio: 'ignore' },
  );
  app.on('error', () => {});

  let exitCode = 0;
  try {
    const { cdp, url } = await attach();
    rec('打包产物启动并加载 app.asar 里的界面', url.includes('app.asar/dist/index.html'), url.slice(-60));

    const navCount = await waitReady(cdp);
    rec('v2 外壳画出来了（侧栏入口 > 0）', navCount > 0, `.nav-item=${navCount}`);
    await cdp.shot('packaged-01-shell.png');

    /*
     * 引擎选择器是跟着「选中的资料」渲染的 —— 空库进解析页看不到卡片。
     * 所以先导一份 fixture 进去（DOM.setFileInputFiles，跟其它验收脚本同一手法）。
     */
    const PDF = path.join(ROOT, 'src', 'test', 'fixtures', 'scanned.pdf');
    rec('侧栏能进「资料」', (await nav(cdp, '资料')) === true);
    await cdp.send('DOM.enable');
    const doc = await cdp.send('DOM.getDocument', { depth: -1 });
    const fi = await cdp.send('DOM.querySelector', {
      nodeId: doc.root.nodeId,
      selector: 'input[type="file"][accept*=".pdf"], input[type="file"][accept*="pdf"]',
    });
    const inputNode = fi.nodeId
      ? fi.nodeId
      : (await cdp.send('DOM.querySelector', { nodeId: doc.root.nodeId, selector: 'input[type="file"]' }))
          .nodeId;
    if (!inputNode) throw new Error('资料页没有文件输入框');
    await cdp.send('DOM.setFileInputFiles', { files: [PDF], nodeId: inputNode });
    await sleep(6000);
    const importedCount = await cdp.eval(`document.querySelectorAll('.source-row').length`);
    rec('扫描件导入成功（否则下面的卡片断言会空过）', importedCount >= 1, `.source-row=${importedCount}`);

    rec('侧栏能进「文档解析」', (await nav(cdp, '文档解析')) === true);
    const picked = await cdp.eval(`(() => {
      const rows = [...document.querySelectorAll('.pp-source')];
      if (!rows[0]) return false;
      rows[0].click();
      return true;
    })()`);
    rec('选中那份扫描件', picked === true);
    await sleep(1200);

    const cards = await cdp.eval(`(() => {
      const cards = [...document.querySelectorAll('.engine-opt')];
      const third = cards[2];
      return {
        n: cards.length,
        name: (third?.querySelector('.engine-opt__name')?.textContent || '').trim(),
        disabled: !!third?.querySelector('input[type="radio"]')?.disabled,
        why: (third?.querySelector('.engine-opt__why')?.textContent || '').trim(),
      };
    })()`);
    rec('产物里有三张引擎卡', cards.n === 3, `实际 ${cards.n} 张`);
    rec(
      '★ 第三张是「MinerU 云端解析」（云端功能真的进了包）',
      String(cards.name).includes('MinerU 云端解析'),
      `name=${cards.name}`,
    );
    rec(
      '★ 没填 Token 时如实禁用并写原因（铁律⑦）',
      cards.disabled === true && String(cards.why).includes('Token'),
      `disabled=${cards.disabled} why=${cards.why.slice(0, 40)}`,
    );
    await cdp.shot('packaged-02-cloud-card.png');

    const bridge = await cdp.eval(`(() => ({
      hasBridge: !!window.openleaner,
      cloud: typeof window.openleaner?.mineruCloud?.available,
      available: window.openleaner?.mineruCloud?.available ?? null,
    }))()`);
    rec(
      '产物里云端桥在位（preload 打进去了）',
      bridge.hasBridge === true && bridge.available === true,
      `available=${bridge.available}`,
    );

    /*
     * 资料删除的两个选项（0.41.2 起）：产物里也验一次。
     *
     * 这里只断言「按钮换成了「只删资料」、刚导入的资料没有第二个按钮」——
     * 真要点下去删，得先造出知识点/题组那些产物，那是
     * `verify-source-purge.cjs` 在源码树上干的事（那条路才验得干净）。
     */
    rec('侧栏能回到「资料」', (await nav(cdp, '资料')) === true);
    const opened = await cdp.eval(`(() => {
      const row = document.querySelector('.source-item');
      const btn = row?.querySelector('.source-item__delete');
      if (!btn) return false;
      btn.click();
      return true;
    })()`);
    await sleep(1200);
    const freshDialog = await cdp.eval(`(() => {
      const box = document.querySelector('.set-modal__box');
      if (!box) return { open: false };
      const actions = [...box.querySelectorAll('.set-modal__actions button')].map((b) => (b.innerText || '').trim());
      return {
        open: true,
        actions,
        aside: (box.querySelector('.set-modal__aside')?.textContent || '').trim() || null,
        hint: (box.querySelector('.set-hint')?.textContent || '').trim(),
      };
    })()`);
    rec('产物里能打开删除确认框', opened === true && freshDialog.open === true);
    rec(
      '★ 产物里主按钮已经是「只删资料」（0.41.2 的新文案进了包）',
      freshDialog.actions.includes('只删资料'),
      JSON.stringify(freshDialog.actions),
    );
    rec(
      '★ 刚导入、还没整理过的资料不摆第二个按钮（不做假开关）',
      freshDialog.aside === null && freshDialog.actions.length === 2,
      `aside=${freshDialog.aside} hint=${freshDialog.hint.slice(0, 30)}`,
    );
    await cdp.shot('packaged-03-delete-dialog.png');
    const cancelled = await cdp.eval(`(() => {
      const box = document.querySelector('.set-modal__box');
      const btn = box ? [...box.querySelectorAll('.set-modal__actions button')].find((b) => (b.innerText || '').trim() === '取消') : null;
      if (!btn) return false;
      btn.click();
      return true;
    })()`);
    await sleep(600);
    rec('点「取消」后框关掉、资料还在', cancelled === true && (await cdp.eval(`document.querySelectorAll('.source-item').length`)) >= 1);

    // ---- 主题：产物里也得是「整套换」，不是只换按钮 ----
    rec('侧栏能进「设置」', (await nav(cdp, '设置')) === true);
    const pickedAppearance = await cdp.eval(`(() => {
      const tab = [...document.querySelectorAll('button')].find((b) => (b.innerText || '').trim() === '外观');
      if (!tab) return false;
      tab.click();
      return true;
    })()`);
    await sleep(600);
    const themeCards = await cdp.eval(`document.querySelectorAll('.appearance-card').length`);
    rec('★ 产物里有五套主题卡', pickedAppearance === true && themeCards === 5, `卡=${themeCards}`);
    const switched = await cdp.eval(`(() => {
      const card = [...document.querySelectorAll('.appearance-card')].find((c) => (c.innerText || '').includes('朱砂'));
      if (!card) return null;
      card.click();
      return true;
    })()`);
    await sleep(700);
    const theme = await cdp.eval(`(() => {
      const app = document.querySelector('[data-accent]');
      const bg = app ? getComputedStyle(app).backgroundColor : null;
      const paper = getComputedStyle(document.documentElement).getPropertyValue('--paper').trim();
      return { accent: app ? app.dataset.accent : null, bg, paper };
    })()`);
    rec(
      '★ 换主题时桌面（画布）跟着换，不只是按钮',
      switched === true && theme.accent === 'vermilion' && theme.bg === 'rgb(24, 18, 17)',
      `data-accent=${theme.accent} app=${theme.bg} --paper=${theme.paper}`,
    );
    await cdp.shot('packaged-04-theme-vermilion.png');
  } catch (err) {
    rec('脚本跑完', false, err instanceof Error ? err.message : String(err));
    exitCode = 1;
  } finally {
    try {
      app.kill();
    } catch {
      /* ignore */
    }
    await sleep(500);
  }

  const failed = results.filter((r) => !r.pass).length;
  say(`\n通过 ${results.length - failed}，失败 ${failed}`);
  process.exit(failed > 0 ? 1 : exitCode);
}

main().catch((err) => {
  say(`\n验收脚本自身出错：${err && err.stack ? err.stack : err}`);
  process.exit(1);
});
