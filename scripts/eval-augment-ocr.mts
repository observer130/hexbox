#!/usr/bin/env node
/**
 * OCR 基准 CLI —— 对任意增量/真机会话目录做**只读**审计，可选在录制原生帧上重跑当前神经 OCR。
 *
 * 用法（在仓库根目录）：
 *   node --experimental-strip-types scripts/eval-augment-ocr.mts [会话目录|report.json ...] [options]
 *
 * 默认读每个会话的 `report.json`（没有参数则遍历 `debug/sessions/*` 中含 report.json 的目录）；
 * 不写会话目录。`--neural` 时读取 `frames.idx.jsonl` 与 native PNG，模型默认取
 * `apps/overlay/resources/ocr/`，名称来自 `--data-dir/dataset.json`。
 *
 * 重要：没有 `--truth` / `--truth-dir` 时，accuracy 与高置信错读都**不计算（null）**；
 * coverage、score/margin、tookMs 和重跑一致性只是可测事实，不能冒充准确率。
 */

import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';

import {
  OcrBenchmarkInputError,
  aggregateOcrBenchmarkReports,
  decideNeuralCandidate,
  evaluateOcrEvents,
  isNamedCard,
  normalizeRecognizedReport,
  parseGroundTruth,
  scoreNeuralProbabilities,
  summarizeLatency,
  type BenchmarkCard,
  type BenchmarkEvent,
  type BenchmarkOrigin,
  type BenchmarkRect,
  type GroundTruth,
  type LatencySummary,
  type NeuralBandDecision,
  type NeuralCandidateScore,
  type NeuralDecisionStatus,
  type OcrBenchmarkReport,
  type TruthCard,
} from '../packages/vision/src/ocr-benchmark.ts';
import {
  augmentNameBandRect,
  buildNameLexicon,
  NEURAL_NAME_THRESHOLDS,
  parsePpOcrDict,
  prepareNeuralName,
  type GrayNameBand,
  type NameLexicon,
  type PreparedNeuralName,
} from '../packages/vision/src/augment-ocr-neural.ts';
import { cropBitmap } from '../packages/vision/src/augment-panel.ts';
import { bitmapToGray, decodePng, type PngImage } from '../packages/vision/src/png.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const NATIVE_LOOKBACK_MS = 2000;

class CliError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CliError';
  }
}

/* ------------------------------------------------------------------ */
/* 参数                                                                */
/* ------------------------------------------------------------------ */

interface CliOptions {
  json: boolean;
  out: string | null;
  truth: string | null;
  truthDir: string | null;
  neural: boolean;
  dataDir: string;
  model: string;
  dict: string;
  nativeDir: string;
  help: boolean;
  sessionArgs: string[];
}

function defaultOptions(): CliOptions {
  return {
    json: false,
    out: null,
    truth: null,
    truthDir: null,
    neural: false,
    dataDir: join(ROOT, 'data'),
    model: join(ROOT, 'apps', 'overlay', 'resources', 'ocr', 'ppocrv5-ch-mobile-rec.onnx'),
    dict: join(ROOT, 'apps', 'overlay', 'resources', 'ocr', 'ppocrv5-ch-mobile-dict.txt'),
    nativeDir: join(ROOT, 'apps', 'overlay', 'node_modules'),
    help: false,
    sessionArgs: [],
  };
}

const HELP = `用法:
  node --experimental-strip-types scripts/eval-augment-ocr.mts [会话目录或report.json ...] [选项]

不传会话时遍历 debug/sessions/*（含 report.json 的目录）。只读会话；--out 不允许写进会话目录。

选项:
  --json                  stdout 输出完整 JSON（人读摘要改由省略；不写会话）
  --out <文件>            把完整 JSON 写到指定文件（可在会话目录之外）
  --truth <文件>          人工标注（只允许单个会话）；格式见下
  --truth-dir <目录>      按 <目录>/<会话目录名>.json 找每个会话的人工标注
  --neural                在录制 native 帧上重跑当前神经 OCR（CPU；读模型/字典/dataset）
  --data-dir <目录>       含 dataset.json 的目录（默认 <repo>/data）
  --model <文件>          ONNX 识别模型（默认 apps/overlay/resources/ocr/ppocrv5-ch-mobile-rec.onnx）
  --dict <文件>           PaddleOCR 字典（默认 apps/overlay/resources/ocr/ppocrv5-ch-mobile-dict.txt）
  --native-dir <目录>     含 onnxruntime-node/ 的目录（默认 apps/overlay/node_modules）
  -h, --help              显示本帮助

人工标注 JSON（schemaVersion 1；atMs 对应 report.recognized[].atMs，index 是该事件 cards 数组下标）:
  {
    "schemaVersion": 1,
    "session": "20261115-144032-InProgress",
    "events": [
      { "atMs": 64507, "cards": [
        { "index": 0, "augmentId": 1002, "name": "尖端发明家" }
      ] }
    ]
  }
  只标注部分事件/卡位可以；未标注的卡位不计入 accuracy。只评估已检测卡位，不衡量检测召回。
  不要从历史报告自动抄出“真值”。

口径:
  - 无真值：accuracyOnDecided / accuracyOnAllLabeled / highConfidenceMisreadRate = null。
  - 有真值：correct / (correct + misread) 是命名卡的准确率；correct / labeled 把弃读算未命中。
  - “高置信”只是审计分层门槛（score>0: score>=0.70 且 margin>=0.10；score<=0: score>=-1.0 且 margin>=2.0），
    不是运行时阈值，也没有概率校准。
  - 引擎分层仅按 score 符号（>0 template-like，<=0 neural-like），不是运行时引擎字段。
  - 延迟分位为最近秩；录制 tookMs 是 worker 整轮识别耗时（含抓帧/IPC/回退）；
    --neural 的单卡延迟只含名字带 crop+灰度+预处理+ORT+CTC，不含模型加载/PNG 解码。
`;

function parseArgs(argv: readonly string[]): CliOptions {
  const opts = defaultOptions();
  const valueOf = (flag: string, i: number): { value: string; next: number } => {
    const value = argv[i + 1];
    if (value === undefined || value.startsWith('--')) throw new CliError(`${flag} 需要参数`);
    return { value, next: i + 1 };
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    switch (arg) {
      case '--json':
        opts.json = true;
        break;
      case '--neural':
        opts.neural = true;
        break;
      case '-h':
      case '--help':
        opts.help = true;
        break;
      case '--out': {
        const { value, next } = valueOf(arg, i);
        opts.out = resolve(value);
        i = next;
        break;
      }
      case '--truth': {
        const { value, next } = valueOf(arg, i);
        opts.truth = resolve(value);
        i = next;
        break;
      }
      case '--truth-dir': {
        const { value, next } = valueOf(arg, i);
        opts.truthDir = resolve(value);
        i = next;
        break;
      }
      case '--data-dir': {
        const { value, next } = valueOf(arg, i);
        opts.dataDir = resolve(value);
        i = next;
        break;
      }
      case '--model': {
        const { value, next } = valueOf(arg, i);
        opts.model = resolve(value);
        i = next;
        break;
      }
      case '--dict': {
        const { value, next } = valueOf(arg, i);
        opts.dict = resolve(value);
        i = next;
        break;
      }
      case '--native-dir': {
        const { value, next } = valueOf(arg, i);
        opts.nativeDir = resolve(value);
        i = next;
        break;
      }
      default:
        if (arg.startsWith('-')) throw new CliError(`未知选项: ${arg}`);
        opts.sessionArgs.push(arg);
    }
  }
  if (opts.truth !== null && opts.truthDir !== null) throw new CliError('--truth 与 --truth-dir 不能同时使用');
  return opts;
}

