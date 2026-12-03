import type { ReactElement } from 'react';
import {
  IconBack,
  IconBoard,
  IconBook,
  IconExam,
  IconFlashcards,
  IconFlow,
  IconGenerate,
  IconHelp,
  IconLibrary,
  IconNotes,
  IconSearch,
  IconSettings,
  IconSkeleton,
  IconSlides,
  IconSources,
  IconStats,
  IconTasks,
  IconTrash,
  IconWrongbook,
} from './icons.tsx';

/**
 * 导航注册表 —— 界面的唯一真源。
 *
 * 按你给的真实截图还原：
 *  - 顶部单行「回到题目」（带进度 chip）
 *  - 三组可折叠：每天 / 阶段性 / 课程准备与管理
 *  - 底部固定：功能导览、设置
 *
 * 组的顺序与命名照截图，不自创。
 * 语言切换（中文/EN）已移除：EN 从来没有实现过，只放一个点了没反应的按钮
 * 比没有更糟。
 */

export type PageId =
  | 'today'
  | 'review'
  | 'study'
  | 'knowledge'
  | 'sources'
  /**
   * 文档解析（2026-11-11）。
   *
   * 用户反馈：「解析了两页，后续想继续解析时没有入口了。这个解析应该
   * 单独做一个入口。」原来的解析面板嵌在「整理知识点」页里，且只在
   * 「还没有正文」时显示 —— 解析过一次之后就再也找不到入口。
   */
  | 'parse'
  | 'slides'
  | 'generate'
  | 'decks'
  | 'tasks'
  | 'wrongbook'
  | 'flow'
  /**
   * 学习地图的**二级页面**：显示一份资料的树状地图（2026-11-22 下午）。
   *
   * 用户要求把学习地图拆两级：
   * > 写一个二级页面，用户在一级页面选择资料创建学习地图，
   * > 二级页面显示树状地图。
   *
   * `flow` 现在是一级页（选资料 / 已有地图列表），
   * `mapTree` 是二级页（树 + 小节详情）。
   *
   * 为什么单独一个 PageId 而不是同一页切内部状态：
   * 侧栏高亮与浏览器后退都要能表达"我在哪一层"。
   */
  | 'mapTree'
  | 'notes'
  | 'board'
  | 'focus'
  | 'exam'
  | 'book'
  | 'stats'
  /** 提问式复习的记录回看（2026-11-13） */
  | 'oral'
  /** 闪卡管理（2026-11-13 深夜） */
  | 'flashcards'
  | 'skeleton'
  | 'organize'
  | 'reader'
  | 'guide'
  | 'practice'
  /**
   * 跨资料全文搜索独立成页（2026-11-20）。
   *
   * 用户原话：「我们修改一下ui……我的想法是新开一个功能栏在
   * 课程准备与管理那里，然后界面参考Google或是bing类似的搜索引擎。」
   *
   * 原来是顶栏里一个窄输入框：宽度只有 329px，结果挤在一个
   * 380px 宽的下拉面板里，而跨资料搜索的价值恰恰是「一次看到
   * 好几本书里各有多少命中」。独立成页才有横向空间。
   */
  | 'search'
  | 'trash'
  | 'settings';

export type NavGroup = 'daily' | 'staged' | 'prep';

export interface PageDef {
  id: PageId;
  label: string;
  title: string;
  icon: (p: { size?: number }) => ReactElement;
  /** 一句话说明这一页解决什么问题 */
  purpose: string;
  group: NavGroup;
  /** 是否进主导航（false 的暂不显示，或只在占位里出现） */
  show: boolean;
  /** 是否已实现（未实现的点了给占位说明） */
  ready?: boolean;
}

