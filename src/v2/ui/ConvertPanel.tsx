import { useCallback, useEffect, useRef, useState } from 'react';
import type { Source } from '@/core/model.ts';
import type { SourceService } from '@/core/sources.ts';
import {
  convertAndWriteBack,
  needsConversion,
  type ConversionReport,
} from '@/core/mineru/write-back.ts';
import { getMinerURunner, type MinerUProgress, type MinerURunner } from '@/core/mineru/runner.ts';
import type { MinerUResult } from '@/core/mineru/markdown.ts';
import { countFigures, importFigures } from '@/core/mineru/images.ts';
import { describeJob, type CloudJobService } from '@/core/mineru/cloud-jobs.ts';
import { MineruCloudError } from '@/core/mineru/cloud-client.ts';
import { resumeCloudConversion, startCloudConversion } from '@/core/mineru/cloud-run.ts';
import { cloudFigureNote, cloudProgressToPanel } from './cloud-panel.ts';
import { PageRangePicker, pagesArgToCoveredPages, toPagesArg, validatePageRange } from './PageRangePicker.tsx';
import type { ParseMode } from './PageRangePicker.tsx';
import { usePageTask } from './page-task-context.ts';
import { extOf } from '@/v2/core/source-ext.ts';

/**
 * 扫描件 / 图片文件的转换面板。
 *
 * ## 为什么它出现在「整理知识点」页
 *
 * 用户的真实路径是：导入一份扫描版教材 → 去整理知识点 → 发现没有正文。
 * 在此之前这里只说「这份资料没有可整理的正文（可能是扫描件）」，然后就没了 ——
 * 用户不知道下一步该干什么。
 *
 * 现在这里变成：说清这是扫描件 → 一个按钮用本机 MinerU 转成正文 →
 * 转完自动刷新，接着整理。
 *
 * ## 几条不能省的规矩
 *
 * 1. **不可用就明说为什么**，不摆一个点了才报错的按钮。
 * 2. **进度不许编**：MinerU 给了 x/y 就显示，没给就显示当前阶段文字。
 * 3. **转换是有损的**：OCR 一定会有错字，所以转完要如实说「已转 N 页，
 *    可能有识别错误，可点开原文逐页对照」—— 用户原话就是要「方便对照」。
 * 4. **空页要列出来**：整页插图转不出字，直接说哪几页是空的，
 *    别让用户翻到第 5 页发现一片空白还以为程序漏了。
 */

type Phase =
  | { kind: 'idle' }
  | { kind: 'running'; progress: MinerUProgress | null }
  | { kind: 'done'; report: ConversionReport }
  | {
      kind: 'failed';
      message: string;
      hint: string;
      /**
       * 失败分类（2026-11-11）。
       *
       * 用来避免 message 与 hint 重复说同一件事 ——
       * `server-not-running` 的原因和建议本来就是一句话，两行都显示会重复。
       */
      trouble?: string;
    };

/**
 * 转换完成后，把正文里的插图取回来存进 sourceImages（2026-11-08）。
 *
 * 抽成独立函数而不是内联在 start 里，有三个理由：
 *  1. 它必须**不阻塞**「转换完成」的显示 —— 88 张图要几十秒
 *  2. 它的失败绝不能影响正文（正文已经落库了）
 *  3. 它自己要有如实的账（取到几张 / 失败几张），不能吞
 *
 * @returns 给界面看的一句话；没有图可取时返回 null
 */
async function backfillFigures(
  source: Source,
  sourceService: SourceService,
  result: MinerUResult,
  aliveRef: { current: boolean },
  setNote: (note: string | null) => void,
  onConverted: () => void,
  /**
   * 这次解析覆盖了哪几页（2026-11-11 晚）。
   *
   * `undefined` = 完整解析 → 清掉这份资料的全部旧图；
   * 数组 = 分片解析 → 只清这几页的旧图，其余页保留。
   *
   * 不传就会退回「无条件全清」的旧行为 —— 那是用户报的
   * 「分片解析 1-2 页后别的页的图全丢」。见 importFigures 的 coveredPages。
   */
  coveredPages?: readonly number[],
): Promise<void> {
  const counts = countFigures(result.pages);
  if (counts.total === 0) {
    // 整本没切出图片块。不显示任何提示 —— 说「0 张图」只会让人疑惑。
    setNote(null);
    return;
  }

  const bridge = typeof window !== 'undefined' ? window.openleaner?.mineru : undefined;
  if (!bridge?.readFigure) {
    /*
     * 浏览器里没有 IPC。如实说明，不假装取过 ——
     * 下次在桌面版重转一次就会补上（图能重新取，因为按 bbox 裁）。
     */
    setNote(
      `这份资料有 ${counts.total} 张插图，但取图要在桌面版里跑。` +
        `这次只存了正文，在桌面版重新转换一次就能连图一起补上。`,
    );
    return;
  }

  setNote(`正文已就绪。正在取回 ${counts.total} 张插图…`);

  try {
    const report = await importFigures({
      storage: sourceService.figuresStorage,
      sourceId: source.id,
      pages: result.pages,
      ...(coveredPages ? { coveredPages } : {}),
      fetcher: async (locator) => {
        const r = await bridge.readFigure(locator);
        if (!r.ok) return { ok: false, error: r.error };
        return {
          ok: true,
          figure: {
            dataUri: r.dataUri,
            width: r.width,
            height: r.height,
            byteSize: r.byteSize,
          },
        };
      },
      onProgress: (done, total) => {
        if (!aliveRef.current) return;
        setNote(`正在取回插图 ${done}/${total}…`);
      },
    });

    if (!aliveRef.current) return;

    /*
     * 汇报要**如实**：取到几张、几张没取到。
     * 不写成「插图已全部取回」—— 那会在真有失败时骗人。
     */
    if (report.failed === 0) {
      setNote(
        report.stored > 0
          ? `已取回 ${report.stored} 张插图，阅读器里会显示在原位置。`
          : null,
      );
    } else {
      const first = report.failures[0]?.error ?? '';
      setNote(
        `取回 ${report.stored} 张插图，${report.failed} 张没取到` +
          (first ? `（第一个失败原因：${first.slice(0, 80)}）` : '') +
          '。没取到的图不会显示，其余正常。',
      );
    }

    if (report.stored > 0) onConverted();
  } catch (err) {
    /*
     * 取图整体失败时**不回滚正文**，也不把 phase 改成 failed ——
     * 正文已经好用了，用户能读能整理，只是没有图。
     * 这里只把原因说出来。
     */
    if (!aliveRef.current) return;
    const msg = err instanceof Error ? err.message : String(err);
    setNote(`正文已就绪，但取插图时出错：${msg.slice(0, 120)}`);
  }
}