/* ------------------------------------------------------------------ */
/* IO 基础                                                             */
/* ------------------------------------------------------------------ */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readJsonFile(path: string, label: string): unknown {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (err) {
    throw new CliError(`读取${label}失败: ${path} (${errorText(err)})`);
  }
  try {
    return JSON.parse(text) as unknown;
  } catch (err) {
    throw new CliError(`${label}不是合法 JSON: ${path} (${errorText(err)})`);
  }
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

interface SessionTarget {
  readonly label: string;
  readonly dir: string;
  readonly reportPath: string;
}

function discoverSessions(opts: CliOptions): SessionTarget[] {
  const targets: SessionTarget[] = [];
  if (opts.sessionArgs.length === 0) {
    const base = join(ROOT, 'debug', 'sessions');
    let entries: string[];
    try {
      entries = readdirSync(base);
    } catch (err) {
      throw new CliError(`没有会话参数，且无法读取默认目录 ${base}: ${errorText(err)}`);
    }
    for (const name of entries.sort()) {
      const dir = join(base, name);
      const reportPath = join(dir, 'report.json');
      if (isFile(reportPath)) targets.push({ label: name, dir, reportPath });
    }
    if (targets.length === 0) throw new CliError(`默认目录没有含 report.json 的会话: ${base}`);
  } else {
    for (const arg of opts.sessionArgs) {
      const abs = resolve(arg);
      let st;
      try {
        st = statSync(abs);
      } catch (err) {
        throw new CliError(`会话路径不可读: ${abs} (${errorText(err)})`);
      }
      if (st.isFile()) {
        const ext = extname(abs);
        const file = basename(abs);
        // 传 report.json 时仍用会话目录名做 label（--truth-dir 和 truth.session 依赖它）。
        const label = file === 'report.json'
          ? basename(dirname(abs))
          : (ext.length > 0 ? basename(abs, ext) : file);
        targets.push({ label, dir: dirname(abs), reportPath: abs });
      } else if (st.isDirectory()) {
        const reportPath = join(abs, 'report.json');
        if (!isFile(reportPath)) throw new CliError(`会话目录缺少 report.json: ${abs}`);
        targets.push({ label: basename(abs), dir: abs, reportPath });
      } else {
        throw new CliError(`会话路径不是文件或目录: ${abs}`);
      }
    }
  }
  if (opts.truth !== null && targets.length !== 1) {
    throw new CliError('--truth 只能配单个会话；多会话请用 --truth-dir');
  }
  return targets;
}

/* ------------------------------------------------------------------ */
/* 神经 OCR 运行时（仅 CLI；不修改运行时阈值）                          */
/* ------------------------------------------------------------------ */

interface OrtTensorLike {
  readonly dims: readonly number[];
  readonly data: Float32Array | readonly number[];
}

interface OrtSessionLike {
  readonly inputNames: readonly string[];
  readonly outputNames: readonly string[];
  run(feeds: Record<string, unknown>): Promise<Record<string, unknown>>;
  release?(): Promise<void>;
}

interface OrtModuleLike {
  readonly Tensor: new (type: string, data: Float32Array, dims: readonly number[]) => unknown;
  readonly InferenceSession: {
    create(model: Uint8Array, options?: { readonly executionProviders?: readonly string[] }): Promise<OrtSessionLike>;
  };
}

interface DatasetName {
  readonly augmentId: number;
  readonly name: string;
}

function loadDatasetNames(dataDir: string): DatasetName[] {
  const datasetPath = join(dataDir, 'dataset.json');
  if (!isFile(datasetPath)) {
    throw new CliError(`--neural 需要数据集名称: ${datasetPath}（可用 --data-dir 指定主树的 data 目录）`);
  }
  const raw = readJsonFile(datasetPath, 'dataset.json');
  if (!isRecord(raw) || !Array.isArray(raw.hextechs)) {
    throw new CliError(`dataset.json 缺少 hextechs 数组: ${datasetPath}`);
  }
  const names: DatasetName[] = [];
  for (const entry of raw.hextechs) {
    if (!isRecord(entry)) continue;
    const id = entry.id;
    const name = entry.name;
    if (typeof id === 'number' && Number.isInteger(id) && typeof name === 'string' && name.trim().length > 0) {
      names.push({ augmentId: id, name: name.trim() });
    }
  }
  if (names.length === 0) throw new CliError(`dataset.json 没有可用的 hextechs（id+name）: ${datasetPath}`);
  return names;
}

interface NeuralScorer {
  readonly modelName: string;
  readonly modelPath: string;
  readonly dictionaryPath: string;
  readonly nativeDir: string;
  readonly lexicon: NameLexicon;
  readonly thresholds: { readonly minScore: number; readonly minMargin: number };
  readonly initMs: number;
  readonly warmupMs: number | null;
  run(prepared: PreparedNeuralName): Promise<{ candidate: NeuralCandidateScore | null; decision: NeuralBandDecision }>;
  close(): Promise<void>;
}

async function createNeuralScorer(opts: CliOptions): Promise<NeuralScorer> {
  for (const [label, path] of [
    ['模型', opts.model],
    ['字典', opts.dict],
    ['onnxruntime-node 包', join(opts.nativeDir, 'onnxruntime-node', 'package.json')],
  ] as const) {
    if (!existsSync(path)) throw new CliError(`--neural 缺少${label}: ${path}`);
  }
  const names = loadDatasetNames(opts.dataDir);
  const dict = parsePpOcrDict(readFileSync(opts.dict, 'utf8'));
  const lexicon = buildNameLexicon(names, dict);
  if (lexicon.entries.length === 0) {
    throw new CliError('闭集词表为空（dataset 名称与模型字典不匹配）');
  }
  const packageDir = join(opts.nativeDir, 'onnxruntime-node');
  const req = createRequire(join(packageDir, 'package.json'));
  const ort = req(packageDir) as OrtModuleLike;
  const t0 = performance.now();
  const modelBytes = readFileSync(opts.model);
  const session = await ort.InferenceSession.create(modelBytes, { executionProviders: ['cpu'] });
  const inputName = session.inputNames[0];
  const outputName = session.outputNames[0];
  if (inputName === undefined || outputName === undefined) {
    await session.release?.();
    throw new CliError('ONNX 模型缺少输入/输出名');
  }
  const initMs = performance.now() - t0;

  // 预热一次（独立小输入，不计入任何卡片的延迟）。失败也不掩盖后续具体错误。
  let warmupMs: number | null = null;
  try {
    const tw = performance.now();
    const dummy = new ort.Tensor('float32', new Float32Array(3 * 48 * 160), [1, 3, 48, 160]);
    await session.run({ [inputName]: dummy });
    warmupMs = performance.now() - tw;
  } catch {
    warmupMs = null;
  }

  const run = async (prepared: PreparedNeuralName): Promise<{ candidate: NeuralCandidateScore | null; decision: NeuralBandDecision }> => {
    const tensor = new ort.Tensor('float32', prepared.data, [1, 3, prepared.height, prepared.width]);
    const result = await session.run({ [inputName]: tensor });
    const pred = result[outputName] as OrtTensorLike | undefined;
    if (pred === undefined || !Array.isArray(pred.dims) || pred.dims.length !== 3) {
      throw new Error('模型输出不是 3 维张量');
    }
    const [batch, steps, classes] = pred.dims as [number, number, number];
    if (batch !== 1 || !Number.isInteger(steps) || !Number.isInteger(classes) || steps <= 0 || classes <= 0) {
      throw new Error(`模型输出维度异常: [${pred.dims.join(', ')}]`);
    }
    const probs = pred.data instanceof Float32Array ? pred.data : Float32Array.from(pred.data);
    if (probs.length !== steps * classes) {
      throw new Error(`模型输出长度 ${probs.length} 与形状 ${steps}×${classes} 不一致`);
    }
    const candidate = scoreNeuralProbabilities(probs, steps, classes, lexicon.entries);
    const decision = decideNeuralCandidate(candidate, NEURAL_NAME_THRESHOLDS);
    return { candidate, decision };
  };

  return {
    modelName: basename(opts.model),
    modelPath: opts.model,
    dictionaryPath: opts.dict,
    nativeDir: opts.nativeDir,
    lexicon,
    thresholds: { ...NEURAL_NAME_THRESHOLDS },
    initMs,
    warmupMs,
    run,
    close: async () => {
      await session.release?.();
    },
  };
}

/* ------------------------------------------------------------------ */
/* 单会话：读产物、真值                                                 */
/* ------------------------------------------------------------------ */

interface SessionInput {
  readonly label: string;
  readonly dir: string;
  readonly reportPath: string;
  readonly events: readonly BenchmarkEvent[];
  readonly warnings: string[];
  readonly truth: GroundTruth | null;
  readonly truthSource: string | null;
  readonly recorded: OcrBenchmarkReport;
}

function loadSession(target: SessionTarget, opts: CliOptions): SessionInput {
  const raw = readJsonFile(target.reportPath, `${target.label} 的 report.json`);
  let normalized;
  try {
    normalized = normalizeRecognizedReport(raw);
  } catch (err) {
    if (err instanceof OcrBenchmarkInputError) throw new CliError(`${target.label}: ${err.message}`);
    throw err;
  }
  const warnings = [...normalized.warnings];
  let truth: GroundTruth | null = null;
  let truthSource: string | null = null;
  let truthPath: string | null = null;
  if (opts.truth !== null) truthPath = opts.truth;
  else if (opts.truthDir !== null) {
    truthPath = join(opts.truthDir, `${target.label}.json`);
    if (!isFile(truthPath)) {
      warnings.push(`--truth-dir 中没有 ${target.label}.json → 本会话未应用真值，accuracy 不计算`);
      truthPath = null;
    }
  }
  if (truthPath !== null && isFile(truthPath)) {
    let rawTruth: unknown;
    try {
      rawTruth = readJsonFile(truthPath, 'ground truth');
    } catch (err) {
      throw new CliError(`${target.label}: ${errorText(err)}`);
    }
    try {
      truth = parseGroundTruth(rawTruth);
    } catch (err) {
      if (err instanceof OcrBenchmarkInputError) {
        throw new CliError(`${truthPath}: ${err.message}`);
      }
      throw err;
    }
    if (truth.session !== null && truth.session !== target.label) {
      throw new CliError(`ground truth.session="${truth.session}" 与会话 "${target.label}" 不匹配: ${truthPath}`);
    }
    truthSource = truthPath;
  } else if (opts.truth !== null) {
    throw new CliError(`--truth 文件不存在: ${opts.truth}`);
  }
  const recorded = evaluateOcrEvents({ events: normalized.events, truth, scope: 'recorded-report' });
  const recordedLatencies = [
    ...recorded.latency.samplesByOrigin.open,
    ...recorded.latency.samplesByOrigin.reroll,
    ...recorded.latency.samplesByOrigin.unknown,
  ];
  const subMillisecond = recordedLatencies.filter((ms) => ms < 1).length;
  if (subMillisecond > 0) {
    warnings.push(
      `${subMillisecond} 个录制 tookMs < 1ms（保留原值；疑旧录制/埋点口径或复用，不要当作正常单轮识别耗时）`,
    );
  }
  return {
    label: target.label,
    dir: target.dir,
    reportPath: target.reportPath,
    events: normalized.events,
    warnings,
    truth,
    truthSource,
    recorded,
  };
}

/* ------------------------------------------------------------------ */
/* 单会话：可选神经重跑                                                 */
/* ------------------------------------------------------------------ */

interface NativeFrameRef {
  readonly atMs: number;
  readonly file: string;
}

function loadNativeFrames(sessionDir: string, warnings: string[]): NativeFrameRef[] {
  const indexPath = join(sessionDir, 'frames.idx.jsonl');
  if (!isFile(indexPath)) {
    warnings.push('缺少 frames.idx.jsonl → 神经重跑无可用原生帧');
    return [];
  }
  const frames: NativeFrameRef[] = [];
  const lines = readFileSync(indexPath, 'utf8').split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.trim();
    if (line.length === 0) continue;
    let row: unknown;
    try {
      row = JSON.parse(line) as unknown;
    } catch {
      warnings.push(`frames.idx.jsonl 第 ${i + 1} 行不是合法 JSON → 忽略`);
      continue;
    }
    if (!isRecord(row) || row.kind !== 'native') continue;
    if (typeof row.atMs !== 'number' || !Number.isFinite(row.atMs) || typeof row.file !== 'string' || row.file.length === 0) {
      warnings.push(`frames.idx.jsonl 第 ${i + 1} 行 native 帧缺 atMs/file → 忽略`);
      continue;
    }
    frames.push({ atMs: row.atMs, file: row.file });
  }
  frames.sort((a, b) => a.atMs - b.atMs);
  return frames;
}

