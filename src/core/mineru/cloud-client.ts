/**
 * 云端 MinerU 的协议层：**只认字，不碰网络**。
 *
 * ## 为什么单独一个文件
 *
 * 云端解析有三个端点（建批次 → PUT 上传 → 查进度 → 下 zip），
 * 每一步都有一堆「对方返回的形状」要判断。这些判断如果直接写进
 * 界面或主进程里，就只能靠「真发一次请求」来验证 —— 慢、要 Token、
 * 还会因为网络抖动红。
 *
 * 所以这里只放**纯函数**：给一段响应正文，返回结构化的结果或一个
 * 分类好的错误。单测直接喂字符串，一次跑完几十个用例，不联网。
 *
 * 网络那一侧在 `electron/main.cjs` 的 `mineruCloud*` 函数里：
 * 域白名单、超时、脱敏都在那边，因为那才是安全边界。
 *
 * ## 实测记录（2026-11-29，真实 Token）
 *
 * 方案文档里的字段是从官方文档整理来的，开工前按文档要求抓了一次真实响应：
 *
 * ```
 * POST /file-urls/batch
 * {"code":0,"msg":"ok","trace_id":"...","data":{"batch_id":"f4df...","file_urls":["https://mineru.oss-..."]}}
 *
 * GET /extract-results/batch/f4df...
 * {"code":0,"msg":"ok","trace_id":"...","data":{"batch_id":"f4df...","extract_result":[
 *   {"data_id":"probe-...","file_name":"scanned.pdf","state":"pending","err_msg":""}]}}
 * （5 秒后再查：state 变成 "done"，多出 "full_zip_url":"https://cdn-mineru.openxlab.org.cn/...zip"）
 * ```
 *
 * 三处与方案文档不一致，代码按实测写：
 *  1. **没有 `extract_progress` 字段**（pending 与 done 两次都没有）。
 *     进度只能显示「已提交 / 解析中」这种定性文案，不编造百分比。
 *  2. 那次没有出现过 `converting` —— 但字段是白名单枚举，照方案保留。
 *  3. done 的 zip 里**没有 `middle.json`**（vlm 模型不产），只有
 *     `*_content_list.json` 与 `full.md`。见 cloud-result.ts。
 *
 * 文档要求「对不上就在汇报里说明，不要硬编」—— 这几条差异都写进了
 * 测试与交付说明，不是悄悄绕过去。
 */

/**
 * 上游接口基址。主进程里也有一份（它自己拼 URL，不接受渲染进程给的地址），
 * 两处必须一致 —— `scripts/verify-mineru-cloud.cjs` 会比对。
 */
export const MINERU_CLOUD_API_BASE = 'https://mineru.net/api/v4';

/** 单文件上限 200MB。超过就不传 —— 传上去也会被官方拒，白等几分钟。 */
export const MINERU_MAX_FILE_SIZE = 200 * 1024 * 1024;

/** 页数上限 600 页。超过同样在提交前拦。 */
export const MINERU_MAX_PAGES = 600;

/** 前端轮询间隔。官方那边一次 OCR 要几十秒到几分钟，5 秒够用又不浪费。 */
export const MINERU_CLOUD_POLL_MS = 5000;

/**
 * 轮询的总时限：30 分钟。
 *
 * 超时不代表任务失败 —— 官方侧可能还在跑。所以文案要写「可稍后重试」，
 * 并保留 batchId，不能把记录删掉（否则用户永远找不回那次结果）。
 */
export const MINERU_CLOUD_TIMEOUT_MS = 30 * 60 * 1000;

/** 云端任务的状态。白名单，见 normalizeCloudState。 */
export type MineruCloudState = 'pending' | 'running' | 'converting' | 'done' | 'failed';

const CLOUD_STATES: readonly MineruCloudState[] = [
  'pending',
  'running',
  'converting',
  'done',
  'failed',
];

