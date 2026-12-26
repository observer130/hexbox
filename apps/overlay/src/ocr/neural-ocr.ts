/**
 * 神经网络 OCR 运行时（主进程 / 回放共用）
 *
 * 纯算法在 `@hexbox/vision/augment-ocr-neural.ts`（预处理 / 闭集 CTC / 阈值）；
 * 本文件只做"加载 ONNX Runtime + 模型 + 字典，并把几张名字带变成名字"。
 *
 * ⚠️ 两个运行时约束（真机/打包相关）：
 *   · `onnxruntime-node` 是原生模块，**不能**打包进 esbuild bundle，也不适合放进
 *     asar —— 构建脚本把它按平台复制到 `dist/native/onnxruntime-node`，这里用
 *     `createRequire` 从**绝对目录**加载；开发版与打包版路径都由调用方给。
 *   · Windows 预编译的 ORT **不支持 CUDA**（CUDA EP 只有 Linux）；Windows 可用
 *     CPU / DirectML。本任务 3 条小文本行用 CPU 已足够（实测 ~5.5ms/行），
 *     所以默认 CPU；`executionProviders` 允许显式传 `dml` 做可选加速。
 *
 * 模型输出是**已 softmax 的逐帧概率**（不是 logits）；`resolveNeuralName` 按这个
 * 前提计算 CTC 对数似然 —— 不要把这里改成 softmax 两次。
 *
 * 失败合同（运行时/IPC 边界，2026-12）：
 *   · 输入与输出都在本模块校验：坏名字带 → `invalid-input`；空/异常形状/非有限 pred
 *     → `invalid-output`；ONNX run 抛错 → `run-failed`；不会再让 NaN/Inf 分数或错位
 *     张量流到上层。
 *   · 每次 `recognize()` 有独立超时与取消；`close()` 立即取消在途等待、保证之后不再
 *     启动新 run，等在途 `session.run` 收尾后只释放一次 session。初始化途中关闭时，
 *     晚到的 session 会在创建后立即释放。
 *   · 失败日志只含有限错误码 + 有界 detail，并按时间窗限频；不记录向量、名字数组。
 *   · 运行时（ORT/文件读取）、时钟与定时器可注入，`neural-ocr.test.ts` 用假实现
 *     覆盖超时/取消/关闭/坏输出，不需要真的 ORT 原生模块。
 */

import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';

import {
  buildNameLexicon,
  isStatAnvilName,
  parsePpOcrDict,
  prepareNeuralName,
  resolveNeuralName,
  type AugmentNameKind,
  type AugmentNameMatch,
  type GrayNameBand,
  type NameLexicon,
  type PreparedNeuralName,
} from '@hexbox/vision';

/** 只用于真实加载的 ORT 类型引用；运行时通过绝对路径 require，避免打进 bundle。 */
type OrtModule = typeof import('onnxruntime-node');

export const NEURAL_OCR_DEFAULT_TIMEOUT_MS = 5_000;
export const NEURAL_OCR_DEFAULT_WARMUP_TIMEOUT_MS = 15_000;
export const NEURAL_OCR_FAILURE_LOG_INTERVAL_MS = 10_000;
export const NEURAL_OCR_MAX_BANDS = 16;
export const NEURAL_OCR_MAX_BAND_PIXELS = 4_000_000;
export const NEURAL_OCR_MAX_PRED_STEPS = 4_096;
export const NEURAL_OCR_MAX_PRED_CLASSES = 65_536;
export const NEURAL_OCR_MAX_PRED_CELLS = 8_000_000;

/** 所有会经过失败日志 / IPC reason 的错误码（有限闭集，便于定位与限频）。 */
export const NEURAL_OCR_ERROR_CODES = [
  'closed',
  'cancelled',
  'timeout',
  'init',
  'invalid-input',
  'invalid-output',
  'run-failed',
  'internal',
] as const;

export type NeuralOcrErrorCode = (typeof NEURAL_OCR_ERROR_CODES)[number];

const MAX_ERROR_DETAIL_CHARS = 160;
const MAX_MATCH_NAME_CHARS = 200;

function boundedText(raw: string, maxChars: number): string {
  const oneLine = raw.replace(/\s+/g, ' ').trim();
  return oneLine.length > maxChars ? `${oneLine.slice(0, maxChars)}…` : oneLine;
}

function describeThrown(err: unknown): string {
  if (err instanceof Error) return err.message || err.name;
  if (typeof err === 'object' && err !== null) {
    const message = (err as { message?: unknown }).message;
    if (typeof message === 'string' && message.length > 0) return message;
  }
  try {
    return String(err);
  } catch {
    return '未知错误';
  }
}

