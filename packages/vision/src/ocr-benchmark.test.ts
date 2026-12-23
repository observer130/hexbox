/**
 * OCR 基准审计的纯逻辑测试。
 *
 * 这里**不**放真实会话的 ground truth：真机没有人工标注，单元测试只用合成卡位
 * 锁定口径（正确 / 错读 / 低置信 / 弃读 / 无标注 / 缺失 / 损坏 / 汇总 / 重跑打分）。
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  DEFAULT_CONFIDENCE_POLICY,
  OcrBenchmarkInputError,
  aggregateOcrBenchmarkReports,
  decideNeuralCandidate,
  engineLikeForScore,
  evaluateOcrEvents,
  isHighConfidenceCard,
  normalizeRecognizedReport,
  parseGroundTruth,
  percentileNearestRank,
  scoreNeuralProbabilities,
  summarizeLatency,
  type BenchmarkCard,
  type BenchmarkEvent,
  type GroundTruth,
  type NeuralCandidateScore,
} from './ocr-benchmark.ts';
import { resolveNeuralName, type NameLexiconEntry } from './augment-ocr-neural.ts';

const RECT = { x: 0.1, y: 0.2, w: 0.1, h: 0.4 };

function card(over: Partial<BenchmarkCard> & { index: number }): BenchmarkCard {
  return {
    rect: RECT,
    augmentId: null,
    name: null,
    score: null,
    margin: null,
    ...over,
  };
}

function event(over: Partial<BenchmarkEvent> & { atMs: number }): BenchmarkEvent {
  return {
    ok: true,
    reason: '',
    origin: 'open',
    regionIndex: 0,
    tookMs: 100,
    cards: [],
    ...over,
  };
}

function truthEvent(atMs: number, cards: GroundTruth['events'][number]['cards']): GroundTruth['events'][number] {
  return { atMs, cards };
}

/* ------------------------------------------------------------------ */
/* 规范化与损坏输入                                                    */
/* ------------------------------------------------------------------ */

test('normalizeRecognizedReport：旧产物形状 → 事件/卡位，缺 cards 的 not-ok 可接受', () => {
  const raw = {
    recognized: [
      {
        atMs: 10,
        ok: true,
        reason: '3 张卡片',
        origin: 'reroll',
        regionIndex: 1,
        tookMs: 12.5,
        cards: [
          { rect: RECT, interiorLuma: 25, edgeLuma: 150, augmentId: 1002, name: '尖端发明家', score: 0.75, margin: 0.12 },
          { rect: RECT, interiorLuma: 25, edgeLuma: 150, augmentId: null, name: null, score: null, margin: null },
        ],
      },
      { atMs: 20, ok: false, reason: '没有面板', tookMs: 5 },
      { atMs: 30, ok: true, reason: '', origin: 'open', cards: [{ rect: { x: 0, y: 0, w: 0, h: 0 } }] },
    ],
  };
  const { events, warnings } = normalizeRecognizedReport(raw);
  assert.equal(events.length, 3);
  assert.deepEqual(events[0], {
    atMs: 10,
    ok: true,
    reason: '3 张卡片',
    origin: 'reroll',
    regionIndex: 1,
    tookMs: 12.5,
    cards: [
      { index: 0, rect: RECT, augmentId: 1002, name: '尖端发明家', score: 0.75, margin: 0.12 },
      { index: 1, rect: RECT, augmentId: null, name: null, score: null, margin: null },
    ],
  });
  assert.equal(events[1]?.cards.length, 0);
  assert.equal(events[1]?.ok, false);
  assert.equal(events[1]?.origin, 'unknown');
  assert.equal(events[2]?.cards[0]?.rect, null);
  assert.ok(warnings.some((w) => w.includes('recognized[1].cards')));
  assert.ok(warnings.some((w) => w.includes('recognized[2].cards[0].rect')));
});

