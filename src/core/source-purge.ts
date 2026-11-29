import type {
  AnswerRecord,
  Deck,
  Flashcard,
  GenerationRun,
  KnowledgePoint,
  Note,
  OralReviewRecord,
  Question,
  SlideDeck,
} from './model.ts';
import type { StorageAdapter, StoreName } from './storage/types.ts';

/**
 * 删资料时的「关联产物」清理（2026-11-30，用户要求）。
 *
 * ## 为什么单独一个服务，而不塞进 SourceService
 *
 * `SourceService.remove()` 管的是「这份资料的正文/原件/手写批注」——
 * 它的级联范围到 `sourceSegments / sourceFiles / sourceImages /
 * sourceAnnotations` 为止，这是有意的（注释里写了原因）。
 *
 * 而由这份资料**派生**出来的东西散在六个分区里：知识点、题组、题目、
 * 闪卡、笔记、复习记录、PPT、运行记录、提问复习记录。它们各自属于
 * 别的服务（KnowledgeService / DeckService / FlashcardService …）。
 * 把这一大片塞进 SourceService 会让「资料服务」反过来依赖出题与闪卡的
 * 数据结构 —— 那是层次颠倒。
 *
 * 所以这里只做一件事：**按 sourceId 把这些派生记录找出来、删掉、如实计数**。
 * 界面拿到计数后在确认框里写清楚「会一起删掉多少东西」，而不是只说「确定吗」。
 *
 * ## 为什么不进回收站
 *
 * 回收站（`TrashService`）能接纳的分区只有 TrashKind 里那十种，
 * 不含闪卡之外的笔记/PPT/复习记录/作答记录；而且一次删几十上百条派生记录
 * 会往回收站里灌几百行，用户根本分不清哪几条是同一次删除。
 *
 * 所以这条路径**永久删除**，并在确认框里明说（「一并删掉，不能撤销」）。
 * 资料本身仍然走 `SourceService.remove()` —— 它照旧可以还原；
 * 但还原回来的是一份「没有知识点」的资料，这一点在确认框里也要讲清楚。
 */

/** 一份资料派生出来的东西，按分区计数 */
export interface SourceArtifactCounts {
  knowledgePoints: number;
  decks: number;
  questions: number;
  flashcards: number;
  notes: number;
  runs: number;
  oralReviews: number;
  slideDecks: number;
  /** 复习记录（间隔复习的进度）*/
  reviewRecords: number;
  /** 作答记录（错题本的数据来源）*/
  answerRecords: number;
}

export const NO_ARTIFACTS: SourceArtifactCounts = {
  knowledgePoints: 0,
  decks: 0,
  questions: 0,
  flashcards: 0,
  notes: 0,
  runs: 0,
  oralReviews: 0,
  slideDecks: 0,
  reviewRecords: 0,
  answerRecords: 0,
};

/** 加起来一共多少条记录（不含「题组里包含的题目」的重复计数）*/
export function totalArtifacts(counts: SourceArtifactCounts): number {
  return (
    counts.knowledgePoints +
    counts.decks +
    counts.flashcards +
    counts.notes +
    counts.runs +
    counts.oralReviews +
    counts.slideDecks +
    counts.reviewRecords +
    counts.answerRecords
  );
}

/** 有没有东西会被一并删掉（没有时确认框不该给第二个按钮）*/
export function hasArtifacts(counts: SourceArtifactCounts): boolean {
  return totalArtifacts(counts) > 0 || counts.questions > 0;
}

/**
 * 一句话描述会删掉什么，给确认框直接用。
 *
 * 只列**非零**的项：一份只整理过知识点的资料不该被告知「还会删 0 个题组」。
 * 题组写成「3 个题组（共 24 道题）」，因为用户心里的单位是题组，
 * 但「一并删掉」时题目才是真正消失的东西。
 */
