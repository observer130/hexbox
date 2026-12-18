/**
 * 手动本地诊断摘要导出（P1 · 显式手动、严格本地）
 *
 * 为什么有这个脚本：真机上的 augment/overlay 问题需要一份可人工查看、可手动
 * 分享的最小诊断摘要；但真实 `report.json` 与日志里混有英雄/玩家/路径/凭据，
 * 直接发原始文件会泄漏隐私。这里把「选文件」交给 caller 的显式参数，把「字段白名单、
 * 脱敏、上限、截断标记」交给纯函数 `packages/vision/src/local-diagnostic.ts`；
 * 脚本自己只做本地文件 I/O 与参数解析。
 *
 * 边界：
 *   - 不联网、不上传、不启动后台任务；只有显式传入 `--report` / `--log` 才读取
 *     这两个本地文件，只有显式传入 `--out` 才写文件（否则只写 stdout）。
 *   - 没有隐式默认输入路径，不扫描目录，不自动记录对局或截图。
 *   - 错误信息只给出参数名与错误码，不回显文件内容或用户传入的路径。
 *   - `--out` 不允许指向 `--report` / `--log` 输入文件（不会覆盖原始文件）。
 *   - 报告不是合法 JSON 时不让原始字节进入摘要：传入 `null` 让纯函数按
 *     `sources.report = 'invalid'` 降级，并在 stderr 给出一行警告。
 *
 * 用法（帮助文本由 `--help` 打印）：
 *   node --experimental-strip-types scripts/export-diagnostic.mts \
 *     --report debug/sessions/<dir>/report.json \
 *     [--log debug/logs/overlay.log] [--out my-summary.json]
 *   node --experimental-strip-types scripts/export-diagnostic.mts --help
 *
 * 退出码：0 = 成功或打印帮助；2 = 参数/用法错误；1 = 本地读写失败。
 */

import { readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DIAGNOSTIC_DEFAULTS,
  DIAGNOSTIC_LIMIT_RANGES,
  DIAGNOSTIC_TRUNCATED_MARKER,
  MAX_TIMING_SAMPLES,
  buildLocalDiagnostic,
  formatLocalDiagnostic,
  type LocalDiagnosticInput,
} from '../packages/vision/src/local-diagnostic.ts';

type CliOptions = {
  report?: string;
  log?: string;
  out?: string;
  generatedAt?: string;
  appVersion?: string;
  phase?: string;
  reasonCode?: string;
};

type ParsedArgs =
  | { readonly kind: 'help' }
  | { readonly kind: 'run'; readonly options: CliOptions }
  | { readonly kind: 'error'; readonly message: string };

