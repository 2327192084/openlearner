/*
 * 主题色（2026-12-06）
 *
 * ## 只换一个轴：强调色
 *
 * 界面的「墨 / 纸 / 朱」三层里，只有一个轴是可换的 —— **强调色**。
 * 画布（暖黑书桌）、纸张（米黄索引卡）、正文墨色都不动，因为它们承载的是
 * 这个产品的物理隐喻（书桌上一张卡），换了就不是同一个应用了。
 * 强调色只出现在「开始 / 在推进 / 选中」这几处，换它等于换一套「批注笔的颜色」。
 *
 * ## 为什么默认是墨绿
 *
 * 2026-12-06 用户定的：墨绿为默认主题色。朱砂那套（旧默认）留作可选 ——
 * 它更像「红笔批注」，而墨绿更像「安静的案头」，长期看屏幕更少疲劳。
 *
 * ## 色值怎么定的（不是凭感觉挑的）
 *
 * 每个主题四个值，分别对应四种用法：
 *   --accent      实心按钮/进度条的底
 *   --accent-soft 悬停、描边、次要强调
 *   --accent-ink  压在 --accent 上的文字（几乎等于白）
 *   --accent-text 在深色画布上当文字/图标用的亮版本
 *
 * 约束（`accent-contrast.test.ts` 每次跑都会验）：
 *   · --accent-ink 压在 --accent 上 ≥ 4.5:1（WCAG AA 正文）
 *   · --accent-text 压在画布 #161412 与面板 #1e1b18 上 ≥ 4.5:1
 *
 * 实测值（2026-12-06 用 scripts 里那套算法算的）：
 *   墨绿 6.06 / 8.58 / 8.00   朱砂 4.78 / 5.89 / 5.49
 *   靛青 7.07 / 7.80 / 7.27   赭石 5.59 / 8.56 / 7.99   藤紫 6.89 / 7.07 / 6.60
 *
 * ⚠️ 在米黄纸上（`.paper` 卡片里）accent 系列**都**不达标 —— 这是既有问题
 * （exam-badge.css 里记过：朱砂 3.99:1 / 2.47:1）。纸面上的强调文字一律用
 * `color-mix(in srgb, var(--accent) 75%, var(--paper-ink))` 压深，不要直接写
 * `--accent-text`。换主题时那个 mix 会自动跟着走。
 *
 * ## 与 CSS 的分工
 *
 * 这里存的是**色值**（给测试算对比度、给设置页画色块用），真正生效的是
 * `tokens.css` 里 `[data-accent='…']` 那几个块。两处必须一致 ——
 * `accent-contrast.test.ts` 会读 CSS 文件逐条比对，改了一处忘了另一处会红。
 */

/** 主题色 id。改这里要同步 tokens.css 的 `[data-accent]` 块 */
export type AccentId = 'ink-green' | 'vermilion' | 'indigo' | 'ochre' | 'plum';

export interface AccentPalette {
  /** 实心底（按钮、进度条） */
  accent: string;
  /** 悬停 / 描边 / 次要强调 */
  soft: string;
  /** 压在 accent 上的文字 */
  ink: string;
  /** 深色画布上当文字用的亮版本 */
  text: string;
}

export interface AccentTheme extends AccentPalette {
  id: AccentId;
  label: string;
  /** 设置页那一句说明：它像什么，什么时候适合用 */
  note: string;
}

/**
 * 默认主题色。
 *
 * 用户 2026-12-06 定的：墨绿。改这个常量等于改产品默认外观 ——
 * 同时要把 `tokens.css` 里 `.app` 的基础 accent 值一起改（那里是
 * 「设置还没读出来」时的第一帧，不能闪一下别的颜色）。
 */
export const DEFAULT_ACCENT: AccentId = 'ink-green';

export const ACCENT_THEMES: readonly AccentTheme[] = [
  {
    id: 'ink-green',
    label: '墨绿',
    note: '默认。安静的案头，长时间看不累',
    accent: '#2b6a4f',
    soft: '#3d8a68',
    ink: '#f4faf6',
    text: '#63c39a',
  },
  {
    id: 'vermilion',
    label: '朱砂',
    note: '旧默认。像红笔批注，强调感最强',
    accent: '#c93d22',
    soft: '#ec6a4a',
    ink: '#fff8f2',
    text: '#ec6a4a',
  },
  {
    id: 'indigo',
    label: '靛青',
    note: '冷静、偏理性，适合整天对着屏幕',
    accent: '#34548c',
    soft: '#4a72b8',
    ink: '#f5f8ff',
    text: '#85aae8',
  },
  {
    id: 'ochre',
    label: '赭石',
    note: '土黄偏暖，像旧书的批边',
    accent: '#8a5a1f',
    soft: '#b07a33',
    ink: '#fff8ee',
    text: '#d9a95e',
  },
  {
    id: 'plum',
    label: '藤紫',
    note: '低调的紫，偏「摘抄本」的气质',
    accent: '#6b4a7f',
    soft: '#8f68a8',
    ink: '#fdf8ff',
    text: '#b992d0',
  },
];

/**
 * 把 settings 里读出来的任意值收成一个合法 id。
 *
 * 坏值/旧备份/手改 JSON 都回到默认 —— 主题是「装饰」，不该让界面白屏，
 * 也不该报错弹窗。
 */
export function normalizeAccent(value: unknown): AccentId {
  if (typeof value === 'string') {
    const hit = ACCENT_THEMES.find((t) => t.id === value);
    if (hit) return hit.id;
  }
  return DEFAULT_ACCENT;
}

export function accentTheme(id: AccentId): AccentTheme {
  return ACCENT_THEMES.find((t) => t.id === id) ?? ACCENT_THEMES[0]!;
}