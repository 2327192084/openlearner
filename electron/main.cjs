// ==========================================================================
// OpenLeaner · Electron 主进程
// ==========================================================================
// 为什么是 .cjs：package.json 里 "type": "module"，Node 会把 .js 当 ESM 解析。
// Electron 主进程用 CommonJS（require/__dirname）最稳，所以显式用 .cjs。
//
// 职责边界（P0）：
//   - 只负责「开一个窗口把渲染进程装进去」，不做文件存储。
//   - 学习数据全在渲染进程的 IndexedDB 里，主进程不碰。
//   - P1 会需要「导入本地教材 / 导出 PPT」这类真实文件读写，那时候
//     在主进程加 IPC handler、在 preload 里加对应的 contextBridge 方法即可，
//     preload 里已经预留了位置和注释（见 preload.cjs）。
// ==========================================================================

const { app, BrowserWindow, Menu, shell, dialog, session, ipcMain } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const zlib = require('node:zlib');
const { Transform, Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');

/**
 * 「用户指定的学习库位置」记在哪（2026-11-11）。
 *
 * ## 为什么不能存在学习库里
 *
 * 这个文件决定「去哪个目录找库」。存进库就是循环依赖：
 * 要读这个文件才知道库在哪，而库又存着这个文件。
 *
 * 所以放在系统的 AppData 里 —— 那是个**永远存在、与库位置无关**的地方。
 */
const LOCATION_FILE_DIR = path.join(
  process.env.APPDATA || os.homedir(),
  'OpenLeaner',
);
const LOCATION_FILE = path.join(LOCATION_FILE_DIR, 'library-location.json');

/**
 * 用户手工指定的 mineru.exe 记在哪（2026-11-11）。
 *
 * 与库位置同理：解析工具的位置跟学习库无关，库坏了也该能改它，
 * 所以放 AppData 而不是存进 IndexedDB。
 */
const MINERU_FILE = path.join(LOCATION_FILE_DIR, 'mineru-path.json');

/** 读用户指定的 mineru.exe；没有或无效返回 null */
function readMineruCustomPath() {
  try {
    if (!fs.existsSync(MINERU_FILE)) return null;
    const parsed = JSON.parse(fs.readFileSync(MINERU_FILE, 'utf8'));
    const p = parsed && typeof parsed.path === 'string' ? parsed.path : null;
    if (!p || !path.isAbsolute(p)) return null;
    return fs.existsSync(p) ? p : null;
  } catch {
    return null;
  }
}

/**
 * 写 / 清用户指定的 mineru.exe（2026-11-11 晚抽出）。
 *
 * 原来是内联在 IPC handler 里的。一键安装成功、或卸载后，
 * 主进程也要自己改这个配置 —— 所以抽成函数复用，避免两处逻辑走偏。
 *
 * @param p 绝对路径；传 null 清除
 */
function writeMineruCustomPath(p) {
  if (p === null) {
    if (fs.existsSync(MINERU_FILE)) fs.unlinkSync(MINERU_FILE);
    return;
  }
  if (typeof p !== 'string' || !path.isAbsolute(p)) {
    throw new Error('需要一个绝对路径');
  }
  fs.mkdirSync(LOCATION_FILE_DIR, { recursive: true });
  fs.writeFileSync(MINERU_FILE, JSON.stringify({ path: p }), 'utf8');
}

/**
 * 读用户指定过的库位置；没指定过返回 null。
 *
 * 失败一律当「没指定」处理：一个坏掉的配置文件不该让软件起不来。
 */
function readRequestedLibraryDir() {
  try {
    if (!fs.existsSync(LOCATION_FILE)) return null;
    const raw = fs.readFileSync(LOCATION_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    const dir = parsed && typeof parsed.dir === 'string' ? parsed.dir : null;
    if (!dir || !path.isAbsolute(dir)) return null;
    return dir;
  } catch {
    return null;
  }
}

// --------------------------------------------------------------------------
// userData 目录：必须在任何其他操作之前确保它存在
// --------------------------------------------------------------------------
//
// 为什么这一小段要放在最前面，而且不能省：
//
// Electron/Chromium 会在启动早期往 userData 目录写配置文件（Local State 等）。
// 如果这个目录**不存在**，在部分受管/受限的 Windows 环境里 Chromium 无法自己
// 创建它，会直接在 native 层段错误（SIGSEGV）退出 —— 表现是用户双击后
// **完全没有任何反应**，连日志都没有一行，因为崩在 JS 执行之前。
//
// 这个坑排查了很久：最小 20 行 Electron 程序同样起不来，
// 一开始误以为是打包、asar、原生模块或 ABI 的问题。实际只是缺一个目录。
//
// 所以：自己建，并且真的验证可写（只读目录同样会让 Chromium 崩）。
function ensureUserDataDir() {
  const candidates = [];

  /*
   * 0) 用户明确指定过的位置（2026-11-11）。
   *
   * 优先级最高：用户点了「更改位置」就是希望用那里，
   * 不能被后面的默认探测盖掉。
   *
   * 万一那个位置不可写（盘拔了、目录删了），下面的 try/catch
   * 会自动跳过它、退回默认探测 —— 不会因为一个失效的偏好让软件起不来。
   */
  const requested = readRequestedLibraryDir();
  if (requested) {
    candidates.push(requested);
  }

  // 1) 默认位置（Electron 自己算出来的）
  try {
    candidates.push(app.getPath('userData'));
  } catch {
    /* 取不到就跳过 */
  }

  // 2) 系统 AppData 下的规范位置
  const appData = process.env.APPDATA;
  if (appData) candidates.push(path.join(appData, 'OpenLeaner'));

  // 3) 兜底：安装目录旁边（便携行为；受限机器上常常只有这里可写）
  candidates.push(path.join(path.dirname(process.execPath), 'openleaner-data'));

  for (const dir of candidates) {
    if (!dir) continue;
    try {
      fs.mkdirSync(dir, { recursive: true });
      // 目录存在还不够，要真的能写 —— 只读目录一样会崩
      const probe = path.join(dir, '.write-test');
      fs.writeFileSync(probe, 'ok');
      fs.unlinkSync(probe);

      // 显式指定，避免 Chromium 自己去找一个不存在的默认位置
      app.setPath('userData', dir);

      /*
       * 选定目录后，检查要不要从旧位置迁移数据（2026-11-11）。
       *
       * ## 为什么需要
       *
       * 旧版是绿色版，从 `release/win-unpacked/` 运行，
       * 数据落在 `<安装目录>/openleaner-data/`。新版用 NSIS 装到
       * `%LOCALAPPDATA%\Programs\OpenLeaner`，同一套探测顺序让它
       * 落到了 `%APPDATA%\OpenLeaner` —— 两处是不同目录。
       *
       * 结果：升级后打开是全新空库，用户以为数据全丢了
       * （实测确实发生过一次，靠 .tmp 里的副本才救回来）。
       *
       * ## 迁移规则（保守）
       *
       * 只有**同时满足**才迁移：
       *   1. 新位置还没有 IndexedDB（否则说明已经在用了，不能覆盖）
       *   2. 旧位置**有** IndexedDB 且非空
       * 迁移只搬 IndexedDB 与 Local Storage —— 那两个才是学习库；
       * Cache 之类的重建一次就好，没必要搬。
       *
       * 失败不阻塞启动：迁移是尽力而为，出问题也要让用户能进软件。
       */
      migrateLegacyData(dir);

      return { dir, ok: true };
    } catch {
      /* 换下一个候选 */
    }
  }

  return { dir: null, ok: false };
}

/**
 * 把旧位置的数据迁到当前 userData（2026-11-11）。
 *
 * 见 ensureUserDataDir 里的长注释。这里只做「保守的一次性搬运」。
 *
 * @param target 当前选定的 userData 目录
 */
function migrateLegacyData(target) {
  try {
    const targetDb = path.join(target, 'IndexedDB');
    /* 已经在用了就不动它 —— 覆盖用户现有数据是不可接受的 */
    if (fs.existsSync(targetDb) && fs.readdirSync(targetDb).length > 0) return;

    /*
     * 老位置的候选。
     *
     * 第一个是本程序 exe 旁边（绿色版布局）；
     * 第二个是旧版可能用过的 AppData 名字（大小写不同的两个目录）。
     * 顺序即优先级：越可能装着真数据越靠前。
     */
    const legacy = [
      path.join(path.dirname(process.execPath), 'openleaner-data'),
      path.join(process.env.APPDATA || '', 'openleaner'),
    ].filter((d) => d && path.resolve(d) !== path.resolve(target));

    for (const from of legacy) {
      const fromDb = path.join(from, 'IndexedDB');
      if (!fs.existsSync(fromDb)) continue;
      if (fs.readdirSync(fromDb).length === 0) continue;

      console.log(`[迁移] 从旧位置发现学习库：${from}`);

      /* 先把当前目标备份一份，万一搬坏了还能退 */
      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      const backup = path.join(target, `openleaner-data-migration-backup-${stamp}`);

      for (const sub of ['IndexedDB', 'Local Storage']) {
        const src = path.join(from, sub);
        if (!fs.existsSync(src)) continue;
        try {
          fs.mkdirSync(backup, { recursive: true });
          const cur = path.join(target, sub);
          if (fs.existsSync(cur)) {
            fs.cpSync(cur, path.join(backup, sub), { recursive: true });
            fs.rmSync(cur, { recursive: true, force: true });
          }
          fs.mkdirSync(path.dirname(cur), { recursive: true });
          fs.cpSync(src, cur, { recursive: true });
          console.log(`[迁移] ${sub} 已迁移`);
        } catch (e) {
          console.log(`[迁移] ${sub} 失败：${e && e.message}`);
        }
      }

      /*
       * 不动旧目录。
       *
       * 虽然数据已经复制过来了，但删掉旧目录是有风险的（用户可能
       * 还想回退到旧版）。留着他自己决定，日志里已经写了位置。
       */
      console.log(`[迁移] 完成。旧数据保留在 ${from}（可手动删除）`);
      return;
    }
  } catch (e) {
    console.log(`[迁移] 跳过：${e && e.message}`);
  }
}

const userDataResult = ensureUserDataDir();

// --------------------------------------------------------------------------
// 关于 Chromium 沙箱（重要，读之前先看结论）
// --------------------------------------------------------------------------
//
// 实测结论：在部分 Windows 环境下，Chromium 沙箱在**进入 JS 之前**就初始化失败，
// 进程以 exit code 3 退出，用户看到的是「双击完全没反应」，日志一个字都没有。
//
// 实测矩阵（对打包后的 exe，逐个跑）：
//   ./OpenLeaner.exe                            → exit 3，main.cjs 未执行
//   ./OpenLeaner.exe --disable-gpu               → exit 3，main.cjs 未执行
//   ./OpenLeaner.exe --user-data-dir=...         → exit 3，main.cjs 未执行
//   ./OpenLeaner.exe --no-sandbox                → 正常运行，窗口出现
//   ELECTRON_DISABLE_SANDBOX=1 ./OpenLeaner.exe  → 正常运行（环境变量有效）
//
// 试过但**无效**的做法（记下来免得后人重复踩）：
//   app.commandLine.appendSwitch('no-sandbox')
//     → 太晚。沙箱在 JS 执行前就初始化完了，这行代码根本来不及跑。
//
// 因此，运行时无法自救。解决方式放在**启动层**：
//   - 开发/验收：用 `npm run electron:dev` 或命令行带 --no-sandbox
//   - 打包产物：由 electron-builder 生成的快捷方式/启动脚本带上该参数
//     （见 docs/桌面端启动说明.md）
//
// 安全说明（必须如实写进合规声明）：
//   关掉的是 **Chromium 渲染进程沙箱**，不是操作系统账户权限。
//   我们仍然保持：contextIsolation: true、nodeIntegration: false、
//   preload 只暴露白名单方法、外链仅 http/https、权限请求默认拒绝、
//   渲染进程只加载本地打包的静态文件（不加载远程网页）。
//   这几条让无沙箱状态下的实际暴露面显著小于「浏览器打开了任意网站」。

// 三个位置都不可写：不静默退出，留一个能看懂的说法。
// 此时 app 还没 ready，dialog 不可用，只能尽力写文件。
if (!userDataResult.ok) {
  try {
    fs.writeFileSync(
      path.join(path.dirname(process.execPath), 'openleaner-startup-error.txt'),
      [
        'Open Learner 无法启动：找不到可写的用户数据目录。',
        '',
        '已尝试的位置：',
        '  - 系统默认 userData 目录',
        '  - %APPDATA%\\OpenLeaner',
        '  - 程序安装目录旁的 openleaner-data',
        '',
        '请检查这些位置是否被安全软件限制写入，或以管理员身份运行一次。',
      ].join('\n'),
      'utf-8',
    );
  } catch {
    /* 连这个都写不了，只能退出 */
  }
}


// --------------------------------------------------------------------------
// 常量
// --------------------------------------------------------------------------

/** 开发模式：electron:dev 脚本里由 cross-env 注入。生产构建时为 undefined。 */
const DEV_SERVER_URL = process.env.VITE_DEV_SERVER_URL;

const IS_DEV = Boolean(DEV_SERVER_URL);

/** 构建产物入口。vite.config.ts 里 base: './'，所以 file:// 加载能正常解析相对资源。 */
const INDEX_HTML = path.join(__dirname, '..', 'dist', 'index.html');

/** 窗口尺寸：1280x820 是「一个屏幕放得下教材 + 习题」的舒适宽度。 */
const WINDOW_DEFAULTS = {
  width: 1280,
  height: 820,
  minWidth: 960,
  minHeight: 640,
};

/**
 * 窗口状态持久化：记住上次的尺寸与位置，关掉重开不会跳回默认大小。
 * 存到 userData 目录下，不污染项目目录。
 */
const STATE_FILE = () => path.join(app.getPath('userData'), 'window-state.json');

/** 允许用系统浏览器打开的外部协议白名单。只放 http/https，其它一律拒绝。 */
const EXTERNAL_PROTOCOLS = new Set(['http:', 'https:']);

// --------------------------------------------------------------------------
// 窗口状态读写（失败静默降级到默认值，不能因为一个坏 JSON 打不开软件）
// --------------------------------------------------------------------------

function loadWindowState() {
  try {
    const raw = fs.readFileSync(STATE_FILE(), 'utf-8');
    const parsed = JSON.parse(raw);
    const state = {};

    // 只接受合理数值，防止手改成 NaN / 负数导致窗口不可见
    for (const key of ['width', 'height']) {
      if (Number.isFinite(parsed[key]) && parsed[key] >= 400) {
        state[key] = Math.round(parsed[key]);
      }
    }
    for (const key of ['x', 'y']) {
      if (Number.isFinite(parsed[key])) {
        state[key] = Math.round(parsed[key]);
      }
    }
    if (typeof parsed.maximized === 'boolean') {
      state.maximized = parsed.maximized;
    }

    // 尺寸不能小于最小尺寸，否则拖到一半的窗口会卡死在不可用的大小
    if (state.width !== undefined) {
      state.width = Math.max(state.width, WINDOW_DEFAULTS.minWidth);
    }
    if (state.height !== undefined) {
      state.height = Math.max(state.height, WINDOW_DEFAULTS.minHeight);
    }

    /*
     * ---- 窗口位置必须真的落在某块屏幕上 ----
     *
     * 这里原来只校验了尺寸，**完全没管 x/y**。实测用户的 window-state.json 是：
     *   {"width":1490,"height":876,"x":-85,"y":48}
     * x = -85 意味着窗口左边有 85px 在屏幕外，
     * 表现是「左半边露不出来、右边留一条边」—— 用户看到的就是白边/错位。
     *
     * 成因通常是：上次把窗口拖到副屏、或者改了屏幕分辨率/拔了外接屏。
     * 那种状态下保存的坐标，换回单屏后就是越界的。
     *
     * 处理：先用主屏的工作区判断，越界就**丢掉保存的坐标**让系统自己居中；
     * 这里拿不到 screen 模块的完整信息（可能在 ready 之前），
     * 所以用保守策略 —— 坐标明显为负或大得离谱就直接不用。
     */
    const suspiciousX = state.x !== undefined && (state.x < -40 || state.x > 10000);
    const suspiciousY = state.y !== undefined && (state.y < -40 || state.y > 10000);
    if (suspiciousX || suspiciousY) {
      delete state.x;
      delete state.y;
    }

    return state;
  } catch {
    return {};
  }
}

function saveWindowState(win) {
  if (!win || win.isDestroyed()) return;
  try {
    const bounds = win.getNormalBounds(); // maximized 时拿还原后的尺寸，不然下次开窗就是全屏
    const state = {
      width: bounds.width,
      height: bounds.height,
      x: bounds.x,
      y: bounds.y,
      maximized: win.isMaximized(),
    };
    fs.writeFileSync(STATE_FILE(), JSON.stringify(state), 'utf-8');
  } catch {
    // 磁盘满 / 权限问题不该影响关窗，吞掉
  }
}

// --------------------------------------------------------------------------
// 安全策略
// --------------------------------------------------------------------------

/**
 * 把窗口内的一切导航关进笼子。
 * 规则：本窗口只允许停留在「自己的页面」上（file:// 的 dist，或开发服务器）；
 * 任何指向外部的跳转都交给系统浏览器，绝不在 Electron 窗口里打开。
 */
function lockDownNavigation(win) {
  const allowedOrigin = IS_DEV ? new URL(DEV_SERVER_URL).origin : 'file://';

  // 整窗跳转（点 <a href> 或 location.href = ...）
  win.webContents.on('will-navigate', (event, url) => {
    let allowed = false;
    try {
      const target = new URL(url);
      allowed = IS_DEV ? target.origin === allowedOrigin : target.protocol === 'file:';
    } catch {
      allowed = false;
    }

    if (!allowed) {
      event.preventDefault();
      openExternalSafely(url);
    }
  });

  // 新窗口（target="_blank"、window.open）。一律拒绝，改成外部浏览器。
  win.webContents.setWindowOpenHandler(({ url }) => {
    openExternalSafely(url);
    return { action: 'deny' };
  });

  // webview 一律不挂载（P0 用不到，攻击面上限比功能收益大）
  win.webContents.on('will-attach-webview', (event) => {
    event.preventDefault();
  });
}

/**
 * 只允许 http/https 交给系统浏览器。
 * 拦截 javascript:、file:、以及自定义协议——这些是常见的逃逸手法。
 */
function openExternalSafely(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return;
  }
  if (!EXTERNAL_PROTOCOLS.has(parsed.protocol)) return;
  void shell.openExternal(parsed.toString());
}

// --------------------------------------------------------------------------
// 菜单：精简版。保留「重载 / 开发者工具 / 缩放」，去掉用不到的一大堆项
// --------------------------------------------------------------------------

function buildMenu() {
  const isMac = process.platform === 'darwin';

  /** @type {Electron.MenuItemConstructorOptions[]} */
  const template = [
    ...(isMac
      ? [
          {
            label: app.name,
            submenu: [
              { role: 'about' },
              { type: 'separator' },
              { role: 'hide' },
              { role: 'hideOthers' },
              { role: 'unhide' },
              { type: 'separator' },
              { role: 'quit' },
            ],
          },
        ]
      : []),
    {
      label: '文件',
      submenu: [isMac ? { role: 'close', label: '关闭窗口' } : { role: 'quit', label: '退出' }],
    },
    {
      label: '编辑',
      submenu: [
        { role: 'undo', label: '撤销' },
        { role: 'redo', label: '重做' },
        { type: 'separator' },
        { role: 'cut', label: '剪切' },
        { role: 'copy', label: '复制' },
        { role: 'paste', label: '粘贴' },
        { role: 'selectAll', label: '全选' },
      ],
    },
    {
      label: '视图',
      submenu: [
        { role: 'reload', label: '重新加载' },
        { role: 'forceReload', label: '强制重新加载' },
        // 开发者工具只在开发模式给入口；生产环境不暴露
        ...(IS_DEV ? [{ role: 'toggleDevTools', label: '开发者工具' }] : []),
        { type: 'separator' },
        { role: 'resetZoom', label: '实际大小' },
        { role: 'zoomIn', label: '放大' },
        { role: 'zoomOut', label: '缩小' },
        { type: 'separator' },
        { role: 'togglefullscreen', label: '全屏' },
      ],
    },
    {
      label: '窗口',
      submenu: [
        { role: 'minimize', label: '最小化' },
        ...(isMac
          ? [{ role: 'zoom', label: '缩放' }, { type: 'separator' }, { role: 'front', label: '前置全部窗口' }]
          : [{ role: 'close', label: '关闭' }]),
      ],
    },
  ];

  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// --------------------------------------------------------------------------
// 模型 API 代理（解决桌面端跨源限制）
// --------------------------------------------------------------------------
//
// ## 为什么需要这个
//
// 打包后的页面从 `file://` 加载。在这种 origin 下，浏览器对 fetch 执行
// 标准跨源检查：请求会带上 `Origin: null`，并先发 OPTIONS 预检。
// DeepSeek 等少数服务商放行了任意 origin，但在浏览器里能用 ≠ 在桌面端能用 ——
// 智谱、通义、硅基流动、火山方舟、多数自建中转站都不放行，
// 结果就是「在网页版好好的，装成桌面版就一律 Failed to fetch」。
//
// 而 Electron 主进程里的 net/fetch 是 Node 侧发出的请求，**没有同源策略**，
// 所以把请求交给主进程转发，桌面端就能像网页端一样调用任何 OpenAI 兼容服务。
//
// ## 安全边界（重要）
//
// 这个通道如果做成「随便帮我请求任何一个 URL」，就等于给渲染进程开了一个
// 无限制的出网代理：一旦有 XSS 或恶意插件，攻击者可以借它访问内网地址
// （127.0.0.1、192.168.*、云厂商元数据 169.254.169.254 等）。
//
// 所以这里做三件事：
//   1. **只允许 https**，且主机名不得是本机/内网/链路本地地址
//   2. **只允许 POST** 且路径必须是 `/chat/completions` 结尾
//      —— 本应用调用模型的唯一形状，不接受任意路径
//   3. **有超时、有响应体上限**，避免一个坏端点把主进程拖死或撑爆内存
//
// Key 只在这个函数的栈里出现，不写日志、不进任何返回值的元数据。

/** 本机回环地址。允许用它连本地模型服务（Ollama / LM Studio 等） */
function isLoopbackHost(hostname) {
  const host = String(hostname || '').toLowerCase();
  if (!host) return false;
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (host === '[::1]' || host === '::1') return true;
  return /^127\./.test(host);
}

/**
 * 内网地址。一律拒绝。
 *
 * 这不是「过分谨慎」：这个通道一旦能访问任意内网地址，就等于给渲染进程
 * 开了一个内网扫描器（路由器管理页、NAS、云厂商元数据 169.254.169.254
 * 上甚至可以读到临时凭据）。而本项目的正常用途里没有「访问内网模型服务」
 * 这一项 —— 本地模型走的是回环地址，由 isLoopbackHost 单独放行。
 */
function isPrivateHost(hostname) {
  const host = String(hostname || '').toLowerCase();
  if (!host) return true;
  if (/^10\./.test(host)) return true;
  if (/^192\.168\./.test(host)) return true;
  if (/^169\.254\./.test(host)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(host)) return true;
  if (host === '[::]' || host === '::') return true;
  // IPv6 唯一本地地址段（fc00::/7）与链路本地（fe80::/10）
  if (/^\[?f[cd][0-9a-f]{2}:/.test(host)) return true;
  if (/^\[?fe80:/.test(host)) return true;
  return false;
}

/** 单次响应体上限：对话补全的 JSON 正常在几百 KB 内，8MB 足够宽松 */
const MAX_PROXY_BYTES = 8 * 1024 * 1024;
/** 与渲染进程的 120s 超时对齐 */
const PROXY_TIMEOUT_MS = 120_000;

/**
 * 判断一个地址能不能被转发。
 *
 * 单独抽成函数是为了能被 `scripts/verify-electron-proxy.cjs` 直接验证 ——
 * 内联在 ipcMain.handle 里的话，验它就得启动整个 Electron，等于验不了。
 * 这不是为了整洁：这段判断决定了「这个通道会不会被利用去扫内网」，
 * 必须是可回归的。
 *
 * 规则：
 *   - 必须是 http/https，其他协议（file: / ftp: / chrome-extension: …）拒绝
 *   - http 只允许回环地址。外部服务用 http 会明文传 Key，等于把 Key 送出去
 *   - 拒绝内网地址（回环除外 —— 那是本地模型服务，明确放行）
 *   - 路径必须以 /chat/completions 结尾，不做通用代理
 *
 * @param {string} url
 * @returns {{ ok: true } | { ok: false, kind: string, message: string }}
 */
function checkProxyTarget(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return { ok: false, kind: 'invalid-url', message: '接口地址不是合法的 URL' };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, kind: 'invalid-url', message: '接口地址只支持 http / https' };
  }

  const loopback = isLoopbackHost(parsed.hostname);

  if (parsed.protocol === 'http:' && !loopback) {
    return {
      ok: false,
      kind: 'invalid-url',
      message: 'http 只允许连本机地址。外部服务请用 https —— 明文传输会让 Key 泄露',
    };
  }

  if (!loopback && isPrivateHost(parsed.hostname)) {
    return {
      ok: false,
      kind: 'forbidden-host',
      message: `不允许访问内网地址（${parsed.hostname}）`,
    };
  }

  /*
   * 路径白名单（2026-11-13 深夜扩了一条）。
   *
   * 原来只允许 `/chat/completions`，不做通用代理 —— 这条原则不变。
   * 现在多放行 `/models`：设置页的「拉取模型列表」要用它问服务商
   * 有哪些模型（用户要求「填入 api 后能选择实际模型」）。
   *
   * 为什么不能只放给渲染进程自己 fetch：
   * 渲染进程那条路不带主进程的网络/代理设置，桌面版会连不上，
   * 而错误只会是笼统的 `Failed to fetch`（chat-client 那边同理）。
   *
   * 仍然**不是通用代理**：只这两个后缀，其它一律拒绝。
   */
  const pathOk =
    parsed.pathname.endsWith('/chat/completions') || parsed.pathname.endsWith('/models');
  if (!pathOk) {
    return {
      ok: false,
      kind: 'invalid-path',
      message: '只允许调用 /chat/completions 与 /models',
    };
  }

  return { ok: true };
}

function registerChatProxy() {
  /**
   * 参数校验一律在主进程做。
   * 渲染进程传来的东西不可信 —— 即使当前页面是我们自己的代码，
   * 这条边界也不该依赖「上游一定是善意的」。
   */
  ipcMain.handle('openleaner:chat-completion', async (_event, payload) => {
    const body = payload && typeof payload === 'object' ? payload : {};
    const url = typeof body.url === 'string' ? body.url : '';
    const apiKey = typeof body.apiKey === 'string' ? body.apiKey : '';
    const requestBody = typeof body.body === 'string' ? body.body : '';
    const timeoutMs =
      Number.isFinite(body.timeoutMs) && body.timeoutMs > 0
        ? Math.min(body.timeoutMs, PROXY_TIMEOUT_MS)
        : PROXY_TIMEOUT_MS;

    // 地址层面的检查全部集中在 checkProxyTarget 里，便于被脚本直接验证
    const target = checkProxyTarget(url);
    if (!target.ok) {
      return target;
    }

    /*
     * 方法：`/models` 是 GET 查询（只管列清单、不计费），
     * 其它（/chat/completions）仍然是 POST。
     *
     * 用「按路径决定」而不是让渲染进程自己传 method：
     * 渲染进程传来的东西不可信，绝不能让它可以顺手把
     * /chat/completions 改成 DELETE 或 PUT。
     */
    const isListModels = url.split('?')[0].endsWith('/models');
    const method = isListModels ? 'GET' : 'POST';

    if (!apiKey || (!requestBody && !isListModels)) {
      return { ok: false, kind: 'invalid-request', message: '请求缺少凭据或请求体' };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const response = await fetch(url, {
        method,
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        /*
         * GET 不能带 body（Node 的 fetch 会直接抛错）。
         * POST 仍然原样带上。
         */
        ...(isListModels ? {} : { body: requestBody }),
        signal: controller.signal,
        // Node 侧 fetch 没有浏览器 CORS，但也不该跟随到别的域
        redirect: 'error',
      });

      // 分块读，边读边判上限，避免先整块读进内存再判断
      const reader = response.body?.getReader();
      const chunks = [];
      let size = 0;
      if (reader) {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          size += value.byteLength;
          if (size > MAX_PROXY_BYTES) {
            await reader.cancel().catch(() => {});
            return { ok: false, kind: 'too-large', message: '响应体过大，已中断' };
          }
          chunks.push(value);
        }
      }

      const text = Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8');
      // 状态码与响应体原样交回渲染进程，由它统一做错误分类
      // （分类逻辑只有一份，不在这里重复一遍，否则两处会不一致）
      return { ok: true, status: response.status, text };
    } catch (err) {
      if (controller.signal.aborted) {
        return { ok: false, kind: 'timeout', message: '请求超时' };
      }
      const raw = err instanceof Error ? err.message : String(err);
      // 不把原始错误里的 URL 参数 / 头部带出去，只说连不上
      return { ok: false, kind: 'network', message: `连不上该地址（${raw.slice(0, 120)}）` };
    } finally {
      clearTimeout(timer);
    }
  });
}

// --------------------------------------------------------------------------
// 网上检索代理（2026-11-21 深夜）
// --------------------------------------------------------------------------
//
// ## 为什么需要新开一条出口
//
// 用户要求「学习路线依据资料本体 + 配合网上检索」。而现有的
// `openleaner:chat-completion` 通道**只允许 /chat/completions 与 /models**
// （那是模型服务商的形状），搜索 API 的路径完全不同。
//
// ## 为什么不能顺手把它扩成「通用代理」
//
// 那段代码上面的注释已经把理由写清楚了：通用代理 = 给渲染进程开了
// 无限制出网能力，一旦有 XSS 就能扫内网 / 读云元数据（169.254.169.254）。
// 所以这里**单独一条通道**，而不是放宽 chat 通道的白名单。
//
// ## 这条通道的白名单口径
//
// - **只允许一个主机**：`api.tavily.com`
// - **只允许 POST**，且路径必须恰好是 `/search`
// - **仍然校验**：https、非内网、响应体上限更小（搜索结果 JSON 很小）
// - **Key 单独传**，与 chat 通道一样只在这个函数的栈里出现，不写日志
//
// 严格到「只认一个域名」是刻意的：检索这件事没有「通用」需求，
// 多开一个域就是多一条被利用的路。

/** 允许的检索服务主机（精确匹配，不做子域通配） */
const SEARCH_ALLOWED_HOSTS = ['api.tavily.com'];

/** 检索接口的路径 */
const SEARCH_ALLOWED_PATH = '/search';

/** 检索响应体上限：搜索结果 JSON 通常几十 KB，1MB 已很宽松 */
const MAX_SEARCH_BYTES = 1024 * 1024;

/** 检索超时：比模型调用短，搜索该很快返回 */
const SEARCH_TIMEOUT_MS = 20_000;

/**
 * 判断一个检索地址能不能被转发。
 *
 * 与 `checkProxyTarget` 分开写而不是复用它，因为**口径完全不同**：
 * 那个是「任意合规的模型服务地址」，这个是「就那一个搜索服务」。
 * 复用会让两边都变复杂，而且改一边容易误伤另一边。
 *
 * 抽成独立函数是为了能被脚本直接验证（同 `checkProxyTarget` 的理由）。
 *
 * @param {string} url
 * @returns {{ ok: true } | { ok: false, kind: string, message: string }}
 */
function checkSearchTarget(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return { ok: false, kind: 'invalid-url', message: '检索地址不是合法的 URL' };
  }

  /*
   * 只允许 https。搜索 Key 在请求头里，明文 http 等于把 Key 送出去。
   * 这里**不给回环地址开例外** —— 本地没有「搜索服务」这种东西，
   * 留一个例外只是多一条被利用的路。
   */
  if (parsed.protocol !== 'https:') {
    return { ok: false, kind: 'invalid-url', message: '检索地址必须用 https' };
  }

  /* 内网一律拒绝 */
  if (isPrivateHost(parsed.hostname)) {
    return { ok: false, kind: 'forbidden-host', message: '不允许访问内网地址' };
  }

  /* 主机必须精确命中白名单 */
  const host = parsed.hostname.toLowerCase();
  if (!SEARCH_ALLOWED_HOSTS.includes(host)) {
    return {
      ok: false,
      kind: 'forbidden-host',
      message: `只允许检索服务 ${SEARCH_ALLOWED_HOSTS.join(' / ')}（收到 ${host}）`,
    };
  }

  /* 路径必须恰好是 /search（不接受前缀匹配） */
  if (parsed.pathname !== SEARCH_ALLOWED_PATH) {
    return {
      ok: false,
      kind: 'invalid-path',
      message: `检索接口路径必须是 ${SEARCH_ALLOWED_PATH}`,
    };
  }

  return { ok: true };
}