function pickNativeFrame(frames: readonly NativeFrameRef[], atMs: number): { frame: NativeFrameRef; deltaMs: number } | null {
  let best: NativeFrameRef | null = null;
  for (const frame of frames) {
    if (frame.atMs > atMs) break;
    if (best === null || frame.atMs >= best.atMs) best = frame;
  }
  if (best === null) return null;
  const deltaMs = best.atMs - atMs;
  if (atMs - best.atMs > NATIVE_LOOKBACK_MS) return null;
  return { frame: best, deltaMs };
}

type RereadStatus = NeuralDecisionStatus | 'no_text' | 'error' | 'unavailable';

interface RereadCardResult {
  readonly index: number;
  readonly status: RereadStatus;
  readonly accepted: boolean;
  readonly candidate: NeuralCandidateScore | null;
  readonly latencyMs: number | null;
  readonly crop: { readonly width: number; readonly height: number } | null;
  readonly error: string | null;
  readonly recorded: {
    readonly augmentId: number | null;
    readonly name: string | null;
    readonly score: number | null;
    readonly margin: number | null;
  };
}

interface RereadEventResult {
  readonly atMs: number;
  readonly origin: BenchmarkOrigin;
  readonly recordedOk: boolean;
  readonly recordedReason: string;
  readonly recordedTookMs: number | null;
  readonly frame: {
    readonly file: string;
    readonly atMs: number;
    readonly deltaMs: number;
    readonly width: number;
    readonly height: number;
  } | null;
  readonly note: string | null;
  readonly cards: readonly RereadCardResult[];
}

