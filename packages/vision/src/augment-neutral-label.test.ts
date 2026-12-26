/**
 * “已识别海克斯但当前英雄暂无官方档位”的中性徽标测试（2026-12-26）
 *
 * 锁住：
 *   1. 只有“已识别常规海克斯 + 官方强度表为空/未收录 + 名字非空 + 坐标可用”才画中性徽标；
 *      认不准 / 英雄未知 / 缺坐标仍按原原因不画，旧的 withhold 含义不变；
 *   2. 文案只有「已识别海克斯」+ 暂无官方评级/未收录：无 S/A/B/C、无百分比、无选取率、无档位字段；
 *   3. 属性锻造器不进入中性徽标，且它自己的旧单测仍全绿（见 stat-anvil.test.ts）；
 *   4. 几何复用底部空白区（不遮效果文字/倒计时），两种副文案都放得下；
 *   5. 屏幕换算带 `style:'neutral-hex'`，渲染计划不产生 tier，提示框含识别名与原因。
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  AUGMENT_NEUTRAL_LABEL_COLOR,
  AUGMENT_NEUTRAL_LABEL_SUBTEXTS,
  AUGMENT_NEUTRAL_LABEL_TEXT,
  AUGMENT_NEUTRAL_LABEL_ZONE,
  AUGMENT_NEUTRAL_REASONS,
  neutralHexLabelTip,
  neutralHexLabels,
  resolveAugmentLabel,
  toScreenNeutralHexLabels,
  type AugmentLabelDecisionInput,
  type AugmentNeutralReason,
} from './augment-neutral-label.ts';
import { augmentWithholdReason } from './augment-withhold-reason.ts';
import { AUGMENT_TIER_COLORS, AUGMENT_TIER_UNKNOWN_COLOR } from './augment-tier-label.ts';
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

const BASE: AugmentLabelDecisionInput = {
  augmentId: 1001,
  name: '测试海克斯',
  championKnown: true,
  tierTableSize: 10,
  tier: 'S',
  frameSize: { width: 3440, height: 1440 },
  geometryReady: true,
};

function assertNoUnsupportedBadgeCopy(text: string): void {
  assert.doesNotMatch(text, /[SABC][\s·:：]?/i, `不应出现档位字母：${text}`);
  assert.doesNotMatch(text, /[%％]/, `不应出现百分比：${text}`);
  assert.doesNotMatch(text, /选取率\s*\d/, `不应出现选取率数值：${text}`);
}

test('resolveAugmentLabel：已识别但表为空/未收录 → 中性；认不准/英雄未知/缺坐标仍不画', () => {
  // 正常有档位：行为与旧逻辑完全一致（无中性）。
  assert.deepEqual(resolveAugmentLabel(BASE), { withholdReason: null, neutralReason: null });

  // 官方表为空：带名字的已识别海克斯 → 画中性徽标（withholdReason 必须为 null）。
  assert.deepEqual(
    resolveAugmentLabel({ ...BASE, tierTableSize: 0, tier: null }),
    { withholdReason: null, neutralReason: 'tier-table-empty' },
  );
  // 有表、但未收录这颗：同样画中性徽标。
  assert.deepEqual(
    resolveAugmentLabel({ ...BASE, tier: null }),
    { withholdReason: null, neutralReason: 'augment-not-in-table' },
  );

  // 旧的 `augmentWithholdReason()` 语义保持不变（不偷改原因码含义）。
  assert.equal(augmentWithholdReason({ ...BASE, tierTableSize: 0, tier: null }), 'tier-table-empty');
  assert.equal(augmentWithholdReason({ ...BASE, tier: null }), 'augment-not-in-table');

  // 认不准：即使名字字段还残留内容、表为空，也不允许画中性标签。
  assert.deepEqual(
    resolveAugmentLabel({ ...BASE, augmentId: null, tierTableSize: 0, tier: null }),
    { withholdReason: 'card-unrecognized', neutralReason: null },
  );
  // 英雄未知：仍按原行为不画（不因“表为空”而启用中性）。
  assert.deepEqual(
    resolveAugmentLabel({ ...BASE, championKnown: false, tierTableSize: 0, tier: null }),
    { withholdReason: 'champion-unknown', neutralReason: null },
  );
  // 已识别常规海克斯，但名字为空/全空白：不是“已识别海克斯”，旧原因保留、不画。
  for (const name of [null, undefined, '', '   ']) {
    assert.deepEqual(
      resolveAugmentLabel({ ...BASE, name, tier: null }),
      { withholdReason: 'augment-not-in-table', neutralReason: null },
    );
  }
  // 坐标不可用：即使其他条件都满足，也不能声称“画了”（withholdReason 非 null）。
  assert.deepEqual(
    resolveAugmentLabel({ ...BASE, tierTableSize: 0, tier: null, frameSize: null }),
    { withholdReason: 'coordinates-unavailable', neutralReason: null },
  );
  assert.deepEqual(
    resolveAugmentLabel({ ...BASE, tier: null, geometryReady: false }),
    { withholdReason: 'coordinates-unavailable', neutralReason: null },
  );
  assert.deepEqual(
    resolveAugmentLabel({ ...BASE, tier: null, frameSize: { width: 0, height: 1440 } }),
    { withholdReason: 'coordinates-unavailable', neutralReason: null },
  );

  // 属性锻造器不属于“常规海克斯中性标签”，保持它自己的旧路径。
  assert.deepEqual(
    resolveAugmentLabel({
      ...BASE,
      augmentId: null,
      kind: 'stat-anvil',
      name: '属性锻造器',
      tierTableSize: 0,
      tier: null,
    }),
    { withholdReason: null, neutralReason: null },
  );
  assert.deepEqual(
    resolveAugmentLabel({
      ...BASE,
      augmentId: null,
      kind: 'stat-anvil',
      name: '属性锻造器',
      tierTableSize: 0,
      tier: null,
      frameSize: null,
    }),
    { withholdReason: 'coordinates-unavailable', neutralReason: null },
  );
});

test('neutralHexLabels：只挑“已识别常规海克斯”的中性原因；锻造器/认不准/空名字均跳过', () => {
  const cards = [
    { rect: REAL_CARD, augmentId: 1001, name: '有档位' }, // reasons[0] = null
    { rect: REAL_CARD, augmentId: 1002, name: '未收录' },
    { rect: REAL_CARD, augmentId: 1003, name: '空表' },
    { rect: REAL_CARD, augmentId: null, kind: 'stat-anvil' as const, name: '属性锻造器' },
    { rect: REAL_CARD, augmentId: null, name: '认不准' },
    { rect: REAL_CARD, augmentId: 1004, name: '   ' },
  ];
  const reasons: (AugmentNeutralReason | null)[] = [
    null,
    'augment-not-in-table',
    'tier-table-empty',
    'augment-not-in-table',
    'augment-not-in-table',
    'augment-not-in-table',
  ];
  const labels = neutralHexLabels(cards, reasons);
  assert.equal(labels.length, 2);
  assert.deepEqual(labels.map((l) => l.cardIndex), [1, 2]);
  assert.equal(labels[0]!.name, '未收录');
  assert.equal(labels[0]!.augmentId, 1002);
  assert.equal(labels[0]!.reason, 'augment-not-in-table');
  assert.equal(labels[0]!.text, AUGMENT_NEUTRAL_LABEL_TEXT);
  assert.equal(labels[0]!.subText, AUGMENT_NEUTRAL_LABEL_SUBTEXTS['augment-not-in-table']);
  assert.equal(labels[1]!.subText, AUGMENT_NEUTRAL_LABEL_SUBTEXTS['tier-table-empty']);
  assert.notDeepEqual(
    AUGMENT_NEUTRAL_LABEL_SUBTEXTS['augment-not-in-table'],
    AUGMENT_NEUTRAL_LABEL_SUBTEXTS['tier-table-empty'],
  );

  for (const label of labels) {
    assert.equal(label.color, AUGMENT_NEUTRAL_LABEL_COLOR);
    // 中性灰蓝，不是任何 S/A/B 档位色；与“未知档位灰”同色。
    assert.equal(label.color, AUGMENT_TIER_UNKNOWN_COLOR);
    for (const tierColor of Object.values(AUGMENT_TIER_COLORS)) {
      assert.notEqual(label.color, tierColor);
    }
    // 没有档位/选取率字段（哪怕误传了每卡 tier 表也拿不到）。
    assert.equal('tier' in label, false);
    assert.equal('pickRate' in label, false);
    assertNoUnsupportedBadgeCopy(`${label.text} ${label.subText}`);
  }

  // 没有原因 => 一张都不画；默认第二参数也不报错。
  assert.deepEqual(neutralHexLabels(cards), []);
  assert.deepEqual(
    neutralHexLabels(
      [{ rect: REAL_CARD, augmentId: null, kind: 'stat-anvil' as const, name: '属性锻造器' }],
      ['tier-table-empty'],
    ),
    [],
  );
  // 空名字即使被标了 neutral reason 也不画（不能给不出识别名的卡画“已识别”）。
  assert.deepEqual(
    neutralHexLabels([{ rect: REAL_CARD, augmentId: 1005, name: '' }], ['tier-table-empty']),
    [],
  );
});

test('中性徽标在卡内底部：不进效果文字区（y<0.6h）、不越过卡底；两种副文案都不截断', () => {
  for (const reason of AUGMENT_NEUTRAL_REASONS) {
    const labels = neutralHexLabels([{ rect: REAL_CARD, augmentId: 1002, name: '测试' }], [reason]);
    const label = labels[0]!;
    assert.ok(label.rect.x >= REAL_CARD.x);
    assert.ok(label.rect.x + label.rect.w <= REAL_CARD.x + REAL_CARD.w + 1e-9);
    assert.ok(label.rect.y >= REAL_CARD.y + REAL_CARD.h * 0.6);
    assert.ok(label.rect.y + label.rect.h <= REAL_CARD.y + REAL_CARD.h + 1e-9);
    assert.ok(
      Math.abs(label.rect.y - (REAL_CARD.y + REAL_CARD.h * AUGMENT_NEUTRAL_LABEL_ZONE.y)) < 1e-9,
    );

    const screen = toScreenNeutralHexLabels([label], GEO)[0]!;
    const plan = labelBoxPlan(
      { x: screen.x, y: screen.y, w: screen.w, h: screen.h },
      { style: 'neutral-hex', color: screen.color, hasData: false, text: screen.text },
    );
    assert.equal(plan.style, 'neutral-hex');
    assert.equal(plan.tier, null);
    assert.equal(plan.boxVisible, true);
    assert.equal(plan.compact, false);
    assert.ok(plan.fontSize >= 12);
    // 主文案 6 个字（按“已识别海克斯”实际长度）在框内宽内。
    const mainChars = [...screen.text].length;
    assert.equal(mainChars, 6);
    assert.ok(
      plan.fontSize * mainChars <= screen.w - screen.h * 0.2 + 0.01,
      '主文案宽度应不大于框内宽',
    );

    const subChars = [...screen.subText].length;
    const subSize = Math.max(12, Math.round(plan.fontSize * 0.58));
    assert.ok(
      subSize * subChars <= plan.subMaxWidth + 0.01,
      `副文案 ${subChars} 字应放得下：${screen.subText}`,
    );
    // 两行垂直都落在框内（与 stat-anvil 的同一套几何公式）。
    assert.ok(plan.textY - plan.fontSize / 2 >= screen.y - 0.01);
    assert.ok(plan.subY + subSize / 2 <= screen.y + screen.h + 0.01);
    assert.ok(plan.subMaxWidth > 0 && plan.subMaxWidth <= plan.w);
  }
});

test('屏幕换算带 style=neutral-hex，保留识别名/原因；不携带 tier/pickRate', () => {
  const label = neutralHexLabels(
    [{ rect: REAL_CARD, augmentId: 1002, name: '暗影疾奔' }],
    ['augment-not-in-table'],
  )[0]!;
  const s = toScreenNeutralHexLabels([label], GEO)[0]!;
  assert.equal(s.style, 'neutral-hex');
  assert.equal(s.cardIndex, 0);
  assert.equal(s.augmentId, 1002);
  assert.equal(s.name, '暗影疾奔');
  assert.equal(s.reason, 'augment-not-in-table');
  assert.equal(s.text, AUGMENT_NEUTRAL_LABEL_TEXT);
  assert.equal(s.subText, AUGMENT_NEUTRAL_LABEL_SUBTEXTS['augment-not-in-table']);
  assert.equal(s.color, AUGMENT_NEUTRAL_LABEL_COLOR);
  assert.ok(Math.abs(s.x - label.rect.x * GEO.windowWidth) < 1e-9);
  assert.ok(Math.abs(s.y - label.rect.y * GEO.windowHeight) < 1e-9);
  assert.ok(Math.abs(s.w - label.rect.w * GEO.windowWidth) < 1e-9);
  assert.ok(Math.abs(s.h - label.rect.h * GEO.windowHeight) < 1e-9);
  assert.equal('tier' in s, false);
  assert.equal('pickRate' in s, false);
  assert.equal('fontScale' in s, false);
});

test('悬停提示：识别名 + 官方表原因 + 不显示评级 + 识别自屏幕；无档位/数字/百分比', () => {
  for (const reason of AUGMENT_NEUTRAL_REASONS) {
    const tip = neutralHexLabelTip({ name: '暗影疾奔', reason });
    assert.match(tip.tipTitle, /已识别海克斯/);
    assert.match(tip.tipTitle, /暗影疾奔/);
    const all = `${tip.tipTitle} ${tip.tip.join(' ')}`;
    assert.match(all, /识别名：暗影疾奔/);
    assert.match(all, /官方强度表/);
    assert.match(all, /不显示评级/);
    assert.match(all, /识别自屏幕/);
    assert.doesNotMatch(all, /[%％]/);
    assert.doesNotMatch(all, /\d/);
    assert.doesNotMatch(all, /\b(?:S|A|B|C)\b/);
    assert.deepEqual(Object.keys(tip).sort(), ['tip', 'tipTitle']);
  }
  const notIn = neutralHexLabelTip({ name: '暗影疾奔', reason: 'augment-not-in-table' });
  assert.match(notIn.tip.join(' '), /未收录/);
  const emptyTable = neutralHexLabelTip({ name: '暗影疾奔', reason: 'tier-table-empty' });
  assert.match(emptyTable.tip.join(' '), /暂无官方强度表/);
  assert.notDeepEqual(notIn.tip, emptyTable.tip);
});

test('中性 style 的 labelBoxPlan 与 stat-anvil 旧公式逐项一致（不改旧中性徽标排版）', () => {
  const screen = toScreenNeutralHexLabels(
    neutralHexLabels([{ rect: REAL_CARD, augmentId: 1002, name: '测试' }], ['tier-table-empty']),
    GEO,
  )[0]!;
  const neutral = labelBoxPlan(
    { x: screen.x, y: screen.y, w: screen.w, h: screen.h },
    { style: 'neutral-hex', color: screen.color, hasData: false, text: screen.text },
  );

  // stat-anvil 旧样式仍能生成同样的框（同样 6 个字的主文案时，字号/两行位置一致）。
  const prior = labelBoxPlan(
    { x: screen.x, y: screen.y, w: screen.w, h: screen.h },
    { style: 'stat-anvil', color: screen.color, hasData: false, text: '属性锻造器！' },
  );
  assert.equal(prior.style, 'stat-anvil');
  assert.equal(prior.boxVisible, true);
  assert.equal(prior.tier, null);
  assert.equal(neutral.fontSize, prior.fontSize);
  assert.equal(neutral.textY, prior.textY);
  assert.equal(neutral.subY, prior.subY);
  assert.equal(neutral.subMaxWidth, prior.subMaxWidth);
  assert.equal(neutral.subColor, prior.subColor);
  assert.equal(neutral.accentColor, prior.accentColor);
});
