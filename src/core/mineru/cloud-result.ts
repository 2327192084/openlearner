/**
 * 云端 MinerU 的 zip → `MinerUResult` 的纯转换（不碰网络、不碰存储）。
 *
 * ## 一句话：它只做「换一种输入」，不做第二个解析器
 *
 * 云端 zip 里没有 `mineru parse` 那种带分页标记的 Markdown，
 * 只有 `*_content_list.json`（块数组，每块带 `page_idx`）。
 * 本来很容易在这里另写一套「按块拼页」的逻辑 —— **不写**。
 * 那样页码、缺页占位、章节归属、图注归属、空行规整这些规则会出现两份，
 * 两份迟早不一致，而这类不一致在界面上看不出来，只有拿页码去比才发现。
 *
 * 所以这里的做法是：把 content_list **还原成带分页标记的 Markdown**，
 * 再交给 `markdown.ts` 的 `parseMarkdown()` —— 与本地解析同一条路，
 * 页码规则、`<!-- page N of M -->` 语义、`##` 标题抽取、图注识别全部复用。
 *
 * ## 2026-11-29 实测（真 Token，scanned.pdf / course.pdf）
 *
 *  - content_list 形状：`[{type:"text", text, text_level:2, bbox:[x0,y0,x1,y1], page_idx:0}]`
 *  - `page_idx` **0 基**，与 `full.md` 里的 `## 第一章 …` 对得上
 *  - `text_level` 与 Markdown 的 `#` 数对应（2 → `##`）
 *  - zip 里的两个名字：`<uuid>_content_list.json` 与 `<uuid>_content_list_v2.json`，
 *    v2 是同一份数据的另一个版本，**优先用不带 v2 的那个**
 *  - 这两份样本都没有插图块，所以 image 分支按官方文档的 `img_path` 字段写，
 *    单测用它构造样本（真实带图样本还没拿到，见汇报）
 */

import type { MinerUResult } from './markdown.ts';
import { parseMarkdown } from './markdown.ts';
import { MineruCloudError, assertPageCountMatches } from './cloud-client.ts';
import { formatLocator, type FigureKind } from './locator.ts';

/** 云端结果写进库里的 tier / producer（如实记录来源，不冒充本地解析） */
export const CLOUD_TIER = 'cloud';
export const CLOUD_PRODUCER = 'mineru-cloud-vlm';

/** content_list 里的一块（只声明我们会用的字段，其余原样忽略） */
export interface CloudContentBlock {
  type?: string;
  text?: string;
  /** 标题层级：1-6，对应 Markdown 的 `#` 数；正文块没有这个字段 */
  text_level?: number;
  /** 0 基页码 */
  page_idx?: number;
  bbox?: number[];
  /** 插图在 zip 里的相对路径，例如 `images/abc.jpg` */
  img_path?: string;
  /*
   * 图注/脚注的字段名**按块类型不同**（2026-11-29 实测）：
   *   image → image_caption / image_footnote
   *   chart → chart_caption / chart_footnote
   *   table → table_caption / table_footnote
   * 早期参考实现里写的是 `img_caption`，实测不存在 —— 两种都认，
   * 免得云端哪天改回来又白改一遍。
   */
  image_caption?: string[];
  image_footnote?: string[];
  img_caption?: string[];
  img_footnote?: string[];
  chart_caption?: string[];
  chart_footnote?: string[];
  table_caption?: string[];
  table_footnote?: string[];
  /** 表格块可能是 html 或 markdown */
  table_body?: string;
  /** 文本块的格式标记：正文无此字段，公式是 "latex" */
  text_format?: string;
}

/** 一张插图的「定位符 → zip 条目名」配对（P-C3 取图用） */
export interface CloudFigureRef {
  /** 与本地解析同格式的定位符，供 images.ts / 图床渲染识别 */
  locator: string;
  /** zip 里的条目名，主进程按它取字节 */
  name: string;
  /** 1 基页码 */
  page: number;
  kind: FigureKind;
}

