/**
 * 学习库首页 —— 「每次打开先看这里：今天的安排、各门课的进度、最近在练的题」。
 *
 * ## 为什么重写（2026-11-07 用户反馈）
 *
 * 用户对照「功能导览」里对这一页的描述，发现实际界面讲的是别的事情：
 * 导览说「今天的安排 / 各门课的进度 / 最近在练的题」，而界面给的是
 * 「这些卡片从哪来」的三步说明 —— 那是**新手引导**，不是每天要看的仪表盘。
 *
 * 三步说明属于「第一次使用时讲一遍」，所以它挪到了 `!hasSources` 的分支里
 * （新用户仍然看得到），有资料之后这一页改成真正的概览。
 *
 * ## 三块内容的来源（全部只读，不新增存储）
 *
 * | 区块 | 数据来源 |
 * | --- | --- |
 * | 今天的安排 | `todayOverview`：到期 / 可学 / 今天已做 / 正确率 |
 * | 学习地图 | `settings.sourceTrees`：每张地图的小节完成度（2026-12-17 替换掉「题组进度」） |
 * | 资料阅读 | `Source.readProgress`：读过 = 翻到过的最远页码（2026-11-13） |
 * | 最近在练的题 | `reviewLogs` 里最近几天做过、或答错的题 |
 *
 * ## 「题组进度」原来叫「资料进度」（2026-11-13 改名）
 *
 * 用户指出：「资料进度不符合实际情况，应更名为题组进度。
 * 资料进度应该根据资料阅读情况实现，需要做一个记忆系统。」
 *
 * 他说得对：那块每一行都是「10 道 · 已学 5 · 2 道到期」，
 * 全部来自**题目**。名字叫「资料进度」会让人以为在说读到第几页。
 * 改名之后新增了真正的「资料阅读」块，数据来自 `Source.readProgress`。
 */

import { useCallback, useEffect, useState } from 'react';
import type { ReviewService, TodayOverview } from '@/v2/core/review-service.ts';
import { masteryLabel } from '@/v2/core/srs.ts';
import type { SourceTreeMap } from '@/v2/core/source-tree-store.ts';
import { homeMapRows, type HomeMapRow } from './home-map-progress.ts';
import type { Card } from '@/v2/core/cards.ts';
import { recentDecksOf, type RecentDeck } from './recent-decks.ts';
import type { KnowledgeService } from '@/core/knowledge/service.ts';
import type { DeckService } from '@/core/questions/service.ts';
import type { SourceService } from '@/core/sources.ts';
import type { Source } from '@/core/model.ts';
import {
  hasReadProgress,
  readLabel,
  readRatio,
  sortByRecentRead,
} from '@/v2/core/read-progress.ts';
import type { CardLoader } from './cards-loader.ts';
import { buildSnapshot, type StudySnapshot } from './study-snapshot.ts';
import { IconCheck, IconUpload } from './icons.tsx';
import { HomeWidgets } from './HomeWidgets.tsx';
import { DEFAULT_WIDGETS, type HomeWidget } from './home-widgets.ts';
import { stateByCard, summarizeToday, wrongCardIds, type TodayPlan } from './today-plan.ts';
import type { Todo } from '@/core/model.ts';