/** 受控失败：`code` 稳定可判，message 始终带有限 code，detail 有界。 */
export class NeuralOcrError extends Error {
  readonly code: NeuralOcrErrorCode;

  constructor(code: NeuralOcrErrorCode, detail: string, options?: ErrorOptions) {
    const safeDetail = boundedText(detail, MAX_ERROR_DETAIL_CHARS) || '神经网络 OCR 失败';
    super(`${safeDetail}（code=${code}）`, options);
    this.name = 'NeuralOcrError';
    this.code = code;
  }
}

function isErrorCode(value: unknown): value is NeuralOcrErrorCode {
  return typeof value === 'string' && (NEURAL_OCR_ERROR_CODES as readonly string[]).includes(value);
}

/** 把任意抛出物格式化为有界、带错误码的 reason（IPC 边界用；未知错误归 `internal`）。 */
export function formatNeuralOcrFailure(err: unknown): string {
  if (err instanceof NeuralOcrError) return boundedText(err.message, 240);
  const rawCode = typeof err === 'object' && err !== null ? (err as { code?: unknown }).code : undefined;
  const code: NeuralOcrErrorCode = isErrorCode(rawCode) ? rawCode : 'internal';
  const rawMessage = describeThrown(err);
  return new NeuralOcrError(code, `神经网络 OCR 异常：${rawMessage}`).message;
}

function toControlledError(err: unknown): NeuralOcrError {
  if (err instanceof NeuralOcrError) return err;
  return new NeuralOcrError('internal', `神经网络 OCR 内部异常：${describeThrown(err)}`);
}

function resolveTimeout(value: number | undefined, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return fallback;
  return Math.min(Math.ceil(value), 2_147_483_647);
}

function normalizeProviders(configured: readonly string[] | undefined): readonly string[] {
  if (configured === undefined) return ['cpu'];
  const valid = configured
    .filter((provider): provider is string => typeof provider === 'string')
    .map((provider) => provider.trim())
    .filter((provider) => provider.length > 0 && provider.length <= 32)
    .slice(0, 4);
  return valid.length > 0 ? valid : ['cpu'];
}

function modelDisplayName(modelPath: string): string {
  const name = modelPath.split(/[\\/]/).pop() ?? '';
  return boundedText(name, 80) || '模型';
}

