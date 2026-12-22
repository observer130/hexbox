/**
 * provider-tencent 解析测试
 *
 * 夹具取自上游真实返回（20260924），字段规格照抄 101 官方站
 * bundle 中的 parseRuneRank / parseHeroRank。
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { MemoryHttpCache } from '@hexbox/core';

import {
  createTencentRankingProvider,
  createTencentStaticProvider,
  extractFieldValue,
  fetchHeroDetail,
  normalizeKiwiAugments,
  parseAugmentRankList,
  parseDataDate,
  parseHeroRankList,
  shanghaiYmd,
  statDateCandidates,
  parseRankChange,
  type RawKiwiAugment,
} from './index.ts';

/* ------------------------------------------------------------------ */
/* 图鉴                                                                */
/* ------------------------------------------------------------------ */

const KIWI_FIXTURE: RawKiwiAugment[] = [
  {
    augmentID: 1001,
    name_en: 'ARAM_ImTheJuggernaut',
    name_cn: '泰坦的坚决',
    mode: 'KIWI, KIWI_JADE',
    level: 'kPrismatic',
    isPBE: 0,
    isNew: 0,
    tooltip: '在承受或造成伤害时获得层数。',
    large_Icon: 'https://game.gtimg.cn/images/lol/act/img/rune/iamthejuggernaut_large.png',
    small_Icon: 'https://game.gtimg.cn/images/lol/act/img/rune/iamthejuggernaut_small.png',
  },
  {
    augmentID: 1002,
    name_en: 'ARAM_ApexInventor',
    name_cn: '尖端发明家',
    mode: 'KIWI',
    level: 'kGold',
    isNew: 1,
  },
  {
    // PBE 条目应被过滤
    augmentID: 1999,
    name_en: 'ARAM_NotLiveYet',
    name_cn: '尚未上线',
    mode: 'KIWI',
    level: 'kSilver',
    isPBE: 1,
  },
  {
    // 非法 ID 应被过滤
    augmentID: -1,
    name_en: 'ARAM_BadId',
    name_cn: '坏ID',
    level: 'kSilver',
  },
];

test('normalizeKiwiAugments：过滤 PBE/非法 ID，规范化字段', () => {
  const out = normalizeKiwiAugments(KIWI_FIXTURE);
  assert.equal(out.length, 2);
  const first = out[0]!;
  assert.equal(first.id, 1001);
  assert.equal(first.augmentNameId, 'ARAM_ImTheJuggernaut');
  assert.equal(first.name, '泰坦的坚决');
  assert.equal(first.rarity, 'kPrismatic');
  assert.deepEqual([...first.modes], ['KIWI', 'KIWI_JADE']);
  assert.equal(first.isNew, false);
  const second = out[1]!;
  assert.equal(second.isNew, true);
  assert.equal(second.rarity, 'kGold');
});

test('normalizeKiwiAugments：未知模式与稀有度安全降级', () => {
  const out = normalizeKiwiAugments([
    { augmentID: 3001, name_en: 'ARAM_X', name_cn: 'X', mode: 'FUTURE_MODE', level: 'kDiamond' },
  ]);
  const e = out[0]!;
  assert.deepEqual([...e.modes], []);
  assert.equal(e.rarity, 'kSilver');
});

/* ------------------------------------------------------------------ */
/* 排行榜                                                              */
/* ------------------------------------------------------------------ */

// 来自 fuwen_aram_rune_rank_v2 真实返回（20260924，首两条 + 一条脏数据）
const RUNE_RAW =
  '{"dtstatdate":"20260924","augmentlist":' +
  '"1001_255_0.147_110_0_0.4783_188_-1_223,36,50,14,31,875' +
  '#1002_255_0.1427_111_0_0.4981_151_-1_223,36,14,875,31,516' +
  '#badblock' +
  '#1004_255_0.2757_46_-1_0.5769_18_-2_13,41,4,901,223,25"}';

test('parseAugmentRankList：按官方规格解析字段', () => {
  const list = parseAugmentRankList(RUNE_RAW);
  assert.equal(list.length, 3);
  const first = list[0]!;
  assert.equal(first.id, 1001);
  assert.equal(first.level, 255);
  assert.equal(first.pickRate, 0.147);
  assert.equal(first.pickRank, 110);
  assert.equal(first.pickRankChange, 0);
  assert.equal(first.winRate, 0.4783);
  assert.equal(first.winRank, 188);
  assert.equal(first.winRankChange, -1);
  assert.deepEqual([...first.bestHeroes], [223, 36, 50, 14, 31, 875]);
});

