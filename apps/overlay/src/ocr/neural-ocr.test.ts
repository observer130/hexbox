/**
 * neural-ocr 失败合同单测（假 ORT / 假定时器 / 假时钟，不加载真 ORT、不依赖真实模型/字典）。
 *
 * 覆盖：请求参数与回传校验、IPC 纯处理核心、懒加载与 EP 回退、每次请求超时/取消、
 * 在途 run 的关闭排空与晚到 session 释放、失败日志限频与有界 detail。
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  buildNameLexicon,
  parsePpOcrDict,
  prepareNeuralName,
  resolveNeuralName,
  type AugmentNameMatch,
  type GrayNameBand,
} from '@hexbox/vision';

import {
  createNeuralAugmentOcr,
  formatNeuralOcrFailure,
  handleNeuralOcrRequest,
  NEURAL_OCR_FAILURE_LOG_INTERVAL_MS,
  NEURAL_OCR_MAX_BANDS,
  NEURAL_OCR_MAX_BAND_PIXELS,
  NeuralOcrError,
  parseNeuralNameBands,
  validateNeuralMatches,
  type NeuralAugmentOcr,
  type NeuralOcrOptions,
  type NeuralOcrRuntime,
  type NeuralOcrTimer,
  type NeuralOrtModuleLike,
  type NeuralOrtSessionLike,
  type NeuralOrtTensorFactory,
} from './neural-ocr.ts';

/* ------------------------------------------------------------------ */
/* 测试夹具                                                             */
/* ------------------------------------------------------------------ */

const DEFAULT_NAMES = [
  { augmentId: 11, name: 'ab' },
  { augmentId: 12, name: 'a' },
] as const;

const DICT_TEXT = 'a\nb\nother\n';

const MATCH_AB: AugmentNameMatch = {
  augmentId: 11,
  name: 'ab',
  score: -0.02,
  margin: 1.5,
};

interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  reject(reason?: unknown): void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** 让已排队的微任务与 `setImmediate` 回调全部跑完（不是真定时器等待）。 */
function flush(): Promise<void> {
  return new Promise<void>((resolve) => {
    setImmediate(() => resolve());
  });
}

async function until(condition: () => boolean, label: string): Promise<void> {
  for (let i = 0; i < 100; i++) {
    if (condition()) return;
    await flush();
  }
  throw new Error(`等待条件超时：${label}`);
}

interface Tracked<T> {
  readonly promise: Promise<T>;
  status: 'pending' | 'fulfilled' | 'rejected';
  value?: T;
  reason?: unknown;
}

function track<T>(promise: Promise<T>): Tracked<T> {
  const tracked: Tracked<T> = { promise, status: 'pending' };
  promise.then(
    (value) => {
      tracked.status = 'fulfilled';
      tracked.value = value;
    },
    (reason: unknown) => {
      tracked.status = 'rejected';
      tracked.reason = reason;
    },
  );
  return tracked;
}

async function captureRejection(promise: Promise<unknown>): Promise<NeuralOcrError> {
  try {
    await promise;
  } catch (err) {
    assert.ok(err instanceof NeuralOcrError, `期望 NeuralOcrError，实际 ${String(err)}`);
    return err;
  }
  assert.fail('期望 promise reject，但它 fulfilled');
}

function failureOf(tracked: Tracked<unknown>, label = ''): NeuralOcrError {
  assert.equal(tracked.status, 'rejected', `${label} 应 rejected`);
  const reason = tracked.reason;
  assert.ok(reason instanceof NeuralOcrError, `${label} 错误类型：${String(reason)}`);
  assert.ok(reason.message.includes(`（code=${reason.code}）`), `${label} message 带 code：${reason.message}`);
  return reason;
}

interface TimerTask {
  readonly id: number;
  readonly at: number;
  readonly callback: () => void;
}

class ManualTimer implements NeuralOcrTimer {
  private nextId = 1;
  private now = 0;
  private readonly tasks = new Map<number, TimerTask>();
  readonly scheduledMs: number[] = [];
  cleared = 0;

  setTimeout(callback: () => void, ms: number): number {
    const id = this.nextId++;
    this.tasks.set(id, { id, at: this.now + ms, callback });
    this.scheduledMs.push(ms);
    return id;
  }

  clearTimeout(handle: unknown): void {
    if (typeof handle === 'number' && this.tasks.delete(handle)) this.cleared++;
  }

  get pending(): number {
    return this.tasks.size;
  }

  advance(ms: number): void {
    this.now += ms;
    for (;;) {
      let next: TimerTask | null = null;
      for (const task of this.tasks.values()) {
        if (task.at > this.now) continue;
        if (next === null || task.at < next.at || (task.at === next.at && task.id < next.id)) {
          next = task;
        }
      }
      if (next === null) return;
      this.tasks.delete(next.id);
      next.callback();
    }
  }
}

class ManualClock {
  value = 0;
  readonly now = (): number => this.value;

  advance(ms: number): void {
    this.value += ms;
  }
}

function validPrediction(): { output: { dims: number[]; data: Float32Array } } {
  return {
    output: {
      dims: [1, 3, 3],
      data: Float32Array.from([
        0.01, 0.98, 0.01,
        0.98, 0.01, 0.01,
        0.01, 0.01, 0.98,
      ]),
    },
  };
}

/** 均匀概率 → 归一化分数合法但 margin = 0（低于阈值）→ resolveNeuralName 返回 null。 */
function uniformPrediction(): { output: { dims: number[]; data: Float32Array } } {
  return {
    output: {
      dims: [1, 3, 3],
      data: Float32Array.from([
        1 / 3, 1 / 3, 1 / 3,
        1 / 3, 1 / 3, 1 / 3,
        1 / 3, 1 / 3, 1 / 3,
      ]),
    },
  };
}

function litBand(width = 20, height = 12): GrayNameBand {
  const gray = new Uint8Array(width * height).fill(24);
  const x0 = Math.max(1, Math.floor(width * 0.15));
  const x1 = Math.min(width - 1, Math.max(x0 + 1, width - Math.floor(width * 0.15)));
  const y0 = Math.max(1, Math.floor(height * 0.15));
  const y1 = Math.min(height - 1, Math.max(y0 + 1, height - Math.floor(height * 0.15)));
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) gray[y * width + x] = 255;
  }
  return { width, height, gray };
}

interface FakeSessionState {
  readonly ordinal: number;
  readonly inputNames: readonly string[];
  readonly outputNames: readonly string[];
}

interface HarnessOptions {
  readonly names?: readonly { readonly augmentId: number; readonly name: string }[];
  readonly dictText?: string;
  readonly modelBytes?: Uint8Array;
  readonly log?: (message: string) => void;
  readonly timeoutMs?: number;
  readonly warmUpTimeoutMs?: number;
  readonly executionProviders?: readonly string[];
}

class OcrHarness {
  readonly clock = new ManualClock();
  readonly timer = new ManualTimer();
  readonly logs: string[] = [];
  readonly createdProviders: Array<readonly string[]> = [];
  readonly runCalls: Array<Readonly<Record<string, unknown>>> = [];
  readonly tensors: Array<{ readonly type: string; readonly data: Float32Array; readonly dims: readonly number[] }> = [];
  readonly runtime: NeuralOcrRuntime;

  readonly dictText: string;
  readonly modelBytes: Uint8Array;

  createCalls = 0;
  loadOrtCalls = 0;
  releaseCalls = 0;
  releaseDone = 0;
  runCallsStarted = 0;
  tensorError: unknown = null;
  useOrtOverride = false;
  ortOverride: unknown = null;

