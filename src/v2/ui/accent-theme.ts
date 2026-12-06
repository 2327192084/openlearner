/*
 * 主题（2026-12-06 从「主题色」升级为「整套外观」）
 *
 * ## 换的是什么
 *
 * 一套主题 = **书桌材质 + 纸张材质 + 批注笔颜色** 三样一起换：
 *
 *   · 书桌（`--bg-*` / `--line*`）—— 画布、面板、输入框、弹层的底
 *   · 墨（`--text*`）—— 桌面上的正文与次要文字
 *   · 纸（`--paper*`）—— 各种纸卡与阅读面
 *   · 笔（`--accent*`）—— 开始按钮、进度条、选中的那一行
 *
 * 2026-12-06 之前这里只换「笔」，理由是「画布与纸是产品隐喻，换了就不是
 * 同一个应用」。用户当天的反馈否掉了这条：只换按钮会显得「点了没反应」，
 * 他们要的是**整个界面一起变**。隐喻改成「同一间书房，换一套桌布与纸」——
 * 结构（卡在桌上、朱线在纸顶）不变，材质可以换。
 *
 * ## 色值怎么定的
 *
 * 不是随手配色：每个主题的桌面是一个**低饱和的暗色**（明度 8%–16%），
 * 纸是一个**低饱和的亮色**（明度 88%–93%），两者色相相同或相邻，
 * 保证「纸浮在桌上」的层次仍然成立。对比度由
 * `theme-contrast.test.ts` 每次跑都验：
 *   · `text` / `canvas` ≥ 4.5，`text-dim` / `surface` ≥ 4.5
 *   · `paper-ink` / `paper` ≥ 7（阅读面要够黑）
 *   · `accent-ink` / `accent` ≥ 4.5，`accent-text` / `surface` ≥ 4.5
 *   · `line` / `surface` ≥ 1.25（描边不能消失）
 *
 * 覆盖层（hover、分隔线、纸上的横格）不写死白色 —— 冷色主题上的
 * 暖白会发黄，所以每个主题按自己的墨色取 4% / 7% / 8% 透明度。
 *
 * ## 与 CSS 的分工
 *
 * 这里存的是**色值**（给测试算对比度、给设置页画预览块），真正生效的是
 * `tokens.css` 里 `[data-accent='…']` 那几个块。两处必须逐字段一致 ——
 * `theme-contrast.test.ts` 会读 CSS 文件比对，改了一边忘另一边会红。
 *
 * ⚠️ 属性名仍叫 `data-accent`（历史原因），语义已经是「主题」。
 * 改名要动 AppShell、探针与既有测试，收益为零，所以保留。
 */

/** 主题 id。改这里要同步 tokens.css 的 `[data-accent]` 块 */
export type ThemeId = 'ink-green' | 'vermilion' | 'indigo' | 'ochre' | 'plum';

export interface ThemePalette {
  /* ---- 书桌 ---- */
  /** 画布底（.app 的背景） */
  canvas: string;
  /** 比画布更暗：输入框、井底 */
  sunken: string;
  /** 面板：侧栏、卡片外层、阅读面 */
  surface: string;
  /** 抬起一层：下拉、气泡 */
  raised: string;
  /** 选中的行 */
  selected: string;
  /** 悬停覆盖层（带透明度） */
  hover: string;

  /* ---- 描边 ---- */
  line: string;
  lineStrong: string;
  lineSoft: string;

  /* ---- 墨 ---- */
  text: string;
  textDim: string;
  textMuted: string;
  textFaint: string;
  decorFaint: string;

  /* ---- 纸 ---- */
  paper: string;
  paperInk: string;
  paperDim: string;
  /** 纸上的横格线 */
  paperRule: string;

  /* ---- 中性覆盖（替代写死的白色） ---- */
  wash1: string;
  wash2: string;
  wash3: string;

  /* ---- 批注笔 ---- */
  /** 实心底（按钮、进度条） */
  accent: string;
  /** 悬停 / 描边 / 次要强调 */
  soft: string;
  /** 压在 accent 上的文字 */
  ink: string;
  /** 深色画布上当文字用的亮版本 */
  accentText: string;
}

export interface Theme extends ThemePalette {
  id: ThemeId;
  label: string;
  /** 设置页那一句说明：这套主题像什么 */
  note: string;
}

/**
 * 默认主题。
 *
 * 用户 2026-12-06 定的：墨绿。改这个常量等于改产品默认外观 ——
 * 同时要把 `tokens.css` 里 `.app` 的基础调色板一起改（那里是
 * 「设置还没读出来」时的第一帧，不能闪一下别的主题）。
 */
export const DEFAULT_THEME: ThemeId = 'ink-green';