test('parseAugmentRankList：跳过脏块，空输入返回空数组', () => {
  assert.equal(parseAugmentRankList('')[0], undefined);
  assert.equal(parseAugmentRankList(null)!.length, 0);
  assert.equal(parseAugmentRankList(RUNE_RAW)!.length, 3);
});

// 来自 fuwen_aram_hero_rank_v2 真实返回（20260924，首块）
const HERO_RAW =
  '{"dtstatdate":"20260924","listcollect":' +
  '"157_1_未变化_0.5721_0.1067_17,0.059,0.6137,1&63,0.0587,0.6129,2_298.1781_0.6097_0.205_0.1873_1077,1336,1058' +
  '#17_2_上升1位_0.5369_0.1374_157,0.0458,0.6138,1_254.7162_0.6247_0.1803_0.1323_2128,1373,1029' +
  '#136_3_下降3位_0.5476_0.1116_223,0.0606,0.5931,1_271.1115_0.7205_0.2073_0.1718_2128,2132,2131"}';

test('parseHeroRankList：按官方规格解析字段（含搭档列表）', () => {
  const list = parseHeroRankList(HERO_RAW);
  assert.equal(list.length, 3);
  const first = list[0]!;
  assert.equal(first.championId, 157);
  assert.equal(first.rank, 1);
  assert.equal(first.rankChangeDesc, '未变化');
  assert.equal(first.rankChange, 0);
  assert.equal(first.winRate, 0.5721);
  assert.equal(first.pickRate, 0.1067);
  assert.equal(first.avgDeathTime, 298.1781);
  assert.equal(first.avgParticipationRate, 0.6097);
  assert.equal(first.avgDamageRatio, 0.205);
  assert.equal(first.avgTankRatio, 0.1873);
  assert.deepEqual(
    [...first.bestPartners],
    [
      { championId: 17, pickRate: 0.059, winRate: 0.6137, rank: 1 },
      { championId: 63, pickRate: 0.0587, winRate: 0.6129, rank: 2 },
    ],
  );
});

test('parseHeroRankList：搭档只保留前 5', () => {
  const manyPartners = Array.from({ length: 8 }, (_, i) => `${100 + i},0.01,0.5,${i + 1}`).join('&');
  const raw = `42_1_未变化_0.5_0.1_${manyPartners}_300_0.6_0.2_0.2_x`;
  const list = parseHeroRankList(raw);
  assert.equal(list[0]!.bestPartners.length, 5);
});

test('parseRankChange：官方站同款文案解析', () => {
  assert.equal(parseRankChange('未变化'), 0);
  assert.equal(parseRankChange('上升1位'), 1);
  assert.equal(parseRankChange('下降3位'), -3);
  assert.equal(parseRankChange(''), 0);
  assert.equal(parseRankChange(undefined), 0);
  assert.equal(parseRankChange('乱写'), 0);
});

/* ------------------------------------------------------------------ */
/* 封装解包                                                            */
/* ------------------------------------------------------------------ */

test('extractFieldValue：取 _fieldValues 中最长值', () => {
  const payload = { code: 0, data: { _fieldValues: { R15381: 'short', R15380: 'x'.repeat(50) } } };
  assert.equal(extractFieldValue(payload)!.length, 50);
  assert.equal(extractFieldValue({}), null);
  assert.equal(extractFieldValue(null), null);
});

test('extractFieldValue：返回错误提示时为 null 或短串', () => {
  const errPayload = {
    code: 0,
    data: { _fieldValues: { R15381: '' } },
    message: 'arg dtstatdate is required',
  };
  assert.equal(extractFieldValue(errPayload), null);
});

test('parseDataDate：从字段值中提取统计日期', () => {
  assert.equal(parseDataDate(RUNE_RAW), '20260924');
  assert.equal(parseDataDate('no date here'), '');
});

/* ------------------------------------------------------------------ */
/* Provider 工厂（注入 fetch，不触网）                                 */
/* ------------------------------------------------------------------ */

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

test('静态 provider：加载并规范化图鉴', async () => {
  const provider = createTencentStaticProvider({
    fetchImpl: (async () => jsonResponse(KIWI_FIXTURE)) as typeof fetch,
  });
  const ds = await provider.load();
  assert.equal(ds.hextechs.length, 2);
  assert.equal(ds.meta.source, 'tencent-static');
  assert.equal(ds.augments.length, 0); // 本 provider 只补国服口径图鉴
});

test('排行榜 provider：拉取 + 解析 + 数据日期', async () => {
  const calls: string[] = [];
  const provider = createTencentRankingProvider({
    statDate: '20260924',
    fetchImpl: (async (input: RequestInfo | URL) => {
      calls.push(String(input));
      return jsonResponse({
        code: 0,
        data: { _fieldValues: { R999: String(input).includes('rune') ? RUNE_RAW : HERO_RAW } },
      });
    }) as typeof fetch,
  });
  const snap = await provider.load();
  assert.equal(snap.meta.dataDate, '20260924');
  assert.equal(snap.augments.length, 3);
  assert.equal(snap.heroes.length, 3);
  assert.equal(calls.length, 2);
  assert.ok(calls[0]!.includes('augmentid_level=255'));
});