  createImpl: (model: Uint8Array, providers: readonly string[], call: number) => Promise<NeuralOrtSessionLike>;
  runImpl: (
    feeds: Readonly<Record<string, unknown>>,
    session: FakeSessionState,
    call: number,
  ) => Promise<unknown> | unknown;
  releaseImpl: (() => Promise<void>) | null = null;

  private readonly baseOptions: HarnessOptions;
  private readonly names: readonly { readonly augmentId: number; readonly name: string }[];
  private sessionCounter = 0;

  constructor(options: HarnessOptions = {}) {
    this.baseOptions = options;
    this.names = options.names ?? DEFAULT_NAMES;
    this.dictText = options.dictText ?? DICT_TEXT;
    this.modelBytes = options.modelBytes ?? new Uint8Array([1, 2, 3, 4, 5, 6]);
    this.createImpl = async () => this.makeSession();
    this.runImpl = () => validPrediction();
    this.runtime = {
      loadOrt: () => {
        this.loadOrtCalls++;
        return this.buildOrt();
      },
      readText: () => this.dictText,
      readBinary: () => this.modelBytes,
    };
  }

  makeSession(
    inputNames: readonly string[] = ['input'],
    outputNames: readonly string[] = ['output'],
  ): NeuralOrtSessionLike {
    const ordinal = ++this.sessionCounter;
    const state: FakeSessionState = { ordinal, inputNames, outputNames };
    return {
      inputNames,
      outputNames,
      run: (feeds) => {
        const call = this.runCalls.length;
        this.runCalls.push(feeds);
        this.runCallsStarted++;
        return Promise.resolve().then(() => this.runImpl(feeds, state, call));
      },
      release: async () => {
        this.releaseCalls++;
        try {
          if (this.releaseImpl !== null) await this.releaseImpl();
        } finally {
          this.releaseDone++;
        }
      },
    };
  }

  private buildOrt(): unknown {
    if (this.useOrtOverride) return this.ortOverride;
    const harness = this;
    class FakeTensor {
      readonly type: string;
      readonly data: Float32Array;
      readonly dims: readonly number[];

      constructor(type: 'float32', data: Float32Array, dims: readonly number[]) {
        if (harness.tensorError !== null) throw harness.tensorError;
        this.type = type;
        this.data = data;
        this.dims = dims;
        harness.tensors.push(this);
      }
    }
    const ort: NeuralOrtModuleLike = {
      Tensor: FakeTensor as unknown as NeuralOrtTensorFactory,
      InferenceSession: {
        create: async (model, options) => {
          const call = this.createCalls++;
          const providers = [...options.executionProviders];
          this.createdProviders.push(providers);
          return await this.createImpl(model, providers, call);
        },
      },
    };
    return ort;
  }

  create(overrides: Partial<NeuralOcrOptions> = {}): NeuralAugmentOcr {
    return createNeuralAugmentOcr({
      modelPath: 'D:\\fake\\model.onnx',
      dictionaryPath: 'D:\\fake\\dict.txt',
      nativeModuleDir: 'D:\\fake\\native',
      names: this.names,
      executionProviders: this.baseOptions.executionProviders,
      timeoutMs: this.baseOptions.timeoutMs ?? 100,
      warmUpTimeoutMs: this.baseOptions.warmUpTimeoutMs ?? 200,
      now: this.clock.now,
      timer: this.timer,
      runtime: this.runtime,
      log: this.baseOptions.log ?? ((line: string) => this.logs.push(line)),
      ...overrides,
    });
  }
}

/* ------------------------------------------------------------------ */
/* 参数 / 返回值纯校验                                                  */
/* ------------------------------------------------------------------ */

test('parseNeuralNameBands：合法名字带规范化并剥掉多余字段', () => {
  const gray = new Uint8Array(6).fill(7);
  const parsed = parseNeuralNameBands([{ width: 3, height: 2, gray, extra: 'drop-me' }]);
  assert.ok(parsed !== null);
  assert.equal(parsed.length, 1);
  assert.deepEqual(Object.keys(parsed[0]!), ['width', 'height', 'gray']);
  assert.equal(parsed[0]!.width, 3);
  assert.equal(parsed[0]!.height, 2);
  assert.equal(parsed[0]!.gray, gray);

  const clamped = new Uint8ClampedArray(6);
  assert.equal(parseNeuralNameBands([{ width: 3, height: 2, gray: clamped }])?.[0]?.gray, clamped);

  // 像素上限本身合法
  const atCap = parseNeuralNameBands([
    { width: NEURAL_OCR_MAX_BAND_PIXELS, height: 1, gray: new Uint8Array(0) },
  ]);
  // 长度不符仍会被拒绝（只验证边界判断不会先炸内存）
  assert.equal(atCap, null);
});

test('parseNeuralNameBands：非数组/空数组/超量/畸形尺寸/错误灰度类型全部拒绝', () => {
  const ok: GrayNameBand = { width: 2, height: 2, gray: new Uint8Array(4) };
  assert.equal(parseNeuralNameBands(null), null);
  assert.equal(parseNeuralNameBands(undefined), null);
  assert.equal(parseNeuralNameBands({ 0: ok, length: 1 }), null);
  assert.equal(parseNeuralNameBands([]), null);
  assert.equal(
    parseNeuralNameBands(Array.from({ length: NEURAL_OCR_MAX_BANDS + 1 }, () => ok)),
    null,
  );
  assert.equal(parseNeuralNameBands([ok, null]), null);
  const sparse = new Array<GrayNameBand>(1);
  assert.equal(parseNeuralNameBands(sparse), null);

  const badItems: unknown[] = [
    null,
    undefined,
    1,
    'band',
    [],
    { ...ok, width: 0 },
    { ...ok, width: -2 },
    { ...ok, width: 1.5 },
    { ...ok, width: NaN },
    { ...ok, width: Infinity },
    { ...ok, width: '2' },
    { ...ok, height: 0 },
    { ...ok, height: 1.5 },
    { ...ok, height: NaN },
    { ...ok, height: Infinity },
    { width: 2, height: 2, gray: [1, 2, 3, 4] },
    { width: 2, height: 2, gray: new Uint16Array(4) },
    { width: 2, height: 2, gray: new Uint8Array(3) },
    { width: 2, height: 2, gray: new Uint8Array(5) },
    { width: 2, height: 2, gray: null },
    { width: NEURAL_OCR_MAX_BAND_PIXELS + 1, height: 1, gray: new Uint8Array(0) },
  ];
  for (const item of badItems) {
    assert.equal(parseNeuralNameBands([item]), null, `应拒绝：${JSON.stringify(item, (_k, v) => (v instanceof Uint8Array ? `u8(${v.length})` : v))}`);
  }
});

test('validateNeuralMatches：null 槽位与合法 match 规范化（剥掉多余字段）', () => {
  const normalized = validateNeuralMatches(
    [{ augmentId: 11, name: 'ab', score: -0.02, margin: 1.5, extra: true }, null],
    2,
  );
  assert.deepEqual(normalized, [MATCH_AB, null]);
  assert.deepEqual(Object.keys(normalized![0]!), ['augmentId', 'name', 'score', 'margin']);
  assert.deepEqual(validateNeuralMatches([], 0), []);
  // 负有限 score 合法；正好 200 字符的名字合法
  const edge = { augmentId: 1, name: 'x'.repeat(200), score: -12.5, margin: 0 };
  assert.deepEqual(validateNeuralMatches([edge], 1), [edge]);
});

