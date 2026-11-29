import { describe, expect, it } from 'vitest';
import { MemoryStorage } from './storage/memory-storage.ts';
import {
  NO_ARTIFACTS,
  SourcePurgeService,
  describeArtifactCounts,
  hasArtifacts,
  totalArtifacts,
} from './source-purge.ts';

/**
 * 删资料时的「关联产物」清理。
 *
 * 这里测的不是「代码跑得通」，而是三个会被用户直接看见的承诺：
 *  1. 只删**这份资料**派生的东西 —— 别的资料的同一批分区必须原样留着
 *  2. 数出来的和删掉的必须一致（确认框写着 12 个知识点，就得真删 12 个）
 *  3. 老数据也要认（2026-11-14 之前的闪卡只有 knowledgePointId、没有 sourceId）
 */
function makeStorage(): MemoryStorage {
  return new MemoryStorage();
}

async function seed(storage: MemoryStorage) {
  await storage.put('knowledgePoints', {
    id: 'kp_a1', sourceId: 'src_a', statement: 'A 的第一个知识点', quotes: [],
    anchors: [{ page: 1 }], anchorStatus: 'located', cognitiveLevel: 'remember',
    tags: [], chapter: null, backendId: null, createdAt: '', updatedAt: '',
  } as never);
  await storage.put('knowledgePoints', {
    id: 'kp_a2', sourceId: 'src_a', statement: 'A 的第二个知识点', quotes: [],
    anchors: [{ page: 2 }], anchorStatus: 'located', cognitiveLevel: 'understand',
    tags: [], chapter: null, backendId: null, createdAt: '', updatedAt: '',
  } as never);
  await storage.put('knowledgePoints', {
    id: 'kp_b1', sourceId: 'src_b', statement: 'B 的知识点', quotes: [],
    anchors: [{ page: 1 }], anchorStatus: 'located', cognitiveLevel: 'remember',
    tags: [], chapter: null, backendId: null, createdAt: '', updatedAt: '',
  } as never);

  await storage.put('decks', {
    id: 'deck_a', title: 'A 的题组', courseId: null, status: 'published',
    sourceId: 'src_a', backendId: null, kinds: null, questionCount: 2,
    blockingIssues: [], publishedAt: null, createdAt: '', updatedAt: '',
  } as never);
  await storage.put('decks', {
    id: 'deck_b', title: 'B 的题组', courseId: null, status: 'published',
    sourceId: 'src_b', backendId: null, kinds: null, questionCount: 1,
    blockingIssues: [], publishedAt: null, createdAt: '', updatedAt: '',
  } as never);
  for (const [id, deckId] of [
    ['q_a1', 'deck_a'],
    ['q_a2', 'deck_a'],
    ['q_b1', 'deck_b'],
  ] as const) {
    await storage.put('questions', {
      id, deckId, kind: 'single', prompt: `题目 ${id}`, options: [], answer: 'A',
      explanation: '', anchors: [], knowledgePointId: null,
      cognitiveLevel: 'remember', topic: null, order: 0, createdAt: '', updatedAt: '',
    } as never);
    await storage.put('answerRecords', {
      id: `ans_${id}`, questionId: id, deckId, response: 'A', correct: true,
      elapsedMs: null, answeredAt: '', seq: 1,
    } as never);
  }

  // 新卡：带 sourceId
  await storage.put('flashcards', {
    id: 'fc_a_new', frontText: 'q', backNote: null, origin: 'ai', sourceId: 'src_a',
    knowledgePointId: 'kp_a1',
  } as never);
  // 老卡：没有 sourceId，只有知识点 id —— 必须跟着知识点一起删
  await storage.put('flashcards', {
    id: 'fc_a_old', frontText: 'q', backNote: null, origin: 'ai',
    knowledgePointId: 'kp_a1',
  } as never);
  // 别人的卡，不能被误删
  await storage.put('flashcards', {
    id: 'fc_b', frontText: 'q', backNote: null, origin: 'ai', sourceId: 'src_b',
    knowledgePointId: 'kp_b1',
  } as never);

  await storage.put('notes', {
    id: 'note_a', sourceId: 'src_a', cardId: null, text: 'A 的笔记', createdAt: '', updatedAt: '',
  } as never);
  await storage.put('notes', {
    id: 'note_b', sourceId: 'src_b', cardId: null, text: 'B 的笔记', createdAt: '', updatedAt: '',
  } as never);

  await storage.put('generationRuns', {
    id: 'run_a', sourceId: 'src_a', status: 'completed', startedAt: '',
  } as never);
  await storage.put('generationRuns', {
    id: 'run_b', sourceId: 'src_b', status: 'completed', startedAt: '',
  } as never);

  await storage.put('oralReviews', { id: 'oral_a', sourceId: 'src_a' } as never);
  await storage.put('oralReviews', { id: 'oral_b', sourceId: 'src_b' } as never);

  await storage.put('slideDecks', { id: 'slide_a', sourceId: 'src_a', title: 'A 的 PPT' } as never);
  await storage.put('slideDecks', { id: 'slide_b', sourceId: 'src_b', title: 'B 的 PPT' } as never);

  // 复习记录按 cardId 挂：kp_a1 / q_a1 属于 A，kp_b1 / q_b1 属于 B
  for (const [id, cardId, kind] of [
    ['rv_kp_a1', 'kp_a1', 'point'],
    ['rv_q_a1', 'q_a1', 'question'],
    ['rv_kp_b1', 'kp_b1', 'point'],
    ['rv_q_b1', 'q_b1', 'question'],
  ] as const) {
    await storage.put('reviewRecords', {
      id, cardId, kind, state: 'new', firstSeenAt: '', updatedAt: '',
    } as never);
    await storage.put('reviewLogs', {
      id: `log_${id}`, cardId, kind, grade: 'good', day: '', createdAt: '',
    } as never);
  }
}

