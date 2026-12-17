import { describe, expect, it } from 'vitest';
import { homeMapRows, HOME_MAP_LIMIT } from './home-map-progress.ts';
import { emptyTasks, type SourceTree } from '@/v2/core/source-tree.ts';

/**
 * 首页「学习地图」区（2026-12-17）。
 *
 * 用户指着首页「题组进度」那块说：「这块区域内容需要删掉，用学习地图来
 * 替代，显示学习地图的进度，同时被删除的地图/题组不能显示在主页。」
 *
 * 这组测试守三件事：
 *  1. 进度按**小节完成度**算（和地图页 `summarizeTree` 同一口径）；
 *  2. 资料被删了（标题查不到）→ 它的地图不上首页，也不露裸 id；
 *  3. 排序稳定：完成比例低的在前。
 */

function tree(sourceId: string, doneSections: number, over: Partial<SourceTree> = {}): SourceTree {
  const sections = [1, 2, 3].map((n) => ({
    id: `sec_${sourceId}_${n}`,
    title: `1.${n} 小节`,
    segmentIds: [`seg-${n}`],
    origin: 'heading' as const,
    tasks: n <= doneSections
      ? { ...emptyTasks(), resourceDone: true, flashcardsDone: true, exerciseDone: true }
      : emptyTasks(),
  }));
  return {
    subject: '信号与系统',
    edition: '第二版',
    sourceId,
    chapters: [
      {
        number: 1,
        title: '第1章 甲',
        prerequisites: [],
        prereqReason: '',
        difficulty: 2,
        basis: 'toc',
        sections,
      },
    ],
    beyond: [],
    usedSearch: false,
    droppedOutOfScope: 0,
    savedAt: '2026-12-17T10:00:00.000Z',
    ...over,
  };
}

function titles(entries: Array<[string, string]>): Map<string, string> {
  return new Map(entries);
}

describe('首页学习地图进度', () => {
  it('没有地图 → 空列表', () => {
    const out = homeMapRows({ trees: {}, sourceTitles: titles([]) });
    expect(out).toEqual({ rows: [], rest: 0 });
  });

  it('按小节完成度算比例，标题用资料标题', () => {
    const out = homeMapRows({
      trees: { 'src-1': tree('src-1', 2) },
      sourceTitles: titles([['src-1', '信号与系统（第二版）']]),
    });
    expect(out.rest).toBe(0);
    expect(out.rows).toHaveLength(1);
    expect(out.rows[0]).toMatchObject({
      sourceId: 'src-1',
      title: '信号与系统（第二版）',
      chapters: 1,
      sections: 3,
      sectionsDone: 2,
      ratio: 2 / 3,
    });
  });

  it('资料被删（标题查不到）→ 它的地图不上首页，也不露裸 id', () => {
    const out = homeMapRows({
      trees: {
        'src-alive': tree('src-alive', 1),
        'source_ba419cf4-deleted': tree('source_ba419cf4-deleted', 2),
      },
      sourceTitles: titles([['src-alive', '高等数学上']]),
    });
    expect(out.rows.map((r) => r.sourceId)).toEqual(['src-alive']);
    expect(out.rows.some((r) => r.title.includes('source_'))).toBe(false);
  });

  it('超过上限只显示前几行，并给出还剩几张', () => {
    const trees: Record<string, SourceTree> = {};
    const entries: Array<[string, string]> = [];
    for (let i = 0; i < HOME_MAP_LIMIT + 2; i += 1) {
      trees[`s${i}`] = tree(`s${i}`, 1);
      entries.push([`s${i}`, `资料 ${i}`]);
    }
    const out = homeMapRows({ trees, sourceTitles: titles(entries) });
    expect(out.rows).toHaveLength(HOME_MAP_LIMIT);
    expect(out.rest).toBe(2);
  });

  it('完成比例低的排前面；同比例按最近保存的在前', () => {
    const out = homeMapRows({
      trees: {
        a: tree('a', 2, { savedAt: '2026-12-17T10:00:00.000Z' }),
        b: tree('b', 0, { savedAt: '2026-12-01T10:00:00.000Z' }),
        c: tree('c', 2, { savedAt: '2026-12-17T12:00:00.000Z' }),
      },
      sourceTitles: titles([
        ['a', 'A'],
        ['b', 'B'],
        ['c', 'C'],
      ]),
    });
    expect(out.rows.map((r) => r.sourceId)).toEqual(['b', 'c', 'a']);
  });

  it('没有资料标题时退回地图自己的科目名，仍不露 id', () => {
    const out = homeMapRows({
      trees: { s1: tree('s1', 0, { subject: '高等数学', edition: '上册' }) },
      sourceTitles: titles([['s1', '   ']]),
    });
    expect(out.rows[0]?.title).toBe('高等数学');
  });
});