test('validateNeuralMatches：属性锻造器 = kind:stat-anvil + augmentId:null + 实拍白名单名；其余伪造形状拒绝', () => {
  const anvil = { augmentId: null, name: '迅捷碎片', score: -0.3, margin: 5, kind: 'stat-anvil', extra: true };
  assert.deepEqual(validateNeuralMatches([anvil], 1), [
    { augmentId: null, name: '迅捷碎片', score: -0.3, margin: 5, kind: 'stat-anvil' },
  ]);
  const bad: unknown[] = [
    { ...anvil, augmentId: 990001 }, // 绝不能靠伪 augmentId 混进正常海克斯通道
    { ...anvil, name: '属性锻造器' }, // 卡面小标签不是卡名
    { ...anvil, name: '迅捷' },
    { ...anvil, name: '迅捷碎片 ' },
    { ...anvil, kind: 'other' },
    { ...anvil, kind: undefined }, // 没有 kind 的 null id 仍是旧的「认不出」
    { ...anvil, augmentId: undefined },
  ];
  for (const item of bad) {
    assert.equal(validateNeuralMatches([item], 1), null);
  }
});

test('validateNeuralMatches：数量不符/坏 id/空名或超长名/非有限分数全部拒绝', () => {
  const good = { augmentId: 11, name: 'ab', score: -0.02, margin: 1.5 };
  assert.equal(validateNeuralMatches(null, 1), null);
  assert.equal(validateNeuralMatches(undefined, 1), null);
  assert.equal(validateNeuralMatches({ 0: good, length: 1 }, 1), null);
  assert.equal(validateNeuralMatches([], 1), null);
  assert.equal(validateNeuralMatches([good], 2), null);
  assert.equal(validateNeuralMatches([good, null], 1), null);
  assert.equal(validateNeuralMatches([null], 0), null);

  const badItems: unknown[] = [
    undefined,
    1,
    'ab',
    [],
    {},
    { ...good, augmentId: 0 },
    { ...good, augmentId: -1 },
    { ...good, augmentId: 1.5 },
    { ...good, augmentId: NaN },
    { ...good, augmentId: Infinity },
    { ...good, augmentId: Number.MAX_SAFE_INTEGER + 1 },
    { ...good, augmentId: '11' },
    { ...good, augmentId: null },
    { ...good, name: '' },
    { ...good, name: '   ' },
    { ...good, name: 11 },
    { ...good, name: null },
    { ...good, name: 'x'.repeat(201) },
    { ...good, score: NaN },
    { ...good, score: Infinity },
    { ...good, score: -Infinity },
    { ...good, score: '-0.02' },
    { ...good, score: undefined },
    { ...good, margin: NaN },
    { ...good, margin: Infinity },
    { ...good, margin: -Infinity },
    { ...good, margin: '-1' },
  ];
  for (const item of badItems) {
    assert.equal(validateNeuralMatches([item], 1), null, `应拒绝：${String((item as { name?: unknown })?.name ?? item)}`);
  }
});

test('formatNeuralOcrFailure：稳定有限 code + 有界单行 detail（未知错误归 internal）', () => {
  const timeout = new NeuralOcrError('timeout', `第一行\n第二行\t  ${'x'.repeat(500)}`);
  const formatted = formatNeuralOcrFailure(timeout);
  assert.ok(formatted.includes('（code=timeout）'));
  assert.ok(!formatted.includes('\n'));
  assert.ok(formatted.length <= 240);
  assert.ok(formatted.startsWith('第一行 第二行'));

  const unknown = formatNeuralOcrFailure(new Error(`${'Y'.repeat(10_000)}TAIL_MARKER`));
  assert.ok(unknown.includes('（code=internal）'));
  assert.ok(unknown.length <= 260);
  assert.ok(!unknown.includes('TAIL_MARKER'));

  // 跨包/重复加载时 instanceof 可能失效：保留合法错误码、读 message，仍受控有界
  const custom = formatNeuralOcrFailure({ code: 'run-failed', message: '自定义错误' });
  assert.equal(custom, '神经网络 OCR 异常：自定义错误（code=run-failed）');
  const bogusCode = formatNeuralOcrFailure({ code: 'not-a-real-code', message: 'x' });
  assert.ok(bogusCode.includes('（code=internal）'));
  assert.equal(formatNeuralOcrFailure('boom'), '神经网络 OCR 异常：boom（code=internal）');
  assert.ok(formatNeuralOcrFailure(Object.create(null)).includes('（code=internal）'));
});

/* ------------------------------------------------------------------ */
/* IPC 纯处理核心                                                       */
/* ------------------------------------------------------------------ */

test('handleNeuralOcrRequest：未启用与非法参数返回失败，不调用识别器（未启用优先）', async () => {
  let calls = 0;
  const recognizer = async (): Promise<readonly (AugmentNameMatch | null)[]> => {
    calls++;
    return [];
  };
  const band = litBand(8, 6);
  assert.deepEqual(await handleNeuralOcrRequest([band], undefined), {
    ok: false,
    reason: '神经网络 OCR 未启用',
  });
  assert.deepEqual(await handleNeuralOcrRequest(null, undefined), {
    ok: false,
    reason: '神经网络 OCR 未启用',
  });

  const badRaw: unknown[] = [
    null,
    undefined,
    'x',
    {},
    [],
    [band, { width: NaN, height: 2, gray: new Uint8Array(4) }],
    [band, { width: 8, height: 6, gray: new Uint8Array(5) }],
    Array.from({ length: NEURAL_OCR_MAX_BANDS + 1 }, () => band),
  ];
  for (const raw of badRaw) {
    assert.deepEqual(await handleNeuralOcrRequest(raw, recognizer), {
      ok: false,
      reason: 'OCR 请求参数非法',
    });
  }
  assert.equal(calls, 0);
});

test('handleNeuralOcrRequest：合法参数剥字段后交给识别器，成功返回校验后的 matches', async () => {
  const band = litBand(8, 6);
  let received: readonly GrayNameBand[] | null = null;
  const reply = await handleNeuralOcrRequest(
    [{ width: band.width, height: band.height, gray: band.gray, extra: 'ignored' }],
    async (bands) => {
      received = bands;
      return [{ ...MATCH_AB, extra: 'ignored' }];
    },
  );
  assert.ok(received !== null);
  assert.deepEqual(received, [band]);
  assert.deepEqual(Object.keys(received![0]!), ['width', 'height', 'gray']);
  assert.deepEqual(reply, { ok: true, matches: [MATCH_AB] });

  const second = await handleNeuralOcrRequest([band, band], async () => [null, MATCH_AB]);
  assert.deepEqual(second, { ok: true, matches: [null, MATCH_AB] });
});

test('handleNeuralOcrRequest：识别器抛错/返回形状异常都收敛成有界失败 reason', async () => {
  const band = litBand(8, 6);
  const timeoutReply = await handleNeuralOcrRequest([band], async () => {
    throw new NeuralOcrError('timeout', `超时细节${'z'.repeat(400)}`);
  });
  assert.equal(timeoutReply.ok, false);
  if (timeoutReply.ok) return;
  assert.ok(timeoutReply.reason.includes('超时细节'));
  assert.ok(timeoutReply.reason.includes('（code=timeout）'));
  assert.ok(timeoutReply.reason.length <= 260);

  const hugeReply = await handleNeuralOcrRequest([band], async () => {
    throw new Error(`${'E'.repeat(9000)}TAIL_SECRET`);
  });
  assert.equal(hugeReply.ok, false);
  if (hugeReply.ok) return;
  assert.ok(hugeReply.reason.includes('（code=internal）'));
  assert.ok(!hugeReply.reason.includes('TAIL_SECRET'));
  assert.ok(hugeReply.reason.length <= 260);

  const customReply = await handleNeuralOcrRequest([band], async () => {
    throw { code: 'cancelled', message: '被取消' };
  });
  assert.equal(customReply.ok, false);
  if (customReply.ok) return;
  assert.ok(customReply.reason.includes('（code=cancelled）'));
  assert.ok(customReply.reason.includes('被取消'));

  const badOutputs: unknown[] = [
    null,
    undefined,
    'nope',
    [],
    [MATCH_AB, MATCH_AB],
    [null, null],
    [undefined],
    [{ ...MATCH_AB, score: NaN }],
    [{ ...MATCH_AB, margin: Infinity }],
    [{ ...MATCH_AB, augmentId: 0 }],
    [{ ...MATCH_AB, name: '' }],
  ];
  for (const output of badOutputs) {
    const reply = await handleNeuralOcrRequest(
      [band],
      async () => output as readonly (AugmentNameMatch | null)[],
    );
    assert.deepEqual(reply, { ok: false, reason: 'OCR 返回格式异常（code=invalid-output）' });
  }
});

