/**
 * 本地诊断摘要（纯函数；显式输入 / 白名单 / 脱敏 / 上限）
 *
 * ── 用途 ────────────────────────────────────────────────────────────────
 * 用户或开发者**手动**把指定的一份 `report.json` / 覆盖层日志交给本模块，
 * 得到一份可贴进 issue 的小型 JSON 摘要：版本、平台、状态码、计数、
 * 耗时百分位、功能开关、固定日志标记的计数。
 *
 * ── 隐私边界（硬约定）─────────────────────────────────────────────────────
 *   · 只读白名单字段：report 里的 `champion` / `geometry` / `preset` /
 *     `apiLog` / `trigger.lastApiError` / 原始消息等**一律不读**；显式传入的
 *     非白名单键一律忽略。
 *   · 日志**只统计固定字面量标记的行数**，原文从不进入输出。
 *   · 白名单里的自由文本（`version` / `reasonCode`）仍会过脱敏兜底：
 *     Bearer/Basic、key=value 形式的 token/password/secret、`sk-…`、
 *     GitHub/AWS 前缀、JWT、长不透明串、Windows/POSIX/UNC/家目录路径。
 *   · 固定枚举值（phase / panel / capture / trigger / platform / arch）
 *     不匹配即 `'unknown'`，绝不原样回显。
 *   · 不读系统时钟、不读环境变量、不访问网络、不写盘；时间只能由调用方
 *     显式注入（`generatedAt`）。同一输入永远得到同一输出。
 *   · 总条目 maxEntries / 每字段字符数 maxStringLength / 日志扫描行数
 *     maxLogLines / 序列化后字节数 maxOutputBytes 全部有上限；任何截断
 *     都会把 `truncated` 置 true，并在 `truncation.*` 标出原因。
 *
 * ── 缺失语义 ──────────────────────────────────────────────────────────────
 *   · 固定字段（generatedAt / app / status）缺失或非法 → `'unknown'`；
 *   · 可选指标（counters / timings / features / log.events）键不存在就不出现
 *     （不编造 0）；键存在但值非法 → `'unknown'`；空日志/未提供日志由
 *     `log.state`（`empty` / `not-provided`）说明。
 *
 * 本模块不依赖 `node:*`，不 import 任何网络/文件模块；CLI 在
 * `scripts/export-diagnostic.mts`。
 */

/* ------------------------------------------------------------------ */
/* 1. 常量 / 白名单                                                      */
/* ------------------------------------------------------------------ */

export const LOCAL_DIAGNOSTIC_SCHEMA = 'hexbox.local-diagnostic';
export const LOCAL_DIAGNOSTIC_SCHEMA_VERSION = 1;

/** 截断后的文本字段末尾标记（含字面量 `truncated`，一眼可辨）。 */
export const DIAGNOSTIC_TRUNCATED_MARKER = '…[truncated]';

/** 单个耗时序列最多参与统计的样本数（多余的合法样本触发 `timingSamples`）。 */
export const MAX_TIMING_SAMPLES = 10_000;

/** 固定枚举：LCU 阶段（与 `overlay-status.ts` 的已知词汇同一口径）。 */
export const DIAGNOSTIC_PHASES = [
  'None',
  'Lobby',
  'Matchmaking',
  'ReadyCheck',
  'GameStart',
  'ChampSelect',
  'InProgress',
  'Reconnect',
  'WaitingForStats',
  'PreEndOfGame',
  'EndOfGame',
  'TerminatedInError',
] as const;

export const DIAGNOSTIC_PLATFORMS = [
  'win32',
  'darwin',
  'linux',
  'freebsd',
  'openbsd',
  'sunos',
  'aix',
  'android',
] as const;

export const DIAGNOSTIC_ARCHES = [
  'x64',
  'arm64',
  'ia32',
  'arm',
  'loong64',
  'riscv64',
  'mips',
  'mipsel',
  'ppc64',
  's390x',
] as const;

export const DIAGNOSTIC_PANELS = ['open', 'closed', 'unknown'] as const;
export const DIAGNOSTIC_CAPTURES = ['idle', 'stream', 'unavailable', 'unknown'] as const;
export const DIAGNOSTIC_TRIGGERS = ['api', 'pixel', 'unknown'] as const;

/** 计数字段白名单（固定顺序；输出也按此顺序，保证确定性）。 */
export const DIAGNOSTIC_COUNTER_KEYS = [
  'samples',
  'triggerSamples',
  'foundFrames',
  'droppedStaleFrames',
  'openEdges',
  'closeEdges',
  'openStateFrames',
  'recognized',
  'labels',
  'rerollDetected',
  'closeConfirmCancelled',
] as const;

/** 耗时字段白名单（单位毫秒；输入可为单个数字或数字数组）。 */
export const DIAGNOSTIC_TIMING_KEYS = ['grabMs', 'detectMs', 'roundMs', 'sincePrevMs'] as const;

/** 功能开关白名单（布尔或 on/off；其他键忽略）。 */
export const DIAGNOSTIC_FEATURE_KEYS = [
  'neuralOcr',
  'augmentChain',
  'labels',
  'recording',
  'dataCheck',
  'forensics',
  'apiTrigger',
] as const;

/**
 * 日志事件白名单（固定顺序）。
 * 前 8 个是「固定字面量标记」的命中行数；后 7 个是按行首 `[tag]` 归类的行数
 * （`tagOther` = 非空且不属于已知 tag 的行；各 tag 之和恒等于扫描行数）。
 */
