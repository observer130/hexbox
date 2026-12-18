/**
 * 本地诊断摘要测试：白名单过滤、脱敏兜底、上限与截断、缺失/损坏、确定性。
 *
 * 所有输入都是本文件里的合成数据（不读 debug/ 下的真实会话，不访问网络），
 * 因此测试不依赖被 gitignore 的录制产物。
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  DIAGNOSTIC_ARCHES,
  DIAGNOSTIC_COUNTER_KEYS,
  DIAGNOSTIC_DEFAULTS,
  DIAGNOSTIC_FEATURE_KEYS,
  DIAGNOSTIC_LOG_EVENT_KEYS,
  DIAGNOSTIC_PHASES,
  DIAGNOSTIC_PLATFORMS,
  DIAGNOSTIC_TIMING_KEYS,
  DIAGNOSTIC_TRUNCATED_MARKER,
  MAX_TIMING_SAMPLES,
  buildLocalDiagnostic,
  formatLocalDiagnostic,
  redactSensitiveText,
  type LocalDiagnosticInput,
  type LocalDiagnosticSummary,
  type LocalDiagnosticTimingSummary,
} from './local-diagnostic.ts';

function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}

function serialize(summary: LocalDiagnosticSummary): string {
  return formatLocalDiagnostic(summary);
}

function assertNoLeak(summary: LocalDiagnosticSummary, secrets: readonly string[]): void {
  const text = serialize(summary);
  for (const secret of secrets) {
    assert.equal(text.includes(secret), false, `摘要泄漏了敏感片段：${secret}`);
  }
}

/** 所有动态段（counters / timings / features / log.events）的总键数。 */
function entryCount(summary: LocalDiagnosticSummary): number {
  return (
    Object.keys(summary.counters).length +
    Object.keys(summary.timings).length +
    Object.keys(summary.features).length +
    Object.keys(summary.log.events).length
  );
}

/** 测试自用的“完整合成输入”（不含任何真实对局数据）。 */
function richInput(overrides: Partial<LocalDiagnosticInput> = {}): LocalDiagnosticInput {
  const counters: Record<string, number> = {};
  DIAGNOSTIC_COUNTER_KEYS.forEach((key, index) => {
    counters[key] = (index + 1) * 10;
  });
  const timings: Record<string, number[]> = {};
  DIAGNOSTIC_TIMING_KEYS.forEach((key, index) => {
    timings[key] = [index + 1, index + 2, index + 3, index + 4];
  });
  const features: Record<string, boolean> = {};
  DIAGNOSTIC_FEATURE_KEYS.forEach((key, index) => {
    features[key] = index % 2 === 0;
  });
  return {
    version: '1.2.3',
    platform: 'win32',
    arch: 'x64',
    generatedAt: '2026-12-18T14:00:00Z',
    status: {
      phase: 'InProgress',
      panel: 'open',
      capture: 'stream',
      trigger: 'api',
      running: true,
      reasonCode: 'identity-missing',
    },
    counters: counters as LocalDiagnosticInput['counters'],
    timings: timings as LocalDiagnosticInput['timings'],
    features: features as LocalDiagnosticInput['features'],
    logText: [
      '[augment] ▶ 面板出现 #1 @1.0s',
      '[augment] ◀ 面板消失 #1 @2.0s',
      '[augment] 🔌 开截屏：死亡',
      '[augment] 🔌 关截屏：窗口超时',
      '[augment] 未能确定本局英雄（reason）→ 不画标签',
      '[augment] 查不到强度：卡1',
      '[hexbox] ⚠ 注意',
      '[vision] ❌ 失败',
      '[ocr] 就绪',
      '[overlay-canvas] 画了 3 个标签',
      '[worker] 启动',
      '无标签行',
    ].join('\n'),
    ...overrides,
  };
}

/** 是否含落单代理项（UTF-16 surrogate）。 */
function hasLoneSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (next === undefined || next < 0xdc00 || next > 0xdfff) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

/* ------------------------------------------------------------------ */
/* 1. 空输入 / 结构 / 确定性                                             */
/* ------------------------------------------------------------------ */

test('空输入：固定字段全部 unknown，可选段为空，无截断，序列化确定', () => {
  const a = buildLocalDiagnostic();
  const b = buildLocalDiagnostic({});
  assert.equal(a.schema, 'hexbox.local-diagnostic');
  assert.equal(a.schemaVersion, 1);
  assert.equal(a.generatedAt, 'unknown');
  assert.deepEqual(a.app, { version: 'unknown', platform: 'unknown', arch: 'unknown' });
  assert.deepEqual(a.status, {
    phase: 'unknown',
    panel: 'unknown',
    capture: 'unknown',
    trigger: 'unknown',
    running: 'unknown',
    reasonCode: 'unknown',
  });
  assert.deepEqual(a.counters, {});
  assert.deepEqual(a.timings, {});
  assert.deepEqual(a.features, {});
  assert.deepEqual(a.log, { state: 'not-provided', lines: 'unknown', events: {} });
  assert.deepEqual(a.sources, { report: 'not-provided', log: 'not-provided' });
  assert.deepEqual(a.limits, DIAGNOSTIC_DEFAULTS);
  assert.equal(a.truncated, false);
  assert.deepEqual(a.truncation, {
    entries: false,
    fieldLength: false,
    outputBytes: false,
    logLines: false,
    timingSamples: false,
  });
  assert.deepEqual(b, a);

  const text = serialize(a);
  assert.ok(text.endsWith('\n'));
  assert.deepEqual(JSON.parse(text), a);
  assert.equal(serialize(buildLocalDiagnostic()), text);
});

