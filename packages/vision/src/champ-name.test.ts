/**
 * champ-name 测试：多候选裁剪、文字结构判据、跨候选歧义
 *
 * 合成位图（不读 data/、不碰 Electron）：
 *   · 名字指纹是"紧致文字包围盒"（与 templates.json 同口径），渲染时按整数倍放大；
 *   · 卡片/窗口几何用真机标定值，名字带按 NAME_STRIP 裁。
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  CHAMP_NAME_TUNING,
  champNameStripRect,
  pickBestChampNameHit,
  readChampChampionName,
  scanChampChampionName,
  type ChampNameRead,
} from './champ-name.ts';
import { NAME_STRIP, type NameFingerprint } from './ocr.ts';
import type { Bitmap, Rect } from './types.ts';

/* ------------------------------------------------------------------ */
/* 合成名字指纹（紧致包围盒，四角/边缘稀疏，像印刷体）                    */
/* ------------------------------------------------------------------ */

function buildPattern(
  width: number,
  height: number,
  draw: (put: (x: number, y: number) => void) => void,
): { width: number; height: number; bits: Uint8Array } {
  const raw = new Uint8Array(width * height);
  const put = (x: number, y: number): void => {
    if (x >= 0 && x < width && y >= 0 && y < height) raw[y * width + x] = 1;
  };
  draw(put);
  let minX = width;
  let maxX = -1;
  let minY = height;
  let maxY = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (!raw[y * width + x]) continue;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }
  const bw = maxX - minX + 1;
  const bh = maxY - minY + 1;
  const bits = new Uint8Array(bw * bh);
  for (let y = 0; y < bh; y++) {
    for (let x = 0; x < bw; x++) bits[y * bw + x] = raw[(minY + y) * width + minX + x]!;
  }
  return { width: bw, height: bh, bits };
}

/** 三个形状/墨迹分布都不同的"名字"（互相 Jaccard ≤0.45）。 */
const PATTERNS = [
  buildPattern(96, 16, (put) => {
    // 甲：四根高度不同的竖条 —— 首尾行只有一根竖条 → 边缘稀疏
    for (let y = 3; y <= 12; y++) for (let x = 8; x < 21; x++) put(x, y);
    for (let y = 2; y <= 12; y++) for (let x = 30; x < 43; x++) put(x, y);
    for (let y = 4; y <= 11; y++) for (let x = 52; x < 65; x++) put(x, y);
    for (let y = 1; y <= 13; y++) for (let x = 74; x < 87; x++) put(x, y);
  }),
  buildPattern(96, 16, (put) => {
    // 乙：上下横条 + 中间短竖 —— 首尾行只有中间一小段
    for (let x = 34; x < 54; x++) put(x, 2);
    for (let y = 3; y <= 5; y++) for (let x = 10; x < 86; x++) put(x, y);
    for (let y = 6; y <= 8; y++) for (let x = 40; x < 51; x++) put(x, y);
    for (let y = 9; y <= 11; y++) for (let x = 10; x < 86; x++) put(x, y);
    for (let x = 34; x < 54; x++) put(x, 12);
  }),
  buildPattern(96, 16, (put) => {
    // 丙：三根竖条 + 一条横杠
    for (let y = 1; y <= 13; y++) for (let x = 10; x < 24; x++) put(x, y);
    for (let y = 4; y <= 10; y++) for (let x = 32; x < 46; x++) put(x, y);
    for (let y = 2; y <= 12; y++) for (let x = 54; x < 68; x++) put(x, y);
    for (let x = 22; x < 56; x++) put(x, 7);
  }),
];

const NAMES = ['甲', '乙', '丙'] as const;

const LIBRARY: readonly NameFingerprint[] = PATTERNS.map((p, i) => ({
  championId: i + 1,
  name: NAMES[i]!,
  width: p.width,
  height: p.height,
  bits: p.bits,
}));

/* ------------------------------------------------------------------ */
/* 合成卡片                                                            */
/* ------------------------------------------------------------------ */

const BITMAP_W = 2400;
const BITMAP_H = 1800;
const CARD: Rect = { x: 0.2, y: 0.1, w: 0.3, h: 0.6 };

interface RenderOptions {
  readonly kind?: number;
  /** 名字位图的放大倍数（整数 → 拉伸回 96×16 时逐像素可逆）。 */
  readonly scale?: number;
  /** 名字中心在卡内的纵向比例（标定值 0.856）。 */
  readonly yCenter?: number;
  /** 名字带下方的高光条（模拟卡面装饰污染包围盒）。 */
  readonly bar?: { readonly gap: number; readonly height: number };
  /** 自定义名字位图（默认取 PATTERNS[kind]）。 */
  readonly pattern?: { readonly width: number; readonly height: number; readonly bits: Uint8Array };
}