export interface TodayPageProps {
  service: ReviewService;
  cardPool: readonly string[];
  hasSources: boolean;
  /** 是否已接入模型 */
  connected: boolean;
  /** 已接入的模型名 */
  modelName?: string | null;
  /** 打开「我的题组」 */
  onOpenDecks: () => void;
  /** 打开「我的题组」并展开指定题组 */
  onOpenDeck: (deckId: string) => void;
  /** 去「资料」页 */
  onOpenSources: () => void;
  /** 开始今日题组 */
  onStartReview: () => void;
  /** 打开学习地图（原「学习流」） */
  onOpenMap: () => void;
  /** 打开错题页 */
  onOpenWrongBook: () => void;
  /**
   * 首页各行的「点进去」（2026-11-13 深夜，用户要求）。
   *
   * 用户原话：「点击界面上的题组、错题或是资料能直接跳转到对应的
   * 题组、错题或是资料页面，不用再到对于功能栏打开」。
   *
   * 三个回调分开而不是合成一个，因为这三种行的去处**根本不是同一页**：
   *  - 「题组进度」行 → 学习地图并展开那份资料（它统计的是题目）
   *  - 「资料阅读」行 → 直接打开那份资料的阅读器（用户要看读到哪了）
   *  - 「错题」行 → 错题页并定位到那一题（不是只到页顶）
   *
   * 目标的推导在 `home-row-target.ts`，有单测钉着。
   */
  onOpenMapSource?: (sourceId: string) => void;
  /** 打开某份资料的阅读器（可带页码 —— 首页写着「到过第 N 页」就要真的到那页） */
  onOpenSourceAt?: (source: Source, page?: number) => void;
  /**
   * 学习地图表（2026-12-17）。
   *
   * 首页原来那块「题组进度」统计的是题目掌握度，用户要求删掉、换成
   * 学习地图的进度。地图存在 settings.sourceTrees，由 App 统一读出来传进来；
   * 已删资料的地图由 `homeMapRows` 按资料标题过滤掉。
   */
  trees?: SourceTreeMap;
  /** 打开错题页并定位到这一道题 */
  onOpenWrongCard?: (cardId: string) => void;
  /* ---- 装配学习地图需要的东西 ---- */
  loadCards: CardLoader;
  decks: DeckService;
  knowledge: KnowledgeService;
  sourceService: SourceService;
  /**
   * 右侧自定义小组件（2026-11-08）。
   *
   * 不传则用默认的一个「每日一句」—— 首页右侧不能空着。
   * 从 settings 读出来的原始配置由 home-widgets.ts 的 normalizeWidgets 规整。
   */
  widgets?: HomeWidget[];
  /** 每日一句的远程内容（失败已由上层回落到内置语料） */
  quote?: { text: string; author: string | null } | null;
  /** 未完成的待办，给 todo 小组件用 */
  todos?: Todo[];
  /** 打开待办页 */
  onOpenBoard?: () => void;
  /**
   * 打开「开始学习」页（2026-11-08）。
   *
   * 今日学习卡上的「开始学新题」走这里。为什么不是 onOpenDecks：
   * 题组库只列出题组、没有练习入口，用户点进去还得自己找路。
   */
  onOpenStudy?: () => void;
  /** 打开专注页（番茄钟小组件） */
  onStartFocus?: () => void;
  /** 打开设置页去编辑小组件 */
  onOpenSettings?: () => void;
}

/** 错题预览一项 */
interface WrongPreview {
  card: Card;
  wrongCount: number;
  lastWrongDay: string;
}