/**
 * 把上游的 state 归一。
 *
 * 铁律④：**白名单以外一律当 running**，不是当失败。
 *
 * 为什么：官方随时可能加一个 `queued` / `preprocessing`。当成失败会让
 * 用户看到「解析失败」而实际上任务正在正常推进 —— 那是谎报；当成
 * running 只是多轮询几次，最坏情况 30 分钟后按超时处理。
 */
export function normalizeCloudState(raw: unknown): MineruCloudState {
  /*
   * `waiting-file` 是 2026-11-29 实测存在的状态（PUT 刚完成、云端还没
   * 认出这份文件），语义上就是「排队中」，所以归到 pending。
   * 方案文档里没写它 —— 实测以实测为准。
   */
  if (raw === 'waiting-file') return 'pending';
  return typeof raw === 'string' && (CLOUD_STATES as readonly string[]).includes(raw)
    ? (raw as MineruCloudState)
    : 'running';
}

/** 还在跑的状态（提交后、落库前）。用于「同一 source 只允许一个任务」。 */
export function isActiveCloudState(state: MineruCloudState): boolean {
  return state === 'pending' || state === 'running' || state === 'converting';
}

/** 错误分类。界面按 kind 决定说什么、能不能重试。 */
export type MineruCloudErrorKind =
  | 'bridge-missing'
  | 'no-token'
  | 'invalid-response'
  | 'api-error'
  | 'http'
  /**
   * MinerU Token 失效/过期（2026-11-30 实测：HTTP 401 + `msgCode:"A0211"` +
   * `msg:"user token expired"`）。
   *
   * 单独一类而不是并进 `http`：这类错误重试一万次也不会好，用户要做的
   * 是去设置里换一个 Token。混在「网络/服务器错误，稍后重试」里会让人
   * 一直点重试。
   */
  | 'token-expired'
  /** 页范围本身不合法（负数、起止颠倒、超出总页数） */
  | 'invalid-range'
  | 'timeout'
  | 'network'
  | 'too-large'
  | 'bad-response'
  | 'forbidden-host'
  | 'invalid-batch'
  | 'forbidden-path'
  | 'zip'
  | 'page-count-mismatch'
  | 'too-many-pages'
  | 'no-page-count'
  | 'empty-file'
  /** 库里没有这份资料的原文件字节（云端解析只能上传原件） */
  | 'no-file'
  /** 同一份资料已有一个没走完的云端任务（铁律②） */
  | 'already-running'
  /**
   * 以下五个是**主进程自己的**失败分类，原样透出来给界面用。
   *
   * 桥（`electron/main.cjs`）分得比这里细：`http-error` 是「HTTP 非 2xx」、
   * `put-failed` 是「预签名地址上传失败」、`internal` 是主进程自己出的错。
   * 不并进上面那几个是对的 —— 文案不一样；但**必须出现在这个联合里**，
   * 否则 `raiseBridgeFailure` 只能强转，界面按 kind 匹配 hint 时会落到
   * 默认那句「再试一次」，用户拿不到「去重新领 Token」这种能动的建议。
   */
  | 'http-error'
  | 'put-failed'
  | 'unsupported-image'
  | 'not-found'
  | 'internal';

/**
 * 云端链路的错误。
 *
 * `message` 是**给用户看的中文句子**；`kind` 给代码判断（是否可重试）。
 * 两者分开是因为「一句话说清 + 能被程序区分」经常没法同时做到。
 *
 * ⚠️ 任何构造这个错误的地方都必须先过 `redactToken()` —— 主进程的返回、
 * 上游的 msg、网络错误文本都可能带上 Authorization 里的 token。
 */
export class MineruCloudError extends Error {
  readonly kind: MineruCloudErrorKind;

  constructor(kind: MineruCloudErrorKind, message: string) {
    super(message);
    this.name = 'MineruCloudError';
    this.kind = kind;
  }
}

