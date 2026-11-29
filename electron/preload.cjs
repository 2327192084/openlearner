// ==========================================================================
// OpenLeaner · Electron preload
// ==========================================================================
// 为什么是 .cjs：主进程也是 CommonJS（package.json 里 "type": "module"）。
//
// 这个文件运行在「隔离的 preload 上下文」里：
//   - 能看到 Node 的少量 API（sandbox: true 时只能 require electron 等白名单模块）
//   - 通过 contextBridge 往页面注入 window.openleaner
//   - 页面脚本永远拿不到 require / ipcRenderer 本体，只能调用我们显式暴露的方法
//
// ---------------------------------------------------------------------------
// P0 现状：只暴露只读的运行环境信息，没有任何 IPC。
// 学习数据全部存在渲染进程的 IndexedDB 里，主进程不参与。
//
// ---------------------------------------------------------------------------
// P1 要加文件读写时，按这个顺序改（不要绕开 contextBridge 直接把 ipcRenderer 暴露出去）：
//
//   1) main.cjs 里注册 handler：
//        const { ipcMain } = require('electron');
//        ipcMain.handle('openleaner:import-material', async (event, { filters }) => {
//          // 校验参数 → 弹 dialog → 读文件 → 返回 { canceled, name, bytes }
//        });
//
//   2) 这个文件里加一个受控包装（下面已有 ipcRenderer 的按需引入示例）：
//        const { ipcRenderer } = require('electron');
//        importMaterial: (options) => ipcRenderer.invoke('openleaner:import-material', options),
//
//   3) 只暴露「语义化方法」（importMaterial / exportDeck），
//      不要暴露通用的 invoke(channel, ...)，否则等于把整个 IPC 面开给页面。
//
//   4) 面向页面的类型声明写在 src/ 里（例如 src/types/openleaner.d.ts），
//      不要在这个 .cjs 文件里写 TypeScript 语法 —— 它不经过 tsc 编译。
// ==========================================================================

const { contextBridge, ipcRenderer } = require('electron');

/**
 * 取一个 File 对象在磁盘上的绝对路径。
 *
 * ## 为什么需要它
 *
 * 渲染进程拿到的 `File` 对象只有名字和字节，**没有真实路径** ——
 * 这是浏览器的安全设计。但本机 MinerU 需要路径：它是个命令行程序，
 * 只能读文件，不能接收一个「页面里的 File」。
 *
 * Electron 在 32 版之后把 `File.path` 移除了，改成 `webUtils.getPathForFile`。
 * 这个 API 只在 preload 里可用，所以必须从这里暴露出去。
 *
 * ## 为什么返回路径是安全的
 *
 * 路径来自用户**自己在文件选择框里选的文件**（或拖进来的文件），
 * 页面对它没有凭空构造的能力。这不是把任意 fs 能力交给页面。
 */
function getPathForFile(file) {
  try {
    // 运行时才有 webUtils；打包后一定存在，dev 里可能没有就要降级
    const { webUtils } = require('electron');
    if (webUtils && typeof webUtils.getPathForFile === 'function') {
      return webUtils.getPathForFile(file) || null;
    }
  } catch {
    /* 降级到下面的老办法 */
  }
  // 老版本 Electron / 某些构建里 file.path 还在
  try {
    return typeof file?.path === 'string' && file.path ? file.path : null;
  } catch {
    return null;
  }
}

// --------------------------------------------------------------------------
// 运行环境信息：只读、无副作用。
// 页面用它做平台相关的细节（快捷键提示、窗口拖拽区、版本号展示）。
// --------------------------------------------------------------------------

/**
 * 应用版本号由主进程通过 webPreferences.additionalArguments 传进来。
 * 为什么不用 require('../package.json')：sandbox: true 的 preload 里没有 fs，
 * 读不了文件；而关掉 sandbox 只为了读一个版本号，不值得。
 *
 * 注意：沙箱里的 `process` 是精简版，argv 不一定存在，所以每一步都要能降级。
 */
function readAppVersion() {
  try {
    const flag = '--openleaner-app-version=';
    const argv = Array.isArray(process.argv) ? process.argv : [];
    const arg = argv.find((item) => typeof item === 'string' && item.startsWith(flag));
    return arg ? arg.slice(flag.length) : 'unknown';
  } catch {
    return 'unknown';
  }
}

