import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { SettingsRecord } from '../model.ts';
import { IndexedDbStorage } from '../storage/indexeddb-storage.ts';
import { MemoryStorage } from '../storage/memory-storage.ts';
import { STORES } from '../storage/types.ts';
import type { StorageAdapter } from '../storage/types.ts';
import {
  CLOUD_JOB_KEY_PREFIX,
  CloudJobService,
  canTransition,
  cloudJobKey,
  describeJob,
  parseCloudJobRecord,
  shouldPoll,
} from './cloud-jobs.ts';
import type { BeginCloudJobResult, MineruCloudJob } from './cloud-jobs.ts';

/**
 * 两套存储跑同一组用例（照 storage.test.ts 的做法）。
 *
 * 作业记录是页面刷新后恢复轮询的唯一依据，所以「在内存里对、在 IndexedDB
 * 里不对」这种偏差不能等到用户切环境才暴露。
 */
const factories: Array<{ name: string; make: () => StorageAdapter }> = [
  { name: 'MemoryStorage', make: () => new MemoryStorage() },
  { name: 'IndexedDbStorage', make: () => new IndexedDbStorage() },
];

function baseJob(over: Partial<MineruCloudJob> = {}): MineruCloudJob {
  return {
    batchId: 'b1',
    state: 'running',
    pages: 12,
    error: null,
    ingested: false,
    createdAt: 1_000,
    updatedAt: 1_000,
    ...over,
  };
}

function expectOk(result: BeginCloudJobResult): MineruCloudJob {
  if (!result.ok) throw new Error(`期望 beginJob 成功，实际是 ${result.reason}`);
  return result.job;
}