/* ------------------------------------------------------------------ */
/* 识别：默认行为、张量布局、输入输出校验                                */
/* ------------------------------------------------------------------ */

test('recognize：懒加载、默认 CPU EP，结果与张量布局保持原算法', async () => {
  const h = new OcrHarness();
  const ocr = h.create();
  assert.equal(h.createCalls, 0);
  assert.equal(h.loadOrtCalls, 0);

  const band = litBand(20, 12);
  const matches = await ocr.recognize([band]);
  assert.equal(h.createCalls, 1);
  assert.equal(h.loadOrtCalls, 1);
  assert.deepEqual(h.createdProviders, [['cpu']]);

  const expectedPrepared = prepareNeuralName(band);
  assert.ok(expectedPrepared !== null);
  const expectedLexicon = buildNameLexicon(DEFAULT_NAMES, parsePpOcrDict(DICT_TEXT));
  const valid = validPrediction().output;
  const expected = resolveNeuralName(valid.data, 3, 3, expectedLexicon.entries);
  assert.ok(expected !== null);
  assert.equal(expected.name, 'ab');
  assert.equal(expected.augmentId, 11);
  assert.deepEqual(matches, [expected]);

  assert.equal(h.runCalls.length, 1);
  assert.deepEqual(Object.keys(h.runCalls[0]!), ['input']);
  const tensor = h.tensors[0]!;
  assert.equal(tensor.type, 'float32');
  assert.deepEqual(tensor.dims, [1, 3, expectedPrepared.height, expectedPrepared.width]);
  assert.equal(tensor.data.length, 3 * expectedPrepared.height * expectedPrepared.width);
  assert.deepEqual(tensor.data, expectedPrepared.data);
  assert.equal(h.runCalls[0]!.input, tensor, 'feed 里必须是刚构造的 Tensor');
  assert.equal(h.timer.pending, 0);
  assert.equal(h.releaseCalls, 0);

  await ocr.close();
  assert.equal(h.releaseCalls, 1);
  assert.equal(h.releaseDone, 1);
});

test('recognize：空白/纯底名字带直接返回 null 不启动 run，多带输出保序', async () => {
  const h = new OcrHarness();
  const ocr = h.create();
  const blank: GrayNameBand = { width: 12, height: 8, gray: new Uint8Array(12 * 8) };
  const dark: GrayNameBand = { width: 12, height: 8, gray: new Uint8Array(12 * 8).fill(149) };
  const lit = litBand(20, 12);
  const out = await ocr.recognize([blank, lit, dark, lit]);
  assert.equal(h.runCalls.length, 2);
  assert.equal(out.length, 4);
  assert.equal(out[0], null);
  assert.equal(out[1]?.name, 'ab');
  assert.equal(out[1]?.augmentId, 11);
  assert.equal(out[2], null);
  assert.equal(out[3]?.name, 'ab');
  await ocr.close();
});

test('recognize：pred data 可为普通数值数组；低置信度输出返回 null 不猜名字', async () => {
  const h1 = new OcrHarness();
  h1.runImpl = () => ({ output: { dims: [1, 3, 3], data: Array.from(validPrediction().output.data) } });
  const ocr1 = h1.create();
  const [m1] = await ocr1.recognize([litBand(16, 10)]);
  assert.equal(m1?.name, 'ab');
  await ocr1.close();

  const h2 = new OcrHarness();
  h2.runImpl = () => uniformPrediction();
  const ocr2 = h2.create();
  const out = await ocr2.recognize([litBand(16, 10), litBand(16, 10)]);
  assert.deepEqual(out, [null, null]);
  assert.equal(h2.runCalls.length, 2);
  await ocr2.close();
});

test('recognize：空名字带数组合法（同原实现：完成懒加载并返回空数组）', async () => {
  const h = new OcrHarness();
  const ocr = h.create();
  assert.deepEqual(await ocr.recognize([]), []);
  assert.equal(h.createCalls, 1);
  assert.equal(h.runCalls.length, 0);
  await ocr.close();
  assert.equal(h.releaseCalls, 1);
});

test('recognize：畸形名字带/超量/NaN 尺寸 → invalid-input，不加载模型也不启动 run', async () => {
  const h = new OcrHarness();
  const ocr = h.create();
  const badInputs: unknown[] = [
    null,
    undefined,
    'bands',
    {},
    [null],
    [litBand(4, 4), { width: NaN, height: 2, gray: new Uint8Array(4) }],
    [{ width: 4, height: 4, gray: new Uint8ClampedArray(4) }],
    [{ width: 4, height: 4, gray: new Uint8Array(15) }],
    [{ width: 4, height: 4, gray: new Uint8Array(17) }],
    [{ width: 0, height: 4, gray: new Uint8Array(0) }],
    [{ width: 1.5, height: 4, gray: new Uint8Array(6) }],
    Array.from({ length: NEURAL_OCR_MAX_BANDS + 1 }, () => litBand(4, 4)),
  ];
  for (const input of badInputs) {
    const err = await captureRejection(ocr.recognize(input as readonly GrayNameBand[]));
    assert.equal(err.code, 'invalid-input');
    assert.ok(err.message.includes('（code=invalid-input）'));
    assert.ok(!err.message.includes('\n'));
  }
  assert.equal(h.createCalls, 0);
  assert.equal(h.runCalls.length, 0);
  assert.equal(h.timer.pending, 0);
  await ocr.close();
  assert.equal(h.releaseCalls, 0);
});

