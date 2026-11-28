import { describe, expect, it } from 'vitest';
import { cloudFigureNote, cloudProgressToPanel } from './cloud-panel.ts';

/**
 * 云端解析面板上的两句文案（2026-11-29）。
 *
 * 这两句是「用户看到的账」：
 *  - 进度条有没有百分比 —— 没拿到页数就必须没有，不能编一个；
 *  - 插图取回几张 —— 不能把「图没取到」说成「解析失败」。
 * 所以它们各有一条对应的用例组。
 */

describe('cloudProgressToPanel：进度不许编', () => {
  it('拿到 extracted/total 才算比例，并给出 x/y 页', () => {
    const p = cloudProgressToPanel({
      phase: 'polling',
      message: '云端解析中 3/12 页',
      state: 'running',
      extracted: 3,
      total: 12,
    });
    expect(p.phase).toBe('云端解析中 3/12 页');
    expect(p.ratio).toBeCloseTo(0.25, 6);
    expect(p.detail).toBe('3/12 页');
  });

  it('★ 只给消息不给页数时 ratio 为 null（面板不画进度条）', () => {
    /*
     * 这是实测过的一种情况：几页的小文件，云端 pending→done 之间
     * 根本来不及给 extract_progress。这时候如果编一个 0% 或 100%，
     * 用户看到的就是假进度。
     */
    const p = cloudProgressToPanel({ phase: 'polling', message: '云端解析中' });
    expect(p.ratio).toBeNull();
    expect(p.detail).toBeNull();
    expect(p.phase).toBe('云端解析中');
  });

  it('total 为 0 / 负数、extracted 为负都当「没有」，不算出 NaN', () => {
    expect(cloudProgressToPanel({ phase: 'polling', message: 'x', extracted: 1, total: 0 }).ratio).toBeNull();
    expect(cloudProgressToPanel({ phase: 'polling', message: 'x', extracted: 1, total: -5 }).ratio).toBeNull();
    expect(cloudProgressToPanel({ phase: 'polling', message: 'x', extracted: -1, total: 10 }).ratio).toBeNull();
  });

  it('extracted 超过 total 时比例封顶 1（云端报的数不总可信）', () => {
    expect(cloudProgressToPanel({ phase: 'polling', message: 'x', extracted: 15, total: 12 }).ratio).toBe(1);
  });
});

describe('cloudFigureNote：取图的账如实说', () => {
  const oneFig = [{}];

  it('没有任何插图 → 不提插图（不多说一句废话）', () => {
    expect(cloudFigureNote({ figures: [], figureReport: null, figureError: null })).toBeNull();
  });

  it('有图但取图整体失败 → 说「正文已就绪」，不把取图失败说成解析失败', () => {
    const note = cloudFigureNote({
      figures: oneFig,
      figureReport: null,
      figureError: '连接被重置',
    });
    expect(note).toContain('正文已就绪');
    expect(note).toContain('连接被重置');
    expect(note).not.toContain('解析失败');
  });

  it('有图、没有报告也没有错误 → null（不编一句话）', () => {
    expect(cloudFigureNote({ figures: oneFig, figureReport: null, figureError: null })).toBeNull();
  });

  it('全部取回 → 说明会显示在原位置', () => {
    const note = cloudFigureNote({
      figures: oneFig,
      figureReport: { stored: 7, failed: 0, failures: [] },
      figureError: null,
    });
    expect(note).toBe('已取回 7 张插图，阅读器里会显示在原位置。');
  });

  it('一张都没存下（stored=0、failed=0）→ null，不吹「已取回 0 张」', () => {
    expect(
      cloudFigureNote({
        figures: oneFig,
        figureReport: { stored: 0, failed: 0, failures: [] },
        figureError: null,
      }),
    ).toBeNull();
  });

  it('★ 部分失败 → 两侧数字都报，并带第一个失败原因', () => {
    const note = cloudFigureNote({
      figures: oneFig,
      figureReport: {
        stored: 5,
        failed: 2,
        failures: [{ error: '云端没有返回这张图' }, { error: '另一个原因' }],
      },
      figureError: null,
    });
    expect(note).toContain('取回 5 张');
    expect(note).toContain('2 张没取到');
    expect(note).toContain('云端没有返回这张图');
    expect(note).toContain('其余正常');
  });

  it('长错误原因截断到 80 字（面板一行放得下）', () => {
    const long = '错'.repeat(200);
    const note = cloudFigureNote({
      figures: oneFig,
      figureReport: { stored: 1, failed: 1, failures: [{ error: long }] },
      figureError: null,
    });
    expect(note).toBeTruthy();
    expect(note!.includes('错'.repeat(81))).toBe(false);
    expect(note!.includes('错'.repeat(80))).toBe(true);
  });
});
