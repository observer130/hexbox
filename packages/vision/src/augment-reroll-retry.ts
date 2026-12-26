/**
 * 「刷新后第一次查不到强度」**先别清标签**：排一次重认（纯函数，可单测）
 *
 * ── 真机缺陷（2026-10-11，用户局内实测）──────────────────────────────────
 *
 * 单卡刷新（reroll）后的重认偶发"这一次没认出/查不到强度"：
 *
 *   检测到卡2 刷新（结构距离 0.0735）→ 重新识别（12ms）→ 卡2 → **不画（查不到强度）**
 *   🧹 清空强度标签：原因=刷新后查不到强度（卡2）      ← 屏幕上的标签当场消失
 *   检测到卡2 刷新（结构距离 0.0735）→ 重新识别（12ms）→ 卡2 → S（选取率 11.2%）
 *
 * 两次 OCR 拿到的名字与分数**完全一样**（0.598 / 0.082），差别只在"这一次查表
 * 查不到" —— 也就是说这一次失败很可能是**暂时的**（表刚被换掉/还没建好、
 * 一帧画面不理想），而用户的观感是"标签闪一下又回来"。
 *
 * 所以：**同一张卡的第一次失败不立刻清，先保住上一帧的标签并排队重认一次；
 * 第二次仍然失败才清。**
 *
 * ⚠️ 底线（不能因为"宽容一次"把原始 bug 放回来）：真刷新后确实查不到强度时
 *    **最终必须清掉那张卡的标签** —— 所以额度只有一次，第二次失败就
 *    `drop`（见 `decideRerollRetry` 的测试与 `mergeRefreshedCards` 的语义：
 *    `augmentId = null` → 那张卡的标签必然消失）。
 *
 * ⚠️ 本文件必须保持**浏览器安全**（渲染端 worker 会 import 同族模块）：
 * 只依赖纯计算，不碰 Electron / fs。
 *
 * ── 2026-12-26 复核修正（v0.4.1 之后）────────────────────────────────────
 *
 * 上面的"先保留上一帧的标签"是**错的**（真机日志：新卡"家园卫士"上仍挂着旧的
 * "巫妖大脑 S"），保住的正是上一颗海克斯的档位/名字，它挂在新卡上 = 显示错
 * 数据（用户报的"刷新后标签不跟着变"）。现在控制器（`augment-controller.ts`）
 * 在确认换新时就立即清掉旧标签、认不出就不画那张卡。
 *
 * 重试也不再是"下一帧有指纹就发"，而是 `stableRerollRetryIndices`：**本帧与
 * 上一帧基本一致且已成形**才发，每张卡一轮最多 `REROLL_RETRY_LIMIT` 次。
 * 这是**设计上的稳定帧保护**（防止刚换新/翻牌中的帧被过早重试），**尚未**用
 * 真机逐帧证据证明其必要性；"本帧≈上一帧"只是相邻两帧的结构距离 < 阈值，
 * 不能保证翻牌动画已结束（慢速动画可能连续两帧都很像）。
 *
 * `decideRerollRetry` / `releaseRerollRetryBudget` 仅作为旧的一次性额度判据
 * 保留（有单测锁住语义），控制器已不再调用。
 */

import {
  AUGMENT_REROLL_THRESHOLD,
  fingerprintDistance,
  fingerprintIsFlat,
  type AugmentCardFingerprint,
} from './augment-reroll.ts';

/** @deprecated 控制器已改用 `stableRerollRetryIndices`（旧标签立即失效，不再保留）。 */
export interface RerollRetryInput {
  /** 本帧被重认的卡片序号（渲染端 `RecognizedReport.refreshed`）。 */
  readonly refreshed: readonly number[];
  /**
   * 其中"这次**会掉标签**"的序号（认不出 / 查不到强度，且本来有标签）。
   *
   * 由调用方算好传进来（它手上才有强度表）：本模块只管"给不给一次重试机会"。
   */
  readonly wouldDrop: readonly number[];
  /** **这块面板里已经重试过**的卡片序号（第二次失败就必须清）。 */
  readonly retried: readonly number[];
}

