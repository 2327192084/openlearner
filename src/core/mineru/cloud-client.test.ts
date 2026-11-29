import { describe, expect, it } from 'vitest';
import {
  MINERU_MAX_FILE_SIZE,
  MINERU_MAX_PAGES,
  MineruCloudError,
  assertPageCountMatches,
  buildDataId,
  checkFileSize,
  checkPageCount,
  checkPageRange,
  describeCloudState,
  getMineruCloudTransport,
  isActiveCloudState,
  isRetryableError,
  normalizeCloudState,
  parseStatusResponse,
  parseSubmitResponse,
  raiseBridgeFailure,
  redactToken,
  toPageRangesArg,
} from './cloud-client.ts';

/**
 * 这个文件的样本都是**真实响应**（2026-11-29 用真 Token 抓的），
 * 不是照文档编的 —— 方案文档自己也提醒过：批量查询端点的字段是整理来的，
 * 开工前要抓一次核对。
 *
 * 实测与方案不一致的地方，这里的用例就是证据：
 *  - 响应里**没有 `extract_progress`**（pending 与 done 两次都没有）
 *  - done 那次也**没有 `converting`**，直接从 pending 到 done
 *  - `msg` 恒为 "ok"，失败原因在 `code`/`msg` 里，**HTTP 仍是 200**
 */

const SUBMIT_OK =
  '{"code":0,"msg":"ok","trace_id":"f8d1a87697817356749d2dbf29814154","data":{"batch_id":"f4df897f-72f1-4cba-be78-222428d9bfd5","file_urls":["https://mineru.oss-cn-shanghai.aliyuncs.com/api-upload/extract/2026-11-29/f4df/9d78.pdf?Expires=1795972713&Signature=x"]}}';

const STATUS_PENDING =
  '{"code":0,"msg":"ok","trace_id":"8be4b0de291c98f372ad0b4d885a482e","data":{"batch_id":"f4df897f","extract_result":[{"data_id":"probe-1795886312098","file_name":"scanned.pdf","state":"pending","err_msg":""}]}}';

const STATUS_DONE =
  '{"code":0,"msg":"ok","trace_id":"bc254a5c666c02f7ade36c6c7b2c947b","data":{"batch_id":"f4df897f","extract_result":[{"data_id":"probe-1795886312098","file_name":"scanned.pdf","state":"done","err_msg":"","full_zip_url":"https://cdn-mineru.openxlab.org.cn/pdf/2026-11-29/ee75a248.zip"}]}}';

describe('normalizeCloudState：白名单归一（铁律④）', () => {
  it('五个已知状态原样返回', () => {
    for (const s of ['pending', 'running', 'converting', 'done', 'failed'] as const) {
      expect(normalizeCloudState(s)).toBe(s);
    }
  });

  it('未知状态当 running，不当失败', () => {
    // 官方以后加个 queued / preprocessing 时，当成失败会谎报「解析失败」，
    // 实际任务正在跑。当成 running 最多多轮询几次。
    expect(normalizeCloudState('queued')).toBe('running');
    expect(normalizeCloudState('')).toBe('running');
    expect(normalizeCloudState(null)).toBe('running');
    expect(normalizeCloudState(42)).toBe('running');
  });

  it('只有 pending/running/converting 算「进行中」', () => {
    expect(isActiveCloudState('pending')).toBe(true);
    expect(isActiveCloudState('running')).toBe(true);
    expect(isActiveCloudState('converting')).toBe(true);
    expect(isActiveCloudState('done')).toBe(false);
    expect(isActiveCloudState('failed')).toBe(false);
  });
});