test('normalizeRecognizedReport：非致命坏字段降级并 warning，不编造值', () => {
  const { events, warnings } = normalizeRecognizedReport({
    recognized: [
      {
        atMs: 1,
        ok: true,
        origin: 'mystery',
        tookMs: -3,
        reason: 42,
        cards: [
          { rect: 'bad', augmentId: '1002', name: '  A  ', score: '0.9', margin: null },
          { rect: RECT, augmentId: 1.5, name: 123, score: 0.5, margin: -0.2 },
        ],
      },
    ],
  });
  const ev = events[0]!;
  assert.equal(ev.origin, 'unknown');
  assert.equal(ev.tookMs, null);
  assert.equal(ev.reason, '');
  assert.deepEqual(ev.cards[0], {
    index: 0,
    rect: null,
    augmentId: null,
    name: 'A',
    score: null,
    margin: null,
  });
  assert.deepEqual(ev.cards[1], {
    index: 1,
    rect: RECT,
    augmentId: null,
    name: null,
    score: 0.5,
    margin: -0.2,
  });
  for (const needle of [
    'recognized[0].origin',
    'recognized[0].tookMs',
    'recognized[0].reason',
    'cards[0].rect',
    'cards[0].augmentId',
    'cards[0].score',
    'cards[1].augmentId',
    'cards[1].name',
  ]) {
    assert.ok(warnings.some((w) => w.includes(needle)), `应 warning: ${needle}`);
  }
  assert.equal(warnings.some((w) => w.includes('cards[0].name')), false, '合法名字不应 warning');
});

test('normalizeRecognizedReport：损坏的顶层/关键字段抛 OcrBenchmarkInputError', () => {
  const bad: unknown[] = [
    null,
    [],
    'text',
    {},
    { recognized: null },
    { recognized: {} },
    { recognized: [null] },
    { recognized: [{ ok: true, cards: [] }] },
    { recognized: [{ atMs: '1', ok: true, cards: [] }] },
    { recognized: [{ atMs: 1, ok: 'yes', cards: [] }] },
    { recognized: [{ atMs: 1, ok: true }] },
    { recognized: [{ atMs: 1, ok: false, cards: 'none' }] },
    { recognized: [{ atMs: 1, ok: true, cards: [null] }] },
  ];
  for (const raw of bad) {
    assert.throws(() => normalizeRecognizedReport(raw), OcrBenchmarkInputError);
  }
});

test('ground truth 解析：合法、逐事件索引，以及各种拒绝', () => {
  const truth = parseGroundTruth({
    schemaVersion: 1,
    session: 's1',
    events: [
      { atMs: 10, cards: [{ index: 0, augmentId: 1002, name: ' 尖端发明家 ' }] },
      { atMs: 20, cards: [{ index: 2, name: '只给名字' }] },
    ],
  });
  assert.equal(truth.session, 's1');
  assert.deepEqual(truth.events[0]?.cards[0], { index: 0, augmentId: 1002, name: '尖端发明家' });
  assert.deepEqual(truth.events[1]?.cards[0], { index: 2, augmentId: null, name: '只给名字' });
  const invalid: unknown[] = [
    null,
    { events: [] },
    { schemaVersion: 2, events: [] },
    { schemaVersion: 1 },
    { schemaVersion: 1, events: [], session: ' ' },
    { schemaVersion: 1, events: [null] },
    { schemaVersion: 1, events: [{ atMs: '1', cards: [] }] },
    { schemaVersion: 1, events: [{ atMs: 1, cards: [] }, { atMs: 1, cards: [] }] },
    { schemaVersion: 1, events: [{ atMs: 1, cards: [null] }] },
    { schemaVersion: 1, events: [{ atMs: 1, cards: [{ index: -1, name: 'A' }] }] },
    { schemaVersion: 1, events: [{ atMs: 1, cards: [{ index: 0.5, name: 'A' }] }] },
    { schemaVersion: 1, events: [{ atMs: 1, cards: [{ index: 0, name: 'A' }, { index: 0, name: 'B' }] }] },
    { schemaVersion: 1, events: [{ atMs: 1, cards: [{ index: 0 }] }] },
    { schemaVersion: 1, events: [{ atMs: 1, cards: [{ index: 0, augmentId: 1.5 }] }] },
    { schemaVersion: 1, events: [{ atMs: 1, cards: [{ index: 0, name: ' ' }] }] },
  ];
  for (const raw of invalid) assert.throws(() => parseGroundTruth(raw), OcrBenchmarkInputError);
});

/* ------------------------------------------------------------------ */
/* 无标注 / 空会话：绝不伪造 accuracy                                  */
/* ------------------------------------------------------------------ */

