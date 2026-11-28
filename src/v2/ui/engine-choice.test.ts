/**
 * 解析引擎选择的单测（2026-11-15，2026-11-29 加第三条路）。
 *
 * 用户要求「把 OCR 识别作为除了本地模型解析 PDF 的另一方式」，
 * 并选了「并列两条路，用户自己选」；后来（2026-11-29）又要求加
 * 「MinerU 云端解析」，于是变成三条。
 *
 * 这里钉四条规则：默认本地、云端两条都要配置、云端不可用时不留在那个选项上、
 * 纠正时按同一顺序找能用的。
 */

import { describe, expect, it } from 'vitest';
import {
  defaultEngine,
  engineAvailable,
  engineLabel,
  engineReason,
  engineUploadsFile,
  reconcileEngine,
  type EngineAvailability,
  type MinerUEngine,
} from './engine-choice.ts';

const av = (over: Partial<EngineAvailability> = {}): EngineAvailability => ({
  localOk: true,
  cloudOk: true,
  mineruCloudOk: true,
  ...over,
});

describe('默认选哪个', () => {
  it('★ 三条都可用时默认本地 MinerU（原有行为，且免费、不出本机）', () => {
    expect(defaultEngine(av())).toBe('local');
  });

  it('本地不可用、DeepSeek 可用 → DeepSeek', () => {
    expect(defaultEngine(av({ localOk: false }))).toBe('deepseek');
  });

  it('本地与 DeepSeek 都不可用、MinerU 云端可用 → MinerU 云端', () => {
    expect(defaultEngine(av({ localOk: false, cloudOk: false }))).toBe('cloud');
  });

  it('★ 本地可用、两条云端都不可用 → 本地（不能因为云挂了就解析不了）', () => {
    expect(defaultEngine(av({ cloudOk: false, mineruCloudOk: false }))).toBe('local');
  });

  it('三条都不可用 → 仍返回本地（由界面显示原因，不返回 null）', () => {
    expect(
      defaultEngine(av({ localOk: false, cloudOk: false, mineruCloudOk: false })),
    ).toBe('local');
  });
});

describe('纠正一个已经失效的选择', () => {
  it('★ 选了 MinerU 云端但 Token 被清掉了 → 切回本地', () => {
    const r = reconcileEngine('cloud', av({ mineruCloudOk: false }));
    expect(r.engine).toBe('local');
    expect(r.changed).toBe(true);
  });

  it('★ 选了 DeepSeek 但没 Key 了 → 切回本地', () => {
    const r = reconcileEngine('deepseek', av({ cloudOk: false }));
    expect(r.engine).toBe('local');
    expect(r.changed).toBe(true);
  });

  it('★ 选了本地但本地不可用、DeepSeek 可用 → 切到 DeepSeek', () => {
    /*
     * 这一条与上一条方向相反，但理由不同：
     * 本地挂了是「用不了」，切到云端是**帮用户把活干完**（要花钱，
     * 但至少不是死路）。而云端挂了切回本地不花钱 —— 两边都是
     * 「切到能用的那一个」，方向由可用性决定，不由偏好决定。
     */
    const r = reconcileEngine('local', av({ localOk: false, cloudOk: true }));
    expect(r.engine).toBe('deepseek');
    expect(r.changed).toBe(true);
  });

  it('本地挂了、DeepSeek 也挂了、只有 MinerU 云端可用 → 切到 MinerU 云端', () => {
    const r = reconcileEngine('deepseek', av({ localOk: false, cloudOk: false }));
    expect(r.engine).toBe('cloud');
    expect(r.changed).toBe(true);
  });

  it('选了本地且本地可用 → 不动（即使云端也配好了）', () => {
    const r = reconcileEngine('local', av());
    expect(r.engine).toBe('local');
    expect(r.changed).toBe(false);
  });

  it('选了某条且它可用 → 不动', () => {
    expect(reconcileEngine('deepseek', av())).toEqual({ engine: 'deepseek', changed: false });
    expect(reconcileEngine('cloud', av())).toEqual({ engine: 'cloud', changed: false });
  });

  it('三条都不可用时保持原选择（不来回弹）', () => {
    const dead = av({ localOk: false, cloudOk: false, mineruCloudOk: false });
    for (const cur of ['local', 'deepseek', 'cloud'] as const) {
      expect(reconcileEngine(cur, dead)).toEqual({ engine: cur, changed: false });
    }
  });

  it('纠正结果一定是一个「能用」的引擎（若存在能用的）', () => {
    const cases: EngineAvailability[] = [
      av(),
      av({ localOk: false }),
      av({ cloudOk: false }),
      av({ mineruCloudOk: false }),
      av({ localOk: false, cloudOk: false }),
      av({ localOk: false, mineruCloudOk: false }),
      av({ cloudOk: false, mineruCloudOk: false }),
      av({ localOk: false, cloudOk: false, mineruCloudOk: false }),
    ];
    const engines: MinerUEngine[] = ['local', 'deepseek', 'cloud'];
    for (const a of cases) {
      for (const cur of engines) {
        const r = reconcileEngine(cur, a);
        if (a.localOk || a.cloudOk || a.mineruCloudOk) {
          expect(engineAvailable(r.engine, a), `${cur} in ${JSON.stringify(a)} → ${r.engine}`).toBe(
            true,
          );
        }
      }
    }
  });
});

describe('可用性与原因', () => {
  it('engineAvailable 按引擎各取其字段', () => {
    const a = av({ localOk: false, cloudOk: true, mineruCloudOk: false });
    expect(engineAvailable('local', a)).toBe(false);
    expect(engineAvailable('deepseek', a)).toBe(true);
    expect(engineAvailable('cloud', a)).toBe(false);
  });

  it('engineReason 取不到原因时为 null（界面据此决定要不要显示一句解释）', () => {
    const a: EngineAvailability = { localOk: true, cloudOk: false, mineruCloudOk: false };
    expect(engineReason('local', a)).toBe(null);
    expect(engineReason('cloud', a)).toBe(null);
  });

  it('engineReason 原样返回配置里写的原因', () => {
    const a = av({ mineruCloudOk: false, mineruCloudReason: '还没填 MinerU Token' });
    expect(engineReason('cloud', a)).toBe('还没填 MinerU Token');
  });
});

describe('显示名与「会不会上传」', () => {
  it('三种引擎的名字固定（日志与界面用同一份措辞）', () => {
    expect(engineLabel('local')).toBe('本地 MinerU');
    expect(engineLabel('deepseek')).toBe('DeepSeek 云 OCR');
    expect(engineLabel('cloud')).toBe('MinerU 云端解析');
  });

  it('★ 只有本地 MinerU 不出本机（隐私提示据此显示）', () => {
    expect(engineUploadsFile('local')).toBe(false);
    expect(engineUploadsFile('deepseek')).toBe(true);
    expect(engineUploadsFile('cloud')).toBe(true);
  });
});
