/**
 * schema 版本迁移 + HTTP 条件缓存文件测试
 *
 * 审查 P2 的两项契约：
 *   1. 旧数据（v1：没有 `hextechs`/没有 `schemaVersion`）**能读**（迁移补默认值）；
 *      未来版本明确拒绝并提示升级；所有写入自动盖上当前版本；
 *   2. `.http-cache.json` 可持久化/重开、损坏文件按空缓存处理、flush 原子落盘。
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { DATA_SCHEMA_VERSION, type Dataset, type RankingSnapshot } from '@hexbox/core';

import {
  isFutureSchemaError,
  openHttpCache,
  readBuilds,
  readDataset,
  readRankings,
  writeBuilds,
  writeDataset,
  writeRankings,
} from './index.ts';

function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'hexbox-store-'));
  return fn(dir).finally(() => rmSync(dir, { recursive: true, force: true }));
}

/** 造一份最小 dataset（只关心 meta/hextechs 这些 schema 相关字段）。 */
function dataset(overrides: Partial<Dataset> = {}): Dataset {
  return {
    meta: { source: 'test', patch: null, fetchedAt: new Date().toISOString() },
    augments: [],
    champions: [],
    items: [],
    hextechs: [],
    ...overrides,
  };
}

test('readDataset：v1 旧文件（缺 hextechs/schemaVersion）迁移为 v2 + 空图鉴', async () => {
  await withTempDir(async (dir) => {
    const legacy = { meta: { source: 'x', patch: null, fetchedAt: '2026-01-01T00:00:00.000Z' }, augments: [], champions: [], items: [] };
    writeFileSync(join(dir, 'dataset.json'), JSON.stringify(legacy));
    const ds = await readDataset(dir);
    assert.ok(ds !== null);
    assert.deepEqual(ds.hextechs, [], '缺 hextechs → 补空数组（CDragon 口径仍可用）');
    assert.equal(ds.meta.schemaVersion, DATA_SCHEMA_VERSION);
  });
});

test('readDataset：未来版本明确拒绝（不许静默降级解析）', async () => {
  await withTempDir(async (dir) => {
    writeFileSync(
      join(dir, 'dataset.json'),
      JSON.stringify({ ...dataset(), meta: { ...dataset().meta, schemaVersion: DATA_SCHEMA_VERSION + 1 } }),
    );
    await assert.rejects(() => readDataset(dir), /更新版本的 hexbox/);
  });
});

test('writeDataset / writeRankings / writeBuilds：写盘自动盖上当前 schema 版本', async () => {
  await withTempDir(async (dir) => {
    await writeDataset(dir, dataset());
    const rawDataset = JSON.parse(readFileSync(join(dir, 'dataset.json'), 'utf8')) as Dataset;
    assert.equal(rawDataset.meta.schemaVersion, DATA_SCHEMA_VERSION);

    const rankings: RankingSnapshot = {
      meta: { source: 'tencent', dataDate: '20261101', fetchedAt: new Date().toISOString() },
      augments: [],
      heroes: [],
    };
    await writeRankings(dir, rankings);
    assert.equal(
      (JSON.parse(readFileSync(join(dir, 'rankings.json'), 'utf8')) as RankingSnapshot).meta
        .schemaVersion,
      DATA_SCHEMA_VERSION,
    );

    await writeBuilds(dir, {
      meta: { source: 'tencent', dataDate: '20261101', fetchedAt: new Date().toISOString(), count: 0 },
      details: [],
    });
    assert.equal(
      (JSON.parse(readFileSync(join(dir, 'builds.json'), 'utf8')) as { meta: { schemaVersion: number } })
        .meta.schemaVersion,
      DATA_SCHEMA_VERSION,
    );
  });
});

