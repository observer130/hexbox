/**
 * 同步引擎测试（不联网；仅未来 schema/损坏修复两个边界用真实临时目录，其余用内存存储）
 *
 * 覆盖的是"更新数据"最容易出事的几条语义：
 *   · 部分源失败 → 仍写成功的部分；
 *   · 全部失败/空数据 → **保留旧文件**（绝不用空数组覆盖）；
 *   · 详情/榜单失败不阻断已经写好的图鉴；
 *   · 头像模板只在英雄集合变化时重建，且旧包里的名字指纹要被带过去；
 *   · 取消（AbortSignal）不写任何新文件。
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { DATA_SCHEMA_VERSION } from '@hexbox/core';
import type {
  ChampionDetail,
  ChampionDetailSet,
  Dataset,
  HextechStatic,
  RankingProvider,
  RankingSnapshot,
  StaticProvider,
} from '@hexbox/core';
import { decodePack, encodePack, type NameEntry, type TemplatePack } from '@hexbox/vision';

import {
  carryNames,
  championIdKey,
  datasetHasContent,
  decideTemplatesRebuild,
  detailSkipReason,
  detailsRequiredCount,
  mayOverwriteDetails,
  mayOverwriteTemplates,
  mergeRankingSnapshot,
  mergeStaticDatasets,
  collectionShrank,
  computeJoinCoverage,
  fileSyncStore,
  repairTemplateNames,
  runDataSync,
  syncExitCode,
  templatesRequiredCount,
  type SyncProgress,
  type SyncStore,
} from './sync.ts';

/* ------------------------------------------------------------------ */
/* 夹具                                                                */
/* ------------------------------------------------------------------ */

function hex(id: number, name: string): HextechStatic {
  return {
    id,
    augmentNameId: `ARAM_${name}`,
    name,
    tooltip: '',
    rarity: 'kSilver',
    modes: ['KIWI'],
    largeIcon: '',
    smallIcon: '',
    isNew: false,
  };
}

function ds(source: string, opts: Partial<Dataset> = {}): Dataset {
  return {
    meta: { source, patch: null, fetchedAt: '2026-10-05T00:00:00.000Z' },
    augments: [],
    champions: [],
    items: [],
    hextechs: [],
    ...opts,
  };
}

function champion(id: number): Dataset['champions'][number] {
  return { id, name: `英雄${id}`, alias: `C${id}`, roles: [], iconPath: '' };
}

function snapshot(dataDate: string, opts: Partial<RankingSnapshot> = {}): RankingSnapshot {
  return {
    meta: { source: 'tencent-rankings', dataDate, fetchedAt: '2026-10-05T00:00:00.000Z' },
    augments: [],
    heroes: [],
    ...opts,
  };
}

function detail(id: number, dataDate = '20261005'): ChampionDetail {
  return {
    championId: id,
    augments: [],
    build: { start: [], startCombo: [], shoes: [], core: [] },
    skills: [],
    partners: [],
    dataDate,
  };
}

function staticProvider(
  displayName: string,
  load: StaticProvider['load'],
): StaticProvider {
  return {
    info: {
      id: displayName,
      displayName,
      dataClass: 'official-static',
      attribution: '测试',
    },
    load,
  };
}

function rankingProvider(
  displayName: string,
  load: RankingProvider['load'],
): RankingProvider {
  return {
    info: {
      id: displayName,
      displayName,
      dataClass: 'official-aggregated',
      attribution: '测试',
    },
    load,
  };
}

/** 内存存储：记录写了哪些文件，不发散到磁盘。 */
function memoryStore(seed: Partial<Record<'dataset' | 'rankings' | 'builds' | 'templates', unknown>> = {}): {
  readonly store: SyncStore;
  readonly writes: string[];
  readonly files: Map<string, unknown>;
} {
  const files = new Map<string, unknown>();
  for (const [key, value] of Object.entries(seed)) {
    if (value !== undefined) files.set(key, value);
  }
  const writes: string[] = [];
  const store: SyncStore = {
    readDataset: async () => (files.get('dataset') as Dataset | undefined) ?? null,
    readRankings: async () => (files.get('rankings') as RankingSnapshot | undefined) ?? null,
    readBuilds: async () => (files.get('builds') as ChampionDetailSet | undefined) ?? null,
    readTemplates: async () => (files.get('templates') as string | undefined) ?? null,
    writeDataset: async (_root, value) => {
      writes.push('dataset');
      files.set('dataset', value);
      return 'dataset.json';
    },
    writeRankings: async (_root, value) => {
      writes.push('rankings');
      files.set('rankings', value);
      return 'rankings.json';
    },
    writeBuilds: async (_root, value) => {
      writes.push('builds');
      files.set('builds', value);
      return 'builds.json';
    },
    writeTemplates: async (_root, value) => {
      writes.push('templates');
      files.set('templates', value);
      return 'templates.json';
    },
  };
  return { store, writes, files };
}

const NOW = new Date('2026-10-06T12:00:00.000Z');

function packOf(ids: readonly number[], withNames = false): TemplatePack {
  return {
    version: 1,
    size: 2,
    createdAt: '2026-10-05T00:00:00.000Z',
    sourceUrl: 'test',
    count: ids.length,
    templates: ids.map((championId) => ({
      championId,
      name: `英雄${championId}`,
      alias: `C${championId}`,
      size: 2,
      norm: [0, 1, 1, 0],
    })),
    ...(withNames
      ? {
          names: ids.map((championId) => ({
            championId,
            name: `英雄${championId}`,
            width: 1,
            height: 1,
            bits: '1',
          })),
        }
      : {}),
  };
}

/** 随包名字指纹资源：bits 是 canonical base64（4×2 位图 → 1 字节）。 */
function bundledNamesOf(ids: readonly number[]): readonly NameEntry[] {
  return ids.map((championId) => ({
    championId,
    name: `随包${championId}`,
    width: 4,
    height: 2,
    bits: 'qg==',
  }));
}

/* ------------------------------------------------------------------ */
/* 纯函数                                                              */
/* ------------------------------------------------------------------ */

test('datasetHasContent：空数据集一律不算"有内容"', () => {
  assert.equal(datasetHasContent(null), false);
  assert.equal(datasetHasContent(ds('x')), false);
  assert.equal(datasetHasContent(ds('x', { augments: [{} as never] })), true);
  assert.equal(datasetHasContent(ds('x', { champions: [champion(1)] })), true);
});

test('championIdKey：与顺序无关、去重', () => {
  assert.equal(championIdKey([3, 1, 2, 1]), '1,2,3');
  assert.equal(championIdKey([]), '');
});

test('decideTemplatesRebuild：缺包/强制/英雄集合变化才重建', () => {
  assert.equal(
    decideTemplatesRebuild({ hasExistingPack: false, previousChampionIds: [], nextChampionIds: [1] })
      .rebuild,
    true,
  );
  assert.equal(
    decideTemplatesRebuild({
      hasExistingPack: true,
      previousChampionIds: [1, 2],
      nextChampionIds: [2, 1],
    }).rebuild,
    false,
    '集合相同（顺序不同）不应重建',
  );
  assert.equal(
    decideTemplatesRebuild({
      hasExistingPack: true,
      previousChampionIds: [1, 2],
      nextChampionIds: [1, 2, 3],
    }).rebuild,
    true,
  );
  assert.equal(
    decideTemplatesRebuild({
      hasExistingPack: true,
      previousChampionIds: [1],
      nextChampionIds: [1],
      force: true,
    }).rebuild,
    true,
  );
  assert.equal(
    decideTemplatesRebuild({ hasExistingPack: true, previousChampionIds: [1], nextChampionIds: [] })
      .rebuild,
    false,
    '没有英雄列表时不重建（会白拉 0 个）',
  );
});