interface RereadStatusCounts {
  readonly total: number;
  readonly accepted: number;
  readonly rejectedScore: number;
  readonly rejectedMargin: number;
  readonly noCandidate: number;
  readonly noText: number;
  readonly error: number;
  readonly unavailable: number;
}

interface AgreementDetail {
  readonly atMs: number;
  readonly index: number;
  readonly recorded: { readonly augmentId: number | null; readonly name: string | null; readonly score: number | null; readonly margin: number | null };
  readonly reread: NeuralCandidateScore;
}

interface RereadAgreement {
  readonly comparableCards: number;
  readonly bothNamed: number;
  readonly agree: number;
  readonly disagree: number;
  readonly recordedNamedRereadAbstained: number;
  readonly recordedAbstainedRereadAccepted: number;
  readonly bothAbstained: number;
  readonly notComparable: number;
  readonly disagreeExamples: readonly AgreementDetail[];
}

interface NeuralRereadResult {
  readonly model: {
    readonly name: string;
    readonly path: string;
    readonly dictionaryPath: string;
    readonly nativeDir: string;
    readonly lexiconEntries: number;
    readonly skippedNames: readonly string[];
    readonly thresholds: { readonly minScore: number; readonly minMargin: number };
    readonly executionProvider: 'cpu';
  };
  readonly initMs: number;
  readonly warmupMs: number | null;
  readonly nativeFrameRule: string;
  readonly frames: {
    readonly eventsWithCards: number;
    readonly zeroCardEvents: number;
    readonly matchedEvents: number;
    readonly decodedFrames: number;
    readonly decodeFailures: number;
    readonly unavailableEvents: number;
    readonly decodeMs: number;
  };
  readonly statusCounts: RereadStatusCounts;
  readonly latencyMs: LatencySummary;
  readonly latencyNote: string;
  readonly agreement: RereadAgreement;
  readonly summary: OcrBenchmarkReport;
  readonly events: readonly RereadEventResult[];
}

interface RereadAggregate {
  readonly sessions: number;
  readonly models: readonly string[];
  readonly statusCounts: RereadStatusCounts;
  readonly latencyMs: LatencySummary;
  readonly frames: NeuralRereadResult['frames'];
  readonly agreement: Omit<RereadAgreement, 'disagreeExamples'> & { readonly disagreeExamples: readonly AgreementDetail[] };
  readonly initMs: { readonly max: number; readonly mean: number };
  readonly warmupMs: { readonly max: number; readonly mean: number } | null;
}

function emptyRereadCard(card: BenchmarkCard, status: RereadStatus, error: string | null): RereadCardResult {
  return {
    index: card.index,
    status,
    accepted: false,
    candidate: null,
    latencyMs: null,
    crop: null,
    error,
    recorded: { augmentId: card.augmentId, name: card.name, score: card.score, margin: card.margin },
  };
}

