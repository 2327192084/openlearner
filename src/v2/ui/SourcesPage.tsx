import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Source } from '@/core/model.ts';
import type { SourceService, ImportOutcome } from '@/core/sources.ts';
import {
  describeArtifactCounts,
  hasArtifacts,
  type SourceArtifactCounts,
  type SourcePurgeService,
} from '@/core/source-purge.ts';
import { IconSources, IconUpload } from './icons.tsx';
import { ConfirmDialog } from './dialog.tsx';
import { disambiguateTitles } from '@/core/source-title.ts';
import { RenameField } from './RenameField.tsx';
import { extOf } from '@/v2/core/source-ext.ts';

/**
 * 资料页。
 *
 * 按截图还原：
 *  - 标题「资料」+ 副标题 + 右侧「已归档 (N)」+ 朱砂「添加资料」按钮
 *  - 两个标签：文件 / 粘贴文本
 *  - 虚线拖放区（可一次放多个）
 *  - 格式说明那一行灰字
 *  - 「PDF 解析」折叠（讲扫描件与公式多的文件）
 *
 * ## 为什么标签而不是一个按钮
 *
 * 两种资料的「导入体验」完全不同：
 * 文件要选/拖，粘贴要文本框。
 * 塞进一个入口会让用户猜「我该点哪里」。
 *
 * ⚠️ 2026-11-16 删掉了第三个标签「音频 / 录音」。
 * 用户原话：「这些还没有做的功能无论是描述还是按钮都删掉。」
 * 那个标签点进去只有一句「音频转写还在做」，是个**说明为什么不行的按钮**，
 * 没有任何可做的事。音频转写要做，得先定转写引擎，是另一件事；
 * 真做了就在 `pages.ts` 新增一页，不要在这里先摆一个空标签。
 */

type Tab = 'file' | 'paste';

export interface SourcesPageProps {
  service: SourceService;
  /** 点资料行 —— 打开阅读器看原文 */
  onOpenSource: (source: Source) => void;
  /**
   * 跳到某一份资料的某一页（2026-11-13）。
   *
   * 与 `onOpenSource` 分开：那个是「打开看原文」，这个是「直接到第 N 页」。
   * 阅读器早就有页码输入框了，但**资料库这一侧只有「打开」** ——
   * 用户从列表看到「442 页」，想到第 200 页还得先打开、再滚到输入框、再输入。
   */
  onOpenSourceAtPage?: (source: Source, page: number) => void;
  /** 点「整理」—— 把这份资料整理成知识点 */
  onOrganizeSource?: (source: Source) => void;
  /** 导入成功后通知上层刷新卡片池 */
  onImported?: () => void;
  /**
   * 删资料时清「关联产物」的服务（2026-11-30，用户要求两个选择按钮）。
   *
   * 可选：拿不到时确认框只给「删除」一个按钮，与改之前一样 ——
   * 不摆一个点了必然失败的第二个按钮（仓库纪律：不做假开关）。
   */
  purge?: SourcePurgeService;
}

