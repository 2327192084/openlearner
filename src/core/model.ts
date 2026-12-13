/**
 * 学习库数据模型（P0 只落地骨架需要的部分）
 *
 * 设计约束来自计划书第 2 节：中间层「知识点」是唯一整理结果，
 * PPT 与习题都是它的两种输出。因此 P0 先把这些实体的**外壳**定好，
 * 后续阶段只往里填字段，不改动已有结构的语义。
 *
 * 所有实体都带 id + schemaVersion，导出/导入备份靠它做迁移。
 */

/**
 * 当前学习库结构版本。改动实体结构时递增，并在 migrations.ts 补一段迁移。
 *
 * v15：新增 sourceImages（MinerU 转换出的教材插图，2026-11-08）
 * v16：新增 trash（回收站，2026-11-08）
 */
export const LIBRARY_SCHEMA_VERSION = 19;

/**
 * 位置信息 —— 全项目「点回原文」的唯一依据。
 *
 * 语义在这里必须**精确定义**，因为 P2/P3/P4 全靠它：
 * 指错页比不能跳转更糟，它冒充可信。
 *
 * - `page`：页码，从 1 开始。按页切分的资料（PDF/PPTX）用它；
 *   按章节切分的资料（DOCX/MD）此值为该章节**起始**所占的序号。
 * - `chapter`：章节标题，便于目录跳转与出题时标注范围。
 * - `charStart`/`charEnd`：相对于**该页/该章节文本**（即 SourceSegment.text）的字符偏移，
 *   左闭右开。刻意不用「全文偏移」：全文偏移在重新导入或编辑后会整体错位，
 *   而页内偏移只依赖那一页的文本，稳定得多。
 */
export interface SourceLocation {
  /** 资料 id */
  sourceId: string;
  /** 页码（从 1 开始）。按章节切分的资料此值为该章节起始页/序号。 */
  page?: number;
  /** 章节标题（按章节切分时使用） */
  chapter?: string;
  /** 该片段在**本页/本章文本**中的起始字符偏移（左闭） */
  charStart?: number;
  /** 结束字符偏移（右开） */
  charEnd?: number;
  /**
   * 所在段落的 id（2026-11-09 加，可选）。
   *
   * ## 为什么需要它
   *
   * 在此之前定位只靠 `sourceId + page`，而 **page 在一份资料里不唯一**：
   * 按章节切分的资料里 `page = index`（见 SourceSegment.page 注释），
   * 一个章节跨多页时，只给 page 无法判断是哪一段。实测库里 10 道题
   * 全部没有这个字段，定位只能靠「第一个 page 匹配的段落」猜，猜错就圈错段。
   *
   * ## 为什么是可选的
   *
   * 旧题没有它（迁移会按 page 唯一匹配尽量回填，不唯一的留空）。
   * 强制要求会让所有旧题导入失败 —— 不值得。读取方按
   * 「有就精确匹配，没有退回 page」处理，不编造。
   */
  segmentId?: string;
  /**
   * 引用到的原文片段（2026-11-09 加，可选）。
   *
   * ## 为什么偏移量之外还要存引文
   *
   * 这与 `TextAnchor` 用 W3C 双选择器是同一个理由
   * （TextQuoteSelector + TextPositionSelector，Zotero/Hypothesis 的做法）：
   *  - 只靠偏移：资料重新解析（OCR 补全、规范化改了断行）后偏移全变，标记漂移
   *  - 只靠引文：同一句话在一页里出现多次时无法消歧
   *
   * 两个一起用：偏移先快速定位，引文做校验；对不上就全文找引文的最近匹配。
   *
   * ## 与 TextAnchor 的区别
   *
   * TextAnchor 是**用户批注**的锚点，结构更全（含 prefix/suffix）。
   * 这里是**题目出处**的锚点，只需要「哪句话」够用来高亮与校验，
   * 加 prefix/suffix 会让每道题多存几十字节而收益不明显。
   */
  quote?: string;
}

/** 资料里的一段可定位文本（一页，或一章）。 */
export interface SourceSegment {
  id: string;
  sourceId: string;
  /** 顺序号，从 1 开始；用于翻页与稳定排序 */
  index: number;
  /** 页码。按章节切分的资料里等于 index */
  page: number;
  /** 所属章节标题，没有则 null */
  chapter: string | null;
  /**
   * 规范化后的正文。
   *
   * 「规范化」指：PDF 里被行尾硬断开的句子已经接回整句（见 parser/normalize.ts），
   * 段落之间用 `\n\n` 分隔。这样全文搜索整句能命中，
   * 而 charStart/charEnd 也直接对应这里，高亮不会错位。
   */
  text: string;
  /** 该段字符数，避免每次搜索都算长度 */
  charCount: number;
}

/** 资料的文本可用状态。扫描件在这里被显式标出来，而不是伪装成「导入成功」。 */
export type SourceTextStatus =
  /** 正常，有可检索的文本层 */
  | 'ready'
  /** 扫描件：没有文本层，文字在图片里。用看图模型逐页识别可转成文字 */
  | 'no-text-layer'
  /**
   * 解码失败：文件里有字（有字体、有绘制指令），但我们取不出来。
   *
   * 和扫描件必须分开：扫描件该让用户换电子版或等 OCR，
   * 解码失败是我们这边的配置/依赖问题，让用户去换文件是推卸责任。
   */
  | 'decode-failed';

/**
 * 资料（教材/课件/讲义/粘贴文本）。
 */
export interface Source {
  id: string;
  title: string;
  /** 原始文件名，粘贴文本为 null */
  fileName: string | null;
  /**
   * 来源类型。
   *
   * `image` 是后加的：图片本身没有文本层，导入后是「一段、正文待识别」，
   * 靠 OCR 转成文字参与后续流程。它和扫描件走同一条路
   * （textStatus = 'no-text-layer'），所以下游不需要为它开特例。
   */
  kind: 'pdf' | 'docx' | 'pptx' | 'markdown' | 'text' | 'image';
  /** 归属课程，未归类为 null */
  courseId: string | null;
  /** 总页数（未知为 null） */
  pageCount: number | null;
  /** 导入时的字节数（粘贴文本为字符数） */
  byteSize: number;
  /** 文本可用状态 */
  textStatus: SourceTextStatus;
  /** 切分出的段数，列表页直接显示，不必再查 segments */
  segmentCount: number;
  /**
   * 原始文件字节是否还在本机（`sourceFiles` 分区）。
   *
   * 只有 PDF 会留字节，且仅用于把原文某一页渲染成图片贴进 PPT（图文页）。
   * 超过大小上限、或非 PDF 的资料为 false —— 界面据此如实关闭图文页入口，
   * 而不是让用户点了才报错。
   */
  fileStored: boolean;
  /**
   * 阅读进度（2026-11-13）。
   *
   * ## 为什么加在 Source 上而不是新开一个分区
   *
   * 项目对「加字段」和「加分区」的取舍有明确先例（见 NotemarkImage 那段注释）：
   * 新建分区要动迁移四件套（STORES / BACKUP_STORES / StoreRecordMap /
   * StoreName），而可选字段对旧数据天然兼容 —— 读不到就是 `undefined`，
   * 不触发任何迁移。阅读进度是「一份资料一条」，正好一一对应。
   *
   * ## 为什么这里只记「最远到过第几页」
   *
   * 用户 2026-11-13 定口径：**读过 = 到过的最大页码**。
   * 不按「停留时长」算，也不按「看过哪些页」累计 ——
   * 前者要定义阈值（几秒算看过？），后者在跳读时反而更容易失真。
   *
   * 当前位置（上次停在哪一段、滚到多少像素）不在这里，见 `lastRead`。
   */
  readProgress?: SourceReadProgress;
  createdAt: string;
  updatedAt: string;
}

/**
 * 一份资料的阅读进度（2026-11-13）。
 *
 * ## 与「题组进度」的区别（这条是用户提的，别混）
 *
 * 首页原来那块叫「资料进度」，但它的数字全部来自**题目**
 * （`10 道 · 已学 5`）。用户指出「不符合实际情况，应更名为题组进度」。
 * 那一片已改名为「题组进度」；真正的资料阅读进度是**这个结构**。
 *
 * ## 字段分工
 *
 * - `furthestPage`：读过的最远页码 → 「进度」百分比用它算
 * - `lastPage` / `lastSegmentIndex` / `lastScrollTop`：上次停在哪
 *   → 再次打开资料时**静默恢复**（用户定：不提示、直接回去）
 *
 * 为什么 `lastPage` 与 `furthestPage` 分开：往回翻之后，当前位置会变小，
 * 但「读过的最远」不该跟着退。两个语义不同的数，合成一个必然有一个是错的。
 */
export interface SourceReadProgress {
  /**
   * 读过的最远页码（从 1 开始）。
   *
   * 用户定的口径：翻到过就算读过。跳着看会把这个数字推高 —— 这是
   * 用户明确接受的取舍（他选的是「简单且不会被来回翻页干扰」）。
   */
  furthestPage: number;
  /** 上次停留的页码 */
  lastPage: number;
  /** 上次停留的段索引（0 开始）。页码与段索引不是一回事：一章可能跨多段 */
  lastSegmentIndex: number;
  /** 上次在该段内的滚动像素（回到同一段时用） */
  lastScrollTop: number;
  /** 最后一次打开的时间（ISO）。用于「最近在读」排序 */
  lastReadAt: string;
}

/** 课程，用于把资料分组（P1 资料库列表依赖）。 */
export interface Course {
  id: string;
  name: string;
  color: string | null;
  createdAt: string;
}

/**
 * 一条知识点的定位状态。
 *
 * 为什么要有这个字段：计划书 P2 第 7 条要求
 * 「指认不到原文位置的条目单独标出来，等人处理，**不要自动填一个位置上去**」。
 * 用一个显式状态把这件事变成数据，而不是靠「anchors 为空」去猜 ——
 * 「用户删掉了锚点」和「AI 给的位置找不到」是两种不同的情况，界面提示也不同。
 */
export type AnchorStatus =
  /** 定位成功，anchors 可用 */
  | 'located'
  /** AI 给了引用文本，但在原文里找不到 → 需要人工处理 */
  | 'unlocated'
  /** 人工确认为「没有出处」（比如模型总结性的话），不再提示 */
  | 'waived';

/**
 * 知识点：中间层实体，PPT 与习题都由它派生。
 *
 * 设计上最重要的一条：**模型不产出页码，只产出原文引用**。
 * 页码由我们在真实段落里定位后写入（见 core/knowledge/locator.ts）。
 * 让模型直接说「第 12 页」是不可信的 —— 它不知道分页在哪，
 * 而指错页比不能跳转更糟，因为它冒充可信。
 */