export function describeArtifactCounts(counts: SourceArtifactCounts): string {
  const parts: string[] = [];
  if (counts.knowledgePoints > 0) parts.push(`${counts.knowledgePoints} 个知识点`);
  if (counts.decks > 0) {
    parts.push(
      counts.questions > 0
        ? `${counts.decks} 个题组（共 ${counts.questions} 道题）`
        : `${counts.decks} 个题组`,
    );
  } else if (counts.questions > 0) {
    parts.push(`${counts.questions} 道题`);
  }
  if (counts.flashcards > 0) parts.push(`${counts.flashcards} 张闪卡`);
  if (counts.notes > 0) parts.push(`${counts.notes} 条笔记`);
  if (counts.slideDecks > 0) parts.push(`${counts.slideDecks} 份 PPT`);
  if (counts.oralReviews > 0) parts.push(`${counts.oralReviews} 条提问复习记录`);
  if (counts.reviewRecords > 0) parts.push(`${counts.reviewRecords} 条复习记录`);
  if (counts.answerRecords > 0) parts.push(`${counts.answerRecords} 条作答记录`);
  if (counts.runs > 0) parts.push(`${counts.runs} 条任务记录`);
  return parts.join('、');
}

/** 待删记录（收集阶段的结果，purge 直接照单删）*/
interface PurgePlan {
  counts: SourceArtifactCounts;
  ids: {
    knowledgePoints: string[];
    decks: string[];
    questions: string[];
    flashcards: string[];
    notes: string[];
    runs: string[];
    oralReviews: string[];
    slideDecks: string[];
    reviewRecords: string[];
    reviewLogs: string[];
    answerRecords: string[];
  };
}

export class SourcePurgeService {
  constructor(private readonly storage: StorageAdapter) {}

  /**
   * 只数不删（确认框打开时调）。
   *
   * 与 purge() 用同一个收集函数：数出来的和删掉的必须一致，
   * 否则确认框写着「12 个知识点」、删完却少了两个，用户没法信这个界面。
   */
  async count(sourceId: string): Promise<SourceArtifactCounts> {
    const plan = await this.collect(sourceId);
    return plan.counts;
  }

  /**
   * 删掉这份资料派生出来的一切，返回**实际删掉的**条数。
   *
   * 顺序讲究：先删叶子（作答记录、复习记录、题目），再删容器（题组、知识点）。
   * 反过来的话中途失败会留下「有题组没题目」——界面上看起来是空的，
   * 却仍然占着位置、还能被统计到。这里宁可留「有题目没题组」（题组页
   * 显示不出来，用户再删一次即可），也不留指向不存在题组的孤儿。
   */
  async purge(sourceId: string): Promise<SourceArtifactCounts> {
    const plan = await this.collect(sourceId);
    const { ids } = plan;

    const drop = async (store: StoreName, list: string[]) => {
      for (const id of list) {
        await this.storage.remove(store, id);
      }
    };

    await drop('answerRecords', ids.answerRecords);
    await drop('reviewRecords', ids.reviewRecords);
    await drop('reviewLogs', ids.reviewLogs);
    await drop('questions', ids.questions);
    await drop('decks', ids.decks);
    await drop('flashcards', ids.flashcards);
    await drop('notes', ids.notes);
    await drop('oralReviews', ids.oralReviews);
    await drop('slideDecks', ids.slideDecks);
    await drop('knowledgePoints', ids.knowledgePoints);
    await drop('generationRuns', ids.runs);

    return plan.counts;
  }

