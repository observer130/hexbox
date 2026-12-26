/**
 * match 测试
 *
 * 用合成头像验证匹配逻辑。重点在**安全性**：
 * 阈值与区分度校验必须能挡住误判 —— 显示错误的英雄胜率
 * 比不显示更糟。
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { Bitmap } from './types.ts';
import {
  extractGray,
  matchChampion,
  matchChampionCareful,
  normalizeGray,
  prepareTemplates,
  similarity,
  templateGroupOf,
} from './match.ts';

/* ------------------------------------------------------------------ */
/* 合成头像工具                                                        */
/* ------------------------------------------------------------------ */

/**
 * 生成带可辨识图案的灰度头像。
 *
 * ⚠️ 图案必须有**真正的结构差异**，不能只差一个整体亮度 ——
 * 归一化会消掉亮度偏移（那是它的设计目的），
 * 于是「只差亮度」的图会被判为完全相同（本用例最初就踩了这个坑）。
 * 因此这里用 seed 直接改变**图案本身**（条纹相位 + 块状分布）。
 */
function patternGray(size: number, seed: number): Uint8Array {
  const g = new Uint8Array(size * size);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      // 每个 seed 用不同的图案规则，保证结构层面就不同
      let v: number;
      switch (seed % 4) {
        case 0:
          v = (x >> 1) % 2 === 0 ? 220 : 30; // 竖向粗条纹
          break;
        case 1:
          v = (y >> 1) % 2 === 0 ? 200 : 50; // 横向粗条纹
          break;
        case 2:
          v = x > y ? 210 : 40; // 对角分割
          break;
        default:
          v = (x + y) % 5 < 2 ? 190 : 60; // 斜向细纹
          break;
      }
      g[y * size + x] = v;
    }
  }
  return g;
}

/** 把灰度数组画进位图（灰度转 RGB）。 */
function grayToBitmap(gray: Uint8Array, size: number): Bitmap {
  const bmp: Bitmap = {
    width: size,
    height: size,
    data: new Uint8ClampedArray(size * size * 4),
  };
  for (let i = 0; i < gray.length; i++) {
    const v = gray[i]!;
    bmp.data[i * 4] = v;
    bmp.data[i * 4 + 1] = v;
    bmp.data[i * 4 + 2] = v;
    bmp.data[i * 4 + 3] = 255;
  }
  return bmp;
}

/** 整体调亮/调暗（模拟游戏内亮度差异）。 */
function shiftGray(gray: Uint8Array, delta: number): Uint8Array {
  const out = new Uint8Array(gray.length);
  for (let i = 0; i < gray.length; i++) {
    out[i] = Math.max(0, Math.min(255, gray[i]! + delta));
  }
  return out;
}

const SIZE = 16;

/* ------------------------------------------------------------------ */
/* extractGray                                                         */
/* ------------------------------------------------------------------ */

test('extractGray：取整个位图并降采样到目标尺寸', () => {
  const gray = patternGray(SIZE, 1);
  const bmp = grayToBitmap(gray, SIZE);
  const got = extractGray(bmp, { x: 0, y: 0, w: 1, h: 1 }, 8);
  assert.ok(got);
  assert.equal(got!.length, 8 * 8);
});

test('extractGray：取子区域', () => {
  const gray = patternGray(SIZE, 1);
  const bmp = grayToBitmap(gray, SIZE);
  const got = extractGray(bmp, { x: 0, y: 0, w: 0.5, h: 0.5 }, 4);
  assert.ok(got);
  assert.equal(got!.length, 16);
});

test('extractGray：越界或零尺寸返回 null（不抛错）', () => {
  const bmp = grayToBitmap(patternGray(SIZE, 1), SIZE);
  assert.equal(extractGray(bmp, { x: 0, y: 0, w: 0, h: 0 }, 8), null);
  assert.equal(extractGray(bmp, { x: 0.9, y: 0.9, w: 0.5, h: 0.5 }, 8), null);
  assert.equal(extractGray(bmp, { x: -0.5, y: 0, w: 0.5, h: 0.5 }, 8), null);
});