test('decideTemplatesRebuild：比较前过滤变体 → 真实数据 254 个（173 真实 + 81 变体）不再误判重建', () => {
  // 审查回归：旧实现直接比较未过滤的 id，真实数据里两边都混着 60000+ 的变体，
  // 下游覆盖率却按过滤后的真实英雄算，于是每次都以为"集合变了"而重建。
  const real = Array.from({ length: 173 }, (_, i) => i + 1);
  const oldVariants = Array.from({ length: 81 }, (_, i) => 60000 + i);
  const newVariants = Array.from({ length: 81 }, (_, i) => 60200 + i);
  assert.equal(
    decideTemplatesRebuild({
      hasExistingPack: true,
      previousChampionIds: [...real, ...oldVariants],
      nextChampionIds: [...real, ...newVariants],
    }).rebuild,
    false,
    '只有变体变化、有效英雄集合不变 → 不应重建',
  );
  assert.equal(
    decideTemplatesRebuild({
      hasExistingPack: true,
      previousChampionIds: [...real, ...oldVariants],
      nextChampionIds: [...real, 274],
    }).rebuild,
    true,
    '真实英雄集合变化 → 必须重建',
  );
  assert.equal(
    decideTemplatesRebuild({
      hasExistingPack: true,
      previousChampionIds: oldVariants,
      nextChampionIds: [...newVariants, 99999],
    }).rebuild,
    false,
    '全是变体 → 过滤后是空集合，不重建',
  );
});

/* ------------------------------------------------------------------ */
/* runDataSync                                                        */
/* ------------------------------------------------------------------ */

test('runDataSync：三个文件都写、报告统计日期与计数', async () => {
  const { store, writes } = memoryStore();
  const progress: SyncProgress[] = [];
  const report = await runDataSync({
    storeRoot: 'memory',
    store,
    staticProviders: [
      staticProvider('cdragon', async () =>
        ds('cdragon', {
          champions: [champion(1), champion(2)],
          augments: [{} as never],
          items: [{} as never],
        }),
      ),
    ],
    rankingProviders: [
      rankingProvider('tencent', async () => snapshot('20261005', { heroes: [{} as never] })),
    ],
    fetchDetails: async (ids) => ids.map((id) => detail(id)),
    buildTemplates: async () => packOf([1, 2]),
    encodeTemplates: (pack) => encodePack(pack),
    now: () => NOW,
    onProgress: (p) => progress.push(p),
  });

  assert.equal(report.ok, true);
  assert.deepEqual(report.wrote, ['dataset', 'rankings', 'builds', 'templates']);
  assert.deepEqual(writes, ['dataset', 'rankings', 'builds', 'templates']);
  assert.equal(report.dataDate, '20261005');
  assert.equal(report.counts.champions, 2);
  assert.equal(report.counts.rankingHeroes, 1);
  assert.equal(report.counts.details, 2);
  assert.equal(report.counts.templates, 2);
  assert.equal(report.failures.length, 0);
  assert.ok(progress.some((p) => p.stage === 'details' && p.done === 2));
});

test('runDataSync：部分静态源失败 → 仍写合并后的图鉴，并记失败', async () => {
  // 旧文件里**已经有**国服图鉴（hextechs）。腾讯源这次挂了 → 合并结果里
  // hextechs 是空数组，旧实现会直接写回，把 248 条国服图鉴静默清零。
  const { store, files } = memoryStore({
    dataset: ds('old', {
      champions: [champion(1)],
      hextechs: [hex(1001, '旧国服海克斯')],
    }),
    templates: encodePack(packOf([1], true)),
  });
  const report = await runDataSync({
    storeRoot: 'memory',
    store,
    staticProviders: [
      staticProvider('cdragon', async () => ds('cdragon', { champions: [champion(1)] })),
      staticProvider('tencent', async () => {
        throw new Error('上游 503');
      }),
    ],
    rankingProviders: [],
    fetchDetails: async () => [],
    buildTemplates: async () => packOf([1]),
  });

  assert.equal(report.ok, true);
  assert.deepEqual(report.wrote, ['dataset']);
  assert.match(report.failures[0]!.message, /503/);
  const written = files.get('dataset') as Dataset;
  assert.equal(written.meta.source, 'cdragon');
  assert.equal(
    written.hextechs.length,
    1,
    '失败源的 hextechs 必须沿用旧文件，不能被空数组覆盖',
  );
  assert.equal(written.hextechs[0]!.id, 1001);
  assert.ok(
    report.failures.some((f) => f.label === '静态图鉴合并' && /hextechs/.test(f.message)),
    '回退这件事必须出现在报告里（否则用户以为数据是全新的）',
  );
});

test('runDataSync：CDragon 失败 → 英雄/装备/海克斯沿用旧文件，不被腾讯单源清空', async () => {
  const { store, files } = memoryStore({
    dataset: ds('old', {
      champions: [champion(1), champion(2)],
      augments: [{} as never],
      items: [{} as never],
      hextechs: [hex(1001, '旧国服海克斯')],
    }),
    templates: encodePack(packOf([1, 2], true)),
  });
  const report = await runDataSync({
    storeRoot: 'memory',
    store,
    staticProviders: [
      staticProvider('cdragon', async () => {
        throw new Error('CDragon 超时');
      }),
      // 腾讯一方只提供 hextechs（真实口径）
      staticProvider('tencent', async () => ds('tencent', { hextechs: [hex(1002, '新国服海克斯')] })),
    ],
    rankingProviders: [],
    fetchDetails: async (ids) => ids.map((id) => detail(id)),
    buildTemplates: async () => packOf([1, 2]),
    encodeTemplates: (pack) => encodePack(pack),
  });

  const written = files.get('dataset') as Dataset;
  assert.equal(written.champions.length, 2, '英雄表不许被单源清空');
  assert.equal(written.augments.length, 1, '海克斯(cd) 不许被清空');
  assert.equal(written.items.length, 1, '装备表不许被清空');
  // 成功的那一半照常更新
  assert.equal(written.hextechs.length, 1);
  assert.equal(written.hextechs[0]!.id, 1002, '成功源的新数据要优先于旧值');
  // 详情阶段还能继续（英雄列表没丢）
  assert.equal(report.counts.details, 2);
});

test('runDataSync：静态源全失败 → 不写 dataset（保留旧文件）', async () => {
  const previous = ds('old', { champions: [champion(1)] });
  const { store, writes } = memoryStore({ dataset: previous });
  const report = await runDataSync({
    storeRoot: 'memory',
    store,
    staticProviders: [
      staticProvider('cdragon', async () => {
        throw new Error('断网');
      }),
    ],
    rankingProviders: [rankingProvider('tencent', async () => snapshot('20261005', { heroes: [{} as never] }))],
    fetchDetails: async (ids) => ids.map((id) => detail(id)),
    buildTemplates: async () => packOf([1]),
  });

  assert.equal(report.wrote.includes('dataset'), false, '失败时不许覆盖图鉴');
  assert.equal(writes.includes('dataset'), false);
  assert.ok(report.skipped.some((s) => s.stage === 'static'));
  // 但榜单与详情仍然用旧图鉴的英雄列表写成功
  assert.ok(writes.includes('rankings'));
  assert.ok(writes.includes('builds'));
});

test('runDataSync：排行榜空快照 → 不写（不拿空数据冒充最新）', async () => {
  const previous = snapshot('20261001');
  const { store, writes } = memoryStore({ rankings: previous });
  const report = await runDataSync({
    storeRoot: 'memory',
    store,
    staticProviders: [],
    rankingProviders: [rankingProvider('tencent', async () => snapshot(''))],
    fetchDetails: async () => [],
  });

  assert.equal(writes.includes('rankings'), false);
  assert.ok(report.skipped.some((s) => s.stage === 'rankings'));
  assert.equal(report.dataDate, '20261001', '数据日期应退回旧值');
});