export interface ConvertPanelProps {
  source: Source;
  sourceService: SourceService;
  /** 转换成功后通知上层刷新分段等数据 */
  onConverted: () => void;
  /** 打开阅读器，跳转到某一页 —— 用户要「逐页对照」就要能直接点过去 */
  onOpenPage?: (page: number) => void;
  /** 注入 runner（测试用）；不传则取当前环境的真实实现 */
  runner?: MinerURunner;
  /**
   * 即使资料已经有正文也显示面板（2026-11-11）。
   *
   * 「解析」独立成页时用这个：用户解析了 2 页之后想接着解析第 3-10 页，
   * 此时 textStatus 已是 ready，老的判断会让面板整个消失、没有入口。
   *
   * 默认 false —— 整理页里保持老行为（只在需要补正文时出现），
   * 那边由 OrganizePage 自己给一句「去解析页继续」的提醒。
   */
  alwaysShow?: boolean;
  /**
   * 当前选的是哪个解析引擎（2026-11-16 新增）。
   *
   * ## 为什么必须传进来
   *
   * 原先这个面板**完全不知道引擎是哪个**：按钮写死「用本机 MinerU 转成正文」，
   * 下面的说明写死「首次运行可能要下载识别模型」—— 那都是 MinerU 的说法。
   *
   * 用户切到「DeepSeek 云 OCR」后：`engine-opt--on` 高亮变了、对应的
   * runner 也换成了云的，**但按钮仍写着「用本机 MinerU 转成正文」**。
   * 实测复核时一眼就看出来了（截图 .verify-shots/ocr-fix-20261116/）。
   *
   * 用户看到的界面在说谎：明明点下去走的是云 OCR，字却写着 MinerU。
   * 不传 = 本地（保持原有行为，整理页那边不传也不影响）。
   */
  engine?: 'local' | 'deepseek' | 'cloud';
  /**
   * MinerU 云端解析那条路（2026-11-29 新增）。
   *
   * 不传 = 这个环境没有云端解析（网页版），选择器上那条会禁用并说明原因。
   * 传了但 `available === false` → 同样禁用并显示 `reason`，不摆假按钮。
   *
   * 这里收的是**服务与取 Token 的方法**，不是 Token 本身 —— 凭据存在
   * secrets 分区，每次开始时现读，避免 Token 停留在组件的 props 里到处传。
   */
  cloud?: {
    available: boolean;
    reason?: string | null;
    jobs: CloudJobService;
    /** 现读 Token（没填返回 null） */
    readToken: () => Promise<string | null>;
  };
  /**
   * 记录一次解析运行（2026-11-17 用户要求）。
   *
   * ## 为什么要它
   *
   * 用户原话：「任务栏没有记录文档解析的任务，把这个加上去。」
   *
   * 解析是本项目最耗时的事（442 页扫描件几十分钟）。用户切走去看别的、
   * 回来忘了它还在跑；或者失败了不知道 —— 任务页正是该显示它的地方。
   *
   * 不传 = 不记录（单测、以及将来别的调用方不想污染记录时用）。
   *
   * ## 契约
   *
   * start 返回一个 id，无论成功失败**必须**调 finish ——
   * 否则那条记录会永远停在「进行中」，任务页看起来像卡死。
   * 这里所有分支（成功 / 失败 / 用户中途停 / 抛异常）都接了 finish。
   */
  runRecorder?: {
    start: (input: {
      sourceId: string;
      sourceTitle: string;
      pageRange: { from: number; to: number } | null;
      engine: 'local' | 'deepseek' | 'cloud';
    }) => Promise<string>;
    finish: (
      id: string,
      outcome: { status: 'completed' | 'stopped' | 'failed'; pages: number; error?: string | null },
    ) => Promise<void>;
  };
}