/* ------------------------------------------------------------------ */
/* normalizeGray                                                       */
/* ------------------------------------------------------------------ */

test('normalizeGray：结果均值≈0、标准差≈1', () => {
  const norm = normalizeGray(patternGray(SIZE, 2));
  let mean = 0;
  for (const v of norm) mean += v;
  mean /= norm.length;
  assert.ok(Math.abs(mean) < 1e-4, `均值应≈0，实际 ${mean}`);

  let varSum = 0;
  for (const v of norm) varSum += v * v;
  const std = Math.sqrt(varSum / norm.length);
  assert.ok(Math.abs(std - 1) < 1e-3, `标准差应≈1，实际 ${std}`);
});

test('normalizeGray：纯色图（无结构）返回全零，不产生 NaN', () => {
  const flat = new Uint8Array(SIZE * SIZE).fill(128);
  const norm = normalizeGray(flat);
  assert.ok(norm.every((v) => v === 0));
  assert.ok(norm.every((v) => Number.isFinite(v)));
});

test('normalizeGray：空输入安全', () => {
  assert.equal(normalizeGray(new Uint8Array(0)).length, 0);
});

/* ------------------------------------------------------------------ */
/* similarity                                                          */
/* ------------------------------------------------------------------ */

test('similarity：同一图 → 1', () => {
  const a = normalizeGray(patternGray(SIZE, 3));
  assert.ok(Math.abs(similarity(a, a) - 1) < 1e-5);
});

test('similarity：不同图得分明显更低', () => {
  const a = normalizeGray(patternGray(SIZE, 1));
  const b = normalizeGray(patternGray(SIZE, 2));
  const same = similarity(a, a);
  const diff = similarity(a, b);
  assert.ok(diff < same, '不同图案的相似度应低于自身');
});

test('similarity：长度不一致返回 0（不抛错）', () => {
  const a = normalizeGray(patternGray(SIZE, 1));
  const b = normalizeGray(patternGray(8, 1));
  assert.equal(similarity(a, b), 0);
  assert.equal(similarity(new Float32Array(0), new Float32Array(0)), 0);
});

/* ------------------------------------------------------------------ */
/* matchChampion                                                       */
/* ------------------------------------------------------------------ */

/** 测试内构造模板（生产模板是构建期生成物，运行时只做比较，见 templates.ts）。 */
function makeTestTemplate(
  championId: number,
  gray: Uint8Array,
  size: number,
  name?: string,
  alias?: string,
) {
  return {
    championId,
    size,
    gray,
    ...(name === undefined ? {} : { name }),
    ...(alias === undefined ? {} : { alias }),
  };
}

const TEMPLATES = prepareTemplates([
  makeTestTemplate(266, patternGray(SIZE, 1), SIZE),
  makeTestTemplate(1, patternGray(SIZE, 2), SIZE),
  makeTestTemplate(902, patternGray(SIZE, 3), SIZE),
]);

test('matchChampion：认出正确的英雄', () => {
  const query = patternGray(SIZE, 2);
  const m = matchChampion(query, TEMPLATES);
  assert.ok(m);
  assert.equal(m!.championId, 1);
  assert.ok(m!.score > 0.9, `同图应高度相似，实际 ${m!.score}`);
});

test('matchChampion：**亮度整体偏移后仍能认出**（归一化的意义）', () => {
  const query = shiftGray(patternGray(SIZE, 3), 40); // 整体调亮
  const m = matchChampion(query, TEMPLATES);
  assert.ok(m, '亮度变化不应导致识别失败');
  assert.equal(m!.championId, 902);
});

test('matchChampion：模板库为空返回 null', () => {
  assert.equal(matchChampion(patternGray(SIZE, 1), []), null);
});

