/**
 * 控制器状态可观测性 + 纪律回归（无 Electron；用真实 `AugmentController` 驱动）
 *
 * 覆盖：
 * 1. 逐卡 `withholdReason` 与**真实推送/不推送**一致：同一份事实决定日志、快照
 *    `labels[].items[]` 与到底推了哪些屏幕标签；无标签时推 `active:false`。
 * 2. 五个原因码各自经控制器真实路径可达：`card-unrecognized` / `champion-unknown`
 *    / `tier-table-empty` / `augment-not-in-table` / `coordinates-unavailable`
 *    （最后一个是报告带卡但缺 width/height 且无上一次有效尺寸；有上帧尺寸时沿用）。
 * 3. 多帧确认纪律不变：2 帧 found 才开、3 帧 not-found 才关；整行锁定在同一面板
 *    内存续（`drawn` / `withholdReason` 变化不改变 `rowBand` 的基准）。
 * 4. 报告门控：重复回调 / 面板已关后的迟到报告 / 旧面板的迟到报告 / 收工后的
 *    回调全部安全弃权并记入 `droppedRecognitions`，不会推标签或写进新面板。
 *    在案请求带唯一 `requestId`：报告按号精确配对——同形状的旧幽灵 open 与新面板
 *    open 不会互相抢报告（旧幽灵迟到归 `stale-panel` 且只销自己）；不带号的旧
 *    报告仍走形状 + FIFO 兼容路径。
 * 5. `apiFallback` 修复：连续 10 次 2999 不可用后退回像素节流；此后的门控读数
 *    与流帧按像素节流下发采样间隔（1000 / 400…），不再被 API 分支压回 0 取帧；
 *    API 恢复后也不再让 API 重新把像素节流盖掉。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import type { ChampionDetail, ChampionDetailSet } from '@hexbox/core';
import type { ChampionIdentity } from '@hexbox/lcu';
import type { AugmentCardFingerprint, PanelCard, PanelDetection, Rect } from '@hexbox/vision';

import type { RecognizedCard, RecognizedReport } from '../capture/worker.ts';
import {
  AUGMENT_CHAIN_CADENCE,
  AugmentController,
  type AugmentCaptureFactoryInput,
  type AugmentCaptureGeometry,
  type AugmentCaptureSource,
  type AugmentControllerDeps,
  type AugmentLabelItemRow,
  type AugmentLabelRow,
  type AugmentLiveData,
  type AugmentReadingEvent,
} from './augment-controller.ts';
import type { AugmentFrame } from './augment-stream.ts';
import type { LabelOverlayLabel, LabelOverlayMsg } from './label-overlay.ts';

/* ------------------------------------------------------------------ */
/* 测试数据与脚手架                                                      */
/* ------------------------------------------------------------------ */

const DISPLAY = {
  id: 7,
  bounds: { x: 0, y: 0, width: 1920, height: 1080 },
  workArea: { x: 0, y: 0, width: 1920, height: 1080 },
  scaleFactor: 1,
} as unknown as AugmentCaptureGeometry['display'];

const GEOMETRY: AugmentCaptureGeometry = {
  display: DISPLAY,
  windowPhysical: { x: 0, y: 0, width: 1920, height: 1080 },
  region: { x: 0, y: 0, w: 1, h: 1 },
  altRegion: { x: 0, y: 0, w: 1, h: 1 },
  targetWidth: 1920,
};

const AATROX = 266;
const GAREN = 86;
const UNKNOWN_HERO = 999;

function identityOf(championId: number, championName: string): ChampionIdentity {
  return championId > 0
    ? {
        championId,
        source: 'activePlayer-name',
        matchedBy: championName,
        championName,
        championAlias: '',
        reason: '测试注入',
      }
    : {
        championId: 0,
        source: 'none',
        matchedBy: '',
        championName: '',
        championAlias: '',
        reason: '测试注入：未认出本局英雄',
      };
}

function makeDetail(championId: number, augments: ChampionDetail['augments']): ChampionDetail {
  return {
    championId,
    augments,
    build: { start: [], startCombo: [], shoes: [], core: [] } as unknown as ChampionDetail['build'],
    skills: [],
    partners: [],
    dataDate: '20261218',
  };
}

/** 266 的强度表：1001=S (12.5%)、1002=A (7.3%)；其余 id 查不到。 */
function makeBuilds(): ChampionDetailSet {
  return {
    meta: { source: 'test', dataDate: '20261218', fetchedAt: '2026-12-18T00:00:00Z', count: 1 },
    details: [
      makeDetail(AATROX, [
        { rank: 1, augmentId: 1001, level: 'kGold', pickRate: 0.125, tier: 'S' },
        { rank: 2, augmentId: 1002, level: 'kSilver', pickRate: 0.073, tier: 'A' },
      ]),
    ],
  };
}

/**
 * 两位英雄（亚托克斯 / 盖伦）的强度表，**同一个 augmentId 档位不同**：
 * 1001 = 亚托克斯 S / 盖伦 B，1002 = 亚托克斯 A / 盖伦 C。
 * 跨局测试用它一眼区分"还在用上一局的表"还是"已经用上本局英雄的新表"。
 */
function makeTwoHeroBuilds(): ChampionDetailSet {
  return {
    meta: { source: 'test', dataDate: '20261218', fetchedAt: '2026-12-18T00:00:00Z', count: 2 },
    details: [
      makeDetail(AATROX, [
        { rank: 1, augmentId: 1001, level: 'kGold', pickRate: 0.125, tier: 'S' },
        { rank: 2, augmentId: 1002, level: 'kSilver', pickRate: 0.073, tier: 'A' },
      ]),
      makeDetail(GAREN, [
        { rank: 1, augmentId: 1001, level: 'kGold', pickRate: 0.05, tier: 'B' },
        { rank: 2, augmentId: 1002, level: 'kSilver', pickRate: 0.03, tier: 'C' },
      ]),
    ],
  };
}

const cardRect = (i: number): Rect => ({ x: 0.2 + i * 0.2, y: 0.4, w: 0.16, h: 0.3 });
const panelCard = (i: number): PanelCard => ({
  rect: cardRect(i),
  interiorLuma: 0.22,
  edgeLuma: 0.65,
});

function detection(found: boolean, cardCount = 3): PanelDetection {
  return {
    found,
    cards: found ? Array.from({ length: cardCount }, (_, i) => panelCard(i)) : [],
    bands: found ? cardCount * 2 : 0,
    reason: found ? 'test-found' : 'test-miss',
  };
}

function recCard(i: number, augmentId: number | null, name: string | null): RecognizedCard {
  return {
    rect: cardRect(i),
    interiorLuma: 0.22,
    edgeLuma: 0.65,
    augmentId,
    name,
    score: augmentId === null ? null : 0.97,
    margin: augmentId === null ? null : 0.21,
  };
}

function report(over: {
  readonly cards: RecognizedCard[];
  readonly ok?: boolean;
  readonly reason?: string;
  readonly tookMs?: number;
  readonly width?: number;
  readonly height?: number;
  readonly origin?: 'open' | 'reroll';
  readonly refreshed?: number[];
  readonly fingerprints?: RecognizedReport['fingerprints'];
  readonly requestId?: string;
}): RecognizedReport {
  return {
    ok: over.ok ?? true,
    reason: over.reason ?? 'test-ok',
    cards: over.cards,
    tookMs: over.tookMs ?? 12.5,
    width: over.width ?? 1920,
    height: over.height ?? 1080,
    origin: over.origin ?? 'open',
    ...(over.refreshed !== undefined ? { refreshed: over.refreshed } : {}),
    fingerprints: over.fingerprints ?? [],
    ...(over.requestId !== undefined ? { requestId: over.requestId } : {}),
  };
}

/** 旧渲染端/部分回传形状：带可认出的卡，但没有任何帧尺寸字段。 */
function reportWithoutSize(cards: RecognizedCard[]): RecognizedReport {
  return {
    ok: true,
    reason: 'test-ok',
    cards,
    tookMs: 9,
    origin: 'open',
    fingerprints: [],
  };
}

function makeFrame(clock: { now: number }, partial: Partial<AugmentFrame> & { found: boolean }): AugmentFrame {
  const found = partial.found;
  return {
    cards: found ? [panelCard(0), panelCard(1), panelCard(2)] : [],
    bands: found ? 6 : 0,
    reason: found ? 'test-found' : 'test-miss',
    atMs: clock.now,
    detectMs: 2,
    grabMs: 3,
    width: 1920,
    height: 1080,
    frames: 1,
    sincePrevMs: 16.7,
    ...partial,
  };
}

interface FakeCapture extends AugmentCaptureSource {
  readonly input: AugmentCaptureFactoryInput;
  readonly cadences: number[];
  readonly recognizeCalls: Array<readonly number[] | undefined>;
  /** 每次 `recognize` 命令携带的请求关联号（与 `recognizeCalls` 一一对应）。 */
  readonly recognizeRequestIds: Array<string | undefined>;
  stopped: boolean;
  emitFrame(partial: Partial<AugmentFrame> & { found: boolean }): void;
  emitReport(rep: RecognizedReport): void;
}

interface Harness {
  readonly controller: AugmentController;
  readonly capture: () => FakeCapture;
  readonly clock: { now: number };
  readonly pushes: LabelOverlayMsg[];
  readonly clears: string[];
  readonly logs: string[];
  readonly warns: string[];
  readonly readings: AugmentReadingEvent[];
  start(): Promise<void>;
}

