/**
 * MinerU 云端解析的桌面端验收（2026-11-29）。
 *
 * ## 它验的是「只有真跑才知道」的那几条
 *
 * 单测能证明协议层、状态机、结果转换都对（cloud-client / cloud-jobs /
 * cloud-result / cloud-run 共 100 条），但证明不了这些：
 *
 *   1. 真桌面版里云端那条路真的接上了（不是「做了没接上」）
 *   2. 没填 Token 时入口是禁用的、而且写了原因（不点才报错）
 *   3. 填了 Token 之后入口真的变可用（设置页 ↔ 解析页是通的）
 *   4. 真跑一份扫描件：正文写进去、按页对得上、能全局搜索命中
 *   5. 跑到一半关掉应用，重开还能接着等（状态机持久化真的生效）
 *
 * ## 怎么跑
 *
 *   node scripts/verify-mineru-cloud-ui.cjs
 *
 * 用源码树直接起 Electron（`electron .` 读 dist/），用户数据放在
 * `.verify-shots/ol-cloud-profile`（每次清空，不碰真实学习库）。
 * 需要先 `npm run build`；需要 `.tmp/mineru-token.txt`（真 Token，
 * **脚本全程不打印它**）。没有 Token 时只跑「禁用 + 原因」那几条。
 *
 * 会真实调用一次 MinerU（3 页，官方免费额度内）。
 */

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(ROOT, '.verify-shots');
const PROFILE = path.join(OUT, 'ol-cloud-profile');
/* 换一份 PDF 复跑（比如带插图的大文件）：
 *   VERIFY_PDF=<pdf 路径> VERIFY_FIGURES=1 VERIFY_WAIT_LOOPS=400 node scripts/verify-mineru-cloud-ui.cjs
 * 不给就还是 3 页的 fixtures/scanned.pdf。 */
const PDF = process.env.VERIFY_PDF
  ? path.resolve(String(process.env.VERIFY_PDF))
  : path.join(ROOT, 'src', 'test', 'fixtures', 'scanned.pdf');
/* 「有文字层」的对照样本：用来验入口对这类资料是关着的 */
const TEXT_PDF =
  process.env.VERIFY_TEXT_PDF || path.join(ROOT, 'src', 'test', 'fixtures', 'course.pdf');
const EXPECT_FIGURES = process.env.VERIFY_FIGURES === '1';
const WAIT_LOOPS = Number(process.env.VERIFY_WAIT_LOOPS || 120);
const TOKEN_FILE = path.join(ROOT, '.tmp', 'mineru-token.txt');
const ELECTRON = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
/*
 * 调试端口。默认 9931，可用 VERIFY_PORT 换一个 —— 2026-11-30 真跑时撞过一次：
 * 本机有别的程序占着 9931，Electron 的 devtools 服务起不来（日志里是
 * `bind() ... 以一种访问权限不允许的方式做了一个访问套接字的尝试`），
 * 脚本只会报「连不上 Electron 的调试端口」，看不出是端口被占。
 */