export function TodayPage(props: TodayPageProps) {
  const {
    service,
    cardPool,
    hasSources,
    connected,
    modelName,
    onOpenDecks,
    onOpenDeck,
    onOpenSources,
    onStartReview,
    onOpenMap,
    onOpenWrongBook,
    onOpenMapSource,
    onOpenSourceAt,
    onOpenWrongCard,
    loadCards,
    decks,
    knowledge,
    sourceService,
    trees = {},
    widgets = DEFAULT_WIDGETS,
    quote = null,
    todos = [],
    onOpenBoard,
    onOpenStudy,
    onStartFocus,
    onOpenSettings,
  } = props;

  const [overview, setOverview] = useState<TodayOverview | null>(null);
  const [snapshot, setSnapshot] = useState<StudySnapshot | null>(null);
  /**
   * 读过的那几份资料（2026-11-13）。
   *
   * 与 `snapshot.map` 完全不同：那个是按**题目**汇总的掌握度
   * （`10 道 · 已学 5`），挂在资料名下叫「资料进度」名不副实 ——
   * 用户指出「应更名为题组进度」。
   *
   * 这一份是真正的阅读进度，来自 `Source.readProgress`
   * （读过 = 翻到过的最远页码，口径由用户 2026-11-13 定）。
   */
  const [readRows, setReadRows] = useState<Source[]>([]);
  /** 现存资料的 id → 标题（首页学习地图那块用来滤掉已删资料的地图） */
  const [sourceTitles, setSourceTitles] = useState<ReadonlyMap<string, string>>(new Map());
  const [recentDecks, setRecentDecks] = useState<RecentDeck[]>([]);
  const [wrongPreview, setWrongPreview] = useState<WrongPreview[]>([]);
  /** 今日学习卡汇总（到期/薄弱分开）。null 表示还没算出来 */
  const [todayPlan, setTodayPlan] = useState<TodayPlan | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const today = new Date().toISOString().slice(0, 10);

      const [o, sources] = await Promise.all([service.todayOverview(cardPool), sourceService.list()]);
      setOverview(o);

      const titleById = new Map(sources.map((s) => [s.id, s.title]));
      setSourceTitles(titleById);

      const [snap, logs, wrongRows, deckList] = await Promise.all([
        buildSnapshot({
          loadCards,
          decks,
          knowledge,
          reviewService: service,
          sourceTitleOf: (id) => titleById.get(id) ?? null,
          today,
        }),
        service.listLogs(),
        service.wrongCardsDetailed(),
        decks.list(),
      ]);

      setSnapshot(snap);
      /* 阅读进度（2026-11-13）：直接来自资料本身，不需要额外查询 */
      setReadRows(sources.filter((s) => hasReadProgress(s.readProgress)));

      /*
       * 今日学习卡（2026-11-08）。
       *
       * 把到期 / 薄弱 / 没学过分开计数，给右侧「今日学习」小组件用。
       * 与首页左侧「今天的安排」同源（都基于 cardPool + reviewRecords），
       * 所以两处数字不会打架 —— 之前踩过「顶部 16 张、分布加起来 10 张」。
       */
      const records = await service.listRecords();
      const stByCard = stateByCard(records);
      const wrongSet = wrongCardIds(records);
      setTodayPlan(
        summarizeToday(
          cardPool.map((id) => ({
            cardId: id,
            state: stByCard.get(id) ?? null,
            hadWrong: wrongSet.has(id),
          })),
          today,
        ),
      );

      /*
       * 错题数按题组统计：错题明细里每条都有 cardId，
       * 而卡片上有 deckId —— 一次遍历就够，不必再查库。
       */
      const wrongByDeck = new Map<string, number>();
      for (const w of wrongRows) {
        const card = snap.cardById.get(w.cardId);
        if (!card) continue;
        wrongByDeck.set(card.deckId, (wrongByDeck.get(card.deckId) ?? 0) + 1);
      }
      setRecentDecks(recentDecksOf(logs, snap.cardById, deckList, wrongByDeck));
      setWrongPreview(
        wrongRows
          .map((w) => {
            const card = snap.cardById.get(w.cardId);
            return card
              ? { card, wrongCount: w.wrongCount, lastWrongDay: w.lastWrongDay }
              : null;
          })
          .filter((x): x is WrongPreview => x !== null)
          .slice(0, 5),
      );
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : '读不出复习进度');
    }
  }, [service, cardPool, loadCards, decks, knowledge, sourceService]);

  useEffect(() => {
    void load();
  }, [load]);

  /* ==================== 首次使用：欢迎引导 ==================== */
  if (!hasSources) {
    return (
      <div className="welcome">
        <div className="welcome__eyebrow">开始使用</div>
        <h1 className="welcome__title">欢迎使用 Open Learner</h1>
        <p className="welcome__lead">
          把老师的课件变成题，每道题都点得回原页；做完一轮，看得见自己变熟。
        </p>
        <p className="welcome__sub">开源免费，资料存在你电脑上；模型自己选，按用量付费。</p>

        <div className={`welcome__conn${connected ? ' welcome__conn--on' : ''}`}>
          <span className="welcome__conn-icon" aria-hidden="true">
            <IconCheck size={14} />
          </span>
          {connected ? <>已连接：{modelName ?? '模型'}</> : <>还没接入模型 —— 去「设置」里添加一个就能开始出题</>}
        </div>

        <ol className="welcome__steps">
          <li className="wstep">
            <span className="wstep__n">2</span>
            <div className="wstep__body">
              <div className="wstep__title">添加一份资料：讲义、课件或笔记</div>
              <p className="wstep__desc">
                PDF、Word、PowerPoint、Markdown、保存下来的网页文件（.html）或文本都可以。
                原文件会保留，添加后就能用它出题。
              </p>
              <button type="button" className="btn-fill btn-fill--sm" onClick={onOpenSources}>
                <IconUpload size={15} />
                添加资料
              </button>
            </div>
          </li>

          <li className="wstep">
            <span className="wstep__n">3</span>
            <div className="wstep__body">
              <div className="wstep__title">用资料出一组题</div>
              <p className="wstep__desc">
                在「我的题组」里点「新建题组」，AI 读原文后出题，每道题都标出出处。
              </p>
            </div>
          </li>
        </ol>

        <div className="welcome__foot">
          <span className="welcome__foot-note">
            这个库还是空的。按上面的顺序走一遍，之后每次打开都会直接看到今天该复习什么。
          </span>
        </div>
      </div>
    );
  }

  if (error) {
    return (
      <div className="today-grid">
        <div>
          <h1 className="today__h1">今日</h1>
          <p className="today__lead today__lead--bad">{error}</p>
          <button type="button" className="btn-ghost" onClick={() => void load()}>
            重试
          </button>
        </div>
      </div>
    );
  }

  if (!overview) {
    return (
      <div className="today-grid">
        <div>
          <h1 className="today__h1">今日</h1>
          <p className="today__lead">正在读取…</p>
        </div>
      </div>
    );
  }

  return (
    <div className="today-grid">
      <div className="today-main">
        <h1 className="today__h1">
          今日
          <span className="today__date">{new Date().toLocaleDateString('zh-CN')}</span>
        </h1>

        {/* ==================== 一、今天的安排 ==================== */}
        <section className="dash-section">
          <h2 className="dash-h2">今天的安排</h2>

          <div className="today__mastery">
            <MasteryBar value={overview.avgMastery} />
            <span className="today__mastery-label">
              {masteryLabel(overview.avgMastery)} · 已学 {overview.learnedCards}/{overview.totalCards}
            </span>
          </div>

          <div className="today__next">
            {overview.dueCount > 0 ? (
              <>
                <div className="today__next-title">有 {overview.dueCount} 张卡片到期待复习</div>
                <div className="today__next-hint">按遗忘曲线排的，逾期越久越靠前</div>
              </>
            ) : overview.freshCount > 0 ? (
              <>
                <div className="today__next-title">今天没有到期的，还有 {overview.freshCount} 张新卡没学过</div>
                <div className="today__next-hint">在「我的题组」里挑一组开始</div>
              </>
            ) : (
              <>
                <div className="today__next-title">今天的任务都完成了</div>
                <div className="today__next-hint">休息一下，明天再来</div>
              </>
            )}
            {/*
              主操作按钮（2026-11-08 补回）。
              右侧那张「下一步」卡片已经换成用户自定义小组件，
              如果这里不补按钮，「开始复习」这个主入口就没有了 ——
              那是把功能做没了，比重复显示更糟。
            */}
            {overview.dueCount > 0 ? (
              <button type="button" className="btn-fill today__next-go" onClick={onStartReview}>
                开始复习
                <span className="btn-fill__arrow" aria-hidden="true">
                  →
                </span>
              </button>
            ) : overview.freshCount > 0 ? (
              <button type="button" className="btn-fill today__next-go" onClick={onOpenDecks}>
                挑一组开始
                <span className="btn-fill__arrow" aria-hidden="true">
                  →
                </span>
              </button>
            ) : null}
          </div>

          <div className="today__stats">
            <Stat label="今天已复习" value={`${overview.doneToday}`} unit="张" />
            <Stat
              label="今天的正确率"
              value={overview.accuracyToday === null ? '—' : `${Math.round(overview.accuracyToday * 100)}`}
              unit={overview.accuracyToday === null ? '' : '%'}
            />
            <Stat label="到期" value={`${overview.dueCount}`} unit="张" />
            <Stat label="没学过" value={`${overview.freshCount}`} unit="张" />
          </div>
        </section>

        {/* ==================== 二、学习地图进度 ==================== */}
        {/*
          2026-12-17 用户截图了这块「题组进度」，要求：
          「这块区域内容需要删掉，用学习地图来替代，显示学习地图的进度，
           同时被删除的地图/题组不能显示在主页。」
          原来那块统计的是题目掌握度，资料被删后还会露出裸的 source_xxx；
          现在按 settings.sourceTrees 算每张地图的小节完成度，已删资料的地图不显示。
        */}
        <section className="dash-section">
          <h2 className="dash-h2">
            学习地图
            <button type="button" className="dash-more" onClick={onOpenMap}>
              全部地图 →
            </button>
          </h2>
          <MapProgress
            trees={trees}
            sourceTitles={sourceTitles}
            onOpenMap={onOpenMap}
            {...(onOpenMapSource ? { onOpenMapSource } : {})}
          />
        </section>

        {/* ==================== 二·B、阅读进度（真正的那个） ==================== */}
        <section className="dash-section">
          <h2 className="dash-h2">
            资料阅读
            <button type="button" className="dash-more" onClick={onOpenSources}>
              资料库 →
            </button>
          </h2>
          {readRows.length === 0 ? (
            <p className="dash-empty">
              还没有读过资料。打开一份原文看过，这里就会记住你读到哪。
            </p>
          ) : (
            <ul className="dash-sources">
              {sortByRecentRead(readRows)
                .slice(0, 4)
                .map((s) => {
                  /*
                   * 每行可点 → **直接打开这份资料的阅读器**（2026-11-13 深夜）。
                   *
                   * 用户要求「点了直接跳到对应的地方，不用再从功能栏打开」。
                   * 这一块一行代表「这份资料我读到哪了」，所以最直接的落点
                   * 就是阅读器本身 —— 中间再插一页「资料库」等于没做到。
                   *
                   * 带 lastPage：首页写着「到过第 10/36 页」，
                   * 点进去停在第 1 页会让那个数字变成假的。
                   * 不带时阅读器仍会按 readProgress 恢复（跨会话记忆）。
                   */
                  const lastPage = s.readProgress?.lastPage;
                  const body = (
                    <>
                      <div className="dash-source__line">
                        <span className="dash-source__title">{s.title}</span>
                        <span className="dash-source__pct">
                          {readLabel(s.readProgress, s.pageCount)}
                        </span>
                      </div>
                      <div className="dash-source__bar" aria-hidden="true">
                        <span
                          style={{ width: `${Math.round(readRatio(s.readProgress, s.pageCount) * 100)}%` }}
                        />
                      </div>
                    </>
                  );
                  return (
                    <li key={s.id} className="dash-source">
                      {onOpenSourceAt ? (
                        <button
                          type="button"
                          className="dash-source__link"
                          onClick={() => onOpenSourceAt(s, lastPage)}
                          title={`接着读「${s.title}」`}
                        >
                          {body}
                        </button>
                      ) : (
                        <div className="dash-source__static">{body}</div>
                      )}
                    </li>
                  );
                })}
            </ul>
          )}
        </section>

        {/* ==================== 三、最近在练的题组（未完成） ==================== */}
        <section className="dash-section">
          <h2 className="dash-h2">
            最近在练的题组
            <button type="button" className="dash-more" onClick={onOpenDecks}>
              我的题组 →
            </button>
          </h2>
          {recentDecks.length === 0 ? (
            <p className="dash-empty">
              这个库还没练过题。
              <button type="button" className="btn-text" onClick={onOpenDecks}>
                去挑一组开始
              </button>
            </p>
          ) : (
            <ul className="dash-decks">
              {recentDecks.map((d) => (
                <li key={d.deckId}>
                  <button
                    type="button"
                    className="dash-deck"
                    /*
                     * 跳到「我的题组」并展开这一组。
                     * 不直接开始做题：从首页点一下就在没看题的情况下
                     * 掉进做题界面，用户会失去「我在哪」的感觉；
                     * 展开题组能看到题目列表与进度，再决定做不做。
                     */
                    onClick={() => onOpenDeck(d.deckId)}
                  >
                    <span className="dash-deck__title">{d.title}</span>
                    <span className="dash-deck__bar" aria-hidden="true">
                      <span style={{ width: `${Math.round(d.ratio * 100)}%` }} />
                    </span>
                    <span className="dash-deck__meta">
                      练过 {d.done}/{d.total}
                      {d.wrong > 0 ? ` · ${d.wrong} 道错着` : ''}
                    </span>
                    <span className="dash-deck__go" aria-hidden="true">
                      →
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>

        {/* ==================== 四、错题（可跳转） ==================== */}
        <section className="dash-section">
          <h2 className="dash-h2">
            错题
            <button type="button" className="dash-more" onClick={onOpenWrongBook}>
              全部错题 →
            </button>
          </h2>
          {wrongPreview.length === 0 ? (
            <p className="dash-empty">
              现在没有错题。做错的题会自动进来，重做答对之后就会从这里消失。
            </p>
          ) : (
            <ul className="dash-recent">
              {wrongPreview.map((w) => (
                <li key={w.card.id}>
                  {/*
                    每行定位到**那一题**（2026-11-13 深夜）。
                    原来是五行都跳错题页顶部 —— 用户点了看不出自己点的是哪道，
                    等于只做到「跳到这个功能」，没做到用户要的
                    「跳到对应的那一个」。
                  */}
                  <button
                    type="button"
                    className="dash-recent__row"
                    onClick={() =>
                      onOpenWrongCard
                        ? onOpenWrongCard(w.card.id)
                        : onOpenWrongBook()
                    }
                    title="去错题页看这一道"
                  >
                    <span className="dash-recent__dot dash-recent__dot--wrong" aria-hidden="true" />
                    <span className="dash-recent__prompt">{w.card.prompt}</span>
                    <span className="dash-recent__day">{w.lastWrongDay}</span>
                    <span className="dash-recent__tag">错 {w.wrongCount} 次</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>

      {/*
        ==================== 右侧：自定义小组件（2026-11-08 改） ====================

        原来这里是一张固定的「下一步」纸卡：显示「N 张没学过」+
        「去我的题组挑一组开始练」。而左侧主区**已经在说同一件事**
        （「今天没有到期的，还有 N 张新卡没学过」/「在『我的题组』里挑一组开始」）
        —— 同一屏两组数字重复。

        现在换成用户自定义的小组件：座右铭 / 每日一句 / 待办 / 番茄钟。
        默认放一个「每日一句」（用户要求「默认放一个每日鸡汤」）。

        ## 但「下一步」这个信息没有丢

        复习/练题的主入口还在 —— 左侧「今天的安排」区块本来就有
        到期数与「我的题组」入口，数字也来自同一个 overview。
        这里不再重复一遍，避免同一屏说两遍。
      */}
      <div className="today-stack">
        <HomeWidgets
          widgets={widgets}
          todos={todos}
          plan={todayPlan}
          quote={quote}
          onOpenTodos={onOpenBoard}
          onStartFocus={onStartFocus}
          onStartReview={onStartReview}
          onDrillWeak={onOpenWrongBook}
          /*
            「开始学新题」应该去**开始学习页**，不是题组库（2026-11-08 修）。

            用户反馈：点这个按钮跳到了「我的题组」，而那一页只是
            列出/预览题组，**没有练习入口** —— 还得自己再找路。

            正确落点是「开始学习」（StudyPage）：那里是
            「今日题组 / 自由练习 / 错题巩固」三种模式的入口。
            用户要求「直接跳转到开始学习界面」，就是这个意思。
          */
          onLearnNew={onOpenStudy}
          onOpenSettings={onOpenSettings}
        />

        {snapshot && snapshot.wrongIds.size > 0 ? (
          <button type="button" className="paper-side" onClick={onOpenWrongBook}>
            <span className="paper-side__n">{snapshot.wrongIds.size}</span>
            <span className="paper-side__label">道错题待巩固 →</span>
          </button>
        ) : null}
      </div>
    </div>
  );
}

/**
 * 学习地图进度：每行一张地图，显示小节完成度（2026-12-17）。
 *
 * 用户要求把「题组进度」那块换成学习地图的进度。一行 = 一张地图，
 * 点击 → 打开那张地图（`onOpenMapSource`）；地图已删 → `trees` 里就没有它；
 * 资料已删 → `homeMapRows` 按资料标题过滤掉，既不显示也不露裸 id。
 */
function MapProgress({
  trees,
  sourceTitles,
  onOpenMap,
  onOpenMapSource,
}: {
  trees: SourceTreeMap;
  sourceTitles: ReadonlyMap<string, string>;
  onOpenMap: () => void;
  onOpenMapSource?: (sourceId: string) => void;
}) {
  const { rows, rest } = homeMapRows({ trees, sourceTitles });

  if (rows.length === 0) {
    return (
      <p className="dash-empty">
        还没有学习地图。
        <button type="button" className="btn-text" onClick={onOpenMap}>
          去学习地图建一张
        </button>
      </p>
    );
  }

  const rowBody = (r: HomeMapRow) => (
    <>
      <div className="dash-source__line">
        <span className="dash-source__title">{r.title}</span>
        <span
          className={`dash-source__pct${r.sectionsDone === 0 ? ' dash-source__pct--zero' : ''}`}
        >
          {Math.round(r.ratio * 100)}%
        </span>
      </div>
      <div className="dash-source__bar" aria-hidden="true">
        <span style={{ width: `${Math.round(r.ratio * 100)}%` }} />
      </div>
      <div className="dash-source__meta">
        已完成 {r.sectionsDone} / {r.sections} 小节 · {r.chapters} 章
      </div>
    </>
  );

  return (
    <>
      <ul className="dash-sources">
        {rows.map((r) => (
          <li key={r.sourceId} className="dash-source">
            {onOpenMapSource ? (
              <button
                type="button"
                className="dash-source__link"
                onClick={() => onOpenMapSource(r.sourceId)}
                title={`打开「${r.title}」的学习地图`}
              >
                {rowBody(r)}
              </button>
            ) : (
              <div className="dash-source__static">{rowBody(r)}</div>
            )}
          </li>
        ))}
      </ul>

      {rest > 0 ? (
        <button type="button" className="btn-text dash-more-bottom" onClick={onOpenMap}>
          还有 {rest} 张地图 · 看全部
        </button>
      ) : null}
    </>
  );
}

function Stat({ label, value, unit }: { label: string; value: string; unit?: string }) {
  return (
    <div className="today__stat">
      <div className="today__stat-value">
        {value}
        {unit ? <span className="today__stat-unit">{unit}</span> : null}
      </div>
      <div className="today__stat-label">{label}</div>
    </div>
  );
}

function MasteryBar({ value }: { value: number }) {
  const filled = Math.round(value * 5);

  if (value === 0) {
    return (
      <div className="mastery">
        <div className="mastery__empty" />
        <span className="mastery__pct mastery__pct--zero">未开始</span>
      </div>
    );
  }

  const segs = [0, 1, 2, 3, 4].map((i) => {
    if (i >= filled) return 'unlearned';
    if (value >= 0.85) return 'mastered';
    if (value >= 0.6) return 'familiar';
    return 'learning';
  });

  return (
    <div className="mastery">
      <span className="mastery__bar">
        {segs.map((s, i) => (
          <span key={i} className={`mastery__seg mastery__seg--${s}`} />
        ))}
      </span>
      <span className="mastery__pct">{Math.round(value * 100)}%</span>
    </div>
  );
}