function createHarness(options: {
  readonly trigger: 'api' | 'pixel';
  readonly identity: ChampionIdentity;
  /** 覆盖认英雄（跨局测试：同一实例每一局返回不同身份，或让解析挂起/迟到）。 */
  readonly resolveIdentity?: () => Promise<ChampionIdentity>;
  readonly builds: ChampionDetailSet | null;
  readonly liveData?: () => AugmentLiveData;
}): Harness {
  const clock = { now: 1_000_000 };
  const pushes: LabelOverlayMsg[] = [];
  const clears: string[] = [];
  const logs: string[] = [];
  const warns: string[] = [];
  const readings: AugmentReadingEvent[] = [];
  let stream: FakeCapture | null = null;

  const controller = new AugmentController({
    dataDir: 'unused-in-tests',
    labels: {
      prepare: () => {},
      push: (msg) => {
        pushes.push(msg);
      },
      clear: (why) => {
        clears.push(why);
      },
    },
    loadData: async () => ({ dataset: null, builds: options.builds }),
    trigger: options.trigger,
    inMatch: () => true,
    now: () => clock.now,
    resolveGeometry: async () => GEOMETRY,
    resolveIdentity: options.resolveIdentity ?? (async () => options.identity),
    liveData:
      options.liveData ??
      // refreshTierTable 的缺省注入会求值 `liveClient()`；注入 resolveIdentity 时它拿到的是
      // 一个永不抛错、永远"无状态"的 2999 桩 —— 不会真的访问网络。
      (() =>
        ({
          getPlayerState: async () => null,
          getChampionNames: async () => null,
          lastError: null,
        }) as unknown as AugmentLiveData),
    log: (line) => {
      logs.push(line);
    },
    warn: (line) => {
      warns.push(line);
    },
    onReading: (e) => {
      readings.push(e);
    },
    createCapture: (input) => {
      const fake: FakeCapture = {
        input,
        cadences: [],
        recognizeCalls: [],
        recognizeRequestIds: [],
        stopped: false,
        async start() {
          if (options.trigger === 'api') {
            // api 模式常态一帧不取：渲染端只报"门控已就绪"，不递帧。
            input.deps.onStatus('门控已就绪');
          } else {
            // pixel 模式需要首帧才退出启动等待；这一帧是闭门状态。
            input.deps.onFrame(makeFrame(clock, { found: false }));
          }
          return true;
        },
        setCadence(ms) {
          fake.cadences.push(ms);
        },
        recognize(opts) {
          fake.recognizeCalls.push(opts?.only);
          fake.recognizeRequestIds.push(opts?.requestId);
        },
        unwatch() {},
        stop() {
          fake.stopped = true;
        },
        emitFrame(partial) {
          input.deps.onFrame(makeFrame(clock, partial));
        },
        emitReport(rep) {
          input.deps.onRecognized(rep);
        },
      };
      stream = fake;
      return fake;
    },
  });

  return {
    controller,
    capture: () => {
      assert.ok(stream, 'createCapture 尚未被调用（先 await start()）');
      return stream;
    },
    clock,
    pushes,
    clears,
    logs,
    warns,
    readings,
    async start() {
      await controller.start();
      // 清掉启动阶段（首帧/加载）的读数与日志噪音，后续只断言测试动作
      readings.length = 0;
      logs.length = 0;
      warns.length = 0;
      clock.now = 1_000_000;
    },
  };
}

/** 喂一帧 found 读数（走公开的 `pushExternalReading`，与一次性截屏路径同一入口）。 */
function feedFound(h: Harness, cards = 3): void {
  h.controller.pushExternalReading(detection(true, cards), {
    detectMs: 2,
    grabMs: 3,
    sincePrevMs: 500,
    atMs: h.clock.now,
  });
}

function feedMiss(h: Harness): void {
  h.controller.pushExternalReading(detection(false), {
    detectMs: 2,
    grabMs: 3,
    sincePrevMs: 500,
    atMs: h.clock.now,
  });
}

/** 连续 2 帧 found → 门控开边沿 + 一次整批识别请求（面板 #N 开）。 */
function openPanel(h: Harness, cards = 3): void {
  h.clock.now += 500;
  feedFound(h, cards);
  h.clock.now += 500;
  feedFound(h, cards);
  h.clock.now += 500;
}

/** 连续 3 帧 not-found → 门控关边沿（标签被清、整行锁定解除）。 */
function closePanel(h: Harness): void {
  for (let i = 0; i < 3; i++) {
    h.clock.now += 500;
    feedMiss(h);
  }
  h.clock.now += 500;
}

const lastRow = (h: Harness): AugmentLabelRow => {
  const row = h.controller.snapshot().labels.at(-1);
  assert.ok(row, '快照里应有 labelRow');
  return row;
};

/**
 * 核心验收：`withholdReason` 与**真实推送/不推送**逐卡一致。
 *
 * · `drawn` 的卡 → `withholdReason === null` 且 `screen` 在本次推送的标签里；
 * · 未画的卡 → `withholdReason !== null` 且 `screen === null`；
 * · 推送的标签条数 = `drawn` 的卡数；`active` 与"是否真的画了至少一张"一致。
 * · 同一次推送里保留的标签必须逐卡可追溯到 `items[]` 的 `screen` 矩形/文本。
 */
function assertRowMatchesPush(h: Harness, row: AugmentLabelRow): void {
  const lastPush = h.pushes.at(-1);
  assert.ok(lastPush, '应至少推送过一次标签消息');
  const drawn = row.items.filter((i) => i.drawn);
  assert.equal(lastPush.labels.length, drawn.length, '推送标签数必须等于 items 中 drawn 的卡数');
  assert.equal(lastPush.active, drawn.length > 0, 'active 必须等于"真的画了至少一张"');
  for (const item of row.items) {
    if (item.drawn) {
      assert.equal(item.withholdReason, null, `卡${item.index} 画了就不该有 withholdReason`);
      assert.ok(item.screen, `卡${item.index} drawn=true 必须有屏幕坐标`);
      const pushed: LabelOverlayLabel | undefined = lastPush.labels.find(
        (l) =>
          l.x === item.screen!.x &&
          l.y === item.screen!.y &&
          l.w === item.screen!.w &&
          l.h === item.screen!.h,
      );
      assert.ok(pushed, `卡${item.index} 的 screen 矩形必须出现在本次推送消息里`);
      assert.equal(pushed.text, item.screen!.text);
      assert.equal(pushed.sub, item.screen!.subText);
    } else {
      assert.notEqual(item.withholdReason, null, `卡${item.index} 没画就必须给出原因码`);
      assert.equal(item.screen, null, `卡${item.index} 没画时 screen 必须为 null`);
    }
  }
}

function itemByIndex(row: AugmentLabelRow, index: number): AugmentLabelItemRow {
  const item = row.items.find((i) => i.index === index);
  assert.ok(item, `row.items 应有卡 ${index}`);
  return item;
}

/* ------------------------------------------------------------------ */
/* 1) 逐卡原因码：与真实推送/不画一致 + 可达性                            */
/* ------------------------------------------------------------------ */

test('withholdReason 与真实推送/不画逐卡一致：S/A 画出、认不准不画、未收录画中性徽标', async () => {
  const h = createHarness({ trigger: 'pixel', identity: identityOf(AATROX, '亚托克斯'), builds: makeBuilds() });
  await h.start();
  const stream = h.capture();

  openPanel(h);
  assert.equal(stream.recognizeCalls.length, 1, '开边沿应发出一次整批识别');
  assert.equal(stream.recognizeCalls[0], undefined, '整批识别不带 only');

  stream.emitReport(
    report({
      cards: [recCard(0, 1001, 'S 档测试卡'), recCard(1, 1002, 'A 档测试卡'), recCard(2, null, null)],
    }),
  );

  const row1 = lastRow(h);
  const a = itemByIndex(row1, 1);
  const b = itemByIndex(row1, 2);
  const c = itemByIndex(row1, 3);
  assert.deepEqual(
    { drawn: a.drawn, reason: a.withholdReason, tier: a.tier, pickRate: a.pickRate, id: a.augmentId, name: a.name },
    { drawn: true, reason: null, tier: 'S', pickRate: 0.125, id: 1001, name: 'S 档测试卡' },
  );
  assert.deepEqual(
    { drawn: b.drawn, reason: b.withholdReason, tier: b.tier, pickRate: b.pickRate, id: b.augmentId },
    { drawn: true, reason: null, tier: 'A', pickRate: 0.073, id: 1002 },
  );
  assert.deepEqual(
    { drawn: c.drawn, reason: c.withholdReason, tier: c.tier, id: c.augmentId, rect: c.rect, screen: c.screen },
    { drawn: false, reason: 'card-unrecognized', tier: null, id: null, rect: null, screen: null },
  );
  assert.ok(a.rect !== null && a.screen !== null);
  assert.ok(b.rect !== null && b.screen !== null);
  assert.ok(a.screen!.x > 0 && Number.isFinite(a.screen!.x));
  assert.match(a.screen!.subText, /选取率/);
  assertRowMatchesPush(h, row1);

  const push1 = h.pushes.at(-1)!;
  assert.deepEqual(push1.labels.map((l) => l.text), [a.screen!.text, b.screen!.text]);
  assert.equal(push1.diag, '海克斯强度 2 个：卡1=S 卡2=A 卡3=-');
  assert.ok(h.logs.some((l) => l.includes('不画（认不准）[card-unrecognized]')));

  // ── 第二块面板：强度表非空但卡不在表里 → 已识别海克斯的中性徽标 ──────────
  closePanel(h);
  assert.equal(h.controller.snapshot().panelState, 'closed');
  assert.ok(h.clears.length >= 1, '关边沿必须清标签');
  openPanel(h);
  assert.equal(stream.recognizeCalls.length, 2, '第二次开边沿再发一次整批识别');

  stream.emitReport(
    report({
      cards: [recCard(0, 9999, '未收录测试卡'), recCard(1, 1001, 'S 档测试卡'), recCard(2, 1002, 'A 档测试卡')],
    }),
  );
  const row2 = lastRow(h);
  const unknown = itemByIndex(row2, 1);
  assert.deepEqual(
    {
      drawn: unknown.drawn,
      reason: unknown.withholdReason,
      neutral: unknown.neutralReason,
      tier: unknown.tier,
      pickRate: unknown.pickRate,
    },
    {
      drawn: true,
      reason: null,
      neutral: 'augment-not-in-table',
      tier: null,
      pickRate: null,
    },
  );
  assert.equal(unknown.augmentId, 9999);
  assert.equal(unknown.name, '未收录测试卡');
  assert.ok(unknown.rect !== null, '中性徽标也应带归一化矩形');
  assert.equal(unknown.screen?.style, 'neutral-hex');
  assert.equal(unknown.screen?.text, '已识别海克斯');
  assert.equal(unknown.screen?.subText, '官方表未收录');
  assert.equal(unknown.screen?.color, '#8b96ad');
  assert.equal('tier' in unknown.screen!, false, '中性徽标不得带档位字段');
  assert.equal('pickRate' in unknown.screen!, false, '中性徽标不得带选取率字段');
  assert.equal(itemByIndex(row2, 2).drawn, true);
  assert.equal(itemByIndex(row2, 3).drawn, true);
  assert.equal(itemByIndex(row2, 2).neutralReason, null);
  assert.equal(row2.rowBand?.lockedCards, 2, '中性徽标不进入 rowLock（仍只计 1001/1002 两张档位卡）');
  assert.equal(h.pushes.at(-1)!.labels.length, 3);
  assert.equal(
    h.pushes.at(-1)!.diag,
    '海克斯强度 2 个，已识别未评级海克斯 1 个：卡1=已识别海克斯 卡2=S 卡3=A',
  );
  const unknownPush = h.pushes.at(-1)!.labels.find((l) => l.text === '已识别海克斯');
  assert.ok(unknownPush, '未收录卡应推送“已识别海克斯”中性标签');
  assert.equal(unknownPush.style, 'neutral-hex');
  assert.equal(unknownPush.sub, '官方表未收录');
  assert.equal(unknownPush.hasData, false);
  assert.match(unknownPush.tipTitle ?? '', /未收录测试卡/);
  assert.match((unknownPush.tip ?? []).join(' '), /识别名：未收录测试卡/);
  assert.match((unknownPush.tip ?? []).join(' '), /未收录/);
  assert.match((unknownPush.tip ?? []).join(' '), /不显示评级/);
  assertRowMatchesPush(h, row2);
  assert.ok(
    h.logs.some(
      (l) =>
        l.includes('中性标签：卡1 → 已识别海克斯') &&
        l.includes('官方表未收录') &&
        l.includes('augment-not-in-table') &&
        l.includes('未收录测试卡'),
    ),
  );

  await h.controller.stop('test');
});