export const DIAGNOSTIC_LOG_EVENT_KEYS = [
  'panelOpened',
  'panelClosed',
  'heroUnresolved',
  'tierMissing',
  'captureOn',
  'captureOff',
  'warnings',
  'errors',
  'tagAugment',
  'tagHexbox',
  'tagVision',
  'tagOcr',
  'tagOverlayCanvas',
  'tagWorker',
  'tagOther',
] as const;

export type DiagnosticPhase = (typeof DIAGNOSTIC_PHASES)[number] | 'unknown';
export type DiagnosticPlatform = (typeof DIAGNOSTIC_PLATFORMS)[number] | 'unknown';
export type DiagnosticArch = (typeof DIAGNOSTIC_ARCHES)[number] | 'unknown';
export type DiagnosticPanel = (typeof DIAGNOSTIC_PANELS)[number];
export type DiagnosticCapture = (typeof DIAGNOSTIC_CAPTURES)[number];
export type DiagnosticTrigger = (typeof DIAGNOSTIC_TRIGGERS)[number];
export type DiagnosticCounterKey = (typeof DIAGNOSTIC_COUNTER_KEYS)[number];
export type DiagnosticTimingKey = (typeof DIAGNOSTIC_TIMING_KEYS)[number];
export type DiagnosticFeatureKey = (typeof DIAGNOSTIC_FEATURE_KEYS)[number];
export type DiagnosticLogEventKey = (typeof DIAGNOSTIC_LOG_EVENT_KEYS)[number];
export type DiagnosticUnknown = 'unknown';
export type DiagnosticLogState = 'parsed' | 'empty' | 'not-provided';
export type DiagnosticReportSourceState = 'parsed' | 'empty' | 'invalid' | 'not-provided';

/* ------------------------------------------------------------------ */
/* 2. 上限                                                              */
/* ------------------------------------------------------------------ */

export interface LocalDiagnosticLimits {
  /** 序列化后 UTF-8 总字节上限（含末尾换行）。 */
  readonly maxOutputBytes: number;
  /** counters + timings + features + log.events 的键总数上限。 */
  readonly maxEntries: number;
  /** 自由文本单字段的 Unicode 码点数上限（version / reasonCode）。 */
  readonly maxStringLength: number;
  /** 日志最多扫描的非空行数。 */
  readonly maxLogLines: number;
}

/** 默认上限：紧凑、够定位问题即可；调用方可在 `LIMIT_RANGES` 内收紧或调整。 */
export const DIAGNOSTIC_DEFAULTS: LocalDiagnosticLimits = {
  maxOutputBytes: 4096,
  maxEntries: 32,
  maxStringLength: 80,
  maxLogLines: 20_000,
};

/** 各上限允许的范围（越界会被夹到边界；非法值回落到默认值）。 */
export const DIAGNOSTIC_LIMIT_RANGES = {
  maxOutputBytes: { min: 1024, max: 65_536 },
  maxEntries: { min: 1, max: 256 },
  maxStringLength: { min: 40, max: 256 },
  maxLogLines: { min: 1, max: 500_000 },
} as const satisfies Record<keyof LocalDiagnosticLimits, { readonly min: number; readonly max: number }>;

/* ------------------------------------------------------------------ */
/* 3. 输入 / 输出类型                                                   */
/* ------------------------------------------------------------------ */

export interface LocalDiagnosticStatusInput {
  readonly phase?: string | null;
  readonly panel?: string | null;
  readonly capture?: string | null;
  readonly trigger?: string | null;
  readonly running?: boolean | null;
  /** 原因码（小写蛇形/点分，如 `identity-missing`）；非法或含敏感内容 → unknown/redacted。 */
  readonly reasonCode?: string | null;
}

/**
 * 摘要的全部显式输入。
 *
 * 优先级：显式字段 > `report` 白名单推导 > `'unknown'`；显式 `null` 表示
 * “明确未知”（会覆盖 report 推导值），`undefined`/缺省表示未提供。
 * `report` 接受已 `JSON.parse` 的对象（不接收字符串；CLI 负责解析与报错）。
 */
export interface LocalDiagnosticInput {
  /** 应用版本（自由文本 → 脱敏 + 长度上限）。 */
  readonly version?: string | null;
  readonly platform?: string | null;
  readonly arch?: string | null;
  /** 仅接受显式注入的 ISO-8601 时间（不读系统时钟）；非法 → unknown。 */
  readonly generatedAt?: string | null;
  readonly status?: LocalDiagnosticStatusInput | null;
  readonly counters?: Readonly<Partial<Record<DiagnosticCounterKey, number | null>>> | null;
  readonly timings?:
    | Readonly<Partial<Record<DiagnosticTimingKey, number | readonly number[] | null>>>
    | null;
  readonly features?: Readonly<Partial<Record<DiagnosticFeatureKey, boolean | string | null>>> | null;
  /** 原始 `report.json` 对象（不可信；只按白名单读取）。 */
  readonly report?: unknown;
  /** 原始日志文本或按行切分的数组（不可信；只统计固定标记）。 */
  readonly logText?: string | readonly string[] | null;
  readonly limits?: Partial<LocalDiagnosticLimits> | null;
}

export interface LocalDiagnosticAppInfo {
  readonly version: string;
  readonly platform: DiagnosticPlatform;
  readonly arch: DiagnosticArch;
}