const VALUE_OPTIONS: ReadonlyMap<string, keyof CliOptions> = new Map([
  ['--report', 'report'],
  ['--log', 'log'],
  ['--out', 'out'],
  ['--generated-at', 'generatedAt'],
  ['--app-version', 'appVersion'],
  ['--phase', 'phase'],
  ['--reason-code', 'reasonCode'],
]);

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function helpText(): string {
  return [
    'Hexbox 本地诊断摘要导出（P1 · 显式手动）',
    '',
    '用法：',
    '  node --experimental-strip-types scripts/export-diagnostic.mts --report <report.json> [--log <overlay.log>] [--out <summary.json>]',
    '  node --experimental-strip-types scripts/export-diagnostic.mts --log <overlay.log> [--out <summary.json>]',
    '  node --experimental-strip-types scripts/export-diagnostic.mts --help',
    '',
    '输入（至少显式给一个；没有隐式默认路径，不扫描目录，不自动记录）：',
    '  --report <file>        会话/诊断 report JSON；只读取白名单字段',
    '  --log <file>           overlay 日志文本；只统计固定行首标签与固定标记，不保留原文',
    '  --out <file>           摘要 JSON 的输出文件；省略或写 "-" 时只写 stdout（不落盘）',
    '  --generated-at <iso>   摘要时间戳（ISO-8601）；省略时用本次运行时刻（UTC）',
    '  --app-version <text>   app.version 标签；省略时读本仓库 package.json 的 version',
    '  --phase <name>         status.phase（LoL 客户端阶段白名单值；其他值 → unknown）',
    '  --reason-code <code>   status.reasonCode（小写稳定原因码；命中敏感模式 → [redacted]，形状不符 → unknown）',
    '',
    '仅本地、仅手动：',
    '  - 不发起任何网络请求，不上传、不埋点、不启动后台任务；只读你显式给出的文件，只在 --out 时写这一个文件。',
    '  - 不要用本工具收集截图/帧、原始日志、LCU 凭据或游戏进程数据；它不读取这些来源。',
    '  - 输出是固定形状的摘要：app（version/platform/arch）、固定枚举/计数、耗时分布（count/p50/p95/max）、',
    '    固定功能开关、固定日志标记/标签计数；不包含原始路径、窗口标题、英雄/玩家/装备/对局身份、帧画面、',
    '    原始日志行或 token。',
    '  - 兜底脱敏：自由文本字段（version/reasonCode）中的路径/URL/凭据模式会替换为 [redacted*]；日志与报告原文',
    '    不会进入输出。',
    `  - 上限：总输出 ≤ ${DIAGNOSTIC_DEFAULTS.maxOutputBytes} UTF-8 字节；动态条目 ≤ ${DIAGNOSTIC_DEFAULTS.maxEntries}；每字段 ≤ ${DIAGNOSTIC_DEFAULTS.maxStringLength} 码点；`,
    `    日志最多扫描 ${DIAGNOSTIC_DEFAULTS.maxLogLines} 个非空行；耗时每种最多 ${MAX_TIMING_SAMPLES} 个合法样本；`,
    `    超限会裁剪并置 truncated${DIAGNOSTIC_TRUNCATED_MARKER} / truncation 对应标记；输出字节下限 ${DIAGNOSTIC_LIMIT_RANGES.maxOutputBytes.min}，`,
    '    裁剪后仍超限会继续收缩到固定骨架。',
    '  - --out 不允许与 --report / --log 指向同一文件（不会覆盖原始输入）。',
    '  - 摘要可分享前请自行检查；脱敏是兜底而非授权上传。本工具不会替你发送任何内容。',
    '',
    '退出码：0 = 成功或打印帮助；2 = 参数/用法错误；1 = 本地读写失败。',
    '',
  ].join('\n');
}

function parseArgs(argv: readonly string[]): ParsedArgs {
  const options: CliOptions = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined) continue;
    if (arg === '--help' || arg === '-h') return { kind: 'help' };
    const key = VALUE_OPTIONS.get(arg);
    if (key === undefined) {
      // 不回显未知参数：用户可能误传了带凭据的字符串。
      if (arg.startsWith('-')) {
        return { kind: 'error', message: '存在未知选项；仅支持 --help 中列出的选项。' };
      }
      return { kind: 'error', message: '不接受位置参数；请用 --report / --log 显式指定输入文件。' };
    }
    const value = argv[i + 1];
    if (value === undefined || value.startsWith('--')) {
      return { kind: 'error', message: `选项 ${arg} 缺少取值。` };
    }
    if (options[key] !== undefined) {
      return { kind: 'error', message: `选项 ${arg} 重复。` };
    }
    options[key] = value;
    i += 1;
  }
  if (options.report === undefined && options.log === undefined) {
    return {
      kind: 'error',
      message: '至少显式指定 --report <file> 或 --log <file> 之一；没有隐式默认路径。',
    };
  }
  return { kind: 'run', options };
}

/** 只在错误路径上输出，且绝不回显路径/原始错误消息。 */
function safeErrorCode(error: unknown): string {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string' && /^[A-Za-z0-9_]+$/.test(code)) return code;
  }
  return '未知错误';
}

/** 解析到可用于“同一文件”判断的绝对路径（尽量解开 symlink；Windows 忽略大小写）。 */
function comparablePath(path: string): string {
  const absolute = resolve(path);
  let resolvedPath = absolute;
  try {
    resolvedPath = realpathSync.native(absolute);
  } catch {
    try {
      resolvedPath = join(realpathSync.native(dirname(absolute)), basename(absolute));
    } catch {
      // 路径不存在或父目录不可解析：退回字面绝对路径比较。
    }
  }
  return process.platform === 'win32' ? resolvedPath.toLowerCase() : resolvedPath;
}

/** 两个已存在路径是否指向同一文件（覆盖硬链接；路径比较只能挡住同一路径/符号链接）。 */
function sameExistingFile(left: string, right: string): boolean {
  try {
    const leftStat = statSync(left, { bigint: true });
    const rightStat = statSync(right, { bigint: true });
    return leftStat.dev === rightStat.dev && leftStat.ino === rightStat.ino;
  } catch {
    return false;
  }
}