test('champion-unknown：未认出本局英雄 → 逐卡给出原因、整批不推（active:false）', async () => {
  const h = createHarness({ trigger: 'pixel', identity: identityOf(0, ''), builds: makeBuilds() });
  await h.start();
  openPanel(h);
  h.capture().emitReport(report({ cards: [recCard(0, 1001, 'S 档测试卡'), recCard(1, null, null)] }));

  const row = lastRow(h);
  const first = itemByIndex(row, 1);
  assert.deepEqual(
    { drawn: first.drawn, reason: first.withholdReason, tier: first.tier, rect: first.rect, screen: first.screen },
    { drawn: false, reason: 'champion-unknown', tier: null, rect: null, screen: null },
  );
  assert.equal(itemByIndex(row, 2).withholdReason, 'card-unrecognized');
  assert.equal(h.pushes.at(-1)!.active, false);
  assert.deepEqual(h.pushes.at(-1)!.labels, []);
  assertRowMatchesPush(h, row);
  assert.ok(h.logs.some((l) => l.includes('[champion-unknown]')));
  await h.controller.stop('test');
});

test('tier-table-empty：英雄已认出但无强度表 → 已识别海克斯画中性徽标，认不准仍不画', async () => {
  const h = createHarness({ trigger: 'pixel', identity: identityOf(UNKNOWN_HERO, '无数据英雄'), builds: makeBuilds() });
  await h.start();
  openPanel(h);
  h.capture().emitReport(report({ cards: [recCard(0, 1001, 'S 档测试卡'), recCard(1, null, null)] }));

  const row = lastRow(h);
  const first = itemByIndex(row, 1);
  assert.deepEqual(
    {
      drawn: first.drawn,
      reason: first.withholdReason,
      neutral: first.neutralReason,
      tier: first.tier,
      pickRate: first.pickRate,
    },
    { drawn: true, reason: null, neutral: 'tier-table-empty', tier: null, pickRate: null },
  );
  assert.equal(first.screen?.style, 'neutral-hex');
  assert.equal(first.screen?.text, '已识别海克斯');
  assert.equal(first.screen?.subText, '本英雄暂无官方评级');
  assert.equal(first.screen?.color, '#8b96ad');
  assert.ok(row.rowBand === null, '没有可画档位的卡 → 不锁整行基准');
  assert.equal(itemByIndex(row, 2).withholdReason, 'card-unrecognized');
  assert.equal(itemByIndex(row, 2).neutralReason, null);
  assert.equal(h.pushes.at(-1)!.active, true);
  assert.equal(h.pushes.at(-1)!.labels.length, 1);
  assert.equal(h.pushes.at(-1)!.labels[0]!.style, 'neutral-hex');
  assert.equal(
    h.pushes.at(-1)!.diag,
    '海克斯强度 0 个，已识别未评级海克斯 1 个：卡1=已识别海克斯 卡2=-',
  );
  assertRowMatchesPush(h, row);
  assert.ok(
    h.logs.some((l) => l.includes('中性标签：卡1 → 已识别海克斯') && l.includes('tier-table-empty')),
  );
  assert.ok(h.logs.some((l) => l.includes('不画（认不准）[card-unrecognized]')));
  await h.controller.stop('test');
});

test('coordinates-unavailable：报告带可画卡但缺帧尺寸 → 不推标签、逐卡原因；后续面板沿用上次有效尺寸', async () => {
  const h = createHarness({ trigger: 'pixel', identity: identityOf(AATROX, '亚托克斯'), builds: makeBuilds() });
  await h.start();
  const stream = h.capture();

  // 第一块面板：报告没有 width/height，且此前没有任何有效帧尺寸 → 全部算不出坐标
  openPanel(h);
  stream.emitReport(reportWithoutSize([recCard(0, 1001, 'S 档测试卡'), recCard(1, 1002, 'A 档测试卡')]));

  const row1 = lastRow(h);
  const first = itemByIndex(row1, 1);
  const second = itemByIndex(row1, 2);
  // 档位/选取率已经查出（有可画内容），只是缺坐标；rect 仍在（整行锁定已算出）
  assert.deepEqual(
    { drawn: first.drawn, reason: first.withholdReason, tier: first.tier, pickRate: first.pickRate },
    { drawn: false, reason: 'coordinates-unavailable', tier: 'S', pickRate: 0.125 },
  );
  assert.ok(first.rect !== null, '有可画内容时 rect 仍应保留');
  assert.equal(first.screen, null);
  assert.equal(second.withholdReason, 'coordinates-unavailable');
  assert.equal(second.tier, 'A');
  assert.equal(second.drawn, false);
  assert.equal(h.pushes.at(-1)!.active, false, '算不出坐标时推 active:false 清空，绝不残留');
  assert.deepEqual(h.pushes.at(-1)!.labels, []);
  assertRowMatchesPush(h, row1);
  assert.ok(h.warns.some((l) => l.includes('算不出屏幕坐标') && l.includes('coordinates-unavailable')));
  assert.ok(h.logs.some((l) => l.includes('[coordinates-unavailable]') && l.includes('缺屏幕坐标')));

  // 第二块面板：正常报告带 1920x1080 → 画出，并记住 lastFrameSize
  closePanel(h);
  openPanel(h);
  stream.emitReport(report({ cards: [recCard(0, 1001, 'S 档测试卡'), recCard(1, 1002, 'A 档测试卡')] }));
  const row2 = lastRow(h);
  assert.equal(itemByIndex(row2, 1).drawn, true);
  assert.equal(itemByIndex(row2, 1).withholdReason, null);
  assert.equal(itemByIndex(row2, 2).drawn, true);
  assertRowMatchesPush(h, row2);
  assert.equal(h.pushes.at(-1)!.labels.length, 2);

  // 第三块面板：报告又缺尺寸，但沿用上一次有效识别尺寸 → 照常画出（2026-11-16 回归）
  closePanel(h);
  openPanel(h);
  stream.emitReport(reportWithoutSize([recCard(0, 1001, 'S 档测试卡'), recCard(1, 1002, 'A 档测试卡')]));
  const row3 = lastRow(h);
  assert.equal(itemByIndex(row3, 1).withholdReason, null);
  assert.equal(itemByIndex(row3, 1).drawn, true);
  assert.equal(itemByIndex(row3, 2).drawn, true);
  assertRowMatchesPush(h, row3);
  assert.equal(h.pushes.at(-1)!.labels.length, 2);
  assert.equal(h.pushes.at(-1)!.active, true);

  await h.controller.stop('test');
});

/* ------------------------------------------------------------------ */
/* 2) 多帧确认 + 整行一致                                                */
/* ------------------------------------------------------------------ */

test('多帧纪律：1 帧 found 不开、2 帧才开；2 帧 not-found 不关、3 帧才关；同一面板整行基准不变', async () => {
  const h = createHarness({ trigger: 'pixel', identity: identityOf(AATROX, '亚托克斯'), builds: makeBuilds() });
  await h.start();
  const stream = h.capture();

  // 1 帧 found：门控仍 closed，不发识别
  h.clock.now += 500;
  feedFound(h);
  assert.equal(h.controller.snapshot().panelState, 'closed');
  assert.equal(stream.recognizeCalls.length, 0, '只命中 1 帧不得开识别');
  assert.equal(h.controller.snapshot().counts.openEdges, 0);

  // 第 2 帧 found → 开边沿 + 1 次识别
  h.clock.now += 500;
  feedFound(h);
  assert.equal(h.controller.snapshot().panelState, 'open');
  assert.equal(h.controller.snapshot().counts.openEdges, 1);
  assert.equal(stream.recognizeCalls.length, 1);

  h.clock.now += 500;
  stream.emitReport(report({ cards: [recCard(0, 1001, 'S 档测试卡'), recCard(1, null, null), recCard(2, 1002, 'A 档测试卡')] }));
  const rowA = lastRow(h);
  assert.equal(rowA.origin, 'open');
  assert.equal(rowA.items.length, 3);
  assert.equal(rowA.refreshed.length, 0);
  const bandA = rowA.rowBand;
  // 锁只计"真正要画的卡"（1001 / 1002 两张；认不准的那张不参与整行基准）
  assert.ok(bandA !== null && bandA.lockedCards === 2);
  assert.equal(bandA.justLocked, true);

  // 2 帧 not-found：门控仍 open（不关、不 clear）
  h.clock.now += 500;
  feedMiss(h);
  h.clock.now += 500;
  feedMiss(h);
  assert.equal(h.controller.snapshot().panelState, 'open');
  assert.equal(h.controller.snapshot().counts.closeEdges, 0);
  assert.equal(h.clears.length, 0);

  // 第 3 帧 not-found → 关边沿：清标签、解锁
  h.clock.now += 500;
  feedMiss(h);
  assert.equal(h.controller.snapshot().panelState, 'closed');
  assert.equal(h.controller.snapshot().counts.closeEdges, 1);
  assert.equal(h.clears.length, 1);

  // 第二块面板：同一 índices 的新一批卡，重锁整行，不沿用旧面板的 rowBand
  h.clock.now += 500;
  feedFound(h);
  h.clock.now += 500;
  feedFound(h);
  assert.equal(h.controller.snapshot().counts.openEdges, 2);
  assert.equal(stream.recognizeCalls.length, 2);
  h.clock.now += 500;
  stream.emitReport(
    report({
      cards: [recCard(0, 1002, 'A 档测试卡'), recCard(1, 9999, '未收录测试卡'), recCard(2, 1001, 'S 档测试卡')],
    }),
  );
  const rowB = lastRow(h);
  assert.equal(rowB.rowBand?.justLocked, true, '新面板必须重新锁整行');
  assert.equal(
    rowB.rowBand?.lockedCards,
    2,
    '整行基准只计有档位的 2 张（1002 / 1001）；未收录卡走中性徽标，不进 rowLock',
  );
  assert.deepEqual(
    rowB.items.map((i) => [i.augmentId, i.drawn, i.withholdReason, i.neutralReason]),
    [
      [1002, true, null, null],
      [9999, true, null, 'augment-not-in-table'],
      [1001, true, null, null],
    ],
  );
  // 与上一行相比，能画的卡（1002/1001）基准 y/h 同一面板内一致；行内三卡共享同一条 band
  assert.ok(rowB.rowBand !== null && rowA.rowBand !== null);
  assert.notEqual(rowA.rowBand!.lockedAtMs, 0);
  assertRowMatchesPush(h, rowB);
  const drawnB = rowB.items.filter((i) => i.drawn);
  assert.equal(drawnB.length, 3, '两张档位标签 + 一张“已识别海克斯”中性徽标');
  const tierDrawn = drawnB.filter((i) => i.screen?.style === 'tier');
  assert.equal(tierDrawn.length, 2);
  const ys = tierDrawn.map((i) => i.screen!.y);
  assert.equal(ys[0], ys[1], '同一行内档位标签共享同一整行基准 y');
  const hs = tierDrawn.map((i) => i.screen!.h);
  assert.equal(hs[0], hs[1], '同一行内档位标签共享同一框高');
  const neutralDrawn = drawnB.find((i) => i.augmentId === 9999)!;
  assert.equal(neutralDrawn.screen?.style, 'neutral-hex');
  assert.notEqual(neutralDrawn.screen!.y, ys[0], '中性徽标在自己的底部空白区，不参与整行基准');

  await h.controller.stop('test');
});

