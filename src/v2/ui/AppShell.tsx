import { useEffect, useState, type ReactNode } from 'react';
import { LibraryLocationRow } from './LibraryLocationRow.tsx';
import { GlobalSearchBox } from './GlobalSearchBox.tsx';
import type { Source, SourceSegment } from '@/core/model.ts';
import type { ReaderTarget } from './ReaderPage.tsx';
import {
  GROUPS,
  pagesInGroup,
  pageById,
  SETTINGS_ITEM,
  TRASH_ITEM,
  FOOT_ITEMS,
  type PageId,
  type NavGroup,
} from './pages.ts';
import { IconChevron, IconDot, IconMail } from './icons.tsx';
import type { AccentId } from './accent-theme.ts';

/**
 * 应用外壳：侧栏 + 顶栏 + 内容区。
 *
 * 按你提供的真实截图还原（4 张：学习库欢迎页 / 资料 / 任务 / 学习笔记 / 创建题组）。
 *
 * ## 与先前版本的差异
 *
 * 先前我做的是「扁平 7 项 + unicode 图标」，与真实界面差得远。
 * 现在改成截图里的结构：
 *  - 顶部单行「开始学习」+ 进度 chip
 *  - 三组可折叠：每天 / 阶段性 / 课程准备与管理
 *  - 底部：语言切换（中文/EN）+ 功能导览 + 设置
 *  - 顶栏右侧：「工作库: openleaner」+「● 已连接」+ 信封图标
 */

export interface AppShellProps {
  current: PageId;
  /**
   * 主题色 id（2026-12-06）。
   *
   * 外壳只负责把它写到 `.app` 的 `data-accent` 上 —— 真正换色的是
   * `tokens.css` 里的 `[data-accent='…']` 块。不传就是 tokens.css 的默认
   * （墨绿），所以这个属性是可选的：测试/独立渲染外壳时不必造一个主题。
   */
  accent?: AccentId;
  onNavigate: (id: PageId) => void;
  counts?: Partial<Record<PageId, number>>;
  /** 复习进度，显示在「开始学习」后面，如 3/12 */
  reviewProgress?: { done: number; total: number } | null;
  /** 模型连接状态 */
  connected?: boolean;
  /** 当前工作库名 */
  libraryName?: string;
  /**
   * 去设置页管理学习库（2026-11-11）。
   *
   * 顶栏「工作库」面板里的「在设置里管理」用它跳转。
   * 不传就不显示那个入口（不摆假按钮）。
   */
  onOpenSettings?: () => void;
  /**
   * 回收站里「快被彻底删除」的项数（2026-11-08）。
   *
   * 显示成角标。为什么需要：用户不一定会主动点开回收站，
   * 角标是唯一能让他注意到「有东西明天就要没了」的地方。
   * 0 或不传就不显示角标。
   */
  trashBadge?: number;
  /**
   * 左上角返回（2026-11-09）。
   *
   * 需求原话：「需要一个返回按钮放在软件左上角，从错题库或是知识点
   * 跳转到资料内时，不能返回回去。频繁的跳转很麻烦，同时也不好
   * 定位原先的位置。」
   *
   * `canGoBack` 为假时不渲染 —— 不做点了没反应的箭头。
   */
  onBack?: () => void;
  canGoBack?: boolean;
  /** 返回目标页名，用于 title（如「返回错题与待巩固」） */
  backToLabel?: string | null;
  /**
   * 有一个**进行中的任务**还留在下面（2026-11-13 下午）。
   *
   * 页面保活之后，用户跳去看原文/首页时那一轮并没有丢，但他**看不见**它 ——
   * 如果没有任何入口，他就只能靠侧栏猜「刚才是在做题还是考试」。
   * 这个 prop 让侧栏顶部直接给一行「继续：做题（第 3 题）」。
   *
   * 不传 = 没有进行中的任务 = 不渲染（项目一贯：不摆点了没反应的按钮）。
   */
  resumeTask?: { page: PageId; label: string; detail?: string | null } | null;
  /** 点「继续」回到那个任务 */
  onResumeTask?: () => void;
  /**
   * 顶栏全局搜索（2026-11-20）。
   *
   * 交付文档把它列为建议的下一项：`sourceService.search()` 只收单个
   * sourceId，只能在某一本书里搜；真实场景是「我记得在哪本书看过这个概念」。
   *
   * 把「怎么读数据」和「点了跳哪」当 props 传进来，而不是在外壳里
   * import 服务：外壳只负责摆位置，搜索怎么实现由 App 层决定 ——
   * 与 `onOpenSettings` / `onResumeTask` 是同一套做法。
   *
   * **不传就不渲染搜索框**（项目一贯：不摆假控件）。
   */
  search?: {
    /** 读索引（一次取回全部段落，见 GlobalSearchBox 里对性能的说明） */
    loadIndex: () => Promise<{
      sources: readonly Source[];
      segments: readonly SourceSegment[];
    }>;
    /** 点某条结果：跳到那句话 */
    onOpenHit: (target: ReaderTarget) => void;
  };
  children: ReactNode;
}

