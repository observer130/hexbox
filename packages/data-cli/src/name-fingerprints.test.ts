/**
 * `name-fingerprints.ts` 测试（不联网、不依赖 Electron）。
 *
 * 锁定的语义：
 *   · 随包资源严格校验（数组/字段/base64/长度/championId 唯一），坏资源给出可读错误；
 *   · 多候选按序回退，前一个缺失/损坏不阻断后一个；全部失败返回 found:false 不抛；
 *   · 空数组不算有效资源（否则会"成功加载 0 个"继续走拒绝路径）；
 *   · 候选路径：打包后只认 resources/data；开发时仓库 data → 当前数据目录 → resources。
 */

import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';

import type { NameEntry } from '@hexbox/vision';

import {
  NAME_FINGERPRINTS_FILENAME,
  bundledNameFingerprintCandidates,
  loadBundledNameFingerprints,
  nameFingerprintCandidates,
  parseNameFingerprints,
  readNameFingerprintsFile,
} from './name-fingerprints.ts';

function validEntry(over: Partial<NameEntry> = {}): NameEntry {
  return {
    championId: 1,
    name: '黑暗之女',
    width: 4,
    height: 2,
    bits: 'qg==', // 1 个字节 = ceil(4 * 2 / 8)，canonical base64
    ...over,
  };
}

test('parseNameFingerprints：合法数组原样通过（保留重名英雄）', () => {
  const input = [
    validEntry(),
    validEntry({ championId: 2, name: '黑暗之女' }),
    validEntry({ championId: 3, name: '狂战士' }),
  ];
  assert.deepEqual(parseNameFingerprints(input), input);
  assert.deepEqual(parseNameFingerprints([]), []);
});

test('parseNameFingerprints：顶层非数组 / 字段非法 → 抛中文错误', () => {
  assert.throws(() => parseNameFingerprints({}), /顶层应为数组/);
  assert.throws(() => parseNameFingerprints([null]), /应为对象/);
  assert.throws(() => parseNameFingerprints([validEntry({ championId: 0 })]), /championId 无效/);
  assert.throws(() => parseNameFingerprints([validEntry({ championId: 1.5 })]), /championId 无效/);
  assert.throws(() => parseNameFingerprints([validEntry({ name: '   ' })]), /name 无效/);
  assert.throws(() => parseNameFingerprints([validEntry({ width: 0 })]), /width 无效/);
  assert.throws(() => parseNameFingerprints([validEntry({ height: -1 })]), /height 无效/);
  assert.throws(
    () => parseNameFingerprints([validEntry(), validEntry()]),
    /championId 重复/,
  );
});

test('parseNameFingerprints：bits 长度必须等于 ceil(width*height/8)，且必须是规范 base64', () => {
  assert.throws(
    () => parseNameFingerprints([validEntry({ width: 4, height: 4, bits: 'qg==' })]),
    /长度与 4×4 不匹配/
  );
  assert.throws(
    () => parseNameFingerprints([validEntry({ bits: 'qg' })]),
    /不是规范的 base64/
  );
  assert.throws(
    () => parseNameFingerprints([validEntry({ bits: '!!!!' })]),
    /长度与|不是规范/ // Buffer 会解码出 0 字节，先命中长度错误
  );
  assert.throws(() => parseNameFingerprints([validEntry({ bits: '' })]), /bits 无效/);
});

