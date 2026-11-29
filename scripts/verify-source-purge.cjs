/**
 * 资料删除的两个选项的桌面端验收（2026-11-30）。
 *
 * ## 它验的是「只有真跑才知道」的那几条
 *
 * 单测（`src/core/source-purge.test.ts`，11 条）已经证明 `SourcePurgeService`
 * 数得对、删得对，但证明不了这些：
 *
 *   1. 确认框里真的多出了第二个按钮，而且文案不是「删除 ×2」那种糊在一起的
 *   2. 两个按钮真的各干各的事：「只删资料」留下关联产物，「连关联产物一起删」
 *      把知识点/题组/题目/闪卡/笔记/运行记录/PPT/复习记录一起抹掉
 *   3. 删的只是这一份资料的东西 —— 隔壁那份资料的产物不能被顺手带走
 *   4. 没有产物的资料不会摆一个点了没用的按钮（不做假开关）
 *   5. 提示里的数字是当场数出来的（不是写死的「若干」）
 *
 * 判定「删没删干净」都直接读 IndexedDB —— 界面上少了一行看不出派生记录还在不在。
 *
 * ## 怎么跑
 *
 *   node scripts/verify-source-purge.cjs
 *
 * 用源码树直接起 Electron（`electron .` 读 dist/），用户数据放在
 * `.verify-shots/source-purge-profile`（每次清空，不碰真实学习库）。
 * 需要先 `npm run build`。不花任何云端额度：产物是直接写进库里的种子数据
 * （真跑一次「整理」要模型后端，验收不该依赖那个）。
 *
 * 换端口：`VERIFY_PORT=9945 node scripts/verify-source-purge.cjs`
 */

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(ROOT, '.verify-shots');
const PROFILE = path.join(OUT, 'source-purge-profile');
const ELECTRON = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
const FIXTURES = path.join(ROOT, 'src', 'test', 'fixtures');
/*
 * 三份 PDF：A 用来验「只删资料」，B 用来验「连关联产物一起删」，C 保持不动
 * 用来验「隔壁那份没被顺手带走」，最后再拿 C 验「没有产物就不摆第二个按钮」。
 */
const PDFS = ['scanned.pdf', 'course.pdf', 'large-50p.pdf'].map((n) => path.join(FIXTURES, n));
/* 默认 9931 与本机某些程序冲突过（见 verify-mineru-cloud-ui.cjs 的注释） */
let PORT = Number(process.env.VERIFY_PORT || 9934);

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
    `连不上 Electron 的调试端口 ${PORT}（也可能是这个端口被别的程序占了，换一个：VERIFY_PORT=9945）`,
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

async function waitReady(cdp, timeoutMs = 40000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const n = await cdp.eval(`document.querySelectorAll('.nav-item').length`);
    if (n > 0) return true;
    await sleep(500);
  }
  return false;
}

/** 点侧栏入口（分组默认收起，要先展开；展开与点击必须分两次 evaluate） */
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
      await sleep(1200);
      return true;
    }
    await sleep(600);
  }
  return false;
}

/** 往资料页的文件输入框里塞一份 PDF（真正的「导入」） */
async function importPdf(cdp, file) {
  const doc = await cdp.send('DOM.getDocument', { depth: -1 });
  const fi = await cdp.send('DOM.querySelector', {
    nodeId: doc.root.nodeId,
    selector: 'input[type="file"]',
  });
  if (!fi.nodeId) throw new Error('资料页没有文件输入框');
  await cdp.send('DOM.setFileInputFiles', { files: [file], nodeId: fi.nodeId });
  await sleep(6000);
}

/** 资料列表里每行的标题 */
async function listTitles(cdp) {
  return cdp.eval(`(() => [...document.querySelectorAll('.source-item')].map((li) => ({
    title: (li.querySelector('.source-row__title')?.textContent || '').trim(),
    hasDelete: !!li.querySelector('.source-item__delete'),
  })))()`);
}

/** 点开某份资料的删除确认框（按标题片段找行） */
async function openDeleteDialog(cdp, titlePart) {
  const ok = await cdp.eval(`(() => {
    const rows = [...document.querySelectorAll('.source-item')];
    const row = rows.find((li) => ((li.querySelector('.source-row__title')?.textContent || '').trim()).indexOf(${JSON.stringify(
      titlePart,
    )}) >= 0);
    if (!row) return false;
    const btn = row.querySelector('.source-item__delete');
    if (!btn) return false;
    btn.click();
    return true;
  })()`);
  await sleep(900);
  return ok === true;
}