async function runNeuralReread(session: SessionInput, scorer: NeuralScorer): Promise<NeuralRereadResult> {
  const warnings = [...session.warnings];
  const nativeFrames = loadNativeFrames(session.dir, warnings);
  const sessionDirResolved = resolve(session.dir);
  const frameCache = new Map<string, { bmp: PngImage | null; error: string | null }>();
  let decodeMs = 0;
  let decodedFrames = 0;
  let decodeFailures = 0;
  const results: RereadEventResult[] = [];
  const evalEvents: BenchmarkEvent[] = [];
  const latencySamples: number[] = [];
  let totalBands = 0;
  let eventsWithCards = 0;
  let zeroCardEvents = 0;
  let matchedEvents = 0;
  let unavailableEvents = 0;
  const counts = { accepted: 0, rejectedScore: 0, rejectedMargin: 0, noCandidate: 0, noText: 0, error: 0, unavailable: 0 };
  const agreement = {
    comparableCards: 0,
    bothNamed: 0,
    agree: 0,
    disagree: 0,
    recordedNamedRereadAbstained: 0,
    recordedAbstainedRereadAccepted: 0,
    bothAbstained: 0,
    notComparable: 0,
  };
  const disagreeExamples: AgreementDetail[] = [];

  const loadFrame = (file: string): { bmp: PngImage | null; error: string | null } => {
    const cached = frameCache.get(file);
    if (cached !== undefined) return cached;
    let result: { bmp: PngImage | null; error: string | null };
    const abs = resolve(sessionDirResolved, file);
    if (!(abs === sessionDirResolved || abs.startsWith(sessionDirResolved + sep)) || !isFile(abs)) {
      result = { bmp: null, error: `native 帧不存在或越出会话目录: ${file}` };
    } else {
      const t = performance.now();
      try {
        result = { bmp: decodePng(readFileSync(abs)), error: null };
        decodedFrames++;
        decodeMs += performance.now() - t;
      } catch (err) {
        result = { bmp: null, error: `native 帧解码失败 ${file}: ${errorText(err)}` };
        decodeFailures++;
        decodeMs += performance.now() - t;
      }
    }
    frameCache.set(file, result);
    return result;
  };

  for (const ev of session.events) {
    const recordedCards = ev.cards;
    const picked = recordedCards.length === 0 ? null : pickNativeFrame(nativeFrames, ev.atMs);
    const cardResults: RereadCardResult[] = [];
    const frameInfo: RereadEventResult['frame'] = null;
    let frameField: RereadEventResult['frame'] = frameInfo;
    let note: string | null = null;
    let bmp: PngImage | null = null;
    let frameError: string | null = null;
    if (recordedCards.length === 0) {
      zeroCardEvents++;
      note = '无卡位；不取帧';
    } else {
      eventsWithCards++;
      if (picked === null) {
        unavailableEvents++;
        frameError = `没有 atMs 不晚于 ${ev.atMs} 且距今 ≤${NATIVE_LOOKBACK_MS}ms 的 native 帧`;
      } else {
        matchedEvents++;
        const loaded = loadFrame(picked.frame.file);
        bmp = loaded.bmp;
        frameError = loaded.error;
        if (bmp === null) {
          unavailableEvents++;
        } else {
          frameField = {
            file: picked.frame.file,
            atMs: picked.frame.atMs,
            deltaMs: picked.deltaMs,
            width: bmp.width,
            height: bmp.height,
          };
        }
      }
      if (frameError !== null) note = frameError;

      for (const card of recordedCards) {
        totalBands++;
        if (bmp === null || card.rect === null) {
          cardResults.push(emptyRereadCard(card, 'unavailable', frameError ?? '卡片 rect 缺失/无效，无法裁剪'));
          continue;
        }
        const crop = cropBitmap(bmp, augmentNameBandRect(card.rect));
        if (crop === null) {
          cardResults.push(emptyRereadCard(card, 'unavailable', '名字带裁剪越出 native 帧'));
          continue;
        }
        const started = performance.now();
        let cardResult: RereadCardResult;
        try {
          const gray: GrayNameBand = { width: crop.width, height: crop.height, gray: bitmapToGray(crop) };
          const prepared = prepareNeuralName(gray);
          if (prepared === null) {
            const elapsed = performance.now() - started;
            latencySamples.push(elapsed);
            cardResult = {
              index: card.index,
              status: 'no_text',
              accepted: false,
              candidate: null,
              latencyMs: elapsed,
              crop: { width: crop.width, height: crop.height },
              error: null,
              recorded: { augmentId: card.augmentId, name: card.name, score: card.score, margin: card.margin },
            };
          } else {
            const { candidate, decision } = await scorer.run(prepared);
            const elapsed = performance.now() - started;
            latencySamples.push(elapsed);
            cardResult = {
              index: card.index,
              status: decision.status,
              accepted: decision.accepted,
              candidate,
              latencyMs: elapsed,
              crop: { width: crop.width, height: crop.height },
              error: null,
              recorded: { augmentId: card.augmentId, name: card.name, score: card.score, margin: card.margin },
            };
          }
        } catch (err) {
          const elapsed = performance.now() - started;
          latencySamples.push(elapsed);
          cardResult = {
            index: card.index,
            status: 'error',
            accepted: false,
            candidate: null,
            latencyMs: elapsed,
            crop: { width: crop.width, height: crop.height },
            error: errorText(err),
            recorded: { augmentId: card.augmentId, name: card.name, score: card.score, margin: card.margin },
          };
        }
        cardResults.push(cardResult);
      }
    }

    for (const result of cardResults) {
      switch (result.status) {
        case 'accepted':
          counts.accepted++;
          break;
        case 'rejected_score':
          counts.rejectedScore++;
          break;
        case 'rejected_margin':
          counts.rejectedMargin++;
          break;
        case 'no_candidate':
          counts.noCandidate++;
          break;
        case 'no_text':
          counts.noText++;
          break;
        case 'error':
          counts.error++;
          break;
        case 'unavailable':
          counts.unavailable++;
          break;
      }
      const recordedNamed = isNamedCard({ name: result.recorded.name });
      const rereadNamed = result.accepted && result.candidate !== null;
      if (result.status === 'error' || result.status === 'unavailable') {
        agreement.notComparable++;
      } else {
        agreement.comparableCards++;
        if (recordedNamed && rereadNamed && result.candidate !== null) {
          agreement.bothNamed++;
          const same = result.recorded.name === result.candidate.name
            && (result.recorded.augmentId === null || result.recorded.augmentId === result.candidate.augmentId);
          if (same) agreement.agree++;
          else {
            agreement.disagree++;
            if (disagreeExamples.length < 12) {
              disagreeExamples.push({
                atMs: ev.atMs,
                index: result.index,
                recorded: result.recorded,
                reread: result.candidate,
              });
            }
          }
        } else if (recordedNamed) {
          agreement.recordedNamedRereadAbstained++;
        } else if (rereadNamed) {
          agreement.recordedAbstainedRereadAccepted++;
        } else {
          agreement.bothAbstained++;
        }
      }
    }

    // 重跑审计用的预测：只保留实际接受的阈值内结果；被拒候选只在上面的卡片明细里。
    const evalCards: BenchmarkCard[] = recordedCards.map((card, i) => {
      const r = cardResults[i]!;
      const accepted = r.accepted && r.status === 'accepted' ? r.candidate : null;
      return {
        index: card.index,
        rect: card.rect as BenchmarkRect | null,
        augmentId: accepted?.augmentId ?? null,
        name: accepted?.name ?? null,
        score: accepted?.score ?? null,
        margin: accepted?.margin ?? null,
      };
    });
    evalEvents.push({
      atMs: ev.atMs,
      ok: ev.ok,
      reason: ev.reason,
      origin: ev.origin,
      regionIndex: ev.regionIndex,
      tookMs: null,
      cards: evalCards,
    });
    results.push({
      atMs: ev.atMs,
      origin: ev.origin,
      recordedOk: ev.ok,
      recordedReason: ev.reason,
      recordedTookMs: ev.tookMs,
      frame: frameField,
      note,
      cards: cardResults,
    });
  }

  for (const line of warnings) {
    if (!session.warnings.includes(line)) {
      session.warnings.push(line);
    }
  }
  const summary = evaluateOcrEvents({ events: evalEvents, truth: session.truth, scope: 'neural-reread' });
  return {
    model: {
      name: scorer.modelName,
      path: scorer.modelPath,
      dictionaryPath: scorer.dictionaryPath,
      nativeDir: scorer.nativeDir,
      lexiconEntries: scorer.lexicon.entries.length,
      skippedNames: [...scorer.lexicon.skipped],
      thresholds: { ...scorer.thresholds },
      executionProvider: 'cpu',
    },
    initMs: scorer.initMs,
    warmupMs: scorer.warmupMs,
    nativeFrameRule: `对每个有卡位的事件，取 atMs ≤ 事件 atMs 的最近一张 native 帧；仅当回看不超过 ${NATIVE_LOOKBACK_MS}ms。这是录制时间启发式，不是帧序号对齐。`,
    frames: {
      eventsWithCards,
      zeroCardEvents,
      matchedEvents,
      decodedFrames,
      decodeFailures,
      unavailableEvents,
      decodeMs,
    },
    statusCounts: { total: totalBands, ...counts },
    latencyMs: summarizeLatency(latencySamples, totalBands - latencySamples.length),
    latencyNote:
      '单卡处理时延：crop + 灰度 + prepareNeuralName + ORT session.run + top1/top2 CTC 扫描；不含模型初始化/预热与 PNG 解码，不含 IPC/抓帧。与录制 tookMs 不可直接等价比。',
    agreement: { ...agreement, disagreeExamples },
    summary,
    events: results,
  };
}