const PORT = Number(process.env.VERIFY_PORT || 9931);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const results = [];
function rec(name, pass, detail = '') {
  results.push({ name, pass: pass === true, detail });
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`);
}

/* ------------------------------------------------------------------ CDP */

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
  async shot(file) {
    const { data } = await this.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(OUT, file), Buffer.from(data, 'base64'));
    return file;
  }
}

async function attach() {
  for (let i = 0; i < 200; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
      const target = list.find((t) => t.type === 'page' && String(t.url).startsWith('file://'));
      if (target) {
        const ws = new WebSocket(target.webSocketDebuggerUrl);
        await new Promise((resolve, reject) => {
          ws.addEventListener('open', resolve, { once: true });
          ws.addEventListener('error', reject, { once: true });
        });
        const cdp = new Cdp(ws);
        await cdp.send('Page.enable');
        await cdp.send('Runtime.enable');
        await cdp.send('DOM.enable');
        return cdp;
      }
    } catch {
      /* 还没起来 */
    }
    await sleep(250);
  }
  throw new Error(
    `连不上 Electron 的调试端口 ${PORT}（也可能是这个端口被别的程序占了，换一个：VERIFY_PORT=9943）`,
  );
}

function launch() {
  const child = spawn(
    ELECTRON,
    [ROOT, `--user-data-dir=${PROFILE}`, '--no-sandbox', `--remote-debugging-port=${PORT}`, '--window-size=1440,900'],
    { stdio: 'ignore', env: { ...process.env, OPENLEANER_VERIFY: '1' } },
  );
  child.on('error', () => {});
  return child;
}

/* --------------------------------------------------------------- 页面动作 */

/**
 * 等界面真的画出来（重启后尤其需要）。
 *
 * 重启那步原来直接 `nav()`，结果第一次跑挂在「重开后进入文档解析页」——
 * 那时应用还在 bootstrap（读 IndexedDB、建服务），侧栏一个 `.nav-item`
 * 都还没有，按文案当然找不到。等侧栏出现再点，才是在验界面。
 */
async function waitReady(cdp, timeoutMs = 40000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const n = await cdp.eval(`document.querySelectorAll('.nav-item').length`);
    if (n > 0) return true;
    await sleep(500);
  }
  return false;
}

/**
 * 点侧栏某个入口（按文案）。
 *
 * 侧栏的分组是**可折叠**的，默认只展开前几组 —— 「文档解析」在最后那个
 * 「课程准备与管理」组里，默认是收起的。所以要先展开所有收起的分组，
 * 否则 `querySelectorAll('.nav-item')` 里根本没有那一项（第一次跑验收
 * 就是这么挂的：点击返回 false，后面所有断言连锁失败）。
 */
async function nav(cdp, label) {
  /*
   * 展开分组必须**单独一次 evaluate**。
   *
   * 原来「点开分组 → 立刻查找入口」写在同一个表达式里，第二次跑挂在
   * 重启后的那一次：`.click()` 只是排队了一次 React 状态更新，同一个
   * 同步块里 DOM 还是旧的（那一组还没渲染出 `.nav-item`），于是查找失败。
   * 分开两次 + 等一帧才是真的在点看得见的按钮。
   */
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
      await sleep(1200);
      return true;
    }
    await sleep(600);
  }
  return false;
}

/** 解析页里选中第 index 份资料 */
async function pickSource(cdp, index = 0) {
  const ok = await cdp.eval(`(() => {
    const rows = [...document.querySelectorAll('.pp-source')];
    if (!rows[${index}]) return false;
    rows[${index}].click();
    return true;
  })()`);
  await sleep(800);
  return ok === true;
}

/** 云端那张引擎卡的现状 */
async function cloudCard(cdp) {
  return cdp.eval(`(() => {
    const cards = [...document.querySelectorAll('.engine-opt')];
    const card = cards[2];
    if (!card) return { cards: cards.length, found: false };
    const radio = card.querySelector('input[type="radio"]');
    const nameEl = card.querySelector('.engine-opt__name');
    return {
      cards: cards.length,
      found: true,
      name: (nameEl?.textContent || '').trim(),
      tag: (card.querySelector('.engine-opt__tag')?.textContent || '').trim(),
      disabled: !!radio?.disabled,
      on: card.classList.contains('engine-opt--on'),
      off: card.classList.contains('engine-opt--off'),
      why: (card.querySelector('.engine-opt__why')?.textContent || '').trim(),
      warn: (card.querySelector('.engine-opt__warn')?.textContent || '').trim(),
    };
  })()`);
}

/** 用原生 setter 往受控 input 里写值（React 只认这个） */
async function setInput(cdp, selector, value) {
  return cdp.eval(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return false;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(el, ${JSON.stringify(value)});
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return el.value.length;
  })()`);
}

/** 按文案点按钮（限定在某个容器内） */
async function clickText(cdp, selector, text) {
  return cdp.eval(`(() => {
    const buttons = [...document.querySelectorAll(${JSON.stringify(selector)})];
    const hit = buttons.find((b) => (b.innerText || '').trim().indexOf(${JSON.stringify(text)}) >= 0);
    if (!hit) return false;
    hit.click();
    return true;
  })()`);
}

/** 解析面板当前长什么样 */
async function panelState(cdp) {
  return cdp.eval(`(() => {
    const panel = document.querySelector('.convert-panel');
    if (!panel) return { found: false };
    const phase = panel.querySelector('.convert-panel__phase')?.innerText?.trim() ?? null;
    const detail = panel.querySelector('.convert-panel__ratio')?.innerText?.trim() ?? null;
    const doneTitle = panel.querySelector('.convert-panel__done-title')?.innerText?.trim() ?? null;
    const meta = panel.querySelector('.convert-panel__meta')?.innerText?.trim() ?? null;
    const fail = panel.querySelector('.convert-panel__failed-msg')?.innerText?.trim() ?? null;
    const blocked = panel.querySelector('.convert-panel__unavail-title')?.innerText?.trim() ?? null;
    const buttons = [...panel.querySelectorAll('button')].map((b) => (b.innerText || '').trim());
    const hasProgress = !!panel.querySelector('.convert-panel__progress');
    return {
      found: true,
      phase, detail, doneTitle, meta, fail, blocked,
      hasProgress,
      buttons,
      text: (panel.innerText || '').slice(0, 600),
    };
  })()`);
}

