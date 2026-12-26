/**
 * OCR 基准审计（纯逻辑）——把录制的识别结果变成可复核的指标，而不是另一个识别器。
 *
 * 输入是 `report.json.recognized`（`AugmentRecognizedRow[]`）或离线重跑得到的同类事件；
 * 输出区分三类事实：
 *   1. 可测事实：named / abstain、score、margin、tookMs、ok=false 的原因；
 *   2. 有标注才有的事实：accuracy、high-confidence misread；没有 `GroundTruth` 就明确 null；
 *   3. 推定字段：没有运行时引擎字段，只能按 score 符号给 template-like / neural-like 分层。
 *
 * 本文件不读文件、不加载模型、不改运行时阈值；CLI 负责 IO 和可选的神经网络重跑。
 * 高置信度是**审计策略**（`DEFAULT_CONFIDENCE_POLICY`），只用于给错读分层，
 * 不代表运行时阈值或已校准的置信概率。
 */

import {
  NEURAL_NAME_THRESHOLDS,
  ctcLogProbability,
  type NameLexiconEntry,
} from './augment-ocr-neural.ts';
import type { AugmentNameKind } from './augment-ocr.ts';

/* ------------------------------------------------------------------ */
/* 输入与规范化                                                        */
/* ------------------------------------------------------------------ */

