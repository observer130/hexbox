/**
 * `startAugmentSession` 的回归测试。
 *
 * 锁定的真实缺陷：录制器创建发生在 controller.start() 之前；目录不可写时
 * `createSessionRecorder` 同步抛错，旧调用链直接跳进 pollLoop 兜底，控制器
 * 从未启动，而状态已提前写成 starting，整局识别停摆。录制是可选能力，失败
 * 只能让本局不录制，必须继续启动识别并把状态推进到 running/failed。
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { AugmentChainState } from '@hexbox/vision';

import {
  startAugmentSession,
  type AugmentStartFlow,
} from './augment-start-flow.ts';
import type { AugmentCaptureState } from './augment-controller.ts';
import type { SessionRecorder } from './session-recorder.ts';

interface HarnessOptions {
  readonly token?: number;
  readonly recordingEnabled?: boolean;
  readonly recordingUnavailable?: boolean;
  readonly createRecorder?: () => SessionRecorder;
  readonly startController?: (token: number) => Promise<AugmentCaptureState>;
  readonly isStale?: (token: number) => boolean;
}

function fakeRecorder(): SessionRecorder {
  return {} as unknown as SessionRecorder;
}

function makeHarness(options: HarnessOptions = {}) {
  const h = {
    state: 'starting' as AugmentChainState,
    unavailable: options.recordingUnavailable ?? false,
    recorder: null as SessionRecorder | null,
    createCalls: 0,
    startTokens: [] as number[],
    stopCalls: [] as Array<{ reason: string; token: number }>,
    metadataCalls: 0,
    logs: [] as string[],
    warns: [] as string[],
    events: [] as string[],
  };
  const flow: AugmentStartFlow = {
    stage: 'InProgress',
    token: options.token ?? 1,
    recordingEnabled: options.recordingEnabled ?? true,
    hasRecorder: false,
    recordingUnavailable: h.unavailable,
    createRecorder: () => {
      h.createCalls++;
      h.events.push('create-recorder');
      return (options.createRecorder ?? fakeRecorder)();
    },
    onRecorderCreated: (recorder) => {
      h.recorder = recorder;
    },
    onRecordingUnavailable: () => {
      h.unavailable = true;
    },
    startController: async (token) => {
      h.startTokens.push(token);
      h.events.push('start-controller');
      return options.startController ? options.startController(token) : 'stream';
    },
    stopController: (reason, token) => {
      h.stopCalls.push({ reason, token });
    },
    setState: (state) => {
      h.state = state;
    },
    isStale: options.isStale ?? (() => false),
    ensureRecorderMetadata: () => {
      h.metadataCalls++;
      h.events.push('ensure-metadata');
    },
    log: (line) => h.logs.push(line),
    warn: (line) => h.warns.push(line),
  };
  return { flow, h };
}

test('录制器创建同步抛错：仍启动控制器，状态到 running，本局只降级录制', async () => {
  const { flow, h } = makeHarness({
    token: 7,
    createRecorder: () => {
      throw new Error('EACCES: mkdir session-20261222');
    },
  });

  assert.equal(await startAugmentSession(flow), 'running');
  assert.equal(h.state, 'running');
  assert.deepEqual(h.startTokens, [7], '录制失败后 controller.start 仍必须被调用');
  assert.equal(h.unavailable, true);
  assert.equal(h.recorder, null);
  assert.equal(h.createCalls, 1);
  assert.equal(h.metadataCalls, 0, '本局已降级后不再尝试补写录制元数据');
  assert.equal(h.stopCalls.length, 0);
  assert.match(h.warns.join('\n'), /会话录制器创建失败.*EACCES.*本局不录制/);
  assert.match(h.logs.join('\n'), /启动局内海克斯链路/);
});

test('录制失败且控制器返回 unavailable：状态落 failed 并停掉本代，不卡在 starting', async () => {
  const { flow, h } = makeHarness({
    token: 8,
    createRecorder: () => {
      throw new Error('ENOSPC: no space left on device');
    },
    startController: async () => 'unavailable',
  });

  assert.equal(await startAugmentSession(flow), 'failed');
  assert.equal(h.state, 'failed');
  assert.deepEqual(h.startTokens, [8]);
  assert.deepEqual(h.stopCalls, [{ reason: '屏幕流不可用', token: 8 }]);
  assert.equal(h.unavailable, true);
});

test('录制失败且 controller.start 拒绝：状态落 failed 并走启动异常收尾', async () => {
  const { flow, h } = makeHarness({
    token: 9,
    createRecorder: () => {
      throw new Error('EROFS: read-only file system');
    },
    startController: async () => {
      throw new Error('screen stream exploded');
    },
  });

  assert.equal(await startAugmentSession(flow), 'failed');
  assert.equal(h.state, 'failed');
  assert.deepEqual(h.startTokens, [9]);
  assert.deepEqual(h.stopCalls, [{ reason: '启动异常', token: 9 }]);
  assert.match(h.warns.join('\n'), /启动异常.*screen stream exploded/);
});

test('录制器成功：先建录制器再启动，running 后补写元数据', async () => {
  const recorder = fakeRecorder();
  const { flow, h } = makeHarness({
    token: 10,
    createRecorder: () => recorder,
  });

  assert.equal(await startAugmentSession(flow), 'running');
  assert.deepEqual(h.events, ['create-recorder', 'start-controller', 'ensure-metadata']);
  assert.equal(h.recorder, recorder);
  assert.equal(h.state, 'running');
  assert.equal(h.unavailable, false);
  assert.equal(h.metadataCalls, 1);
  assert.equal(h.warns.length, 0);
});

test('录制关闭：不创建录制器但仍启动控制器并进入 running', async () => {
  const { flow, h } = makeHarness({ token: 11, recordingEnabled: false });

  assert.equal(await startAugmentSession(flow), 'running');
  assert.equal(h.createCalls, 0);
  assert.deepEqual(h.startTokens, [11]);
  assert.equal(h.state, 'running');
});

test('同局已标记降级不再创建；下一局换令牌后允许重新尝试录制', async () => {
  const sameSession = makeHarness({
    token: 12,
    recordingUnavailable: true,
    createRecorder: () => {
      throw new Error('must not retry in the same session');
    },
  });
  assert.equal(await startAugmentSession(sameSession.flow), 'running');
  assert.equal(sameSession.h.createCalls, 0);
  assert.equal(sameSession.h.state, 'running');

  const nextSession = makeHarness({ token: 13, recordingUnavailable: false });
  assert.equal(await startAugmentSession(nextSession.flow), 'running');
  assert.equal(nextSession.h.createCalls, 1);
  assert.notEqual(nextSession.h.recorder, null);
});

test('在途启动作废：成功结果不改状态、不补写元数据', async () => {
  const deferred: { resolve: ((state: AugmentCaptureState) => void) | null } = { resolve: null };
  let stale = false;
  const { flow, h } = makeHarness({
    token: 14,
    isStale: () => stale,
    startController: () =>
      new Promise<AugmentCaptureState>((resolve) => {
        deferred.resolve = resolve;
      }),
  });

  const running = startAugmentSession(flow);
  assert.deepEqual(h.startTokens, [14]);
  assert.equal(h.state, 'starting');
  // 期间已离开 / 已换新会话：主进程自己的状态先被新一轮改掉
  h.state = 'idle';
  stale = true;
  deferred.resolve?.('stream');
  assert.equal(await running, 'stale');
  assert.equal(h.state, 'idle', '作废的启动结果不能把状态改回 running');
  assert.equal(h.metadataCalls, 0);
  assert.equal(h.stopCalls.length, 0, '作废的启动不能停掉当前代');
});