/** 这些错误重试有意义（换个时刻可能就好了）；token/大小/页数类重试也没用。 */
export function isRetryableError(kind: MineruCloudErrorKind): boolean {
  return (
    kind === 'http' ||
    /* 桥那一层叫 http-error，语义同上：换一次可能就好 */
    kind === 'http-error' ||
    kind === 'timeout' ||
    kind === 'network' ||
    kind === 'api-error' ||
    kind === 'zip'
  );
}

/**
 * 把 token 从任意文本里抹掉。
 *
 * 铁律③要求「错误文案 / console / 日志三处脱敏」。主进程那边有一份
 * 同样逻辑的实现（`redactMineruToken`），这里是渲染进程这一侧的兜底：
 * 即便主进程漏了一句，也不会把 token 显示到界面上或写进作业记录。
 *
 * 用 `split/join` 而不是正则：token 里可能含 `+` `/` `=` 这类字符，
 * 逐个转义容易漏，split 是字面量匹配。
 */
export function redactToken(text: string, token: string): string {
  if (!token) return text;
  let out = text.split(token).join('***');
  // 头部形式（`Bearer <token>`）被截断成只剩前缀时也抹掉
  out = out.split(`Bearer ${token}`).join('Bearer ***');
  return out;
}

/** 提交时用的 data_id。要求可追溯：看得出是哪份资料、什么时候提交的。 */
export function buildDataId(sourceId: string, now: number = Date.now()): string {
  const short = String(sourceId).replace(/[^A-Za-z0-9]/g, '').slice(0, 8) || 'src';
  return `oc-${short}-${now}`;
}

/**
 * 提交前的文件大小检查。
 *
 * 双层拦截的另一层在界面（按钮禁用 + 说明）；这里再挡一次是因为
 * 「界面能拦」不等于「只有界面能调」—— 脚本、旧页面、以后的别的入口
 * 都走同一个协议层。
 */
export function checkFileSize(bytes: number): void {
  if (bytes <= 0) {
    throw new MineruCloudError('empty-file', '这份资料的原文件是空的，没法上传解析。');
  }
  if (bytes > MINERU_MAX_FILE_SIZE) {
    const mb = (bytes / 1024 / 1024).toFixed(1);
    throw new MineruCloudError(
      'too-large',
      `文件 ${mb}MB 超过云端解析上限 200MB，不能上传。请先用其他工具压缩或拆分这份 PDF。`,
    );
  }
}

/**
 * 提交前的页数检查。
 *
 * 铁律①要求「上传前用 source.pageCount 做预期」：页数是我们回来核对
 * 1:1 的基准，拿不到基准就没法核对，所以**拿不到页数不允许提交**。
 */
export function checkPageCount(pageCount: number | null | undefined): number {
  if (typeof pageCount !== 'number' || !Number.isFinite(pageCount) || pageCount <= 0) {
    throw new MineruCloudError(
      'no-page-count',
      '这份资料没有可用的页数记录，无法核对云端结果的页码，已停止提交。',
    );
  }
  if (pageCount > MINERU_MAX_PAGES) {
    throw new MineruCloudError(
      'too-many-pages',
      `这份 PDF 有 ${pageCount} 页，超过云端解析上限 600 页，不能上传。`,
    );
  }
  return pageCount;
}

/**
 * 页数 1:1 核对（铁律①）。
 *
 * 不一致就**整批放弃**，不做部分落库：页码一旦错位，之后用户点
 * 「第 12 页」看到的可能是别的页，而知识点锚点全按页号存 —— 这种错
 * 比「没解析」严重得多，因为它看起来是好的。
 */
export function assertPageCountMatches(cloudPages: number, expectedPages: number, label?: string): void {
  if (cloudPages !== expectedPages) {
    /*
     * 分片解析时基准是「这一段几页」，不是原 PDF 页数（2026-11-30）。
     * 所以错误里那半句要能换 —— 否则用户会看到「与提交的页范围页数（3）
     * 不一致」旁边还写着「原 PDF 页数（3）」，两个 3 看着像我们算错了。
     */
    const against = label ?? '原 PDF 页数';
    throw new MineruCloudError(
      'page-count-mismatch',
      `MinerU 返回页数（${cloudPages}）与${against}（${expectedPages}）不一致，已放弃。`,
    );
  }
}

