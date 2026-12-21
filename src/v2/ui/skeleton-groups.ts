/**
 * 知识骨架的分组逻辑（2026-12-18 从 SkeletonPage.tsx 迁出）。
 *
 * 骨架页现在的主分类是**四个大类**（认知层级：记忆 / 理解 / 应用 / 分析），
 * 章节绑定信息降级为资料下的次级分组「章节归类」。
 * 这两件事都是纯数据变换，放在这里便于单测，也避免页面组件越写越大。
 *
 * ## 为什么不把「资料」也放进来
 *
 * 资料分组要读 `KnowledgePoint.sourceId` 并配合 `SourceService` 的标题
 * （还要算覆盖度、未定位数），那是页面层 load 的职责。这里只做
 * 「给定一批知识点，怎么按层级 / 章节切」这一件事。
 */

import type { KnowledgePoint } from '@/core/model.ts';
import { COGNITIVE_LEVEL_META } from '@/core/cognitive-levels.ts';

export type Level = (typeof COGNITIVE_LEVEL_META)[number]['key'];

/** 四个大类的固定顺序（由浅到深），页面渲染与这里保持一致 */
export const LEVEL_KEYS: readonly Level[] = COGNITIVE_LEVEL_META.map((lv) => lv.key);

/**
 * 「未归章」这一组的固定名字。
 *
 * 单独拎出来是因为它的排序位置有特殊要求：**永远排最后**。
 * 它不是一个真正的章节，而是一堆「整理时没给出章节」的知识点，
 * 混在正文章节中间会让用户以为原书真有这么一章。
 */
export const UNCHAPTERED = '未归章';

/**
 * 自然序比较：「第2章」要排在「第10章」前面。
 *
 * 直接字典序会得到 第10章 < 第2章 —— 用户按章节对照原书时会完全错位。
 * 这里把字符串里的数字段单独比大小。
 *
 * 另外两条特例（都是截图/测试暴露出来的）：
 *  1. 「未归章」永远排最后，不参与常规比较；
 *  2. 纯文字章节之间用**本地化**比较（localeCompare），
 *     而不是码位比较 —— 中文按码位排出来的顺序对用户没有意义
 *     （例如「附录」与「正文」：码位上「正」在前，但那不是人期望的章序）。
 */
export function naturalCompare(a: string, b: string): number {
  /* 「未归章」沉底 */
  const aUn = a === UNCHAPTERED;
  const bUn = b === UNCHAPTERED;
  if (aUn && bUn) return 0;
  if (aUn) return 1;
  if (bUn) return -1;

  const re = /(\d+)|(\D+)/g;
  const pa = a.match(re) ?? [];
  const pb = b.match(re) ?? [];
  for (let i = 0; i < Math.min(pa.length, pb.length); i++) {
    const x = pa[i]!;
    const y = pb[i]!;
    const nx = Number(x);
    const ny = Number(y);
    if (Number.isFinite(nx) && Number.isFinite(ny)) {
      if (nx !== ny) return nx - ny;
    } else if (x !== y) {
      /*
       * 纯文字段用 localeCompare（中文环境按拼音/笔画），
       * 不用码位比较 —— 后者对中文没有语义，排出来的顺序看着是随机的。
       */
      return x.localeCompare(y, 'zh-CN');
    }
  }
  return pa.length - pb.length;
}

/**
 * 按四个大类归类。
 *
 * 返回的四个键**始终齐全**（没有条目的层级是空数组），
 * 这样页面可以直接按 `LEVEL_KEYS` 顺序渲染四组、数字对得上，
 * 不用到处 `?? []`。
 */
export function groupPointsByLevel(points: KnowledgePoint[]): Record<Level, KnowledgePoint[]> {
  const out: Record<Level, KnowledgePoint[]> = {
    remember: [],
    understand: [],
    apply: [],
    analyze: [],
  };
  for (const p of points) {
    out[p.cognitiveLevel].push(p);
  }
  return out;
}

/** 章节归类里的一章 */
export interface ChapterPointGroup {
  chapter: string;
  points: KnowledgePoint[];
}

/**
 * 按整理时绑定的章节归类。
 *
 * - 空 / 空白 `chapter` 归到「未归章」；
 * - 章节按自然序排（「第2章」在「第10章」前），「未归章」永远沉底；
 * - 章节名做 `trim()`，避免「第1章 」和「第1章」被当成两章。
 */
export function chapterGroupsOf(points: KnowledgePoint[]): ChapterPointGroup[] {
  const byChapter = new Map<string, KnowledgePoint[]>();
  for (const p of points) {
    const key = p.chapter?.trim() || UNCHAPTERED;
    const arr = byChapter.get(key);
    if (arr) arr.push(p);
    else byChapter.set(key, [p]);
  }
  return [...byChapter.entries()]
    .map(([chapter, list]) => ({ chapter, points: list }))
    .sort((a, b) => naturalCompare(a.chapter, b.chapter));
}