describe('SourcePurgeService.count', () => {
  it('只数这份资料的派生记录，别人的一项都不算', async () => {
    const storage = makeStorage();
    await seed(storage);
    const purge = new SourcePurgeService(storage);

    expect(await purge.count('src_a')).toEqual({
      knowledgePoints: 2,
      decks: 1,
      questions: 2,
      // 新卡 + 老卡（只有 knowledgePointId 的那张也算）
      flashcards: 2,
      notes: 1,
      runs: 1,
      oralReviews: 1,
      slideDecks: 1,
      reviewRecords: 2,
      answerRecords: 2,
    });
  });

  it('没有派生记录的资料数出全 0', async () => {
    const storage = makeStorage();
    await seed(storage);
    expect(await new SourcePurgeService(storage).count('src_none')).toEqual(NO_ARTIFACTS);
  });

  it('数不写库：count 之后再数一遍还是一样', async () => {
    const storage = makeStorage();
    await seed(storage);
    const purge = new SourcePurgeService(storage);
    const first = await purge.count('src_a');
    const second = await purge.count('src_a');
    expect(second).toEqual(first);
    expect(await storage.getAll('knowledgePoints')).toHaveLength(3);
  });
});

describe('SourcePurgeService.purge', () => {
  it('删掉这份资料的全部派生记录，别人的原样留着', async () => {
    const storage = makeStorage();
    await seed(storage);
    const purge = new SourcePurgeService(storage);

    const deleted = await purge.purge('src_a');

    // 数出来的就是删掉的：确认框写着多少，就真删多少
    expect(deleted).toEqual({
      knowledgePoints: 2,
      decks: 1,
      questions: 2,
      flashcards: 2,
      notes: 1,
      runs: 1,
      oralReviews: 1,
      slideDecks: 1,
      reviewRecords: 2,
      answerRecords: 2,
    });

    expect((await storage.getAll('knowledgePoints')).map((p) => p.id).sort()).toEqual(['kp_b1']);
    expect((await storage.getAll('decks')).map((d) => d.id)).toEqual(['deck_b']);
    expect((await storage.getAll('questions')).map((q) => q.id)).toEqual(['q_b1']);
    expect((await storage.getAll('flashcards')).map((f) => f.id)).toEqual(['fc_b']);
    expect((await storage.getAll('notes')).map((n) => n.id)).toEqual(['note_b']);
    expect((await storage.getAll('generationRuns')).map((r) => r.id)).toEqual(['run_b']);
    expect((await storage.getAll('oralReviews')).map((o) => o.id)).toEqual(['oral_b']);
    expect((await storage.getAll('slideDecks')).map((s) => s.id)).toEqual(['slide_b']);
    // 复习记录/作答记录按卡片 id 反查：B 的两条留着
    expect((await storage.getAll('reviewRecords')).map((r) => r.id).sort()).toEqual([
      'rv_kp_b1',
      'rv_q_b1',
    ]);
    expect((await storage.getAll('reviewLogs')).map((r) => r.id).sort()).toEqual([
      'log_rv_kp_b1',
      'log_rv_q_b1',
    ]);
    expect((await storage.getAll('answerRecords')).map((r) => r.id)).toEqual(['ans_q_b1']);
  });

  it('资料本身不动：那是 SourceService.remove() 的事', async () => {
    const storage = makeStorage();
    await seed(storage);
    await storage.put('sources', { id: 'src_a', title: 'A' } as never);

    await new SourcePurgeService(storage).purge('src_a');

    // purge 只清派生记录；资料本体留给 SourceService（它要负责进回收站）
    expect(await storage.get('sources', 'src_a')).not.toBeNull();
  });

  it('对一份没有派生记录的资料 purge 是空操作，不报错', async () => {
    const storage = makeStorage();
    await seed(storage);
    const before = (await storage.getAll('knowledgePoints')).length;

    const deleted = await new SourcePurgeService(storage).purge('src_none');

    expect(deleted).toEqual(NO_ARTIFACTS);
    expect(await storage.getAll('knowledgePoints')).toHaveLength(before);
  });

  it('连点两次不会把别人的删掉（第二次是空操作）', async () => {
    const storage = makeStorage();
    await seed(storage);
    const purge = new SourcePurgeService(storage);

    await purge.purge('src_a');
    const second = await purge.purge('src_a');

    expect(second).toEqual(NO_ARTIFACTS);
    expect((await storage.getAll('knowledgePoints')).map((p) => p.id)).toEqual(['kp_b1']);
  });
});

describe('describeArtifactCounts / hasArtifacts', () => {
  it('只列非零项，题组带题目数', () => {
    expect(
      describeArtifactCounts({
        ...NO_ARTIFACTS,
        knowledgePoints: 12,
        decks: 3,
        questions: 24,
        flashcards: 5,
      }),
    ).toBe('12 个知识点、3 个题组（共 24 道题）、5 张闪卡');
  });

  it('没有题组但有题目时单独写题目数', () => {
    expect(describeArtifactCounts({ ...NO_ARTIFACTS, questions: 4 })).toBe('4 道题');
  });

  it('全 0 时是空串（调用方据此判断不必显示这一段）', () => {
    expect(describeArtifactCounts(NO_ARTIFACTS)).toBe('');
    expect(hasArtifacts(NO_ARTIFACTS)).toBe(false);
    expect(totalArtifacts(NO_ARTIFACTS)).toBe(0);
  });

  it('只有题目也算「有东西要删」（两个按钮才不一样）', () => {
    expect(hasArtifacts({ ...NO_ARTIFACTS, questions: 1 })).toBe(true);
  });
});