for (const factory of factories) {
  describe(`CloudJobService · ${factory.name}`, () => {
    let storage: StorageAdapter;
    let service: CloudJobService;
    let clock: { t: number };

    beforeEach(async () => {
      storage = factory.make();
      await storage.init();
      // IndexedDB 在用例之间共享同一个库，必须清干净；内存实现本来就是新的。
      for (const store of STORES) await storage.clear(store);
      clock = { t: 1_000 };
      service = new CloudJobService(storage, () => clock.t);
    });

    afterEach(() => {
      if (storage instanceof IndexedDbStorage) storage.close();
    });

    /* ---------------- 铁律②：同一 source 只允许一个进行中任务 ---------------- */

    it('beginJob 首次创建 pending 作业，key 落在 settings 分区的约定前缀下', async () => {
      const job = expectOk(await service.beginJob('s1', { batchId: 'b1', pages: 12 }));

      expect(job).toMatchObject({
        batchId: 'b1',
        state: 'pending',
        pages: 12,
        error: null,
        ingested: false,
        createdAt: 1_000,
        updatedAt: 1_000,
      });
      expect(cloudJobKey('s1')).toBe(`${CLOUD_JOB_KEY_PREFIX}s1`);
      // 记录本身确实写进了 settings（而不是只存在于返回值里）
      expect(await storage.get('settings', cloudJobKey('s1'))).not.toBeNull();
      expect(await service.get('s1')).toEqual(job);
    });

    it('beginJob 遇到 pending 作业返回 already-running，且不覆盖原批次（铁律②）', async () => {
      const first = expectOk(await service.beginJob('s1', { batchId: 'b1', pages: 12 }));
      clock.t = 2_000;

      const second = await service.beginJob('s1', { batchId: 'b2', pages: 12 });

      expect(second.ok).toBe(false);
      if (second.ok) throw new Error('不应允许第二个进行中任务');
      expect(second.reason).toBe('already-running');
      expect(second.job).toEqual(first);
      expect((await service.get('s1'))?.batchId).toBe('b1');
    });

    it('running / converting 进行中也同样拦住重复提交（铁律②）', async () => {
      expectOk(await service.beginJob('s1', { batchId: 'b1', pages: 5 }));

      await service.applyStatus('s1', { state: 'running' });
      const blockedRunning = await service.beginJob('s1', { batchId: 'b2', pages: 5 });
      expect(blockedRunning.ok).toBe(false);

      await service.applyStatus('s1', { state: 'converting' });
      const blockedConverting = await service.beginJob('s1', { batchId: 'b3', pages: 5 });
      expect(blockedConverting.ok).toBe(false);

      if (blockedConverting.ok) throw new Error('不应允许第二个进行中任务');
      expect(blockedConverting.reason).toBe('already-running');
      expect((await service.get('s1'))?.batchId).toBe('b1');
    });

    it('done 但还没落库时也拦住重新提交，避免丢掉已付款的结果（铁律②）', async () => {
      expectOk(await service.beginJob('s1', { batchId: 'b1', pages: 3 }));
      await service.applyStatus('s1', { state: 'done' });

      const blocked = await service.beginJob('s1', { batchId: 'b2', pages: 3 });

      expect(blocked.ok).toBe(false);
      if (blocked.ok) throw new Error('结果未落库时不应允许重新提交');
      expect(blocked.reason).toBe('already-running');
      expect(blocked.job.state).toBe('done');
    });

    it('beginJob 在已有 failed 作业时覆盖它（铁律③ 失败可重试）', async () => {
      expectOk(await service.beginJob('s1', { batchId: 'b1', pages: 12 }));
      await service.markFailed('s1', '上次超时');
      clock.t = 5_000;

      const retry = expectOk(await service.beginJob('s1', { batchId: 'b2', pages: 12 }));

      expect(retry).toMatchObject({
        batchId: 'b2',
        state: 'pending',
        error: null,
        ingested: false,
        createdAt: 5_000,
        updatedAt: 5_000,
      });
      expect(await service.get('s1')).toEqual(retry);
    });

    /* ---------------- 铁律①：页面加载即恢复 ---------------- */

    it('findResumableJob 返回 pending / running / converting 且未落库的作业（铁律①）', async () => {
      const pending = expectOk(await service.beginJob('p', { batchId: 'bp', pages: 4 }));
      expect(await service.findResumableJob('p')).toEqual(pending);

      expectOk(await service.beginJob('r', { batchId: 'br', pages: 4 }));
      await service.applyStatus('r', { state: 'running' });
      expect((await service.findResumableJob('r'))?.state).toBe('running');

      expectOk(await service.beginJob('c', { batchId: 'bc', pages: 4 }));
      await service.applyStatus('c', { state: 'running' });
      await service.applyStatus('c', { state: 'converting' });
      expect((await service.findResumableJob('c'))?.state).toBe('converting');
    });

    it('findResumableJob 对 done+已落库 / failed / 无记录 返回 null（铁律①）', async () => {
      expectOk(await service.beginJob('done', { batchId: 'bd', pages: 4 }));
      await service.applyStatus('done', { state: 'done' });
      await service.markIngested('done');
      expect(await service.findResumableJob('done')).toBeNull();

      expectOk(await service.beginJob('failed', { batchId: 'bf', pages: 4 }));
      await service.markFailed('failed', '页数不符');
      expect(await service.findResumableJob('failed')).toBeNull();

      expect(await service.findResumableJob('missing')).toBeNull();
    });

    it('done 但未落库不轮询，只靠记录留着 batchId 继续收尾（铁律①的边界）', async () => {
      expectOk(await service.beginJob('s1', { batchId: 'b1', pages: 3 }));
      const done = await service.applyStatus('s1', { state: 'done' });

      expect(done?.state).toBe('done');
      expect(shouldPoll(done!)).toBe(false);
      // 不在「恢复轮询」的名单里，但记录仍然在，listAllJobs 能找到它继续写回
      expect(await service.findResumableJob('s1')).toBeNull();
      expect((await service.listAllJobs()).map((e) => e.sourceId)).toEqual(['s1']);
    });

    /* ---------------- 铁律③：失败可重试 / done 且 ingested 不再轮询 ---------------- */

    it('done 且 ingested 后 shouldPoll=false，文案从「正在写入」改成「已写入本地」（铁律③）', async () => {
      expectOk(await service.beginJob('s1', { batchId: 'b1', pages: 12 }));
      await service.applyStatus('s1', { state: 'running' });
      clock.t = 2_000;
      const done = await service.applyStatus('s1', { state: 'done', extracted: 12, total: 12 });

      expect(done?.state).toBe('done');
      expect(shouldPoll(done!)).toBe(false);
      expect(describeJob(done!)).toBe('云端解析完成，正在写入本地');

      clock.t = 3_000;
      const ingested = await service.markIngested('s1');

      expect(ingested).toMatchObject({ ingested: true, updatedAt: 3_000 });
      expect(shouldPoll(ingested!)).toBe(false);
      expect(describeJob(ingested!)).toBe('云端解析完成，已写入本地');
      expect((await service.get('s1'))?.ingested).toBe(true);
    });

    it('markIngested 只在 done 后生效，未拿到结果时不会误标已落库（铁律③）', async () => {
      expectOk(await service.beginJob('s1', { batchId: 'b1', pages: 3 }));

      const stillPending = await service.markIngested('s1');

      expect(stillPending?.ingested).toBe(false);
      expect(shouldPoll(stillPending!)).toBe(true);
    });

    it('markFailed 写回原因并推进 updatedAt，之后可以重试（铁律③）', async () => {
      expectOk(await service.beginJob('s1', { batchId: 'b1', pages: 12 }));
      clock.t = 2_000;

      const failed = await service.markFailed('s1', '  网络超时，稍后重试  ');

      expect(failed).not.toBeNull();
      expect(failed).toMatchObject({
        state: 'failed',
        error: '网络超时，稍后重试',
        updatedAt: 2_000,
      });
      expect(shouldPoll(failed!)).toBe(false);
      expect(describeJob(failed!)).toBe('云端解析失败：网络超时，稍后重试');

      clock.t = 3_000;
      const retry = expectOk(await service.beginJob('s1', { batchId: 'b2', pages: 12 }));
      expect(retry).toMatchObject({ batchId: 'b2', state: 'pending', error: null });
    });

    /* ---------------- 状态机与进度写回 ---------------- */

    it('状态只许向前：done 之后迟到的 running 不会把记录拉回去', async () => {
      expectOk(await service.beginJob('s1', { batchId: 'b1', pages: 3 }));
      await service.applyStatus('s1', { state: 'running' });
      clock.t = 1_500;
      const done = await service.applyStatus('s1', { state: 'done' });
      clock.t = 2_000;

      const late = await service.applyStatus('s1', { state: 'running' });

      expect(late?.state).toBe('done');
      expect(late?.updatedAt).toBe(done?.updatedAt);
      expect((await service.get('s1'))?.state).toBe('done');
    });

    it('pending 可以直接跳到 done（实测云端会跳过 converting）', async () => {
      expectOk(await service.beginJob('s1', { batchId: 'b1', pages: 3 }));

      const done = await service.applyStatus('s1', { state: 'done' });

      expect(done?.state).toBe('done');
      expect((await service.get('s1'))?.state).toBe('done');
    });

    it('轮询没带页数时保留已有进度，不把数字冲掉', async () => {
      expectOk(await service.beginJob('s1', { batchId: 'b1', pages: 12 }));
      await service.applyStatus('s1', { state: 'running', extracted: 3, total: 12 });

      const noProgress = await service.applyStatus('s1', { state: 'running' });

      expect(noProgress).toMatchObject({ extracted: 3, total: 12 });
    });

    /* ---------------- 列表与清理 ---------------- */

    it('listActiveJobs 只返回未收尾作业，损坏记录与其他 setting 被忽略', async () => {
      // 真实的 app 设置记录：不能因为它也住 settings 分区就被当成作业
      await storage.put('settings', { id: 'app' } as unknown as SettingsRecord);

      expectOk(await service.beginJob('active', { batchId: 'ba', pages: 3 }));

      expectOk(await service.beginJob('failed', { batchId: 'bf', pages: 3 }));
      await service.markFailed('failed', '配额不足');

      expectOk(await service.beginJob('done', { batchId: 'bd', pages: 3 }));
      await service.applyStatus('done', { state: 'done' });
      await service.markIngested('done');

      // 损坏记录：有前缀但没有作业字段，不能让遍历抛错
      await storage.put('settings', { id: cloudJobKey('broken') } as unknown as SettingsRecord);

      const active = await service.listActiveJobs();
      expect(active.map((e) => e.sourceId)).toEqual(['active']);

      const all = await service.listAllJobs();
      expect(all.map((e) => e.sourceId).sort()).toEqual(['active', 'done', 'failed']);
    });

    it('clear 只删指定资料的作业，不影响其他资料', async () => {
      expectOk(await service.beginJob('s1', { batchId: 'b1', pages: 3 }));
      expectOk(await service.beginJob('s2', { batchId: 'b2', pages: 3 }));

      await service.clear('s1');

      expect(await service.get('s1')).toBeNull();
      expect((await service.get('s2'))?.batchId).toBe('b2');
    });
  });
}