function aggregateRereadResults(items: readonly NeuralRereadResult[]): RereadAggregate | null {
  if (items.length === 0) return null;
  const statusCounts = { accepted: 0, rejectedScore: 0, rejectedMargin: 0, noCandidate: 0, noText: 0, error: 0, unavailable: 0 };
  const frames = { eventsWithCards: 0, zeroCardEvents: 0, matchedEvents: 0, decodedFrames: 0, decodeFailures: 0, unavailableEvents: 0, decodeMs: 0 };
  const agreement = {
    comparableCards: 0,
    bothNamed: 0,
    agree: 0,
    disagree: 0,
    recordedNamedRereadAbstained: 0,
    recordedAbstainedRereadAccepted: 0,
    bothAbstained: 0,
    notComparable: 0,
  };
  const disagreeExamples: AgreementDetail[] = [];
  const samples: number[] = [];
  let totalBands = 0;
  const warmups: number[] = [];
  for (const item of items) {
    totalBands += item.statusCounts.total;
    statusCounts.accepted += item.statusCounts.accepted;
    statusCounts.rejectedScore += item.statusCounts.rejectedScore;
    statusCounts.rejectedMargin += item.statusCounts.rejectedMargin;
    statusCounts.noCandidate += item.statusCounts.noCandidate;
    statusCounts.noText += item.statusCounts.noText;
    statusCounts.error += item.statusCounts.error;
    statusCounts.unavailable += item.statusCounts.unavailable;
    frames.eventsWithCards += item.frames.eventsWithCards;
    frames.zeroCardEvents += item.frames.zeroCardEvents;
    frames.matchedEvents += item.frames.matchedEvents;
    frames.decodedFrames += item.frames.decodedFrames;
    frames.decodeFailures += item.frames.decodeFailures;
    frames.unavailableEvents += item.frames.unavailableEvents;
    frames.decodeMs += item.frames.decodeMs;
    agreement.comparableCards += item.agreement.comparableCards;
    agreement.bothNamed += item.agreement.bothNamed;
    agreement.agree += item.agreement.agree;
    agreement.disagree += item.agreement.disagree;
    agreement.recordedNamedRereadAbstained += item.agreement.recordedNamedRereadAbstained;
    agreement.recordedAbstainedRereadAccepted += item.agreement.recordedAbstainedRereadAccepted;
    agreement.bothAbstained += item.agreement.bothAbstained;
    agreement.notComparable += item.agreement.notComparable;
    for (const ex of item.agreement.disagreeExamples) {
      if (disagreeExamples.length < 12) disagreeExamples.push(ex);
    }
    for (const ev of item.events) {
      for (const card of ev.cards) {
        if (card.latencyMs !== null) samples.push(card.latencyMs);
      }
    }
    if (item.warmupMs !== null) warmups.push(item.warmupMs);
  }
  const initValues = items.map((item) => item.initMs);
  return {
    sessions: items.length,
    models: [...new Set(items.map((item) => item.model.name))],
    statusCounts: { total: totalBands, ...statusCounts },
    latencyMs: summarizeLatency(samples, totalBands - samples.length),
    frames,
    agreement: { ...agreement, disagreeExamples },
    initMs: {
      max: Math.max(...initValues),
      mean: initValues.reduce((a, b) => a + b, 0) / initValues.length,
    },
    warmupMs: warmups.length === 0
      ? null
      : {
          max: Math.max(...warmups),
          mean: warmups.reduce((a, b) => a + b, 0) / warmups.length,
        },
  };
}

/* ------------------------------------------------------------------ */
/* 输出                                                                */
/* ------------------------------------------------------------------ */

interface SessionOutput {
  readonly session: string;
  readonly dir: string;
  readonly reportPath: string;
  readonly truth: { readonly provided: boolean; readonly source: string | null };
  readonly warnings: readonly string[];
  readonly recorded: OcrBenchmarkReport;
  readonly neuralReread?: NeuralRereadResult;
}

function pct(v: number | null): string {
  return v === null ? 'n/a' : `${(v * 100).toFixed(1)}%`;
}

function ms(v: number | null): string {
  return v === null ? 'n/a' : `${v.toFixed(1)}ms`;
}

function ratioText(numerator: number, denominator: number): string {
  return `${numerator}/${denominator}`;
}

function formatMetricsLines(label: string, r: OcrBenchmarkReport): string[] {
  const s = r.summary;
  const l = r.latency.overall;
  const highGate = `score>0:≥${r.confidencePolicy.templateLike.minScore}/margin≥${r.confidencePolicy.templateLike.minMargin}; score≤0:≥${r.confidencePolicy.neuralLike.minScore}/margin≥${r.confidencePolicy.neuralLike.minMargin}`;
  const reasons = r.failures.notOkReasons.length === 0
    ? '无'
    : r.failures.notOkReasons.map((x) => `${x.count}× ${x.reason}`).join('; ');
  return [
    `${label}: events=${r.events.total} (ok=${r.events.ok}, notOk=${r.events.notOk}, okAllAbstained=${r.events.okAllAbstained}, okNoCards=${r.events.okNoCards}) | cards=${s.cards}, named=${s.named}, abstain=${s.abstain}, coverage=${pct(s.coverage)}`,
    `  labels: mode=${r.labeling.mode} labeled=${s.labeled} unlabeled=${s.unlabeled} correct=${s.correct} misread=${s.misread} abstainedWithTruth=${s.abstainedWithTruth} accuracyOnDecided=${pct(s.accuracyOnDecided)} (${ratioText(s.correct, s.correct + s.misread)}) accuracyOnAllLabeled=${pct(s.accuracyOnAllLabeled)} (${ratioText(s.correct, s.labeled)})`,
    `  high-confidence audit gate [${highGate}]: named=${s.highConfidenceNamed} labeled=${s.highConfidenceLabeled} misreads=${s.highConfidenceMisread} rate=${pct(s.highConfidenceMisreadRate)} (${ratioText(s.highConfidenceMisread, s.highConfidenceLabeled)})`,
    `  latency tookMs: n=${l.count} missing=${l.missing} p50=${ms(l.p50Ms)} p90=${ms(l.p90Ms)} p95=${ms(l.p95Ms)} p99=${ms(l.p99Ms)} max=${ms(l.maxMs)} mean=${ms(l.meanMs)}`,
    `  origins: open ev=${r.origins.open.events} cards=${r.origins.open.cards} named=${r.origins.open.named} p50=${ms(r.origins.open.latency.p50Ms)}; reroll ev=${r.origins.reroll.events} cards=${r.origins.reroll.cards} named=${r.origins.reroll.named} p50=${ms(r.origins.reroll.latency.p50Ms)}; unknown ev=${r.origins.unknown.events} cards=${r.origins.unknown.cards}`,
    `  engine-like (score sign; not a runtime field): template-like cards=${r.engineLike.templateLike.cards} named=${r.engineLike.templateLike.named}; neural-like cards=${r.engineLike.neuralLike.cards} named=${r.engineLike.neuralLike.named}; unknown cards=${r.engineLike.unknown.cards} named=${r.engineLike.unknown.named}; mixedEvents=${r.engineLike.mixedEvents}`,
    `  failures: notOk=${r.failures.eventNotOk}, okNoCards=${r.failures.okNoCards}, abstainCards=${r.failures.abstainCards}; notOkReasons=[${reasons}]`,
    `  truth alignment: matchedEvents=${r.labeling.truthEventsMatched} unmatchedEvents=${r.labeling.truthEventsUnmatched} appliedCards=${r.labeling.truthCardsApplied} missingSlot=${r.labeling.truthCardsMissingSlot}`,
  ];
}