describe('parseSubmitResponse', () => {
  it('真实响应：拿到 batchId 与预签名地址', () => {
    const r = parseSubmitResponse(SUBMIT_OK);
    expect(r.batchId).toBe('f4df897f-72f1-4cba-be78-222428d9bfd5');
    expect(r.fileUrls).toHaveLength(1);
    expect(new URL(r.fileUrls[0]!).host).toBe('mineru.oss-cn-shanghai.aliyuncs.com');
  });

  it('HTTP 200 但 code!==0：抛 api-error 并带上原文 msg', () => {
    const raw = '{"code":10010,"msg":"token 无效"}';
    expect(() => parseSubmitResponse(raw)).toThrow(MineruCloudError);
    try {
      parseSubmitResponse(raw);
    } catch (e) {
      const err = e as MineruCloudError;
      expect(err.kind).toBe('api-error');
      expect(err.message).toContain('token 无效');
    }
  });

  it('code!==0 且 msg 里回显了 token：错误文本里只剩 ***（铁律③）', () => {
    const token = 'sk-AbcDef123456';
    const raw = `{"code":401,"msg":"invalid token: Bearer ${token}"}`;
    try {
      parseSubmitResponse(raw, token);
      throw new Error('应当抛错');
    } catch (e) {
      const err = e as MineruCloudError;
      expect(err.message).not.toContain(token);
      expect(err.message).toContain('***');
    }
  });

  it('非 JSON：抛 invalid-response，不把原文整段塞进界面', () => {
    try {
      parseSubmitResponse('<html>502 Bad Gateway</html>');
      throw new Error('应当抛错');
    } catch (e) {
      const err = e as MineruCloudError;
      expect(err.kind).toBe('invalid-response');
      expect(err.message.length).toBeLessThan(200);
    }
  });

  it('受理了但缺 batch_id / file_urls：抛 bad-response', () => {
    expect(() => parseSubmitResponse('{"code":0,"data":{}}')).toThrow(/没返回批号/);
    expect(() => parseSubmitResponse('{"code":0,"data":{"batch_id":"x"}}')).toThrow(/没返回批号/);
    expect(() => parseSubmitResponse('{"code":0}')).toThrow(/没返回批号/);
  });
});

describe('parseStatusResponse', () => {
  it('真实 pending 响应：没有 extract_progress 也能解析', () => {
    const r = parseStatusResponse(STATUS_PENDING);
    expect(r.state).toBe('pending');
    // 实测：字段不存在，不是 0 —— 所以是 undefined 而不是 0
    expect(r.extracted).toBeUndefined();
    expect(r.total).toBeUndefined();
    expect(r.errMsg).toBe('');
    expect(r.zipUrl).toBeUndefined();
  });

  it('真实 done 响应：拿到 full_zip_url', () => {
    const r = parseStatusResponse(STATUS_DONE, { dataId: 'probe-1795886312098' });
    expect(r.state).toBe('done');
    expect(r.zipUrl).toBe('https://cdn-mineru.openxlab.org.cn/pdf/2026-11-29/ee75a248.zip');
  });

  it('有 extract_progress 时读出页数（文档形状，实测未出现但必须支持）', () => {
    const raw =
      '{"code":0,"data":{"extract_result":[{"state":"running","extract_progress":{"extracted_pages":3,"total_pages":12}}]}}';
    const r = parseStatusResponse(raw);
    expect(r.state).toBe('running');
    expect(r.extracted).toBe(3);
    expect(r.total).toBe(12);
    expect(describeCloudState(r.state, { extracted: r.extracted, total: r.total })).toBe('云端解析中 3/12 页');
  });

  it('多文件批里按 data_id 挑自己那份，挑不到退回首条', () => {
    const raw =
      '{"code":0,"data":{"extract_result":[{"data_id":"other","state":"pending"},{"data_id":"mine","state":"done","full_zip_url":"https://cdn-mineru.openxlab.org.cn/a.zip"}]}}';
    expect(parseStatusResponse(raw, { dataId: 'mine' }).state).toBe('done');
    expect(parseStatusResponse(raw, { dataId: 'nope' }).state).toBe('pending');
  });

  it('failed + err_msg：原因带出来，token 脱敏', () => {
    const token = 'sk-SecretTokenXyz';
    const raw = `{"code":0,"data":{"extract_result":[{"state":"failed","err_msg":"上传已过期，请携带 ${token} 重新提交"}]}}`;
    const r = parseStatusResponse(raw, { token });
    expect(r.state).toBe('failed');
    expect(r.errMsg).toContain('***');
    expect(r.errMsg).not.toContain(token);
  });

  it('extract_result 为空：抛 invalid-response（不静默等 30 分钟）', () => {
    expect(() => parseStatusResponse('{"code":0,"data":{"extract_result":[]}}')).toThrow(/没有返回这份文件/);
    expect(() => parseStatusResponse('{"code":0,"data":{}}')).toThrow(/没有返回这份文件/);
  });

  it('HTTP 200 但 code!==0：抛 api-error（token 失效走这条）', () => {
    try {
      parseStatusResponse('{"code":10001,"msg":"authorization failed"}');
      throw new Error('应当抛错');
    } catch (e) {
      const err = e as MineruCloudError;
      expect(err.kind).toBe('api-error');
      expect(err.message).toContain('authorization failed');
    }
  });
});

