import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { RefObject } from 'react';
import type {
  Source,
  SourceImageRecord,
  SourceSegment,
  TextMark,
  TextMarkKind,
  NotemarkImage,
} from '@/core/model.ts';
import type { SourceService, SearchHit } from '@/core/sources.ts';
import type { AnnotationService } from '@/core/annotation-service.ts';
import type { PassageSelection } from '@/core/selection-passage.ts';
import { locateSelection, passageToMaterial } from '@/core/selection-passage.ts';
import type { OralMaterial } from '@/core/oral-review.ts';
import { newId } from '@/core/id.ts';
import { isWholePageNote } from '@/core/text-anchor.ts';
import { IconSources } from './icons.tsx';
import { ReaderFigure } from './ReaderFigure.tsx';
import { ReaderSidePanel } from './ReaderSidePanel.tsx';
import type { SourceResource } from '@/v2/core/resource-store.ts';
import { MarkdownBodyMarked } from './MarkdownBodyMarked.tsx';
import type { MarkRange } from './MarkdownBodyMarked.tsx';
import { paintTextMarks, clearTextMarks } from './paint-marks.ts';
import { domPointToRaw } from './dom-text-map.ts';
import { SelectionActionBar, measureSelectionRect } from './SelectionActionBar.tsx';
import { SearchResults } from './SearchResults.tsx';
import { PageSlider } from './PageSlider.tsx';
import { ReaderBottomNav } from './ReaderBottomNav.tsx';
import {
  EMPTY_SCROLL_MEMORY,
  rememberScroll,
  worthRemembering,
} from './reader-scroll.ts';
import { resumeSegmentIndex } from '@/v2/core/read-progress.ts';
import type { RectLike } from './selection-bar-place.ts';
import { snapFiguresToBlocks } from './snap-figures.ts';
import './reader-figure.css';

/**
 * 阅读器 —— 把「可点回原文」从一句徽章变成真的能点。
 *
 * ## 为什么这一页非有不可
 *
 * 在此之前，知识点上写着「可点回原文 · 第 N 页」，但**点不动**：
 * `anchors` 里明明存着 `{sourceId, page, charStart, charEnd}`，
 * 全库却没有任何一处拿它去定位正文。等于对用户撒了个谎 ——
 * 比不写这个徽章更糟，因为它冒充可信。
 *
 * 这一页只做一件事：**给定一个 anchor，把那一页的那一段话滚到眼前并高亮**。
 *
 * ## 几条不能省的规矩
 *
 * 1. **只认页内偏移，不算全文偏移**。`charStart/charEnd` 是相对
 *    `SourceSegment.text` 的偏移（见 `src/core/model.ts` 的注释）。
 *    拿它去切全文，页码一多就整体错位。
 * 2. **切不出来就如实说**，不要硬套一个位置。偏移越界、或切出来的
 *    文字跟引文对不上时，退回到「按引文搜索」；再找不到就明说
 *    「原文位置找不到了」，并仍然把那一页显示出来 —— 让用户自己看。
 * 3. **高亮是 `mark` 元素**，不是靠 CSS 猜位置。所以文本本身不变形，
 *    复制粘贴出来的还是原文。
 * 4. 没有 anchors（粘贴文本/章节切分的资料）时，退化成**纯阅读器**，
 *    可以翻页、可以搜，但不高亮。不给假的高亮。
 */

/** 一个要定位的目标：从知识点/题目带过来的位置 */
export interface ReaderTarget {
  sourceId: string;
  /** 页码，从 1 开始 */
  page?: number;
  charStart?: number;
  charEnd?: number;
  /** 原文引用。偏移失效时用它兜底搜索 */
  quote?: string;
  /**
   * 目标所在段的 id（2026-11-20 加）。
   *
   * ## 为什么必须加这个字段
   *
   * 它**以前就不存在**，而 `SourceLocation` 与搜索结果里都有 segmentId ——
   * 于是调用方传了也没人读（TypeScript 不会报错，因为对象字面量多传字段
   * 在跨 props 传时会被忽略或宽化）。阅读器只能按 `page` 猜段，
   * 而 **page 在一份资料里不唯一**（按章节切分时 page = index；
   * OCR 资料也可能多段共用页码）。
   *
   * 实测后果：跨资料搜索结果点进去，页码对了、顶部显示
   * 「已定位到第 9 页的原文位置」，但**正文里没有任何高亮** ——
   * 选中的那段不是偏移所在的那段，偏移越界后被静默丢弃。
   *
   * 有它就精确匹配；没有（旧数据）退回按页码，不编造。
   */
  segmentId?: string;
}

export interface ReaderPageProps {
  sourceService: SourceService;
  /**
   * 批注服务（2026-11-09）。
   *
   * 可选：不传就只是没有批注功能（侧栏「批注」页仍会显示，
   * 但加标记按钮点了不会存）。传了才有真正的读写。
   * 做成可选是为了让测试与「只看正文」的场景不必构造它。
   */
  annotations?: AnnotationService;
  /** 要打开的资料；null 表示还没选 */
  initialSourceId: string | null;
  /** 要定位到的位置；null 表示只是打开来读 */
  target: ReaderTarget | null;
  /**
   * 返回按钮上写哪一页（2026-11-09）。
   *
   * 不传就写「返回资料」。传了写「返回错题与待巩固」这种具体页名 ——
   * 用户从错题跳进来最怕「返回后不知道自己在哪」。
   */
  backLabel?: string;
  /**
   * 「用这段提问」（2026-11-10）。
   *
   * 用户在正文里选中一段后，浮层上的按钮调它，参数是**已经拼好的素材**
   * （在 ReaderPage 里拼，因为要这一段的完整正文来给短选区扩上下文 ——
   * 见 handleAskAboutSelection 的注释）。阅读器不知道提问怎么问、
   * 谁来问，它只知道「用户选了这段，想拿它提问」。
   *
   * 可选：不传就不显示浮层。这保证「没接 AI」的场景下
   * 不会冒出一个点了没反应的按钮（硬约束第 7 条：不做假开关）。
   */
  onAskAboutSelection?: (material: OralMaterial) => void;
  /** 不能提问的原因；有值就把按钮禁用并显示原因 */
  askDisabledReason?: string | null;
  /**
   * 划选一段 → 让 AI 做成闪卡（2026-11-14，用户要求）。
   *
   * 用户原话：「让 ai 写闪卡这个功能可以再接入资料库，和让 ai 提问一样，
   * 用户可以划选资料内容制作闪卡」。
   *
   * 与 `onAskAboutSelection` 拿的是**同一种素材**（OralMaterial）——
   * 拼素材的逻辑（短选区扩上下文、带上资料名与页码）已经在那里写好了，
   * 这里直接复用，不另写一套（否则两处对"上下文留多长"的口径会漂）。
   */
  onMakeCardFromSelection?: (material: OralMaterial) => void;
  /** 不能做闪卡的原因（没接 AI 时） */
  cardDisabledReason?: string | null;
  /**
   * 外部资源（2026-11-22，方案 7.3）。
   *
   * 右栏的「资源」标签要用它。不给就不显示那个标签（不做假开关）。
   */
  resources?: {
    sourceId: string;
    items: readonly SourceResource[];
    onAdd: (r: SourceResource) => void;
    onRemove: (id: string) => void;
  };
  onBack: () => void;
}

type LoadPhase =
  | { kind: 'loading' }
  | {
      kind: 'ready';
      source: Source;
      segments: SourceSegment[];
      /**
       * 正文里的插图（2026-11-08）。
       *
       * 与 segments 一起载入，但**不参与** charStart/charEnd 的计算 ——
       * 图片在正文里不占字符，只是「插在这里」。见 core/mineru/images.ts 的说明。
       */
      figures: SourceImageRecord[];
    }
  | { kind: 'error'; message: string };

/**
 * 「锚点覆盖整段」的判定阈值（2026-11-09）。
 *
 * `segmentsToMaterials` 给「从原文出题」的锚点是 `charStart=0 /
 * charEnd=整段长度`。这种范围不该在高亮里当普通区间画出来 ——
 * 那会把整页刷亮，看着像界面坏了。
 *
 * 0.8 而不是 1.0：`charEnd` 用的是 `text.trim().length`，而 seg.text
 * 可能带首尾空白，两者不完全相等。留余量避免漏判。
 */
const WHOLE_SEGMENT_RATIO = 0.8;

/** 高亮落点。null 表示这一页没有可高亮的区间（纯阅读）。 */
interface Highlight {
  start: number;
  end: number;
  /**
   * 定位可信度，如实显示给用户：
   *  - 'anchor'   偏移直接命中（最可靠）
   *  - 'quote'    偏移对不上，靠引文搜回来
   *  - 'none'     没找到，只有页码
   */
  via: 'anchor' | 'quote' | 'none';
  /**
   * 这是不是「临时定位高亮」（2026-11-20）。
   *
   * ## 为什么要有这个区分
   *
   * 用户要求：「定位到句子时应该和标注的高亮效果一样，只不过换成橙光，
   * 用来与高亮和备注区分开来。该橙光是临时的，当用户转到其他页面/界面时就会消失。」
   *
   * 所以它必须满足两条：
   *  1. **视觉上与标注高亮同形**（同样是给文字套底色），只是颜色改橙
   *  2. **不持久**：翻页、返回、换页签就没了，也**绝不写库**
   *
   * 为什么用字段而不是另开一套 highlight 状态：定位逻辑（偏移校验、
   * 引文兜底、整段锚点判定）全在同一个 effect 里算，另开一套会让那套
   * 判定写两遍 —— 而它们必须完全一致，否则「定位准不准」会因入口而异。
   */
  transient?: boolean;
}

