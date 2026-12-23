/**
 * 识别报告**在案请求账本 + 弃权判定**（纯函数，可单测）
 *
 * ── 为什么需要（P0 可观测性 / 迟到报告纪律）──────────────────────────────
 *
 * 渲染端（`capture/worker.ts`）对识别命令是**串行 FIFO**：每条命令最终回一份
 * `RecognizedReport`。但主进程发出命令之后**不等它**：面板可能先关、先重开，
 * 甚至整条链路先停。旧控制器拿到报告就无条件应用，于是：
 *
 *   · 面板关闭边沿已经清掉标签（并推 `active:false`）之后，在途的开边沿 / 重随
 *     识别才回来 → 又往**已经关闭**的面板上推一次标签（残留/鬼影）；
 *   · 关闭后很快重开新面板，旧面板的迟到报告回来 → 被当成新面板的识别结果
 *     写进 `currentCards` / 基线，新面板挂上旧面板的档位；
 *   · 收工后的迟到回调、或找不到在案请求的重复回调，没有任何机器可读的痕迹。
 *
 * 修法不是在 `onRecognized` 里继续加 if，而是把「哪一次请求、属于哪一块面板」
 * 记成一本小账：发命令前先登记 `{ requestId, epoch, origin, only }`，报告回来先
 * 找到它对应的在案请求，再判是否仍然有效：
 *
 * 配对规则（同形状幽灵只能靠关联号区分）：
 *   · 报告带 `requestId` → **只按关联号**找那笔在案请求（不退回形状匹配）。
 *     同形状的旧幽灵 open 与新面板 open 的 `{ origin, refreshed }` 完全相同：
 *     若旧报告按形状先命中旧幽灵 → `stale-panel` 把新面板的合法报告丢掉；
 *     若新报告按形状先命中旧幽灵 → 同样被丢且新请求永久留在账上。带号后旧报告
 *     回来自会找到旧请求（按 `stale-panel` 弃权，且只销掉旧请求自己），新报告
 *     找到新请求（接受）。
 *   · 报告不带 `requestId`（旧渲染端 / 旧录制）→ 退回 `{ origin, refreshed }`
 *     形状匹配 + FIFO 销账的兼容路径，无法区分同形状幽灵。
 *
 * 账本按 FIFO 销账：报告按命令发出顺序串行回来，所以一笔报告配对到第 i 笔请求时，
 * 排在它前面的 0..i-1 笔（形状不符被跳过的旧请求）都已经不可能再收到自己的回执
 * —— 它们是幽灵（命令被窗口重建 / 销毁静默丢掉）。若只删第 i 笔，幽灵会留在队头，
 * 下一个面板的合法 `open` 报告会先配上幽灵、再因 `stale-panel` 被丢，新面板整批
 * 标签丢失。因此 `consumePendingRecognition` 把 0..i 一并销账（带关联号时，排在
 * 命中项前面的只可能是更早已放弃的幽灵；旧报告带着旧号回来时命中的正是旧幽灵
 * 自己，`0..i` 只含它和更早的幽灵，不会误销新请求）。
 *
 * 判定顺序：
 *   1. `!running` → `session-stopped`（链路已停）
 *   2. 找不到在案请求 → `unattributed`（重复回调 / 跨会话迟到）
 *   3. 门控此刻不是 `open` → `panel-closed`（面板已关）
 *   4. 请求的面板代号 ≠ 当前代号 → `stale-panel`（旧面板的迟到报告）
 *   5. 否则接受
 *
 * 顺序有讲究：先查会话、再查归属、再查面板开/代号 —— 每条原因都对应一种
 * 真机可区分的故障面。本模块不碰时间、不发 IPC、不读环境变量。
 */

/** 报告来自哪一类识别命令（与渲染端 `RecognizeOrigin` 同构）。 */
export type RecognitionOrigin = 'open' | 'reroll';

/** 识别报告被**弃权**（不进入标签/基线/合并状态）的机器可读原因。 */
export const REPORT_DROP_REASONS = [
  /** 报告到达时链路已停止（收工 / 令牌作废后的迟到回调）。 */
  'session-stopped',
  /** 找不到在案的识别请求与之对应（重复回调 / 跨会话迟到）。 */
  'unattributed',
  /** 请求在案，但报告到达时门控已不在 `open`（面板已关闭）。 */
  'panel-closed',
  /** 请求属于旧的面板代号，当前已是新面板（迟到报告不得写进新面板）。 */
  'stale-panel',
] as const;

/** 一个识别报告弃权原因码。 */
export type ReportDropReason = (typeof REPORT_DROP_REASONS)[number];

/** 原因码 → 人读中文短语（日志/快照说明用）。 */
export const REPORT_DROP_REASON_LABELS: Readonly<Record<ReportDropReason, string>> = {
  'session-stopped': '链路已停止',
  unattributed: '没有在案的识别请求',
  'panel-closed': '面板已关闭',
  'stale-panel': '旧面板的迟到报告',
};

/** 原因码 → 人读中文短语。 */
export function reportDropReasonLabel(reason: ReportDropReason): string {
  return REPORT_DROP_REASON_LABELS[reason];
}

/** 一笔在案的识别请求（发出命令前登记；报告回来后销账）。 */
export interface PendingRecognition {
  /**
   * 请求关联号（控制器生成，随 `recognize` 命令带给渲染端，渲染端在报告里原样回传）。
   * 同一次会话内唯一；报告带号时只按号配对。
   */
  readonly requestId: string;
  /** 发出请求时的面板代号（每个开边沿 +1）。 */
  readonly epoch: number;
  /** `open` = 开边沿整批识别；`reroll` = 单卡重随重识别。 */
  readonly origin: RecognitionOrigin;
  /** `reroll` 请求只重认的卡片下标（0 基，升序输入顺序）；`open` 为空数组。 */
  readonly only: readonly number[];
}

