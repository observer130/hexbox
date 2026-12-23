/**
 * 识别报告在案请求账本与弃权判定测试
 *
 * 锁五件事：
 *   1. 带 `requestId` 的报告**只按关联号**配对（不退回形状）：同形状的旧幽灵 open
 *      与新面板 open 不会互相抢报告；旧幽灵的迟到报告仍归旧幽灵（stale-panel）；
 *   2. 无 `requestId` 的旧报告退回 FIFO 形状匹配：open 看 origin，reroll 要
 *      origin + only/refreshed 逐位一致；
 *   3. 弃权顺序：session-stopped > unattributed > panel-closed > stale-panel；
 *   4. 四种弃权原因各由一个真实场景可达（关闭后迟到 / 无在案 / 旧面板迟到 / 收工）；
 *   5. 合法报告（含面板重开后新请求的 reroll 与 open）必须被接受，不误伤回放。
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  REPORT_DROP_REASONS,
  REPORT_DROP_REASON_LABELS,
  consumePendingRecognition,
  decideReportGate,
  findPendingRecognition,
  recognitionRequestMatches,
  reportDropReasonLabel,
  type PendingRecognition,
} from './augment-report-gate.ts';

const OPEN_1: PendingRecognition = {
  requestId: 'rq-open-1',
  epoch: 1,
  origin: 'open',
  only: [],
};
const OPEN_2: PendingRecognition = {
  requestId: 'rq-open-2',
  epoch: 2,
  origin: 'open',
  only: [],
};
const REROLL_2_13: PendingRecognition = {
  requestId: 'rq-reroll-13',
  epoch: 2,
  origin: 'reroll',
  only: [1, 3],
};
const REROLL_2_13_B: PendingRecognition = {
  requestId: 'rq-reroll-13b',
  epoch: 2,
  origin: 'reroll',
  only: [1, 3],
};
const REROLL_2_2: PendingRecognition = {
  requestId: 'rq-reroll-2',
  epoch: 2,
  origin: 'reroll',
  only: [2],
};

test('recognitionRequestMatches：无 requestId 的旧报告退回形状匹配（open 只看 origin；reroll 要 only 与 refreshed 逐位一致）', () => {
  assert.equal(recognitionRequestMatches(OPEN_1, { origin: 'open', refreshed: [0, 1, 2] }), true);
  assert.equal(recognitionRequestMatches(OPEN_1, { origin: 'open', refreshed: [] }), true);
  assert.equal(recognitionRequestMatches(OPEN_1, { origin: 'reroll', refreshed: [1] }), false);

  assert.equal(recognitionRequestMatches(REROLL_2_13, { origin: 'reroll', refreshed: [1, 3] }), true);
  assert.equal(recognitionRequestMatches(REROLL_2_13, { origin: 'reroll', refreshed: [3, 1] }), false);
  assert.equal(recognitionRequestMatches(REROLL_2_13, { origin: 'reroll', refreshed: [1] }), false);
  assert.equal(recognitionRequestMatches(REROLL_2_13, { origin: 'reroll', refreshed: [1, 2] }), false);
  assert.equal(recognitionRequestMatches(REROLL_2_13, { origin: 'open', refreshed: [1, 3] }), false);

  // 空字符串不算关联号 → 仍走形状匹配
  assert.equal(recognitionRequestMatches(OPEN_1, { requestId: '', origin: 'open', refreshed: [] }), true);
});

test('recognitionRequestMatches/findPendingRecognition：带 requestId 只按号配对，不退回形状', () => {
  const ghost: PendingRecognition = { requestId: 'rq-ghost', epoch: 1, origin: 'open', only: [] };
  const pending: PendingRecognition[] = [ghost, OPEN_2];

  // 同形状：新 open 报告只命中新请求（下标 1），不会先吃到旧幽灵（下标 0）
  const freshReport = { requestId: 'rq-open-2', origin: 'open' as const, refreshed: [] };
  assert.equal(recognitionRequestMatches(ghost, freshReport), false);
  assert.equal(recognitionRequestMatches(OPEN_2, freshReport), true);
  assert.equal(findPendingRecognition(pending, freshReport), 1);
  // 旧幽灵自己的迟到报告命中它自己（下标 0），不被新报告或形状干扰
  const ghostReport = { requestId: 'rq-ghost', origin: 'open' as const, refreshed: [] };
  assert.equal(findPendingRecognition(pending, ghostReport), 0);
  // 未知/已销账的号 → -1（绝不退回形状匹配去误配同形状的在案请求）
  assert.equal(findPendingRecognition(pending, { requestId: 'rq-unknown', origin: 'open', refreshed: [] }), -1);
  assert.equal(findPendingRecognition(pending, { requestId: 'rq-unknown', origin: 'reroll', refreshed: [1, 3] }), -1);
  assert.equal(findPendingRecognition([OPEN_2], { requestId: 'rq-open-2', origin: 'open', refreshed: [] }), 0);
  // 号唯一证明归属：带合法号时以号为准，同样形状的 reroll 也靠号区分
  assert.equal(recognitionRequestMatches(OPEN_2, { requestId: 'rq-open-2', origin: 'reroll', refreshed: [0] }), true);
  const twoRerolls: PendingRecognition[] = [REROLL_2_13, REROLL_2_13_B];
  assert.equal(
    findPendingRecognition(twoRerolls, { requestId: 'rq-reroll-13b', origin: 'reroll', refreshed: [1, 3] }),
    1,
  );
  assert.equal(
    findPendingRecognition(twoRerolls, { requestId: 'rq-reroll-13', origin: 'reroll', refreshed: [1, 3] }),
    0,
  );
  // 旧报告（无号）在同样的账本上仍走形状 FIFO：命中第一笔同形状请求
  assert.equal(findPendingRecognition(pending, { origin: 'open', refreshed: [] }), 0);
});

test('findPendingRecognition：无 requestId 的旧报告按发出顺序 FIFO 配对；跳过形状不符的旧项；找不到 -1', () => {
  const pending: PendingRecognition[] = [OPEN_1, REROLL_2_13, OPEN_2, REROLL_2_13_B];

  // 第一个 open 报告配 OPEN_1，第二个 open 报告配 OPEN_2（中间的 reroll 被跳过但保留）
  assert.equal(findPendingRecognition(pending, { origin: 'open', refreshed: [] }), 0);
  assert.equal(findPendingRecognition(pending.slice(1), { origin: 'open', refreshed: [] }), 1);
  // 两次同形状 reroll：先来的报告配先登记的（下标 1），不是后登记的（下标 3）
  assert.equal(findPendingRecognition(pending, { origin: 'reroll', refreshed: [1, 3] }), 1);
  // 不同形状 reroll 配到自己的那笔
  assert.equal(findPendingRecognition(pending, { origin: 'reroll', refreshed: [2] }), -1);
  const withOther = [...pending, REROLL_2_2];
  assert.equal(findPendingRecognition(withOther, { origin: 'reroll', refreshed: [2] }), 4);

  // 空账 → 找不到
  assert.equal(findPendingRecognition([], { origin: 'open', refreshed: [] }), -1);
  // 只有 reroll 在案却来了 open → 找不到（不张冠李戴）
  assert.equal(findPendingRecognition([REROLL_2_13], { origin: 'open', refreshed: [] }), -1);
});

test('consumePendingRecognition：命中第 i 笔时把 0..i 一并销账（幽灵不留在队头）', () => {
  // 真实形态：幽灵是从未回执的旧面板整批 open（epoch 1），排在当前请求前面。
  // 无号旧报告的 reroll 跳过幽灵（形状不符），配到下标 1；销账后幽灵也被清掉，
  // 只留下命中项之后尚未轮到回执的 OPEN_2。
  const ghostRerollThenOpen: PendingRecognition[] = [
    { requestId: 'rq-ghost-reroll-1', epoch: 1, origin: 'reroll', only: [0] },
    OPEN_2,
  ];
  const ghostOpenThenReroll: PendingRecognition[] = [
    { requestId: 'rq-ghost-open-1', epoch: 1, origin: 'open', only: [] },
    REROLL_2_13,
    OPEN_2,
  ];
  const hit = findPendingRecognition(ghostOpenThenReroll, { origin: 'reroll', refreshed: [1, 3] });
  assert.equal(hit, 1);
  assert.deepEqual(consumePendingRecognition(ghostOpenThenReroll, hit), [OPEN_2]);

  // 另一种被跳过的幽灵：幽灵是 reroll，报告是 open
  const index = findPendingRecognition(ghostRerollThenOpen, { origin: 'open', refreshed: [] });
  assert.equal(index, 1);
  assert.deepEqual(consumePendingRecognition(ghostRerollThenOpen, index), []);

  // 队列里排在命中项之后的请求还没轮到回执，必须保留且顺序不变
  const pending: PendingRecognition[] = [OPEN_1, REROLL_2_13, OPEN_2, REROLL_2_13_B];
  assert.deepEqual(consumePendingRecognition(pending, 0), [REROLL_2_13, OPEN_2, REROLL_2_13_B]);
  assert.deepEqual(consumePendingRecognition(pending, 1), [OPEN_2, REROLL_2_13_B]);
  assert.deepEqual(consumePendingRecognition(pending, 2), [REROLL_2_13_B]);
  assert.deepEqual(consumePendingRecognition(pending, 3), []);
  // 入参不被修改（纯函数）
  assert.equal(pending.length, 4);

  // 无归属（-1）或越界：不动账本，返回新数组副本
  for (const miss of [-1, 4, 99]) {
    const after = consumePendingRecognition(pending, miss);
    assert.deepEqual(after, pending);
    assert.notEqual(after, pending);
  }
  assert.deepEqual(consumePendingRecognition([], 0), []);
  assert.deepEqual(consumePendingRecognition([], -1), []);
});

test('同形状幽灵：幽灵 open(epoch1) + 新面板 open(epoch2)，新报告按 requestId 命中新请求并通过门控', () => {
  const ghost: PendingRecognition = { requestId: 'rq-ghost-open', epoch: 1, origin: 'open', only: [] };
  const fresh: PendingRecognition = { requestId: 'rq-fresh-open', epoch: 2, origin: 'open', only: [] };
  const ledger: PendingRecognition[] = [ghost, fresh];

  // 旧幽灵的命令被窗口销毁静默丢掉；新面板 open 的合法报告带着新号回来
  const freshIndex = findPendingRecognition(ledger, {
    requestId: 'rq-fresh-open',
    origin: 'open',
    refreshed: [],
  });
  assert.equal(freshIndex, 1);
  const freshRequest = ledger[freshIndex];
  assert.ok(freshRequest !== undefined);
  assert.deepEqual(
    decideReportGate({ running: true, panelOpen: true, currentEpoch: 2, request: freshRequest }),
    { accept: true },
  );
  // 接受即销账：连同排在它前面的旧幽灵一起清掉（幽灵不会再回执）
  const afterFresh = consumePendingRecognition(ledger, freshIndex);
  assert.deepEqual(afterFresh, []);
  assert.equal(ledger.length, 2);

  // 若旧幽灵的回执反而迟到（仍是旧号）：它归旧幽灵 → stale-panel，且只销掉自己，新请求保留
  const staleIndex = findPendingRecognition(ledger, {
    requestId: 'rq-ghost-open',
    origin: 'open',
    refreshed: [],
  });
  assert.equal(staleIndex, 0);
  const staleRequest = ledger[staleIndex];
  assert.ok(staleRequest !== undefined);
  assert.deepEqual(
    decideReportGate({ running: true, panelOpen: true, currentEpoch: 2, request: staleRequest }),
    {
      accept: false,
      reason: 'stale-panel',
      detail: '请求属于旧面板 #1，当前已是面板 #2（迟到报告不得写进新面板）',
    },
  );
  const afterStale = consumePendingRecognition(ledger, staleIndex);
  assert.deepEqual(afterStale, [fresh]);
  // 新请求仍在案，随后它的报告照常被接受
  const freshAgain = findPendingRecognition(afterStale, {
    requestId: 'rq-fresh-open',
    origin: 'open',
    refreshed: [],
  });
  assert.equal(freshAgain, 0);
  assert.deepEqual(
    decideReportGate({ running: true, panelOpen: true, currentEpoch: 2, request: afterStale[freshAgain] ?? null }),
    { accept: true },
  );
  assert.deepEqual(consumePendingRecognition(afterStale, freshAgain), []);
});

test('带 requestId 的未知号 → unattributed；无号旧报告仍按形状命中账本（兼容路径）', () => {
  const ghost: PendingRecognition = { requestId: 'rq-ghost-open', epoch: 1, origin: 'open', only: [] };
  const fresh: PendingRecognition = { requestId: 'rq-fresh-open', epoch: 2, origin: 'open', only: [] };
  const ledger: PendingRecognition[] = [ghost, fresh];
  const unknownIndex = findPendingRecognition(ledger, {
    requestId: 'rq-never-issued',
    origin: 'open',
    refreshed: [],
  });
  assert.equal(unknownIndex, -1);
  assert.deepEqual(
    decideReportGate({ running: true, panelOpen: true, currentEpoch: 2, request: null }),
    {
      accept: false,
      reason: 'unattributed',
      detail: '找不到在案的识别请求与之配对（重复回调 / 跨会话迟到）',
    },
  );
  // 旧渲染端无号报告：只能按形状 FIFO 命中第一笔同形状请求（这里是旧幽灵 → stale-panel）
  const legacyIndex = findPendingRecognition(ledger, { origin: 'open', refreshed: [] });
  assert.equal(legacyIndex, 0);
  assert.deepEqual(
    decideReportGate({ running: true, panelOpen: true, currentEpoch: 2, request: ledger[legacyIndex] ?? null }),
    {
      accept: false,
      reason: 'stale-panel',
      detail: '请求属于旧面板 #1，当前已是面板 #2（迟到报告不得写进新面板）',
    },
  );
});

test('decideReportGate：四种弃权原因各由真实场景可达', () => {
  // 1) 收工后的迟到回调
  assert.deepEqual(
    decideReportGate({ running: false, panelOpen: false, currentEpoch: 1, request: null }),
    {
      accept: false,
      reason: 'session-stopped',
      detail: '报告到达时链路已停止（收工后的迟到回调）',
    },
  );
  // 2) 窗口重建期间那条命令被静默丢掉：账上有它的请求，但渲染端从没回；
  //    后续报告带未知号 → 配不上它 → unattributed
  const staleGhost: PendingRecognition = {
    requestId: 'rq-stale-ghost',
    epoch: 1,
    origin: 'reroll',
    only: [0],
  };
  const index = findPendingRecognition([staleGhost], {
    requestId: 'rq-from-nowhere',
    origin: 'open',
    refreshed: [],
  });
  assert.equal(index, -1);
  const unattributed = decideReportGate({
    running: true,
    panelOpen: true,
    currentEpoch: 1,
    request: null,
  });
  assert.equal(unattributed.accept, false);
  assert.equal(unattributed.accept ? '' : unattributed.reason, 'unattributed');

  // 3) 面板在报告到达前已关
  const closed = decideReportGate({
    running: true,
    panelOpen: false,
    currentEpoch: 1,
    request: OPEN_1,
  });
  assert.equal(closed.accept, false);
  assert.equal(closed.accept ? '' : closed.reason, 'panel-closed');

  // 4) 面板关闭后重开（新 epoch），旧面板的报告才回来
  const stale = decideReportGate({
    running: true,
    panelOpen: true,
    currentEpoch: 2,
    request: OPEN_1,
  });
  assert.equal(stale.accept, false);
  assert.equal(stale.accept ? '' : stale.reason, 'stale-panel');
});

test('decideReportGate：优先级 session-stopped > unattributed > panel-closed > stale-panel', () => {
  // 链路已停：哪怕请求也在案
  const stopped = decideReportGate({
    running: false,
    panelOpen: false,
    currentEpoch: 2,
    request: OPEN_1,
  });
  assert.equal(stopped.accept ? '' : stopped.reason, 'session-stopped');
  // 找不到在案请求：压过"面板已关 / 旧代号"
  const unattributed = decideReportGate({
    running: true,
    panelOpen: false,
    currentEpoch: 2,
    request: null,
  });
  assert.equal(unattributed.accept ? '' : unattributed.reason, 'unattributed');
  // 请求在案但面板已关：压过 stale-panel（旧请求 + 面板关 → 先报已关）
  const closed = decideReportGate({
    running: true,
    panelOpen: false,
    currentEpoch: 2,
    request: OPEN_1,
  });
  assert.equal(closed.accept ? '' : closed.reason, 'panel-closed');
  // 面板开着、请求属于当前代号 → 通过
  assert.deepEqual(
    decideReportGate({ running: true, panelOpen: true, currentEpoch: 2, request: OPEN_2 }),
    { accept: true },
  );
});

test('合法报告不被误伤：当前面板的 open 与 reroll 都接受', () => {
  assert.deepEqual(
    decideReportGate({ running: true, panelOpen: true, currentEpoch: 1, request: OPEN_1 }),
    { accept: true },
  );
  assert.deepEqual(
    decideReportGate({
      running: true,
      panelOpen: true,
      currentEpoch: 2,
      request: REROLL_2_13,
    }),
    { accept: true },
  );
  // 新面板重开（epoch 1 → 2）后，针对新面板发出的 open 必须在案且被接受
  assert.deepEqual(
    decideReportGate({ running: true, panelOpen: true, currentEpoch: 2, request: OPEN_2 }),
    { accept: true },
  );
});

test('原因码词表：四个原因都有非空人读短语', () => {
  for (const reason of REPORT_DROP_REASONS) {
    assert.ok(reportDropReasonLabel(reason).length > 0, reason);
    assert.equal(REPORT_DROP_REASON_LABELS[reason], reportDropReasonLabel(reason));
  }
  assert.equal(REPORT_DROP_REASONS.length, 4);
});