/* ------------------------------------------------------------------ */
/* 页范围（分片解析）                                                  */
/* ------------------------------------------------------------------ */

/**
 * 一次云端解析覆盖的页范围（1 基，含两端）。
 *
 * `from === 1 && to === totalPages` 与「整份」等价，但我们不用它表示整份：
 * 整份时传 `null`，请求里**不带 `page_ranges`**（实测不带该键才是整份语义，
 * 带 `1-36` 也能跑，但少一个键就少一处歧义）。
 */
export interface CloudPageRange {
  from: number;
  to: number;
}

/**
 * 校验页范围。
 *
 * 为什么要单独校验：`page_ranges` 是**字符串拼进去的**，`from`/`to` 直接来自
 * 界面输入。拼错一个字云端会当成另一段（甚至整份）解析，等回来页数对不上
 * 才报错 —— 那时已经花掉一次额度了。所以宁可在提交前拦住。
 *
 * 返回规范化后的 `{from,to}`；`range` 为空时返回 null（= 整份）。
 */
export function checkPageRange(
  range: CloudPageRange | null | undefined,
  totalPages: number,
): CloudPageRange | null {
  if (!range) return null;
  const { from, to } = range;
  if (!Number.isInteger(from) || !Number.isInteger(to)) {
    throw new MineruCloudError('invalid-range', '页范围必须是整数页码，已停止提交。');
  }
  if (from < 1 || to < 1) {
    throw new MineruCloudError('invalid-range', `页范围不能从第 ${from < to ? from : to} 页之前开始，页码从 1 数起。`);
  }
  if (to < from) {
    throw new MineruCloudError('invalid-range', `页范围写反了（${from}-${to}）：起始页不能大于结束页。`);
  }
  if (to > totalPages) {
    throw new MineruCloudError(
      'invalid-range',
      `页范围 ${from}-${to} 超出了这份 PDF 的 ${totalPages} 页，已停止提交。`,
    );
  }
  const pages = to - from + 1;
  if (pages > MINERU_MAX_PAGES) {
    throw new MineruCloudError(
      'too-many-pages',
      `这次选了 ${pages} 页，超过云端解析上限 600 页，请分几次解析。`,
    );
  }
  return { from, to };
}

/** 页范围 → 上游 `page_ranges` 的值（单页也接受 `"5"`；实测两种都认）。 */
export function toPageRangesArg(range: CloudPageRange | null | undefined): string | undefined {
  if (!range) return undefined;
  return range.from === range.to ? String(range.from) : `${range.from}-${range.to}`;
}

/* ------------------------------------------------------------------ */
/* 响应解析                                                            */
/* ------------------------------------------------------------------ */

/** submit 的解析结果 */
export interface MineruSubmitResult {
  batchId: string;
  /** 预签名 PUT 地址（通常 1 个；我们一次只提交一份） */
  fileUrls: string[];
}

interface ApiEnvelope {
  code?: unknown;
  msg?: unknown;
  /** 上游的错误码（2026-11-30 实测：token 过期是 `A0211`） */
  msgCode?: unknown;
  success?: unknown;
  traceId?: unknown;
  data?: unknown;
}

/**
 * 这段文本是不是「Token 过期/无效」。
 *
 * 为什么要按文本认，而不是只看 HTTP 401：实测上游对过期 Token 回
 * `HTTP 401` + `{"msgCode":"A0211","msg":"user token expired"}`，
 * 但主进程对非 2xx 只回 `{kind:'http-error', httpStatus, raw}`（保留原文），
 * 而 200 + `code!==0` 的老式错误也可能写着 token 字样。两种都要认出来。
 */
export function isTokenExpiredSignal(text: string): boolean {
  if (!text) return false;
  return /A021[0-9]/.test(text) || /token\s*(expired|invalid|过期|失效)/i.test(text);
}