/**
 * 用系统浏览器打开一条外部链接（2026-11-22，外部资源栏要它）。
 *
 * ## 为什么复用 `openExternalSafely` 而不新写一份
 *
 * 那个函数已经做了协议白名单（只允许 http/https，挡 javascript: / file: /
 * 自定义协议）。外部资源的 URL 来自**任何地方**——用户复制粘贴、
 * 别人发来的、联网搜到的——所以必须走同一条校验。
 * 再写一份校验只会让两处口径漂移，而漂移的那一份就是漏洞。
 *
 * ## 为什么不暴露通用的 shell.openExternal
 *
 * 那等于把"打开任意协议"的能力交给页面。这里只暴露
 * "打开一个 http/https 网址"，且在页面侧还会再校验一次
 *（`resource-store.checkResourceUrl`）——两层都做不是重复，
 * 因为它们的信任级别不同：页面可能被注入，主进程不会。
 */
function registerOpenExternal() {
  ipcMain.handle('openleaner:open-external', async (_event, payload) => {
    const url = payload && typeof payload === 'object' && typeof payload.url === 'string'
      ? payload.url
      : '';

    if (!url.trim()) {
      return { ok: false, message: '没有网址。' };
    }

    /*
     * 先自己判一次协议，给出能看懂的失败原因；
     * 真正打开仍交给 openExternalSafely（它里面还会再判一次并静默返回）。
     */
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      return { ok: false, message: '这不是一个合法的网址。' };
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { ok: false, message: '只允许打开 http / https 网址。' };
    }

    openExternalSafely(parsed.toString());
    return { ok: true };
  });
}

