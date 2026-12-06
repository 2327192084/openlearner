/*
 * 外观设置：主题色（2026-12-06）
 *
 * ## 为什么单独一个文件
 *
 * SettingsPage.tsx 已经 1500 行，而且项目对「往大文件里插代码」有教训
 * （改坏过两次，见 GeneratePage 的 CRLF 事故）。这里放一个自足的组件，
 * 设置页只负责在 `cat === 'appearance'` 时渲染它。
 *
 * ## 组件不知道存储
 *
 * 它只收到「当前是哪个」和「用户点了哪个」。读写 settings 在 App 层 ——
 * 主题必须**立刻**作用到整个界面（换完就能看到），如果让它自己去
 * `library.saveSettings`，App 那边要再监听一次才能重渲染，反而更绕。
 */

import { ACCENT_THEMES, DEFAULT_ACCENT, type AccentId } from './accent-theme.ts';

export interface AppearancePaneProps {
  value: AccentId;
  onPick: (id: AccentId) => void;
}

export function AppearancePane({ value, onPick }: AppearancePaneProps) {
  return (
    <div className="set-section">
      <h3 className="set-section__title">主题色</h3>
      <p className="set-section__lead">
        只换强调色 —— 开始按钮、进度条、选中的那一行。书桌的底色、纸张和正文墨色不动，
        因为那三层是这套界面的「材质」，换了就不是同一个应用了。
      </p>

      <div className="appearance-grid" role="radiogroup" aria-label="主题色">
        {ACCENT_THEMES.map((t) => {
          const on = t.id === value;
          return (
            <button
              key={t.id}
              type="button"
              role="radio"
              aria-checked={on}
              className={`appearance-card${on ? ' appearance-card--on' : ''}`}
              onClick={() => onPick(t.id)}
            >
              {/*
                色块用内联 style 而不是三个 css 类：色值本来就来自
                accent-theme.ts（也是 tokens.css 的单一来源），
                再抄一份进 css 就有了第三个真相。
                「Aa」是唯一能同时展示「实心底 + 压在上面的文字」的样本。
              */}
              <span
                className="appearance-card__swatch"
                style={{ background: t.accent, color: t.ink }}
                aria-hidden="true"
              >
                Aa
              </span>

              <span className="appearance-card__body">
                <span className="appearance-card__name">
                  {t.label}
                  {t.id === DEFAULT_ACCENT ? (
                    <span className="appearance-card__tag">默认</span>
                  ) : null}
                  {on ? <span className="appearance-card__check">已选用</span> : null}
                </span>
                <span className="appearance-card__note">{t.note}</span>
                {/*
                  三个小圆点展示 soft / text 两个次级色 ——
                  卡片上只有一个 Aa 的话，看不出「悬停色」和「深色底的亮字色」长什么样。
                */}
                <span className="appearance-card__dots" aria-hidden="true">
                  <i style={{ background: t.text }} />
                  <i style={{ background: t.soft }} />
                  <i style={{ background: t.accent }} />
                </span>
              </span>
            </button>
          );
        })}
      </div>

      <p className="set-hint">
        换完立刻生效，也会记住（存在学习库里，跟着备份一起走 —— 换台机器也是同一套颜色）。
        没有「保存」按钮：这类纯外观的设置，多一步确认只会让人以为没生效。
      </p>
    </div>
  );
}