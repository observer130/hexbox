/**
 * `name-library.ts` 回退逻辑测试（Node，不启动 Electron）
 *
 * 锁定的语义：
 *   · 模板包自带 names → 永不读随包资源（旧 names 优先）；
 *   · 模板包缺 names → 用随包 `name-fingerprints.json` 补齐，并保留实际命中的路径/tried；
 *   · 两边都没有 → 不抛错，namesSource='none'、头像模板照常加载（调用方负责一次告警）；
 *   · 没有模板包 → null，且不白读随包资源；
 *   · 60000+ 变体头像保留，仅过滤 championId ≤ 0。
 */

import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import type { NameFingerprintLoad } from '@hexbox/data-cli';
import { encodePack, type NameEntry, type TemplatePack } from '@hexbox/vision';

import { loadNameLibrarySnapshot } from './name-library.ts';

function namesOf(ids: readonly number[]): readonly NameEntry[] {
  return ids.map((championId) => ({
    championId,
    name: `英雄${championId}`,
    width: 4,
    height: 2,
    bits: 'qg==',
  }));
}

function packOf(ids: readonly number[], names?: readonly NameEntry[]): TemplatePack {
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
    ...(names ? { names } : {}),
  };
}

async function withDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'hexbox-name-library-'));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('模板包自带 names → 直接使用 templates 来源，不读随包资源', async () => {
  await withDir(async (dir) => {
    const embedded = namesOf([1, 2]);
    await writeFile(join(dir, 'templates.json'), encodePack(packOf([1, 2], embedded)), 'utf8');
    let loaderCalls = 0;
    const snapshot = await loadNameLibrarySnapshot(dir, async () => {
      loaderCalls++;
      return {
        found: true,
        path: '/should/not/be/read.json',
        names: namesOf([1, 2]),
        tried: [],
      };
    });

    assert.ok(snapshot);
    assert.equal(loaderCalls, 0, '旧 names 优先，缺 names 时才应回退');
    assert.equal(snapshot.namesSource, 'templates');
    assert.equal(snapshot.bundledPath, null);
    assert.deepEqual(snapshot.names, embedded);
    assert.equal(snapshot.nameLibrary.length, 2);
    assert.equal(snapshot.nameLibrary[0]!.name, '英雄1');
    assert.equal(snapshot.nameLibrary[0]!.bits.length, 4 * 2, '指纹位图长度必须为 width×height');
    assert.deepEqual(
      snapshot.nameLibrary.map((n) => n.championId),
      [1, 2],
    );
    assert.deepEqual(snapshot.portraits.map((p) => p.championId), [1, 2]);
    assert.equal(snapshot.portraits[0]!.norm.length, 4);
    // 头像模板随 snapshot 一起加载时，必须保留顶栏分组键（alias 优先），
    // 否则同英雄的基础/变体模板会在区分度校验里互相顶掉。
    assert.equal(snapshot.portraits[0]!.group, 'alias:c1');
    assert.equal(snapshot.skipped, 0);
  });
});

test('模板包缺 names + 随包资源命中 → 回退 bundled，保留 tried/路径，头像照常加载', async () => {
  await withDir(async (dir) => {
    // 60001 是变体：与真实英雄共用名字，必须保留；championId 0 非法 → 过滤并计入 skipped
    await writeFile(join(dir, 'templates.json'), encodePack(packOf([1, 2, 60001, 0])), 'utf8');
    const tried = [{ path: '/missing.json', error: 'ENOENT' }];
    const bundled: NameFingerprintLoad = {
      found: true,
      path: '/app/resources/data/name-fingerprints.json',
      names: namesOf([1, 2, 60001]),
      tried,
    };
    let loaderCalls = 0;
    const snapshot = await loadNameLibrarySnapshot(dir, async () => {
      loaderCalls++;
      return bundled;
    });

    assert.ok(snapshot);
    assert.equal(loaderCalls, 1);
    assert.equal(snapshot.namesSource, 'bundled');
    assert.equal(snapshot.bundledPath, '/app/resources/data/name-fingerprints.json');
    assert.deepEqual(snapshot.bundledTried, tried);
    assert.deepEqual(snapshot.names, bundled.found ? bundled.names : []);
    assert.equal(snapshot.nameLibrary.length, 3);
    assert.equal(snapshot.nameLibrary[2]!.championId, 60001);
    assert.equal(snapshot.nameLibrary[2]!.bits.length, 8);
    assert.deepEqual(snapshot.portraits.map((p) => p.championId), [1, 2, 60001]);
    assert.equal(snapshot.skipped, 1, '只过滤 championId ≤ 0');
  });
});

test('模板包缺 names + 没有随包资源 → namesSource none、不崩，头像仍可用（调用方告警）', async () => {
  await withDir(async (dir) => {
    await writeFile(join(dir, 'templates.json'), encodePack(packOf([1, 2])), 'utf8');
    const tried = [
      { path: '/a/name-fingerprints.json', error: 'ENOENT' },
      { path: '/b/name-fingerprints.json', error: '文件为空（0 个名字指纹）' },
    ];
    let loaderCalls = 0;
    const snapshot = await loadNameLibrarySnapshot(dir, async () => {
      loaderCalls++;
      return { found: false, tried };
    });

    assert.ok(snapshot);
    assert.equal(loaderCalls, 1);
    assert.equal(snapshot.namesSource, 'none');
    assert.equal(snapshot.bundledPath, null);
    assert.deepEqual(snapshot.names, []);
    assert.deepEqual(snapshot.nameLibrary, []);
    assert.deepEqual(snapshot.bundledTried, tried);
    assert.deepEqual(snapshot.portraits.map((p) => p.championId), [1, 2]);
    assert.equal(snapshot.skipped, 0);
  });
});

test('没有模板包 → 返回 null，不读取随包资源', async () => {
  await withDir(async (dir) => {
    let loaderCalls = 0;
    const snapshot = await loadNameLibrarySnapshot(dir, async () => {
      loaderCalls++;
      return { found: false, tried: [] };
    });
    assert.equal(snapshot, null);
    assert.equal(loaderCalls, 0);
  });
});