export interface LocalDiagnosticStatus {
  readonly phase: DiagnosticPhase;
  readonly panel: DiagnosticPanel;
  readonly capture: DiagnosticCapture;
  readonly trigger: DiagnosticTrigger;
  readonly running: boolean | DiagnosticUnknown;
  readonly reasonCode: string;
}

export interface LocalDiagnosticTimingSummary {
  readonly count: number;
  readonly p50Ms: number;
  readonly p95Ms: number;
  readonly maxMs: number;
}

export interface LocalDiagnosticLogInfo {
  readonly state: DiagnosticLogState;
  /** 已扫描的非空行数；未提供日志时为 `'unknown'`。 */
  readonly lines: number | DiagnosticUnknown;
  readonly events: Readonly<Partial<Record<DiagnosticLogEventKey, number>>>;
}

export interface LocalDiagnosticSources {
  readonly report: DiagnosticReportSourceState;
  readonly log: DiagnosticLogState;
}

export interface LocalDiagnosticTruncation {
  /** 条目超过上限被丢弃（含 `outputBytes` 收缩时连带丢弃的条目）。 */
  readonly entries: boolean;
  /** 自由文本超过 `maxStringLength` 被截断。 */
  readonly fieldLength: boolean;
  /** 输出超过 `maxOutputBytes`，已按优先级收缩到上限内。 */
  readonly outputBytes: boolean;
  /** 日志非空行数超过 `maxLogLines`，后续行未统计。 */
  readonly logLines: boolean;
  /** 耗时数组的合法样本超过 `MAX_TIMING_SAMPLES`，只统计了前 10000 个。 */
  readonly timingSamples: boolean;
}

export interface LocalDiagnosticSummary {
  readonly schema: typeof LOCAL_DIAGNOSTIC_SCHEMA;
  readonly schemaVersion: typeof LOCAL_DIAGNOSTIC_SCHEMA_VERSION;
  readonly generatedAt: string;
  readonly app: LocalDiagnosticAppInfo;
  readonly status: LocalDiagnosticStatus;
  readonly counters: Readonly<Partial<Record<DiagnosticCounterKey, number | DiagnosticUnknown>>>;
  readonly timings: Readonly<
    Partial<Record<DiagnosticTimingKey, LocalDiagnosticTimingSummary | DiagnosticUnknown>>
  >;
  readonly features: Readonly<Partial<Record<DiagnosticFeatureKey, boolean | DiagnosticUnknown>>>;
  readonly log: LocalDiagnosticLogInfo;
  readonly sources: LocalDiagnosticSources;
  /** 实际生效的上限（已夹到 `DIAGNOSTIC_LIMIT_RANGES`）。 */
  readonly limits: LocalDiagnosticLimits;
  /** 任一上限触发过（entries / fieldLength / outputBytes / logLines / timingSamples）。 */
  readonly truncated: boolean;
  readonly truncation: LocalDiagnosticTruncation;
}

/* ------------------------------------------------------------------ */
/* 4. 基础校验工具                                                       */
/* ------------------------------------------------------------------ */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function own(record: Record<string, unknown>, key: string): unknown {
  return Object.prototype.hasOwnProperty.call(record, key) ? record[key] : undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined;
}

interface PresentValue {
  readonly present: boolean;
  readonly value: unknown;
}

/** 只在自有属性且值不为 `undefined` 时算“显式提供”；`null` 算显式未知。 */
function presentValue(record: Record<string, unknown> | undefined, key: string): PresentValue {
  if (record === undefined) return { present: false, value: undefined };
  if (!Object.prototype.hasOwnProperty.call(record, key)) return { present: false, value: undefined };
  const value = record[key];
  if (value === undefined) return { present: false, value: undefined };
  return { present: true, value };
}

function hasOwn(record: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

function normalizeLimit(
  raw: unknown,
  fallback: number,
  range: { readonly min: number; readonly max: number },
): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return fallback;
  return Math.min(range.max, Math.max(range.min, Math.trunc(raw)));
}

function normalizeLimits(raw: unknown): LocalDiagnosticLimits {
  const record = asRecord(raw);
  return {
    maxOutputBytes: normalizeLimit(
      own(record ?? {}, 'maxOutputBytes'),
      DIAGNOSTIC_DEFAULTS.maxOutputBytes,
      DIAGNOSTIC_LIMIT_RANGES.maxOutputBytes,
    ),
    maxEntries: normalizeLimit(
      own(record ?? {}, 'maxEntries'),
      DIAGNOSTIC_DEFAULTS.maxEntries,
      DIAGNOSTIC_LIMIT_RANGES.maxEntries,
    ),
    maxStringLength: normalizeLimit(
      own(record ?? {}, 'maxStringLength'),
      DIAGNOSTIC_DEFAULTS.maxStringLength,
      DIAGNOSTIC_LIMIT_RANGES.maxStringLength,
    ),
    maxLogLines: normalizeLimit(
      own(record ?? {}, 'maxLogLines'),
      DIAGNOSTIC_DEFAULTS.maxLogLines,
      DIAGNOSTIC_LIMIT_RANGES.maxLogLines,
    ),
  };
}

function normalizeEnum<T extends string>(raw: unknown, allowed: readonly T[]): T | 'unknown' {
  return typeof raw === 'string' && (allowed as readonly string[]).includes(raw)
    ? (raw as T)
    : 'unknown';
}