/** 可注入的定时器（假时钟测试用；默认走全局 setTimeout/clearTimeout）。 */
export interface NeuralOcrTimer {
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

const defaultTimer: NeuralOcrTimer = {
  setTimeout: (callback, ms) => globalThis.setTimeout(callback, ms),
  clearTimeout: (handle) => {
    globalThis.clearTimeout(handle as Parameters<typeof globalThis.clearTimeout>[0]);
  },
};

/** 只描述适配器实际用到的 ORT 表面，便于注入假实现。 */
export interface NeuralOrtSessionLike {
  readonly inputNames: readonly string[];
  readonly outputNames: readonly string[];
  run(feeds: Readonly<Record<string, unknown>>): Promise<unknown>;
  release(): Promise<void>;
}

export type NeuralOrtTensorFactory = new (
  type: 'float32',
  data: Float32Array,
  dims: readonly number[],
) => unknown;

export interface NeuralOrtModuleLike {
  readonly Tensor: NeuralOrtTensorFactory;
  readonly InferenceSession: {
    create(
      model: Uint8Array,
      options: { readonly executionProviders: readonly string[] },
    ): Promise<NeuralOrtSessionLike>;
  };
}

/** 运行时依赖（默认用 fs + onnxruntime-node；纯单测注入假 ORT/假字典/假模型）。 */
export interface NeuralOcrRuntime {
  loadOrt(nativeModuleDir: string): unknown;
  readText(path: string): string;
  readBinary(path: string): Uint8Array;
}

export interface NeuralOcrOptions {
  /** `ppocrv5-ch-mobile-rec.onnx` 的绝对路径。 */
  readonly modelPath: string;
  /** 模型配套字典的绝对路径。 */
  readonly dictionaryPath: string;
  /**
   * `onnxruntime-node` 包所在的**父目录**（即 `dist/native/`）。
   *
   * 目录布局：`<nativeModuleDir>/onnxruntime-node/` 与
   * `<nativeModuleDir>/node_modules/onnxruntime-common/`。
   */
  readonly nativeModuleDir: string;
  /**
   * 已知名字（闭集解码用）：`dataset.hextechs` 的海克斯（正数 id）+ 属性锻造器
   * 实拍白名单（`augmentId:null, kind:'stat-anvil'`，来自 `STAT_ANVIL_LEXICON_NAMES`，
   * **不写进 dataset**）。两类共用同一套 CTC 打分与阈值。
   */
  readonly names: readonly {
    readonly augmentId: number | null;
    readonly name: string;
    readonly kind?: AugmentNameKind;
  }[];
  /** ORT execution providers，默认 `['cpu']`；可传 `['dml','cpu']`。 */
  readonly executionProviders?: readonly string[];
  /** 单次 `recognize()` 的默认超时（毫秒，含懒加载初始化与全部名字带）；默认 5000。 */
  readonly timeoutMs?: number;
  /** `warmUp()` 的超时（毫秒）；默认 15000。 */
  readonly warmUpTimeoutMs?: number;
  /** 日志/耗时时钟（测试可注入，用于失败日志限频）。 */
  readonly now?: () => number;
  /** 定时器（测试可注入假时钟）。 */
  readonly timer?: NeuralOcrTimer;
  /** 运行时依赖注入（测试可只替换部分）。 */
  readonly runtime?: Partial<NeuralOcrRuntime>;
  readonly log?: (message: string) => void;
}

export interface NeuralOcrRecognizeOptions {
  /** 外部取消信号：触发后本次请求以 `cancelled` reject，不产生结果。 */
  readonly signal?: AbortSignal;
  /** 覆盖本次请求的超时（毫秒，含等待初始化与全部名字带）。 */
  readonly timeoutMs?: number;
}

export interface NeuralAugmentOcr {
  /** 懒加载模型并返回是否可用（失败返回 false，不抛）。 */
  warmUp(): Promise<boolean>;
  /**
   * 逐张识别名字带；模型初始化失败/超时/被取消/输出非法会以受控 `NeuralOcrError`
   * reject（调用方回退模板匹配），绝不返回猜测结果。
   */
  recognize(
    bands: readonly GrayNameBand[],
    options?: NeuralOcrRecognizeOptions,
  ): Promise<readonly (AugmentNameMatch | null)[]>;
  /** 幂等关闭：取消在途请求、等在途 run 收尾、释放 session 一次。 */
  close(): Promise<void>;
}

/** 从 `<nativeModuleDir>/onnxruntime-node` 加载原生模块。 */
function loadOrt(nativeModuleDir: string): OrtModule {
  const packageDir = join(nativeModuleDir, 'onnxruntime-node');
  // createRequire 只要求 anchor 是绝对路径（文件不必存在）
  const req = createRequire(join(packageDir, 'package.json'));
  return req(packageDir) as OrtModule;
}

function isOrtModule(value: unknown): value is NeuralOrtModuleLike {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as { Tensor?: unknown; InferenceSession?: unknown };
  if (typeof candidate.Tensor !== 'function') return false;
  if (typeof candidate.InferenceSession !== 'object' || candidate.InferenceSession === null) return false;
  return typeof (candidate.InferenceSession as { create?: unknown }).create === 'function';
}

/** 校验并规范化单张名字带（不信任渲染端/IPC 字段类型）。 */
function parseBand(value: unknown): GrayNameBand | null {
  if (typeof value !== 'object' || value === null) return null;
  const band = value as { width?: unknown; height?: unknown; gray?: unknown };
  const { width, height, gray } = band;
  if (typeof width !== 'number' || !Number.isSafeInteger(width) || width <= 0) return null;
  if (typeof height !== 'number' || !Number.isSafeInteger(height) || height <= 0) return null;
  if (width * height > NEURAL_OCR_MAX_BAND_PIXELS) return null;
  if (!(gray instanceof Uint8Array) && !(gray instanceof Uint8ClampedArray)) return null;
  if (gray.length !== width * height) return null;
  return { width, height, gray };
}

/**
 * IPC 名字带参数校验：1..16 张、正整数尺寸、灰度长度恰为 width*height、像素总量有界。
 * 返回剥掉多余字段的新数组；任何坏形状返回 null。
 */
export function parseNeuralNameBands(raw: unknown): readonly GrayNameBand[] | null {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > NEURAL_OCR_MAX_BANDS) return null;
  const out: GrayNameBand[] = [];
  for (const item of raw) {
    const band = parseBand(item);
    if (band === null) return null;
    out.push(band);
  }
  return out;
}