/* ------------------------------------------------------------------ */
/* 3) 报告门控：多帧/迟到/乱序弃权                                        */
/* ------------------------------------------------------------------ */

test('报告门控：重复回调→unattributed；关后迟到→panel-closed；旧面板迟到→stale-panel；收工后→session-stopped', async () => {
  const h = createHarness({ trigger: 'pixel', identity: identityOf(AATROX, '亚托克斯'), builds: makeBuilds() });
  await h.start();
  const stream = h.capture();

  // (a) 没有任何在案请求时来的报告 → unattributed（不推、不写 labelRows）
  stream.emitReport(report({ cards: [recCard(0, 1001, 'S 档测试卡')] }));
  let snap = h.controller.snapshot();
  assert.equal(snap.labels.length, 0);
  assert.equal(h.pushes.length, 0);
  assert.equal(snap.droppedRecognitions.length, 1);
  assert.deepEqual(
    {
      reason: snap.droppedRecognitions[0]!.reason,
      requestEpoch: snap.droppedRecognitions[0]!.requestEpoch,
      currentEpoch: snap.droppedRecognitions[0]!.currentEpoch,
    },
    { reason: 'unattributed', requestEpoch: null, currentEpoch: 0 },
  );
  assert.ok(h.logs.some((l) => l.includes('⏭ 丢弃识别报告 [unattributed]')));

  // (b) 面板开启、请求在案，但报告回来前已关（3 帧 not-found）→ panel-closed
  openPanel(h);
  assert.equal(stream.recognizeCalls.length, 1);
  closePanel(h);
  const pushesBefore = h.pushes.length;
  const labelsBefore = h.controller.snapshot().labels.length;
  stream.emitReport(report({ cards: [recCard(0, 1001, 'S 档测试卡')] }));
  snap = h.controller.snapshot();
  const droppedPanelClosed = snap.droppedRecognitions.at(-1)!;
  assert.equal(droppedPanelClosed.reason, 'panel-closed');
  assert.equal(droppedPanelClosed.requestEpoch, 1);
  assert.equal(droppedPanelClosed.currentEpoch, 1);
  assert.equal(snap.labels.length, labelsBefore, '关后迟到报告不得写 labelRows');
  assert.equal(h.pushes.length, pushesBefore, '关后迟到报告不得再推标签（无鬼影）');
  assert.ok(h.logs.some((l) => l.includes('⏭ 丢弃识别报告 [panel-closed]')));

  // (c) 面板 #2 的请求一直没回；关掉后重开面板 #3。旧面板 #2 的迟到报告先到 → stale-panel
  openPanel(h); // 面板 #2（epoch 2），在案请求：[open#2]
  assert.equal(stream.recognizeCalls.length, 2);
  closePanel(h); // 关闭面板 #2，但 open#2 还在途
  openPanel(h); // 面板 #3（epoch 3），在案请求：[open#2（旧，未回）, open#3（当前）]
  assert.equal(stream.recognizeCalls.length, 3);
  stream.emitReport(report({ cards: [recCard(0, 1001, '旧面板的卡')] }));
  snap = h.controller.snapshot();
  const droppedStale = snap.droppedRecognitions.at(-1)!;
  assert.equal(droppedStale.reason, 'stale-panel');
  assert.equal(droppedStale.requestEpoch, 2);
  assert.equal(droppedStale.currentEpoch, 3);
  assert.equal(snap.labels.length, labelsBefore, '旧面板迟到报告不得写进新面板 labelRows');
  assert.equal(h.pushes.length, pushesBefore, '旧面板迟到报告不得推标签到新面板');
  assert.ok(h.logs.some((l) => l.includes('⏭ 丢弃识别报告 [stale-panel]') && l.includes('旧面板 #2')));
  assert.equal(snap.droppedRecognitions.length, 3);

  // 现在面板 #3 自己的报告到达（FIFO 配对 epoch 3）→ 接受，且只反映这份报告的内容
  stream.emitReport(
    report({ cards: [recCard(0, 1002, '新面板的卡'), recCard(1, null, null), recCard(2, null, null)] }),
  );
  snap = h.controller.snapshot();
  const row = lastRow(h);
  assert.equal(row.items[0]!.augmentId, 1002, '新面板只应用自己的报告（旧卡 1001 不得泄漏）');
  assert.equal(row.items[0]!.name, '新面板的卡');
  assert.equal(row.items[0]!.drawn, true);
  assert.equal(row.items[1]!.withholdReason, 'card-unrecognized');
  assert.equal(snap.labels.length, labelsBefore + 1);
  assertRowMatchesPush(h, row);

  // (d) 收工后的迟到回调 → session-stopped（不推、不写）
  await h.controller.stop('test');
  const pushesAfterStop = h.pushes.length;
  const labelsAfterStop = h.controller.snapshot().labels.length;
  stream.emitReport(report({ cards: [recCard(0, 1001, '收工后的卡')] }));
  snap = h.controller.snapshot();
  const droppedStopped = snap.droppedRecognitions.at(-1)!;
  assert.equal(droppedStopped.reason, 'session-stopped');
  assert.equal(h.pushes.length, pushesAfterStop);
  assert.equal(snap.labels.length, labelsAfterStop);
  assert.ok(h.logs.some((l) => l.includes('⏭ 丢弃识别报告 [session-stopped]')));
});

/* ------------------------------------------------------------------ */
/* 4) apiFallback 零取帧修复                                             */
/* ------------------------------------------------------------------ */

test('apiFallback：连续 10 次 2999 不可用后退回像素节流；此后读数/帧按像素节流取帧（1000/400…），不再被压回 0', async () => {
  type PlayerState = Awaited<ReturnType<AugmentLiveData['getPlayerState']>>;
  let apiCalls = 0;
  const liveData: AugmentLiveData = {
    async getPlayerState() {
      apiCalls++;
      if (apiCalls <= 10) return null;
      // 第 11 次起 2999 恢复（开局窗口内的一次有效采样：触发状态机会想开截屏）
      return { gameTime: 5, level: 1, isDead: false, respawnTimer: 0 } as unknown as PlayerState;
    },
    async getChampionNames() {
      return null;
    },
    get lastError() {
      return apiCalls <= 10 ? 'connect ECONNREFUSED 127.0.0.1:2999' : null;
    },
  } as unknown as AugmentLiveData;

  const h = createHarness({
    trigger: 'api',
    identity: identityOf(AATROX, '亚托克斯'),
    builds: makeBuilds(),
    liveData: () => liveData,
  });

  // 捕获定时器：API 轮询每一轮由测试手动推进，避免真等 10 秒
  const realSetTimeout = globalThis.setTimeout;
  const timers: Array<() => void> = [];
  let fakeTimerId = 500_000;
  (globalThis as unknown as { setTimeout: typeof setTimeout }).setTimeout = ((
    fn: () => void,
    _ms?: number,
    ...args: unknown[]
  ) => {
    timers.push(() => (fn as (...a: unknown[]) => void)(...args));
    fakeTimerId += 1;
    return fakeTimerId;
  }) as unknown as typeof setTimeout;
  const settle = (): Promise<void> => new Promise((resolve) => realSetTimeout(resolve, 0));

  try {
    await h.start();
    const stream = h.capture();
    // api 模式常态：渲染端只报门控就绪；控制器没有向流要过任何帧
    assert.deepEqual(stream.cadences, [], 'api 模式启动后不得下发任何取帧间隔');
    assert.equal(h.controller.snapshot().trigger.apiFallback, false);

    await settle();
    // 第一轮 poll 已跑完并排下一轮
    assert.equal(timers.length, 1, '首轮 2999 采样后应排下一轮');
    assert.equal(h.controller.snapshot().trigger.apiFallback, false);

    // 启动时的首轮 poll 已经是第 1 次采样（apiCalls=1）；定时器推进的是第 2..10 次。
    for (let miss = 2; miss <= 10; miss++) {
      const next = timers.shift();
      assert.ok(next, `第 ${miss} 次采样的定时器应存在`);
      next();
      await settle();
      const snap = h.controller.snapshot();
      if (miss < 10) {
        assert.equal(snap.trigger.apiFallback, false, `第 ${miss} 次失败不应退回（阈值 10 未改）`);
        assert.deepEqual(stream.cadences, [], 'API 未退回前仍是一帧不取');
      } else {
        assert.equal(snap.trigger.apiFallback, true, '第 10 次失败后应退回像素节流');
      }
    }
    assert.equal(apiCalls, 10, '恰好在第 10 次不可用后触发退回');

    // 退回瞬间：只下发一次像素常态间隔 1000；绝不出现 0
    assert.deepEqual(stream.cadences, [AUGMENT_CHAIN_CADENCE.idleMs]);
    assert.equal(AUGMENT_CHAIN_CADENCE.idleMs, 1000);
    assert.ok(h.warns.some((l) => l.includes('API 连续 10 次不可用') && l.includes('退回像素节流')));
    assert.ok(h.logs.some((l) => l.includes('API 不可用 → 退回像素节流常态')));

    // ── 退回后的第一帧：关着门控的流帧 → 像素节流 1000ms（旧代码会被 API 分支压回 0）──
    h.clock.now += 500;
    stream.emitFrame({ found: false });
    let reading = h.readings.at(-1);
    assert.ok(reading, '退回后流帧必须走像素门控分支并产生读数');
    assert.equal(reading.cadenceMode, 'idle', '退回后档位由像素节流策略接管（不是 API 分支）');
    assert.equal(reading.intervalMs, 1000, '退回后读数下发的采样间隔必须是像素常态 1000，而不是 0');
    assert.deepEqual(stream.cadences, [1000], '没有多下发一次 0；间隔未变不重复 setCadence');

    // ── 再喂 2 帧 found：第 1 帧门控仍 closed，像素节流策略升到 probe 250；
    //    第 2 帧开边沿 → 面板停留期间改为重随/开面板采样 400ms ──
    h.clock.now += 500;
    stream.emitFrame({ found: true });
    reading = h.readings.at(-1)!;
    assert.equal(reading.state, 'closed');
    assert.equal(reading.intervalMs, 250, '命中 1 帧后像素节流策略升到 active 250ms');
    assert.equal(reading.cadenceMode, 'probe', '第 1 帧命中进入 probe 阶段（250ms）');
    assert.deepEqual(stream.cadences, [1000, 250]);

    h.clock.now += 500;
    stream.emitFrame({ found: true });
    reading = h.readings.at(-1)!;
    assert.equal(reading.state, 'open');
    assert.equal(reading.edge, 'open');
    assert.equal(reading.intervalMs, 400, '开边沿后应切到 open-panel 采样 400ms');
    assert.equal(reading.cadenceMode, 'active', '第 2 帧命中进入 active 阶段');
    assert.deepEqual(stream.cadences, [1000, 250, 400]);
    assert.equal(stream.recognizeCalls.length, 1, '开边沿仍发出一次整批识别');
    for (const r of h.readings) assert.ok(r.intervalMs > 0, '退回后任何读数都不得出现 intervalMs=0');

    // ── 第 11 次 poll：2999 恢复（触发状态机想开截屏）→ 不得再把像素节流改回 API 的 250 ──
    const cadencesBeforeRecovery = [...stream.cadences];
    const recovered = timers.shift();
    assert.ok(recovered, '退回后轮询应继续排下一轮');
    recovered();
    await settle();
    assert.equal(apiCalls, 11);
    assert.deepEqual(stream.cadences, cadencesBeforeRecovery, 'API 恢复后不得重新下发 API 采样间隔（像素节流保持权威）');

    // 恢复后新到的关窗流帧仍按像素节流策略处理（不切回 API 分支）：
    // 刚关上面板的 tail 窗口内保持 active 250ms，而不是被 API 分支压回 0
    h.clock.now += 500;
    stream.emitFrame({ found: false });
    h.clock.now += 500;
    stream.emitFrame({ found: false });
    h.clock.now += 500;
    stream.emitFrame({ found: false });
    reading = h.readings.at(-1)!;
    assert.equal(reading.state, 'closed', '3 连 not-found 后才关面板（多帧纪律不变）');
    assert.equal(reading.cadenceMode, 'active', '关闭边沿后由像素节流策略接管（tail 窗口）');
    assert.equal(reading.intervalMs, 250, 'tail 窗口内像素节流给 active 250ms，而不是 API 的 0');
    assert.ok(stream.cadences.every((ms) => ms > 0), '退回后从未向流下发 0 间隔');
    assert.equal(h.controller.snapshot().trigger.apiFallback, true);
  } finally {
    (globalThis as unknown as { setTimeout: typeof setTimeout }).setTimeout = realSetTimeout;
    await h.controller.stop('test');
  }
});

