/**
 * 首页「学习地图」那一块的推导（2026-12-17，用户要求）。
 *
 * ## 为什么替换掉「题组进度」
 *
 * 用户截图了学习库首页，指着「题组进度」那一块说：
 * 「这块区域内容需要删掉，用学习地图来替代，显示学习地图的进度，
 *  同时被删除的地图/题组不能显示在主页。」
 *
 * 原来那一块（`SourceProgress`）统计的是**题目掌握度**（`buildStudyMap`），
 * 行标题取资料的标题 —— 资料被删掉、标题查不到时就会露出裸的
 * `source_ba419cf4-…`。现在换成按 `settings.sourceTrees` 里的地图算
 * 小节完成度：一行 = 一张地图，进度 = 已完成小节 / 总小节。
 *
 * ## 两条「删了就不许出现」的口径
 *
 *  - **被删的地图**：`deleteTree` 会把它从 `trees` 表里拿走，这里遍历
 *    `trees`，自然看不到。
 *  - **被删的资料**：资料删除（`source-purge`）不会动 `sourceTrees`，
 *    所以表里可能还留着它的地图。这里要求调用方传 `sourceTitles`
 *    （`sourceService.list()` 里的现存资料），**查不到标题的一律不显示** ——
 *    既不会露出裸 id，也不会把已删资料的地图摆回首页。
 *
 * ## 纯函数
 *
 * 不碰 I/O：入参就是地图表 + 标题表，出参就是行结构。单独放一处
 * 才能直接单测（和 `recent-decks.ts` 同一个理由）。
 */

import { summarizeTree, type SourceTreeMap } from '@/v2/core/source-tree-store.ts';

/** 首页一行地图进度 */
export interface HomeMapRow {
  sourceId: string;
  title: string;
  /** 章数 */
  chapters: number;
  /** 小节总数 */
  sections: number;
  /** 已完成小节数（三项任务都勾 + 自定义任务全勾，口径见 source-tree.ts） */
  sectionsDone: number;
  /** 完成比例 0–1（没有小节时为 0） */
  ratio: number;
  savedAt: string;
}

export interface HomeMapRowsResult {
  /** 要显示的几行（按「最需要推进的在前」） */
  rows: HomeMapRow[];
  /** 还有几张地图没显示（总数 - rows.length） */
  rest: number;
}

/** 首页最多显示几行地图 */
export const HOME_MAP_LIMIT = 4;

/**
 * 把地图表变成首页的行。
 *
 * 排序：完成比例低的排前面（和「题组进度」那块「弱的排前面」一致 ——
 * 首页要回答「我哪张图还没推完」）；同比例按最近保存的排前面，
 * 再同按标题，保证输出稳定。
 *
 * @param sourceTitles 现存资料的 id → 标题；查不到的 sourceId 直接跳过
 */
export function homeMapRows(input: {
  trees: SourceTreeMap;
  sourceTitles: ReadonlyMap<string, string>;
  limit?: number;
}): HomeMapRowsResult {
  const { trees, sourceTitles } = input;
  const limit = input.limit ?? HOME_MAP_LIMIT;

  const all: HomeMapRow[] = [];
  for (const [sourceId, tree] of Object.entries(trees)) {
    /* 资料已经删了（标题查不到）→ 它的地图不上首页 */
    if (!sourceTitles.has(sourceId)) continue;
    const sum = summarizeTree(tree);
    const ratio = sum.sections > 0 ? sum.sectionsDone / sum.sections : 0;
    const title =
      (sourceTitles.get(sourceId) ?? '').trim() ||
      tree.subject.trim() ||
      tree.edition.trim() ||
      '未命名资料';
    all.push({
      sourceId,
      title,
      chapters: sum.chapters,
      sections: sum.sections,
      sectionsDone: sum.sectionsDone,
      ratio,
      savedAt: tree.savedAt,
    });
  }

  all.sort((a, b) => {
    if (a.ratio !== b.ratio) return a.ratio - b.ratio;
    if (a.savedAt !== b.savedAt) return a.savedAt < b.savedAt ? 1 : -1;
    return a.title.localeCompare(b.title);
  });

  return {
    rows: all.slice(0, Math.max(0, limit)),
    rest: Math.max(0, all.length - Math.max(0, limit)),
  };
}