/** 转换结果 */
export interface CloudConversion {
  result: MinerUResult;
  figures: CloudFigureRef[];
  /** content_list 里的块数，用于汇报如实数字 */
  blockCount: number;
  /** 其中插图块数 */
  imageCount: number;
  /** 实际用的 content_list 条目名 */
  contentListName: string;
}

/** 块类型 → 定位符 alt 标签（与 `locator.ts` 的 `kindOfLabel` 反向对应） */
const BLOCK_LABEL: Record<string, string> = {
  image: 'Image block',
  table: 'Table block',
  chart: 'Chart block',
  equation: 'Formula block',
};

/**
 * 页眉/页码/页脚：**不进正文**。
 *
 * 2026-11-29 实测 36 页那份教材里，这三类块共 74 个（page_number 35、
 * header 34、page_footnote 5）。它们的 text 是「信号与系统(第二版)」「2」
 * 这种每页重复的噪声 —— 进了正文之后全局搜索会被这些行淹掉，
 * 而本地解析的 Markdown 里本来就没有它们。保持同一条口径。
 */
const NOISE_TYPES = new Set(['page_number', 'header', 'page_footnote', 'footer']);

/** 取图注/脚注：按块类型找对应的 `*_caption` 字段，再兜 `img_*` */
function pickCaption(b: CloudContentBlock, type: string): string {
  const pick = (...keys: Array<keyof CloudContentBlock>): string[] => {
    for (const k of keys) {
      const v = b[k];
      if (Array.isArray(v)) return v.map((s) => (typeof s === 'string' ? s.trim() : '')).filter(Boolean);
    }
    return [];
  };
  const primary = pick(
    `${type}_caption` as keyof CloudContentBlock,
    'img_caption',
    'image_caption',
  );
  const foot = pick(
    `${type}_footnote` as keyof CloudContentBlock,
    'img_footnote',
    'image_footnote',
  );
  return [...primary, ...foot].join(' ');
}

/**
 * 从下载结果里挑出正文 JSON。
 *
 * 铁律⑤：**找不到就直接报错，不做部分落库**。
 * 只有 v2 时才退而用它 —— v2 也是同构的块数组，能解析就解析，
 * 但名字会带出去，汇报里能看到用的是哪一份。
 */
export function pickContentListEntry(
  entries: ReadonlyArray<{ name: string; text: string }>,
): { name: string; text: string } {
  const canonical = entries.find((e) => /_content_list\.json$/i.test(e.name));
  if (canonical) return canonical;
  const v2 = entries.find((e) => /_content_list_v2\.json$/i.test(e.name));
  if (v2) return v2;
  throw new MineruCloudError(
    'zip',
    '云端返回的压缩包里没有 content_list.json，这份解析结果用不了 —— ' +
      '可能云端改过输出格式，请把这个问题反馈给开发者。本次没有写入任何内容。',
  );
}

/** 解析 content_list 文本，校验它至少是个块数组 */
export function parseContentList(json: string): CloudContentBlock[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    throw new MineruCloudError('invalid-response', '云端返回的 content_list.json 不是合法 JSON，无法解析。');
  }
  if (!Array.isArray(parsed)) {
    throw new MineruCloudError('invalid-response', '云端返回的 content_list.json 不是块数组，无法解析。');
  }
  const blocks = parsed.filter((b): b is CloudContentBlock => typeof b === 'object' && b !== null);
  if (blocks.length === 0) {
    throw new MineruCloudError(
      'invalid-response',
      '云端返回的正文是空的（content_list.json 里一个块都没有），这份结果不能用。',
    );
  }
  return blocks;
}

/**
 * 资料 id → 定位符里的 `doc:` 前缀。
 *
 * 为什么自己算而不等云端给：content_list 里没有文档哈希，而本地 locator 的
 * 格式要求 `doc:<7位以上十六进制>`。这里用 FNV-1a 生成 8 位十六进制 ——
 * 它**只用于同一份资料内部配对**（哪张图属于哪一页第几块），
 * 不参与任何跨资料查询，也不会被拿去问 MinerU 要缓存。
 * 所以不需要密码学哈希，只需要「同一 sourceId 每次算出来一样」。
 */