test('无 ground truth：可测覆盖/高置信，accuracy 与高置信错读率明确为 null', () => {
  const report = evaluateOcrEvents({
    events: [
      event({
        atMs: 1,
        cards: [
          card({ index: 0, augmentId: 1, name: 'A', score: 0.8, margin: 0.2 }),
          card({ index: 1, augmentId: 2, name: 'B', score: 0.6, margin: 0.2 }),
          card({ index: 2 }),
        ],
      }),
    ],
  });
  const s = report.summary;
  assert.equal(s.cards, 3);
  assert.equal(s.named, 2);
  assert.equal(s.abstain, 1);
  assert.equal(s.labeled, 0);
  assert.equal(s.unlabeled, 3);
  assert.equal(s.coverage, 2 / 3);
  assert.equal(s.accuracyOnDecided, null);
  assert.equal(s.accuracyOnAllLabeled, null);
  assert.equal(s.misreadRateOnDecided, null);
  assert.equal(s.highConfidenceNamed, 1);
  assert.equal(s.highConfidenceLabeled, 0);
  assert.equal(s.highConfidenceMisread, 0);
  assert.equal(s.highConfidenceMisreadRate, null);
  assert.equal(report.labeling.mode, 'unlabeled');
  assert.equal(report.labeling.truthEventsMatched, 0);
  assert.equal(report.labeling.truthEventsUnmatched, 0);
});

test('空会话/空事件队列：零计数、null 比率、非 null 报告；空 ok 事件不计成弃读卡', () => {
  const empty = evaluateOcrEvents({ events: [] });
  assert.equal(empty.summary.cards, 0);
  assert.equal(empty.summary.coverage, null);
  assert.equal(empty.summary.accuracyOnDecided, null);
  assert.equal(empty.events.total, 0);
  assert.equal(empty.latency.overall.count, 0);
  assert.equal(empty.latency.overall.p50Ms, null);
  assert.equal(empty.labeling.mode, 'unlabeled');
  assert.deepEqual(normalizeRecognizedReport({ recognized: [] }).events, []);

  const okNoCards = evaluateOcrEvents({ events: [event({ atMs: 1, ok: true, cards: [], tookMs: 5 })] });
  assert.equal(okNoCards.events.ok, 1);
  assert.equal(okNoCards.events.okNoCards, 1);
  assert.equal(okNoCards.events.okAllAbstained, 0);
  assert.equal(okNoCards.failures.okNoCards, 1);
  assert.equal(okNoCards.summary.abstain, 0);
  assert.equal(okNoCards.summary.coverage, null);
  assert.equal(okNoCards.latency.overall.p50Ms, 5);
});

/* ------------------------------------------------------------------ */
/* 有标注：正确、错读、弃读、高置信错读、部分标注                        */
/* ------------------------------------------------------------------ */

test('evaluateOcrEvents：正确/错读/弃读/未标注与高置信错读的分母', () => {
  const events: BenchmarkEvent[] = [
    event({
      atMs: 100,
      cards: [
        card({ index: 0, augmentId: 1, name: 'A', score: 0.8, margin: 0.2 }), // 正确且高置信
        card({ index: 1, augmentId: 2, name: 'B', score: 0.8, margin: 0.2 }), // 高置信错读
        card({ index: 2, augmentId: 4, name: 'D', score: 0.6, margin: 0.02 }), // 普通置信正确
      ],
      tookMs: 40,
    }),
    event({
      atMs: 200,
      origin: 'reroll',
      cards: [
        card({ index: 0 }), // 有标注但弃读
        card({ index: 1, augmentId: 5, name: 'E', score: 0.9, margin: 0.3 }), // 未标注、高置信命名
      ],
      tookMs: 60,
    }),
  ];
  const truth: GroundTruth = {
    schemaVersion: 1,
    session: null,
    events: [
      truthEvent(100, [
        { index: 0, augmentId: 1, name: 'A' },
        { index: 1, augmentId: 3, name: 'C' },
        { index: 2, augmentId: 4, name: 'D' },
      ]),
      truthEvent(200, [
        { index: 0, augmentId: 5, name: 'E' },
        { index: 7, augmentId: 9, name: '超出卡位数' },
      ]),
      truthEvent(999, [{ index: 0, augmentId: 1, name: 'A' }]),
    ],
  };
  const report = evaluateOcrEvents({ events, truth });
  const s = report.summary;
  assert.equal(s.cards, 5);
  assert.equal(s.named, 4);
  assert.equal(s.abstain, 1);
  assert.equal(s.labeled, 4);
  assert.equal(s.unlabeled, 1);
  assert.equal(s.correct, 2);
  assert.equal(s.misread, 1);
  assert.equal(s.abstainedWithTruth, 1);
  assert.equal(s.highConfidenceNamed, 3);
  assert.equal(s.highConfidenceLabeled, 2);
  assert.equal(s.highConfidenceMisread, 1);
  assert.equal(s.highConfidenceMisreadRate, 1 / 2);
  assert.equal(s.coverage, 4 / 5);
  assert.equal(s.accuracyOnDecided, 2 / 3);
  assert.equal(s.accuracyOnAllLabeled, 2 / 4);
  assert.equal(s.misreadRateOnDecided, 1 / 3);
  assert.deepEqual(
    {
      mode: report.labeling.mode,
      matched: report.labeling.truthEventsMatched,
      unmatched: report.labeling.truthEventsUnmatched,
      applied: report.labeling.truthCardsApplied,
      missing: report.labeling.truthCardsMissingSlot,
    },
    { mode: 'partial', matched: 2, unmatched: 1, applied: 4, missing: 1 },
  );
  assert.equal(report.summary.correct + report.summary.misread + report.summary.abstainedWithTruth, report.summary.labeled);

  // 全部卡位都有标注 → labeled 模式；去掉弃读卡后不再是 partial。
  const fullyLabeled = evaluateOcrEvents({
    events: [events[0]!],
    truth: { schemaVersion: 1, session: null, events: [truth.events[0]!] },
  });
  assert.equal(fullyLabeled.labeling.mode, 'labeled');
  assert.equal(fullyLabeled.summary.accuracyOnAllLabeled, 2 / 3);

  // 没有真值匹配任何事件（标注时间不对）→ 不计算 accuracy，并报告 unmatched。
  const unmatched = evaluateOcrEvents({ events: [events[0]!], truth: { schemaVersion: 1, session: null, events: [truthEvent(999, [{ index: 0, augmentId: null, name: 'A' }])] } });
  assert.equal(unmatched.labeling.mode, 'unlabeled');
  assert.equal(unmatched.labeling.truthEventsUnmatched, 1);
  assert.equal(unmatched.summary.accuracyOnDecided, null);
});

