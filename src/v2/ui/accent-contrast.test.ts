/*
 * 主题色的两条硬约束（2026-12-06）
 *
 * ## 为什么要写测试，而不是「看一眼截图还行」
 *
 * 换色最容易出的错不是难看，是**看不清**：某个主题的强调文字压在深色画布上
 * 只有 2:1，截图缩略图里看不出来，真用起来是「按钮上的字在读」。这类问题
 * 项目里踩过（exam-badge.css 记着 1.66:1 和 2.47:1 两次）。
 *
 * 这里钉三件事：
 *  1. 每套主题的 `--accent-ink` 压在 `--accent` 上 ≥ 4.5:1（WCAG AA 正文）
 *  2. 每套主题的 `--accent-text` 压在画布 #161412 与面板 #1e1b18 上 ≥ 4.5:1
 *  3. **tokens.css 里的实际色值与 accent-theme.ts 完全一致** ——
 *     两处各存一份是有意为之（一处给 CSS 跑，一处给测试和设置页画色块），
 *     但「改了一边忘了另一边」必须被抓住，否则界面上是 A 色、测试量的是 B 色。
 */

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  ACCENT_THEMES,
  DEFAULT_ACCENT,
  accentTheme,
  normalizeAccent,
  type AccentTheme,
} from './accent-theme.ts';

/** WCAG 相对亮度 */
function luminance(hex: string): number {
  const n = hex.replace('#', '');
  const channels = [0, 2, 4].map((i) => parseInt(n.slice(i, i + 2), 16) / 255);
  const [r, g, b] = channels.map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
}

/** tokens.css 全文 —— 用来核对「两处色值是否一致」 */
const tokensCss = readFileSync(new URL('./tokens.css', import.meta.url), 'utf8');

/** 取出某个 `[data-accent='id']` 块里的四个 accent 值 */
function accentBlock(id: string): Record<string, string> | null {
  const start = tokensCss.indexOf(`[data-accent='${id}']`);
  if (start < 0) return null;
  const open = tokensCss.indexOf('{', start);
  const close = tokensCss.indexOf('}', open);
  const body = tokensCss.slice(open, close);
  const out: Record<string, string> = {};
  for (const name of ['accent', 'accent-soft', 'accent-ink', 'accent-text']) {
    const m = new RegExp(`--${name}:\\s*(#[0-9a-fA-F]{6})`).exec(body);
    if (m) out[name] = m[1]!;
  }
  return out;
}

describe('主题色：对比度', () => {
  const canvas = '#161412';
  const surface = '#1e1b18';

  it.each(ACCENT_THEMES.map((t) => [t.label, t] as [string, AccentTheme]))(
    '%s：实心按钮上的字够清楚（≥4.5:1）',
    (_label, t) => {
      expect(contrast(t.ink, t.accent)).toBeGreaterThanOrEqual(4.5);
    },
  );

  it.each(ACCENT_THEMES.map((t) => [t.label, t] as [string, AccentTheme]))(
    '%s：当文字用的亮色在画布与面板上都够清楚（≥4.5:1）',
    (_label, t) => {
      expect(contrast(t.text, canvas)).toBeGreaterThanOrEqual(4.5);
      expect(contrast(t.text, surface)).toBeGreaterThanOrEqual(4.5);
    },
  );
});

describe('主题色：CSS 与 TS 两处一致', () => {
  it.each(ACCENT_THEMES.map((t) => [t.label, t] as [string, AccentTheme]))(
    '%s：tokens.css 里有对应的 [data-accent] 块，且四个色值一致',
    (_label, t) => {
      const block = accentBlock(t.id);
      expect(block, `tokens.css 缺少 [data-accent='${t.id}'] 块`).not.toBeNull();
      expect(block).toMatchObject({
        accent: t.accent,
        'accent-soft': t.soft,
        'accent-ink': t.ink,
        'accent-text': t.text,
      });
    },
  );

  it('默认主题写在基础块里：设置还没读出来时的第一帧就是默认色', () => {
    const base = accentTheme(DEFAULT_ACCENT);
    // 基础块 = 第一个 `.app,` 之后、`[data-theme='light']` 之前的那段
    const baseStart = tokensCss.indexOf('.app,');
    const baseBody = tokensCss.slice(baseStart, tokensCss.indexOf("[data-theme='light']"));
    expect(baseBody).toContain(`--accent: ${base.accent}`);
    expect(baseBody).toContain(`--accent-text: ${base.text}`);
  });

  it('id 唯一，且每套都有中文名与一句说明（设置页直接显示它们）', () => {
    const ids = ACCENT_THEMES.map((t) => t.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const t of ACCENT_THEMES) {
      expect(t.label.length).toBeGreaterThan(1);
      expect(t.note.length).toBeGreaterThan(4);
    }
  });
});

describe('主题色：读取时的容错', () => {
  it('默认是墨绿', () => {
    expect(DEFAULT_ACCENT).toBe('ink-green');
    expect(accentTheme(DEFAULT_ACCENT).label).toBe('墨绿');
  });

  it('合法 id 原样返回', () => {
    for (const t of ACCENT_THEMES) expect(normalizeAccent(t.id)).toBe(t.id);
  });

  it('坏值一律回到默认，不抛错（旧备份 / 手改 JSON / 删掉的旧主题）', () => {
    for (const bad of [undefined, null, '', 'crimson', 42, {}, []]) {
      expect(normalizeAccent(bad)).toBe(DEFAULT_ACCENT);
    }
  });

  it('未知 id 交给 accentTheme 也拿得到一套可用色（不会 undefined 崩界面）', () => {
    // 运行期绕过类型（比如从手改的 settings 里读出来的字符串）
    const t = accentTheme('nope' as never);
    expect(t.id).toBe(DEFAULT_ACCENT);
    expect(t.accent).toMatch(/^#[0-9a-f]{6}$/);
  });
});