export function cloudDocId(sourceId: string): string {
  let h = 0x811c9dc5;
  const s = String(sourceId);
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return (h >>> 0).toString(16).padStart(8, '0').slice(-8);
}

/** 一页里第 n 个块的块号（1 基，与本地 locator 的 block 语义一致） */
interface Draft {
  markdown: string;
  figures: CloudFigureRef[];
  imageCount: number;
}

/**
 * content_list → 带分页标记的 Markdown（+ 插图配对表）。
 *
 * 分页标记写成 `<!-- page N of M -->`，M 用**预期页数**（原 PDF 页数），
 * 这样即便云端漏了某页，`parseMarkdown` 也会补空页占位、页码不错位，
 * 而不会「少一页、后面全部前移」。
 *
 * ## 分片解析的页码映射（2026-11-30 实测）
 *
 * 传 `page_ranges:"5-7"` 时云端**只返回这 3 页**，而且 `page_idx` 是
 * `{0,1,2}` —— **相对本段的 0 基编号，不是原 PDF 的绝对页号**。
 * 直接拿它当页号会把第 5 页的内容写成第 1 页，知识点锚点整批错位。
 * 所以这里加 `pageOffset`（= from-1）把编号平移回绝对页号；
 * 标记的 M 也写成 `pageOffset + expectedPages`（= to），与本地
 * 分片解析的 `<!-- page 5 of 7 -->` 同一个口径，合并写回时
 * 段外的页是补位空页，会被跳过、不覆盖已有正文。
 */
export function toCloudMarkdown(
  blocks: readonly CloudContentBlock[],
  options: { sourceId: string; expectedPages: number; pageOffset?: number },
): Draft {
  const doc = cloudDocId(options.sourceId);
  const total = options.expectedPages;
  /* 本段第一页在原 PDF 里的绝对页号 - 1；整份解析时是 0 */
  const offset = Number.isInteger(options.pageOffset) && (options.pageOffset ?? 0) > 0 ? (options.pageOffset as number) : 0;
  /* 标记里的总页数：整份 = 原 PDF 页数；分片 = 本段结束页的绝对页号 */
  const markTotal = offset + total;

  // 先按页分组（保持块顺序：云端给的顺序就是阅读顺序）
  const byPage = new Map<number, CloudContentBlock[]>();
  for (const b of blocks) {
    const idx = typeof b.page_idx === 'number' ? b.page_idx : 0;
    if (!Number.isInteger(idx) || idx < 0) continue;
    const list = byPage.get(idx) ?? [];
    list.push(b);
    byPage.set(idx, list);
  }

  const lines: string[] = [];
  const figures: CloudFigureRef[] = [];
  let imageCount = 0;

  /*
   * 只为**真的有块**的页写标记。
   *
   * 不要给空页也写一个空标记：那样 `parseMarkdown` 会把它当成「这页解析了、
   * 结果是空的」，写回时用空字符串覆盖已有正文；而实际上更可能的情况是
   * 云端这一页没给块（纯图页 / 没识别出来）。留成缺页后 `parseMarkdown`
   * 会补 placeholder，合并时按既有规则**跳过**，不覆盖既有文字。
   *
   * 页码不会因此错位：标记里带着真实页号，缺的页由 M 补齐占位。
   */
  for (const idx of [...byPage.keys()].sort((a, b) => a - b)) {
    if (idx >= total) continue;
    const pageBlocks = byPage.get(idx) ?? [];
    if (pageBlocks.length === 0) continue;
    /* 绝对页号 = 段内 0 基编号 + 偏移 + 1（整份解析时偏移为 0，与旧行为一致） */
    const page = offset + idx + 1;
    lines.push(`<!-- page ${page} of ${markTotal} -->`);
    let blockNo = 0;
    for (const b of pageBlocks) {
      blockNo += 1;
      const type = typeof b.type === 'string' ? b.type.toLowerCase() : 'text';
      if (NOISE_TYPES.has(type)) continue;
      const text = typeof b.text === 'string' ? b.text.trim() : '';

      // 插图/表格/公式：有 img_path 才有图可存；否则退回文字（不丢内容）
      if (b.img_path && BLOCK_LABEL[type]) {
        const kind = (type === 'image' ? 'image' : type === 'table' ? 'table' : type === 'chart' ? 'chart' : 'formula') as FigureKind;
        const locator = formatLocator({ doc, tier: CLOUD_TIER, page, block: blockNo });
        figures.push({ locator, name: b.img_path, page, kind });
        imageCount += 1;
        lines.push(`![${BLOCK_LABEL[type]}](${locator})`);
        const caption = pickCaption(b, type);
        if (caption) lines.push('', caption);
        continue;
      }

      if (!text) continue;

      // 标题：text_level 1-6 → 对应个数的 #
      const level = typeof b.text_level === 'number' ? Math.min(6, Math.max(1, Math.trunc(b.text_level))) : 0;
      if (level > 0 && text.length <= 120 && !text.includes('\n')) {
        lines.push(`${'#'.repeat(level)} ${text}`);
      } else if (type === 'table' && text) {
        lines.push(text);
      } else {
        lines.push(text);
      }
      lines.push('');
    }
  }

  return { markdown: lines.join('\n'), figures, imageCount };
}