test('truth 匹配口径：id+name 严格、只给 name / 只给 id 各按所给字段', () => {
  const c = card({ index: 0, augmentId: 7, name: '真实名', score: 0.8, margin: 0.2 });
  const run = (truthCard: GroundTruth['events'][number]['cards'][number]) => evaluateOcrEvents({
    events: [event({ atMs: 1, cards: [c] })],
    truth: { schemaVersion: 1, session: null, events: [truthEvent(1, [truthCard])] },
  }).summary;

  let s = run({ index: 0, augmentId: 7, name: '真实名' });
  assert.equal(s.correct, 1);
  assert.equal(s.misread, 0);
  // 名字对但 id 不对：两者都给了就必须两者都对。
  s = run({ index: 0, augmentId: 8, name: '真实名' });
  assert.equal(s.misread, 1);
  // id 对但名字不对。
  s = run({ index: 0, augmentId: 7, name: '别的名' });
  assert.equal(s.misread, 1);
  // 只给 name。
  s = run({ index: 0, augmentId: null, name: '真实名' });
  assert.equal(s.correct, 1);
  // 只给 id。
  s = run({ index: 0, augmentId: 7, name: null });
  assert.equal(s.correct, 1);
});

test('truth 匹配口径：只返回 name 的单字段卡不因 augmentId=null 被误计为 misread', () => {
  const report = evaluateOcrEvents({
    events: [event({
      atMs: 1,
      cards: [
        // 真值同时给 id 与 name；报告只返回匹配的 name 仍是正确。
        card({ index: 0, name: '真实名', score: 0.8, margin: 0.2 }),
        // 真值只给 name；候选 id=null 不参与比较。
        card({ index: 1, name: '仅名真值', score: 0.6, margin: 0.02 }),
        // 真值只给 id（name=null）；候选多给出的 name 不参与比较。
        card({ index: 2, augmentId: 7, name: '真名' }),
        // 候选给出的 name 与真值不一致才是 misread。
        card({ index: 3, name: '错名' }),
      ],
    })],
    truth: {
      schemaVersion: 1,
      session: null,
      events: [truthEvent(1, [
        { index: 0, augmentId: 7, name: '真实名' },
        { index: 1, augmentId: null, name: '仅名真值' },
        { index: 2, augmentId: 7, name: null },
        { index: 3, augmentId: null, name: '真名' },
      ])],
    },
  });
  const s = report.summary;
  assert.equal(s.cards, 4);
  assert.equal(s.named, 4);
  assert.equal(s.labeled, 4);
  assert.equal(s.correct, 3);
  assert.equal(s.misread, 1);
  assert.equal(s.abstainedWithTruth, 0);
  assert.equal(s.highConfidenceNamed, 1);
  assert.equal(s.highConfidenceLabeled, 1);
  assert.equal(s.highConfidenceMisread, 0);
  assert.equal(s.coverage, 1);
  assert.equal(s.accuracyOnDecided, 3 / 4);
  assert.equal(s.accuracyOnAllLabeled, 3 / 4);
  assert.equal(s.misreadRateOnDecided, 1 / 4);
  assert.equal(s.highConfidenceMisreadRate, 0);
  assert.equal(report.labeling.mode, 'labeled');
});