test('loadBundledNameFingerprints：文件损坏/缺失会记录尝试结果，后续有效候选仍能命中', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hexbox-names-'));
  try {
    const missing = join(dir, 'missing.json');
    const corrupt = join(dir, 'corrupt.json');
    const empty = join(dir, 'empty.json');
    const good = join(dir, 'good.json');
    await writeFile(corrupt, '{ not json', 'utf8');
    await writeFile(empty, '[]', 'utf8');
    await writeFile(good, JSON.stringify([validEntry(), validEntry({ championId: 2 })]), 'utf8');

    const loaded = await loadBundledNameFingerprints([missing, corrupt, empty, good]);
    assert.equal(loaded.found, true);
    if (!loaded.found) return;
    assert.equal(loaded.path, good);
    assert.equal(loaded.names.length, 2);
    assert.equal(loaded.tried.length, 3);
    assert.match(loaded.tried[0]!.error, /ENOENT|no such file/i);
    assert.ok(loaded.tried[1]!.error.length > 0, '坏 JSON 应带出解析错误');
    assert.match(loaded.tried[2]!.error, /文件为空/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('loadBundledNameFingerprints：全部缺失/空/坏 → found:false（不抛，带 tried）', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hexbox-names-'));
  try {
    const empty = join(dir, 'empty.json');
    const badShape = join(dir, 'bad-shape.json');
    await writeFile(empty, '[]', 'utf8');
    await writeFile(badShape, JSON.stringify({ nope: true }), 'utf8');

    const loaded = await loadBundledNameFingerprints([
      join(dir, 'missing.json'),
      empty,
      badShape,
      join(dir, 'missing.json'), // 去重后只试一次
    ]);
    assert.equal(loaded.found, false);
    if (loaded.found) return;
    assert.deepEqual(
      loaded.tried.map((t) => t.path),
      [join(dir, 'missing.json'), empty, badShape],
    );
    assert.match(loaded.tried[2]!.error, /顶层应为数组/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('readNameFingerprintsFile：合法文件返回校验后的条目', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hexbox-names-'));
  try {
    const path = join(dir, 'name-fingerprints.json');
    const entries = [validEntry(), validEntry({ championId: 245, name: '大发明家' })];
    await writeFile(path, JSON.stringify(entries), 'utf8');
    assert.deepEqual(await readNameFingerprintsFile(path), entries);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('nameFingerprintCandidates：cwd/data → storeRoot → storeRoot/../data', () => {
  const storeRoot = join(tmpdir(), 'hexbox-store', 'data');
  assert.deepEqual(nameFingerprintCandidates(storeRoot), [
    resolve(process.cwd(), 'data', NAME_FINGERPRINTS_FILENAME),
    resolve(storeRoot, NAME_FINGERPRINTS_FILENAME),
    resolve(storeRoot, '..', 'data', NAME_FINGERPRINTS_FILENAME),
  ]);
});

test('bundledNameFingerprintCandidates：打包后只认 resources/data（不猜用户/仓库路径）', () => {
  const resources = join(tmpdir(), 'res', 'data');
  assert.deepEqual(
    bundledNameFingerprintCandidates({
      isPackaged: true,
      resourcesDataDir: resources,
      repoDataDir: join(tmpdir(), 'repo', 'data'),
      currentDataDir: join(tmpdir(), 'docs', 'hexbox', 'data'),
    }),
    [join(resources, NAME_FINGERPRINTS_FILENAME)],
  );
});

test('bundledNameFingerprintCandidates：开发时 repo → current → resources，去重保序', () => {
  const resources = join(tmpdir(), 'res', 'data');
  const repo = join(tmpdir(), 'repo', 'data');
  const current = join(tmpdir(), 'docs', 'data');
  assert.deepEqual(
    bundledNameFingerprintCandidates({
      isPackaged: false,
      resourcesDataDir: resources,
      repoDataDir: repo,
      currentDataDir: current,
    }),
    [
      join(repo, NAME_FINGERPRINTS_FILENAME),
      join(current, NAME_FINGERPRINTS_FILENAME),
      join(resources, NAME_FINGERPRINTS_FILENAME),
    ],
  );
  assert.deepEqual(
    bundledNameFingerprintCandidates({
      isPackaged: false,
      resourcesDataDir: resources,
      repoDataDir: repo,
      currentDataDir: repo,
    }),
    [join(repo, NAME_FINGERPRINTS_FILENAME), join(resources, NAME_FINGERPRINTS_FILENAME)],
  );
});