/** @deprecated 见 `RerollRetryInput`。 */
export interface RerollRetryDecision {
  /** 现在就按"掉标签"处理（= 已经重试过一次，底线在此）。 */
  readonly drop: readonly number[];
  /** 先保住上一帧的值、排队一次重认的卡片序号。 */
  readonly retry: readonly number[];
}

/**
 * 决定"哪些卡再给一次机会、哪些卡现在就清"。
 *
 * 规则（只有一条，别再加油添醋）：
 *   · `wouldDrop` 里的卡，**没重试过** → `retry`（这次保留旧标签、请求重认一次）；
 *   · **已经重试过** → `drop`（真刷新后确实查不到强度 → 必须清）。
 * 不在 `wouldDrop` 里的卡（认得出、有强度）不参与：它们的标签照常更新。
 * 越界/重复/非整数序号忽略（一次坏数据不许把整批标签搞乱）。
 */
/** @deprecated 控制器已改用 `stableRerollRetryIndices`（旧标签立即失效，不再保留）。 */
export function decideRerollRetry(input: RerollRetryInput): RerollRetryDecision {
  const retried = new Set(input.retried);
  const drop: number[] = [];
  const retry: number[] = [];
  const seen = new Set<number>();
  for (const i of input.wouldDrop) {
    if (!Number.isInteger(i) || i < 0 || seen.has(i)) continue;
    seen.add(i);
    if (retried.has(i)) drop.push(i);
    else retry.push(i);
  }
  return { drop, retry };
}

/**
 * 一次刷新**已经落地**（那张卡重新有了可画内容）→ 把它的重试额度还回去。
 *
 * ⚠️ 这是 2026-11-16 真机 bug 的修法（"部分卡片连续刷新的情况下，第二轮出现的
 *    卡片不显示标签"）：重试额度是**按卡片序号**记的，而一块面板里同一张卡
 *    可能被刷新**多轮**（录制 20261115-144032 就在同一块面板里出现了两轮：
 *    544.2s 只换卡 2、551.4s 三张全换）。额度如果不归还，第二轮里那张卡第一次
 *    查不到强度就会被直接判 drop（= 标签消失），而它本该和第一轮一样先保住旧
 *    标签、再重认一次。
 *
 * 语义边界（别扩大）：
 *   · 只归还**确实重新有了内容**的卡（调用方按"这张卡这次重认后 augmentId 非空、
 *     且没有排队重试"算）；
 *   · 同一次刷新里"第一次失败 → 重试 → 第二次失败"这条底线完全不变：
 *     失败时这张卡不在 resolved 里，额度不会被归还；
 *   · 越界 / 重复 / 非整数忽略（一次坏数据不许把别的卡额度吃掉）。
 */
export function releaseRerollRetryBudget(
  retried: readonly number[] | null | undefined,
  resolved: readonly number[] | null | undefined,
): number[] {
  const keep = new Set<number>();
  for (const i of retried ?? []) {
    if (!Number.isInteger(i) || i < 0) continue;
    keep.add(i);
  }
  for (const i of resolved ?? []) {
    if (!Number.isInteger(i) || i < 0) continue;
    keep.delete(i);
  }
  return [...keep].sort((a, b) => a - b);
}

/* ------------------------------------------------------------------ */
/* 重认之后"基线指纹"只能前进，不许被回退（同一次刷新只许触发一次重认）      */
/* ------------------------------------------------------------------ */

export interface RerollBaselineInput {
  /** 触发这次重认**之前**的基线（= 上一次识别那一帧的指纹）。 */
  readonly previous: readonly (AugmentCardFingerprint | null)[] | null | undefined;
  /** 判定"变了"的那一帧的指纹（`maybeDetectReroll` 的 `current`）。 */
  readonly detection: readonly (AugmentCardFingerprint | null)[] | null | undefined;
  /** 渲染端在**重认报告**里回传的指纹（`RecognizedReport.fingerprints`）。 */
  readonly reported: readonly (AugmentCardFingerprint | null)[] | null | undefined;
}