function readDefaultAppVersion(): string {
  try {
    const raw: unknown = JSON.parse(readFileSync(resolve(ROOT, 'package.json'), 'utf8'));
    if (typeof raw === 'object' && raw !== null && 'version' in raw) {
      const version = (raw as { version?: unknown }).version;
      if (typeof version === 'string' && version.trim().length > 0) return version;
    }
  } catch {
    // 读不到本仓库元数据不妨碍导出；纯函数会把 version 记成 unknown。
  }
  return 'unknown';
}

/**
 * 解析报告文本。解析失败时返回 `null`（而不是原文），确保损坏字节不进入摘要；
 * 调用方在 stderr 打印一条不含路径/内容的警告。合法 JSON 包括数组/标量/`null`，
 * 由纯函数按 `invalid` 或空对象处理。
 */
function parseReportText(text: string): { readonly value: unknown; readonly warning?: string } {
  try {
    return { value: JSON.parse(text) as unknown };
  } catch {
    return {
      value: null,
      warning: '警告：--report 不是合法 JSON；来源记为 invalid，原文字节不会进入摘要。',
    };
  }
}

function main(argv: readonly string[]): number {
  const parsed = parseArgs(argv);
  if (parsed.kind === 'help') {
    process.stdout.write(helpText());
    return 0;
  }
  if (parsed.kind === 'error') {
    process.stderr.write(`参数错误：${parsed.message}\n`);
    process.stderr.write('运行 --help 查看用法与隐私边界。\n');
    return 2;
  }
  const options = parsed.options;
  const outIsStdout = options.out === undefined || options.out === '-';
  if (options.out !== undefined && !outIsStdout) {
    const outComparable = comparablePath(options.out);
    for (const [label, inputPath] of [
      ['--report', options.report],
      ['--log', options.log],
    ] as const) {
      if (
        inputPath !== undefined &&
        (comparablePath(inputPath) === outComparable || sameExistingFile(options.out, inputPath))
      ) {
        process.stderr.write(`参数错误：--out 不能与 ${label} 输入指向同一文件（不会覆盖原始输入）。\n`);
        return 2;
      }
    }
  }

  let reportValue: unknown;
  let hasReport = false;
  if (options.report !== undefined) {
    let reportText: string;
    try {
      reportText = readFileSync(options.report, 'utf8');
    } catch (error) {
      process.stderr.write(`错误：读取 --report 失败（${safeErrorCode(error)}）。\n`);
      return 1;
    }
    const parsedReport = parseReportText(reportText);
    if (parsedReport.warning !== undefined) process.stderr.write(`${parsedReport.warning}\n`);
    reportValue = parsedReport.value;
    hasReport = true;
  }

  let logText: string | undefined;
  if (options.log !== undefined) {
    try {
      logText = readFileSync(options.log, 'utf8');
    } catch (error) {
      process.stderr.write(`错误：读取 --log 失败（${safeErrorCode(error)}）。\n`);
      return 1;
    }
  }

  const hasStatusOverride = options.phase !== undefined || options.reasonCode !== undefined;
  const input: LocalDiagnosticInput = {
    version: options.appVersion ?? readDefaultAppVersion(),
    platform: process.platform,
    arch: process.arch,
    generatedAt: options.generatedAt ?? new Date().toISOString(),
    ...(hasStatusOverride
      ? {
          status: {
            ...(options.phase !== undefined ? { phase: options.phase } : {}),
            ...(options.reasonCode !== undefined ? { reasonCode: options.reasonCode } : {}),
          },
        }
      : {}),
    ...(hasReport ? { report: reportValue } : {}),
    ...(logText !== undefined ? { logText } : {}),
  };

  const summary = buildLocalDiagnostic(input);
  const text = formatLocalDiagnostic(summary);

  if (!outIsStdout) {
    try {
      writeFileSync(options.out as string, text, 'utf8');
    } catch (error) {
      process.stderr.write(`错误：写入 --out 失败（${safeErrorCode(error)}）。\n`);
      return 1;
    }
    process.stdout.write(
      `已写入本地诊断摘要：${Buffer.byteLength(text, 'utf8')} 字节（上限 ${summary.limits.maxOutputBytes}，未上传）。\n`,
    );
    if (summary.truncated) {
      process.stdout.write('注意：摘要已截断，详见 truncated / truncation 字段。\n');
    }
    return 0;
  }

  process.stdout.write(text);
  return 0;
}

process.exitCode = main(process.argv.slice(2));