function normalizeRunning(raw: unknown): boolean | DiagnosticUnknown {
  return typeof raw === 'boolean' ? raw : 'unknown';
}

function normalizeFeatureToggle(raw: unknown): boolean | DiagnosticUnknown {
  if (typeof raw === 'boolean') return raw;
  if (typeof raw === 'string') {
    const key = raw.trim().toLowerCase();
    if (key === 'on' || key === 'true' || key === '1') return true;
    if (key === 'off' || key === 'false' || key === '0') return false;
  }
  return 'unknown';
}

function normalizeCounter(raw: unknown): number | DiagnosticUnknown {
  return typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0 ? raw : 'unknown';
}

function isValidTimestamp(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false;
  const text = raw.trim();
  const match =
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|([+-])(\d{2}):(\d{2}))$/.exec(
      text,
    );
  if (match === null) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  if (hour > 23 || minute > 59 || second > 59) return false;
  if (match[7] !== undefined && (Number(match[8]) > 23 || Number(match[9]) > 59)) return false;
  // 校验真实日历日（2026-02-31 之类不接受）；不读取当前时间。
  const probe = new Date(0);
  probe.setUTCFullYear(year, month - 1, day);
  probe.setUTCHours(0, 0, 0, 0);
  return probe.getUTCFullYear() === year && probe.getUTCMonth() === month - 1 && probe.getUTCDate() === day;
}

/* ------------------------------------------------------------------ */
/* 5. 脱敏（兜底：即使白名单文本里混进凭据/路径也不外泄）                  */
/* ------------------------------------------------------------------ */

const REDACTED = '[redacted]';
const REDACTED_PATH = '[redacted-path]';
const REDACTED_URL = '[redacted-url]';

interface RedactionResult {
  readonly text: string;
  /** 是否命中过敏感模式（控制字符归一化不算）。 */
  readonly redacted: boolean;
}

/**
 * 对一段任意文本做**保守**脱敏（宁可多抹，不可漏抹）：
 *   URL → Bearer/Basic → key=value 秘密赋值 → 已知 token 前缀 / JWT / AWS →
 *   路径（Windows 盘符 / UNC / %ENV% / 家目录 / POSIX）→ 长不透明串。
 * 输出只保留占位标记；此函数不读外部状态。
 */