function registerSearchProxy() {
  ipcMain.handle('openleaner:web-search', async (_event, payload) => {
    const body = payload && typeof payload === 'object' ? payload : {};
    const url = typeof body.url === 'string' ? body.url : '';
    const apiKey = typeof body.apiKey === 'string' ? body.apiKey : '';
    const requestBody = typeof body.body === 'string' ? body.body : '';

    const target = checkSearchTarget(url);
    if (!target.ok) return target;

    if (!apiKey) {
      return { ok: false, kind: 'invalid-request', message: '检索需要 API Key' };
    }
    if (!requestBody) {
      return { ok: false, kind: 'invalid-request', message: '请求缺少请求体' };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), SEARCH_TIMEOUT_MS);

    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          /* Tavily 用 Bearer。换服务时改这一处，不要两处各写一份 */
          Authorization: `Bearer ${apiKey}`,
        },
        body: requestBody,
        signal: controller.signal,
        redirect: 'error',
      });

      const reader = response.body?.getReader();
      const chunks = [];
      let size = 0;
      if (reader) {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          size += value.byteLength;
          if (size > MAX_SEARCH_BYTES) {
            await reader.cancel().catch(() => {});
            return { ok: false, kind: 'too-large', message: '检索结果过大，已中断' };
          }
          chunks.push(value);
        }
      }

      const text = Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8');
      return { ok: true, status: response.status, text };
    } catch (err) {
      if (controller.signal.aborted) {
        return { ok: false, kind: 'timeout', message: '检索超时' };
      }
      const raw = err instanceof Error ? err.message : String(err);
      return { ok: false, kind: 'network', message: `连不上检索服务（${raw.slice(0, 120)}）` };
    } finally {
      clearTimeout(timer);
    }
  });
}

// --------------------------------------------------------------------------
// 建窗
// --------------------------------------------------------------------------

/** @type {BrowserWindow | null} */
let mainWindow = null;

function createWindow() {
  const savedState = loadWindowState();

  mainWindow = new BrowserWindow({
    width: savedState.width ?? WINDOW_DEFAULTS.width,
    height: savedState.height ?? WINDOW_DEFAULTS.height,
    minWidth: WINDOW_DEFAULTS.minWidth,
    minHeight: WINDOW_DEFAULTS.minHeight,
    ...(savedState.x !== undefined && savedState.y !== undefined
      ? { x: savedState.x, y: savedState.y }
      : {}),
    // 先隐藏，等首帧画完再显示 —— 避免白屏闪一下再出现内容
    show: false,
    /*
     * 背景色必须对齐**深色**主题的 --bg-canvas (#161412)。
     *
     * 这里原来写的是 '#f7f8fa' —— 那是 v1 浅色主题的底色，
     * 主题改成深色之后忘了同步。后果是：
     *  1. 窗口出现的一瞬间会闪一下浅色；
     *  2. 内容没铺满时（窗口被拖窄、滚动条区域、页面右侧留白）
     *     会露出这条浅色边 —— 用户看到的就是「界面右边有白边」。
     *
     * 修法有两个方向：把底色改成深色（这里），以及保证内容铺满（App 层的 CSS）。
     * 两个都要做：只改底色，内容没铺满时会露出深色板，仍然像缺一块。
     */
    backgroundColor: '#161412',
    /*
     * 窗口标题是**用户可见的名字**，随 2026-11-16 的更名改成 Open Learner。
     *
     * ⚠️ 不要顺手把上面第 32 行的 `'OpenLeaner'`（APPDATA 目录名）
     * 和 package.json 的 productName 一起改掉 —— 那是**身份**不是文案：
     * 用户的 52MB 学习库就在 `%APPDATA%\OpenLeaner`，改了它，
     * 软件下次启动会去一个空目录，用户看到的是「数据全丢了」。
     */
    title: 'Open Learner',
    autoHideMenuBar: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      // 把版本号传给 preload：sandbox 下 preload 读不了 package.json，
      // 而为了一个版本号关掉沙箱不值得。
      additionalArguments: [`--openleaner-app-version=${app.getVersion()}`],
      // ---- 安全基线，这几个不要为了图方便改 ----
      contextIsolation: true, // preload 与页面脚本上下文隔离
      nodeIntegration: false, // 页面里没有 require / process
      sandbox: true, // 渲染进程跑在 Chromium 沙箱里
      webSecurity: true, // 保持同源策略
      allowRunningInsecureContent: false,
      webviewTag: false, // 禁用 <webview>
      // 渲染进程不需要连数据库/硬件，只开最基础的能力
      spellcheck: true,
    },
  });

  // 首帧就绪后再显示
  mainWindow.once('ready-to-show', () => {
    if (savedState.maximized) {
      mainWindow.maximize();
    }
    mainWindow.show();
  });

  // 开发模式下自动打开 DevTools（也方便无头环境确认页面真的加载了）
  if (IS_DEV) {
    mainWindow.webContents.openDevTools({ mode: 'detach' });
  }

  lockDownNavigation(mainWindow);

  // ---- 加载页面 ----
  // 开发：连 Vite dev server，有 HMR
  // 生产：loadFile 走 file://，vite 的 base: './' 保证资源相对路径可用
  if (IS_DEV) {
    void mainWindow.loadURL(DEV_SERVER_URL);
  } else {
    if (!fs.existsSync(INDEX_HTML)) {
      // 没构建就来跑生产模式，给一个明确的中文提示而不是 blank 窗口
      void dialog.showMessageBox({
        type: 'error',
        title: '未找到构建产物',
        message: 'dist/index.html 不存在。',
        detail:
          '生产模式需要先执行 npm run build 生成 dist/。\n' +
          '如果你是想调试界面，用 npm run electron:dev。',
        buttons: ['好'],
      });
      app.quit();
      return;
    }
    void mainWindow.loadFile(INDEX_HTML);
  }

  // 加载失败时把真实原因写到控制台（不然只有一片白屏，没法排查）
  mainWindow.webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL) => {
    // -3 = ERR_ABORTED，通常是导航被我们自己取消，不是错误
    if (errorCode === -3) return;
    console.error(`[openleaner] 页面加载失败 (${errorCode} ${errorDescription}): ${validatedURL}`);
  });

  mainWindow.webContents.on('render-process-gone', (_event, details) => {
    console.error('[openleaner] 渲染进程崩溃:', details.reason, details.exitCode);
  });

  // 记住窗口状态：移动/缩放时防抖保存，关闭前再存一次
  let saveTimer = null;
  const scheduleSave = () => {
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => saveWindowState(mainWindow), 400);
  };
  mainWindow.on('resize', scheduleSave);
  mainWindow.on('move', scheduleSave);

  mainWindow.on('closed', () => {
    if (saveTimer) clearTimeout(saveTimer);
    mainWindow = null;
  });
}