export const PAGES: PageDef[] = [
  // ---------- 每天 ----------
  {
    id: 'today',
    label: '学习库',
    title: '学习库',
    icon: IconLibrary,
    /*
     * 这句 purpose 是「功能导览」上显示的原话，必须和首页真正显示的三块一致。
     * 用户 2026-11-07 指出：导览说「各门课的进度」，而首页实际给的是
     * 「这些卡片从哪来」的新手三步说明 —— 差的有点大。
     *
     * 现在的首页是这四块：今天的安排 / 题组进度 / 资料阅读 / 最近在练的题。
     * 为什么不是「课程」：`courses` 分区实测是空的，界面上没有课程这个概念，
     * 真正的归属维度是资料与章节。不写一个界面上不存在的词。
     */
    purpose: '每次打开先看这里：今天的安排、题组进度、资料读到哪了、最近在练的题',
    group: 'daily',
    show: true,
    ready: true,
  },
  {
    id: 'sources',
    label: '资料',
    title: '资料',
    icon: IconSources,
    purpose: '导入讲义、课件和笔记，也可以在这里读原文',
    group: 'daily',
    show: true,
    ready: true,
  },
  {
    /*
     * 「创建题组」不再是独立入口 —— 用户要求把它和「我的题组」
     * 整合成一页。出题表单内嵌在 DecksPage 里，点「新建题组」就地展开。
     * show: false 让它从侧栏消失，PageId 保留以兼容旧状态。
     */
    id: 'generate',
    label: '创建题组',
    title: '创建题组',
    icon: IconGenerate,
    purpose: '选好资料出题；出之前能看到大概要花多少',
    group: 'daily',
    show: false,
  },
  /**
   * 知识库 —— 按来源文件归类全部知识点。
   *
   * 用户要求：「做个知识库界面，将不同文件产生的知识点放进去，
   * 然后把文件对应的知识点归属到那个文件名下」。
   */
  {
    id: 'knowledge',
    label: '知识库',
    title: '知识库',
    icon: IconBook,
    purpose: '按资料文件归类看所有整理出来的知识点',
    group: 'daily',
    show: true,
    ready: true,
  },
  {
    /*
     * 「我的题组」—— 用户出完题找不到题的根因就是缺这一页。
     * 生成后给的那句「可以去复习里做了」在当时是空话：
     * 复习只显示卡片正反面，看不到题单，也看不到题组。
     */
    id: 'decks',
    label: '我的题组',
    title: '我的题组',
    icon: IconGenerate,
    purpose: '查看生成过的题组，检查草稿并发布',
    group: 'daily',
    show: true,
    ready: true,
  },
  {
    id: 'tasks',
    label: '任务',
    title: '任务',
    icon: IconTasks,
    purpose: '整理与出题的每一次运行：成没成、产出多少、花了多少',
    group: 'daily',
    show: true,
    ready: true,
  },
  {
    id: 'wrongbook',
    label: '错题与待巩固',
    title: '错题与待巩固',
    icon: IconWrongbook,
    purpose: '答错的题收在这里：看错几次、错在哪天，也能直接去练',
    group: 'daily',
    show: true,
    ready: true,
  },
  {
    id: 'flow',
    label: '学习地图',
    title: '学习地图',
    icon: IconFlow,
    /*
     * 原「学习流」：按一份资料排五步进度（导入→正文→知识点→出题→练过）。
     * 用户 2026-11-07 反馈「感觉不是很有用」—— 那五步走完一次就永远全绿，
     * 之后打开这一页没有新信息。现在换成跨资料的学习地图：
     * 按「资料 → 章节」摊开掌握度、到期数、错题数，最弱的排最前面。
     * 参照 StudyHub 的 ui/study-map（详见 MapPage.tsx 头部注释）。
     */
    purpose: '选一份资料做成学习地图，在一张树状图上逐节推进',
    group: 'daily',
    show: true,
    ready: true,
  },
  {
    /*
     * 二级页面：不进侧栏（`show: false`）。
     *
     * 它是从一级页点「查看地图」进来的，侧栏里再放一个入口会让人
     * 以为那是另一个功能。`label` 用「学习地图」是因为面包屑/
     * 顶栏标题要显示它。
     */
    id: 'mapTree',
    label: '学习地图',
    title: '学习地图',
    icon: IconFlow,
    purpose: '一份资料的树状地图：章展开成小节，逐节完成三项任务',
    group: 'daily',
    show: false,
    ready: true,
  },
  {
    id: 'notes',
    label: '学习笔记',
    title: '学习笔记',
    icon: IconNotes,
    purpose: '挂在题、知识点或资料上的笔记，能搜能改',
    group: 'daily',
    show: true,
    ready: true,
  },
  {
    id: 'board',
    label: '待办',
    title: '待办',
    icon: IconBoard,
    purpose: '记下这周要做什么，可设截止日；逾期会单独标出',
    group: 'daily',
    show: true,
    ready: true,
  },

  // ---------- 阶段性 ----------
  {
    id: 'focus',
    label: '专注',
    title: '专注',
    icon: IconStats,
    /*
     * 为什么单独一页而不是并进待办（用户 2026-11-08 提的建议，采纳）：
     * 待办是「回顾与规划」，专注是「执行」—— 两种状态互斥。
     * 专注时最不该看到的就是一列「还有 8 件事没做」。
     * 并在一页里，用户一点开始计时就被自己的待办列表压住。
     */
    purpose: '选一段时间只做一件事；走完一轮记下来，能看今天专注了多久',
    group: 'daily',
    show: true,
    ready: true,
  },
  {
    id: 'exam',
    label: '模拟考试',
    title: '模拟考试',
    icon: IconExam,
    purpose: '限时整卷，交卷后统一批改，成绩单独记录',
    group: 'staged',
    show: true,
    ready: true,
  },
  {
    id: 'book',
    /*
     * 「复习全书」改名为「复习巩固」（2026-11-09，用户要求）。
     *
     * 为什么改名：这一页要承担的不再只是「读一遍」，而是
     * 「读完当场自测、把没记住的再过一遍」—— 那是巩固，不是通读。
     * 名字跟功能对不上，用户会以为它只是个导出/阅读页。
     */
    label: '复习巩固',
    title: '复习巩固',
    icon: IconBook,
    purpose: '按资料把题串成一册：可逐题自测、当场看解析、跳回原文',
    group: 'staged',
    show: true,
    ready: true,
  },
  {
    id: 'stats',
    label: '统计',
    title: '学习统计',
    icon: IconStats,
    purpose: '练了多少、掌握得怎么样、哪一块还薄弱',
    group: 'staged',
    show: true,
    ready: true,
  },
  {
    /*
     * 提问式复习的记录回看（2026-11-13）。
     *
     * 这套记录一直能存不能看：OralReviewService.list() 与 recentStats()
     * 都实现了、也有单测，但全仓库没有一处 UI 调用它们 ——
     * 用户做完一轮，回头想复习「我上次在哪儿记错了」没有任何入口。
     *
     * 放在「阶段性」而不是「每天」：它是一次性的回顾动作，
     * 不是每天该做的事（每天该做的是「复习巩固」）。
     */
    /*
     * 「答疑记录」（2026-11-19 改名并合并）。
     *
     * ## 为什么改
     *
     * 原来这一页只有「提问式复习」的记录。而 2026-11-19 新增的
     * 「答错补充讲解」也有记录，却没有入口 —— 它存在题目里，用户找不到。
     *
     * 两者对用户来说是同一件事：**我不懂 → 问 → 得到解释**。
     * 分开两处，想「我之前问过什么」要翻两个地方。所以合成一处，
     * 用来源筛选区分（提问复习 / 错题讲解）。
     *
     * 数据没有合并：`oralReviews` 与 `questions.explainNotes` 各自保留，
     * 只在展示层归一（见 `v2/core/answer-record.ts`）。
     */
    id: 'oral',
    label: '答疑记录',
    title: '答疑记录',
    icon: IconNotes,
    purpose: '你问过的、系统答过的：提问式复习的问答，和做错题后针对那次错误要的讲解',
    group: 'staged',
    show: true,
    ready: true,
  },

  // ---------- 课程准备与管理 ----------
  {
    /*
     * 闪卡管理（2026-11-13 深夜新增）。
     *
     * 用户要求：「错题闪卡改名为闪卡管理。然后在课程准备与管理的
     * 栏目下新开一个闪卡管理栏目」。
     *
     * 为什么放「课程准备与管理」而不是「每天」：
     * 这一页是**管理**（有哪些卡、从哪来、删掉不用的），
     * 不是「今天要看哪几张」。每天要看的那件事在首页与复习巩固页。
     *
     * 为什么从「开始学习」页挪走：那一页四个选项都是
     * 「今天做什么」，而管理闪卡不是今天要做的活儿。
     */
    id: 'flashcards',
    label: '闪卡管理',
    title: '闪卡管理',
    icon: IconFlashcards,
    purpose: '统一管知识点闪卡与错题闪卡：看有哪些、从哪来、删掉不用的',
    group: 'prep',
    show: true,
    ready: true,
  },
  {
    /*
     * 文档解析（2026-11-11）。
     *
     * 用户要求：「这个解析应该单独做一个入口，但是整理知识点的这个入口
     * 也不用删，可以提醒用户进行解析。」
     *
     * 为什么不再嵌在「整理知识点」里：那个页面只在「还没有正文」时
     * 显示解析面板，用户解析了两页之后想继续解析就找不到入口了。
     */
    id: 'parse',
    label: '文档解析',
    title: '文档解析',
    icon: IconSources,
    purpose: '把 PDF 或图片里的文字识别成正文；大书可以分几次解析',
    /*
     * 放在「准备」组（侧栏最后一段「课程准备与管理」），不是「每天」。
     *
     * 用户 2026-11-11 明确要求：「这个文档解析不能放在每天栏目，
     * 放在最后一个准备栏目里。」
     *
     * 理由也说得通：解析一份资料是一次性的准备工作（导入 → 解析 → 整理），
     * 不该和「今天要看什么」并列在每天里。
     *
     * 位置选在本组第一位：它是这条流程的起点
     * （先有正文，才谈得上骨架 / 音频 / 实录）。
     */
    group: 'prep',
    show: true,
    ready: true,
  },
  {
    id: 'skeleton',
    label: '知识骨架',
    title: '知识骨架',
    icon: IconSkeleton,
    /*
     * 措辞改回「浏览」口径（2026-11-19）。
     *
     * ## 2026-11-09 的那次改动是错的
     *
     * 当时改成「对着章节清单自检：哪些知识点你能讲清楚，哪些还讲不出来」，
     * 理由写在下面原来的注释里 —— 想让它从「地图」变成「检查表」。
     *
     * 但**页面功能一个字节没动**：`SkeletonPage.tsx` 里没有任何
     * 「讲得出来 / 讲不出来」的状态、按钮或存储，只有折叠和标签筛选。
     * 于是这句导览变成了一个没兑现的承诺：用户以为能当检查表用，
     * 点进去发现只能看。
     *
     * 这正是本项目记过多次的那类问题 —— 「说了没做」。
     * 按硬约束「不做假开关，两个方向都查」，这里改文案而不是改页面：
     * 真正做自检要新增状态与交互（可选字段 + 迁移），不在这一轮范围内。
     *
     * ## 现在这句话与页面的真实能力逐条对应
     *
     *  - 「按资料与章节摊开全部知识点」→ 页面主体就是这棵两级树
     *  - 「标出认知层级分布」→ 顶部的层级横条 + 每章的层级条
     *  - 「看出哪一层还薄」→ 这两个分布就是干这个的
     *  - 「哪些章节还没出题」→ 覆盖率区块（`coverageOf`），真实存在
     *
     * 以后真做了自检，再把措辞改回去 —— 那时它才是真的。
     */
    purpose: '按资料与章节摊开全部知识点，看认知层级分布、哪一层还薄、哪些章节还没出题',
    group: 'prep',
    show: true,
    ready: true,
  },
  {
    /*
     * 生成 PPT（2026-12-03 接回）。
     *
     * 用户原话：「ai 生成 PPT 功能我在使用时没有找到入口，检查一下是不是
     * 真的做了」，随后确认「接回来，接在阶段性与课程准备那一栏底下」。
     *
     * 事实：这一页在 v1 界面里是完整的（`src/pages/slides/*`，4144 行，
     * 核心 `src/core/slides/*` 带 12 个测试文件），但 2026-11 换 v2 壳时
     * 页面注册表只搬了一部分，`slides` 没搬过来 —— 于是功能在、入口没了。
     * 现在补回注册表与 App 分支，页面组件本身不动（只去掉对 react-router
     * `Link` 的依赖，因为 v2 不跑在 Router 里）。
     *
     * 放「准备」组：做一份课件是一次性的产物，不是每天要做的事。
     */
    id: 'slides',
    label: '生成 PPT',
    title: '生成 PPT',
    icon: IconSlides,
    purpose: '从资料原文生成可编辑的 .pptx：先出大纲，再改、再导出',
    group: 'prep',
    show: true,
    ready: true,
  },
  {
    /*
     * 跨资料全文搜索独立成页（2026-11-20）。
     *
     * ## 为什么从顶栏挪到侧栏
     *
     * 用户原话：「我们修改一下ui，你看看有没有更好看的放法。我的想法是
     * 新开一个功能栏在课程准备与管理那里，然后界面参考Google或是bing
     * 类似的搜索引擎。」
     *
     * 顶栏那个框只有 329px 宽，结果挤在 380px 的下拉面板里 ——
     * 而跨资料搜索的核心价值是「一次看清好几本书各有多少命中」，
     * 窄面板恰恰盛不下这个信息（实测搜「的」时三份资料要滚很久）。
     *
     * ## 为什么放在「课程准备与管理」而不是「每天」
     *
     * 这一组装的是「为学习做准备」的动作：解析、骨架、闪卡、回收站。
     * 搜索不产生新内容，它是**回查已有内容**的工具 —— 与「资料」「知识库」
     * 是同一类，属于「需要时去翻」而不是「每天要做」。
     * 用户自己也指定了这一组。
     *
     * ## 为什么放在「知识骨架」后面
     *
     * 它搜的是资料正文，而正文是这一组最早产出的东西（解析 → 骨架 → 搜索）。
     * 排在骨架之后，符合「先有内容，再回查」的顺序。
     */
    id: 'search',
    label: '搜索',
    title: '搜索资料',
    icon: IconSearch,
    purpose:
      '在全部资料里搜一句话或一个词，按书分组看命中分布，点一条跳到原文那一句（带搜索历史）',
    group: 'prep',
    show: true,
    ready: true,
  },
];