function formatRereadLines(rr: NeuralRereadResult): string[] {
  const c = rr.statusCounts;
  const a = rr.agreement;
  const l = rr.latencyMs;
  return [
    `  neural-reread: model=${rr.model.name} lexicon=${rr.model.lexiconEntries} (skipped=${rr.model.skippedNames.length}) thresholds=score≥${rr.model.thresholds.minScore}/margin≥${rr.model.thresholds.minMargin} EP=${rr.model.executionProvider}`,
    `  reread counts: total=${c.total} accepted=${c.accepted} rejectedScore=${c.rejectedScore} rejectedMargin=${c.rejectedMargin} noCandidate=${c.noCandidate} noText=${c.noText} error=${c.error} unavailable=${c.unavailable}`,
    `  reread timing: init=${ms(rr.initMs)} warmup=${ms(rr.warmupMs)} decodeFrames=${rr.frames.decodedFrames} decodeMs=${rr.frames.decodeMs.toFixed(1)}ms | perBand n=${l.count} missing=${l.missing} p50=${ms(l.p50Ms)} p90=${ms(l.p90Ms)} p95=${ms(l.p95Ms)} p99=${ms(l.p99Ms)} max=${ms(l.maxMs)} mean=${ms(l.meanMs)}`,
    `  reread frames: withCards=${rr.frames.eventsWithCards} zeroCard=${rr.frames.zeroCardEvents} matched=${rr.frames.matchedEvents} unavailableEvents=${rr.frames.unavailableEvents} decodeFailures=${rr.frames.decodeFailures}`,
    `  reread agreement vs recorded (consistency, NOT accuracy): comparable=${a.comparableCards} bothNamed=${a.bothNamed} agree=${a.agree} disagree=${a.disagree} recordedNamed→rereadAbstain=${a.recordedNamedRereadAbstained} recordedAbstain→rereadNamed=${a.recordedAbstainedRereadAccepted} bothAbstain=${a.bothAbstained} notComparable=${a.notComparable}`,
    ...formatMetricsLines('  reread summary', rr.summary),
  ];
}

function formatRereadAggregateLines(a: RereadAggregate): string[] {
  const c = a.statusCounts;
  const g = a.agreement;
  const l = a.latencyMs;
  return [
    `== 神经重跑汇总（${a.sessions} sessions; models=${a.models.join(', ')}; 仍是重跑一致性，不是准确率） ==`,
    `  status: total=${c.total} accepted=${c.accepted} rejectedScore=${c.rejectedScore} rejectedMargin=${c.rejectedMargin} noCandidate=${c.noCandidate} noText=${c.noText} error=${c.error} unavailable=${c.unavailable}`,
    `  frames: withCards=${a.frames.eventsWithCards} zeroCard=${a.frames.zeroCardEvents} matched=${a.frames.matchedEvents} decodedFrames=${a.frames.decodedFrames} decodeFailures=${a.frames.decodeFailures} unavailableEvents=${a.frames.unavailableEvents} decodeMsTotal=${a.frames.decodeMs.toFixed(1)}ms`,
    `  perBand latency: n=${l.count} missing=${l.missing} p50=${ms(l.p50Ms)} p90=${ms(l.p90Ms)} p95=${ms(l.p95Ms)} p99=${ms(l.p99Ms)} max=${ms(l.maxMs)} mean=${ms(l.meanMs)} (不含解码/模型初始化/预热/IPC)`,
    `  agreement vs recorded: comparable=${g.comparableCards} bothNamed=${g.bothNamed} agree=${g.agree} disagree=${g.disagree} recordedNamed→rereadAbstain=${g.recordedNamedRereadAbstained} recordedAbstain→rereadNamed=${g.recordedAbstainedRereadAccepted} bothAbstain=${g.bothAbstained} notComparable=${g.notComparable}`,
    `  model init per session: max=${ms(a.initMs.max)} mean=${ms(a.initMs.mean)} | warmup=${a.warmupMs === null ? 'n/a' : `max=${ms(a.warmupMs.max)} mean=${ms(a.warmupMs.mean)}`}`,
  ];
}

function formatSession(result: SessionOutput): string[] {
  const lines = [
    `== ${result.session} ==`,
    `  dir=${result.dir}`,
    `  truth=${result.truth.provided ? result.truth.source : '未提供（accuracy 不计算）'}`,
    ...formatMetricsLines('recorded', result.recorded),
  ];
  if (result.neuralReread !== undefined) lines.push(...formatRereadLines(result.neuralReread));
  if (result.warnings.length > 0) {
    lines.push(`  warnings (${result.warnings.length}):`);
    for (const w of result.warnings) lines.push(`    - ${w}`);
  }
  return lines;
}

function formatHuman(payload: {
  readonly sessions: readonly SessionOutput[];
  readonly aggregate: {
    readonly recorded: OcrBenchmarkReport;
    readonly neuralReread: OcrBenchmarkReport | null;
    readonly neuralRereadPooled: RereadAggregate | null;
  };
}): string {
  const lines: string[] = [
    'Hexbox OCR 基准审计（只读；无人工真值时不计算 accuracy）',
    '说明：coverage=命名/卡位；高置信是审计门槛不是运行时阈值；引擎分层仅按 score 符号。',
  ];
  for (const s of payload.sessions) {
    lines.push('');
    lines.push(...formatSession(s));
  }
  lines.push('');
  lines.push('== 汇总（合并计数/延迟样本，不平均百分比） ==');
  lines.push(...formatMetricsLines(`ALL recorded (${payload.sessions.length} sessions)`, payload.aggregate.recorded));
  if (payload.aggregate.neuralReread !== null) {
    lines.push(...formatMetricsLines('ALL neural-reread', payload.aggregate.neuralReread));
    if (payload.aggregate.neuralRereadPooled !== null) {
      lines.push(...formatRereadAggregateLines(payload.aggregate.neuralRereadPooled));
    }
  }
  return lines.join('\n');
}

