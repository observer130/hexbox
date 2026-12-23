/**
 * 逐卡「不画」原因码测试
 *
 * 锁三件事：
 *   1. 五个原因码各有一个真实输入组合可达（没有摆设的分类）；
 *   2. 判定顺序 = 控制器短路顺序（互斥，先命中先返回）；
 *   3. 只有全部通过才返回 `null`（= 真的推送）。
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  AUGMENT_WITHHOLD_REASONS,
  AUGMENT_WITHHOLD_REASON_LABELS,
  augmentWithholdReason,
  augmentWithholdReasonLabel,
  type AugmentWithholdInput,
} from './augment-withhold-reason.ts';

const OK: AugmentWithholdInput = {
  augmentId: 42,
  championKnown: true,
  tierTableSize: 10,
  tier: 'S',
  frameSize: { width: 1920, height: 1080 },
  geometryReady: true,
};

test('全部条件满足 → null（真的会推送）', () => {
  assert.equal(augmentWithholdReason(OK), null);
});

test('五个原因码逐一可达，且各对应一个真实输入组合', () => {
  assert.equal(augmentWithholdReason({ ...OK, augmentId: null }), 'card-unrecognized');
  assert.equal(augmentWithholdReason({ ...OK, championKnown: false }), 'champion-unknown');
  assert.equal(augmentWithholdReason({ ...OK, tierTableSize: 0, tier: null }), 'tier-table-empty');
  assert.equal(augmentWithholdReason({ ...OK, tier: null }), 'augment-not-in-table');
  assert.equal(augmentWithholdReason({ ...OK, frameSize: null }), 'coordinates-unavailable');

  const seen = new Set(
    [
      { ...OK, augmentId: null },
      { ...OK, championKnown: false },
      { ...OK, tierTableSize: 0, tier: null },
      { ...OK, tier: null },
      { ...OK, frameSize: null },
    ].map((input) => augmentWithholdReason(input)),
  );
  assert.deepEqual([...seen].sort(), [...AUGMENT_WITHHOLD_REASONS].sort());
});

test('优先级：前四种"没有可画内容"压过"算不出坐标"', () => {
  // 认不准 + 没英雄 + 没强度表 + 没帧尺寸 + 没几何 → 只能报最上游的认不准
  assert.equal(
    augmentWithholdReason({
      augmentId: null,
      championKnown: false,
      tierTableSize: 0,
      tier: null,
      frameSize: null,
      geometryReady: false,
    }),
    'card-unrecognized',
  );
  // 认出了卡但没认出英雄 → champion-unknown（哪怕后面全缺）
  assert.equal(
    augmentWithholdReason({
      augmentId: 7,
      championKnown: false,
      tierTableSize: 0,
      tier: null,
      frameSize: null,
      geometryReady: false,
    }),
    'champion-unknown',
  );
  // 英雄认出了但强度表为空 → tier-table-empty，不再误报成"该英雄未收录这颗海克斯"
  assert.equal(
    augmentWithholdReason({
      augmentId: 7,
      championKnown: true,
      tierTableSize: 0,
      tier: null,
      frameSize: null,
      geometryReady: false,
    }),
    'tier-table-empty',
  );
  // 强度表非空但查不到这颗 → augment-not-in-table，压过坐标缺失
  assert.equal(
    augmentWithholdReason({
      augmentId: 7,
      championKnown: true,
      tierTableSize: 3,
      tier: null,
      frameSize: null,
      geometryReady: false,
    }),
    'augment-not-in-table',
  );
  // 档位查到了，只缺坐标 → coordinates-unavailable（压不过前四种）
  assert.equal(
    augmentWithholdReason({
      augmentId: 7,
      championKnown: true,
      tierTableSize: 3,
      tier: 'A',
      frameSize: null,
      geometryReady: false,
    }),
    'coordinates-unavailable',
  );
});

test('坐标类原因：帧尺寸缺失或几何未就绪归同一码；缺一不可', () => {
  // 帧尺寸无效（null / 宽 0 / 高 0 / 负数 / NaN）→ coordinates-unavailable
  for (const frameSize of [
    null,
    { width: 0, height: 1080 },
    { width: 1920, height: 0 },
    { width: -1, height: 1080 },
    { width: 1920, height: Number.NaN },
  ]) {
    assert.equal(augmentWithholdReason({ ...OK, frameSize }), 'coordinates-unavailable');
  }
  // 几何未就绪（控制器正常路径不可达，纯函数防御性归到同一码）
  assert.equal(
    augmentWithholdReason({ ...OK, geometryReady: false }),
    'coordinates-unavailable',
  );
  assert.equal(
    augmentWithholdReason({ ...OK, frameSize: null, geometryReady: false }),
    'coordinates-unavailable',
  );
  // 两项都齐才是 null
  for (const frameSize of [
    { width: 1, height: 1 },
    { width: 2560, height: 1440 },
  ]) {
    assert.equal(augmentWithholdReason({ ...OK, frameSize }), null);
  }
});

test('每个原因码都有非空人读短语；旧日志的三个短语逐字保留', () => {
  for (const reason of AUGMENT_WITHHOLD_REASONS) {
    assert.ok(augmentWithholdReasonLabel(reason).length > 0, reason);
    assert.equal(AUGMENT_WITHHOLD_REASON_LABELS[reason], augmentWithholdReasonLabel(reason));
  }
  assert.equal(augmentWithholdReasonLabel('card-unrecognized'), '认不准');
  assert.equal(augmentWithholdReasonLabel('champion-unknown'), '未认出本局英雄');
  assert.equal(augmentWithholdReasonLabel('augment-not-in-table'), '该英雄未收录这颗海克斯');
  assert.notEqual(
    augmentWithholdReasonLabel('tier-table-empty'),
    augmentWithholdReasonLabel('augment-not-in-table'),
  );
  // 坐标类短语包含旧 ⚠ 行的两个关键词，方便按旧子串 grep
  const coord = augmentWithholdReasonLabel('coordinates-unavailable');
  assert.ok(coord.includes('帧尺寸'), coord);
  assert.ok(coord.includes('几何'), coord);
});
