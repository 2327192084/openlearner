/*
 * 主题的四组硬约束（2026-12-06，从「主题色」升级为整套主题时重写）
 *
 * ## 为什么要有测试，而不是「看一眼截图还行」
 *
 * 换色最容易出的错不是难看，是**看不清**：某套主题的正文压在桌面上只有
 * 2:1，缩略图里看不出来，真用起来是「字在读」。项目里踩过两次
 * （exam-badge.css 记着 1.66:1 和 2.47:1）。
 *
 * 主题从「只换强调色」变成「桌 + 墨 + 纸 + 笔」之后，可能看不清的组合
 * 从 2 个变成 8 个，所以这里逐个钉住：
 *
 *  1. 桌面上的字：`text`/`canvas`、`text`/`surface`、`textDim`/`surface`、
 *     `textMuted`/`surface` ≥ 4.5:1
 *  2. 纸上的字：`paperInk`/`paper` ≥ 7:1（阅读面要够黑）、
 *     `paperDim`/`paper` ≥ 4.5:1
 *  3. 笔：`accentInk`/`accent` ≥ 4.5、`accentText`/`surface` ≥ 4.5
 *  4. 描边看得见：`line`/`surface`、`lineStrong`/`surface` ≥ 1.25
 *
 * 另钉两条不变量：
 *  · **tokens.css 与 accent-theme.ts 逐字段一致**（两处各存一份是有意的：
 *    一处给浏览器跑，一处给测试与设置页画预览；改一边忘另一边必须红）
 *  · **五个主题的桌、面、纸两两不同**（防止「以为换了其实没换」——
 *    用户 2026-12-06 的原始抱怨就是点完像没反应）
 */

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_THEME,
  THEMES,
  normalizeTheme,
  themeOf,
  type Theme,
  type ThemePalette,
} from './accent-theme.ts';

/** WCAG 相对亮度（只看前 6 位，覆盖层带透明度不参与对比度） */
function luminance(hex: string): number {
  const n = hex.replace('#', '').slice(0, 6);
  const channels = [0, 2, 4].map((i) => parseInt(n.slice(i, i + 2), 16) / 255);
  const [r, g, b] = channels.map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
}

const tokensCss = readFileSync(new URL('./tokens.css', import.meta.url), 'utf8');

/** TS 字段 → CSS 变量名。少写一个字段这条测试会抓到「CSS 里有、TS 里没有」 */
const VAR_OF: Record<keyof ThemePalette, string> = {
  canvas: 'bg-canvas',
  sunken: 'bg-sunken',
  surface: 'bg-surface',
  raised: 'bg-raised',
  selected: 'bg-selected',
  hover: 'bg-hover',
  line: 'line',
  lineStrong: 'line-strong',
  lineSoft: 'line-soft',
  text: 'text',
  textDim: 'text-dim',
  textMuted: 'text-muted',
  textFaint: 'text-faint',
  decorFaint: 'decor-faint',
  paper: 'paper',
  paperInk: 'paper-ink',
  paperDim: 'paper-dim',
  paperRule: 'paper-rule',
  wash1: 'wash-1',
  wash2: 'wash-2',
  wash3: 'wash-3',
  accent: 'accent',
  soft: 'accent-soft',
  ink: 'accent-ink',
  accentText: 'accent-text',
};

