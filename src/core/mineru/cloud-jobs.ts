/**
 * 云端 MinerU 作业的状态机与落盘。
 *
 * ## 为什么单独一个文件
 *
 * 协议层（cloud-client.ts）只认字：给一段响应正文，返回结构化结果。
 * 界面层要知道的却是另一件事——「这份资料现在到底有没有人在解析」。
 * 这个问题的答案必须**活过页面刷新**：一次云端 OCR 要几十秒到几分钟，
 * 用户很可能关掉页面再回来。所以作业状态要落库，而落库的读写、
 * 状态迁移的白名单、给界面的文案，都集中在这里。
 *
 * ## 分工
 *
 *  - 纯函数（canTransition / shouldPoll / describeJob / parseCloudJobRecord）：
 *    不碰存储，单测直接断言。
 *  - CloudJobService：只做「读一条、改一改、写回去」。两套 StorageAdapter
 *    跑同一组用例，换存储不改行为。
 *
 * 状态文案复用协议层的 describeCloudState —— 实测进度响应里经常没有
 * extract_progress，措辞与降级都已在那边定好，这里只补失败原因。
 */

import type { SettingsRecord } from '../model.ts';
import type { StorageAdapter } from '../storage/types.ts';
import {
  describeCloudState,
  isActiveCloudState,
  normalizeCloudState,
} from './cloud-client.ts';
import type { MineruCloudState } from './cloud-client.ts';

export type { MineruCloudState };

/**
 * settings 分区里作业记录的 key 前缀。
 *
 * 界面要按这个前缀取记录，所以必须是导出的常量而不是散落在各处的字面量。
 */
export const CLOUD_JOB_KEY_PREFIX = 'mineru_cloud_job_';

/**
 * 一条云端解析作业。
 *
 * 字段名与方案一致，不要改：
 *  - pages 是提交时记录的 PDF 页数，回来核对 1:1（铁律①的基准）
 *  - extracted/total 来自 extract_progress，**实测经常没有**，所以可选
 *  - ingested 是「结果已经写进本地库」，与 state='done'（云端解析完）不是一回事
 */
export interface MineruCloudJob {
  batchId: string;
  state: MineruCloudState;
  /** 提交时记录的 PDF 页数（source.pageCount），用于 1:1 核对 */
  pages: number;
  /** 云端已处理页数（extract_progress.extracted_pages），拿不到就不写 */
  extracted?: number;
  total?: number;
  /**
   * 分片解析时提交的页范围（1 基，含两端）；整份解析**没有**这个字段。
   *
   * 为什么要存：恢复（重启后续跑）时只剩这条记录，`pages` 是「这次要覆盖
   * 几页」，但要算出结果该落到第几页，必须知道从哪一页开始 —— 也就是
   * `from - 1` 这个偏移。没有它，重启后的分片结果会被当成从第 1 页开始。
   */
  range?: { from: number; to: number };
  /** 失败原因（已脱敏），成功时为 null */
  error: string | null;
  /** 结果是否已落库；done 且 ingested=true 不再轮询 */
  ingested: boolean;
  createdAt: number;
  updatedAt: number;
}

/** 给界面用的一行：这条作业属于哪份资料。 */
export interface CloudJobEntry {
  sourceId: string;
  job: MineruCloudJob;
}

/** beginJob 的结果。ok:false 的语义对应 HTTP 409（已有任务在跑）。 */
export type BeginCloudJobResult =
  | { ok: true; job: MineruCloudJob }
  | { ok: false; reason: 'already-running'; job: MineruCloudJob };

/** beginJob 的入参：批号与预期页数。 */
export interface BeginCloudJobInput {
  batchId: string;
  /** 这次提交覆盖的页数：整份 = 原 PDF 页数；分片 = to-from+1 */
  pages: number;
  /** 分片解析的页范围；整份不传 */
  range?: { from: number; to: number };
}

/** 一次进度查询要写回的东西。缺的字段保留旧值，不覆盖。 */
export interface CloudJobStatusUpdate {
  state: MineruCloudState;
  extracted?: number;
  total?: number;
  /** 失败原因；调用方保证已脱敏 */
  error?: string | null;
}

/** 落盘时多一个 id：settings 分区以 id 为主键，值与 key 必须一致。 */
interface StoredCloudJob extends MineruCloudJob {
  id: string;
}

/** 作业记录的 key。sourceId 为空会让所有记录落到同一个 key 上，调用方保证非空。 */
export function cloudJobKey(sourceId: string): string {
  return CLOUD_JOB_KEY_PREFIX + sourceId;
}

