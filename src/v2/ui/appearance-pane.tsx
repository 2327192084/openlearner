/*
 * 外观设置：主题（2026-12-06，当天从「主题色」升级为整套主题）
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

import { DEFAULT_THEME, THEMES, type ThemeId } from './accent-theme.ts';

export interface AppearancePaneProps {
  value: ThemeId;
  onPick: (id: ThemeId) => void;
}

export function AppearancePane({ value, onPick }: AppearancePaneProps) {
  return (
    <div className="set-section">
      <h3 className="set-section__title">主题</h3>
      <p className="set-section__lead">
        换的是整套「材质」：书桌的底色、纸张、正文墨色与批注笔一起变。
        结构不变 —— 还是桌上摊着一张卡 —— 只是换了一套桌布和纸。
      </p>

      <div className="appearance-grid" role="radiogroup" aria-label="主题">
        {THEMES.map((t) => {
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
                预览块用内联 style 而不是 css 类：色值本来就来自
                accent-theme.ts（也是 tokens.css 的单一来源），
                再抄一份进 css 就有了第三个真相。

                2026-12-06 从「一块 Aa 色块」改成三层预览 —— 因为主题现在
                换的是整个界面，只画一个强调色方块会让人以为「还是只换按钮」。
                上层 = 书桌底色，中间 = 纸（上面压「Aa」看纸面字色），
                右下 = 批注笔色点。
              */}
              <span
                className="appearance-card__preview"
                style={{ background: t.canvas }}
                aria-hidden="true"
              >
                <span
                  className="appearance-card__paper"
                  style={{ background: t.paper, color: t.paperInk }}
                >
                  Aa
                </span>
                <span className="appearance-card__pen" style={{ background: t.accent }} />
              </span>

              <span className="appearance-card__body">
                <span className="appearance-card__name">
                  {t.label}
                  {t.id === DEFAULT_THEME ? (
                    <span className="appearance-card__tag">默认</span>
                  ) : null}
                  {on ? <span className="appearance-card__check">已选用</span> : null}
                </span>
                <span className="appearance-card__note">{t.note}</span>
                {/*
                  三个小圆点：桌面上的亮字色、笔的悬停色、笔的实心色。
                  预览块已经展示了「桌/纸/笔」，这里补的是主题在正文层级上的差别。
                */}
                <span className="appearance-card__dots" aria-hidden="true">
                  <i style={{ background: t.accentText }} />
                  <i style={{ background: t.soft }} />
                  <i style={{ background: t.accent }} />
                </span>
              </span>
            </button>
          );
        })}
      </div>

      <p className="set-hint">
        换完立刻生效，整页底色、侧栏、卡片和纸面会一起变；也会记住（存在学习库里，
        跟着备份一起走 —— 换台机器也是同一套）。
        没有「保存」按钮：这类纯外观的设置，多一步确认只会让人以为没生效。
      </p>
    </div>
  );
}