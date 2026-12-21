/**
 * 验证「点进去之后左上角有返回键，点返回能回到上一页」（2026-12-21）。
 *
 * ## 用户原话
 *
 * 「首页这四个板块只有资料阅读点击后有返回键，其他的没有，补上这个功能。
 *  顺带检查有没有其他页面也缺失返回键」
 *
 * ## 根因
 *
 * 左上角返回键只在 `canGoBack` 为真时渲染，而 App 里 50 多处跳转以前
 * 直接 `setPage()`，不压栈 —— 所以只有走 `openReader()` 的「资料阅读」
 * 有返回键。现在统一走 `goPage()` / `goBackTo()`。
 *
 * ## 断言怎么设计
 *
 * 每一步都验三件事：
 *  - 点进去后**确实到了那一页**（顶栏标题对）
 *  - `.topbar__back` 存在，且 title 是「返回学习库」（不是笼统的上一页）
 *  - 点返回后**回到首页**（顶栏标题 = 学习库），且返回键消失
 *
 * 另外验一条反向约定：侧栏点击仍然清栈、不显示返回键
 * （用户点侧栏是「我要去那儿」，不是「从这儿钻进去」）。
 *
 * ⚠️ 只在数据副本上跑。默认把 `.tmp/navrow-data` 复制成 `.tmp/back-data`。
 *
 *   node scripts/verify-back-button.cjs
 */

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}
const APP = path.resolve(ROOT, arg('app', 'release/win-unpacked'));
const DATA = path.resolve(ROOT, arg('data', '.tmp/back-data'));
const SEED = path.resolve(ROOT, arg('seed', '.tmp/navrow-data'));
const PORT = Number(arg('port', '9996'));
const SHOT_DIR = path.resolve(ROOT, arg('out', '.verify-shots/back-button'));
const SLEEP_MS = Number(arg('boot-wait', '3000'));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
function record(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`);
}

async function withApp(fn) {
  const app = spawn(
    path.join(APP, 'OpenLeaner.exe'),
    [`--user-data-dir=${DATA}`, '--no-sandbox', `--remote-debugging-port=${PORT}`, '--window-size=1440,1000'],
    { stdio: 'ignore' },
  );
  let ws = null;
  try {
    let page = null;
    for (let i = 0; i < 140; i++) {
      try {
        const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
        page = list.find((t) => t.type === 'page' && (t.url || '').indexOf('file://') === 0);
        if (page) break;
      } catch {
        /* 还没起来 */
      }
      await sleep(250);
    }
    if (!page) throw new Error('Electron 没起来');
    await sleep(SLEEP_MS);

    ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((res, rej) => {
      ws.addEventListener('open', res, { once: true });
      ws.addEventListener('error', rej, { once: true });
    });

    let id = 0;
    const pending = new Map();
    ws.addEventListener('message', (ev) => {
      const m = JSON.parse(String(ev.data));
      if (m.id && pending.has(m.id)) {
        const { resolve, reject } = pending.get(m.id);
        pending.delete(m.id);
        m.error ? reject(new Error(JSON.stringify(m.error))) : resolve(m.result);
      }
    });
    const send = (method, params = {}) =>
      new Promise((resolve, reject) => {
        const n = ++id;
        pending.set(n, { resolve, reject });
        ws.send(JSON.stringify({ id: n, method, params }));
        setTimeout(() => {
          if (pending.has(n)) {
            pending.delete(n);
            reject(new Error(`CDP 超时: ${method}`));
          }
        }, 30000);
      });
    const evalJs = async (expression) => {
      const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
      return r.result.value;
    };
    const shot = async (name) => {
      const s = await send('Page.captureScreenshot', { format: 'png' });
      fs.mkdirSync(SHOT_DIR, { recursive: true });
      fs.writeFileSync(path.join(SHOT_DIR, name), Buffer.from(s.data, 'base64'));
    };
    return await fn({ evalJs, shot });
  } finally {
    try {
      ws?.close();
    } catch {
      /* ignore */
    }
    try {
      app.kill();
    } catch {
      /* ignore */
    }
    await sleep(2000);
  }
}

/**
 * 在页面里定义的小工具（每次调用独立注入，不依赖页面变量）：
 *  - 找顶栏标题、返回键状态
 *  - 回首页（侧栏「学习库」）
 */
const HELPERS = `
  const sleep = (ms) => new Promise(r => setTimeout(r, ms));
  const titleOf = () => (document.querySelector('.topbar__title')?.innerText || '').trim();
  const backOf = () => {
    const b = document.querySelector('.topbar__back');
    return b ? { exists: true, title: b.getAttribute('title'), aria: b.getAttribute('aria-label') } : { exists: false };
  };
  const goHome = async () => {
    for (const g of document.querySelectorAll('button.nav-group')) {
      if (g.getAttribute('aria-expanded') !== 'true') g.click();
    }
    await sleep(500);
    const hit = [...document.querySelectorAll('.nav-item__label')].find(l => (l.innerText || '').trim() === '学习库');
    if (!hit) return false;
    hit.closest('button').click();
    await sleep(1800);
    return true;
  };
`;

/** 点一个按钮（按文字匹配，可限定容器选择器），等页面稳定后读顶栏状态 */
const clickAndRead = (evalJs, opts) =>
  evalJs(`(async () => {
    ${HELPERS}
    const { selector, text, exact = false, index = 0, wait = 1800 } = ${JSON.stringify(opts)};
    const nodes = [...document.querySelectorAll(selector)];
    const hit = nodes.filter(n => {
      const t = (n.innerText || n.textContent || '').trim();
      return exact ? t === text : t.indexOf(text) !== -1;
    })[index];
    if (!hit) return { ok: false, reason: 'button-not-found', seen: nodes.map(n => (n.innerText||'').trim().slice(0, 20)) };
    hit.click();
    await sleep(wait);
    return { ok: true, title: titleOf(), back: backOf() };
  })()`);

/** 点顶栏返回，读回到哪一页 */
const clickBack = (evalJs, wait = 1500) =>
  evalJs(`(async () => {
    ${HELPERS}
    const b = document.querySelector('.topbar__back');
    if (!b) return { ok: false, reason: 'no-back-button', title: titleOf() };
    b.click();
    await sleep(${wait});
    return { ok: true, title: titleOf(), back: backOf() };
  })()`);

(async () => {
  fs.mkdirSync(SHOT_DIR, { recursive: true });
  /* 每次从种子副本重建，避免上一次跑完的页面状态干扰 */
  if (process.argv.indexOf('--data') === -1) {
    fs.rmSync(DATA, { recursive: true, force: true });
    if (fs.existsSync(SEED)) fs.cpSync(SEED, DATA, { recursive: true });
  }

  await withApp(async ({ evalJs, shot }) => {
    /* ---------- 0. 初始在首页、没有返回键 ---------- */
    await evalJs(`(async () => { ${HELPERS} await goHome(); return true; })()`);
    await sleep(800);
    const home = await evalJs(`(async () => {
      ${HELPERS}
      return { title: titleOf(), back: backOf(), sections: [...document.querySelectorAll('.dash-h2')].map(h => (h.innerText||'').trim().split('\\n')[0]) };
    })()`);
    record('首页顶栏标题是「学习库」，且没有返回键', home.title === '学习库' && home.back.exists === false, JSON.stringify(home));
    await shot('00-home.png');

    /*
     * ---------- 1. 首页四个板块右上角入口：点进去 → 有返回 → 返回回首页 ----------
     * 四个入口分别是 学习地图（全部地图 →）/ 资料阅读（资料库 →）/
     * 最近在练的题组（我的题组 →）/ 错题（全部错题 →）。
     */
    const entries = [
      { name: '学习地图', text: '全部地图', expect: '学习地图' },
      { name: '资料阅读', text: '资料库', expect: '资料' },
      { name: '最近在练的题组', text: '我的题组', expect: '我的题组' },
      { name: '错题', text: '全部错题', expect: '错题与待巩固' },
    ];
    for (const e of entries) {
      await evalJs(`(async () => { ${HELPERS} await goHome(); return true; })()`);
      await sleep(700);
      const entered = await clickAndRead(evalJs, { selector: '.dash-more', text: e.text, wait: 2000 });
      record(
        `首页「${e.name}」右上角「${e.text} →」点进去到了「${e.expect}」`,
        entered.ok === true && entered.title === e.expect,
        JSON.stringify(entered).slice(0, 220),
      );
      record(
        `★ 「${e.name}」页有左上角返回键（title=返回学习库）`,
        entered.ok === true && entered.back.exists === true && entered.back.title === '返回学习库',
        JSON.stringify(entered.back ?? null),
      );
      const back = await clickBack(evalJs);
      record(
        `★ 点返回从「${e.name}」回到首页（顶栏 = 学习库，返回键消失）`,
        back.ok === true && back.title === '学习库' && back.back.exists === false,
        JSON.stringify(back).slice(0, 200),
      );
    }

    /* ---------- 2. 首页四个板块里的行：点进去 → 有返回 → 返回回首页 ---------- */
    await evalJs(`(async () => { ${HELPERS} await goHome(); return true; })()`);
    await sleep(700);
    const rowEntries = [
      { name: '学习地图行', selector: '.dash-sources:not(.dash-sources--read) .dash-source__link', index: 0, expect: '学习地图' },
      { name: '资料阅读行', selector: '.dash-sources:last-of-type .dash-source__link', index: 0, expect: '阅读原文', wait: 2800 },
      { name: '最近在练的题组行', selector: '.dash-deck', index: 0, expect: '我的题组' },
      { name: '错题行', selector: '.dash-recent__row', index: 0, expect: '错题与待巩固', wait: 2600 },
    ];
    for (const e of rowEntries) {
      await evalJs(`(async () => { ${HELPERS} await goHome(); return true; })()`);
      await sleep(700);
      let entered;
      if (e.name === '资料阅读行') {
        /* 「资料阅读」那一块是第二个 .dash-sources（第一个是学习地图） */
        entered = await evalJs(`(async () => {
          ${HELPERS}
          const lists = [...document.querySelectorAll('.dash-sources')];
          const list = lists[lists.length - 1];
          const btn = list ? list.querySelector('.dash-source__link') : null;
          if (!btn) return { ok: false, reason: 'no-read-row', lists: lists.length };
          btn.click();
          await sleep(${e.wait ?? 2800});
          return { ok: true, title: titleOf(), back: backOf() };
        })()`);
      } else {
        entered = await clickAndRead(evalJs, {
          selector: e.selector,
          text: '',
          index: e.index,
          wait: e.wait ?? 1800,
        });
      }
      record(
        `首页「${e.name}」点进去到了「${e.expect}」`,
        entered.ok === true && entered.title === e.expect,
        JSON.stringify(entered).slice(0, 220),
      );
      record(
        `★ 首页「${e.name}」进去后有返回键${e.name === '资料阅读行' ? '（title=返回学习库）' : ''}`,
        entered.ok === true && entered.back.exists === true &&
          (e.name !== '资料阅读行' || entered.back.title === '返回学习库'),
        JSON.stringify(entered.back ?? null),
      );
      const back = await clickBack(evalJs);
      record(
        `★ 从首页「${e.name}」点返回回到首页`,
        back.ok === true && back.title === '学习库' && back.back.exists === false,
        JSON.stringify(back).slice(0, 200),
      );
    }

    /* ---------- 3. 多级返回：首页 → 资料 → 阅读器 → 返回资料 → 返回首页 ---------- */
    await evalJs(`(async () => { ${HELPERS} await goHome(); return true; })()`);
    await sleep(700);
    const toSources = await clickAndRead(evalJs, { selector: '.dash-more', text: '资料库', wait: 2000 });
    const openReader = await evalJs(`(async () => {
      ${HELPERS}
      /* 资料页里点一行打开阅读器：SourcesPage 的行按钮 */
      const rows = [...document.querySelectorAll('button.source-row')];
      const btn = rows.find(n => (n.innerText || '').trim().length > 0) ?? null;
      if (!btn) return { ok: false, reason: 'no-source-row', seen: [...document.querySelectorAll('button')].slice(0, 30).map(b => (b.innerText||'').trim().slice(0, 16)) };
      btn.click();
      await sleep(3000);
      return { ok: true, title: titleOf(), back: backOf(), reader: !!document.querySelector('.reader-body') };
    })()`);
    record(
      '资料页点一行打开阅读器，且有返回键',
      toSources.ok === true && openReader.ok === true && openReader.reader === true && openReader.back.exists === true,
      JSON.stringify(openReader).slice(0, 260),
    );
    const backToSources = await clickBack(evalJs, 2000);
    record(
      '★ 阅读器返回 → 回到资料页（不是首页），返回键还在（可再退一层）',
      backToSources.ok === true && backToSources.title === '资料' && backToSources.back.exists === true,
      JSON.stringify(backToSources).slice(0, 200),
    );
    const backHome = await clickBack(evalJs, 2000);
    record(
      '★ 再点返回 → 回到首页，返回键消失',
      backHome.ok === true && backHome.title === '学习库' && backHome.back.exists === false,
      JSON.stringify(backHome).slice(0, 200),
    );
    await shot('01-after-multilevel-back.png');

    /* ---------- 4. 侧栏跳转仍然清栈（不该有返回键） ---------- */
    await evalJs(`(async () => {
      ${HELPERS}
      for (const g of document.querySelectorAll('button.nav-group')) {
        if (g.getAttribute('aria-expanded') !== 'true') g.click();
      }
      await sleep(500);
      const hit = [...document.querySelectorAll('.nav-item__label')].find(l => (l.innerText || '').trim() === '知识库');
      if (hit) hit.closest('button').click();
      await sleep(1800);
      return true;
    })()`);
    await sleep(500);
    const sidebar = await evalJs(`(async () => { ${HELPERS} return { title: titleOf(), back: backOf() }; })()`);
    record(
      '侧栏点击「知识库」→ 到了知识库，且不显示返回键（侧栏=重新开始一条路径）',
      sidebar.title === '知识库' && sidebar.back.exists === false,
      JSON.stringify(sidebar),
    );

    /*
     * ---------- 5. 错题页 → 看原文 → 返回错题 → 返回首页（三层栈 + 页名） ----------
     * 这条同时验：navigate/openReader 记来路、PAGE_LABEL_FOR_BACK 给页名、
     * 顶层返回键逐层退。
     */
    await evalJs(`(async () => { ${HELPERS} await goHome(); return true; })()`);
    await sleep(800);
    const toWrong = await clickAndRead(evalJs, { selector: '.dash-more', text: '全部错题', wait: 2200 });
    const toReader = await evalJs(`(async () => {
      ${HELPERS}
      const btn = [...document.querySelectorAll('.wbk-item button')].find(b => /点回原文|看原文/.test((b.innerText || '').trim()));
      if (!btn) return { ok: false, reason: 'no-look-source', seen: [...document.querySelectorAll('.wbk-item button')].map(b => (b.innerText||'').trim().slice(0,12)).slice(0, 12) };
      btn.click();
      await sleep(3000);
      return { ok: true, title: titleOf(), back: backOf(), reader: !!document.querySelector('.reader-body') };
    })()`);
    record(
      '错题页点「看原文」→ 打开阅读器，返回键写着「返回错题与待巩固」',
      toWrong.ok === true && toReader.ok === true && toReader.reader === true &&
        toReader.back.exists === true && toReader.back.title === '返回错题与待巩固',
      JSON.stringify(toReader).slice(0, 240),
    );
    if (toReader.ok) {
      const backWrong = await clickBack(evalJs, 2200);
      record(
        '★ 阅读器返回 → 回到错题页，返回键变成「返回学习库」',
        backWrong.ok === true && backWrong.title === '错题与待巩固' &&
          backWrong.back.exists === true && backWrong.back.title === '返回学习库',
        JSON.stringify(backWrong).slice(0, 220),
      );
      const backHome2 = await clickBack(evalJs, 2000);
      record(
        '★ 再点返回 → 回到首页，返回键消失',
        backHome2.ok === true && backHome2.title === '学习库' && backHome2.back.exists === false,
        JSON.stringify(backHome2).slice(0, 200),
      );
    }

    /* ---------- 6. 错题页「出变式题」→ navigate('generate') → 有返回 ---------- */
    await evalJs(`(async () => { ${HELPERS} await goHome(); return true; })()`);
    await sleep(800);
    await clickAndRead(evalJs, { selector: '.dash-more', text: '全部错题', wait: 2200 });
    const toVariant = await evalJs(`(async () => {
      ${HELPERS}
      const btn = [...document.querySelectorAll('.wbk-item button')].find(b => (b.innerText || '').trim() === '出变式题');
      if (!btn) return { ok: false, reason: 'no-variant-btn' };
      btn.click();
      await sleep(2600);
      return { ok: true, title: titleOf(), back: backOf() };
    })()`);
    record(
      '错题页点「出变式题」→ 进到创建题组（我的题组的新建表单），返回键写着「返回错题与待巩固」',
      toVariant.ok === true && toVariant.title === '创建题组' && toVariant.back.exists === true &&
        toVariant.back.title === '返回错题与待巩固',
      JSON.stringify(toVariant).slice(0, 220),
    );
    const backWrong2 = await clickBack(evalJs, 2000);
    record(
      '★ 从「出变式题」返回 → 回到错题页（navigate 记了来路）',
      backWrong2.ok === true && backWrong2.title === '错题与待巩固' && backWrong2.back.exists === true,
      JSON.stringify(backWrong2).slice(0, 200),
    );

    /* ---------- 7. 知识库 → 整理知识点 → 返回（页内返回 + 顶栏返回） ---------- */
    await evalJs(`(async () => { ${HELPERS} await goHome(); return true; })()`);
    await sleep(700);
    const toKnowledge = await evalJs(`(async () => {
      ${HELPERS}
      for (const g of document.querySelectorAll('button.nav-group')) {
        if (g.getAttribute('aria-expanded') !== 'true') g.click();
      }
      await sleep(500);
      const hit = [...document.querySelectorAll('.nav-item__label')].find(l => (l.innerText || '').trim() === '知识库');
      if (!hit) return { ok: false, reason: 'no-nav' };
      hit.closest('button').click();
      await sleep(1800);
      return { ok: true, title: titleOf(), back: backOf() };
    })()`);
    const toOrganize = await evalJs(`(async () => {
      ${HELPERS}
      const btn = [...document.querySelectorAll('button')].find(b => /整理知识点|去整理/.test((b.innerText || '').trim()));
      if (!btn) return { ok: false, reason: 'no-organize-btn', seen: [...document.querySelectorAll('button')].map(b => (b.innerText||'').trim().slice(0,12)).slice(0, 25) };
      btn.click();
      await sleep(2200);
      return { ok: true, title: titleOf(), back: backOf() };
    })()`);
    record(
      '知识库点「整理知识点」→ 进整理页，有返回键',
      toKnowledge.ok === true && toOrganize.ok === true && toOrganize.title === '整理知识点' && toOrganize.back.exists === true,
      JSON.stringify(toOrganize).slice(0, 240),
    );
    const backKnowledge = await clickBack(evalJs, 1800);
    record(
      '★ 从整理页点顶栏返回 → 回到知识库',
      backKnowledge.ok === true && backKnowledge.title === '知识库' && backKnowledge.back.exists === false,
      JSON.stringify(backKnowledge).slice(0, 200),
    );
  });

  const pass = results.filter((r) => r.ok).length;
  console.log(`\n${pass}/${results.length} 通过`);
  if (pass !== results.length) {
    console.log('失败项：');
    for (const r of results.filter((x) => !x.ok)) console.log(`  - ${r.name}  ${r.detail}`);
    process.exitCode = 1;
  }
})();