/** 分组定义（顺序照截图） */
export const GROUPS: { id: NavGroup; label: string }[] = [
  { id: 'daily', label: '每天' },
  { id: 'staged', label: '阶段性' },
  { id: 'prep', label: '课程准备与管理' },
];

/** 底部固定项 */
export const FOOT_ITEMS: { id: PageId; label: string; icon: (p: { size?: number }) => ReactElement }[] = [
  // 「功能导览」有自己的 id，不再借用 settings —— 之前点它其实是跳去设置页，
  // 名不副实。真正的导览页还没做，进去会看到明确的占位说明。
  { id: 'guide', label: '功能导览', icon: IconHelp },
];

export const SETTINGS_ITEM = { id: 'settings' as PageId, label: '设置', icon: IconSettings };

/**
 * 回收站（2026-11-08）。
 *
 * 放底部固定区、与设置并排：它不是日常学习流程的一环，
 * 而是「误删后回来找」的兜底入口。
 */
export const TRASH_ITEM = { id: 'trash' as PageId, label: '回收站', icon: IconTrash };
export const BACK_ICON = IconBack;

/**
 * 不在导航列表里、但仍需要有标题与图标的页面。
 *
 * review 由「回到题目」进入，不出现在分组导航里；
 * settings 在底部固定区。两者都要能被 pageById 找到，
 * 否则顶栏标题会回退成错的页名（曾经显示成「设置」）。
 */
