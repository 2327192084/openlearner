import { describe, expect, it } from 'vitest';
import {
  CLOUD_PRODUCER,
  CLOUD_TIER,
  buildCloudResult,
  cloudDocId,
  parseContentList,
  pickContentListEntry,
  toCloudMarkdown,
} from './cloud-result.ts';
import { MineruCloudError } from './cloud-client.ts';
import { parseLocator } from './locator.ts';

/**
 * 样本取自 2026-11-29 真 Token 抓的 `<uuid>_content_list.json`
 * （src/test/fixtures/scanned.pdf，3 页、12 个块、**没有插图**）。
 *
 * 这里保留第 1 页的真实 4 个块，第 2/3 页按同样形状补齐 —— 因为要验的是
 * 「块 → 页 → 正文」的转换规则，不是复述那 12 个块的原文。
 */
const REAL_BLOCKS = [
  { type: 'text', text: '第一章 数据结构绪论', text_level: 2, bbox: [90, 80, 348, 104], page_idx: 0 },
  { type: 'text', text: '数据结构研究的是数据元素之间的关系以及在这些关系上的操作。', bbox: [90, 129, 668, 148], page_idx: 0 },
  { type: 'text', text: '逻辑结构分为线性结构与非线性结构两大类。', bbox: [90, 167, 905, 214], page_idx: 0 },
  { type: 'text', text: '存储结构又称物理结构，是逻辑结构在计算机中的表示。', bbox: [89, 233, 870, 253], page_idx: 0 },
  { type: 'text', text: '第二章 线性表', text_level: 2, bbox: [90, 80, 260, 104], page_idx: 1 },
  { type: 'text', text: '线性表是最常用的数据结构之一。', bbox: [90, 129, 700, 148], page_idx: 1 },
  { type: 'text', text: '顺序表用一段连续的内存单元依次存放元素。', bbox: [90, 167, 700, 186], page_idx: 1 },
  { type: 'text', text: '第三章 栈与队列', text_level: 2, bbox: [90, 80, 280, 104], page_idx: 2 },
  { type: 'text', text: '栈是后进先出的线性表。', bbox: [90, 129, 600, 148], page_idx: 2 },
  { type: 'text', text: '队列是先进先出的线性表。', bbox: [90, 167, 600, 186], page_idx: 2 },
  { type: 'text', text: '两者都只能在一端或两端操作。', bbox: [90, 205, 600, 224], page_idx: 2 },
  { type: 'text', text: '本章小结。', bbox: [90, 243, 600, 262], page_idx: 2 },
];

const json = (blocks: unknown) => JSON.stringify(blocks);

describe('pickContentListEntry：找不到就报错（铁律⑤）', () => {
  it('优先用不带 v2 的那份', () => {
    const e = pickContentListEntry([
      { name: 'x_content_list_v2.json', text: '[]' },
      { name: 'x_content_list.json', text: '[1]' },
      { name: 'full.md', text: '# hi' },
    ]);
    expect(e.name).toBe('x_content_list.json');
  });

  it('只有 v2 时退而用它（名字带出去，汇报能看到用的是哪份）', () => {
    const e = pickContentListEntry([{ name: 'a_content_list_v2.json', text: '[]' }]);
    expect(e.name).toBe('a_content_list_v2.json');
  });

  it('一份都没有：抛 zip 错误，明确说没写入任何内容', () => {
    try {
      pickContentListEntry([{ name: 'full.md', text: '# hi' }, { name: 'layout.json', text: '{}' }]);
      throw new Error('应当抛错');
    } catch (e) {
      const err = e as MineruCloudError;
      expect(err.kind).toBe('zip');
      expect(err.message).toContain('content_list.json');
      expect(err.message).toContain('没有写入');
    }
  });
});

describe('parseContentList', () => {
  it('真实块数组能解析出来', () => {
    expect(parseContentList(json(REAL_BLOCKS))).toHaveLength(12);
  });

  it('不是 JSON / 不是数组 / 空数组都抛 invalid-response', () => {
    expect(() => parseContentList('<html>')).toThrow(/不是合法 JSON/);
    expect(() => parseContentList('{"a":1}')).toThrow(/不是块数组/);
    try {
      parseContentList('[]');
      throw new Error('应当抛错');
    } catch (e) {
      expect((e as MineruCloudError).kind).toBe('invalid-response');
    }
  });
});

describe('toCloudMarkdown：还原成分页 Markdown', () => {
  it('每页一个标记，M 用预期页数（漏页也能补位不错位）', () => {
    const d = toCloudMarkdown(REAL_BLOCKS, { sourceId: 's1', expectedPages: 3 });
    const markers = d.markdown.match(/<!-- page \d+ of \d+ -->/g) ?? [];
    expect(markers).toEqual([
      '<!-- page 1 of 3 -->',
      '<!-- page 2 of 3 -->',
      '<!-- page 3 of 3 -->',
    ]);
  });

  it('text_level 2 变成 ## 标题', () => {
    const d = toCloudMarkdown(REAL_BLOCKS, { sourceId: 's1', expectedPages: 3 });
    expect(d.markdown).toContain('## 第一章 数据结构绪论');
  });

  it('没有 page_idx 的块算第 1 页（不丢），越界/负数页码跳过', () => {
    const d = toCloudMarkdown(
      [
        { type: 'text', text: '无页码的块' },
        { type: 'text', text: '负页码', page_idx: -1 },
        { type: 'text', text: '小数页码', page_idx: 1.5 },
      ],
      { sourceId: 's1', expectedPages: 1 },
    );
    expect(d.markdown).toContain('无页码的块');
    expect(d.markdown).not.toContain('负页码');
    expect(d.markdown).not.toContain('小数页码');
  });
});

