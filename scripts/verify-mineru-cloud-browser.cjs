/**
 * 验收第 6 条（方案第 5 节）：**浏览器直开不能摆假按钮**。
 *
 * 云端解析要经主进程上传，浏览器里没有那条通道。如果没有这条防线，
 * 网页版会渲染出一张看起来能点的「MinerU 云端解析」卡，点了才报
 * 「云端解析需要桌面版」—— 那就是假开关。
 *
 * 这里起 `vite preview`（产物 dist/ 的真浏览器环境），用 Edge 无头打开，
 * 断言：
 *   1. 解析页里**没有**「MinerU 云端解析」这张卡
 *   2. 也没有任何写着「上传到 mineru.net」的按钮
 *   3. 本机 MinerU 那条仍然在（浏览器里它也跑不了，但它如实标了原因）
 *
 *   node scripts/verify-mineru-cloud-browser.cjs
 *
 * 需要先 `npm run build`。
 */

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const ROOT = path.join(__dirname, '..');
const OUT = path.join(ROOT, '.verify-shots');
const PORT = 9471;
const PREVIEW_PORT = 4199;
/* 导入一份扫描版 PDF 用来把解析面板叫出来（浏览器里它必须是「跑不了」） */
const PDF = process.env.VERIFY_PDF
  ? path.resolve(String(process.env.VERIFY_PDF))
  : path.join(ROOT, 'src', 'test', 'fixtures', 'scanned.pdf');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const rec = (name, pass, detail = '') => {
  results.push({ name, pass });
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`);
};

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
  for (let i = 0; i < 80; i++) {
    try {
      const created = await fetch(`http://127.0.0.1:${PORT}/json/new?about:blank`, {
        method: 'PUT',
      }).then((r) => r.json());
      const ws = new WebSocket(created.webSocketDebuggerUrl);
      await new Promise((resolve, reject) => {
        ws.addEventListener('open', resolve, { once: true });
        ws.addEventListener('error', reject, { once: true });
      });
      return new Cdp(ws);
    } catch {
      await sleep(300);
    }
  }
  throw new Error('连不上 Edge 的调试端口');
}

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const profile = path.join(OUT, 'edge-profile-cloud-browser');
  fs.rmSync(profile, { recursive: true, force: true });

  /*
   * 直接跑 vite 的 js 入口，不走 npx。
   *
   * Node 24 在 Windows 上 spawn 一个 .cmd（npx.cmd）会抛 `spawn EINVAL`，
   * 而 `shell: true` 又会把参数交给 cmd 再解释一遍。用 node + vite.js
   * 最省事，也不依赖 PATH 里有没有 npx。
   */
  const preview = spawn(
    process.execPath,
    [
      path.join(ROOT, 'node_modules', 'vite', 'bin', 'vite.js'),
      'preview',
      '--port',
      String(PREVIEW_PORT),
      '--strictPort',
    ],
    { cwd: ROOT, stdio: 'ignore', env: { ...process.env } },
  );
  const edge = spawn(
    EDGE,
    [
      '--headless=new',
      '--disable-gpu',
      '--no-sandbox',
      '--no-first-run',
      '--disable-extensions',
      `--remote-debugging-port=${PORT}`,
      `--user-data-dir=${profile}`,
      '--window-size=1440,1000',
      'about:blank',
    ],
    { stdio: 'ignore' },
  );

  let exitCode = 0;
  try {
    /* 等预览服务起来 */
    for (let i = 0; i < 60; i++) {
      try {
        const r = await fetch(`http://127.0.0.1:${PREVIEW_PORT}/`);
        if (r.ok) break;
      } catch {
        /* 还没起来 */
      }
      await sleep(400);
    }

    const cdp = await attach();
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1440,
      height: 1000,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await cdp.send('Page.navigate', { url: `http://127.0.0.1:${PREVIEW_PORT}/` });
    await sleep(4000);

    /* 浏览器里没有桥，这是前提 —— 先把它断言出来，别测了个假前提 */
    const bridge = await cdp.eval(
      `(typeof window.openleaner === 'undefined' || !window.openleaner) ? 'absent' : 'present'`,
    );
    rec('浏览器环境里没有桌面桥', bridge === 'absent', bridge);

    /* 进文档解析页（要先把收起的分组都展开） */
    const nav = await cdp.eval(`(() => {
      for (const g of document.querySelectorAll('.nav-group[aria-expanded="false"]')) g.click();
      return true;
    })()`);
    await sleep(500);
    const clicked = await cdp.eval(`(() => {
      const links = [...document.querySelectorAll('.nav-item, .shell__link')];
      const hit = links.find((a) => (a.innerText || '').indexOf('文档解析') >= 0);
      if (!hit) return false;
      hit.click();
      return true;
    })()`);
    rec('浏览器里能进文档解析页', nav === true && clicked === true);
    await sleep(1500);

    const view = await cdp.eval(`(() => {
      const cards = [...document.querySelectorAll('.engine-opt')];
      const texts = cards.map((c) => (c.textContent || '').replace(/\\s+/g, ' ').trim());
      const panel = document.querySelector('.convert-panel');
      const buttons = [...document.querySelectorAll('button')].map((b) =>
        (b.textContent || '').replace(/\\s+/g, ' ').trim(),
      );
      return {
        cards: cards.length,
        cardTexts: texts,
        panelText: panel ? (panel.textContent || '').replace(/\\s+/g, ' ').slice(0, 400) : null,
        cloudButtons: buttons.filter((t) => t.includes('云端解析') || t.includes('mineru.net')),
      };
    })()`);

    rec(
      '★ 浏览器里没有「MinerU 云端解析」这张卡',
      !view.cardTexts.some((t) => t.includes('MinerU 云端解析')),
      `卡片：${JSON.stringify(view.cardTexts)}`,
    );
    rec(
      '★ 页面上也没有任何「上传到 mineru.net」的按钮',
      (view.cloudButtons ?? []).length === 0,
      JSON.stringify(view.cloudButtons),
    );
    /*
     * 光「没有卡片」还不够 —— 卡片只在选中一份资料之后才渲染，没选资料
     * 时面板根本不存在，这个断言会白过。所以真导入一份 PDF、选中它，
     * 再看那块面板到底怎么说话。
     *
     * 浏览器里没有 IPC，`DOM.setFileInputFiles` 那套要 nodeId；这里改用
     * DataTransfer 直接给 input 塞一个 File —— React 的 onChange 只认
     * `e.target.files`，走这条路等价于用户真选了一个文件。
     */
    /* 文件输入框在「资料」页（SourcesPage 里那个 hidden input），先过去 */
    const toSources = await cdp.eval(`(async () => {
      for (const g of document.querySelectorAll('.nav-group[aria-expanded="false"]')) g.click();
      await new Promise((r) => setTimeout(r, 400));
      /* 侧栏这一项的文字是「资料」加资料数（如 资料 换行 0），所以用包含判断 */
      const hit = [...document.querySelectorAll('.nav-item')].find((n) =>
        (n.innerText || '').includes('资料'),
      );
      if (!hit) return false;
      hit.click();
      return true;
    })()`);
    await sleep(1500);
    console.log(
      'DEBUG nav=' + JSON.stringify(await cdp.eval(`[...document.querySelectorAll('.nav-item, .shell__link')].map(n=>(n.innerText||'').trim()).slice(0,30)`)),
      'inputs=' + JSON.stringify(await cdp.eval(`[...document.querySelectorAll('input[type=file]')].map(i=>i.accept)`)),
      'toSources=' + toSources,
    );
    const pdfB64 = fs.readFileSync(PDF).toString('base64');
    const imported = await cdp.eval(`(async () => {
      const inputs = [...document.querySelectorAll('input[type=file]')];
      const input = inputs.find((i) => /pdf|image/i.test(i.accept || '')) ?? inputs[0];
      if (!input) return { ok: false, why: '没有文件输入框' };
      const bin = atob('${pdfB64}');
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      const file = new File([bytes], ${JSON.stringify(path.basename(PDF))}, { type: 'application/pdf' });
      const dt = new DataTransfer();
      dt.items.add(file);
      input.files = dt.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
      return { ok: true, accept: input.accept };
    })()`);
    await sleep(6000);
    /* 回到解析页选它 */
    const backToParse = await cdp.eval(`(async () => {
      for (const g of document.querySelectorAll('.nav-group[aria-expanded="false"]')) g.click();
      await new Promise((r) => setTimeout(r, 400));
      const hit = [...document.querySelectorAll('.nav-item')].find((n) =>
        (n.innerText || '').includes('文档解析'),
      );
      if (!hit) return false;
      hit.click();
      return true;
    })()`);
    await sleep(2000);
    const picked = await cdp.eval(`(() => {
      const row = document.querySelector('.pp-source');
      if (!row) return { ok: false, why: '资料没出现在解析页列表里' };
      row.click();
      return { ok: true, label: (row.innerText || '').replace(/\s+/g, ' ').slice(0, 40) };
    })()`);
    await sleep(2000);
    const after = await cdp.eval(`(() => {
      const panel = document.querySelector('.convert-panel');
      const cards = [...document.querySelectorAll('.engine-opt')].map((c) =>
        (c.textContent || '').replace(/\s+/g, ' ').trim(),
      );
      const body = document.body.innerText.replace(/\s+/g, ' ');
      const cloudCard = [...document.querySelectorAll('.engine-opt')].find((c) =>
        (c.textContent || '').includes('MinerU 云端解析'),
      );
      const radio = cloudCard ? cloudCard.querySelector('input[type=radio]') : null;
      const why = cloudCard
        ? (cloudCard.querySelector('.engine-opt__why')?.textContent || '').replace(/\s+/g, ' ')
        : '';
      return {
        panelText: panel ? (panel.textContent || '').replace(/\s+/g, ' ') : null,
        cards,
        mentionsMineruNet: body.includes('mineru.net'),
        cloud: { enabled: radio ? !radio.disabled : false, why: why.trim() },
        cloudButtons: [...document.querySelectorAll('button')]
          .filter((b) => (b.textContent || '').includes('云端解析'))
          .map((b) => ({ text: (b.textContent || '').trim(), disabled: b.disabled })),
      };
    })()`);
    rec('浏览器里能导入并选中一份 PDF（否则下面的断言会白过）',
      toSources === true && backToParse === true && imported.ok === true && picked.ok === true,
      `${imported.ok ? '已导入' : imported.why}/${picked.ok ? picked.label : picked.why}`);
    /*
     * 这里要的不是「卡片不存在」—— 方案第 5 节写的是「看不到**假**按钮」，
     * 明确允许「禁用 + 一句原因」。浏览器里那张卡就该在、但点不动，
     * 并且把原因写出来。假按钮才是问题：能点、点了才告诉你不支持。
     */
    rec(
      '★ 浏览器里云端解析是禁用的，并且写清了原因（不是能点的假按钮）',
      after.cloud.enabled === false && /桌面版|浏览器/.test(after.cloud.why || ''),
      `enabled=${after.cloud.enabled} why=${after.cloud.why}`,
    );
    rec(
      '★ 浏览器里没有任何「云端解析」按钮可点（只有禁用的卡）',
      (after.cloudButtons ?? []).filter((t) => !t.disabled).length === 0,
      JSON.stringify(after.cloudButtons),
    );
    rec(
      '★ 面板如实说明这个环境跑不了解析（不是静默摆空按钮）',
      Boolean(after.panelText && /桌面|浏览器|装|不可用|用不了/.test(after.panelText)),
      (after.panelText ?? '(没有面板)').slice(0, 100),
    );
    await cdp.shot('cloud-browser-02-panel.png');
    await cdp.shot('cloud-browser-01-no-fake-button.png');
  } catch (err) {
    rec('脚本自身跑完', false, err instanceof Error ? err.message : String(err));
    exitCode = 1;
  } finally {
    try {
      edge.kill();
    } catch {
      /* ignore */
    }
    try {
      preview.kill();
    } catch {
      /* ignore */
    }
  }

  const failed = results.filter((r) => !r.pass).length;
  console.log(`\n通过 ${results.length - failed}，失败 ${failed}`);
  if (failed > 0) exitCode = 1;
  process.exit(exitCode);
})();