test('排行榜 provider：上游无数据时诚实返回空快照', async () => {
  const provider = createTencentRankingProvider({
    statDate: '20260924',
    fetchImpl: (async () => jsonResponse({ code: 0, data: { _fieldValues: { R1: '' } } })) as typeof fetch,
  });
  const snap = await provider.load();
  assert.equal(snap.augments.length, 0);
  assert.equal(snap.heroes.length, 0);
  assert.equal(snap.meta.dataDate, '');
});

test('排行榜 provider：上游报错时返回空快照而非抛出', async () => {
  const provider = createTencentRankingProvider({
    statDate: '20260924',
    fetchImpl: (async () => new Response('bad gateway', { status: 502 })) as typeof fetch,
  });
  const snap = await provider.load();
  assert.equal(snap.augments.length, 0);
  assert.equal(snap.heroes.length, 0);
});

test('排行榜 provider：取消时抛 AbortError，绝不返回可合并的空快照', async () => {
  // 审查复现：取消后旧实现吞掉 AbortError 并 resolve 空快照，
  // 调用方把它和旧榜合并 → 旧榜被原样回填写出且报告 ok=true。
  const controller = new AbortController();
  let requestStarted = 0;
  const provider = createTencentRankingProvider({
    statDate: '20260924',
    retryDelayMs: 1,
    fetchImpl: ((_input: RequestInfo | URL, init?: RequestInit) => {
      requestStarted++;
      return new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        if (!signal) {
          reject(new Error('fetchJsonWithRetry 没有把 signal 传给 fetch'));
          return;
        }
        if (signal.aborted) {
          reject(signal.reason);
          return;
        }
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        controller.abort(); // 请求刚发出用户就取消
      });
    }) as typeof fetch,
  });

  await assert.rejects(
    () => provider.load(controller.signal),
    (err: unknown) =>
      typeof err === 'object' && err !== null && (err as { name?: string }).name === 'AbortError',
    '取消必须冒泡 AbortError',
  );
  // 同一统计日会同时拉海克斯榜与英雄榜（两个请求），取消后：不重试、不试更早日期。
  assert.equal(requestStarted, 2, '只发起同一日期的两次榜单请求，取消后不再重试/回退日期');
});

test('排行榜 provider：HTTP 失败后回退到更早日期', async () => {
  // 不能写死「T-1 = 某天」：候选窗口由真实当前日期生成，写死会让测试
  // 随日历漂移而失效（日期一过，首个候选日就不再是被 mock 失败的那天）。
  // 这里让「首个候选日」动态失败，其余日期成功 —— 用**实现同一份**
  // `statDateCandidates()`，避免像以前那样在测试里复制一遍 UTC 公式
  //（复制出来的断言会和实现一起错）。
  const firstCandidate = statDateCandidates(new Date())[0]!;

  let failures = 0;
  const tried: string[] = [];
  const provider = createTencentRankingProvider({
    fetchImpl: (async (input: RequestInfo | URL) => {
      const date = String(input).match(/dtstatdate=(\d{8})/)![1]!;
      tried.push(date);
      if (date === firstCandidate) {
        failures++;
        return new Response('err', { status: 502 });
      }
      return jsonResponse({ code: 0, data: { _fieldValues: { R1: RUNE_RAW } } });
    }) as typeof fetch,
  });
  const snap = await provider.load();
  assert.ok(failures >= 2, `首个候选日 ${firstCandidate} 失败后应重试更早日期`);
  assert.ok(new Set(tried).size >= 2, '应尝试过至少两个不同日期');
  assert.ok(snap.augments.length > 0);
});

/* ------------------------------------------------------------------ */
/* 统计日期的时区口径                                                   */
/* ------------------------------------------------------------------ */

test('shanghaiYmd：按**北京时间**取日历日，与宿主机时区无关', () => {
  // 北京 2026-11-08 00:00 = UTC 2026-11-07 16:00 —— 边界必须翻日
  assert.equal(shanghaiYmd(new Date('2026-11-07T15:59:59Z')), '20261107');
  assert.equal(shanghaiYmd(new Date('2026-11-07T16:00:00Z')), '20261108');
  assert.equal(shanghaiYmd(new Date('2026-11-07T17:30:00Z')), '20261108');
});