describe('buildCloudResult：页数 1:1（铁律①）', () => {
  it('3 页样本：页数、页码、章节、tier/producer 全对', () => {
    const c = buildCloudResult({ contentList: json(REAL_BLOCKS), expectedPages: 3, sourceId: 's1' });
    expect(c.result.pageCount).toBe(3);
    expect(c.result.pages.map((p) => p.page)).toEqual([1, 2, 3]);
    expect(c.result.tier).toBe(CLOUD_TIER);
    expect(c.result.producer).toBe(CLOUD_PRODUCER);
    // 正文真的进了库的形状里（全局搜索靠它）
    expect(c.result.pages[0]!.text).toContain('数据结构研究的是数据元素之间的关系');
    expect(c.result.pages[1]!.text).toContain('线性表是最常用的数据结构之一');
    expect(c.result.pages[2]!.text).toContain('栈是后进先出的线性表');
    // 章节只认页首标题
    expect(c.result.pages[0]!.chapter).toBe('第一章 数据结构绪论');
    expect(c.result.pages[2]!.chapter).toBe('第三章 栈与队列');
    // 标题保留在正文里（阅读器要渲染层次）
    expect(c.result.pages[0]!.text).toContain('## 第一章 数据结构绪论');
    expect(c.blockCount).toBe(12);
    expect(c.imageCount).toBe(0);
  });

  it('云端页数比原 PDF 少：整批拒绝，两边数字都报出来', () => {
    try {
      buildCloudResult({ contentList: json(REAL_BLOCKS), expectedPages: 4, sourceId: 's1' });
      throw new Error('应当抛错');
    } catch (e) {
      const err = e as MineruCloudError;
      expect(err.kind).toBe('page-count-mismatch');
      expect(err.message).toContain('3');
      expect(err.message).toContain('4');
    }
  });

  it('云端页数比原 PDF 多：同样整批拒绝（不裁剪、不猜）', () => {
    const more = [...REAL_BLOCKS, { type: 'text', text: '多出来的一页', page_idx: 3 }];
    expect(() =>
      buildCloudResult({ contentList: json(more), expectedPages: 3, sourceId: 's1' }),
    ).toThrow(/不一致/);
  });

  it('中间有空页但末尾页在：不算不一致，空页补位占位', () => {
    const gaps = REAL_BLOCKS.filter((b) => b.page_idx !== 1);
    const c = buildCloudResult({ contentList: json(gaps), expectedPages: 3, sourceId: 's1' });
    expect(c.result.pages).toHaveLength(3);
    expect(c.result.pages[1]!.text).toBe('');
    expect(c.result.pages[1]!.placeholder).toBe(true);
  });
});

describe('插图块：定位符与命名（P-C3 的入口）', () => {
  const withImage = [
    { type: 'text', text: '第一章 绪论', text_level: 2, page_idx: 0 },
    {
      type: 'image',
      img_path: 'images/abc123.jpg',
      img_caption: ['图1.1 含有电压源和电容器'],
      bbox: [90, 300, 400, 500],
      page_idx: 0,
    },
    { type: 'text', text: '图1.1 含有电压源和电容器', page_idx: 0 },
  ];

  it('image 块生成合法定位符，图注进正文（与本地一致）', () => {
    const c = buildCloudResult({ contentList: json(withImage), expectedPages: 1, sourceId: 's1' });
    expect(c.imageCount).toBe(1);
    expect(c.figures).toHaveLength(1);
    const fig = c.figures[0]!;
    expect(fig.name).toBe('images/abc123.jpg');
    expect(fig.page).toBe(1);
    expect(fig.kind).toBe('image');
    // 定位符必须能被本地解析器认（否则 images.ts 会把它当外链丢掉）
    const loc = parseLocator(fig.locator);
    expect(loc).not.toBeNull();
    expect(loc!.page).toBe(1);
    expect(loc!.block).toBe(2);
    expect(loc!.tier).toBe(CLOUD_TIER);
    // 图本身不进 text（charStart/charEnd 的偏移不能变）
    expect(c.result.pages[0]!.text).not.toContain('images/abc123.jpg');
    expect(c.result.pages[0]!.figures).toHaveLength(1);
    expect(c.result.pages[0]!.figures![0]!.locator?.block).toBe(2);
  });

  it('table / equation 块按类型记 kind', () => {
    const c = buildCloudResult({
      contentList: json([
        { type: 'table', img_path: 'images/t.jpg', page_idx: 0 },
        { type: 'equation', img_path: 'images/e.jpg', page_idx: 0 },
      ]),
      expectedPages: 1,
      sourceId: 's1',
    });
    expect(c.figures.map((f) => f.kind)).toEqual(['table', 'formula']);
    expect(c.figures.map((f) => f.locator)).toEqual([
      expect.stringMatching(/\/block:1$/),
      expect.stringMatching(/\/block:2$/),
    ]);
  });

  it('有 img_path 但类型认不出：当正文/跳过，不伪造插图', () => {
    const c = buildCloudResult({
      contentList: json([{ type: 'weird', img_path: 'images/x.jpg', text: '一段文字', page_idx: 0 }]),
      expectedPages: 1,
      sourceId: 's1',
    });
    expect(c.imageCount).toBe(0);
    expect(c.result.pages[0]!.text).toContain('一段文字');
  });

  it('doc 前缀是同一 sourceId 的稳定哈希，且是合法的 7 位以上十六进制', () => {
    expect(cloudDocId('s1')).toBe(cloudDocId('s1'));
    expect(cloudDocId('s1')).not.toBe(cloudDocId('s2'));
    expect(cloudDocId('中文 id')).toMatch(/^[0-9a-f]{7,8}$/);
    expect(cloudDocId('')).toMatch(/^[0-9a-f]{7,8}$/);
  });
});