test('recognize：空/畸形/非有限 pred 全部归类 invalid-output；同实例随后仍可恢复', async () => {
  const validData: number[] = Array.from(validPrediction().output.data);
  const cases: Array<[string, unknown]> = [
    ['null result', null],
    ['missing output', {}],
    ['null pred', { output: null }],
    ['pred primitive', { output: 1 }],
    ['dims missing', { output: { data: validData } }],
    ['dims length 2', { output: { dims: [1, 9], data: validData } }],
    ['batch 2', { output: { dims: [2, 3, 3], data: new Float32Array(18) } }],
    ['steps 0', { output: { dims: [1, 0, 3], data: new Float32Array(0) } }],
    ['steps negative', { output: { dims: [1, -3, 3], data: new Float32Array(9) } }],
    ['steps fractional', { output: { dims: [1, 1.5, 3], data: new Float32Array(9) } }],
    ['steps string', { output: { dims: [1, '3', 3], data: new Float32Array(9) } }],
    ['steps too large', { output: { dims: [1, 4_097, 1], data: new Float32Array(0) } }],
    ['classes 0', { output: { dims: [1, 3, 0], data: new Float32Array(0) } }],
    ['classes fractional', { output: { dims: [1, 3, 1.5], data: new Float32Array(9) } }],
    ['classes too large', { output: { dims: [1, 1, 65_537], data: new Float32Array(0) } }],
    ['cells too large', { output: { dims: [1, 4_096, 2_048], data: new Float32Array(0) } }],
    ['length mismatch', { output: { dims: [1, 3, 3], data: new Float32Array(8) } }],
    ['data not numeric array', { output: { dims: [1, 3, 3], data: Array(9).fill('0.5') } }],
    ['data sparse array', { output: { dims: [1, 3, 3], data: new Array(9) } }],
    ['numeric array length mismatch', { output: { dims: [1, 3, 3], data: Array(10).fill(0.1) } }],
    ['data Uint8Array', { output: { dims: [1, 3, 3], data: new Uint8Array(9) } }],
    ['data Int32Array', { output: { dims: [1, 3, 3], data: new Int32Array(9) } }],
    ['data missing', { output: { dims: [1, 3, 3] } }],
    [
      'NaN probability',
      { output: { dims: [1, 3, 3], data: Float32Array.from([0.1, NaN, 0.1, ...validData.slice(3)]) } },
    ],
    [
      'Infinity probability',
      { output: { dims: [1, 3, 3], data: Float32Array.from([0.1, Infinity, 0.1, ...validData.slice(3)]) } },
    ],
    [
      '-Infinity probability',
      { output: { dims: [1, 3, 3], data: Float32Array.from([0.1, -Infinity, 0.1, ...validData.slice(3)]) } },
    ],
  ];

  for (const [label, result] of cases) {
    const h = new OcrHarness();
    h.runImpl = () => result;
    const ocr = h.create();
    const err = await captureRejection(ocr.recognize([litBand(16, 10)]));
    assert.equal(err.code, 'invalid-output', label);
    assert.ok(err.message.includes('（code=invalid-output）'), label);
    assert.ok(err.message.length <= 260, label);
    assert.ok(!err.message.includes('\n'), label);

    h.runImpl = () => validPrediction();
    const [recovered] = await ocr.recognize([litBand(16, 10)]);
    assert.equal(recovered?.name, 'ab', `${label}：后续合法调用应恢复`);
    await ocr.close();
    assert.equal(h.releaseCalls, 1, label);
  }
});

test('recognize：run 拒绝/同步抛错/张量构造抛错 → run-failed，随后仍可恢复', async () => {
  const setups: Array<[string, (h: OcrHarness) => void]> = [
    ['run rejects', (h) => { h.runImpl = () => Promise.reject(new Error('boom-async')); }],
    ['run throws', (h) => { h.runImpl = () => { throw new Error('boom-sync'); }; }],
    ['Tensor throws', (h) => { h.tensorError = new Error('tensor-boom'); }],
  ];
  for (const [label, setup] of setups) {
    const h = new OcrHarness();
    setup(h);
    const ocr = h.create();
    const err = await captureRejection(ocr.recognize([litBand(16, 10)]));
    assert.equal(err.code, 'run-failed', label);
    assert.ok(err.message.includes('（code=run-failed）'), label);
    assert.ok(err.message.includes('boom') || err.message.includes('tensor-boom'), label);
    assert.ok(!err.message.includes('\n'), label);

    h.runImpl = () => validPrediction();
    h.tensorError = null;
    const [ok] = await ocr.recognize([litBand(16, 10)]);
    assert.equal(ok?.name, 'ab', label);
    await ocr.close();
    assert.equal(h.releaseCalls, 1, label);
  }
});

/* ------------------------------------------------------------------ */
/* 超时 / 取消                                                          */
/* ------------------------------------------------------------------ */

test('recognize：单次超时 → timeout、清理定时器，晚到 run 结果不生效也不产生未处理拒绝', async () => {
  const h = new OcrHarness();
  const pending = deferred<unknown>();
  h.runImpl = () => pending.promise;
  const ocr = h.create();

  const tracked = track(ocr.recognize([litBand(16, 10)]));
  await until(() => h.runCallsStarted === 1, 'run started');
  assert.equal(h.timer.pending, 1);
  assert.deepEqual(h.timer.scheduledMs, [100]);

  h.timer.advance(99);
  await flush();
  assert.equal(tracked.status, 'pending');

  h.timer.advance(1);
  await flush();
  const err = failureOf(tracked, 'timeout');
  assert.equal(err.code, 'timeout');
  assert.ok(err.message.includes('>100ms'));
  assert.equal(h.timer.pending, 0);
  assert.ok(h.logs.some((line) => line.includes('神经网络 OCR 失败') && line.includes('code=timeout')));

  // 晚到结果被忽略，promise 保持 rejected
  pending.resolve(validPrediction());
  await flush();
  assert.equal(tracked.status, 'rejected');

  // close 在 run 收尾后释放一次
  await ocr.close();
  assert.equal(h.releaseCalls, 1);
});

test('recognize：单次 timeoutMs 覆盖默认值；0/负数/NaN 回退默认 100ms', async () => {
  const h = new OcrHarness();
  const ocr = h.create();
  const firstPending = deferred<unknown>();
  h.runImpl = () => firstPending.promise;

  const first = track(ocr.recognize([litBand(16, 10)], { timeoutMs: 35 }));
  await until(() => h.runCallsStarted === 1, 'first run started');
  h.timer.advance(34);
  await flush();
  assert.equal(first.status, 'pending');
  h.timer.advance(1);
  await flush();
  const firstErr = failureOf(first, 'override timeout');
  assert.equal(firstErr.code, 'timeout');
  assert.ok(firstErr.message.includes('>35ms'));
  firstPending.resolve(validPrediction());
  await flush();

  for (const bad of [0, -1, NaN]) {
    const pending = deferred<unknown>();
    h.runImpl = () => pending.promise;
    const before = h.runCallsStarted;
    const second = track(ocr.recognize([litBand(16, 10)], { timeoutMs: bad }));
    await until(() => h.runCallsStarted === before + 1, `bad timeout ${bad} run started`);
    h.timer.advance(99);
    await flush();
    assert.equal(second.status, 'pending', `timeoutMs=${bad} 不应覆盖默认值`);
    h.timer.advance(1);
    await flush();
    const err = failureOf(second, `bad timeout ${bad}`);
    assert.equal(err.code, 'timeout');
    assert.ok(err.message.includes('>100ms'));
    pending.resolve(validPrediction());
    await flush();
  }
  await ocr.close();
  assert.equal(h.releaseCalls, 1);
  assert.equal(h.timer.pending, 0);
});

test('recognize：多张名字带中途超时整体失败，不返回部分结果', async () => {
  const h = new OcrHarness();
  const second = deferred<unknown>();
  let call = 0;
  h.runImpl = () => {
    call++;
    return call === 1 ? validPrediction() : second.promise;
  };
  const ocr = h.create();
  const tracked = track(ocr.recognize([litBand(16, 10), litBand(16, 10)], { timeoutMs: 50 }));
  await until(() => h.runCallsStarted === 2, 'second run started');
  h.timer.advance(50);
  await flush();
  const err = failureOf(tracked, 'multi-band timeout');
  assert.equal(err.code, 'timeout');
  assert.ok(err.message.includes('>50ms'));
  second.resolve(validPrediction());
  await flush();
  assert.equal(tracked.status, 'rejected');
  await ocr.close();
  assert.equal(h.releaseCalls, 1);
});

test('recognize：懒加载初始化超时 → timeout、不启动 run；晚到 session 在 close 时释放', async () => {
  const h = new OcrHarness();
  const gate = deferred<NeuralOrtSessionLike>();
  h.createImpl = () => gate.promise;
  const ocr = h.create();

  const tracked = track(ocr.recognize([litBand(16, 10)], { timeoutMs: 40 }));
  await until(() => h.createCalls === 1, 'create called');
  assert.equal(h.timer.pending, 1);
  h.timer.advance(40);
  await flush();
  const err = failureOf(tracked, 'init timeout');
  assert.equal(err.code, 'timeout');
  assert.equal(h.runCalls.length, 0);
  assert.equal(h.timer.pending, 0);

  gate.resolve(h.makeSession());
  await flush();
  assert.equal(h.runCalls.length, 0);
  assert.equal(h.releaseCalls, 0);
  await ocr.close();
  assert.equal(h.releaseCalls, 1);
});