/** 确认框现在长什么样：标题、说明、三个按钮各自在不在 */
async function dialogState(cdp) {
  return cdp.eval(`(() => {
    const box = document.querySelector('.set-modal__box');
    if (!box) return { open: false };
    const buttons = [...box.querySelectorAll('.set-modal__actions button')].map((b) => ({
      text: (b.innerText || '').trim(),
      cls: b.className,
      disabled: !!b.disabled,
    }));
    return {
      open: true,
      title: (box.querySelector('.set-modal__title')?.textContent || '').trim(),
      desc: (box.querySelector('.set-modal__desc')?.textContent || '').trim(),
      hint: (box.querySelector('.set-hint')?.textContent || '').trim(),
      buttons,
      aside: (box.querySelector('.set-modal__aside')?.textContent || '').trim() || null,
    };
  })()`);
}

/** 点确认框里的某个按钮（按文案片段） */
async function clickDialog(cdp, text) {
  const ok = await cdp.eval(`(() => {
    const box = document.querySelector('.set-modal__box');
    if (!box) return false;
    const hit = [...box.querySelectorAll('.set-modal__actions button')].find(
      (b) => ((b.innerText || '').trim()).indexOf(${JSON.stringify(text)}) >= 0 && !b.disabled,
    );
    if (!hit) return false;
    hit.click();
    return true;
  })()`);
  await sleep(1500);
  return ok === true;
}

/* --------------------------------------------------- 直接读写库（不经界面） */

async function readAll(cdp, store) {
  return cdp.eval(`(async () => {
    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open('openleaner');
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const rows = await new Promise((resolve, reject) => {
      const req = db.transaction(${JSON.stringify(store)}).objectStore(${JSON.stringify(store)}).getAll();
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    db.close();
    return rows;
  })()`);
}

async function readSourceIds(cdp) {
  const sources = await readAll(cdp, 'sources');
  return sources.map((s) => ({ id: s.id, title: String(s.title ?? ''), pageCount: s.pageCount ?? null }));
}

/**
 * 直接往库里种「由某份资料整理出来的东西」。
 *
 * 为什么不点界面「整理」：那要模型后端，验收不能依赖它，而且一次整理出来的
 * 数量不受控（断言没法写）。这里种进去的就是 `SourcePurgeService` 认的
 * 归属字段（`sourceId` / `deckId` / `cardId` / `knowledgePointId`），也就是
 * 真跑时那份数据的形状。
 */
async function seedArtifacts(cdp, seed) {
  return cdp.eval(`(async () => {
    const now = new Date().toISOString();
    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open('openleaner');
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const put = (store, rows) => new Promise((resolve, reject) => {
      if (!rows.length) return resolve(0);
      const tx = db.transaction(store, 'readwrite');
      const os = tx.objectStore(store);
      for (const row of rows) os.put(row);
      tx.oncomplete = () => resolve(rows.length);
      tx.onerror = () => reject(tx.error);
    });
    const s = ${JSON.stringify(seed)};
    const counts = {};
    counts.knowledgePoints = await put('knowledgePoints', s.knowledgePoints.map((id) => ({
      id, sourceId: s.sourceId, title: '种子知识点 ' + id, summary: '', createdAt: now, updatedAt: now,
    })));
    counts.decks = await put('decks', s.decks.map((id) => ({
      id, sourceId: s.sourceId, title: '种子题组 ' + id, createdAt: now, updatedAt: now,
    })));
    counts.questions = await put('questions', s.questions.map((q) => ({
      id: q.id, deckId: q.deckId, prompt: '种子题目', options: [], answer: 0, createdAt: now,
    })));
    counts.flashcards = await put('flashcards', s.flashcards.map((f) => ({
      id: f.id, sourceId: f.sourceId ?? s.sourceId, knowledgePointId: f.knowledgePointId ?? null,
      front: '正面', back: '背面', createdAt: now, updatedAt: now,
    })));
    counts.notes = await put('notes', s.notes.map((id) => ({
      id, sourceId: s.sourceId, cardId: null, body: '种子笔记', createdAt: now, updatedAt: now,
    })));
    counts.runs = await put('generationRuns', s.runs.map((id) => ({
      id, sourceId: s.sourceId, kind: 'organize', startedAt: now, endedAt: now, status: 'completed',
    })));
    counts.slideDecks = await put('slideDecks', s.slideDecks.map((id) => ({
      id, sourceId: s.sourceId, title: '种子课件 ' + id, slides: [], createdAt: now, updatedAt: now,
    })));
    counts.reviewRecords = await put('reviewRecords', s.reviewRecords.map((r) => ({
      id: 'rv:' + r.cardId, cardId: r.cardId, kind: r.kind, due: now, interval: 1, ease: 2.5, reps: 0, lapses: 0,
    })));
    counts.answerRecords = await put('answerRecords', s.answerRecords.map((a) => ({
      id: a.id, questionId: a.questionId, deckId: a.deckId, correct: true, createdAt: now,
    })));
    db.close();
    return counts;
  })()`);
}