test('高置信门槛是审计策略：分数量纲、边界、缺失 margin', () => {
  assert.equal(engineLikeForScore(0.55), 'template-like');
  assert.equal(engineLikeForScore(0), 'neural-like');
  assert.equal(engineLikeForScore(-2.9), 'neural-like');
  assert.equal(engineLikeForScore(null), 'unknown');
  assert.equal(isHighConfidenceCard({ name: 'A', score: 0.7, margin: 0.1 }), true);
  assert.equal(isHighConfidenceCard({ name: 'A', score: 0.69, margin: 0.5 }), false);
  assert.equal(isHighConfidenceCard({ name: 'A', score: 0.9, margin: 0.09 }), false);
  assert.equal(isHighConfidenceCard({ name: 'A', score: -1.0, margin: 2.0 }), true);
  assert.equal(isHighConfidenceCard({ name: 'A', score: -1.01, margin: 99 }), false);
  assert.equal(isHighConfidenceCard({ name: 'A', score: -0.1, margin: 1.99 }), false);
  assert.equal(isHighConfidenceCard({ name: 'A', score: 0.9, margin: null }), false);
  assert.equal(isHighConfidenceCard({ name: 'A', score: null, margin: 0.5 }), false);
  assert.equal(isHighConfidenceCard({ name: null, score: 0.9, margin: 0.5 }), false);
  assert.equal(isHighConfidenceCard({ name: 'A', score: -0.5, margin: 2.1 }), true);
  assert.equal(isHighConfidenceCard({ name: 'A', score: -2.5, margin: 5 }), false, '负分且未到 -1.0 不算高置信');

  // 自定义策略只影响分层，不影响 named/覆盖。
  const report = evaluateOcrEvents({
    events: [event({ atMs: 1, cards: [card({ index: 0, augmentId: 1, name: 'A', score: 0.8, margin: 0.2 })] })],
    confidencePolicy: { templateLike: { minScore: 0.99, minMargin: 0.1 }, neuralLike: DEFAULT_CONFIDENCE_POLICY.neuralLike },
  });
  assert.equal(report.confidencePolicy.templateLike.minScore, 0.99);
  assert.equal(report.summary.highConfidenceNamed, 0);
  assert.equal(report.summary.named, 1);
});

/* ------------------------------------------------------------------ */
/* 延迟、来源、失败、引擎分层                                          */
/* ------------------------------------------------------------------ */

test('分位数最近秩与延迟空/缺失处理', () => {
  assert.equal(percentileNearestRank([], 0.5), null);
  assert.equal(percentileNearestRank([7], 0.5), 7);
  assert.equal(percentileNearestRank([7], 0.99), 7);
  assert.equal(percentileNearestRank([10, 20, 30, 40], 0.5), 20);
  assert.equal(percentileNearestRank([10, 20, 30, 40], 0.9), 40);
  const ten = [10, 20, 30, 40, 50, 60, 70, 80, 90, 100];
  assert.equal(percentileNearestRank(ten, 0.9), 90);
  assert.equal(percentileNearestRank(ten, 0.95), 100);
  assert.equal(percentileNearestRank(ten, 0), 10);
  assert.equal(percentileNearestRank(ten, 2), 100);

  const empty = summarizeLatency([], 3);
  assert.equal(empty.count, 0);
  assert.equal(empty.missing, 3);
  assert.equal(empty.meanMs, null);
  const some = summarizeLatency([30, 10, 20, Number.NaN, -1], 2);
  assert.equal(some.count, 3);
  assert.equal(some.missing, 2);
  assert.equal(some.minMs, 10);
  assert.equal(some.p50Ms, 20);
  assert.equal(some.p90Ms, 30);
  assert.equal(some.maxMs, 30);
  assert.equal(some.meanMs, 20);
});