// --------------------------------------------------------------------------
// 本机 MinerU 转换（扫描件 / 图片 → 带页码的正文）
// --------------------------------------------------------------------------
//
// 为什么需要它：用户库里 45MB 的《信号与系统》是纯扫描件（628 页 / 0 字体），
// 当年那套 tesseract 实测整本约 1.6 小时且只出纯文本，用户已拍板改用本机 MinerU。
// （tesseract 那条链路连同 22MB 语言包已在 2026-11-13 整体删除 —— 它从来没有
//  界面入口，用户也说「中文包不用了，用 mineru 就够」。见 src/core/ocr/index.ts。）
//
// 安全边界（渲染进程传来的东西一律不可信）：
//  - 只执行探测到的那个 mineru-kit，参数由主进程拼，不接受用户传 argv；
//  - 输出目录必须在应用自己的 temp 下（见 allowedRoots）；
//  - 超时兜底，避免一本大书把子进程挂到天荒地老。
//
// 纯逻辑全在 electron/mineru.cjs 里，因为那里能不开窗口直接单测。

let mineruStatus = { available: false, exePath: null, mineruHome: null, reason: '还没探测' };

/**
 * sourceId → 原文件绝对路径。
 *
 * ## 为什么要有这张表
 *
 * 渲染进程里的 `File` 对象没有真实路径（浏览器安全设计），而 MinerU 是
 * 命令行程序，只能读磁盘上的文件。所以导入时把「页面生成的 sourceId」
 * 与「webUtils 拿到的真实路径」对应起来存着，转换时按 sourceId 查回去。
 *
 * ## 为什么存在内存里、不落盘
 *
 * 路径里可能带用户名等个人信息，不属于学习库数据，不该进备份、不该进
 * IndexedDB。应用重启后这张表清空是**可接受的**：重启后用户重新导入
 * 一次那份大 PDF 即可（资料本体还在，只是转换时需要重新指一次路径）。
 * 落盘反而会在用户移动/删除原文件后留下一个指向不存在文件的陈旧路径。
 */
const sourcePaths = new Map();