/* --------------------------------------------------- 直接读库（不经界面） */

/**
 * 读一份资料每一页的正文。
 *
 * 为什么要绕开界面直接读库：分片解析的判据是「第 1 页一个字都没变、第 2/3 页
 * 被重写」——这是数据层的事实，界面上只要有一句话写着「已转好」，看不出
 * 写没写对页。阅读器还能分页渲染，比字符串比对更绕。
 */
async function readSourcePages(cdp, titlePart) {
  return cdp.eval(`(async () => {
    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open('openleaner');
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const getAll = (store) => new Promise((resolve, reject) => {
      const req = db.transaction(store).objectStore(store).getAll();
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const sources = await getAll('sources');
    const target = sources.find((s) => String(s.title ?? '').includes(${JSON.stringify(titlePart)}));
    if (!target) return { ok: false, reason: 'no-source' };
    const segments = (await getAll('sourceSegments')).filter((s) => s.sourceId === target.id);
    const byPage = {};
    for (const seg of segments) {
      const page = Number(seg.page) || 0;
      byPage[page] = \`\${byPage[page] ?? ''}\${seg.text ?? ''}\`;
    }
    db.close();
    return {
      ok: true,
      id: target.id,
      title: target.title,
      pageCount: target.pageCount,
      segmentCount: segments.length,
      byPage,
    };
  })()`);
}

/** 读云端作业记录：页范围、状态、有没有落库 */
async function readCloudJob(cdp, sourceId) {
  if (!sourceId) return null;
  return cdp.eval(`(async () => {
    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open('openleaner');
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const rec = await new Promise((resolve, reject) => {
      const req = db.transaction('settings').objectStore('settings').get(${JSON.stringify(
        `mineru_cloud_job_${sourceId}`,
      )});
      req.onsuccess = () => resolve(req.result ?? null);
      req.onerror = () => reject(req.error);
    });
    db.close();
    if (!rec) return null;
    /*
     * settings 分区一条记录就是「id + 作业字段」平铺（见 cloud-jobs.ts 的
     * StoredCloudJob），不是 { key, value } 那种单例设置，所以直接读字段。
     */
    return {
      state: rec.state ?? null,
      pages: rec.pages ?? null,
      range: rec.range ?? null,
      ingested: rec.ingested ?? null,
      batchId: rec.batchId ?? null,
    };
  })()`);
}

