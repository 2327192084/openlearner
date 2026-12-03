import { useCallback, useEffect, useRef, useState } from 'react';
import type { SlideDeck } from '@/core/model.ts';
import type { RenderSlide } from '@/core/slides/render-plan.ts';
import { useServices } from '@/app/services-context.ts';
import { Badge, ErrorState, LoadingState, Notice } from '@/components/states.tsx';
import { SlideExport } from './SlideExport.tsx';
import { SlideOutline } from './SlideOutline.tsx';
import { SlidePreview } from './SlidePreview.tsx';
import { OverlayEditor } from './OverlayEditor.tsx';
import {
  DEFAULT_THEME_ID,
  THEMES,
  checkAccent,
  normalizeHex,
  resolveTheme,
} from '@/core/slides/theme.ts';
import {
  deckBulletStats,
  describeError,
  editedAfterLastExport,
  figurePageCount,
  formatTime,
  hintFrom,
  lastExport,
} from './types.ts';

/**
 * 一份 PPT 的详情页：大纲编辑 → 预览 → 导出，三块从上到下排。
 *
 * 为什么不做成页签：这三块互相印证。
 * 改了大纲要立刻能在预览里看到，预览里数出来的页数要和导出记录对得上。
 * 藏进页签之后，「预览 12 页、导出 14 页」这类问题会被页签挡住，
 * 而它恰好是这一阶段最容易出的 bug。
 *
 * 页面最上面那个标题输入框是 PPT 标题：改动会防抖保存（500ms）并在失焦时立即落库。
 * 只靠失焦不够——用户改完直接点别的地方、或者焦点本来就在别处时不会触发，
 * 改完没保存比不让人改更糟。
 */

export interface SlideDetailProps {
  deckId: string;
  onBack: () => void;
  /** 任何写入后刷新列表页的元信息（页数、更新时间） */
  onChanged: () => void;
}

type DetailState =
  | { kind: 'loading' }
  | { kind: 'error'; message: string; hint: string }
  | { kind: 'ready'; deck: SlideDeck };