export interface KnowledgePoint {
  id: string;
  /** 概念表述 —— 会被 PPT 与题目引用 */
  statement: string;
  /** 归属章节 */
  chapter: string | null;
  /** 认知层级，决定出题难度（P3 依赖） */
  cognitiveLevel: 'remember' | 'understand' | 'apply' | 'analyze';
  tags: string[];
  /**
   * 锚定的原文位置。定位失败时**为空数组**，绝不用估算位置填充。
   * 每个 anchor 的 page/charStart/charEnd 都是实测出来的。
   */
  anchors: SourceLocation[];
  /** 原文片段（引用文本），与 anchors 一一对应 */
  quotes: string[];
  /** 定位状态，决定界面上是否要标红提醒人工处理 */
  anchorStatus: AnchorStatus;
  /** 该知识点是教材原文还是网上补充资料 */
  origin: 'material' | 'web';
  /** 来源资料（P2 生成时记录，便于回溯与重新定位） */
  sourceId: string | null;
  /** 生成这批知识点用的后端 id，便于 P5「多后端结果并存对比」 */
  backendId: string | null;
  /**
   * 是否收藏（2026-11-11）。
   *
   * ## 为什么是可选字段而不是新分区
   *
   * 它只是知识点上的一个开关，生命周期与知识点完全一致（删知识点就没了）。
   * 新开分区要动迁移三件套（types.ts 四处 + DB_VERSION + migrations），
   * 风险和成本都不划算。
   *
   * 可选字段对旧数据天然兼容：没有这个字段读出来就是 `undefined`，
   * 按「未收藏」处理，不触发任何迁移。
   *
   * ## 为什么不复用 tags
   *
   * 拿一个特殊 tag（如 `⭐`）当收藏会有两个问题：
   *  - 用户能编辑 tags，一改就把收藏状态改坏了
   *  - 「全部标签」列表里会混进一个假标签
   */
  favorite?: boolean;
  createdAt: string;
  updatedAt: string;
}

/**
 * 一次生成任务的元信息。
 *
 * 单独存一张表而不是塞进 source：一次生成可能跨多份资料（后期），
 * 而且「中途停止」要求已产出的部分保留，需要一个地方记录这次跑到哪。
 */
export interface GenerationRun {
  id: string;
  /**
   * 这次任务是干什么的（2026-11-08 加）。
   *
   * 为什么必须加：原来这张表只记「整理知识点」，出题流程根本不写它，
   * 于是任务页拿不到出题的 token 与耗时 —— 用户看到的「最近一次任务
   * 没统计 token」就是这个原因（真实数据里出题确实记了 51861 token，
   * 只是记在 usageRecords，任务页关联不上）。
   *
   * 旧数据没有这个字段，读取时按 'organize' 处理（那时候只有整理会写）。
   */
  kind?: 'organize' | 'questions' | 'slides' | 'parse' | 'compose';
  /** 归属资料（P2 阶段一次只处理一份） */
  sourceId: string;
  /**
   * 出题任务产出的题组（2026-11-08 加）。
   *
   * 只有 kind === 'questions' 时有值。任务页据此显示
   * 「点这个题组」而不是「点这份资料」。
   */
  deckId?: string | null;
  /** 页码范围，null 表示整份 */
  pageRange: { from: number; to: number } | null;
  status: 'running' | 'completed' | 'stopped' | 'failed';
  /** 预计用量（token），生成前显示 */
  estimatedTokens: number | null;
  /** 实际用量，生成后显示 */
  actualTokens: number | null;
  /** 产出的条数：整理是知识点数，出题是题目数 */
  producedCount: number;
  /** 定位失败的条数，便于界面直接提示 */
  unlocatedCount: number;
  /** 失败原因（status === 'failed' 时） */
  error: string | null;
  /** 用的后端 */
  backendId: string | null;
  startedAt: string;
  finishedAt: string | null;
}

/**
 * 用量统计的一条记录：**按「天 + 后端 + 用途」聚合**，不是流水账。
 *
 * 为什么不存每次调用的明细：
 * 一次整理可能发好几次请求，一次出题也是。按次存，一个月就是几千条记录，
 * 而用户真正想知道的只有「这个月智谱花了多少、DeepSeek 花了多少」。
 * 聚合记录的 id 是确定性的（见 usageKey），同一格重复写入就是累加，
 * 天然幂等，也不会因为反复重试而膨胀。
 *
 * 为什么单独建表而不从 GenerationRun 统计：
 * GenerationRun 只覆盖「整理知识点」，出题的 token 完全没落库；
 * 而且它会被 clearBySource / 删除资料清掉，用量记录不该跟着消失
 * —— 钱已经花了，删资料不能让账单变少。
 */
export interface UsageRecord {
  /** 确定性 id：`${day}|${backendId}|${kind}`，保证同一格只有一条 */
  id: string;
  /** 本地日期 YYYY-MM-DD。按用户所在时区切天，不按 UTC */
  day: string;
  /** 用的后端（BackendConfig.id，或 model:xxx 这类内置标识） */
  backendId: string;
  /** 服务商标识，便于界面上按「智谱/DeepSeek」汇总而不必回查后端配置 */
  provider: string;
  /**
   * 消耗在什么地方。
   *
   * `organize` 整理知识点、`questions` 出题、`slides` 生成 PPT 大纲。
   * 三者必须分开记：用户需要知道钱花在哪一环，
   * 混成一个数就只剩「这个月花了多少」，没法判断值不值。
   */
  kind: 'organize' | 'questions' | 'slides';
  /** 累计调用次数，让「几次请求花了这么多」有据可依 */
  calls: number;
  /** 累计 token。服务端没返回 usage 时不计入（不猜） */
  tokens: number;
  /** 最近一次调用时间 */
  lastAt: string;
}