test('按 origin 分层计数与 tookMs 样本；失败原因聚合与 ok 弃读分开', () => {
  const report = evaluateOcrEvents({
    events: [
      event({ atMs: 1, origin: 'open', tookMs: 10, cards: [card({ index: 0, augmentId: 1, name: 'A', score: 0.8, margin: 0.2 }), card({ index: 1 })] }),
      event({ atMs: 2, origin: 'reroll', tookMs: 20, cards: [card({ index: 0, augmentId: 2, name: 'B', score: -0.5, margin: 2.5 })] }),
      event({ atMs: 3, origin: 'open', tookMs: 30, cards: [] }),
      event({ atMs: 4, origin: 'reroll', tookMs: 40, ok: false, reason: '没有面板', cards: [] }),
      event({ atMs: 5, origin: 'unknown', tookMs: null, ok: false, reason: '没有面板', cards: [] }),
      event({ atMs: 6, origin: 'unknown', tookMs: 50, ok: false, reason: '   ', cards: [] }),
      event({ atMs: 7, origin: 'unknown', tookMs: 60, ok: false, reason: '卡片不够暗', cards: [] }),
    ],
  });
  assert.deepEqual(report.origins.open, {
    events: 2,
    okEvents: 2,
    notOkEvents: 0,
    cards: 2,
    named: 1,
    abstain: 1,
    latency: summarizeLatency([10, 30], 0),
  });
  assert.deepEqual(report.origins.reroll, {
    events: 2,
    okEvents: 1,
    notOkEvents: 1,
    cards: 1,
    named: 1,
    abstain: 0,
    latency: summarizeLatency([20, 40], 0),
  });
  assert.equal(report.origins.unknown.events, 3);
  assert.equal(report.origins.unknown.latency.count, 2);
  assert.equal(report.origins.unknown.latency.missing, 1);
  assert.deepEqual(report.latency.overall, summarizeLatency([10, 20, 30, 40, 50, 60], 1));
  assert.deepEqual(report.latency.byOrigin.open, report.origins.open.latency);
  assert.deepEqual(report.events, { total: 7, ok: 3, notOk: 4, okWithNamedCards: 2, okAllAbstained: 0, okNoCards: 1 });
  assert.equal(report.failures.eventNotOk, 4);
  assert.equal(report.failures.okNoCards, 1);
  assert.equal(report.failures.abstainCards, 1);
  assert.deepEqual(report.failures.notOkReasons, [
    { reason: '没有面板', count: 2 },
    { reason: '(no reason)', count: 1 },
    { reason: '卡片不够暗', count: 1 },
  ]);
  assert.match(report.failures.note, /不保留被拒/);
  assert.equal(report.summary.named, 2);
  assert.equal(report.summary.abstain, 1);
});

test('ok 但全部卡位弃读单独计 okAllAbstained；引擎分层按正负分与 mixedEvents', () => {
  const report = evaluateOcrEvents({
    events: [
      event({ atMs: 1, cards: [card({ index: 0 }), card({ index: 1 })] }),
      event({
        atMs: 2,
        cards: [
          card({ index: 0, augmentId: 1, name: 'A', score: 0.8, margin: 0.2 }),
          card({ index: 1, augmentId: 2, name: 'B', score: 0.6, margin: 0.05 }),
        ],
      }),
      event({
        atMs: 3,
        cards: [
          card({ index: 0, augmentId: 3, name: 'C', score: -0.5, margin: 2.5 }),
          card({ index: 1, augmentId: 4, name: 'D', score: 0.65, margin: 0.05 }),
          card({ index: 2, augmentId: 5, name: 'E', score: null, margin: null }),
        ],
      }),
    ],
  });
  assert.equal(report.events.okAllAbstained, 1);
  assert.equal(report.events.okWithNamedCards, 2);
  assert.equal(report.engineLike.templateLike.cards, 3);
  assert.equal(report.engineLike.templateLike.named, 3);
  assert.equal(report.engineLike.neuralLike.cards, 1);
  assert.equal(report.engineLike.neuralLike.named, 1);
  assert.equal(report.engineLike.unknown.cards, 3);
  assert.equal(report.engineLike.unknown.named, 1);
  assert.equal(report.engineLike.unknown.abstain, 2);
  assert.equal(report.engineLike.mixedEvents, 1);
  assert.match(report.engineLike.rule, /不是运行时引擎字段/);
  assert.equal(
    report.engineLike.templateLike.cards + report.engineLike.neuralLike.cards + report.engineLike.unknown.cards,
    report.summary.cards,
  );
});