export function AppShell({
  current,
  accent,
  onNavigate,
  counts,
  reviewProgress,
  connected = false,
  libraryName = 'openleaner',
  onOpenSettings,
  trashBadge = 0,
  onBack,
  canGoBack = false,
  backToLabel,
  resumeTask,
  onResumeTask,
  search,
  children,
}: AppShellProps) {
  const [drawerOpen, setDrawerOpen] = useState(false);
  /** 顶栏「工作库」面板是否展开（2026-11-11） */
  const [libOpen, setLibOpen] = useState(false);
  /**
   * 分组折叠状态。
   *
   * 默认「每天」展开，其余收起 —— 照截图：
   * 截图里「阶段性」「课程准备与管理」都是收起状态（显示 chevron 指向右），
   * 只有「每天」展开列出 8 项。
   */
  const [open, setOpen] = useState<Record<NavGroup, boolean>>({
    daily: true,
    staged: false,
    prep: false,
  });

  const page = pageById(current);

  /**
   * 侧栏该高亮哪一项。
   *
   * ## 为什么需要这一层映射（2026-11-22 下午）
   *
   * 学习地图拆成两级后，二级页是独立的 PageId（`mapTree`），
   * 但它**不是侧栏里的一项** —— 侧栏只有「学习地图」（`flow`）。
   *
   * 直接拿 `current === p.id` 比，到了二级页就一个都不亮，
   * 用户会以为自己"离开学习地图了"（而其实还在里面，只是下一层）。
   *
   * 这条是由 CDP 断言抓到的：二级页上 `.nav-item` 的 class 只有
   * `nav-item`，没有 `nav-item--on`。
   */
  const navCurrent: PageId = current === 'mapTree' ? 'flow' : current;

  useEffect(() => {
    setDrawerOpen(false);
  }, [current]);

  useEffect(() => {
    if (!drawerOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setDrawerOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [drawerOpen]);

  const toggle = (g: NavGroup) => setOpen((s) => ({ ...s, [g]: !s[g] }));

  return (
    <div className="app" data-accent={accent}>
      {drawerOpen ? (
        <button
          type="button"
          className="scrim"
          aria-label="关闭菜单"
          onClick={() => setDrawerOpen(false)}
        />
      ) : null}

      <aside className={`sidebar${drawerOpen ? ' sidebar--open' : ''}`} aria-label="主导航">
        {/* 品牌 */}
        <div className="brand">
          <div className="brand__mark" aria-hidden="true">
            <BrandGlyph />
          </div>
          <div className="brand__text">
            <div className="brand__name">Open Learner</div>
            <div className="brand__tag">每道题都点得回原页</div>
          </div>
        </div>

        {/* 开始学习（顶部单行） */}
        <button
          type="button"
          className={`nav-item nav-item--back${
            current === 'study' || current === 'review' ? ' nav-item--on' : ''
          }`}
          onClick={() => onNavigate('study')}
          title="选一件事开始：学知识、做题、复习或刷错题"
        >
          <span className="nav-item__icon" aria-hidden="true">
            <BackGlyph />
          </span>
          <span className="nav-item__label">开始学习</span>
          {reviewProgress ? (
            <span className="nav-item__chip">
              {reviewProgress.done}/{reviewProgress.total}
            </span>
          ) : null}
        </button>

        {/*
          「继续：做题」（2026-11-13 下午）。
          页面保活之后，用户跳走时那一轮还在下面活着，但他看不见 ——
          没有这个入口，他只能自己记住「刚才是在做题还是考试」。
          只在真有进行中的任务时渲染（不摆假按钮）。
        */}
        {resumeTask && onResumeTask ? (
          <button
            type="button"
            className="nav-item nav-item--resume"
            onClick={onResumeTask}
            title={`回到没做完的${resumeTask.label}，进度还在`}
          >
            <span className="nav-item__icon" aria-hidden="true">
              <BackGlyph />
            </span>
            <span className="nav-item__label">继续：{resumeTask.label}</span>
            {/*
              进度细节（2026-11-13 傍晚）。用户原话是这个功能的意义所在：
              「做这个跳页功能是为了知道某些任务的进度，例如文档解析，出题功能」。
              所以有进度就摆出来（「3/12 页」），没有就不编 —— 用一个静态的
              「未完成」反而什么都不说。
            */}
            <span className="nav-item__chip">
              {resumeTask.detail ?? '未完成'}
            </span>
          </button>
        ) : null}

        <nav className="side-nav">
          {GROUPS.map((g) => {
            const items = pagesInGroup(g.id);
            if (items.length === 0) return null;
            const isOpen = open[g.id];

            return (
              <div key={g.id} className="nav-section">
                {/* 分组标题可点折叠 */}
                <button
                  type="button"
                  className="nav-group"
                  onClick={() => toggle(g.id)}
                  aria-expanded={isOpen}
                >
                  <span className="nav-group__label">{g.label}</span>
                  <span
                    className={`nav-group__chev${isOpen ? ' nav-group__chev--open' : ''}`}
                    aria-hidden="true"
                  >
                    <IconChevron size={14} />
                  </span>
                </button>

                {isOpen ? (
                  <div className="nav-items">
                    {items.map((p) => {
                      const Icon = p.icon;
                      return (
                        <button
                          key={p.id}
                          type="button"
                          className={`nav-item${navCurrent === p.id ? ' nav-item--on' : ''}`}
                          onClick={() => onNavigate(p.id)}
                          title={p.purpose}
                          aria-current={navCurrent === p.id ? 'page' : undefined}
                        >
                          <span className="nav-item__icon" aria-hidden="true">
                            <Icon size={18} />
                          </span>
                          <span className="nav-item__label">{p.label}</span>
                          {/*
                            计数徽章只在有数据时显示。
                            截图里只有「资料」「待办」挂着 0，
                            那是它们的「条目数」语义（0 份资料 = 空库，有意义）；
                            其余页面没有计数概念，挂个 0 只是噪音。
                          */}
                          {counts?.[p.id] !== undefined ? (
                            <span
                              className={`nav-item__count${
                                counts[p.id] === 0 ? ' nav-item__count--zero' : ''
                              }`}
                            >
                              {counts[p.id]}
                            </span>
                          ) : null}
                        </button>
                      );
                    })}
                  </div>
                ) : null}
              </div>
            );
          })}
        </nav>

        {/* 底部：功能导览 + 设置 */}
        <div className="sidebar__foot">
          {FOOT_ITEMS.map((f) => {
            const Icon = f.icon;
            return (
              <button
                key={f.id}
                type="button"
                className="nav-item"
                onClick={() => onNavigate(f.id)}
                title="功能导览与快捷键"
              >
                <span className="nav-item__icon" aria-hidden="true">
                  <Icon size={18} />
                </span>
                <span className="nav-item__label">{f.label}</span>
              </button>
            );
          })}

          {/*
            回收站入口（2026-11-08）。
            放底部固定区而不是分组里：它不是日常学习流程的一环，
            而是「误删后回来找」的兜底，和设置同类。

            有快过期的东西时显示一个数字角标 —— 用户不一定会主动点进来，
            角标是唯一能提醒到他的地方（启动时的弹窗见 App.tsx）。
          */}
          <button
            type="button"
            className={`nav-item${navCurrent === TRASH_ITEM.id ? ' nav-item--on' : ''}`}
            onClick={() => onNavigate(TRASH_ITEM.id)}
            title="删掉的东西先放这里，30 天后彻底删除"
          >
            <span className="nav-item__icon" aria-hidden="true">
              <TRASH_ITEM.icon size={18} />
            </span>
            <span className="nav-item__label">{TRASH_ITEM.label}</span>
            {trashBadge > 0 ? (
              <span className="nav-item__badge" aria-label={`${trashBadge} 项即将被彻底删除`}>
                {trashBadge}
              </span>
            ) : null}
          </button>

          <button
            type="button"
            className={`nav-item${navCurrent === SETTINGS_ITEM.id ? ' nav-item--on' : ''}`}
            onClick={() => onNavigate(SETTINGS_ITEM.id)}
            title="接入模型、选择主题、导出备份"
          >
            <span className="nav-item__icon" aria-hidden="true">
              <SETTINGS_ITEM.icon size={18} />
            </span>
            <span className="nav-item__label">{SETTINGS_ITEM.label}</span>
          </button>
        </div>
      </aside>

      <main className="main">
        <header className="topbar">
          {/*
            左上角返回（2026-11-09）。
            只在真能返回时渲染 —— 不能退时画一个灰箭头，
            用户点了没反应，比不画更糟（项目一贯的「不做假开关」）。
          */}
          {onBack && canGoBack ? (
            <button
              type="button"
              className="topbar__back"
              onClick={onBack}
              title={backToLabel ? `返回${backToLabel}` : '返回上一页'}
              aria-label={backToLabel ? `返回${backToLabel}` : '返回上一页'}
            >
              <span aria-hidden="true">←</span>
            </button>
          ) : null}
          <button
            type="button"
            className="sidebar-toggle"
            onClick={() => setDrawerOpen((v) => !v)}
            aria-label="打开菜单"
            aria-expanded={drawerOpen}
          >
            ☰
          </button>
          {/* 面包屑：品牌 › 页名。只用一个 ›，多一个是多余的 */}
          <span className="topbar__crumb">
            Open Learner <span className="topbar__crumb-sep">›</span>
          </span>
          <span className="topbar__title">{page.title}</span>

          {/*
            顶栏全局搜索（2026-11-20）。
            放在标题与右侧状态区之间的空档 —— 这是顶栏唯一有横向余量的位置。
            不传 search 就不渲染（不摆假控件）。
          */}
          {search ? (
            <GlobalSearchBox
              loadIndex={search.loadIndex}
              onOpenHit={search.onOpenHit}
            />
          ) : null}

          <span className="topbar__spacer" />

          {/* 右侧状态区：工作库 + 连接状态 + 信封 */}
          {/*
            工作库可点击（2026-11-11 用户要求）。
            原话：「软件右上角这个工作库按钮应该可以点击，点击后可以
            自由切换学习库或是更改库的路径」。

            点击展开一个小面板：显示库存在哪、能在资源管理器里打开、
            以及跳去设置改位置。不做「就地切换库」—— 切换库要重启
            （IndexedDB 在启动时绑定），在顶栏里假装能切只会误导。
          */}
          <span className="topbar__lib-wrap">
            <button
              type="button"
              className={`topbar__lib${libOpen ? ' topbar__lib--open' : ''}`}
              onClick={() => setLibOpen((v) => !v)}
              aria-expanded={libOpen}
              title="查看学习库位置"
            >
              工作库：<strong>{libraryName}</strong>
            </button>

            {libOpen ? (
              <div className="topbar__lib-panel" role="dialog" aria-label="学习库">
                <div className="topbar__lib-panel-head">
                  <span>学习库</span>
                  <button
                    type="button"
                    className="topbar__lib-close"
                    onClick={() => setLibOpen(false)}
                    aria-label="关闭"
                  >
                    ✕
                  </button>
                </div>

                <LibraryLocationRow compact />

                {onOpenSettings ? (
                  <button
                    type="button"
                    className="topbar__lib-more"
                    onClick={() => {
                      setLibOpen(false);
                      onOpenSettings();
                    }}
                  >
                    在设置里管理学习库 →
                  </button>
                ) : null}
              </div>
            ) : null}
          </span>
          <span
            className={`topbar__status${connected ? ' topbar__status--on' : ''}`}
            title={connected ? '模型已接入' : '还没接入模型，去设置里添加'}
          >
            <span className="topbar__dot" aria-hidden="true">
              <IconDot size={8} />
            </span>
            {connected ? '已连接' : '未连接'}
          </span>
          <button type="button" className="topbar__icon-btn" aria-label="消息">
            <IconMail size={17} />
          </button>
        </header>

        <div className="page">{children}</div>
      </main>
    </div>
  );
}

/** 品牌图标：练习本（带横线与朱砂书脊） */
function BrandGlyph() {
  return (
    <svg width={26} height={26} viewBox="0 0 26 26" fill="none" aria-hidden="true">
      <rect
        x="5.5"
        y="3.5"
        width="15"
        height="19"
        rx="2.5"
        stroke="currentColor"
        strokeWidth="1.5"
      />
      <path d="M9 3.5v19" stroke="currentColor" strokeWidth="1.5" />
      <path d="M12 9h5M12 13h5M12 17h3" stroke="currentColor" strokeWidth="1.2" opacity="0.6" />
    </svg>
  );
}

/** 返回箭头（开始学习） */
function BackGlyph() {
  return (
    <svg width={18} height={18} viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path
        d="M10 7l-5 5 5 5M5 12h14"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}