test('注入时间：合法 ISO-8601 保留；缺失/非法/夹带敏感文本 → unknown 且不泄漏', () => {
  assert.equal(
    buildLocalDiagnostic({ generatedAt: '2026-12-18T14:22:33Z' }).generatedAt,
    '2026-12-18T14:22:33Z',
  );
  assert.equal(
    buildLocalDiagnostic({ generatedAt: ' 2026-12-18T14:22:33.123+08:00 ' }).generatedAt,
    '2026-12-18T14:22:33.123+08:00',
  );
  for (const bad of [
    '',
    'now',
    '2026-12-18 14:22:33',
    '2026-02-31T00:00:00Z',
    '2026-13-01T00:00:00Z',
    '2026-12-18T24:00:00Z',
    '2026-12-18T14:00:00+99:00',
    '2026-12-18T14:00:00Z C:\\Users\\alice\\secret',
    'Bearer abcdef123456',
  ]) {
    const summary = buildLocalDiagnostic({ generatedAt: bad });
    assert.equal(summary.generatedAt, 'unknown', bad);
    assertNoLeak(summary, ['alice', 'secret', 'Bearer']);
  }
  // 不注入时间就不写时间（也证明没有读系统时钟）：两次调用完全一致。
  assert.equal(buildLocalDiagnostic({ version: '1.0.0' }).generatedAt, 'unknown');
});

test('确定性：输入对象键序不同也得到逐字节相同的摘要', () => {
  // 条目预算放宽到 64，避免默认 32 的条目上限先截掉日志尾部，干扰本测试的完整键序断言。
  const base = richInput({ limits: { maxEntries: 64 } });
  const reversedCounters = Object.fromEntries(
    Object.entries(base.counters as Record<string, number>).reverse(),
  );
  const reversedTimings = Object.fromEntries(
    Object.entries(base.timings as Record<string, number[]>).reverse(),
  );
  const reversedFeatures = Object.fromEntries(
    Object.entries(base.features as Record<string, boolean>).reverse(),
  );
  const shuffled: LocalDiagnosticInput = {
    ...base,
    status: {
      reasonCode: 'identity-missing',
      running: true,
      trigger: 'api',
      capture: 'stream',
      panel: 'open',
      phase: 'InProgress',
    },
    counters: reversedCounters as LocalDiagnosticInput['counters'],
    timings: reversedTimings as LocalDiagnosticInput['timings'],
    features: reversedFeatures as LocalDiagnosticInput['features'],
  };
  const first = buildLocalDiagnostic(base);
  const second = buildLocalDiagnostic(base);
  const third = buildLocalDiagnostic(shuffled);
  const text = serialize(first);
  assert.equal(serialize(second), text);
  assert.equal(serialize(third), text);
  assert.deepEqual(third, first);
  assert.deepEqual(Object.keys(first.counters), [...DIAGNOSTIC_COUNTER_KEYS]);
  assert.deepEqual(Object.keys(first.timings), [...DIAGNOSTIC_TIMING_KEYS]);
  assert.deepEqual(Object.keys(first.features), [...DIAGNOSTIC_FEATURE_KEYS]);
  assert.deepEqual(Object.keys(first.log.events), [...DIAGNOSTIC_LOG_EVENT_KEYS]);
});

/* ------------------------------------------------------------------ */
/* 2. 枚举 / 报告白名单                                                  */
/* ------------------------------------------------------------------ */

test('枚举白名单：平台/架构/阶段只接受已知值，其余 → unknown（不回显原文）', () => {
  for (const platform of DIAGNOSTIC_PLATFORMS) {
    assert.equal(buildLocalDiagnostic({ platform }).app.platform, platform);
  }
  for (const arch of DIAGNOSTIC_ARCHES) {
    assert.equal(buildLocalDiagnostic({ arch }).app.arch, arch);
  }
  for (const phase of DIAGNOSTIC_PHASES) {
    assert.equal(buildLocalDiagnostic({ status: { phase } }).status.phase, phase);
  }
  const bad = buildLocalDiagnostic({
    platform: 'Windows 11 C:\\Users\\alice',
    arch: 'arm64; rm -rf /',
    status: {
      phase: 'ChampionSecretName',
      panel: 'Bearer sk-abc12345',
      capture: '/home/alice/x',
      trigger: 'not-a-mode',
      running: 'true' as unknown as boolean,
    },
  });
  assert.deepEqual(bad.app, { version: 'unknown', platform: 'unknown', arch: 'unknown' });
  assert.deepEqual(bad.status, {
    phase: 'unknown',
    panel: 'unknown',
    capture: 'unknown',
    trigger: 'unknown',
    running: 'unknown',
    reasonCode: 'unknown',
  });
  assertNoLeak(bad, ['alice', 'ChampionSecretName', 'sk-abc12345', 'not-a-mode', 'rm -rf']);
});