/* ------------------------------------------------------------------ */
/* 多会话汇总                                                           */
/* ------------------------------------------------------------------ */

test('aggregateOcrBenchmarkReports：合并计数与延迟样本，不平均百分比', () => {
  const truthA: GroundTruth = {
    schemaVersion: 1,
    session: null,
    events: [
      truthEvent(1, [{ index: 0, augmentId: 1, name: 'A' }]),
      truthEvent(2, [{ index: 0, augmentId: 2, name: 'B' }]),
    ],
  };
  const a = evaluateOcrEvents({
    events: [
      event({ atMs: 1, tookMs: 10, cards: [card({ index: 0, augmentId: 1, name: 'A', score: 0.8, margin: 0.2 })] }),
      event({ atMs: 2, tookMs: 20, origin: 'reroll', cards: [card({ index: 0, augmentId: 2, name: 'B', score: -0.5, margin: 2.5 })] }),
    ],
    truth: truthA,
  });
  const b = evaluateOcrEvents({
    events: [
      event({ atMs: 1, tookMs: 30, cards: [card({ index: 0, augmentId: 9, name: 'X', score: 0.9, margin: 0.3 })] }),
      event({ atMs: 2, tookMs: 40, ok: false, reason: 'bad', cards: [] }),
      event({ atMs: 3, tookMs: 50, origin: 'reroll', cards: [card({ index: 0 }), card({ index: 1, augmentId: 3, name: 'C', score: -0.5, margin: 3 })] }),
    ],
    truth: {
      schemaVersion: 1,
      session: null,
      events: [
        truthEvent(1, [{ index: 0, augmentId: 1, name: 'A' }]),
        truthEvent(3, [{ index: 0, augmentId: 3, name: 'C' }]),
      ],
    },
  });
  const combined = aggregateOcrBenchmarkReports([a, b]);
  assert.equal(combined.scope, 'recorded-report');
  assert.equal(combined.summary.cards, a.summary.cards + b.summary.cards);
  assert.equal(combined.summary.correct, 2);
  assert.equal(combined.summary.misread, 1);
  assert.equal(combined.summary.abstainedWithTruth, 1);
  assert.equal(combined.summary.labeled, 4);
  assert.equal(combined.summary.unlabeled, 1);
  assert.equal(combined.summary.accuracyOnDecided, 2 / 3);
  assert.equal(combined.summary.accuracyOnAllLabeled, 2 / 4);
  assert.equal(combined.summary.highConfidenceMisread, 1);
  assert.equal(combined.summary.highConfidenceLabeled, 3);
  assert.equal(combined.summary.highConfidenceMisreadRate, 1 / 3);
  assert.notEqual(combined.summary.accuracyOnDecided, (a.summary.accuracyOnDecided! + (b.summary.accuracyOnDecided ?? 0)) / 2);
  assert.equal(combined.labeling.mode, 'partial');
  assert.equal(combined.labeling.truthEventsMatched, 4);
  assert.equal(combined.labeling.truthEventsUnmatched, 0);
  assert.deepEqual(combined.latency.overall, summarizeLatency([10, 20, 30, 40, 50], 0));
  // 非 ok 事件如果仍记录了 tookMs（识别已跑过），也是有效耗时样本。
  assert.deepEqual(combined.latency.samplesByOrigin.open, [10, 30, 40]);
  assert.deepEqual(combined.latency.samplesByOrigin.reroll, [20, 50]);
  assert.equal(combined.latency.overall.p50Ms, 30);
  assert.equal(combined.failures.eventNotOk, 1);
  assert.deepEqual(combined.failures.notOkReasons, [{ reason: 'bad', count: 1 }]);
  assert.equal(combined.engineLike.templateLike.named, a.engineLike.templateLike.named + b.engineLike.templateLike.named);
  assert.equal(combined.engineLike.neuralLike.named, 2);
  assert.equal(combined.engineLike.unknown.named, 0);
  assert.equal(combined.engineLike.unknown.cards, 1);
  assert.equal(combined.engineLike.mixedEvents, 0);
});

test('aggregateOcrBenchmarkReports：空输入与跨 scope 拒绝；同 scope 空会话可汇总', () => {
  assert.throws(() => aggregateOcrBenchmarkReports([]), OcrBenchmarkInputError);
  const recorded = evaluateOcrEvents({ events: [] });
  const reread = evaluateOcrEvents({ events: [], scope: 'neural-reread' });
  assert.throws(() => aggregateOcrBenchmarkReports([recorded, reread]), /不能把/);
  const bothReread = aggregateOcrBenchmarkReports([reread, evaluateOcrEvents({ events: [], scope: 'neural-reread' })]);
  assert.equal(bothReread.scope, 'neural-reread');
  assert.equal(bothReread.summary.cards, 0);
  assert.equal(bothReread.summary.accuracyOnDecided, null);
});