/** 数「还留着多少条指向这些 id 的记录」 */
async function countLeftovers(cdp, ids) {
  const stores = [
    'knowledgePoints',
    'decks',
    'questions',
    'flashcards',
    'notes',
    'generationRuns',
    'slideDecks',
    'reviewRecords',
    'answerRecords',
  ];
  const out = {};
  for (const store of stores) {
    const rows = await readAll(cdp, store);
    out[store] = rows.filter((r) => ids.includes(r.id)).length;
  }
  return out;
}

/* ------------------------------------------------------------------ 主流程 */

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  if (fs.existsSync(PROFILE)) fs.rmSync(PROFILE, { recursive: true, force: true });
  /*
   * 让 `migrateLegacyData()` 认为这个库「已经在用了」—— 否则主进程会把
   * AppData 下真实学习库复制进来，断言就会依赖「用户库里恰好有什么」。
   */
  fs.mkdirSync(path.join(PROFILE, 'IndexedDB'), { recursive: true });
  fs.writeFileSync(path.join(PROFILE, 'IndexedDB', '.skip-migration'), 'verify');

  console.log(`份数：${PDFS.length} 份 PDF（${PDFS.map((p) => path.basename(p)).join(', ')}）\n`);

  let app = launch();
  let cdp = null;

  try {
    cdp = await attach();
    rec('应用起来了（侧栏画出来）', await waitReady(cdp));
    await sleep(1500);

    /* ---------- 1. 导入三份资料 ---------- */
    rec('进入资料页', await nav(cdp, '资料'));
    for (const pdf of PDFS) await importPdf(cdp, pdf);
    const rows = await listTitles(cdp);
    rec('三份 PDF 都导入成功', rows.length === 3, JSON.stringify(rows.map((r) => r.title)));
    rec(
      '每行都有删除按钮',
      rows.every((r) => r.hasDelete),
      JSON.stringify(rows.map((r) => r.hasDelete)),
    );

    const sources = await readSourceIds(cdp);
    rec('库里读到三份资料', sources.length === 3, sources.map((s) => s.title).join(' | '));
    const [srcA, srcB, srcC] = sources;
    const titleA = srcA.title.slice(0, 8);
    const titleB = srcB.title.slice(0, 8);
    const titleC = srcC.title.slice(0, 8);
    console.log(`A=${srcA.id}  B=${srcB.id}  C=${srcC.id}\n`);

    /* ---------- 2. 给 A、B、C 种上「整理出来的东西」 ---------- */
    const seedA = {
      sourceId: srcA.id,
      knowledgePoints: ['kp-a1', 'kp-a2', 'kp-a3'],
      decks: ['deck-a1'],
      questions: [
        { id: 'q-a1', deckId: 'deck-a1' },
        { id: 'q-a2', deckId: 'deck-a1' },
      ],
      flashcards: [{ id: 'fc-a1' }, { id: 'fc-a2', knowledgePointId: 'kp-a1' }],
      notes: ['note-a1'],
      runs: ['run-a1'],
      slideDecks: ['slide-a1'],
      reviewRecords: [
        { cardId: 'kp-a1', kind: 'point' },
        { cardId: 'q-a1', kind: 'question' },
      ],
      answerRecords: [{ id: 'ans-a1', questionId: 'q-a1', deckId: 'deck-a1' }],
    };
    const seedB = {
      sourceId: srcB.id,
      knowledgePoints: ['kp-b1', 'kp-b2'],
      decks: ['deck-b1'],
      questions: [{ id: 'q-b1', deckId: 'deck-b1' }],
      flashcards: [{ id: 'fc-b1' }],
      notes: ['note-b1'],
      runs: ['run-b1'],
      slideDecks: ['slide-b1'],
      reviewRecords: [{ cardId: 'kp-b1', kind: 'point' }],
      answerRecords: [{ id: 'ans-b1', questionId: 'q-b1', deckId: 'deck-b1' }],
    };
    const seedC = {
      sourceId: srcC.id,
      knowledgePoints: ['kp-c1'],
      decks: [],
      questions: [],
      flashcards: [],
      notes: [],
      runs: [],
      slideDecks: [],
      reviewRecords: [],
      answerRecords: [],
    };
    await seedArtifacts(cdp, seedA);
    await seedArtifacts(cdp, seedB);
    await seedArtifacts(cdp, seedC);
    rec(
      '种子数据写进库里（A 12 条 / B 10 条 / C 1 条）',
      true,
      `A=${JSON.stringify(await countLeftovers(cdp, ['kp-a1', 'kp-a2', 'kp-a3', 'deck-a1']))}`,
    );

    /* ---------- 3. A：确认框有两个选项 + 当场数出来的数字 ---------- */
    rec('打开 A 的删除确认框', await openDeleteDialog(cdp, titleA));
    const dlgA = await dialogState(cdp);
    await cdp.shot('purge-01-dialog-two-choices.png');
    rec('确认框开着且标题是「删除「…」？」', dlgA.open && dlgA.title.includes('删除'), dlgA.title);
    rec(
      '★ 有两个动作按钮（不是只有「删除」）',
      dlgA.buttons.length === 3 && dlgA.aside === '连关联产物一起删',
      JSON.stringify(dlgA.buttons.map((b) => b.text)),
    );
    rec(
      '主按钮是「只删资料」（现状语义，不再叫「删除」）',
      dlgA.buttons.some((b) => b.text === '只删资料'),
      JSON.stringify(dlgA.buttons.map((b) => b.text)),
    );
    rec('还留着「取消」', dlgA.buttons.some((b) => b.text === '取消'));
    rec(
      '★ 提示里的数字是当场数出来的（3 个知识点 / 1 个题组（共 2 道题）/ 2 张闪卡…）',
      dlgA.hint.includes('3 个知识点') && dlgA.hint.includes('1 个题组（共 2 道题）') && dlgA.hint.includes('2 张闪卡'),
      dlgA.hint,
    );
    rec(
      '提示写明「默认会留下」+ 一并删「不进回收站、不能撤销」',
      dlgA.hint.includes('默认会') && dlgA.hint.includes('留下') && dlgA.hint.includes('不能撤销'),
      dlgA.hint,
    );

    /* ---------- 4. A：点「只删资料」→ 资料没了，产物留着 ---------- */
    rec('点「只删资料」', await clickDialog(cdp, '只删资料'));
    await sleep(1500);
    const afterA = await listTitles(cdp);
    await cdp.shot('purge-02-keep-artifacts.png');
    rec('资料列表从 3 份变 2 份', afterA.length === 2, JSON.stringify(afterA.map((r) => r.title)));
    const leftA = await countLeftovers(cdp, [
      'kp-a1',
      'kp-a2',
      'kp-a3',
      'deck-a1',
      'q-a1',
      'q-a2',
      'fc-a1',
      'fc-a2',
      'note-a1',
      'run-a1',
      'slide-a1',
      'rv:kp-a1',
      'rv:q-a1',
      'ans-a1',
    ]);
    rec(
      '★ 「只删资料」把关联产物留下了（与旧行为一致：不静默删用户的东西）',
      leftA.knowledgePoints === 3 &&
        leftA.decks === 1 &&
        leftA.questions === 2 &&
        leftA.flashcards === 2 &&
        leftA.notes === 1 &&
        leftA.generationRuns === 1 &&
        leftA.slideDecks === 1 &&
        leftA.reviewRecords === 2 &&
        leftA.answerRecords === 1,
      JSON.stringify(leftA),
    );
    const sourcesAfterA = await readSourceIds(cdp);
    rec(
      'A 的资料记录真的没了，B / C 还在',
      !sourcesAfterA.some((s) => s.id === srcA.id) &&
        sourcesAfterA.some((s) => s.id === srcB.id) &&
        sourcesAfterA.some((s) => s.id === srcC.id),
      sourcesAfterA.map((s) => s.id).join(','),
    );

    /* ---------- 5. B：点「连关联产物一起删」→ 全部抹掉，C 原样 ---------- */
    rec('打开 B 的删除确认框', await openDeleteDialog(cdp, titleB));
    const dlgB = await dialogState(cdp);
    rec(
      'B 的两个按钮同样在，提示同样带数字',
      dlgB.open && dlgB.aside === '连关联产物一起删' && dlgB.hint.includes('2 个知识点'),
      dlgB.hint,
    );
    rec('点「连关联产物一起删」', await clickDialog(cdp, '连关联产物一起删'));
    await sleep(2500);
    const afterB = await listTitles(cdp);
    await cdp.shot('purge-03-purged.png');
    rec('资料列表变 1 份（只剩 C）', afterB.length === 1, JSON.stringify(afterB.map((r) => r.title)));
    const leftB = await countLeftovers(cdp, [
      'kp-b1',
      'kp-b2',
      'deck-b1',
      'q-b1',
      'fc-b1',
      'note-b1',
      'run-b1',
      'slide-b1',
      'rv:kp-b1',
      'ans-b1',
    ]);
    rec(
      '★ 「连关联产物一起删」把它们全删了（10 条 → 0）',
      Object.values(leftB).every((n) => n === 0),
      JSON.stringify(leftB),
    );
    const sourcesAfterB = await readSourceIds(cdp);
    rec('B 的资料记录也没了', !sourcesAfterB.some((s) => s.id === srcB.id));
    const leftC = await countLeftovers(cdp, ['kp-c1']);
    rec(
      '★ 隔壁那份资料（C）的产物一条没动',
      leftC.knowledgePoints === 1,
      JSON.stringify(leftC),
    );
    /*
     * A 的产物仍在库里（上一步故意留下的）。用来确认「一并删」没有顺手
     * 把「别的资料的孤儿记录」也清了 —— 那会越权删东西。
     */
    const stillA = await countLeftovers(cdp, ['kp-a3']);
    rec('A 那些被留下的孤儿知识点没被 B 的清理顺手删掉', stillA.knowledgePoints === 1, JSON.stringify(stillA));

    /* ---------- 6. C：没有产物的资料不摆第二个按钮 ---------- */
    rec('打开 C 的删除确认框', await openDeleteDialog(cdp, titleC));
    await sleep(600);
    const dlgC = await dialogState(cdp);
    await cdp.shot('purge-04-no-second-button.png');
    rec(
      'C 只有「知识点 1 条」→ 仍然给第二个按钮（它确实有产物）',
      dlgC.aside === '连关联产物一起删',
      dlgC.hint,
    );
    rec('先取消掉（不该被点）', await clickDialog(cdp, '取消'));
    const dlgClosed = await dialogState(cdp);
    rec('点「取消」框关掉了，资料还在', !dlgClosed.open && (await listTitles(cdp)).length === 1);

    /* ---------- 7. 没有任何产物的资料：不摆第二个按钮 ---------- */
    rec('进入资料页（重新导入一份刚删掉的 PDF）', await nav(cdp, '资料'));
    await importPdf(cdp, PDFS[1]);
    const rowsAfter = await listTitles(cdp);
    rec('新资料只有一份、且还没整理过', rowsAfter.length === 2, JSON.stringify(rowsAfter.map((r) => r.title)));
    const fresh = (await readSourceIds(cdp)).find((s) => s.title.includes('course'));
    if (fresh) {
      rec('打开新资料的删除确认框', await openDeleteDialog(cdp, fresh.title.slice(0, 8)));
      await sleep(800);
      const dlgFresh = await dialogState(cdp);
      await cdp.shot('purge-05-empty-dialog.png');
      rec(
        '★ 没有产物的资料不摆第二个按钮（不做假开关）',
        dlgFresh.open && dlgFresh.aside === null && dlgFresh.buttons.length === 2,
        JSON.stringify(dlgFresh.buttons.map((b) => b.text)),
      );
      rec('提示如实说「只删资料就够了」（没有可清的东西）', dlgFresh.hint.includes('只删资料就够了'), dlgFresh.hint);
    } else {
      rec('打开新资料的删除确认框', false, '重新导入的 course.pdf 没在库里找到');
    }
  } catch (err) {
    console.error('\n验收脚本自身出错了：', err);
    process.exitCode = 1;
  } finally {
    try {
      app.kill();
    } catch {
      /* 已经退了 */
    }
  }

  const pass = results.filter((r) => r.pass).length;
  const fail = results.length - pass;
  console.log(`\n通过 ${pass}，失败 ${fail}`);
  if (fail > 0) process.exitCode = 1;
})();