function registerMineru() {
  // 探测一次，缓存在进程内。用户装了 MinerU 之后重启应用即可生效。
  mineruStatus = require('./mineru.cjs').detectMineru({
    userDataDir: app.getPath('userData'),
    /*
     * 用户在设置里手工指定的 exe（2026-11-11）。
     *
     * 优先级高于环境变量与自动探测 —— 他明确指了就按他的来。
     * 存在 AppData 下的一个小文件里（不能存进学习库：
     * 解析工具的位置与库无关，库坏了也要能改它）。
     */
    customExe: readMineruCustomPath(),
  });

  // preload 用 sendSync 取可用性：它是同步属性访问，
  // 页面首次渲染就要知道「能不能用」，异步会让按钮先亮再灭。
  ipcMain.on('openleaner:mineru-available-sync', (event) => {
    event.returnValue = mineruStatus.available;
  });
  ipcMain.on('openleaner:mineru-reason-sync', (event) => {
    event.returnValue = mineruStatus.available ? null : mineruStatus.reason;
  });

  // ---------- 原文件路径登记 ----------
  //
  // 页面导入资料时调这两个：先 rememberPath 登记，转换时 sourcePath 取回。
  // 路径由 preload 的 webUtils.getPathForFile 得到（用户自己选的文件），
  // 页面无法凭空构造一个路径。

  /*
   * 学习库位置（2026-11-11）。
   *
   * ## 为什么需要
   *
   * 用户反馈：「创建学习库时没有告诉我具体路径」。
   * 之前数据落在哪完全由 ensureUserDataDir() 的探测顺序决定，
   * 用户既看不到、也管不了 —— 换一次安装方式数据就「搬家」
   * （11-11 真的发生过一次，用户以为数据全丢了）。
   *
   * 所以把位置**暴露出来**并允许改。改路径要重启才生效：
   * Chromium 在启动早期就把 IndexedDB 绑到 userData 上了，
   * 运行中换目录做不到，硬做只会写出两个半库。
   */
  /*
   * ⚠️ 这两个必须用 ipcMain.on + event.returnValue，**不能**用 handle。
   *
   * 渲染层用的是 ipcRenderer.sendSync（要同步拿路径，异步会让设置页
   * 先空一帧再跳出内容）。sendSync 配 handle 会**永久阻塞渲染进程** ——
   * 表现为页面白屏、CDP 连上但 Runtime.enable 超时。踩过。
   */
  ipcMain.on('openleaner:library-location-sync', (event) => {
    event.returnValue = {
      dir: app.getPath('userData'),
      /* 库文件在 userData 下的 IndexedDB 目录里 */
      dataDir: path.join(app.getPath('userData'), 'IndexedDB'),
    };
  });

  ipcMain.handle('openleaner:pick-library-dir', async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    const result = await dialog.showOpenDialog(win, {
      title: '选择学习库保存位置',
      properties: ['openDirectory', 'createDirectory'],
      buttonLabel: '用这个文件夹',
    });
    if (result.canceled || !result.filePaths[0]) return null;

    const chosen = result.filePaths[0];
    /*
     * 记下来，下次启动生效。
     *
     * 存在 userData 之外：这个文件决定「去哪个库读数据」，
     * 放进库里就成循环依赖了。
     */
    try {
      fs.mkdirSync(LOCATION_FILE_DIR, { recursive: true });
      fs.writeFileSync(
        LOCATION_FILE,
        JSON.stringify({ dir: chosen, requestedAt: new Date().toISOString() }, null, 2),
        'utf8',
      );
    } catch (e) {
      return { ok: false, message: `记下新位置失败：${e && e.message}`, dir: chosen };
    }

    return { ok: true, message: null, dir: chosen };
  });

  /*
   * 在资源管理器里打开库目录。
   *
   * 用户想自己备份时，找不到目录就等于没有备份能力。
   * 直接用 shell.openPath，失败返回错误字符串（不静默）。
   */
  ipcMain.handle('openleaner:reveal-library-dir', async () => {
    const dir = app.getPath('userData');
    const err = await shell.openPath(dir);
    return err ? { ok: false, message: err } : { ok: true, message: null };
  });

  /*
   * `openleaner:reveal-data-dir` 已删除（2026-11-17 用户要求）。
   *
   * 那个 handler 用来打开 `userData/IndexedDB`，配合资料页那条
   * 「资料保存位置」说明。用户看过之后说：
   * 「那这个文件保存位置不要了，能导出原件就不需要这个功能了」。
   *
   * 删得有道理：那个目录里是 000004.log / 000005.ldb 这类 leveldb
   * 二进制，用户既打不开也看不懂，看了也拿不到原件。
   * 真正解决问题的是 `openleaner:export-source-file`（把字节还原成真文件）。
   */

  /*
   * 把库里存的**原件字节**导出成一个真正的文件（2026-11-17）。
   *
   * ## 为什么需要
   *
   * 用户原话：「我需要的是存原件的位置，你给这个不是原件啊」。
   *
   * 他说得对。原件**存在**（PDF 的每个字节都在 IndexedDB 里，
   * 上一轮 MD5 验过 55 MB 完整无损），但磁盘上**没有任何 .pdf 文件** ——
   * 字节被切碎存在 leveldb 的 000004.log 里，和知识点、题目混在一起。
   *
   * 所以「告诉我原件在哪」这个问题，在当前架构下**无解**：没有那个位置。
   * 能给的只有「把原件导出来」。
   *
   * ## 设计
   *
   * 弹系统保存框 → 用户选位置与文件名 → 写入。
   * 默认文件名用资料标题 + 正确扩展名。
   *
   * ## 安全边界
   *
   * - 扩展名白名单（与 MinerU 一致：pdf / 图片）
   * - 拒绝空内容
   * - 文件名里的非法字符替换掉，避免用户看到一堆系统报错
   */
  ipcMain.handle('openleaner:export-source-file', async (event, payload) => {
    const body = payload && typeof payload === 'object' ? payload : {};
    const suggested = typeof body.suggestedName === 'string' ? body.suggestedName : '资料';
    const ext = typeof body.ext === 'string' ? body.ext.toLowerCase() : '';
    const bytes = body.bytes;

    const ALLOWED_EXT = new Set(['.pdf', '.png', '.jpg', '.jpeg', '.webp', '.bmp', '.gif', '.tif', '.tiff']);
    if (!ALLOWED_EXT.has(ext)) {
      return { ok: false, message: `不支持导出「${ext || '无扩展名'}」这类文件。` };
    }
    if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0) {
      return { ok: false, message: '没有拿到原件字节。' };
    }

    /* 文件名里 Windows 不接受的字符换成下划线 */
    const safe = suggested.replace(/[\\/:*?"<>|]/g, '_').replace(/\s+/g, ' ').trim() || '资料';

    const owner = BrowserWindow.fromWebContents(event.sender) ?? undefined;
    const result = await dialog.showSaveDialog(owner, {
      title: '导出原件',
      defaultPath: path.join(app.getPath('downloads'), `${safe}${ext}`),
      filters: [{ name: ext.replace('.', '').toUpperCase(), extensions: [ext.replace('.', '')] }],
    });
    if (result.canceled || !result.filePath) return { ok: false, canceled: true, message: null };

    try {
      fs.writeFileSync(result.filePath, bytes);
      const size = fs.statSync(result.filePath).size;
      return { ok: true, filePath: result.filePath, size, message: null };
    } catch (e) {
      return { ok: false, message: `写入失败：${e && e.message ? e.message : e}` };
    }
  });

  /*
   * MinerU 手工路径（2026-11-11）。
   *
   * 三个动作：读当前值、弹框选 exe、存/清。
   * 选完要重启才生效（探测在启动时做一次）—— 如实告诉用户，
   * 不当场假装已经能用。
   */
  /* 同上：sendSync 必须配 ipcMain.on */
  ipcMain.on('openleaner:mineru-custom-path-sync', (event) => {
    event.returnValue = readMineruCustomPath();
  });

  ipcMain.handle('openleaner:mineru-pick-exe', async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    const result = await dialog.showOpenDialog(win, {
      title: '选择 mineru.exe',
      properties: ['openFile'],
      filters: [
        { name: '可执行文件', extensions: ['exe'] },
        { name: '所有文件', extensions: ['*'] },
      ],
      buttonLabel: '用这个',
    });
    if (result.canceled || !result.filePaths[0]) return null;

    const chosen = result.filePaths[0];
    /* 基本校验：文件名得像 mineru，否则多半是选错了 */
    const base = path.basename(chosen).toLowerCase();
    if (!base.startsWith('mineru')) {
      return {
        ok: false,
        message: `这个文件名不像 MinerU（期望以 mineru 开头）：${base}`,
        path: chosen,
      };
    }

    try {
      fs.mkdirSync(LOCATION_FILE_DIR, { recursive: true });
      fs.writeFileSync(
        MINERU_FILE,
        JSON.stringify({ path: chosen, savedAt: new Date().toISOString() }, null, 2),
        'utf8',
      );
      return { ok: true, message: null, path: chosen };
    } catch (e) {
      return { ok: false, message: `保存失败：${e && e.message}`, path: chosen };
    }
  });

  ipcMain.handle('openleaner:mineru-set-custom-path', (_event, p) => {
    try {
      if (p === null) {
        if (fs.existsSync(MINERU_FILE)) fs.unlinkSync(MINERU_FILE);
        return { ok: true, message: null };
      }
      if (typeof p !== 'string' || !path.isAbsolute(p)) {
        return { ok: false, message: '需要一个绝对路径' };
      }
      fs.mkdirSync(LOCATION_FILE_DIR, { recursive: true });
      fs.writeFileSync(MINERU_FILE, JSON.stringify({ path: p }), 'utf8');
      return { ok: true, message: null };
    } catch (e) {
      return { ok: false, message: e && e.message };
    }
  });

  /* ==========================================================================
   * MinerU 一键安装 / 卸载（2026-11-11 晚）
   *
   * 引擎在 electron/mineru-install.cjs（纯 node，可独立跑）。
   * 这里只做三件事：转发进度、弹框选目录、把结果写回 customExe。
   * ========================================================================== */

  /* 延迟 require：与 mineru.cjs 的用法保持一致，避免启动时就加载 */
  const mineruInstall = require('./mineru-install.cjs');

  /** 列出磁盘与剩余空间（界面据此置灰） */
  ipcMain.handle('openleaner:mineru-install-drives', () => {
    try {
      return { ok: true, drives: mineruInstall.listDrives() };
    } catch (e) {
      return { ok: false, error: String(e && e.message), drives: [] };
    }
  });

  /** 探测已有 MinerU（A 方案：已有就不装第二份） */
  ipcMain.handle('openleaner:mineru-install-detect', () => {
    try {
      const r = mineruInstall.detectExisting({ customExe: readMineruCustomPath() });
      return { ok: true, ...r };
    } catch (e) {
      return { ok: false, found: false, error: String(e && e.message) };
    }
  });

  /**
   * 健康检查（2026-11-12）。
   *
   * A 方案把「已装好」与「安装入口」设计成互斥，理由是 MinerU 的 server
   * 是全局单例。但用户实际遇到的是「装好了、模型不全」—— 那时界面只说
   * 「已装好，直接用就行」，他没有任何补救途径。
   *
   * 这个 handler 补的就是那个盲区：已装时也能体检，缺什么、怎么补说清楚。
   * 只读（跑 models show / config get），不写任何东西。
   */
  ipcMain.handle('openleaner:mineru-health', async () => {
    try {
      const health = require('./mineru-health.cjs');
      const detected = mineruInstall.detectExisting({ customExe: readMineruCustomPath() });
      if (!detected.found || !detected.exePath) {
        return { ok: false, summary: '还没装 MinerU', error: 'not-installed' };
      }
      const r = await health.checkMineruHealth({
        exePath: detected.exePath,
        home: detected.home ?? null,
      });
      return { ...r, exePath: detected.exePath, home: detected.home ?? null };
    } catch (e) {
      return { ok: false, summary: '体检失败', error: String(e && e.message) };
    }
  });

  /** 弹框让用户选安装目录（只选一次 —— venv 建好不能搬） */
  ipcMain.handle('openleaner:mineru-install-pick-dir', async (event, payload) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    const body = payload && typeof payload === 'object' ? payload : {};
    const startAt = typeof body.defaultPath === 'string' ? body.defaultPath : undefined;

    const result = await dialog.showOpenDialog(win, {
      title: '选择 MinerU 的安装位置',
      properties: ['openDirectory', 'createDirectory'],
      buttonLabel: '装到这里',
      ...(startAt ? { defaultPath: startAt } : {}),
    });
    if (result.canceled || !result.filePaths[0]) return null;

    const dir = result.filePaths[0];
    /*
     * 用户选的是「目录」，我们真正装到它下面的 mineru/ 子目录 ——
     * 否则他选桌面或文档时，一堆 python/venv 会塞进他现有的文件中间。
     */
    const target = path.join(dir, 'mineru');
    let free = null;
    try {
      free = mineruInstall.freeBytesAt(dir);
    } catch {
      free = null;
    }
    return {
      ok: true,
      dir,
      target,
      freeBytes: free,
      enough: free === null ? true : free >= mineruInstall.REQUIRED_FREE_BYTES,
    };
  });

  /**
   * 开始安装。
   *
   * 进度通过 `openleaner:mineru-install-event` 推给页面。
   * 不用 invoke 的返回值传进度：一次 invoke 只回一次，装 20 分钟没法显示。
   */
  ipcMain.handle('openleaner:mineru-install-start', async (event, payload) => {
    const body = payload && typeof payload === 'object' ? payload : {};
    const root = typeof body.root === 'string' ? body.root : '';
    const force = body.force === true;
    if (!path.isAbsolute(root)) {
      return { ok: false, error: '安装目录必须是绝对路径' };
    }

    const sender = event.sender;
    const push = (data) => {
      try {
        if (!sender.isDestroyed()) sender.send('openleaner:mineru-install-event', data);
      } catch {
        /* 窗口关了就算了 */
      }
    };

    const result = await mineruInstall.install({
      root,
      force,
      customExe: readMineruCustomPath(),
      onStep: (e) => push({ type: 'step', ...e }),
      onLine: (line) => push({ type: 'line', line }),
      onProgress: (p) => push({ type: 'progress', ...p }),
    });

    /*
     * 装好（或复用已有的）就把路径写进 customExe ——
     * 否则解析时还得用户手动去选一次，那就不叫一键了。
     */
    if (result.ok && result.exePath) {
      try {
        writeMineruCustomPath(result.exePath);
      } catch {
        /* 写不进去不影响安装本身 */
      }
    }
    return result;
  });

  /** 卸载 MinerU（只删它的目录，绝不碰用户学习库） */
  ipcMain.handle('openleaner:mineru-uninstall', async (_event, payload) => {
    const body = payload && typeof payload === 'object' ? payload : {};
    const root = typeof body.root === 'string' ? body.root : '';
    if (!path.isAbsolute(root)) {
      return { ok: false, error: '目录必须是绝对路径' };
    }
    const r = await mineruInstall.uninstall({ root });
    if (r.ok) {
      /* 清掉指向已删目录的配置，否则探测会一直失败 */
      try {
        writeMineruCustomPath(null);
      } catch {
        /* ignore */
      }
    }
    return r;
  });

  ipcMain.handle('openleaner:remember-source-path', (_event, payload) => {    const body = payload && typeof payload === 'object' ? payload : {};
    const sourceId = typeof body.sourceId === 'string' ? body.sourceId : '';
    const filePath = typeof body.filePath === 'string' ? body.filePath : '';
    if (!sourceId || !filePath || !path.isAbsolute(filePath)) return false;
    sourcePaths.set(sourceId, filePath);
    return true;
  });

  ipcMain.handle('openleaner:source-path', (_event, sourceId) => {
    if (typeof sourceId !== 'string') return null;
    const p = sourcePaths.get(sourceId);
    if (!p) return null;
    // 原文件可能已经被移动或删除 —— 如实返回 null，别给一个死路径
    try {
      return fs.existsSync(p) ? p : null;
    } catch {
      return null;
    }
  });

  /**
   * 让用户当场挑一次原文件，用于转换扫描件。
   *
   * 为什么需要它（2026-11-07 用户实测暴露）：
   * 路径登记是后加的功能，**升级前导入的资料一条记录都没有**，
   * 点转换只会看到「拿不到原文件路径」。而一份 45MB 的扫描教材
   * 让用户「重新导入一次」代价太大 —— 还会丢掉已有的知识点与题目引用。
   * 让他指一次原文件，比逼他重导合理得多。
   *
   * 挑完顺手把路径登记进表，下次就不用再挑。
   */
  ipcMain.handle('openleaner:pick-source-file', async (event, payload) => {
    const body = payload && typeof payload === 'object' ? payload : {};
    const sourceId = typeof body.sourceId === 'string' ? body.sourceId : '';
    const title = typeof body.title === 'string' ? body.title : '';

    const owner = BrowserWindow.fromWebContents(event.sender) ?? undefined;
    const result = await dialog.showOpenDialog(owner, {
      title: title ? `找到「${title}」的原文件` : '选择这份资料的原文件',
      properties: ['openFile'],
      filters: [
        { name: 'PDF 与图片', extensions: ['pdf', 'png', 'jpg', 'jpeg', 'webp', 'bmp', 'tif', 'tiff'] },
        { name: '所有文件', extensions: ['*'] },
      ],
    });

    if (result.canceled || result.filePaths.length === 0) return null;
    const picked = result.filePaths[0];

    // 顺手登记，下次直接命中
    if (sourceId && picked) sourcePaths.set(sourceId, picked);
    return picked;
  });

  /*
   * 把「库里的原始字节」落成临时文件，返回它的绝对路径（2026-11-16）。
   *
   * ## 为什么需要这条 IPC
   *
   * 用户报：「解析选择的 pdf 的时候需要再在文件资源管理器里选择一次
   * 要解析的文件。」而那份 PDF 其实**已经存在库里**（IndexedDB 的
   * sourceFiles 分区，完整字节）。
   *
   * 之所以还要重选，是因为 MinerU 是命令行程序、只能读磁盘路径，
   * 而 sourceId → 路径 的那张表 `sourcePaths` **只存在内存里**
   * （见上面的注释：路径带个人信息，不该进备份），应用一重启就空。
   *
   * 于是明明手里有原件，却因为没有路径而逼用户去文件管理器里再找一遍。
   *
   * ## 现在怎么做
   *
   * 页面从 IndexedDB 取出字节 → 经这条 IPC 写到 userData 下的临时文件 →
   * 拿这个路径去调 MinerU。文件用 sourceId 命名，同一份资料重解析时
   * 直接覆盖，不会越堆越多。
   *
   * ## 安全边界
   *
   * - 路径由主进程拼（`userData/mineru-input/<sourceId><ext>`），
   *   页面只能传 sourceId 与扩展名
   * - 扩展名白名单校验，防止 `../` 之类穿越
   * - 目录固定，不接受页面指定位置
   */
  ipcMain.handle('openleaner:materialize-source-file', async (_event, payload) => {
    const body = payload && typeof payload === 'object' ? payload : {};
    const sourceId = typeof body.sourceId === 'string' ? body.sourceId : '';
    const ext = typeof body.ext === 'string' ? body.ext.toLowerCase() : '';
    const bytes = body.bytes;

    if (!sourceId || !/^[\w-]{8,64}$/.test(sourceId)) {
      return { ok: false, message: '资料 id 不合法。' };
    }
    const ALLOWED_EXT = new Set(['.pdf', '.png', '.jpg', '.jpeg', '.webp', '.bmp', '.gif', '.tif', '.tiff']);
    if (!ALLOWED_EXT.has(ext)) {
      return { ok: false, message: `不支持写入「${ext || '无扩展名'}」这类文件。` };
    }
    if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0) {
      return { ok: false, message: '没有拿到资料字节。' };
    }

    try {
      const dir = path.join(app.getPath('userData'), 'mineru-input');
      fs.mkdirSync(dir, { recursive: true });
      const target = path.join(dir, `${sourceId}${ext}`);

      /* 同样大小就复用，避免重复写几十 MB */
      try {
        const st = fs.statSync(target);
        if (st.size === bytes.byteLength) {
          return { ok: true, filePath: target, reused: true };
        }
      } catch {
        /* 不存在，往下写 */
      }

      fs.writeFileSync(target, bytes);
      return { ok: true, filePath: target, reused: false };
    } catch (err) {
      return { ok: false, message: `写入临时文件失败：${err.message}` };
    }
  });

  ipcMain.handle('openleaner:mineru-convert', async (event, payload) => {
    const mineru = require('./mineru.cjs');

    if (!mineruStatus.available) {
      return {
        ok: false,
        trouble: 'not-installed',
        message: mineruStatus.reason ?? '本机没有可用的 MinerU。',
      };
    }

    /*
     * 输出目录放在 userData 下，不用系统 temp。
     *
     * 为什么改：实测在 Windows 上 `app.getPath('temp')` 下 mkdir 会报
     * `EPERM: operation not permitted`（受管机器 / 安全软件对系统 Temp 有
     * 额外限制，而 userData 是应用自己的目录，启动时已经验证过可写 ——
     * 我们往那里写 window-state.json）。
     *
     * 目录留在 userData 下还有两个好处：
     *  - 用户能在应用目录里找到转换产物，出问题时可以自己翻；
     *  - 应用退出后不当成垃圾清掉，下次可以复用缓存。
     */
    const allowedRoot = path.join(app.getPath('userData'), 'mineru-jobs');

    const checked = mineru.validateRequest(payload, { allowedRoots: [allowedRoot] });
    if (!checked.ok) {
      return { ok: false, trouble: checked.trouble, message: checked.message };
    }

    const runOnce = () =>
      mineru.runMineru(checked.value, {
        exePath: mineruStatus.exePath,
        /*
         * 有意**不传** MINERU_HOME。
         *
         * 2026-11-07 实测结论（推翻上一版注释）：
         *  - `mineru parse` 走本地常驻服务，**服务自己知道用哪个 home**
         *    （`mineru config show` 里 model.base_dir 就是它）。
         *    外部再塞一个 MINERU_HOME，反而让 CLI 与服务用的 home 不一致，
         *    报 `invalid_doclib_token`（token 在两个 home 里是不同的）。
         *  - 只有当用户没装服务、退回 `mineru-kit` 那种一次性 CLI 时，
         *    才需要显式指定 home。
         *
         * 所以：不传。让服务自己管。
         */
        onProgress: (p) => {
          // 窗口可能已经关了
          if (!event.sender.isDestroyed()) {
            event.sender.send('openleaner:mineru-progress', p);
          }
        },
      });

    let result = await runOnce();

    /*
     * 服务没在跑时**自动启动它，再试一次**（2026-11-11）。
     *
     * ## 为什么不让用户自己去敲命令
     *
     * 上一版遇到 `server_not_running` 会提示用户「打开命令行执行
     * mineru server start」。普通用户不知道命令行在哪、也不知道
     * 怎么在 MinerU 的 venv 里执行 —— 那条提示只对我们自己有用。
     *
     * 这个服务是程序自己的依赖：exe 已经探测到了，`server start`
     * 也只是一条子命令，主进程本来就能 spawn。启动它属于程序的份内事。
     *
     * ## 为什么只重试一次
     *
     * 启动失败的原因（环境坏了、模型没下全、权限不足）不会因为
     * 多试几次就变好。重试一次是为了盖住「服务刚启动、还没就绪」
     * 这个瞬时状态；再失败就该如实报错，而不是让用户盯着转圈。
     */
    if (
      result &&
      result.ok === false &&
      result.trouble === 'server-not-running'
    ) {
      if (!event.sender.isDestroyed()) {
        event.sender.send('openleaner:mineru-progress', {
          phase: '正在启动 MinerU 服务…',
          ratio: null,
          detail: '第一次使用需要启动本地服务，稍等几秒',
        });
      }

      const boot = await mineru.ensureServerRunning(mineruStatus.exePath, {
        /* 诊断日志：写到 userData 下，方便排查「自动启动为什么没成」 */
        debugLog: path.join(app.getPath('userData'), 'mineru-autostart.log'),
      });
      if (boot.ok) {
        /* 服务起来了 —— 再试一次，这次应当能过 */
        result = await runOnce();
        /*
         * 仍然失败时，把「已经自动启动过」这件事告诉用户，
         * 避免他按上一版的提示再去手动启动一遍（那是无效动作）。
         */
        if (result && result.ok === false && result.trouble === 'server-not-running') {
          result = {
            ...result,
            trouble: 'server-started-still-failing',
            message:
              '程序已经自动启动了 MinerU 服务，但它仍然报「服务未运行」。' +
              '这通常说明服务启动后立刻退出了 —— 可能是模型没下全或 Python 环境有问题。',
          };
        }
      } else {
        result = {
          ok: false,
          trouble: 'server-start-failed',
          message:
            'MinerU 的本地服务没在运行，程序尝试自动启动它也失败了。' +
            (boot.message ? `\n失败原因：${boot.message}` : '') +
            '\n这一步已经不需要你敲命令了 —— 失败原因通常是 MinerU 本体装得不完整。' +
            '可以到设置的「文档解析」里检查 MinerU 的状态。',
        };
      }
    }

    return result;
  });
}

