/**
 * 已识别的**常规海克斯**在当前英雄没有官方档位时的中性徽标（不与属性锻造器混用）。
 *
 * 产品口径（2026-12-26）：
 *   · 只有“确实认出了是常规海克斯（`augmentId !== null` 且 `name` 非空）”，
 *     但本局英雄官方强度表为空 / 未收录这颗海克斯时，才画中性徽标；
 *   · 认不准（`augmentId === null`）、没认出本局英雄、属性锻造器都不走这里；
 *   · 文案/颜色/几何由本文件唯一给出：灰蓝色、无档位字母、无百分比、无选取率，
 *     不进入 `augmentTierLabelsLocked()` / `rowLock` / 任何强度表；
 *   · 悬停提示写明：识别名、为什么没有评级（官方强度表为空 / 未收录）、
 *     「不显示评级」与「识别自屏幕」。
 *
 * 几何复用属性锻造器的卡内底部空白区（`STAT_ANVIL_LABEL_ZONE` 同值）：实测卡面
 * 效果文字止于约 0.57h、卡底约 0.95h，0.74–0.93h 不遮效果文字，倒计时在卡片外。
 */

import type { AugmentNameKind } from './augment-ocr.ts';
import { augmentLabelRect, type AugmentLabelZone } from './augment-label.ts';
import { normalizedRectToScreen } from './geometry.ts';
import type { CaptureGeometry, Rect } from './types.ts';
import {
  augmentWithholdReason,
  type AugmentWithholdInput,
  type AugmentWithholdReason,
} from './augment-withhold-reason.ts';

/**
 * 中性徽标的两个原因：只有这两种“已认出常规海克斯但没有档位”的情况才画。
 * 原因码沿用官方强度表缺失的既有语义，不改写 `augmentWithholdReason()` 的旧返回。
 */
export type AugmentNeutralReason = 'tier-table-empty' | 'augment-not-in-table';

/** 允许画中性徽标的原因（顺序即提示/测试用顺序）。 */
export const AUGMENT_NEUTRAL_REASONS: readonly AugmentNeutralReason[] = [
  'tier-table-empty',
  'augment-not-in-table',
];

/** 主文案：让用户看懂这是“已识别的海克斯”。 */
export const AUGMENT_NEUTRAL_LABEL_TEXT = '已识别海克斯';
/** 副文案：按原因区分“暂无官方评级” / “官方表未收录”。 */
export const AUGMENT_NEUTRAL_LABEL_SUBTEXTS: Readonly<Record<AugmentNeutralReason, string>> = {
  'tier-table-empty': '本英雄暂无官方评级',
  'augment-not-in-table': '官方表未收录',
};
/** 中性灰蓝（与 `AUGMENT_TIER_UNKNOWN_COLOR` / 属性锻造器同色，不借用任何档位色）。 */
export const AUGMENT_NEUTRAL_LABEL_COLOR = '#8b96ad';

/** 原因码 → 人读说明（用于悬停提示正文，不含档位/数字）。 */
export const AUGMENT_NEUTRAL_REASON_LABELS: Readonly<Record<AugmentNeutralReason, string>> = {
  'tier-table-empty': '本局英雄暂无官方强度表，无法给出评级',
  'augment-not-in-table': '该英雄的官方强度表未收录这颗海克斯，无法给出评级',
};

/**
 * 中性徽标在卡内的几何（归一化，相对卡片矩形）。
 *
 * 与 `STAT_ANVIL_LABEL_ZONE` 同值但独立定义（以后可分别调整，互不影响）。
 */
export const AUGMENT_NEUTRAL_LABEL_ZONE: AugmentLabelZone = {
  y: 0.74,
  height: 0.19,
  width: 0.62,
  marginX: 0.06,
  align: 'center',
};

/** `resolveAugmentLabel()` 的输入：在 withhold 判定的全部事实上再加识别出的名字。 */
export interface AugmentLabelDecisionInput extends AugmentWithholdInput {
  readonly name?: string | null;
}

/** `resolveAugmentLabel()` 的决策：要么照旧 withhold，要么（仅这两种原因）改画中性徽标。 */
export interface AugmentLabelDecision {
  /** `null` ⇔ 本次真的会推送/画出一张标签（强度档位、属性锻造器或中性徽标）。 */
  readonly withholdReason: AugmentWithholdReason | null;
  /** 非 `null` ⇔ 本次画的是“已识别但无官方档位”的中性徽标。 */
  readonly neutralReason: AugmentNeutralReason | null;
}

function hasCoordinates(
  input: Pick<AugmentWithholdInput, 'geometryReady' | 'frameSize'>,
): boolean {
  return (
    input.geometryReady &&
    input.frameSize !== null &&
    input.frameSize.width > 0 &&
    input.frameSize.height > 0
  );
}

/**
 * 单张卡的最终标签决策。
 *
 * `augmentWithholdReason()` 的旧语义完全保留：它仍对“未收录/表为空”返回旧原因码。
 * 这里只在**已识别常规海克斯**（`kind !== 'stat-anvil'`、`augmentId !== null`、
 * `name.trim()` 非空、`championKnown`）且坐标可用时，把这两种原因改判为
 * “画中性徽标”（`withholdReason: null`）。坐标不可用归 `coordinates-unavailable`；
 * 其余原因原样透传（认不准/英雄未知仍不画）。
 */