test('matchChampion：纯色图（无信息）返回 null，不硬猜', () => {
  const flat = new Uint8Array(SIZE * SIZE).fill(100);
  assert.equal(matchChampion(flat, TEMPLATES), null);
});

test('matchChampion：尺寸不符的模板被跳过', () => {
  const wrongSize = prepareTemplates([makeTestTemplate(5, patternGray(8, 1), 8)]);
  assert.equal(matchChampion(patternGray(SIZE, 1), wrongSize), null);
});

test('matchChampion：minScore 是**下限**，低于它才拒绝', () => {
  const query = patternGray(SIZE, 1);
  // 同图得分 = 1.0，任何 ≤1 的阈值都应通过
  assert.ok(matchChampion(query, TEMPLATES, { minScore: 0.99 }));
  // 阈值设为 >1 时才拒绝（下限高于任何可能得分）
  assert.equal(matchChampion(query, TEMPLATES, { minScore: 1.01 }), null);
});

test('matchChampion：无结构图在保守默认阈值下被拒绝', () => {
  // 纯色图无信息，默认 minScore(0.62) 应挡住它
  const flat = new Uint8Array(SIZE * SIZE).fill(77);
  assert.equal(matchChampion(flat, TEMPLATES), null);
});

/* ------------------------------------------------------------------ */
/* matchChampionCareful                                                */
/* ------------------------------------------------------------------ */

test('matchChampionCareful：区分度高时正常返回', () => {
  const m = matchChampionCareful(patternGray(SIZE, 1), TEMPLATES);
  assert.ok(m);
  assert.equal(m!.championId, 266);
});

test('matchChampionCareful：**区分度不足时拒绝**（防误判的关键防线）', () => {
  // 纯色图对所有模板的相似度都相同 → 区分度 0 → 应拒绝
  const flat = new Uint8Array(SIZE * SIZE).fill(120);
  assert.equal(matchChampionCareful(flat, TEMPLATES), null);
});

test('matchChampionCareful：模板库为空返回 null', () => {
  assert.equal(matchChampionCareful(patternGray(SIZE, 1), []), null);
});

test('matchChampionCareful：单个模板时不做区分度校验（无第二名可比）', () => {
  const one = prepareTemplates([makeTestTemplate(266, patternGray(SIZE, 1), SIZE)]);
  const m = matchChampionCareful(patternGray(SIZE, 1), one);
  assert.ok(m);
  assert.equal(m!.championId, 266);
});

/* ------------------------------------------------------------------ */
/* 同英雄重复模板（基础 / 变体 ID）与 margin                             */
/* ------------------------------------------------------------------ */

test('prepareTemplates：同名不同 ID 模板归为一组；缺 name 回退 championId', () => {
  const prepared = prepareTemplates([
    makeTestTemplate(60, patternGray(SIZE, 1), SIZE, ' 蜘蛛女皇 '),
    makeTestTemplate(60060, patternGray(SIZE, 1), SIZE, '蜘蛛女皇'),
    makeTestTemplate(1, patternGray(SIZE, 2), SIZE),
    makeTestTemplate(2, patternGray(SIZE, 3), SIZE),
  ]);
  assert.equal(templateGroupOf(prepared[0]!), templateGroupOf(prepared[1]!));
  assert.notEqual(templateGroupOf(prepared[0]!), templateGroupOf(prepared[2]!));
  assert.equal(templateGroupOf(prepared[2]!), 'id:1');
  assert.equal(templateGroupOf(prepared[3]!), 'id:2');
});