/* ------------------------------------------------------------------ */
/* 6) 账本 FIFO 销账：旧幽灵 open 不得吃掉下一面板的合法 open 报告        */
/* ------------------------------------------------------------------ */

/**
 * 合成的卡片指纹：body 为 16×16 灰度格（base = 上暗下亮，changed = 棋盘），
 * 两者去均值后的结构距离 ≈ 0.157（≥ 阈值 0.03），std 都是 40（≥ 8，已成形）。
 */
function synthFingerprint(variant: 'base' | 'changed'): AugmentCardFingerprint {
  const make = (size: number, value: (r: number, c: number) => number): Uint8Array => {
    const cells = new Uint8Array(size * size);
    for (let r = 0; r < size; r++) {
      for (let c = 0; c < size; c++) cells[r * size + c] = value(r, c);
    }
    return cells;
  };
  const bodyCells = make(16, (r, c) =>
    variant === 'base' ? (r < 8 ? 168 : 88) : (r + c) % 2 === 0 ? 168 : 88,
  );
  const iconCells = make(8, () => 100);
  const stats = (cells: Uint8Array): { mean: number; std: number } => {
    let sum = 0;
    for (const v of cells) sum += v;
    const mean = sum / cells.length;
    let sq = 0;
    for (const v of cells) sq += (v - mean) * (v - mean);
    return { mean, std: Math.sqrt(sq / cells.length) };
  };
  const bs = stats(bodyCells);
  const is = stats(iconCells);
  return {
    parts: [
      { name: 'body', size: 16, cells: bodyCells, ...bs },
      { name: 'icon', size: 8, cells: iconCells, ...is },
    ],
    size: 16,
    cells: bodyCells,
    ...bs,
  };
}

test('账本 FIFO：幽灵 open 被重随报告跳过/销账后，下一面板的合法 open 报告仍被接受并画出标签', async () => {
  const h = createHarness({ trigger: 'pixel', identity: identityOf(AATROX, '亚托克斯'), builds: makeBuilds() });
  await h.start();
  const stream = h.capture();
  const base = synthFingerprint('base');
  const changed = synthFingerprint('changed');
  // 自检合成指纹满足重随判据，避免测试因夹具不达标而空转
  assert.ok(base.std >= 8 && changed.std >= 8);

  // ── 面板 #1（epoch 1）开边沿：在案 open#1 ──
  openPanel(h);
  assert.equal(stream.recognizeCalls.length, 1);
  assert.equal(stream.recognizeCalls[0], undefined, '开边沿整批识别');

  // 第一份 open 报告只认出 2/3 张名字 → 被接受（消费 open#1），并建立重随基线指纹
  stream.emitReport(
    report({
      cards: [recCard(0, 1001, 'S 档卡'), recCard(1, 1002, 'A 档卡'), recCard(2, null, null)],
      fingerprints: [base, base, base],
    }),
  );
  let snap = h.controller.snapshot();
  assert.equal(snap.droppedRecognitions.length, 0, '首份 open 报告合法，应被接受');
  assert.equal(snap.labels.length, 1);
  assert.equal(snap.labels[0]!.items.filter((i) => i.drawn).length, 2);
  assert.equal(h.pushes.at(-1)!.labels.length, 2);

  // ── 稳定帧上触发"开边沿整批识别重试"（2/3 已认出 < 3）→ 在案 open#2；它永不回执 = 幽灵 ──
  h.clock.now += 500;
  stream.emitFrame({ found: true });
  assert.equal(stream.recognizeCalls.length, 2, '稳定帧触发第二次 open 请求（幽灵）');
  assert.equal(stream.recognizeCalls[1], undefined, '重试仍是整批 open');
  assert.ok(h.logs.some((l) => l.includes('开边沿整批识别重试')), '应记录重试原因');

  // ── 卡 1 重随：第 1 帧与上一帧不一致（未稳定）不触发；第 2 帧稳定 → 只重认 [0] ──
  h.clock.now += 500;
  stream.emitFrame({ found: true, fingerprints: [changed, base, base] });
  assert.equal(stream.recognizeCalls.length, 2, '变化后的第一帧还不稳定，不发重随识别');
  h.clock.now += 500;
  stream.emitFrame({ found: true, fingerprints: [changed, base, base] });
  assert.equal(stream.recognizeCalls.length, 3, '稳定帧上发出单卡重随识别');
  assert.deepEqual(stream.recognizeCalls[2], [0], '只重认变化的卡 0');
  assert.equal(typeof stream.recognizeRequestIds[2], 'string', '重随请求同样带唯一关联号');
  assert.notEqual(stream.recognizeRequestIds[2], stream.recognizeRequestIds[0]);
  snap = h.controller.snapshot();
  assert.equal(snap.reroll.detected, 1, '应记一次重随检测');

  // 此时账本 = [open#2(幽灵, epoch 1), reroll[0](epoch 1)]
  // 重随报告按 FIFO 配到 reroll[0]（下标 1）：必须把前面被跳过的幽灵 open#2 一并销账
  stream.emitReport(
    report({
      origin: 'reroll',
      refreshed: [0],
      cards: [recCard(0, 1001, 'S 档卡')],
      fingerprints: [changed, base, base],
    }),
  );
  snap = h.controller.snapshot();
  assert.equal(snap.droppedRecognitions.length, 0, '重随报告合法，应被接受并消费掉幽灵 open');
  // 3 行 = 开面板那行 + **确认换新→旧标签立即失效**那行（2026-12-26 新增）+ 这次重随报告
  assert.equal(snap.labels.length, 3);
  assert.equal(h.pushes.at(-1)!.labels.length, 2, '重随后仍画 2 张（1001 / 1002）');

  // ── 关面板 #1，再开面板 #2（epoch 2）→ 在案 [open#3(epoch 2)]（旧代码会残留幽灵在队头） ──
  closePanel(h);
  assert.ok(h.clears.length > 0, '关闭边沿应通过 labels.clear 清空旧面板标签');
  assert.equal(h.readings.at(-1)!.state, 'closed', '3 帧 not-found 后门控才关');
  openPanel(h);
  assert.equal(stream.recognizeCalls.length, 4, '面板 #2 开边沿发出新的整批 open');
  assert.equal(stream.recognizeCalls[3], undefined);

  // 面板 #2 的合法 open 报告到达：必须配到 open#3(epoch 2) 并被接受（旧代码会先配上幽灵 → stale-panel）
  const pushesBefore = h.pushes.length;
  const rowsBefore = h.controller.snapshot().labels.length;
  stream.emitReport(
    report({
      cards: [recCard(0, 1002, '新面板 A'), recCard(1, 1001, '新面板 S'), recCard(2, null, null)],
      fingerprints: [base, base, base],
    }),
  );
  snap = h.controller.snapshot();
  assert.equal(snap.droppedRecognitions.length, 0, '新面板的合法 open 报告不得被旧幽灵吃掉');
  assert.equal(snap.labels.length, rowsBefore + 1, '应写出新面板的 labelRow');
  assert.equal(h.pushes.length, pushesBefore + 1, '应推送新面板的标签');
  assert.equal(h.pushes.at(-1)!.active, true);
  assert.equal(h.pushes.at(-1)!.labels.length, 2, '新面板两张可画的卡都应出现');
  const row = h.controller.snapshot().labels.at(-1)!;
  assert.equal(row.origin, 'open');
  assert.equal(row.items.length, 3);
  assertRowMatchesPush(h, row);
  await h.controller.stop('test');
  assert.equal(stream.stopped, true);
});