/* ------------------------- 纯函数（不碰存储） ------------------------- */

describe('canTransition 状态迁移白名单', () => {
  it('允许沿 pending → running → converting → done 向前，也允许跳级', () => {
    expect(canTransition('pending', 'running')).toBe(true);
    expect(canTransition('running', 'converting')).toBe(true);
    expect(canTransition('converting', 'done')).toBe(true);
    // 实测会 pending 直接到 done；严格链式会把真实任务卡死
    expect(canTransition('pending', 'done')).toBe(true);
  });

  it('拦倒退、拦失败后自己好转，同状态放行用于刷新进度', () => {
    expect(canTransition('done', 'running')).toBe(false);
    expect(canTransition('converting', 'pending')).toBe(false);
    expect(canTransition('failed', 'running')).toBe(false);
    expect(canTransition('pending', 'pending')).toBe(true);
    expect(canTransition('running', 'failed')).toBe(true);
  });
});

describe('shouldPoll 判据', () => {
  it('进行中且未落库才轮询', () => {
    for (const state of ['pending', 'running', 'converting'] as const) {
      expect(shouldPoll(baseJob({ state }))).toBe(true);
    }
  });

  it('done / failed / 已落库都不轮询', () => {
    expect(shouldPoll(baseJob({ state: 'done' }))).toBe(false);
    expect(shouldPoll(baseJob({ state: 'failed' }))).toBe(false);
    expect(shouldPoll(baseJob({ state: 'done', ingested: true }))).toBe(false);
    // ingested 比 state 优先：哪怕状态还写着 running，落库完成也不该再查
    expect(shouldPoll(baseJob({ state: 'running', ingested: true }))).toBe(false);
  });
});