/**
 * 重认报告回传的指纹**能不能当新基线**（单调保护，2026-10-11）。
 *
 * ── 为什么需要 ──────────────────────────────────────────────────────────
 *
 * 主进程在判定"某张卡刷新了"的那一刻已经把基线推进到**检测帧**（那一帧已经是
 * 新内容）；随后重认报告回来时又会用渲染端回传的指纹覆盖基线。正常情况下两者
 * 是同一帧（距离≈0），但渲染端回传的是"最近一帧**门控画面**"的指纹 ——
 * 若它恰好是**变化之前**的那一帧，基线就被**倒回旧内容**，于是同一张卡的
 * **同一次刷新**会被再检出一次（真机日志里同一个距离 0.0735 出现两次）。
 *
 * ── 判据（一行）────────────────────────────────────────────────────────
 *
 * `reported` 到**检测帧**的距离 ≤ 到**旧基线**的距离 → 采信；
 * 否则说明它比检测帧更像"变化之前的内容" → **拒绝**（保持基线前进）。
 * 缺任何一侧（还没建立基线 / 旧渲染端不带指纹 / 检测帧无指纹）→ 采信
 * （与接线前的行为完全一致，绝不因为缺数据把基线卡住）。
 */
export function shouldAdoptReportedBaseline(input: RerollBaselineInput): boolean {
  const reported = input.reported;
  if (!reported || reported.length === 0) return false;
  const detection = input.detection;
  const previous = input.previous;
  if (!detection || detection.length === 0 || !previous || previous.length === 0) return true;
  const worstTo = (other: readonly (AugmentCardFingerprint | null)[]): number => {
    const n = Math.min(reported.length, other.length);
    let worst = 0;
    for (let i = 0; i < n; i++) {
      worst = Math.max(worst, fingerprintDistance(reported[i] ?? null, other[i] ?? null));
    }
    return worst;
  };
  return worstTo(detection) <= worstTo(previous);
}

/* ------------------------------------------------------------------ */
/* 稳定帧重试：相邻两帧基本一致且成形才重试（设计上的保护，非真机实证）        */
/* ------------------------------------------------------------------ */

export interface RerollStableRetryInput {
  /** 排队等待重认的卡片序号。 */
  readonly pending: readonly number[];
  /** 本帧指纹。 */
  readonly current: readonly (AugmentCardFingerprint | null)[] | null | undefined;
  /** 上一帧指纹（没有就没有"稳定"可言）。
   *
   * "稳定"的判据与 `rerolledCardIndices` 的 settle 判据同源：
   * 本帧已成形（非 flat）且与上一帧的结构距离 **< 阈值**。
   */
  readonly previous: readonly (AugmentCardFingerprint | null)[] | null | undefined;
  readonly threshold?: number;
  readonly minStd?: number;
}

/**
 * 从 `pending` 里挑出**这一帧可以重试**的卡（升序、去重）。
 *
 * 判据：本帧与上一帧结构距离 `< threshold` 且本帧已成形（非 flat）。
 * 这是**设计上的稳定帧保护**，目的是避免刚换新、还在翻牌动画里的帧被过早
 * 重试；尚无真机逐帧证据证明它必要或足够。
 *
 * ⚠️ 局限：它只是"相邻两帧像"，并不等价于"动画已结束"——翻牌动画的慢段
 *    也可能连续两帧结构距离 < 阈值而误判为稳定。这里不承诺"保证稳定"。
 *
 * 不稳定帧只等，不消耗额度（`pending` 原样保留，由调用方等下一帧）。
 * 缺上一帧 / 缺本帧 / 越界 / 非整数的序号一律不重试（宁可再等一帧）。
 */
export function stableRerollRetryIndices(input: RerollStableRetryInput): number[] {
  const { pending, current, previous } = input;
  if (!current || !previous || current.length === 0 || previous.length === 0) return [];
  const threshold = input.threshold ?? AUGMENT_REROLL_THRESHOLD;
  const seen = new Set<number>();
  const out: number[] = [];
  for (const index of pending) {
    if (!Number.isInteger(index) || index < 0 || seen.has(index)) continue;
    seen.add(index);
    const now = current[index] ?? null;
    const before = previous[index] ?? null;
    if (!now || !before) continue;
    if (fingerprintIsFlat(now, { minStd: input.minStd })) continue;
    if (fingerprintDistance(before, now) >= threshold) continue;
    out.push(index);
  }
  return out.sort((a, b) => a - b);
}