export const THEMES: readonly Theme[] = [
  {
    id: 'ink-green',
    label: '墨绿 · 书房',
    note: '默认。青苔色的案头，米白里透着绿',
    canvas: '#121614',
    sunken: '#0e1211',
    surface: '#1a1f1c',
    raised: '#222925',
    selected: '#252d28',
    hover: '#ecf0ea0b',
    line: '#303a34',
    lineStrong: '#47544c',
    lineSoft: '#ecf0ea12',
    text: '#ecf0ea',
    textDim: '#bfc7bd',
    textMuted: '#9aa79c',
    textFaint: '#8c9a8f',
    decorFaint: '#69766c',
    paper: '#e9ecdf',
    paperInk: '#1b201b',
    paperDim: '#565f54',
    paperRule: '#1b201b14',
    wash1: '#ecf0ea05',
    wash2: '#ecf0ea0a',
    wash3: '#ecf0ea12',
    accent: '#2b6a4f',
    soft: '#3d8a68',
    ink: '#f4faf6',
    accentText: '#63c39a',
  },
  {
    id: 'vermilion',
    label: '朱砂 · 宣纸',
    note: '暖褐桌面配宣纸，红笔批注，强调感最强',
    canvas: '#181211',
    sunken: '#130e0d',
    surface: '#211917',
    raised: '#2a201d',
    selected: '#2e2320',
    hover: '#f0e8e40b',
    line: '#3c2f2b',
    lineStrong: '#55443e',
    lineSoft: '#f0e8e412',
    text: '#f0e8e4',
    textDim: '#c9b9b2',
    textMuted: '#a8968f',
    textFaint: '#9a8a83',
    decorFaint: '#77655e',
    paper: '#f2e7dc',
    paperInk: '#241a15',
    paperDim: '#6b5750',
    paperRule: '#241a1514',
    wash1: '#f0e8e405',
    wash2: '#f0e8e40a',
    wash3: '#f0e8e412',
    accent: '#c93d22',
    soft: '#ec6a4a',
    ink: '#fff8f2',
    accentText: '#ec6a4a',
  },
  {
    id: 'indigo',
    label: '靛青 · 夜读',
    note: '冷蓝夜色配冷白纸，夜里看不刺眼',
    canvas: '#101418',
    sunken: '#0c1014',
    surface: '#171d24',
    raised: '#1e262e',
    selected: '#222b34',
    hover: '#e7ecf20b',
    line: '#2b343e',
    lineStrong: '#3f4c5a',
    lineSoft: '#e7ecf212',
    text: '#e7ecf2',
    textDim: '#b8c3cf',
    textMuted: '#93a1b0',
    textFaint: '#8794a3',
    decorFaint: '#66737f',
    paper: '#e6ebf1',
    paperInk: '#16202a',
    paperDim: '#4e5b68',
    paperRule: '#16202a14',
    wash1: '#e7ecf205',
    wash2: '#e7ecf20a',
    wash3: '#e7ecf212',
    accent: '#34548c',
    soft: '#4a72b8',
    ink: '#f5f8ff',
    accentText: '#85aae8',
  },
  {
    id: 'ochre',
    label: '赭石 · 牛皮',
    note: '牛皮纸与旧书桌，最像实体教材',
    canvas: '#171310',
    sunken: '#120f0b',
    surface: '#1f1a15',
    raised: '#28211a',
    selected: '#2c251d',
    hover: '#f0e8dc0b',
    line: '#3a3128',
    lineStrong: '#524538',
    lineSoft: '#f0e8dc12',
    text: '#f0e8dc',
    textDim: '#c8bca9',
    textMuted: '#a49886',
    textFaint: '#968a79',
    decorFaint: '#75695a',
    paper: '#e8dcc4',
    paperInk: '#241a10',
    paperDim: '#6a5a45',
    paperRule: '#241a1014',
    wash1: '#f0e8dc05',
    wash2: '#f0e8dc0a',
    wash3: '#f0e8dc12',
    accent: '#8a5a1f',
    soft: '#b07a33',
    ink: '#fff8ee',
    accentText: '#d9a95e',
  },
  {
    id: 'plum',
    label: '藤紫 · 暮色',
    note: '紫灰暮色配淡紫纸，像本摘抄册',
    canvas: '#141119',
    sunken: '#100d15',
    surface: '#1c1824',
    raised: '#241f2d',
    selected: '#2a2433',
    hover: '#ece8f20b',
    line: '#332c40',
    lineStrong: '#4a405a',
    lineSoft: '#ece8f212',
    text: '#ece8f2',
    textDim: '#c4bccc',
    textMuted: '#a49aae',
    textFaint: '#988da3',
    decorFaint: '#726878',
    paper: '#ebe4f0',
    paperInk: '#1e1826',
    paperDim: '#585065',
    paperRule: '#1e182614',
    wash1: '#ece8f205',
    wash2: '#ece8f20a',
    wash3: '#ece8f212',
    accent: '#6b4a7f',
    soft: '#8f68a8',
    ink: '#fdf8ff',
    accentText: '#b992d0',
  },
];

/**
 * 把 settings 里读出来的任意值收成一个合法 id。
 *
 * 坏值/旧备份/手改 JSON 都回到默认 —— 主题是「装饰」，不该让界面白屏，
 * 也不该报错弹窗。
 */
export function normalizeTheme(value: unknown): ThemeId {
  if (typeof value === 'string') {
    const hit = THEMES.find((t) => t.id === value);
    if (hit) return hit.id;
  }
  return DEFAULT_THEME;
}

export function themeOf(id: ThemeId): Theme {
  return THEMES.find((t) => t.id === id) ?? THEMES[0]!;
}

/* =====================================================================
 * 兼容别名（2026-12-06 从「主题色」升级时留下的旧名字）
 *
 * 33 处引用分布在 7 个文件里。一次性改名会把 diff 弄成一片红，
 * 而这些别名各自只有一行、类型完全一致，所以分成两步：
 * 现在新代码用 `Theme*`，旧调用点仍然编译通过；下次动到哪个文件就顺手换掉。
 * ===================================================================== */

/** @deprecated 用 `ThemeId` */
export type AccentId = ThemeId;
/** @deprecated 用 `ThemePalette` */
export type AccentPalette = ThemePalette;
/** @deprecated 用 `Theme` */
export type AccentTheme = Theme;
/** @deprecated 用 `THEMES` */
export const ACCENT_THEMES = THEMES;
/** @deprecated 用 `DEFAULT_THEME` */
export const DEFAULT_ACCENT = DEFAULT_THEME;
/** @deprecated 用 `normalizeTheme` */
export const normalizeAccent = normalizeTheme;
/** @deprecated 用 `themeOf` */
export const accentTheme = themeOf;