test('runDataSync：英雄详情全失败 → 不写 builds', async () => {
  const { store, writes } = memoryStore();
  const report = await runDataSync({
    storeRoot: 'memory',
    store,
    staticProviders: [
      staticProvider('cdragon', async () => ds('cdragon', { champions: [champion(1)] })),
    ],
    rankingProviders: [],
    fetchDetails: async () => [],
    buildTemplates: async () => packOf([1]),
  });

  assert.equal(writes.includes('builds'), false);
  assert.ok(report.skipped.some((s) => s.stage === 'details'));
});

test('runDataSync：没有英雄列表 → 跳过详情，不盲抓', async () => {
  const { store, writes } = memoryStore();
  const report = await runDataSync({
    storeRoot: 'memory',
    store,
    staticProviders: [],
    rankingProviders: [],
    fetchDetails: async () => {
      throw new Error('不应该被调用');
    },
  });

  assert.equal(writes.length, 0);
  assert.ok(report.skipped.some((s) => s.stage === 'details'));
});

test('runDataSync：英雄集合未变 → 不重建模板', async () => {
  let built = 0;
  const { store, writes } = memoryStore({
    dataset: ds('old', { champions: [champion(1)] }),
    templates: encodePack(packOf([1], true)),
  });
  const report = await runDataSync({
    storeRoot: 'memory',
    store,
    staticProviders: [
      staticProvider('cdragon', async () => ds('cdragon', { champions: [champion(1)] })),
    ],
    rankingProviders: [],
    fetchDetails: async (ids) => ids.map((id) => detail(id)),
    buildTemplates: async () => {
      built++;
      return packOf([1]);
    },
  });

  assert.equal(built, 0);
  assert.equal(writes.includes('templates'), false);
  assert.equal(report.templatesRebuilt, false);
  assert.ok(report.skipped.some((s) => s.stage === 'templates'));
});

test('runDataSync：含变体的真实数据、有效英雄集合未变 → 不重建模板（254 vs 173 回归）', async () => {
  // 审查复现：旧图鉴里 254 个（含 81 个变体），新拉到的图鉴 173 个真实英雄（或带另一批变体），
  // 旧逻辑判为集合变化，于是对 60000+ 的变体也发详情请求并重建模板。过滤后两边都是同样 173 个。
  const real = Array.from({ length: 173 }, (_, i) => champion(i + 1));
  const oldVariants = Array.from({ length: 81 }, (_, i) => champion(60000 + i));
  const newVariants = Array.from({ length: 81 }, (_, i) => champion(60200 + i));
  let built = 0;
  const { store, writes } = memoryStore({
    dataset: ds('old', { champions: [...real, ...oldVariants] }),
    templates: encodePack(packOf(real.map((c) => c.id), true)),
  });
  const report = await runDataSync({
    storeRoot: 'memory',
    store,
    staticProviders: [
      staticProvider('cdragon', async () =>
        ds('cdragon', { champions: [...real, ...newVariants] }),
      ),
    ],
    rankingProviders: [],
    fetchDetails: async (ids) => ids.map((id) => detail(id)),
    buildTemplates: async (champions) => {
      built++;
      return packOf(champions.map((c) => c.id));
    },
  });

  assert.equal(built, 0, '有效英雄集合未变（173）→ 不应重建模板');
  assert.equal(writes.includes('templates'), false);
  assert.equal(report.templatesRebuilt, false);
  assert.ok(report.skipped.some((s) => s.stage === 'templates' && /未变/.test(s.reason)));
});

test('runDataSync：新增真实英雄 → 重建只抓真实英雄（不请求变体），覆盖率按真实英雄数算', async () => {
  // 审查复现：旧实现把 60000+ 变体也塞进 fetchDetails/buildTemplates；
  // 并且算覆盖率时分母用未过滤的 champions.length（含变体），导致模板构建永远失败。
  let requested: number[] = [];
  const { store, files } = memoryStore({
    dataset: ds('old', { champions: [champion(1), champion(2), champion(60001), champion(60002)] }),
    templates: encodePack(packOf([1, 2], true)),
  });
  const report = await runDataSync({
    storeRoot: 'memory',
    store,
    staticProviders: [
      staticProvider('cdragon', async () =>
        ds('cdragon', {
          champions: [champion(1), champion(2), champion(3), champion(60001), champion(60002), champion(60267)],
        }),
      ),
    ],
    rankingProviders: [],
    fetchDetails: async (ids) => ids.map((id) => detail(id)),
    buildTemplates: async (champions) => {
      requested = champions.map((c) => c.id);
      // 模板构建器只产得出真实英雄（写死过滤），旧分母 6 会让 3/6 判成"没健康标签"而失败。
      return packOf(champions.filter((c) => c.id < 60000).map((c) => c.id));
    },
    encodeTemplates: (pack) => encodePack(pack),
  });

  assert.deepEqual(requested, [1, 2, 3], '只请求真实英雄，不请求 60001/60002/60267 变体');
  assert.equal(report.templatesRebuilt, true);
  const written = decodePack(files.get('templates') as string);
  assert.equal(written.count, 3);
});

test('runDataSync：英雄集合变化 → 重建模板，并把旧包的名字指纹带过去', async () => {
  const previousPack = packOf([1], true);
  const { store, files } = memoryStore({
    dataset: ds('old', { champions: [champion(1)] }),
    templates: encodePack(previousPack),
  });
  const report = await runDataSync({
    storeRoot: 'memory',
    store,
    staticProviders: [
      staticProvider('cdragon', async () => ds('cdragon', { champions: [champion(1), champion(2)] })),
    ],
    rankingProviders: [],
    fetchDetails: async (ids) => ids.map((id) => detail(id)),
    // 应用内更新跑不了名字指纹脚本，所以新包默认**没有** names
    buildTemplates: async (champions) => packOf(champions.map((c) => c.id)),
    encodeTemplates: (pack) => encodePack(pack),
  });

  assert.equal(report.templatesRebuilt, true);
  const written = decodePack(files.get('templates') as string);
  assert.equal(written.count, 2);
  assert.equal(written.names?.length, 1, '旧包的名字指纹不许丢');
});

test('runDataSync：全新空 data 目录 + 随包名字指纹 → 首轮同步后 names 非空且位图可用', async () => {
  let built = 0;
  const bundled = bundledNamesOf([1, 2]);
  const { store, writes, files } = memoryStore();
  const report = await runDataSync({
    storeRoot: 'memory',
    store,
    staticProviders: [
      staticProvider('cdragon', async () =>
        ds('cdragon', {
          champions: [champion(1), champion(2)],
          augments: [{} as never],
          items: [{} as never],
        }),
      ),
    ],
    rankingProviders: [
      rankingProvider('tencent', async () => snapshot('20261005', { heroes: [{} as never] })),
    ],
    fetchDetails: async (ids) => ids.map((id) => detail(id)),
    buildTemplates: async () => {
      built++;
      return packOf([1, 2]);
    },
    encodeTemplates: (pack) => encodePack(pack),
    bundledNameFingerprints: bundled,
    now: () => NOW,
  });

  assert.equal(report.ok, true);
  assert.equal(built, 1, '无旧模板包 → 首轮必须构建');
  assert.deepEqual(report.wrote, ['dataset', 'rankings', 'builds', 'templates']);
  assert.deepEqual(writes, ['dataset', 'rankings', 'builds', 'templates']);
  const written = decodePack(files.get('templates') as string);
  assert.equal(written.count, 2);
  assert.deepEqual(written.names, bundled, '新包不能是 0 个名字指纹');
  for (const name of written.names ?? []) {
    assert.equal(
      Buffer.from(name.bits, 'base64').length,
      Math.ceil((name.width * name.height) / 8),
      `名字指纹 ${name.championId} 的位图长度必须可用于 OCR`,
    );
  }
});

