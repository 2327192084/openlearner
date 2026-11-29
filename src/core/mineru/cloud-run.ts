/**
 * 云端 MinerU 解析的**编排**（2026-11-29）。
 *
 * 分工：
 *  - `cloud-client.ts`：协议（请求构造、响应解析、错误归一、脱敏）
 *  - `cloud-result.ts`：zip 里的 content_list → `MinerUResult`
 *  - `cloud-jobs.ts`：状态机（持久化、三条铁律）
 *  - **本文件**：把上面三块串成一条链路，并落到既有写回通道
 *
 * ## 为什么不新造一个 runner
 *
 * 方案文档写明「云端是独立链路，只在写回端汇合」。所以这里最后一步直接
 * 调 `convertAndWriteBack()` —— merge 语义、按 `source.pageCount` 裁剪超页、
 * 零文字页拒绝置 ready 这些既有防线原样生效，不需要在云端这边重新发明。
 *
 * ## 三条铁律落在哪
 *
 *  - ①页数 1:1：提交前 `checkPageCount(source.pageCount)`（拿不到页数不许上传），
 *    下载后 `buildCloudResult()` 里双向核对，不一致整批放弃并报两侧数字
 *  - ②同一 source 只允许一个进行中任务：提交前查记录，`beginJob` 再挡一次
 *  - ③失败可重试：所有失败都 `markFailed()` 写回原因，failed 记录下次提交时被覆盖
 *
 * 恢复（页面上重新打开就能续跑）走 `resumeCloudConversion()`：它不信内存，
 * 只信 IndexedDB 里那条记录，所以关掉应用再打开也能接上。
 */

import type { Source } from '../model.ts';
import type { SourceService } from '../sources.ts';
import {
  MINERU_CLOUD_POLL_MS,
  MINERU_CLOUD_TIMEOUT_MS,
  MineruCloudError,
  buildDataId,
  checkFileSize,
  checkPageCount,
  describeCloudState,
  getMineruCloudTransport,
  parseStatusResponse,
  parseSubmitResponse,
  raiseBridgeFailure,
  redactToken,
  checkPageRange,
  toPageRangesArg,
  type MineruCloudState,
  type MineruCloudTransport,
} from './cloud-client.ts';
import {
  CloudJobService,
  describeJob,
  shouldPoll,
  type MineruCloudJob,
} from './cloud-jobs.ts';
import { buildCloudResult, pickContentListEntry, type CloudFigureRef } from './cloud-result.ts';
import { convertAndWriteBack, type ConversionReport } from './write-back.ts';
import { importFigures, type FigureImportReport, type FigureFetcher } from './images.ts';

/** 链路走到哪一步了。界面按这个显示进度，不按百分比（云端给不出可靠的总量）。 */
export type CloudRunPhase = 'submitting' | 'polling' | 'downloading' | 'writing' | 'figures' | 'done';

export interface CloudRunProgress {
  phase: CloudRunPhase;
  /** 直接可显示的一句话 */
  message: string;
  state?: MineruCloudState;
  extracted?: number;
  total?: number;
}