/**
 * 错误文案的最大长度。
 *
 * 上游 err_msg 与主进程的失败文案都可能很长（有时是整段网关报错页）。
 * 整段写进记录会让界面出现一面墙，也会让作业记录变得难读；300 字够说清原因。
 */
const MAX_ERROR_CHARS = 300;

function sanitizeError(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  if (!text) return null;
  // 脱敏（换掉 token）在上游完成，这里没有 token 可比对，只做长度与空白处理。
  return text.length > MAX_ERROR_CHARS ? `${text.slice(0, MAX_ERROR_CHARS)}…` : text;
}

function readCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/**
 * 读页范围。
 *
 * 只认「两端都是 ≥1 的整数、且 to ≥ from」；其它形状一律当没有 ——
 * 返回 null 的语义是「按整份解析处理」，调用方据此用偏移 0 兜底。
 */
function readRange(value: unknown): { from: number; to: number } | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const rec = value as Record<string, unknown>;
  const from = readCount(rec.from);
  const to = readCount(rec.to);
  if (from === undefined || to === undefined) return null;
  if (from < 1 || to < from) return null;
  return { from, to };
}

/**
 * 状态迁移白名单。
 *
 * 允许「向前跳」而不是严格链式：实测云端会从 pending 直接跳到 done
 * （2026-11-29 的真机响应里从来没有 converting）。严格链式会把真实任务
 * 卡死在中间状态；状态机在这里的作用是拦「倒退」和「失败后自己好转」，
 * 不是拦正常推进。
 *
 * 规则：
 *  - 任意状态 → failed：任何阶段都可能超时、被拒、页数不符
 *  - failed → 其它：不允许。失败只能通过 beginJob 重新开一条作业（铁律③）
 *  - 同状态：放行，用于重复轮询刷新进度时不必特判
 *  - 其余只许按 pending → running → converting → done 的顺序往前走
 */
export function canTransition(from: MineruCloudState, to: MineruCloudState): boolean {
  if (to === 'failed') return true;
  if (from === 'failed') return false;
  if (from === to) return true;
  const order: Record<MineruCloudState, number> = {
    failed: -1,
    pending: 0,
    running: 1,
    converting: 2,
    done: 3,
  };
  return order[to] > order[from];
}

/**
 * 还要不要继续查云端进度。
 *
 * 判据（三条都要满足）：
 *  1. 结果还没落库（!ingested）——落库之后云端怎样都与本地无关了
 *  2. 状态还在跑（pending/running/converting）——done 表示云端已经完了，
 *     下一步是下载写回，不是轮询；failed 是终态，重试会开新作业
 *
 * 也就是说 done 但还没落库的作业**不轮询**：轮询拿不到更多信息，
 * 但记录要留着（它保存着 batchId 与结果地址，页面刷新后可以继续落库）。
 */
export function shouldPoll(job: MineruCloudJob): boolean {
  if (job.ingested) return false;
  return isActiveCloudState(job.state);
}

/**
 * 给界面的一句话。
 *
 * 状态措辞直接复用协议层（含「拿不到页数就不写百分比」的降级），
 * 这里只补两件协议层不知道的事：
 *  - 失败原因（已脱敏、已截断）
 *  - done 之后是否已经落库（描述「正在写入本地」还是「已写入本地」）
 */
export function describeJob(job: MineruCloudJob): string {
  if (job.state === 'done' && job.ingested) return '云端解析完成，已写入本地';
  const base = describeCloudState(job.state, { extracted: job.extracted, total: job.total });
  /* 分片解析要带上页范围：用户同时可能有整份与分片两种任务，不带范围分不清 */
  const scoped = job.range ? `第 ${job.range.from}-${job.range.to} 页 · ${base}` : base;
  if (job.state === 'failed' && job.error) return `${scoped}：${job.error}`;
  return scoped;
}

/**
 * 把存储里读出来的任意值还原成作业，坏记录一律返回 null。
 *
 * 为什么必须容错：这条记录是 UI 的「重启开关」——启动时遍历它来恢复
 * 轮询。一条字段缺失或类型不对的记录如果让遍历抛错，**整个恢复流程都会挂**，
 * 用户看到的是「明明在解析，回来却什么都没有」。所以单条坏记录只当它不存在。
 *
 * 也接受 JSON 字符串：正常写入是结构化对象，字符串只可能来自异常导入或
 * 旧版本/手工调试，读的时候顺手兼容一下，不值得为它单独开一条迁移。
 */