/** 渲染一张只有名字白字的卡（黑底，与真机名字带同构）。 */
function renderCard(options: RenderOptions = {}): Bitmap {
  const data = new Uint8ClampedArray(BITMAP_W * BITMAP_H * 4);
  for (let i = 3; i < data.length; i += 4) data[i] = 255; // alpha
  const pattern = options.pattern ?? PATTERNS[options.kind ?? 0]!;
  const scale = options.scale ?? 3;
  const tw = pattern.width * scale;
  const th = pattern.height * scale;
  const cardX = CARD.x * BITMAP_W;
  const cardY = CARD.y * BITMAP_H;
  const cardW = CARD.w * BITMAP_W;
  const cardH = CARD.h * BITMAP_H;
  const tx = Math.round(cardX + (cardW - tw) / 2);
  const ty = Math.round(cardY + cardH * (options.yCenter ?? NAME_STRIP.yCenter) - th / 2);
  const put = (x: number, y: number): void => {
    if (x < 0 || y < 0 || x >= BITMAP_W || y >= BITMAP_H) return;
    const i = (y * BITMAP_W + x) * 4;
    data[i] = 245;
    data[i + 1] = 245;
    data[i + 2] = 245;
    data[i + 3] = 255;
  };
  for (let y = 0; y < pattern.height; y++) {
    for (let x = 0; x < pattern.width; x++) {
      if (!pattern.bits[y * pattern.width + x]) continue;
      for (let dy = 0; dy < scale; dy++) {
        for (let dx = 0; dx < scale; dx++) put(tx + x * scale + dx, ty + y * scale + dy);
      }
    }
  }
  if (options.bar) {
    for (let y = ty + th + options.bar.gap; y < ty + th + options.bar.gap + options.bar.height; y++) {
      for (let x = tx; x < tx + tw; x++) put(x, y);
    }
  }
  return { width: BITMAP_W, height: BITMAP_H, data };
}

/**
 * 顶行墨迹很密的名字（模拟真机 `不灭狂雷`：顶行墨迹 81%）。
 *
 * 旧"上下边缘行稀疏（≤35%）"判据会把这个名字整类误杀；新判据按列投影切
 * "字块"（本图案 4 段），顶行再密也不影响。
 */
const DENSE_PATTERN = buildPattern(96, 16, (put) => {
  for (const [x0, x1] of [[4, 19], [23, 44], [48, 69], [73, 91]] as const) {
    for (let x = x0; x <= x1; x++) put(x, 0);
  }
  for (const [x0, x1] of [[6, 18], [28, 40], [50, 62], [72, 84]] as const) {
    for (let y = 1; y <= 13; y++) for (let x = x0; x <= x1; x++) put(x, y);
  }
  for (let x = 10; x < 15; x++) put(x, 14);
});

/** 旧链路：单裁剪（NAME_STRIP 默认值）+ matchNameCareful。 */
const OLD_SINGLE_CROP = {
  adaptive: false,
  widths: [NAME_STRIP.width],
  yOffsets: [0],
} as const;