test('statDateCandidates：从 T-1 起往回数，用北京日期（不是 UTC）', () => {
  // 北京时间已经是 11-08 凌晨（UTC 还是 11-07 傍晚）。
  // 旧实现（toISOString）会把 T 当成 11-07 → 首个候选日 20261106（白跑一天）。
  const got = statDateCandidates(new Date('2026-11-07T17:30:00Z'));
  assert.deepEqual(got, ['20261107', '20261106', '20261105', '20261104', '20261103']);
  assert.equal(got[0], '20261107', 'T-1 必须是 11-07，而不是 UTC 口径的 11-06');
});

test('statDateCandidates：跨月/跨年边界不跳日', () => {
  // 北京 2026-01-01 03:00（UTC 2025-12-31 19:00）
  assert.deepEqual(statDateCandidates(new Date('2025-12-31T19:00:00Z'), 2), [
    '20251231',
    '20251230',
  ]);
  // 北京 2026-03-01 01:00（UTC 2026-02-28 17:00）
  assert.deepEqual(statDateCandidates(new Date('2026-02-28T17:00:00Z'), 2), [
    '20260228',
    '20260227',
  ]);
});

/* ------------------------------------------------------------------ */
/* 超时 / 重试（审查 P1：原实现无超时，半开连接会挂死整条同步）            */
/* ------------------------------------------------------------------ */

test('腾讯图鉴：5xx 重试一次后成功', async () => {
  let calls = 0;
  const provider = createTencentStaticProvider({
    fetchImpl: (async () => {
      calls++;
      if (calls === 1) return new Response('busy', { status: 503 });
      return jsonResponse(KIWI_FIXTURE);
    }) as typeof fetch,
    retryDelayMs: 1,
  });
  const ds = await provider.load();
  assert.equal(calls, 2, '首次 503 + 一次重试');
  assert.ok(ds.hextechs.length > 0);
});

test('fetchHeroDetail：请求带超时，上游不响应时返回 null（不挂住整批）', async () => {
  const fetchImpl = ((_input: RequestInfo | URL, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal;
      if (!signal) {
        reject(new Error('缺少超时信号'));
        return;
      }
      if (signal.aborted) {
        reject(signal.reason);
        return;
      }
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    })) as typeof fetch;

  const result = await fetchHeroDetail(1, { fetchImpl, timeoutMs: 10 });
  assert.equal(result, null);
});

test('fetchHeroDetail：条件缓存命中 304 时复用上次详情正文（发 If-None-Match）', async () => {
  const detailUrl = 'https://t.test/detail';
  const url = `${detailUrl}?championid=1`;
  const rawDetail = { dtstatdate: '20260925', augment_json_irank: '255:1|157|1077|255|0.2452|S' };
  const payload = { code: 0, data: { _fieldValues: { R1: JSON.stringify(rawDetail) } } };
  const cache = new MemoryHttpCache();
  cache.set(url, { body: JSON.stringify(payload), etag: '"d1"' });

  let ifNoneMatch: string | undefined;
  const result = await fetchHeroDetail(1, {
    detailUrl,
    httpCache: cache,
    fetchImpl: (async (_input: RequestInfo | URL, init?: RequestInit) => {
      ifNoneMatch = (init?.headers as Record<string, string> | undefined)?.['if-none-match'];
      return { ok: false, status: 304, text: async () => '', headers: { get: () => null } } as unknown as Response;
    }) as typeof fetch,
  });

  assert.equal(ifNoneMatch, '"d1"');
  assert.equal(result?.championId, 1);
  assert.equal(result?.augments.length, 1, '304 时应复用缓存正文并解析出详情');
});

test('腾讯图鉴：条件缓存命中 304 时复用正文（发 If-None-Match）', async () => {
  const url = 'https://t.test/kiwi.json';
  const cache = new MemoryHttpCache();
  cache.set(url, { body: JSON.stringify(KIWI_FIXTURE), etag: '"v1"' });
  let ifNoneMatch: string | undefined;
  const provider = createTencentStaticProvider({
    augmentsUrl: url,
    httpCache: cache,
    fetchImpl: (async (_input: RequestInfo | URL, init?: RequestInit) => {
      ifNoneMatch = (init?.headers as Record<string, string> | undefined)?.['if-none-match'];
      // Response 构造器不允许 304（null body status），测试桩直接给最小形状
      return { ok: false, status: 304, text: async () => '', headers: { get: () => null } } as unknown as Response;
    }) as typeof fetch,
  });
  const ds = await provider.load();
  assert.equal(ifNoneMatch, '"v1"');
  assert.deepEqual(
    ds.hextechs.map((h) => h.id),
    normalizeKiwiAugments(KIWI_FIXTURE).map((h) => h.id),
    '304 时应复用缓存正文（归一化结果与正常路径一致）',
  );
});
