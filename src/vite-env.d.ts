/// <reference types="vite/client" />

/**
 * 全局类型补充。
 *
 * 1. CSS 导入：Vite 会把 .css 当作副作用模块，类型系统需要知道这一点，
 *    否则每个 `import './x.css'` 都会报「找不到模块」。
 * 2. Electron 预加载脚本暴露的接口声明（见 electron/preload.cjs）。
 */

declare module '*.css' {
  const content: string;
  export default content;
}

/** electron/preload.cjs 通过 contextBridge 暴露的最小接口 */
interface OpenLeanerBridge {
  /** 'win32' | 'darwin' | 'linux' */
  readonly platform: string;
  /** 恒为 true：能读到这个对象就说明在 Electron 壳里 */
  readonly isElectron: true;
  /**
   * 只暴露这三个版本号。
   * 完整 process.versions 故意不暴露 —— 精确的 Node/Chromium 版本
   * 会方便攻击者挑选已知漏洞。
   */
  readonly versions: {
    readonly app: string;
    readonly electron: string;
    readonly chrome: string;
  };
  /**
   * 模型 API 代理（仅桌面端）。
   *
   * 桌面端页面从 `file://` 加载，浏览器 CORS 会挡住大多数服务商；
   * 主进程发请求没有同源策略，所以由它转发。
   * 浏览器里没有这个方法，调用前必须判空 —— `createChatFetch()` 负责这件事。
   */
  readonly chat?: (request: {
    url: string;
    apiKey: string;
    body: string;
    timeoutMs?: number;
  }) => Promise<
    | { ok: true; status: number; text: string }
    | { ok: false; kind: string; message: string }
  >;

  /**
   * 本机 MinerU 转换（仅桌面端）。
   *
   * 浏览器里没有这个对象 —— 页面必须判空，并用「这台机器用不了 MinerU」
   * 的文案如实说明，而不是摆一个点了才报错的按钮。
   * 判空与降级集中在 `core/mineru/runner.ts` 的 getMinerURunner()。
   */
  readonly mineru?: {
    /** 主进程启动时探测的结果 */
    readonly available: boolean;
    readonly unavailableReason?: string;
    /** 取 File 在磁盘上的绝对路径；拿不到返回 null */
    pathOf: (file: File) => string | null;
    /** 登记「这份资料的原文件在哪」 */
    rememberPath: (sourceId: string, filePath: string) => Promise<boolean>;
    /** 按 sourceId 取回原文件路径；没登记或文件已不在返回 null */
    sourcePath: (sourceId: string) => Promise<string | null>;
    /**
     * 弹出系统文件选择框让用户指一次原文件。
     * 兜底：升级前导入的资料没有路径记录。用户取消返回 null。
     */
    pickSourceFile: (sourceId: string, title?: string) => Promise<string | null>;
    /**
     * 把库里的原始字节写成临时文件，返回绝对路径（2026-11-16）。
     *
     * 让 MinerU 不必依赖「导入时登记的磁盘路径」—— 那张表只在内存里，
     * 重启就空，而原件其实完整存在 IndexedDB 里。
     */
    materializeSourceFile: (
      sourceId: string,
      ext: string,
      bytes: Uint8Array,
    ) => Promise<{ ok: true; filePath: string; reused: boolean } | { ok: false; message: string }>;
    /** 跑一次转换 */
    run: (request: {
      filePath: string;
      exePath: string;
      outDir: string;
      tier?: string;
      /** 页范围（2026-11-11）：「all」或「3-15」。不传 = 整份 */
      pages?: string;
    }) => Promise<
      { ok: true; result: unknown } | { ok: false; message: string; trouble?: string }
    >;
    /** 订阅进度，返回取消订阅函数 */
    onProgress: (
      cb: (p: { phase: string; ratio: number | null; detail?: string | null; line?: string }) => void,
    ) => () => void;
    /**
     * 按 locator 取一张插图（2026-11-08）。
     *
     * 返回的 `dataUri` 可直接当 `<img src>` 用 —— 渲染进程没有 fs 权限，
     * 拿不到文件路径，只能走 data URI。
     *
     * ⚠️ locator 依赖 MinerU 自己的解析缓存，缓存被清就永久失效
     * （实测见 electron/mineru-figure.cjs 顶部）。所以必须在转换完成后
     * 立刻取，不能留到用户点开阅读器时。
     */
    readFigure: (locator: string) => Promise<
      | {
          ok: true;
          dataUri: string;
          mimeType: string;
          width: number;
          height: number;
          byteSize: number;
          /** 实际走的取图方式，如实记录便于排查 */
          via: 'http' | 'cli';
        }
      | { ok: false; error: string; trouble?: string }
    >;
  };

  /**
   * 云端 MinerU 解析（仅桌面端，2026-11-29）。
   *
   * 为什么要主进程：浏览器直连 mineru.net 会被 CORS 挡住，而且上传几百 MB
   * 的 PDF 需要流式落盘。浏览器里没有这个对象 —— 判空集中在
   * `core/mineru/cloud-client.ts` 的 `getMineruCloudTransport()`。
   *
   * 这里**只声明字段**：所有语义（状态归一、错误分类、脱敏、页数核对）
   * 都在 `src/core/mineru/cloud-client.ts`，主进程只做传输与安全边界。
   */
  readonly mineruCloud?: {
    readonly available: boolean;
    readonly unavailableReason?: string;
    /**
     * 建批次 + PUT 字节；返回 submit 响应原文，由渲染侧解析。
     *
     * `pageRanges`（2026-11-30）：分片解析的页范围，`"5-7"` / `"5"`；
     * 不传 = 整份（主进程不会在请求体里带 `page_ranges` 这个键）。
     * ⚠️ 别传空串：主进程把空串当格式错误，直接回 `invalid-request`，
     * 它**不是**「整份」的意思。
     */
    submit: (input: {
      bytes: ArrayBuffer;
      filename: string;
      dataId: string;
      token: string;
      pageRanges?: string;
    }) => Promise<
      | { ok: true; raw: string; putStatus: number }
      | { ok: false; kind: string; message: string; httpStatus?: number; raw?: string; putStatus?: number }
    >;
    /** 查一次进度；HTTP 非 2xx 也回 ok:true，由渲染侧判 */
    status: (input: { batchId: string; token: string }) => Promise<
      { ok: true; httpStatus: number; raw: string } | { ok: false; kind: string; message: string }
    >;
    /** 下载 zip 并解压；images[].name 是相对解压目录的路径 */
    download: (input: { zipUrl: string; token: string; batchId?: string }) => Promise<
      | {
          ok: true;
          dir: string;
          contentList: Array<{ name: string; text: string }>;
          images: Array<{ name: string; path: string; size: number }>;
          entries: number;
          skipped: string[];
        }
      | { ok: false; kind: string; message: string; httpStatus?: number; raw?: string }
    >;
    /** 取一张插图（dir 必须落在 userData/mineru-cloud 内） */
    readFigure: (input: { dir: string; name: string }) => Promise<
      | { ok: true; dataUri: string; mimeType: string; byteSize: number }
      | { ok: false; kind: string; message: string }
    >;
  };
}

interface Window {
  /**
   * 只在 Electron 中由 preload 注入；浏览器里为 undefined。
   * 因此使用时必须判空 —— detectEnv() 就是靠它判断运行环境的。
   */
  readonly openleaner?: OpenLeanerBridge;
}