/** 取出 `[data-accent='id']` 块里定义的变量（块内没有嵌套花括号） */
function themeBlock(id: string): Record<string, string> | null {
  const start = tokensCss.indexOf(`[data-accent='${id}']`);
  if (start < 0) return null;
  const open = tokensCss.indexOf('{', start);
  const close = tokensCss.indexOf('}', open);
  const body = tokensCss.slice(open, close);
  const out: Record<string, string> = {};
  for (const m of body.matchAll(/--([a-z0-9-]+):\s*(#[0-9a-fA-F]{6,8})/g)) {
    out[m[1]!] = m[2]!.toLowerCase();
  }
  return out;
}

/** `.app,` 之后、浅色块之前的那段 = 「设置还没读出来」时的第一帧 */
function baseBlock(): string {
  return tokensCss.slice(tokensCss.indexOf('.app,'), tokensCss.indexOf("[data-theme='light']"));
}

const rows = THEMES.map((t) => [t.id, t] as [string, Theme]);

describe('主题：桌面与纸上的字都够清楚', () => {
  it.each(rows)('%s：正文压在桌面上（≥4.5:1）', (_id, t) => {
    expect(contrast(t.text, t.canvas)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(t.text, t.surface)).toBeGreaterThanOrEqual(4.5);
  });

  it.each(rows)('%s：次要文字压在面板上（≥4.5:1）', (_id, t) => {
    expect(contrast(t.textDim, t.surface)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(t.textMuted, t.surface)).toBeGreaterThanOrEqual(4.5);
  });

  it.each(rows)('%s：纸上的正文够黑（≥7:1）', (_id, t) => {
    expect(contrast(t.paperInk, t.paper)).toBeGreaterThanOrEqual(7);
  });

  it.each(rows)('%s：纸上的注释文字够清楚（≥4.5:1）', (_id, t) => {
    expect(contrast(t.paperDim, t.paper)).toBeGreaterThanOrEqual(4.5);
  });

  it.each(rows)('%s：按钮上的字与「当文字用的笔色」都够清楚', (_id, t) => {
    expect(contrast(t.ink, t.accent)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(t.accentText, t.surface)).toBeGreaterThanOrEqual(4.5);
  });

  it.each(rows)('%s：描边在面板上看得见（≥1.25:1）', (_id, t) => {
    expect(contrast(t.line, t.surface)).toBeGreaterThanOrEqual(1.25);
    expect(contrast(t.lineStrong, t.surface)).toBeGreaterThanOrEqual(1.25);
  });
});

describe('主题：CSS 与 TS 两处逐字段一致', () => {
  it.each(rows)('%s：tokens.css 里有这块，且 25 个变量全部对得上', (_id, t) => {
    const block = themeBlock(t.id);
    expect(block, `tokens.css 缺少 [data-accent='${t.id}'] 块`).not.toBeNull();
    for (const [field, cssName] of Object.entries(VAR_OF)) {
      const expected = t[field as keyof ThemePalette];
      expect(block![cssName], `${t.id} 的 --${cssName}`).toBe(expected);
    }
    // 反过来：块里不该有 VAR_OF 之外的变量（多了说明有一边偷偷加了字段）
    const extra = Object.keys(block!).filter((name) => !Object.values(VAR_OF).includes(name));
    expect(extra).toEqual([]);
  });

  it('默认主题写在基础块里：第一帧就是默认主题（不会先闪一下别的）', () => {
    const base = baseBlock();
    const t = themeOf(DEFAULT_THEME);
    for (const [field, cssName] of Object.entries(VAR_OF)) {
      const expected = t[field as keyof ThemePalette];
      expect(base, `基础块缺 --${cssName}: ${expected}`).toContain(`--${cssName}: ${expected};`);
    }
  });

  it('五个主题在 CSS 里各有一块（不靠基础块兜底）', () => {
    for (const t of THEMES) expect(themeBlock(t.id)).not.toBeNull();
  });
});

describe('主题：五套真的不一样', () => {
  it('桌、面、纸三处颜色两两不同（用户抱怨的「点了像没反应」）', () => {
    for (const field of ['canvas', 'surface', 'paper'] as const) {
      const values = new Set(THEMES.map((t) => t[field]));
      expect(values.size, `${field} 有重复：${[...values].join(' / ')}`).toBe(THEMES.length);
    }
  });

  it('id 唯一，且每套都有中文名与一句说明（设置页直接显示它们）', () => {
    const ids = THEMES.map((t) => t.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const t of THEMES) {
      expect(t.label.length).toBeGreaterThan(1);
      expect(t.note.length).toBeGreaterThan(4);
    }
  });

  it('所有色值都是合法十六进制（6 位或带透明度的 8 位）', () => {
    for (const t of THEMES) {
      for (const [field, cssName] of Object.entries(VAR_OF)) {
        expect(t[field as keyof ThemePalette], `${t.id}.${cssName}`).toMatch(
          /^#[0-9a-f]{6}([0-9a-f]{2})?$/,
        );
      }
    }
  });
});

describe('主题：读取时的容错', () => {
  it('默认是墨绿书房', () => {
    expect(DEFAULT_THEME).toBe('ink-green');
    expect(themeOf(DEFAULT_THEME).label).toContain('墨绿');
  });

  it('合法 id 原样返回', () => {
    for (const t of THEMES) expect(normalizeTheme(t.id)).toBe(t.id);
  });

  it('坏值一律回到默认，不抛错（旧备份 / 手改 JSON / 删掉的旧主题）', () => {
    for (const bad of [undefined, null, '', 'crimson', 42, {}, []]) {
      expect(normalizeTheme(bad)).toBe(DEFAULT_THEME);
    }
  });

  it('未知 id 交给 themeOf 也拿得到一套可用色（不会 undefined 崩界面）', () => {
    const t = themeOf('nope' as never);
    expect(t.id).toBe(DEFAULT_THEME);
    expect(t.accent).toMatch(/^#[0-9a-f]{6}$/);
  });
});