/** 供确认对话框用：把 temp 下的输出目录算出来，页面据此传 outDir */
function mineruOutRoot() {
  return path.join(app.getPath('userData'), 'mineru-jobs');
}

/**
 * 取教材插图（2026-11-08）。
 *
 * ## 为什么在转换后立刻取，而不是用户点开阅读器时再取
 *
 * 实测（见 electron/mineru-figure.cjs 顶部）：删掉 MinerU 的解析缓存后，
 * 同一个 locator 会报 `Requested parsed content is not cached.` ——
 * locator 不是永久地址，只是指向 MinerU 自己缓存的一条记录。
 * 所以缓存还在的时候必须把图取回存进我们自己的库。
 *
 * ## 安全边界
 *
 * 与 mineru-convert 同一套思路：**不接受任意 locator 字符串去调外部程序**，
 * 只接受我们自己的 locator 形状（doc:/tier:/page:/block:）。
 * 参数由主进程拼，不接受页面传 argv。
 */
function registerMineruFigureIpc() {
  ipcMain.handle('openleaner:mineru-figure', async (event, payload) => {
    const mineru = require('./mineru.cjs');
    const figure = require('./mineru-figure.cjs');

    if (!mineruStatus.available) {
      return {
        ok: false,
        error: mineruStatus.reason ?? '本机没有可用的 MinerU。',
        trouble: 'not-installed',
      };
    }

    /*
     * 校验 locator 形状。
     *
     * 为什么自己写一遍正则而不复用 src/core/mineru/locator.ts：
     * 那个是 TS，主进程是 CJS，跨构建引用会把类型/打包搞复杂。
     * 这里只需要「形状对、数字是数字」，20 行足够，且必须独立成立 ——
     * 安全校验不能依赖渲染进程那边已经校验过。
     */
    const raw = typeof payload === 'string' ? payload : payload?.locator;
    const locator = typeof raw === 'string' ? raw.trim() : '';
    if (!/^doc:[0-9a-f]{7,64}\/tier:[a-z]+\/page:\d+\/block:\d+$/.test(locator)) {
      return { ok: false, error: 'locator 形状不对。', trouble: 'bad-locator' };
    }

    // 取图用的临时目录放 userData 下（与 mineru-jobs 同级，不污染项目目录）
    const outDir = path.join(app.getPath('userData'), 'mineru-figures');

    const r = await figure.readFigure(locator, {
      exePath: mineruStatus.exePath,
      outDir,
    });

    if (!r.ok) {
      return { ok: false, error: r.error, trouble: 'read-failed' };
    }

    // 给 base64 data URI 而不是 Buffer：页面直接当 img src 用。
    // 顺带说明为什么不在主进程里落盘再让页面读 —— 渲染进程没有 fs 权限，
    // 而走 file:// 读 userData 会被 CSP 与沙箱拦，data URI 是最省事且可控的。
    const dataUri = figure.toDataUri(r.data, r.mimeType);
    return {
      ok: true,
      dataUri,
      mimeType: r.mimeType,
      width: r.width,
      height: r.height,
      byteSize: r.data.length,
      via: r.via,
    };
  });
}

// --------------------------------------------------------------------------
// 云端 MinerU 解析代理（2026-11-29）
// --------------------------------------------------------------------------
//
// ## 为什么需要这条通道
//
// 扫描件解析原本只能靠本机 MinerU（Python 环境 + 2.7GB 模型）。用户要求
// 「没装 MinerU 也能解析」，所以走 MinerU 官方 HTTP API：申请上传地址 →
// PUT 原文件 → 轮询批次状态 → 下载结果 zip。三步都必须在主进程做 ——
// 渲染进程从 file:// 发请求会带 Origin: null，跨源被挡；而结果 zip 可能
// 上百 MB，读进渲染进程内存同样不可接受。
//
// ## 为什么不能做成通用 HTTP 代理
//
// 上面 chat / 搜索两条通道的注释已经把理由写清楚了：通用代理等于给渲染
// 进程开一个无限制出网能力，一旦有 XSS 就能扫内网、读云厂商元数据。
// 这里更严格：**API 请求的 URL 完全由主进程拼**（渲染进程只说 action 与
// 参数），只有预签名地址与 zip 地址来自云端响应，所以那两个地址必须过
// 域名白名单（只认 MinerU 自己的存储域）并且排除内网。
//
// ## 返回值的分工
//
// 主进程**不解析**批次状态、进度与结果 JSON。原因不是偷懒：状态字段会随
// 云端版本漂移（实测没有 extract_progress 字段，也没出现过 converting
// 状态），解析逻辑只该有一份、放在渲染进程；主进程负责的是「正文完整、
// 体积有上限、失败能分类、token 不外泄」。
//
// ## 代码为什么抽成顶层函数
//
// `scripts/verify-mineru-cloud.cjs` 从源码里抽出这些函数原样执行（和
// verify-electron-proxy.cjs 同一套办法）。内联在 ipcMain.handle 里就只能
// 启动整个 Electron 来验，等于验不了；而这里守的是「能不能被利用去连内网 /
// 能不能写穿目录」这类边界，必须可回归。

/** 云端解析 API 的固定前缀。渲染进程只能给 action 与参数，拼不出别的地址 */
const MINERU_CLOUD_API_ORIGIN = 'https://mineru.net/api/v4';

/**
 * 允许的存储域后缀。
 *
 * 实测两处：结果 zip 在 cdn-mineru.openxlab.org.cn，预签名 PUT 在
 * mineru.oss-cn-shanghai.aliyuncs.com。按后缀而不是按精确主机匹配，
 * 是为了云端换 bucket / CDN 时通道不至于整条失效；但必须带点号比较，
 * 否则 `evil-aliyuncs.com` 这种仿冒域会被 endWith 放进来。
 */
const MINERU_CLOUD_ZIP_HOST_SUFFIXES = ['openxlab.org.cn', 'aliyuncs.com'];

/** 申请上传地址应当很快返回；60s 已覆盖弱网下的 TLS 握手 */
const MINERU_CLOUD_SUBMIT_TIMEOUT_MS = 60_000;

/** 状态查询是轻量 GET，不该等太久，否则轮询请求会互相堆叠 */
const MINERU_CLOUD_STATUS_TIMEOUT_MS = 30_000;

/** 上传原文件与下载结果 zip 都可能几十上百 MB，按分钟计 */
const MINERU_CLOUD_TRANSFER_TIMEOUT_MS = 300_000;

/** 状态响应体上限：正常只有几 KB，1MB 已很宽松 */
const MINERU_CLOUD_MAX_STATUS_BYTES = 1024 * 1024;

/*
 * 解压的三道上限。
 *
 * 这不是防自己人：zip 来自云端，也可能被替换（虽然走 https）。几百 KB
 * 的压缩包解出几十 GB 是经典压缩炸弹，主进程被撑爆就是整个应用不可用，
 * 所以按「条目数 / 单条 / 总量」三层拦，任何一层超了直接中止。
 */
const MINERU_CLOUD_MAX_ENTRIES = 2000;
const MINERU_CLOUD_MAX_ENTRY_BYTES = 300 * 1024 * 1024;
const MINERU_CLOUD_MAX_TOTAL_BYTES = 1536 * 1024 * 1024;

/** 页面能直接显示的图片类型（MinerU 结果里的插图基本都是 jpg / png） */
const MINERU_CLOUD_IMAGE_MIME = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.bmp': 'image/bmp', '.gif': 'image/gif' };

/**
 * 把 token 从任意文本里抹掉。
 *
 * 为什么不用正则 replace：token 是外部输入，可能带正则元字符，拼进
 * RegExp 会导致要么替换不到、要么抛异常；而这段代码恰恰在错误路径上，
 * 再抛一次异常就等于把本来的错误盖掉。split / join 没有这个问题，
 * 也不依赖 token 的形状。
 *
 * @param {string} text
 * @param {string} token
 * @returns {string}
 */
function redactMineruToken(text, token) {
  const source = typeof text === 'string' ? text : String(text ?? '');
  const secret = typeof token === 'string' ? token.trim() : '';
  if (!secret) return source;
  return source.split(secret).join('***');
}

/**
 * 判断一个存储地址能不能被请求（下载 zip 与 PUT 原文件共用）。
 *
 * 规则只有三条：必须 https、不能是内网、主机后缀必须在白名单里。
 * 回环地址这里**不给例外** —— 本地没有「MinerU 存储」这种东西，
 * 留例外只是多一条被利用的路。
 *
 * @param {string} url
 * @returns {{ ok: true } | { ok: false, kind: string, message: string }}
 */
function checkMineruCloudZipUrl(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return { ok: false, kind: 'invalid-url', message: '存储地址不是合法的 URL' };
  }

  if (parsed.protocol !== 'https:') {
    return { ok: false, kind: 'invalid-url', message: '存储地址必须用 https' };
  }

  if (isPrivateHost(parsed.hostname)) {
    return { ok: false, kind: 'forbidden-host', message: '不允许访问内网地址' };
  }

  const host = parsed.hostname.toLowerCase();
  const allowed = MINERU_CLOUD_ZIP_HOST_SUFFIXES.some(
    (suffix) => host === suffix || host.endsWith(`.${suffix}`),
  );
  if (!allowed) {
    return {
      ok: false,
      kind: 'forbidden-host',
      message: `只允许从 MinerU 的存储域下载（收到 ${host}）`,
    };
  }

  return { ok: true };
}

/**
 * 把一个 zip entry 名解析成解压目录里的绝对路径，并挡住 zip-slip。
 *
 * 为什么必须挡：entry 名完全由压缩包内容决定（云端产物，也可能被替换）。
 * 一个叫 `../../../../AppData/Roaming/...` 的 entry 能让解压写出目录外，
 * 覆盖配置文件甚至可执行文件 —— 这是 zip 解压最经典的漏洞。
 *
 * 拒绝得比「规范」更宽：反斜杠、盘符、开头的斜杠都直接算越界。
 * zip 规范里路径分隔符只有 `/`，出现这些写法说明这个包是构造过的，
 * 不值得去猜它「本意」是什么。
 *
 * @param {string} rootDir 解压根目录（绝对路径）
 * @param {string} entryName 压缩包里的条目名
 * @returns {{ ok: true, target: string } | { ok: false, kind: string, message: string }}
 */
function safeEntryPath(rootDir, entryName) {
  const root = path.resolve(rootDir);
  const name = typeof entryName === 'string' ? entryName : '';

  if (!name || name.includes('\u0000')) {
    return { ok: false, kind: 'forbidden-path', message: '压缩包里有空文件名' };
  }
  if (name.includes('\\') || name.includes(':') || name.startsWith('/')) {
    return { ok: false, kind: 'forbidden-path', message: `压缩包里有可疑路径（${name}）` };
  }
  // 任何位置的 `..` 都拒，而不是只拒路径段等于 `..`：
  // `a/..b/c` 这种写法在 Windows 上同样可能被解析成上级目录
  if (name.includes('..')) {
    return { ok: false, kind: 'forbidden-path', message: `压缩包里有越界路径（${name}）` };
  }

  const target = path.resolve(root, name);
  if (target !== root && !target.startsWith(root + path.sep)) {
    return { ok: false, kind: 'forbidden-path', message: `压缩包里有越界路径（${name}）` };
  }

  return { ok: true, target };
}

/**
 * 读响应正文，超过上限就中断。
 *
 * 为什么不直接 `response.text()`：那会先把整个正文读进内存再判断，
 * 一个坏端点（或伪造的状态响应）就能把主进程撑爆。
 * 返回 null 表示超限，由调用方转成 too-large。
 *
 * @param {Response} response
 * @param {number} maxBytes
 * @returns {Promise<string | null>}
 */
async function readCloudResponseText(response, maxBytes) {
  const reader = response.body?.getReader();
  if (!reader) return '';
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString('utf8');
}

/**
 * 把网络层异常转成统一形状。
 *
 * 为什么单独抽：三个请求的失败处理必须一致，而且错误文本要过 redact ——
 * fetch 抛出的 message 里可能带完整 URL（预签名地址本身含凭据），
 * 原样交给渲染进程就等于把凭据写进了界面与日志。
 *
 * @param {unknown} err
 * @param {string} token
 * @param {string} fallbackMessage
 */
function mineruCloudNetworkError(err, token, fallbackMessage) {
  if (err && err.name === 'TimeoutError') {
    return { ok: false, kind: 'timeout', message: '云端请求超时' };
  }
  const raw = err instanceof Error ? err.message : String(err);
  return {
    ok: false,
    kind: 'network',
    message: redactMineruToken(`${fallbackMessage}（${raw.slice(0, 160)}）`, token),
  };
}

/**
 * 申请上传地址的完整 URL。
 *
 * 抽成函数只是为了让验收脚本能断言「这个地址完全由主进程拼」——
 * 渲染进程传不进任何 URL 片段。
 */
function mineruCloudSubmitUrl() {
  return `${MINERU_CLOUD_API_ORIGIN}/file-urls/batch`;
}