/** 习题集。 */
export interface Deck {
  id: string;
  title: string;
  courseId: string | null;
  /**
   * 草稿 / 已发布。
   *
   * 计划书 P3 第 2 条：「生成习题集 → 先落草稿，人工检查后才发布；
   * 发布时逐题再校验一遍」。草稿里可随意删改，发布后学生才开始刷。
   */
  status: 'draft' | 'published';
  /** 生成这批题用的资料（可空：也支持手工建的空习题集） */
  sourceId: string | null;
  /** 生成用的后端，便于回溯「这批题是谁出的」 */
  backendId: string | null;
  /**
   * 这个题组的题型。
   *
   * 用户要求「生成题组时要标注题目类型」——原来 Deck 上没有任何题型信息，
   * 列表里只能看到「8 道题」，看不出是单选还是简答。
   *
   * `null` 表示**混合题型**（或者旧数据还没标）。用数组而不是单值，
   * 是为了将来支持「一次出单选+多选」这种组合。
   *
   * 旧数据没有这个字段 ⇒ 读取时按 `undefined` 处理，界面显示「题型未标注」，
   * 不猜、不伪造。
   */
  kinds?: QuestionKind[];
  /**
   * 是不是**随机题组**。
   *
   * 用户要求「随机题组要特意标注」。两种随机来源都记在这里：
   *  - 出题时选了「整库随机抽取素材」→ `randomSource: true`
   *  - 每次开始做题时临时抽一批 → 见 `PracticeMode`，那种不落库成题组
   *
   * 为什么单独一个布尔而不是只看 sourceId 是否为空：
   * sourceId 为空还有「手工建的空题组」这种情况，语义不同 ——
   * 那类不是随机，而是「还没选资料」。
   */
  randomSource?: boolean;
  /** 题数缓存，列表页直接显示，不必每次数 */
  questionCount: number;
  /** 发布前校验发现的阻塞问题数（0 才能发布） */
  blockingIssues: number;
  publishedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

/** 题型 */
export type QuestionKind =
  /** 单选：一个正确选项 */
  | 'single'
  /** 多选：多个正确选项 */
  | 'multiple'
  /**
   * 判断题：一句话判对错。
   *
   * 单独一个类型而不是「只有两个选项的单选题」，理由是**数据要能表达语义**：
   *  - 导出成 Markdown 时能写成「判断：…（对/错）」而不是列两个选项；
   *  - 统计里「判断题」和「单选题」不是同一件事；
   *  - 选项固定为 对/错，不允许模型自己编别的选项。
   *
   * 选项的 key 固定为 `T` / `F`，答案存 `T` 或 `F`。
   */
  | 'truefalse'
  /** 填空：文本答案 */
  | 'blank'
  /** 问答：长文本答案，需自评 */
  | 'essay'
  /**
   * 计算题（2026-11-12，用户要求「出题功能加个出个计算题的功能」）。
   *
   * ## 为什么不复用填空
   *
   * 计算题的答案带**数值与单位**，写法五花八门：
   *  - `1/2`、`0.5`、`50%` 是同一个答案
   *  - `9.8 m/s²` 与 `9.8m/s2` 是同一个答案
   *  - `1/3` 与 `0.33` 算不算对？—— 得看题目的精度要求，不是简单相等
   *
   * 填空用的是「文本归一化后严格相等」，用来判计算题会把
   * 写法不同但数值相同的正确答案判错 —— 那比不出题更伤。
   *
   * ## 判分：和问答题一样，用户自评
   *
   * （2026-11-12 定稿，用户原话：「让用户自主判断，我们显示详细解答过程和答案，
   * 用户自主判断对错。」）
   *
   * 我最初实现了数值判分（0.5 与 1/2 等价、单位归一化，22 条单测），
   * 后来撤掉了：数值比对只看**最终结果** ——
   *  - 数值恰好对、过程全错 → 判对（放过真实错误）
   *  - 思路全对、末步算错一位 → 判错（打击正确理解）
   *
   * 计算题的价值本来就在过程。所以做题页给完整解答 + 「我答对了 / 我答错了」，
   * 另有一个 AI 逐要点比对按钮作参考（不替代用户判断）。
   *
   * ## 那为什么还要单独一个 kind
   *
   * 交互和 essay 一样，但 `kind` 不能合并：
   *  - 统计里「计算题」与「问答题」不是一回事
   *  - 导出时分开写
   *  - `kinds.ts` 里两者成本、出题提示词都不同
   *
   * 唯一必须小心的地方：`graded` 两者都是 `'self'`，所以
   * **不能靠 `kind !== 'essay'` 来判断「能不能自动判分」** ——
   * 模拟考曾经因此把计算题放进了考场（见 `exam.ts` 的 buildPaper）。
   *
   * ## 答案存哪
   *
   * 仍然存在 `Question.answer`（文本），写最终答案；
   * 解题过程写 `explanation`，中间步骤可以用 `steps` 表达（见下）。
   */
  | 'calc';

/** 一个选项（仅单选/多选有） */
export interface QuestionOption {
  /** 稳定标识，如 'A' 'B'，作答记录靠它 */
  key: string;
  text: string;
  /**
   * 这个选项**为什么对 / 为什么错**（2026-11-08 加，可选）。
   *
   * ## 为什么值得单独一个字段
   *
   * 原来一道题只有一个 `explanation`，说的是「正确答案为什么对」。
   * 用户答错时真正想知道的是「**我选的那个为什么错**」—— 那才是他脑子里的
   * 错误认知，不指出来下次还会错。StudyHub 的解析页就是逐个选项讲的
   * （视频里能看到 A 标红写「你的选择」+ 为什么不对，C 标绿写正确答案）。
   *
   * ## 为什么是可选的
   *
   * 老题库里没有这个字段，旧题的解析只能退回整题 `explanation`。
   * 强制要求会让「导入旧题」全部失败 —— 不值得。
   * 界面按「有就显示，没有就不显示」处理，不编造。
   */
  why?: string;
}

/**
 * 单道题目。
 *
 * ## 关键设计：出处继承知识点，不让模型重新给引用
 *
 * `knowledgePointId` 指向出题的来源知识点，`anchors` **直接继承**它的位置。
 *
 * 为什么不让模型再说一次「这道题出自哪段原文」：
 * 模型对同一段话两次引用可能不一致，会出现
 * 「知识点说第 3 页、题目说第 5 页」的矛盾，而学生不知道该信哪个。
 * 继承已经验证过的位置，题目的「点回原文」必然准确。
 */
export interface Question {
  id: string;
  deckId: string;
  kind: QuestionKind;
  prompt: string;
  /** 选项。single/multiple 必须有；blank/essay 为空数组 */
  options: QuestionOption[];
  /**
   * 正确答案。
   * - single：一个选项 key，如 'A'
   * - multiple：多个 key 用逗号分隔，如 'A,C'
   * - blank / essay：参考答案文本
   */
  answer: string;
  explanation: string;
  /** 出处。继承自知识点，可能是空数组（该知识点本身就没定位到） */
  anchors: SourceLocation[];
  /** 出题依据的知识点 id；手工建的题可为 null */
  knowledgePointId: string | null;
  /** 认知层级，从知识点继承，决定难度 */
  cognitiveLevel: 'remember' | 'understand' | 'apply' | 'analyze';
  /** 题干涉及的概念（用于列表展示与筛选） */
  topic: string | null;
  /** 排序序号，保证题目顺序稳定 */
  order: number;
  /**
   * 针对具体错误的补充讲解（2026-11-19）。
   *
   * ## 为什么挂在题目上，而不是新开一张表
   *
   * 讲解是针对**这道题的某个具体错误**生成的（「你选了 B，因为……所以错」），
   * 生命周期与题目一致：题目删了，讲解就该一起没。
   *
   * 新开分区要做迁移三件套（storage/types 四处 + DB_VERSION + migrations），
   * 而它只是题目上的一段附属内容 —— 用可选字段零成本。
   * 与 `KnowledgePoint.favorite?` 是同一个判断。
   *
   * ## 为什么不复用 `explanation`
   *
   * `explanation` 是**出题时写死的**，讲的是「正确答案为什么对」，
   * 对所有用户都一样。这里是**针对这次作答**生成的，内容取决于他选了什么。
   * 混在一起会毁掉出题时写的那份（那是要审核的）。
   *
   * ## 可选字段的兼容性
   *
   * 旧数据没有这个字段 → 读出来 `undefined` → 界面按「还没有讲解」处理，
   * 不触发任何迁移。数组按时间顺序追加，同一个错误讲两次会有两条。
   */
  explainNotes?: ExplainNote[];
  /**
   * 是否收藏（2026-11-26）。
   *
   * ## 为什么是可选字段，而不是新分区
   *
   * 收藏只是题目上的一个开关，生命周期与题目一致（删题就没了）。
   * 与 `KnowledgePoint.favorite?` 是同一个判断 —— 新开一张表要动
   * 迁移四处 + DB_VERSION，为这点状态不值得。
   *
   * ## 为什么错题页不单独存一份
   *
   * 用户的规则是「题库收藏的题错题不一定显示，错题收藏的题题库一定显示」——
   * 这说明收藏的真相只能有一份：题目上的这个开关。
   * 错题页看到的是「收藏 ∩ 错题」这个子集，题库看到的是全集；
   * 各存一份会立刻分叉，出现「在错题页收藏了，题库里却没星标」。
   *
   * ## 为什么不复用 tags
   *
   * 与知识点同理：tags 用户能编辑，一改就把收藏状态改坏了。
   */
  favorite?: boolean;
  createdAt: string;
  updatedAt: string;
}

/**
 * 一条针对具体错误的补充讲解。
 *
 * 存在 `Question.explainNotes` 里（数组），不单独占分区。
 */
export interface ExplainNote {
  /** `exp_<uuid>` */
  id: string;
  /**
   * 这次讲解是针对什么错误生成的。
   *
   * 存下来是为了让用户回看时知道「这条讲的是我当时选 B 那次」，
   * 而不是一段脱离上下文的文字。空串表示「没有具体作答就点了讲解」。
   */
  given: string;
  /** 讲解策略 id（见 core/ai/explain-wrong.ts 的 EXPLAIN_STYLES） */
  styleId: string;
  /** 一句话点出错在哪 */
  crux: string;
  /** 讲解正文 */
  body: string;
  /** 建议的下一步，没有则 null */
  nextStep: string | null;
  createdAt: string;
}

/**
 * 一次作答记录。
 *
 * 单独一张表而不是塞进 Question：同一道题可以刷多次，
 * 每次的作答时间、对错都要留着 —— 这是错题归集与间隔复习的数据基础。
 */
export interface AnswerRecord {
  id: string;
  questionId: string;
  deckId: string;
  /** 用户提交的答案，格式同 Question.answer */
  response: string;
  /** 判定结果。essay 类型是自评 */
  correct: boolean | null;
  /** 本次耗时毫秒，可空 */
  elapsedMs: number | null;
  answeredAt: string;
  /**
   * 单调递增的提交序号。
   *
   * 为什么不能只靠 answeredAt：`new Date().toISOString()` 精度只到毫秒，
   * 学生连点两次、或者脚本连续提交时，两条记录的 answeredAt 会**完全相同**。
   * 那样「最近一次作答」就排不出先后 —— 而错题归集恰恰依赖这个顺序：
   * 判断错题的标准是「最近一次答错了」，顺序错了结论就反了。
   *
   * 这是实测发现的：测试里连续提交两次「错→对」，
   * 因为时间戳相同，取到的"最近一次"仍是被判错的那条。
   */
  sequence: number;
}

/**
 * 发布前校验发现的一个问题。
 *
 * 计划书 P3：「发布时逐题再校验一遍」。
 * 做成数据结构而不是一串字符串，界面才能逐条指出「第几题、什么问题」。
 */
export interface QuestionIssue {
  questionId: string;
  /** 题号（从 1 开始），便于用户定位 */
  order: number;
  severity: 'blocking' | 'warning';
  /** 问题代码，便于统计与测试断言 */
  code:
    | 'missing-prompt'
    | 'missing-answer'
    | 'missing-explanation'
    | 'missing-anchors'
    | 'missing-options'
    | 'invalid-answer-key'
    | 'duplicate-prompt';
  message: string;
}

/**
 * 幻灯片版式。
 *
 * 只做四种，不做自由排版引擎（计划书第 4 节「不做」清单第 7 条）。
 * 版式少的好处是每页都规整，不会出现文字压到边角的情况。
 */
export type SlideLayout =
  /** 封面：标题 + 副标题（资料来源概览） */
  | 'title'
  /** 章节过渡页：只放章节名 */
  | 'section'
  /** 要点页：一组要点，每条带引用角标 */
  | 'bullets'
  /** 资料来源页：角标编号 → 文档名 + 页码。固定放在最后 */
  | 'sources'
  /**
   * 图文页：左侧或整幅放原文某一页的截图，配一段说明。
   *
   * ## 为什么是「原文页截图」而不是「从教材里抽插图」
   *
   * 计划书 P4 要求标题页/要点页/图文页。直觉做法是抽取教材里的插图，
   * 但我们用 scripts/probe-figures.ts 实测过：文字型教材每页的内嵌位图是 0 张
   * （章节示意图基本都是矢量绘制），唯一有位图的 scanned.pdf 是整页一张图。
   * 也就是说「抽插图」这条路在真实教材上抽不到东西。
   *
   * 而「把原文那一页渲染成图片」既总能实现，又正好落在本项目的核心卖点上：
   * 学生拿到的 PPT 里，图和原文是同一页，不会出现「这张图到底哪来的」。
   */
  | 'figure';

/**
 * 幻灯片里的一条要点。
 *
 * ## 为什么不存位置，只存 citationId
 *
 * 和 P3 的题目同理：位置从知识点**继承**，不在 PPT 层再算一次。
 * 如果这里也存一份 page，就有两处可能打架，而学生不知道该信哪个。
 * 存 citationId 指向本 PPT 的引用表，引用表里的位置是从知识点复制来的，
 * 而知识点的位置是 P2 定位器在真实文本里实测出来的。
 */
export interface SlideBullet {
  id: string;
  text: string;
  /** 指向 SlideDeck.citations 的下标；null 表示这条要点没有出处（比如页面过渡语） */
  citationIndex: number | null;
}

/**
 * 一张原文页截图（图文页用）。
 *
 * ## 为什么把图片数据直接存在这里，而不是另开分区放
 *
 * 图片是这张幻灯片的正文，不是附件。存成外键的话，备份文件里会留下
 * 「PPT 说有张图、图却没跟着走」的空壳 —— 换台机器恢复后打开是坏图。
 * 直接存在页里，PPT 是自包含的：备份、导出、预览三处永远是同一份图。
 *
 * 代价是备份会变大。一张 1600px 宽的页面截图约 200~400KB，而图文页是
 * 用户一页一页手动加的，不会像资料正文那样一次几十万字，所以可以接受。
 */
export interface SlideFigure {
  /** 取自哪份资料 */
  sourceId: string;
  /** 资料的第几页（从 1 开始） */
  page: number;
  /**
   * PNG 的 data URL（`data:image/png;base64,...`）。
   *
   * 用 data URL 而不是 base64 裸串：pptxgenjs 的 addImage 直接收这个格式，
   * 浏览器的 <img> 也直接收，两边都不用再做前缀拼接，少一处出错的地方。
   */
  imageData: string;
  /** 图片像素宽高，用于在版面上按比例摆放，避免被拉扁 */
  width: number;
  height: number;
  /** 图注，用户可改。默认「《资料名》第 N 页」 */
  caption: string;
}

/**
 * 叠在页面上的一块自由摆放内容（图片 / 文本框）。
 *
 * ## 为什么坐标存比例而不是像素
 *
 * 用户在预览里拖拽，拿到的是像素；导出用 pptxgenjs，要的是英寸。
 * 如果直接把像素存进库，换一个屏幕尺寸（或换台机器）再打开，
 * 图就会跑到别的位置 —— 存的时候是「距左 320px」，
 * 而 320px 在 1440 宽的屏和 900 宽的屏上不是同一个比例。
 *
 * 所以这里一律存 **0~1 的相对比例**，由渲染层各自乘回自己的单位：
 * 预览 × 容器宽度、导出 × SLIDE_SIZE.width。这样两边必然一致，
 * 也就守住了「预览 = 导出」这条底线。
 */
export interface SlideOverlay {
  id: string;
  kind: 'image' | 'text';
  /**
   * 图片记录 id（指向 slideImages 分区）。kind='image' 时必填。
   *
   * 存 id 而不是内嵌 base64：同样一张图在 50 页里用两次，
   * 内嵌会让 deck 记录大 100 倍，而 IndexedDB 单条记录是有大小风险的。
   */
  imageId?: string;
  /** 文字内容。kind='text' 时必填 */
  text?: string;
  /** 位置与尺寸，全部是相对版面的比例（0~1）。x/y 是左上角 */
  x: number;
  y: number;
  w: number;
  h: number;
  /** 叠放顺序，大的在上层。同值时按数组顺序 */
  z: number;
  /** 文字的字号（磅）。仅 kind='text' */
  fontSize?: number;
  /** 文字颜色（不带 # 的十六进制）。不填用主题正文色 */
  color?: string;
}

/**
 * 一张用户插入的图片。
 *
 * 与 `SlideFigure`（原文页截图）分开存：那个是「资料某页的渲染结果」，
 * 由系统生成且与 sourceId/page 绑定；这个是用户从自己电脑里选的文件，
 * 系统对它一无所知。混用会让「重新渲染原文页」的逻辑误伤用户自己的图。
 */
export interface SlideImageRecord {
  id: string;
  /** `data:image/png;base64,...` 整串 */
  imageData: string;
  /** 像素宽高，用于按原比例摆放 */
  width: number;
  height: number;
  byteSize: number;
  createdAt: string;
}

/**
 * 资料正文里的一张插图（MinerU 转换出来的，2026-11-08 加）。
 *
 * ## 为什么单独一个分区，而不是塞进 SourceSegment
 *
 * 两个理由，都是硬的：
 *
 * 1. **不能动 SourceSegment.text**。`KnowledgePoint.charStart/charEnd` 是
 *    相对该页文本的字符偏移，库里已有 95 个知识点按当前 text 算好。
 *    往 text 里插一个占位符，后面所有偏移平移，高亮集体错位 ——
 *    而且只偏几个字，用户很难判断是数据坏了还是自己记错了。
 *    所以图片只能「旁挂」，靠 `charOffset` 记住它该出现在哪。
 *
 * 2. **体积**。一份 36 页教材有 88 张图、1.68 MB；628 页的书会到几十 MB。
 *    塞进 segment 会让「读资料正文」也拖着全部图片字节 ——
 *    而阅读器翻页时只该取当前页那几张。
 *
 * ## 主键怎么定
 *
 * `id = figure_<sourceId>_<page>_<block>`，用 MinerU 的 page/block 拼。
 * 这样同一份资料重转时是**覆盖**而不是累积 —— 否则每转一次图就多一份，
 * 库里会长出一堆永远点不到的孤儿图片。
 */
export interface SourceImageRecord {
  /** `figure_<sourceId>_<page>_<block>` */
  id: string;
  sourceId: string;
  /** 页码，1 基，与原书一致 */
  page: number;
  /** MinerU 块号，1 基（等于解析 JSON 里 block.index + 1） */
  block: number;
  /** 段内字符偏移：图片该插在这一页文本的这个位置之前 */
  charOffset: number;
  /** 块类型：插图 / 图表 / 表格 / 公式图 */
  kind: 'image' | 'chart' | 'table' | 'formula';
  /** 图片字节的 data URI（`data:image/jpeg;base64,...`） */
  dataUri: string;
  /** 像素宽高，用于按原比例占位，避免图片加载时页面跳动 */
  width: number;
  height: number;
  byteSize: number;
  /** 图片下方那句图注（含 LaTeX 原文），没有则 null */
  caption: string | null;
  /** 取图时实际用的 MinerU tier，如实记录（取不到图时用于排查） */
  tier: string;
  /** MinerU 文档短 id（sha256 前 7 位），重转后可比对是否同一份 */
  docShortId: string;
  createdAt: string;
}

/** 大纲里的一页。用户可改标题、调顺序、增删页。 */
export interface SlideOutlinePage {
  id: string;
  layout: SlideLayout;
  title: string;
  /** 副标题，仅 title/section 版式使用 */
  subtitle: string | null;
  bullets: SlideBullet[];
  /** 图文页的图片；其他版式恒为 null */
  figure: SlideFigure | null;
  /**
   * 用户自由摆放的叠加内容（图片、文本框）。
   *
   * 与 `figure` 的区别：figure 是「这一页的主要配图」，参与版式排版；
   * overlays 是叠在成品页面之上的东西，不参与段落排版，
   * 所以它可以是 0 个、也可以是好几个。
   *
   * 旧数据没有这个字段时为 undefined，按「没有叠加内容」处理。
   */
  overlays?: SlideOverlay[];
}

/**
 * 一条引用（角标）。
 *
 * 同一份资料的同一页可能有多个角标指向同一个位置，这里按知识点去重：
 * 一条知识点一个角标，编号连续，便于在末尾的资料页逐条列出。
 */
export interface SlideCitation {
  /** 角标编号，从 1 开始。界面显示为 ① 或 [1] */
  index: number;
  /**
   * 出处段落 id（`sourceSegments` 的主键）。
   *
   * PPT 现在从**资料原文**生成，出处就是这一段原文；
   * 页码直接取 `SourceSegment.page`，不再经过知识点。
   *
   * 这样一来角标链路少一跳，也不再要求「知识点必须定位成功」——
   * 段落是解析器切出来的，页码必然准确。
   */
  segmentId: string;
  /** 出处资料 */
  sourceId: string;
  sourceTitle: string;
  /** 页码/章节序号 */
  page: number | null;
  chapter: string | null;
  /** 被引用的原文片段，资料页显示前 40 字，便于核对 */
  quote: string;
  /**
   * 旧字段：旧版本 PPT 的角标来自知识点。
   *
   * 保留只为让迁移能把老数据读出来（旧 PPT 打开时不至于报错）。
   * 新生成的 PPT **不再写这个字段** —— 出处一律用 segmentId。
   */
  knowledgePointId?: string;
}

/**
 * 一次导出的记录。
 *
 * 计划书 P4 第 5 条：「重复导出不覆盖旧版本」。
 * 光靠文件名加版本号还不够 —— 用户看不到自己到底导过几次、导的是哪一版。
 * 存下来，界面才能如实显示「已导出 3 次，最近一次 10:32，24 页」。
 */
export interface SlideExportRecord {
  id: string;
  fileName: string;
  /** 这次导出的页数，便于和当前大纲对比出「导出后又改过」 */
  slideCount: number;
  byteSize: number;
  exportedAt: string;
}

/**
 * 学习 PPT。
 *
 * 两段式：先出大纲（status='outline'，用户可改），确认后再生成幻灯片
 * （status='ready'）。这和 P3「先落草稿、人工检查后发布」是同一个思路 ——
 * 让人在花时间导出之前先看一眼结构对不对。
 */
export interface SlideDeck {
  id: string;
  title: string;
  courseId: string | null;
  /** 生成用的资料（可空：也支持手工建的空 PPT） */
  sourceId: string | null;
  /**
   * 配色主题 id（历史字段：旧「生成 PPT」功能用过的配色）。
   *
   * 存 id 而不是存一份色值：色值是渲染层的知识，存进数据会让
   * 「改一套配色」变成「迁移所有历史幻灯片」。该功能已删除，但旧库与
   * 旧备份里仍可能有这个值，读的时候按默认主题处理即可，不要清理。
   *
   * 旧数据没有这个字段时为 undefined，按默认主题处理。
   */
  theme?: string;
  /**
   * 自定义主色（不带 # 的六位十六进制）。可选。
   *
   * 只覆盖强调色（标题装饰线、角标），不动正文色 ——
   * 用户改的是「风格」，不是「让正文变成别的颜色」。
   * 对比度不足时界面会警告但放行，见 theme.ts 的 checkAccent。
   */
  accentColor?: string;
  /** 大纲 / 已确认 */
  status: 'outline' | 'ready';
  /** 大纲页。顺序即幻灯片顺序 */
  pages: SlideOutlinePage[];
  /** 引用表，角标编号 → 出处 */
  citations: SlideCitation[];
  /** 导出历史，按时间正序。数组长度即导出次数 */
  exports: SlideExportRecord[];
  createdAt: string;
  updatedAt: string;
}

/**
 * AI 后端配置。
 *
 * 安全要求（计划书 P5 验收）：凭据不得出现在导出文件、日志、界面截图中。
 * 因此 apiKey 单独存于 `secrets` 存储区，**永不进入备份文件**。
 */
export interface BackendConfig {
  id: string;
  /** 用户可读名称 */
  label: string;
  /** 后端类型：模型 API 直连 / agent 应用接入 */
  kind: 'direct-api' | 'agent-app';
  /** direct-api 的服务商标识，如 deepseek / openai-compatible */
  provider: string;
  /** API 基址（direct-api 使用） */
  baseUrl: string;
  /** 默认模型名 */
  model: string;
  /**
   * 该后端自报支持的能力（P5 要求调用前就告知）。
   *
   * 每一项都必须有代码真的去读它，否则就是假开关。
   * `visionFormula` 由 `OcrService`（src/core/ocr/）读取 —— 勾上它，
   * 扫描件才会真的逐页送进多模态模型识别。
   *
   * 早先这里还有第三项 `webSearch`（联网检索）。它从来没有被读取过：
   * OpenAI 兼容接口没有统一的联网检索写法（各家形状都不同），
   * 所以那个勾选框点了也不会有任何事发生。已按「假控件要么变成真功能、
   * 要么摘掉」的原则移除，不留一个永远没人读的字段。
   */
  capabilities: {
    /** 文字整理：把有文本层的资料整理成知识点 */
    textOrganize: boolean;
    /** 看图识公式：把扫描件逐页渲染后交给多模态模型识别 */
    visionFormula: boolean;
  };
  /** 当前可用状态（P5 要求调用前告知，不做「点了才发现不能用」） */
  status: 'ready' | 'unconfigured' | 'needs-login' | 'expired';
  /** 是否为当前默认后端 */
  isDefault: boolean;
  createdAt: string;
  updatedAt: string;
}

/**
 * 一条待办。
 *
 * ## 为什么学习软件需要这个
 *
 * 「周三前把第三章复习完」这类计划不属于任何一道题、也不属于某份资料 ——
 * 它是**人对时间的安排**。没有它，前面所有功能都只能回答
 * 「现在有什么可做」，回答不了「我本来打算这周做什么」。
 *
 * ## 状态只有两种，不做「进行中」
 *
 * 看板软件常见「待办 / 进行中 / 已完成」三列，但学习任务几乎都是
 * 「做完了/没做完」—— 加一个中间态只会让用户多拖一次鼠标。
 * 所以只有 done 布尔值。将来真需要再加，加字段比删字段容易。
 */
export interface Todo {
  id: string;
  title: string;
  /** 备注（可空） */
  note: string;
  /** 截止日期 YYYY-MM-DD；null 表示不限期 */
  dueAt: string | null;
  done: boolean;
  /** 完成时间；未完成时为 null */
  doneAt: string | null;
  createdAt: string;
  updatedAt: string;
  /** 排序序号：小的在前（用户手动排序用） */
  order: number;
  /**
   * 优先级。
   *
   * 为什么是三档而不是 1–5：学习任务的优先级判断本来就粗
   * （「这个急 / 一般 / 想起来再说」），五档会强迫用户做无意义的区分。
   * 缺失/未知一律当 `normal` —— 旧数据没有这个字段。
   */
  priority?: 'high' | 'normal' | 'low';
  /**
   * 标签（如「数学」「第3章」）。
   *
   * 为什么不做成一个独立的标签表：标签在这里只是筛选用的字串，
   * 没有颜色、没有层级、没有跨对象引用。建表只会多一层维护成本。
   * 去重与规范化在 `TodoService` 里做。
   */
  tags?: string[];
  /**
   * 这条待办是不是一场考试的**考期**（2026-11-21）。
   *
   * ## 为什么考试归待办，不归学习地图
   *
   * 用户原话：「考期这个概念可以和已有的待办功能融合」「学习库页面不是
   * 有插件功能吗？可以放在待办那，后续可以通过小组件放在学习库首页」。
   *
   * 考期本来就长这样：一个名字（「高数期末」）、一个日期、做完了打勾。
   * 待办已经有这三样了 —— 另起一张 `exams` 表只会多一份 CRUD、多一套界面，
   * 而且同一个日期要在两个地方各维护一遍，迟早对不上。
   *
   * ## 为什么是可选、而且不写迁移
   *
   * 旧数据读出来是 `undefined`，而 `undefined` 与 `false` 在这里语义完全一样：
   * **不是考试，就是普通待办**。缺字段本来就该按「普通待办」理解，
   * 所以这个功能不需要任何迁移脚本。
   *
   * 反过来，做成必填布尔就得给每条历史记录补一个 `false` ——
   * 那是一次只为了让类型好看、没有任何用户可见收益、且有写坏真实库风险的
   * 全表写入。可选 += 零迁移。
   *
   * 规范化（只有 `true` 才算考试）在 `TodoService` 的 `normalizeExam` 里做。
   */
  isExam?: boolean;
}

/**
 * 一次专注（番茄钟）记录。
 *
 * ## 为什么落库而不是只存在内存
 *
 * 「今天专注了几轮」是用户坚持的证据。只在内存里数，
 * 关掉窗口就归零 —— 那这个功能只会让人以为自己什么都没做。
 *
 * ## 为什么不叫「番茄」
 *
 * 时长可配置（25/45/50 分钟都有人用），硬叫「番茄」会暗示固定 25 分钟。
 * 界面用语是「专注」，时长由用户选。
 */
export interface FocusSession {
  id: string;
  /**
   * 这一轮进行什么。
   *
   * 自由填写（可为空）。与 Todo 不做外键关联 ——
   * 专注时想专注什么就专注什么，不应该强迫用户先去建一条待办。
   */
  task: string;
  /** 计划时长（秒） */
  plannedSec: number;
  /** 实际专注时长（秒）。中止的轮次小于 plannedSec */
  elapsedSec: number;
  /** 是否完整走完 */
  completed: boolean;
  /** 开始时间 ISO；localDay 是本地日历日，供「今天专注了几轮」直接统计 */
  startedAt: string;
  localDay: string;
  /**
   * 是否属于实况。
   *
   * 用户可能手动补记（「刚才在图书馆专注了 40 分钟」），
   * 那种 elapsedSec 是自报的。留一个标记，统计时能区分。
   */
  manual: boolean;
}

/**
 * 一次模拟考试的记录。
 *
 * ## 为什么要落库，而不是只在内存里算完就丢
 *
 * 「考了多少分」这件事必须能回头看 —— 用户想知道自己是不是在进步，
 * 而只看当次分数看不出趋势。也要能复盘错题。
 *
 * ## 为什么把逐题作答存进来，而不是只存分数
 *
 * 只存分数的话，考完之后点进来看不到「我错了哪几道、当时选了什么」，
 * 复盘就无从谈起。存逐题结果让这个记录变成一份可复盘的卷子。
 *
 * 体积上没问题：一次考试几十道题，一条记录几 KB。
 */
export interface ExamAttempt {
  id: string;
  /** 试卷名（通常是「模拟考试 · 资料名」或题组名） */
  title: string;
  /** 参加了哪些题（按出题顺序） */
  questionIds: string[];
  /** 开始 / 交卷时间 */
  startedAt: string;
  finishedAt: string;
  /** 限时（秒）；0 表示不限时 */
  limitSec: number;
  /** 实际用时（秒） */
  usedSec: number;
  /** 逐题作答结果 */
  answers: ExamAnswer[];
  /** 答对数 / 总题数 */
  correct: number;
  total: number;
  /**
   * 还没评完的题数（2026-11-17 新增，方案 3）。
   *
   * ## 为什么要它
   *
   * 方案 3 让计算题/问答题也能进考场，而这些题交卷时没有结论 ——
   * 要等 AI 评分或用户自评。所以「correct / total」在评完之前
   * **不是最终成绩**。
   *
   * 界面必须据此说清「这份卷子还有 N 题没评」，而不是拿一个
   * 半截分数当最终分（那是在骗人）。统计聚合也要能跳过未评完的卷子。
   *
   * 旧数据没有这个字段 → 视为 0（那时候进考场的全是能自动判分的题）。
   */
  pendingCount?: number;
  /**
   * 是否超时自动交卷。
   *
   * 单独标记而不是只看 usedSec > limitSec：用户主动提前交卷时
   * usedSec 一定小于 limitSec，两者不会混；但超时那一刻的 usedSec
   * 可能因为计时粒度差一两秒，靠比较数值判断不可靠。
   */
  timedOut: boolean;
}

/** 单题的作答结果 */
export interface ExamAnswer {
  questionId: string;
  /** 用户写的答案（选项 key 或文本） */
  response: string;
  /**
   * 判定结果。
   *
   * ## 三态（2026-11-17 起）
   *
   * | 值 | 含义 |
   * |---|---|
   * | true | 判对（自动判分的题，或自评题被评对） |
   * | false | 判错 |
   * | null | **还没评**（自评题刚交卷，等 AI / 用户评） |
   *
   * 在方案 3 之前，essay 类在考场里一律记 null 且**按未答对计**；
   * 现在自评题可以进考场，null 变成「待评分」的真实状态，
   * 交卷时**不能**把它当错 —— 那会先扣一笔冤枉分再让用户改。
   * 见 `ExamAttempt.pendingCount`。
   */
  correct: boolean | null;
  /**
   * 这道题的评分来自哪里（2026-11-17 新增，方案 3）。
   *
   * 为什么要记：用户可能覆盖 AI 的结论，事后要能分清
   * 「当初是谁判的」。统计页与成绩页据此显示来源。
   *
   * 旧数据没有这个字段 —— 按 `correct !== null ? 'auto' : 'pending'` 推。
   */
  gradedBy?: 'auto' | 'ai' | 'self' | 'pending';
  /**
   * AI 给的逐要点比对结果（只对自评题型有值）。
   *
   * 存下来而不是只放内存：用户可能过一会儿才回来看，
   * 或者想对照「AI 当时说了什么」再决定要不要改判。
   * 形状与 `ShortGradeResult` 一致，但不在这里 import（保持 model 无依赖）。
   */
  aiGrade?: {
    coveredCount: number;
    total: number;
    level: 'correct' | 'partial' | 'wrong';
    comment: string;
    points: { text: string; covered: boolean }[];
  } | null;
  /** AI 给的一句点评（冗余便于列表显示；完整内容在 aiGrade 里） */
  aiComment?: string | null;
}

/**
 * 一条学习笔记。
 *
 * ## 为什么挂在「卡片」或「资料」上，而不是独立的笔记本
 *
 * 写笔记的实际场景是：做题时想到「这个结论和上一章那个公式是一回事」，
 * 或者读原文时想给某一段留句话。脱离上下文的笔记本在复习工具里
 * 很少被翻开 —— 而挂在具体卡片/资料上的笔记，复习到那一题时就会看到。
 *
 * `cardId` 与 `sourceId` 至少有一个非空：
 *  - 挂在题目/知识点上：复习时能看到
 *  - 挂在资料上：在阅读器里能看到
 *
 * 两者都为空是不可能的（界面上没有这种入口），但读取时不崩 —— 归到「未关联」。
 */
export interface Note {
  id: string;
  /** 归属卡片（题目或知识点 id）；与 sourceId 至少一个非空 */
  cardId: string | null;
  /** 归属资料 id；与 cardId 至少一个非空 */
  sourceId: string | null;
  /** 笔记正文（纯文本，允许换行） */
  body: string;
  createdAt: string;
  updatedAt: string;
  /**
   * 单调递增的编辑序号。
   *
   * 为什么不能只靠 updatedAt：`new Date().toISOString()` 精度只到毫秒，
   * 连续两次操作（用户手快、或脚本批量写）时间戳会**完全相同**，
   * 于是「最近更新的排前面」排不出先后 —— 列表顺序会抖。
   *
   * 这与 AnswerRecord.sequence 是同一个问题、同一个解法
   * （项目里已经因为毫秒精度踩过一次）。
   */
  sequence: number;
}

/** 应用设置（与学习库一起导出，但不含任何凭据）。 */
export interface AppSettings {
  /** 界面语言，P0 固定 zh-CN */
  locale: 'zh-CN';
  /** 默认出题语言 */
  questionLanguage: 'zh' | 'en';
  /** 是否已看过首次引导 */
  onboarded: boolean;
  /**
   * 计时评分规则（宽容度总档 + 按题型覆盖）。
   *
   * 存成宽松的结构而不是四个秒数：自定义的入口是「判得松还是严」，
   * 具体倍率阈值由 `src/v2/core/grading.ts` 统一推导 ——
   * 这样「按题目长度归一」不会被用户填的固定秒数破坏。
   *
   * 旧备份里没有这个字段，读取时由 `normalizeGradingRules` 兜底成默认值。
   */
  gradingRules: import('../v2/core/grading.ts').GradingRules;
  /**
   * 首页右侧的小组件（2026-11-08）。
   *
   * 原来的固定「下一步」卡片与左侧主区重复显示同一组数字，
   * 改成用户可自定义：座右铭 / 每日一句 / 待办 / 番茄钟。
   *
   * 类型写成 unknown 而不是 HomeWidget[]：
   * model.ts 是最底层的模块，不该 import v2/ui 的类型（会形成循环依赖）。
   * 由 `home-widgets.ts` 的 normalizeWidgets 负责把 unknown 变成可信结构，
   * 坏数据只丢那一个组件，不会让首页白屏。
   */
  homeWidgets?: unknown;
  /**
   * 每日一句的远程端点（2026-11-08）。
   *
   * 空/未设置 = 纯用内置语料（默认）。
   * 填了就以远程为主，**远程失败自动回落到内置语料** ——
   * 首页右侧永远不会因为断网而空一块。
   *
   * 期望返回 JSON，形如 `{ "text": "句子", "author": "出处" }`；
   * 也兼容 `{quote}` / `{content}` / `["句子"]` 几种常见形状（见 daily-quote.ts）。
   */
  dailyQuoteEndpoint?: string;
  /**
   * 已确认的学习顺序路线（2026-11-21）。
   *
   * ## 为什么是 unknown 而不是一个具体类型
   *
   * 与上面 `homeWidgets` 完全同一个理由：`model.ts` 是最底层模块，
   * 不该 import `v2/core/` 里定义的类型（会形成循环依赖）。
   * 由 `v2/core/study-plan-store.ts` 的 `normalizeStudyPlan` 负责把
   * unknown 变成可信结构 —— 坏数据只丢那一条，不会让整页白屏。
   *
   * ## 为什么挂 settings 而不是给 KnowledgePoint 加字段
   *
   * 路线是**一个整体**（「这 30 条按这个顺序排」），不是每条知识点各自的属性。
   * 摊成每条的 `planOrder` 会有两个问题：
   *  1. 要给 KnowledgePoint 加 4 个可选字段，散着存、没法表达「这是一次排序的结果」
   *  2. 重排时得逐条改写全部知识点（一次 105 条写入），
   *     中途失败会留下「一半新一半旧」的路线 —— 那比没有路线更糟
   *
   * 挂 settings 就一次写入，天然原子。
   *
   * ## ⚠️ 依赖一处必修的坑
   *
   * `importBackup` 原来恢复 settings 是逐字段白名单，白名单之外的字段
   * 恢复备份后会丢。这个字段加进来的同一天就修了那个 bug
   * （见 `docs/修复-恢复备份丢settings字段.md`），
   * 并用 4 条回归测试钉住 —— 否则用户换机器后路线会静默消失。
   *
   * ## 零迁移
   *
   * 可选字段，旧库读出来是 `undefined` = 还没排过路线。
   */
  studyPlan?: unknown;
  /**
   * 主题色 id（2026-12-06）。
   *
   * 只存 id，不存色值 —— 「有哪些主题、色值是多少」是渲染层的知识，
   * 存进数据会让「调一个色号」变成「迁移所有用户的设置」。
   * 合法值与默认值见 `src/v2/ui/accent-theme.ts` 的 `ACCENT_THEMES` /
   * `DEFAULT_ACCENT`（默认墨绿）；读的时候一律过 `normalizeAccent`，
   * 坏值/旧备份回到默认，不报错、不白屏。
   *
   * 零迁移：可选字段，旧库读出来是 `undefined` = 用默认主题色。
   */
  accent?: string;
}

export const DEFAULT_SETTINGS: AppSettings = {
  locale: 'zh-CN',
  questionLanguage: 'zh',
  onboarded: false,
  /*
   * 用字面量而不是 import：model.ts 是被最广泛引用的基础模块，
   * 在这里 import grading.ts 会让依赖图绕回 v2（grading 又 import cards），
   * 容易形成循环。结构相同即可，值保持在 grading.ts 单一来源。
   */
  gradingRules: { strictness: 'standard', perKind: {} },
};

/**
 * 存储层里的设置记录。
 *
 * 设置本身是一个单例，但所有分区都以 `id` 为主键（导入备份时靠它覆盖），
 * 所以这里显式带上 id，而不是在存储代码里到处 as 断言。
 */
export interface SettingsRecord extends AppSettings {
  id: string;
}

/**
 * 学习库元信息。
 * 一个学习库 = 一个可整体导出/导入的单元（P0 交付要求）。
 */
export interface LibraryMeta {
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
  schemaVersion: number;
}

/**
 * 回收站里的一条记录（2026-11-08）。
 *
 * ## 为什么存的是「整条记录的副本」而不是一个 id
 *
 * 删除要**真的把原记录从它的分区里拿走**——否则列表、搜索、出题
 * 到处都要加 `if (!deleted)` 判断，漏一处就冒出「已删除但还能用」的怪现象。
 * 拿走之后要能还原，就只能把整条记录序列化存进回收站。
 *
 * 代价是回收站会占空间。这可以接受：
 *  - 知识点/题目都是几 KB 的文本，一百条才几百 KB
 *  - 30 天自动清，不会无限长
 *  - **资料插图不进来**（几十 MB 的二进制，见下面 excluded 的说明）
 *
 * ## 为什么不给每个模型加 deletedAt 字段（软删除）
 *
 * 那样每个读取路径都要过滤。项目里已经有过「answerRecords 分区是空的、
 * v2 从不写它」这种遗留，软删除标记一旦漏过滤就会静默复活数据。
 * 硬删除 + 独立回收站，语义只有一处。
 */

/**
 * 一张记忆闪卡（2026-11-10；2026-11-14 按用户反馈改成独立卡）。
 *
 * ## ⚠️ 2026-11-14 的重要修正：闪卡是**独立内容**，不是引用
 *
 * 用户反馈原话：
 * > 「错题闪卡和知识闪卡不能直接调用知识库里的知识点或是错题库的错题。
 * >  应该由用户自己选择知识点或是错题做成闪卡，而且闪卡是独立的，
 * >  不会因错题或是知识点的消失而消失。」
 *
 * 上一版把闪卡做成了「指向知识点的引用」：正面文本从知识点 `statement`
 * 冗余抄一份，背面靠知识点的 `quotes` 动态取，读取时还要校验
 * 「原知识点还在不在」，删了就标「来源已删」。
 *
 * 那是错的。**一个会随来源消失而残缺的东西不是闪卡，是个视图。**
 * 现在：
 *  - 建卡时把内容**抄进来**（正面/背面都是完整独立文本）
 *  - 建完就与来源无关，来源删了它一个字都不变
 *  - 用户可随时改正面/背面
 *  - `sourceKind` / `sourceId` 只用于**追溯来源**（"这张卡是从哪来的"），
 *    删掉它们不影响卡片本身
 *
 * ## 为什么用可选字段而不是新分区
 *
 * 项目对「加字段 vs 加分区」有明确先例（见 NotemarkImage 那段注释）：
 * 新分区要动迁移四件套（STORES / BACKUP_STORES / StoreRecordMap /
 * StoreName），可选字段对旧数据天然兼容 —— 读不到就是 `undefined`，
 * 不触发任何迁移。这里只是给已有的 flashcards 加几个可选字段。
 *
 * ## 旧数据怎么办
 *
 * 旧卡（只有 knowledgePointId + frontText + backNote）依然能读：
 *  - `backText` 缺失 → 回落到 `backNote`
 *  - `sourceKind` 缺失 → 按有 knowledgePointId 判定为 'point'
 * 读取方按「有就用，没有就回落」处理，不编造，也不强制迁移。
 */
export interface Flashcard {
  /** `fc_<uuid>` */
  id: string;
  /**
   * 正面（问题/提示）。**完整内容，不再从别处取。**
   *
   * 旧字段名沿用 `frontText`（界面上叫「正面」），
   * 避免为了改名而迁移全部旧数据。
   */
  frontText: string;
  /**
   * 背面（答案/解释），完整内容（2026-11-14 新增，可选）。
   *
   * 旧卡没有这个字段，读取时回落到 `backNote`。
   */
  backText?: string | null;
  /**
   * 背面补充（旧字段，保留兼容）。
   *
   * 上一版用它存「用户自己加的一句提示」，背面主体靠知识点引文。
   * 现在背面主体是 `backText`；这个字段仍保留，旧卡读得到。
   */
  backNote: string | null;
  /**
   * 这张卡是从哪来的（**仅用于追溯，删了不影响卡片内容**）。
   *
   * - `point`：从知识库挑的知识点
   * - `wrong`：从错题挑的题
   * - `manual`：用户从空白自己写的
   * - `ai`：AI 帮忙生成的
   *
   * 旧卡没有这个字段 → 读取时按 `knowledgePointId` 是否存在推断。
   */
  sourceKind?: 'point' | 'wrong' | 'manual' | 'ai';
  /**
   * 来源 id（知识点 id 或题目 id）。**只是线索，不是依赖。**
   *
   * 与 `knowledgePointId` 的区别：那个是旧字段、语义是「必须指向一个
   * 知识点」（读不到就标来源已删）。这个是纯追溯用的，可以指向题目，
   * 也可以指向一个已经被删掉的对象 —— 卡片照样完整。
   */
  sourceId2?: string | null;
  /**
   * 追溯用的知识点 id（旧字段，保留兼容）。
   *
   * ⚠️ 新代码不要依赖它来判断「卡片是否有效」——
   * 闪卡是独立的，知识点没了不影响卡片。
   */
  knowledgePointId?: string;
  /**
   * 这张卡是怎么来的。
   *
   * - `ai`：AI 生成的（用户确认后入库）
   * - `user`：用户自己写的
   *
   * 为什么记这个：以后可以「只看 AI 挑的」或「重新让 AI 挑一遍」，
   * 也可以让用户知道哪几张是自己加的、删起来更放心。
   */
  origin: 'ai' | 'user';
  /**
   * 归属资料（冗余，仅追溯用）。
   *
   * 从知识点抄来的，用于「按资料看闪卡」而不用反查知识点表。
   * 知识点可能没有 sourceId（手工录入的），那时这里也是 null。
   */
  sourceId: string | null;
  /**
   * 用户自己打的标签（2026-11-23，用户要求）。
   *
   * 用户原话：「可以去掉手写的闪卡这一栏，让用户在编写完成后
   * 通过选择标签决定闪卡存放位置。」
   *
   * ## 它决定什么
   *
   * - 界面上：标签是筛选维度之一（与「所属资料」是两个独立维度 ——
   *   资料决定分组显示，标签决定用户自己的归档口径）
   * - 导出时：每个标签写成一节 `#flashcards/<标签>`，
   *   Obsidian 的 Spaced Repetition 插件按嵌套标签分卡组
   *   （官方文档：单个文件可含多个标签，一个标签的作用域到下一个标签出现为止）
   *
   * ## 为什么是可选字段而不是必填
   *
   * 旧库里的卡没有这个字段。可选 + 读取时按 `?? []` 处理，**不需要迁移** ——
   * 与 `backText` 当年同一个做法。没打标签的卡照样显示、照样导出
   * （落进默认卡组），导出时如实告诉用户有几张没打标签。
   */
  tags?: string[];
  /**
   * 卡型：问答（默认）还是填空挖空（2026-11-23）。
   *
   * - `qa`：正面问、背面答（现有全部卡都是这种）
   * - `cloze`：正面含 `==挖空==`，界面上点空白位显形，
   *   导出时原样带 `==…==` —— Obsidian SR 插件的填空卡片直接认
   *
   * 可选 + 缺省按 `qa`：**不需要迁移**。
   * 注意它只是**渲染与导出的分叉依据**，文本仍存在 frontText/backText，
   * 所以用户可以随时把挖空标记删掉退回普通卡，内容不丢。
   */
  format?: 'qa' | 'cloze';
  createdAt: string;
  updatedAt: string;
}

/**
 * 提问式复习的一条记录（2026-11-10）。
 *
 * ## 为什么单独一个分区而不是塞进 answerRecords
 *
 * `answerRecords` 绑定 `questionId` / `deckId` —— 那是「题目」的作答记录。
 * 提问式复习的问题是 AI 现生成的、不属于任何题组，硬塞进去会把
 * 「这题我答错过几次」的统计口径搞乱。
 *
 * ## 为什么必须存判定依据
 *
 * AI 判「记忆错误 vs 理解偏差」的准确度靠不住（见 oral-review.ts 注释）。
 * 存下它引用的原文 + `quoteVerified`，用户以后回看时能自己判断
 * 「这次判定可信吗」，而不是只看到一句结论。
 */
export interface OralReviewRecord {
  /** `oral_<uuid>` */
  id: string;
  /**
   * 提问范围的说明，如「第 9 页 · 1.2 离散时间信号」「整库随机」。
   *
   * 存字符串而不是结构化 scope：记录是给人看的，一个可读的来源
   * 比一个能反查的 id 更有用（资料可能已经被删）。
   */
  scopeLabel: string;
  /** 资料 id（跳回原文用）；整库随机且素材来自知识点时可能为空 */
  sourceId: string | null;
  /** 页码（跳回原文用） */
  page: number | null;
  /** 原文片段（跳回原文定位用的引文） */
  quote: string | null;
  /** AI 出的问题 */
  question: string;
  /** 用户的回答 */
  answer: string;
  /** 判定类别 */
  verdict: 'correct' | 'memory' | 'understanding';
  /** AI 引用的原文依据（逐字） */
  quotedFromSource: string;
  /**
   * 引文是否真的在材料里找到过。
   *
   * false = 模型编了依据或没给。界面要标出来，
   * 否则用户会把一个可能是错的结论当成权威。
   */
  quoteVerified: boolean;
  /** 针对这次回答的说明 */
  explanation: string;
  /** 正确答案与纠错（2026-12-12 之前的旧记录里是一段「正确的说法」） */
  correction: string;
  /**
   * 这次回答**几乎没有可判的证据**（没作答 / 只写了「不知道」）。
   *
   * 可选字段：旧记录没有它，一律当 false。
   * 存下来是为了回看时别把「没答」显示成「记错了」——
   * 程序总得给一条记录配一个 verdict，但那不等于判过。
   */
  noEvidence?: boolean;
  /**
   * 保存形态。
   *
   * - `full`：连同完整原文一起留
   * - `brief`：只留说明与纠正（原文不留）
   *
   * 用户主动保存时二选一；系统设置开了自动保存则一律 `brief`。
   */
  savedAs: 'full' | 'brief';
  /** 完整原文（savedAs==='full' 时才有值） */
  fullText: string | null;
  createdAt: string;
}
export interface TrashRecord {
  /** `trash_<uuid>` */
  id: string;
  /**
   * 原来属于哪个分区（`sources` / `knowledgePoints` / `decks` / ...）。
   *
   * 存分区名而不是实体类型名：还原时直接 `put(kind, payload)`，
   * 不用维护一张「类型 → 分区」的映射表（那张表迟早会漏一项）。
   */
  kind: TrashKind;
  /** 原记录的自增展示用 id（等于 payload.id） */
  originalId: string;
  /** 给用户看的标题，删除后原记录就没了，得先记下来 */
  title: string;
  /** 一句话说明它是什么，列表里区分「3 个知识点」这类 */
  summary: string;
  /**
   * 原记录的完整副本（JSON 可序列化）。
   *
   * 类型是 unknown 而不是联合类型：还原时按 kind 分支断言。
   * 用联合类型会让 `put(kind, payload)` 的泛型推断变复杂，
   * 而这里的安全性由 kind 与 payload 的写入端保证（见 TrashService）。
   */
  payload: unknown;
  /**
   * 连带删除的附属记录（2026-11-08）。
   *
   * 删一份资料时，它的正文段、注释、插图会一起被清掉。若只还原资料本身，
   * 用户拿回一份「有标题、没内容」的空壳——那比不还原更让人困惑。
   *
   * 所以附属记录也一起存进来。但**大二进制不进**（见 skipped 说明）。
   */
  attachments: Array<{ kind: TrashKind; payload: unknown }>;
  /**
   * 没有收进回收站的东西，如实记下原因。
   *
   * 典型：资料的 `sourceFiles`（几十 MB 原始 PDF）与 `sourceImages`
   * （插图二进制）。把它们塞进回收站会让库膨胀几倍，而它们**都能重新生成**
   * （PDF 用户有原文件、插图能从 PDF 重新裁）。
   *
   * 不静默丢弃——列表里明说「原始 PDF 未保留，还原后需要重新导入」。
   */
  skipped: Array<{ what: string; reason: string }>;
  /** 删除时间（ISO）。过期判定从这一刻算 30 天 */
  deletedAt: string;
  /** 彻底删除的时间点：deletedAt + 30 天。冗余存一份便于排序与查询 */
  expiresAt: string;
}

/** 回收站能接纳的分区 */
export type TrashKind =
  | 'sources'
  | 'sourceSegments'
  | 'sourceAnnotations'
  | 'knowledgePoints'
  | 'decks'
  | 'questions'
  | 'notes'
  | 'todos'
  | 'flashcards'
  | 'generationRuns';

/**
 * 备份文件结构。
 *
 * 刻意**不包含** secrets：凭据不进导出文件是 P5 的硬性验收项。
 */
export interface LibraryBackup {
  /** 固定标记，导入时校验，防止误传其他 JSON */
  format: 'openleaner-library';
  schemaVersion: number;
  exportedAt: string;
  meta: LibraryMeta;
  settings: AppSettings;
  courses: Course[];
  sources: Source[];
  /** 切分后的正文。跟资料一起备份，否则恢复后「点回原文」全失效 */
  sourceSegments: SourceSegment[];
  /**
   * 用户手写的页面注释。
   *
   * 进备份的理由：这是用户自己画的内容，不像 sourceFiles 那样
   * 能从原文件重新渲染。丢了就真的找不回来。
   */
  sourceAnnotations?: SourceAnnotation[];
  /**
   * 复习进度与历史（v2 新增）。
   *
   * 可选是为了兼容旧备份：2026-11-06 之前的备份没有这两个字段。
   * 导入时按空数组处理，不让旧备份因为缺字段而导入失败。
   */
  reviewRecords?: import('../v2/core/review-service.ts').ReviewRecord[];
  reviewLogs?: import('../v2/core/review-service.ts').ReviewLog[];
  knowledgePoints: KnowledgePoint[];
  /** 生成任务记录。跟知识点一起备份，否则恢复后看不到「这批是哪次跑的、花了多少」 */
  generationRuns: GenerationRun[];
  decks: Deck[];
  questions: Question[];
  /** 作答记录。跟题一起备份，否则恢复后错题本全空 */
  answerRecords: AnswerRecord[];
  slideDecks: SlideDeck[];
  /**
   * 用户插入到 PPT 里的图片。
   *
   * 进备份：这些是用户从自己电脑里选的文件，丢了就找不回来，
   * 和 sourceFiles（能从原 PDF 重新渲染）性质不同。
   */
  slideImages: SlideImageRecord[];
  /**
   * 资料正文里的插图（MinerU 转换出来的）。
   *
   * **不进备份**。理由和 sourceFiles 同类：这些图是从原 PDF 按 bbox
   * 重新裁出来的，能重新生成；而一份几百页的书插图上百 MB，
   * 会把备份文件撑到不可用（备份是给用户换机器用的，不是归档）。
   *
   * 恢复备份后这些资料就没有插图，阅读器如实不显示 ——
   * 与 sourceFiles 恢复后 fileStored=false 的处理方式一致。
   */
  sourceImages?: SourceImageRecord[];
  /**
   * 回收站。
   *
   * 进备份：用户手滑删掉的东西，换机器后还想找回来。
   * 里面只有文本记录（数 KB/条），不会撑大备份 —
   * 大二进制（原始 PDF、插图）刻意不收，见 TrashRecord.skipped。
   */
  trash?: TrashRecord[];
  /**
   * 记忆闪卡（2026-11-10）。
   *
   * 进备份：纯文本（正面那句话 + 少量元数据），几十字节/条。
   * 而且它是**用户挑选过的东西** —— 换机器后要重新挑一遍太糟。
   */
  flashcards?: Flashcard[];
  /**
   * 提问式复习记录（2026-11-10）。
   *
   * 进备份：这是「我错在哪」的记录 —— 用户回头复盘的依据，
   * 换机器后比闪卡本身更值得留着。纯文本，几 KB/条。
   */
  oralReviews?: OralReviewRecord[];
  backends: BackendConfig[];
  /**
   * 用量统计。跟库一起备份：换机器后账单不该归零。
   *
   * 注意这不违反「凭据不进备份」——这里只有「哪天用了多少 token」，
   * 不含 Key、不含任何请求内容。
   */
  usageRecords: UsageRecord[];
  /**
   * 学习笔记。
   *
   * 可选以兼容旧备份（v10 及之前的备份没有这个字段），
   * 导入时按空数组处理 —— 不让旧备份因为缺一个字段而导入失败。
   */
  notes?: Note[];
  /** 模拟考试记录。可选以兼容旧备份，导入时按空数组处理。 */
  examAttempts?: ExamAttempt[];
  /** 待办。可选以兼容旧备份。 */
  todos?: Todo[];
  /**
   * 专注记录（番茄钟）。
   *
   * 可选以兼容旧备份（v13 及之前没有这个字段），导入时按空数组处理。
   * 进备份的理由与 todos 相同：这是用户坚持的证据，换机器不该归零。
   */
  focusSessions?: FocusSession[];
}

// ---------------------------------------------------------------------------
// 资料页面注释（画笔 + 文本框）
// ---------------------------------------------------------------------------

/**
 * 笔形。
 *
 * 每种笔不是简单的粗细差别，而是**渲染方式**不同：
 *  - pen      钢笔：随速变粗细（压感模拟），边缘清晰
 *  - marker   马克笔：方头、半透明叠加，划重点用
 *  - highlighter 荧光笔：更宽更淡，垫在文字下面
 *  - pencil   铅笔：轻微抖动 + 颗粒感，草稿感
 *  - laser    激光笔：高亮但不落墨（默认不留存，松手即散）
 */
export type PenKind = 'pen' | 'marker' | 'highlighter' | 'pencil' | 'laser';

/** 一笔画笔笔迹。一次按下-拖动-抬起算一笔 */
export interface InkStroke {
  /** 笔迹内的点，坐标是页面比例（0~1） */
  points: { x: number; y: number }[];
  /** 线的颜色，形如 `#e11d48` */
  color: string;
  /** 线的粗细，以页面宽度的比例表示（0~1）。这样缩放时不跟着变粗 */
  width: number;
  /**
   * 笔形。缺省视为 'pen'。
   *
   * 为什么用枚举而不是 `highlighter?: boolean`：
   * 布尔只能表达「是不是荧光笔」，加第三种笔就表达不了。
   * 早先的布尔字段保留兼容（见 renderStroke 里的回退）。
   */
  kind?: PenKind;
  /**
   * @deprecated 用 kind: 'highlighter' 代替。
   * 保留是为了让 2026-11-06 之前存下的注释还能正常显示。
   */
  highlighter?: boolean;
}

/** 图形种类 */
export type ShapeKind = 'line' | 'arrow' | 'rect' | 'ellipse';

/**
 * 一个图形元素（直线、箭头、矩形、椭圆）。
 *
 * 与笔迹分开存而不是「用笔迹模拟」：
 * 图形必须是**矢量**的 —— 缩放后重画才不糊，擦除时也是一个整体。
 * 用笔迹拼矩形的话，放大到 300% 边缘会有锯齿。
 */
export interface ShapeElement {
  id: string;
  kind: ShapeKind;
  /** 起点（比例）。矩形/椭圆是一组对角 */
  x1: number;
  y1: number;
  /** 终点（比例） */
  x2: number;
  y2: number;
  color: string;
  /** 线宽，页面宽度比例 */
  width: number;
  /** 填充色，null 表示不填充 */
  fill: string | null;
}

/** 页面上的一类注释 */
export interface SourceAnnotation {
  id: string;
  sourceId: string;
  /** 页码，从 1 开始。与 SourceSegment.page 对齐 */
  page: number;
  /** 画笔笔迹集合 */
  strokes: InkStroke[];
  /** 文本框 */
  texts: TextNote[];
  /**
   * 图形元素（线/箭头/矩形/椭圆）。
   *
   * 可选是为了兼容 2026-11-06 之前存下的记录 ——
   * 那些记录里没有这个字段，读出来是 undefined，
   * 各处按 `?? []` 处理。
   */
  shapes?: ShapeElement[];
  /**
   * 文本标记（高亮/下划线/删除线）。
   *
   * 与 strokes 分开存：strokes 是坐标锚定的手写，textMarks 是文本锚定的
   * 对原文的标记。两者定位机制完全不同，混在一起会让渲染与命中判定都变复杂。
   * 可选是为了兼容 2026-11-06 之前存下的记录。
   */
  textMarks?: TextMark[];
  createdAt: string;
  updatedAt: string;
}

/**
 * 文本选中标记的种类。
 *
 * 与手写笔迹分开：这是**对原文文字的标记**，靠文本锚点定位，
 * 不是坐标。换字号、换窗口宽度后仍然落在同一句话上 ——
 * 手写笔迹做不到这一点（它是画在某个像素位置的）。
 */
export type TextMarkKind = 'highlight' | 'underline' | 'strikethrough' | 'note';

/**
 * 为什么备注（`note`）也是一种 mark，而不是另开分区（2026-11-11）
 *
 * 用户要「划选备注」：对一段文字留一句话。它在结构上与高亮**完全同构** ——
 * 都是「某页某处的字符区间 + 一段用户文字」，只是没有底色。
 * 若另开一个 notes 分区，会得到两份几乎一样的锚点逻辑
 * （消歧、回查、迁移），而且两边容易写出不一致的定位行为。
 *
 * 区别只在**渲染方式**：
 *  - highlight / underline / strikethrough → 给文字本身加样式
 *  - note → 不动文字，在段落右侧画一个小圆点
 *
 * 这样同一段文字可以**同时**有高亮和备注、互不覆盖，
 * 正是用户担心的「不要与被批注部分冲突」。
 *
 * 整页备注也用 note，但 anchor 指向整段（start=0 / end=段长），
 * 由界面按 `isWholePageNote()` 区分显示位置（页脚而非行内）。
 */

/**
 * 文本锚点：把标记钉在「某一段文字的某个位置」上。
 *
 * ## 为什么要两个选择器（W3C Web Annotation 的做法）
 *
 * 单靠字符偏移不够稳：资料重新解析（比如 OCR 补全了正文）后，
 * 偏移量就全变了，标记会漂到别处。
 * 单靠引用文字也不够稳：同一句话在一页里可能出现多次。
 *
 * 两个一起用：
 *  - `position` 快速定位（O(1)）
 *  - `quote.exact` + 前后文校验；对不上就全文找 exact 的最近匹配
 *
 * 这套思路来自 W3C Web Annotation 的 TextQuoteSelector +
 * TextPositionSelector，Zotero 与 Hypothesis 都是这么做的。
 */
export interface TextAnchor {
  /** 页码（从 1 开始）。与 SourceSegment.page 对齐 */
  page: number;
  /** 精确引用的原文，逐字 */
  exact: string;
  /** 前若干字，用于消歧 */
  prefix: string;
  /** 后若干字，用于消歧 */
  suffix: string;
  /** 该页纯文本中的字符偏移，起点 */
  start: number;
  /** 该页纯文本中的字符偏移，终点（开区间） */
  end: number;
}

/** 一条文本标记 */
export interface TextMark {
  id: string;
  kind: TextMarkKind;
  anchor: TextAnchor;
  /** 标记颜色（#rrggbb）。不填按 kind 用默认色 */
  color?: string;
  /** 用户给这条标记写的批注（可选）—— NoteIn 的「备注」就是它 */
  note?: string;
  /**
   * 备注附带的图片（2026-11-11）。data URI，与插图（SourceImageRecord.dataUri）同一形式。
   *
   * ## 为什么用可选字段而不是新分区
   *
   * 它只是备注的一个附件，生命周期与备注完全一致（随备注删除而消失）。
   * 新建一个分区要动迁移三件套（STORES / BACKUP_STORES / StoreRecordMap /
   * StoreName），风险与本收益不成比例。
   *
   * 可选字段对旧数据天然兼容：没有这个字段的记录读出来就是 `undefined`，
   * 不触发任何迁移。
   *
   * ## 为什么存 byteSize
   *
   * data URI 存进 IndexedDB 后会比原文件大约 33%（base64）。
   * 界面要能如实告诉用户「这条备注带图，占了多少」，
   * 也要能拒绝过大的图（见 MAX_NOTE_IMAGE_BYTES）。
   */
  image?: NotemarkImage;
  createdAt: string;
}

/** 备注附图（2026-11-11） */
export interface NotemarkImage {
  /** `data:image/...;base64,...` */
  dataUri: string;
  /** 原始图片字节数（不含 base64 膨胀），用于显示占用与限额判断 */
  byteSize: number;
  width: number;
  height: number;
}

/**
 * 备注附图的大小上限（字节）。
 *
 * 2MB（2026-11-11 晚用户定的）。原先是 512KB，
 * 理由是「手机截屏通常 200–400KB」，但用户要贴教材整页扫描，那种更大。
 *
 * base64 后约 2.7MB，存进 IndexedDB 仍属可接受
 * （相对整个库几十 MB 的量级，单条备注图不会成为瓶颈）。
 * 超过就明确拒绝并提示，而不是静默压缩 —— 静默改变用户给的图会让人困惑。
 */
export const MAX_NOTE_IMAGE_BYTES = 2 * 1024 * 1024;

/** 页面上的一个文本框 */
export interface TextNote {
  id: string;
  /** 文本内容 */
  text: string;
  /** 位置：左上角 + 尺寸，全部是页面比例（0~1） */
  x: number;
  y: number;
  w: number;
  h: number;
  /** 字号，以页面高度的比例表示，缩放时不跟着变 */
  fontSize: number;
  /** 文字颜色 */
  color: string;
  /** 背景色，null 表示透明（只看字，不挡原文） */
  background: string | null;
}