test('单卡刷新：确认换新立即清旧标签；不稳定帧不耗重试额度；稳定帧重试成功后恢复标签', async () => {
  const h = createHarness({ trigger: 'pixel', identity: identityOf(AATROX, '亚托克斯'), builds: makeBuilds() });
  await h.start();
  const stream = h.capture();
  const base = synthFingerprint('base');
  const changed = synthFingerprint('changed');

  openPanel(h);
  stream.emitReport(
    report({
      cards: [recCard(0, 1001, '旧卡 S'), recCard(1, 1002, '旧卡 A'), recCard(2, 1001, '旧卡 S')],
      fingerprints: [base, base, base],
    }),
  );
  assert.equal(h.pushes.at(-1)!.labels.length, 3, '开面板三张都有标签');

  // 等过开面板 settle 窗口，再让卡 1 换新：第 1 帧不稳定，第 2 帧稳定才判定。
  h.clock.now += 500;
  stream.emitFrame({ found: true, fingerprints: [base, base, base] });
  h.clock.now += 500;
  stream.emitFrame({ found: true, fingerprints: [changed, base, base] });
  assert.equal(stream.recognizeCalls.length, 1, '变化第一帧还不稳定，不发重随识别');
  assert.equal(h.pushes.at(-1)!.labels.length, 3, '未稳帧不动标签（也还没判定换新）');
  h.clock.now += 500;
  stream.emitFrame({ found: true, fingerprints: [changed, base, base] });
  assert.equal(stream.recognizeCalls.length, 2, '稳定帧发出单卡重随识别');
  assert.deepEqual(stream.recognizeCalls[1], [0]);

  // 【关键】重认报告还没回来，旧卡 1 的标签就必须失效 —— 绝不能把旧字母挂在新卡上。
  assert.equal(h.pushes.at(-1)!.labels.length, 2, '检测到换新 → 旧标签立即失效（只留未变的卡 2/3）');
  assert.equal(lastRow(h).items[0]!.drawn, false);
  assert.equal(lastRow(h).items[1]!.drawn, true);
  assert.equal(lastRow(h).items[2]!.drawn, true);

  // 第一次重认：认不出 → 卡 1 不画（不得保留旧标签）；未变的卡 2/3 照常保留。
  stream.emitReport(
    report({
      origin: 'reroll',
      refreshed: [0],
      cards: [recCard(0, null, null)],
      fingerprints: [changed, base, base],
      requestId: stream.recognizeRequestIds[1],
    }),
  );
  assert.equal(h.pushes.at(-1)!.labels.length, 2, '认不出 → 卡 1 不画（不拿旧标签顶着），卡 2/3 保留');
  assert.equal(lastRow(h).items[0]!.drawn, false);
  assert.equal(lastRow(h).items[1]!.drawn, true);

  // 不稳定帧（画面还在动：指纹又变回 base 再变回 changed）→ 不得发重试，也不得消耗重试额度。
  const callsAfterFail = stream.recognizeCalls.length;
  h.clock.now += 500;
  stream.emitFrame({ found: true, fingerprints: [base, base, base] });
  assert.equal(stream.recognizeCalls.length, callsAfterFail, '不稳定帧不得发重试');
  h.clock.now += 500;
  stream.emitFrame({ found: true, fingerprints: [changed, base, base] });
  assert.equal(stream.recognizeCalls.length, callsAfterFail, '刚回到稳定内容的第一帧仍不算稳定');
  h.clock.now += 500;
  stream.emitFrame({ found: true, fingerprints: [changed, base, base] });
  assert.equal(stream.recognizeCalls.length, callsAfterFail + 1, '稳定帧才发重试');
  assert.deepEqual(stream.recognizeCalls.at(-1), [0]);

  // 重试成功 → 新卡标签恢复，并且显示的是新卡的档位。
  stream.emitReport(
    report({
      origin: 'reroll',
      refreshed: [0],
      cards: [recCard(0, 1002, '新卡 A')],
      fingerprints: [changed, base, base],
      requestId: stream.recognizeRequestIds.at(-1),
    }),
  );
  assert.equal(h.pushes.at(-1)!.labels.length, 3, '稳定帧重试成功后恢复 3 个标签');
  assert.equal(lastRow(h).items[0]!.tier, 'A');
  assert.equal(lastRow(h).items[0]!.name, '新卡 A');
  await h.controller.stop('test');
});

test('多卡刷新：部分认不出只清那几张，已确认未变的卡保留；认出的新卡照常更新', async () => {
  const h = createHarness({ trigger: 'pixel', identity: identityOf(AATROX, '亚托克斯'), builds: makeBuilds() });
  await h.start();
  const stream = h.capture();
  const base = synthFingerprint('base');
  const changed = synthFingerprint('changed');

  openPanel(h);
  stream.emitReport(
    report({
      cards: [recCard(0, 1001, '旧卡 S'), recCard(1, 1002, '旧卡 A'), recCard(2, 1001, '旧卡 S')],
      fingerprints: [base, base, base],
    }),
  );
  assert.equal(h.pushes.at(-1)!.labels.length, 3);

  h.clock.now += 500;
  stream.emitFrame({ found: true, fingerprints: [base, base, base] });
  h.clock.now += 500;
  stream.emitFrame({ found: true, fingerprints: [changed, changed, base] });
  h.clock.now += 500;
  stream.emitFrame({ found: true, fingerprints: [changed, changed, base] });
  assert.deepEqual(stream.recognizeCalls.at(-1), [0, 1], '只重认确认换新的卡 1/2');

  // 确认换新的卡 1/2 旧标签立即失效；未变的卡 3 仍画着。
  assert.equal(h.pushes.at(-1)!.labels.length, 1, '仅未变的卡 3 保留标签');
  assert.equal(lastRow(h).items[0]!.drawn, false);
  assert.equal(lastRow(h).items[1]!.drawn, false);
  assert.equal(lastRow(h).items[2]!.drawn, true);

  // 卡 1 认出新卡（A 档），卡 2 认不出；卡 3 未变 → 保留自己的 S 档。
  stream.emitReport(
    report({
      origin: 'reroll',
      refreshed: [0, 1],
      cards: [recCard(0, 1002, '新卡 A'), recCard(1, null, null)],
      fingerprints: [changed, changed, base],
      requestId: stream.recognizeRequestIds.at(-1),
    }),
  );
  assert.equal(h.pushes.at(-1)!.labels.length, 2, '卡 1 新标签 + 卡 3 旧标签；卡 2 不画');
  assert.equal(lastRow(h).items[0]!.tier, 'A');
  assert.equal(lastRow(h).items[0]!.name, '新卡 A');
  assert.equal(lastRow(h).items[1]!.drawn, false);
  assert.equal(lastRow(h).items[2]!.drawn, true);
  assert.equal(lastRow(h).items[2]!.tier, 'S');
  assert.equal(h.clears.length, 0, '部分失败不得走整批 clear()');
  await h.controller.stop('test');
});

test('重试额度按稳定帧计（最多 3 次）用尽后留空但不锁死：下一轮刷新重新给额度并恢复', async () => {
  const h = createHarness({ trigger: 'pixel', identity: identityOf(AATROX, '亚托克斯'), builds: makeBuilds() });
  await h.start();
  const stream = h.capture();
  const base = synthFingerprint('base');
  const changed = synthFingerprint('changed');

  openPanel(h);
  stream.emitReport(
    report({
      cards: [recCard(0, 1001, '旧卡 S'), recCard(1, 1002, '旧卡 A'), recCard(2, 1001, '旧卡 S')],
      fingerprints: [base, base, base],
    }),
  );
  h.clock.now += 500;
  stream.emitFrame({ found: true, fingerprints: [base, base, base] });
  h.clock.now += 500;
  stream.emitFrame({ found: true, fingerprints: [changed, base, base] });
  h.clock.now += 500;
  stream.emitFrame({ found: true, fingerprints: [changed, base, base] });
  // 初次重认：认不出 → 该卡不画（其余卡不动）
  stream.emitReport(
    report({
      origin: 'reroll',
      refreshed: [0],
      cards: [recCard(0, null, null)],
      fingerprints: [changed, base, base],
      requestId: stream.recognizeRequestIds.at(-1),
    }),
  );
  assert.equal(h.pushes.at(-1)!.labels.length, 2);

  // 3 次稳定帧重试都失败：每次都是稳定帧（上一帧==本帧）→ 才发、才计数。
  for (let attempt = 1; attempt <= 3; attempt++) {
    const calls = stream.recognizeCalls.length;
    h.clock.now += 500;
    stream.emitFrame({ found: true, fingerprints: [changed, base, base] });
    assert.equal(stream.recognizeCalls.length, calls + 1, `第 ${attempt} 次稳定帧重试`);
    assert.deepEqual(stream.recognizeCalls.at(-1), [0]);
    stream.emitReport(
      report({
        origin: 'reroll',
        refreshed: [0],
        cards: [recCard(0, null, null)],
        fingerprints: [changed, base, base],
        requestId: stream.recognizeRequestIds.at(-1),
      }),
    );
    assert.equal(h.pushes.at(-1)!.labels.length, 2, '仍不画卡 1，也未误伤卡 2/3');
  }

  // 额度用尽后再来稳定帧：停在"不画"状态，不无限重试刷屏。
  const callsExhausted = stream.recognizeCalls.length;
  h.clock.now += 500;
  stream.emitFrame({ found: true, fingerprints: [changed, base, base] });
  assert.equal(stream.recognizeCalls.length, callsExhausted, '额度用尽后不再重发（不锁死）');

  // 下一轮刷新（changed → base）：第一帧还不稳，第二帧稳定 → 重新得到重认机会。
  h.clock.now += 500;
  stream.emitFrame({ found: true, fingerprints: [base, base, base] });
  assert.equal(stream.recognizeCalls.length, callsExhausted, '新变化的第一帧仍不算稳定');
  h.clock.now += 500;
  stream.emitFrame({ found: true, fingerprints: [base, base, base] });
  assert.equal(stream.recognizeCalls.length, callsExhausted + 1, '下一轮刷新重新获得重认机会');
  assert.deepEqual(stream.recognizeCalls.at(-1), [0]);
  stream.emitReport(
    report({
      origin: 'reroll',
      refreshed: [0],
      cards: [recCard(0, 1002, '新卡 A')],
      fingerprints: [base, base, base],
      requestId: stream.recognizeRequestIds.at(-1),
    }),
  );
  assert.equal(h.pushes.at(-1)!.labels.length, 3, '下一轮认出来 → 标签恢复');
  assert.equal(lastRow(h).items[0]!.tier, 'A');
  assert.equal(lastRow(h).items[0]!.name, '新卡 A');
  await h.controller.stop('test');
});