export function parseCloudJobRecord(raw: unknown): MineruCloudJob | null {
  let value: unknown = raw;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;

  const rec = value as Record<string, unknown>;
  const batchId = typeof rec.batchId === 'string' ? rec.batchId.trim() : '';
  if (!batchId) return null;

  const pages = readCount(rec.pages);
  const createdAt = readCount(rec.createdAt);
  const updatedAt = readCount(rec.updatedAt);
  if (pages === undefined || createdAt === undefined || updatedAt === undefined) return null;

  const extracted = readCount(rec.extracted);
  const total = readCount(rec.total);
  const error = typeof rec.error === 'string' && rec.error.trim() ? rec.error.trim() : null;
  /* 页范围也要容错：坏形状就当整份解析（offset=0），宁可页号可能偏也不要丢整条作业 */
  const range = readRange(rec.range);

  return {
    batchId,
    state: normalizeCloudState(rec.state),
    pages,
    ...(extracted !== undefined ? { extracted } : {}),
    ...(total !== undefined ? { total } : {}),
    ...(range ? { range } : {}),
    error,
    /*
     * 缺失 ingested 时按「未落库」处理：宁可多重开一次下载，
     * 也不能把已经解析好的结果当成已完成而丢掉。
     */
    ingested: rec.ingested === true,
    createdAt,
    updatedAt,
  };
}

/**
 * 作业记录的读写与状态推进。
 *
 * 时间由构造时注入（默认 Date.now）：updatedAt 是「这条记录什么时候动过」
 * 的唯一证据，测试要用假时钟断言它真的前进了，而不是碰运气。
 */
export class CloudJobService {
  /**
   * 作业状态存在 settings 分区，key 为 mineru_cloud_job_<sourceId>。
   *
   * 为什么不进 secrets：它不是凭据，不需要「永不导出」的保护。
   * 为什么不新开分区：settings 本来就允许按 id 存多条记录（单例设置只是
   * id 固定为 app），而新增 store 要动 STORES、DB 版本与备份清单；
   * 为一个临时任务状态付这个代价不值。
   * settings 不在 BACKUP_STORES 里，所以换机器后作业不会跟着备份走 ——
   * 这是期望的：batchId 与云端账号绑定，换库恢复成「在跑」反而是错的。
   */
  constructor(
    private readonly storage: StorageAdapter,
    private readonly now: () => number = Date.now,
  ) {}

  /** 读一份资料的作业；没有或记录损坏都返回 null。 */
  async get(sourceId: string): Promise<MineruCloudJob | null> {
    const row = await this.storage.get('settings', cloudJobKey(sourceId));
    return parseCloudJobRecord(row);
  }

  /** 覆盖写一份资料的作业。 */
  async save(sourceId: string, job: MineruCloudJob): Promise<void> {
    const record: StoredCloudJob = { id: cloudJobKey(sourceId), ...job };
    /*
     * settings 分区的记录类型是 SettingsRecord（单例设置），而这里存的是
     * 作业记录；分区本身只要求 id 主键，运行期没有类型约束，所以经 unknown 转一次。
     */
    await this.storage.put('settings', record as unknown as SettingsRecord);
  }

  /** 删掉一份资料的作业记录（比如资料本身被删了）。 */
  async clear(sourceId: string): Promise<void> {
    await this.storage.remove('settings', cloudJobKey(sourceId));
  }

  /**
   * 列出全部作业记录（含 done / failed），按 updatedAt 升序。
   *
   * 页面加载时除了恢复轮询，还要能继续「结果没写进本地」的收尾 ——
   * 后者 shouldPoll 为 false，只有这个全量列表能找到。
   */
  async listAllJobs(): Promise<CloudJobEntry[]> {
    const rows = await this.storage.getAll('settings');
    const entries: CloudJobEntry[] = [];
    for (const row of rows) {
      const id = (row as unknown as Record<string, unknown>).id;
      if (typeof id !== 'string' || !id.startsWith(CLOUD_JOB_KEY_PREFIX)) continue;
      const job = parseCloudJobRecord(row);
      if (!job) continue; // 损坏记录跳过，不让一条坏数据毁掉整次恢复
      entries.push({ sourceId: id.slice(CLOUD_JOB_KEY_PREFIX.length), job });
    }
    return entries.sort((a, b) => a.job.updatedAt - b.job.updatedAt);
  }

  /** 需要继续轮询的作业（跨所有资料），启动时用它恢复轮询。 */
  async listActiveJobs(): Promise<CloudJobEntry[]> {
    return (await this.listAllJobs()).filter((entry) => shouldPoll(entry.job));
  }