function validateBands(bands: readonly GrayNameBand[]): readonly GrayNameBand[] {
  if (!Array.isArray(bands)) throw new NeuralOcrError('invalid-input', '名字带参数不是数组');
  if (bands.length > NEURAL_OCR_MAX_BANDS) {
    throw new NeuralOcrError('invalid-input', `名字带数量超过上限（>${NEURAL_OCR_MAX_BANDS}）`);
  }
  const out: GrayNameBand[] = [];
  for (let i = 0; i < bands.length; i++) {
    const band = parseBand((bands as readonly unknown[])[i]);
    if (band === null) throw new NeuralOcrError('invalid-input', `第 ${i + 1} 张名字带格式非法`);
    out.push(band);
  }
  return out;
}

function prepareBand(band: GrayNameBand): PreparedNeuralName | null {
  try {
    return prepareNeuralName(band);
  } catch (err) {
    throw new NeuralOcrError('invalid-input', `名字带预处理失败：${describeThrown(err)}`);
  }
}

interface CheckedPrediction {
  readonly probs: Float32Array;
  readonly steps: number;
  readonly classes: number;
}

/** 校验 pred 形状 `[1, steps, classes]`、长度、有限数值；异常直接抛 controlled 错误。 */
function readPrediction(result: unknown, outputName: string): CheckedPrediction {
  if (typeof result !== 'object' || result === null) {
    throw new NeuralOcrError('invalid-output', '推理结果不是对象');
  }
  const pred = (result as Record<string, unknown>)[outputName];
  if (typeof pred !== 'object' || pred === null) {
    throw new NeuralOcrError('invalid-output', `推理结果缺少输出张量 ${boundedText(outputName, 40)}`);
  }
  const dims = (pred as { dims?: unknown }).dims;
  if (!Array.isArray(dims) || dims.length !== 3) {
    throw new NeuralOcrError('invalid-output', '输出张量维度不是 [1, steps, classes]');
  }
  const [batch, rawSteps, rawClasses] = dims as readonly unknown[];
  if (batch !== 1) throw new NeuralOcrError('invalid-output', '输出张量 batch 不是 1');
  if (
    typeof rawSteps !== 'number' ||
    !Number.isSafeInteger(rawSteps) ||
    rawSteps <= 0 ||
    rawSteps > NEURAL_OCR_MAX_PRED_STEPS
  ) {
    throw new NeuralOcrError('invalid-output', '输出张量 steps 非法');
  }
  if (
    typeof rawClasses !== 'number' ||
    !Number.isSafeInteger(rawClasses) ||
    rawClasses <= 0 ||
    rawClasses > NEURAL_OCR_MAX_PRED_CLASSES
  ) {
    throw new NeuralOcrError('invalid-output', '输出张量 classes 非法');
  }
  const steps = rawSteps;
  const classes = rawClasses;
  if (steps * classes > NEURAL_OCR_MAX_PRED_CELLS) {
    throw new NeuralOcrError('invalid-output', '输出张量尺寸过大');
  }
  const data = (pred as { data?: unknown }).data;
  const expected = steps * classes;
  let probs: Float32Array;
  if (data instanceof Float32Array) {
    probs = data;
  } else if (Array.isArray(data)) {
    // 先核对长度再检查元素并转换，避免畸形大数组在报错前就分配巨型 Float32Array。
    if (data.length !== expected) {
      throw new NeuralOcrError(
        'invalid-output',
        `输出张量长度 ${data.length} 与形状 ${steps}×${classes} 不符`,
      );
    }
    for (let i = 0; i < data.length; i++) {
      if (typeof data[i] !== 'number') {
        throw new NeuralOcrError('invalid-output', '输出张量 data 含非数值');
      }
    }
    probs = Float32Array.from(data);
  } else {
    throw new NeuralOcrError('invalid-output', '输出张量 data 不是 Float32Array/数值数组');
  }
  if (probs.length !== expected) {
    throw new NeuralOcrError(
      'invalid-output',
      `输出张量长度 ${probs.length} 与形状 ${steps}×${classes} 不符`,
    );
  }
  for (let i = 0; i < probs.length; i++) {
    const probability = probs[i];
    if (typeof probability !== 'number' || !Number.isFinite(probability)) {
      throw new NeuralOcrError('invalid-output', `输出张量含非有限数值（位置 ${i}）`);
    }
  }
  return { probs, steps, classes };
}