test('recognize：已取消 signal 立即 cancelled，不初始化也不启动 run', async () => {
  const h = new OcrHarness();
  const ocr = h.create();
  const controller = new AbortController();
  controller.abort();
  const err = await captureRejection(ocr.recognize([litBand(16, 10)], { signal: controller.signal }));
  assert.equal(err.code, 'cancelled');
  assert.ok(err.message.includes('（code=cancelled）'));
  assert.equal(h.createCalls, 0);
  assert.equal(h.runCalls.length, 0);
  assert.equal(h.timer.pending, 0);
  await ocr.close();
});

test('recognize：初始化中取消只取消该请求，其余请求共享同一初始化并成功', async () => {
  const h = new OcrHarness();
  const gate = deferred<NeuralOrtSessionLike>();
  h.createImpl = () => gate.promise;
  const ocr = h.create();
  const controller = new AbortController();
  const aborted = track(ocr.recognize([litBand(16, 10)], { signal: controller.signal }));
  const waiting = track(ocr.recognize([litBand(16, 10)]));
  await until(() => h.createCalls === 1, 'create called');
  assert.equal(h.timer.pending, 2);

  controller.abort();
  await flush();
  const err = failureOf(aborted, 'aborted during init');
  assert.equal(err.code, 'cancelled');
  assert.equal(waiting.status, 'pending');
  assert.equal(h.timer.pending, 1, '被取消请求的定时器已清理');

  gate.resolve(h.makeSession());
  await flush();
  assert.equal(waiting.status, 'fulfilled');
  assert.equal(waiting.value?.[0]?.name, 'ab');
  assert.equal(h.createCalls, 1);
  assert.equal(h.runCalls.length, 1);
  assert.equal(h.timer.pending, 0);
  await ocr.close();
  assert.equal(h.releaseCalls, 1);
});

test('recognize：run 在途取消 → cancelled、立刻清定时器，晚到结果无效；同 signal 后续立即拒绝', async () => {
  const h = new OcrHarness();
  const pending = deferred<unknown>();
  h.runImpl = () => pending.promise;
  const ocr = h.create();
  const controller = new AbortController();
  const tracked = track(ocr.recognize([litBand(16, 10)], { signal: controller.signal }));
  await until(() => h.runCallsStarted === 1, 'run started');
  assert.equal(h.timer.pending, 1);

  controller.abort();
  await flush();
  const err = failureOf(tracked, 'aborted during run');
  assert.equal(err.code, 'cancelled');
  assert.equal(h.timer.pending, 0);
  assert.ok(h.timer.cleared >= 1);
  assert.ok(h.logs.some((line) => line.includes('神经网络 OCR 失败') && line.includes('code=cancelled')));

  pending.resolve(validPrediction());
  await flush();
  assert.equal(tracked.status, 'rejected');

  const before = h.runCallsStarted;
  const again = await captureRejection(ocr.recognize([litBand(16, 10)], { signal: controller.signal }));
  assert.equal(again.code, 'cancelled');
  assert.equal(h.runCallsStarted, before);
  await ocr.close();
  assert.equal(h.releaseCalls, 1);
});

/* ------------------------------------------------------------------ */
/* 初始化与 warmUp                                                      */
/* ------------------------------------------------------------------ */

test('warmUp：成功返回 true 且只加载一次，日志有界且不泄露名字/向量数据', async () => {
  const h = new OcrHarness();
  const ocr = h.create();
  assert.equal(h.createCalls, 0);
  assert.equal(await ocr.warmUp(), true);
  assert.equal(h.createCalls, 1);
  assert.equal(h.loadOrtCalls, 1);
  assert.equal(h.runCalls.length, 0);
  assert.equal(h.timer.pending, 0);

  const successLogs = h.logs.filter((line) => line.includes('就绪'));
  assert.equal(successLogs.length, 1);
  const line = successLogs[0]!;
  assert.ok(line.startsWith('[ocr] 🧠'));
  assert.ok(line.includes('model.onnx'));
  assert.ok(line.includes('词表 2 条'));
  assert.ok(line.includes('EP=cpu'));
  assert.ok(!line.includes('augmentId'));
  assert.ok(!line.includes('"ab"'));
  assert.ok(!line.includes('\n'));
  assert.ok(line.length < 200);

  assert.equal(await ocr.warmUp(), true);
  assert.equal(h.createCalls, 1);
  await ocr.close();
  assert.equal(await ocr.warmUp(), false);
  assert.equal(h.createCalls, 1);
  assert.equal(h.releaseCalls, 1);
});

test('warmUp：超时返回 false 并记录 timeout；慢初始化完成后同实例仍可识别', async () => {
  const h = new OcrHarness();
  const gate = deferred<NeuralOrtSessionLike>();
  h.createImpl = () => gate.promise;
  const ocr = h.create();

  const warm = track(ocr.warmUp());
  await until(() => h.createCalls === 1, 'create called');
  assert.deepEqual(h.timer.scheduledMs, [200]);
  h.timer.advance(199);
  await flush();
  assert.equal(warm.status, 'pending');

  h.timer.advance(1);
  await flush();
  assert.equal(warm.status, 'fulfilled');
  assert.equal(warm.value, false);
  assert.ok(h.logs.some((line) => line.includes('code=timeout')));
  assert.equal(h.timer.pending, 0);
  assert.equal(h.releaseCalls, 0);

  gate.resolve(h.makeSession());
  await flush();
  assert.equal(h.releaseCalls, 0, 'session 应由适配器持有到 close');
  const [match] = await ocr.recognize([litBand(16, 10)]);
  assert.equal(match?.name, 'ab');
  await ocr.close();
  assert.equal(h.releaseCalls, 1);
});

test('初始化：dml/cpu 首选 EP 失败后回退 CPU 成功（失败/回退日志有界脱敏）', async () => {
  const h = new OcrHarness({ executionProviders: ['dml', 'cpu'] });
  h.createImpl = async (_model, providers) => {
    if (providers[0] === 'dml') {
      throw new Error(`DML unavailable: ${'x'.repeat(5000)}TAIL_SECRET`);
    }
    return h.makeSession();
  };
  const ocr = h.create();
  assert.equal(await ocr.warmUp(), true);
  assert.deepEqual(h.createdProviders, [['dml', 'cpu'], ['cpu']]);
  assert.equal(h.runCalls.length, 0);

  const fallbackLogs = h.logs.filter((line) => line.includes('回退 CPU'));
  assert.equal(fallbackLogs.length, 1);
  assert.ok(fallbackLogs[0]!.includes('dml/cpu'));
  assert.ok(!fallbackLogs[0]!.includes('TAIL_SECRET'));
  assert.ok(fallbackLogs[0]!.length < 280);
  const success = h.logs.find((line) => line.includes('就绪'));
  assert.ok(success?.includes('EP=dml/cpu'));

  await ocr.close();
  assert.equal(h.releaseCalls, 1);
});