/**
 * 状态查询的完整 URL。
 *
 * batchId 由调用方先按形状校验（只有字母数字与连字符），所以这里不做
 * 转义 —— 校验本身就是「不让渲染进程拼路径」那道闸。
 */
function mineruCloudStatusUrl(batchId) {
  return `${MINERU_CLOUD_API_ORIGIN}/extract-results/batch/${batchId}`;
}

/**
 * 申请上传地址并把原文件 PUT 上去。
 *
 * 返回里的 raw 是申请接口的**响应正文原文**，batch_id 由渲染进程解析 ——
 * 主进程只取 `data.file_urls[0]` 这一个字段。这样云端返回结构变化时，
 * 只需要改渲染进程那一份解析。
 *
 * 支持按页范围解析：给了 `pageRanges`（"5-7"、"1-2,5" 这种）就带进
 * `files[0].page_ranges`，云端只解析这几页，返回的 page_idx 是**相对本段**的
 * 0..n-1 —— 所以页号偏移只能由渲染进程按它自己提交的范围还原。
 *
 * @param {{ bytes?: ArrayBuffer | ArrayBufferView, filename?: string, dataId?: string, token?: string, pageRanges?: string }} payload
 */
async function mineruCloudSubmit(payload) {
  const body = payload && typeof payload === 'object' ? payload : {};
  const token = typeof body.token === 'string' ? body.token.trim() : '';
  const filename = typeof body.filename === 'string' ? body.filename.trim() : '';
  const dataId = typeof body.dataId === 'string' ? body.dataId.trim() : '';
  const rawPageRanges = body.pageRanges;

  const input = body.bytes;
  const bytes = input instanceof ArrayBuffer
    ? Buffer.from(input)
    : ArrayBuffer.isView(input)
      ? Buffer.from(input.buffer, input.byteOffset, input.byteLength)
      : null;

  if (!token) {
    return { ok: false, kind: 'invalid-request', message: '缺少 MinerU token' };
  }
  if (!filename || filename.length > 200 || !/^[^\u0000-\u001f\\/:*?"<>|]+$/.test(filename)) {
    return { ok: false, kind: 'invalid-request', message: '文件名不合法' };
  }
  // data_id 由渲染进程生成，形状固定成 uuid 那种；它只进请求体、不落盘
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(dataId)) {
    return { ok: false, kind: 'invalid-request', message: 'data_id 不合法' };
  }
  /*
   * 页范围形状由云端决定："5-7"、"3"、"1-2,5" 都收，别的会被云端拒掉、
   * 而报错又不说是哪个字段 —— 不如在这里先挡一次。
   * 长度上限 200 是给「很多段乱跳」留的余量：正常分片不会超过几十个字符。
   */
  let pageRanges = '';
  if (rawPageRanges !== undefined && rawPageRanges !== null) {
    const candidate = typeof rawPageRanges === 'string' ? rawPageRanges.trim() : '';
    if (candidate.length > 200 || !/^\d+(-\d+)?(,\d+(-\d+)?)*$/.test(candidate)) {
      return { ok: false, kind: 'invalid-request', message: 'page_ranges 格式不对' };
    }
    pageRanges = candidate;
  }
  if (!bytes || bytes.byteLength === 0) {
    return { ok: false, kind: 'invalid-request', message: '没有拿到文件字节' };
  }

  const apiUrl = mineruCloudSubmitUrl();

  /*
   * 请求体按实测的固定形状拼：is_ocr 让云端走 OCR，model_version=vlm
   * 是唯一实测能跑通的模型（pipeline 版返回的结构不同），language=ch
   * 与产品的中文场景一致。
   *
   * page_ranges 只在真的给了范围时才出现：带一个空串云端会当成坏输入，
   * 而不带这个键就是「解析整篇」—— 两种语义不能混。
   */
  const fileEntry = { name: filename, data_id: dataId, is_ocr: true };
  if (pageRanges) fileEntry.page_ranges = pageRanges;

  const requestBody = JSON.stringify({
    files: [fileEntry],
    model_version: 'vlm',
    language: 'ch',
  });

  let response;
  try {
    response = await fetch(apiUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: requestBody,
      signal: AbortSignal.timeout(MINERU_CLOUD_SUBMIT_TIMEOUT_MS),
      redirect: 'error',
    });
  } catch (err) {
    return mineruCloudNetworkError(err, token, '申请上传地址失败');
  }

  const raw = await readCloudResponseText(response, MINERU_CLOUD_MAX_STATUS_BYTES);
  if (raw === null) {
    return { ok: false, kind: 'too-large', message: '申请上传地址的响应过大，已中断' };
  }
  if (!response.ok) {
    return {
      ok: false,
      kind: 'http-error',
      httpStatus: response.status,
      message: `MinerU 返回 HTTP ${response.status}`,
      raw,
    };
  }

  // 只取预签名地址这一个字段；其余（batch_id、code）都留给渲染进程
  let fileUrl = '';
  try {
    const parsed = JSON.parse(raw);
    const list = parsed && parsed.data && parsed.data.file_urls;
    if (Array.isArray(list) && typeof list[0] === 'string') fileUrl = list[0];
  } catch {
    /* 不是 JSON，下面统一按 bad-response 处理 */
  }
  if (!fileUrl) {
    return { ok: false, kind: 'bad-response', message: '云端没有返回上传地址' };
  }

  const putTarget = checkMineruCloudZipUrl(fileUrl);
  if (!putTarget.ok) {
    return {
      ok: false,
      kind: 'bad-response',
      message: '云端返回的上传地址不在允许的存储域',
    };
  }

  let putResponse;
  try {
    putResponse = await fetch(fileUrl, {
      method: 'PUT',
      /*
       * 故意不设 Content-Type。
       *
       * 实测：这个预签名 URL 把 Content-Type 签进去了，带一个不一致的值
       * OSS 会直接 403（fetch 对 Buffer 默认不设 Content-Type，正好）。
       */
      body: bytes,
      signal: AbortSignal.timeout(MINERU_CLOUD_TRANSFER_TIMEOUT_MS),
      redirect: 'error',
    });
  } catch (err) {
    return mineruCloudNetworkError(err, token, '上传文件失败');
  }

  // 上传响应体没有信息量，读掉以释放连接
  await putResponse.arrayBuffer().catch(() => {});

  if (!putResponse.ok) {
    return {
      ok: false,
      kind: 'put-failed',
      putStatus: putResponse.status,
      message: `上传文件失败（HTTP ${putResponse.status}）`,
    };
  }

  return { ok: true, raw, putStatus: putResponse.status };
}

/**
 * 查一次批次状态。
 *
 * 只把 httpStatus 与正文原样交回；state / err_msg / full_zip_url 都在正文里，
 * 由渲染进程解析（理由见本节开头「返回值的分工」）。
 *
 * @param {{ batchId?: string, token?: string }} payload
 */
async function mineruCloudStatus(payload) {
  const body = payload && typeof payload === 'object' ? payload : {};
  const batchId = typeof body.batchId === 'string' ? body.batchId.trim() : '';
  const token = typeof body.token === 'string' ? body.token.trim() : '';

  // 形状校验不是为了好看：batchId 会被拼进 URL 路径，
  // 不校验就等于让渲染进程决定请求哪个接口
  if (!/^[A-Za-z0-9-]{8,64}$/.test(batchId)) {
    return { ok: false, kind: 'invalid-batch', message: '批次 id 不合法' };
  }
  if (!token) {
    return { ok: false, kind: 'invalid-request', message: '缺少 MinerU token' };
  }

  const apiUrl = mineruCloudStatusUrl(batchId);

  let response;
  try {
    response = await fetch(apiUrl, {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(MINERU_CLOUD_STATUS_TIMEOUT_MS),
      redirect: 'error',
    });
  } catch (err) {
    return mineruCloudNetworkError(err, token, '查询解析状态失败');
  }

  const raw = await readCloudResponseText(response, MINERU_CLOUD_MAX_STATUS_BYTES);
  if (raw === null) {
    return { ok: false, kind: 'too-large', message: '状态响应超过 1MB，已中断' };
  }

  /*
   * 即使 HTTP !ok 也返回 ok:true：4xx 的正文里通常带着云端的 code / msg
   * （例如 token 无效），那是渲染进程判断「该重试还是该换 token」的依据。
   * 只有网络层失败才算 ok:false。
   */
  return { ok: true, httpStatus: response.status, raw };
}

/**
 * 流式解压结果 zip。
 *
 * ## 为什么自己解析中央目录
 *
 * jszip 的便利接口要求把整个 zip 读成 Buffer。结果 zip 实测可以到 200MB
 * 以上，读进主进程内存再解压等于内存翻倍；而 jszip 的流式接口只支持
 * nodebuffer 输入，绕不开「先读全量」这一步。
 *
 * ## 为什么按 entry 逐个流式解压
 *
 * zip 的每个 entry 都是独立的 deflate 流，从中央目录拿到
 * `本地头偏移 + 压缩后长度` 就能定位。于是可以「一个条目一个读写流」，
 * 任何时刻内存里只有几十 KB 的块 —— 压缩炸弹也被三层上限挡住。
 *
 * 目录条目（以 / 结尾）、加密条目、不支持的压缩方法都跳过并记名字，
 * 不让一个奇怪条目毁掉整次解析。
 *
 * @param {string} zipPath
 * @param {string} outDir
 */
async function extractCloudZip(zipPath, outDir) {
  const fd = fs.openSync(zipPath, 'r');
  try {
    const fileSize = fs.fstatSync(fd).size;

    /*
     * EOCD 在文件末尾，后面可能跟着最多 64KB 的注释，所以要在这个窗口里
     * 从后往前找签名 0x06054b50（PK\x05\x06）。
     */
    const tailLength = Math.min(fileSize, 65_557);
    const tail = Buffer.alloc(tailLength);
    fs.readSync(fd, tail, 0, tailLength, fileSize - tailLength);

    let eocd = -1;
    for (let i = tail.length - 22; i >= 0; i--) {
      if (tail.readUInt32LE(i) === 0x06054b50) {
        eocd = i;
        break;
      }
    }
    if (eocd < 0) {
      return { ok: false, kind: 'bad-zip', message: '结果包结构不完整（找不到中央目录）' };
    }

    const totalEntries = tail.readUInt16LE(eocd + 10);
    const cdSize = tail.readUInt32LE(eocd + 12);
    const cdOffset = tail.readUInt32LE(eocd + 16);

    /*
     * ZIP64 的这三个字段会写成 0xFFFF / 0xFFFFFFFF 占位。MinerU 的结果包
     * 不到这个量级，遇到就说明包被换过，直接拒绝比猜着解析安全。
     */
    if (
      totalEntries === 0xffff ||
      cdSize === 0xffffffff ||
      cdOffset === 0xffffffff
    ) {
      return { ok: false, kind: 'bad-zip', message: '不支持 ZIP64 结果包' };
    }
    if (totalEntries > MINERU_CLOUD_MAX_ENTRIES) {
      return {
        ok: false,
        kind: 'too-large',
        message: `结果包条目数超过 ${MINERU_CLOUD_MAX_ENTRIES}，已中止`,
      };
    }
    if (cdOffset + cdSize > fileSize) {
      return { ok: false, kind: 'bad-zip', message: '结果包中央目录越界' };
    }

    const cd = Buffer.alloc(cdSize);
    fs.readSync(fd, cd, 0, cdSize, cdOffset);

    // 重下同一个批次时先清空，避免旧文件混进 images / contentList
    fs.rmSync(outDir, { recursive: true, force: true });
    fs.mkdirSync(outDir, { recursive: true });

    const skipped = [];
    let extracted = 0;
    let totalUncompressed = 0;
    let pointer = 0;

    while (pointer + 46 <= cd.length) {
      if (cd.readUInt32LE(pointer) !== 0x02014b50) break;

      const flags = cd.readUInt16LE(pointer + 8);
      const method = cd.readUInt16LE(pointer + 10);
      const compressedSize = cd.readUInt32LE(pointer + 20);
      const uncompressedSize = cd.readUInt32LE(pointer + 24);
      const nameLength = cd.readUInt16LE(pointer + 28);
      const extraLength = cd.readUInt16LE(pointer + 30);
      const commentLength = cd.readUInt16LE(pointer + 32);
      const localOffset = cd.readUInt32LE(pointer + 42);
      const entryName = cd
        .subarray(pointer + 46, pointer + 46 + nameLength)
        .toString('utf8');

      pointer += 46 + nameLength + extraLength + commentLength;

      // 目录条目本身不需要落盘
      if (!entryName || entryName.endsWith('/')) continue;

      // 加密条目（bit 0）解不开；不认识的压缩方法同理
      if (flags & 0x1) {
        skipped.push(entryName);
        continue;
      }
      if (method !== 0 && method !== 8) {
        skipped.push(entryName);
        continue;
      }

      const target = safeEntryPath(outDir, entryName);
      if (!target.ok) {
        skipped.push(entryName);
        continue;
      }

      if (uncompressedSize > MINERU_CLOUD_MAX_ENTRY_BYTES) {
        return {
          ok: false,
          kind: 'too-large',
          message: `结果包里的单个文件超过 300MB（${entryName}），已中止`,
        };
      }
      /*
       * 中央目录里的 uncompressedSize 也是压缩包提供的数字，不能全信，
       * 但这里先用它做快速拒绝；真正的上限由解压流里的计数器兜底。
       */
      totalUncompressed += uncompressedSize;
      if (totalUncompressed > MINERU_CLOUD_MAX_TOTAL_BYTES) {
        return {
          ok: false,
          kind: 'too-large',
          message: '结果包解压后总量超过 1.5GB，已中止',
        };
      }

      /*
       * 数据起点必须按**本地头**算：本地头的扩展字段长度可以和中央目录
       * 不一致，直接用中央目录的 46 字节偏移会读错位置。
       */
      const localHeader = Buffer.alloc(30);
      const headerRead = fs.readSync(fd, localHeader, 0, 30, localOffset);
      if (headerRead < 30 || localHeader.readUInt32LE(0) !== 0x04034b50) {
        skipped.push(entryName);
        continue;
      }
      const localNameLength = localHeader.readUInt16LE(26);
      const localExtraLength = localHeader.readUInt16LE(28);
      const dataStart = localOffset + 30 + localNameLength + localExtraLength;

      fs.mkdirSync(path.dirname(target.target), { recursive: true });

      if (compressedSize === 0) {
        fs.writeFileSync(target.target, Buffer.alloc(0));
        extracted += 1;
        continue;
      }

      const source = fs.createReadStream(zipPath, {
        start: dataStart,
        end: dataStart + compressedSize - 1,
      });

      let written = 0;
      let oversize = false;
      const guard = new Transform({
        transform(chunk, _encoding, callback) {
          written += chunk.length;
          if (written > MINERU_CLOUD_MAX_ENTRY_BYTES) {
            oversize = true;
            callback(new Error('entry-too-large'));
            return;
          }
          callback(null, chunk);
        },
      });

      const stages = method === 8
        ? [source, zlib.createInflateRaw(), guard, fs.createWriteStream(target.target)]
        : [source, guard, fs.createWriteStream(target.target)];

      try {
        await pipeline(...stages);
        extracted += 1;
      } catch {
        // 解坏一个条目只丢这一个；把半截文件删掉，避免被当成完整产物读
        try {
          fs.rmSync(target.target, { force: true });
        } catch {
          /* 删不掉就算了，下次重下会整目录清空 */
        }
        if (oversize) {
          return {
            ok: false,
            kind: 'too-large',
            message: `结果包里的单个文件解压后超过 300MB（${entryName}），已中止`,
          };
        }
        skipped.push(entryName);
      }
    }

    return { ok: true, entries: extracted, skipped };
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * 列出解压目录里的所有文件（绝对路径）。
 *
 * 为什么不按固定文件名去 readFileSync：云端产物的目录结构随版本变过，
 * 「先枚举再按规则挑」比「猜路径」稳；也顺带让 zip-slip 之后的实际落盘
 * 位置成为唯一事实来源。
 *
 * @param {string} rootDir
 * @returns {string[]}
 */
function walkExtractedFiles(rootDir) {
  const root = path.resolve(rootDir);
  const out = [];

  const walk = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (entry.isFile()) out.push(full);
    }
  };

  walk(root);
  return out;
}