export function ReaderPage({
  sourceService,
  annotations,
  initialSourceId,
  target,
  backLabel,
  onAskAboutSelection,
  onMakeCardFromSelection,
  cardDisabledReason,
  askDisabledReason,
  onBack,
  resources,
}: ReaderPageProps) {
  const [phase, setPhase] = useState<LoadPhase>({ kind: 'loading' });
  /** 当前显示第几段（= 第几页）。1-based。 */
  const [pageNo, setPageNo] = useState(1);
  const [highlight, setHighlight] = useState<Highlight | null>(null);
  const [jumpNote, setJumpNote] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [searchNote, setSearchNote] = useState<string | null>(null);
  /**
   * 搜索的全部命中（2026-11-11）。
   *
   * 用户搜「分析」得到 24 处，旧版只跳第一处。现在全部留在 state 里
   * 交给 SearchResults 列出，点哪条跳哪条。
   */
  const [searchHits, setSearchHits] = useState<readonly SearchHit[]>([]);
  /** 产生这批结果的关键词（用于在片段里标出来；与输入框分开，避免边打字边变） */
  const [searchKeyword, setSearchKeyword] = useState('');
  /** 当前正在看第几条命中 */
  const [activeHit, setActiveHit] = useState(0);
  /** 搜索结果「只看当前页」（2026-11-11 用户要求加） */
  const [onlyCurrentPage, setOnlyCurrentPage] = useState(false);
  /**
   * 右栏要切到哪个页签（2026-11-11 晚，「先选再写」用）。
   *
   * 用户点浮层「写备注」→ 设成 'note'，右栏跟过去。
   * 用递增 token 而不是布尔，见 ReaderSidePanel 的 focusNoteToken 注释。
   */
  const [sideMode, setSideMode] = useState<'view' | 'annotate' | 'note' | undefined>(undefined);
  const [noteFocusToken, setNoteFocusToken] = useState(0);

  /**
   * 页码输入框的值（2026-11-11 晚）。
   *
   * 独立受控而不是直接显示 pageNo：用户输入「1」想打「12」时，
   * 若直接绑定 pageNo，第一下就会被 clamp 回 1，永远打不进两位数。
   * 所以输入过程不生效，回车 / 失焦才跳。
   */
  const [pageInput, setPageInput] = useState('1');
  const bodyRef = useRef<HTMLDivElement | null>(null);
  /*
   * 真正的滚动容器是 `.reader-main`，不是 `.reader-body`（2026-11-13 查明）。
   *
   * `.reader-body` 也写了 `overflow-y: auto`，但它是 `flex: 1` 且内容高度
   * 由父级约束，实测 `scrollHeight === clientHeight`（不滚）；
   * 页面级的滚动发生在 `.reader-main`（`overflow-y: auto`）。
   *
   * 这个区别以前没人发现，因为原来的 `bodyRef.current?.scrollTo({top:0})`
   * **从来没有生效过** —— 翻页时用户其实停在原处。做「记住每段读到哪」时
   * 才暴露出来：无论怎么翻，读到的 scrollTop 都是 0。
   */
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  /*
   * 每段各自滚到哪儿（2026-11-13）。
   *
   * 用 ref 而不是 state：滚动事件每秒几十次，进 state 会让整页重渲染。
   * 它只在两个时刻被读：翻页后恢复位置、离开时不需要写库（纯会话内记忆）。
   */
  const scrollMemoryRef = useRef<Map<number, number>>(new Map(EMPTY_SCROLL_MEMORY));
  /** 正在恢复位置时不要把它当成用户的滚动记下来，否则会覆盖原来的值 */
  const restoringScrollRef = useRef(false);
  const markRef = useRef<HTMLElement | null>(null);
  /**
   * 第一个备注元素（2026-11-11）。
   *
   * 用户要求「点击会定位原文」，而备注在正文里是 `<span class="reader-note">`，
   * 需要拿到它的 DOM 句柄才能滚过去。定位逻辑（locateNote）已按文字内容找，
   * 这个 ref 作为「精确命中时直接滚」的快速路径。
   */
  const noteRef = useRef<HTMLElement | null>(null);

  /**
   * 批注状态（2026-11-09）。
   *
   * `pageMarks` 是**当前页**的标记。不把所有页的都载进来：
   * 一本几百页的书全量载入既慢又没必要，标记天然按页归属。
   */
  const [pageMarks, setPageMarks] = useState<TextMark[]>([]);
  /** 正文里当前选中的文字（空串 = 没选中）。决定「加标记」按钮是否可用 */
  const [selectionText, setSelectionText] = useState('');
  /**
   * 选区的视口矩形（2026-11-10）。
   *
   * 与 selectionText 分开放：文字用于判断「有没有选」，
   * 矩形用于定位浮层。两者一起变化，但消费方不同
   * （浮层要矩形，右栏要布尔）。
   */
  const [selectionRect, setSelectionRect] = useState<RectLike | null>(null);

  /**
   * 最近一次**有效**的正文选区（2026-11-11）。
   *
   * 为什么需要：用户「选中文字 → 点备注输入框 → 打字」时，
   * 点进输入框会让浏览器清掉正文选区。如果没有这个记忆，
   * `selectionText` 变空、「划选备注」按钮瞬间变灰，
   * 用户没法提交刚选的那句话 —— 实测反馈就是「划线备注按钮不可用」。
   *
   * ⚠️ 必须是 state 而不是 ref：ref 改了不会触发重新渲染，
   * 界面读到的还是旧值，按钮照样是灰的。第一版用了 ref，
   * 被 verify-note-button.cjs 的「第2步」抓出来。
   */
  const [recentSelection, setRecentSelection] = useState('');

  /**
   * 上一次有效选区换算出的**原文偏移**（2026-11-11 第二轮）。
   *
   * 为什么单独存一份偏移：用户点进备注输入框后，浏览器会清掉正文选区，
   * 之后再也算不出来了。所以趁选区还在就换算好存下来，
   * 提交时直接用它 —— 不再拿引文去原文里搜（那条路会失败并退化成整页备注）。
   *
   * `null` 表示没有可用偏移（例如选区落在表格里），此时才退回按引文搜索。
   */
  const [recentSelRange, setRecentSelRange] = useState<{ start: number; end: number } | null>(
    null,
  );

  /**
   * 划选备注「定位失败」提示（2026-11-11）。
   *
   * 为什么需要：定位失败时不再静默把锚点撑成整页（那会变成错数据），
   * 而是如实告诉用户「没定位到，请重新选择」。
   * 静默失败是最坏的一种 —— 用户以为存上了，其实是条覆盖全文的错锚点。
   */
  const [noteLocateFailed, setNoteLocateFailed] = useState(false);

  /**
   * 原图查看。
   *
   * ## 为什么必须有
   *
   * 用户报的原话是「PDF 文件依旧查看不了」。在此之前阅读器只显示
   * **提取出来的文字** —— 对扫描件是空的，对图文混排的教材则丢掉了所有
   * 图、公式、表格。而这正是用户要「对照检查 OCR 有没有错」时最需要看的。
   *
   * ## 实现取舍
   *
   * 用现成的 `renderSourcePage`（pdfjs → canvas → PNG dataURL），
   * 而不是嵌一个 `<embed src=blob:>` 让浏览器自己渲染：
   *  - 后者在 Electron 的 file:// 下有 CSP 与插件限制，实测不可靠；
   *  - 而且拿不到「渲染到第几页」的控制权。
   *
   * 只渲染**当前这一页**：整本 628 页一次性渲染会吃掉几百 MB 内存。
   */
  const [showOriginal, setShowOriginal] = useState(false);
  const [originalImage, setOriginalImage] = useState<string | null>(null);
  const [originalError, setOriginalError] = useState<string | null>(null);
  const [originalLoading, setOriginalLoading] = useState(false);
  /** 有没有原文件可供渲染（没有就藏掉这个开关，不摆假按钮） */
  const [canShowOriginal, setCanShowOriginal] = useState(false);

  /**
   * 全屏沉浸阅读（2026-11-17 用户要求「资料库能全屏查看资料」）。
   *
   * 真全屏走浏览器 Fullscreen API（Electron 里即 F11 式整窗全屏），
   * 同时用 reader-page--fullscreen 这个 class 收起右侧栏与搜索框，
   * 把整块屏幕让给正文/原图。
   *
   * 状态以 document.fullscreenElement 为准（Esc / F11 退出时浏览器
   * 会发 fullscreenchange，这里跟着同步，按钮文案才不会说谎）。
   */
  const [isFullscreen, setIsFullscreen] = useState(false);

  useEffect(() => {
    const onChange = () => setIsFullscreen(!!document.fullscreenElement);
    document.addEventListener('fullscreenchange', onChange);
    return () => document.removeEventListener('fullscreenchange', onChange);
  }, []);

  /*
   * 先切 state（沉浸布局），再异步申请真全屏。
   *
   * 不能把 setIsFullscreen 放进 await / catch 里：requestFullscreen()
   * 在非用户手势（CDP 点击、自动化）或环境不支持时，promise 可能长时间
   * 不 settle，按钮就会看起来「点了没反应」。先切 state 保证点击即时生效，
   * 真全屏成功时 fullscreenchange 再同步一次（此时以 API 状态为准）。
   */
  const toggleFullscreen = useCallback(() => {
    const next = !isFullscreen;
    setIsFullscreen(next);
    if (next) {
      try {
        void document.documentElement.requestFullscreen?.().catch(() => {
          /* 被拒绝/不支持：保留纯沉浸布局，不回滚 state */
        });
      } catch {
        /* 同步抛错：同样保留纯沉浸 */
      }
    } else {
      try {
        if (document.fullscreenElement) void document.exitFullscreen();
      } catch { /* 已退出 */ }
    }
  }, [isFullscreen]);

  /*
   * Esc 退出兜底。真全屏下浏览器自己处理 Esc 并触发 fullscreenchange，
   * 上面已经同步；但降级成纯沉浸时没有 fullscreenchange，
   * 所以这里必须自己接 —— 否则用户按 Esc 退不出去。
   */
  useEffect(() => {
    if (!isFullscreen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (document.fullscreenElement) void document.exitFullscreen();
      else setIsFullscreen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isFullscreen]);

  // ---------- 载入资料与正文 ----------
  useEffect(() => {
    let cancelled = false;

    async function load() {
      if (!initialSourceId) {
        setPhase({ kind: 'error', message: '没有指定要打开的资料。' });
        return;
      }
      setPhase({ kind: 'loading' });
      try {
        const source = await sourceService.get(initialSourceId);
        if (cancelled) return;
        if (!source) {
          setPhase({ kind: 'error', message: '这份资料已经不在了。可能刚被删除。' });
          return;
        }
        const segments = await sourceService.getSegments(initialSourceId);
        if (cancelled) return;
        /*
         * 插图与正文一起取。
         *
         * 为什么不是「翻到哪页取哪页」：图在 IndexedDB 里，一次全取
         * 一份 36 页教材才 88 条、几十毫秒；而按页取要加索引动库版本，
         * 收益等 628 页的书真的卡了再说。
         *
         * 取不到（旧库、或转换时 MinerU 没切出图）就是空数组，
         * 阅读器照常显示正文，不提示「图片加载失败」—— 没有图不是错误。
         */
        const figures = await sourceService.getFigures(initialSourceId);
        if (cancelled) return;
        setPhase({ kind: 'ready', source, segments, figures });
      } catch (err) {
        if (cancelled) return;
        setPhase({
          kind: 'error',
          message: err instanceof Error ? err.message : '读不出这份资料的正文。',
        });
      }
    }

    void load();
    return () => {
      cancelled = true;
    };
  }, [initialSourceId, sourceService]);

  // ---------- 定位到目标 ----------
  useEffect(() => {
    if (phase.kind !== 'ready') return;

    const segments = phase.segments;
    if (segments.length === 0) {
      setHighlight(null);
      setJumpNote(null);
      return;
    }

    /*
     * 没有目标 → 纯阅读。
     *
     * 但要**先看这份资料有没有阅读记录**（2026-11-13）：用户要求
     * 「记住上一次打开资料的状态」，并且明确「不提示，直接自动回到上次位置」。
     *
     * 恢复的是「上次停留的那一段」，不是「读过的最远那一段」——
     * 他上次可能正往回翻看第 3 页，把他丢到第 20 页反而更困惑。
     */
    if (!target) {
      const resumeIdx = resumeSegmentIndex(phase.source.readProgress, segments.length);
      if (resumeIdx !== null) {
        const seg = segments[resumeIdx];
        if (seg) {
          setPageNo(seg.index);
          setPageInput(String(seg.index));
          setHighlight(null);
          setJumpNote(null);
          /*
           * 回到上次那一段内的滚动位置。
           *
           * 放进 rAF：这一帧 `.reader-main` 还是旧内容，量出来的
           * 可滚上限不对，直接 scrollTo 会被夹到 0。
           * 与 goPage 里的恢复是同一套做法。
           */
          const savedTop = phase.source.readProgress?.lastScrollTop ?? 0;
          restoringScrollRef.current = true;
          requestAnimationFrame(() => {
            const maxTop = Math.max(
              0,
              document.documentElement.scrollHeight - document.documentElement.clientHeight,
            );
            window.scrollTo({ top: Math.min(Math.max(0, savedTop), maxTop) });
            restoringScrollRef.current = false;
          });
          return;
        }
      }
      setPageNo(1);
      /* 同步页码输入框（2026-11-13）：不同步的话它会停在上一次的数字上 */
      setPageInput('1');
      setHighlight(null);
      setJumpNote(null);
      return;
    }

    /*
     * 选哪一段（2026-11-20 修：优先用 segmentId）。
     *
     * ## 原来的问题
     *
     * 只按 `page` 找：`segments.find(s => s.page === wantPage)`。
     * 而 **page 在一份资料里不唯一** —— 按章节切分的资料里
     * `page = index`，一个章节跨多页时会有重复；OCR 出来的资料也可能
     * 多段共用同一页码。命中第一个就可能是错的那段。
     *
     * 更糟的是 `ReaderTarget.segmentId` 这个字段**此前从未被读取**
     * （全文件只有搜索命中那一处用 segmentId，不是 target 的）。
     * 也就是说所有带 segmentId 的跳转——错题、知识点、搜索结果——
     * 都只按页码猜段，偏移再精确也会落到错的段上。
     *
     * 实测现象：跨资料搜索结果点进去，页码对了、顶部也显示
     * 「已定位到第 9 页的原文位置」，但正文里**没有任何高亮** ——
     * 因为选中的那一段不是偏移所在的那段，偏移越界后被丢弃。
     *
     * ## 修法
     *
     * 有 segmentId 就精确匹配；没有（旧数据）才退回按页码，
     * 与 `SourceLocation.segmentId` 的注释里写的读取口径一致：
     * 「有就精确匹配，没有退回 page，不编造」。
     */
    const wantPage = target.page ?? 1;
    const seg =
      (target.segmentId ? segments.find((s) => s.id === target.segmentId) : undefined) ??
      segments.find((s) => s.page === wantPage) ??
      segments[0];
    if (!seg) {
      setHighlight(null);
      setJumpNote('这份资料没有可显示的正文。');
      return;
    }
    setPageNo(seg.index);
    /*
     * 同步页码输入框（2026-11-13 修）。
     *
     * 输入框是独立受控的（`pageInput`），只在 `goPage` 里被同步。
     * 而从「资料库跳页」「错题跳原文」这些入口进来时走的是**这个 effect**，
     * 不经过 `goPage` —— 于是正文已经到第 3 页，输入框还写着「1」。
     * 用户看到两个互相矛盾的数字，会以为跳转没生效。
     */
    setPageInput(String(seg.index));
    setJumpNote(seg.page === wantPage ? null : `原文第 ${wantPage} 页不存在，已回到第 ${seg.page} 页。`);

    const text = seg.text;

    /*
     * 「整段锚点」不该整页刷亮（2026-11-09 修）。
     *
     * 「从原文出题」的锚点是 `charStart=0 / charEnd=整段长度` ——
     * 它表示「这道题出自这一段」，不是「这整段都是重点」。
     * 以前把它当普通偏移处理，用户从错题跳过来看到的是**满屏高亮**，
     * 像界面坏了（用户实测反馈：「整个页面都是高光，这有点抽象」）。
     *
     * 现在：跨度接近整段时**不画高亮**，只靠跳页 + 上方那句
     * 「这道题从原文整段出的，点一下到第 N 页看完整上下文」说明位置。
     * 整段落高亮不传递任何信息，只制造视觉噪音。
     */
    const csRaw = target.charStart;
    const ceRaw = target.charEnd;
    const spanIsWholeSegment =
      typeof csRaw === 'number' &&
      typeof ceRaw === 'number' &&
      text.length > 0 &&
      ceRaw - csRaw >= text.length * WHOLE_SEGMENT_RATIO;

    // 1) 先试偏移。这是最可靠的：偏移是从这份正文里实测出来的。
    const cs = target.charStart;
    const ce = target.charEnd;
    if (
      !spanIsWholeSegment &&
      typeof cs === 'number' &&
      typeof ce === 'number' &&
      cs >= 0 &&
      ce > cs &&
      ce <= text.length
    ) {
      // 有引文时校验一下，防止偏移是别处的
      const sliced = text.slice(cs, ce);
      const quoteOk =
        !target.quote || normalizeForCompare(sliced) === normalizeForCompare(target.quote);
      if (quoteOk) {
        setHighlight({ start: cs, end: ce, via: 'anchor', transient: true });
        return;
      }
      // 偏移越界对不上 → 落到下面的引文搜索
    }

    // 2) 偏移不可用，靠引文在这份资料里搜
    const quote = target.quote?.trim();
    if (quote) {
      for (const s of segments) {
        const idx = s.text.indexOf(quote);
        if (idx !== -1) {
          if (s.index !== seg.index) {
            setPageNo(s.index);
            setJumpNote(`引文实际在第 ${s.page} 页，已跳过去。`);
          }
          setHighlight({ start: idx, end: idx + quote.length, via: 'quote', transient: true });
          return;
        }
      }
    }

    /*
     * 3) 整段锚点：**不画**（2026-11-20 最终定）。
     *
     * ## 为什么又改回来了
     *
     * 先按用户要求「具体不到某一句就把那一段标出来」做了段落级高亮
     * （一层很淡的橙底）。用户看了实测截图后指出：
     *
     * > 我看都是一整个页面被标注了，如果是整页标注的话那就不能称作段落，
     * > 那就不需要标注。
     *
     * 这个判断是对的，而且有数据支持 —— 实测他的资料
     * **一页就是一段**（`avgSegmentsPerPage: 1.00`，23/23 道已发布题
     * 的锚点跨度都等于整段长度）。所以「标出这一段」在这个库里
     * 等于「标出整页」，既不传递信息，也确实不能叫「段落级」。
     *
     * 于是回到 2026-11-09 那条更朴素的规则：**标不出来就不标**，
     * 只把页码显示出来，并说清为什么没标。
     *
     * ## 真正该修的是数据（不是渲染）
     *
     * 这些题是「从原文出题 / 自选改造」生成的，锚点天生是整段。
     * **从知识点出题**才能拿到句子级位置 —— 知识点自带
     * `charStart/charEnd`（实测 44~144 字，是真句子）与逐字 `quotes`，
     * `pointsToMaterials` 会原样继承给题目，阅读器就能圈准那一句。
     */
    if (spanIsWholeSegment) {
      setHighlight({ start: 0, end: 0, via: 'none' });
      setJumpNote(
        `这道题出自第 ${seg.page} 页的整段内容，精确不到具体句子，所以不标注。`,
      );
      return;
    }

    // 4) 都没找到 —— 只显示页码，明说没定位到
    setHighlight({ start: 0, end: 0, via: 'none' });
  }, [phase, target]);

  // 高亮出现后把它滚到视野里
  useEffect(() => {
    if (!markRef.current) return;
    const el = markRef.current;
    // block:'center' 让上下文同时在视野里，而不是把高亮顶到最上边
    el.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }, [highlight, pageNo]);

  // ---------- 原图渲染 ----------
  // 只在「打开原图」且是可渲染原件的格式时按需渲染当前页。整本预渲染会吃几百 MB 内存。
  useEffect(() => {
    if (phase.kind !== 'ready') return;
    if (!showOriginal) return;
    const kind = phase.source.kind;
    if (kind !== 'pdf' && kind !== 'pptx') return;

    let cancelled = false;
    setOriginalLoading(true);
    setOriginalError(null);

    async function render() {
      if (phase.kind !== 'ready') return;
      try {
        const bytes = await sourceService.getOriginalFile(phase.source.id);
        if (cancelled) return;
        if (!bytes || bytes.byteLength === 0) {
          setCanShowOriginal(false);
          setOriginalError('这份资料没有保存原始文件，看不了原图。');
          return;
        }
        // 按格式选渲染器：PDF 走 pdfjs，PPTX 走 pptx-wasm（2026-11-17）
        const rendered =
          phase.source.kind === 'pptx'
            ? await (async () => {
                const { renderPptxPage } = await import('@/core/source-render/pptx-page.ts');
                return renderPptxPage(bytes, pageNo, { targetWidth: 1100 });
              })()
            : await (async () => {
                const { renderSourcePage } = await import('@/core/source-render/source-page.ts');
                return renderSourcePage(bytes, pageNo, { targetWidth: 1100 });
              })();
        if (cancelled) return;
        setOriginalImage(rendered.imageData);
      } catch (err) {
        if (cancelled) return;
        setOriginalError(
          err instanceof Error ? err.message : '这一页渲染不出来（文件可能损坏或缺字体）。',
        );
      } finally {
        if (!cancelled) setOriginalLoading(false);
      }
    }

    void render();
    return () => {
      cancelled = true;
    };
  }, [phase, showOriginal, pageNo, sourceService]);

  // 载入后判断有没有原文件可看（PDF / PPTX 才有意义）
  useEffect(() => {
    if (phase.kind !== 'ready') return;
    const kind = phase.source.kind;
    if (kind !== 'pdf' && kind !== 'pptx') {
      setCanShowOriginal(false);
      return;
    }
    let cancelled = false;
    void (async () => {
      try {
        const has = await sourceService.hasOriginalFile(phase.source.id);
        if (!cancelled) setCanShowOriginal(has);
      } catch {
        if (!cancelled) setCanShowOriginal(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [phase, sourceService]);

  const seg: SourceSegment | null = useMemo(() => {
    if (phase.kind !== 'ready') return null;
    return phase.segments.find((s) => s.index === pageNo) ?? phase.segments[0] ?? null;
  }, [phase, pageNo]);

  const totalSegments = phase.kind === 'ready' ? phase.segments.length : 0;

  /*
   * 当前资料的 id。
   *
   * 不能等 ready 分支里解构出的 `source` —— 那些 effect / 回调
   * 写在解构之前（它们在渲染的全部路径上都要成立）。
   * 这里从 phase 直接取，未 ready 时是 null。
   */
  const sourceId = phase.kind === 'ready' ? phase.source.id : null;
  /**
   * 这一页能不能写备注（2026-11-11 晚）。
   *
   * 选区浮层里是否出现「写备注」取决于它 —— 没有资料 id 或没有
   * 注释服务时不该给一个点了没反应的按钮。
   * ⚠️ 必须定义在 sourceId 之后（它是 const，有暂时性死区）。
   */
  const notesEnabled = Boolean(annotations && sourceId && seg);

  /**
   * 翻页或换资料时重新载入这一页的标记。
   *
   * 依赖 seg.id 而不是 pageNo：换了资料但页码相同时，
   * pageNo 没变，光看它不会重新载入 —— 那就把上一本书的标记显示了。
   */
  useEffect(() => {
    if (!annotations || !sourceId || !seg) {
      setPageMarks([]);
      return;
    }
    let cancelled = false;
    void (async () => {
      try {
        const rec = await annotations.get(sourceId, seg.page);
        if (!cancelled) setPageMarks(rec?.textMarks ?? []);
      } catch {
        if (!cancelled) setPageMarks([]);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [annotations, sourceId, seg]);

  /**
   * 跟踪「正文里有没有选中文字」。
   *
   * ## 为什么用 document 级的 selectionchange
   *
   * 第一版挂在 bodyRef 的 mouseup/keyup 上，依赖写成 `[]`。
   * 问题：effect 首次执行时还在 loading，`bodyRef.current` 是 null，
   * 直接 return —— 等正文渲染出来，监听器**再也没绑上**。
   * 表现是「选中了字，加标记按钮仍然是灰的」，实测确认。
   *
   * selectionchange 是文档级事件，不依赖容器何时出现，
   * 也不会因为翻页换 DOM 而失效。它唯一的代价是不告诉我们「用什么动作选的」，
   * 而我们本来也不关心动作，只关心「当前选区落在哪」。
   *
   * ## 为什么仍然要判容器归属
   *
   * 用户在右侧边栏里选中备注文字时，选区不在正文容器里。
   * 不判的话按钮会亮起来，点下去标的是那句备注 —— 明显不对。
   */
  useEffect(() => {
    const onSelectionChange = () => {
      const el = bodyRef.current;
      const sel = window.getSelection();
      if (!el || !sel || sel.rangeCount === 0) {
        /*
         * 选区没了 —— 但**不要立刻清空**（2026-11-11 修）。
         *
         * 用户的实际操作顺序是「在正文里选中 → 点备注输入框 → 打字」。
         * 点进输入框会让浏览器把正文选区清掉，于是 selectionText 变空、
         * 「划选备注」按钮瞬间变灰 —— 用户根本没法提交自己刚选的那句话。
         *
         * 实测反馈：「划线备注按钮不可用」。
         *
         * 修法：选区消失时**保留**上一次的记录（recentSelection），
         * 由「点击正文外部」或「提交后」显式清除。
         * 这与批注的语义一致 —— 批注也允许选完再点按钮。
         */
        setSelectionRect(null);
        /* 只有确实没有历史选区时才清文字 */
        if (!recentSelection) setSelectionText('');
        return;
      }
      const text = sel.toString().trim();
      if (!text) {
        setSelectionRect(null);
        if (!recentSelection) setSelectionText('');
        return;
      }
      const root = sel.getRangeAt(0).commonAncestorContainer;
      const inside = el.contains(root.nodeType === 1 ? root : root.parentNode);

      if (inside) {
        /* 有效选区：记住它，供「点完输入框再提交」使用 */
        setRecentSelection(text);
        setSelectionText(text);
        setSelectionRect(measureSelectionRect(el));
        /*
         * ⚠️ 关键（2026-11-11 第二轮）：**趁选区还在，把原文偏移算准存下来**。
         *
         * 这是「备注变成整页备注」那个 bug 的正解。
         *
         * 旧做法：等到用户写完备注、点提交时才去算偏移。可那时选区已经被
         * 浏览器清掉了（点输入框就清），只能退回「拿引文去原文里搜」。
         * 而引文是从**渲染后的 DOM** 取的（不含 `#`、`$v_{s}$` 已变成 `vs`），
         * 在原始 `seg.text` 里根本搜不到 —— 于是 `locateSelection` 返回 -1，
         * 上层兜底成 `start=0, end=全文长度`，正好落进 `isWholePageNote`
         * 的判据，用户看到的就是「我明明只划了一段，怎么成了整页备注」。
         *
         * 现在用 `domPointToRaw`（读渲染时写下的 data-raw）在**选区存活时**
         * 直接换算成原文偏移。这条路径不需要搜索、也不需要引文，
         * 所以含公式、含标题的段落同样准确。
         */
        try {
          const r = sel.getRangeAt(0);
          const rawStart = domPointToRaw(el, r.startContainer, r.startOffset);
          const rawEnd = domPointToRaw(el, r.endContainer, r.endOffset);
          if (rawStart >= 0 && rawEnd > rawStart) {
            setRecentSelRange({ start: rawStart, end: rawEnd });
          } else {
            setRecentSelRange(null);
          }
        } catch {
          setRecentSelRange(null);
        }
      } else {
        /*
         * 选区落在正文之外（比如用户在侧栏里选中了备注文字）。
         * 不清历史 —— 用户可能只是点了别处，还想回来提交刚才那句。
         */
        setSelectionRect(null);
      }
    };

    document.addEventListener('selectionchange', onSelectionChange);
    return () => document.removeEventListener('selectionchange', onSelectionChange);
  }, []);

  /**
   * 把用户批注画到正文上（2026-11-09）。
   *
   * ## 为什么放在渲染之后、还要等一帧
   *
   * 走的是 CSS Custom Highlight API，需要正文 DOM **已经存在**
   * 才能把「段内字符区间」映射成 Range。这个 effect 依赖
   * pageNo / pageMarks / seg，DOM 更新在同一轮 commit 里完成，
   * 但为了躲开 React 的批处理边界，延一帧再画最稳。
   *
   * ## 依赖里为什么有 seg.text.length 而不是整个 seg
   *
   * 换页时段对象会换，但**同一份资料重解析后 text 可能变长变短**
   * 而页码不变。带上长度才能在那种情况下重画。
   */
  useEffect(() => {
    const el = bodyRef.current;
    if (!el || !seg) {
      clearTextMarks();
      return;
    }
    const raf = requestAnimationFrame(() => {
      paintTextMarks(el, seg, pageMarks);
    });
    return () => {
      cancelAnimationFrame(raf);
      /* 翻页/卸载时清掉，避免上一页的标记残留在新页上 */
      clearTextMarks();
    };
  }, [seg, pageMarks, pageNo, showOriginal]);

  /** 加一条标记：把当前选区做成锚点存进这一页 */
  const handleAddMark = useCallback(
    (kind: TextMarkKind) => {
      if (!annotations || !sourceId || !seg || !selectionText) return;
      const sel = window.getSelection();
      /* 2026-11-18：exact 用 let —— 公式选区会在下面改成原文源码切片（与还原同源） */
      let exact = selectionText;
      /*
       * 算这条标记在**这一页正文**里的字符偏移。
       *
       * ⚠️ 不能简单用 `seg.text.indexOf(exact)`：同一句话在一页里
       * 出现两次时，indexOf 永远给第一个 —— 用户标的是第二处，
       * 高亮却画在第一处。而界面上看着都像对的，极难发现。
       *
       * 这里用「选区在正文容器里的位置」做提示：
       * 取选区起点之前那部分文字的长度作为近似起点，
       * 再从那儿往后找 exact。找不到（跨节点/被 Markdown 标记打断）
       * 就退回全页 indexOf，仍找不到就记 0 并由 exact 兜底定位。
       */
      let start = -1;
      if (sel && sel.rangeCount > 0) {
        try {
          const range = sel.getRangeAt(0);
          const el = bodyRef.current;
          if (el && el.contains(range.startContainer)) {
            /*
             * ⓪ 最准的一条（2026-11-11 第二轮新增）：
             * 直接用片段上的 data-raw 换算，块内含公式也不会错。
             *
             * ① 的 `data-from + 块内 DOM 文本长度` 在**段落里含公式**时仍会偏：
             * `$v_{s}$` 在原文占 7 字、DOM 里只有 `vs` 2 字，量出来短 5 字。
             * 而 data-raw 是渲染时按原文逐片段写下的，不存在这个问题。
             */
            {
              /*
               * 2026-11-18 第二次修（用户实测仍不渲染）：
               * 上一版只判断「选区是否触及公式」，但仍用 domPointToRaw 的
               * 返回值当原文坐标 —— 而它对公式片段的【起点和终点都返回
               * 同一个 rawFrom】（dom-text-map.ts:232 整体吸附到起点）。
               * 用户真实拖选一整行公式时，起终点都落在同一个 KaTeX 片段
               * 内部，于是 s === e，「e > s」不成立，治本分支根本没进，
               * exact 仍是渲染文本 → 还原判 lost → 不渲染。
               *
               * 正解：公式片段按【整段】吸附 —— 起点取片段 rawFrom，
               * 终点取 rawFrom + data-raw-len（原文里的完整 LaTeX 长度）。
               * 这样纯公式选区（起终点都在同一片段）也能得到 s < e。
               */
              const mathSpanAt = (node: Node): { from: number; to: number } | null => {
                let m: HTMLElement | null =
                  node.nodeType === 1 ? (node as HTMLElement) : node.parentElement;
                while (m && m !== el && !m.hasAttribute('data-raw')) m = m.parentElement;
                if (m && m !== el && m.hasAttribute('data-raw-math')) {
                  const from = Number(m.getAttribute('data-raw'));
                  const len = Number(m.getAttribute('data-raw-len') || '0');
                  if (Number.isFinite(from) && Number.isFinite(len)) {
                    return { from, to: from + len };
                  }
                }
                return null;
              };
              const startMath = mathSpanAt(range.startContainer);
              const endMath = mathSpanAt(range.endContainer);
              const mathTouched = startMath !== null || endMath !== null;
              let s = domPointToRaw(el, range.startContainer, range.startOffset);
              let e = domPointToRaw(el, range.endContainer, range.endOffset);
              /* 公式端点吸附到整段（纯公式选区因此得到 s < e） */
              if (startMath) s = startMath.from;
              if (endMath) e = endMath.to;
              if (s >= 0 && e > s && e <= seg.text.length) {
                if (mathTouched) {
                  /*
                   * 公式选区：s/e 是原文源码坐标（math 片段整体吸附到起点）。
                   * exact 必须存 seg.text 的原文切片——存 DOM 选区文本
                   * （含零宽字符/下标变形）会让还原时 resolveTextAnchor 永远
                   * 判 lost，标记不渲染。这是 2026-11-18 第36页 bug 的治本点。
                   */
                  exact = seg.text.slice(s, e);
                  start = s;
                } else {
                  /* 纯文本：原有校验（切出的文字要与选区一致，忽略空白） */
                  const norm = (x: string) => x.replace(/\s+/g, '');
                  const sliced = seg.text.slice(s, e);
                  if (
                    norm(sliced) === norm(exact) ||
                    norm(sliced).startsWith(norm(exact)) ||
                    norm(exact).includes(norm(sliced))
                  ) {
                    start = s;
                  }
                }
              }
            }

            /*
             * ① 次优：用「块上标的原文偏移」精确算（2026-11-11 修标题偏移）。
             *
             * 为什么要这条路：标题渲染时 `#` 被吃掉，DOM 文本比原文短。
             * 若用下面的 headText.length 量，得到的偏移会比原文小
             * （少的正是 `# ` 那几个字符），标注就往前偏 ——
             * 用户报的「第一页的标题我进行了标注，但是发生了偏移」就是它。
             *
             * MarkdownBodyMarked 在标题/段落元素上写了 data-from
             * （该块的原文起点）与 data-offset-base（该切片的基准偏移），
             * 于是：原文偏移 = offsetBase + dataFrom + 块内字符偏移。
             */
            let node = range.startContainer;
            let blockEl: HTMLElement | null =
              node.nodeType === 1 ? (node as HTMLElement) : node.parentElement;
            while (blockEl && !blockEl.hasAttribute('data-from')) {
              blockEl = blockEl.parentElement;
              if (blockEl === el) {
                blockEl = null;
                break;
              }
            }

            if (start < 0 && blockEl && blockEl.hasAttribute('data-from')) {
              const dataFrom = Number(blockEl.getAttribute('data-from'));
              const base = Number(blockEl.getAttribute('data-offset-base') || '0');

              /*
               * 块内偏移：从块首量到选区起点。
               * 这一段量与原文一致（块内没有可被吃掉的 Markdown 语法，
               * 标题的 `#` 已在块外）。
               */
              const inner = range.cloneRange();
              inner.selectNodeContents(blockEl);
              inner.setEnd(range.startContainer, range.startOffset);
              const innerLen = inner.toString().length;

              const candidate = base + dataFrom + innerLen;
              /* 仍要校验：候选位置必须真的是这句话，否则宁可退回搜索 */
              if (seg.text.slice(candidate, candidate + exact.length) === exact) {
                start = candidate;
              }
            }

            /*
             * ② 兜底：用整容器文本长度做近似（老办法）。
             * 只在 ① 不成立时用 —— 它对标题这类「DOM 比原文短」的情况会偏。
             */
            if (start < 0) {
              const head = range.cloneRange();
              head.selectNodeContents(el);
              head.setEnd(range.startContainer, range.startOffset);
              const headText = head.toString();
              const near = seg.text.indexOf(exact, Math.max(0, headText.length - 40));
              if (near >= 0) start = near;
            }
          }
        } catch {
          /* Range 操作失败就退回全页搜 */
        }
      }
      if (start < 0) start = seg.text.indexOf(exact);
      if (start < 0) start = 0;

      const mark: TextMark = {
        id: newId('mark'),
        kind,
        anchor: {
          page: seg.page,
          exact,
          /* prefix/suffix 用于消歧：同一句话在一页里出现多次时靠它挑对 */
          prefix: start > 20 ? seg.text.slice(start - 20, start) : seg.text.slice(0, start),
          suffix: seg.text.slice(start + exact.length, start + exact.length + 20),
          start,
          end: start + exact.length,
        },
        createdAt: new Date().toISOString(),
      };

      void (async () => {
        await annotations.addTextMark(sourceId, seg.page, mark);
        const rec = await annotations.get(sourceId, seg.page);
        setPageMarks(rec?.textMarks ?? []);
        setSelectionText('');
      })();
    },
    [annotations, sourceId, seg, selectionText],
  );

  /**
   * 把当前选区做成一条提问素材并交给宿主（2026-11-10）。
   *
   * ## 为什么要重新量一次偏移，而不是复用 handleAddMark 那段
   *
   * handleAddMark 里那段 Range 测量埋在它的回调里、还混着建标记的
   * 其它逻辑。这里需要的只是「选区起点 ≈ 段内第几个字」这一个数，
   * 抽出来单独量更清楚，也不会因为改标记逻辑而连带坏掉提问。
   *
   * ## 为什么量不到也要继续
   *
   * `start = -1` 时 `evidenceText()` 会只用引文本身（不扩上下文）。
   * 这比「不提问」好：用户看到的是它拿自己选的那句话去问了，
   * 只是短选区时少了点上下文 —— 而且界面会如实说明。
   */
  /**
   * 把「选中的文字」拼成素材（2026-11-14 抽出来共用）。
   *
   * ## 为什么抽出来
   *
   * 「用这段提问」与「做成闪卡」拿的是**同一种素材**：短选区要扩上下文、
   * 要带上资料名与页码。这段逻辑原来写在 handleAskAboutSelection 里，
   * 现在两个动作都要用 —— 复制一份必然漂移（比如以后调了上下文长度，
   * 只改一处就会让提问和闪卡的素材不一样长）。
   *
   * @returns 素材；没有资料/段落时返回 null（调用方据此不动）
   */
  const buildSelectionMaterial = useCallback(
    (text: string): OralMaterial | null => {
      if (!sourceId || !seg) return null;

      /* 量「选区起点之前有多少文字」—— 与 handleAddMark 同一套做法 */
      let hintStart = -1;
      const sel = window.getSelection();
      if (sel && sel.rangeCount > 0) {
        try {
          const range = sel.getRangeAt(0);
          const el = bodyRef.current;
          if (el && el.contains(range.startContainer)) {
            const head = range.cloneRange();
            head.selectNodeContents(el);
            head.setEnd(range.startContainer, range.startOffset);
            /*
             * 用 head.toString().length 而不是取末 40 字再 indexOf：
             * 前者是「字符数」，与 seg.text 的偏移同一量纲；
             * 后者要处理「截断处正好在多字节边界」等噪声。
             */
            hintStart = head.toString().length;
          }
        } catch {
          /* Range 操作失败就退回按引文搜（locateSelection 的兜底） */
        }
      }

      const { start, end } = locateSelection(seg.text, text, hintStart);
      const selection: PassageSelection = {
        sourceId,
        page: seg.page,
        quote: text.trim(),
        start,
        end,
        chapter: seg.chapter,
      };

      /*
       * 在这里就把素材拼好（而不是把 PassageSelection 丢给宿主）。
       *
       * 理由：拼素材需要**这一段的完整正文**（短选区要扩上下文）
       * 与资料标题，这两样此刻就在手边（seg.text / phase.source.title）。
       * 交给宿主的话它得为了一段文字再查一次库 ——
       * 628 页的资料读全部段落，只为取一段，明显不值。
       */
      return passageToMaterial(
        selection,
        seg.text,
        phase.kind === 'ready' ? phase.source.title : '',
      );
    },
    [sourceId, seg, phase],
  );

  /** 清掉选区与浮层（两个动作共用，避免同一段被连点两次） */
  const clearSelectionUI = useCallback(() => {
    window.getSelection()?.removeAllRanges();
    setSelectionText('');
    setSelectionRect(null);
  }, []);

  const handleAskAboutSelection = useCallback(
    (text: string) => {
      if (!onAskAboutSelection) return;
      const material = buildSelectionMaterial(text);
      if (!material) return;
      clearSelectionUI();
      onAskAboutSelection(material);
    },
    [onAskAboutSelection, buildSelectionMaterial, clearSelectionUI],
  );

  /**
   * 划选一段 → 让 AI 做成闪卡（2026-11-14，用户要求）。
   *
   * 用户原话：「让 ai 写闪卡这个功能可以再接入资料库，和让 ai 提问一样，
   * 用户可以划选资料内容制作闪卡」。
   *
   * 与提问共用 `buildSelectionMaterial` —— 同一段文字，两个去处。
   */
  const handleMakeCardFromSelection = useCallback(
    (text: string) => {
      if (!onMakeCardFromSelection) return;
      const material = buildSelectionMaterial(text);
      if (!material) return;
      clearSelectionUI();
      onMakeCardFromSelection(material);
    },
    [onMakeCardFromSelection, buildSelectionMaterial, clearSelectionUI],
  );

  /**
   * 新建一条备注（2026-11-11）。
   *
   * 两种形态共用这个函数：
   *  - `wholePage === false` → 划选备注：拿当前选区，锚点只覆盖那句
   *  - `wholePage === true`  → 整页备注：锚点覆盖整段（start=0 / end=段长）
   *
   * ## 为什么不复用 handleAddMark
   *
   * 那个函数的 kind 是「上色类」，而且它假定用户已经选中了文字。
   * 整页备注**不需要选区**，用它会在一开始就被 `!selectionText` 挡掉。
   *
   * ## 整页备注的 exact 存什么
   *
   * 存整段的开头一小段（不超过 40 字）。理由：
   *  - 锚点的 exact 用于消歧与回查，不能空着
   *  - 但整页备注的 exact 不是「用户指的那句话」，所以界面不显示它
   *    （见 ReaderSidePanel 里 isWholePageNote 的分支）
   */
  const handleAddNote = useCallback(
    async (noteText: string, wholePage: boolean, image?: NotemarkImage | null) => {
      if (!annotations || !sourceId || !seg) return;
      const text = noteText.trim();
      if (!text) return;

      let start = 0;
      let end = seg.text.length;
      let exact = seg.text.slice(0, 40);

      if (!wholePage) {
        /*
         * 优先用当前选区；没有就用「最近一次有效选区」。
         *
         * 后者是关键：用户点进输入框打字时，正文选区已经被浏览器清空，
         * 但 recentSelection 还记着他刚选的那句 —— 否则按钮永远是灰的
         * （实测反馈「划线备注按钮不可用」）。
         */
        const selText = selectionText || recentSelection;
        if (!selText) return;
        exact = selText;

        /*
         * ===== 定位：三条路，从准到粗（2026-11-11 第二轮重写）=====
         *
         * 用户报「我对 1.1.1 那整段划选备注，结果成了整页备注」。
         * 根因：引文取自**渲染后的 DOM**（无 `#`、`$v_{s}$` 已变 `vs`），
         * 在原始 seg.text 里搜不到 → 旧代码兜底成 start=0/end=全文 →
         * 正好被判成整页备注。
         *
         * 所以正确做法不是「搜得更努力」，而是**换坐标系**：
         *
         * ① 选区还活着 → 直接用 domPointToRaw 精确换算（不需要搜索）
         * ② 选区没了但之前记过偏移（recentSelRange）→ 用记下的那份
         * ③ 都没有 → 用「块起点 + 块内偏移」估一个 hint，再按引文就近搜
         *
         * 前两条覆盖用户真实操作顺序（选中 → 点输入框 → 提交），
         * 第三条只在「页面刷新过 / 换了页」这类边界情况才走到。
         */
        let resolved: { start: number; end: number } | null = null;

        /* ① 选区仍在：精确换算 */
        const sel = window.getSelection();
        const el = bodyRef.current;
        if (sel && sel.rangeCount > 0 && el) {
          try {
            const r = sel.getRangeAt(0);
            if (el.contains(r.startContainer) && el.contains(r.endContainer)) {
              const s = domPointToRaw(el, r.startContainer, r.startOffset);
              const e = domPointToRaw(el, r.endContainer, r.endOffset);
              if (s >= 0 && e > s) resolved = { start: s, end: e };
            }
          } catch {
            /* 落到 ② */
          }
        }

        /* ② 选区已消失，但选中时记下过偏移 */
        if (!resolved && recentSelRange && recentSelRange.end > recentSelRange.start) {
          const s = recentSelRange.start;
          const e = recentSelRange.end;
          /*
           * 校验一次：存下的偏移切出来应当与引文一致（忽略空白）。
           * 不一致说明中间换过页或正文被重解析，宁可落到 ③ 重新搜。
           */
          const norm = (x: string) => x.replace(/\s+/g, '');
          if (norm(seg.text.slice(s, e)) === norm(exact)) {
            resolved = { start: s, end: e };
          }
        }

        /* ③ 兜底：给 hint 再按引文就近搜 */
        if (!resolved) {
          let hint = -1;
          if (sel && sel.rangeCount > 0 && el) {
            try {
              const r = sel.getRangeAt(0);
              if (el.contains(r.startContainer)) {
                const head = r.cloneRange();
                head.selectNodeContents(el);
                head.setEnd(r.startContainer, r.startOffset);
                /* DOM 长度只是粗略提示，真正定位交给 locateSelection 的最近优先 */
                hint = head.toString().length;
              }
            } catch {
              /* 忽略 */
            }
          }
          const located = locateSelection(seg.text, exact, hint);
          if (located.start >= 0) resolved = { start: located.start, end: located.end };
        }

        /*
         * ⚠️ 定位失败时**不再静默兜底成整页**（2026-11-11 用户要求）。
         *
         * 旧行为：start=0 / end=全文 → 存成一条覆盖全文的锚点，
         * 之后被判成「整页备注」，用户完全不知道自己选的那句没存上。
         * 这是最坏的一种失败：看起来成功了，实际数据是错的。
         *
         * 现在如实告诉用户没定位到，让他重新选 —— 不产生错数据。
         */
        if (!resolved) {
          setNoteLocateFailed(true);
          return;
        }
        setNoteLocateFailed(false);
        start = resolved.start;
        end = resolved.end;
      }

      const mark: TextMark = {
        id: newId('mark'),
        kind: 'note',
        anchor: {
          page: seg.page,
          exact,
          prefix: start > 20 ? seg.text.slice(start - 20, start) : seg.text.slice(0, start),
          suffix: seg.text.slice(end, end + 20),
          start,
          end,
        },
        note: text,
        /* 备注附图（2026-11-11）。可选字段，旧数据没有也不影响 */
        ...(image ? { image } : {}),
        createdAt: new Date().toISOString(),
      };

      await annotations.addTextMark(sourceId, seg.page, mark);
      const rec = await annotations.get(sourceId, seg.page);
      setPageMarks(rec?.textMarks ?? []);
      /* 存完清选区与记忆：同一段不该被连标两次 */
      window.getSelection()?.removeAllRanges();
      setRecentSelection('');
      setRecentSelRange(null);
      setSelectionText('');
      setSelectionRect(null);
    },
    [annotations, sourceId, seg, selectionText, recentSelection, recentSelRange],
  );

  /**
   * 定位到某条备注（2026-11-11）。
   *
   * 用 id 查 DOM 里对应的 `.reader-note` 元素并滚过去 —— 但它没有
   * data-id 属性，所以改用**按区间重算**的办法：找到这条 note 的
   * start/end，再从所有 `.reader-note` 里挑文字内容匹配的那个。
   *
   * 为什么不在渲染时打 data-id：那要给 markdown-marks 的渲染
   * 多传一个「每条备注的 id」映射，为了一个定位功能改渲染核心不划算。
   * 按内容匹配已经足够（同一页上两条备注文字相同的情况极少）。
   */
  const handleLocateMark = useCallback(
    (markId: string) => {
      const m = pageMarks.find((x) => x.id === markId);
      if (!m || !seg) return;

      const whole = isWholePageNote(m, seg.text.length);
      const target = m.anchor.exact.slice(0, 20);

      const nodes = Array.from(document.querySelectorAll<HTMLElement>('.reader-note'));
      const hit =
        nodes.find((n) => n.innerText.replace(/\s+/g, '').includes(target.replace(/\s+/g, ''))) ??
        nodes[0];

      if (whole || !hit) {
        /* 整页备注没有行内元素可跳 —— 滚到页面顶部即可 */
        document.querySelector('.reader-body')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
        return;
      }

      hit.scrollIntoView({ behavior: 'smooth', block: 'center' });
      /* 短暂闪一下，让用户看清跳到了哪 */
      hit.classList.add('reader-note--flash');
      setTimeout(() => hit.classList.remove('reader-note--flash'), 1200);
    },
    [pageMarks, seg],
  );

  const handleRemoveMark = useCallback(
    async (markId: string) => {
      if (!annotations || !sourceId || !seg) return;
      await annotations.removeTextMark(sourceId, seg.page, markId);
      const rec = await annotations.get(sourceId, seg.page);
      setPageMarks(rec?.textMarks ?? []);    },
    [annotations, sourceId, seg],
  );

  const handleSetNote = useCallback(
    async (markId: string, note: string) => {
      if (!annotations || !sourceId || !seg) return;
      await annotations.updateTextMark(sourceId, seg.page, markId, {
        note: note.length > 0 ? note : undefined,
      });
      const rec = await annotations.get(sourceId, seg.page);
      setPageMarks(rec?.textMarks ?? []);
    },
    [annotations, sourceId, seg],
  );

  /**
   * 这一页有几条知识点。
   *
   * 阅读器不持有知识点服务（那是整理页的依赖），所以这里**不编造**数字：
   * 拿不到就传 undefined，侧栏显示「—」。
   * 显示一个猜的 0 比显示「—」更糟 —— 用户会以为这页真的没有知识点。
   */
  const pageKnowledgeCount: number | undefined = undefined;

  /** 这一页的插图 */
  const pageFigures = useMemo(() => {
    if (phase.kind !== 'ready' || !seg) return [];
    return phase.figures.filter((f) => f.page === seg.page);
  }, [phase, seg]);

  /**
   * 本页的整页备注（2026-11-11）。
   *
   * 与划选备注分开：整页备注不落在任何一句上，显示在正文下方的页脚。
   * 判定用 `isWholePageNote`（start===0 且覆盖整段），
   * 不能只看 kind === 'note' —— 那样划选备注也会跑到页脚去。
   */
  const wholePageNotes = useMemo(() => {
    if (!seg) return [];
    return pageMarks.filter((m) => isWholePageNote(m, seg.text.length));
  }, [pageMarks, seg]);

  /**
   * 上报一次阅读位置（2026-11-13）。
   *
   * 用户要求「记住上一次打开资料的状态」，并且「不提示、直接自动回到上次位置」。
   * 所以这件事必须**无感**：不能打断阅读、不能因为写库失败弹错。
   *
   * ## 为什么防抖
   *
   * 滚动事件每秒几十次，每次都写 IndexedDB 会让阅读卡顿。
   * 攒 600ms 再写 —— 比「每帧都写」省几个数量级，而用户感知不到延迟
   * （他停下来的那一刻就已经写完）。
   *
   * ## 为什么失败只吞不报
   *
   * 记位置是**辅助功能**。库写不进去（配额满、被其他窗口占用）时，
   * 用户至少还能读。弹一个「阅读位置保存失败」的错误框，
   * 换来的是打断阅读 —— 代价远大于收益。
   */
  const readReportTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingReadRef = useRef<{ page: number; segmentIndex: number; scrollTop: number } | null>(null);

  const flushRead = useCallback(() => {
    const pending = pendingReadRef.current;
    pendingReadRef.current = null;
    if (!pending) return;
    if (phase.kind !== 'ready') return;
    void sourceService
      .recordReadPosition(phase.source.id, { ...pending, at: new Date().toISOString() })
      .catch(() => {
        /* 见本函数注释：辅助功能，失败不打断阅读 */
      });
  }, [phase, sourceService]);

  const reportRead = useCallback(
    (page: number, segmentIndex: number) => {
      const scrollTop =
        typeof window !== 'undefined' ? Math.max(0, window.scrollY || 0) : 0;
      pendingReadRef.current = { page, segmentIndex, scrollTop };
      if (readReportTimer.current) clearTimeout(readReportTimer.current);
      readReportTimer.current = setTimeout(flushRead, 600);
    },
    [flushRead],
  );

  /* 离开阅读器时把还没写出去的那一次补上（否则最后翻的那一页会丢） */
  useEffect(() => {
    return () => {
      if (readReportTimer.current) clearTimeout(readReportTimer.current);
      flushRead();
    };
  }, [flushRead]);

  /* 滚动时补正「段内位置」—— 只在同一个段里滚，不改变页码 */
  useEffect(() => {
    if (phase.kind !== 'ready') return;
    const onScroll = () => {
      /* 恢复位置的那一刻不算用户滚动，否则会把刚写进去的值又写一遍 */
      if (restoringScrollRef.current) return;
      reportRead(pageNo, pageNo - 1);
    };
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => window.removeEventListener('scroll', onScroll);
  }, [phase, pageNo, reportRead]);

  const goPage = useCallback(
    (next: number) => {
      if (phase.kind !== 'ready') return;
      const clamped = Math.max(1, Math.min(phase.segments.length, next));
      /*
       * 翻页前先把**当前段**滚到哪儿记下来（2026-11-13）。
       *
       * 记的是 `pageNo`（旧值）而不是 clamped —— 用户的动作是
       * 「我在这段看到一半，要去下一段」，要留住的是这一段的进度。
       *
       * ⚠️ 用文档滚动位置（`window.scrollY`），不是某个 div 的 scrollTop。
       * 实测（`.tmp/probe-chain2.cjs`）：`.app` 是 `min-height: 100vh`
       * 会随内容长高，所以 `.reader-body` 与 `.reader-main` 的
       * `scrollHeight` 都等于 `clientHeight`（不滚），真正的滚动发生在
       * document 上。原来的 `bodyRef.current?.scrollTo({top:0})` 因此
       * **从来没有生效过** —— 翻页时用户其实停在原来的位置。
       */
      const docTop =
        typeof window !== 'undefined' ? window.scrollY || document.documentElement.scrollTop || 0 : 0;
      if (worthRemembering(docTop)) {
        scrollMemoryRef.current = rememberScroll(scrollMemoryRef.current, pageNo, docTop);
      }
      setPageNo(clamped);
      // 手翻页就不再保留上一个定位的高亮，否则用户以为那页有锚点
      setHighlight(null);
      setJumpNote(null);
      setSearchNote(null);
      /*
       * 翻页清掉选区记忆（2026-11-11）。
       * 不清的话，用户在上一页选了一段、翻页后写备注，
       * 备注会挂到新一页里「碰巧位置相同」的字符上。
       */
      setRecentSelection('');
      setRecentSelRange(null);
      setSelectionText('');
      setSelectionRect(null);
      /*
       * 恢复目标段上次读到哪（2026-11-13）。
       *
       * 原来是回顶部 —— 每次回头都从头开始滚。长资料一段要滚好几屏，
       * 「来回对照」是真实读法，一律回顶等于每翻一次就丢掉一次位置。
       *
       * 恢复放到下一帧：这一帧 DOM 还是旧内容，量出来的可滚上限不对。
       */
      const remembered = scrollMemoryRef.current.get(clamped) ?? 0;
      restoringScrollRef.current = true;
      requestAnimationFrame(() => {
        const maxTop = Math.max(
          0,
          document.documentElement.scrollHeight - document.documentElement.clientHeight,
        );
        const top = Math.min(Math.max(0, remembered), maxTop);
        window.scrollTo({ top });
        restoringScrollRef.current = false;
      });
      /*
       * 同步页码输入框（2026-11-11 晚）。
       * 不在这里同步的话，用「下一段」按钮或滑块跳页后，
       * 输入框还停在上一个数字 —— 用户会以为跳转没生效。
       */
      setPageInput(String(clamped));
      /* 翻页即记一次阅读位置（2026-11-13）。滚动位置稍后由滚动监听补正 */
      reportRead(clamped, clamped - 1);
    },
    [phase, pageNo, reportRead],
  );

  /**
   * 跳到第 index 条命中（2026-11-11）。
   *
   * 从 doSearch 里抽出来，因为「点列表里的某一条」和「首次搜索」要共用
   * 同一套跳转逻辑 —— 分开写就会出现「搜索跳得对、点列表跳错页」那种
   * 两边不一致的 bug。
   */
  const jumpToHit = useCallback(
    (hits: readonly SearchHit[], index: number) => {
      if (phase.kind !== 'ready') return;
      const hit = hits[index];
      if (!hit) return;
      const segIdx =
        phase.segments.find((s) => s.id === hit.segmentId)?.index ??
        phase.segments.find((s) => s.page === hit.page)?.index ??
        1;
      setPageNo(segIdx);
      setHighlight({ start: hit.charStart, end: hit.charEnd, via: 'quote' });
      setJumpNote(null);
      setActiveHit(index);
    },
    [phase],
  );

  /** 在当前资料里搜一句，命中就跳过去高亮 */
  const doSearch = useCallback(async () => {
    const q = query.trim();
    if (!q || phase.kind !== 'ready') return;
    setSearchNote(null);
    try {
      const hits = await sourceService.search(initialSourceId ?? '', q);
      if (hits.length === 0) {
        setSearchHits([]);
        setSearchKeyword(q);
        setActiveHit(0);
        setSearchNote(`这份资料里没有找到「${q}」。`);
        return;
      }
      /*
       * 把**全部**命中留下来，供列表展示（2026-11-11 用户要求）。
       *
       * 旧版只用 hits[0]，其余 23 处（用户搜「分析」时）无从选择。
       * 数据本来就在（sourceService.search 返回全部），只是没展示。
       */
      setSearchHits(hits);
      setSearchKeyword(q);
      setActiveHit(0);
      jumpToHit(hits, 0);
      setSearchNote(
        hits.length > 1
          ? `找到 ${hits.length} 处，已在下方列出，点任意一条跳过去。`
          : `在第 ${hits[0]!.page} 页找到。`,
      );
    } catch (err) {
      setSearchNote(err instanceof Error ? err.message : '搜索失败。');
    }
  }, [query, phase, sourceService, initialSourceId, jumpToHit]);

  // ---------- 渲染 ----------
  if (phase.kind === 'loading') {
    return (
      <div className="reader-page">
        <p className="reader-lead">正在打开资料…</p>
      </div>
    );
  }

  if (phase.kind === 'error') {
    return (
      <div className="reader-page">
        <header className="reader-head">
          <div>
            <h1 className="reader-title">阅读原文</h1>
            <p className="reader-lead">这里能看到资料的正文，并把知识点定位到具体位置。</p>
          </div>
          <button type="button" className="btn-ghost" onClick={onBack}>
            <IconSources size={15} />
            返回{backLabel ?? '资料'}
          </button>
        </header>
        <div className="reader-error">{phase.message}</div>
      </div>
    );
  }

  const { source, segments } = phase;

  if (segments.length === 0) {
    return (
      <div className="reader-page">
        <header className="reader-head">
          <div>
            <h1 className="reader-title">{source.title}</h1>
            <p className="reader-lead">这份资料没有可显示的正文。</p>
          </div>
          <button type="button" className="btn-ghost" onClick={onBack}>
            <IconSources size={15} />
            返回{backLabel ?? '资料'}
          </button>
        </header>
        <div className="reader-empty">
          {source.textStatus === 'no-text-layer' ? (
            <>
              <p className="reader-empty__title">这份 PDF 是扫描件，没有文字层</p>
              <p className="reader-hint">
                它的内容是一张张图片，取不出可检索的文字。所以没有正文可以显示，
                也没法把知识点定位到具体句子 —— 这不是文件坏了。
                扫描件识别（OCR）还没接进来，接好之后这里会有正文。
              </p>
            </>
          ) : source.textStatus === 'decode-failed' ? (
            <>
              <p className="reader-empty__title">这份文件的文字取不出来</p>
              <p className="reader-hint">
                文件里是有文字的（有字体、有绘制指令），但我们的解析没取出来。
                这是我们这边的问题，不是你该换一份文件。
              </p>
            </>
          ) : (
            <>
              <p className="reader-empty__title">没有可显示的正文</p>
              <p className="reader-hint">这份资料没有存下任何文本段。</p>
            </>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className={`reader-page${isFullscreen ? ' reader-page--fullscreen' : ''}`}>
      <header className="reader-head">
        <div>
          <h1 className="reader-title">{source.title}</h1>
          <p className="reader-lead">
            {source.kind.toUpperCase()}
            {source.pageCount ? ` · 共 ${source.pageCount} 页` : ''}
            {` · 第 ${seg?.page ?? 1} / ${totalSegments} 段`}
          </p>
        </div>
        <div className="reader-head__actions">
          <button
            type="button"
            className={`btn-ghost${isFullscreen ? ' reader-fullscreen--on' : ''}`}
            onClick={() => void toggleFullscreen()}
            title={isFullscreen ? '退出全屏（Esc）' : '全屏沉浸查看资料'}
            data-action="fullscreen"
          >
            {isFullscreen ? '退出全屏' : '全屏'}
          </button>
          <button type="button" className="btn-ghost" onClick={onBack}>
            <IconSources size={15} />
            返回{backLabel ?? '资料'}
          </button>
        </div>
      </header>

      {/*
        定位状态：如实说清这次是「偏移命中」还是「靠引文找回」还是「没找到」。

        2026-11-09 修：`via: 'none'` 时**不再**显示那句「没能定位到具体句子」。
        因为「整段锚点」也走 via='none'，而它并不是定位失败 ——
        是有意不圈句子。两行同时出现会互相矛盾（实测截图里
        第一行说「没能定位到具体句子」、第二行说「出自整段内容」）。
        整段的情况由下面的 jumpNote 独自说明，语义更准确。
      */}
      {highlight && highlight.via !== 'none' ? (
        <p className={`reader-jump reader-jump--${highlight.via}`}>
          {highlight.via === 'anchor'
            ? `已定位到第 ${seg?.page ?? 1} 页的原文位置。`
            : `原文偏移对不上了，靠引文在第 ${seg?.page ?? 1} 页找回来的。`}
        </p>
      ) : null}
      {jumpNote ? <p className="reader-jump reader-jump--none">{jumpNote}</p> : null}

      {/* 翻页 + 搜索 */}
      <div className="reader-bar">
        <div className="reader-nav">
          <button
            type="button"
            className="btn-ghost"
            onClick={() => goPage(pageNo - 1)}
            disabled={pageNo <= 1}
          >
            上一段
          </button>
          {/*
            页码输入框（2026-11-11 晚）。
            用户要「滑轮/输入页码」两种方式 —— 滑块管大致跳，输入框管精确跳。
            两者都调 goPage，行为一致。
          */}
          <input
            className="reader-nav__input"
            type="number"
            min={1}
            max={totalSegments}
            value={pageInput}
            aria-label="跳到指定段"
            onChange={(e) => setPageInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key !== 'Enter') return;
              const n = Number.parseInt(pageInput, 10);
              if (Number.isFinite(n)) goPage(n);
            }}
            onBlur={() => {
              /* 失焦时把输入框同步回真实页码，避免显示一个没生效的数字 */
              const n = Number.parseInt(pageInput, 10);
              if (Number.isFinite(n) && n !== pageNo) goPage(n);
              else setPageInput(String(pageNo));
            }}
          />
          <span className="reader-nav__pos">/ {totalSegments}</span>
          <button
            type="button"
            className="btn-ghost"
            onClick={() => goPage(pageNo + 1)}
            disabled={pageNo >= totalSegments}
          >
            下一段
          </button>
        </div>

        {/*
          翻页滑块（2026-11-11 晚）。
          用户要「类似进度条，拖动圆形滑轮翻到大致想要的页面」。
          滑块管大致跳、输入框管精确跳，两者都走 goPage。
        */}
        <PageSlider page={pageNo} total={totalSegments} onJump={goPage} unitLabel="段" />

        <div className="reader-search">
          <input
            className="reader-search__input"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void doSearch();
            }}
            placeholder="在这份资料里搜一句…"
          />
          <button
            type="button"
            className="btn-ghost"
            onClick={() => void doSearch()}
            disabled={query.trim().length === 0}
          >
            搜索
          </button>
        </div>

        {/*
         * 看原图 / 看文字 的切换。
         * 只在真的有原文件时出现 —— 没有就藏掉，不摆一个点了没反应的按钮。
         */}
        {canShowOriginal ? (
          <button
            type="button"
            className={`btn-ghost${showOriginal ? ' reader-toggle--on' : ''}`}
            onClick={() => setShowOriginal((v) => !v)}
            title="对照原书检查文字识别有没有错"
          >
            {showOriginal ? '看文字' : '看原图'}
          </button>
        ) : null}
      </div>
      {searchNote ? <p className="reader-hint">{searchNote}</p> : null}

      {/*
        搜索结果列表（2026-11-11 用户要求）。
        用户原话：「我搜索关键词『分析』，找到了 24 个结果，但只给我跳转至第一处，
        有没有办法把这 24 个结果都展示出来，供用户自行选择跳转。」
        全部命中已存在 searchHits 里，这里全部列出，点哪条跳哪条。
      */}
      {searchHits.length > 0 ? (
        <SearchResults
          hits={searchHits}
          activeIndex={activeHit}
          keyword={searchKeyword}
          currentPage={seg?.page}
          onlyCurrentPage={onlyCurrentPage}
          onToggleOnlyCurrentPage={setOnlyCurrentPage}
          onPick={(i) => {
            jumpToHit(searchHits, i);
            setSearchNote(`已跳到第 ${i + 1} 处（第 ${searchHits[i]?.page ?? 1} 页）。`);
          }}
          onClose={() => {
            setSearchHits([]);
            setSearchNote(null);
          }}
        />
      ) : null}

      {/*
        划选备注定位失败提示（2026-11-11）。
        旧行为是静默兜底成整页备注 —— 用户以为存上了，其实是错锚点。
        现在明确告诉用户没定位到，让他重新选。
      */}
      {noteLocateFailed ? (
        <p className="reader-hint reader-hint--warn">
          没能定位到你选中的文字（可能在表格里，或刚翻过页）。请重新在正文里选中要备注的那句话，再点「划选备注」。
        </p>
      ) : null}

      <div className="reader-split">
      <div className="reader-main" ref={scrollerRef}>
      {/* 正文 */}
      {/*
       * chapter 是解析器从「这一页的第一行」猜出来的（见 parsers/pdf.ts
       * 的 detectChapter）。而这一行往往同时是正文的第一行 ——
       * 直接渲染 chapter 再渲染整段 text，就会出现同一个标题连着出现两次。
       * 所以：只有当正文不以这行开头时才单独显示章节标题。
       */}
      <div className="reader-body" ref={bodyRef}>
        {showOriginal ? (
          /*
           * 原图模式：只渲染当前这一页。
           *
           * 为什么不做成「连续滚动整本」：628 页的教材一次性渲染
           * 会吃掉几百 MB 内存并卡死界面。按页渲染 + 用上面的翻页控制
           * 已经足够「对照检查 OCR 有没有错」这个真实用途。
           */
          <div className="reader-original">
            {originalLoading ? <p className="reader-hint">正在把这一页画出来…</p> : null}
            {originalError ? (
              <p className="reader-error reader-error--inline">{originalError}</p>
            ) : null}
            {originalImage && !originalLoading ? (
              <img
                className="reader-original__img"
                src={originalImage}
                alt={`第 ${seg?.page ?? pageNo} 页的原图`}
              />
            ) : null}
          </div>
        ) : seg ? (
          renderBody(
            seg,
            highlight,
            markRef,
            /*
             * 只给当前页的图。
             *
             * 按 page 过滤而不是按 index：`seg.page` 与原书页码一致，
             * 而 index 是按段序号（章节切分的资料里两者可能不等）。
             *
             * 传进去之前已经按 charOffset 排好（getFigures 里排的），
             * renderBody 直接按顺序插。
             */
            phase.kind === 'ready'
              ? phase.figures.filter((f) => f.page === seg.page)
              : [],
            /* 划选备注要高亮到正文上（2026-11-11） */
            pageMarks,
            /* 备注元素句柄，供「定位」滚动过去 */
            noteRef,
          )
        ) : null}

        {/*
          整页备注显示在正文下方（2026-11-11）。

          为什么放在页脚而不是正文里：整页备注不绑定任何一句，
          塞进正文会让用户以为它属于某一段。放页脚时它读作
          「关于这一整页的批注」，语义才正确。
        */}
        {wholePageNotes.length > 0 ? (
          <ul className="reader-pagenote-list">
            {wholePageNotes.map((m) => (
              <li key={m.id} className="reader-pagenote">
                <span className="reader-pagenote__tag">整页备注</span>
                <span className="reader-pagenote__text">
                  {m.note}
                  {/*
                    整页备注也可以带图（2026-11-11）。
                    与侧栏一致：缩略图 + 点开看大图。
                  */}
                  {m.image ? (
                    <a
                      className="reader-pagenote__img"
                      href={m.image.dataUri}
                      target="_blank"
                      rel="noreferrer"
                      title={`点击查看大图（${m.image.width}×${m.image.height}）`}
                    >
                      <img src={m.image.dataUri} alt="备注附图" loading="lazy" />
                    </a>
                  ) : null}
                </span>
              </li>
            ))}
          </ul>
        ) : null}

        {/*
          底部翻页栏（2026-11-12）。

          用户反馈：「资料过长需要下滑滚轮，翻页时还需上滑滚轮点击下一页
          按钮，应该在界面下端也做上按钮。」

          放在 reader-body 的**末尾**而不是固定悬浮：
          正文满屏时再压一条固定栏会挡住最后几行字；
          而滚到底自然看到它，正好接上「读完该翻页」的时机。
        */}
        <ReaderBottomNav
          page={pageNo}
          total={totalSegments}
          unitLabel="段"
          onPrev={() => goPage(pageNo - 1)}
          onNext={() => goPage(pageNo + 1)}
          atStart={pageNo <= 1}
          atEnd={pageNo >= totalSegments}
          extra={
            <button
              type="button"
              className="reader-bottom-nav__top"
              onClick={() => {
                /*
                 * 回顶部时把这一段的记忆也清掉（2026-11-13）。
                 * 不清的话，用户按了「回到顶部」、翻走再翻回来，
                 * 又会被送回原来那个位置 —— 那是他自己刚否定的位置。
                 */
                scrollMemoryRef.current.delete(pageNo);
                /* 同上：滚的是 document（见 goPage 里的说明） */
                window.scrollTo({ top: 0, behavior: 'smooth' });
              }}
              title="回到这一段的顶部"
            >
              回到顶部 ↑
            </button>
          }
        />
      </div>
      </div>

      {/*
        选区浮层：选中正文就冒出的动作（2026-11-10 起「用这段提问」，
        2026-11-11 晚加「写备注」）。

        抽成独立文件（SelectionActionBar.tsx），宿主只插这一行 ——
        ReaderPage 已经 1700+ 行，项目对往大文件里插代码有过教训。

        渲染条件放宽了：原来只在接了 onAskAboutSelection 时才渲染
        （没接 AI 就整个浮层不出现）。但现在「写备注」也要用这个浮层，
        所以只要**任一动作可用**就该出现 —— 否则没接 AI 的用户
        永远拿不到「先选再写」这条顺手路径。
      */}
      {onAskAboutSelection || notesEnabled || onMakeCardFromSelection ? (
        <SelectionActionBar
          selection={selectionRect && selectionText ? { rect: selectionRect, text: selectionText } : null}
          /*
           * ⚠️ 必须传 handleAskAboutSelection，不能直接传 onAskAboutSelection：
           * 后者收到的类型是 OralMaterial（宿主已转过），而浮层给的是
           * 选区文字 string。转义由 handleAskAboutSelection 负责。
           */
          onAsk={handleAskAboutSelection}
          disabledReason={onAskAboutSelection ? (askDisabledReason ?? null) : '这个版本没接 AI'}
          /*
           * 「做成闪卡」（2026-11-14）。与提问同一套转义：
           * 浮层给 string，这里转成 OralMaterial 再交给宿主。
           */
          {...(onMakeCardFromSelection
            ? {
                onMakeCard: handleMakeCardFromSelection,
                cardDisabledReason: cardDisabledReason ?? null,
              }
            : {})}
          onNote={
            notesEnabled
              ? () => {
                  /*
                   * 用户点了「写备注」：右栏切到备注页、聚焦输入框。
                   *
                   * 选区文字与原文偏移在 selectionchange 时已经记下了
                   * （recentSelection / recentSelRange），所以这里不必再取一次 ——
                   * 而且此刻浏览器选区已经被清掉，想取也取不到了。
                   */
                  setSideMode('note');
                  setNoteFocusToken((n) => n + 1);
                }
              : undefined
          }
          noteDisabledReason={notesEnabled ? null : '这一页还不能写备注'}
        />
      ) : null}

      {/*
        右侧边栏：查看 / 批注（2026-11-09）。
        抽成独立文件（ReaderSidePanel.tsx），这里只插一行引用 ——
        ReaderPage 已经 900+ 行，项目对往大文件里插代码有过教训。
      */}
      <ReaderSidePanel
        {...(resources ? { resources } : {})}
        segment={seg}
        pageNo={pageNo}
        totalSegments={totalSegments}
        marks={pageMarks}
        onAddMark={handleAddMark}
        onRemoveMark={(id) => void handleRemoveMark(id)}
        onSetNote={(id, note) => void handleSetNote(id, note)}
        /*
         * 有当前选区**或**有历史选区都算「可备注」（2026-11-11）。
         *
         * 只判断当前选区会让按钮在「点了输入框之后」变灰 ——
         * 而那时用户其实已经选好了，正准备写字。
         */
        hasSelection={!!(selectionText || recentSelection)}
        forceMode={sideMode}
        focusNoteToken={noteFocusToken}
        knowledgeCount={pageKnowledgeCount}
        figureCount={pageFigures.length}
        onAddSelectionNote={(note, image) => void handleAddNote(note, false, image)}
        onAddPageNote={(note, image) => void handleAddNote(note, true, image)}
        onLocateMark={(id) => handleLocateMark(id)}
      />
      </div>
    </div>
  );
}

/** 正文渲染：按需显示章节标题 + 高亮切分 + 插图 */
function renderBody(
  seg: SourceSegment,
  highlight: Highlight | null,
  markRef: RefObject<HTMLElement | null>,
  figures: readonly SourceImageRecord[],
  /** 本页的标记：用来画划选备注（2026-11-11） */
  pageMarks: readonly TextMark[] = [],
  /** 第一个备注元素，供「定位」时滚动过去 */
  noteRef?: RefObject<HTMLElement | null>,
) {
  const chapter = seg.chapter?.trim() ?? '';
  /*
   * 正文已经以章节标题开头 → 不再单独显示一遍。
   *
   * ⚠️ 比较前要把 Markdown 标记剥掉。正文现在是 Markdown 形式
   * （docx 与 MinerU 都写成 `# 第一章`），直接拿 `# 第一章` 去和
   * `第一章` 比 `startsWith` 永远为假，于是标题会被显示两遍 ——
   * 实测截图里就是这个症状（页面标题 + 章标题重复）。
   */
  const plainHead = seg.text
    .trimStart()
    .replace(/^#{1,6}\s+/, '');
  const showChapter = chapter.length > 0 && !plainHead.startsWith(chapter);

  return (
    <>
      {showChapter ? <h2 className="reader-chapter">{chapter}</h2> : null}
      {/*
        2026-11-11：两条渲染路径合并成一条 MarkdownBodyMarked。
        原来「有高亮」走切三段（不解析 Markdown → # 原样显示）、
        「没高亮」走 MarkdownBody（解析了但不知道高亮区间）。
        一有定位整页就退化成带 # 的纯文本，而且两边字符数不同，
        高亮偏移与屏幕上看到的字错开 —— 用户报的
        「标注的文字与实际显示效果不匹配」就是它。
      */}
      {figures.length > 0 ? (
        /*
         * ⚠️ 2026-11-11 修：这里原来只传了 4 个参数，
         * 第 5 个 pageMarks 用了默认值 `[]` —— 于是 renderWithFigures
         * 内部虽然写着 notes={noteRanges(pageMarks, …)}，拿到的永远是空数组，
         * **有插图的页上一个备注都画不出来**。
         *
         * 用户库 38 段正文里 25 段带插图（2/3），第 1 页正好带 2 张，
         * 所以「划选备注看不到定位」有相当一部分是这个原因。
         */
        renderWithFigures(seg.text, highlight, markRef, figures, pageMarks, noteRef)
      ) : (
        <MarkdownBodyMarked
          text={seg.text}
          marks={highlightMarks(highlight)}
          markRef={markRef}
          notes={noteRanges(pageMarks, seg.text.length)}
          noteRef={noteRef}
        />
      )}
      <p className="reader-meta">
        第 {seg.page} 页 · {seg.charCount} 字
        {figures.length > 0 ? ` · ${figures.length} 张插图` : ''}
      </p>
    </>
  );
}

/**
 * 有插图时渲染正文：把图按 charOffset 插回去（2026-11-08）。
 *
 * ## 为什么不能简单「切成几段各自渲染」
 *
 * 高亮是按**整段文本**的字符偏移算的（`highlight.start/end`）。
 * 如果先按图切段、再拿整段偏移去切每一小段，偏移就错了 ——
 * 第二段的 start 是相对整段的，不是相对那一小段。
 *
 * 这里的做法：走一遍切片，**同时维护绝对偏移游标**，
 * 每段文字用它在整段里的绝对区间，把 highlight 裁剪成局部区间。
 * 文字切片拼起来与原文逐字相同（images.ts 有单测守这条），
 * 所以偏移全程准确。
 *
 * ## 为什么复用 splitByFigures
 *
 * 切片逻辑已经有单测（images.ts 的 32 个用例），不重写一遍。
 * 但**偏移换算放在这里** —— 那是展示问题，不该塞进数据层。
 */
/**
 * 有插图时渲染正文（2026-11-08 起，2026-11-11 重写）。
 *
 * ## 2026-11-11 重写的原因：用户两次报「标注位置错」
 *
 * 老实现按 `charOffset` 把正文切成多片、每片单独渲染。问题在于
 * `charOffset` 常落在**句子中间** —— 切出来的片可能是
 * `"统\n\n## 1.0 引言…"` 这种以半个词开头的碎片。
 * 而每个碎片都独立跑 Markdown 解析，第一行是「统」不是标题，
 * 偏移量在两个坐标系间错开，高亮就落到别处。
 *
 * 新做法：先把插图位置**吸附到最近的块边界**（`snapFiguresToBlocks`），
 * 再从这些边界处切分。这样每一片都是完整的 Markdown 块，
 * `splitBlocks` 能正确识别结构，偏移全程以整段原文为准。
 *
 * 图挪到段落边界是安全的：`charOffset` 本来就是「大致在这儿」的近似值
 * （见 model.ts 的 SourceImageRecord 注释），不是像素级对齐。
 */
function renderWithFigures(
  text: string,
  highlight: Highlight | null,
  markRef: RefObject<HTMLElement | null>,
  figures: readonly SourceImageRecord[],
  pageMarks: readonly TextMark[] = [],
  noteRef?: RefObject<HTMLElement | null>,
) {
  /*
   * 吸附：把每个图挪到最近的块边界。
   * 多张图可能吸附到同一边界 —— 那就连着插，顺序保持原样。
   */
  const snapped = snapFiguresToBlocks(text, figures);

  /* 按吸附后的偏移分组：offset → 该位置要插的图 */
  const byOffset = new Map<number, SourceImageRecord[]>();
  for (const { figure, offset } of snapped) {
    const arr = byOffset.get(offset);
    if (arr) arr.push(figure);
    else byOffset.set(offset, [figure]);
  }

  /* 切分点：所有插图偏移 + 两端 */
  const cuts = [...new Set([0, text.length, ...byOffset.keys()])].sort((a, b) => a - b);

  const out: React.ReactNode[] = [];
  let key = 0;

  for (let i = 0; i < cuts.length; i++) {
    const from = cuts[i]!;
    const to = cuts[i + 1];

    /* 先插这一位置上的图（如果有） */
    const figsHere = byOffset.get(from);
    if (figsHere) {
      for (const figure of figsHere) {
        /*
         * 图注去重（2026-11-08 实测发现）：MinerU 把图注当正文留在图后面，
         * 若这里再渲染 <figcaption>，同一句会出现两次。
         * 判断后面那段文字是不是以图注开头，是就不重复渲染。
         */
        const nextSlice = to !== undefined ? text.slice(from, to) : '';
        const captionInBody =
          figure.caption !== null && nextSlice.trimStart().startsWith(figure.caption.trim());
        out.push(
          <ReaderFigure key={`fig-${key++}`} figure={figure} hideCaption={captionInBody} />,
        );
      }
    }

    if (to === undefined) break;
    const slice = text.slice(from, to);
    if (!slice) continue;

    out.push(
      <MarkdownBodyMarked
        key={`t-${key++}`}
        text={slice}
        /*
         * absFrom：这个切片在**整体正文**里的起点（原文坐标）。
         * marks / notes 都是原文绝对偏移，由组件内部换算，
         * 所以这里不再做减法（旧版的 baseOffset 语义已并入 absFrom）。
         */
        absFrom={from}
        marks={highlightMarks(highlight)}
        markRef={markRef}
        notes={noteRanges(pageMarks, text.length)}
        noteRef={noteRef}
      />,
    );
  }

  return <>{out}</>;
}

/**
 * 把一段正文按 Markdown 的**最小子集**渲染成元素。
 *
 * ## 为什么只做这个子集
 *
 * 我们不需要一个完整的 Markdown 渲染器（表格、嵌套列表、引用、代码块…
 * 全上会让包体积涨一大截，而正文里出现的东西就那么几种）。真正需要
 * 让人一眼看出来的只有三样：
 *  - 标题（否则章节名和正文一样大，层次全丢）
 *  - 列表（否则几条并列的项目糊成一段）
 *  - 表格（否则单元格内容横向连成一片）
 *
 * ## 为什么不引 react-markdown
 *
 * 它连同 remark/unified 一整条链会把主包撑大 200KB+，而我们只需要
 * 上面三样。手写这 60 行换来的体积与可控性更划算 —— 尤其是我们必须
 * 保证渲染出来的文字与原文**完全一致**（锚点按字符偏移算）。
 */
/**
 * 比较引文与切出来的文本时，忽略空白差异。
 *
 * 为什么需要：PDF 取出的正文里换行、多余空格的位置，和模型引用时
 * 抄回来的可能不一样。逐字节比较会把本来对得上的位置判成对不上，
 * 于是白白退回到「靠引文搜索」。
 */
function normalizeForCompare(s: string): string {
  return s.replace(/\s+/g, '').trim();
}

/**
 * 把内部 Highlight 转成渲染层要的区间数组（2026-11-11）。
 *
 * 为什么还要这一层：`Highlight` 带 `via` 字段（anchor / quote / none），
 * 那是「定位可不可信」的信息，只给界面提示用；渲染只关心区间。
 * 分开后渲染组件不必知道定位细节。
 */
function highlightMarks(highlight: Highlight | null): MarkRange[] {
  if (!highlight) return [];
  if (highlight.via === 'none') return [];
  if (highlight.end <= highlight.start) return [];
  return [
    {
      start: highlight.start,
      end: highlight.end,
      /* 橙光：从别处跳过来定位到句子时用，与标注高亮区分（2026-11-20） */
      ...(highlight.transient ? { transient: true } : {}),
    },
  ];
}

/**
 * 取出本页所有「划选备注」的区间（2026-11-11）。
 *
 * ## 为什么要排除整页备注
 *
 * 整页备注的 anchor 覆盖整段（start=0 / end=段长）。若把它当普通备注
 * 传进去，整段正文都会被画上虚线 —— 那等于把页面搞花，而且信息量为零
 * （用户看不出「备注的到底是哪一句」）。
 * 整页备注在页面底部单独显示（见 `.reader-pagenote`）。
 *
 * @param marks 本页全部标记
 * @param segLength 本段正文长度
 */
function noteRanges(
  marks: readonly TextMark[],
  segLength: number,
): { start: number; end: number }[] {
  return marks
    .filter((m) => m.kind === 'note')
    .filter((m) => !isWholePageNote(m, segLength))
    .map((m) => ({ start: m.anchor.start, end: m.anchor.end }))
    .filter((r) => r.end > r.start);
}