test('初始化：回退 CPU 也失败 → init 受控失败且缓存；错误/日志有界单行', async () => {
  const h = new OcrHarness({ executionProviders: ['dml', 'cpu'] });
  h.createImpl = async () => {
    throw new Error(`provider failed: ${'q'.repeat(8000)}TAIL_HIDDEN`);
  };
  const ocr = h.create();
  assert.equal(await ocr.warmUp(), false);
  assert.deepEqual(h.createdProviders, [['dml', 'cpu'], ['cpu']]);
  assert.equal(h.timer.pending, 0);
  assert.ok(h.logs.every((line) => !line.includes('TAIL_HIDDEN')));

  h.logs.length = 0;
  h.clock.advance(NEURAL_OCR_FAILURE_LOG_INTERVAL_MS);
  const err = await captureRejection(ocr.recognize([litBand(16, 10)]));
  assert.equal(err.code, 'init');
  assert.ok(err.message.includes('（code=init）'));
  assert.ok(err.message.includes('CPU 回退'));
  assert.ok(err.message.length <= 260);
  assert.ok(!err.message.includes('TAIL_HIDDEN'));
  assert.equal(h.createCalls, 2, '失败缓存：不再重建 session');
  assert.equal(h.runCalls.length, 0);

  const failLogs = h.logs.filter((line) => line.includes('失败'));
  assert.equal(failLogs.length, 1);
  assert.ok(failLogs[0]!.includes('CPU 回退'));
  assert.ok(failLogs[0]!.includes('code=init'));
  assert.ok(!failLogs[0]!.includes('TAIL_HIDDEN'));
  assert.ok(failLogs[0]!.length < 300);

  assert.equal(await ocr.warmUp(), false);
  assert.equal(h.createCalls, 2);
  await ocr.close();
  assert.equal(h.releaseCalls, 0);
});

test('初始化：单 CPU EP 失败不尝试回退；init 错误被缓存', async () => {
  const h = new OcrHarness({ executionProviders: ['cpu'] });
  h.createImpl = async () => {
    throw new Error('cpu init failed');
  };
  const ocr = h.create();
  assert.equal(await ocr.warmUp(), false);
  assert.deepEqual(h.createdProviders, [['cpu']]);
  assert.equal(h.createCalls, 1);
  const err = await captureRejection(ocr.recognize([litBand(16, 10)]));
  assert.equal(err.code, 'init');
  assert.ok(err.message.includes('会话初始化失败'));
  assert.equal(h.createCalls, 1);
  assert.equal(h.runCalls.length, 0);
  await ocr.close();
  assert.equal(h.releaseCalls, 0);
});

test('初始化：空/空白 executionProviders 规范化为 cpu', async () => {
  const h = new OcrHarness({ executionProviders: ['', '   '] });
  const ocr = h.create();
  assert.equal(await ocr.warmUp(), true);
  assert.deepEqual(h.createdProviders, [['cpu']]);
  await ocr.close();
  assert.equal(h.releaseCalls, 1);
});

test('初始化：字典与名字无交集 → init，保留 dataset.hextechs 诊断，不加载 ORT', async () => {
  const h = new OcrHarness({ dictText: 'x\ny\n', names: [{ augmentId: 1, name: 'zz' }] });
  const ocr = h.create();
  assert.equal(await ocr.warmUp(), false);
  const failure = h.logs.find((line) => line.includes('失败'));
  assert.ok(failure);
  assert.ok(failure.includes('code=init'));
  assert.ok(failure.includes('dataset.hextechs'));
  assert.ok(failure.includes('词表为空'));
  assert.equal(h.loadOrtCalls, 0);

  const err = await captureRejection(ocr.recognize([litBand(16, 10)]));
  assert.equal(err.code, 'init');
  assert.ok(err.message.includes('dataset.hextechs'));
  assert.equal(h.createCalls, 0);
  assert.equal(h.loadOrtCalls, 0);
  await ocr.close();
  assert.equal(h.releaseCalls, 0);
});

test('初始化：ORT 模块/模型/会话形状异常 → init 受控失败，不泄漏 session', async () => {
  // ORT 模块不是模块
  {
    const h = new OcrHarness();
    h.useOrtOverride = true;
    h.ortOverride = {};
    const ocr = h.create();
    assert.equal(await ocr.warmUp(), false);
    const err = await captureRejection(ocr.recognize([litBand(16, 10)]));
    assert.equal(err.code, 'init');
    assert.ok(err.message.includes('onnxruntime-node'));
    assert.equal(h.createCalls, 0);
    assert.equal(h.releaseCalls, 0);
    await ocr.close();
  }

  // 0 字节模型
  {
    const h = new OcrHarness({ modelBytes: new Uint8Array(0) });
    const ocr = h.create();
    assert.equal(await ocr.warmUp(), false);
    const err = await captureRejection(ocr.recognize([litBand(16, 10)]));
    assert.equal(err.code, 'init');
    assert.ok(err.message.includes('模型为空'));
    assert.equal(h.createCalls, 0);
    assert.equal(h.loadOrtCalls, 1);
    await ocr.close();
  }

  // 会话 inputNames 为空 → 已拿到的 session 立即释放
  {
    const h = new OcrHarness();
    h.createImpl = async () => h.makeSession([], ['output']);
    const ocr = h.create();
    assert.equal(await ocr.warmUp(), false);
    const err = await captureRejection(ocr.recognize([litBand(16, 10)]));
    assert.equal(err.code, 'init');
    assert.ok(err.message.includes('输入/输出名'));
    assert.equal(h.releaseCalls, 1);
    await ocr.close();
    assert.equal(h.releaseCalls, 1);
  }

  // 会话缺 release 方法 → 释放失败被吞，初始化校验失败
  {
    const h = new OcrHarness();
    h.createImpl = async () =>
      ({ inputNames: ['input'], outputNames: ['output'], run: async () => validPrediction() }) as unknown as NeuralOrtSessionLike;
    const ocr = h.create();
    assert.equal(await ocr.warmUp(), false);
    const err = await captureRejection(ocr.recognize([litBand(16, 10)]));
    assert.equal(err.code, 'init');
    assert.ok(err.message.includes('run/release'));
    assert.equal(h.releaseCalls, 0);
    await ocr.close();
  }
});

test('初始化：读取字典/运行时抛普通 Error → init，detail 有界且无尾随泄漏', async () => {
  const h = new OcrHarness();
  const ocr = h.create({
    runtime: {
      loadOrt: () => {
        throw new Error('no-ort');
      },
      readText: () => {
        throw new Error(`dictionary unreadable ${'z'.repeat(5000)}TAIL_DICT`);
      },
      readBinary: () => new Uint8Array([1]),
    },
  });
  assert.equal(await ocr.warmUp(), false);
  const err = await captureRejection(ocr.recognize([litBand(16, 10)]));
  assert.equal(err.code, 'init');
  assert.ok(err.message.includes('dictionary unreadable'));
  assert.ok(!err.message.includes('TAIL_DICT'));
  assert.ok(err.message.length <= 260);
  await ocr.close();
});

test('初始化失败缓存 + 日志限频：同窗口只计数，推进时间后下一条带抑制次数', async () => {
  const h = new OcrHarness();
  h.createImpl = async () => {
    throw new Error('create failed');
  };
  const ocr = h.create();
  for (let i = 0; i < 4; i++) {
    const err = await captureRejection(ocr.recognize([litBand(16, 10)]));
    assert.equal(err.code, 'init');
    assert.equal(h.timer.pending, 0);
  }
  const failureLogs = (): string[] => h.logs.filter((line) => line.includes('神经网络 OCR 失败'));
  assert.equal(h.createCalls, 1, '失败缓存：后续请求不重建');
  assert.equal(failureLogs().length, 1);
  assert.ok(failureLogs()[0]!.includes('code=init'));

  assert.equal(await ocr.warmUp(), false);
  assert.equal(h.createCalls, 1);
  assert.equal(failureLogs().length, 1, '同窗口 warmUp 失败只计抑制数');

  h.clock.advance(NEURAL_OCR_FAILURE_LOG_INTERVAL_MS);
  const err = await captureRejection(ocr.recognize([litBand(16, 10)]));
  assert.equal(err.code, 'init');
  assert.equal(failureLogs().length, 2);
  const second = failureLogs()[1]!;
  assert.ok(second.includes('此前已抑制 4 次失败'));
  assert.ok(second.includes('code=init'));
  await ocr.close();
  assert.equal(h.releaseCalls, 0);
});

