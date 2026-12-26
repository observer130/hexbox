/**
 * 属性锻造器中性徽标测试（2026-12-26）
 *
 * 锁住：
 *   1. 实拍白名单 9 个名字是唯一入口（`isStatAnvilName`），别的名字不算；
 *   2. 只有 `kind === 'stat-anvil'` 的卡才有中性徽标 —— 认不准的 / 普通海克斯都不画；
 *   3. 文案只有「属性锻造器」+「非海克斯」：没有档位字母、没有选取率/百分比；
 *   4. 中性徽标不接收强度表，也不走 `augmentTierLabels()`（互不影响）；
 *   5. 几何在卡内底部（效果文字 ~0.57h 止，倒计时在卡外），按框宽自适应字号不截断；
 *   6. 屏幕换算复用 `normalizedRectToScreen`，带 `style:'stat-anvil'`；
 *   7. withholdReason 对已认出的锻造器放行，缺坐标仍拦。
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  STAT_ANVIL_KIND,
  STAT_ANVIL_LEXICON_NAMES,
  STAT_ANVIL_NAMES,
  isStatAnvilName,
} from './stat-anvil.ts';
import {
  STAT_ANVIL_LABEL_COLOR,
  STAT_ANVIL_LABEL_SUBTEXT,
  STAT_ANVIL_LABEL_TEXT,
  STAT_ANVIL_LABEL_ZONE,
  STAT_ANVIL_TIP_LINES,
  STAT_ANVIL_TIP_TITLE,
  statAnvilLabelTip,
  statAnvilLabels,
  toScreenStatAnvilLabels,
} from './stat-anvil-label.ts';
import { augmentWithholdReason, type AugmentWithholdInput } from './augment-withhold-reason.ts';
import { augmentTierLabels } from './augment-tier-label.ts';
import { mergeRefreshedCards } from './augment-reroll.ts';
import { labelBoxPlan } from './label-draw.ts';
import type { CaptureGeometry, Rect } from './types.ts';

/** 真机 20261128-210207 的 1070s 面板首张卡（3440×1440 归一化）。 */
const REAL_CARD: Rect = {
  x: 0.2953175,
  y: 0.18962105,
  w: 0.12443764,
  h: 0.46338947,
};

const GEO: CaptureGeometry = {
  captureWidth: 3440,
  captureHeight: 1440,
  windowX: 0,
  windowY: 0,
  windowWidth: 1720,
  windowHeight: 720,
};

test('白名单 = 实拍 9 名，只有这些名字能进入 stat-anvil 词表', () => {
  assert.deepEqual(new Set(STAT_ANVIL_NAMES), new Set([
    '力量碎片',
    '生命值碎片',
    '攻击力碎片',
    '攻击速度碎片',
    '暴击碎片',
    '护甲碎片',
    '穿甲碎片',
    '迅捷碎片',
    '坚不可摧碎片',
  ]));
  assert.equal(new Set(STAT_ANVIL_NAMES).size, 9);
  assert.equal((STAT_ANVIL_NAMES as readonly string[]).includes('属性锻造器'), false);
  assert.equal(isStatAnvilName('迅捷碎片'), true);
  assert.equal(isStatAnvilName('穿甲碎片'), true);
  // 近似写法、带空白、完整强敌名字都不能"模糊命中"。
  assert.equal(isStatAnvilName('迅捷'), false);
  assert.equal(isStatAnvilName('迅捷碎片 '), false);
  assert.equal(isStatAnvilName('属性锻造器'), false);
  assert.equal(isStatAnvilName('属性碎片'), false);
  assert.equal(isStatAnvilName(''), false);
  assert.equal(isStatAnvilName(null), false);
  assert.equal(isStatAnvilName(7), false);
  assert.equal(STAT_ANVIL_LEXICON_NAMES.length, 9);
  for (const item of STAT_ANVIL_LEXICON_NAMES) {
    assert.equal(item.augmentId, null);
    assert.equal(item.kind, STAT_ANVIL_KIND);
    assert.equal(isStatAnvilName(item.name), true);
  }
});