export function SlideDetail({ deckId, onBack, onChanged }: SlideDetailProps) {
  const { slides } = useServices();
  const [state, setState] = useState<DetailState>({ kind: 'loading' });
  const [plan, setPlan] = useState<RenderSlide[]>([]);
  const [error, setError] = useState<{ message: string; hint: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [titleDraft, setTitleDraft] = useState('');
  /**
   * 当前选中的页。
   *
   * 提到这一层是因为两处都要用它：左边的大纲面板选页，
   * 右边的预览区要在那一页上做拖拽编辑。各存一份会不同步 ——
   * 左边选第 3 页、右边却在第 1 页上拖图。
   */
  const [selectedPageId, setSelectedPageId] = useState<string | null>(null);

  /** 主色输入框的草稿值（失焦/点应用才落库） */
  const [accentDraft, setAccentDraft] = useState('');

  const deck = state.kind === 'ready' ? state.deck : null;

  /** 把最新 deck 写进 state，并同时重建渲染计划（预览就是计划本身） */
  const applyDeck = useCallback(
    async (next: SlideDeck) => {
      setState({ kind: 'ready', deck: next });
      try {
        const fresh = await slides.getPlan(next.id);
        setPlan(fresh);
      } catch {
        // 计划读不出来不影响编辑，预览区自己会显示空态；
        // 这里不再叠一层错误，否则用户改一个字就弹一次错。
        setPlan([]);
      }
    },
    [slides],
  );

  const load = useCallback(async () => {
    try {
      const found = await slides.get(deckId);
      if (!found) {
        setState({
          kind: 'error',
          message: '这份 PPT 已经不在了。',
          hint: '它可能刚被删除，或者在另一个窗口里被删了。返回列表重新选一份。',
        });
        return;
      }
      setState({ kind: 'ready', deck: found });
      if (found.title !== titleDraft) {
        setTitleDraft(found.title);
        titleDraftRef.current = found.title;
      }
      const freshPlan = await slides.getPlan(deckId);
      setPlan(freshPlan);
    } catch (err) {
      setState({
        kind: 'error',
        message: describeError(err),
        hint: '刷新页面重试；若提示存储不可用，检查是否在无痕模式或磁盘已满。',
      });
    }
    // titleDraft 故意不进依赖：它只是用来初始化输入框，变化不该触发重读
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [deckId, slides]);

  useEffect(() => {
    void load();
  }, [load]);

  /* ---------------- 标题保存：防抖 + 失焦双保险 ---------------- */

  const savedTitleRef = useRef('');
  const titleTimerRef = useRef<number | null>(null);
  // 输入框里最新的值。失焦保存读这个，而不是读 state：
  // blur 回调闭包里的 titleDraft 可能还是上一次渲染的旧值，
  // 那样会把「刚改的新标题」当成「没改」直接跳过。
  const titleDraftRef = useRef('');

  useEffect(() => {
    savedTitleRef.current = deck?.title ?? '';
  }, [deck?.title]);

  useEffect(
    () => () => {
      if (titleTimerRef.current !== null) window.clearTimeout(titleTimerRef.current);
    },
    [],
  );

  const commitTitle = useCallback(
    async (value: string) => {
      if (!deck) return;
      const trimmed = value.trim();
      // 空标题不提交：core 会保留原标题，界面也不该存一个空串进去
      if (trimmed === '' || trimmed === savedTitleRef.current) return;
      try {
        const next = await slides.updateTitle(deck.id, trimmed);
        savedTitleRef.current = next.title;
        // 存的是去掉首尾空白的版本，让输入框和存储一致（不然「已保存」和眼前文字对不上）
        if (next.title !== titleDraftRef.current) {
          titleDraftRef.current = next.title;
          setTitleDraft(next.title);
        }
        setState({ kind: 'ready', deck: next });
        onChanged();
      } catch (err) {
        setError({
          message: describeError(err),
          hint: hintFrom(err, '标题没有保存。可以再改一次；若一直失败，刷新页面后重试。'),
        });
      }
    },
    [deck, slides, onChanged],
  );

  const scheduleTitleSave = (value: string) => {
    setTitleDraft(value);
    titleDraftRef.current = value;
    if (titleTimerRef.current !== null) window.clearTimeout(titleTimerRef.current);
    titleTimerRef.current = window.setTimeout(() => {
      titleTimerRef.current = null;
      void commitTitle(value);
    }, 500);
  };

  const flushTitleSave = () => {
    if (titleTimerRef.current !== null) {
      window.clearTimeout(titleTimerRef.current);
      titleTimerRef.current = null;
    }
    void commitTitle(titleDraftRef.current);
  };

  /* ---------------- 定稿 ---------------- */

  const confirmDeck = async () => {
    if (!deck || busy) return;
    setBusy(true);
    setError(null);
    try {
      const next = await slides.confirm(deck.id);
      await applyDeck(next);
      onChanged();
    } catch (err) {
      setError({
        message: describeError(err),
        hint: hintFrom(err, '状态没有改。刷新页面后重试。'),
      });
    } finally {
      setBusy(false);
    }
  };

  if (state.kind === 'loading') return <LoadingState label="正在读取这份 PPT…" />;
  if (state.kind === 'error') {
    return (
      <ErrorState
        title="打不开这份 PPT"
        message={state.message}
        hint={state.hint}
        onRetry={() => void load()}
        retryLabel="重新读取"
      />
    );
  }

  const current = state.deck;

  /**
   * 主色草稿的对比度检查。
   *
   * 实时算而不是等保存：用户在输入框里打字时就能看到「这个颜色太浅」，
   * 而不是保存之后翻到预览才发现看不清。
   */
  const accentWarning = (() => {
    const normalized = normalizeHex(accentDraft);
    if (!normalized) return null;
    const check = checkAccent(normalized, resolveTheme(current.theme));
    return check.ok ? null : (check.warning ?? null);
  })();
  const bulletStats = deckBulletStats(current);
  const stale = editedAfterLastExport(current);
  const latest = lastExport(current);
  const noCitation = bulletStats.withoutCitation;
  const figures = figurePageCount(current);

  return (
    <div className="page page__stack sl-page sl-detail">
      <div className="sl-detail__topbar">
        <button type="button" className="btn btn--ghost btn--sm" onClick={onBack}>
          ← 返回 PPT 列表
        </button>
        <div className="page__row">
          <Badge tone={current.status === 'ready' ? 'ready' : 'neutral'}>
            {current.status === 'ready' ? '已定稿' : '大纲阶段'}
          </Badge>
          <span className="page__muted">共 {current.pages.length} 页大纲</span>
          <button
            type="button"
            className="btn btn--sm"
            disabled={busy || current.status === 'ready'}
            onClick={() => void confirmDeck()}
            title="只是标记状态，之后仍然可以继续编辑"
          >
            {current.status === 'ready' ? '已定稿' : '标记为已定稿'}
          </button>
        </div>
      </div>

      <div className="sl-detail__head">
        <div className="field sl-detail__title-field">
          <label className="field__label" htmlFor="sl-deck-title">
            PPT 标题
          </label>
          <input
            className="input sl-detail__title-input"
            id="sl-deck-title"
            type="text"
            value={titleDraft}
            disabled={busy}
            onChange={(event) => scheduleTitleSave(event.target.value)}
            onBlur={flushTitleSave}
            onKeyDown={(event) => {
              if (event.key === 'Enter') event.currentTarget.blur();
            }}
          />
          <div className="field__hint">
            改完自动保存（停手半秒就存，离开输入框也会存）。更新于 {formatTime(current.updatedAt)}
          </div>
        </div>
        <div className="sl-detail__numbers">
          <div className="sl-detail__number">
            <span className="sl-detail__number-value">{current.pages.length}</span>
            <span className="sl-detail__number-label">页大纲</span>
          </div>
          <div className="sl-detail__number">
            <span className="sl-detail__number-value">{bulletStats.bullets}</span>
            <span className="sl-detail__number-label">条要点</span>
          </div>
          <div className="sl-detail__number">
            <span className="sl-detail__number-value">{bulletStats.withCitation}</span>
            <span className="sl-detail__number-label">条带出处</span>
          </div>
          <div className="sl-detail__number">
            <span className="sl-detail__number-value">{figures}</span>
            <span className="sl-detail__number-label">页原文截图</span>
          </div>
          <div className="sl-detail__number">
            <span className="sl-detail__number-value">{plan.length}</span>
            <span className="sl-detail__number-label">页导出</span>
          </div>
        </div>
      </div>

      {noCitation > 0 ? (
        <Notice tone="warning" title={`${noCitation} 条要点没有出处`}>
          这些要点是生成时没在原文里找到对应位置（也可能是后来手工加的），
          导出的 PPT 里它们不会带角标，学生点不回原文。
          想要它们也能点，把这一条删掉、用「在页后加页」从原文那一页重新生成一条。
        </Notice>
      ) : null}

      {stale && latest ? (
        <Notice tone="warning" title="导出后又改过，当前文件不是最新的">
          最近一次导出是 {formatTime(latest.exportedAt)}，之后大纲又改过。要给学生的版本请重新导出。
        </Notice>
      ) : null}

      {error ? (
        <Notice tone="danger" title="这次操作没有完成">
          {error.message}
          <br />
          <strong>下一步：</strong>
          {error.hint}
        </Notice>
      ) : null}

      <section className="page__stack">
        <h3 className="page__section-title">大纲</h3>
        <p className="page__muted sl-detail__section-note">
          左边选页，右边改内容。每个字段失焦即保存。封面页固定在第一页，不能删除也不能移动。
          想放原文那一页的图，用左边的「插入原文页」把它截进来。
        </p>
        <SlideOutline
          deck={current}
          selectedPageId={selectedPageId}
          onSelectPage={setSelectedPageId}
          onDeck={(next) => {
            void applyDeck(next);
            onChanged();
          }}
        />
      </section>

      <section className="page__stack">
        <h3 className="page__section-title">预览</h3>
        <p className="page__muted sl-detail__section-note">
          这里按导出的同一份渲染计划画出来，页数就是导出后的页数。点角标看原文。
        </p>

        {/*
          换配色。

          放在预览正上方：换主题的效果只能看预览，放在这里才能边点边看。
          这个操作只改渲染取色，不动任何内容，所以随便点不会丢东西。
        */}
        <div className="field">
          <label className="field__label" htmlFor="sl-detail-theme">
            配色风格
          </label>
          <select
            id="sl-detail-theme"
            className="select"
            value={current.theme ?? DEFAULT_THEME_ID}
            onChange={(event) => {
              void (async () => {
                const next = await slides.setTheme(current.id, event.target.value);
                void applyDeck(next);
                onChanged();
              })();
            }}
          >
            {THEMES.map((t) => (
              <option key={t.id} value={t.id}>
                {t.label}
              </option>
            ))}
          </select>
          <div className="field__hint">
            {resolveTheme(current.theme).note}
            <br />
            换风格不会影响已经写好的内容，导出时按这里选的配色生成。
          </div>
        </div>

        {/*
          自定义主色。

          只改强调色（标题装饰线、角标），不动正文色 —— 用户改的是风格，
          不是让正文变成别的颜色。对比度不足时给警告但放行：
          有人可能就是做低对比设计，硬拦会让人恼火，而什么都不说又不负责。
        */}
        <div className="field">
          <label className="field__label" htmlFor="sl-detail-accent">
            自定义主色（可留空）
          </label>
          <div className="page__row">
            <input
              id="sl-detail-accent"
              className="input input--mono"
              style={{ width: 120 }}
              value={accentDraft}
              placeholder="如 1E5FAA"
              onChange={(e) => setAccentDraft(e.target.value)}
            />
            <input
              type="color"
              aria-label="选颜色"
              value={`#${current.accentColor ?? resolveTheme(current.theme).colors.accent}`}
              onChange={(e) => setAccentDraft(e.target.value)}
              style={{ width: 44, height: 32, padding: 0, border: 'none', background: 'none' }}
            />
            <button
              type="button"
              className="btn btn--ghost btn--sm"
              onClick={() => {
                void (async () => {
                  const next = await slides.setAccentColor(current.id, accentDraft || null);
                  void applyDeck(next);
                  onChanged();
                })();
              }}
            >
              应用
            </button>
            {current.accentColor ? (
              <button
                type="button"
                className="btn btn--ghost btn--sm"
                onClick={() => {
                  void (async () => {
                    setAccentDraft('');
                    const next = await slides.setAccentColor(current.id, null);
                    void applyDeck(next);
                    onChanged();
                  })();
                }}
              >
                恢复预设色
              </button>
            ) : null}
          </div>
          {accentWarning ? (
            <div className="field__error">
              {accentWarning.message}
              <br />
              {accentWarning.hint}
            </div>
          ) : (
            <div className="field__hint">
              留空用预设的强调色。当前生效：
              {current.accentColor ?? resolveTheme(current.theme).colors.accent}
            </div>
          )}
        </div>

        <SlidePreview deck={current} plan={plan} />

        {/*
          拖拽编辑。

          放在预览下面而不是嵌进预览里：编辑层需要自己量像素做换算，
          而预览那层要保持纯展示（它是「导出长什么样」的参照）。
          混在一起会让两件事互相干扰，也容易让「预览 = 导出」这条线变模糊。
        */}
        <h4 className="page__section-title">在页面上自由摆放</h4>
        <OverlayEditor
          deck={current}
          pageId={selectedPageId}
          slide={
            selectedPageId
              ? (plan.find((s) => s.pageNumber === indexOfPage(current, selectedPageId) + 1) ??
                null)
              : null
          }
          onDeck={(next) => {
            void applyDeck(next);
            onChanged();
          }}
        />
      </section>

      <SlideExport
        deck={current}
        onDeck={(next) => {
          void applyDeck(next);
          onChanged();
        }}
      />
    </div>
  );
}

/**
 * 页 id → 在大纲里的下标（从 0 开始）。
 *
 * 注意不能用它去索引渲染计划：计划里还夹着派生出来的「资料来源」页，
 * 而大纲里没有那一页。所以调用方要拿 index+1 去和 pageNumber 比对时，
 * 只对正文页成立 —— 这也是为什么编辑层只在有 pageId 时才出现
 * （资料来源页永远选不中）。
 */
function indexOfPage(deck: SlideDeck, pageId: string): number {
  return deck.pages.findIndex((p) => p.id === pageId);
}