test('report 白名单抽取：只映射计数/耗时/状态；私有字段（英雄/玩家/路径/帧/凭据）不出现', () => {
  const secretChampion = '秘密英雄阿狸';
  const secretPlayer = 'PlayerName#98765';
  const secretPath = 'C:\\Users\\alice\\AppData\\Local\\Riot Games\\lockfile';
  const secretToken = 'sk-proj-SECRETTOKEN1234567890abcdef';
  const secretGithub = 'ghp_SECRETSECRETSECRET1234567890';
  const secretWindow = 'League of Legends (TM) Client - alice';

  const report = {
    running: true,
    captureState: 'stream',
    triggerMode: 'api',
    panelState: 'open',
    samples: 40,
    counts: {
      foundFrames: 12,
      droppedStaleFrames: 1,
      openEdges: 2,
      closeEdges: 1,
      openStateFrames: 9,
      secretMetric: 777,
    },
    trigger: {
      mode: 'api',
      pollMs: 1000,
      samples: 33,
      lastApiError: `connect ECONNREFUSED ${secretPath}`,
      pendingAtEnd: [7, 11, 15],
      raw: secretToken,
    },
    timings: {
      grabMs: [10, 20, 30, 40],
      detectMs: [5, 15],
      roundMs: [50],
      sincePrevMs: [],
    },
    recognized: [
      { champion: secretChampion, name: '阿狸', skin: 1 },
      { champion: 'x' },
    ],
    labels: [{ text: secretPlayer }, { text: 'b' }, { text: 'c' }],
    reroll: { pollMs: 400, detected: 3, events: [{ note: secretWindow }] },
    closeConfirm: { recheckMs: 3000, cancelled: 1, pendingAtMs: null },
    champion: {
      championId: 103,
      name: secretChampion,
      alias: 'Ahri',
      matchedBy: `lcu ${secretPath}`,
      playerName: secretPlayer,
      puuid: 'puuid-secret-123',
    },
    preset: { name: secretPlayer, size: 'large' },
    geometry: {
      display: { label: 'DISPLAY-\\\\.\\DISPLAY1', bounds: secretWindow },
      windowPhysical: { x: 1, y: 2, width: 1600, height: 900 },
    },
    apiLog: [{ champion: secretChampion, raw: secretWindow, token: secretToken }],
    playerName: secretPlayer,
    windowTitle: secretWindow,
    authorization: `Bearer ${secretToken}`,
    note: `see ${secretPath}`,
    frames: [`data:image/png;base64,${'A'.repeat(64)}`],
  };

  const summary = buildLocalDiagnostic({ report });
  assert.deepEqual(summary.sources, { report: 'parsed', log: 'not-provided' });
  assert.deepEqual(summary.status, {
    phase: 'unknown',
    panel: 'open',
    capture: 'stream',
    trigger: 'api',
    running: true,
    reasonCode: 'unknown',
  });
  assert.deepEqual(summary.counters, {
    samples: 40,
    triggerSamples: 33,
    foundFrames: 12,
    droppedStaleFrames: 1,
    openEdges: 2,
    closeEdges: 1,
    openStateFrames: 9,
    recognized: 2,
    labels: 3,
    rerollDetected: 3,
    closeConfirmCancelled: 1,
  });
  assert.deepEqual(summary.timings, {
    grabMs: { count: 4, p50Ms: 20, p95Ms: 40, maxMs: 40 },
    detectMs: { count: 2, p50Ms: 5, p95Ms: 15, maxMs: 15 },
    roundMs: { count: 1, p50Ms: 50, p95Ms: 50, maxMs: 50 },
    sincePrevMs: 'unknown',
  });
  assert.deepEqual(summary.features, {});
  assert.equal(summary.truncated, false);

  const parsed = JSON.parse(serialize(summary)) as Record<string, unknown>;
  assert.deepEqual(Object.keys(parsed).sort(), [
    'app',
    'counters',
    'features',
    'generatedAt',
    'limits',
    'log',
    'schema',
    'schemaVersion',
    'sources',
    'status',
    'timings',
    'truncated',
    'truncation',
  ]);
  assertNoLeak(summary, [
    secretChampion,
    secretPlayer,
    secretPath,
    secretToken,
    secretGithub,
    secretWindow,
    'puuid-secret',
    'alice',
    'DISPLAY-',
    '阿狸',
    'Ahri',
    'championId',
    'lastApiError',
    'pendingAtEnd',
    'pollMs',
    'windowTitle',
    'data:image',
    'secretMetric',
    '777',
  ]);
});

test('显式字段覆盖 report；先脱敏/校验再入库；显式 null 覆盖为 unknown；非白名单键忽略', () => {
  const input = {
    report: {
      samples: 1,
      captureState: 'stream',
      triggerMode: 'api',
      panelState: 'open',
      running: false,
      counts: { foundFrames: 3 },
      trigger: { samples: 2 },
      timings: { detectMs: [1, 2, 3] },
    },
    status: {
      phase: 'InProgress',
      panel: 'closed',
      trigger: 'pixel',
      running: true,
      reasonCode: 'capture-unavailable',
      windowTitle: 'SHOULD_NOT_LEAK_TITLE',
    },
    counters: { samples: 99, foundFrames: 77, labels: 5, championId: 103, name: 'SHOULD_NOT_LEAK_NAME' },
    timings: { detectMs: 42, secretTiming: [1, 2] },
    features: { neuralOcr: true, forensics: 'off', bogusFeature: 'on', player: 'SHOULD_NOT_LEAK_PLAYER' },
  } as unknown as LocalDiagnosticInput;

  const s = buildLocalDiagnostic(input);
  assert.deepEqual(s.status, {
    phase: 'InProgress',
    panel: 'closed',
    capture: 'stream',
    trigger: 'pixel',
    running: true,
    reasonCode: 'capture-unavailable',
  });
  assert.deepEqual(s.counters, {
    samples: 99,
    triggerSamples: 2,
    foundFrames: 77,
    labels: 5,
  });
  assert.deepEqual(s.timings, {
    detectMs: { count: 1, p50Ms: 42, p95Ms: 42, maxMs: 42 },
  });
  assert.deepEqual(s.features, { neuralOcr: true, forensics: false });
  assertNoLeak(s, [
    'SHOULD_NOT_LEAK_TITLE',
    'SHOULD_NOT_LEAK_NAME',
    'SHOULD_NOT_LEAK_PLAYER',
    'championId',
    'secretTiming',
    'bogusFeature',
    'windowTitle',
  ]);

  const overridden = buildLocalDiagnostic({
    report: { captureState: 'stream', running: true, triggerMode: 'api', samples: 5, panelState: 'open' },
    status: { running: null, trigger: null },
    counters: { samples: null, openEdges: null },
    timings: { detectMs: null },
    features: { neuralOcr: null },
  });
  assert.equal(overridden.status.running, 'unknown');
  assert.equal(overridden.status.trigger, 'unknown');
  assert.equal(overridden.status.capture, 'stream');
  assert.equal(overridden.status.panel, 'open');
  assert.equal(overridden.counters.samples, 'unknown');
  assert.equal(overridden.counters.openEdges, 'unknown');
  assert.equal(overridden.counters.triggerSamples, undefined);
  assert.equal(overridden.timings.detectMs, 'unknown');
  assert.equal(overridden.features.neuralOcr, 'unknown');
  assert.equal(overridden.truncated, false);
});

test('功能开关：布尔与 on/off/true/false/1/0 归一；其他值 → unknown；未提供不出现', () => {
  const s = buildLocalDiagnostic({
    features: {
      neuralOcr: true,
      augmentChain: 'on',
      labels: 'TRUE',
      recording: ' 0 ',
      dataCheck: 'off',
      forensics: 'maybe',
      apiTrigger: null,
    },
  });
  assert.deepEqual(s.features, {
    neuralOcr: true,
    augmentChain: true,
    labels: true,
    recording: false,
    dataCheck: false,
    forensics: 'unknown',
    apiTrigger: 'unknown',
  });
  assert.deepEqual(buildLocalDiagnostic({ features: { neuralOcr: '1', recording: 2 as unknown as string } }).features, {
    neuralOcr: true,
    recording: 'unknown',
  });
  assert.deepEqual(buildLocalDiagnostic({ features: { bogus: true } as unknown as LocalDiagnosticInput['features'] }).features, {});
});