/** Token 失效时给用户的那句话（界面直接显示）。 */
export const TOKEN_EXPIRED_MESSAGE =
  'MinerU Token 失效了（云端回：token expired）。到「设置 → 文档解析」里重新填一个 Token 再试。';

function parseEnvelope(raw: string, token: string): ApiEnvelope {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new MineruCloudError(
      'invalid-response',
      `云端返回的不是 JSON（${redactToken(raw.slice(0, 80), token)}…）。可能是网络中断或代理返回了错误页。`,
    );
  }
  if (!parsed || typeof parsed !== 'object') {
    throw new MineruCloudError('invalid-response', '云端返回的 JSON 结构不对，无法解析。');
  }
  return parsed as ApiEnvelope;
}

/**
 * 检查 `code`。
 *
 * 上游**HTTP 200 也可能带 code!==0**（比如 token 失效、额度用完），
 * 所以不能只看 HTTP 状态码。msg 里可能带 token（某些网关会把请求头
 * 回显进错误），必须先脱敏再抛。
 */
function assertApiOk(env: ApiEnvelope, token: string): void {
  const code = env.code;
  if (code === 0 || code === '0' || code === undefined) {
    /*
     * 200 + code 缺省也可能是「没受理」：实测出错时上游会给
     * `success:false` + `msgCode`，即使 HTTP 是 200。这里认一下，
     * 免得把「Token 过期」当成一次成功，然后在拿不到 batch_id 时
     * 报成「云端没返回上传地址」（误导用户去换文件重试）。
     */
    const msg = typeof env.msg === 'string' ? env.msg : '';
    const msgCode = typeof env.msgCode === 'string' ? env.msgCode : '';
    if (env.success === false && isTokenExpiredSignal(`${msgCode} ${msg}`)) {
      throw new MineruCloudError('token-expired', TOKEN_EXPIRED_MESSAGE);
    }
    return;
  }
  const msg = typeof env.msg === 'string' && env.msg.trim() ? env.msg.trim() : '未给出原因';
  // Token 过期是「换了 Token 就能好」，与「这次请求被拒」不是一类问题
  if (isTokenExpiredSignal(`${String(env.msgCode ?? '')} ${msg}`)) {
    throw new MineruCloudError('token-expired', TOKEN_EXPIRED_MESSAGE);
  }
  throw new MineruCloudError(
    'api-error',
    redactToken(`云端拒绝了这次请求（code=${String(code)}）：${msg}`, token),
  );
}

/** 解析建批次的响应，拿到 batchId 与预签名上传地址。 */
export function parseSubmitResponse(raw: string, token = ''): MineruSubmitResult {
  const env = parseEnvelope(raw, token);
  assertApiOk(env, token);

  const data = (env.data ?? null) as { batch_id?: unknown; file_urls?: unknown } | null;
  const batchId = data && typeof data.batch_id === 'string' ? data.batch_id : '';
  const urls = data && Array.isArray(data.file_urls) ? data.file_urls.filter((u): u is string => typeof u === 'string') : [];

  if (!batchId || urls.length === 0) {
    throw new MineruCloudError(
      'bad-response',
      '云端受理了请求，但没返回批号或上传地址。稍后重试一次，仍不行就换一份文件试试。',
    );
  }
  return { batchId, fileUrls: urls };
}

/** 一次进度查询的解析结果 */
export interface MineruStatusResult {
  state: MineruCloudState;
  /** 已处理页数。**实测经常没有**（没有 extract_progress 字段），所以是可选的 */
  extracted?: number;
  /** 总页数。同上 */
  total?: number;
  /** 失败原因（已脱敏）；正常时是空串 */
  errMsg: string;
  /** state==='done' 时的结果压缩包地址 */
  zipUrl?: string;
}

function readCount(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value;
  if (typeof value === 'string' && /^\d+$/.test(value)) return Number(value);
  return undefined;
}