test('runDataSync：重建模板时旧包 names 优先于随包资源', async () => {
  const { store, files } = memoryStore({
    dataset: ds('old', { champions: [champion(1)] }),
    templates: encodePack(packOf([1], true)),
  });
  const report = await runDataSync({
    storeRoot: 'memory',
    store,
    staticProviders: [
      staticProvider('cdragon', async () =>
        ds('cdragon', { champions: [champion(1), champion(2)] }),
      ),
    ],
    rankingProviders: [],
    fetchDetails: async (ids) => ids.map((id) => detail(id)),
    buildTemplates: async (champions) => packOf(champions.map((c) => c.id)),
    encodeTemplates: (pack) => encodePack(pack),
    bundledNameFingerprints: bundledNamesOf([1, 2]),
  });

  assert.equal(report.templatesRebuilt, true);
  const written = decodePack(files.get('templates') as string);
  assert.equal(written.names?.length, 1, '旧包已有 names → 不被随包资源替换/合并');
  assert.equal(written.names?.[0]?.name, '英雄1');
});

test('runDataSync：英雄集合未变 + 旧包缺 names → 只补 names，不重拉模板', async () => {
  let built = 0;
  const progress: SyncProgress[] = [];
  const oldPack = packOf([1]); // 无 names
  const { store, writes, files } = memoryStore({
    dataset: ds('old', { champions: [champion(1)] }),
    templates: encodePack(oldPack),
  });
  const report = await runDataSync({
    storeRoot: 'memory',
    store,
    staticProviders: [
      staticProvider('cdragon', async () => ds('cdragon', { champions: [champion(1)] })),
    ],
    rankingProviders: [],
    fetchDetails: async (ids) => ids.map((id) => detail(id)),
    buildTemplates: async () => {
      built++;
      return packOf([1]);
    },
    encodeTemplates: (pack) => encodePack(pack),
    bundledNameFingerprints: bundledNamesOf([1]),
    onProgress: (p) => progress.push(p),
  });

  assert.equal(built, 0, '集合未变 → 不得重拉/重建模板');
  assert.equal(report.templatesRebuilt, false);
  assert.equal(writes.includes('templates'), true, '只补写 names 的模板包');
  assert.equal(report.wrote.includes('templates'), true);
  assert.equal(
    report.skipped.some((s) => s.stage === 'templates'),
    false,
    '已补写就不应再报 skipped templates',
  );
  assert.equal(report.counts.templates, 1);
  assert.ok(
    progress.some(
      (p) => p.stage === 'templates' && p.ok === true && /补齐名字指纹 1 个/.test(p.message ?? ''),
    ),
    '进度里要明确是“补齐名字指纹”而不是重建模板',
  );
  const written = decodePack(files.get('templates') as string);
  assert.deepEqual(written.templates, oldPack.templates, '旧模板本体必须原样保留');
  assert.equal(written.createdAt, oldPack.createdAt);
  assert.deepEqual(written.names, bundledNamesOf([1]));
});

test('runDataSync：旧包已有 names → 有随包资源也不改写模板包', async () => {
  const { store, writes, files } = memoryStore({
    dataset: ds('old', { champions: [champion(1)] }),
    templates: encodePack(packOf([1], true)),
  });
  const report = await runDataSync({
    storeRoot: 'memory',
    store,
    staticProviders: [
      staticProvider('cdragon', async () => ds('cdragon', { champions: [champion(1)] })),
    ],
    rankingProviders: [],
    fetchDetails: async (ids) => ids.map((id) => detail(id)),
    buildTemplates: async () => packOf([1]),
    bundledNameFingerprints: bundledNamesOf([1]),
  });

  assert.equal(report.templatesRebuilt, false);
  assert.equal(writes.includes('templates'), false);
  assert.ok(report.skipped.some((s) => s.stage === 'templates'));
  const stored = decodePack(files.get('templates') as string);
  assert.equal(stored.names?.[0]?.name, '英雄1', '不得用随包资源覆盖旧 names');
});

test('runDataSync：没有随包资源且旧包缺 names → 明确 skipped、不崩溃', async () => {
  const { store, writes, files } = memoryStore({
    dataset: ds('old', { champions: [champion(1)] }),
    templates: encodePack(packOf([1])),
  });
  const report = await runDataSync({
    storeRoot: 'memory',
    store,
    staticProviders: [
      staticProvider('cdragon', async () => ds('cdragon', { champions: [champion(1)] })),
    ],
    rankingProviders: [],
    fetchDetails: async (ids) => ids.map((id) => detail(id)),
    buildTemplates: async () => packOf([1]),
  });

  assert.equal(report.templatesRebuilt, false);
  assert.equal(writes.includes('templates'), false);
  assert.ok(report.skipped.some((s) => s.stage === 'templates'));
  assert.equal(
    report.failures.some((f) => f.stage === 'templates'),
    false,
    '没有资源只是跳过，不是失败',
  );
  assert.deepEqual(decodePack(files.get('templates') as string).names, []);
});

test('runDataSync：补写 names 失败 → 记录失败、不阻断其它阶段、不覆盖旧包', async () => {
  const oldPack = packOf([1]);
  const { store, files } = memoryStore({
    dataset: ds('old', { champions: [champion(1)] }),
    templates: encodePack(oldPack),
  });
  let built = 0;
  let templateWrites = 0;
  const failingStore: SyncStore = {
    ...store,
    writeTemplates: async () => {
      templateWrites++;
      throw new Error('磁盘已满');
    },
  };
  const report = await runDataSync({
    storeRoot: 'memory',
    store: failingStore,
    staticProviders: [
      staticProvider('cdragon', async () =>
        ds('cdragon', {
          champions: [champion(1)],
          augments: [{} as never],
          items: [{} as never],
        }),
      ),
    ],
    rankingProviders: [
      rankingProvider('tencent', async () => snapshot('20261005', { heroes: [{} as never] })),
    ],
    fetchDetails: async (ids) => ids.map((id) => detail(id)),
    buildTemplates: async () => {
      built++;
      return packOf([1]);
    },
    encodeTemplates: (pack) => encodePack(pack),
    bundledNameFingerprints: bundledNamesOf([1]),
    now: () => NOW,
  });

  assert.equal(built, 0);
  assert.equal(templateWrites, 1);
  assert.equal(report.ok, true, '其它阶段写入成功 → 既有报告语义仍为 ok，模板失败在 failures 里可见');
  assert.ok(report.failures.some((f) => f.stage === 'templates' && /补齐名字指纹失败：磁盘已满/.test(f.message)));
  assert.ok(report.skipped.some((s) => s.stage === 'templates'));
  assert.deepEqual(report.wrote, ['dataset', 'rankings', 'builds'], '模板补写失败不阻断其它阶段');
  assert.deepEqual(decodePack(files.get('templates') as string).names, [], '旧模板包未被破坏');
});

test('carryNames / repairTemplateNames：坏旧包回退随包资源；旧 names 优先；空资源不补', () => {
  const bundled = bundledNamesOf([1]);
  const freshNoNames = packOf([1]);
  const oldWithNames = encodePack(packOf([1], true));

  assert.deepEqual(carryNames(freshNoNames, null, bundled).names, bundled);
  assert.deepEqual(carryNames(freshNoNames, 'not-a-gzip', bundled).names, bundled);
  assert.equal(carryNames(freshNoNames, oldWithNames, bundled).names?.[0]?.name, '英雄1');
  // 新包自带 names 优先级最高（即使旧包/随包资源都不同）
  assert.equal(
    carryNames({ ...freshNoNames, names: bundledNamesOf([2]) }, oldWithNames, bundled).names?.[0]
      ?.championId,
    2,
  );

  assert.equal(repairTemplateNames(oldWithNames, bundled), null);
  assert.equal(repairTemplateNames('not-a-gzip', bundled), null);
  assert.equal(repairTemplateNames(encodePack(freshNoNames), []), null);

  const repaired = repairTemplateNames(encodePack(freshNoNames), bundled);
  assert.ok(repaired);
  assert.deepEqual(repaired.pack.names, bundled);
  assert.deepEqual(decodePack(repaired.encoded).templates, freshNoNames.templates);
  assert.deepEqual(decodePack(repaired.encoded).names, bundled);
});