  /**
   * 收集：读八个分区，按 sourceId / 归属关系捞出待删记录。
   *
   * 归属关系写在这里，就是「什么算这份资料的产物」的唯一定义：
   *  - 题组看 `Deck.sourceId`
   *  - 题目看 `Question.deckId`（题目自己没有 sourceId）
   *  - 闪卡看 `Flashcard.sourceId`，**也看 `knowledgePointId`** ——
   *    老卡只有知识点 id、没有 sourceId（见 model.ts 的 Flashcard 注释）
   *  - 复习记录与作答记录没有 sourceId，只能按 cardId / questionId 反查
   *
   * 故意**不碰** slideImages：里面是 PPT 用到的图片二进制，没有归属字段，
   * 按 deck 反查会漏，删错又会毁掉别的 PPT 的图。留成孤儿不影响显示，
   * 只是占一点空间（与 sourceImages 不同，那批在 SourceService 里删了）。
   */
  private async collect(sourceId: string): Promise<PurgePlan> {
    const [points, deckRows, questionRows, cardRows, noteRows, runRows, oralRows, slideRows] =
      await Promise.all([
        this.storage.getAll('knowledgePoints'),
        this.storage.getAll('decks'),
        this.storage.getAll('questions'),
        this.storage.getAll('flashcards'),
        this.storage.getAll('notes'),
        this.storage.getAll('generationRuns'),
        this.storage.getAll('oralReviews'),
        this.storage.getAll('slideDecks'),
      ]);

    const bySource = <T extends { sourceId?: string | null }>(rows: T[]): T[] =>
      rows.filter((r) => r.sourceId === sourceId);

    const pointsOfSource = bySource(points);
    const pointIds = new Set(pointsOfSource.map((p) => p.id));
    const decksOfSource = bySource(deckRows);
    const deckIds = new Set(decksOfSource.map((d) => d.id));
    const questionsOfSource = questionRows.filter((q) => deckIds.has(q.deckId));
    const questionIds = new Set(questionsOfSource.map((q) => q.id));

    /*
     * 闪卡两条来源：显式 sourceId，或指向本资料的知识点。
     * 只看 sourceId 会漏掉 2026-11-14 之前建的卡（那时没有这个字段）。
     */
    const flashcardsOfSource = cardRows.filter(
      (f) => f.sourceId === sourceId || (f.sourceId == null && f.knowledgePointId != null && pointIds.has(f.knowledgePointId)),
    );

    const notesOfSource = bySource(noteRows);
    const runsOfSource = bySource(runRows) as GenerationRun[];
    const oralOfSource = bySource(oralRows);
    const slidesOfSource = bySource(slideRows);

    /*
     * 复习记录/作答记录按卡片 id 反查。
     *
     * 复习记录的 id 是 `rv:${cardId}`（见 v2/core/review-service.ts），
     * 但这里按记录里的 cardId 字段过滤，不解析 id 前缀 ——
     * 前缀是那个服务的内部分约定，改一次这里就悄悄失效了。
     */
    const cardIdSet = new Set<string>([...pointIds, ...questionIds]);
    const [reviewRows, logRows, answerRows] = await Promise.all([
      this.storage.getAll('reviewRecords'),
      this.storage.getAll('reviewLogs'),
      this.storage.getAll('answerRecords'),
    ]);
    const reviewOfSource = reviewRows.filter((r) => cardIdSet.has(r.cardId));
    const logsOfSource = logRows.filter((r) => cardIdSet.has(r.cardId));
    const answersOfSource = answerRows.filter(
      (r: AnswerRecord) => questionIds.has(r.questionId) || deckIds.has(r.deckId),
    );

    const counts: SourceArtifactCounts = {
      knowledgePoints: pointsOfSource.length,
      decks: decksOfSource.length,
      questions: questionsOfSource.length,
      flashcards: flashcardsOfSource.length,
      notes: notesOfSource.length,
      runs: runsOfSource.length,
      oralReviews: oralOfSource.length,
      slideDecks: slidesOfSource.length,
      reviewRecords: reviewOfSource.length,
      answerRecords: answersOfSource.length,
    };

    return {
      counts,
      ids: {
        knowledgePoints: pointsOfSource.map((p: KnowledgePoint) => p.id),
        decks: decksOfSource.map((d: Deck) => d.id),
        questions: questionsOfSource.map((q: Question) => q.id),
        flashcards: flashcardsOfSource.map((f: Flashcard) => f.id),
        notes: notesOfSource.map((n: Note) => n.id),
        runs: runsOfSource.map((r) => r.id),
        oralReviews: oralOfSource.map((o: OralReviewRecord) => o.id),
        slideDecks: slidesOfSource.map((s: SlideDeck) => s.id),
        reviewRecords: reviewOfSource.map((r) => r.id),
        reviewLogs: logsOfSource.map((r) => r.id),
        answerRecords: answersOfSource.map((r) => r.id),
      },
    };
  }
}