describe('describeJob 文案', () => {
  it('有页数时显示 3/12 页', () => {
    expect(describeJob(baseJob({ state: 'running', extracted: 3, total: 12 }))).toBe(
      '云端解析中 3/12 页',
    );
    expect(describeJob(baseJob({ state: 'converting', extracted: 4, total: 9 }))).toBe(
      '云端正在整理结果 4/9 页',
    );
  });

  it('extracted 缺失时降级成定性文案，不编造百分比', () => {
    // 实测进度响应里经常没有 extract_progress，这是常态而不是异常
    expect(describeJob(baseJob({ state: 'running' }))).toBe('云端解析中');
    // 只有已处理页数、没有总数时也不能写成 x/x
    expect(describeJob(baseJob({ state: 'running', extracted: 3 }))).toBe('云端解析中');
    // 只有总数同样不写
    expect(describeJob(baseJob({ state: 'running', total: 12 }))).toBe('云端解析中');
  });

  it('pending 用排队文案，不看页数', () => {
    expect(describeJob(baseJob({ state: 'pending', extracted: 1, total: 12 }))).toBe(
      '已提交，等待云端排队',
    );
  });

  it('失败时拼上已脱敏的原因，没原因时只说失败', () => {
    expect(describeJob(baseJob({ state: 'failed', error: '额度不足' }))).toBe(
      '云端解析失败：额度不足',
    );
    expect(describeJob(baseJob({ state: 'failed', error: null }))).toBe('云端解析失败');
  });
});

