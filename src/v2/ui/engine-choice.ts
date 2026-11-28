/**
 * 解析引擎的选择逻辑（2026-11-15，2026-11-29 加第三条路）。
 *
 * 纯逻辑单独放，理由与项目里其它 `*.ts`（reader-scroll / read-progress /
 * rename）一致：界面里难测的「该不该允许选、选了哪个」抽出来钉住。
 *
 * ## 三条路
 *
 * | | 本地 MinerU | DeepSeek 云 OCR | MinerU 云端解析 |
 * |---|---|---|---|
 * | 装环境 | 要装 MinerU | 不用 | 不用（只填官方 Token） |
 * | 花钱 | 免费 | 按页收费 | 官方账户按页扣 |
 * | 插图 | 有 | 没有 | **有**（官方 vlm 会切图） |
 * | 上传 | 不出本机 | 上传到 DeepSeek | **上传到 mineru.net** |
 *
 * ## 四条规则
 *
 * 1. **默认本地 MinerU**。它是原有行为，不能因为加了云端就改变
 *    老用户的默认（那会让「没联网」的用户突然解析不了）。
 * 2. **云端两条路都要先配置**（DeepSeek 要有后端 + Key，MinerU 云端要先填
 *    官方 Token）。没有就禁用并说明原因，而不是让用户选完点了才报错
 *    （不做假开关）。
 * 3. **本地不可用时，若云端可用则自动选云端**。反过来不行 ——
 *    云端要花钱，不能悄悄替用户决定花钱。
 * 4. **纠正时按同一个顺序找能用的**（local → deepseek → cloud），
 *    不留在点不了的选项上。
 */

export type MinerUEngine = 'local' | 'deepseek' | 'cloud';

export interface EngineAvailability {
  /** 本地 MinerU 是否可用 */
  localOk: boolean;
  /** 本地不可用的原因（界面原样显示） */
  localReason?: string | null;
  /** DeepSeek 云 OCR 是否可用（有可用后端 + 有 Key） */
  cloudOk: boolean;
  /** DeepSeek 云 OCR 不可用的原因 */
  cloudReason?: string | null;
  /** MinerU 云端解析是否可用（桌面版 + 填了官方 Token） */
  mineruCloudOk: boolean;
  /** MinerU 云端解析不可用的原因 */
  mineruCloudReason?: string | null;
}

/** 某条引擎现在能不能点 */
export function engineAvailable(engine: MinerUEngine, av: EngineAvailability): boolean {
  if (engine === 'local') return av.localOk;
  if (engine === 'deepseek') return av.cloudOk;
  return av.mineruCloudOk;
}

/** 某条引擎不可用的原因（可用时返回 null） */
export function engineReason(engine: MinerUEngine, av: EngineAvailability): string | null {
  if (engine === 'local') return av.localReason ?? null;
  if (engine === 'deepseek') return av.cloudReason ?? null;
  return av.mineruCloudReason ?? null;
}

/**
 * 该默认选哪个引擎。
 *
 * 顺序：优先本地（原有行为、免费）；本地不可用且 DeepSeek 可用 → DeepSeek；
 * 再不行且 MinerU 云端可用 → MinerU 云端；都不行 → 仍返回本地
 * （让界面去显示「都不能用」的原因，而不是返回 null 让界面多写一个分支）。
 *
 * 为什么 MinerU 云端排在 DeepSeek 后面：两条都要花钱，但 DeepSeek 那条是
 * 用户上一轮自己配好的（有 Key 才走到这里），MinerU 云端得现填 Token ——
 * 让「已经配好且能用」的先走，少一步操作。这不改变任何默认行为。
 */
export function defaultEngine(av: EngineAvailability): MinerUEngine {
  if (av.localOk) return 'local';
  if (av.cloudOk) return 'deepseek';
  if (av.mineruCloudOk) return 'cloud';
  return 'local';
}

/**
 * 用户当前选的那个引擎现在还能不能用。
 *
 * 用途：用户选了 MinerU 云端、然后又去设置里清掉了 Token —— 回到这一页时
 * 选择器不该还显示「MinerU 云端」并且可点，那会点了才报错。
 *
 * @returns 纠正后的引擎；无需纠正则原样返回
 */
export function reconcileEngine(
  current: MinerUEngine,
  av: EngineAvailability,
): { engine: MinerUEngine; changed: boolean } {
  if (engineAvailable(current, av)) return { engine: current, changed: false };
  /*
   * 当前选的那条用不了：按默认顺序找一个能用的。
   * 一个都没有 → 留在原地（界面会显示原因，不来回弹）。
   */
  const order: MinerUEngine[] = ['local', 'deepseek', 'cloud'];
  for (const candidate of order) {
    if (candidate !== current && engineAvailable(candidate, av)) {
      return { engine: candidate, changed: true };
    }
  }
  return { engine: current, changed: false };
}

/** 这条引擎在界面上显示的名字（日志/提示里用同一份措辞，不各写一遍） */
export function engineLabel(engine: MinerUEngine): string {
  if (engine === 'deepseek') return 'DeepSeek 云 OCR';
  if (engine === 'cloud') return 'MinerU 云端解析';
  return '本地 MinerU';
}

/**
 * 这条引擎会不会把原文件传出去。
 *
 * 本地 MinerU 不出本机；云端两条路都要上传。界面里的隐私提示、「会离开
 * 本机」这类文案都以它为准，别在各处各写一遍
 * `engine === 'deepseek' || engine === 'cloud'`。
 */
export function engineUploadsFile(engine: MinerUEngine): boolean {
  return engine === 'deepseek' || engine === 'cloud';
}