test('只有 kind=stat-anvil 的卡才有徽标：混合批次只挑出锻造器并保留下标', () => {
  const cards = [
    { rect: REAL_CARD, augmentId: 1136 }, // 普通海克斯：没有 kind
    { rect: { ...REAL_CARD, x: 0.44 }, augmentId: null, kind: 'stat-anvil' as const },
    { rect: { ...REAL_CARD, x: 0.58 }, augmentId: null }, // 认不准：没有 kind
  ];
  const labels = statAnvilLabels(cards);
  assert.equal(labels.length, 1);
  const label = labels[0]!;
  assert.equal(label.cardIndex, 1);
  assert.equal(label.kind, 'stat-anvil');
  assert.equal(label.text, STAT_ANVIL_LABEL_TEXT);
  assert.equal(label.subText, STAT_ANVIL_LABEL_SUBTEXT);
  assert.equal(label.color, STAT_ANVIL_LABEL_COLOR);
  // 没有档位/选取率字段，也没有 augId 进入任何强度表。
  assert.equal('tier' in label, false);
  assert.equal('pickRate' in label, false);
  assert.equal('augmentId' in label, false);
  assert.deepEqual(statAnvilLabels([]), []);
  assert.deepEqual(
    statAnvilLabels([{ rect: REAL_CARD, augmentId: 1136 }]),
    [],
  );
});

test('中性徽标不进 augmentTierLabels（两套输出互不污染）', () => {
  const tiers = new Map<number, string>([[1136, 'S']]);
  // 即使误把锻造器卡（augmentId:null）塞给 tier 表，也不会凭空出 S/A/B。
  assert.deepEqual(
    augmentTierLabels(
      [{ rect: REAL_CARD, augmentId: null, kind: 'stat-anvil' }],
      tiers,
    ),
    [],
  );
  const labels = statAnvilLabels([{ rect: REAL_CARD, kind: 'stat-anvil' }]);
  assert.equal(labels.length, 1);
  assert.equal(labels[0]!.text, '属性锻造器');
});

test('徽标在卡内底部：不进效果文字区（y<0.6h），也不越过卡底', () => {
  const label = statAnvilLabels([{ rect: REAL_CARD, kind: 'stat-anvil' }])[0]!;
  assert.ok(label.rect.x >= REAL_CARD.x);
  assert.ok(label.rect.x + label.rect.w <= REAL_CARD.x + REAL_CARD.w + 1e-9);
  assert.ok(label.rect.y >= REAL_CARD.y + REAL_CARD.h * 0.6);
  assert.ok(label.rect.y + label.rect.h <= REAL_CARD.y + REAL_CARD.h + 1e-9);
  // 露出 STAT_ANVIL_LABEL_ZONE 的几何：起点 0.74h、高 0.19h
  assert.ok(Math.abs(label.rect.y - (REAL_CARD.y + REAL_CARD.h * STAT_ANVIL_LABEL_ZONE.y)) < 1e-9);
});

test('两行都画得下：字号按框宽自适应，文本块完全落在框内', () => {
  const label = statAnvilLabels([{ rect: REAL_CARD, kind: 'stat-anvil' }])[0]!;
  const screen = toScreenStatAnvilLabels([label], GEO)[0]!;
  const plan = labelBoxPlan(
    { x: screen.x, y: screen.y, w: screen.w, h: screen.h },
    { style: 'stat-anvil', color: screen.color, hasData: false, text: screen.text },
  );
  assert.equal(plan.style, 'stat-anvil');
  assert.equal(plan.tier, null);
  assert.equal(plan.boxVisible, true);
  assert.ok(plan.fontSize >= 12);
  assert.ok(plan.fontSize * 5 <= screen.w - screen.h * 0.2 + 0.01, '五字宽度应不大于框内宽');
  assert.ok(plan.textY - plan.fontSize / 2 >= screen.y - 0.01);
  assert.ok(plan.subY + plan.fontSize * 0.58 / 2 <= screen.y + screen.h + 0.01);
  assert.ok(plan.subMaxWidth > 0 && plan.subMaxWidth <= screen.w);
});