export function SourcesPage({
  service,
  onOpenSource,
  onOpenSourceAtPage,
  onOrganizeSource,
  onImported,
  purge,
}: SourcesPageProps) {
  const [tab, setTab] = useState<Tab>('file');
  const [sources, setSources] = useState<Source[] | null>(null);
  /**
   * 重名消歧（2026-11-11）。
   *
   * 用户库里有**两份同名 PDF**（同一次导入做了两次，内容不同）。
   * 与「文档解析」「整理知识点」共用同一个纯函数 ——
   * 三个入口看到的编号必须一致，否则用户会更糊涂。
   *
   * ⚠️ 注意改的是**这个**文件（`src/v2/ui/SourcesPage.tsx`），
   * 不是 `src/pages/sources/SourcesPage.tsx` —— 后者是 v1，
   * `App.tsx` 引用的是 `./SourcesPage.tsx`（v2 这份）。
   * 我第一次就改错了文件，改完发现标题没变才查出来。
   */
  const titleById = useMemo(() => disambiguateTitles(sources ?? []), [sources]);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<{ done: number; total: number; name: string } | null>(
    null,
  );
  const [results, setResults] = useState<ImportOutcome[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const [pasteText, setPasteText] = useState('');
  const [pasteTitle, setPasteTitle] = useState('');
  /** 待删除的资料。二级确认框由它驱动，删完清空。 */
  const [deleting, setDeleting] = useState<Source | null>(null);
  /**
   * 「连关联产物一起删」会删掉多少东西（2026-11-30）。
   *
   * 打开确认框时数一遍，把数字写进按钮与说明 —— 「一并删除」这种操作
   * 必须让人看见代价再点。`null` = 还没数出来/没数成：那时不出现第二个
   * 按钮，因为一个说不出会删多少的按钮，比没有这个按钮更危险。
   */
  const [artifactCounts, setArtifactCounts] = useState<SourceArtifactCounts | null>(null);
  /**
   * 正在改名的那份资料（2026-11-13 傍晚，用户要求）。
   *
   * 存 id 而不是 Source 对象：改名成功后 load() 会换出新的数组，
   * 存对象的话这份引用就过期了；存 id 则始终指向「那一行」。
   */
  const [renamingId, setRenamingId] = useState<string | null>(null);
  /**
   * 正在导出原件的那份资料（2026-11-17）。
   *
   * 导出要读几十 MB 字节 + 等用户选保存位置，有停顿，
   * 按钮上给个「导出中…」比什么都不显示好。
   */
  const [exportingId, setExportingId] = useState<string | null>(null);
  /** 导出结果（成功给了路径 / 失败给了原因），按资料 id 挂在行下面 */
  const [exportNote, setExportNote] = useState<{ id: string; text: string } | null>(null);
  /**
   * 正在填页码的那份资料（2026-11-13）。
   *
   * 内联在行里展开一个小小的页码输入，而不是弹窗 ——
   * 用户只是想去第 200 页，弹一个模态框去填一个数字太重。
   */
  const [jumpFor, setJumpFor] = useState<string | null>(null);
  const [jumpText, setJumpText] = useState('');

  const fileInputRef = useRef<HTMLInputElement | null>(null);

  /**
   * 本机 MinerU 是否可用（2026-11-11）。
   *
   * 从 preload 的同步 getter 读 —— 主进程启动时探测过一次，
   * 这里只取结果，不再触发探测。
   *
   * 为什么要判断它：无文字层的文件只有靠 MinerU 才能转出正文。
   * 没装的时候不该给一个点了必然失败的按钮（硬约束：不做假开关），
   * 而应直接说明去哪装。
   */
  const mineruReady = Boolean(
    typeof window !== 'undefined' ? window.openleaner?.mineru?.available : false,
  );

  /**
   * 导入后发现的「没有文字层」的资料（2026-11-11）。
   *
   * 只在**刚导入**的结果里找，不是全库扫：
   * 全库扫会把用户几个月前的旧扫描件每次都翻出来提醒一遍，
   * 那是骚扰而不是帮助。
   */
  const noTextSources: Source[] = useMemo(() => {
    const out: Source[] = [];
    for (const r of results ?? []) {
      if (r.ok && r.source && r.source.textStatus === 'no-text-layer') {
        /* 同一次导入里可能重复出现（拖了两次同名文件），去重 */
        if (!out.some((s) => s.id === r.source!.id)) out.push(r.source);
      }
    }
    return out;
  }, [results]);

  const load = useCallback(async () => {
    try {
      const all = await service.list();
      setSources(all);
    } catch (err) {
      setError(err instanceof Error ? err.message : '读不出资料列表');
    }
  }, [service]);

  useEffect(() => {
    void load();
  }, [load]);

  /**
   * 改名（2026-11-13 傍晚，用户要求）。
   *
   * 走现成的 `SourceService.update(id, { title })` —— 它早就有这个能力，
   * 只是从来没有界面调用它。这里不改服务层语义：
   * 它会顺带刷 `updatedAt`，那是对的（改名就是用户改属性）。
   *
   * 改名**不影响**任何派生数据：段落、知识点、题组都按 sourceId 关联，
   * 名字只是显示用的。所以不需要重建段、也不需要提示「关联会失效」。
   */
  async function renameSource(id: string, title: string) {
    const next = await service.update(id, { title });
    if (!next) throw new Error('这份资料已经不在了（可能刚被删掉）');
    setRenamingId(null);
    await load();
  }

  /**
   * 导出原件成真正的文件（2026-11-17）。
   *
   * ## 为什么会需要这个
   *
   * 用户原话：「我需要的是存原件的位置，你给这个不是原件啊」。
   *
   * 原件**确实存着**（PDF 每个字节都在 IndexedDB 的 sourceFiles 里，
   * 实测 55 MB 与磁盘原文件 MD5 一致），但磁盘上**没有任何 .pdf 文件** ——
   * 字节被切碎存在 leveldb 的 000004.log 里，和知识点、题目混在一起。
   *
   * 所以「告诉我原件在哪个文件夹」在当前架构下无解：没有那个位置。
   * 能给的只有这一条 —— 把字节还原成一个真文件交出去。
   *
   * ## 拿不到原件时如实说
   *
   * `fileStored` 会过期（删进回收站再恢复时字节不会回来，
   * 见 trash.ts restore 的注释），所以这里**以能不能真的取到为准**，
   * 并且提示用户「重新导入一次就能补上」—— 而不是弹一个保存框
   * 然后写一个 0 字节的文件。
   */
  async function exportOriginal(s: Source) {
    setExportingId(s.id);
    try {
      const bytes = await service.getOriginalFile(s.id);
      if (!bytes || bytes.byteLength === 0) {
        setExportNote({
          id: s.id,
          text: '库里没有这份资料的原件（可能是删除后又从回收站恢复的，恢复不会带回原件）。重新导入一次那份文件即可补上。',
        });
        return;
      }
      const bridge = (window as unknown as {
        openleaner?: { library?: { exportSourceFile?: (n: string, e: string, b: Uint8Array) => Promise<{ ok: boolean; filePath?: string; size?: number; canceled?: boolean; message?: string | null }> } };
      }).openleaner?.library;
      if (typeof bridge?.exportSourceFile !== 'function') {
        setExportNote({ id: s.id, text: '这个环境不支持导出（需要在桌面应用里用）。' });
        return;
      }
      const r = await bridge.exportSourceFile(s.title, extOf(s), bytes);
      if (r.canceled) return;
      setExportNote({
        id: s.id,
        text: r.ok
          ? `已导出到 ${r.filePath}（${((r.size ?? 0) / 1048576).toFixed(2)} MiB）`
          : `导出失败：${r.message ?? '未知原因'}`,
      });
    } catch (e) {
      setExportNote({ id: s.id, text: e instanceof Error ? e.message : '导出失败' });
    } finally {
      setExportingId(null);
    }
  }

  /**
   * 打开确认框时先数一遍「由它整理出的东西」（2026-11-30）。
   *
   * 数不出来（存储异常）就让第二个按钮不出现：宁可少一个选项，
   * 也不要让用户点一个「不知道会删多少」的按钮。
   */
  useEffect(() => {
    if (!deleting || !purge) {
      setArtifactCounts(null);
      return;
    }
    let cancelled = false;
    setArtifactCounts(null);
    purge
      .count(deleting.id)
      .then((counts) => {
        if (!cancelled) setArtifactCounts(counts);
      })
      .catch(() => {
        if (!cancelled) setArtifactCounts(null);
      });
    return () => {
      cancelled = true;
    };
  }, [deleting, purge]);

  /**
   * 删除一份资料。
   *
   * 用 SourceService.remove() —— 它会级联删掉段、原始字节、手写注释，
   * 但**不会**删由这份资料整理出来的知识点、题组、题目与复习记录
   * （那是第二条按钮的事，见下面的 confirmPurge）。
   * 所以确认框里必须把「哪些会一起删、哪些会留下孤儿」讲清楚，
   * 不能只写一句「确定删除吗」。
   */
  const confirmDelete = useCallback(async () => {
    if (!deleting) return;
    await service.remove(deleting.id);
    setDeleting(null);
    setArtifactCounts(null);
    setResults(null);
    setError(null);
    await load();
    onImported?.();
  }, [deleting, service, load, onImported]);

  /**
   * 删除资料，并把它派生出来的一切一起清掉（2026-11-30，用户要求）。
   *
   * 两步走而不是一个事务：资料先删（它自己能进回收站，还可以还原），
   * 再清派生记录。中途失败时最坏是「资料没了、知识点还在」——
   * 那正是改之前的行为，用户看得懂、也能再点一次；反过来
   * 「知识点没了、资料还在」才会让人以为整理白做了。
   *
   * 派生记录**永久删除**、不进回收站，原因见 core/source-purge.ts 顶部。
   */
  const confirmPurge = useCallback(async () => {
    if (!deleting || !purge) return;
    await service.remove(deleting.id);
    await purge.purge(deleting.id);
    setDeleting(null);
    setArtifactCounts(null);
    setResults(null);
    setError(null);
    await load();
    onImported?.();
  }, [deleting, purge, service, load, onImported]);

  /** 导入文件（拖放与选择共用） */
  const importFiles = useCallback(
    async (files: File[]) => {
      if (files.length === 0 || busy) return;
      setBusy(true);
      setError(null);
      setResults(null);
      setProgress({ done: 0, total: files.length, name: files[0]?.name ?? '' });

      try {
        const outcomes = await service.importFiles(files, {
          onProgress: (done, total, name) => setProgress({ done, total, name }),
        });
        setResults(outcomes);
        /*
         * 把每个导入成功的资料与原文件的绝对路径对应起来登记给主进程。
         *
         * 为什么现在做：扫描件转换要用本机 MinerU，而 MinerU 是命令行程序，
         * 需要磁盘上的路径 —— 但渲染进程的 File 对象没有路径（浏览器安全设计）。
         * 只有在**导入的这一刻**我们手里同时有 File 和刚生成的 sourceId，
         * 过了这一步就再也拿不到原始路径了。
         *
         * 桌面版才有这个能力；浏览器里 pathOf 返回 null，静默跳过即可 ——
         * 浏览器本来也跑不了 MinerU。
         */
        void rememberSourcePaths(files, outcomes);

        await load();
        onImported?.();
      } catch (err) {
        setError(err instanceof Error ? err.message : '导入失败');
      } finally {
        setBusy(false);
        setProgress(null);
      }
    },
    [service, busy, load, onImported],
  );

  /** 粘贴文本导入 */
  const importPasted = useCallback(async () => {
    const text = pasteText.trim();
    if (!text || busy) return;
    setBusy(true);
    setError(null);
    setResults(null);
    try {
      const source = await service.importText(pasteTitle.trim() || '粘贴的文本', text);
      setResults([{ fileName: source.title, ok: true, source }]);
      setPasteText('');
      setPasteTitle('');
      await load();
      onImported?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : '导入失败');
    } finally {
      setBusy(false);
    }
  }, [service, pasteText, pasteTitle, busy, load, onImported]);

  /*
   * 归档功能 v1 没有实现（Source 上没这个字段）。
   * 这里不显示「已归档 (0)」—— 那会让人以为能点开一个空列表。
   * 等真做了归档再放上去。
   */

  return (
    <div className="sources-page">
      {/* 头部 */}
      <div className="sources-head">
        <div>
          <h1 className="sources-title">资料</h1>
          <p className="sources-sub">题目从这里生长。原文与引用一直保留。</p>
        </div>
        <div className="sources-head__right">
          <button
            type="button"
            className="btn-fill btn-fill--sm"
            onClick={() => fileInputRef.current?.click()}
            disabled={busy}
          >
            <IconUpload size={15} />
            添加资料
          </button>
        </div>
      </div>

      {/*
        「资料保存在 <IndexedDB 路径>」那条说明已删除（2026-11-17 用户要求）。
        用户原话：「那这个文件保存位置不要了，能导出原件就不需要这个功能了」。
        它解决不了任何问题：那个路径是数据库文件的位置，不是原件的位置，
        点开只有 000004.log 这类二进制。真正有用的是每行的「导出原件」。
      */}

      <input
        ref={fileInputRef}
        type="file"
        accept=".pdf,.docx,.pptx,.md,.markdown,.txt,.png,.jpg,.jpeg,.webp,.gif,.bmp,application/pdf,image/*"
        multiple
        hidden
        onChange={(e) => {
          void importFiles(Array.from(e.target.files ?? []));
          e.target.value = '';
        }}
      />

      {/* 空状态提示（还没有任何资料时） */}
      {sources !== null && sources.length === 0 ? (
        <div className="sources-empty">
          <h2 className="sources-empty__title">还没有资料</h2>
          <p className="sources-empty__desc">
            添加讲义、笔记或课件，之后就能用它们出题；题目会引用原文。
          </p>
        </div>
      ) : null}

      {/*
        课程选择条已删除（2026-11-11）。

        原来这里是「未分类  更改」—— 但那个「更改」按钮没有任何 onClick，
        点下去什么都不会发生。用户明确反馈「这两个按钮是假的，删掉」。

        而且整条都是死的：它不显示真实的课程归属（永远写死「未分类」），
        也不反映资料页的筛选状态。留着比没有更糟 ——
        它让用户以为能改，试一次就发现是摆设。

        真要做「按课程归类资料」，得先有课程管理（建/改名/删除）与
        逐份资料的归属编辑，那是独立一件事，不在这一行里硬塞。
      */}

      {/* 三标签 */}
      <div className="sources-tabs" role="tablist">
        {(
          [
            ['file', '文件', IconSources],
            ['paste', '粘贴文本', null],
          ] as const
        ).map(([id, label, Icon]) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={tab === id}
            className={`sources-tab${tab === id ? ' sources-tab--on' : ''}`}
            onClick={() => setTab(id as Tab)}
          >
            {Icon ? <Icon size={15} /> : null}
            {label}
          </button>
        ))}
      </div>

      {/* ---- 文件 ---- */}
      {tab === 'file' ? (
        <div
          className={`dropzone${dragging ? ' dropzone--over' : ''}${busy ? ' dropzone--busy' : ''}`}
          onDragOver={(e) => {
            e.preventDefault();
            setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={(e) => {
            e.preventDefault();
            setDragging(false);
            void importFiles(Array.from(e.dataTransfer.files));
          }}
        >
          {busy && progress ? (
            <>
              <div className="dropzone__title">
                正在导入 {progress.done}/{progress.total}
              </div>
              <div className="dropzone__name">{progress.name}</div>
              <div className="dropzone__bar">
                <div
                  className="dropzone__bar-fill"
                  style={{ width: `${(progress.done / Math.max(1, progress.total)) * 100}%` }}
                />
              </div>
            </>
          ) : (
            <>
              <button
                type="button"
                className="dropzone__inner"
                onClick={() => fileInputRef.current?.click()}
              >
                <span className="dropzone__icon" aria-hidden="true">
                  <IconUpload size={22} />
                </span>
                <span className="dropzone__title">把讲义、笔记或题组文件拖到这里，可以一次放多个</span>
                <span className="dropzone__formats">
                  PDF · Word · PowerPoint · Markdown · HTML · TXT · JSON 题组 · SRT / VTT 字幕 · PDF 与文本最大 8 MB，Word / PPT 最大 40 MB
                </span>
              </button>
              <button
                type="button"
                className="btn-ghost dropzone__pick"
                onClick={() => fileInputRef.current?.click()}
              >
                选择文件
              </button>
            </>
          )}
        </div>
      ) : null}

      {/* ---- 粘贴文本 ---- */}
      {tab === 'paste' ? (
        <div className="paste-box">
          <input
            className="paste-title"
            value={pasteTitle}
            onChange={(e) => setPasteTitle(e.target.value)}
            placeholder="标题（可选，默认取前 20 个字）"
            disabled={busy}
          />
          <textarea
            className="paste-area"
            value={pasteText}
            onChange={(e) => setPasteText(e.target.value)}
            placeholder="把讲义或笔记粘贴到这里…"
            rows={10}
            disabled={busy}
          />
          <div className="paste-foot">
            <span className="paste-count">{pasteText.trim().length} 字</span>
            <button
              type="button"
              className="btn-fill btn-fill--sm"
              onClick={() => void importPasted()}
              disabled={busy || pasteText.trim().length === 0}
            >
              导入这段文字
            </button>
          </div>
        </div>
      ) : null}

      {/* ---- 音频 ---- */}
      {/*
        音频占位块已删除（2026-11-16）。原样保留一份说明，免得下一个人
        以为这里「忘了做」而重新加一个空标签：

        旧内容是一句「音频转写还在做。现在需要的话，可以先用别的工具
        转成文字，再粘贴到「粘贴文本」里导入」。用户要求把没做的功能
        的按钮与描述都删掉 —— 这个标签背后没有任何可操作的东西。
      */}

      {/*
        「PDF 解析」折叠块已删除（2026-11-11）。

        用户反馈「图二的按钮是假的，删掉」。核对后确实两边都不成立：
        - **标题与内容不符**：标题写「PDF 解析」，展开讲的却是
          「讲义保存为资料 / JSON 存草稿 / 字幕在音频里导入」——
          跟 PDF 解析没有任何关系。
        - **点了没有动作**：它只是个 <details>，没有任何解析入口。
          真正的 PDF 解析（MinerU）在「整理知识点 / 转换」那条流程里，
          且需要有模型才能用。

        留着会让用户以为「这里能开启 PDF 解析」，点开却看到无关说明。
        真要给解析入口，应该做成「选中资料 → 开始解析」的按钮，
        而不是一个假装是开关的折叠块。
      */}

      {/* 导入结果 */}
      {error ? <div className="sources-error">{error}</div> : null}
      {results ? (
        <ul className="import-results">
          {results.map((r, i) => (
            <li key={i} className={r.ok ? 'import-result--ok' : 'import-result--bad'}>
              {r.ok ? '✓' : '✕'} {r.fileName}
              {!r.ok && r.failure ? (
                <span className="import-result__reason" title={r.failure.hint}>
                  {r.failure.message}
                </span>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}

      {/*
        无文字层提醒（2026-11-11）。
        用户要求：「导入没有文字层的 PDF 或图片时，先提醒是否需要 PDF 解析」。

        为什么放在导入结果下面而不是导入前弹窗：
        导入前我们**不知道**这个文件有没有文字层 —— 要解析完才知道。
        所以只能在导入完成后提示，这时判断是准确的（textStatus 已定）。

        为什么要点名是哪几个文件：
        一次拖五个文件时，用户需要知道是哪一个没文字，
        而不是笼统说「有文件解析失败」。
      */}
      {noTextSources.length > 0 ? (
        <div className="sources-notice sources-notice--warn">
          <p className="sources-notice__title">
            这些文件没有文字层，暂时读不到正文
          </p>
          <ul className="sources-notice__list">
            {noTextSources.map((s) => (
              <li key={s.id}>{s.title}</li>
            ))}
          </ul>
          <p className="sources-notice__body">
            扫描件、拍照或截图类文件里的字是「图片」而不是「文本」，软件读不到。
            可以用 <strong>MinerU</strong> 做一次解析，把图里的字转成正文，之后就能
            整理知识点、出题、搜索了。
          </p>
          <div className="sources-notice__actions">
            {mineruReady ? (
              onOrganizeSource ? (
                <button
                  type="button"
                  className="btn-fill btn-fill--sm"
                  onClick={() => onOrganizeSource(noTextSources[0]!)}
                >
                  去解析这份资料
                </button>
              ) : null
            ) : (
              /*
               * 没有 MinerU 时不摆一个点了会失败的按钮，
               * 直接说明去哪装（硬约束：不做假开关）。
               */
              <span className="sources-notice__hint">
                本机还没有 MinerU。到「设置 → 模型与解析」里可以查看安装方式。
              </span>
            )}
          </div>
        </div>
      ) : null}

      {/* 资料列表 */}
      {sources !== null && sources.length > 0 ? (
        <ul className="source-list">
          {sources.map((s) => (
            <li key={s.id} className="source-item">
              {/*
                改名时就地换成输入框（2026-11-13 傍晚，用户要求）。
                ⚠️ 这时**不能**再用 <button class="source-row">：
                改名框里有输入框和按钮，button 里嵌 button 是非法 HTML，
                浏览器会把内层按钮踢出去、点击行为随之失控。
                所以改名期间用 div 承载同样的排版。
              */}
              {renamingId === s.id ? (
                <div className="source-row source-row--editing">
                  <span className="source-row__meta">
                    {s.kind.toUpperCase()} · {s.pageCount ?? '?'} 页 · {s.segmentCount} 段
                  </span>
                  <RenameField
                    current={s.title}
                    label="资料名"
                    onSave={(title) => renameSource(s.id, title)}
                    onCancel={() => setRenamingId(null)}
                  />
                </div>
              ) : (
                <button
                  type="button"
                  className="source-row"
                  onClick={() => onOpenSource(s)}
                  title="打开原文"
                >
                  <span className="source-row__title">{titleById.get(s.id) ?? s.title}</span>
                  <span className="source-row__meta">
                    {s.kind.toUpperCase()} · {s.pageCount ?? '?'} 页 · {s.segmentCount} 段
                  </span>
                </button>
              )}
              {renamingId === s.id ? null : (
                <button
                  type="button"
                  className="source-item__rename"
                  aria-label={`给「${s.title}」改名`}
                  title="改这个名字"
                  disabled={busy}
                  onClick={() => {
                    setRenamingId(s.id);
                    /* 同时收起跳页框，避免两个就地编辑同时展开、抢焦点 */
                    setJumpFor(null);
                  }}
                >
                  改名
                </button>
              )}
              {onOrganizeSource ? (
                <button
                  type="button"
                  className="source-item__organize"
                  aria-label={`整理「${s.title}」`}
                  title="整理成知识点"
                  disabled={busy}
                  onClick={() => onOrganizeSource(s)}
                >
                  整理
                </button>
              ) : null}
              {/*
                跳页（2026-11-13）。
                只在「有页码信息且不止 1 页」时出现 —— 单页资料没有可跳的。
                点一下就地展开一个号码框，回车即走，不弹模态框。
              */}
              {onOpenSourceAtPage && (s.pageCount ?? 0) > 1 ? (
                <button
                  type="button"
                  className="source-item__jump"
                  aria-label={`跳到「${s.title}」的某一页`}
                  title={`跳到某一页（共 ${s.pageCount} 页）`}
                  disabled={busy}
                  onClick={() => {
                    setJumpFor(jumpFor === s.id ? null : s.id);
                    setJumpText('');
                  }}
                >
                  跳页
                </button>
              ) : null}
              <button
                type="button"
                className="source-item__delete"
                aria-label={`删除「${s.title}」`}
                title="删除这份资料"
                disabled={busy}
                onClick={() => setDeleting(s)}
              >
                删除
              </button>

              {/*
                「导出原件」（2026-11-17）。
                用户要「原件在哪个文件夹」，但原件被封在 IndexedDB 里、
                磁盘上没有 .pdf。能给的就是把字节还原成真文件。
                只在可能存了原件时出现（PDF / 图片），其余类型留了也没意义。
              */}
              {s.kind === 'pdf' || s.kind === 'image' ? (
                <button
                  type="button"
                  className="source-item__export"
                  aria-label={`导出「${s.title}」的原件`}
                  title="把库里的原件导出成一个文件（PDF / 图片原样）"
                  disabled={busy || exportingId === s.id}
                  onClick={() => void exportOriginal(s)}
                >
                  {exportingId === s.id ? '导出中…' : '导出原件'}
                </button>
              ) : null}

              {/*
                导出结果（2026-11-17）：成功给路径、失败给原因。
                就地显示在行下方 —— 导出是个明确的一次性动作，
                不需要一个会一直挂着的全局提示。
              */}
              {exportNote && exportNote.id === s.id ? (
                <p className="source-item__export-note">{exportNote.text}</p>
              ) : null}

              {/*
                跳页输入（2026-11-13）。
                就地展开在行的下方，不弹模态框。
                回车 / 点「去」都走同一个 submit，行为一致。
              */}
              {jumpFor === s.id && onOpenSourceAtPage ? (
                <form
                  className="source-item__jump-form"
                  onSubmit={(e) => {
                    e.preventDefault();
                    const total = s.pageCount ?? 0;
                    const want = Number(jumpText);
                    if (!Number.isFinite(want) || want < 1) {
                      setError(`页码要是 1 到 ${total} 之间的数字。`);
                      return;
                    }
                    /* 超出范围就夹到边界，并如实告诉用户去了哪一页 */
                    const page = Math.min(Math.max(1, Math.round(want)), Math.max(1, total));
                    if (page !== Math.round(want)) {
                      setError(`这份资料只有 ${total} 页，已跳到第 ${page} 页。`);
                    } else {
                      setError(null);
                    }
                    setJumpFor(null);
                    setJumpText('');
                    onOpenSourceAtPage(s, page);
                  }}
                >
                  <input
                    type="number"
                    min={1}
                    max={s.pageCount ?? undefined}
                    className="source-item__jump-input"
                    value={jumpText}
                    onChange={(e) => setJumpText(e.target.value)}
                    placeholder={`1–${s.pageCount ?? '?'}`}
                    aria-label={`跳到「${s.title}」的第几页`}
                    autoFocus
                  />
                  <button type="submit" className="source-item__jump-go">
                    去
                  </button>
                  <button
                    type="button"
                    className="source-item__jump-cancel"
                    onClick={() => {
                      setJumpFor(null);
                      setJumpText('');
                    }}
                  >
                    取消
                  </button>
                </form>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}

      {deleting ? (
        <ConfirmDialog
          title={`删除「${deleting.title}」？`}
          description="这份资料的正文、原始文件与手写批注会一起删掉，不能撤销。"
          confirmLabel="只删资料"
          /*
           * 第二个动作只在「数得出来、而且真的有东西可删」时给。
           * 一份没整理过的资料，两个按钮做的是同一件事 —— 多给一个
           * 只会让人犹豫「这两个有什么区别」，所以干脆不给。
           */
          secondaryAction={
            purge && artifactCounts && hasArtifacts(artifactCounts)
              ? {
                  label: '连关联产物一起删',
                  busyLabel: '正在删关联产物…',
                  onAction: confirmPurge,
                }
              : undefined
          }
          onConfirm={confirmDelete}
          onClose={() => {
            setDeleting(null);
            setArtifactCounts(null);
          }}
        >
          <p className="set-hint" style={{ marginTop: 0 }}>
            {purge ? (
              artifactCounts === null ? (
                <>正在统计由它整理出的东西…</>
              ) : hasArtifacts(artifactCounts) ? (
                <>
                  由它整理出的 {describeArtifactCounts(artifactCounts)} 默认会
                  <strong>留下</strong>（它们还在库里，但已经点不回原文）。要一起清掉，
                  点「连关联产物一起删」—— 那一步会永久删除这些记录，不进回收站，也不能撤销。
                </>
              ) : (
                <>它还没有整理出知识点、题组或闪卡 —— 只删资料就够了，没有别的要清。</>
              )
            ) : (
              <>
                注意：由它整理出的知识点、题组、题目和复习记录不会删（它们还在库里，
                但已经点不回原文）。要清掉这些，得先删对应的题组或重新整理。
              </>
            )}
          </p>
        </ConfirmDialog>
      ) : null}
    </div>
  );
}

/**
 * 把「导入成功的资料」与其原文件绝对路径登记给主进程。
 *
 * 只在桌面版有效：`pathOf` 依赖 Electron 的 webUtils，
 * 浏览器里拿不到路径（那是浏览器安全设计，不是缺陷）。
 * 拿不到就静默跳过 —— 浏览器本来也跑不了 MinerU。
 *
 * 匹配策略：`importFiles` 返回的结果里带 `source`，而 `File` 带 `name`。
 * 同名多选时按顺序配对。宁可保守（配不上就不登记），也不要错配 ——
 * 错配会让转换读到**另一份**文件的路径，然后把别人的内容写进这份资料。
 */
async function rememberSourcePaths(
  files: File[],
  outcomes: Array<{ ok: boolean; source?: { id: string }; fileName?: string }>,
): Promise<void> {
  const mineru = typeof window !== 'undefined' ? window.openleaner?.mineru : undefined;
  if (!mineru || typeof mineru.pathOf !== 'function') return;

  // 按文件名分组，保持各自的选取顺序
  const byName = new Map<string, File[]>();
  for (const f of files) {
    const list = byName.get(f.name) ?? [];
    list.push(f);
    byName.set(f.name, list);
  }

  for (const outcome of outcomes) {
    if (!outcome.ok || !outcome.source) continue;
    const candidates = byName.get(outcome.fileName ?? '');
    const file = candidates?.shift();
    if (!file) continue;

    const absolute = mineru.pathOf(file);
    if (!absolute) continue;
    try {
      await mineru.rememberPath(outcome.source.id, absolute);
    } catch {
      // 登记失败不影响导入本身，转换时会给出「拿不到路径」的说明
    }
  }
}