export interface BenchmarkRect {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

/** 一张卡在产物里的 OCR 结果（`name=null` 即弃读）。 */
export interface BenchmarkCard {
  /** 在该事件 `cards` 数组里的下标（0 起）。 */
  readonly index: number;
  readonly rect: BenchmarkRect | null;
  readonly augmentId: number | null;
  readonly name: string | null;
  readonly score: number | null;
  readonly margin: number | null;
}

export type BenchmarkOrigin = 'open' | 'reroll' | 'unknown';

/** 一次识别事件。时间、来源、耗时缺失不会导致失败，但会如实标 null / unknown。 */
export interface BenchmarkEvent {
  readonly atMs: number;
  readonly ok: boolean;
  readonly reason: string;
  readonly origin: BenchmarkOrigin;
  readonly regionIndex: number | null;
  readonly tookMs: number | null;
  readonly cards: readonly BenchmarkCard[];
}

export interface NormalizedRecognitions {
  readonly events: readonly BenchmarkEvent[];
  /** 非致命的数据形状问题（缺字段、坏 rect 等），供 CLI 透出。 */
  readonly warnings: readonly string[];
}

/** 输入结构损坏（不是 JSON 对象 / 缺 recognized / 关键字段类型错）。 */
export class OcrBenchmarkInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OcrBenchmarkInputError';
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function finiteNumberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function nonEmptyStringOrNull(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function parseRect(value: unknown): BenchmarkRect | null {
  if (!isRecord(value)) return null;
  const x = finiteNumberOrNull(value.x);
  const y = finiteNumberOrNull(value.y);
  const w = finiteNumberOrNull(value.w);
  const h = finiteNumberOrNull(value.h);
  if (x === null || y === null || w === null || h === null) return null;
  if (w <= 0 || h <= 0) return null;
  return { x, y, w, h };
}

function readOptionalNumber(
  row: Record<string, unknown>,
  key: string,
  path: string,
  warnings: string[],
): number | null {
  const raw = row[key];
  if (raw === undefined || raw === null) return null;
  const n = finiteNumberOrNull(raw);
  if (n === null) {
    warnings.push(`${path}.${key} 不是有限数字 → 按缺失（null）处理`);
    return null;
  }
  return n;
}

/**
 * 把 `report.json` 的原始 JSON 规范化为基准事件。
 *
 * 关键结构（对象里的 `recognized` 数组、每行的 `atMs`/`ok`/`cards`）损坏会抛错；
 * 单卡字段缺失或类型不对只降级为 null 并写 warning，不编造识别结果。
 */
export function normalizeRecognizedReport(raw: unknown): NormalizedRecognitions {
  if (!isRecord(raw)) throw new OcrBenchmarkInputError('报告不是 JSON 对象');
  const recognized = raw.recognized;
  if (!Array.isArray(recognized)) {
    throw new OcrBenchmarkInputError('报告缺少 recognized 数组');
  }
  const warnings: string[] = [];
  const events: BenchmarkEvent[] = [];

  for (let i = 0; i < recognized.length; i++) {
    const rowPath = `recognized[${i}]`;
    const row = recognized[i];
    if (!isRecord(row)) throw new OcrBenchmarkInputError(`${rowPath} 不是对象`);
    const atMs = finiteNumberOrNull(row.atMs);
    if (atMs === null) throw new OcrBenchmarkInputError(`${rowPath}.atMs 不是有限数字`);
    if (typeof row.ok !== 'boolean') throw new OcrBenchmarkInputError(`${rowPath}.ok 不是布尔值`);
    const ok = row.ok;
    let cardsRaw: unknown[] = [];
    if (Array.isArray(row.cards)) {
      cardsRaw = row.cards;
    } else if (row.cards === undefined && !ok) {
      warnings.push(`${rowPath}.cards 缺失（not-ok 事件）→ 按空数组处理`);
    } else {
      throw new OcrBenchmarkInputError(`${rowPath}.cards 不是数组`);
    }

    const cards: BenchmarkCard[] = [];
    for (let j = 0; j < cardsRaw.length; j++) {
      const cardPath = `${rowPath}.cards[${j}]`;
      const rawCard = cardsRaw[j];
      if (!isRecord(rawCard)) throw new OcrBenchmarkInputError(`${cardPath} 不是对象`);
      const augmentId = readOptionalNumber(rawCard, 'augmentId', cardPath, warnings);
      if (augmentId !== null && !Number.isInteger(augmentId)) {
        warnings.push(`${cardPath}.augmentId 不是整数 → 忽略`);
      }
      const rawName = rawCard.name;
      let name: string | null = null;
      if (rawName !== undefined && rawName !== null) {
        if (typeof rawName === 'string') name = nonEmptyStringOrNull(rawName);
        else warnings.push(`${cardPath}.name 不是字符串 → 按缺失（null）处理`);
      }
      let rect: BenchmarkRect | null = null;
      if (rawCard.rect !== undefined && rawCard.rect !== null) {
        rect = parseRect(rawCard.rect);
        if (rect === null) warnings.push(`${cardPath}.rect 无效 → 重跑时跳过该卡`);
      }
      cards.push({
        index: j,
        rect,
        augmentId: augmentId !== null && Number.isInteger(augmentId) ? augmentId : null,
        name,
        score: readOptionalNumber(rawCard, 'score', cardPath, warnings),
        margin: readOptionalNumber(rawCard, 'margin', cardPath, warnings),
      });
    }

    let origin: BenchmarkOrigin = 'unknown';
    if (row.origin === 'open' || row.origin === 'reroll') origin = row.origin;
    else if (row.origin !== undefined && row.origin !== null) {
      warnings.push(`${rowPath}.origin=${JSON.stringify(row.origin)} → 归为 unknown`);
    }
    const regionIndex = readOptionalNumber(row, 'regionIndex', rowPath, warnings);
    let tookMs = readOptionalNumber(row, 'tookMs', rowPath, warnings);
    if (tookMs !== null && tookMs < 0) {
      warnings.push(`${rowPath}.tookMs < 0 → 按缺失处理`);
      tookMs = null;
    }
    let reason = '';
    if (typeof row.reason === 'string') reason = row.reason;
    else if (row.reason !== undefined && row.reason !== null) {
      warnings.push(`${rowPath}.reason 不是字符串 → 置空`);
    }
    events.push({ atMs, ok, reason, origin, regionIndex, tookMs, cards });
  }
  return { events, warnings };
}

/* ------------------------------------------------------------------ */
/* 人工 ground truth（可选；没有就不算 accuracy）                       */
/* ------------------------------------------------------------------ */

export interface TruthCard {
  /** 对应同一事件 `cards` 数组里的下标。 */
  readonly index: number;
  readonly augmentId: number | null;
  readonly name: string | null;
}

export interface TruthEvent {
  readonly atMs: number;
  readonly cards: readonly TruthCard[];
}

export interface GroundTruth {
  readonly schemaVersion: 1;
  readonly session: string | null;
  readonly events: readonly TruthEvent[];
}

/**
 * 校验人工标注文件。格式：
 * `{ "schemaVersion": 1, "session"?: "目录名", "events": [{ "atMs": 位置, "cards": [{ "index": 0, "augmentId": 1002, "name": "…" }] }] }`
 *
 * 标注是逐事件、逐卡位（`index` 为 `report.recognized[].cards` 的下标）的；
 * 它只评估已检测出的卡位，不衡量检测召回，也不会从历史报告自动生成真值。
 */
export function parseGroundTruth(raw: unknown): GroundTruth {
  if (!isRecord(raw)) throw new OcrBenchmarkInputError('ground truth 不是 JSON 对象');
  if (raw.schemaVersion !== 1) {
    throw new OcrBenchmarkInputError('ground truth 需要 schemaVersion: 1');
  }
  let session: string | null = null;
  if (raw.session !== undefined && raw.session !== null) {
    if (typeof raw.session !== 'string' || raw.session.trim().length === 0) {
      throw new OcrBenchmarkInputError('ground truth.session 必须是非空字符串');
    }
    session = raw.session.trim();
  }
  if (!Array.isArray(raw.events)) throw new OcrBenchmarkInputError('ground truth.events 不是数组');
  const seenTimes = new Set<number>();
  const events: TruthEvent[] = [];
  for (let i = 0; i < raw.events.length; i++) {
    const path = `truth.events[${i}]`;
    const rawEvent = raw.events[i];
    if (!isRecord(rawEvent)) throw new OcrBenchmarkInputError(`${path} 不是对象`);
    const atMs = finiteNumberOrNull(rawEvent.atMs);
    if (atMs === null) throw new OcrBenchmarkInputError(`${path}.atMs 不是有限数字`);
    if (seenTimes.has(atMs)) throw new OcrBenchmarkInputError(`${path}.atMs=${atMs} 重复`);
    seenTimes.add(atMs);
    if (!Array.isArray(rawEvent.cards)) throw new OcrBenchmarkInputError(`${path}.cards 不是数组`);
    const seenIndexes = new Set<number>();
    const cards: TruthCard[] = [];
    for (let j = 0; j < rawEvent.cards.length; j++) {
      const cardPath = `${path}.cards[${j}]`;
      const rawCard = rawEvent.cards[j];
      if (!isRecord(rawCard)) throw new OcrBenchmarkInputError(`${cardPath} 不是对象`);
      const index = rawCard.index;
      if (typeof index !== 'number' || !Number.isInteger(index) || index < 0) {
        throw new OcrBenchmarkInputError(`${cardPath}.index 必须是非负整数`);
      }
      if (seenIndexes.has(index)) throw new OcrBenchmarkInputError(`${cardPath}.index=${index} 重复`);
      seenIndexes.add(index);
      let augmentId: number | null = null;
      if (rawCard.augmentId !== undefined && rawCard.augmentId !== null) {
        if (typeof rawCard.augmentId !== 'number' || !Number.isInteger(rawCard.augmentId)) {
          throw new OcrBenchmarkInputError(`${cardPath}.augmentId 必须是整数或 null`);
        }
        augmentId = rawCard.augmentId;
      }
      let name: string | null = null;
      if (rawCard.name !== undefined && rawCard.name !== null) {
        name = nonEmptyStringOrNull(rawCard.name);
        if (name === null) throw new OcrBenchmarkInputError(`${cardPath}.name 必须是非空字符串或 null`);
      }
      if (augmentId === null && name === null) {
        throw new OcrBenchmarkInputError(`${cardPath} 至少需要 augmentId 或 name 之一`);
      }
      cards.push({ index, augmentId, name });
    }
    events.push({ atMs, cards });
  }
  return { schemaVersion: 1, session, events };
}

/* ------------------------------------------------------------------ */
/* 置信度策略、引擎分层                                                */
/* ------------------------------------------------------------------ */

export interface ConfidenceGate {
  readonly minScore: number;
  readonly minMargin: number;
}

export interface BenchmarkConfidencePolicy {
  readonly templateLike: ConfidenceGate;
  readonly neuralLike: ConfidenceGate;
}

/**
 * 审计用高置信门槛（不是运行时阈值、没有经过概率校准）：
 * - template-like（score > 0）：两端都高于模板接受门槛，取 score ≥ 0.70 / margin ≥ 0.10；
 * - neural-like（score ≤ 0）：比神经接受门槛 -3.0/0.8 更严，取 score ≥ -1.0 / margin ≥ 2.0。
 * 目的只是把“高置信却错”单独分出来提醒；改它不影响任何产品逻辑。
 */
export const DEFAULT_CONFIDENCE_POLICY: BenchmarkConfidencePolicy = {
  templateLike: { minScore: 0.7, minMargin: 0.1 },
  neuralLike: { minScore: -1.0, minMargin: 2.0 },
};

export type EngineLike = 'template-like' | 'neural-like' | 'unknown';

export const ENGINE_LIKE_RULE =
  '按 score 符号启发式分层：>0 为 template-like，≤0 为 neural-like，score 缺失为 unknown；不是运行时引擎字段。';

export function engineLikeForScore(score: number | null): EngineLike {
  if (score === null) return 'unknown';
  return score > 0 ? 'template-like' : 'neural-like';
}

export function isNamedCard(card: Pick<BenchmarkCard, 'name'>): boolean {
  return typeof card.name === 'string' && card.name.trim().length > 0;
}

/** 仅当 named 且分数/分差都达到对应审计门槛时为高置信。 */
export function isHighConfidenceCard(
  card: Pick<BenchmarkCard, 'name' | 'score' | 'margin'>,
  policy: BenchmarkConfidencePolicy = DEFAULT_CONFIDENCE_POLICY,
): boolean {
  if (!isNamedCard(card)) return false;
  if (card.score === null || card.margin === null) return false;
  const gate = engineLikeForScore(card.score) === 'template-like'
    ? policy.templateLike
    : policy.neuralLike;
  return card.score >= gate.minScore && card.margin >= gate.minMargin;
}

/* ------------------------------------------------------------------ */
/* 指标                                                                */
/* ------------------------------------------------------------------ */

export interface LatencySummary {
  readonly count: number;
  readonly missing: number;
  readonly minMs: number | null;
  readonly p50Ms: number | null;
  readonly p90Ms: number | null;
  readonly p95Ms: number | null;
  readonly p99Ms: number | null;
  readonly maxMs: number | null;
  readonly meanMs: number | null;
}

/** 最近秩（nearest-rank）分位数：升序数组里第 ceil(q*n) 个样本；空数组为 null。 */
export function percentileNearestRank(sortedAscending: readonly number[], q: number): number | null {
  const n = sortedAscending.length;
  if (n === 0) return null;
  const clamped = Math.min(1, Math.max(0, q));
  const rank = Math.max(1, Math.ceil(clamped * n));
  return sortedAscending[Math.min(n, rank) - 1] ?? null;
}

export function summarizeLatency(samplesMs: readonly number[], missing = 0): LatencySummary {
  const clean = samplesMs.filter((v) => Number.isFinite(v) && v >= 0);
  if (clean.length === 0) {
    return {
      count: 0,
      missing,
      minMs: null,
      p50Ms: null,
      p90Ms: null,
      p95Ms: null,
      p99Ms: null,
      maxMs: null,
      meanMs: null,
    };
  }
  const sorted = [...clean].sort((a, b) => a - b);
  const sum = sorted.reduce((a, b) => a + b, 0);
  return {
    count: sorted.length,
    missing,
    minMs: sorted[0] ?? null,
    p50Ms: percentileNearestRank(sorted, 0.5),
    p90Ms: percentileNearestRank(sorted, 0.9),
    p95Ms: percentileNearestRank(sorted, 0.95),
    p99Ms: percentileNearestRank(sorted, 0.99),
    maxMs: sorted[sorted.length - 1] ?? null,
    meanMs: sum / sorted.length,
  };
}

export interface CardMetrics {
  readonly cards: number;
  readonly named: number;
  readonly abstain: number;
  readonly labeled: number;
  readonly unlabeled: number;
  readonly correct: number;
  readonly misread: number;
  /** 有标注但 OCR 弃读的卡位数（保守算未命中，不算 correct）。 */
  readonly abstainedWithTruth: number;
  /** 命名且达到审计门槛（不论有没有真值）。 */
  readonly highConfidenceNamed: number;
  /** 有标注的命名卡里达到审计门槛的数量。 */
  readonly highConfidenceLabeled: number;
  readonly highConfidenceMisread: number;
  /** named / cards；空会话为 null。 */
  readonly coverage: number | null;
  /** correct / (correct + misread)；没有有标注的命名卡为 null。 */
  readonly accuracyOnDecided: number | null;
  /** correct / labeled；弃读计为未命中；没有任何标注为 null。 */
  readonly accuracyOnAllLabeled: number | null;
  /** misread / (correct + misread)。 */
  readonly misreadRateOnDecided: number | null;
  /** highConfidenceMisread / highConfidenceLabeled。 */
  readonly highConfidenceMisreadRate: number | null;
}

interface MutableCardMetrics {
  cards: number;
  named: number;
  abstain: number;
  labeled: number;
  unlabeled: number;
  correct: number;
  misread: number;
  abstainedWithTruth: number;
  highConfidenceNamed: number;
  highConfidenceLabeled: number;
  highConfidenceMisread: number;
}

function emptyCardMetrics(): MutableCardMetrics {
  return {
    cards: 0,
    named: 0,
    abstain: 0,
    labeled: 0,
    unlabeled: 0,
    correct: 0,
    misread: 0,
    abstainedWithTruth: 0,
    highConfidenceNamed: 0,
    highConfidenceLabeled: 0,
    highConfidenceMisread: 0,
  };
}

function ratio(num: number, den: number): number | null {
  return den > 0 ? num / den : null;
}

function finalizeCardMetrics(m: MutableCardMetrics): CardMetrics {
  const decided = m.correct + m.misread;
  return {
    ...m,
    coverage: ratio(m.named, m.cards),
    accuracyOnDecided: ratio(m.correct, decided),
    accuracyOnAllLabeled: ratio(m.correct, m.labeled),
    misreadRateOnDecided: ratio(m.misread, decided),
    highConfidenceMisreadRate: ratio(m.highConfidenceMisread, m.highConfidenceLabeled),
  };
}

interface MutableOriginSummary {
  events: number;
  okEvents: number;
  notOkEvents: number;
  cards: number;
  named: number;
  abstain: number;
  samples: number[];
  missingLatency: number;
}

function emptyOriginSummary(): MutableOriginSummary {
  return {
    events: 0,
    okEvents: 0,
    notOkEvents: 0,
    cards: 0,
    named: 0,
    abstain: 0,
    samples: [],
    missingLatency: 0,
  };
}

export interface OriginSummary {
  readonly events: number;
  readonly okEvents: number;
  readonly notOkEvents: number;
  readonly cards: number;
  readonly named: number;
  readonly abstain: number;
  readonly latency: LatencySummary;
}

export interface EventSummary {
  readonly total: number;
  readonly ok: number;
  readonly notOk: number;
  readonly okWithNamedCards: number;
  readonly okAllAbstained: number;
  readonly okNoCards: number;
}

export interface FailureSummary {
  readonly eventNotOk: number;
  readonly okNoCards: number;
  readonly abstainCards: number;
  /** 仅 `ok=false` 带原因；按次数降序、原因字典序升序。 */
  readonly notOkReasons: readonly { readonly reason: string; readonly count: number }[];
  readonly note: string;
}

export interface LabelingSummary {
  readonly mode: 'unlabeled' | 'partial' | 'labeled';
  readonly truthEventsMatched: number;
  readonly truthEventsUnmatched: number;
  readonly truthCardsApplied: number;
  readonly truthCardsMissingSlot: number;
}

export interface EngineLikeBreakdown {
  readonly templateLike: CardMetrics;
  readonly neuralLike: CardMetrics;
  readonly unknown: CardMetrics;
  /** 命名卡同时含 >0 与 ≤0 分数的事件数（疑似同会话混合/回退）。 */
  readonly mixedEvents: number;
  readonly rule: string;
}

export interface OcrBenchmarkReport {
  readonly schemaVersion: 1;
  readonly scope: 'recorded-report' | 'neural-reread';
  readonly summary: CardMetrics;
  readonly events: EventSummary;
  readonly failures: FailureSummary;
  readonly latency: {
    readonly overall: LatencySummary;
    readonly byOrigin: {
      readonly open: LatencySummary;
      readonly reroll: LatencySummary;
      readonly unknown: LatencySummary;
    };
    /** 每个事件的 tookMs 原样本（缺失的不进样本）；用于汇总重算分位。 */
    readonly samplesByOrigin: {
      readonly open: readonly number[];
      readonly reroll: readonly number[];
      readonly unknown: readonly number[];
    };
  };
  readonly origins: {
    readonly open: OriginSummary;
    readonly reroll: OriginSummary;
    readonly unknown: OriginSummary;
  };
  readonly engineLike: EngineLikeBreakdown;
  readonly labeling: LabelingSummary;
  readonly confidencePolicy: BenchmarkConfidencePolicy;
}

export interface EvaluateOptions {
  readonly events: readonly BenchmarkEvent[];
  readonly truth?: GroundTruth | null;
  readonly confidencePolicy?: BenchmarkConfidencePolicy;
  readonly scope?: 'recorded-report' | 'neural-reread';
}

const TRUTH_MATCH_RULE =
  '至少一个非空字段才算命名；所有非空字段都与 truth 的对应非空字段完全相等，truth 为 null（或未给）的字段不比较；空串/空名称不算命名。';
const FAILURE_NOTE =
  'Cards 里 name=null 时报告不保留被拒的原始分数/阈值原因，故弃读只按卡位统计；只能对 ok=false 的事件原因分层。';

function compareReason(a: { reason: string; count: number }, b: { reason: string; count: number }): number {
  if (b.count !== a.count) return b.count - a.count;
  return a.reason < b.reason ? -1 : a.reason > b.reason ? 1 : 0;
}

function sortedLatency(samples: readonly number[], missing = 0): LatencySummary {
  return summarizeLatency(samples, missing);
}

/**
 * 评估一组事件。缺省无 ground truth：accuracy / high-confidence misread 均为 null / 0，
 * `labeling.mode` 必为 `unlabeled`，不会把“没有标注”伪装成 100% 或 0% 准确率。
 */
export function evaluateOcrEvents(options: EvaluateOptions): OcrBenchmarkReport {
  const policy = options.confidencePolicy ?? DEFAULT_CONFIDENCE_POLICY;
  const truth = options.truth ?? null;
  const truthByAtMs = new Map<number, Map<number, TruthCard>>();
  if (truth !== null) {
    for (const ev of truth.events) {
      const map = new Map<number, TruthCard>();
      for (const card of ev.cards) map.set(card.index, card);
      truthByAtMs.set(ev.atMs, map);
    }
  }

  const summary = emptyCardMetrics();
  const engineAcc = {
    'template-like': emptyCardMetrics(),
    'neural-like': emptyCardMetrics(),
    unknown: emptyCardMetrics(),
  };
  const originAcc: Record<BenchmarkOrigin, MutableOriginSummary> = {
    open: emptyOriginSummary(),
    reroll: emptyOriginSummary(),
    unknown: emptyOriginSummary(),
  };
  const reasonCounts = new Map<string, number>();
  const eventStats = {
    total: 0,
    ok: 0,
    notOk: 0,
    okWithNamedCards: 0,
    okAllAbstained: 0,
    okNoCards: 0,
  };
  let mixedEvents = 0;
  let truthEventsMatched = 0;
  let truthCardsApplied = 0;
  let truthCardsMissingSlot = 0;
  let abstainCards = 0;

  for (const ev of options.events) {
    eventStats.total++;
    const origin = originAcc[ev.origin];
    origin.events++;
    if (ev.ok) {
      eventStats.ok++;
      origin.okEvents++;
    } else {
      eventStats.notOk++;
      origin.notOkEvents++;
      const reason = ev.reason.trim().length > 0 ? ev.reason.trim() : '(no reason)';
      reasonCounts.set(reason, (reasonCounts.get(reason) ?? 0) + 1);
    }
    if (ev.tookMs !== null && Number.isFinite(ev.tookMs) && ev.tookMs >= 0) {
      origin.samples.push(ev.tookMs);
    } else {
      origin.missingLatency++;
    }

    const truthEvent = truthByAtMs.get(ev.atMs);
    if (truthEvent !== undefined) {
      truthEventsMatched++;
      for (const truthCard of truthEvent.values()) {
        if (ev.cards.some((c) => c.index === truthCard.index)) truthCardsApplied++;
        else truthCardsMissingSlot++;
      }
    }

    let namedInEvent = 0;
    let templateNamedInEvent = 0;
    let neuralNamedInEvent = 0;
    for (const card of ev.cards) {
      const named = isNamedCard(card);
      const truthCard = truthEvent?.get(card.index) ?? null;
      const labeled = truthCard !== null;
      const high = isHighConfidenceCard(card, policy);
      const engine = engineLikeForScore(card.score);

      const bump = (acc: MutableCardMetrics, asTruth: TruthCard | null): boolean => {
        acc.cards++;
        if (named) acc.named++;
        else acc.abstain++;
        if (high) acc.highConfidenceNamed++;
        if (asTruth === null) {
          acc.unlabeled++;
          return false;
        }
        acc.labeled++;
        if (!named) {
          acc.abstainedWithTruth++;
          return false;
        }
        if (high) acc.highConfidenceLabeled++;
        const hasId = card.augmentId !== null;
        const hasName = card.name !== null;
        const correct = (hasId || hasName)
          && (!hasId || asTruth.augmentId === null || card.augmentId === asTruth.augmentId)
          && (!hasName || asTruth.name === null || card.name === asTruth.name);
        if (correct) acc.correct++;
        else {
          acc.misread++;
          if (high) acc.highConfidenceMisread++;
        }
        return true;
      };

      bump(summary, truthCard);
      bump(engineAcc[engine], truthCard);
      origin.cards++;
      if (named) origin.named++;
      else {
        origin.abstain++;
        abstainCards++;
      }
      if (named) {
        namedInEvent++;
        if (engine === 'template-like') templateNamedInEvent++;
        if (engine === 'neural-like') neuralNamedInEvent++;
      }
    }
    if (ev.ok) {
      if (namedInEvent > 0) eventStats.okWithNamedCards++;
      else if (ev.cards.length === 0) eventStats.okNoCards++;
      else eventStats.okAllAbstained++;
    }
    if (templateNamedInEvent > 0 && neuralNamedInEvent > 0) mixedEvents++;
  }

  const finishedSummary = finalizeCardMetrics(summary);
  const scope = options.scope ?? 'recorded-report';
  const mode: LabelingSummary['mode'] = finishedSummary.labeled === 0
    ? 'unlabeled'
    : finishedSummary.unlabeled > 0
      ? 'partial'
      : 'labeled';
  const truthEventsTotal = truth?.events.length ?? 0;
  const originKeys: BenchmarkOrigin[] = ['open', 'reroll', 'unknown'];
  const originOut = {} as Record<BenchmarkOrigin, OriginSummary>;
  const byOriginLatency = {} as Record<BenchmarkOrigin, LatencySummary>;
  const samplesByOrigin = {} as Record<BenchmarkOrigin, readonly number[]>;
  for (const key of originKeys) {
    const acc = originAcc[key];
    const latency = sortedLatency(acc.samples, acc.missingLatency);
    byOriginLatency[key] = latency;
    samplesByOrigin[key] = [...acc.samples];
    originOut[key] = {
      events: acc.events,
      okEvents: acc.okEvents,
      notOkEvents: acc.notOkEvents,
      cards: acc.cards,
      named: acc.named,
      abstain: acc.abstain,
      latency,
    };
  }
  const allSamples = [...originAcc.open.samples, ...originAcc.reroll.samples, ...originAcc.unknown.samples];
  const allMissing = originAcc.open.missingLatency + originAcc.reroll.missingLatency + originAcc.unknown.missingLatency;
  return {
    schemaVersion: 1,
    scope,
    summary: finishedSummary,
    events: eventStats,
    failures: {
      eventNotOk: eventStats.notOk,
      okNoCards: eventStats.okNoCards,
      abstainCards,
      notOkReasons: [...reasonCounts.entries()]
        .map(([reason, count]) => ({ reason, count }))
        .sort(compareReason),
      note: `${FAILURE_NOTE} ${TRUTH_MATCH_RULE}`,
    },
    latency: {
      overall: sortedLatency(allSamples, allMissing),
      byOrigin: {
        open: byOriginLatency.open,
        reroll: byOriginLatency.reroll,
        unknown: byOriginLatency.unknown,
      },
      samplesByOrigin: {
        open: samplesByOrigin.open,
        reroll: samplesByOrigin.reroll,
        unknown: samplesByOrigin.unknown,
      },
    },
    origins: {
      open: originOut.open,
      reroll: originOut.reroll,
      unknown: originOut.unknown,
    },
    engineLike: {
      templateLike: finalizeCardMetrics(engineAcc['template-like']),
      neuralLike: finalizeCardMetrics(engineAcc['neural-like']),
      unknown: finalizeCardMetrics(engineAcc.unknown),
      mixedEvents,
      rule: ENGINE_LIKE_RULE,
    },
    labeling: {
      mode,
      truthEventsMatched,
      truthEventsUnmatched: truthEventsTotal - truthEventsMatched,
      truthCardsApplied,
      truthCardsMissingSlot,
    },
    confidencePolicy: {
      templateLike: { ...policy.templateLike },
      neuralLike: { ...policy.neuralLike },
    },
  };
}

/* ------------------------------------------------------------------ */
/* 多会话汇总（同一 scope；不平均百分比，而是先合并计数/样本）            */
/* ------------------------------------------------------------------ */

/** 把 `metrics` 的可加计数传到 `acc`；不可加的比率字段由 finalize 重算。 */
function addCardMetrics(acc: MutableCardMetrics, m: CardMetrics): void {
  acc.cards += m.cards;
  acc.named += m.named;
  acc.abstain += m.abstain;
  acc.labeled += m.labeled;
  acc.unlabeled += m.unlabeled;
  acc.correct += m.correct;
  acc.misread += m.misread;
  acc.abstainedWithTruth += m.abstainedWithTruth;
  acc.highConfidenceNamed += m.highConfidenceNamed;
  acc.highConfidenceLabeled += m.highConfidenceLabeled;
  acc.highConfidenceMisread += m.highConfidenceMisread;
}

/**
 * 汇总多会话报告：所有计数/样本相加后重算比率和分位，不做“平均准确率”。
 * 只接受同一 scope；空数组抛错（没有可汇总的结果）。
 */
export function aggregateOcrBenchmarkReports(reports: readonly OcrBenchmarkReport[]): OcrBenchmarkReport {
  const first = reports[0];
  if (first === undefined) throw new OcrBenchmarkInputError('没有可汇总的基准报告');
  for (const report of reports) {
    if (report.scope !== first.scope) {
      throw new OcrBenchmarkInputError('不能把 recorded-report 与 neural-reread 混在一起汇总');
    }
  }
  const summary = emptyCardMetrics();
  const engines = {
    'template-like': emptyCardMetrics(),
    'neural-like': emptyCardMetrics(),
    unknown: emptyCardMetrics(),
  };
  const eventStats = { total: 0, ok: 0, notOk: 0, okWithNamedCards: 0, okAllAbstained: 0, okNoCards: 0 };
  const failures = { eventNotOk: 0, okNoCards: 0, abstainCards: 0 };
  const reasons = new Map<string, number>();
  const labeling = { truthEventsMatched: 0, truthEventsUnmatched: 0, truthCardsApplied: 0, truthCardsMissingSlot: 0 };
  let mixedEvents = 0;
  const origins: Record<BenchmarkOrigin, MutableOriginSummary> = {
    open: emptyOriginSummary(),
    reroll: emptyOriginSummary(),
    unknown: emptyOriginSummary(),
  };
  for (const r of reports) {
    addCardMetrics(summary, r.summary);
    addCardMetrics(engines['template-like'], r.engineLike.templateLike);
    addCardMetrics(engines['neural-like'], r.engineLike.neuralLike);
    addCardMetrics(engines.unknown, r.engineLike.unknown);
    eventStats.total += r.events.total;
    eventStats.ok += r.events.ok;
    eventStats.notOk += r.events.notOk;
    eventStats.okWithNamedCards += r.events.okWithNamedCards;
    eventStats.okAllAbstained += r.events.okAllAbstained;
    eventStats.okNoCards += r.events.okNoCards;
    failures.eventNotOk += r.failures.eventNotOk;
    failures.okNoCards += r.failures.okNoCards;
    failures.abstainCards += r.failures.abstainCards;
    for (const item of r.failures.notOkReasons) {
      reasons.set(item.reason, (reasons.get(item.reason) ?? 0) + item.count);
    }
    labeling.truthEventsMatched += r.labeling.truthEventsMatched;
    labeling.truthEventsUnmatched += r.labeling.truthEventsUnmatched;
    labeling.truthCardsApplied += r.labeling.truthCardsApplied;
    labeling.truthCardsMissingSlot += r.labeling.truthCardsMissingSlot;
    mixedEvents += r.engineLike.mixedEvents;
    for (const key of ['open', 'reroll', 'unknown'] as const) {
      const acc = origins[key];
      const src = r.origins[key];
      acc.events += src.events;
      acc.okEvents += src.okEvents;
      acc.notOkEvents += src.notOkEvents;
      acc.cards += src.cards;
      acc.named += src.named;
      acc.abstain += src.abstain;
      acc.samples.push(...r.latency.samplesByOrigin[key]);
      acc.missingLatency += src.latency.missing;
    }
  }
  const fin = finalizeCardMetrics(summary);
  const mode: LabelingSummary['mode'] = fin.labeled === 0
    ? 'unlabeled'
    : fin.unlabeled > 0
      ? 'partial'
      : 'labeled';
  const originOut = {} as Record<BenchmarkOrigin, OriginSummary>;
  const originLatency = {} as Record<BenchmarkOrigin, LatencySummary>;
  const originSamples = {} as Record<BenchmarkOrigin, readonly number[]>;
  for (const key of ['open', 'reroll', 'unknown'] as const) {
    const acc = origins[key];
    originLatency[key] = sortedLatency(acc.samples, acc.missingLatency);
    originSamples[key] = [...acc.samples];
    originOut[key] = {
      events: acc.events,
      okEvents: acc.okEvents,
      notOkEvents: acc.notOkEvents,
      cards: acc.cards,
      named: acc.named,
      abstain: acc.abstain,
      latency: originLatency[key],
    };
  }
  const allSamples = [...origins.open.samples, ...origins.reroll.samples, ...origins.unknown.samples];
  const allMissing = origins.open.missingLatency + origins.reroll.missingLatency + origins.unknown.missingLatency;
  return {
    schemaVersion: 1,
    scope: first.scope,
    summary: fin,
    events: eventStats,
    failures: {
      ...failures,
      notOkReasons: [...reasons.entries()]
        .map(([reason, count]) => ({ reason, count }))
        .sort(compareReason),
      note: `${FAILURE_NOTE} ${TRUTH_MATCH_RULE}`,
    },
    latency: {
      overall: sortedLatency(allSamples, allMissing),
      byOrigin: { open: originLatency.open, reroll: originLatency.reroll, unknown: originLatency.unknown },
      samplesByOrigin: { open: originSamples.open, reroll: originSamples.reroll, unknown: originSamples.unknown },
    },
    origins: { open: originOut.open, reroll: originOut.reroll, unknown: originOut.unknown },
    engineLike: {
      templateLike: finalizeCardMetrics(engines['template-like']),
      neuralLike: finalizeCardMetrics(engines['neural-like']),
      unknown: finalizeCardMetrics(engines.unknown),
      mixedEvents,
      rule: ENGINE_LIKE_RULE,
    },
    labeling: { ...labeling, mode },
    confidencePolicy: {
      templateLike: { ...first.confidencePolicy.templateLike },
      neuralLike: { ...first.confidencePolicy.neuralLike },
    },
  };
}

/* ------------------------------------------------------------------ */
/* 神经网络重跑：在阈值判定前保留 top1/top2（不改运行时）                */
/* ------------------------------------------------------------------ */

/** 一个名字带在闭集词表里的最高分候选（无论是否达到接受阈值）。 */
export interface NeuralCandidateScore {
  readonly augmentId: number | null;
  readonly kind?: AugmentNameKind;
  readonly name: string;
  readonly score: number;
  readonly margin: number;
}

export interface NeuralScoreThresholds {
  readonly minScore: number;
  readonly minMargin: number;
}

export type NeuralDecisionStatus = 'accepted' | 'rejected_score' | 'rejected_margin' | 'no_candidate';

export interface NeuralBandDecision {
  readonly status: NeuralDecisionStatus;
  readonly accepted: boolean;
  readonly candidate: NeuralCandidateScore | null;
}

/**
 * 与 `resolveNeuralName` 相同的 top1/top2 闭集打分，但返回阈值判定前的候选。
 * 这样基准才能看到被接受阈值拒绝的带子有多接近（运行时 API 只返回 null）。
 */
export function scoreNeuralProbabilities(
  probs: Float32Array,
  steps: number,
  classes: number,
  lexicon: readonly NameLexiconEntry[],
): NeuralCandidateScore | null {
  if (lexicon.length === 0) return null;
  let best: { entry: NameLexiconEntry; score: number } | null = null;
  let second = Number.NEGATIVE_INFINITY;
  for (const entry of lexicon) {
    const score = ctcLogProbability(probs, steps, classes, entry.classes);
    if (best === null || score > best.score) {
      if (best !== null) second = Math.max(second, best.score);
      best = { entry, score };
    } else if (score > second) {
      second = score;
    }
  }
  if (best === null) return null;
  return {
    augmentId: best.entry.augmentId,
    name: best.entry.name,
    score: best.score,
    margin: best.score - second,
    ...(best.entry.kind === undefined ? {} : { kind: best.entry.kind }),
  };
}

/** 复刻 `resolveNeuralName` 的阈值次序：先 minScore，再 minMargin。 */
export function decideNeuralCandidate(
  candidate: NeuralCandidateScore | null,
  thresholds: NeuralScoreThresholds = NEURAL_NAME_THRESHOLDS,
): NeuralBandDecision {
  if (candidate === null) return { status: 'no_candidate', accepted: false, candidate: null };
  if (candidate.score < thresholds.minScore) {
    return { status: 'rejected_score', accepted: false, candidate };
  }
  if (candidate.margin < thresholds.minMargin) {
    return { status: 'rejected_margin', accepted: false, candidate };
  }
  return { status: 'accepted', accepted: true, candidate };
}
