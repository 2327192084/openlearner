import { describe, expect, it } from 'vitest';
import type { KnowledgePoint } from '@/core/model.ts';
import {
  LEVEL_KEYS,
  UNCHAPTERED,
  chapterGroupsOf,
  groupPointsByLevel,
  naturalCompare,
} from './skeleton-groups.ts';

/**
 * 知识骨架分组逻辑的测试（2026-12-18）。
 *
 * 骨架页现在的主分类是四个大类（认知层级），章节绑定信息收在资料下的
 * 「章节归类」里。这里盯两件事：
 *  - 四个大类始终齐全、按 cognitiveLevel 归对；
 *  - 章节归类里「未归章」沉底、「第2章」排在「第10章」前。
 */

function kp(over: Partial<KnowledgePoint> = {}): KnowledgePoint {
  return {
    id: 'kp-1',
    statement: '默认表述',
    chapter: null,
    cognitiveLevel: 'understand',
    tags: [],
    anchors: [],
    quotes: [],
    anchorStatus: 'located',
    origin: 'material',
    sourceId: 'src-1',
    backendId: null,
    createdAt: '',
    updatedAt: '',
    ...over,
  } as KnowledgePoint;
}

describe('groupPointsByLevel：按四个大类归类', () => {
  it('四个键始终齐全（空输入也是）', () => {
    const out = groupPointsByLevel([]);
    expect(Object.keys(out).sort()).toEqual([...LEVEL_KEYS].sort());
    for (const k of LEVEL_KEYS) expect(out[k]).toEqual([]);
  });

  it('按 cognitiveLevel 归类正确', () => {
    const a = kp({ id: 'a', cognitiveLevel: 'remember' });
    const b = kp({ id: 'b', cognitiveLevel: 'understand' });
    const c = kp({ id: 'c', cognitiveLevel: 'apply' });
    const d = kp({ id: 'd', cognitiveLevel: 'analyze' });
    const out = groupPointsByLevel([a, b, c, d]);

    expect(out.remember.map((p) => p.id)).toEqual(['a']);
    expect(out.understand.map((p) => p.id)).toEqual(['b']);
    expect(out.apply.map((p) => p.id)).toEqual(['c']);
    expect(out.analyze.map((p) => p.id)).toEqual(['d']);
  });

  it('同一大类多条保持原顺序，不丢不重', () => {
    const pts = [
      kp({ id: '1', cognitiveLevel: 'apply' }),
      kp({ id: '2', cognitiveLevel: 'remember' }),
      kp({ id: '3', cognitiveLevel: 'apply' }),
    ];
    const out = groupPointsByLevel(pts);
    expect(out.apply.map((p) => p.id)).toEqual(['1', '3']);
    expect(out.remember.map((p) => p.id)).toEqual(['2']);
    expect(out.understand).toEqual([]);
    expect(out.analyze).toEqual([]);
  });
});

describe('chapterGroupsOf：按章节归类', () => {
  it('空 / 空白 chapter 归「未归章」并沉底', () => {
    const groups = chapterGroupsOf([
      kp({ id: '1', chapter: null }),
      kp({ id: '2', chapter: '   ' }),
      kp({ id: '3', chapter: '第1章' }),
      kp({ id: '4', chapter: '第2章' }),
    ]);

    expect(groups.map((g) => g.chapter)).toEqual(['第1章', '第2章', UNCHAPTERED]);
    expect(groups.find((g) => g.chapter === UNCHAPTERED)!.points.map((p) => p.id)).toEqual([
      '1',
      '2',
    ]);
  });

  it('「第2章」排在「第10章」前面（自然序）', () => {
    const groups = chapterGroupsOf([
      kp({ id: '1', chapter: '第10章' }),
      kp({ id: '2', chapter: '第2章' }),
      kp({ id: '3', chapter: '第1章' }),
    ]);
    expect(groups.map((g) => g.chapter)).toEqual(['第1章', '第2章', '第10章']);
  });

  it('章节名首尾空白会被 trim，不会拆成两章', () => {
    const groups = chapterGroupsOf([
      kp({ id: '1', chapter: '第1章' }),
      kp({ id: '2', chapter: ' 第1章 ' }),
    ]);
    expect(groups).toHaveLength(1);
    expect(groups[0]!.chapter).toBe('第1章');
    expect(groups[0]!.points.map((p) => p.id)).toEqual(['1', '2']);
  });

  it('每章的知识点都保留下来（计数与条目一致）', () => {
    const groups = chapterGroupsOf([
      kp({ id: '1', chapter: '第1章' }),
      kp({ id: '2', chapter: '第2章' }),
      kp({ id: '3', chapter: '第1章' }),
      kp({ id: '4', chapter: '第1章' }),
    ]);
    const byName = new Map(groups.map((g) => [g.chapter, g.points]));
    expect(byName.get('第1章')!.map((p) => p.id)).toEqual(['1', '3', '4']);
    expect(byName.get('第2章')!.map((p) => p.id)).toEqual(['2']);
    expect(groups.reduce((n, g) => n + g.points.length, 0)).toBe(4);
  });

  it('空输入返回空数组', () => {
    expect(chapterGroupsOf([])).toEqual([]);
  });
});

describe('naturalCompare：迁出后仍保持原语义', () => {
  it('数字段按大小比，纯文字按本地化比，未归章沉底', () => {
    expect(naturalCompare('第2章', '第10章')).toBeLessThan(0);
    expect(naturalCompare('第10章', '第2章')).toBeGreaterThan(0);
    expect(naturalCompare(UNCHAPTERED, '第1章')).toBeGreaterThan(0);
    expect(naturalCompare('第1章', UNCHAPTERED)).toBeLessThan(0);
    expect(naturalCompare(UNCHAPTERED, UNCHAPTERED)).toBe(0);
    expect(Math.sign(naturalCompare('附录', '正文'))).toBe(
      -Math.sign(naturalCompare('正文', '附录')),
    );
  });
});