/**
 * 分片解析（2026-11-30 实测发现的关键事实）。
 *
 * 对 `page_ranges:"5-7"` 提交时，云端返回的 `page_idx` 是**相对这一段**
 * 的 0 基编号（0/1/2），不是原 PDF 的绝对页号（4/5/6）。不加偏移直接
 * 写回，正文会串到第 1-3 页上去 —— 而且因为页数对得上，1:1 核对拦不住。
 */
describe('分片解析：page_idx 是段内相对页号，必须加偏移', () => {
  const SEGMENT = json([
    { type: 'text', text: '第五章 特征值估计', text_level: 2, page_idx: 0, bbox: [80, 60, 400, 90] },
    { type: 'image', image_caption: ['图 5-1 特征值分布'], img_path: 'images/a.jpg', page_idx: 0, bbox: [80, 100, 400, 200] },
    { type: 'text', text: '第六章 二次型', text_level: 2, page_idx: 1, bbox: [80, 60, 400, 90] },
    { type: 'text', text: '第七章 线性变换', text_level: 2, page_idx: 2, bbox: [80, 60, 400, 90] },
  ]);

  it('★ 5-7 那段写回后是第 5/6/7 页，不是第 1/2/3 页', () => {
    const c = buildCloudResult({
      contentList: SEGMENT,
      expectedPages: 3,
      sourceId: 's1',
      pageOffset: 4,
    });

    /* 总页数按「偏移 + 段长」= 7，所以前面 1-4 页是补位空页 */
    expect(c.result.pageCount).toBe(7);
    expect(c.result.pages).toHaveLength(7);
    const withText = c.result.pages.filter((p) => p.text.trim() !== '');
    expect(withText.map((p) => p.page)).toEqual([5, 6, 7]);
    expect(withText[0]!.text).toContain('第五章');
    expect(withText[1]!.text).toContain('第六章');
    expect(withText[2]!.text).toContain('第七章');
  });

  it('插图的 locator 也按绝对页号算（否则插图会贴到别的页）', () => {
    const c = buildCloudResult({ contentList: SEGMENT, expectedPages: 3, sourceId: 's1', pageOffset: 4 });
    expect(c.figures).toHaveLength(1);
    expect(parseLocator(c.figures[0]!.locator)?.page).toBe(5);
    expect(c.figures[0]!.page).toBe(5);
  });

  it('Markdown 里的页标记写的是绝对页号（parseMarkdown 靠它认页）', () => {
    const draft = toCloudMarkdown(parseContentList(SEGMENT), { sourceId: 's1', expectedPages: 3, pageOffset: 4 });
    const md = draft.markdown;
    expect(md).toContain('<!-- page 5 of 7 -->');
    expect(md).toContain('<!-- page 6 of 7 -->');
    expect(md).toContain('<!-- page 7 of 7 -->');
    expect(md).not.toContain('<!-- page 1 of 7 -->');
  });

  it('页数核对拿「偏移 + 段长」当基准：云端少给一页仍然整批拒', () => {
    const short = json([
      { type: 'text', text: '只有两页。', page_idx: 0 },
      { type: 'text', text: '第二页。', page_idx: 1 },
    ]);
    expect(() => buildCloudResult({ contentList: short, expectedPages: 3, sourceId: 's1', pageOffset: 4 })).toThrowError(
      /页数/,
    );
  });

  it('offset 传 0 / 负数 / 小数一律当整份（不悄悄挪页）', () => {
    for (const pageOffset of [0, -1, 2.5]) {
      const c = buildCloudResult({ contentList: SEGMENT, expectedPages: 3, sourceId: 's1', pageOffset });
      expect(c.result.pages[0]!.page).toBe(1);
    }
  });
});