/** 确定性伪随机（不依赖 Math.random，测试可复现）。 */
function lcg(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

/* ------------------------------------------------------------------ */
/* 多候选                                                              */
/* ------------------------------------------------------------------ */

test('champNameStripRect：与旧 vision-loop 的裁剪公式逐字一致', () => {
  const card: Rect = { x: 0.3419, y: 0.25, w: 0.1459, h: 0.4167 };
  const expected: Rect = {
    x: card.x + (card.w * (1 - NAME_STRIP.width)) / 2,
    y: card.y + (card.h * NAME_STRIP.yCenter - (card.h * NAME_STRIP.height) / 2),
    w: card.w * NAME_STRIP.width,
    h: card.h * NAME_STRIP.height,
  };
  assert.deepEqual(champNameStripRect(card), expected);
});

test('readChampChampionName：基础裁剪命中，来源标为 base 且不放松阈值', () => {
  const read = readChampChampionName(renderCard(), CARD, LIBRARY);
  assert.ok(read, '基础裁剪应该命中');
  assert.equal(read.name, '甲');
  assert.equal(read.championId, 1);
  assert.equal(read.candidate, 'base');
  assert.ok(read.score >= CHAMP_NAME_TUNING.minScore, `score=${read.score}`);
  assert.ok(read.margin >= CHAMP_NAME_TUNING.minMargin, `margin=${read.margin}`);
});

test('readChampChampionName：名字带纵向偏 0.084 卡高 → 旧单裁剪拒绝、自适应找回', () => {
  const bmp = renderCard({ yCenter: NAME_STRIP.yCenter + 0.084 });
  const old = scanChampChampionName(bmp, CARD, LIBRARY, OLD_SINGLE_CROP);
  assert.equal(old.read, null, '旧单裁剪在偏得这么远时必须认不出（不猜）');
  assert.ok(old.reason.length > 0);

  const read = readChampChampionName(bmp, CARD, LIBRARY);
  assert.ok(read, '多候选应该找回名字');
  assert.equal(read.name, '甲');
  assert.ok(read.candidate.startsWith('行'), `应由自适应行定位命中，实际 ${read.candidate}`);
});

test('readChampChampionName：名字带下方有高光条 → 旧单裁剪拒绝、候选找回', () => {
  const bmp = renderCard({ bar: { gap: 18, height: 14 } });
  const old = scanChampChampionName(bmp, CARD, LIBRARY, OLD_SINGLE_CROP);
  assert.equal(old.read, null, '包围盒被高光条污染时旧单裁剪必须拒绝');

  const read = readChampChampionName(bmp, CARD, LIBRARY);
  assert.ok(read, '多候选应该绕开污染');
  assert.equal(read.name, '甲');
  assert.notEqual(read.candidate, 'base');
});

test('readChampChampionName：region 映射窗口归一化 → 整幅位图（漏映射认不出）', () => {
  const bmpW = 2000;
  const bmpH = 1500;
  const region: Rect = { x: 0.45, y: 0.3, w: 0.5, h: 0.65 };
  const pattern = PATTERNS[0]!;
  const scale = 2;
  const tw = pattern.width * scale;
  const th = pattern.height * scale;
  const data = new Uint8ClampedArray(bmpW * bmpH * 4);
  for (let i = 3; i < data.length; i += 4) data[i] = 255;
  const cardX = (region.x + CARD.x * region.w) * bmpW;
  const cardY = (region.y + CARD.y * region.h) * bmpH;
  const cardW = CARD.w * region.w * bmpW;
  const cardH = CARD.h * region.h * bmpH;
  const tx = Math.round(cardX + (cardW - tw) / 2);
  const ty = Math.round(cardY + cardH * NAME_STRIP.yCenter - th / 2);
  const put = (x: number, y: number): void => {
    if (x < 0 || y < 0 || x >= bmpW || y >= bmpH) return;
    const i = (y * bmpW + x) * 4;
    data[i] = 245;
    data[i + 1] = 245;
    data[i + 2] = 245;
    data[i + 3] = 255;
  };
  for (let y = 0; y < pattern.height; y++) {
    for (let x = 0; x < pattern.width; x++) {
      if (!pattern.bits[y * pattern.width + x]) continue;
      for (let dy = 0; dy < scale; dy++) {
        for (let dx = 0; dx < scale; dx++) put(tx + x * scale + dx, ty + y * scale + dy);
      }
    }
  }
  const bmp: Bitmap = { width: bmpW, height: bmpH, data };

  // 卡片矩形是**窗口归一化**；显示器快照必须先经 region 映射（旧 diag 脚本漏了这一步）
  assert.equal(readChampChampionName(bmp, CARD, LIBRARY), null);
  const mapped = readChampChampionName(bmp, CARD, LIBRARY, { region });
  assert.ok(mapped, 'region 映射后应该命中');
  assert.equal(mapped.name, '甲');
});

test('scanChampChampionName：拒绝原因保持旧诊断措辞（无文字 / 分数不够）', () => {
  const black: Bitmap = {
    width: 600,
    height: 400,
    data: new Uint8ClampedArray(600 * 400 * 4).fill(0),
  };
  const none = scanChampChampionName(black, CARD, LIBRARY);
  assert.equal(none.read, null);
  assert.equal(none.baseInk, 0);
  assert.equal(none.reason, '无文字');

  // 0.054 卡高的偏移：基础裁剪还能切到一部分文字（墨迹 >5%），
  // 但字形已被压扁 → 分数不够（这正是 p1.log 里 `墨迹30%~58%` 那些拒绝）
  const shifted = scanChampChampionName(
    renderCard({ yCenter: NAME_STRIP.yCenter + 0.054 }),
    CARD,
    LIBRARY,
    OLD_SINGLE_CROP,
  );
  assert.equal(shifted.read, null);
  assert.match(shifted.reason, /^分数不够\(墨迹\d+%\)$/);
});

test('readChampChampionName：顶行墨迹很密的名字仍能认出（判据不依赖边缘稀疏）', () => {
  const library: readonly NameFingerprint[] = [
    {
      championId: 9,
      name: '丁',
      width: DENSE_PATTERN.width,
      height: DENSE_PATTERN.height,
      bits: DENSE_PATTERN.bits,
    },
  ];
  const read = readChampChampionName(renderCard({ pattern: DENSE_PATTERN }), CARD, library);
  assert.ok(read, '顶行墨迹密（如"不灭狂雷"）不是噪声，必须仍能识别');
  assert.equal(read.name, '丁');
});

test('readChampChampionName：居中亮色块（列投影只有 1 段）返回 null', () => {
  const w = 600;
  const h = 400;
  const data = new Uint8ClampedArray(w * h * 4);
  for (let i = 3; i < data.length; i += 4) data[i] = 255;
  const strip = champNameStripRect(CARD);
  const x0 = Math.round((strip.x + strip.w * 0.2) * w);
  const x1 = Math.round((strip.x + strip.w * 0.8) * w);
  const y0 = Math.round((strip.y + strip.h * 0.2) * h);
  const y1 = Math.round((strip.y + strip.h * 0.8) * h);
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const i = (y * w + x) * 4;
      data[i] = 245;
      data[i + 1] = 245;
      data[i + 2] = 245;
    }
  }
  const bmp: Bitmap = { width: w, height: h, data };
  assert.equal(readChampChampionName(bmp, CARD, LIBRARY), null);
});