test('同形状幽灵（requestId）：幽灵 open(epoch1) 不抢新面板 open(epoch2)，旧报告 stale-panel、新报告照常画出标签', async () => {
  const h = createHarness({ trigger: 'pixel', identity: identityOf(AATROX, '亚托克斯'), builds: makeBuilds() });
  await h.start();
  const stream = h.capture();
  const base = synthFingerprint('base');

  // ── 面板 #1（epoch 1）开边沿：在案 open(r1)；命令被窗口销毁静默丢掉（永不回执）──
  openPanel(h);
  assert.equal(stream.recognizeCalls.length, 1);
  const r1 = stream.recognizeRequestIds[0];
  assert.equal(typeof r1, 'string');
  assert.ok(typeof r1 === 'string' && r1.length > 0, '开边沿识别命令必须带 requestId');
  assert.equal(h.controller.snapshot().labels.length, 0);

  // 面板 #1 关闭，再开面板 #2（epoch 2）→ 账本 = [open(r1, epoch1 幽灵), open(r2, epoch2)]
  closePanel(h);
  openPanel(h);
  assert.equal(stream.recognizeCalls.length, 2);
  assert.equal(stream.recognizeCalls[1], undefined, '面板 #2 开边沿仍是整批 open（同形状）');
  const r2 = stream.recognizeRequestIds[1];
  assert.equal(typeof r2, 'string');
  assert.ok(typeof r2 === 'string' && r2.length > 0);
  assert.notEqual(r2, r1, '每笔请求的关联号必须唯一（同形状 open 也要不同）');

  // 旧幽灵的迟到报告带旧号 r1 先回来：归旧幽灵 → stale-panel，只销掉自己，不推标签
  stream.emitReport(
    report({
      requestId: r1 as string,
      cards: [recCard(0, 1001, '旧幽灵 S'), recCard(1, 1002, '旧幽灵 A'), recCard(2, null, null)],
      fingerprints: [base, base, base],
    }),
  );
  let snap = h.controller.snapshot();
  assert.equal(snap.droppedRecognitions.length, 1);
  const stale = snap.droppedRecognitions[0]!;
  assert.equal(stale.reason, 'stale-panel');
  assert.equal(stale.requestEpoch, 1);
  assert.equal(stale.currentEpoch, 2);
  assert.equal(stale.origin, 'open');
  assert.equal(snap.labels.length, 0, 'stale-panel 报告不得写出 labelRow');

  // 新面板的合法 open 报告带新号 r2 回来：必须配到 open(r2, epoch2) 并被接受、画出标签
  const rowsBefore = snap.labels.length;
  const pushesBefore = h.pushes.length;
  stream.emitReport(
    report({
      requestId: r2 as string,
      cards: [recCard(0, 1002, '新面板 A'), recCard(1, 1001, '新面板 S'), recCard(2, null, null)],
      fingerprints: [base, base, base],
    }),
  );
  snap = h.controller.snapshot();
  assert.equal(snap.droppedRecognitions.length, 1, '新报告的 requestId 命中新请求，不得被旧幽灵吃掉');
  assert.equal(snap.labels.length, rowsBefore + 1);
  assert.equal(h.pushes.length, pushesBefore + 1);
  assert.equal(h.pushes.at(-1)!.active, true);
  assert.equal(h.pushes.at(-1)!.labels.length, 2);
  const row = snap.labels.at(-1)!;
  assert.equal(row.origin, 'open');
  assert.equal(row.items.length, 3);
  assertRowMatchesPush(h, row);

  // r2 已销账：同号重复回调 → unattributed（不会再次写标签）
  stream.emitReport(
    report({
      requestId: r2 as string,
      cards: [recCard(0, 1002, '重复回调 A'), recCard(1, 1001, '重复回调 S'), recCard(2, null, null)],
      fingerprints: [base, base, base],
    }),
  );
  snap = h.controller.snapshot();
  assert.equal(snap.droppedRecognitions.length, 2);
  assert.equal(snap.droppedRecognitions[1]!.reason, 'unattributed');
  assert.equal(snap.labels.length, rowsBefore + 1);

  // ── 第二组：旧幽灵自始至终不回执（命令被静默丢），新面板 open 报告直接到达 ──
  closePanel(h);
  openPanel(h); // 面板 #3（epoch 3）→ 在途 r3（幽灵，永不回执）
  const r3 = stream.recognizeRequestIds[2];
  assert.equal(typeof r3, 'string');
  closePanel(h);
  openPanel(h); // 面板 #4（epoch 4）→ 在途 r4；账本 = [open(r3, epoch3 幽灵), open(r4, epoch4)]
  const r4 = stream.recognizeRequestIds[3];
  assert.equal(typeof r4, 'string');
  assert.notEqual(r4, r3);
  const rowsBefore2 = h.controller.snapshot().labels.length;
  const pushesBefore2 = h.pushes.length;
  const droppedBefore2 = h.controller.snapshot().droppedRecognitions.length;
  stream.emitReport(
    report({
      requestId: r4 as string,
      cards: [recCard(0, 1001, '面板四 S'), recCard(1, 1002, '面板四 A'), recCard(2, null, null)],
      fingerprints: [base, base, base],
    }),
  );
  snap = h.controller.snapshot();
  assert.equal(
    snap.droppedRecognitions.length,
    droppedBefore2,
    '新面板的合法 open 报告不得被同形状旧幽灵吃掉',
  );
  assert.equal(snap.labels.length, rowsBefore2 + 1);
  assert.equal(h.pushes.length, pushesBefore2 + 1);
  assert.equal(h.pushes.at(-1)!.labels.length, 2, '新面板两张可画的卡都应出现');
  assertRowMatchesPush(h, snap.labels.at(-1)!);
  await h.controller.stop('test');
  assert.equal(stream.stopped, true);
});

/* ------------------------------------------------------------------ */
/* 5) 零取帧纪律：常驻 api 模式启动不产生任何帧请求/识别                  */
/* ------------------------------------------------------------------ */

test('零取帧纪律：api 模式启动只等“门控已就绪”，不递帧、不发识别、不下发采样间隔', async () => {
  type PlayerState = Awaited<ReturnType<AugmentLiveData['getPlayerState']>>;
  let apiCalls = 0;
  const liveData: AugmentLiveData = {
    async getPlayerState() {
      apiCalls++;
      // 对局进行中、未死亡、等级未达标 → 状态机保持 capture=false
      return { gameTime: 300, level: 3, isDead: false, respawnTimer: 0 } as unknown as PlayerState;
    },
    async getChampionNames() {
      return null;
    },
    get lastError() {
      return null;
    },
  } as unknown as AugmentLiveData;

  const h = createHarness({
    trigger: 'api',
    identity: identityOf(AATROX, '亚托克斯'),
    builds: makeBuilds(),
    liveData: () => liveData,
  });
  const realSetTimeout = globalThis.setTimeout;
  const timers: Array<() => void> = [];
  let fakeTimerId = 700_000;
  (globalThis as unknown as { setTimeout: typeof setTimeout }).setTimeout = ((fn: () => void) => {
    timers.push(fn);
    fakeTimerId += 1;
    return fakeTimerId;
  }) as unknown as typeof setTimeout;
  try {
    await h.start();
    const stream = h.capture();
    assert.equal(stream.stopped, false);
    assert.equal(stream.recognizeCalls.length, 0, 'api 常态不发识别');
    assert.deepEqual(stream.cadences, [], 'api 常态一帧不取：不下发任何采样间隔');
    assert.equal(h.readings.length, 0, 'api 常态不应有门控帧读数');
    assert.equal(h.pushes.length, 0);

    for (let i = 0; i < 3; i++) {
      const next = timers.shift();
      assert.ok(next);
      next();
      await new Promise((resolve) => realSetTimeout(resolve, 0));
    }
    // 启动时首轮 poll + 3 次定时器推进 = 4 次 2999 采样；全程仍未向流要过一帧。
    assert.equal(apiCalls, 4);
    const snap = h.controller.snapshot();
    assert.equal(snap.trigger.mode, 'api');
    assert.equal(snap.trigger.apiFallback, false);
    assert.equal(snap.counts.foundFrames, 0);
    assert.equal(snap.labels.length, 0);
    assert.deepEqual(stream.cadences, [], '对局中未触发窗口时仍是一帧不取');
    assert.equal(stream.recognizeCalls.length, 0);
  } finally {
    (globalThis as unknown as { setTimeout: typeof setTimeout }).setTimeout = realSetTimeout;
    await h.controller.stop('test');
  }
});

/* ------------------------------------------------------------------ */
/* 6) 属性锻造器：中性徽标（不是海克斯，不查档位/选取率）                */
/* ------------------------------------------------------------------ */

test('属性锻造器：中性徽标与海克斯同排不串；纯锻造器面板不建 rowBand、不给档位/选取率', async () => {
  const h = createHarness({ trigger: 'pixel', identity: identityOf(AATROX, '亚托克斯'), builds: makeBuilds() });
  await h.start();
  const stream = h.capture();
  const anvil = (i: number, name: string): RecognizedCard => ({
    ...recCard(i, null, name),
    kind: 'stat-anvil',
    score: -1.2,
    margin: 5,
  });

  // ── 混合面板：S 档海克斯 + 锻造器 + 认不准 ──
  openPanel(h);
  stream.emitReport(
    report({
      cards: [recCard(0, 1001, 'S 档测试卡'), anvil(1, '迅捷碎片'), recCard(2, null, null)],
    }),
  );
  const row = lastRow(h);
  const s = itemByIndex(row, 1);
  const a = itemByIndex(row, 2);
  const u = itemByIndex(row, 3);
  assert.equal(s.drawn, true);
  assert.deepEqual(
    { drawn: a.drawn, reason: a.withholdReason, tier: a.tier, pickRate: a.pickRate, id: a.augmentId, name: a.name },
    { drawn: true, reason: null, tier: null, pickRate: null, id: null, name: '迅捷碎片' },
  );
  assert.equal(a.screen?.style, 'stat-anvil');
  assert.equal(a.screen?.text, '属性锻造器');
  assert.equal(a.screen?.subText, '非海克斯');
  assert.equal(u.drawn, false);
  assert.equal(u.withholdReason, 'card-unrecognized');
  assert.equal(u.screen, null);
  assert.equal(row.rowBand?.lockedCards, 1, '整行基准只计 1 张有档位的海克斯');

  const push = h.pushes.at(-1)!;
  assert.deepEqual(push.labels.map((l) => l.style), ['tier', 'stat-anvil']);
  assert.equal(push.diag, '海克斯强度 1 个，属性锻造器 1 个：卡1=S 卡2=属性锻造器 卡3=-');
  const neutral = push.labels[1]!;
  assert.equal(neutral.text, '属性锻造器');
  assert.equal(neutral.sub, '非海克斯');
  assert.equal(neutral.hasData, false);
  assert.equal(neutral.color, '#8b96ad');
  assert.equal(neutral.tipTitle, '属性锻造器 · 非海克斯');
  assert.ok(neutral.tip?.some((l) => l.includes('无官方强度/选取率数据')));
  assert.ok(!/[%％]/.test(`${neutral.text}${neutral.sub}${neutral.tip?.join('') ?? ''}`));
  assert.equal(neutral.style, 'stat-anvil');
  assert.equal('tier' in neutral, false);
  assert.equal('augmentId' in neutral, false);
  assertRowMatchesPush(h, row);
  assert.ok(h.logs.some((l) => l.includes('中性标签：卡2 → 属性锻造器')));
  assert.ok(!h.logs.some((l) => l.includes('不画（认不准）') && l.includes('卡2')));

  // ── 纯属性锻造器面板：三张都画中性徽标，不建海克斯 rowBand ──
  const logsBeforeSecondPanel = h.logs.length;
  closePanel(h);
  openPanel(h);
  stream.emitReport(
    report({
      cards: [anvil(0, '迅捷碎片'), anvil(1, '穿甲碎片'), anvil(2, '护甲碎片')],
    }),
  );
  const row2 = lastRow(h);
  assert.deepEqual(row2.items.map((i) => i.drawn), [true, true, true]);
  assert.ok(
    row2.items.every(
      (i) => i.withholdReason === null && i.tier === null && i.pickRate === null && i.augmentId === null,
    ),
  );
  assert.ok(row2.items.every((i) => i.screen?.style === 'stat-anvil' && i.screen.subText === '非海克斯'));
  assert.equal(row2.rowBand, null, '属性锻造器不参与海克斯整行对齐/基准锁');
  const push2 = h.pushes.at(-1)!;
  assert.equal(push2.labels.length, 3);
  assert.ok(push2.labels.every((l) => l.text === '属性锻造器' && l.sub === '非海克斯'));
  assert.equal(push2.diag, '海克斯强度 0 个，属性锻造器 3 个：卡1=属性锻造器 卡2=属性锻造器 卡3=属性锻造器');
  assert.ok(!h.logs.slice(logsBeforeSecondPanel).some((l) => l.includes('不画（认不准）')));
  assertRowMatchesPush(h, row2);

  await h.controller.stop('test');
});