test('runDataSync：取消 → 一个文件都不写，报告 aborted', async () => {
  const { store, writes } = memoryStore();
  const report = await runDataSync({
    storeRoot: 'memory',
    store,
    staticProviders: [
      staticProvider('cdragon', async () => ds('cdragon', { champions: [champion(1)] })),
    ],
    rankingProviders: [rankingProvider('tencent', async () => snapshot('20261005'))],
    fetchDetails: async () => [],
    signal: AbortSignal.abort(),
  });

  assert.equal(report.ok, false);
  assert.equal(report.aborted, true);
  assert.deepEqual(writes, []);
});

test('runDataSync：CDragon 已完成后取消 → 不写 dataset，report.ok=false 且保留失败信息', async () => {
  // 审查复现：CDragon 已 resolve，腾讯静态源请求期间用户取消并抛 AbortError。
  // 旧实现照样用 CDragon 新数据 + 旧 hextechs 回填写出 dataset.json，且 ok=true。
  const seeded = ds('old', {
    champions: [champion(1)],
    augments: [{} as never],
    items: [{} as never],
    hextechs: [hex(1001, '旧国服海克斯')],
  });
  const previousRankings = snapshot('20261001', {
    augments: [{} as never],
    heroes: [{} as never],
  });
  const { store, writes, files } = memoryStore({
    dataset: seeded,
    rankings: previousRankings,
    templates: encodePack(packOf([1], true)),
  });
  const controller = new AbortController();
  let rankingLoads = 0;
  let detailCalls = 0;
  let templateBuilds = 0;
  const report = await runDataSync({
    storeRoot: 'memory',
    store,
    signal: controller.signal,
    staticProviders: [
      staticProvider('cdragon', async () =>
        ds('cdragon', {
          champions: [champion(1)],
          augments: [{} as never],
          items: [{} as never],
        }),
      ),
      staticProvider('tencent', async () => {
        controller.abort(); // CDragon 已经完成，腾讯请求期间用户点了取消
        const err = new Error('This operation was aborted');
        err.name = 'AbortError';
        throw err;
      }),
    ],
    rankingProviders: [
      rankingProvider('tencent', async () => {
        rankingLoads++;
        return snapshot('20261005', { heroes: [{} as never] });
      }),
    ],
    fetchDetails: async (ids) => {
      detailCalls++;
      return ids.map((id) => detail(id));
    },
    buildTemplates: async (champions) => {
      templateBuilds++;
      return packOf(champions.map((c) => c.id));
    },
  });

  assert.equal(report.aborted, true);
  assert.equal(report.ok, false, '取消不是成功');
  assert.deepEqual(writes, [], '取消后一个文件都不许写');
  assert.deepEqual(files.get('dataset'), seeded, '旧图鉴必须保持原样');
  assert.deepEqual(files.get('rankings'), previousRankings, '旧榜单必须保持原样');
  assert.equal(rankingLoads, 0, '取消后不再进入排行榜阶段');
  assert.equal(detailCalls, 0, '取消后不再拉单英雄详情');
  assert.equal(templateBuilds, 0, '取消后不再构建模板');
  assert.ok(
    report.failures.some((f) => f.stage === 'static' && /aborted/i.test(f.message)),
    '取消时仍保留失败信息',
  );
  assert.ok(report.skipped.some((s) => s.stage === 'static' && /已取消/.test(s.reason)));
});

test('runDataSync：排行榜阶段取消 → 不用旧榜回填写 rankings，report.ok=false', async () => {
  // 审查复现：provider 在取消后返回空快照，旧实现把它与旧榜合并后写盘且 ok=true。
  const previous = snapshot('20261001', {
    augments: [{} as never],
    heroes: [{} as never],
  });
  const { store, writes, files } = memoryStore({
    dataset: ds('old', {
      champions: [champion(1)],
      augments: [{} as never],
      items: [{} as never],
      hextechs: [hex(1001, '旧国服海克斯')],
    }),
    rankings: previous,
    templates: encodePack(packOf([1], true)),
  });
  const controller = new AbortController();
  let detailCalls = 0;
  const report = await runDataSync({
    storeRoot: 'memory',
    store,
    signal: controller.signal,
    staticProviders: [],
    rankingProviders: [
      rankingProvider('tencent', async () => {
        controller.abort(); // 榜单请求期间取消；即便 provider 仍 resolve 出空快照
        return snapshot('', {});
      }),
    ],
    fetchDetails: async (ids) => {
      detailCalls++;
      return ids.map((id) => detail(id));
    },
  });

  assert.equal(report.aborted, true);
  assert.equal(report.ok, false);
  assert.deepEqual(writes, [], '取消后不许把旧榜回填后写成 rankings.json');
  assert.equal(files.get('rankings'), previous, '旧榜单必须保持原样');
  assert.equal(detailCalls, 0);
  assert.ok(report.skipped.some((s) => s.stage === 'rankings' && /已取消/.test(s.reason)));
});

test('runDataSync：取消前已写下的 dataset 保留，但 report.ok 不为 true', async () => {
  const controller = new AbortController();
  const { store, writes } = memoryStore();
  const report = await runDataSync({
    storeRoot: 'memory',
    store,
    signal: controller.signal,
    staticProviders: [
      staticProvider('cdragon', async () => ds('cdragon', { champions: [champion(1), champion(2)] })),
    ],
    rankingProviders: [],
    fetchDetails: async (ids) => {
      controller.abort();
      return ids.slice(0, 1).map((id) => detail(id));
    },
    buildTemplates: async () => packOf([1, 2]),
  });

  assert.deepEqual(writes, ['dataset'], '取消前已写好的图鉴保留');
  assert.equal(report.aborted, true);
  assert.equal(report.ok, false, '已写文件不等于完整成功');
});

test('runDataSync：写盘抛错会冒泡（调用方必须知道"没写进去"）', async () => {
  const store: SyncStore = {
    readDataset: async () => null,
    readRankings: async () => null,
    readBuilds: async () => null,
    readTemplates: async () => null,
    writeDataset: async () => {
      throw new Error('磁盘满了');
    },
    writeRankings: async () => 'x',
    writeBuilds: async () => 'x',
    writeTemplates: async () => 'x',
  };
  await assert.rejects(
    () =>
      runDataSync({
        storeRoot: 'memory',
        store,
        staticProviders: [
          staticProvider('cdragon', async () => ds('cdragon', { champions: [champion(1)] })),
        ],
        rankingProviders: [],
        fetchDetails: async () => [],
      }),
    /磁盘满了/,
  );
});

test('runDataSync：详情途中取消 → 不写 builds（不许用局部结果覆盖完整的旧文件）', async () => {
  const { store, writes } = memoryStore();
  const controller = new AbortController();
  const report = await runDataSync({
    storeRoot: 'memory',
    store,
    staticProviders: [
      staticProvider('cdragon', async () =>
        ds('cdragon', { champions: [champion(1), champion(2)] }),
      ),
    ],
    rankingProviders: [],
    signal: controller.signal,
    fetchDetails: async (ids) => {
      // 模拟"拉到一半用户点了取消"：返回部分结果，但信号已中止
      controller.abort();
      return ids.slice(0, 1).map((id) => detail(id));
    },
    buildTemplates: async () => packOf([1, 2]),
  });

  assert.equal(writes.includes('builds'), false, '局部详情不许覆盖旧 builds');
  assert.ok(report.skipped.some((s) => s.stage === 'details'));
  assert.equal(report.aborted, true);
  // 图鉴是原子写，已经成功写入的那份保留
  assert.ok(writes.includes('dataset'));
});