/* ------------------------------------------------------------------ */
/* main                                                                */
/* ------------------------------------------------------------------ */

async function run(opts: CliOptions): Promise<unknown> {
  if (opts.truthDir !== null) {
    let st;
    try {
      st = statSync(opts.truthDir);
    } catch (err) {
      throw new CliError(`--truth-dir 目录不可读: ${opts.truthDir} (${errorText(err)})`);
    }
    if (!st.isDirectory()) throw new CliError(`--truth-dir 不是目录: ${opts.truthDir}`);
  }
  const targets = discoverSessions(opts);
  const inputs = targets.map((target) => loadSession(target, opts));

  if (opts.out !== null) {
    const comparable = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p);
    for (const target of targets) {
      const dir = comparable(resolve(target.dir));
      const out = comparable(opts.out);
      if (out === dir || out.startsWith(dir + sep)) {
        throw new CliError(`拒绝 --out 写进会话目录（基准只读）: ${opts.out}`);
      }
    }
  }

  let scorer: NeuralScorer | null = null;
  const sessionWarnings: string[][] = inputs.map((input) => [...input.warnings]);
  const outputs: SessionOutput[] = [];
  try {
    if (opts.neural) scorer = await createNeuralScorer(opts);
    for (const input of inputs) {
      const index = outputs.length;
      let neuralReread: NeuralRereadResult | undefined;
      if (scorer !== null) {
        const sess: SessionInput = { ...input, warnings: sessionWarnings[index]! };
        neuralReread = await runNeuralReread(sess, scorer);
      }
      outputs.push({
        session: input.label,
        dir: input.dir,
        reportPath: input.reportPath,
        truth: { provided: input.truth !== null, source: input.truthSource },
        warnings: sessionWarnings[index]!,
        recorded: input.recorded,
        ...(neuralReread === undefined ? {} : { neuralReread }),
      });
    }
  } finally {
    await scorer?.close();
  }

  const aggregateRecorded = aggregateOcrBenchmarkReports(outputs.map((o) => o.recorded));
  const rereadSummaries = outputs.map((o) => o.neuralReread?.summary).filter((r): r is OcrBenchmarkReport => r !== undefined);
  const aggregateReread = rereadSummaries.length > 0 ? aggregateOcrBenchmarkReports(rereadSummaries) : null;
  const aggregateRereadPooled = aggregateRereadResults(outputs.flatMap((o) => (o.neuralReread === undefined ? [] : [o.neuralReread])));
  return {
    schemaVersion: 1,
    tool: 'eval-augment-ocr',
    mode: { neuralReread: opts.neural, groundTruth: opts.truth !== null || opts.truthDir !== null },
    notes: [
      '没有人工 ground truth 时 accuracy 类字段为 null，highConfidenceMisread* 不计算；不能把 coverage 或重跑一致性当作准确率。',
      'tookMs 是录制 worker 整轮识别处理耗时（含抓帧/IPC/回退），不是纯模型时延；延迟分位用最近秩。',
      '高置信门槛仅是审计策略，未做概率校准，不是运行时阈值；引擎分层按 score 符号启发式，不是运行时引擎字段。',
      '神经重跑使用当前模型/字典与录制 native 帧时间启发式配对；其单卡时延只含名字带处理（crop+灰度+预处理+ORT+CTC），不含解码/初始化。',
      '神经重跑只重跑名字带；reread summary/events 的 ok、reason、origin、tookMs 等事件元数据沿用录制值（tookMs 置 null），卡位的命名/真值判定/分数才是重跑结果。',
      '人工标注只评估已检测的卡位，不衡量检测召回；没有标注文件时不会从旧报告推导真值。',
    ],
    limitations: [
      {
        id: 'ground_truth',
        state: 'caller_supplied_only',
        detail: '仓库没有人工标注真值；只有 --truth/--truth-dir 提供且通过 schema 校验的标注才产生 accuracy/highConfidenceMisreadRate，逐会话见 truth.provided。',
      },
      {
        id: 'fallback_engine',
        state: 'not_recorded',
        detail: '识别报告没有引擎/回退字段；engineLike 仅按 score 符号启发式分层，不能证明某卡走了神经、模板或发生回退。',
      },
      {
        id: 'detection_recall',
        state: 'not_measured',
        detail: '报告只含已经检测出的卡位；漏检面板/卡位没有记录，无法由本工具计算检测召回。',
      },
      {
        id: 'recorded_latency',
        state: 'partially_observable',
        detail: 'tookMs 是录制 worker 的整轮识别耗时（含抓帧/IPC/回退）；旧会话含 <1ms 样本，已逐会话 warning，不能当作纯模型时延；它不是端到端展示延迟。',
      },
      {
        id: 'score_calibration',
        state: 'not_calibrated',
        detail: 'score/margin 是模型相似度/差距或模板分数量纲，未校准成概率；高置信门槛只是离线审计策略，正负阈值不可互相套用。',
      },
      {
        id: 'neural_reread',
        state: opts.neural ? 'heuristic_timing_alignment' : 'not_run',
        detail: '--neural 用当前模型/字典在录制 native 帧上重跑名字带闭集识别，按时间最近回看配对；结果只是可测覆盖/耗时/与录制一致性，不是准确率，也不代表当时运行的模型。',
      },
    ],
    aggregate: { recorded: aggregateRecorded, neuralReread: aggregateReread, neuralRereadPooled: aggregateRereadPooled },
    sessions: outputs,
  };
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const opts = parseArgs(argv);
  if (opts.help) {
    process.stdout.write(`${HELP}\n`);
    return;
  }
  const payload = await run(opts) as {
    readonly sessions: readonly SessionOutput[];
    readonly aggregate: {
      readonly recorded: OcrBenchmarkReport;
      readonly neuralReread: OcrBenchmarkReport | null;
      readonly neuralRereadPooled: RereadAggregate | null;
    };
  };
  const jsonText = `${JSON.stringify(payload, null, 2)}\n`;
  if (opts.out !== null) {
    try {
      writeFileSync(opts.out, jsonText, 'utf8');
    } catch (err) {
      throw new CliError(`写 --out 失败: ${opts.out} (${errorText(err)})`);
    }
  }
  if (opts.json) {
    process.stdout.write(jsonText);
  } else {
    process.stdout.write(`${formatHuman(payload)}\n`);
    if (opts.out !== null) process.stdout.write(`\nJSON 已写: ${opts.out}\n`);
  }
}

try {
  await main();
} catch (err) {
  if (err instanceof CliError || err instanceof OcrBenchmarkInputError) {
    process.stderr.write(`✗ ${err.message}\n`);
  } else {
    process.stderr.write(`✗ 未预期错误: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
  }
  process.exitCode = 2;
}