test('readChampChampionName：空指纹库返回 null', () => {
  assert.equal(readChampChampionName(renderCard(), CARD, []), null);
  assert.equal(scanChampChampionName(renderCard(), CARD, []).reason, '名字库为空');
});

/* ------------------------------------------------------------------ */
/* 多候选**不引入**假阳性（宁漏勿错）                                   */
/* ------------------------------------------------------------------ */

test('readChampChampionName：全黑/全白位图返回 null', () => {
  const card: Rect = { x: 0.25, y: 0.2, w: 0.3, h: 0.5 };
  const black: Bitmap = {
    width: 600,
    height: 400,
    data: new Uint8ClampedArray(600 * 400 * 4).fill(0),
  };
  const white: Bitmap = {
    width: 600,
    height: 400,
    data: new Uint8ClampedArray(600 * 400 * 4).fill(255),
  };
  assert.equal(readChampChampionName(black, card, LIBRARY), null);
  assert.equal(readChampChampionName(white, card, LIBRARY), null);
});

test('readChampChampionName：纯噪声位图返回 null（多候选不放宽判据）', () => {
  const card: Rect = { x: 0.25, y: 0.2, w: 0.3, h: 0.5 };
  const w = 600;
  const h = 400;
  for (let seed = 1; seed <= 12; seed++) {
    const rnd = lcg(seed * 7919);
    const data = new Uint8ClampedArray(w * h * 4);
    for (let i = 0; i < w * h; i++) {
      const v = Math.floor(rnd() * 256);
      data[i * 4] = v;
      data[i * 4 + 1] = v;
      data[i * 4 + 2] = v;
      data[i * 4 + 3] = 255;
    }
    const bmp: Bitmap = { width: w, height: h, data };
    assert.equal(
      readChampChampionName(bmp, card, LIBRARY),
      null,
      `噪声 seed=${seed} 不应命中任何英雄名`,
    );
  }
});

test('pickBestChampNameHit：不同英雄分数接近时拒绝（跨候选歧义）', () => {
  const read = (name: string, score: number): ChampNameRead => ({
    championId: name === '甲' ? 1 : 2,
    name,
    score,
    margin: 0.2,
    candidate: name === '甲' ? 'base' : '行0@0.9',
    ink: 0.5,
  });
  assert.equal(pickBestChampNameHit([]), null);
  assert.equal(pickBestChampNameHit([read('甲', 0.5), read('乙', 0.49)]), null);
  assert.equal(pickBestChampNameHit([read('甲', 0.6), read('乙', 0.5)])?.name, '甲');
});

test('pickBestChampNameHit：同名多候选合并，不互相压低分差', () => {
  const a: ChampNameRead = {
    championId: 1,
    name: '甲',
    score: 0.62,
    margin: 0.05,
    candidate: 'base',
    ink: 0.5,
  };
  // 同一个英雄的 60000+ 变体 ID（同名）
  const variant: ChampNameRead = { ...a, championId: 60001, score: 0.61, candidate: '行0@0.84' };
  const best = pickBestChampNameHit([a, variant]);
  assert.equal(best?.score, 0.62);
  assert.equal(best?.candidate, 'base');
});