/* ------------------------------------------------------------------ */
/* S1/S3：按集合回退（纯函数）                                          */
/* ------------------------------------------------------------------ */

test('mergeStaticDatasets：无旧文件时不做任何回退', () => {
  const merged = mergeStaticDatasets([ds('cdragon', { champions: [champion(1)] })], null);
  assert.deepEqual(merged.backfilled, []);
  assert.equal(merged.dataset.champions.length, 1);
  assert.equal(merged.dataset.hextechs.length, 0);
});

test('mergeStaticDatasets：空集合按字段回退到旧文件（成功源的新数据优先）', () => {
  const previous = ds('old', {
    champions: [champion(9)],
    augments: [{} as never],
    items: [{} as never],
    hextechs: [hex(1001, '旧')],
  });
  const merged = mergeStaticDatasets(
    [
      ds('cdragon', { champions: [champion(1)] }),
      ds('tencent', { hextechs: [hex(1002, '新')] }),
    ],
    previous,
  );

  assert.deepEqual(merged.backfilled, ['augments', 'items'], '只有真正为空的集合才回退');
  assert.equal(merged.dataset.champions.length, 1);
  assert.equal(merged.dataset.champions[0]!.id, 1, '新数据不许被旧值盖掉');
  assert.equal(merged.dataset.hextechs[0]!.id, 1002, '新数据不许被旧值盖掉');
  assert.equal(merged.dataset.augments.length, 1, '空集合取旧值');
  assert.equal(merged.dataset.items.length, 1, '空集合取旧值');
});

test('mergeStaticDatasets：旧文件也为空 → 不回退（保持"没有就是没有"）', () => {
  const merged = mergeStaticDatasets(
    [ds('cdragon', { champions: [champion(1)] })],
    ds('old'),
  );
  assert.deepEqual(merged.backfilled, []);
  assert.equal(merged.dataset.hextechs.length, 0);
});

test('mergeRankingSnapshot：单边为空时逐列表回退', () => {
  const previous = snapshot('20261001', { heroes: [{} as never] });
  const merged = mergeRankingSnapshot(snapshot('20261005', { augments: [{} as never] }), previous);

  assert.deepEqual(merged.backfilled, ['heroes']);
  assert.equal(merged.snapshot.augments.length, 1, '新榜保留');
  assert.equal(merged.snapshot.heroes.length, 1, '空的那张榜取旧值');
  assert.equal(merged.snapshot.meta.dataDate, '20261005', '统计日期仍用新快照的');
});

test('mergeRankingSnapshot：两张榜都为空且无旧数据 → 不回退', () => {
  const merged = mergeRankingSnapshot(snapshot('20261005'), null);
  assert.deepEqual(merged.backfilled, []);
  assert.equal(merged.snapshot.augments.length, 0);
  assert.equal(merged.snapshot.heroes.length, 0);
});

/* ------------------------------------------------------------------ */
/* S2/S4：覆盖率下限（纯函数）                                          */
/* ------------------------------------------------------------------ */

test('detailsRequiredCount：90% 向上取整，边界不允许漏', () => {
  assert.equal(detailsRequiredCount(173), 156);
  assert.equal(detailsRequiredCount(2), 2);
  assert.equal(detailsRequiredCount(1), 1);
  assert.equal(detailsRequiredCount(0), 0);
  assert.equal(detailsRequiredCount(Number.NaN), 0);
});

test('mayOverwriteDetails：60/173 必须被拒，156/173 允许', () => {
  assert.equal(mayOverwriteDetails(60, 173), false, '大面积失败不许覆盖完整文件');
  assert.equal(mayOverwriteDetails(0, 173), false);
  assert.equal(mayOverwriteDetails(155, 173), false);
  assert.equal(mayOverwriteDetails(156, 173), true, '恰好到下限要允许（容忍个别抖动）');
  assert.equal(mayOverwriteDetails(173, 173), true);
});

test('detailSkipReason：取消 / 全失败 / 覆盖率不足三种文案可区分', () => {
  assert.match(detailSkipReason({ fetched: 3, expected: 10, aborted: true }), /已取消/);
  assert.match(detailSkipReason({ fetched: 0, expected: 10, aborted: false }), /全部失败/);
  const short = detailSkipReason({ fetched: 3, expected: 10, aborted: false });
  assert.match(short, /3\/10/);
  assert.match(short, /低于 9 个的下限/);
});

test('templatesRequiredCount：与详情同一套下限口径', () => {
  assert.equal(templatesRequiredCount(245), 221);
  assert.equal(templatesRequiredCount(2), 2);
  assert.equal(templatesRequiredCount(0), 0);
});

test('mayOverwriteTemplates：5/254 缩水必须拒绝，正常/边界允许（审查 P1 回归）', () => {
  // 上游抖动只拿到 5 个模板：旧实现会直接覆盖完好的模板包 → 截屏识别全废
  assert.equal(mayOverwriteTemplates(5, 254), false);
  assert.equal(mayOverwriteTemplates(0, 254), false);
  assert.equal(mayOverwriteTemplates(229, 254), true); // 90% 边界
  assert.equal(mayOverwriteTemplates(253, 254), true); // 真实快照形态（1 个头像 404）
  assert.equal(mayOverwriteTemplates(Number.NaN, 254), false);
});

/* ------------------------------------------------------------------ */
/* S5：退出码                                                          */
/* ------------------------------------------------------------------ */

test('syncExitCode：一个文件都没写成 → 非零（CI 要能判出来）', () => {
  assert.equal(syncExitCode({ ok: false }), 1);
  assert.equal(syncExitCode({ ok: true }), 0);
});

/* ------------------------------------------------------------------ */
/* 集成：部分成功不许覆盖（S1–S4）                                      */
/* ------------------------------------------------------------------ */

test('runDataSync：详情只有 3/10 → 不写 builds，并记一条覆盖率失败', async () => {
  const { store, writes } = memoryStore();
  const report = await runDataSync({
    storeRoot: 'memory',
    store,
    staticProviders: [
      staticProvider('cdragon', async () =>
        ds('cdragon', { champions: Array.from({ length: 10 }, (_, i) => champion(i + 1)) }),
      ),
    ],
    rankingProviders: [],
    // 只成功 3 个英雄
    fetchDetails: async () => [1, 2, 3].map((id) => detail(id)),
    buildTemplates: async () => packOf([1]),
  });

  assert.equal(writes.includes('builds'), false, '30% 覆盖率不许覆盖');
  assert.ok(report.skipped.some((s) => s.stage === 'details'));
  assert.ok(
    report.failures.some((f) => f.stage === 'details' && /3\/10/.test(f.message)),
    '覆盖率不足要进报告',
  );
});

test('runDataSync：详情 10/10 → 照常写入（下限不误杀正常情况）', async () => {
  const { store, writes } = memoryStore();
  await runDataSync({
    storeRoot: 'memory',
    store,
    staticProviders: [
      staticProvider('cdragon', async () =>
        ds('cdragon', { champions: Array.from({ length: 10 }, (_, i) => champion(i + 1)) }),
      ),
    ],
    rankingProviders: [],
    fetchDetails: async (ids) => ids.map((id) => detail(id)),
    buildTemplates: async () => packOf([1]),
  });

  assert.ok(writes.includes('builds'));
});