describe('限额（铁律①的双层拦截之一）', () => {
  it('200MB 边界：等于上限放行，多 1 字节拒绝', () => {
    expect(() => checkFileSize(MINERU_MAX_FILE_SIZE)).not.toThrow();
    expect(() => checkFileSize(MINERU_MAX_FILE_SIZE + 1)).toThrow(/200MB/);
  });

  it('空文件直接拒（上传空文件只会白等几分钟）', () => {
    try {
      checkFileSize(0);
      throw new Error('应当抛错');
    } catch (e) {
      expect((e as MineruCloudError).kind).toBe('empty-file');
    }
  });

  it('600 页边界：等于上限放行，601 页拒绝', () => {
    expect(checkPageCount(MINERU_MAX_PAGES)).toBe(MINERU_MAX_PAGES);
    expect(() => checkPageCount(MINERU_MAX_PAGES + 1)).toThrow(/600 页/);
  });

  it('拿不到页数不允许提交：没有基准就没法核对 1:1', () => {
    for (const v of [null, undefined, 0, NaN]) {
      expect(() => checkPageCount(v as number | null | undefined)).toThrow(/没有可用的页数/);
    }
  });

  it('页数不一致：整批放弃，且两侧数字都出现在文案里', () => {
    try {
      assertPageCountMatches(36, 35);
      throw new Error('应当抛错');
    } catch (e) {
      const err = e as MineruCloudError;
      expect(err.kind).toBe('page-count-mismatch');
      expect(err.message).toContain('36');
      expect(err.message).toContain('35');
    }
    expect(() => assertPageCountMatches(3, 3)).not.toThrow();
  });
});

describe('脱敏与文案', () => {
  it('token 出现在中间/结尾/头部形式都能抹掉', () => {
    const token = 'sk-XgC6cufaFMw';
    expect(redactToken(`前 ${token} 后`, token)).toBe('前 *** 后');
    expect(redactToken(`尾巴是${token}`, token)).toBe('尾巴是***');
    expect(redactToken(`Authorization: Bearer ${token}`, token)).toBe('Authorization: Bearer ***');
    expect(redactToken('没有 token 的文本', token)).toBe('没有 token 的文本');
    expect(redactToken('随便一句', '')).toBe('随便一句');
  });

  it('data_id 可追溯：带资料短 id 与时间戳', () => {
    const id = buildDataId('abcdefgh-1234', 1700000000000);
    expect(id).toBe('oc-abcdefgh-1700000000000');
    // 上游 data_id 只吃 ASCII：中文资料 id 会被抹成纯字母数字，不能原样发出去
    expect(buildDataId('中文 id')).toMatch(/^oc-[A-Za-z0-9]+-\d+$/);
    expect(buildDataId('中文 id')).not.toMatch(/[\u4e00-\u9fa5]/);
    expect(buildDataId('')).toMatch(/^oc-src-\d+$/);
  });

  it('状态文案：没有页数就不写页数，不编造百分比', () => {
    expect(describeCloudState('pending')).toBe('已提交，等待云端排队');
    expect(describeCloudState('running')).toBe('云端解析中');
    expect(describeCloudState('running', { extracted: 3 })).toBe('云端解析中');
    expect(describeCloudState('running', { extracted: 3, total: 0 })).toBe('云端解析中');
  });

  it('可重试分类：网络/超时/服务端错误可重试，token 与超限不可重试', () => {
    expect(isRetryableError('timeout')).toBe(true);
    expect(isRetryableError('network')).toBe(true);
    expect(isRetryableError('http')).toBe(true);
    expect(isRetryableError('no-token')).toBe(false);
    expect(isRetryableError('too-large')).toBe(false);
    expect(isRetryableError('page-count-mismatch')).toBe(false);
  });
});