/* ------------------------------------------------------------------ */
/* 3. 脱敏（白名单自由文本里的凭据 / 路径兜底）                            */
/* ------------------------------------------------------------------ */

test('脱敏兜底：version 中混入绝对路径、Bearer、token/key/secret、sk-/ghp_/JWT 均不外泄', () => {
  const cases: ReadonlyArray<{ readonly input: string; readonly absent: readonly string[]; readonly marker: string }> = [
    {
      input: '0.4.1 C:\\Users\\alice\\secret\\report.txt',
      absent: ['alice', 'Users', 'secret\\report'],
      marker: '[redacted-path]',
    },
    { input: '0.4.1 /home/alice/.config/hexbox', absent: ['alice', '.config'], marker: '[redacted-path]' },
    {
      input: 'build \\\\fileserver\\share\\users\\alice',
      absent: ['fileserver', 'share', 'alice'],
      marker: '[redacted-path]',
    },
    {
      input: 'log %LOCALAPPDATA%\\hexbox\\logs\\overlay.log',
      absent: ['LOCALAPPDATA', 'overlay.log'],
      marker: '[redacted-path]',
    },
    { input: 'home ~/alice/notes.txt', absent: ['alice', 'notes.txt'], marker: '[redacted-path]' },
    {
      input: 'Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJhbGljZSJ9.c2lnbmF0dXJl',
      absent: ['eyJhbGci', 'c2lnbmF0dXJl'],
      marker: '[redacted]',
    },
    { input: 'token=topsecret123', absent: ['topsecret123'], marker: 'token=[redacted]' },
    { input: 'api_key: "abc def ghi"', absent: ['abc', 'def', 'ghi'], marker: '[redacted]' },
    { input: 'password=hunter2', absent: ['hunter2'], marker: '[redacted]' },
    { input: 'HEXBOX_GITHUB_TOKEN=opaquevalue', absent: ['opaquevalue'], marker: '[redacted]' },
    { input: 'sk-live-1234567890abcdef', absent: ['1234567890abcdef'], marker: '[redacted]' },
    {
      input: 'ghp_abcdefghijklmnopqrstuvwxyz0123456789',
      absent: ['abcdefghijklmnopqrstuvwxyz0123456789'],
      marker: '[redacted]',
    },
    {
      input: 'https://alice:secret@example.com/private/report?token=xyz',
      absent: ['alice', 'secret', 'private', 'token='],
      marker: '[redacted-url]',
    },
    {
      input: 'authorization: Basic dXNlcjpwYXNz',
      absent: ['dXNlcjpwYXNz'],
      marker: '[redacted]',
    },
  ];

  for (const item of cases) {
    const summary = buildLocalDiagnostic({ version: item.input });
    assert.ok(summary.app.version.includes(item.marker), `${item.input} → ${summary.app.version}`);
    assertNoLeak(summary, item.absent);
  }

  // 正常版本号不受影响；控制字符/换行被压成单行。
  assert.equal(buildLocalDiagnostic({ version: '0.4.1' }).app.version, '0.4.1');
  assert.equal(buildLocalDiagnostic({ version: ' 4.5.0-beta.1 ' }).app.version, '4.5.0-beta.1');
  const withControl = buildLocalDiagnostic({ version: '0.4.1\n\tC:\\Users\\alice\\x' });
  assert.equal(withControl.app.version.includes('\n'), false);
  assert.ok(withControl.app.version.includes('[redacted-path]'));
  assertNoLeak(withControl, ['alice']);
  assert.equal(buildLocalDiagnostic({ version: '   ' }).app.version, 'unknown');

  // redactSensitiveText 自身：普通文本不改动；控制字符归一化不算命中敏感模式。
  assert.deepEqual(redactSensitiveText('0.4.1'), { text: '0.4.1', redacted: false });
  const controlOnly = redactSensitiveText('a\u0000b');
  assert.equal(controlOnly.redacted, false);
  assert.equal(controlOnly.text, 'a b');
  assert.equal(redactSensitiveText('token=abc123').redacted, true);
  assert.equal(redactSensitiveText('token=abc123').text.includes('abc123'), false);
});

test('原因码：合法小写代码保留；命中敏感模式 → [redacted]；形状非法 → unknown', () => {
  const ok = buildLocalDiagnostic({ status: { reasonCode: 'identity-missing' } });
  assert.equal(ok.status.reasonCode, 'identity-missing');
  assert.equal(ok.truncated, false);

  for (const sensitive of [
    'sk-proj-abcdef123456',
    'Bearer abcdef',
    'C:\\Users\\alice\\lockfile',
    '/home/alice/.config',
    'token=abc123',
    'ghp_abcdefghijklmnopqrstuvwxyz0123456789',
  ]) {
    const s = buildLocalDiagnostic({ status: { reasonCode: sensitive } });
    assert.equal(s.status.reasonCode, '[redacted]', sensitive);
    assertNoLeak(s, ['abcdef', 'alice', 'lockfile', '.config', 'xyz012345']);
  }
  for (const invalid of ['', '   ', 'Not A Code', 'UPPER-CASE', '1abc', 'a..b', '秘密原因', 7 as unknown as string]) {
    assert.equal(buildLocalDiagnostic({ status: { reasonCode: invalid } }).status.reasonCode, 'unknown');
  }
});

test('report 白名单数字字段夹带字符串/对象/凭据 → unknown，不原样回显', () => {
  const summary = buildLocalDiagnostic({
    report: {
      samples: 'sk-live-SECRET1234567890',
      running: 'Bearer abc',
      captureState: 'token=abc',
      triggerMode: 'C:\\Users\\alice\\x',
      panelState: '/home/alice/x',
      counts: { foundFrames: { secret: 'object-secret' }, openEdges: 'alice-secret' },
    },
  });
  assert.equal(summary.status.running, 'unknown');
  assert.equal(summary.status.capture, 'unknown');
  assert.equal(summary.status.trigger, 'unknown');
  assert.equal(summary.status.panel, 'unknown');
  assert.equal(summary.counters.samples, 'unknown');
  assert.equal(summary.counters.foundFrames, 'unknown');
  assert.equal(summary.counters.openEdges, 'unknown');
  assertNoLeak(summary, ['SECRET1234567890', 'object-secret', 'alice-secret', 'Bearer', 'token=abc']);
});

