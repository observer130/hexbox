/**
 * 局内海克斯链路的启动编排（不依赖 Electron，可被 Node 单测直接驱动）。
 *
 * 录制是可选诊断能力：目录/元数据写入可能在启动时同步抛错。录制器仍然要在
 * `controller.start()` 之前创建（否则会丢掉第一次 2999 采样），但录制失败只能
 * 降级为“本局不录制”，绝不能挡住 controller 启动或把 `augmentState` 留在
 * `starting`。这里统一保证这条边界，主进程只注入控制器与录制器的实际动作。
 */

import type { AugmentChainState } from '@hexbox/vision';
import type { AugmentCaptureState } from './augment-controller.ts';
import type { SessionRecorder } from './session-recorder.ts';

export type AugmentStartOutcome = 'running' | 'failed' | 'stale';

export interface AugmentStartFlow {
  readonly stage: string;
  readonly token: number;
  readonly recordingEnabled: boolean;
  /** 本局启动前是否已有录制器（正常为否；存在时不再建第二个）。 */
  readonly hasRecorder: boolean;
  /** 本局是否已经因录制器失败明确降级（同局不再重试创建）。 */
  readonly recordingUnavailable: boolean;
  readonly createRecorder: () => SessionRecorder;
  readonly onRecorderCreated: (recorder: SessionRecorder) => void;
  readonly onRecordingUnavailable: () => void;
  readonly startController: (token: number) => Promise<AugmentCaptureState>;
  readonly stopController: (reason: string, token: number) => void;
  readonly setState: (state: AugmentChainState) => void;
  readonly isStale: (token: number) => boolean;
  readonly ensureRecorderMetadata: () => void;
  readonly log?: (line: string) => void;
  readonly warn?: (line: string) => void;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * 尝试创建录制器；创建（含首份 session.json 写入）失败只告警并返回 null。
 * 错误文本保留下来，方便在启用录制却看不到会话目录时判断是权限、磁盘还是路径问题。
 */
export function tryCreateSessionRecorder(
  create: () => SessionRecorder,
  warn: (line: string) => void,
): SessionRecorder | null {
  try {
    return create();
  } catch (error) {
    warn(
      `[hexbox] ⚠ 会话录制器创建失败：${errorMessage(error)}` +
        ' → 本局不录制（局内识别与标签照常）',
    );
    return null;
  }
}

/**
 * 建立录制器（失败可降级）→ 启动控制器 → 按结果落 `running`/`failed`。
 * 会话过期检查与旧实现一致：在途启动只作废自己，不碰当前代。
 */
export async function startAugmentSession(deps: AugmentStartFlow): Promise<AugmentStartOutcome> {
  const log = deps.log ?? ((line: string) => console.log(line));
  const warn = deps.warn ?? ((line: string) => console.warn(line));
  let recordingUnavailable = deps.recordingUnavailable;

  if (deps.recordingEnabled && !deps.hasRecorder && !deps.recordingUnavailable) {
    const recorder = tryCreateSessionRecorder(deps.createRecorder, warn);
    if (recorder) deps.onRecorderCreated(recorder);
    else {
      recordingUnavailable = true;
      deps.onRecordingUnavailable();
    }
  }

  log(
    `[hexbox] 进入对局（${deps.stage}）→ 启动局内海克斯链路（常态零取帧：API 触发 + 常驻屏幕流）`,
  );

  let state: AugmentCaptureState;
  try {
    state = await deps.startController(deps.token);
  } catch (error) {
    if (deps.isStale(deps.token)) return 'stale';
    deps.setState('failed');
    warn(`[hexbox] 局内海克斯链路启动异常：${errorMessage(error)}`);
    deps.stopController('启动异常', deps.token);
    return 'failed';
  }

  if (deps.isStale(deps.token)) {
    log(
      `[hexbox] ⏹ 忽略已作废的启动结果（令牌 ${deps.token} ≠ 当前会话）` +
        ' —— 不碰当前会话的流与标签',
    );
    return 'stale';
  }

  if (state === 'stream') {
    deps.setState('running');
    log('[hexbox] 局内海克斯链路已就绪（面板开边沿才取帧；关闭边沿立刻清空标签）');
    if (!recordingUnavailable) {
      try {
        deps.ensureRecorderMetadata();
      } catch (error) {
        deps.onRecordingUnavailable();
        warn(
          `[hexbox] ⚠ 会话录制器更新失败：${errorMessage(error)}` +
            ' → 本局不录制（局内识别与标签照常）',
        );
      }
    }
    return 'running';
  }

  deps.setState('failed');
  warn(
    '⚠ 局内海克斯链路未能启动（常驻屏幕流不可用，详见上面带 ⚠ 的日志）\n' +
      '         → 本局只显示选人标签；下一局会重试',
  );
  deps.stopController('屏幕流不可用', deps.token);
  return 'failed';
}
