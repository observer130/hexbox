/**
 * 属性锻造器**中性徽标**（独立于海克斯强度评级）。
 *
 * 产品口径（2026-12-26）：
 *   · 只画「属性锻造器」+ 副文案「非海克斯」；**绝不**出现 S/A/B/C、
 *     选取率、百分比或任何强度排序；
 *   · 文案/颜色/几何由本文件唯一给出（渲染端不拼字符串）；不使用
 *     `augmentTierLabelsLocked()` / `rowLock` / 英雄档位表，避免和海克斯
 *     的「整排对齐」状态互相影响；
 *   · `kind !== 'stat-anvil'` 的卡（含认不准的 `augmentId===null`）一张都不画；
 *   · 没有可用的官方强度/选取率数据 → 悬停提示明确写「无官方强度/选取率数据，
 *     不显示评级」，不伪造任何数字。
 *
 * 几何：卡内**底部空白区**（实拍 6 块面板的卡面效果文字止于约 0.57h，卡底约 0.95h，
 * 0.6h 以下无文字；倒计时在卡片外下方），比强度徽标更宽更高，容得下两行中文。
 * 位置仍是截屏归一化坐标，复用 `augmentLabelRect()` 与 `normalizedRectToScreen()`。
 */

import type { AugmentNameKind } from './augment-ocr.ts';
import { augmentLabelRect, type AugmentLabelZone } from './augment-label.ts';
import { normalizedRectToScreen } from './geometry.ts';
import type { CaptureGeometry, Rect } from './types.ts';

/** 主文案（类别名，不含任何档位/百分比）。 */
export const STAT_ANVIL_LABEL_TEXT = '属性锻造器';
/** 副文案（明确它不是海克斯）。 */
export const STAT_ANVIL_LABEL_SUBTEXT = '非海克斯';
/** 中性灰蓝（与 `AUGMENT_TIER_UNKNOWN_COLOR` 同色，不借用 S/A/B/C 任何档位色）。 */
export const STAT_ANVIL_LABEL_COLOR = '#8b96ad';

/** 悬停提示标题（独立文案，不走 `augmentTierLabelTip()`）。 */
export const STAT_ANVIL_TIP_TITLE = '属性锻造器 · 非海克斯';
/** 悬停提示正文：只陈述「没有数据、不显示评级」与来源。 */
export const STAT_ANVIL_TIP_LINES: readonly string[] = [
  '属性锻造器是非海克斯奖励，没有 S/A/B/C 档位',
  '无官方强度/选取率数据，不显示评级',
  '识别自屏幕',
];

/**
 * 中性徽标在卡内的几何（归一化，相对卡片矩形）。
 *
 * · `y=0.74, height=0.19`：放在卡面效果文字（~0.57h 止）与卡底（~0.95h）之间的空白区，
 *   不会遮住效果文字；倒计时在卡片外下方（~0.68 屏高），也不在框内；
 * · `width=0.62`：比强度徽标（0.30 卡宽）宽，保证「属性锻造器」5 个汉字能按可读字号
 *   居中放下（见 `labelBoxPlan` 的 `stat-anvil` 分支按框宽自适应字号）。
 */
export const STAT_ANVIL_LABEL_ZONE: AugmentLabelZone = {
  y: 0.74,
  height: 0.19,
  width: 0.62,
  marginX: 0.06,
  align: 'center',
};

/** 参与中性徽标计算的最小卡片形状（`RecognizedCard` 等结构化类型直接可传）。 */
export interface StatAnvilLabelCard {
  readonly rect: Rect;
  /** 缺省 = 常规海克斯/认不准，不是中性标签的输入。 */
  readonly kind?: AugmentNameKind;
}

/** 一条属性锻造器中性徽标（**截屏归一化**）。 */
export interface StatAnvilLabel {
  /** 在输入卡片数组里的下标（用于快照 `items[]` 对齐；不做跨帧身份）。 */
  readonly cardIndex: number;
  readonly kind: AugmentNameKind;
  readonly card: Rect;
  readonly rect: Rect;
  readonly text: string;
  readonly subText: string;
  readonly color: string;
}

/**
 * 识别结果 → 中性徽标列表（只挑 `kind === 'stat-anvil'` 的卡，其他一律跳过）。
 *
 * 无状态、纯函数；空输入 / 没有属性锻造器 → `[]`（调用方据此清掉旧徽标）。
 * 不接收 tier/pickRate/champion，也就不可能画出档位或百分比。
 */
export function statAnvilLabels<T extends StatAnvilLabelCard>(
  cards: readonly T[],
): StatAnvilLabel[] {
  const labels: StatAnvilLabel[] = [];
  for (const [cardIndex, card] of cards.entries()) {
    if (card.kind !== 'stat-anvil') continue;
    labels.push({
      cardIndex,
      kind: 'stat-anvil',
      card: card.rect,
      rect: augmentLabelRect(card.rect, STAT_ANVIL_LABEL_ZONE),
      text: STAT_ANVIL_LABEL_TEXT,
      subText: STAT_ANVIL_LABEL_SUBTEXT,
      color: STAT_ANVIL_LABEL_COLOR,
    });
  }
  return labels;
}

/** 屏幕逻辑坐标（DIP）下的中性徽标 —— 渲染端最终要的就是这个。 */
export interface ScreenStatAnvilLabel {
  readonly cardIndex: number;
  readonly kind: AugmentNameKind;
  readonly style: 'stat-anvil';
  readonly text: string;
  readonly subText: string;
  readonly color: string;
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

/** 截屏归一化 → 屏幕逻辑坐标（复用 `normalizedRectToScreen`，不另写换算）。 */
export function toScreenStatAnvilLabels(
  labels: readonly StatAnvilLabel[],
  geo: CaptureGeometry,
): ScreenStatAnvilLabel[] {
  return labels.map((l) => {
    const r = normalizedRectToScreen(l.rect, geo);
    return {
      cardIndex: l.cardIndex,
      kind: l.kind,
      style: 'stat-anvil',
      text: l.text,
      subText: l.subText,
      color: l.color,
      x: r.x,
      y: r.y,
      w: r.w,
      h: r.h,
    };
  });
}

/** 悬停提示（独立于 `augmentTierLabelTip()`：没有档位、没有选取率、没有日期）。 */
export function statAnvilLabelTip(): { readonly tipTitle: string; readonly tip: readonly string[] } {
  return { tipTitle: STAT_ANVIL_TIP_TITLE, tip: STAT_ANVIL_TIP_LINES };
}