test('屏幕换算复用 normalizedRectToScreen，带 style=stat-anvil', () => {
  const label = statAnvilLabels([{ rect: REAL_CARD, kind: 'stat-anvil' }])[0]!;
  const s = toScreenStatAnvilLabels([label], GEO)[0]!;
  assert.equal(s.style, 'stat-anvil');
  assert.equal(s.kind, 'stat-anvil');
  assert.equal(s.cardIndex, 0);
  assert.equal(s.text, STAT_ANVIL_LABEL_TEXT);
  assert.equal(s.subText, STAT_ANVIL_LABEL_SUBTEXT);
  assert.ok(Math.abs(s.x - label.rect.x * GEO.windowWidth) < 1e-9);
  assert.ok(Math.abs(s.w - label.rect.w * GEO.windowWidth) < 1e-9);
  assert.ok(Math.abs(s.h - label.rect.h * GEO.windowHeight) < 1e-9);
});

test('悬停提示：独立文案、点明无官方数据、无百分比/日期', () => {
  const tip = statAnvilLabelTip();
  assert.equal(tip.tipTitle, STAT_ANVIL_TIP_TITLE);
  assert.deepEqual([...tip.tip], [...STAT_ANVIL_TIP_LINES]);
  const all = `${tip.tipTitle} ${tip.tip.join(' ')}`;
  assert.match(all, /非海克斯/);
  assert.match(all, /无官方强度\/选取率数据/);
  assert.match(all, /识别自屏幕/);
  assert.doesNotMatch(all, /[%％]/);
  assert.doesNotMatch(all, /\d/);
  assert.doesNotMatch(tip.tipTitle, /[SABC][\s·]/);
});

test('withholdReason：认出的锻造器放行；缺坐标仍拦；未认出的旧行为不变', () => {
  const ok: AugmentWithholdInput = {
    augmentId: 42,
    championKnown: true,
    tierTableSize: 10,
    tier: 'S',
    frameSize: { width: 3440, height: 1440 },
    geometryReady: true,
  };
  assert.equal(augmentWithholdReason({ ...ok, augmentId: null, kind: 'stat-anvil' }), null);
  assert.equal(
    augmentWithholdReason({ ...ok, augmentId: null, kind: 'stat-anvil', frameSize: null }),
    'coordinates-unavailable',
  );
  assert.equal(
    augmentWithholdReason({ ...ok, augmentId: null, kind: 'stat-anvil', geometryReady: false }),
    'coordinates-unavailable',
  );
  // 没有 kind 的 null 仍是认不准（不能因为加了锻造器分支就放行落选卡）。
  assert.equal(augmentWithholdReason({ ...ok, augmentId: null }), 'card-unrecognized');
});

test('reroll 重认：fresh 锻造器保留 kind；fresh=null 时连 kind 一起清掉（不残留旧徽标）', () => {
  const prev = [
    { rect: REAL_CARD, augmentId: null, kind: 'stat-anvil' as const, name: '迅捷碎片' },
    { rect: REAL_CARD, augmentId: 1001, name: 'S 档' },
  ];
  const next = mergeRefreshedCards(prev, [0], [
    { rect: REAL_CARD, augmentId: null, kind: 'stat-anvil' as const, name: '穿甲碎片' },
  ]);
  assert.equal(next[0]!.kind, 'stat-anvil');
  assert.equal(next[0]!.name, '穿甲碎片');
  assert.equal(next[1]!.augmentId, 1001);

  const unrecognized = mergeRefreshedCards(prev, [0], [null]);
  assert.equal(unrecognized[0]!.augmentId, null);
  assert.equal(unrecognized[0]!.kind, undefined, '认不出时不许留旧 kind');
  assert.equal(unrecognized[0]!.name, null);
  assert.deepEqual(statAnvilLabels(unrecognized), [], 'kind 清掉后就不能再出「属性锻造器」');
});