test('readRankings / readBuilds：旧文件（无版本）按 v2 读回并补齐版本', async () => {
  await withTempDir(async (dir) => {
    writeFileSync(
      join(dir, 'rankings.json'),
      JSON.stringify({ meta: { source: 't', dataDate: '20261101', fetchedAt: '2026-11-01T00:00:00.000Z' }, augments: [], heroes: [] }),
    );
    writeFileSync(
      join(dir, 'builds.json'),
      JSON.stringify({ meta: { source: 't', dataDate: '20261101', fetchedAt: '2026-11-01T00:00:00.000Z', count: 0 }, details: [] }),
    );
    assert.equal((await readRankings(dir))?.meta.schemaVersion, DATA_SCHEMA_VERSION);
    assert.equal((await readBuilds(dir))?.meta.schemaVersion, DATA_SCHEMA_VERSION);
  });
});

test('读路径：合法 JSON 但信封/集合形状不对 → 带文件名的损坏错误，不当缺文件', async () => {
  const base = dataset();
  const ranking = {
    meta: { source: 't', dataDate: '20261101', fetchedAt: '2026-11-01T00:00:00.000Z' },
    augments: [],
    heroes: [],
  };
  const builds = {
    meta: { source: 't', dataDate: '20261101', fetchedAt: '2026-11-01T00:00:00.000Z', count: 0 },
    details: [],
  };
  const cases: readonly {
    readonly file: 'dataset.json' | 'rankings.json' | 'builds.json';
    readonly label: string;
    readonly value: unknown;
    readonly pattern: RegExp;
  }[] = [
    { file: 'dataset.json', label: '数据集', value: null, pattern: /顶层必须是对象/ },
    { file: 'dataset.json', label: '数据集', value: [], pattern: /顶层必须是对象/ },
    { file: 'dataset.json', label: '数据集', value: 'hello', pattern: /顶层必须是对象/ },
    { file: 'dataset.json', label: '数据集', value: { ...base, meta: [] }, pattern: /meta 必须是对象/ },
    { file: 'dataset.json', label: '数据集', value: { ...base, meta: undefined }, pattern: /meta 必须是对象/ },
    { file: 'dataset.json', label: '数据集', value: { ...base, augments: {} }, pattern: /augments 必须是数组/ },
    { file: 'dataset.json', label: '数据集', value: { ...base, champions: null }, pattern: /champions 必须是数组/ },
    { file: 'dataset.json', label: '数据集', value: { ...base, items: 'x' }, pattern: /items 必须是数组/ },
    { file: 'dataset.json', label: '数据集', value: { ...base, hextechs: null }, pattern: /hextechs 必须是数组/ },
    {
      file: 'dataset.json',
      label: '数据集',
      value: {
        meta: { ...base.meta, schemaVersion: DATA_SCHEMA_VERSION },
        augments: [],
        champions: [],
        items: [],
      },
      pattern: /hextechs 必须是数组/,
    },
    { file: 'rankings.json', label: '排行榜', value: [], pattern: /顶层必须是对象/ },
    { file: 'rankings.json', label: '排行榜', value: { ...ranking, meta: null }, pattern: /meta 必须是对象/ },
    { file: 'rankings.json', label: '排行榜', value: { ...ranking, augments: {} }, pattern: /augments 必须是数组/ },
    { file: 'rankings.json', label: '排行榜', value: { ...ranking, heroes: {} }, pattern: /heroes 必须是数组/ },
    { file: 'builds.json', label: '英雄详情', value: null, pattern: /顶层必须是对象/ },
    { file: 'builds.json', label: '英雄详情', value: { ...builds, meta: 'x' }, pattern: /meta 必须是对象/ },
    { file: 'builds.json', label: '英雄详情', value: { ...builds, details: {} }, pattern: /details 必须是数组/ },
    { file: 'builds.json', label: '英雄详情', value: { meta: builds.meta }, pattern: /details 必须是数组/ },
  ];
  const readers: Record<string, (root: string) => Promise<unknown>> = {
    'dataset.json': readDataset,
    'rankings.json': readRankings,
    'builds.json': readBuilds,
  };
  await withTempDir(async (dir) => {
    for (const c of cases) {
      writeFileSync(join(dir, c.file), JSON.stringify(c.value));
      await assert.rejects(
        () => readers[c.file]!(dir),
        (err: unknown) => {
          assert.ok(err instanceof Error);
          assert.match(err.message, new RegExp(`缓存${c.label}损坏，请重新同步`));
          assert.ok(err.message.includes(join(dir, c.file)), `错误必须指出文件: ${err.message}`);
          assert.match(err.message, c.pattern);
          return true;
        },
      );
    }
  });
});