/* ------------------------------------------------------------------ 主流程 */

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  if (fs.existsSync(PROFILE)) fs.rmSync(PROFILE, { recursive: true, force: true });
  /*
   * 让 `migrateLegacyData()` 认为这个库「已经在用了」。
   *
   * 主进程启动时会把 AppData 下旧位置（`openleaner` 小写）的学习库
   * 复制进当前 userData —— 那是真实用户数据。验收不该拿它当样本：
   * 一是慢（几十份资料），二是断言依赖「库里恰好有什么」。
   * 迁移函数只看 `IndexedDB` 目录里有没有文件，放一个占位文件它就跳过。
   */
  fs.mkdirSync(path.join(PROFILE, 'IndexedDB'), { recursive: true });
  fs.writeFileSync(path.join(PROFILE, 'IndexedDB', '.skip-migration'), 'verify');

  const token = fs.existsSync(TOKEN_FILE)
    ? fs.readFileSync(TOKEN_FILE, 'utf8').trim()
    : '';
  console.log(`Token：${token ? '已读到（不打印）' : '没有（只跑禁用相关的判据）'}`);
  console.log(`PDF：${path.basename(PDF)}  ${fs.statSync(PDF).size} 字节\n`);

  let app = launch();
  let cdp = null;
  let exitCode = 0;

  try {
    cdp = await attach();
    await sleep(2500);

    /* ---------- 1. 导入扫描版 PDF ---------- */
    rec('进入资料页', await nav(cdp, '资料'));
    const doc = await cdp.send('DOM.getDocument', { depth: -1 });
    const fi = await cdp.send('DOM.querySelector', {
      nodeId: doc.root.nodeId,
      selector: 'input[type="file"][accept*=".pdf"], input[type="file"][accept*="pdf"]',
    });
    const fileInput = fi.nodeId
      ? fi.nodeId
      : (await cdp.send('DOM.querySelector', { nodeId: doc.root.nodeId, selector: 'input[type="file"]' })).nodeId;
    if (!fileInput) throw new Error('资料页没有文件输入框');
    await cdp.send('DOM.setFileInputFiles', { files: [PDF], nodeId: fileInput });
    await sleep(6000);

    const imported = await cdp.eval(`(() => {
      const rows = [...document.querySelectorAll('.source-row')];
      return { n: rows.length, titles: rows.map((r) => (r.innerText || '').trim().slice(0, 40)) };
    })()`);
    rec('扫描版 PDF 导入成功', imported.n >= 1, JSON.stringify(imported.titles));
    await cdp.shot('cloud-01-imported.png');

    /* ---------- 2. 解析页：云端入口对无文本层 PDF 开放 ---------- */
    rec('进入文档解析页', await nav(cdp, '文档解析'));
    rec('选中那份扫描件', await pickSource(cdp, 0));
    await sleep(600);

    const card0 = await cloudCard(cdp);
    rec('引擎选择器有三条路（本地 / DeepSeek / MinerU 云端）', card0.cards === 3, `实际 ${card0.cards} 张卡`);
    rec(
      '第三条是「MinerU 云端解析」，且写明会上传与计费',
      card0.name.includes('MinerU 云端解析') &&
        card0.tag.includes('计费') &&
        card0.warn.includes('mineru.net'),
      `name=${card0.name} tag=${card0.tag} warn=${card0.warn.slice(0, 40)}…`,
    );

    if (!token) {
      /* 没有 Token 的分支：入口必须禁用 + 写原因（验收第 5 条 / 铁律⑦） */
      rec(
        '没填 Token 时云端那条是禁用的，并写明原因',
        card0.disabled === true && card0.why.includes('Token'),
        `disabled=${card0.disabled} why=${card0.why}`,
      );
      await cdp.shot('cloud-02-disabled-no-token.png');
    } else {
      /* ---------- 3. 设置页填 Token ---------- */
      rec('进入设置', await nav(cdp, '设置'));
      const toParse = await cdp.eval(`(() => {
        const items = [...document.querySelectorAll('.settings-nav__item')];
        const hit = items.find((b) => (b.innerText || '').trim() === '文档解析');
        if (!hit) return false;
        hit.click();
        return true;
      })()`);
      rec('设置里有「解析」分类', toParse === true);
      await sleep(800);

      const typed = await setInput(cdp, '.mineru-token__input', token);
      rec('Token 输入框可输入（密码型，不明文回显）', typed === token.length, `写入了 ${typed} 个字符`);
      await sleep(300);
      const saved = await clickText(cdp, '.mineru-path__row button, .set-section button', '保存');
      rec('点「保存」', saved === true);
      await sleep(1200);

      const tokenState = await cdp.eval(`(() => {
        const codes = [...document.querySelectorAll('.mineru-path__value')].map((c) => (c.innerText || '').trim());
        const note = [...document.querySelectorAll('.mineru-note')].map((n) => (n.innerText || '').trim());
        return { codes, note };
      })()`);
      rec(
        '保存后显示「已保存（不显示明文）」',
        tokenState.codes.some((c) => c.includes('已保存')),
        JSON.stringify(tokenState.codes),
      );
      rec('页面上没有任何地方出现 Token 明文', JSON.stringify(tokenState).indexOf(token) === -1);
      await cdp.shot('cloud-03-token-saved.png');

      /* ---------- 4. 回解析页：入口变可用 ---------- */
      rec('回到文档解析页', await nav(cdp, '文档解析'));
      rec('再选中扫描件', await pickSource(cdp, 0));
      await sleep(600);
      const card1 = await cloudCard(cdp);
      rec(
        '填了 Token 后云端入口可用（设置↔解析页是通的）',
        card1.disabled === false && card1.off === false,
        `disabled=${card1.disabled} why=${card1.why}`,
      );

      /* ---------- 5. 选云端并真跑 ---------- */
      const chose = await cdp.eval(`(() => {
        const cards = [...document.querySelectorAll('.engine-opt')];
        const radio = cards[2]?.querySelector('input[type="radio"]');
        if (!radio) return false;
        radio.click();
        return true;
      })()`);
      rec('选中「MinerU 云端解析」', chose === true);
      await sleep(600);
      await cdp.shot('cloud-04-engine-selected.png');

      const started = await clickText(cdp, '.convert-panel button', 'MinerU 云端解析');
      rec('点开始解析', started === true);
      await sleep(3000);

      const running = await panelState(cdp);
      rec(
        '进入运行态，显示阶段文字',
        running.hasProgress === true && Boolean(running.phase),
        `phase=${running.phase}`,
      );
      rec(
        '★ 运行中不再有「解析」按钮（同窗口连点是撞不出第二轮提交的）',
        running.buttons.every((b) => !b.includes('MinerU 云端解析')),
        JSON.stringify(running.buttons),
      );
      await cdp.shot('cloud-05-running.png');

      /* ---------- 6. 跑到一半关掉应用 ---------- */
      const before = await panelState(cdp);
      app.kill();
      await sleep(2500);
      console.log(`\n[已关掉应用] 关之前阶段=${before.phase}\n`);

      app = launch();
      cdp = await attach();
      rec('重开后界面能起来', await waitReady(cdp));
      await sleep(800);
      rec('重开后进入文档解析页', await nav(cdp, '文档解析'));
      rec('重开后选中同一份扫描件', await pickSource(cdp, 0));
      await sleep(3000);

      const resumed = await panelState(cdp);
      rec(
        '★ 重开应用后自动恢复轮询（不用再点一次）',
        resumed.hasProgress === true || Boolean(resumed.doneTitle),
        `phase=${resumed.phase} done=${resumed.doneTitle}`,
      );
      await cdp.shot('cloud-06-resumed.png');

      /* ---------- 7. 等它跑完 ---------- */
      let final = resumed;
      for (let i = 0; i < WAIT_LOOPS; i++) {
        final = await panelState(cdp);
        if (final.doneTitle || final.fail) break;
        await sleep(3000);
      }
      rec('云端解析跑完并写回本地', Boolean(final.doneTitle), final.doneTitle ?? final.fail ?? final.phase ?? '');
      rec(
        '写回报表写的是「云端来源」（tier=cloud 的措辞）',
        Boolean(final.meta && final.meta.includes('云端解析')),
        `meta=${final.meta}`,
      );
      /*
       * 刚成功之后**不能**再说「这份资料不需要云端解析」。
       *
       * 这是第一次真跑抓到的界面 bug：转完之后 textStatus 变 ready，
       * 「不需要云端解析」那块立刻盖了上来，等于把自己刚做完的事否掉。
       */
      rec(
        '★ 转完之后不再显示「这份资料不需要云端解析」',
        !String(final.text).includes('不需要云端解析'),
        (final.text || '').slice(0, 80).replace(/\s+/g, ' '),
      );
      /*
       * 插图（P-C3）。带图 PDF 走完云端后，正文旁边应该有真取回来的图；
       * 一张没取到也要说清楚，不能假装没有这回事。
       */
      if (EXPECT_FIGURES) {
        const figures = await cdp.eval(`(() => {
          const panel = document.querySelector('.convert-panel');
          const text = (panel?.textContent || '').replace(/\s+/g, ' ');
          return { text: text.slice(0, 600), hasNote: /取回|没取到/.test(text) };
        })()`);
        rec(
          '★ 交回插图时如实报账（取回几张 / 几张没取到）',
          figures.hasNote === true,
          figures.text.slice(0, 120),
        );
        /* 取图这条链最容易在「拿不到图」时含糊过去 —— 把整段面板文字
         * 和库里的图数都打出来，用它判断到底是取回了还是报错了。 */
        console.log('PANEL-FULL:', figures.text);
        const imgCount = await cdp.eval(`(async () => {
          const db = await new Promise((res, rej) => {
            const req = indexedDB.open('openleaner');
            req.onsuccess = () => res(req.result);
            req.onerror = () => rej(req.error);
          });
          const rows = await new Promise((res, rej) => {
            const req = db.transaction('sourceImages').objectStore('sourceImages').getAll();
            req.onsuccess = () => res(req.result);
            req.onerror = () => rej(req.error);
          });
          return rows.length;
        })()`);
        rec('★ 插图真的进了库（sourceImages 有记录）', imgCount > 0, `sourceImages=${imgCount}`);
      }
      await cdp.shot('cloud-07-done.png');

      /* ---------- 8. 正文真的进了库：看原文 + 全局搜索 ---------- */
      const opened = await clickText(cdp, '.pp-next button', '看原文');
      rec('从解析页打开阅读器', opened === true);
      await sleep(3000);
      const reader = await cdp.eval(`(() => {
        const page = document.querySelector('.reader-body');
        const text = (page?.innerText || '').replace(/\\s+/g, ' ').slice(0, 400);
        const nav = document.querySelector('.reader-nav__input')?.value ?? null;
        const label = document.querySelector('.reader-nav__label')?.innerText ?? null;
        return { len: text.length, text, nav, label };
      })()`);
      rec(
        '★ 阅读器里有正文（不是空白页）',
        reader.len > 20,
        `首屏文字=${reader.text.slice(0, 60)}…`,
      );
      if (EXPECT_FIGURES) {
        const imgs = await cdp.eval(`(() => {
          const body = document.querySelector('.reader-body');
          const all = [...(body?.querySelectorAll('img') ?? [])];
          return {
            count: all.length,
            loaded: all.filter((i) => i.complete && i.naturalWidth > 0).length,
          };
        })()`);
        rec(
          '★ 阅读器里插图是真图（img 有 naturalWidth，不是坏链）',
          imgs.loaded > 0,
          `${imgs.loaded}/${imgs.count} 张加载成功`,
        );
      }
      await cdp.shot('cloud-08-reader.png');

      const paged = await cdp.eval(`(() => {
        const inp = document.querySelector('.reader-nav__input');
        if (!inp) return null;
        const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
        set.call(inp, '2');
        inp.dispatchEvent(new Event('input', { bubbles: true }));
        inp.dispatchEvent(new Event('change', { bubbles: true }));
        inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        return true;
      })()`);
      if (paged) {
        await sleep(2000);
        const page2 = await cdp.eval(`(() => {
          const page = document.querySelector('.reader-body');
          return (page?.innerText || '').replace(/\\s+/g, ' ').slice(0, 300);
        })()`);
        rec(
          '★ 跳到第 2 页有第 2 页自己的正文（溯源页码对得上）',
          page2.length > 20 && page2.slice(0, 80) !== reader.text.slice(0, 80),
          `第2页=${page2.slice(0, 60)}…`,
        );
        await cdp.shot('cloud-09-reader-page2.png');
      }

      /* ---------- 9. 全局搜索能不能搜到云端写回的正文 ----------
       *
       * 「正文进了库」和「全站都能搜到」是两件事：搜索走的是
       * sourceSegments 的全文索引，写回只改了 segments 没动索引时，
       * 阅读器看得到、搜索搜不到。所以这条必须单独验。
       */
      /*
       * 搜什么词，必须从**这份资料自己的正文**里取。
       *
       * 第一次跑这条时写死了「线性表」（那是 3 页样本里的词），换成 36 页的
       * 信号与系统教材后，正文写回一切正常、搜索却「一致没命中」—— 查的是
       * 一本没有那个词的书。硬编码词会把「索引坏了」和「书里没这个词」混成
       * 同一种失败，所以这里从阅读器首屏正文里取一个 4~8 字的中文词。
       */
      const searchTerm = (reader.text.match(/[\u4e00-\u9fa5]{4,8}/g) ?? [])[0] ?? '';
      if (!searchTerm) {
        rec('★ 全局搜索能搜到云端写回的正文（不是只有阅读器看得到）', false, '正文里取不出可搜的词');
      }
      const toSearch = await nav(cdp, '搜索');
      rec('进入全局搜索页', toSearch === true);
      await sleep(1200);
      const searched = await cdp.eval(`(async () => {
        const inp = document.querySelector('.spage__input');
        if (!inp) return { ok: false };
        const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
        set.call(inp, ${JSON.stringify(searchTerm)});
        inp.dispatchEvent(new Event('input', { bubbles: true }));
        await new Promise((r) => setTimeout(r, 200));
        const go = document.querySelector('.spage__go');
        if (go) go.click();
        return { ok: true };
      })()`);
      rec('搜索框能输入并发起搜索', searched.ok === true);
      await sleep(3000);
      const hits = await cdp.eval(`(() => {
        const summary = document.querySelector('.spage__summary')?.textContent ?? '';
        const groups = [...document.querySelectorAll('.spage__group')];
        const sources = groups.map((g) => (g.querySelector('.spage__source')?.textContent || '').trim());
        const body = (document.body.innerText || '').replace(/\s+/g, ' ');
        return {
          summary: summary.replace(/\s+/g, ' ').trim(),
          groups: groups.length,
          sources,
          hasHitText: body.includes(${JSON.stringify(searchTerm)}),
        };
      })()`);
      rec(
        '★ 全局搜索能搜到云端写回的正文（不是只有阅读器看得到）',
        hits.groups > 0 && hits.hasHitText === true,
        `summary=${hits.summary.slice(0, 60)} 命中资料=${JSON.stringify(hits.sources)}`,
      );
      await cdp.shot('cloud-10-search.png');

      /* ---------- 10. 入口只对「没有文字层」的资料开放 ----------
       *
       * 方案第 3 节要求：云端解析的入口只给无文本层 PDF。
       * 这条不是靠「点了以后报错」实现的 —— 选中一份**本来就有文字层**的
       * PDF 时，云端那张卡照样能选（它是个通用开关），但面板会把按钮换成
       * 一句「这份资料不需要云端解析」+ 原因，并且**不出现**开始按钮。
       *
       * 上面第 2 段验的是「开放」，这里验的是「关闭」，两边都要有证据，
       * 否则「只对无文本层开放」这句话就只被验了一半。
       */
      rec('回到资料页导入一份有文字层的 PDF', await nav(cdp, '资料'));
      const doc2 = await cdp.send('DOM.getDocument', { depth: -1 });
      const fi2 = await cdp.send('DOM.querySelector', {
        nodeId: doc2.root.nodeId,
        selector: 'input[type="file"][accept*=".pdf"], input[type="file"][accept*="pdf"]',
      });
      if (!fi2.nodeId) throw new Error('资料页没有文件输入框（第二次）');
      await cdp.send('DOM.setFileInputFiles', { files: [TEXT_PDF], nodeId: fi2.nodeId });
      await sleep(6000);

      rec('进入文档解析页（看有文字层的那份）', await nav(cdp, '文档解析'));
      const pickedText = await cdp.eval(`(() => {
        const rows = [...document.querySelectorAll('.pp-source')];
        const hit = rows.find((r) => (r.innerText || '').includes('course'));
        if (!hit) return false;
        hit.click();
        return true;
      })()`);
      rec('选中那份有文字层的 PDF', pickedText === true);
      await sleep(900);

      // 把引擎切到云端，才能看到「云端不适用」的那一块
      await cdp.eval(`(() => {
        const cards = [...document.querySelectorAll('.engine-opt')];
        const radio = cards[2]?.querySelector('input[type="radio"]');
        if (radio) radio.click();
        return true;
      })()`);
      await sleep(700);

      const blocked = await panelState(cdp);
      rec(
        '★ 有文字层的 PDF：整份上传被换成说明，不是点了才报错',
        String(blocked.blocked).includes('不能这样上传到云端'),
        `blocked=${blocked.blocked} 按钮=${JSON.stringify(blocked.buttons)}`,
      );
      rec(
        '★ 有文字层的 PDF：整份模式下没有开始按钮',
        !blocked.buttons.some((b) => b.includes('MinerU 云端解析')),
        JSON.stringify(blocked.buttons),
      );
      const blockedReason = await cdp.eval(
        `(() => {
          const hints = [...document.querySelectorAll('.convert-panel__hint')];
          return hints.map((h) => (h.innerText || '').trim()).join(' | ');
        })()`,
      );
      rec(
        '★ 说明里指出路：要补页就改成「指定页范围」',
        String(blockedReason).includes('指定页范围'),
        String(blockedReason).slice(0, 140),
      );
      await cdp.shot('cloud-11-blocked-text-layer.png');

      /* ---------- 11. 分片解析（2026-11-30，用户要的「补页」） ----------
       *
       * 用户原话：「未解析完全的文件解析不了，把分片解析的功能一起做进去吧」。
       *
       * 这一段的判据全部落在**库里的数据**上，不看提示文案：
       *  - 只有选中的 2-3 页被重写，第 1 页逐字不变（merge 语义）
       *  - 作业记录里存了页范围（重启后靠它算页码偏移，否则写完是错页）
       *  - 云端返回的 page_idx 是段内相对编号，写回必须是绝对页号 2/3
       * 只盯界面的话，「看起来成功了」和「真的写对页了」分不出来。
       */
      const beforeRange = await readSourcePages(cdp, 'course');
      rec(
        '分片前读到这份 PDF 的正文（作为对照）',
        beforeRange.ok === true,
        `页=${beforeRange.ok ? Object.keys(beforeRange.byPage).length : 0}`,
      );
      const page1Before = beforeRange.ok ? String(beforeRange.byPage[1] ?? '') : '';
      const page2Before = beforeRange.ok ? String(beforeRange.byPage[2] ?? '') : '';
      rec(
        '对照成立：第 1/2 页原本就有正文（这就是「有文字层」的那份）',
        page1Before.length > 20 && page2Before.length > 20,
        `第1页 ${page1Before.length} 字 / 第2页 ${page2Before.length} 字`,
      );

      const modePicked = await cdp.eval(`(() => {
        const modes = [...document.querySelectorAll('.prp__mode')];
        const range = modes.find((m) => (m.innerText || '').includes('分片解析'));
        const radio = range?.querySelector('input[type="radio"]');
        if (!radio) return false;
        radio.click();
        return true;
      })()`);
      rec('★ 云端解析也能选「分片解析」（以前这个选项只给本机 MinerU）', modePicked === true);
      await sleep(600);
      await setInput(cdp, '.prp__range label.prp__field:nth-of-type(1) .prp__input', '2');
      await setInput(cdp, '.prp__range label.prp__field:nth-of-type(2) .prp__input', '3');
      await sleep(700);
      const rangeHint = await cdp.eval(
        `(() => (document.querySelector('.prp__ok, .prp__bad')?.innerText || '').trim())()`,
      );
      rec(
        '★ 界面接受 2-3 页这个范围（没有红字）',
        String(rangeHint).includes('第 2'),
        String(rangeHint).slice(0, 80),
      );

      const afterRangeSelect = await panelState(cdp);
      rec(
        '★ 改成指定页范围后，开始按钮回来了（不再被「整份上传」拦住）',
        /* 分片模式下按钮文案是「解析这几页」，不是整份那句 */
        afterRangeSelect.buttons.some((b) => b.includes('解析这几页')),
        JSON.stringify(afterRangeSelect.buttons),
      );
      await cdp.shot('cloud-12-range-selected.png');

      const rangeStarted = await clickText(cdp, '.convert-panel button', '解析这几页');
      rec('点开始，只把这几个页传到云端', rangeStarted === true);

      let rangeFinal = { found: false };
      for (let i = 0; i < WAIT_LOOPS; i += 1) {
        await sleep(3000);
        rangeFinal = await panelState(cdp);
        if (rangeFinal.doneTitle || rangeFinal.fail) break;
        if (i === 0) await cdp.shot('cloud-13-range-running.png');
      }
      rec(
        '★ 分片解析跑完（并写回本地）',
        Boolean(rangeFinal.doneTitle),
        rangeFinal.doneTitle ?? rangeFinal.fail ?? rangeFinal.phase ?? '',
      );

      const afterRange = await readSourcePages(cdp, 'course');
      rec('分片后重新读库', afterRange.ok === true, `页=${afterRange.ok ? Object.keys(afterRange.byPage).length : 0}`);
      if (afterRange.ok) {
        const page1After = String(afterRange.byPage[1] ?? '');
        const page2After = String(afterRange.byPage[2] ?? '');
        const page3After = String(afterRange.byPage[3] ?? '');
        rec(
          '★ 第 1 页逐字没变（分片是补页，不是重写整本）',
          page1Before.length > 20 && page1After === page1Before,
          `前=${page1Before.slice(0, 30)}… 后=${page1After.slice(0, 30)}…`,
        );
        rec(
          '★ 第 2 页被这次云端结果重写（段内 page_idx 0 → 第 2 页）',
          page2After.length > 0 && page2After !== page2Before,
          `前=${page2Before.slice(0, 30)}… 后=${page2After.slice(0, 30)}…`,
        );
        rec('★ 第 3 页也有正文（段内 page_idx 1 → 第 3 页）', page3After.length > 0, `${page3After.length} 字`);
      }

      const rangeJob = await readCloudJob(cdp, afterRange.ok ? afterRange.id : '');
      rec(
        '★ 作业记录里存了页范围（重启后靠它算页码偏移）',
        rangeJob?.range?.from === 2 && rangeJob?.range?.to === 3,
        `job=${JSON.stringify(
          rangeJob && { state: rangeJob.state, pages: rangeJob.pages, range: rangeJob.range, ingested: rangeJob.ingested },
        )}`,
      );
      await cdp.shot('cloud-14-range-done.png');
    }
  } catch (err) {
    rec('脚本自身跑完', false, err instanceof Error ? err.message : String(err));
    exitCode = 1;
  } finally {
    try {
      app.kill();
    } catch {
      /* ignore */
    }
  }

  const failed = results.filter((r) => !r.pass).length;
  console.log(`\n通过 ${results.length - failed}，失败 ${failed}`);
  if (failed > 0) exitCode = 1;
  process.exit(exitCode);
})();