export function redactSensitiveText(input: string): RedactionResult {
  // 控制字符先压成空格：防止秘密值借换行/制表符逃过按“非空白”切分的规则。
  let text = input.replace(/[\u0000-\u001f\u007f]+/g, ' ');
  const before = text;

  // 1) URL（含 userinfo、路径、查询串）整体抹掉，之后再做路径兜底。
  text = text.replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>)]+/gi, REDACTED_URL);

  // 2) 常见认证头：Bearer / Basic 后的一整段凭据。
  text = text.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, `$1 ${REDACTED}`);

  // 3) key=value / "key": "value" 形式的秘密赋值。
  //    键名允许带任意前缀（HEXBOX_GITHUB_TOKEN=… / myApiKey: …），值允许带引号。
  text = text.replace(
    /(["']?[A-Za-z0-9_.-]*(?:token|key|secret|password|passwd|pwd|authorization|cookie|session|credential(?:s)?))(["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,
    `$1$2${REDACTED}`,
  );

  // 4) 已知 token 前缀 / JWT / AWS access key。
  text = text.replace(/\b(?:sk|rk|pk)-[A-Za-z0-9_-]{4,}/gi, REDACTED);
  text = text.replace(
    /\b(?:gh[pousr]_[A-Za-z0-9]{8,}|github_pat_[A-Za-z0-9_]{8,}|xox[baprs]-[A-Za-z0-9-]{8,})\b/g,
    REDACTED,
  );
  text = text.replace(/\bAKIA[0-9A-Z]{16}\b/g, REDACTED);
  text = text.replace(/\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\b/g, REDACTED);

  // 5) 路径：Windows 盘符 / UNC / %ENV% / $HOME / ~ / POSIX 绝对路径。
  text = text.replace(/\b[A-Za-z]:[\\/][^\s"'<>|]*/g, REDACTED_PATH);
  text = text.replace(/\\\\[^\s"'<>|]+/g, REDACTED_PATH);
  text = text.replace(/%[A-Za-z_][A-Za-z0-9_]*%[\\/][^\s"'<>|]*/g, REDACTED_PATH);
  text = text.replace(/\$(?:HOME|\{HOME\})[\\/][^\s"'<>|]*/g, REDACTED_PATH);
  text = text.replace(/~[\\/][^\s"'<>|]*/g, REDACTED_PATH);
  text = text.replace(/\/[^\s"'<>|]+/g, REDACTED_PATH);

  // 6) 长不透明串：≥24 位 hex，或 ≥24 位 base64url/标识符风格连续串（需同时含
  //    字母与数字，或大小写混合；全小写普通长词不算，避免把正常长版本号/原因码吞掉）。
  text = text.replace(/\b[A-Fa-f0-9]{24,}\b/g, REDACTED);
  text = text.replace(/[A-Za-z0-9_+=-]{24,}/g, (run) =>
    (/[0-9]/.test(run) && /[A-Za-z]/.test(run)) || (/[a-z]/.test(run) && /[A-Z]/.test(run))
      ? REDACTED
      : run,
  );

  return { text, redacted: text !== before };
}

interface TruncationFlags {
  entries: boolean;
  fieldLength: boolean;
  outputBytes: boolean;
  logLines: boolean;
  timingSamples: boolean;
}

function clampText(text: string, maxLength: number, flags: TruncationFlags): string {
  const chars = Array.from(text);
  if (chars.length <= maxLength) return text;
  flags.fieldLength = true;
  const keep = Math.max(0, maxLength - DIAGNOSTIC_TRUNCATED_MARKER.length);
  return chars.slice(0, keep).join('') + DIAGNOSTIC_TRUNCATED_MARKER;
}

/** 自由文本（version）：脱敏 → 压成单行 → 长度上限（带显式截断标记）。 */
function sanitizeFreeText(raw: string, maxLength: number, flags: TruncationFlags): string {
  const { text } = redactSensitiveText(raw);
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (normalized === '') return 'unknown';
  return clampText(normalized, maxLength, flags);
}

const CODE_PATTERN = /^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/;

/**
 * 原因码：先脱敏（命中即只留 `[redacted]`，不再尝试当代码校验，免得
 * `sk-…` 之类恰好符合代码形状），再校验小写代码形状；非法 → `'unknown'`。
 */
function sanitizeCode(raw: unknown, maxLength: number, flags: TruncationFlags): string {
  if (typeof raw !== 'string') return 'unknown';
  const redaction = redactSensitiveText(raw);
  if (redaction.redacted) return REDACTED;
  const normalized = redaction.text.replace(/\s+/g, ' ').trim();
  if (normalized === '' || normalized.length > 128) return 'unknown';
  if (!CODE_PATTERN.test(normalized)) return 'unknown';
  return clampText(normalized, maxLength, flags);
}

/* ------------------------------------------------------------------ */
/* 6. 耗时统计                                                          */
/* ------------------------------------------------------------------ */

const MAX_TIMING_MS = 1_000_000_000_000;

function isValidTiming(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= MAX_TIMING_MS;
}

function roundMs(value: number): number {
  const rounded = Math.round(value * 10) / 10;
  return rounded === 0 ? 0 : rounded;
}

/** 最近秩百分位（nearest-rank）：`ceil(p * n)` 第几个（1 起）。 */
function normalizeTiming(raw: unknown, flags: TruncationFlags): LocalDiagnosticTimingSummary | DiagnosticUnknown {
  let values: number[] = [];
  if (Array.isArray(raw)) {
    for (const item of raw as readonly unknown[]) {
      if (isValidTiming(item)) {
        if (values.length >= MAX_TIMING_SAMPLES) {
          flags.timingSamples = true;
          break;
        }
        values.push(item);
      }
    }
  } else if (isValidTiming(raw)) {
    values = [raw];
  }
  if (values.length === 0) return 'unknown';
  values.sort((a, b) => a - b);
  const count = values.length;
  const at = (percentile: number): number => {
    const index = Math.min(count - 1, Math.max(0, Math.ceil(percentile * count) - 1));
    return values[index] ?? 0;
  };
  return {
    count,
    p50Ms: roundMs(at(0.5)),
    p95Ms: roundMs(at(0.95)),
    maxMs: roundMs(values[count - 1] ?? 0),
  };
}

/* ------------------------------------------------------------------ */
/* 7. 日志计数（原文从不进入输出）                                         */
/* ------------------------------------------------------------------ */

const LOG_TAG_KEYS: Readonly<Record<string, DiagnosticLogEventKey>> = {
  augment: 'tagAugment',
  hexbox: 'tagHexbox',
  vision: 'tagVision',
  ocr: 'tagOcr',
  'overlay-canvas': 'tagOverlayCanvas',
  worker: 'tagWorker',
};

/** 固定字面量标记（与线上日志同一口径；日志形状变了这里只会少计、不会泄漏）。 */
const LOG_EVENT_MARKERS: readonly { readonly key: DiagnosticLogEventKey; readonly markers: readonly string[] }[] = [
  { key: 'panelOpened', markers: ['▶ 面板出现'] },
  { key: 'panelClosed', markers: ['◀ 面板消失'] },
  { key: 'heroUnresolved', markers: ['未能确定本局英雄'] },
  { key: 'tierMissing', markers: ['查不到强度'] },
  { key: 'captureOn', markers: ['开截屏：'] },
  { key: 'captureOff', markers: ['关截屏：'] },
  { key: 'warnings', markers: ['⚠'] },
  { key: 'errors', markers: ['❌', '⛔'] },
];

interface LogScan {
  readonly state: DiagnosticLogState;
  readonly lines: number | DiagnosticUnknown;
  readonly events: Record<string, number>;
}

function scanLog(logText: unknown, maxLines: number, flags: TruncationFlags): LogScan {
  if (logText === undefined || logText === null) {
    return { state: 'not-provided', lines: 'unknown', events: {} };
  }
  let text: string;
  if (typeof logText === 'string') {
    text = logText;
  } else if (Array.isArray(logText)) {
    text = (logText as readonly unknown[]).filter((line): line is string => typeof line === 'string').join('\n');
  } else {
    return { state: 'not-provided', lines: 'unknown', events: {} };
  }

  const counts = Object.fromEntries(DIAGNOSTIC_LOG_EVENT_KEYS.map((key) => [key, 0])) as Record<
    DiagnosticLogEventKey,
    number
  >;
  let scanned = 0;
  for (const rawLine of text.split(/\r\n|\n|\r/)) {
    const line = rawLine.trim();
    if (line === '') continue;
    if (scanned >= maxLines) {
      flags.logLines = true;
      break;
    }
    scanned += 1;

    const tag = /^\[([a-z][a-z0-9-]*)\]/.exec(line)?.[1];
    const tagKey = tag !== undefined && hasOwn(LOG_TAG_KEYS, tag) ? LOG_TAG_KEYS[tag] : undefined;
    if (tagKey !== undefined) counts[tagKey] += 1;
    else counts.tagOther += 1;

    for (const rule of LOG_EVENT_MARKERS) {
      if (rule.markers.some((marker) => line.includes(marker))) counts[rule.key] += 1;
    }
  }
  if (scanned === 0) return { state: 'empty', lines: 0, events: {} };

  // 只输出计数；按白名单固定顺序落键。
  const events: Record<string, number> = {};
  for (const key of DIAGNOSTIC_LOG_EVENT_KEYS) events[key] = counts[key];
  return { state: 'parsed', lines: scanned, events };
}

/* ------------------------------------------------------------------ */
/* 8. report.json 白名单抽取                                            */
/* ------------------------------------------------------------------ */

const REPORT_COUNT_KEYS = [
  'foundFrames',
  'droppedStaleFrames',
  'openEdges',
  'closeEdges',
  'openStateFrames',
] as const satisfies readonly DiagnosticCounterKey[];

interface ReportExtraction {
  readonly counters: Partial<Record<DiagnosticCounterKey, unknown>>;
  readonly timings: Partial<Record<DiagnosticTimingKey, unknown>>;
  readonly status: {
    readonly panel?: unknown;
    readonly capture?: unknown;
    readonly trigger?: unknown;
    readonly running?: unknown;
  };
}

/**
 * 从已解析的 report 对象里抽取白名单字段。
 * 只读这里的键；其余（champion / geometry / preset / apiLog / trigger.lastApiError …）
 * 一概不触碰。`recognized` / `labels` 只取数组长度，元素内容不进入任何地方。
 */
function extractReport(report: Record<string, unknown> | undefined): ReportExtraction {
  const counters: Partial<Record<DiagnosticCounterKey, unknown>> = {};
  const timings: Partial<Record<DiagnosticTimingKey, unknown>> = {};
  const status: { panel?: unknown; capture?: unknown; trigger?: unknown; running?: unknown } = {};
  if (report === undefined) return { counters, timings, status };

  const samples = presentValue(report, 'samples');
  if (samples.present) counters.samples = samples.value;

  const counts = asRecord(own(report, 'counts'));
  if (counts !== undefined) {
    for (const key of REPORT_COUNT_KEYS) {
      const value = presentValue(counts, key);
      if (value.present) counters[key] = value.value;
    }
  }

  const trigger = asRecord(own(report, 'trigger'));
  if (trigger !== undefined) {
    const value = presentValue(trigger, 'samples');
    if (value.present) counters.triggerSamples = value.value;
  }

  const recognized = presentValue(report, 'recognized');
  if (recognized.present) {
    counters.recognized = Array.isArray(recognized.value) ? recognized.value.length : null;
  }
  const labels = presentValue(report, 'labels');
  if (labels.present) {
    counters.labels = Array.isArray(labels.value) ? labels.value.length : null;
  }

  const reroll = asRecord(own(report, 'reroll'));
  if (reroll !== undefined) {
    const value = presentValue(reroll, 'detected');
    if (value.present) counters.rerollDetected = value.value;
  }
  const closeConfirm = asRecord(own(report, 'closeConfirm'));
  if (closeConfirm !== undefined) {
    const value = presentValue(closeConfirm, 'cancelled');
    if (value.present) counters.closeConfirmCancelled = value.value;
  }

  const reportTimings = asRecord(own(report, 'timings'));
  if (reportTimings !== undefined) {
    for (const key of DIAGNOSTIC_TIMING_KEYS) {
      const value = presentValue(reportTimings, key);
      if (value.present) timings[key] = value.value;
    }
  }

  status.panel = own(report, 'panelState');
  status.capture = own(report, 'captureState');
  status.trigger = own(report, 'triggerMode');
  status.running = own(report, 'running');
  return { counters, timings, status };
}

/* ------------------------------------------------------------------ */
/* 9. 序列化与字节上限                                                   */
/* ------------------------------------------------------------------ */

const UTF8_ENCODER = new TextEncoder();

function utf8ByteLength(text: string): number {
  return UTF8_ENCODER.encode(text).length;
}

/**
 * 确定性序列化：固定键顺序 + 两空格缩进 + 末尾换行。
 * 若缩进版超过 `summary.limits.maxOutputBytes`（极小的自定义上限），退回紧凑
 * JSON（仍带末尾换行）；`buildLocalDiagnostic` 保证紧凑版也在上限内。
 */
export function formatLocalDiagnostic(summary: LocalDiagnosticSummary): string {
  const pretty = `${JSON.stringify(summary, null, 2)}\n`;
  if (utf8ByteLength(pretty) <= summary.limits.maxOutputBytes) return pretty;
  return `${JSON.stringify(summary)}\n`;
}

/* ------------------------------------------------------------------ */
/* 10. 构建摘要                                                         */
/* ------------------------------------------------------------------ */

interface Draft {
  generatedAt: string;
  app: { version: string; platform: DiagnosticPlatform; arch: DiagnosticArch };
  status: LocalDiagnosticStatus;
  counters: Record<string, number | DiagnosticUnknown>;
  timings: Record<string, LocalDiagnosticTimingSummary | DiagnosticUnknown>;
  features: Record<string, boolean | DiagnosticUnknown>;
  log: { state: DiagnosticLogState; lines: number | DiagnosticUnknown; events: Record<string, number> };
  sources: LocalDiagnosticSources;
}

function finalizeSummary(
  draft: Draft,
  limits: LocalDiagnosticLimits,
  flags: TruncationFlags,
): LocalDiagnosticSummary {
  const truncation: LocalDiagnosticTruncation = {
    entries: flags.entries,
    fieldLength: flags.fieldLength,
    outputBytes: flags.outputBytes,
    logLines: flags.logLines,
    timingSamples: flags.timingSamples,
  };
  const truncated =
    truncation.entries ||
    truncation.fieldLength ||
    truncation.outputBytes ||
    truncation.logLines ||
    truncation.timingSamples;
  return {
    schema: LOCAL_DIAGNOSTIC_SCHEMA,
    schemaVersion: LOCAL_DIAGNOSTIC_SCHEMA_VERSION,
    generatedAt: draft.generatedAt,
    app: {
      version: draft.app.version,
      platform: draft.app.platform,
      arch: draft.app.arch,
    },
    status: {
      phase: draft.status.phase,
      panel: draft.status.panel,
      capture: draft.status.capture,
      trigger: draft.status.trigger,
      running: draft.status.running,
      reasonCode: draft.status.reasonCode,
    },
    counters: { ...draft.counters },
    timings: { ...draft.timings },
    features: { ...draft.features },
    log: {
      state: draft.log.state,
      lines: draft.log.lines,
      events: { ...draft.log.events },
    },
    sources: {
      report: draft.sources.report,
      log: draft.sources.log,
    },
    limits: {
      maxOutputBytes: limits.maxOutputBytes,
      maxEntries: limits.maxEntries,
      maxStringLength: limits.maxStringLength,
      maxLogLines: limits.maxLogLines,
    },
    truncated,
    truncation,
  };
}

function fitsBudget(summary: LocalDiagnosticSummary): boolean {
  return utf8ByteLength(formatLocalDiagnostic(summary)) <= summary.limits.maxOutputBytes;
}

/** 删除对象按插入顺序的最后一个键；返回是否删掉了东西。 */
function dropLastKey<T>(record: Record<string, T>): boolean {
  const keys = Object.keys(record);
  const last = keys[keys.length - 1];
  if (last === undefined) return false;
  delete record[last];
  return true;
}

/**
 * 生成诊断摘要（纯函数；不读时钟、不读文件/环境/网络）。
 *
 * 上限行为（全部确定性）：
 *  1. `maxEntries`：按 counters → timings → features → log.events 的顺序保留
 *     前 N 个键（各段内部按白名单固定顺序），其余丢弃并置 `entries`。
 *  2. `maxOutputBytes`：若完整摘要超限，先置 `outputBytes`，再按
 *     log.events → features → timings → counters 的逆序逐个丢键（同时置
 *     `entries`）；仍不够时把 `version` / `reasonCode` 收缩为 `[truncated]`。
 *     最终 `formatLocalDiagnostic` 的 UTF-8 字节数一定 ≤ `maxOutputBytes`。
 *  3. `maxLogLines` / `MAX_TIMING_SAMPLES` 见各自字段说明。
 */
export function buildLocalDiagnostic(input: LocalDiagnosticInput = {}): LocalDiagnosticSummary {
  const rawInput: Record<string, unknown> = isRecord(input) ? input : {};
  const limits = normalizeLimits(own(rawInput, 'limits'));
  const flags: TruncationFlags = {
    entries: false,
    fieldLength: false,
    outputBytes: false,
    logLines: false,
    timingSamples: false,
  };

  /* —— 头部字段 —— */
  const rawVersion = own(rawInput, 'version');
  const version = typeof rawVersion === 'string' ? sanitizeFreeText(rawVersion, limits.maxStringLength, flags) : 'unknown';
  const platform = normalizeEnum(own(rawInput, 'platform'), DIAGNOSTIC_PLATFORMS);
  const arch = normalizeEnum(own(rawInput, 'arch'), DIAGNOSTIC_ARCHES);
  const rawTime = own(rawInput, 'generatedAt');
  const generatedAt = isValidTimestamp(rawTime) ? rawTime.trim() : 'unknown';

  /* —— report 来源状态与白名单抽取 —— */
  const rawReport = own(rawInput, 'report');
  let reportState: DiagnosticReportSourceState;
  let reportRecord: Record<string, unknown> | undefined;
  if (rawReport === undefined) {
    reportState = 'not-provided';
  } else if (!isRecord(rawReport)) {
    reportState = 'invalid';
  } else {
    reportRecord = rawReport;
    reportState = Object.keys(rawReport).length === 0 ? 'empty' : 'parsed';
  }
  const report = extractReport(reportRecord);

  /* —— 状态字段（显式 > report > unknown；显式 null = 明确未知）—— */
  const explicitStatus = asRecord(own(rawInput, 'status'));
  const statusRaw = (key: string, reportValue: unknown): unknown => {
    const explicit = presentValue(explicitStatus, key);
    return explicit.present ? explicit.value : reportValue;
  };
  const status: LocalDiagnosticStatus = {
    phase: normalizeEnum(statusRaw('phase', undefined), DIAGNOSTIC_PHASES),
    panel: normalizeEnum(statusRaw('panel', report.status.panel), DIAGNOSTIC_PANELS),
    capture: normalizeEnum(statusRaw('capture', report.status.capture), DIAGNOSTIC_CAPTURES),
    trigger: normalizeEnum(statusRaw('trigger', report.status.trigger), DIAGNOSTIC_TRIGGERS),
    running: normalizeRunning(statusRaw('running', report.status.running)),
    reasonCode: sanitizeCode(statusRaw('reasonCode', undefined), limits.maxStringLength, flags),
  };

  /* —— 计数 / 耗时 / 功能开关（按白名单固定顺序构建，保证确定性）—— */
  const explicitCounters = asRecord(own(rawInput, 'counters'));
  const counters: Record<string, number | DiagnosticUnknown> = {};
  for (const key of DIAGNOSTIC_COUNTER_KEYS) {
    const explicit = presentValue(explicitCounters, key);
    const reportHas = hasOwn(report.counters, key);
    if (!explicit.present && !reportHas) continue;
    counters[key] = normalizeCounter(explicit.present ? explicit.value : report.counters[key]);
  }

  const explicitTimings = asRecord(own(rawInput, 'timings'));
  const timings: Record<string, LocalDiagnosticTimingSummary | DiagnosticUnknown> = {};
  for (const key of DIAGNOSTIC_TIMING_KEYS) {
    const explicit = presentValue(explicitTimings, key);
    const reportHas = hasOwn(report.timings, key);
    if (!explicit.present && !reportHas) continue;
    timings[key] = normalizeTiming(explicit.present ? explicit.value : report.timings[key], flags);
  }

  const explicitFeatures = asRecord(own(rawInput, 'features'));
  const features: Record<string, boolean | DiagnosticUnknown> = {};
  for (const key of DIAGNOSTIC_FEATURE_KEYS) {
    const explicit = presentValue(explicitFeatures, key);
    if (!explicit.present) continue;
    features[key] = normalizeFeatureToggle(explicit.value);
  }

  /* —— 日志：只统计固定标记 —— */
  const logScan = scanLog(own(rawInput, 'logText'), limits.maxLogLines, flags);
  const log = { state: logScan.state, lines: logScan.lines, events: { ...logScan.events } };

  /* —— 条目总上限 —— */
  let totalEntries =
    Object.keys(counters).length +
    Object.keys(timings).length +
    Object.keys(features).length +
    Object.keys(log.events).length;
  while (totalEntries > limits.maxEntries) {
    // 逆优先级：先丢日志事件，再 features → timings → counters。
    if (dropLastKey(log.events) || dropLastKey(features) || dropLastKey(timings) || dropLastKey(counters)) {
      totalEntries -= 1;
      flags.entries = true;
      continue;
    }
    break;
  }

  const draft: Draft = {
    generatedAt,
    app: { version, platform, arch },
    status,
    counters,
    timings,
    features,
    log,
    sources: { report: reportState, log: logScan.state },
  };

  /* —— 总输出字节上限 —— */
  let summary = finalizeSummary(draft, limits, flags);
  if (fitsBudget(summary)) return summary;

  flags.outputBytes = true;
  summary = finalizeSummary(draft, limits, flags);
  if (fitsBudget(summary)) return summary;

  // 按逆优先级逐个丢动态条目；每丢一个都重新检查（条目少，代价可忽略）。
  const trimmingOrder: Array<() => boolean> = [
    () => dropLastKey(draft.log.events),
    () => dropLastKey(draft.features),
    () => dropLastKey(draft.timings),
    () => dropLastKey(draft.counters),
  ];
  for (const dropOne of trimmingOrder) {
    while (dropOne()) {
      flags.entries = true;
      summary = finalizeSummary(draft, limits, flags);
      if (fitsBudget(summary)) return summary;
    }
  }

  // 动态条目全空仍超限：收缩自由文本字段。
  for (const shrink of [
    () => {
      if (draft.app.version === 'unknown' || draft.app.version === '[truncated]') return false;
      draft.app.version = '[truncated]';
      return true;
    },
    () => {
      if (draft.status.reasonCode === 'unknown' || draft.status.reasonCode === '[truncated]') return false;
      draft.status = { ...draft.status, reasonCode: '[truncated]' };
      return true;
    },
  ]) {
    if (!shrink()) continue;
    flags.fieldLength = true;
    summary = finalizeSummary(draft, limits, flags);
    if (fitsBudget(summary)) return summary;
  }

  // 理论兜底（范围下限保证通常到不了这里）：只留最小骨架，全部标 unknown。
  const minimal: Draft = {
    generatedAt: 'unknown',
    app: { version: 'unknown', platform: 'unknown', arch: 'unknown' },
    status: {
      phase: 'unknown',
      panel: 'unknown',
      capture: 'unknown',
      trigger: 'unknown',
      running: 'unknown',
      reasonCode: 'unknown',
    },
    counters: {},
    timings: {},
    features: {},
    log: { state: 'not-provided', lines: 'unknown', events: {} },
    sources: { report: 'not-provided', log: 'not-provided' },
  };
  const minimalFlags: TruncationFlags = { ...flags, outputBytes: true, entries: true };
  return finalizeSummary(minimal, limits, minimalFlags);
}
