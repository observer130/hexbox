/**
 * 神经网络 OCR 有界重试/熔断策略单测。
 *
 * 锁住三件事：瞬时失败后先冷却再试而不是一次永久禁用；连续失败有上限、冷却指数退避
 * 并封顶；reset（新会话 / 停止 / 面板关闭）清空预算，迟到的旧请求不能污染新状态。
 */

import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

const browserEntry = pathToFileURL(resolve('../../packages/vision/src/browser.ts')).href;
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@hexbox/vision/browser') return { url: browserEntry, shortCircuit: true };
    return nextResolve(specifier, context);
  },
});

// worker.ts 是浏览器模块：单测只加载其纯策略导出，先提供它初始化读取的最小宿主全局。
const host = globalThis as unknown as Record<string, unknown>;
const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
const previousDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
host['window'] = { augmentWorkerApi: undefined };
host['document'] = { getElementById: () => null };

let worker: typeof import('./worker.ts');
try {
  worker = await import('./worker.ts');
} finally {
  hooks.deregister();
  if (previousWindow) Object.defineProperty(globalThis, 'window', previousWindow);
  else delete host['window'];
  if (previousDocument) Object.defineProperty(globalThis, 'document', previousDocument);
  else delete host['document'];
}

const {
  NEURAL_OCR_BASE_COOLDOWN_MS,
  NEURAL_OCR_MAX_CONSECUTIVE_FAILURES,
  NEURAL_OCR_MAX_COOLDOWN_MS,
  createNeuralOcrRetryGate,
} = worker;

test('默认策略：失败后冷却重试，连续三次才熔断，不因一次超时/异常永久禁用', () => {
  assert.equal(NEURAL_OCR_MAX_CONSECUTIVE_FAILURES, 3);
  assert.equal(NEURAL_OCR_BASE_COOLDOWN_MS, 1_000);
  assert.equal(NEURAL_OCR_MAX_COOLDOWN_MS, 10_000);

  const gate = createNeuralOcrRetryGate();
  let now = 100;
  let attempt = gate.tryBegin(now);
  assert.ok(attempt);
  assert.deepEqual(gate.recordFailure(attempt, now), {
    kind: 'cooldown',
    consecutiveFailures: 1,
    cooldownMs: 1_000,
  });
  assert.equal(gate.tryBegin(now + 999), null);
  assert.deepEqual(gate.retryBlock(now + 999), { kind: 'cooldown', remainingMs: 1 });

  now += 1_000;
  attempt = gate.tryBegin(now);
  assert.ok(attempt);
  assert.deepEqual(gate.recordFailure(attempt, now), {
    kind: 'cooldown',
    consecutiveFailures: 2,
    cooldownMs: 2_000,
  });
  assert.equal(gate.tryBegin(now + 1_999), null);

  now += 2_000;
  attempt = gate.tryBegin(now);
  assert.ok(attempt);
  assert.deepEqual(gate.recordFailure(attempt, now), {
    kind: 'circuit-open',
    consecutiveFailures: 3,
  });
  assert.equal(gate.tryBegin(now + 1_000_000), null);
  assert.deepEqual(gate.retryBlock(now + 1_000_000), { kind: 'disabled' });
});

test('冷却指数退避并封顶，达到上限后熔断', () => {
  const gate = createNeuralOcrRetryGate({
    maxConsecutiveFailures: 4,
    baseCooldownMs: 1_000,
    maxCooldownMs: 1_500,
  });
  let now = 0;
  const delays: number[] = [];
  for (let i = 0; i < 3; i++) {
    const attempt = gate.tryBegin(now);
    assert.ok(attempt);
    const outcome = gate.recordFailure(attempt, now);
    assert.equal(outcome.kind, 'cooldown');
    if (outcome.kind !== 'cooldown') throw new Error('unreachable');
    delays.push(outcome.cooldownMs);
    assert.equal(gate.tryBegin(now + outcome.cooldownMs - 1), null);
    now += outcome.cooldownMs;
  }
  assert.deepEqual(delays, [1_000, 1_500, 1_500]);
  const last = gate.tryBegin(now);
  assert.ok(last);
  assert.deepEqual(gate.recordFailure(last, now), { kind: 'circuit-open', consecutiveFailures: 4 });
});

test('成功清零失败计数与冷却；下一次再失败从第一次退避重新计', () => {
  const gate = createNeuralOcrRetryGate();
  const first = gate.tryBegin(0);
  assert.ok(first);
  assert.equal(gate.recordFailure(first, 0).kind, 'cooldown');

  assert.equal(gate.tryBegin(500), null);
  const second = gate.tryBegin(1_000);
  assert.ok(second);
  assert.equal(gate.recordSuccess(second), true);
  assert.equal(gate.retryBlock(1_000), null);
  assert.ok(gate.tryBegin(1_000));

  const third = gate.tryBegin(1_000);
  assert.ok(third);
  assert.deepEqual(gate.recordFailure(third, 1_000), {
    kind: 'cooldown',
    consecutiveFailures: 1,
    cooldownMs: 1_000,
  });
});

test('reset 清空熔断/计数；reset 之前发出的迟到失败/成功回执不改变新面板状态', () => {
  const gate = createNeuralOcrRetryGate();
  let now = 0;
  for (let i = 0; i < 3; i++) {
    const attempt = gate.tryBegin(now);
    assert.ok(attempt);
    const outcome = gate.recordFailure(attempt, now);
    if (outcome.kind === 'cooldown') now += outcome.cooldownMs;
  }
  assert.deepEqual(gate.retryBlock(now), { kind: 'disabled' });
  const stale = { generation: 0 };
  assert.deepEqual(gate.recordFailure(stale, now), { kind: 'ignored' });
  assert.deepEqual(gate.retryBlock(now), { kind: 'disabled' });

  gate.reset();
  assert.equal(gate.retryBlock(now), null);
  const fresh = gate.tryBegin(now);
  assert.ok(fresh);

  // 旧面板在途请求此刻才失败/成功：忽略失败，成功也不能清掉新面板的计数与冷却。
  assert.deepEqual(gate.recordFailure(stale, now), { kind: 'ignored' });
  assert.deepEqual(gate.recordFailure(fresh, now), {
    kind: 'cooldown',
    consecutiveFailures: 1,
    cooldownMs: 1_000,
  });
  assert.equal(gate.recordSuccess(stale), false);
  assert.deepEqual(gate.retryBlock(now + 500), { kind: 'cooldown', remainingMs: 500 });
});