/* ------------------------------------------------------------------ */
/* 4. 每字段长度上限                                                     */
/* ------------------------------------------------------------------ */

test('每字段长度：超过 maxStringLength 截断并带显式标记，短值不触发', () => {
  const longVersion = Array.from({ length: 60 }, (_, i) => `build-${i}`).join(' ');
  const s = buildLocalDiagnostic({ version: longVersion });
  assert.equal(s.truncated, true);
  assert.equal(s.truncation.fieldLength, true);
  assert.equal(s.truncation.entries, false);
  assert.equal(s.truncation.outputBytes, false);
  assert.equal(Array.from(s.app.version).length, DIAGNOSTIC_DEFAULTS.maxStringLength);
  assert.ok(s.app.version.endsWith(DIAGNOSTIC_TRUNCATED_MARKER));
  assert.ok(s.app.version.includes('[truncated]'));
  assert.ok(s.app.version.startsWith('build-0 build-1'));

  const short = buildLocalDiagnostic({ version: '0.4.1', status: { reasonCode: 'ok' } });
  assert.equal(short.truncated, false);
  assert.equal(short.app.version, '0.4.1');

  const custom = buildLocalDiagnostic({
    version: 'abcdefghijklmnopqrstuvwxyz.'.repeat(5),
    limits: { maxStringLength: 40 },
  });
  assert.equal(custom.limits.maxStringLength, 40);
  assert.equal(Array.from(custom.app.version).length, 40);
  assert.ok(custom.app.version.endsWith(DIAGNOSTIC_TRUNCATED_MARKER));
  assert.equal(custom.truncated, true);
  assert.equal(custom.truncation.fieldLength, true);

  // 原因码同样受每字段上限约束（最近值 40 下取 121 字符的合法代码）。
  const longCode = `a${'.b'.repeat(60)}`;
  const code = buildLocalDiagnostic({ status: { reasonCode: longCode }, limits: { maxStringLength: 40 } });
  assert.equal(Array.from(code.status.reasonCode).length, 40);
  assert.ok(code.status.reasonCode.endsWith(DIAGNOSTIC_TRUNCATED_MARKER));
  assert.equal(code.truncation.fieldLength, true);
});

test('每字段长度按 Unicode 码点截断，不劈开代理对', () => {
  const emoji = buildLocalDiagnostic({ version: '😀'.repeat(100) });
  assert.equal(Array.from(emoji.app.version).length, DIAGNOSTIC_DEFAULTS.maxStringLength);
  assert.ok(emoji.app.version.endsWith(DIAGNOSTIC_TRUNCATED_MARKER));
  assert.equal(hasLoneSurrogate(emoji.app.version), false);
  assert.equal(emoji.truncation.fieldLength, true);

  const cjk = buildLocalDiagnostic({ version: '中文版本号'.repeat(40), limits: { maxStringLength: 40 } });
  assert.equal(Array.from(cjk.app.version).length, 40);
  assert.equal(hasLoneSurrogate(cjk.app.version), false);
  assert.equal(cjk.truncation.fieldLength, true);
  assert.deepEqual(JSON.parse(serialize(cjk)), cjk);
});

/* ------------------------------------------------------------------ */
/* 5. 耗时统计                                                           */
/* ------------------------------------------------------------------ */

test('耗时摘要：最近秩百分位、单值、非法样本过滤、空数组/非法 → unknown', () => {
  const rawTimings = {
    grabMs: [10, 20, 30, 40],
    detectMs: 12.34,
    roundMs: [1, 'x', -5, Number.NaN, Number.POSITIVE_INFINITY, 3],
    sincePrevMs: [],
  };
  const s = buildLocalDiagnostic({ timings: rawTimings as unknown as LocalDiagnosticInput['timings'] });
  assert.deepEqual(s.timings, {
    grabMs: { count: 4, p50Ms: 20, p95Ms: 40, maxMs: 40 },
    detectMs: { count: 1, p50Ms: 12.3, p95Ms: 12.3, maxMs: 12.3 },
    roundMs: { count: 2, p50Ms: 1, p95Ms: 3, maxMs: 3 },
    sincePrevMs: 'unknown',
  });
  assert.equal(s.truncated, false);

  const twenty = buildLocalDiagnostic({
    timings: { grabMs: Array.from({ length: 20 }, (_, i) => i + 1) },
  });
  assert.deepEqual(twenty.timings.grabMs, { count: 20, p50Ms: 10, p95Ms: 19, maxMs: 20 });

  const invalid = buildLocalDiagnostic({
    timings: { grabMs: 'fast', detectMs: {}, roundMs: [-1, Number.NaN], sincePrevMs: null } as unknown as LocalDiagnosticInput['timings'],
  });
  assert.deepEqual(invalid.timings, {
    grabMs: 'unknown',
    detectMs: 'unknown',
    roundMs: 'unknown',
    sincePrevMs: 'unknown',
  });
  assert.equal(invalid.truncated, false);
});

test('耗时样本上限：超过 MAX_TIMING_SAMPLES 只统计前 10000 个并显式标记', () => {
  const many = Array.from({ length: MAX_TIMING_SAMPLES + 5 }, (_, i) => i);
  const s = buildLocalDiagnostic({ timings: { grabMs: many } });
  const grab = s.timings.grabMs as LocalDiagnosticTimingSummary;
  assert.equal(grab.count, MAX_TIMING_SAMPLES);
  assert.equal(grab.maxMs, MAX_TIMING_SAMPLES - 1);
  assert.equal(grab.p50Ms, 4999);
  assert.equal(grab.p95Ms, 9499);
  assert.equal(s.truncated, true);
  assert.equal(s.truncation.timingSamples, true);
  assert.equal(s.truncation.entries, false);
  assert.equal(s.truncation.outputBytes, false);

  const exact = buildLocalDiagnostic({
    timings: { grabMs: Array.from({ length: MAX_TIMING_SAMPLES }, (_, i) => i) },
  });
  assert.equal((exact.timings.grabMs as LocalDiagnosticTimingSummary).count, MAX_TIMING_SAMPLES);
  assert.equal(exact.truncated, false);
});

/* ------------------------------------------------------------------ */
/* 6. 日志计数                                                           */
/* ------------------------------------------------------------------ */