describe('分片解析的页范围（2026-11-30 用真 Token 核对过 page_ranges）', () => {
  it('整份（null / undefined）就是 null，不编一个默认范围', () => {
    expect(checkPageRange(null, 36)).toBeNull();
    expect(checkPageRange(undefined, 36)).toBeNull();
  });

  it('合法范围原样返回（含末页边界）', () => {
    expect(checkPageRange({ from: 5, to: 7 }, 36)).toEqual({ from: 5, to: 7 });
    expect(checkPageRange({ from: 36, to: 36 }, 36)).toEqual({ from: 36, to: 36 });
  });

  it('起止写反 / 超出总页数 / 从 0 起 / 小数 都拒，且文案说清是哪一种', () => {
    const kindOf = (fn: () => unknown): string => {
      try {
        fn();
      } catch (e) {
        return (e as MineruCloudError).kind;
      }
      return 'no-throw';
    };

    expect(kindOf(() => checkPageRange({ from: 7, to: 5 }, 36))).toBe('invalid-range');
    expect(() => checkPageRange({ from: 7, to: 5 }, 36)).toThrowError(/写反/);
    expect(() => checkPageRange({ from: 30, to: 37 }, 36)).toThrowError(/超出了这份 PDF 的 36 页/);
    expect(kindOf(() => checkPageRange({ from: 0, to: 3 }, 36))).toBe('invalid-range');
    expect(kindOf(() => checkPageRange({ from: 1.5, to: 3 }, 36))).toBe('invalid-range');
  });

  it('一次超过 600 页按 too-many-pages 拒（与整份共用同一个上限）', () => {
    expect(() => checkPageRange({ from: 1, to: 700 }, 900)).toThrowError(/超过云端解析上限 600 页/);
    try {
      checkPageRange({ from: 1, to: 700 }, 900);
    } catch (e) {
      expect((e as MineruCloudError).kind).toBe('too-many-pages');
    }
  });

  it('拼给主进程的参数：单页写 "5"，多页写 "5-7"，整份是 undefined', () => {
    expect(toPageRangesArg({ from: 5, to: 5 })).toBe('5');
    expect(toPageRangesArg({ from: 5, to: 7 })).toBe('5-7');
    expect(toPageRangesArg(null)).toBeUndefined();
    expect(toPageRangesArg(undefined)).toBeUndefined();
  });

  it('页数核对可以带上是「哪一侧」的说明（分片时不是原 PDF 页数）', () => {
    expect(() => assertPageCountMatches(2, 3, '这次提交的页范围页数')).toThrowError(
      /MinerU 返回页数（2）与这次提交的页范围页数（3）不一致/,
    );
  });
});

describe('Token 过期（2026-11-30 实测：HTTP 401 + msgCode A0211）', () => {
  const EXPIRED_BODY =
    '{"traceId":"82ebc534cdcc","msgCode":"A0211","msg":"user token expired","data":null,"success":false,"total":0}';

  it('桥回 401 时翻成 token-expired，而不是笼统的 http 错误', () => {
    try {
      raiseBridgeFailure(
        { ok: false, kind: 'http-error', message: '云端返回 HTTP 401', httpStatus: 401, raw: EXPIRED_BODY },
        'SECRET-tok-abc123',
      );
      throw new Error('应当抛错');
    } catch (e) {
      const err = e as MineruCloudError;
      expect(err.kind).toBe('token-expired');
      expect(err.message).toContain('设置');
      /* 提示文案里本来就写着 token expired，所以这里只验密文本身没漏 */
      expect(err.message).not.toContain('SECRET-tok-abc123');
    }
  });

  it('HTTP 401 但正文没写原因也认（只看状态码）', () => {
    try {
      raiseBridgeFailure({ ok: false, kind: 'http-error', message: '云端返回 HTTP 401', httpStatus: 401, raw: '' }, '');
    } catch (e) {
      expect((e as MineruCloudError).kind).toBe('token-expired');
    }
  });

  it('HTTP 200 + success:false + A0211 也认（上游把错误放在正文里）', () => {
    expect(() => parseStatusResponse(EXPIRED_BODY, { token: '' })).toThrowError(/Token 失效/);
    try {
      parseStatusResponse(EXPIRED_BODY, { token: '' });
    } catch (e) {
      expect((e as MineruCloudError).kind).toBe('token-expired');
    }
  });

  it('桥回 500 时不误判成 Token 过期（那是真能重试的）', () => {
    try {
      raiseBridgeFailure({ ok: false, kind: 'http-error', message: '云端返回 HTTP 500', httpStatus: 500, raw: 'oops' }, '');
    } catch (e) {
      expect((e as MineruCloudError).kind).toBe('http-error');
    }
  });
});

describe('传输层：浏览器直开必须如实不可用（铁律⑦）', () => {
  it('没有 preload 桥时 available=false 且给出具体原因', async () => {
    // node 环境下没有 window，等于「浏览器直开」
    const t = getMineruCloudTransport();
    expect(t.available).toBe(false);
    expect(t.unavailableReason).toContain('桌面版');
    const res = await t.submit({ bytes: new ArrayBuffer(0), filename: 'a.pdf', dataId: 'd', token: 't' });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.kind).toBe('bridge-missing');
  });

  it('桥的失败转异常时也脱敏（最后一道兜底）', () => {
    const token = 'sk-Leaky123456';
    try {
      raiseBridgeFailure({ ok: false, kind: 'http', message: `上传失败 401 ${token}` }, token);
      throw new Error('应当抛错');
    } catch (e) {
      const err = e as MineruCloudError;
      expect(err.message).not.toContain(token);
      expect(err.kind).toBe('http');
    }
  });
});