/**
 * 报告的"形状"：用来和请求配对（渲染端原样回传 requestId / origin / refreshed）。
 * 旧渲染端/旧录制没有 `requestId`，此时才退回形状匹配。
 */
export interface RecognitionReportShape {
  /** 报告带回来的请求关联号（原样回传自 `recognize` 命令）。 */
  readonly requestId?: string;
  readonly origin: RecognitionOrigin;
  readonly refreshed: readonly number[];
}

function sameIndexes(a: readonly number[], b: readonly number[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * 这份报告是不是在回应这笔请求？
 *
 * · 报告带 `requestId`（非空）→ **只认号**：`request.requestId === report.requestId`，
 *   不退回形状匹配（同形状的旧幽灵与新面板 open 仅靠形状无法区分）；
 * · 报告无 `requestId`（旧渲染端/旧录制）→ 形状兜底：origin 一致；`open` 只看 origin，
 *   `reroll` 还要求 `refreshed` 原样回传 `only`（逐项相等）。
 */
export function recognitionRequestMatches(
  request: PendingRecognition,
  report: RecognitionReportShape,
): boolean {
  if (report.requestId !== undefined && report.requestId.length > 0) {
    return request.requestId === report.requestId;
  }
  if (request.origin !== report.origin) return false;
  if (request.origin === 'open') return true;
  return sameIndexes(request.only, report.refreshed);
}

/**
 * 找到与报告配对的在案请求下标；找不到返回 `-1`。
 *
 * · 报告带 `requestId` → 按号精确查找（顺序无关；唯一号只会在案一笔）；
 * · 报告不带 `requestId` → 按发出顺序（FIFO）+ 形状匹配，跳过形状不符的旧项
 *   （例如窗口重建时 `recognize()` 静默丢掉的幽灵请求），不改变其余请求的相对顺序
 *   —— 旧渲染端对识别命令是串行 FIFO 的。
 */
export function findPendingRecognition(
  pending: readonly PendingRecognition[],
  report: RecognitionReportShape,
): number {
  if (report.requestId !== undefined && report.requestId.length > 0) {
    for (let i = 0; i < pending.length; i++) {
      if (pending[i]?.requestId === report.requestId) return i;
    }
    return -1;
  }
  for (let i = 0; i < pending.length; i++) {
    const request = pending[i];
    if (request !== undefined && recognitionRequestMatches(request, report)) return i;
  }
  return -1;
}

/**
 * 一笔报告配对到 `matchIndex` 之后，账本剩下哪些请求（FIFO 销账）。
 *
 * 报告按识别命令的发出顺序串行回来：`matchIndex` 之前的请求都被跳过了，说明它们
 * 的回执在它之前没有出现，**之后也不会再出现**（幽灵：窗口重建 / 销毁时命令被静默
 * 丢掉，或渲染端漏回）。所以命中第 i 笔就把 `0..i` 一并销掉，只保留 `i+1` 之后
 * 尚未轮到回执的请求 —— 带关联号时，排在命中项之前的只可能是这类已放弃的幽灵，
 * 旧报告带旧号回来时命中的正是旧幽灵自己，不会误销新请求。`matchIndex < 0`
 * （无归属）不动账本 —— 此时 `decideReportGate` 给出 `unattributed`，账本原样保留
 * 等真正的回执。
 */
export function consumePendingRecognition(
  pending: readonly PendingRecognition[],
  matchIndex: number,
): PendingRecognition[] {
  if (matchIndex < 0 || matchIndex >= pending.length) return pending.slice();
  return pending.slice(matchIndex + 1);
}

/** 报告的弃权判定结果。 */
export type ReportGateDecision =
  | { readonly accept: true }
  | { readonly accept: false; readonly reason: ReportDropReason; readonly detail: string };

/**
 * 判定一份已经配对到在案请求（或配不上）的识别报告能否被应用。
 *
 * @param input.running 链路是否仍在跑（控制器 `isRunning`）
 * @param input.panelOpen 门控此刻是否认定面板在屏（`tracker.state === 'open'`）
 * @param input.currentEpoch 当前面板代号
 * @param input.request 配对到的在案请求；找不到传 `null`
 */
export function decideReportGate(input: {
  readonly running: boolean;
  readonly panelOpen: boolean;
  readonly currentEpoch: number;
  readonly request: PendingRecognition | null;
}): ReportGateDecision {
  if (!input.running) {
    return {
      accept: false,
      reason: 'session-stopped',
      detail: '报告到达时链路已停止（收工后的迟到回调）',
    };
  }
  const request = input.request;
  if (request === null) {
    return {
      accept: false,
      reason: 'unattributed',
      detail: '找不到在案的识别请求与之配对（重复回调 / 跨会话迟到）',
    };
  }
  if (!input.panelOpen) {
    return {
      accept: false,
      reason: 'panel-closed',
      detail: `请求属于面板 #${request.epoch}，报告到达时面板已关闭`,
    };
  }
  if (request.epoch !== input.currentEpoch) {
    return {
      accept: false,
      reason: 'stale-panel',
      detail:
        `请求属于旧面板 #${request.epoch}，当前已是面板 #${input.currentEpoch}` +
        '（迟到报告不得写进新面板）',
    };
  }
  return { accept: true };
}