function assertValidAdapterMatch(match: AugmentNameMatch | null): AugmentNameMatch | null {
  if (match === null) return null;
  const statAnvil = match.kind === 'stat-anvil';
  if (
    typeof match !== 'object' ||
    (statAnvil
      ? match.augmentId !== null || !isStatAnvilName(match.name)
      : match.kind !== undefined ||
        typeof match.augmentId !== 'number' ||
        !Number.isSafeInteger(match.augmentId) ||
        match.augmentId <= 0) ||
    typeof match.name !== 'string' ||
    match.name.trim().length === 0 ||
    match.name.length > MAX_MATCH_NAME_CHARS ||
    typeof match.score !== 'number' ||
    !Number.isFinite(match.score) ||
    typeof match.margin !== 'number' ||
    !Number.isFinite(match.margin)
  ) {
    throw new NeuralOcrError('invalid-output', '解码结果含非法数值或名字');
  }
  return match;
}

function normalizeMatch(value: unknown): AugmentNameMatch | null | undefined {
  if (value === null) return null;
  if (typeof value !== 'object' || Array.isArray(value)) return undefined;
  const item = value as {
    augmentId?: unknown;
    name?: unknown;
    score?: unknown;
    margin?: unknown;
    kind?: unknown;
  };
  const statAnvil = item.kind === 'stat-anvil';
  if (statAnvil) {
    // 属性锻造器：id 必须显式为 null，名字必须在实拍白名单里（防伪造/防乱码）。
    if (item.augmentId !== null || typeof item.name !== 'string' || !isStatAnvilName(item.name)) {
      return undefined;
    }
  } else if (
    item.kind !== undefined ||
    typeof item.augmentId !== 'number' ||
    !Number.isSafeInteger(item.augmentId) ||
    item.augmentId <= 0
  ) {
    return undefined;
  }
  if (
    typeof item.name !== 'string' ||
    item.name.trim().length === 0 ||
    item.name.length > MAX_MATCH_NAME_CHARS
  ) {
    return undefined;
  }
  if (typeof item.score !== 'number' || !Number.isFinite(item.score)) return undefined;
  if (typeof item.margin !== 'number' || !Number.isFinite(item.margin)) return undefined;
  return {
    augmentId: statAnvil ? null : (item.augmentId as number),
    name: item.name,
    score: item.score,
    margin: item.margin,
    ...(statAnvil ? { kind: 'stat-anvil' as const } : {}),
  };
}

/**
 * IPC 回传结果校验：必须与名字带数量一一对应，元素只能是 null 或合法 match
 * （常规海克斯：正整数 augmentId；属性锻造器：`kind:'stat-anvil'` + `augmentId:null` +
 * 实拍白名单名字。两者都要求非空有界名字、有限 score/margin）。
 */
export function validateNeuralMatches(
  value: unknown,
  expectedCount: number,
): readonly (AugmentNameMatch | null)[] | null {
  if (!Array.isArray(value) || value.length !== expectedCount) return null;
  const out: (AugmentNameMatch | null)[] = [];
  for (const item of value) {
    const match = normalizeMatch(item);
    if (match === undefined) return null;
    out.push(match);
  }
  return out;
}

export type NeuralRecognizeNames = (
  bands: readonly GrayNameBand[],
) => Promise<readonly (AugmentNameMatch | null)[]>;

export type NeuralOcrInvokeResult =
  | { readonly ok: true; readonly matches: readonly (AugmentNameMatch | null)[] }
  | { readonly ok: false; readonly reason: string };

/**
 * `augment:ocr-names` IPC 的纯处理核心（发信方校验由 AugmentStream 在调用前完成）。
 *
 * 成功 `{ok:true, matches}` / 失败 `{ok:false, reason}` 形状保持不变；坏参数、
 * 未启用、适配器抛错、返回形状异常都在这里收敛为有界 reason（带 code）。
 */
export async function handleNeuralOcrRequest(
  raw: unknown,
  recognizeNames: NeuralRecognizeNames | undefined,
): Promise<NeuralOcrInvokeResult> {
  if (recognizeNames === undefined) return { ok: false, reason: '神经网络 OCR 未启用' };
  const bands = parseNeuralNameBands(raw);
  if (bands === null) return { ok: false, reason: 'OCR 请求参数非法' };
  let rawMatches: unknown;
  try {
    rawMatches = await recognizeNames(bands);
  } catch (err) {
    return { ok: false, reason: formatNeuralOcrFailure(err) };
  }
  const matches = validateNeuralMatches(rawMatches, bands.length);
  if (matches === null) return { ok: false, reason: 'OCR 返回格式异常（code=invalid-output）' };
  return { ok: true, matches };
}

interface LoadedNeural {
  readonly ort: NeuralOrtModuleLike;
  readonly session: NeuralOrtSessionLike;
  readonly lexicon: NameLexicon;
  readonly inputName: string;
  readonly outputName: string;
}