export interface CloudRunOptions {
  source: Source;
  sourceService: SourceService;
  /** MinerU 官方 Token（存在 secrets 分区，见 MineruSetupPanel） */
  token: string;
  jobs: CloudJobService;
  /**
   * 只解析这一段（1 基，含两端）。不传 = 整份解析。
   *
   * 两条路都走同一个云端 API，差的是请求里的 `page_ranges` 与回来后
   * 页号的换算（`page_idx` 是相对本段的编号，见 cloud-result 的说明）。
   */
  range?: { from: number; to: number } | null;
  /** 测试注入；生产走 `getMineruCloudTransport()` */
  transport?: MineruCloudTransport;
  onProgress?: (p: CloudRunProgress) => void;
  /** 正文写回后立刻回调一次：界面可以让用户先读起来，插图继续在后台取 */
  onWritten?: (report: ConversionReport) => void;
  /** 测试注入：轮询间隔与总超时 */
  pollMs?: number;
  timeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export interface CloudRunOutcome {
  report: ConversionReport;
  job: MineruCloudJob;
  /** 云端结果里认出的插图（正文里的 locator 已写进段里，这里只做记账） */
  figures: CloudFigureRef[];
  /** 解压目录（取图与排查都用它） */
  dir: string;
  /** 取图账目；没图或没取到就是 undefined/null，如实反映 */
  figureReport: FigureImportReport | null;
  /** 取图出问题时的原话（正文已写好，不回滚） */
  figureError: string | null;
}

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 从一份资料**新建**一个云端任务。
 *
 * 顺序是刻意的：先把「肯定不该发」的情况挡掉（token、页数、大小、已有任务），
 * 再读字节、再提交。上传是不可撤销的（文件已经出去了），所以能早退就早退。
 */
export async function startCloudConversion(options: CloudRunOptions): Promise<CloudRunOutcome> {
  const { source, sourceService, jobs } = options;
  const token = (options.token ?? '').trim();

  if (!token) {
    throw new MineruCloudError(
      'no-token',
      '还没有填 MinerU Token。请到「设置 → 文档解析 → 云端解析」里填一次官方 Token 再来。',
    );
  }

  const transport = options.transport ?? getMineruCloudTransport();
  if (!transport.available) {
    throw new MineruCloudError(
      'bridge-missing',
      transport.unavailableReason ?? '云端解析需要桌面版才能上传文件。',
    );
  }

  /* 铁律①：页数是页数核对的基准，拿不到就不许提交 */
  const totalPages = checkPageCount(source.pageCount);

  /*
   * 分片解析（2026-11-30 实测支持）：`page_ranges` 由云端裁，本机不拆 PDF。
   * 校验放在**发请求之前** —— 页范围拼错会白花一次额度，回来才报「页数对不上」。
   */
  const range = checkPageRange(options.range, totalPages);
  /** 这次提交要覆盖几页：铁律①的 1:1 核对基准（分片时是段长，不是原 PDF 页数） */
  const expectedPages = range ? range.to - range.from + 1 : totalPages;
  /*
   * 偏移（`from-1`）这里不用：它跟着作业记录走（`job.range`），
   * 在 downloadAndWrite 里才取 —— 因为重启收尾时只有记录、没有 options.range。
   */

  /*
   * 铁律②：同一份资料只允许一个没走完的任务。
   *
   * 「failed」不算占用 —— 铁律③要求失败可以重试，所以 failed 记录会被
   * 下一次提交覆盖。真正要拦的是：还在跑（pending/running/converting），
   * 以及 done 但结果还没写进本地（重新提交会白花钱、丢掉已算好的结果）。
   */
  const existing = await jobs.get(source.id);
  if (existing && !existing.ingested && (shouldPoll(existing) || existing.state === 'done')) {
    throw new MineruCloudError('already-running', describeJob(existing));
  }

  const bytes = await sourceService.getOriginalFile(source.id);
  if (!bytes || bytes.byteLength === 0) {
    throw new MineruCloudError(
      'no-file',
      '库里没有这份资料的原文件字节，云端解析无法上传。请重新导入这份 PDF 再试。',
    );
  }
  checkFileSize(bytes.byteLength);

  options.onProgress?.({
    phase: 'submitting',
    message: range
      ? `正在把第 ${range.from}-${range.to} 页上传到 MinerU…（上传完就不再占用本机，可以关掉页面）`
      : '正在把文件上传到 MinerU…（上传完就不再占用本机，可以关掉页面）',
  });

  const dataId = buildDataId(source.id);
  const filename = source.fileName || `${source.title || 'document'}.pdf`;

  const submitted = await transport.submit({
    bytes: toArrayBuffer(bytes),
    filename,
    dataId,
    token,
    /* 整份解析时这里是 undefined：主进程据此**不带** page_ranges 这个键 */
    pageRanges: toPageRangesArg(range),
  });
  if (!submitted.ok) raiseBridgeFailure(submitted, token);

  const { batchId } = parseSubmitResponse(submitted.raw, token);

  const begun = await jobs.beginJob(source.id, {
    batchId,
    pages: expectedPages,
    ...(range ? { range } : {}),
  });
  if (!begun.ok) {
    /*
     * 几分钟内被别的窗口抢先了：批次已经建出来，但这份资料只能有一个任务。
     * 如实拒绝，不假装成功 —— 另一条链路会负责把结果写回来。
     */
    throw new MineruCloudError(
      'already-running',
      `这份资料已经有一个云端任务在跑（${describeJob(begun.job)}），本次提交没有接上。` +
        '等它结束后再试。',
    );
  }

  return finishJob({ ...options, token }, begun.job);
}

/**
 * 接着跑**已经存在**的那条记录（页面重新打开、应用重启都走这里）。
 *
 * 返回 null 表示没有可续的作业 —— 界面据此显示正常的「云端解析」按钮。
 */
export async function resumeCloudConversion(options: CloudRunOptions): Promise<CloudRunOutcome | null> {
  const { source, jobs } = options;
  const token = (options.token ?? '').trim();
  if (!token) return null;

  const job = await jobs.findResumableJob(source.id);
  if (!job) {
    /*
     * 「done 但还没落库」不是「可续轮询」，但它是**必须收尾**的：
     * 结果已经算完（也付过费了），下次打开应该把 zip 下来写完。
     */
    const pending = await jobs.get(source.id);
    if (!pending || pending.ingested || pending.state !== 'done') return null;
    options.onProgress?.({ phase: 'downloading', message: describeJob(pending), state: pending.state });
    return finishJob({ ...options, token }, pending);
  }

  options.onProgress?.({
    phase: 'polling',
    message: describeJob(job),
    state: job.state,
    ...(job.extracted !== undefined ? { extracted: job.extracted } : {}),
    ...(job.total !== undefined ? { total: job.total } : {}),
  });

  return finishJob({ ...options, token }, job);
}

/**
 * 有一个没走完的任务就接着跑，没有就不动。界面加载时调这个。
 */
export async function continueCloudJobIfAny(options: CloudRunOptions): Promise<CloudRunOutcome | null> {
  return resumeCloudConversion(options);
}

/** 轮询 → 下载 → 转结果 → 写回 → 取图。start 与 resume 共用这一段。 */
async function finishJob(options: CloudRunOptions & { token: string }, initial: MineruCloudJob): Promise<CloudRunOutcome> {
  const { source, jobs, token } = options;
  const transport = options.transport ?? getMineruCloudTransport();
  const sleep = options.sleep ?? defaultSleep;
  const now = options.now ?? Date.now;
  const pollMs = options.pollMs ?? MINERU_CLOUD_POLL_MS;
  const timeoutMs = options.timeoutMs ?? MINERU_CLOUD_TIMEOUT_MS;

  let job = initial;

  /* ---------- 1. 轮询到 done ---------- */
  let consecutiveFailures = 0;

  while (job.state !== 'done') {
    if (now() - job.createdAt > timeoutMs) {
      const message =
        `云端解析超过 ${Math.round(timeoutMs / 60000)} 分钟还没有结果，已按超时处理。` +
        '可以稍后重试 —— 任务在 MinerU 那边可能仍在跑。';
      await jobs.markFailed(source.id, message);
      throw new MineruCloudError('timeout', message);
    }

    let status;
    try {
      status = await transport.status({ batchId: job.batchId, token });
    } catch (err) {
      throw err instanceof MineruCloudError ? err : new MineruCloudError('network', String(err));
    }
    if (!status.ok) {
      consecutiveFailures += 1;
      /* 短暂的网络抖动不该毁掉一个已经上传好的任务：连错 3 次才认输 */
      if (consecutiveFailures < 3) {
        await sleep(pollMs);
        continue;
      }
      const message = redactToken(status.message || '查询云端进度失败。', token);
      await jobs.markFailed(source.id, message);
      raiseBridgeFailure(status, token);
    }
    consecutiveFailures = 0;

    const raw = status.raw;
    if (status.httpStatus >= 400) {
      const message = `查询云端进度失败（HTTP ${status.httpStatus}）：${redactToken(raw.slice(0, 200), token)}`;
      await jobs.markFailed(source.id, message);
      throw new MineruCloudError('http', message);
    }

    const parsed = parseStatusResponse(raw, { token });
    const applied = await jobs.applyStatus(source.id, {
      state: parsed.state,
      ...(parsed.extracted !== undefined ? { extracted: parsed.extracted } : {}),
      ...(parsed.total !== undefined ? { total: parsed.total } : {}),
    });
    if (applied) job = applied;

    const stateText = describeCloudState(parsed.state, { extracted: parsed.extracted, total: parsed.total });
    options.onProgress?.({
      phase: 'polling',
      /* 分片任务带页范围，否则界面上一句「云端解析中 1/3 页」说不清在解析什么 */
      message: job.range ? `第 ${job.range.from}-${job.range.to} 页 · ${stateText}` : stateText,
      state: parsed.state,
      ...(parsed.extracted !== undefined ? { extracted: parsed.extracted } : {}),
      ...(parsed.total !== undefined ? { total: parsed.total } : {}),
    });

    if (parsed.state === 'failed') {
      const message = redactToken(parsed.errMsg || 'MinerU 那边报告解析失败，原因未给出。', token);
      await jobs.markFailed(source.id, message);
      throw new MineruCloudError('api-error', message);
    }

    if (parsed.state === 'done') {
      if (!parsed.zipUrl) {
        const message = '云端说解析完成了，但没有给结果打包地址。请稍后重试一次。';
        await jobs.markFailed(source.id, message);
        throw new MineruCloudError('invalid-response', message);
      }
      job = { ...job, state: 'done' };
      return await downloadAndWrite(options, job, parsed.zipUrl);
    }

    await sleep(pollMs);
  }

  /* 进来就已经是 done（重启后收尾）：状态里没有 zipUrl，需要再查一次 */
  const last = await transport.status({ batchId: job.batchId, token });
  if (!last.ok) {
    const message = redactToken(last.message || '查询云端结果地址失败。', token);
    raiseBridgeFailure({ ...last, message }, token);
  }
  const parsed = parseStatusResponse(last.raw, { token });
  if (!parsed.zipUrl) {
    const message = '云端没有给出结果打包地址，无法下载。请稍后重试一次。';
    await jobs.markFailed(source.id, message);
    throw new MineruCloudError('invalid-response', message);
  }
  return downloadAndWrite(options, job, parsed.zipUrl);
}

async function downloadAndWrite(
  options: CloudRunOptions & { token: string },
  job: MineruCloudJob,
  zipUrl: string,
): Promise<CloudRunOutcome> {
  const { source, sourceService, jobs, token } = options;
  const transport = options.transport ?? getMineruCloudTransport();

  options.onProgress?.({ phase: 'downloading', message: '云端解析完成，正在下载结果…', state: 'done' });

  const downloaded = await transport.download({ zipUrl, token, batchId: job.batchId });
  if (!downloaded.ok) {
    const message = redactToken(downloaded.message || '下载解析结果失败。', token);
    await jobs.markFailed(source.id, message);
    raiseBridgeFailure(downloaded, token);
  }

  /* ⑤ 缺 content_list.json 时 buildCloudResult 会直接抛，绝不部分落库 */
  let built;
  try {
    const entry = pickContentListEntry(downloaded.contentList);
    /*
     * 分片解析的偏移只从**作业记录**取，不从 options.range 取：
     * 重启后调用方手里没有 range（界面只知道「这份资料有个任务」），
     * 记录里有，所以以记录为准，两者不一致时记录是真相。
     */
    const pageOffset = job.range ? job.range.from - 1 : 0;
    built = buildCloudResult({
      contentList: entry.text,
      contentListName: entry.name,
      expectedPages: job.pages || source.pageCount || 0,
      sourceId: source.id,
      ...(pageOffset > 0 ? { pageOffset } : {}),
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : '解析结果转换失败。';
    await jobs.markFailed(source.id, message);
    throw err instanceof MineruCloudError ? err : new MineruCloudError('zip', message);
  }

  options.onProgress?.({
    phase: 'writing',
    message: `正在写入正文（${built.result.pageCount} 页）…`,
  });

  let report: ConversionReport;
  try {
    report = await convertAndWriteBack({ source, sourceService, result: built.result });
  } catch (err) {
    const message = err instanceof Error ? err.message : '写入正文失败。';
    await jobs.markFailed(source.id, message);
    throw err;
  }

  /* 正文已经能用了：先让界面放开，再收尾插图 */
  options.onWritten?.(report);
  await jobs.markIngested(source.id);

  const finalJob = (await jobs.get(source.id)) ?? job;

  /* ---------- 插图（P-C3）：失败不回滚正文 ---------- */
  let figureReport: FigureImportReport | null = null;
  let figureError: string | null = null;

  if (built.figures.length > 0 && sourceService.figuresStorage) {
    const byName = new Map<string, CloudFigureRef>();
    for (const f of built.figures) byName.set(f.name, f);

    const fetcher: FigureFetcher = async (locator) => {
      const ref = built.figures.find((f) => f.locator === locator);
      if (!ref) return { ok: false, error: `云端结果里没有这个定位符对应的图：${locator}` };
      const got = await transport.readFigure({ dir: downloaded.dir, name: ref.name });
      if (!got.ok) return { ok: false, error: got.message };
      const size = measureDataUri(got.dataUri);
      return { ok: true, figure: { dataUri: got.dataUri, width: size.width, height: size.height, byteSize: size.byteSize } };
    };

    options.onProgress?.({
      phase: 'figures',
      message: `正文已就绪。正在取回 ${built.figures.length} 张插图…`,
    });

    try {
      figureReport = await importFigures({
        storage: sourceService.figuresStorage,
        sourceId: source.id,
        pages: built.result.pages,
        fetcher,
        onProgress: (done, total) => {
          options.onProgress?.({ phase: 'figures', message: `正在取回插图 ${done}/${total}…` });
        },
      });
    } catch (err) {
      figureError = err instanceof Error ? err.message : '取插图失败。';
    }
  }

  options.onProgress?.({ phase: 'done', message: '云端解析完成，已写入本地。', state: 'done' });

  return {
    report,
    job: finalJob,
    figures: built.figures,
    dir: downloaded.dir,
    figureReport,
    figureError,
  };
}

/**
 * 从 data URI 里量出宽高（PNG / JPEG / WebP）。
 *
 * 为什么要量：`importFigures` 要存原始像素尺寸，阅读器用它做占位
 * （`ReaderFigure` 的 width/height 属性）。主进程的取图通道只回 data URI，
 * 没有尺寸，所以在这里从字节头里读 —— 不解码、不依赖 DOM，测试也好写。
 *
 * 认不出来就返回 0：阅读器对 0 的处理是「不写 width 属性，按原始尺寸显示」，
 * 仍然能看，只是没有占位尺寸。如实降级，不编一个数。
 */
export function measureDataUri(dataUri: string): { width: number; height: number; byteSize: number } {
  const comma = dataUri.indexOf(',');
  const header = comma >= 0 ? dataUri.slice(0, comma) : '';
  const payload = comma >= 0 ? dataUri.slice(comma + 1) : '';
  let buf: Uint8Array;
  try {
    buf = decodeBase64(payload);
  } catch {
    return { width: 0, height: 0, byteSize: 0 };
  }
  const byteSize = buf.byteLength;
  const mime = header.startsWith('data:') ? header.slice(5, header.indexOf(';') >= 0 ? header.indexOf(';') : undefined) : '';

  if (mime.includes('png') || (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47)) {
    if (buf.byteLength >= 24) {
      return { width: readU32(buf, 16), height: readU32(buf, 20), byteSize };
    }
  }

  if (mime.includes('jpeg') || mime.includes('jpg') || (buf[0] === 0xff && buf[1] === 0xd8)) {
    const d = readJpegSize(buf);
    if (d) return { ...d, byteSize };
  }

  if (mime.includes('webp') || (buf[0] === 0x52 && buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50)) {
    /* VP8X: 24 位宽高减一；VP8/VP8L 各有自己的头 */
    const kind = buf.byteLength > 15 ? String.fromCharCode(buf[12], buf[13], buf[14], buf[15]) : '';
    if (kind === 'VP8X' && buf.byteLength >= 30) {
      return { width: readU24(buf, 24) + 1, height: readU24(buf, 27) + 1, byteSize };
    }
    if (kind === 'VP8 ' && buf.byteLength >= 30) {
      return {
        width: (buf[26] | (buf[27] << 8)) & 0x3fff,
        height: (buf[28] | (buf[29] << 8)) & 0x3fff,
        byteSize,
      };
    }
    if (kind === 'VP8L' && buf.byteLength >= 25) {
      const bits = buf[21] | (buf[22] << 8) | (buf[23] << 16) | (buf[24] << 24);
      return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1, byteSize };
    }
  }

  return { width: 0, height: 0, byteSize };
}

function readU32(buf: Uint8Array, at: number): number {
  return ((buf[at] << 24) | (buf[at + 1] << 16) | (buf[at + 2] << 8) | buf[at + 3]) >>> 0;
}

function readU24(buf: Uint8Array, at: number): number {
  return buf[at] | (buf[at + 1] << 8) | (buf[at + 2] << 16);
}

function readJpegSize(buf: Uint8Array): { width: number; height: number } | null {
  let i = 2;
  while (i + 9 < buf.byteLength) {
    if (buf[i] !== 0xff) {
      i += 1;
      continue;
    }
    const marker = buf[i + 1];
    /* SOF0…SOF15（排除 DHT=C4 / JPG=C8 / DAC=CC） */
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { height: (buf[i + 5] << 8) | buf[i + 6], width: (buf[i + 7] << 8) | buf[i + 8] };
    }
    const len = (buf[i + 2] << 8) | buf[i + 3];
    if (len <= 0) return null;
    i += 2 + len;
  }
  return null;
}

function decodeBase64(payload: string): Uint8Array {
  if (typeof atob === 'function') {
    const bin = atob(payload);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
    return out;
  }
  /* Node（单测）里没有 atob 的老版本 */
  const buf = (globalThis as { Buffer?: { from(s: string, e: string): Uint8Array } }).Buffer;
  if (!buf) throw new Error('无法解码 base64');
  return new Uint8Array(buf.from(payload, 'base64'));
}

/**
 * IPC 传字节要 ArrayBuffer。
 *
 * `getOriginalFile()` 给的是 Uint8Array，可能带 byteOffset（子视图），
 * 直接 `.buffer` 会连隔壁数据一起传上去 —— 必须按视图切。
 */
function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}