test('读路径：schemaVersion 类型/取值非法被拒，且不误判为未来版本', async () => {
  await withTempDir(async (dir) => {
    for (const version of ['3', null, 1.5, 0, -1, true, {}]) {
      writeFileSync(
        join(dir, 'dataset.json'),
        JSON.stringify({ ...dataset(), meta: { ...dataset().meta, schemaVersion: version } }),
      );
      await assert.rejects(
        () => readDataset(dir),
        (err: unknown) => {
          assert.match(String(err), /schema 版本非法/);
          assert.equal(isFutureSchemaError(err), false);
          return true;
        },
      );
    }
  });
});

test('读路径：未来版本优先按"升级程序"拒绝（形状未知也不误报损坏），isFutureSchemaError 可识别', async () => {
  const files = ['dataset.json', 'rankings.json', 'builds.json'] as const;
  const readers: Record<string, (root: string) => Promise<unknown>> = {
    'dataset.json': readDataset,
    'rankings.json': readRankings,
    'builds.json': readBuilds,
  };
  await withTempDir(async (dir) => {
    for (const file of files) {
      // 更新版本可能换掉 augments/hextechs 等形状：报 version 错误，而不是形状损坏。
      writeFileSync(join(dir, file), JSON.stringify({ meta: { schemaVersion: DATA_SCHEMA_VERSION + 1 }, payload: {} }));
      await assert.rejects(
        () => readers[file]!(dir),
        (err: unknown) => {
          assert.match(String(err), /更新版本的 hexbox/);
          assert.equal(isFutureSchemaError(err), true);
          return true;
        },
      );
    }

    // 语法损坏不是"未来版本"，不能误触发升级提示。
    writeFileSync(join(dir, 'dataset.json'), '{ oops');
    await assert.rejects(
      () => readDataset(dir),
      (err: unknown) => {
        assert.match(String(err), /缓存数据集损坏/);
        assert.equal(isFutureSchemaError(err), false);
        return true;
      },
    );
  });
});

test('读路径：未知额外字段不被拒绝（前向兼容），显式 v1 仍可缺 hextechs', async () => {
  await withTempDir(async (dir) => {
    writeFileSync(
      join(dir, 'dataset.json'),
      JSON.stringify({
        meta: { source: 't', patch: null, fetchedAt: '2026-01-01T00:00:00.000Z', schemaVersion: 1, extra: 'keep' },
        augments: [],
        champions: [],
        items: [],
        futureField: { nested: true },
        extraArray: ['x'],
      }),
    );
    const ds = (await readDataset(dir)) as unknown as Record<string, unknown>;
    assert.deepEqual(ds.futureField, { nested: true });
    assert.deepEqual(ds.extraArray, ['x']);
    assert.equal((ds.hextechs as unknown[]).length, 0, 'v1 缺 hextechs → 迁移补空数组');
    assert.equal((ds.meta as { schemaVersion: number }).schemaVersion, DATA_SCHEMA_VERSION);
    assert.equal((ds.meta as { extra: string }).extra, 'keep');
  });
});

test('openHttpCache：写入 → flush → 重开仍能读到 ETag 与正文', async () => {
  await withTempDir(async (dir) => {
    const cache = await openHttpCache(dir);
    cache.set('https://x.test/a.json', { body: '{"a":1}', etag: '"v1"' });
    await cache.flush();
    const reopened = await openHttpCache(dir);
    assert.deepEqual(reopened.get('https://x.test/a.json'), { body: '{"a":1}', etag: '"v1"' });
    assert.equal(reopened.path, join(dir, '.http-cache.json'));
  });
});

test('openHttpCache：损坏文件按空缓存处理（不能阻断同步）', async () => {
  await withTempDir(async (dir) => {
    writeFileSync(join(dir, '.http-cache.json'), '{ not json');
    const cache = await openHttpCache(dir);
    assert.equal(cache.get('https://x.test/a.json'), undefined);
  });
});