/**
 * 解析一次进度查询。
 *
 * `dataId` 用来在一次提交多份时挑出自己那份（我们一次只提交一份，
 * 但端点本身是批量的 —— 不按 data_id 挑，万一官方把顺序变了就会读错文件）。
 */
export function parseStatusResponse(
  raw: string,
  options: { token?: string; dataId?: string } = {},
): MineruStatusResult {
  const token = options.token ?? '';
  const env = parseEnvelope(raw, token);
  assertApiOk(env, token);

  const data = (env.data ?? null) as { extract_result?: unknown } | null;
  const list = data && Array.isArray(data.extract_result) ? data.extract_result : [];
  const items = list.filter((x): x is Record<string, unknown> => !!x && typeof x === 'object');

  let item: Record<string, unknown> | undefined;
  if (options.dataId) {
    item = items.find((x) => x.data_id === options.dataId);
  }
  // 按 data_id 找不到时退回第一条：单文件提交下这就是自己那份。
  // 不在这里报错 —— 报错会让一次临时性的字段缺失变成「整批失败」。
  item = item ?? items[0];

  if (!item) {
    throw new MineruCloudError(
      'invalid-response',
      '云端没有返回这份文件的解析记录。可能是提交没成功，请重新提交一次。',
    );
  }

  const state = normalizeCloudState(item.state);
  const progress = (item.extract_progress ?? null) as
    | { extracted_pages?: unknown; total_pages?: unknown }
    | null;
  const extracted = progress ? readCount(progress.extracted_pages) : undefined;
  const total = progress ? readCount(progress.total_pages) : undefined;

  const errMsgRaw = typeof item.err_msg === 'string' ? item.err_msg.trim() : '';
  const zipUrl = typeof item.full_zip_url === 'string' && item.full_zip_url ? item.full_zip_url : undefined;

  return {
    state,
    ...(extracted !== undefined ? { extracted } : {}),
    ...(total !== undefined ? { total } : {}),
    errMsg: redactToken(errMsgRaw, token),
    ...(zipUrl ? { zipUrl } : {}),
  };
}

/**
 * 状态 → 一句中文。界面直接用，避免每处各写一套措辞。
 *
 * 没有页数就不写页数（实测常见），**不编造进度**。
 */
export function describeCloudState(
  state: MineruCloudState,
  progress: { extracted?: number; total?: number } = {},
): string {
  const { extracted, total } = progress;
  const ratio = typeof extracted === 'number' && typeof total === 'number' && total > 0 ? ` ${extracted}/${total} 页` : '';
  switch (state) {
    case 'pending':
      return '已提交，等待云端排队';
    case 'running':
      return `云端解析中${ratio}`;
    case 'converting':
      return `云端正在整理结果${ratio}`;
    case 'done':
      return '云端解析完成，正在写入本地';
    case 'failed':
      return '云端解析失败';
    default:
      return '云端解析状态未知';
  }
}

/* ------------------------------------------------------------------ */
/* 桥（preload 暴露的 IPC）                                            */
/* ------------------------------------------------------------------ */

/** 主进程 download 的返回（字段名与 electron/main.cjs 对齐） */
export interface CloudDownloadResult {
  /** 解压目录的绝对路径 */
  dir: string;
  /** `*_content_list.json` 的名字与正文 */
  contentList: Array<{ name: string; text: string }>;
  /** 解压出的插图文件（绝对路径） */
  images: Array<{ name: string; path: string; size: number }>;
  entries: number;
  skipped: string[];
}

/** 桥的失败形状（主进程从不 throw，只回这个） */
export interface BridgeFailure {
  ok: false;
  kind: string;
  message: string;
  /** 主进程 `http-error` 分支带回来的 HTTP 状态码（401 用来认 Token 过期） */
  httpStatus?: number;
  /** 主进程 `http-error` 分支带回来的响应正文原文（已截断） */
  raw?: string;
}