/**
 * 云端 zip → `MinerUResult`。
 *
 * 页数核对在这里做（铁律①）：`expectedPages` 必须来自 `source.pageCount`，
 * 拿不到页数的调用方应当先被 `checkPageCount` 拦掉，不允许走到这里。
 * 云端返回的页数取 `max(page_idx)+1` —— 中间的空页不算缺失（它本来就没有块），
 * 但**末尾少页**会被这里抓住，因为那就是「页数对不上」。
 */
export function buildCloudResult(options: {
  contentList: string;
  contentListName?: string;
  /**
   * 这次提交覆盖的页数：整份解析 = 原 PDF 页数；分片解析 = `to-from+1`。
   * 铁律①的 1:1 核对基准就是它，不是原 PDF 页数。
   */
  expectedPages: number;
  sourceId: string;
  /** 分片解析时本段第一页的绝对页号 - 1（`from-1`）；整份解析不传 */
  pageOffset?: number;
}): CloudConversion {
  const blocks = parseContentList(options.contentList);
  const offset = Number.isInteger(options.pageOffset) && (options.pageOffset ?? 0) > 0 ? (options.pageOffset as number) : 0;

  let maxIdx = -1;
  for (const b of blocks) {
    if (typeof b.page_idx === 'number' && Number.isInteger(b.page_idx) && b.page_idx > maxIdx) {
      maxIdx = b.page_idx;
    }
  }
  const cloudPages = maxIdx + 1;
  if (cloudPages < 1) {
    throw new MineruCloudError(
      'invalid-response',
      '云端返回的块里没有一页能对上页码，这份结果不能用（没有写入任何内容）。',
    );
  }
  assertPageCountMatches(cloudPages, options.expectedPages, offset > 0 ? '这次提交的页范围页数' : undefined);

  const draft = toCloudMarkdown(blocks, {
    sourceId: options.sourceId,
    expectedPages: options.expectedPages,
    pageOffset: offset,
  });
  const result = parseMarkdown(draft.markdown, { tier: CLOUD_TIER, producer: CLOUD_PRODUCER });

  /*
   * 最后再核一次：`parseMarkdown` 会按标记里的 M 补页，
   * 所以这里等于复核「标记里写的 M」与「这次应覆盖的最后一页」一致 ——
   * 双保险，且万一以后有人改了标记生成逻辑也不会静默错位。
   * 分片时 M = 段末绝对页号，所以比的是 `offset + expectedPages`。
   */
  assertPageCountMatches(
    result.pageCount,
    offset + options.expectedPages,
    offset > 0 ? '这次应覆盖到的最后一页' : undefined,
  );

  return {
    result,
    figures: draft.figures,
    blockCount: blocks.length,
    imageCount: draft.imageCount,
    contentListName: options.contentListName ?? '<content_list.json>',
  };
}
