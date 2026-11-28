/**
 * MinerU 云端解析在面板上的两句文案（2026-11-29）。
 *
 * ## 为什么单独一个文件
 *
 * 这两段是纯函数、没有 React 依赖，但它是「用户看到的账」——
 * 取回几张图、失败几张、进度到哪一步，都要能单独测。
 * 放在 `ConvertPanel.tsx` 里既进不了 vitest（那个文件带 css 与 React），
 * 又会让面板文件继续变长。
 */

import type { MinerUProgress } from '@/core/mineru/runner.ts';
import type { CloudRunProgress } from '@/core/mineru/cloud-run.ts';

/**
 * 把云端进度的结构化字段翻成面板用的进度（2026-11-29）。
 *
 * 铁律「进度不许编」在云端这一侧的具体做法：只有真的拿到 `extracted/total`
 * 才画百分比；没拿到就只显示云端自己给的那句话（`message`），
 * `ratio` 留 null —— 面板那边见 null 就不画进度条。
 */
export function cloudProgressToPanel(p: CloudRunProgress): MinerUProgress {
  const total = typeof p.total === 'number' && p.total > 0 ? p.total : null;
  const extracted = typeof p.extracted === 'number' && p.extracted >= 0 ? p.extracted : null;
  const ratio = total !== null && extracted !== null ? Math.min(1, extracted / total) : null;
  return {
    phase: p.message,
    ratio,
    detail: total !== null && extracted !== null ? `${extracted}/${total} 页` : null,
  };
}

/**
 * 取图的账要如实说（与本地那条路的 backfillFigures 同一个口径）。
 *
 * 正文已经写好了，取图只是补充 —— 所以这里永远返回「正文可用 + 图取到几张」
 * 这种句式，不把取图失败说成解析失败。
 */
export function cloudFigureNote(outcome: {
  figures: readonly unknown[];
  figureReport: { stored: number; failed: number; failures: { error: string }[] } | null;
  figureError: string | null;
}): string | null {
  if (outcome.figures.length === 0) return null;
  if (!outcome.figureReport) {
    return outcome.figureError
      ? `正文已就绪，但取插图时出错：${outcome.figureError.slice(0, 120)}`
      : null;
  }
  const { stored, failed, failures } = outcome.figureReport;
  if (failed === 0) {
    return stored > 0 ? `已取回 ${stored} 张插图，阅读器里会显示在原位置。` : null;
  }
  const first = failures[0]?.error ?? '';
  return (
    `取回 ${stored} 张插图，${failed} 张没取到` +
    (first ? `（第一个失败原因：${first.slice(0, 80)}）` : '') +
    '。没取到的图不会显示，其余正常。'
  );
}