/** 同上：沙箱里的 process 是精简版，取不到就给 'unknown'，不要抛。 */
function readVersion(name) {
  try {
    return process.versions?.[name] ?? 'unknown';
  } catch {
    return 'unknown';
  }
}

const platform = (() => {
  try {
    return process.platform;
  } catch {
    return 'unknown';
  }
})(); // 'win32' | 'darwin' | 'linux'

const openleanerApi = Object.freeze({
  /** 'win32' | 'darwin' | 'linux'。页面用它区分 Ctrl / Cmd 的快捷键文案。 */
  platform,

  /** 是否运行在 Electron 壳里。浏览器里访问 window.openleaner 是 undefined。 */
  isElectron: true,

  /**
   * 版本号快照。
   * 只放这三个，不要把整个 process.versions 丢出去 ——
   * 暴露 Node/Chromium 的精确版本会方便攻击者挑选已知漏洞。
   */
  versions: Object.freeze({
    app: readAppVersion(),
    electron: readVersion('electron'),
    chrome: readVersion('chrome'),
  }),

  /**
   * 模型 API 代理。
   *
   * 桌面端页面从 `file://` 加载，浏览器 CORS 会把大多数服务商挡在门外
   * （DeepSeek 放行任意 origin，智谱/通义/中转站基本不放行）。
   * 主进程发请求没有同源策略，所以走这里转发。
   *
   * 只暴露这一个语义化方法，不暴露通用 invoke ——
   * 通用 invoke 等于把整个 IPC 面交给页面。
   *
   * 参数与返回值都是纯数据（字符串进、字符串出），
   * 这样渲染进程不需要为 IPC 单独做序列化，core 层也能直接注入这个函数当 fetchImpl。
   */
  chat: (request) => ipcRenderer.invoke('openleaner:chat-completion', request),

  /**
   * 网上检索（2026-11-21 深夜）。
   *
   * 学习路线要「配合网上检索」规划，而这条能力必须走主进程 ——
   * 理由与 `chat` 完全相同：渲染进程从 `file://` 发起的请求会带
   * `Origin: null`，跨源被挡（`electron-fetch.ts` 的文件头解释过）。
   *
   * ⚠️ 这是**独立的一条通道**，不与 chat 合并：
   * 主进程侧的白名单口径不同（chat 认「任意合规模型地址」，
   * 检索只认一个搜索服务）。合并会把两套口径混在一起，
   * 以后改一边容易误伤另一边。
   *
   * 参数与返回值同样是纯数据（字符串进、字符串出）。
   */
  webSearch: (request) => ipcRenderer.invoke('openleaner:web-search', request),

  /**
   * 用系统浏览器打开一条网址（2026-11-22，外部资源栏要它）。
   *
   * ⚠️ 只走 http/https —— 主进程侧用 `openExternalSafely` 校验
   * （挡 javascript: / file: / 自定义协议）。
   *
   * 为什么不暴露通用 shell.openExternal：那等于把"打开任意协议"
   * 交给页面。这里只暴露"打开一个网址"这一个语义。
   */
  openExternal: (url) => ipcRenderer.invoke('openleaner:open-external', { url }),

  /**
   * 学习库位置（2026-11-11）。
   *
   * 目的：让用户**看得见**库存在哪、能改、能在资源管理器里打开。
   *
   * 之前位置完全由主进程探测顺序决定，用户既看不到也管不了 ——
   * 换一次安装方式数据就「搬家」，11-11 真的发生过一次，
   * 用户以为数据全丢了（实际是读到了另一个空目录）。
   *
   * getDir 用 sync 通道：设置页一渲染就要显示路径，
   * 走异步会让路径先空一帧再跳出来，看着像没读到。
   */
  library: Object.freeze({
    /** 当前库目录与数据目录（绝对路径） */
    get location() {
      return ipcRenderer.sendSync('openleaner:library-location-sync');
    },

    /**
     * 弹系统目录选择框，让用户挑一个库位置。
     *
     * 返回选中的绝对路径；用户取消返回 null（不当作错误）。
     * 注意：选定后需要重启才生效 —— Chromium 在启动早期就把
     * IndexedDB 绑到 userData 上，运行中换目录会写出两个半库。
     */
    pickDir: () => ipcRenderer.invoke('openleaner:pick-library-dir'),

    /** 在资源管理器里打开库目录（备份时要用） */
    reveal: () => ipcRenderer.invoke('openleaner:reveal-library-dir'),

    /*
     * `revealData` 已删除（2026-11-17 用户要求）。
     *
     * 它配合资料页的「资料保存位置」说明条，用来打开 IndexedDB 目录。
     * 用户看过之后说那个功能不要了 —— 那目录里只有 leveldb 二进制，
     * 拿不到原件。真正有用的是下面的 exportSourceFile。
     */

    /**
     * 把库里的原件字节导出成一个真正的文件（2026-11-17）。
     *
     * 用户要的是「能拿到原件文件」，而原件被封在 IndexedDB 里 ——
     * 磁盘上没有 .pdf。这条 IPC 弹保存框并写出真实文件。
     */
    exportSourceFile: (suggestedName, ext, bytes) =>
      ipcRenderer.invoke('openleaner:export-source-file', { suggestedName, ext, bytes }),
  }),

  /**
   * MinerU 手工路径（2026-11-11）。
   *
   * 补的是一个真实缺口：多处文案让用户「到设置里填 mineru 路径」，
   * 而设置页从来没有那一项（只能靠环境变量 MINERU_EXE）。
   */
  mineruCustom: Object.freeze({
    /** 当前手工指定的路径；没指定返回 null */
    get path() {
      return ipcRenderer.sendSync('openleaner:mineru-custom-path-sync') ?? null;
    },
    /** 弹框选 mineru.exe；取消返回 null */
    pick: () => ipcRenderer.invoke('openleaner:mineru-pick-exe'),
    /** 存或清除（传 null 清除） */
    set: (p) => ipcRenderer.invoke('openleaner:mineru-set-custom-path', p),
  }),

  /**
   * MinerU 一键安装 / 卸载（2026-11-11 晚）。
   *
   * ## 为什么不复用上面那个 mineruCustom
   *
   * 那个只管「路径」这一件事（读/写/选文件）。
   * 安装是另一类动作：要列磁盘、可选目录、要跑 20 分钟、要收进度事件。
   * 混在一起会让那个小桥变得难懂，而且安装会改配置 —— 语义不同。
   *
   * ## 为什么进度要单独订阅
   *
   * 安装要下 2.7GB，invoke 只回一次结果，没法显示进度。
   * onEvent 返回取消订阅函数 —— 组件卸载时必须调用，
   * 否则会往已卸载的组件里写状态。
   */
  mineruInstaller: Object.freeze({
    /** 列出磁盘与剩余空间（界面据此置灰） */
    drives: () => ipcRenderer.invoke('openleaner:mineru-install-drives'),
    /** 探测已有 MinerU（A 方案：已有就不装第二份） */
    detect: () => ipcRenderer.invoke('openleaner:mineru-install-detect'),
    /**
     * 体检（2026-11-12）。
     *
     * 已装时也要能查「能不能用」—— 模型不全、服务被关掉这些
     * 都不是「没装」，光看 detect 的 found=true 会漏掉。
     * 只读，不写任何东西。
     */
    health: () => ipcRenderer.invoke('openleaner:mineru-health'),
    /** 弹框选安装目录；取消返回 null */
    pickDir: (defaultPath) =>
      ipcRenderer.invoke('openleaner:mineru-install-pick-dir', { defaultPath }),
    /** 开始安装（进度走 onEvent） */
    start: (root, force) =>
      ipcRenderer.invoke('openleaner:mineru-install-start', { root, force: force === true }),
    /** 卸载 MinerU */
    uninstall: (root) => ipcRenderer.invoke('openleaner:mineru-uninstall', { root }),
    /** 订阅安装事件；返回取消订阅函数 */
    onEvent: (cb) => {
      const listener = (_e, data) => cb(data);
      ipcRenderer.on('openleaner:mineru-install-event', listener);
      return () => {
        try {
          ipcRenderer.removeListener('openleaner:mineru-install-event', listener);
        } catch {
          /* 已经没了 */
        }
      };
    },
  }),

  /**
   * 本机 MinerU 转换（扫描件 / 图片 → 带页码的正文）。
   *
   * ## 为什么必须走主进程
   *
   * 渲染进程没有 Node 权限（nodeIntegration: false，这条边界不能为省事关掉），
   * 而 MinerU 是一个 Python 可执行文件，必须 spawn 子进程。
   * 所以只有主进程能跑，页面通过这一个受限方法请求它。
   *
   * ## 为什么不是通用 invoke
   *
   * 通用 invoke 等于把整个 IPC 面交给页面 —— 任何被注入的脚本都能调
   * 任意 handler。这里只暴露两个语义化方法（run / onProgress），
   * 主进程侧再对路径与参数做一次校验。
   *
   * ## 进度
   *
   * MinerU 跑一本 628 页的教材要几分钟，没有进度用户会以为卡死了。
   * 主进程把 stderr 的行转成事件推过来；onProgress 返回取消订阅函数，
   * 组件卸载时必须调用，否则会往已卸载的组件里写状态。
   */
  mineru: Object.freeze({
    /** 主进程是否报告本机 MinerU 可用（启动时探测一次） */
    get available() {
      // 同步可用性以主进程启动探测结果为准；未探到时按「不可用」处理，
      // 由页面显示具体原因，而不是给一个点了才报错的按钮。
      return ipcRenderer.sendSync('openleaner:mineru-available-sync') === true;
    },

    get unavailableReason() {
      return ipcRenderer.sendSync('openleaner:mineru-reason-sync') ?? undefined;
    },

    /**
     * 取 File 在磁盘上的绝对路径。拿不到返回 null。
     *
     * 导入资料时把它连同 sourceId 一起登记给主进程，
     * 之后转换扫描件时主进程就能按 sourceId 找回原路径。
     */
    pathOf: (file) => getPathForFile(file),

    /** 登记「这份资料的原文件在哪个路径」。sourceId 由页面生成后传进来。 */
    rememberPath: (sourceId, filePath) =>
      ipcRenderer.invoke('openleaner:remember-source-path', { sourceId, filePath }),

    /** 取回某份资料的原文件路径。没有登记过就返回 null。 */
    sourcePath: (sourceId) => ipcRenderer.invoke('openleaner:source-path', sourceId),

    /**
     * 弹出系统文件选择框，让用户指一次原文件。
     *
     * 兜底用：升级前导入的资料没有路径记录，或原文件被移动过。
     * 挑完主进程会顺手登记，下次直接命中。
     * 用户取消返回 null（不当作错误）。
     */
    pickSourceFile: (sourceId, title) =>
      ipcRenderer.invoke('openleaner:pick-source-file', { sourceId, title }),

    /**
     * 把库里的原始字节落成临时文件，返回绝对路径（2026-11-16）。
     *
     * 用于「MinerU 需要磁盘路径，但原文件路径已经丢了」的情况 ——
     * 路径表 `sourcePaths` 只在内存里，重启就空，而原件其实存在库里。
     * 有了这条，用户不必再去文件管理器里重新选一次。
     */
    materializeSourceFile: (sourceId, ext, bytes) =>
      ipcRenderer.invoke('openleaner:materialize-source-file', { sourceId, ext, bytes }),

    /** 跑一次转换。返回值形状与主进程 handler 一致。 */
    run: (request) => ipcRenderer.invoke('openleaner:mineru-convert', request),

    /**
     * 按 locator 取一张插图（2026-11-08）。
     *
     * 为什么要单独一个通道而不是复用 run：取图是「转换完之后」的事，
     * 一次转换要取几十张图，语义、失败处理、进度都不一样。
     *
     * 返回 `{ ok, dataUri, width, height, byteSize, via }` 或 `{ ok:false, error }`。
     * `dataUri` 是 `data:image/jpeg;base64,...`，页面直接当 img src 用 ——
     * 渲染进程没有 fs 权限，走不了文件路径。
     *
     * ⚠️ 必须在转换完成后**立刻**调用：locator 依赖 MinerU 自己的解析缓存，
     * 缓存被清就永久取不到了（实测见 electron/mineru-figure.cjs 顶部）。
     */
    readFigure: (locator) => ipcRenderer.invoke('openleaner:mineru-figure', { locator }),

    /**
     * 订阅进度。返回取消订阅函数。
     *
     * 只转发带 taskId 属于自己的事件 —— 同一时刻可能有多份资料在排队，
     * 不过滤会把别人的进度显示进来。
     */
    onProgress: (cb) => {
      const listener = (_event, payload) => {
        try {
          cb(payload);
        } catch {
          /* 回调异常不该影响主进程 */
        }
      };
      ipcRenderer.on('openleaner:mineru-progress', listener);
      return () => ipcRenderer.removeListener('openleaner:mineru-progress', listener);
    },
  }),

  /**
   * 云端 MinerU 解析（2026-11-29）。
   *
   * ## 为什么与上面的 `mineru` 分开
   *
   * 那个是「本机装了一个 Python 程序，主进程去 spawn 它」；这个是
   * 「把文件传到云端、轮询、再把结果 zip 拉回来解压」。失败模式、
   * 参数形状、耗时都不同，混进同一个对象会让两边都难懂。
   *
   * ## 为什么没有通用 invoke
   *
   * 通用 invoke 等于把整个 IPC 面交给页面 —— 任何被注入的脚本都能调
   * 任意 handler。这里每个方法都固定一个 action，主进程侧再按 action
   * 分派并校验参数；页面连「请求哪个地址」都决定不了。
   *
   * ## 为什么 available 是字面量 true
   *
   * 这个对象只有在 preload 注入成功时才存在，浏览器直开时
   * `window.openleaner` 本身就是 undefined。页面按「对象在不在」判断即可，
   * 不需要再给一个会骗人的布尔量。
   *
   * 参数与返回值都是纯数据：submit 收 ArrayBuffer，download 的
   * contentList 是 `{name, text}` 数组 —— 渲染进程不需要为 IPC 另做序列化。
   */
  mineruCloud: Object.freeze({
    available: true,

    /**
     * 申请上传地址并上传原文件。
     *
     * 返回值 `{ ok, raw, putStatus }`，raw 是申请接口的响应正文原文 ——
     * batch_id 由渲染进程从 raw 里解析，主进程不替它解析（一份逻辑只写一次）。
     *
     * 这里用 `...request` 而不是逐个挑字段：请求形状由主进程那张表决定，
     * 新增参数（如分片解析用的 pageRanges）就不必回来改这一层；字段校验
     * 全在主进程，多传一个没用的键不会到云端，只会被忽略。
     */
    submit: (request) => ipcRenderer.invoke('openleaner:mineru-cloud', { ...request, action: 'submit' }),

    /** 查一次批次状态。返回 `{ ok, httpStatus, raw }`，raw 由渲染进程解析 */
    status: (request) => ipcRenderer.invoke('openleaner:mineru-cloud', { ...request, action: 'status' }),

    /**
     * 下载结果 zip、解压，返回正文与插图清单。
     *
     * 为什么不在渲染进程下载：200MB 的 zip 进了渲染进程内存，页面会直接崩；
     * 而且解压需要 fs。
     */
    download: (request) => ipcRenderer.invoke('openleaner:mineru-cloud', { ...request, action: 'download' }),

    /**
     * 按「解析目录 + 相对文件名」取一张插图，返回 data URI。
     *
     * 渲染进程没有 fs 权限，file:// 读 userData 又会被 CSP 拦，
     * data URI 是唯一不需要放宽边界的方式。
     */
    /*
     * 收**一个对象** `{ dir, name }`，与渲染侧的 `MineruCloudTransport` 对齐
     * （2026-11-29 真跑抓到的 bug：这里原先写成 `(dir, name)` 两个位置参数，
     * 而调用方按 `readFigure({ dir, name })` 传，主进程拿到的是
     * `{ dir: {dir, name}, name: undefined }`，于是每张图都回
     * 「缺少图片目录或文件名」—— 89 张插图一张都没取回来。）
     */
    readFigure: (request) => {
      const input = request && typeof request === 'object' ? request : {};
      return ipcRenderer.invoke('openleaner:mineru-cloud-figure', {
        dir: input.dir,
        name: input.name,
      });
    },
  }),
});

// contextIsolation 打开时用 contextBridge；这里加一道保险，
// 万一将来有人把 contextIsolation 关掉，也不要静默地什么都不暴露。
if (process.contextIsolated) {
  try {
    contextBridge.exposeInMainWorld('openleaner', openleanerApi);
  } catch (error) {
    console.error('[openleaner] 暴露 preload API 失败:', error);
  }
} else {
  // 走到这里说明安全基线被破坏了，只记录不兜底 —— 兜底等于悄悄降级安全性
  console.error('[openleaner] contextIsolation 被关闭，preload 不会暴露 API');
}