describe('parseCloudJobRecord 容错', () => {
  it('损坏 / 形状不对的记录当成没有，绝不抛错', () => {
    const badInputs: unknown[] = [
      null,
      undefined,
      42,
      'not json',
      '{broken',
      [],
      {},
      { id: 'mineru_cloud_job_x' },
      { batchId: 'b', pages: 'ten', createdAt: 1, updatedAt: 1 },
      { batchId: 'b', pages: 3, createdAt: 'yesterday', updatedAt: 1 },
    ];
    for (const bad of badInputs) expect(parseCloudJobRecord(bad)).toBeNull();
  });

  it('字段齐全时还原成作业，未知 state 归一为 running（铁律④）', () => {
    const job = parseCloudJobRecord({
      batchId: 'b9',
      pages: 3,
      state: 'queued',
      error: null,
      ingested: false,
      createdAt: 10,
      updatedAt: 11,
    });
    expect(job).toMatchObject({ batchId: 'b9', pages: 3, state: 'running', ingested: false });
  });

  it('JSON 字符串记录也能读（异常导入兜底），坏 JSON 返回 null', () => {
    const raw = JSON.stringify({
      batchId: 'b9',
      pages: 2,
      state: 'converting',
      extracted: 1,
      total: 2,
      error: null,
      ingested: false,
      createdAt: 10,
      updatedAt: 11,
    });
    expect(parseCloudJobRecord(raw)).toMatchObject({
      batchId: 'b9',
      state: 'converting',
      extracted: 1,
      total: 2,
    });
    expect(parseCloudJobRecord('{oops')).toBeNull();
  });
});

/**
 * 分片解析的作业记录（2026-11-30）。
 *
 * 为什么要在记录里存页范围：恢复轮询时调用方只有 sourceId，
 * 拿不到「用户当初选的是 5-7 页」。而云端返回的 `page_idx` 是段内相对
 * 页号，没有 `from` 就没法加偏移 —— 正文会整批写错页。
 */
describe('分片作业记录：范围要落盘、读得回、文案带范围', () => {
  it('beginJob 存下范围，get 读回来还是同一个', async () => {
    const service = new CloudJobService(new MemoryStorage());
    const res = await service.beginJob('s1', { batchId: 'b1', pages: 3, range: { from: 5, to: 7 } });
    expect(res.ok).toBe(true);
    expect(res.ok && res.job.range).toEqual({ from: 5, to: 7 });
    expect(res.ok && res.job.pages).toBe(3);

    const back = await service.get('s1');
    expect(back?.range).toEqual({ from: 5, to: 7 });
  });

  it('整份解析不写 range（不是 {from:1,to:N}）', async () => {
    const service = new CloudJobService(new MemoryStorage());
    const res = await service.beginJob('s1', { batchId: 'b1', pages: 12 });
    expect(res.ok && res.job.range).toBeUndefined();
    expect(await service.get('s1')).not.toHaveProperty('range');
  });

  it('坏范围（from>to / 0 / 小数）当没有，不让它把偏移算歪', async () => {
    const service = new CloudJobService(new MemoryStorage());
    const res = await service.beginJob('s1', { batchId: 'b1', pages: 3, range: { from: 7, to: 5 } });
    expect(res.ok && res.job.range).toBeUndefined();
  });

  it('describeJob 带上是第几页到第几页', async () => {
    const service = new CloudJobService(new MemoryStorage());
    expectOk(await service.beginJob('s1', { batchId: 'b1', pages: 3, range: { from: 5, to: 7 } }));
    const running = await service.applyStatus('s1', { state: 'running', extracted: 1, total: 3 });
    expect(describeJob(running!)).toContain('第 5-7 页');
    expect(describeJob(running!)).toContain('1/3');
  });

  it('记录里带了范围，parseCloudJobRecord 读得出来；范围坏了就丢掉不报错', () => {
    const rec = (range: unknown) =>
      JSON.stringify({
        batchId: 'b9',
        pages: 3,
        state: 'running',
        error: null,
        ingested: false,
        createdAt: 10,
        updatedAt: 11,
        range,
      });
    expect(parseCloudJobRecord(rec({ from: 5, to: 7 }))?.range).toEqual({ from: 5, to: 7 });
    expect(parseCloudJobRecord(rec({ from: 7, to: 5 }))?.range).toBeUndefined();
    expect(parseCloudJobRecord(rec('5-7'))?.range).toBeUndefined();
  });
});