const OFF_NAV: Partial<Record<PageId, PageDef>> = {
  trash: {
    id: 'trash',
    label: '回收站',
    title: '回收站',
    icon: IconTrash,
    purpose: '删掉的资料、知识点、题组先放这里，30 天后彻底删除，期间可以还原',
    group: 'prep',
    show: false,
    ready: true,
  },
  /**
   * 「开始学习」导览页。
   *
   * 点顶部按钮先到这里，四个选项自己挑：学习知识 / 开始做题 /
   * 开始复习 / 错题闪卡。原来直接掉进做题界面，用户没有选择权。
   */
  study: {
    id: 'study',
    label: '开始学习',
    title: '开始学习',
    icon: IconLibrary,
    purpose: '先选一件事做：学知识、做题、复习或刷错题',
    group: 'daily',
    show: false,
    ready: true,
  },
  review: {
    /*
     * 名字与「开始学习」导览里的「开始做题」对齐。
     * 原来这里叫「复习」，而导览里叫「开始做题」，用户看到顶栏写「复习」
     * 会以为进错了地方。
     */
    id: 'review',
    label: '做题',
    title: '做题',
    icon: IconLibrary,
    purpose: '选一种做法：今日该复习的、自由练习、或错题巩固',
    group: 'daily',
    show: false,
    ready: true,
  },
  /**
   * 正在做题的那一页。
   *
   * 与 review（选题页）分开：review 是「选哪种模式、练哪个题组」，
   * practice 是「正在一道一道做」。两者混在一起会导致
   * 「做完一轮回到选题页」时状态残留（上一轮的队列还在）。
   */
  practice: {
    id: 'practice',
    label: '做题中',
    title: '做题',
    icon: IconLibrary,
    purpose: '正在做这一轮的题',
    group: 'daily',
    show: false,
    ready: true,
  },
  settings: {
    id: 'settings',
    label: '设置',
    title: '设置',
    icon: IconSettings,
    purpose: '接入模型、管理学习库、导出备份',
    group: 'prep',
    show: false,
    ready: true,
  },
  guide: {
    id: 'guide',
    label: '功能导览',
    title: '功能导览',
    icon: IconHelp,
    purpose: '每一页能做什么、从哪里进、哪些还没做',
    group: 'prep',
    show: false,
    ready: true,
  },
  organize: {
    id: 'organize',
    label: '整理知识点',
    title: '整理知识点',
    icon: IconSkeleton,
    purpose: '把资料的正文整理成一条条能点回原文的知识点',
    group: 'daily',
    show: false,
    ready: true,
  },
  reader: {
    id: 'reader',
    label: '阅读原文',
    title: '阅读原文',
    icon: IconSources,
    purpose: '看资料的正文，并把知识点定位到具体那一句',
    group: 'daily',
    show: false,
    ready: true,
  },
};

export function pageById(id: PageId): PageDef {
  const p = PAGES.find((x) => x.id === id) ?? OFF_NAV[id];
  if (p) return p;
  return {
    id,
    label: String(id),
    title: String(id),
    icon: IconSettings,
    purpose: '',
    group: 'prep',
    show: false,
  };
}

export function pagesInGroup(group: NavGroup): PageDef[] {
  return PAGES.filter((p) => p.group === group && p.show);
}
