/**
 * 属性锻造器（Stat Anvil）奖励卡：**实拍白名单** + 显式类别 + 中性文案的唯一来源。
 *
 * 背景（2026-11-28 真机会话 `20261128-210207`，3440×1440 原生帧）：
 * 局内事件会弹出一排「属性锻造器」奖励（如 迅捷碎片 / 穿甲碎片 / 护甲碎片）。
 * 它们**不是海克斯**：卡名下面写的是「属性锻造器」，没有 S/A/B/C 档位，
 * 也没有官方强度或选取率数据。
 *
 * 数据边界（AGENTS.md「绝不编造档位」）：
 *   · 只收**实拍到的 9 个名字**（6 块面板各 3 张），不脑补未见的「技能急速碎片」
 *     「法术强度碎片」等同类名字 —— 那些没有进过真机帧，不能凭空给它们发标签；
 *   · `augmentId` 固定 `null`：属性锻造器**没有海克斯图鉴 ID**，绝不伪造正数 id
 *     混进 dataset.hextechs / 排名表 / 英雄强度表；
 *   · `kind: 'stat-anvil'` 显式标注类别，常规海克斯的 `kind` 缺省。
 *
 * 识别：这 9 个名字作为**额外的闭集词条**传给神经网络 OCR（`buildNameLexicon`），
 * 与 239 个海克斯名字同一套阈值与 CTC 解码；不新增第二套识别器，也不放宽阈值。
 */

import type { AugmentNameKind } from './augment-ocr.ts';

/** 属性锻造器奖励卡的显式类别（常规海克斯没有该字段）。 */
export const STAT_ANVIL_KIND: AugmentNameKind = 'stat-anvil';

/**
 * 实拍白名单（顺序 = 首次出现的顺序）。
 *
 * 证据：`debug/reward-cards/contact-*.png`、`debug/sessions/20261128-210207/native/`
 * 1070s / 1144s / 1248s / 1257s / 1270s / 1328s 六块面板。
 * 同一名字在不同面板可以对应不同数值（如 迅捷碎片 10%攻速+8技能急速 / 25%攻速+20技能急速），
 * 所以标签**不显示数值/效果文字**，只有类别与「非海克斯」。
 */
export const STAT_ANVIL_NAMES = [
  '迅捷碎片',
  '穿甲碎片',
  '护甲碎片',
  '生命值碎片',
  '暴击碎片',
  '力量碎片',
  '攻击力碎片',
  '攻击速度碎片',
  '坚不可摧碎片',
] as const;

export type StatAnvilName = (typeof STAT_ANVIL_NAMES)[number];

/** 是否实拍白名单里的属性锻造器名（精确匹配，不做模糊归一）。 */
export function isStatAnvilName(value: unknown): value is StatAnvilName {
  return typeof value === 'string' && (STAT_ANVIL_NAMES as readonly string[]).includes(value);
}

/** 神经 OCR 词条的精确形状：`augmentId` 必为 null，类别显式。 */
export interface StatAnvilLexiconName {
  readonly augmentId: null;
  readonly name: StatAnvilName;
  readonly kind: AugmentNameKind;
}

/** 追加到神经网络 OCR 名字词表的 9 个条目（不写 dataset / 排名表）。 */
export const STAT_ANVIL_LEXICON_NAMES: readonly StatAnvilLexiconName[] = STAT_ANVIL_NAMES.map(
  (name) => ({ augmentId: null, name, kind: STAT_ANVIL_KIND }),
);