test('日志摘要：只输出固定标记/标签计数，原文、路径、凭据、英雄/玩家名绝不出现', () => {
  const logLines = [
    '[augment] ▶ 面板出现 #1 @1.2s — 秘密英雄 阿狸',
    '[augment] ◀ 面板消失 #1 @2.3s',
    '[augment] 🔌 开截屏：死亡（等级 10）Bearer sk-secret-1234567890',
    '[augment] 🔌 关截屏：未见面板',
    '[augment] 未能确定本局英雄（C:\\Users\\alice\\lockfile token=abc）→ 不画标签',
    '[augment] 查不到强度：隐藏测试英雄',
    '[hexbox] ⚠ 警告：/home/alice/private',
    '[vision] ❌ 错误：ghp_abcdefghijklmnopqrstuvwxyz0123456789',
    '[ocr] 🧠 模型就绪 Player#1234',
    '[overlay-canvas] 普通日志',
    '[worker] 普通日志',
    '[something-else] 普通日志',
    'no tag secret line',
    '',
    '   ',
  ];
  const s = buildLocalDiagnostic({ logText: logLines });
  assert.equal(s.log.state, 'parsed');
  assert.equal(s.log.lines, 13);
  assert.deepEqual(s.sources, { report: 'not-provided', log: 'parsed' });
  assert.equal(s.truncated, false);
  assert.deepEqual(s.log.events, {
    panelOpened: 1,
    panelClosed: 1,
    heroUnresolved: 1,
    tierMissing: 1,
    captureOn: 1,
    captureOff: 1,
    warnings: 1,
    errors: 1,
    tagAugment: 6,
    tagHexbox: 1,
    tagVision: 1,
    tagOcr: 1,
    tagOverlayCanvas: 1,
    tagWorker: 1,
    tagOther: 2,
  });
  // 各 tag 之和恒等于扫描行数（每条非空行恰好归一类）。
  const tagSum = DIAGNOSTIC_LOG_EVENT_KEYS.filter((key) => key.startsWith('tag')).reduce(
    (sum, key) => sum + (s.log.events[key] ?? 0),
    0,
  );
  assert.equal(tagSum, s.log.lines);
  assertNoLeak(s, [
    '秘密英雄',
    '阿狸',
    'alice',
    'sk-secret',
    'token=abc',
    '隐藏测试英雄',
    'ghp_',
    'Player#1234',
    'lockfile',
    'private',
    '死亡',
    '未见面板',
    '普通日志',
    '面板出现',
    '未能确定本局英雄',
    'no tag',
  ]);

  // 文本/数组/CRLF 三种等价输入 → 逐字节相同输出。
  const fromString = buildLocalDiagnostic({ logText: logLines.join('\n') });
  const fromCrlf = buildLocalDiagnostic({ logText: logLines.join('\r\n') });
  assert.equal(serialize(fromString), serialize(s));
  assert.equal(serialize(fromCrlf), serialize(s));
});

test('日志扫描行数上限：超出 maxLogLines 的后续行不统计并标 logLines', () => {
  const lines = ['[augment] ▶ 面板出现', '[hexbox] ⚠', '[ocr] x', '[vision] y'];
  const capped = buildLocalDiagnostic({ logText: lines, limits: { maxLogLines: 3 } });
  assert.equal(capped.log.state, 'parsed');
  assert.equal(capped.log.lines, 3);
  assert.equal(capped.log.events.panelOpened, 1);
  assert.equal(capped.log.events.warnings, 1);
  assert.equal(capped.log.events.tagOcr, 1);
  // 已解析的日志对象始终带全部固定键；第 4 行（[vision] y）没被扫描到，所以是 0。
  assert.equal(capped.log.events.tagVision, 0);
  assert.equal(capped.log.events.tagOther, 0);
  assert.equal(capped.truncated, true);
  assert.equal(capped.truncation.logLines, true);
  assert.equal(capped.truncation.entries, false);
  assert.equal(capped.truncation.outputBytes, false);

  // 恰好 N 个非空行（尾部还有空行）不算截断。
  const exact = buildLocalDiagnostic({
    logText: 'line1\nline2\n\nline3\n   \n',
    limits: { maxLogLines: 3 },
  });
  assert.equal(exact.log.lines, 3);
  assert.equal(exact.log.events.tagOther, 3);
  assert.equal(exact.truncated, false);
  assert.equal(exact.truncation.logLines, false);
});

test('空日志 → state=empty、行数 0、事件为空，不算截断', () => {
  for (const emptyLog of ['', '  \n\t\r\n  ', [] as string[], ['', '   ']]) {
    const s = buildLocalDiagnostic({ logText: emptyLog });
    assert.equal(s.log.state, 'empty');
    assert.equal(s.log.lines, 0);
    assert.deepEqual(s.log.events, {});
    assert.deepEqual(s.sources, { report: 'not-provided', log: 'empty' });
    assert.equal(s.truncated, false);
  }
  assert.equal(buildLocalDiagnostic({ logText: null }).log.state, 'not-provided');
  assert.equal(buildLocalDiagnostic({ logText: undefined }).log.state, 'not-provided');
});

/* ------------------------------------------------------------------ */
/* 7. 空 / 损坏 / 缺字段                                                 */
/* ------------------------------------------------------------------ */

test('report 空对象 → empty；非对象/字符串/数组 → invalid，不崩溃也不回显内容', () => {
  const empty = buildLocalDiagnostic({ report: {} });
  assert.equal(empty.sources.report, 'empty');
  assert.deepEqual(empty.counters, {});
  assert.deepEqual(empty.timings, {});
  assert.equal(empty.status.panel, 'unknown');
  assert.equal(empty.truncated, false);

  for (const badReport of [null, [], 'not-json C:\\Users\\alice sk-secret', 42, true, ['[augment] ▶ 面板出现']]) {
    const s = buildLocalDiagnostic({ report: badReport });
    assert.equal(s.sources.report, 'invalid');
    assert.deepEqual(s.counters, {});
    assert.deepEqual(s.log.events, {});
    assert.equal(s.status.panel, 'unknown');
    assert.equal(s.truncated, false);
    assertNoLeak(s, ['alice', 'sk-secret', 'not-json', '面板出现']);
  }
});

