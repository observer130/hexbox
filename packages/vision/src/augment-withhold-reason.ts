/**
 * 逐卡「不画」的**机器可读原因**（纯函数，可单测）
 *
 * ── 为什么需要（P0 可观测性）──────────────────────────────────────────────
 *
 * `augmentTierLabelsLocked()` 只负责"画哪些"（认不准 / 查不到强度 → 不画）。
 * 控制器的 `drawTierLabels()` 还有一段**屏幕坐标换算**（帧尺寸 + 采集几何）——
 * 这一段不满足时同样一张都不推，但 `labels` 里其实已经有条目：
 * 旧快照里 `drawn: true`、`rect` 有值，可屏幕上什么都没有，只能靠 `⚠` 一行
 * 自由文本去猜。反过来，"认不准 / 未认出本局英雄 / 该英雄未收录"虽然打印了
 * 中文短语，却没有稳定、可 grep、可进 JSON 的原因码；"英雄已认出但强度表为空"
 * 还被并进了"该英雄未收录这颗海克斯"，把数据覆盖问题误报成单卡缺失。
 *
 * 这里把控制器里**真实的判定顺序**抽成一个纯函数，返回 `null`（= 真的画了）
 * 或一个原因码；日志、快照的 `labels[].items[].withholdReason` 共用同一份，
 * 不再两处各拼一份字符串。
 *
 * ⚠️ 判定顺序 = 控制器旧代码的短路顺序（前四种决定"没有可画内容"，
 *    最后一种决定"有内容但算不出屏幕坐标"）：
 *    1. 卡面认不准（`augmentId === null`）→ `card-unrecognized`
 *    2. 没认出本局英雄（`championId === 0`）→ `champion-unknown`
 *    3. 英雄认出了、但强度表为空（该英雄不在 builds 里 / 没有 augment 条目）
 *       → `tier-table-empty`
 *    4. 强度表非空但查不到这颗海克斯（或档位为空串）→ `augment-not-in-table`
 *    5. 报告与记忆里都没有有效帧尺寸，或采集几何未就绪 → `coordinates-unavailable`
 *       （两个条件共用一个原因码：控制器 `start()` 必定在创建采集流/接受任何报告
 *       之前先拿到几何，`geo === null` 只是防御性合取；真实可达路径是报告没带
 *       width/height 且没有上一次有效尺寸可沿用——`RecognizedReport.width/height`
 *       是可选字段，旧渲染端/部分回传就可能缺。）
 *    6. 以上都不是 → `null`（真的推送了）
 *
 * 属性锻造器（`kind === 'stat-anvil'`）不适用海克斯的 2~4 步：它本来就没有
 * 海克斯 ID、不查档位表，只要坐标算得出来就应画**中性徽标**，所以只有
 * `coordinates-unavailable` 才是它的"不画"原因。
 *
 * 本模块不读环境变量、不碰时间、不发 IPC。
 */

import type { AugmentNameKind } from './augment-ocr.ts';

/** 逐卡「不画」原因码（唯一来源；快照/日志/测试都用这里的字面量）。 */
export const AUGMENT_WITHHOLD_REASONS = [
  /** 卡面认不准：`augmentId === null`（OCR 没命中 / 档位为空）。 */
  'card-unrecognized',
  /** 还没认出本局英雄（`championId === 0`）：档位以英雄为准，宁可不画。 */
  'champion-unknown',
  /** 英雄认出了，但该英雄的强度表为空（数据覆盖缺口，不是单卡缺失）。 */
  'tier-table-empty',
  /** 强度表非空，但查不到这颗海克斯的档位。 */
  'augment-not-in-table',
  /**
   * 有可画内容（档位已查出）但算不出屏幕坐标：报告与记忆里都没有有效帧尺寸
   * （宽/高 > 0），或（防御性）采集几何未就绪。
   */
  'coordinates-unavailable',
] as const;

/** 一个逐卡不画原因码。 */
export type AugmentWithholdReason = (typeof AUGMENT_WITHHOLD_REASONS)[number];

/**
 * 人读中文短语（日志括号里用）。
 *
 * 前三个"没有可画内容"的短语与旧日志字面量保持**逐字一致**（用户的排查手册按
 * `不画（认不准）` 这类子串 grep）；新拆出的 `tier-table-empty` 用更准确的
 * 「本局英雄没有可用强度表」。
 */
export const AUGMENT_WITHHOLD_REASON_LABELS: Readonly<Record<AugmentWithholdReason, string>> = {
  'card-unrecognized': '认不准',
  'champion-unknown': '未认出本局英雄',
  'tier-table-empty': '本局英雄没有可用强度表',
  'augment-not-in-table': '该英雄未收录这颗海克斯',
  'coordinates-unavailable': '识别报告没带帧尺寸或采集几何未就绪',
};

/** 原因码 → 人读中文短语。 */
export function augmentWithholdReasonLabel(reason: AugmentWithholdReason): string {
  return AUGMENT_WITHHOLD_REASON_LABELS[reason];
}

/** 判断一张卡本次为什么没画所需的全部事实（都由控制器当场算出）。 */
export interface AugmentWithholdInput {
  /** 卡面识别出的图鉴 id；`null` = 认不准。 */
  readonly augmentId: number | null;
  /** 非海克斯奖励（属性锻造器）显式类别；常规海克斯缺省。 */
  readonly kind?: AugmentNameKind;
  /** 是否已认出本局英雄（控制器：`championId > 0`）。 */
  readonly championKnown: boolean;
  /** 本局英雄强度表的条数（`0` = 没有可用强度表）。 */
  readonly tierTableSize: number;
  /** `lookupAugmentTier(tierTable, augmentId)` 的结果（与真正画标签用的是同一份）。 */
  readonly tier: string | null;
  /** 报告自带的、或沿用上一次有效识别的帧尺寸；没有则 `null`。 */
  readonly frameSize: { readonly width: number; readonly height: number } | null;
  /**
   * 采集几何是否就绪（控制器：`geo !== null`）。
   *
   * 控制器在 `start()` 里先把 `geo` 赋值成功才会建采集流/发识别命令，所以接受
   * 报告时它实际上恒为 `true`；这里保留合取是为了让判定与"到底推没推"在任何
   * 未来改动下都保持一致（缺几何时同样归到 `coordinates-unavailable`）。
   */
  readonly geometryReady: boolean;
}

/**
 * 这张卡本次为什么**没有**被画出来。
 *
 * @returns `null` = 会真正推送到屏幕；否则是稳定的机器可读原因码。
 */
export function augmentWithholdReason(input: AugmentWithholdInput): AugmentWithholdReason | null {
  if (input.kind === 'stat-anvil') {
    if (
      !input.geometryReady ||
      input.frameSize === null ||
      !(input.frameSize.width > 0) ||
      !(input.frameSize.height > 0)
    ) {
      return 'coordinates-unavailable';
    }
    return null;
  }
  if (input.augmentId === null) return 'card-unrecognized';
  if (!input.championKnown) return 'champion-unknown';
  if (input.tierTableSize <= 0) return 'tier-table-empty';
  if (input.tier === null) return 'augment-not-in-table';
  if (
    !input.geometryReady ||
    input.frameSize === null ||
    !(input.frameSize.width > 0) ||
    !(input.frameSize.height > 0)
  ) {
    return 'coordinates-unavailable';
  }
  return null;
}