/* ------------------------------------------------------------------ */
/* 7) 跨局重置：上一局的英雄 / 强度表不得带进下一局                      */
/* ------------------------------------------------------------------ */

/** 让挂起的身份解析 / start() 续体跑完（微任务 + 一次 macrotask）。 */
const flushAsync = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

test('跨局重置：第二局先清空旧表 → 无身份时不沿用旧档位 → 新英雄解析后按新表画档', async () => {
  let nextIdentity: ChampionIdentity = identityOf(AATROX, '亚托克斯');
  const h = createHarness({
    trigger: 'pixel',
    identity: identityOf(0, ''),
    resolveIdentity: async () => nextIdentity,
    builds: makeTwoHeroBuilds(),
  });

  // ── 第一局：亚托克斯的 S / A 档正常画出 ──────────────────────────────
  await h.start();
  const stream = h.capture();
  openPanel(h);
  stream.emitReport(
    report({
      cards: [
        recCard(0, 1001, 'S 档测试卡'),
        recCard(1, 1002, 'A 档测试卡'),
        recCard(2, null, null),
      ],
    }),
  );
  {
    const row = lastRow(h);
    assert.equal(itemByIndex(row, 1).tier, 'S');
    assert.equal(itemByIndex(row, 1).drawn, true);
    assert.equal(itemByIndex(row, 2).tier, 'A');
    assert.equal(row.championId, AATROX);
  }
  closePanel(h);
  assert.equal(await h.controller.stop('第一局结束'), true);

  // ── 第二局：同一个控制器实例 start()；此刻还没认出本局英雄 ─────────────
  nextIdentity = identityOf(0, '');
  await h.start();
  {
    const ch = h.controller.snapshot().champion;
    assert.equal(ch.championId, 0, '第二局开始后不得残留上一局的 championId');
    assert.equal(ch.tierCount, 0, '第二局开始后不得残留上一局的强度表');
    assert.equal(ch.pickRateCount, 0, '第二局开始后不得残留上一局的选取率表');
  }

  // 没认出本局英雄：上一局亚托克斯的 S / A 绝不能挂到这一局的卡上 → 宁可不画
  const stream2 = h.capture();
  openPanel(h);
  stream2.emitReport(
    report({ cards: [recCard(0, 1001, 'S 档测试卡'), recCard(1, 1002, 'A 档测试卡')] }),
  );
  {
    const row = lastRow(h);
    assert.equal(itemByIndex(row, 1).withholdReason, 'champion-unknown', '没认出英雄时不能沿用上一局档位');
    assert.equal(itemByIndex(row, 2).withholdReason, 'champion-unknown', '没认出英雄时不能沿用上一局档位');
    assert.equal(itemByIndex(row, 1).tier, null);
    assert.equal(itemByIndex(row, 2).tier, null);
    assert.equal(h.pushes.at(-1)!.active, false);
    assert.deepEqual(h.pushes.at(-1)!.labels, []);
    assert.ok(row.items.every((i) => i.screen === null));
    assertRowMatchesPush(h, row);
  }

  // ── 新局英雄解析出来了（盖伦）→ 按盖伦的新表画，不再用亚托克斯的表 ──────
  nextIdentity = identityOf(GAREN, '盖伦');
  closePanel(h);
  openPanel(h); // 开边沿重试认英雄（真实入口：refreshTierTable(this.live)）
  await flushAsync();
  {
    const ch = h.controller.snapshot().champion;
    assert.equal(ch.championId, GAREN);
    assert.equal(ch.name, '盖伦');
    assert.equal(ch.tierCount, 2, '应换成盖伦的强度表');
    assert.equal(ch.pickRateCount, 2);
  }
  stream2.emitReport(
    report({ cards: [recCard(0, 1001, 'S 档测试卡'), recCard(1, 1002, 'A 档测试卡')] }),
  );
  {
    const row = lastRow(h);
    assert.deepEqual(
      { drawn: itemByIndex(row, 1).drawn, tier: itemByIndex(row, 1).tier, pickRate: itemByIndex(row, 1).pickRate },
      { drawn: true, tier: 'B', pickRate: 0.05 },
    );
    assert.deepEqual(
      { drawn: itemByIndex(row, 2).drawn, tier: itemByIndex(row, 2).tier, pickRate: itemByIndex(row, 2).pickRate },
      { drawn: true, tier: 'C', pickRate: 0.03 },
    );
    assert.equal(row.championId, GAREN);
    assert.equal(h.pushes.at(-1)!.labels.length, 2);
    assertRowMatchesPush(h, row);
  }
  await h.controller.stop('test');
});

test('迟到的上一局身份解析不得写进新一局（stop→start 令牌复用时的代次保护）', async () => {
  const pending: Array<(id: ChampionIdentity) => void> = [];
  const h = createHarness({
    trigger: 'pixel',
    identity: identityOf(0, ''),
    resolveIdentity: () =>
      new Promise<ChampionIdentity>((resolve) => {
        pending.push(resolve);
      }),
    builds: makeTwoHeroBuilds(),
  });

  // 第一局启动：卡在"认英雄"这一步（解析 Promise 未决）
  const start1 = h.controller.start(1);
  await flushAsync();
  assert.equal(pending.length, 1, '第一局 start() 应在等认英雄');

  // 第一局作废（对局切换），第二局立刻开始 —— 令牌 2，新的解析挂起
  assert.equal(h.controller.stop('第一局结束', { token: 1 }), true);
  const start2 = h.controller.start(2);
  await flushAsync();
  assert.equal(pending.length, 2, '第二局 start() 应发起新的认英雄');

  // 第一局的旧解析此时才回来（亚托克斯）→ 绝不能被当成新局英雄
  pending[0]!(identityOf(AATROX, '亚托克斯'));
  await start1;
  await flushAsync();
  {
    const snap = h.controller.snapshot();
    assert.equal(snap.champion.championId, 0, '上一局迟到的身份不得写进新一局');
    assert.equal(snap.champion.tierCount, 0, '上一局迟到的强度表不得写进新一局');
    assert.equal(snap.running, true, '第二局仍应在跑');
  }

  // 第二局解析为新英雄 → 正常生效
  pending[1]!(identityOf(GAREN, '盖伦'));
  await start2;
  {
    const ch = h.controller.snapshot().champion;
    assert.equal(ch.championId, GAREN);
    assert.equal(ch.name, '盖伦');
    assert.equal(ch.tierCount, 2);
  }
  await h.controller.stop('test', { token: 2 });
});

test('第二局身份解析晚于识别报告：解析为新英雄后按新表重绘（不再停在 champion-unknown）', async () => {
  let nextIdentity: ChampionIdentity = identityOf(AATROX, '亚托克斯');
  const h = createHarness({
    trigger: 'pixel',
    identity: identityOf(0, ''),
    resolveIdentity: async () => nextIdentity,
    builds: makeTwoHeroBuilds(),
  });
  await h.start();
  assert.equal(h.controller.snapshot().champion.championId, AATROX);
  closePanel(h);
  await h.controller.stop('第一局结束');

  // 第二局：start() 时还没认出英雄
  nextIdentity = identityOf(0, '');
  await h.start();
  const stream = h.capture();

  // 面板打开 → 开边沿重试认英雄（此刻已能认出盖伦）；识别报告先到一步
  nextIdentity = identityOf(GAREN, '盖伦');
  openPanel(h);
  stream.emitReport(
    report({
      cards: [
        recCard(0, 1001, 'S 档测试卡'),
        recCard(1, 1002, 'A 档测试卡'),
        recCard(2, null, null),
      ],
    }),
  );
  {
    const row = lastRow(h);
    assert.equal(itemByIndex(row, 1).withholdReason, 'champion-unknown', '报告先到时先按无身份 withhold');
    assert.equal(h.pushes.at(-1)!.active, false);
    assert.deepEqual(h.pushes.at(-1)!.labels, []);
  }

  await flushAsync(); // 身份解析落地 → 用新表重绘当前这批卡
  {
    const ch = h.controller.snapshot().champion;
    assert.equal(ch.championId, GAREN);
    const row = lastRow(h);
    assert.deepEqual(
      { drawn: itemByIndex(row, 1).drawn, tier: itemByIndex(row, 1).tier, pickRate: itemByIndex(row, 1).pickRate },
      { drawn: true, tier: 'B', pickRate: 0.05 },
    );
    assert.deepEqual(
      { drawn: itemByIndex(row, 2).drawn, tier: itemByIndex(row, 2).tier, pickRate: itemByIndex(row, 2).pickRate },
      { drawn: true, tier: 'C', pickRate: 0.03 },
    );
    assert.equal(itemByIndex(row, 3).withholdReason, 'card-unrecognized');
    assert.equal(row.championId, GAREN);
    assert.equal(h.pushes.at(-1)!.active, true);
    assert.equal(h.pushes.at(-1)!.labels.length, 2);
    assertRowMatchesPush(h, row);
    assert.ok(h.logs.some((l) => l.includes('本局英雄 盖伦')));
  }
  await h.controller.stop('test');
});