test('report 字段损坏/类型错误：逐字段降级为 unknown 或省略，绝不带出嵌套文本', () => {
  const malformed = {
    running: 'yes',
    captureState: 'C:\\Users\\alice\\private',
    triggerMode: 'Bearer abcdef123456',
    panelState: 42,
    samples: '123',
    counts: {
      foundFrames: -1,
      openEdges: '2',
      closeEdges: 1.5,
      openStateFrames: null,
      droppedStaleFrames: 2 ** 60,
      leaked: 'SECRET_COUNT_TEXT',
    },
    trigger: { samples: 'NaN', lastApiError: 'SECRET_API_ERROR' },
    recognized: 'not-array SECRET_RECOGNIZED',
    labels: { length: 10, name: 'SECRET_LABEL_NAME' },
    reroll: { detected: 3.14, events: [{ secret: 'SECRET_REROLL' }] },
    closeConfirm: 'oops SECRET_CLOSE',
    timings: {
      grabMs: 'fast SECRET_TIMING',
      detectMs: [1, 'x', 5],
      roundMs: [],
      sincePrevMs: null,
    },
    champion: { name: 'SECRET_CHAMPION' },
  };
  const s = buildLocalDiagnostic({ report: malformed });
  assert.equal(s.sources.report, 'parsed');
  assert.equal(s.status.running, 'unknown');
  assert.equal(s.status.capture, 'unknown');
  assert.equal(s.status.trigger, 'unknown');
  assert.equal(s.status.panel, 'unknown');
  assert.equal(s.counters.samples, 'unknown');
  assert.equal(s.counters.foundFrames, 'unknown');
  assert.equal(s.counters.openEdges, 'unknown');
  assert.equal(s.counters.closeEdges, 'unknown');
  assert.equal(s.counters.openStateFrames, 'unknown');
  assert.equal(s.counters.droppedStaleFrames, 'unknown');
  assert.equal(s.counters.triggerSamples, 'unknown');
  assert.equal(s.counters.recognized, 'unknown');
  assert.equal(s.counters.labels, 'unknown');
  assert.equal(s.counters.rerollDetected, 'unknown');
  assert.equal(s.counters.closeConfirmCancelled, undefined);
  assert.equal((s.counters as Record<string, unknown>).leaked, undefined);
  assert.equal(s.timings.grabMs, 'unknown');
  assert.deepEqual(s.timings.detectMs, { count: 2, p50Ms: 1, p95Ms: 5, maxMs: 5 });
  assert.equal(s.timings.roundMs, 'unknown');
  assert.equal(s.timings.sincePrevMs, 'unknown');
  assert.equal(s.truncated, false);
  assertNoLeak(s, ['SECRET_', 'alice', 'private', 'Bearer', 'not-array', 'oops', 'fast']);
});

test('原型/继承属性不污染输出：只读自有白名单键', () => {
  const pollutedReport: unknown = JSON.parse(
    '{"__proto__":{"pollutedMetric":1,"polluted":true},"constructor":"x","samples":3,"counts":{"__proto__":{"p":1},"foundFrames":2}}',
  );
  const s = buildLocalDiagnostic({ report: pollutedReport });
  assert.equal(s.counters.samples, 3);
  assert.equal(s.counters.foundFrames, 2);
  assert.equal(Object.keys(s.counters).includes('pollutedMetric'), false);
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
  assert.equal((Object.prototype as unknown as Record<string, unknown>).pollutedMetric, undefined);

  const inherited = Object.create({ samples: 999, championName: 'SECRET_INHERITED', counts: { foundFrames: 888 } }) as Record<string, unknown>;
  inherited.counts = { openEdges: 4 };
  const s2 = buildLocalDiagnostic({ report: inherited, counters: Object.create({ samples: 5 }) as never });
  assert.equal(s2.counters.samples, undefined);
  assert.equal(s2.counters.foundFrames, undefined);
  assert.equal(s2.counters.openEdges, 4);
  assertNoLeak(s2, ['SECRET_INHERITED', 'championName']);
});

/* ------------------------------------------------------------------ */
/* 8. 条目 / 字节上限                                                    */
/* ------------------------------------------------------------------ */

test('条目总上限：按 counters → timings → features → log.events 固定顺序保留', () => {
  const full = buildLocalDiagnostic(richInput());
  const totalPossible = DIAGNOSTIC_COUNTER_KEYS.length + DIAGNOSTIC_TIMING_KEYS.length + DIAGNOSTIC_FEATURE_KEYS.length + DIAGNOSTIC_LOG_EVENT_KEYS.length;
  assert.equal(totalPossible, 37);
  // 默认 maxEntries=32：全部 37 个键时只保留前 32 个（丢掉日志尾部与 tag 计数）。
  assert.equal(full.limits.maxEntries, DIAGNOSTIC_DEFAULTS.maxEntries);
  assert.equal(entryCount(full), DIAGNOSTIC_DEFAULTS.maxEntries);
  assert.equal(full.truncated, true);
  assert.equal(full.truncation.entries, true);
  assert.equal(full.truncation.outputBytes, false);
  assert.deepEqual(Object.keys(full.counters), [...DIAGNOSTIC_COUNTER_KEYS]);
  assert.deepEqual(Object.keys(full.timings), [...DIAGNOSTIC_TIMING_KEYS]);
  assert.deepEqual(Object.keys(full.features), [...DIAGNOSTIC_FEATURE_KEYS]);
  const keptLogKeys = Object.keys(full.log.events);
  const expectedKeptLog = Math.max(0, DIAGNOSTIC_DEFAULTS.maxEntries - DIAGNOSTIC_COUNTER_KEYS.length - DIAGNOSTIC_TIMING_KEYS.length - DIAGNOSTIC_FEATURE_KEYS.length);
  assert.equal(keptLogKeys.length, expectedKeptLog);
  assert.deepEqual(keptLogKeys, DIAGNOSTIC_LOG_EVENT_KEYS.slice(0, expectedKeptLog));

  const five = buildLocalDiagnostic(richInput({ limits: { maxEntries: 5 } }));
  assert.deepEqual(five.counters, {
    samples: 10,
    triggerSamples: 20,
    foundFrames: 30,
    droppedStaleFrames: 40,
    openEdges: 50,
  });
  assert.deepEqual(five.timings, {});
  assert.deepEqual(five.features, {});
  assert.deepEqual(five.log, { state: 'parsed', lines: 12, events: {} });
  assert.equal(entryCount(five), 5);
  assert.equal(five.truncated, true);
  assert.equal(five.truncation.entries, true);
  assert.equal(five.truncation.outputBytes, false);
  assert.equal(five.truncation.logLines, false);

  const one = buildLocalDiagnostic(richInput({ limits: { maxEntries: 1 } }));
  assert.deepEqual(one.counters, { samples: 10 });
  assert.equal(entryCount(one), 1);

  // 键序不同的输入在上限下仍逐字节一致。
  const reversed = richInput({
    limits: { maxEntries: 5 },
    counters: Object.fromEntries(
      Object.entries(richInput().counters as Record<string, number>).reverse(),
    ) as LocalDiagnosticInput['counters'],
  });
  assert.equal(serialize(buildLocalDiagnostic(reversed)), serialize(five));
});