/* ------------------------------------------------------------------ */
/* 失败日志                                                             */
/* ------------------------------------------------------------------ */

test('日志：log 回调抛错不影响识别/关闭；run 失败日志限频、单行、有界、无向量数据', async () => {
  const h1 = new OcrHarness();
  const ocr1 = h1.create({
    log: () => {
      throw new Error('log sink broke');
    },
  });
  const [match] = await ocr1.recognize([litBand(16, 10)]);
  assert.equal(match?.name, 'ab');
  await ocr1.close();
  assert.equal(h1.releaseCalls, 1);

  const h = new OcrHarness();
  h.runImpl = () =>
    Promise.reject(new Error(`run exploded: line1\nline2 SECRET_VECTOR ${'v'.repeat(9000)}TAIL_SECRET`));
  const ocr = h.create();
  assert.equal(await ocr.warmUp(), true);
  h.logs.length = 0;

  for (let i = 0; i < 3; i++) {
    const err = await captureRejection(ocr.recognize([litBand(16, 10)]));
    assert.equal(err.code, 'run-failed');
    assert.ok(err.message.length <= 260);
    assert.ok(!err.message.includes('\n'));
    assert.ok(!err.message.includes('TAIL_SECRET'));
  }
  const failLogs = (): string[] => h.logs.filter((line) => line.includes('神经网络 OCR 失败'));
  assert.equal(failLogs().length, 1);
  assert.ok(failLogs()[0]!.includes('code=run-failed'));
  assert.ok(!failLogs()[0]!.includes('TAIL_SECRET'));
  assert.ok(!failLogs()[0]!.includes('\n'));
  assert.ok(failLogs()[0]!.length <= 300);

  h.clock.advance(NEURAL_OCR_FAILURE_LOG_INTERVAL_MS);
  const err = await captureRejection(ocr.recognize([litBand(16, 10)]));
  assert.equal(err.code, 'run-failed');
  assert.equal(failLogs().length, 2);
  assert.ok(failLogs()[1]!.includes('此前已抑制 2 次失败'));
  assert.ok(failLogs()[1]!.includes('code=run-failed'));
  await ocr.close();
  assert.equal(h.releaseCalls, 1);
});

/* ------------------------------------------------------------------ */
/* 关闭：取消、排空、只释放一次                                          */
/* ------------------------------------------------------------------ */

test('close：空闲关闭幂等只释放一次；关闭后 warmUp=false、recognize=closed', async () => {
  const h = new OcrHarness();
  const ocr = h.create();
  assert.equal(await ocr.warmUp(), true);
  const firstClose = ocr.close();
  const secondClose = ocr.close();
  assert.equal(firstClose, secondClose);
  await firstClose;
  await ocr.close();
  assert.equal(h.releaseCalls, 1);
  assert.equal(h.releaseDone, 1);

  h.logs.length = 0;
  assert.equal(await ocr.warmUp(), false);
  assert.equal(h.logs.length, 0, '已关闭的 warmUp 不记失败日志');
  h.clock.advance(NEURAL_OCR_FAILURE_LOG_INTERVAL_MS);
  const err = await captureRejection(ocr.recognize([litBand(16, 10)]));
  assert.equal(err.code, 'closed');
  assert.ok(err.message.includes('（code=closed）'));
  assert.equal(h.createCalls, 1);
  assert.equal(h.runCalls.length, 0);
  assert.ok(h.logs.some((line) => line.includes('code=closed')));
});

test('close：未初始化直接关闭后不再加载（warmUp/recognize 均不触发 init）', async () => {
  const h = new OcrHarness();
  const ocr = h.create();
  await ocr.close();
  assert.equal(h.createCalls, 0);
  assert.equal(h.loadOrtCalls, 0);
  assert.equal(h.releaseCalls, 0);
  assert.equal(await ocr.warmUp(), false);
  const err = await captureRejection(ocr.recognize([litBand(16, 10)]));
  assert.equal(err.code, 'closed');
  assert.equal(h.createCalls, 0);
  assert.equal(h.timer.pending, 0);
});

test('close：初始化在途时请求立即 closed，close 不等待 init；晚到 session 创建后立刻释放一次', async () => {
  const h = new OcrHarness();
  const gate = deferred<NeuralOrtSessionLike>();
  h.createImpl = () => gate.promise;
  const ocr = h.create();
  const inFlight = track(ocr.recognize([litBand(16, 10)], { timeoutMs: 5_000 }));
  await until(() => h.createCalls === 1, 'create called');

  let closeFinished = false;
  const closing = ocr.close().then(() => {
    closeFinished = true;
  });
  await flush();
  const err = failureOf(inFlight, 'close during init');
  assert.equal(err.code, 'closed');
  assert.equal(closeFinished, true, 'close 不应等待在途 init');
  assert.equal(h.timer.pending, 0);
  assert.equal(h.releaseCalls, 0);

  gate.resolve(h.makeSession());
  await flush();
  assert.equal(h.releaseCalls, 1);
  assert.equal(h.releaseDone, 1);
  assert.equal(h.runCalls.length, 0);

  await closing;
  const late = await captureRejection(ocr.recognize([litBand(16, 10)]));
  assert.equal(late.code, 'closed');
  assert.equal(h.createCalls, 1);
});

test('close：等待在途 run 收尾后才释放一次；期间请求立即 closed 且不再启动 run', async () => {
  const h = new OcrHarness();
  const runs: Deferred<unknown>[] = [];
  h.runImpl = () => {
    const pending = deferred<unknown>();
    runs.push(pending);
    return pending.promise;
  };
  const ocr = h.create();
  assert.equal(await ocr.warmUp(), true);

  const first = track(ocr.recognize([litBand(16, 10)]));
  const second = track(ocr.recognize([litBand(16, 10)]));
  await until(() => runs.length === 2, 'two runs started');

  let closeFinished = false;
  const closePromise = ocr.close();
  const closing = closePromise.then(() => {
    closeFinished = true;
  });
  await flush();
  const firstErr = failureOf(first, 'close first');
  const secondErr = failureOf(second, 'close second');
  assert.equal(firstErr.code, 'closed');
  assert.equal(secondErr.code, 'closed');
  assert.equal(closeFinished, false, '在途 run 未收尾前 close 应等待');
  assert.equal(h.releaseCalls, 0);
  assert.equal(h.timer.pending, 0);

  const late = await captureRejection(ocr.recognize([litBand(16, 10)]));
  assert.equal(late.code, 'closed');
  assert.equal(runs.length, 2, '关闭后不再启动新 run');

  runs[1]!.resolve(validPrediction());
  await flush();
  assert.equal(closeFinished, false);
  assert.equal(h.releaseCalls, 0);

  runs[0]!.reject(new Error('late-run-error'));
  await flush();
  assert.equal(closeFinished, true);
  await closing;
  assert.equal(h.releaseCalls, 1);
  assert.equal(h.releaseDone, 1);
  assert.equal(ocr.close(), closePromise, 'close 幂等：返回同一 promise');
});

test('close：session.release 抛错不阻止关闭完成，也不重复释放', async () => {
  const h = new OcrHarness();
  h.releaseImpl = async () => {
    throw new Error('release-failed');
  };
  const ocr = h.create();
  assert.equal(await ocr.warmUp(), true);
  await ocr.close();
  assert.equal(h.releaseCalls, 1);
  assert.equal(h.releaseDone, 1);
  await ocr.close();
  assert.equal(h.releaseCalls, 1);
  const err = await captureRejection(ocr.recognize([litBand(16, 10)]));
  assert.equal(err.code, 'closed');
});