test('prepareTemplates：显示名不同但 alias 相同（改名变体）也归为一组', () => {
  const prepared = prepareTemplates([
    makeTestTemplate(3, patternGray(SIZE, 1), SIZE, '正义巨像', 'Galio'),
    makeTestTemplate(60003, patternGray(SIZE, 1), SIZE, '哨兵之殇', 'Jade_Galio'),
    makeTestTemplate(60, patternGray(SIZE, 1), SIZE, '蜘蛛女皇', 'Elise'),
  ]);
  assert.equal(templateGroupOf(prepared[0]!), templateGroupOf(prepared[1]!));
  assert.notEqual(templateGroupOf(prepared[0]!), templateGroupOf(prepared[2]!));
  // alias（去 Jade_ 前缀）优先于本地化 name
  assert.match(templateGroupOf(prepared[0]!), /^alias:galio$/);
});

test('matchChampionCareful：同 alias 的改名变体同分模板也不充当第二名', () => {
  const dup = prepareTemplates([
    makeTestTemplate(3, patternGray(SIZE, 1), SIZE, '正义巨像', 'Galio'),
    makeTestTemplate(60003, patternGray(SIZE, 1), SIZE, '哨兵之殇', 'Jade_Galio'),
    makeTestTemplate(1, patternGray(SIZE, 2), SIZE, '黑暗之女', 'Annie'),
  ]);
  const m = matchChampionCareful(patternGray(SIZE, 1), dup);
  assert.ok(m);
  assert.equal(m!.championId, 3);
});

test('matchChampionCareful：同英雄同分模板不充当「第二名」（8 对重复模板回归）', () => {
  // 2026-12-25 的 261 模板包：60 / 60060 蜘蛛女皇两张模板归一化后完全相同。
  // 旧逻辑把它们当两个英雄，分差 0 < minMargin → 永远「区分度不足」。
  const dup = prepareTemplates([
    makeTestTemplate(60, patternGray(SIZE, 1), SIZE, '蜘蛛女皇'),
    makeTestTemplate(60060, patternGray(SIZE, 1), SIZE, '蜘蛛女皇'),
    makeTestTemplate(1, patternGray(SIZE, 2), SIZE, '黑暗之女'),
  ]);
  const m = matchChampionCareful(patternGray(SIZE, 1), dup);
  assert.ok(m, '同英雄重复模板不应把真实可认的英雄拒掉');
  assert.equal(m!.championId, 60);
  assert.ok(m!.score > 0.99);
});

test('matchChampionCareful：不同英雄同图同分仍被 margin 拒绝（宁漏勿错）', () => {
  const dup = prepareTemplates([
    makeTestTemplate(60, patternGray(SIZE, 1), SIZE, '甲'),
    makeTestTemplate(60060, patternGray(SIZE, 1), SIZE, '甲'),
    makeTestTemplate(61, patternGray(SIZE, 1), SIZE, '乙'),
  ]);
  assert.equal(matchChampionCareful(patternGray(SIZE, 1), dup), null);
});

test('matchChampionCareful：缺 name 时仍按 championId 分组，重复模板照旧被拒', () => {
  const dup = prepareTemplates([
    makeTestTemplate(100, patternGray(SIZE, 1), SIZE),
    makeTestTemplate(101, patternGray(SIZE, 1), SIZE),
  ]);
  assert.equal(matchChampionCareful(patternGray(SIZE, 1), dup), null);
});

test('matchChampionCareful：同组重复模板不掩盖其他英雄的紧邻分差', () => {
  const base = patternGray(SIZE, 1);
  const near = base.slice();
  near[0] = near[0]! > 127 ? 40 : 210; // 改一个像素：仍高度相似但不相同
  const otherScore = matchChampion(base, prepareTemplates([makeTestTemplate(61, near, SIZE)]));
  assert.ok(otherScore && otherScore.score >= 0.85, '对照图应过最低分');
  assert.ok(1 - otherScore.score < 0.10, '对照图应与模板差距很小（margin 不足）');

  const dup = prepareTemplates([
    makeTestTemplate(60, base, SIZE, '甲'),
    makeTestTemplate(60060, base, SIZE, '甲'),
    makeTestTemplate(61, near, SIZE, '乙'),
  ]);
  assert.equal(matchChampionCareful(base, dup), null);
});