test('runDataSync：详情统计日期取**最大值**（不是排序后第一个英雄；审查 P2）', async () => {
  const { store, files } = memoryStore();
  const dates = ['20261004', '20261006', '20261005'];
  await runDataSync({
    storeRoot: 'memory',
    store,
    staticProviders: [
      staticProvider('cdragon', async () =>
        ds('cdragon', { champions: Array.from({ length: 3 }, (_, i) => champion(i + 1)) }),
      ),
    ],
    rankingProviders: [],
    // 详情按 championId 排序，但各自上游统计日期可能滞后一天 → meta 应取最大日期
    fetchDetails: async (ids) => ids.map((id, i) => detail(id, dates[i])),
    buildTemplates: async () => packOf([1]),
  });

  const written = files.get('builds') as ChampionDetailSet;
  assert.equal(written.meta.dataDate, '20261006', '托盘统计日期不能取第一个英雄的旧日期');
});

test('runDataSync：60000+ 变体条目不计入详情分母（真实 254 行图鉴只能抓到 173 条）', async () => {
  const { store, writes } = memoryStore();
  const requested: number[][] = [];
  // 线上图鉴形态：真实英雄 + 同一英雄的变体条目（60000+，没有独立统计）
  const champions = [
    ...Array.from({ length: 10 }, (_, i) => champion(i + 1)),
    champion(60001),
    champion(60002),
  ];
  const report = await runDataSync({
    storeRoot: 'memory',
    store,
    staticProviders: [staticProvider('cdragon', async () => ds('cdragon', { champions }))],
    rankingProviders: [],
    fetchDetails: async (ids) => {
      requested.push([...ids]);
      return ids.map((id) => detail(id));
    },
    buildTemplates: async () => packOf([1]),
  });

  assert.deepEqual(
    requested[0],
    [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
    '只抓真实英雄，不白打 60000+ 变体',
  );
  assert.ok(
    writes.includes('builds'),
    '10/10 真实英雄必须允许覆盖（旧代码拿 12 行做分母会拒写）',
  );
  assert.equal(report.failures.some((f) => f.stage === 'details'), false);
});

test('runDataSync：模板只成功 3/10 → 不写 templates，并记一条覆盖率失败（审查 P1）', async () => {
  const { store, writes } = memoryStore();
  const report = await runDataSync({
    storeRoot: 'memory',
    store,
    staticProviders: [
      staticProvider('cdragon', async () =>
        ds('cdragon', { champions: Array.from({ length: 10 }, (_, i) => champion(i + 1)) }),
      ),
    ],
    rankingProviders: [],
    fetchDetails: async (ids) => ids.map((id) => detail(id)),
    buildTemplates: async () => packOf([1, 2, 3]),
  });

  assert.equal(writes.includes('templates'), false, '缩水模板不许覆盖旧包');
  assert.ok(
    report.failures.some((f) => f.stage === 'templates' && /3\/10/.test(f.message)),
    '覆盖率不足要进报告',
  );
  assert.ok(report.skipped.some((s) => s.stage === 'templates'));
});

test('runDataSync：英雄榜为空但海克斯榜有数据 → 旧英雄榜被保留，不被删掉', async () => {
  const previous = snapshot('20261001', {
    augments: [{} as never],
    heroes: [{ championId: 63, rank: 1 } as never],
  });
  const { store, files } = memoryStore({ rankings: previous });
  const report = await runDataSync({
    storeRoot: 'memory',
    store,
    staticProviders: [],
    rankingProviders: [
      // 海克斯榜有新数据，英雄榜这次是空的（真实故障形态）
      rankingProvider('tencent', async () => snapshot('20261005', { augments: [{} as never] })),
    ],
    fetchDetails: async () => [],
  });

  const written = files.get('rankings') as RankingSnapshot;
  assert.equal(written.augments.length, 1);
  assert.equal(written.heroes.length, 1, '旧英雄榜不许被"半边成功"删除');
  assert.ok(report.failures.some((f) => f.label === '排行榜合并' && /heroes/.test(f.message)));
});

test('runDataSync：取消后模板构建才返回 → 不写 templates', async () => {
  const previousPack = packOf([1], true);
  const { store, writes } = memoryStore({
    dataset: ds('old', { champions: [champion(1)] }),
    templates: encodePack(previousPack),
  });
  const controller = new AbortController();
  const report = await runDataSync({
    storeRoot: 'memory',
    store,
    staticProviders: [
      staticProvider('cdragon', async () => ds('cdragon', { champions: [champion(1), champion(2)] })),
    ],
    rankingProviders: [],
    signal: controller.signal,
    fetchDetails: async (ids) => ids.map((id) => detail(id)),
    buildTemplates: async () => {
      controller.abort(); // 构建期间用户点了取消
      return packOf([1, 2]);
    },
  });

  assert.equal(writes.includes('templates'), false, '取消后不许写残缺模板包');
  assert.ok(report.skipped.some((s) => s.stage === 'templates' && /已取消/.test(s.reason)));
});

test('runDataSync：模板只拿到 1/10 → 不写，并记覆盖率失败', async () => {
  const { store, writes } = memoryStore({
    dataset: ds('old', { champions: [champion(1)] }),
    templates: encodePack(packOf([1], true)),
  });
  const report = await runDataSync({
    storeRoot: 'memory',
    store,
    // 英雄集合变化 → 触发重建
    staticProviders: [
      staticProvider('cdragon', async () =>
        ds('cdragon', { champions: Array.from({ length: 10 }, (_, i) => champion(i + 1)) }),
      ),
    ],
    rankingProviders: [],
    fetchDetails: async (ids) => ids.map((id) => detail(id)),
    buildTemplates: async () => packOf([1]), // 1/10
  });

  assert.equal(writes.includes('templates'), false, '10% 的包不许覆盖好的包');
  assert.equal(report.templatesRebuilt, false);
  assert.ok(report.failures.some((f) => f.stage === 'templates' && /1\/10/.test(f.message)));
});

/* ------------------------------------------------------------------ */
/* 缩水护栏（"非空"还不够）                                             */
/* ------------------------------------------------------------------ */

test('collectionShrank：按 20% 容忍度判定，实测的正常波动不算缩水', () => {
  // 真实波动（2026-11 实测）：国服 248→235（-5%）、CDragon 594→554（-7%）、
  // 装备 870→863（-1%）、英雄 245→254（增）—— 都不该报。
  assert.equal(collectionShrank(248, 235), false);
  assert.equal(collectionShrank(594, 554), false);
  assert.equal(collectionShrank(870, 863), false);
  assert.equal(collectionShrank(245, 254), false);
  // 真的坏数据：掉一半（分页截断/分片 404 的典型表现）
  assert.equal(collectionShrank(594, 300), true);
  assert.equal(collectionShrank(100, 79), true, '-21%');
  assert.equal(collectionShrank(100, 81), false, '-19% 在容忍度内');
});

test('collectionShrank：任何一边为 0 都不算"缩水"（空的交给按集合回退）', () => {
  assert.equal(collectionShrank(0, 0), false);
  assert.equal(collectionShrank(0, 100), false, '首次同步不该报缩水');
  assert.equal(collectionShrank(100, 0), false, '变空由 backfill 处理，这里不重复判');
});

test('mergeStaticDatasets：非空但掉 >20% → 保留旧数据并把这一类报成 shrunk', () => {
  const previous = ds('tencent-static', {
    hextechs: Array.from({ length: 100 }, (_, i) => hex(1000 + i, `H${i}`)),
  });
  // 只抓回 50 条（非空！旧实现会照单全收 → 静默删掉 50 条国服图鉴）
  const fresh = ds('tencent-static', {
    hextechs: Array.from({ length: 50 }, (_, i) => hex(1000 + i, `H${i}`)),
  });

  const merged = mergeStaticDatasets([fresh], previous);
  assert.deepEqual(merged.shrunk, ['hextechs'], '要明确报出来，别让用户以为官方删了一半');
  assert.equal(merged.dataset.hextechs.length, 100, '必须保留旧的那一份');
  assert.deepEqual(merged.backfilled, [], '非空变少不属于 backfill，两者语义要分开');
});

test('mergeStaticDatasets：小幅波动照常采用新数据（不误伤正常换版）', () => {
  const previous = ds('tencent-static', {
    hextechs: Array.from({ length: 100 }, (_, i) => hex(1000 + i, `H${i}`)),
  });
  const fresh = ds('tencent-static', {
    hextechs: Array.from({ length: 95 }, (_, i) => hex(1000 + i, `H${i}`)),
  });

  const merged = mergeStaticDatasets([fresh], previous);
  assert.deepEqual(merged.shrunk, []);
  assert.equal(merged.dataset.hextechs.length, 95, '正常换版要采用新数据');
});

test('mergeRankingSnapshot：单张榜掉 >20% → 保留旧榜，另一张照常采用', () => {
  const previous = snapshot('20261101', {
    augments: Array.from({ length: 100 }, (_, i) => ({ id: 2000 + i }) as never),
    heroes: Array.from({ length: 173 }, (_, i) => ({ championId: i + 1 }) as never),
  });
  const fresh = snapshot('20261102', {
    augments: Array.from({ length: 40 }, (_, i) => ({ id: 2000 + i }) as never),
    heroes: Array.from({ length: 170 }, (_, i) => ({ championId: i + 1 }) as never),
  });

  const merged = mergeRankingSnapshot(fresh, previous);
  assert.deepEqual(merged.shrunk, ['augments']);
  assert.equal(merged.snapshot.augments.length, 100, '缩水的榜保留旧的');
  assert.equal(merged.snapshot.heroes.length, 170, '正常的榜采用新的');
});

test('runDataSync：缩水被拦住时保留旧数据，失败清单里必须看得见', async () => {
  const previous = ds('tencent-static', {
    hextechs: Array.from({ length: 100 }, (_, i) => hex(1000 + i, `H${i}`)),
  });
  const store = memoryStore({ dataset: previous });
  const shrunkDataset = ds('tencent-static', {
    hextechs: Array.from({ length: 30 }, (_, i) => hex(1000 + i, `H${i}`)),
  });
  const report = await runDataSync({
    storeRoot: 'memory',
    store: store.store,
    staticProviders: [staticProvider('tencent-static', async () => shrunkDataset)],
    rankingProviders: [],
    signal: new AbortController().signal,
  });

  // 会落盘，但**落下去的是保留下来的旧数据**（其余集合照常采用新值）
  assert.equal(store.writes.includes('dataset'), true);
  const written = store.files.get('dataset') as Dataset;
  assert.equal(written.hextechs.length, 100, '写下去的必须是旧的那 100 条，不是抓残的 30 条');
  assert.ok(
    report.failures.some((f) => f.stage === 'static' && /缩水/.test(f.message)),
    '拦下来这件事必须出现在失败清单里（否则用户以为一切正常）',
  );
});

/* ------------------------------------------------------------------ */
/* 关联完整性                                                           */
/* ------------------------------------------------------------------ */

test('computeJoinCoverage：口径正确，且能查出"文件非空但一条也 join 不上"', () => {
  const dataset = ds('tencent-static', {
    hextechs: [hex(1, 'A'), hex(2, 'B')],
    champions: [champion(10), champion(11)],
  });
  const ranking = snapshot('20261101', {
    augments: [{ id: 1 }, { id: 2 }, { id: 3 }] as never, // 3 号不在图鉴里
    heroes: [{ championId: 10 }, { championId: 11 }] as never,
  });
  const builds = { details: [{ championId: 10 }, { championId: 99 }] } as never;

  const coverage = computeJoinCoverage({ dataset, rankings: ranking, builds });
  const byLabel = new Map(coverage.map((c) => [c.label, c]));
  assert.deepEqual(byLabel.get('海克斯榜 → 国服图鉴'), {
    label: '海克斯榜 → 国服图鉴',
    hit: 2,
    total: 3,
  });
  assert.equal(byLabel.get('英雄榜 → 英雄表')?.hit, 2);
  assert.equal(byLabel.get('单英雄详情 → 英雄表')?.hit, 1, '99 号英雄不在表里');

  // 最该抓的坏数据：图鉴整块为空（回退失败/首次同步中断）→ 覆盖率为 0
  const broken = computeJoinCoverage({ dataset: ds('x', { champions: [] }), rankings: ranking, builds: null });
  assert.equal(broken[0]?.hit, 0, 'hextechs 为空时海克斯榜一条也 join 不上');
  assert.equal(broken[0]?.total, 3);
  assert.equal(broken.length, 2, '没有 builds 时不产生详情那一行');
});

/* ------------------------------------------------------------------ */
/* 旧数据文件边界：未来 schema 绝不覆盖，真实损坏可覆盖修复             */
/* ------------------------------------------------------------------ */

test('runDataSync：旧文件是未来 schema → 错误冒泡、零写入、原文件不动（不许降级覆盖）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hexbox-sync-future-'));
  try {
    for (const file of ['dataset.json', 'rankings.json', 'builds.json'] as const) {
      const path = join(dir, file);
      const futureText = JSON.stringify({
        meta: { schemaVersion: DATA_SCHEMA_VERSION + 1, futureOnly: true },
        payload: { 新版: true },
      });
      writeFileSync(path, futureText);
      let providerCalls = 0;
      await assert.rejects(
        () =>
          runDataSync({
            storeRoot: dir,
            store: fileSyncStore,
            staticProviders: [
              staticProvider('cdragon', async () => {
                providerCalls++;
                return ds('cdragon', { champions: [champion(1)] });
              }),
            ],
            rankingProviders: [
              rankingProvider('tencent', async () => {
                providerCalls++;
                return snapshot('20261005', { heroes: [{ championId: 1 } as never] });
              }),
            ],
            fetchDetails: async (ids) => {
              providerCalls++;
              return ids.map((id) => detail(id));
            },
            buildTemplates: async () => {
              providerCalls++;
              return packOf([1]);
            },
            encodeTemplates: (pack) => encodePack(pack),
            signal: new AbortController().signal,
          }),
        (err: unknown) => {
          assert.match(String(err), /更新版本的 hexbox/);
          assert.equal((err as { code?: string }).code, 'future-schema');
          return true;
        },
      );
      assert.equal(providerCalls, 0, `${file}: 拒绝必须发生在任何拉取/写入之前`);
      assert.equal(readFileSync(path, 'utf8'), futureText, `${file}: 新版数据必须原样保留`);
      assert.deepEqual(readdirSync(dir), [file], `${file}: 零写入（无其它数据文件/.tmp）`);
      rmSync(path);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runDataSync：旧文件真实损坏 → 当缺失由本次同步覆盖修复（恢复通道仍在）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hexbox-sync-corrupt-'));
  try {
    const path = join(dir, 'dataset.json');
    writeFileSync(path, '{ 这不是合法 JSON');
    const report = await runDataSync({
      storeRoot: dir,
      store: fileSyncStore,
      staticProviders: [staticProvider('cdragon', async () => ds('cdragon', { champions: [champion(1)] }))],
      rankingProviders: [
        rankingProvider('tencent', async () => snapshot('20261005', { heroes: [{ championId: 1 } as never] })),
      ],
      fetchDetails: async (ids) => ids.map((id) => detail(id)),
      buildTemplates: async () => packOf([1]),
      encodeTemplates: (pack) => encodePack(pack),
      signal: new AbortController().signal,
    });

    assert.equal(report.ok, true);
    assert.ok(report.wrote.includes('dataset'));
    const repaired = JSON.parse(readFileSync(path, 'utf8')) as Dataset;
    assert.equal(repaired.meta.schemaVersion, DATA_SCHEMA_VERSION);
    assert.deepEqual(repaired.champions.map((c) => c.id), [1]);
    assert.deepEqual(
      readdirSync(dir).filter((f) => f.endsWith('.tmp')),
      [],
      '修复写不得残留临时文件',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