/**
 * 云端解析的传输层。
 *
 * 桌面版：包 `window.openleaner.mineruCloud`；
 * 浏览器直开：`available:false` + 一句具体原因 —— 铁律⑦要求
 * **不摆假按钮**，所以界面必须先看 available。
 */
export interface MineruCloudTransport {
  readonly available: boolean;
  readonly unavailableReason?: string;
  /** 建批次并把字节 PUT 上去；返回 submit 的原始正文（由本文件解析） */
  submit(input: {
    bytes: ArrayBuffer;
    filename: string;
    dataId: string;
    token: string;
    /** 分片解析：`"5-7"` / `"5"`；不传 = 整份（请求里不带 `page_ranges`） */
    pageRanges?: string;
  }): Promise<{ ok: true; raw: string; putStatus: number } | BridgeFailure>;
  /** 查一次进度；返回原始正文 */
  status(input: { batchId: string; token: string }): Promise<
    { ok: true; httpStatus: number; raw: string } | BridgeFailure
  >;
  /** 下载并解压 zip（batchId 只用于主进程决定解压目录名） */
  download(input: {
    zipUrl: string;
    token: string;
    batchId?: string;
  }): Promise<({ ok: true } & CloudDownloadResult) | BridgeFailure>;
  /** 按解压目录 + 文件名取一张图，返回 data URI */
  readFigure(input: { dir: string; name: string }): Promise<{ ok: true; dataUri: string } | BridgeFailure>;
}

/** 浏览器直开时的原因。写得具体一点，用户才知道要做什么。 */
const BROWSER_REASON =
  '云端解析需要桌面版：上传要经过主进程代理，浏览器里发不出去。桌面版安装包在项目 Release 页。';

/**
 * 取当前环境的传输层。
 *
 * 判空集中在**这一处**：界面只看到 `available` 与统一的失败文本，
 * 不用每个组件各自判 `window.openleaner`。
 */
export function getMineruCloudTransport(): MineruCloudTransport {
  const bridge = typeof window !== 'undefined' ? window.openleaner?.mineruCloud : undefined;

  if (!bridge || !bridge.available) {
    const reason = bridge?.unavailableReason || BROWSER_REASON;
    const fail = async (): Promise<BridgeFailure> => ({ ok: false, kind: 'bridge-missing', message: reason });
    return {
      available: false,
      unavailableReason: reason,
      submit: fail,
      status: fail,
      download: fail,
      readFigure: fail,
    };
  }

  return {
    available: true,
    submit: (input) => bridge.submit(input),
    status: (input) => bridge.status(input),
    download: (input) => bridge.download(input),
    readFigure: (input) => bridge.readFigure(input),
  };
}

/**
 * 把桥的失败对象转成异常。
 *
 * 界面里到处 `if (!res.ok) throw` 太啰嗦，而且容易漏掉脱敏 ——
 * 统一在这里做一次，token 只在调用方手里，传进来就必须擦掉。
 */
export function raiseBridgeFailure(res: BridgeFailure, token: string): never {
  const kind = (res.kind || 'network') as MineruCloudErrorKind;

  /*
   * Token 过期在桥这一层是 `http-error`（HTTP 401），要翻成自己的 kind，
   * 否则界面只会说「云端返回 HTTP 401，稍后重试」，用户就一直重试。
   * 判定看两处：状态码 401/403，或响应正文里的 `A0211`/`token expired`。
   *
   * 注意 `kind` 的拼写：桥用 `http-error`（见 main.cjs 的 submit/download），
   * 不是 `http`。两个都认，免得以后桥那边统一叫法时这里又漏掉。
   */
  const httpLike = kind === 'http' || kind === 'http-error';
  if (httpLike && (res.httpStatus === 401 || res.httpStatus === 403 || isTokenExpiredSignal(res.raw ?? ''))) {
    throw new MineruCloudError('token-expired', TOKEN_EXPIRED_MESSAGE);
  }

  throw new MineruCloudError(kind, redactToken(res.message || '云端请求失败，请稍后重试。', token));
}