/* ------------------------------------------------------------------ */
/* 神经网络重跑：top1/top2 打分与运行时阈值判定一致                      */
/* ------------------------------------------------------------------ */

function syntheticProbs(steps: number, classes: number): Float32Array {
  const probs = new Float32Array(steps * classes);
  for (let t = 0; t < steps; t++) {
    let sum = 0;
    for (let c = 0; c < classes; c++) {
      const v = 0.05 + ((t * 7 + c * 3 + (t * c) % 5) % 11);
      probs[t * classes + c] = v;
      sum += v;
    }
    for (let c = 0; c < classes; c++) probs[t * classes + c] = (probs[t * classes + c] ?? 0) / sum;
  }
  return probs;
}

test('scoreNeuralProbabilities 与 resolveNeuralName 的 top1 候选一致；阈值次序为 score→margin', () => {
  const lexicon: NameLexiconEntry[] = [
    { augmentId: 1, name: '一', classes: [1, 2] },
    { augmentId: 2, name: '二', classes: [1, 3] },
    { augmentId: 3, name: '三', classes: [2, 3] },
    { augmentId: 4, name: '四', classes: [3, 2, 1] },
  ];
  const probs = syntheticProbs(6, 5);
  const candidate = scoreNeuralProbabilities(probs, 6, 5, lexicon);
  assert.ok(candidate !== null);
  const loose = resolveNeuralName(probs, 6, 5, lexicon, { minScore: -Infinity, minMargin: -Infinity });
  assert.ok(loose !== null);
  assert.deepEqual(candidate, loose);
  assert.ok(candidate.score < 0, '归一化 CTC 对数似然 ≤ 0');
  assert.ok(candidate.margin > 0);

  // 给刚好达标的门槛：运行时接受的名字/分数/分差应与基准一致。
  const exact = resolveNeuralName(probs, 6, 5, lexicon, { minScore: candidate.score, minMargin: candidate.margin });
  assert.deepEqual(exact, candidate);
  assert.equal(decideNeuralCandidate(candidate, { minScore: candidate.score, minMargin: candidate.margin }).status, 'accepted');
  // 门槛稍微抬高就拒绝；运行时同样返回 null。
  const stricterScore = { minScore: candidate.score + 1e-6, minMargin: candidate.margin };
  assert.equal(resolveNeuralName(probs, 6, 5, lexicon, stricterScore), null);
  assert.equal(decideNeuralCandidate(candidate, stricterScore).status, 'rejected_score');
  const stricterMargin = { minScore: candidate.score, minMargin: candidate.margin + 1e-6 };
  assert.equal(resolveNeuralName(probs, 6, 5, lexicon, stricterMargin), null);
  assert.equal(decideNeuralCandidate(candidate, stricterMargin).status, 'rejected_margin');
  // 两个都不达标时报告先命中的 minScore（与 resolveNeuralName 的检查次序一致）。
  const both = { minScore: candidate.score + 1, minMargin: candidate.margin + 1 };
  assert.equal(decideNeuralCandidate(candidate, both).status, 'rejected_score');
  assert.equal(scoreNeuralProbabilities(probs, 6, 5, []), null);
});

test('decideNeuralCandidate：默认阈值的边界与 no_candidate', () => {
  const at = (score: number, margin: number): NeuralCandidateScore => ({ augmentId: 1, name: 'A', score, margin });
  assert.deepEqual(decideNeuralCandidate(null), { status: 'no_candidate', accepted: false, candidate: null });
  assert.equal(decideNeuralCandidate(at(-3.0, 0.8)).status, 'accepted');
  assert.equal(decideNeuralCandidate(at(-3.0001, 5)).status, 'rejected_score');
  assert.equal(decideNeuralCandidate(at(-0.1, 0.7999)).status, 'rejected_margin');
  assert.equal(decideNeuralCandidate(at(-9, 0.1)).status, 'rejected_score');
  const rejected = decideNeuralCandidate(at(-3.2, 0.5));
  assert.equal(rejected.accepted, false);
  assert.equal(rejected.candidate?.name, 'A', '被拒时仍保留 top1 供审计');
});