export function ConvertPanel({
  source,
  sourceService,
  onConverted,
  onOpenPage,
  runner,
  alwaysShow = false,
  engine = 'local',
  cloud,
  runRecorder,
}: ConvertPanelProps) {
  /** 走的是 DeepSeek 云 OCR 那条路吗（决定按钮文案与说明，见 Props 上的注释） */
  const isCloudOcr = engine === 'deepseek';
  /** 走的是 MinerU 云端解析那条路吗（2026-11-29） */
  const isMineruCloud = engine === 'cloud';
  /** 两条云端路的共同点：文件离开本机、不读本机磁盘路径（分片只对 MinerU 云端开放） */
  const isCloud = isCloudOcr || isMineruCloud;
  const [phase, setPhase] = useState<Phase>({ kind: 'idle' });
  /**
   * 解析方式与页范围（2026-11-11）。
   *
   * 用户要求两种：完整解析（整份）/ 分片解析（指定起止页）。
   * 默认完整解析 —— 那是原有行为，不该因为加了选项而改变默认。
   */
  const [parseMode, setParseMode] = useState<ParseMode>('full');
  /*
   * 云 OCR 只支持整本（ocr-runner 对任何 pages !== 'all' 都直接报错）。
   * 界面已经不给他分片选项了，但用户可能先选了分片、再切到云 OCR，
   * parseMode 还停留在 'range'。这里统一兜一层：云 OCR 永远按整本处理，
   * 绝不把页范围发给 runner（渲染的按钮/说明也用这个值，保持一致）。
   *
   * ⚠️ MinerU 云端解析（2026-11-30）**不在此列**：它支持 `page_ranges`，
   * 分片是它补页的主要用法，所以只有 DeepSeek 云 OCR 走这条兜底。
   */
  const effectiveParseMode: ParseMode = isCloudOcr ? 'full' : parseMode;
  const [rangeStart, setRangeStart] = useState('1');

  /**
   * 结束页默认值（2026-11-11）。
   *
   * ⚠️ 不能只写 `useState(String(source.pageCount ?? ''))`：
   * 面板首次渲染时 `source.pageCount` 可能还是 null（元信息还没读回来），
   * 于是结束页被固化成空串，之后 pageCount 到了也不会更新 ——
   * 实测就出现了「结束页默认 2」这种明显不对的值。
   *
   * 所以：用 effect 在 pageCount 首次可用时补上，且**只补一次**
   * （用户已经手动改过就不覆盖他的输入）。
   */
  const [rangeEnd, setRangeEnd] = useState(String(source.pageCount ?? ''));
  const userTouchedEnd = useRef(false);
  /**
   * 取图的进度说明（2026-11-08）。
   *
   * 与 phase 分开：转换已经完成（phase=done）之后才轮到取图，
   * 两个阶段同时要显示，塞进同一个判别联合会很别扭。
   * null 表示「没有图要取」，不显示这条。
   */
  const [figureNote, setFigureNote] = useState<string | null>(null);
  const effectiveRunner = runner ?? getMinerURunner();
  const aliveRef = useRef(true);

  /**
   * 上报「正在解析」（2026-11-13 傍晚）。
   *
   * 用户原话：「做这个跳页功能是为了知道某些任务的进度，例如文档解析，
   * 出题功能。但没有正在进行文档解析的任务时，这个提示也一直存在。」
   *
   * 所以**必须由这里上报**：真正的解析跑在 ConvertPanel 里，
   * 外层 ParsePage 只知道「读到资料列表了」，看不出有没有在转正文。
   * 只有 phase.kind === 'running' 才算进行中 —— 空闲/完成/失败都不算，
   * 用户选完资料在那看着的时候不该出现「继续」。
   */
  usePageTask(
    phase.kind === 'running'
      ? {
          label: '文档解析',
          detail:
            phase.progress?.detail ??
            (phase.progress?.phase ? phase.progress.phase : null),
        }
      : null,
  );

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  /* ---------------- MinerU 云端解析（2026-11-29） ---------------- */

  /**
   * 云端那条路现在能不能点。
   *
   * `cloud.available` 由 App 算好（桌面版 + 填了 Token）；这里只做「不信就禁用」
   * 这一层，不自己再判断一遍桥在不在 —— 判断分散在两处必然漂移。
   */
  const cloudJobs = cloud?.jobs;
  const cloudAvailable = Boolean(cloud?.available);
  const cloudReason = cloud?.reason ?? '这个环境没有云端解析（需要在桌面版里用）。';

  /**
   * 云端解析的两条准入（2026-11-30 起）：
   *
   *  1. **整份上传只给没有文字层的 PDF** —— 有文字层的资料不需要 OCR，
   *     整份上传是白花钱。
   *  2. **分片（指定页范围）对任何 PDF 都开放** —— 用户原话「未解析完全的
   *     文件解析不了」：一份有文字层但只解析了一半的 PDF，补页正是分片的用途。
   *
   * 为什么不在 ParsePage 那边拦：面板是唯一知道这份资料真实 `textStatus`
   * 与 `kind` 的地方，而且用户可能在面板开着的时候从列表里切换资料。
   */
  const cloudEligible =
    !isMineruCloud ||
    (source.kind === 'pdf' &&
      (source.textStatus === 'no-text-layer' || effectiveParseMode === 'range'));
  const cloudBlockedReason = cloudEligible
    ? null
    : source.kind !== 'pdf'
      ? '云端解析只开放给 PDF。这份资料不是 PDF，用本地 MinerU 处理。'
      : '这份 PDF 已经有文字层了 —— 整份上传只给扫描件。想用云端补某几页，把上面改成「指定页范围」。';

  /**
   * 防止同一份资料被同时跑两遍（双开窗口 / 连点两次 / 恢复轮询与手动开始撞车）。
   *
   * cloud-jobs 里也有「同一 source 只允许一个进行中任务」的拦截，但那是
   * **落库层面**的判断；在它之前先把重复调用挡掉，用户看到的错误更准确
   * （不会被误报成「已有任务」）。
   */
  const cloudBusyRef = useRef(false);

  /** 云端跑完后的统一收尾：正文已写回，取图账目如实说 */
  const applyCloudOutcome = useCallback(
    (out: Awaited<ReturnType<typeof startCloudConversion>>) => {
      if (!aliveRef.current) return;
      setPhase({ kind: 'done', report: out.report });
      setFigureNote(cloudFigureNote(out));
      onConverted();
    },
    [onConverted],
  );

  /** 云端失败的统一处理：MineruCloudError 带 kind，其余当普通错误 */
  const failCloud = useCallback((err: unknown) => {
    if (!aliveRef.current) return;
    const isKnown = err instanceof MineruCloudError;
    setPhase({
      kind: 'failed',
      message: err instanceof Error ? err.message : '云端解析失败',
      hint: isKnown
        ? hintForCloud(err.kind)
        : '再试一次；如果一直失败，看看「设置 → 文档解析」里的云端解析配置，或者改用本机 MinerU。',
      trouble: 'mineru-cloud',
    });
  }, []);

  /**
   * 切到云端引擎 / 换资料 / 重新进页面时，把没做完的任务接上（铁律①）。
   *
   * 场景：用户点了云端解析，然后关掉窗口去吃饭。回来后云端那边其实已经
   * 跑完了 —— 我们手里只剩一条 IndexedDB 记录（含 batchId）。这时不该让
   * 用户重新上传一遍（既费钱又重复扣页），而是继续轮询/直接下载落库。
   *
   * 只在「确实有一个未收尾的任务」时才动界面，否则什么都不做 ——
   * 不能让一进页面就出现一个假的「进行中」。
   */
  useEffect(() => {
    /*
     * 这里**不能**用 cloudEligible 当门槛（2026-11-30）：
     * 分片任务的资料可能是有文字层的 PDF，而重开应用时 parseMode 回到
     * 默认的「完整解析」，cloudEligible 于是变 false —— 那条已计费的
     * 分片任务就再也接不上了。恢复只看「是不是 PDF」与有没有记录。
     */
    if (!isMineruCloud || !cloudAvailable || source.kind !== 'pdf') return;
    if (!cloudJobs) return;
    const jobs = cloudJobs;
    const readToken = cloud?.readToken;
    if (!readToken) return;

    let cancelled = false;
    void (async () => {
      const job = await jobs.findResumableJob(source.id);
      const stored = job ? null : await jobs.get(source.id);
      /*
       * 两种情况都要接：还在跑的（findResumableJob）与「已 done 但没落库」
       * 的（get）。后者的正文还没写进去 —— 那是用户最亏的一种：
       * 云端已经识别完（钱花了），本地却什么都没有。
       *
       * `!stored.ingested` 这个条件是 2026-11-30 真跑抓出来的（截图里
       * 面板永远停在「云端解析完成，已写入本地」的进行中态）：写回之后
       * source 变了、`onConverted` 换了身份，这个 effect 会再跑一次 ——
       * 那时作业是 done + ingested，却被当成「done 但没落库」，于是又
       * 恢复一次，把已经收尾的界面重新按回 running，然后再也回不来。
       */
      const target = job ?? (stored && stored.state === 'done' && !stored.ingested ? stored : null);
      if (cancelled || !target) return;
      if (cloudBusyRef.current) return;
      cloudBusyRef.current = true;
      setPhase({
        kind: 'running',
        progress: { phase: describeJob(target), ratio: null, detail: null },
      });
      try {
        const token = await readToken();
        const out = await resumeCloudConversion({
          source,
          sourceService,
          token: token ?? '',
          jobs,
          onProgress: (p) => {
            if (aliveRef.current) setPhase({ kind: 'running', progress: cloudProgressToPanel(p) });
          },
        });
        if (out) applyCloudOutcome(out);
        else if (aliveRef.current) setPhase({ kind: 'idle' });
      } catch (err) {
        failCloud(err);
      } finally {
        cloudBusyRef.current = false;
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [
    isMineruCloud,
    cloudAvailable,
    source.kind,
    cloudJobs,
    source.id,
    sourceService,
    applyCloudOutcome,
    failCloud,
    cloud?.readToken,
  ]);

  /**
   * 页数到齐后补上结束页的默认值（2026-11-11）。
   *
   * ## 两个都要处理的时序问题
   *
   * 1. `source.pageCount` 是异步读回来的，首次渲染常常是 null。
   * 2. **用户在整理页切换资料时，本组件不会重新挂载**
   *    （OrganizePage 没有给 key），于是 `rangeEnd` 会保留上一份资料的值 ——
   *    实测：先选一份 2 页的资料，再切到 36 页那份，结束页还是 2。
   *
   * 所以这里按「上一份资料是谁」判断：换资料就重置结束页。
   * 同一份资料内，则只在值为空时补一次，不覆盖用户手输的数字。
   */
  const lastSourceId = useRef(source.id);
  useEffect(() => {
    const switched = lastSourceId.current !== source.id;
    if (switched) {
      lastSourceId.current = source.id;
      /* 换资料：结束页回到「整份」的默认，并清掉「用户动过」标记 */
      userTouchedEnd.current = false;
      setRangeStart('1');
      setRangeEnd(source.pageCount ? String(source.pageCount) : '');
      return;
    }
    if (userTouchedEnd.current) return;
    const total = source.pageCount;
    if (!total) return;
    setRangeEnd((prev) => (prev === '' ? String(total) : prev));
  }, [source.id, source.pageCount]);

  const start = useCallback(async () => {
    /*
     * 提交前先拦一次（2026-11-11 实测 bug）。
     *
     * 页范围超出资料实际页数时，界面原来只显示一行红字提示、
     * **但仍然允许点解析**。实测后果：一份 2 页的资料被填了 3-4 页，
     * 解析完成后那份资料变成 36 段 —— 前两页被清空，
     * 3-4 页塞的是另一个文件的内容。
     *
     * 所以这里硬拦：说不通就不发请求，并把原因写进 failed 状态。
     */
    const rangeProblem = validatePageRange(effectiveParseMode, rangeStart, rangeEnd, source.pageCount);
    if (rangeProblem) {
      /*
       * 用 failed 状态但 trouble='invalid-range'，
       * 渲染时**保留输入区**（见下面的分支判断）——
       * 用户要改的就是那两个数字，把输入框藏起来等于让他点「重试」再重来一遍。
       */
      setPhase({
        kind: 'failed',
        message: rangeProblem,
        hint: '改一下上面的页范围再解析。整份解析不需要填页码。',
        trouble: 'invalid-range',
      });
      return;
    }

    /*
     * MinerU 云端解析的前置条件（2026-11-29）。
     *
     * 放在这里而不是等 cloud-run 抛：这些是**界面就能判断**的事
     * （没配 Token / 入口不对 / 环境没有桥），用户该看到的是一句
     * 「为什么不能点」，而不是一次请求都没发却弹一个技术性的错误。
     */
    if (isMineruCloud) {
      if (!cloudAvailable) {
        setPhase({
          kind: 'failed',
          message: cloudReason,
          hint: '换成本地 MinerU 解析这份资料；或者到「设置 → 文档解析」里填一次 MinerU Token 再来。',
          trouble: 'mineru-cloud',
        });
        return;
      }
      if (cloudBlockedReason) {
        setPhase({
          kind: 'failed',
          message: cloudBlockedReason,
          hint: '整份上传只给扫描件用；要补某几页，就把上面改成「指定页范围」再解析。',
          trouble: 'mineru-cloud',
        });
        return;
      }
      if (!cloudJobs || !cloud?.readToken) {
        setPhase({
          kind: 'failed',
          message: '这个环境没有云端解析 —— 它需要桌面版。',
          hint: '换成本地 MinerU 解析这份资料；或者用桌面版打开这个库。',
          trouble: 'mineru-cloud',
        });
        return;
      }
      if (cloudBusyRef.current) {
        /*
         * 连点两次，或恢复轮询正在跑时又点了开始。
         * 这不是用户操作错，只是别把同一份资料提交两遍（那边会扣两遍钱）。
         */
        setPhase({
          kind: 'failed',
          message: '这份资料的云端解析已经在跑了。',
          hint: '等它结束（可以切走，回来自动接着等）；确实要重来就等它失败后再点。',
          trouble: 'mineru-cloud',
        });
        return;
      }
    }

    setPhase({ kind: 'running', progress: null });

    /*
     * 开一条「解析」任务记录（2026-11-17 用户要求）。
     *
     * 放在页范围校验**之后**：范围不合法不该在任务页留一条记录，
     * 那会让用户以为「跑过一次」。
     *
     * 记录里带页码范围与引擎：任务页据此显示「解析 3-15 页 / 云 OCR」，
     * 用户回来后一眼能看出是哪次、用什么跑的。
     */
    const range =
      effectiveParseMode === 'full'
        ? null
        : { from: Number(rangeStart) || 1, to: Number(rangeEnd) || source.pageCount || 1 };
    let runId: string | null = null;
    if (runRecorder) {
      try {
        runId = await runRecorder.start({
          sourceId: source.id,
          sourceTitle: source.title,
          pageRange: range,
          engine,
        });
      } catch {
        /* 记不上不影响解析本身 —— 别因为一个统计功能挡住主流程 */
        runId = null;
      }
    }
    /** 收尾用的助手：无论走哪个分支都要把记录关掉 */
    const finishRun = async (
      status: 'completed' | 'stopped' | 'failed',
      pages: number,
      error?: string | null,
    ) => {
      if (!runId || !runRecorder) return;
      try {
        await runRecorder.finish(runId, { status, pages, error: error ?? null });
      } catch {
        /* 同上：统计失败不该影响用户 */
      }
      runId = null;
    };

    try {
      /*
       * MinerU 云端解析（2026-11-29）。
       *
       * 与本地/DeepSeek 两条路的区别：它不是「跑一个 runner 拿到 MinerUResult」，
       * 而是一整条编排（提交 → 轮询 → 下载 → 转换 → 写回 → 取图 → 记账），
       * 全部在 cloud-run.ts 里。这里只负责把进度搬到界面上、把运行记录关掉。
       *
       * 注意它**不经过 resolveSourcePath / materializeFromLibrary**：
       * 原文件字节直接从 IndexedDB 取（`getOriginalFile`），不需要磁盘路径。
       */
      if (isMineruCloud && cloudJobs && cloud) {
        cloudBusyRef.current = true;
        try {
          const token = (await cloud.readToken()) ?? '';
          const out = await startCloudConversion({
            source,
            sourceService,
            token,
            jobs: cloudJobs,
            /*
             * 分片（2026-11-30）：整份时是 null，cloud-run 据此**不带**
             * `page_ranges`；分片时是上面算出并已校验过的页范围。
             */
            range,
            onProgress: (p) => {
              if (aliveRef.current) {
                setPhase({ kind: 'running', progress: cloudProgressToPanel(p) });
              }
            },
          });
          /*
           * 正文已落库，任务记录按「成功」收尾。
           * 与下面本地那条路同一个口径：先关记录，再受 aliveRef 保护地刷界面。
           */
          void finishRun('completed', out.report.pagesWithText, null);
          applyCloudOutcome(out);
          return;
        } finally {
          cloudBusyRef.current = false;
        }
      }

      /*
       * 拿原文件的**绝对路径** —— 但只有 MinerU 需要它（2026-11-16 修）。
       *
       * ## 为什么云 OCR 不该走这段
       *
       * MinerU 是本机进程，只能吃「磁盘上的路径」，所以必须先拿到绝对路径
       * （拿不到就弹框让用户当场指一次，见 resolveSourcePath 的注释）。
       *
       * 但**云 OCR 根本不读磁盘**：它的 readFile 走的是
       * `sourceService.getOriginalFile(sourceId)` —— 从 IndexedDB 取字节。
       * 原来不管选哪个引擎都先跑这段路径解析，后果有两个：
       *  1. 云端也要先弹一个「找到这份资料的原文件」的对话框，
       *     用户莫名其妙：我选的是云 OCR，为什么要我找文件？
       *  2. 用户随手指了**另一份 PDF**（或者指错了），
       *     虽然最终没用上这个路径，但整个过程让人以为「它要读那个文件」。
       *
       * 所以：云端跳过路径解析，直接调 runner。
       * `filePath` 对云端只用来取文件名（官方要求带扩展名判断格式），
       * 给 source.title 兜底即可 —— 真名由 runner 里的 baseName 处理。
       */
      let absolutePath = '';
      if (!isCloud) {
        /*
         * 先用「导入时登记的路径」。这张表只在主进程内存里，重启就空 ——
         * 所以大多数情况下这里是空的。
         */
        let resolved = await resolveSourcePath(source, async () => null);

        /*
         * 拿不到路径时，**先用库里的原件**（2026-11-16 用户要求）。
         *
         * 用户原话：「解析选择的 pdf 的时候需要再在文件资源管理器里
         * 选择一次要解析的文件。」而那份 PDF 其实完整存在库里
         * （IndexedDB 的 sourceFiles，我们已经实测过 55.07 MiB 逐字节一致）。
         *
         * 原来这里直接弹系统文件框让用户重选 —— 明明有原件却要用户去找，
         * 这一步完全多余。现在改成：从库里取字节 → 落到 userData 下的
         * 临时文件 → 拿这个路径喂给 MinerU。
         *
         * 只有「库里也没存原件」时（超上限的老资料、或配额满导致降级）
         * 才回退到让用户指一次。
         */
        if (!resolved) {
          resolved = await materializeFromLibrary(source, sourceService);
        }

        /*
         * 库里也没有 → 最后才请用户指一次。
         * 这时的措辞要说清「为什么还要你找」：库里没存原件，不是我们偷懒。
         */
        if (!resolved) {
          resolved = await resolveSourcePath(source, async () => {
            const bridge = typeof window !== 'undefined' ? window.openleaner?.mineru : undefined;
            if (!bridge || typeof bridge.pickSourceFile !== 'function') return null;
            try {
              return await bridge.pickSourceFile(source.id, source.title);
            } catch {
              return null;
            }
          });
        }

        if (!resolved) {
          setPhase({
            kind: 'failed',
            message: '拿不到这份资料的原文件。',
            hint:
              '库里没有存它的原件（可能是导入时文件超过了当时的上限）。' +
              '重新导入一次那份文件即可 —— 之后就不用再选第二次了。' +
              '（也可以切到「DeepSeek 云 OCR」，但它同样需要库里有原件。）',
          });
          /*
           * ⚠️ 提前返回前必须关掉任务记录（2026-11-17）。
           * 漏了这一步，任务页会永远显示「进行中」—— 看起来像卡死，
           * 而实际上这一步压根没开始跑。
           */
          void finishRun('failed', 0, '库里没有原件');
          return;
        }
        absolutePath = resolved;
      }

      const result = await effectiveRunner.run(
        {
          /*
           * 云 OCR 不需要磁盘路径（见上面注释），但 `filePath` 这个字段
           * 还要承担一个职责：给服务端提供**带扩展名的文件名**
           * （官方据此判断解析方式）。所以云端这里传 source.title，
           * runner 里的 baseName 会取出文件名。
           */
          filePath: isCloud ? source.title : absolutePath,
          /*
           * exePath 留空：主进程启动时已经探测到 mineru-kit 在哪，
           * 页面不需要（也不该）知道本机路径。主进程会用它探到的那个。
           */
          exePath: '',
          outDir: '',
          /*
           * 不传 tier（2026-11-12 改）。
           *
           * 原来写死 'standard'，而本地 parse-server 支持哪些档位取决于
           * 它加载了哪些模型。用户的服务只支持 flash/basic 时直接失败：
           *   Tier 'standard' not supported by parse-server.
           *   Available: ['flash', 'basic']
           *
           * 现在交给主进程决定：它默认用 basic，遇到不支持会从错误信息里
           * 读出可用档位并自动降级重试（见 electron/mineru.cjs）。
           * 页面不该假设本机装到了哪一档。
           */
          /* tier 留空 */
          /* 页范围（2026-11-11）：完整解析传 'all'，分片传 '3-15' */
          pages: toPagesArg(effectiveParseMode, rangeStart, rangeEnd),
        },
        (p) => {
          if (aliveRef.current) setPhase({ kind: 'running', progress: p });
        },
      );

      const report = await convertAndWriteBack({ source, sourceService, result });

      /*
       * 关掉任务记录（2026-11-17）。
       *
       * ⚠️ 必须在 `if (!aliveRef.current) return` **之前**调用：
       * 组件卸载了也照样要把记录关掉，否则任务页会永远显示「进行中」。
       * 所以这里不像下面那句 setPhase 那样受 aliveRef 保护。
       */
      void finishRun(
        'completed',
        /* 成功解析出的页数 —— 任务页显示「产出 N 页」 */
        result.pages.length,
        null,
      );

      if (!aliveRef.current) return;
      setPhase({ kind: 'done', report });
      onConverted();

      /*
       * 取图（2026-11-08）。
       *
       * ## 为什么放在正文写回**之后**、且不 await 到主流程里
       *
       * 正文已经落库、用户已经能读了 —— 这时再去取 88 张图要几十秒。
       * 把它挡在「转换完成」前面，用户会以为转换卡住了。
       * 所以先让界面进入 done，再在后台补图；补完自己刷新一次。
       *
       * ## 为什么必须现在取，不能等用户点开
       *
       * locator 依赖 MinerU 自己的解析缓存，缓存被清就永久取不到
       * （实测：删 parsed 目录后报 `Requested parsed content is not cached.`）。
       * 这一步是整个功能可靠性的关键，不是优化。
       */
      void backfillFigures(
        source,
        sourceService,
        result,
        aliveRef,
        setFigureNote,
        onConverted,
        pagesArgToCoveredPages(toPagesArg(effectiveParseMode, rangeStart, rangeEnd)),
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : '转换失败';
      /*
       * MinerU 云端的错误自带 kind（协议层归一的那套），比 trouble 更细 ——
       * 用它挑「下一步做什么」，别把云端错误当成 MinerU 本机的错。
       */
      const trouble =
        err instanceof MineruCloudError ? 'mineru-cloud' : (err as Error & { trouble?: string }).trouble;
      const cloudKind = err instanceof MineruCloudError ? err.kind : null;

      /*
       * 失败也要关掉任务记录（2026-11-17）。
       * 同样放在 aliveRef 判断之前 —— 否则用户切走页面后，
       * 那条记录会永远停在「进行中」。
       *
       * 用 'failed' 而不是 'stopped'：这里是真出错了（网络/格式/权限），
       * 与用户主动停下不同。任务页把它们都归到「未完成」，
       * 但记录里保留区别，方便排查。
       */
      void finishRun('failed', 0, message);

      if (!aliveRef.current) return;
      setPhase({
        kind: 'failed',
        message,
        hint: cloudKind ? hintForCloud(cloudKind) : hintForTrouble(trouble),
        ...(trouble ? { trouble } : {}),
      });
    }
  }, [
    source,
    sourceService,
    effectiveRunner,
    onConverted,
    parseMode,
    rangeStart,
    rangeEnd,
    engine,
    runRecorder,
    isMineruCloud,
    cloudJobs,
    cloud,
    cloudAvailable,
    cloudReason,
    cloudBlockedReason,
    applyCloudOutcome,
  ]);

  /*
   * 什么时候不再渲染这个面板（2026-11-11 改）。
   *
   * ## 原来的判断漏了一种情况
   *
   * 原来只要 `needsConversion()` 为 false（即 textStatus 已是 ready）
   * 就整个不渲染。但分片解析之后 textStatus 正是 ready ——
   * 用户解析了 2 页，想接着解析第 3-10 页时，**面板消失了，没有入口**。
   * 这是我在做「分片合并」时留下的连带问题（合并让分片有意义了，
   * 但入口没跟着留）。
   *
   * ## 现在的判断
   *
   * 用 `alwaysShow` 让宿主（解析页）永远挂这个面板；
   * 不传时保持老行为（整理页里只在需要补正文时出现）。
   */
  if (!alwaysShow && !needsConversion(source.textStatus, source.kind)) return null;

  /*
   * 这台环境跑不了当前选的引擎吗（2026-11-29 改为按引擎判断）。
   *
   * 原来只看本机 MinerU 的 `available`：选了 MinerU 云端后，如果本机
   * MinerU 没装，面板会显示「这台机器现在用不了 MinerU」—— 而云端那条路
   * 跟本机 MinerU 装没装**毫无关系**，这话会把人带偏。
   */
  const unavailable = isMineruCloud ? !cloudAvailable : !effectiveRunner.available;
  const unavailableReason = isMineruCloud ? cloudReason : effectiveRunner.unavailableReason;
  const unavailableTitle = isMineruCloud
    ? '云端解析现在用不了'
    : engine === 'deepseek'
      ? 'DeepSeek 云 OCR 现在用不了'
      : '这台机器现在用不了 MinerU';
  /**
   * 资料已经有正文了（2026-11-11）。
   *
   * 这时面板的语义变了：不是「补正文」，而是「继续解析其它页」。
   * 标题与说明都要换一套说法 —— 否则用户会看到
   * 「这是一份扫描件，没有文字层」而困惑（明明有正文）。
   */
  const hasText = !needsConversion(source.textStatus, source.kind);

  /*
   * 解析方式选择器（2026-11-30 提到外面复用）。
   *
   * 为什么要复用：有文字层的 PDF 选了「完整解析」时，面板会显示
   * 「这份 PDF 已经有文字层了……把上面改成「指定页范围」」——
   * 可当时那个「上面」根本没渲染（被拦下的分支只画了一句说明），
   * 用户按提示找控件却找不到（真跑验收就挂在这里：`分片解析` 的
   * radio 点不到）。所以拦下时也要把选择器摆在说明旁边。
   */
  const rangePicker = (
    <PageRangePicker
      mode={parseMode}
      onModeChange={setParseMode}
      start={rangeStart}
      onStartChange={setRangeStart}
      end={rangeEnd}
      onEndChange={(v) => {
        /* 记下「用户动过」，避免 pageCount 到位后覆盖他填的数 */
        userTouchedEnd.current = true;
        setRangeEnd(v);
      }}
      pageCount={source.pageCount}
      fullOnly={isCloudOcr}
    />
  );

  return (
    <div className="convert-panel">
      {hasText ? (
        <>
          <p className="convert-panel__title">继续解析其它页</p>
          <p className="convert-panel__hint">
            这份资料已经有正文了（{source.segmentCount ?? 0} 段
            {source.pageCount ? ` / 共 ${source.pageCount} 页` : ''}）。
            {isCloudOcr ? (
              <>云端 OCR 只支持整本解析，重新解析会覆盖已有正文（通常只有识别质量不满意时才需要）。</>
            ) : isMineruCloud ? (
              /*
               * 2026-11-30：分片解析上线后，这块的语义变了 ——
               * 用户说「未解析完全的文件解析不了」，要的正是这里：
               * 选页范围补齐，而不是重跑整本。
               */
              <>想补齐没解析的页：上面选「指定页范围」，云端只解析那几页，其它的页保持原样。</>
            ) : (
              <>想解析还没解析的页，用下面的「分片解析」再跑一次 —— 新解析的页会合并进来，已解析的页不会丢。</>
            )}
          </p>
        </>
      ) : (
        <>
          <p className="convert-panel__title">
            {source.textStatus === 'no-text-layer'
              ? '这是一份扫描件，没有文字层'
              : source.textStatus === 'decode-failed'
                ? '这份文件的文字取不出来'
                : '这是一张图片'}
          </p>
          <p className="convert-panel__hint">
            {source.textStatus === 'no-text-layer'
              ? '它的内容是一张张图片，所以没有正文可以整理，也没法把知识点定位到具体句子。这不是文件坏了。'
              : source.textStatus === 'decode-failed'
                ? '文件里是有文字的（有字体、有绘制指令），但我们的解析没取出来。这是我们这边的问题 —— 用下面的按钮再试一次。'
                : '图片本身没有文字层，需要先识别成文字才能整理成知识点。'}
          </p>
        </>
      )}
      {/* 「有正文」时这句不适用 —— 它说的是「先把正文弄出来」 */}
      {hasText ? null : (
        <p className="convert-panel__hint">
          可以用本机装的 MinerU 把它转成带页码的正文，转完就能照常整理知识点，
          并且每条都能点回原文对应页。
        </p>
      )}

      {unavailable ? (
        <div className="convert-panel__unavailable">
          <p className="convert-panel__unavail-title">{unavailableTitle}</p>
          <p className="convert-panel__hint">{unavailableReason}</p>
        </div>
      ) : isMineruCloud &&
        cloudBlockedReason &&
        /*
         * 只在「还没开始」时挡（2026-11-29）。
         *
         * 刚解析完那一瞬间 textStatus 已经变成 ready，`cloudBlockedReason`
         * 立刻变成「这份资料不需要云端解析」—— 于是界面在**刚成功之后**
         * 又给一句「不需要」，把自己刚做完的事否掉了（截图里就是这样：
         * 上面写着「已转好 3 / 3 页」，下面接着说「这份资料不需要云端解析」）。
         * 失败态里也留着，因为那时用户要改的是页范围，按钮仍在。
         */
        (phase.kind === 'idle' || (phase.kind === 'failed' && phase.trouble === 'invalid-range')) ? (
        /*
         * 准入不满足时把按钮换成说明（方案第 3 节：点了才报错是假开关）。
         *
         * 2026-11-30 起有两种不满足：不是 PDF，或有文字层却选了「完整解析」。
         * 后者只是「整份不行」，改成指定页范围就能用 —— 所以标题不能再写
         * 「这份资料不需要云端解析」，那句话会让用户以为这条路对这份资料关了。
         *
         * 而且说明旁边必须留着解析方式选择器：提示里写着「把上面改成
         * 指定页范围」，控件却不在，用户只能干瞪眼（验收脚本真挂在这）。
         * 不是 PDF 时（改页范围也救不回来）就只留说明。
         */
        <>
          <div className="convert-panel__unavailable">
            <p className="convert-panel__unavail-title">这份资料不能这样上传到云端</p>
            <p className="convert-panel__hint">{cloudBlockedReason}</p>
          </div>
          {source.kind === 'pdf' ? rangePicker : null}
        </>
      ) : phase.kind === 'idle' ||
        phase.kind === 'running' ||
        /*
         * 页范围被拦下时也要**保留输入区**（2026-11-11）。
         *
         * 用户要改的就是那两个数字；如果把输入框藏起来、只留一句红字
         * 和「重试」，他得先点重试回到 idle 才能改 —— 多一步且反直觉。
         */
        (phase.kind === 'failed' && phase.trouble === 'invalid-range') ? (
        <div className="convert-panel__actions">
          {phase.kind === 'running' ? (
            <div className="convert-panel__progress">
              <div className="convert-panel__progress-top">
                <span className="convert-panel__phase">
                  {/*
                    兜底文案也要看引擎（2026-11-16）。
                    原来一律写「正在启动 MinerU…」——
                    云 OCR 那条路根本不启动 MinerU，界面上却这么说，
                    用户会以为选错了，或者以为程序走错了路。
                  */}
                  {phase.progress?.phase ??
                    (isMineruCloud
                      ? '正在提交到 mineru.net…'
                      : isCloudOcr
                        ? '正在上传到 DeepSeek…'
                        : '正在启动 MinerU…')}
                </span>
                <span className="convert-panel__ratio">
                  {phase.progress?.detail ??
                    (phase.progress?.ratio !== null && phase.progress?.ratio !== undefined
                      ? `${Math.round(phase.progress.ratio * 100)}%`
                      : '')}
                </span>
              </div>
              {/*
               * 进度条只在拿到真实百分比时画。
               * 拿不到就留空 —— 画一条永远不动的假进度条比没有更糟，
               * 用户会盯着它等，而它其实不知道自己在哪。
               */}
              {phase.progress?.ratio !== null && phase.progress?.ratio !== undefined ? (
                <div className="convert-panel__bar" role="progressbar" aria-valuenow={Math.round(phase.progress.ratio * 100)} aria-valuemin={0} aria-valuemax={100}>
                  <div
                    className="convert-panel__bar-fill"
                    style={{ width: `${Math.round(phase.progress.ratio * 100)}%` }}
                  />
                </div>
              ) : null}
              <p className="convert-panel__note">
                {isMineruCloud
                  ? effectiveParseMode === 'range'
                    ? '只把这几个页上传到 mineru.net，由官方 vlm 模型识别。每 5 秒查一次进度；页数由云端给出，没给就只显示阶段。可以切走做别的，回来会接着等。'
                    : '整份上传到 mineru.net，由官方 vlm 模型识别。每 5 秒查一次进度；页数由云端给出，没给就只显示阶段。可以切走做别的，回来会接着等。'
                  : isCloudOcr
                    ? '正在整份上传并由服务端识别。按页计费；上传阶段没有百分比可看，注意别关窗口。'
                    : '整本大书要几十分钟。进度是 MinerU 当前阶段的进度（比如「文字识别 112/252」），不是整本的百分比 —— 阶段会往下走，说明它在干活。'}
              </p>
            </div>
          ) : (
            <>
              {/*
                解析方式（2026-11-11）。
                完整解析 = 整份；分片解析 = 指定起止页。
                只在 idle 状态显示 —— 跑起来之后改它没有意义。
              */}
              {/*
                云 OCR（DeepSeek）不支持按页范围解析（ocr-runner 会直接报错），
                所以只给它「整本解析」，不显示分片选项——别让用户选了再撞错。
                本机 MinerU 与 **MinerU 云端**（2026-11-30 起）都可以选完整/分片：
                云端走上游 `page_ranges`，本地拆不拆文件由它自己管。
              */}
              {rangePicker}

              <button
                type="button"
                className="btn-fill btn-fill--sm"
                onClick={() => void start()}
              >
                {/*
                  按钮文案要看语境（2026-11-11）。
                  已有正文时「转成正文」是错的 —— 那是第一次解析的说法；
                  这时用户是在「接着解析更多页」。

                  2026-11-16：文案还要看**引擎**。原来写死「用本机 MinerU」，
                  切到云 OCR 后按钮仍在说 MinerU —— 界面在说谎。
                */}
                {effectiveParseMode === 'full'
                  ? hasText
                    ? '重新解析整本'
                    : isMineruCloud
                      ? '用 MinerU 云端解析'
                      : isCloudOcr
                        ? '用 DeepSeek 云 OCR 识别'
                        : '用本机 MinerU 转成正文'
                  : '解析这几页'}
              </button>
              <p className="convert-panel__note">
                {effectiveParseMode === 'full'
                  ? hasText
                    ? '会把整本重新解析一遍，覆盖已有正文（通常只有识别质量不满意时才需要）。整本大书可能要几十分钟。'
                    : isCloudOcr
                      ? /*
                         * 云 OCR 的说明（2026-11-16 补）。
                         * 原来这里说的是「下载识别模型」—— 那是 MinerU 的事，
                         * 云 OCR 什么都不下载。而且它有一个用户必须知道的事实：
                         * 只能整份上传，且服务端网关对请求体有上限。
                         */
                        '整份上传到 DeepSeek 识别，不用在本机装任何东西。按页收费（1.5 元 / 1000 页），不会切出插图。注意：目前只能整份上传，服务端网关对请求体有体积上限，太大的扫描件可能被拒 —— 那种情况改用本机 MinerU。'
                      : isMineruCloud
                        ? /*
                           * MinerU 云端解析的说明（2026-11-29）。
                           * 三件事必须写在按钮旁边，而不是只写在设置页：
                           * 文件会离开本机、按官方价格计费、会切出插图。
                           *
                           * ⚠️ 这里原来写的是 `isCloud`，把 MinerU 云端和
                           * DeepSeek 云 OCR 混成一支 —— 结果选了 MinerU 云端
                           * 却看到 DeepSeek 的「不会切出插图」，等于界面在说谎。
                           */
                          '整份上传到 mineru.net 由官方 vlm 模型识别，不用在本机装任何东西，会切出插图（比 DeepSeek 云 OCR 多这一项）。按官方价格计费；文件会上传到 mineru.net，不点这个按钮就不会上传。'
                        : '首次运行可能要下载识别模型，会有一段没有反应 —— 那是正常的，不是卡死了。整本大书可能要几十分钟。'
                  : isCloudOcr
                    ? '云端 OCR 目前只能整份上传，做不到只解析指定页范围 —— 需要按页解析请切回本机 MinerU。'
                    : isMineruCloud
                      ? '只把这几页上传到 mineru.net 解析（云端按 page_ranges 裁），已经解析过的页保持原样。补页就用这个。'
                      : '只解析指定的页范围，通常几十秒就好。适合先看某一章，或分批把整本凑齐。'}
              </p>

              {/*
                页范围被拦时不在这里重复红字（2026-11-11）。
                `PageRangePicker` 已经在那两个输入框旁边显示了同一句话 ——
                就在用户要改的地方。这里再写一遍会变成三处重复
                （选择器内联 + 这里 + 下面的失败块），实测截图里很啰嗦。
              */}
            </>
          )}
        </div>
      ) : null}

      {phase.kind === 'done' ? (
        <div className="convert-panel__done">
          <p className="convert-panel__done-title">
            已转好 {phase.report.pagesWithText} / {phase.report.pageCount} 页，共{' '}
            {phase.report.segmentCount} 段
            {/*
              分片解析时补一句「这次只写了几页」，2026-11-11。
              合并模式下 segmentCount 是库里总数，不说明会让人以为整本都被重写了。
            */}
            {phase.report.writtenPageCount !== undefined &&
            phase.report.writtenPageCount !== phase.report.segmentCount
              ? `（这次写入 ${phase.report.writtenPageCount} 页，其余页保持原样）`
              : ''}
          </p>
          <p className="convert-panel__hint">
            页码与原书一一对应，可以逐页对照检查。识别难免有错字，
            发现哪页不对就点开原文看看。
          </p>
          {/*
            「继续解析」按钮（2026-11-11）。
            
            之前解析完成后 phase 是 done，面板里只剩一句结果文字 ——
            想接着解析下一段就得先点「重试」回到 idle，而那个按钮
            只在失败态出现。用户在这里没有任何可点的东西。
            
            分片解析的用法本来就是「一段一段来」，所以这里必须给入口。
          */}
          <button
            type="button"
            className="btn-ghost"
            onClick={() => {
              setPhase({ kind: 'idle' });
              setFigureNote(null);
            }}
          >
            继续解析其它页
          </button>
          {phase.report.emptyPages.length > 0 ? (
            <p className="convert-panel__warn">
              这几页没有识别出文字（整页插图或扉页）：
              {phase.report.emptyPages.slice(0, 20).join('、')}
              {phase.report.emptyPages.length > 20 ? ' …' : ''}
            </p>
          ) : null}
          <p className="convert-panel__meta">
            {/*
              云端的结果不该写「档位 cloud」—— 那是本地 MinerU 的措辞，
              用户看不懂「档位」在这里指什么。写清是云端解析出来的。
            */}
            {phase.report.tier === 'cloud'
              ? `来源 云端解析（mineru.net · ${phase.report.producer}）`
              : `档位 ${phase.report.tier}${
                  phase.report.producer !== 'unknown' ? ` · MinerU ${phase.report.producer}` : ''
                }`}
          </p>
          {/*
            取图进度 / 结果（2026-11-08）。
            单独一行放在「转换完成」块里：正文已经可用，取图是后续的补充动作。
            如实显示成功与失败张数 —— 不写成「已全部取回」。
          */}
          {figureNote ? <p className="convert-panel__hint">{figureNote}</p> : null}
          {onOpenPage ? (
            <button
              type="button"
              className="btn-ghost"
              onClick={() => onOpenPage(1)}
            >
              打开原文逐页对照
            </button>
          ) : null}
        </div>
      ) : null}

      {/*
        页范围不合法时不渲染失败块（2026-11-11）。
        输入区还开着，红字就在那两个输入框旁边 —— 那才是用户要改的地方。
        再给一个「重试」按钮反而误导（他会以为要重试才有用）。
      */}
      {phase.kind === 'failed' && phase.trouble !== 'invalid-range' ? (
        <div className="convert-panel__failed">
          {/*
            message 与 hint 的分工（2026-11-11 晚修重叠）。

            这两行来自两个地方：
              - message：主进程报上来的**具体情况**（含 MinerU 的原因）
              - hint：前端按 trouble 给的**下一步做什么**

            对 `server-not-running` 这种「原因和做法是同一件事」的情况，
            两边会说出几乎一样的两段话 —— 实测界面上出现了重复。
            所以这一类只显示 hint（它更完整、给了两步操作），
            其余情况仍然两行都显示（原因 + 做法）。
          */}
          {phase.trouble === 'server-not-running' ? null : (
            <p className="convert-panel__failed-msg">{phase.message}</p>
          )}
          <p className="convert-panel__hint">{phase.hint}</p>
          <button type="button" className="btn-ghost" onClick={() => setPhase({ kind: 'idle' })}>
            重试
          </button>
        </div>
      ) : null}
    </div>
  );
}

/**
 * MinerU 云端解析的失败 → 「下一步做什么」（2026-11-29）。
 *
 * 与 hintForTrouble 分开：那套 trouble 是本地 MinerU 的分类（没装 / 环境坏 /
 * 服务没起），对着云端说这些只会让人去找不存在的东西。
 * 这里的 kind 来自 cloud-client.ts 的错误归一，一类一句话。
 */
function hintForCloud(kind: string): string {
  switch (kind) {
    case 'no-token':
      return '到「设置 → 文档解析」里填一次 MinerU 官方 Token（免费注册就有）。填完回来再点一次。';
    case 'token-expired':
      return 'Token 过期了（MinerU 那边的凭据有有效期）。到「设置 → 文档解析」里重新领一个填进去，再点一次就行 —— 这次没有扣页，也没有写入任何内容。';
    case 'invalid-range':
      return '页范围不合法（起止颠倒、超出总页数，或不是整数）。改成这份 PDF 里真实存在的页再解析。';
    case 'bridge-missing':
      return '云端解析要在桌面版里用 —— 浏览器直开没有上传通道。';
    case 'too-large':
      return '云端只收 200MB 以内的 PDF。这份太大了，先在本机压一下，或者用本机 MinerU 解析。';
    case 'too-many-pages':
      return '云端一次最多 600 页。份数多的话拆成两份 PDF 分别导入。';
    case 'no-page-count':
      return '还没读到这份 PDF 的页数，云端解析要求页数与本地一一对应，所以现在不能提交。等资料加载完再来一次。';
    case 'no-file':
      return '库里没有存这份资料的原件（可能是导入时超过了当时的上限）。重新导入一次那份 PDF 即可。';
    case 'already-running':
      return '等手上这次结束再提交。可以切走做别的，回来自动接着等。';
    case 'timeout':
      return '云端半小时内没跑完，已经放弃等待。可以稍后重试 —— 任务在 MinerU 那边可能仍在跑，重试不会重复扣页（同一份任务会接着查）。';
    case 'page-count-mismatch':
      return '云端返回的页数与这份 PDF 对不上，为了不把正文串页，整批结果都没有写进来。换成本机 MinerU 解析这份文件。';
    case 'network':
      return '连不上 mineru.net。检查网络与代理后重试（任务在云端可能已经建好，重试会接着查）。';
    case 'api-error':
      return 'MinerU 那边报了错（原因在上面的原话里）。常见是文件损坏或格式不支持；换成本机 MinerU 试试。';
    case 'http':
    case 'http-error':
      return '云端请求被拒绝。检查 Token 是否还有效（设置 → 文档解析），或者到 mineru.net 看看账户状态。';
    case 'put-failed':
      return '上传到云端存储这一步失败了（预签名地址没过）。多半是网络中断，重试一次 —— 文件没有解析，也不会扣页。';
    case 'unsupported-image':
    case 'not-found':
      return '取插图时读不到文件（解析缓存可能已被清理）。正文已经写好了，插图可以重新解析这份资料补上。';
    case 'invalid-batch':
    case 'bad-response':
    case 'invalid-response':
      return '云端返回的内容读不懂 —— 可能是接口变了。把上面的原话记下来反馈。';
    case 'zip':
      return '云端结果包里没有可用的正文文件，这次什么都没写。重试一次；再不行报告给我们。';
    case 'forbidden-host':
    case 'forbidden-path':
      return '这次请求被安全策略拦下了（域名或路径不在白名单里）。这是程序的问题，请反馈。';
    case 'empty-file':
      return '这份文件是空的（0 字节），没有可解析的内容。重新导入一次试试。';
    case 'internal':
      return '主进程处理这次云端解析时自己出错了（不是网络问题）。把上面的原话记下来反馈给我们。';
    default:
      return '再试一次；如果一直失败，改用本机 MinerU 解析这份资料。';
  }
}

/** 把 trouble 分类翻成「下一步做什么」。不写「出错了，请重试」这种废话。 */
function hintForTrouble(trouble?: string): string {
  switch (trouble) {
    case 'not-installed':
      return '没找到 MinerU。装好之后重启应用，或在设置里填 mineru-kit.exe 的路径。';
    case 'broken':
      return 'MinerU 装了但跑不起来 —— 多半是它的 Python 环境坏了。到 MinerU 目录里重新激活一次环境试试。';
    case 'server-not-running':
      /*
       * 2026-11-11 实测最常见的一类。
       *
       * ⚠️ 现在程序会**自动启动服务并重试**（见 main.cjs），
       * 用户正常不会看到这一条。它还留着是因为主进程那次自动启动
       * 也可能被绕过（比如旧版本主进程），那时至少给个说明。
       * 措辞也改了：不再要求用户敲命令 —— 那是我们该做的事。
       */
      return 'MinerU 的本地服务没启动。程序会尝试自动启动它；如果一直不行，到设置的「文档解析」里检查 MinerU 状态。';
    case 'server-start-failed':
      /*
       * 自动启动也失败了。这时**不能**再让用户敲命令 ——
       * 那说明问题比「服务没开」更深（环境坏了 / 装得不完整）。
       * 指向设置页，那里有完整的状态与安装说明。
       */
      return '程序没能把 MinerU 的服务启动起来。这通常不是操作问题，而是 MinerU 本体装得不完整 —— 到设置的「文档解析」里能看到具体状态和安装说明。';
    case 'server-started-still-failing':
      return '服务已经起来了，但它一启动就退出。多半是模型没下载完整，到设置的「文档解析」里查看，或重新跑一次模型下载。';
    case 'run-failed':
      return 'MinerU 处理这份文件时出错。常见原因：文件损坏、加密 PDF、页数超出限制。换一份文件试试能区分是哪一种。';
    case 'bad-output':
      return 'MinerU 说成功了，但输出读不懂 —— 可能是版本不匹配。请确认装的是 MinerU 4.x。';
    case 'aborted':
      return '转换被取消了。已经转好的部分没有写回，可以重新开始。';
    case 'missing-file':
      return '原文件找不到了。可能被移动或删除，需要重新导入那份 PDF。';
    case 'mineru-cloud':
      /*
       * MinerU 云端解析（2026-11-29）。具体原因在 message 里，
       * 这里只在 kind 缺失时兜一句 —— 正常情况下走 hintForCloud。
       */
      return '换成本地 MinerU 解析这份资料，或者到「设置 → 文档解析」里检查云端解析配置。';
    case 'cloud-ocr':
      /*
       * 云 OCR 的失败（2026-11-16 新增）。
       *
       * 走 default 会说「看看 MinerU 那边的日志」—— 可用户用的是云 OCR，
       * 本机 MinerU 可能压根没装。让人去找一个不存在的东西，比不给提示更糟。
       * 具体原因已经写在上面的 message 里（服务端原话 / 网关拒收 / 字节数），
       * 这里只给下一步做什么。
       */
      return '云 OCR 这条路走不通时，改用「本机 MinerU」解析这份资料 —— 它支持按页范围，不受云服务网关的体积上限限制。';
    default:
      return '再试一次；如果一直失败，看看 MinerU 那边的日志。';
  }
}

/**
 * 取资料原文件的绝对路径。
 *
 * ## 两条路
 *
 * 1. **查主进程的登记表**：导入时记下的 `sourceId → 路径`。
 *    只在「导入那一刻」拿得到 File 的路径，过了就没了（浏览器安全设计）。
 * 2. **让用户当场选一次原文件**：兜底。
 *
 * 为什么必须有第 2 条（2026-11-07 用户实测暴露的）：
 * 路径登记是后加的功能，**升级前导入的资料一条记录都没有**，
 * 于是点转换只会看到「拿不到原文件路径」，而一份 45MB 的扫描教材
 * 让他「重新导入一次」代价太大 —— 还会丢掉已有的知识点与题目引用。
 * 让他指一次原文件，比逼他重导合理得多。
 *
 * 拿不到时返回 null，由调用方如实告知，不猜一个路径去调用。
 */
async function resolveSourcePath(
  source: Source,
  pickFile: () => Promise<string | null>,
): Promise<string | null> {
  const bridge = typeof window !== 'undefined' ? window.openleaner : undefined;
  const lookup = (bridge as unknown as {
    sourcePath?: (id: string) => Promise<string | null>;
  } | undefined)?.sourcePath;

  if (typeof lookup === 'function') {
    try {
      const remembered = await lookup(source.id);
      if (remembered) return remembered;
    } catch {
      /* 落到下面的手动选择 */
    }
  }

  // 登记表里没有（升级前导入的、或原文件被移动/删除）→ 请用户指一次
  return await pickFile();
}

/**
 * 把「库里存的原始字节」落成临时文件，返回可交给 MinerU 的绝对路径
 * （2026-11-16）。
 *
 * ## 解决的问题
 *
 * 用户报：「解析选择的 pdf 的时候需要再在文件资源管理器里选择一次
 * 要解析的文件。」而那份 PDF 其实**已经完整存在库里**
 * （IndexedDB 的 `sourceFiles` 分区，实测 55.07 MiB 与磁盘逐字节一致）。
 *
 * 之所以还要重选：MinerU 是命令行程序，只能吃磁盘路径，而
 * 「sourceId → 路径」那张表只在主进程内存里（路径含个人信息，
 * 不该进备份），应用一重启就空。于是手里有原件却拿不出路径。
 *
 * ## 现在
 *
 * 从库里取字节 → 经 `materializeSourceFile` 写到
 * `userData/mineru-input/<sourceId><ext>` → 用这个路径调 MinerU。
 * 同一份资料重解析时按大小判断要不要重写，不会越堆越多。
 *
 * ## 拿不到就如实返回 null
 *
 * 库里没存原件的情况：导入时超过当时的存储上限（60 MiB 时代的旧资料）、
 * 或配额满导致降级成 fileStored=false。这时返回 null，
 * 由调用方回退到「请用户指一次」，并说明原因 —— 不猜路径。
 */
async function materializeFromLibrary(
  source: Source,
  sourceService: SourceService,
): Promise<string | null> {
  const bridge = typeof window !== 'undefined' ? window.openleaner?.mineru : undefined;
  const put = bridge?.materializeSourceFile;
  if (typeof put !== 'function') return null;

  /* 只有 PDF 与图片需要原件；docx/pptx 的正文早就切进分段了 */
  if (source.kind !== 'pdf' && source.kind !== 'image') return null;

  /*
   * ⚠️ 这里**不要**用 `source.fileStored === false` 提前返回（2026-11-17 实测）。
   *
   * 那个字段会过期：资料删进回收站时，`sourceFiles` 里的原件字节会被
   * 连带清掉；从回收站恢复时资料行回来了、字节回不来，而 `restore()`
   * **没有把 fileStored 设回 false** —— 于是它继续写 `true`。
   *
   * 用户库里的实测数据：
   *   高等数学 442 页   fileStored=true   sourceFiles 里**没有**这条记录
   *
   * 信了这个字段的后果：去取字节、取不到、回落到「请用户重新选文件」——
   * 而真正该做的是**直接承认库里没有**，给一句准确的话，
   * 而不是让用户白跑一趟文件管理器。
   *
   * `getOriginalFile` 本来就是「读不到返回 null」，那才是最可靠的判据：
   * **以实际能否取到为准，不以记账字段为准**。
   */
  let bytes: Uint8Array | null = null;
  try {
    bytes = await sourceService.getOriginalFile(source.id);
  } catch {
    return null;
  }
  if (!bytes || bytes.byteLength === 0) return null;

  /*
   * 扩展名：MinerU 的白名单只认 .pdf / 图片那几种。
   *
   * 用 `extOf` 而不是在这里再写一个正则（2026-11-17 抽出去）：
   * 导出原件那条路也要同一套规则，两处各写一遍必然漂移 ——
   * 漂移的表现是「导出能用、交给 MinerU 却报不支持」或者反过来。
   * 那个函数有 8 项单测。
   */
  const ext = extOf(source);

  try {
    const r = await put(source.id, ext, bytes);
    return r.ok ? r.filePath : null;
  } catch {
    return null;
  }
}
