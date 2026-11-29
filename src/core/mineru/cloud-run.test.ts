/**
 * 云端 MinerU 编排（cloud-run）的测试。
 *
 * 这里**不发真请求**：传输层是一份内存假实现，但它回的是**实测真实响应
 * 的原文**（2026-11-29 抓的 submit / status 正文），所以字段名、状态名
 * 与线上一致；一旦上游字段变了，这些用例会先红。
 *
 * 覆盖的是「用户点一次云端解析会发生什么」：
 *  - 正常链路：提交 → 轮询（含进度）→ 下载 → 写回 → 取图 → 标记已落库
 *  - 铁律①：页数不一致整批拒绝、缺页数不许提交
 *  - 铁律②：同一份资料已有任务时拒绝重复提交
 *  - 铁律③：失败写回原因、失败后可以重试
 *  - 恢复：关掉应用再打开接着跑（不重复提交、不重复上传）
 */
import { describe, expect, it, beforeEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { MemoryStorage } from '../storage/memory-storage.ts';
import { SourceService } from '../sources.ts';
import { MineruCloudError, type MineruCloudTransport } from './cloud-client.ts';
import { CloudJobService, describeJob } from './cloud-jobs.ts';
import {
  measureDataUri,
  resumeCloudConversion,
  startCloudConversion,
  type CloudRunOptions,
  type CloudRunPhase,
} from './cloud-run.ts';

const FIX = path.join(process.cwd(), 'src', 'test', 'fixtures');

function fixture(name: string): Uint8Array {
  return new Uint8Array(fs.readFileSync(path.join(FIX, name)));
}

/** 实测的 submit 响应（真 Token 跑 scanned.pdf 时抓的，只改 batch_id） */
const SUBMIT_RAW = JSON.stringify({
  code: 0,
  msg: 'ok',
  trace_id: '8b1e0a9c1d2f4e5a',
  data: {
    batch_id: 'b0000001-1111-2222-3333-444455556666',
    file_urls: ['https://mineru.oss-cn-shanghai.aliyuncs.com/api-upload/test.pdf?Expires=1'],
  },
});

function statusRaw(item: Record<string, unknown>): string {
  return JSON.stringify({
    code: 0,
    msg: 'ok',
    trace_id: '8b1e0a9c1d2f4e5a',
    data: { batch_id: 'b0000001-1111-2222-3333-444455556666', extract_result: [item] },
  });
}

/** 3 页扫描件的 content_list（真实形状：text / text_level / bbox / page_idx） */
const CONTENT_LIST_3P = JSON.stringify([
  { type: 'text', text: '第一章 数据结构绪论', text_level: 2, bbox: [80, 60, 400, 90], page_idx: 0 },
  { type: 'text', text: '数据结构研究数据的组织与操作。', bbox: [80, 100, 480, 130], page_idx: 0 },
  { type: 'text', text: '线性表是最简单的一种结构。', bbox: [80, 60, 480, 90], page_idx: 1 },
  { type: 'text', text: '栈与队列都是受限的线性表。', bbox: [80, 60, 480, 90], page_idx: 2 },
]);

const CONTENT_LIST_2P = JSON.stringify([
  { type: 'text', text: '只有两页。', bbox: [0, 0, 10, 10], page_idx: 0 },
  { type: 'text', text: '第二页。', bbox: [0, 0, 10, 10], page_idx: 1 },
]);

/** 1×1 的 PNG，用来验「从 data URI 量尺寸」 */
const PNG_1X1 =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

interface FakeCall {
  method: 'submit' | 'status' | 'download' | 'readFigure';
  input: Record<string, unknown>;
}

interface FakeOptions {
  submit?: Awaited<ReturnType<MineruCloudTransport['submit']>>;
  /** 依次返回的 status 结果；最后一个复用 */
  statuses?: Awaited<ReturnType<MineruCloudTransport['status']>>[];
  download?: Awaited<ReturnType<MineruCloudTransport['download']>>;
  readFigure?: Awaited<ReturnType<MineruCloudTransport['readFigure']>>;
}

function makeTransport(opts: FakeOptions = {}): { transport: MineruCloudTransport; calls: FakeCall[] } {
  const calls: FakeCall[] = [];
  const statuses = opts.statuses ?? [
    { ok: true, httpStatus: 200, raw: statusRaw({ data_id: 'x', state: 'running', extract_progress: { extracted_pages: 1, total_pages: 3 } }) },
    { ok: true, httpStatus: 200, raw: statusRaw({ data_id: 'x', state: 'done', full_zip_url: 'https://cdn-mineru.openxlab.org.cn/x.zip' }) },
  ];
  let statusAt = 0;

  const transport: MineruCloudTransport = {
    available: true,
    submit: async (input) => {
      calls.push({ method: 'submit', input: { ...input } });
      return opts.submit ?? { ok: true, raw: SUBMIT_RAW, putStatus: 200 };
    },
    status: async (input) => {
      calls.push({ method: 'status', input: { ...input } });
      const res = statuses[Math.min(statusAt, statuses.length - 1)];
      statusAt += 1;
      return res;
    },
    download: async (input) => {
      calls.push({ method: 'download', input: { ...input } });
      return (
        opts.download ?? {
          ok: true,
          dir: '/tmp/mineru-cloud/b0000001',
          contentList: [{ name: 'doc_content_list.json', text: CONTENT_LIST_3P }],
          images: [],
          entries: 6,
          skipped: [],
        }
      );
    },
    readFigure: async (input) => {
      calls.push({ method: 'readFigure', input: { ...input } });
      return opts.readFigure ?? { ok: true, dataUri: PNG_1X1 };
    },
  };

  return { transport, calls };
}

let storage: MemoryStorage;
let sources: SourceService;
let jobs: CloudJobService;

beforeEach(() => {
  storage = new MemoryStorage();
  sources = new SourceService(storage);
  jobs = new CloudJobService(storage);
});

/** 造一份 3 页扫描件（无文本层，带原件字节） */
async function scannedSource() {
  return sources.importBuffer('扫描件.pdf', fixture('scanned.pdf'));
}

function baseOptions(
  source: Awaited<ReturnType<typeof scannedSource>>,
  transport: MineruCloudTransport,
  extra: Partial<CloudRunOptions> = {},
): CloudRunOptions {
  return {
    source,
    sourceService: sources,
    token: 'tok-abc123',
    jobs,
    transport,
    sleep: async () => {},
    ...extra,
  };
}

describe('正常链路：提交 → 轮询 → 下载 → 写回 → 标记已落库', () => {
  it('★ 3 页扫描件解析后正文按页写回，tier/producer 如实记成云端的', async () => {
    const source = await scannedSource();
    const { transport, calls } = makeTransport();
    const phases: CloudRunPhase[] = [];

    const outcome = await startCloudConversion(
      baseOptions(source, transport, {
        onProgress: (p) => {
          if (phases[phases.length - 1] !== p.phase) phases.push(p.phase);
        },
      }),
    );

    expect(outcome.report.pageCount).toBe(3);
    expect(outcome.report.tier).toBe('cloud');
    expect(outcome.report.producer).toBe('mineru-cloud-vlm');
    expect(outcome.report.pagesWithText).toBe(3);

    /* 正文真的进库了，且按页一一对应 */
    const segments = await sources.getSegments(source.id);
    const byPage = new Map(segments.map((s) => [s.page, s.text]));
    expect(byPage.get(1)).toContain('数据结构绪论');
    expect(byPage.get(2)).toContain('线性表');
    expect(byPage.get(3)).toContain('栈与队列');

    /* 资料的文本状态从「无文本层」变成可检索 */
    const after = await sources.get(source.id);
    expect(after?.textStatus).toBe('ready');

    /* 提交流程：一次 submit，两次 status，一次 download */
    expect(calls.filter((c) => c.method === 'submit')).toHaveLength(1);
    expect(calls.filter((c) => c.method === 'status').length).toBeGreaterThanOrEqual(2);
    expect(calls.filter((c) => c.method === 'download')).toHaveLength(1);

    /* 界面能看到的阶段顺序 */
    expect(phases).toEqual(['submitting', 'polling', 'downloading', 'writing', 'done']);
  });

  it('落库完成后作业被标记 ingested，不再轮询（铁律③）', async () => {
    const source = await scannedSource();
    const { transport } = makeTransport();

    await startCloudConversion(baseOptions(source, transport));

    const job = await jobs.get(source.id);
    expect(job?.ingested).toBe(true);
    expect(job?.state).toBe('done');
    expect(await jobs.listActiveJobs()).toHaveLength(0);
  });

  it('进度文案带上真实页数（实测 extract_progress 是可选字段）', async () => {
    const source = await scannedSource();
    const { transport } = makeTransport();
    const messages: string[] = [];

    await startCloudConversion(
      baseOptions(source, transport, {
        onProgress: (p) => {
          if (p.phase === 'polling') messages.push(p.message);
        },
      }),
    );

    expect(messages.some((m) => m.includes('1/3'))).toBe(true);
  });

  it('先 onWritten 再取图：正文就绪后界面可以马上放开', async () => {
    const source = await scannedSource();
    const { transport } = makeTransport();
    const order: string[] = [];

    await startCloudConversion(
      baseOptions(source, transport, {
        onWritten: (report) => {
          order.push(`written:${report.pagesWithText}`);
        },
      }),
    );

    expect(order).toEqual(['written:3']);
  });
});

describe('提交前的拦截（省下一次不可撤销的上传）', () => {
  it('没有 Token 直接拒绝，且一个请求都不发', async () => {
    const source = await scannedSource();
    const { transport, calls } = makeTransport();

    await expect(startCloudConversion(baseOptions(source, transport, { token: '  ' }))).rejects.toMatchObject({
      kind: 'no-token',
    });
    expect(calls).toHaveLength(0);
  });

  it('拿不到原 PDF 页数时不许提交（铁律①：没有基准就没法核对）', async () => {
    const scanned = await scannedSource();
    const source = { ...scanned, pageCount: null };
    const { transport, calls } = makeTransport();

    await expect(startCloudConversion(baseOptions(source, transport))).rejects.toMatchObject({
      kind: 'no-page-count',
    });
    expect(calls).toHaveLength(0);
  });

  it('资料已有没走完的云端任务时拒绝重复提交（铁律②）', async () => {
    const source = await scannedSource();
    await jobs.beginJob(source.id, { batchId: 'b-existing-0001', pages: 3 });
    const { transport, calls } = makeTransport();

    const err = await startCloudConversion(baseOptions(source, transport)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(MineruCloudError);
    expect((err as MineruCloudError).kind).toBe('already-running');
    /* 文案直接来自 describeJob，界面不用自己拼 */
    expect((err as MineruCloudError).message).toBe(describeJob((await jobs.get(source.id))!));
    expect(calls).toHaveLength(0);
  });

  it('超过 200MB 的文件在本地就拦下，不上传', async () => {
    const source = await scannedSource();
    const { transport, calls } = makeTransport();
    const huge = { ...source, byteSize: 201 * 1024 * 1024 };

    /* byteSize 只是记录值，真正的检查在 checkFileSize(bytes.byteLength)。
       用一份把字节撑大的假 sourceService 触发 */
    const bigBytes = new Uint8Array(201 * 1024 * 1024);
    const fakeService = {
      ...sources,
      getOriginalFile: async () => bigBytes,
    } as unknown as SourceService;

    await expect(
      startCloudConversion(
        baseOptions(source, transport, { source: huge, sourceService: fakeService }),
      ),
    ).rejects.toMatchObject({ kind: 'too-large' });
    expect(calls).toHaveLength(0);
  });

  it('超过 600 页的资料直接拒绝', async () => {
    const source = await scannedSource();
    const { transport, calls } = makeTransport();
    const many = { ...source, pageCount: 601 };

    await expect(startCloudConversion(baseOptions(source, transport, { source: many }))).rejects.toMatchObject({
      kind: 'too-many-pages',
    });
    expect(calls).toHaveLength(0);
  });

  it('库里没有原件字节时拒绝（云端只能上传原件）', async () => {
    const source = await scannedSource();
    const { transport } = makeTransport();
    const fakeService = { ...sources, getOriginalFile: async () => null } as unknown as SourceService;

    await expect(
      startCloudConversion(baseOptions(source, transport, { sourceService: fakeService })),
    ).rejects.toMatchObject({ kind: 'no-file' });
  });
});

describe('铁律①：页数必须 1:1，不一致整批放弃', () => {
  it('★ 云端只回 2 页而原 PDF 是 3 页：整批拒绝，两侧数字都报出来', async () => {
    const source = await scannedSource();
    const { transport } = makeTransport({
      download: {
        ok: true,
        dir: '/tmp/mineru-cloud/b0000001',
        contentList: [{ name: 'doc_content_list.json', text: CONTENT_LIST_2P }],
        images: [],
        entries: 6,
        skipped: [],
      },
    });

    const err = await startCloudConversion(baseOptions(source, transport)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(MineruCloudError);
    expect((err as MineruCloudError).kind).toBe('page-count-mismatch');
    expect((err as MineruCloudError).message).toContain('2');
    expect((err as MineruCloudError).message).toContain('3');

    /* 一页都没写：资料仍然是「无文本层」 */
    const after = await sources.get(source.id);
    expect(after?.textStatus).toBe('no-text-layer');
    /* 导入时的空占位段还在，但没有任何一页被写入云端文字 */
    const segments = await sources.getSegments(source.id);
    expect(segments.every((s) => s.text === '')).toBe(true);

    /* 但作业被标记失败，用户可以重试（铁律③） */
    const job = await jobs.get(source.id);
    expect(job?.state).toBe('failed');
    expect(job?.ingested).toBe(false);
  });

  it('zip 里没有 content_list.json 时直接报错，不做部分落库', async () => {
    const source = await scannedSource();
    const { transport } = makeTransport({
      download: {
        ok: true,
        dir: '/tmp/mineru-cloud/b0000001',
        contentList: [{ name: 'doc_content_list_v2.json', text: '[]' }],
        images: [],
        entries: 6,
        skipped: [],
      },
    });

    await expect(startCloudConversion(baseOptions(source, transport))).rejects.toBeInstanceOf(MineruCloudError);
    const segments = await sources.getSegments(source.id);
    expect(segments.every((s) => s.text === '')).toBe(true);
  });

  it('结果里一页文字都没有时不置 ready（沿用既有防线）', async () => {
    const source = await scannedSource();
    const noiseOnly = JSON.stringify([
      { type: 'page_number', text: '1', bbox: [0, 0, 1, 1], page_idx: 0 },
      { type: 'page_number', text: '2', bbox: [0, 0, 1, 1], page_idx: 1 },
      { type: 'page_number', text: '3', bbox: [0, 0, 1, 1], page_idx: 2 },
    ]);
    const { transport } = makeTransport({
      download: {
        ok: true,
        dir: '/tmp/mineru-cloud/b0000001',
        contentList: [{ name: 'doc_content_list.json', text: noiseOnly }],
        images: [],
        entries: 6,
        skipped: [],
      },
    });

    await expect(startCloudConversion(baseOptions(source, transport))).rejects.toThrow(/一页文字都没有/);

    const after = await sources.get(source.id);
    expect(after?.textStatus).toBe('no-text-layer');
    expect((await jobs.get(source.id))?.state).toBe('failed');
  });
});

describe('失败与重试（铁律③）', () => {
  it('云端 state=failed：原因写进作业，资料不被改动', async () => {
    const source = await scannedSource();
    const { transport } = makeTransport({
      statuses: [
        {
          ok: true,
          httpStatus: 200,
          raw: statusRaw({ data_id: 'x', state: 'failed', err_msg: 'page 2 is broken' }),
        },
      ],
    });

    await expect(startCloudConversion(baseOptions(source, transport))).rejects.toMatchObject({
      kind: 'api-error',
    });

    const job = await jobs.get(source.id);
    expect(job?.state).toBe('failed');
    expect(job?.error).toContain('page 2 is broken');
    expect((await sources.get(source.id))?.textStatus).toBe('no-text-layer');
  });

  it('失败后可以重试：第二次提交覆盖旧记录并跑通', async () => {
    const source = await scannedSource();
    const first = makeTransport({
      statuses: [
        { ok: true, httpStatus: 200, raw: statusRaw({ data_id: 'x', state: 'failed', err_msg: '上游抖动' }) },
      ],
    });
    await expect(startCloudConversion(baseOptions(source, first.transport))).rejects.toBeInstanceOf(MineruCloudError);

    const second = makeTransport();
    const outcome = await startCloudConversion(baseOptions(source, second.transport));

    expect(outcome.report.pagesWithText).toBe(3);
    expect((await jobs.get(source.id))?.ingested).toBe(true);
  });

  it('查询进度偶发失败会重试，不把一次网络抖动当成失败', async () => {
    const source = await scannedSource();
    const { transport } = makeTransport({
      statuses: [
        { ok: false, kind: 'network', message: '连接被重置' },
        { ok: false, kind: 'network', message: '连接被重置' },
        { ok: true, httpStatus: 200, raw: statusRaw({ data_id: 'x', state: 'done', full_zip_url: 'https://cdn-mineru.openxlab.org.cn/x.zip' }) },
      ],
    });

    const outcome = await startCloudConversion(baseOptions(source, transport));
    expect(outcome.report.pagesWithText).toBe(3);
  });

  it('连续三次查询失败才放弃，且原因里没有 token 明文（铁律③）', async () => {
    const source = await scannedSource();
    const { transport } = makeTransport({
      statuses: [{ ok: false, kind: 'network', message: 'Authorization: Bearer tok-abc123 被拒' }],
    });

    const err = await startCloudConversion(baseOptions(source, transport)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(MineruCloudError);
    expect((err as Error).message).not.toContain('tok-abc123');
    expect((await jobs.get(source.id))?.error ?? '').not.toContain('tok-abc123');
  });

  it('超过 30 分钟没有结果按超时处理，文案说明任务可能仍在跑', async () => {
    const source = await scannedSource();
    const { transport } = makeTransport({
      statuses: [
        { ok: true, httpStatus: 200, raw: statusRaw({ data_id: 'x', state: 'running' }) },
      ],
    });

    const err = await startCloudConversion(
      baseOptions(source, transport, { now: () => Date.now() + 31 * 60 * 1000 }),
    ).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(MineruCloudError);
    expect((err as MineruCloudError).kind).toBe('timeout');
    expect((err as Error).message).toContain('稍后重试');
    expect((await jobs.get(source.id))?.state).toBe('failed');
  });

  it('提交失败时不留一条「正在跑」的假记录', async () => {
    const source = await scannedSource();
    const { transport } = makeTransport({
      submit: { ok: false, kind: 'http-error', message: 'HTTP 500' },
    });

    await expect(startCloudConversion(baseOptions(source, transport))).rejects.toBeInstanceOf(MineruCloudError);
    expect(await jobs.get(source.id)).toBeNull();
    expect(await jobs.listActiveJobs()).toHaveLength(0);
  });
});

describe('恢复：关掉应用再打开接着跑（铁律①）', () => {
  it('★ 已有 pending 作业时，resume 不再提交、不再上传，直接接着轮询', async () => {
    const source = await scannedSource();
    await jobs.beginJob(source.id, { batchId: 'b-resume-0001', pages: 3 });
    const { transport, calls } = makeTransport();

    const outcome = await resumeCloudConversion(baseOptions(source, transport));

    expect(outcome).not.toBeNull();
    expect(outcome?.report.pagesWithText).toBe(3);
    expect(calls.filter((c) => c.method === 'submit')).toHaveLength(0);
    expect(calls.filter((c) => c.method === 'status').length).toBeGreaterThanOrEqual(1);
  });

  it('没有可续的作业时返回 null（界面据此显示正常按钮）', async () => {
    const source = await scannedSource();
    const { transport } = makeTransport();
    expect(await resumeCloudConversion(baseOptions(source, transport))).toBeNull();
  });

  it('done 但还没落库的作业：resume 只补收尾，不重新提交', async () => {
    const source = await scannedSource();
    await jobs.beginJob(source.id, { batchId: 'b-done-0001', pages: 3 });
    await jobs.applyStatus(source.id, { state: 'done' });
    const { transport, calls } = makeTransport({
      statuses: [
        {
          ok: true,
          httpStatus: 200,
          raw: statusRaw({ data_id: 'x', state: 'done', full_zip_url: 'https://cdn-mineru.openxlab.org.cn/x.zip' }),
        },
      ],
    });

    const outcome = await resumeCloudConversion(baseOptions(source, transport));
    expect(outcome?.report.pagesWithText).toBe(3);
    expect(calls.filter((c) => c.method === 'submit')).toHaveLength(0);
    expect((await jobs.get(source.id))?.ingested).toBe(true);
  });

  it('resume 时没有 Token 就什么也不做', async () => {
    const source = await scannedSource();
    await jobs.beginJob(source.id, { batchId: 'b-resume-0002', pages: 3 });
    const { transport, calls } = makeTransport();

    expect(await resumeCloudConversion(baseOptions(source, transport, { token: '' }))).toBeNull();
    expect(calls).toHaveLength(0);
  });

  it('作业记录里带出来的说明直接可显示', async () => {
    const source = await scannedSource();
    await jobs.beginJob(source.id, { batchId: 'b-resume-0003', pages: 3 });
    const job = await jobs.get(source.id);
    expect(describeJob(job!)).toContain('云端');
  });
});

describe('插图（P-C3）', () => {
  it('★ content_list 里的 image 块会写回插图，并如实记账', async () => {
    const source = await scannedSource();
    const withImage = JSON.stringify([
      { type: 'text', text: '第一章 数据结构绪论', text_level: 2, bbox: [80, 60, 400, 90], page_idx: 0 },
      {
        type: 'image',
        img_path: 'images/abc123.jpg',
        image_caption: ['图 1-1 线性表'],
        bbox: [100, 200, 300, 400],
        page_idx: 0,
      },
      { type: 'text', text: '线性表是最简单的一种结构。', bbox: [80, 60, 480, 90], page_idx: 1 },
      { type: 'text', text: '栈与队列都是受限的线性表。', bbox: [80, 60, 480, 90], page_idx: 2 },
    ]);

    const { transport, calls } = makeTransport({
      download: {
        ok: true,
        dir: '/tmp/mineru-cloud/b0000001',
        contentList: [{ name: 'doc_content_list.json', text: withImage }],
        images: [{ name: 'images/abc123.jpg', path: '/tmp/mineru-cloud/b0000001/images/abc123.jpg', size: 1234 }],
        entries: 7,
        skipped: [],
      },
    });

    const outcome = await startCloudConversion(baseOptions(source, transport));

    expect(outcome.figures).toHaveLength(1);
    expect(outcome.figures[0].name).toBe('images/abc123.jpg');
    expect(outcome.figureReport?.stored).toBe(1);
    expect(outcome.figureReport?.failed).toBe(0);
    expect(calls.filter((c) => c.method === 'readFigure')).toHaveLength(1);

    /* 图进了插图存储，阅读器才拿得到 */
    const stored = await storage.getAll('sourceImages');
    expect(stored.some((img) => img.sourceId === source.id)).toBe(true);
  });

  it('取图失败不阻塞正文：正文已写回，失败如实计数', async () => {
    const source = await scannedSource();
    const withImage = JSON.stringify([
      { type: 'text', text: '第一章 数据结构绪论', text_level: 2, bbox: [80, 60, 400, 90], page_idx: 0 },
      { type: 'image', img_path: 'images/missing.jpg', bbox: [100, 200, 300, 400], page_idx: 0 },
      { type: 'text', text: '第二页正文。', bbox: [0, 0, 1, 1], page_idx: 1 },
      { type: 'text', text: '第三页正文。', bbox: [0, 0, 1, 1], page_idx: 2 },
    ]);

    const { transport } = makeTransport({
      download: {
        ok: true,
        dir: '/tmp/mineru-cloud/b0000001',
        contentList: [{ name: 'doc_content_list.json', text: withImage }],
        images: [],
        entries: 6,
        skipped: [],
      },
      readFigure: { ok: false, kind: 'not-found', message: '解压目录里没有这张图' },
    });

    const outcome = await startCloudConversion(baseOptions(source, transport));

    expect(outcome.report.pagesWithText).toBeGreaterThan(0);
    expect(outcome.figureReport?.failed).toBe(1);
    expect(outcome.figureReport?.stored).toBe(0);
    expect((await sources.get(source.id))?.textStatus).toBe('ready');
  });
});

describe('从 data URI 量尺寸（阅读器占位要用）', () => {
  it('PNG 读得出宽高与字节数', () => {
    const size = measureDataUri(PNG_1X1);
    expect(size).toEqual({ width: 1, height: 1, byteSize: 70 });
  });

  it('JPEG 从 SOF 段读宽高', () => {
    /* FFD8 | FFC0 len=0x0011 precision=8 h=0x0100 w=0x0120 */
    const jpeg = new Uint8Array([
      0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x01, 0x00, 0x01, 0x20, 0x03, 0x01, 0x11, 0x00, 0x02,
      0x11, 0x00, 0x03, 0x11, 0x00, 0xff, 0xd9,
    ]);
    const b64 = Buffer.from(jpeg).toString('base64');
    expect(measureDataUri(`data:image/jpeg;base64,${b64}`)).toEqual({
      width: 0x0120,
      height: 0x0100,
      byteSize: jpeg.byteLength,
    });
  });

  it('认不出来时返回 0，不编一个尺寸', () => {
    const b64 = Buffer.from(new Uint8Array([1, 2, 3, 4, 5])).toString('base64');
    expect(measureDataUri(`data:image/jpeg;base64,${b64}`)).toMatchObject({ width: 0, height: 0 });
  });
});

/**
 * 分片解析（2026-11-30）。
 *
 * 用户原话：「未解析完全的文件解析不了，把分片解析的功能一起做进去吧」。
 * 这里验的是一条**端到端**的口径链：
 *   1. 界面给的页范围 → submit 的 `pageRanges`（主进程再拼成 `page_ranges`）
 *   2. 页范围 → 作业记录里的 `range`（重启后靠它算偏移）
 *   3. 云端返回的段内 `page_idx` + 偏移 → 写回**第 5-7 页**，其它页原样不动
 * 任何一环断掉，正文就会整批写错页 —— 而且页数对得上，1:1 核对拦不住。
 */
describe('分片解析：页范围一路传到写回，且只覆盖选中的页', () => {
  /** 50 页教材（有文字层 —— 「没解析完」的典型形态） */
  async function bookSource() {
    return sources.importBuffer('教材.pdf', fixture('large-50p.pdf'));
  }

  it('★ 选 5-7 页：submit 带 pageRanges、作业记 range、只覆盖第 5/6/7 页', async () => {
    const source = await bookSource();
    expect(source.pageCount).toBe(50);

    const before = new Map((await sources.getSegments(source.id)).map((s) => [s.page, s.text]));
    const { transport, calls } = makeTransport();
    const phases: CloudRunPhase[] = [];

    const outcome = await startCloudConversion(
      baseOptions(source, transport, {
        range: { from: 5, to: 7 },
        onProgress: (p) => {
          if (phases[phases.length - 1] !== p.phase) phases.push(p.phase);
        },
      }),
    );

    /* ① 上传时就告诉云端只解析这一段 */
    const submit = calls.find((c) => c.method === 'submit');
    expect(submit?.input.pageRanges).toBe('5-7');
    /* 提交的仍然是整份原件字节（不拆文件） */
    expect((submit?.input.bytes as ArrayBuffer).byteLength).toBeGreaterThan(1000);

    /* ② 作业记录里存下范围，恢复时才知道偏移 */
    const job = await jobs.get(source.id);
    expect(job?.range).toEqual({ from: 5, to: 7 });
    expect(job?.pages).toBe(3);
    expect(job?.ingested).toBe(true);

    /* ③ 云端给的是段内 0..2，写回必须是绝对页 5/6/7 */
    const after = new Map((await sources.getSegments(source.id)).map((s) => [s.page, s.text]));
    expect(after.get(5)).toContain('数据结构绪论');
    expect(after.get(6)).toContain('线性表');
    expect(after.get(7)).toContain('栈与队列');

    /* 段外的页一个都没被改（分片是补齐，不是重写整本） */
    expect(after.get(1)).toBe(before.get(1));
    expect(after.get(4)).toBe(before.get(4));
    expect(after.get(8)).toBe(before.get(8));

    expect(outcome.report.tier).toBe('cloud');
    /*
     * 报告里的 pageCount 是「这次写回覆盖到的最后一页」= 7，不是原 PDF 的 50。
     * 这是既有 merge 口径（报告描述这一次解析，不是整本书），别改成 50。
     */
    expect(outcome.report.pageCount).toBe(7);
    expect(phases).toEqual(['submitting', 'polling', 'downloading', 'writing', 'done']);
  });

  it('整份解析不给 pageRanges（undefined，不是空串）', async () => {
    const source = await scannedSource();
    const { transport, calls } = makeTransport();
    await startCloudConversion(baseOptions(source, transport));

    const submit = calls.find((c) => c.method === 'submit');
    expect(submit?.input.pageRanges).toBeUndefined();
    expect(await jobs.get(source.id)).not.toHaveProperty('range');
  });

  it('页范围超出总页数：当场拒绝，一个请求都不发', async () => {
    const source = await bookSource();
    const { transport, calls } = makeTransport();

    await expect(
      startCloudConversion(baseOptions(source, transport, { range: { from: 49, to: 60 } })),
    ).rejects.toThrowError(/超出了这份 PDF 的 50 页/);
    expect(calls).toHaveLength(0);
    expect(await jobs.get(source.id)).toBeNull();
  });

  it('恢复轮询时偏移从作业记录里取（调用方手里没有 range 也能写对页）', async () => {
    const source = await bookSource();
    /* 模拟「上次跑到一半关了应用」：记录在，正文还没落库 */
    await jobs.beginJob(source.id, { batchId: 'b0000001-1111-2222-3333-444455556666', pages: 3, range: { from: 5, to: 7 } });
    await jobs.applyStatus(source.id, { state: 'running', extracted: 2, total: 3 });

    const { transport, calls } = makeTransport();
    const outcome = await resumeCloudConversion(baseOptions(source, transport));

    expect(outcome).not.toBeNull();
    /* 恢复不该再上传一次（那会重复扣页） */
    expect(calls.filter((c) => c.method === 'submit')).toHaveLength(0);

    const after = new Map((await sources.getSegments(source.id)).map((s) => [s.page, s.text]));
    expect(after.get(5)).toContain('数据结构绪论');
    expect(after.get(7)).toContain('栈与队列');
    /* 云端第 3 页那句只可能出现在 7 页，不可能跑到第 1 页去 */
    expect(after.get(1)).not.toContain('栈与队列都是受限的线性表');
  });
});