interface RequestScope {
  readonly signal: AbortSignal;
  abort(reason: NeuralOcrError): void;
  dispose(): void;
}

function abortReasonToError(reason: unknown): NeuralOcrError {
  return reason instanceof NeuralOcrError
    ? reason
    : new NeuralOcrError('cancelled', '神经网络 OCR 请求已取消');
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw abortReasonToError(signal.reason);
}

/** 等待 promise，但 abort 时立刻以对应受控错误 reject（后台 promise 仍被监听，无未处理拒绝）。 */
function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    void promise.catch(() => undefined);
    return Promise.reject(abortReasonToError(signal.reason));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      reject(abortReasonToError(signal.reason));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        if (signal.aborted) reject(abortReasonToError(signal.reason));
        else resolve(value);
      },
      (err: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(signal.aborted ? abortReasonToError(signal.reason) : err);
      },
    );
  });
}

/**
 * 创建懒加载的神经网络 OCR。
 *
 * 第一次 `recognize()`/`warmUp()` 才读 16MB 模型并建 session（CPU 约 100~200ms）；
 * 不在应用启动路径上阻塞。所有失败都是受控 `NeuralOcrError`。
 */
export function createNeuralAugmentOcr(options: NeuralOcrOptions): NeuralAugmentOcr {
  const log = options.log ?? ((message: string) => console.log(message));
  const now = options.now ?? (() => Date.now());
  const timer = options.timer ?? defaultTimer;
  const runtime: NeuralOcrRuntime = {
    loadOrt: options.runtime?.loadOrt ?? ((dir) => loadOrt(dir)),
    readText: options.runtime?.readText ?? ((path) => readFileSync(path, 'utf8')),
    readBinary: options.runtime?.readBinary ?? ((path) => readFileSync(path)),
  };
  const configuredTimeoutMs = resolveTimeout(options.timeoutMs, NEURAL_OCR_DEFAULT_TIMEOUT_MS);
  const configuredWarmUpTimeoutMs = resolveTimeout(
    options.warmUpTimeoutMs,
    NEURAL_OCR_DEFAULT_WARMUP_TIMEOUT_MS,
  );

  let initPromise: Promise<LoadedNeural> | null = null;
  let initFailure: NeuralOcrError | null = null;
  let liveSession: NeuralOrtSessionLike | null = null;
  let releasePromise: Promise<void> | null = null;
  let pendingOps = 0;
  let idleWaiters: Array<() => void> = [];
  let closed = false;
  let closePromise: Promise<void> | null = null;
  let lastFailureLogAt: number | null = null;
  let suppressedFailures = 0;
  const activeScopes = new Set<RequestScope>();

  const emitLog = (message: string): void => {
    try {
      log(message);
    } catch {
      /* 日志回调异常不能影响识别/关闭流程 */
    }
  };

  const closedError = (): NeuralOcrError => new NeuralOcrError('closed', '神经网络 OCR 已关闭');

  /** 失败日志：只记有界错误码/detail；同一时间窗内其余失败只计数，下一条日志带抑制数。 */
  const logFailure = (error: NeuralOcrError): void => {
    const at = now();
    if (
      lastFailureLogAt !== null &&
      at >= lastFailureLogAt &&
      at - lastFailureLogAt < NEURAL_OCR_FAILURE_LOG_INTERVAL_MS
    ) {
      suppressedFailures++;
      return;
    }
    const suppressed = suppressedFailures;
    suppressedFailures = 0;
    lastFailureLogAt = at;
    emitLog(
      `[ocr] ⚠ 神经网络 OCR 失败：${error.message}` +
        (suppressed > 0 ? `（此前已抑制 ${suppressed} 次失败）` : ''),
    );
  };

  const createScope = (external: AbortSignal | undefined, timeoutMs: number): RequestScope => {
    const controller = new AbortController();
    let timerArmed = false;
    let timerHandle: unknown = null;
    let disposed = false;
    const onExternalAbort = (): void => {
      controller.abort(new NeuralOcrError('cancelled', '神经网络 OCR 请求已取消'));
    };
    if (external !== undefined) {
      if (external.aborted) onExternalAbort();
      else external.addEventListener('abort', onExternalAbort, { once: true });
    }
    if (!controller.signal.aborted) {
      timerHandle = timer.setTimeout(() => {
        timerArmed = false;
        timerHandle = null;
        controller.abort(new NeuralOcrError('timeout', `神经网络 OCR 超时（>${timeoutMs}ms）`));
      }, timeoutMs);
      timerArmed = true;
    }
    const scope: RequestScope = {
      signal: controller.signal,
      abort: (reason) => {
        if (!controller.signal.aborted) controller.abort(reason);
      },
      dispose: () => {
        if (disposed) return;
        disposed = true;
        if (timerArmed) {
          timerArmed = false;
          const handle = timerHandle;
          timerHandle = null;
          timer.clearTimeout(handle);
        }
        external?.removeEventListener('abort', onExternalAbort);
        activeScopes.delete(scope);
      },
    };
    activeScopes.add(scope);
    return scope;
  };

  const releaseLiveSession = (): Promise<void> => {
    if (releasePromise) return releasePromise;
    const session = liveSession;
    if (session === null) return Promise.resolve();
    liveSession = null;
    releasePromise = (async () => {
      try {
        await session.release();
      } catch {
        /* 已释放/原生异常：关闭路径不再上抛 */
      }
    })();
    return releasePromise;
  };

  const settlePendingOp = (): void => {
    pendingOps--;
    if (pendingOps === 0) {
      const waiters = idleWaiters;
      idleWaiters = [];
      for (const wake of waiters) wake();
    }
  };

  const waitPendingOps = (): Promise<void> => {
    if (pendingOps === 0) return Promise.resolve();
    return new Promise<void>((resolve) => {
      idleWaiters.push(resolve);
    });
  };

  /** 包一次 session.run：计数在途原生调用，保证 close 等它收尾后才 release。 */
  const runTracked = (
    session: NeuralOrtSessionLike,
    feeds: Readonly<Record<string, unknown>>,
  ): Promise<unknown> => {
    pendingOps++;
    let running: Promise<unknown>;
    try {
      running = Promise.resolve(session.run(feeds));
    } catch (err) {
      settlePendingOp();
      return Promise.reject(err);
    }
    return running.then(
      (value) => {
        settlePendingOp();
        return value;
      },
      (err: unknown) => {
        settlePendingOp();
        throw err;
      },
    );
  };

  const init = async (): Promise<LoadedNeural> => {
    if (closed) throw closedError();
    if (initFailure) throw initFailure;
    if (initPromise) return initPromise;
    const starting = (async (): Promise<LoadedNeural> => {
      const t0 = now();
      const dictText = runtime.readText(options.dictionaryPath);
      const dict = parsePpOcrDict(dictText);
      const lexicon = buildNameLexicon(options.names, dict);
      if (lexicon.entries.length === 0) {
        throw new NeuralOcrError('init', '闭集词表为空（dataset.hextechs 未加载或字典不匹配）');
      }
      const ortValue = runtime.loadOrt(options.nativeModuleDir);
      if (!isOrtModule(ortValue)) {
        throw new NeuralOcrError('init', 'onnxruntime-node 模块缺少 Tensor/InferenceSession');
      }
      const ort = ortValue;
      const model = runtime.readBinary(options.modelPath);
      if (!(model instanceof Uint8Array) || model.byteLength === 0) {
        throw new NeuralOcrError('init', 'ONNX 模型为空或不可读');
      }
      const wantedProviders = normalizeProviders(options.executionProviders);
      let session: NeuralOrtSessionLike;
      try {
        session = await ort.InferenceSession.create(model, { executionProviders: wantedProviders });
      } catch (err) {
        if (closed) throw closedError();
        if (wantedProviders.length <= 1) {
          throw new NeuralOcrError('init', `会话初始化失败：${describeThrown(err)}`);
        }
        emitLog(
          `[ocr] ⚠ ${boundedText(wantedProviders.join('/'), 60)} 初始化失败` +
            `（${boundedText(describeThrown(err), 120)}）→ 回退 CPU`,
        );
        try {
          session = await ort.InferenceSession.create(model, { executionProviders: ['cpu'] });
        } catch (fallbackErr) {
          if (closed) throw closedError();
          throw new NeuralOcrError('init', `会话初始化失败（CPU 回退）：${describeThrown(fallbackErr)}`);
        }
      }
      // 一旦拿到 session 立即登记所有权；若期间已 close，下面会立刻释放（含名称校验失败路径）。
      liveSession = session;
      if (closed) {
        await releaseLiveSession();
        throw closedError();
      }
      try {
        if (typeof session.run !== 'function' || typeof session.release !== 'function') {
          throw new NeuralOcrError('init', 'ONNX 会话缺少 run/release');
        }
        const inputNames = session.inputNames;
        const outputNames = session.outputNames;
        const inputName = Array.isArray(inputNames) ? (inputNames[0] as unknown) : undefined;
        const outputName = Array.isArray(outputNames) ? (outputNames[0] as unknown) : undefined;
        if (
          typeof inputName !== 'string' ||
          inputName.length === 0 ||
          typeof outputName !== 'string' ||
          outputName.length === 0
        ) {
          throw new NeuralOcrError('init', 'ONNX 模型缺少输入/输出名');
        }
        emitLog(
          `[ocr] 🧠 神经网络 OCR 就绪：${modelDisplayName(options.modelPath)} ` +
            `${(model.byteLength / 1024 / 1024).toFixed(1)}MB · 词表 ${lexicon.entries.length} 条` +
            (lexicon.skipped.length > 0 ? `（跳过 ${lexicon.skipped.length} 条）` : '') +
            ` · EP=${boundedText(wantedProviders.join('/'), 60)} · 加载 ${now() - t0}ms`,
        );
        return { ort, session, lexicon, inputName, outputName };
      } catch (err) {
        await releaseLiveSession();
        throw err instanceof NeuralOcrError
          ? err
          : new NeuralOcrError('init', `初始化后校验失败：${describeThrown(err)}`);
      }
    })();
    initPromise = starting.catch((err: unknown) => {
      const controlled = err instanceof NeuralOcrError ? err : new NeuralOcrError('init', `初始化失败：${describeThrown(err)}`);
      initFailure = controlled;
      initPromise = null;
      throw controlled;
    });
    return initPromise;
  };

  return {
    async warmUp(): Promise<boolean> {
      if (closed) return false;
      const scope = createScope(undefined, configuredWarmUpTimeoutMs);
      try {
        throwIfAborted(scope.signal);
        await raceAbort(init(), scope.signal);
        if (closed) throw closedError();
        return true;
      } catch (err) {
        logFailure(toControlledError(err));
        return false;
      } finally {
        scope.dispose();
      }
    },

    async recognize(
      bands: readonly GrayNameBand[],
      recognizeOptions: NeuralOcrRecognizeOptions = {},
    ): Promise<readonly (AugmentNameMatch | null)[]> {
      if (closed) {
        const err = closedError();
        logFailure(err);
        throw err;
      }
      const timeoutMs = resolveTimeout(recognizeOptions.timeoutMs, configuredTimeoutMs);
      const scope = createScope(recognizeOptions.signal, timeoutMs);
      try {
        throwIfAborted(scope.signal);
        if (closed) throw closedError();
        const validBands = validateBands(bands);
        throwIfAborted(scope.signal);
        if (closed) throw closedError();
        const loaded = await raceAbort(init(), scope.signal);
        throwIfAborted(scope.signal);
        if (closed) throw closedError();
        const out: (AugmentNameMatch | null)[] = [];
        for (const band of validBands) {
          throwIfAborted(scope.signal);
          if (closed) throw closedError();
          const prepared = prepareBand(band);
          if (prepared === null) {
            out.push(null);
            continue;
          }
          throwIfAborted(scope.signal);
          if (closed) throw closedError();
          let result: unknown;
          try {
            const tensor = new loaded.ort.Tensor('float32', prepared.data, [
              1,
              3,
              prepared.height,
              prepared.width,
            ]);
            throwIfAborted(scope.signal);
            if (closed) throw closedError();
            result = await raceAbort(
              runTracked(loaded.session, { [loaded.inputName]: tensor }),
              scope.signal,
            );
          } catch (err) {
            if (err instanceof NeuralOcrError) throw err;
            throw new NeuralOcrError('run-failed', `推理失败：${describeThrown(err)}`);
          }
          throwIfAborted(scope.signal);
          if (closed) throw closedError();
          const prediction = readPrediction(result, loaded.outputName);
          let match: AugmentNameMatch | null;
          try {
            match = resolveNeuralName(
              prediction.probs,
              prediction.steps,
              prediction.classes,
              loaded.lexicon.entries,
            );
          } catch (err) {
            throw new NeuralOcrError('invalid-output', `解码异常：${describeThrown(err)}`);
          }
          out.push(assertValidAdapterMatch(match));
        }
        throwIfAborted(scope.signal);
        if (closed) throw closedError();
        return out;
      } catch (err) {
        const controlled = toControlledError(err);
        logFailure(controlled);
        throw controlled;
      } finally {
        scope.dispose();
      }
    },

    close(): Promise<void> {
      if (closePromise) return closePromise;
      closed = true;
      const reason = closedError();
      for (const scope of [...activeScopes]) scope.abort(reason);
      closePromise = (async () => {
        await waitPendingOps();
        await releaseLiveSession();
      })();
      return closePromise;
    },
  };
}