test('上限参数：非法值回落默认、越界值夹到允许范围', () => {
  const tight = buildLocalDiagnostic({
    limits: { maxOutputBytes: 1, maxEntries: 0, maxStringLength: 1, maxLogLines: 0 },
  });
  assert.deepEqual(tight.limits, {
    maxOutputBytes: 1024,
    maxEntries: 1,
    maxStringLength: 40,
    maxLogLines: 1,
  });
  const huge = buildLocalDiagnostic({
    limits: { maxOutputBytes: 10 ** 9, maxEntries: 10 ** 9, maxStringLength: 10 ** 9, maxLogLines: 10 ** 9 },
  });
  assert.deepEqual(huge.limits, {
    maxOutputBytes: 65_536,
    maxEntries: 256,
    maxStringLength: 256,
    maxLogLines: 500_000,
  });
  const invalid = buildLocalDiagnostic({
    limits: {
      maxOutputBytes: '1024' as unknown as number,
      maxEntries: Number.NaN,
      maxStringLength: Number.POSITIVE_INFINITY,
      maxLogLines: null as unknown as number,
    },
  });
  assert.deepEqual(invalid.limits, DIAGNOSTIC_DEFAULTS);
  assert.deepEqual(buildLocalDiagnostic({ limits: null }).limits, DIAGNOSTIC_DEFAULTS);
});

test('总输出字节上限：低上限时收缩到预算内，保留高优先级字段并显式标记', () => {
  const roomy = buildLocalDiagnostic(
    richInput({ limits: { maxOutputBytes: 65_536, maxEntries: 64, maxStringLength: 80, maxLogLines: 100 } }),
  );
  const roomyText = serialize(roomy);
  assert.equal(roomy.truncated, false);
  assert.equal(entryCount(roomy), 37);
  assert.ok(utf8Bytes(roomyText) < 4096, `bytes=${utf8Bytes(roomyText)}`);
  assert.ok(roomyText.includes('\n  "schema":')); // 预算够时用缩进版

  const tight = buildLocalDiagnostic(
    richInput({ limits: { maxOutputBytes: 1024, maxEntries: 64, maxStringLength: 80, maxLogLines: 100 } }),
  );
  const tightText = serialize(tight);
  assert.ok(utf8Bytes(tightText) <= 1024, `bytes=${utf8Bytes(tightText)}`);
  assert.equal(tight.truncated, true);
  assert.equal(tight.truncation.outputBytes, true);
  assert.equal(tight.truncation.entries, true);
  assert.equal(tight.limits.maxOutputBytes, 1024);
  assert.deepEqual(JSON.parse(tightText), tight);
  assert.equal(tight.generatedAt, '2026-12-18T14:00:00Z');
  assert.equal(tight.app.version, '1.2.3');
  assert.equal(tight.status.phase, 'InProgress');
  assert.ok(Object.keys(tight.counters).length > 0); // 高优先级的 counters 先保留
  assert.deepEqual(tight.features, {}); // 低优先级的先被丢
  assert.deepEqual(tight.log.events, {});
  assert.equal(entryCount(tight), entryCount(tight)); // 结构性断言见下
  assert.ok(entryCount(tight) < 37);
  // 再次格式化结果稳定（序列化本身不改对象）。
  assert.equal(serialize(tight), tightText);
});

test('总输出字节上限（极端钳制）：预算 1024 内仍返回合法、确定、显式截断的摘要', () => {
  const extreme = buildLocalDiagnostic(
    richInput({
      version: 'x'.repeat(500),
      status: {
        phase: 'InProgress',
        panel: 'open',
        capture: 'stream',
        trigger: 'api',
        running: true,
        reasonCode: `a${'.b'.repeat(80)}`,
      },
      limits: { maxOutputBytes: 1, maxEntries: 0, maxStringLength: 1, maxLogLines: 1 },
    }),
  );
  assert.deepEqual(extreme.limits, {
    maxOutputBytes: 1024,
    maxEntries: 1,
    maxStringLength: 40,
    maxLogLines: 1,
  });
  const text = serialize(extreme);
  assert.ok(utf8Bytes(text) <= 1024, `bytes=${utf8Bytes(text)}`);
  assert.equal(extreme.truncated, true);
  // 条目上限只留 1 个计数，固定段+截断字段本身已在 1024 预算内，无须再靠字节收缩兜底。
  assert.equal(extreme.truncation.outputBytes, false);
  assert.equal(extreme.truncation.entries, true);
  assert.equal(extreme.truncation.logLines, true);
  assert.equal(extreme.truncation.fieldLength, true);
  assert.equal(extreme.log.lines, 1);
  assert.equal(entryCount(extreme), 1);
  assert.equal(extreme.counters.samples, 10);
  assert.deepEqual(JSON.parse(text), extreme);
  assert.equal(serialize(extreme), text); // 同一摘要重复格式化输出稳定
});

test('摘要可组合：格式化后的 JSON 再解析一致，且无 undefined / 非有限数', () => {
  const s = buildLocalDiagnostic(richInput());
  const text = serialize(s);
  assert.equal(JSON.stringify(JSON.parse(text)), JSON.stringify(s));
  assert.equal(text.includes('undefined'), false);
  assert.equal(text.includes('NaN'), false);
  assert.equal(text.includes('Infinity'), false);
});