export function resolveAugmentLabel(input: AugmentLabelDecisionInput): AugmentLabelDecision {
  const withheld = augmentWithholdReason(input);
  if (withheld !== 'tier-table-empty' && withheld !== 'augment-not-in-table') {
    return { withholdReason: withheld, neutralReason: null };
  }
  if (input.kind === 'stat-anvil' || input.augmentId === null) {
    return { withholdReason: withheld, neutralReason: null };
  }
  if (input.name === null || input.name === undefined || input.name.trim() === '') {
    return { withholdReason: withheld, neutralReason: null };
  }
  if (!hasCoordinates(input)) {
    return { withholdReason: 'coordinates-unavailable', neutralReason: null };
  }
  return { withholdReason: null, neutralReason: withheld };
}

/** 参与中性徽标计算的最小卡片形状（`RecognizedCard` 结构上可直接传）。 */
export interface AugmentNeutralLabelCard {
  readonly rect: Rect;
  readonly augmentId: number | null;
  readonly name?: string | null;
  /** 属性锻造器不属于“常规海克斯中性标签”。 */
  readonly kind?: AugmentNameKind;
}

/** 一条“已识别海克斯但暂无官方档位”的中性徽标（**截屏归一化**）。 */
export interface AugmentNeutralLabel {
  /** 在输入卡片数组里的下标（用于快照 `items[]` 对齐；不做跨帧身份）。 */
  readonly cardIndex: number;
  /** 图鉴 id：仅用于对齐/内部识别，绝不进入渲染文案或当作档位。 */
  readonly augmentId: number;
  /** 识别出的海克斯名（来自神经 OCR 词表匹配），显示在悬停提示中。 */
  readonly name: string;
  readonly reason: AugmentNeutralReason;
  readonly card: Rect;
  readonly rect: Rect;
  readonly text: string;
  readonly subText: string;
  readonly color: string;
}

/**
 * 识别结果 + 每卡的 `resolveAugmentLabel().neutralReason` → 中性徽标列表。
 *
 * 无状态、纯函数：只对 `reasons[i]` 非空、且该卡确实是已识别常规海克斯
 * （`augmentId !== null`、名字非空、不是属性锻造器）的项发标签；其余一律跳过。
 * 不接收 tier/pickRate/champion 档位，因此不可能画出档位或百分比。
 */
export function neutralHexLabels<T extends AugmentNeutralLabelCard>(
  cards: readonly T[],
  reasons: readonly (AugmentNeutralReason | null | undefined)[] = [],
): AugmentNeutralLabel[] {
  const labels: AugmentNeutralLabel[] = [];
  for (const [cardIndex, card] of cards.entries()) {
    const reason = reasons[cardIndex] ?? null;
    if (reason === null) continue;
    if (card.kind === 'stat-anvil') continue;
    if (card.augmentId === null) continue;
    const name = (card.name ?? '').trim();
    if (name === '') continue;
    labels.push({
      cardIndex,
      augmentId: card.augmentId,
      name,
      reason,
      card: card.rect,
      rect: augmentLabelRect(card.rect, AUGMENT_NEUTRAL_LABEL_ZONE),
      text: AUGMENT_NEUTRAL_LABEL_TEXT,
      subText: AUGMENT_NEUTRAL_LABEL_SUBTEXTS[reason],
      color: AUGMENT_NEUTRAL_LABEL_COLOR,
    });
  }
  return labels;
}

/** 屏幕逻辑坐标（DIP）下的中性徽标 —— 渲染端最终要的就是这个。 */
export interface ScreenNeutralHexLabel {
  readonly cardIndex: number;
  readonly augmentId: number;
  readonly name: string;
  readonly reason: AugmentNeutralReason;
  readonly style: 'neutral-hex';
  readonly text: string;
  readonly subText: string;
  readonly color: string;
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

/** 截屏归一化 → 屏幕逻辑坐标（复用 `normalizedRectToScreen`，不另写换算）。 */
export function toScreenNeutralHexLabels(
  labels: readonly AugmentNeutralLabel[],
  geo: CaptureGeometry,
): ScreenNeutralHexLabel[] {
  return labels.map((l) => {
    const r = normalizedRectToScreen(l.rect, geo);
    return {
      cardIndex: l.cardIndex,
      augmentId: l.augmentId,
      name: l.name,
      reason: l.reason,
      style: 'neutral-hex',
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

/**
 * 悬停提示（独立于 `augmentTierLabelTip()` / `statAnvilLabelTip()`）。
 *
 * 只写识别名、原因、无评级与来源；没有档位、没有选取率、没有百分比、没有 id。
 */
export function neutralHexLabelTip(input: {
  readonly name: string;
  readonly reason: AugmentNeutralReason;
}): { readonly tipTitle: string; readonly tip: readonly string[] } {
  const name = input.name.trim();
  return {
    tipTitle: name === '' ? AUGMENT_NEUTRAL_LABEL_TEXT : `${AUGMENT_NEUTRAL_LABEL_TEXT} · ${name}`,
    tip: [
      ...(name === '' ? [] : [`识别名：${name}`]),
      AUGMENT_NEUTRAL_REASON_LABELS[input.reason],
      '不显示评级；无官方强度/选取率数据',
      '识别自屏幕',
    ],
  };
}