/**
 * 收集 extracted/images 下的插图。
 *
 * 只认 images/ 这一层：MinerU 把正文图固定放这里，别处（如模型输出）
 * 也有图片文件，混进来只会让渲染进程多读无用的字节。
 *
 * @param {string} rootDir
 */
function listExtractedImages(rootDir) {
  const root = path.resolve(rootDir);
  const out = [];

  for (const full of walkExtractedFiles(root)) {
    const rel = path.relative(root, full);
    const segments = rel.split(path.sep);
    if (segments[0] !== 'images') continue;
    const mimeType = MINERU_CLOUD_IMAGE_MIME[path.extname(full).toLowerCase()];
    if (!mimeType) continue;
    let size = 0;
    try {
      size = fs.statSync(full).size;
    } catch {
      continue;
    }
    // name 用相对路径（images/xxx.jpg）：页面要把它回传给取图通道
    out.push({ name: segments.join('/'), path: full, size });
  }

  return out;
}

/**
 * 下载结果 zip 并解压。
 *
 * ## 为什么落盘前不读进内存
 *
 * 结果 zip 实测可到 200MB 以上，readFile 到 Buffer 会让主进程内存峰值
 * 直接翻倍；这里用 pipeline 把响应流写进文件，任何时刻只有一块在内存里。
 *
 * ## 目录名怎么来
 *
 * 优先用渲染进程从状态响应里拿到的 batchId（形状已校验，且它比 zip 文件名
 * 更能对应一次解析）；没有就从 zip 文件名推一个，并只保留
 * `[A-Za-z0-9_-]` —— URL 里的内容绝不直接拼进路径。
 *
 * @param {{ zipUrl?: string, token?: string, batchId?: string }} payload
 * @param {{ rootDir?: string }} [options] 仅给验收脚本用；IPC 不传
 */
async function mineruCloudDownload(payload, options) {
  const body = payload && typeof payload === 'object' ? payload : {};
  const zipUrl = typeof body.zipUrl === 'string' ? body.zipUrl : '';
  const token = typeof body.token === 'string' ? body.token : '';
  const rawBatchId = typeof body.batchId === 'string' ? body.batchId.trim() : '';

  const target = checkMineruCloudZipUrl(zipUrl);
  if (!target.ok) return target;

  /*
   * rootDir 只由主进程决定（或验收脚本注入）。handler 不会把渲染进程
   * 传的 rootDir 透传进来 —— 那等于让页面指定写盘位置。
   */
  const rootDir = options && typeof options.rootDir === 'string' && options.rootDir
    ? options.rootDir
    : path.join(app.getPath('userData'), 'mineru-cloud');

  let dirName = /^[A-Za-z0-9-]{8,64}$/.test(rawBatchId) ? rawBatchId : '';
  if (!dirName) {
    const base = path.basename(new URL(zipUrl).pathname).replace(/\.zip$/i, '');
    dirName = base.replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 64) || 'result';
  }

  const jobDir = path.join(rootDir, dirName);
  const zipPath = path.join(jobDir, 'zip', 'result.zip');
  const outDir = path.join(jobDir, 'extracted');
  fs.mkdirSync(path.dirname(zipPath), { recursive: true });

  let response;
  try {
    response = await fetch(zipUrl, {
      method: 'GET',
      /*
       * 不带 Authorization：这是预签名地址，签名与过期时间都在 query 里，
       * 额外塞一个鉴权头反而可能让 OSS 认为签名不一致（实测下载不需要 token）。
       */
      signal: AbortSignal.timeout(MINERU_CLOUD_TRANSFER_TIMEOUT_MS),
      redirect: 'error',
    });
  } catch (err) {
    return mineruCloudNetworkError(err, token, '下载结果失败');
  }

  if (!response.ok) {
    return {
      ok: false,
      kind: 'http-error',
      httpStatus: response.status,
      message: `下载结果失败（HTTP ${response.status}）`,
    };
  }
  if (!response.body) {
    return { ok: false, kind: 'bad-response', message: '下载结果没有正文' };
  }

  let received = 0;
  const guard = new Transform({
    transform(chunk, _encoding, callback) {
      received += chunk.length;
      if (received > MINERU_CLOUD_MAX_TOTAL_BYTES) {
        callback(new Error('zip-too-large'));
        return;
      }
      callback(null, chunk);
    },
  });

  try {
    await pipeline(Readable.fromWeb(response.body), guard, fs.createWriteStream(zipPath));
  } catch (err) {
    try {
      fs.rmSync(zipPath, { force: true });
    } catch {
      /* 半截文件删不掉就留着，下次重下会覆盖 */
    }
    if (err instanceof Error && err.message === 'zip-too-large') {
      return { ok: false, kind: 'too-large', message: '结果压缩包超过 1.5GB，已中断' };
    }
    return mineruCloudNetworkError(err, token, '保存结果失败');
  }

  const extracted = await extractCloudZip(zipPath, outDir);
  if (!extracted.ok) return extracted;

  const contentList = [];
  for (const full of walkExtractedFiles(outDir)) {
    if (!path.basename(full).endsWith('_content_list.json')) continue;
    try {
      contentList.push({ name: path.basename(full), text: fs.readFileSync(full, 'utf8') });
    } catch {
      /* 读不到就当没有；正文缺失会由渲染进程报「解析结果为空」 */
    }
  }

  return {
    ok: true,
    dir: outDir,
    contentList,
    images: listExtractedImages(outDir),
    entries: extracted.entries,
    skipped: extracted.skipped,
  };
}

/**
 * 读一张云端解析的插图，转成 data URI。
 *
 * ## 为什么还要再校验一次路径
 *
 * dir 与 name 都来自渲染进程。只校验「name 落在 dir 里」是不够的：
 * dir 本身也可以是 `C:\\Users\\...`，那就成了一条读任意文件的通道。
 * 所以 dir 必须先落在 mineru-cloud 根目录内，name 再过 safeEntryPath。
 *
 * ## 为什么返回 data URI
 *
 * 渲染进程没有 fs 权限，file:// 读 userData 又会被 CSP 拦；
 * data URI 是唯一不需要放宽任何边界的做法（与本机 mineru-figure 一致）。
 *
 * @param {{ dir?: string, name?: string }} payload
 * @param {{ rootDir?: string }} [options] 仅给验收脚本用；IPC 不传
 */
function readCloudFigure(payload, options) {
  const body = payload && typeof payload === 'object' ? payload : {};
  const dir = typeof body.dir === 'string' ? body.dir : '';
  const name = typeof body.name === 'string' ? body.name : '';

  if (!dir || !name) {
    return { ok: false, kind: 'invalid-request', message: '缺少图片目录或文件名' };
  }

  const cloudRoot = options && typeof options.rootDir === 'string' && options.rootDir
    ? path.resolve(options.rootDir)
    : path.resolve(app.getPath('userData'), 'mineru-cloud');
  const jobDir = path.resolve(dir);
  if (jobDir !== cloudRoot && !jobDir.startsWith(cloudRoot + path.sep)) {
    return { ok: false, kind: 'forbidden-path', message: '只允许读取云端解析目录里的图片' };
  }

  const inside = safeEntryPath(jobDir, name);
  if (!inside.ok) return inside;

  const mimeType = MINERU_CLOUD_IMAGE_MIME[path.extname(inside.target).toLowerCase()];
  if (!mimeType) {
    return { ok: false, kind: 'unsupported-image', message: '这不是可显示的图片格式' };
  }

  let data;
  try {
    data = fs.readFileSync(inside.target);
  } catch {
    return { ok: false, kind: 'not-found', message: '图片不存在（解析缓存可能已被清理）' };
  }

  return {
    ok: true,
    dataUri: `data:${mimeType};base64,${data.toString('base64')}`,
    mimeType,
    byteSize: data.length,
  };
}

/**
 * 注册云端解析的两条 IPC。
 *
 * handler 只做分派与兜底：参数校验在各自的顶层函数里做，这样验收脚本
 * 直接调用那些函数时走的是同一套校验，不存在「脚本测一份、线上跑另一份」。
 */
function registerMineruCloud() {
  ipcMain.handle('openleaner:mineru-cloud', async (_event, payload) => {
    const body = payload && typeof payload === 'object' ? payload : {};
    /*
     * 这里**不打印 payload**：里面有 token 与整份文件的字节。
     * 任何一条日志都可能被用户贴到 issue 里，token 就此泄露。
     */
    try {
      if (body.action === 'submit') return await mineruCloudSubmit(body);
      if (body.action === 'status') return await mineruCloudStatus(body);
      if (body.action === 'download') return await mineruCloudDownload(body);
      return { ok: false, kind: 'unknown-action', message: '未知的云端解析操作' };
    } catch (err) {
      // 异常不能穿过 IPC 边界：渲染进程拿到 rejected Promise 只能显示空错误，
      // 原始栈还会被 Electron 写进自己的日志
      const raw = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        kind: 'internal',
        message: `云端解析内部错误：${redactMineruToken(raw, body.token)}`,
      };
    }
  });

  ipcMain.handle('openleaner:mineru-cloud-figure', async (_event, payload) => {
    const body = payload && typeof payload === 'object' ? payload : {};
    try {
      return readCloudFigure(body);
    } catch (err) {
      const raw = err instanceof Error ? err.message : String(err);
      return { ok: false, kind: 'internal', message: `读取插图失败：${raw.slice(0, 160)}` };
    }
  });
}

// --------------------------------------------------------------------------
// 应用生命周期
// --------------------------------------------------------------------------

// 单实例锁：双击第二次不要开第二个窗口，直接聚焦已存在的那个。
// 学习软件的状态在 IndexedDB 里，多个实例同时写同一个 profile 容易互相踩。
const gotTheLock = app.requestSingleInstanceLock();

if (!gotTheLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  // 明确设置 AppUserModelId，Windows 任务栏图标与通知才能正确归组
  if (process.platform === 'win32') {
    app.setAppUserModelId('com.openleaner.app');
  }

  // 生产环境下禁用 Chromium 的某些自动化友好特性并不必要；
  // 但渲染进程的权限请求（摄像头/麦克风/通知）P0 用不到，一律拒绝。
  app.whenReady().then(() => {
    session.defaultSession.setPermissionRequestHandler((_wc, permission, callback) => {
      // P0 只需要剪贴板写入（复制引用文本时可能用到）
      const allowed = new Set(['clipboard-sanitized-write']);
      callback(allowed.has(permission));
    });

    buildMenu();
    registerChatProxy();
    registerSearchProxy();
    registerOpenExternal();
    registerMineru();
    registerMineruFigureIpc();
    registerMineruCloud();
    createWindow();

    // macOS：点 Dock 图标且没有窗口时重新开一个
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  app.on('window-all-closed', () => {
    // macOS 的惯例是关窗不退出，其它平台退出
    if (process.platform !== 'darwin') app.quit();
  });

  // 关闭前保存最后一次窗口状态（closed 事件里 win 还在，可以取 bounds）
  app.on('before-quit', () => {
    saveWindowState(mainWindow);
  });
}