  /**
   * 页面加载时判断这份资料有没有「可以接着盯」的作业（铁律①）。
   *
   * 只有 pending/running/converting 且未落库才算：done 已不需要轮询，
   * failed 要用户手动重试（不能悄悄重启），落库完成的更不用管。
   */
  async findResumableJob(sourceId: string): Promise<MineruCloudJob | null> {
    const job = await this.get(sourceId);
    return job && shouldPoll(job) ? job : null;
  }

  /**
   * 开始一次新的云端解析（铁律②）。
   *
   * 同一份资料同时只允许一个未收尾的作业：两次上传会各自拿到一个 batchId，
   * 后写的那条把前一条覆盖掉，用户既看不到前一次的失败，也说不清钱花在哪。
   *
   * 「未收尾」= 还没 ingested 且状态不是 failed。注意 done 但未 ingested 也算：
   * 云端已经解析完、结果还没写进本地，这时重新提交等于把已经付过钱的结果丢掉。
   * 返回的 reason 统一是 already-running（界面据此禁用按钮），当前作业在 job 里，
   * 界面可以用 describeJob(job) 说出更准确的原因（「正在写入本地」）。
   *
   * 已有 failed 记录时直接覆盖：失败可重试是铁律③。
   */
  async beginJob(sourceId: string, input: BeginCloudJobInput): Promise<BeginCloudJobResult> {
    const batchId = input.batchId.trim();
    // 没有批号就查不了进度；与其写一条永远查不到的记录，不如让调用方的 bug 当场暴露。
    if (!batchId) throw new Error('beginJob 需要非空的 batchId：没有批号就无法查询云端进度。');

    const existing = await this.get(sourceId);
    if (existing && !existing.ingested && existing.state !== 'failed') {
      return { ok: false, reason: 'already-running', job: existing };
    }

    const ts = this.now();
    const range = readRange(input.range);
    const job: MineruCloudJob = {
      batchId,
      state: 'pending',
      /*
       * 页数校验由 cloud-client 的 checkPageCount 负责；这里只保证落盘的是
       * 非负整数 —— 存进 NaN 会让读取端判定记录损坏，作业直接「消失」。
       */
      pages: Number.isFinite(input.pages) && input.pages > 0 ? Math.floor(input.pages) : 0,
      ...(range ? { range } : {}),
      error: null,
      ingested: false,
      createdAt: ts,
      updatedAt: ts,
    };
    await this.save(sourceId, job);
    return { ok: true, job };
  }

  /**
   * 把一次进度查询写回记录。
   *
   * 不合法/倒退的迁移**不写回**，原样返回当前记录：轮询响应可能迟到，
   * done 之后再来一条 running 不能把状态拉回去；写回也无意义。
   * 返回 null 表示这份资料根本没有作业记录。
   */
  async applyStatus(
    sourceId: string,
    update: CloudJobStatusUpdate,
  ): Promise<MineruCloudJob | null> {
    const current = await this.get(sourceId);
    if (!current) return null;

    const nextState = normalizeCloudState(update.state);
    if (!canTransition(current.state, nextState)) return current;

    const extracted = readCount(update.extracted);
    const total = readCount(update.total);
    const job: MineruCloudJob = {
      ...current,
      state: nextState,
      // 上游经常不带 extract_progress：缺就不写，保留上一次拿到的数字
      ...(extracted !== undefined ? { extracted } : {}),
      ...(total !== undefined ? { total } : {}),
      // 失败原因只在 failed 时有意义；重试成功后必须清掉，否则界面挂着旧错误
      error: nextState === 'failed' ? sanitizeError(update.error) ?? current.error : null,
      updatedAt: this.now(),
    };
    await this.save(sourceId, job);
    return job;
  }

  /** 标记失败（铁律③）。message 由调用方保证已脱敏。 */
  async markFailed(sourceId: string, message: string): Promise<MineruCloudJob | null> {
    return this.applyStatus(sourceId, { state: 'failed', error: message });
  }

  /**
   * 标记结果已经写进本地（铁律③）。
   *
   * 只有 done 才允许标：还在跑就标「已落库」会让 shouldPoll 提前变 false，
   * 轮询停掉、云端结果再也拿不到，界面却显示成功。返回当前记录而不抛错，
   * 让调用方可以按「没有变化」处理。
   */
  async markIngested(sourceId: string): Promise<MineruCloudJob | null> {
    const current = await this.get(sourceId);
    if (!current) return null;
    if (current.state !== 'done') return current;

    const job: MineruCloudJob = { ...current, ingested: true, updatedAt: this.now() };
    await this.save(sourceId, job);
    return job;
  }
}
