/**
 * OCR 名字指纹资源（`name-fingerprints.json`）的定位、校验与加载。
 *
 * 它**不是**强度统计：是 `scripts/render-name-fingerprints.ps1` 用系统字体渲染的
 * OCR 模型产物（约 96KB），随安装包放进 `resources/data/`，开发时读仓库 `data/`。
 * 为什么要有这个回退：
 *   · 旧版本只把名字指纹嵌进 `templates.json`（`pnpm templates` 时生成），
 *     但应用内同步（`runDefaultSync`）拿不到构建期的 PowerShell 产物 —— 全新安装
 *     时没有旧模板包可继承，`carryNames` 只能给出空数组，第一阶段选人全部
 *     `拒绝:名字库为空`；
 *   · 现在同步优先继承旧包 names，其次用随包/仓库的只读资源补齐并写回模板包，
 *     覆盖层在模板包没有 names 时也直接回退读该资源（离线/同步失败也能用）；
 *   · 缺失时给出明确诊断（试过哪些路径、为什么不可用），绝不静默为零。
 *
 * 本文件只做纯读取/校验，不依赖 Electron，可被 CLI、同步引擎与单测共用。
 */

import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { NameEntry } from '@hexbox/vision';

/** 打包后它位于 `resources/data/name-fingerprints.json`，开发时位于 `data/`。 */
export const NAME_FINGERPRINTS_FILENAME = 'name-fingerprints.json';

export interface NameFingerprintTrial {
  readonly path: string;
  readonly error: string;
}

export type NameFingerprintLoad =
  | {
      readonly found: true;
      readonly path: string;
      readonly names: readonly NameEntry[];
      readonly tried: readonly NameFingerprintTrial[];
    }
  | {
      readonly found: false;
      readonly tried: readonly NameFingerprintTrial[];
    };

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * 校验并规范化名字指纹数组。
 *
 * 为什么校验这么严：这是随包资源，损坏/截断时宁可在加载日志里说清楚，
 * 也不要把半截 bits 交给 OCR —— `base64ToBits` 不会替我们核对长度。
 * `bits` 要求是 canonical base64（重新编码后与原串一致）且字节数正好
 * `ceil(width * height / 8)`；`championId` 必须唯一（同名英雄可以有多个）。
 */
export function parseNameFingerprints(raw: unknown): readonly NameEntry[] {
  if (!Array.isArray(raw)) throw new Error('名字指纹文件格式无效：顶层应为数组');
  const names: NameEntry[] = [];
  const seen = new Set<number>();
  for (let index = 0; index < raw.length; index += 1) {
    const where = `名字指纹[${index}]`;
    const value: unknown = raw[index];
    if (!isRecord(value)) throw new Error(`${where} 格式无效：应为对象`);
    const { championId, name, width, height, bits } = value;
    if (typeof championId !== 'number' || !Number.isInteger(championId) || championId <= 0) {
      throw new Error(`${where}.championId 无效：应为正整数`);
    }
    if (seen.has(championId)) throw new Error(`${where}.championId 重复：${championId}`);
    seen.add(championId);
    if (typeof name !== 'string' || name.trim().length === 0) {
      throw new Error(`${where}.name 无效：应为非空字符串`);
    }
    if (typeof width !== 'number' || !Number.isInteger(width) || width <= 0) {
      throw new Error(`${where}.width 无效：应为正整数`);
    }
    if (typeof height !== 'number' || !Number.isInteger(height) || height <= 0) {
      throw new Error(`${where}.height 无效：应为正整数`);
    }
    if (typeof bits !== 'string' || bits.length === 0) {
      throw new Error(`${where}.bits 无效：应为 base64 字符串`);
    }
    const decoded = Buffer.from(bits, 'base64');
    if (decoded.length !== Math.ceil((width * height) / 8)) {
      throw new Error(`${where}.bits 长度与 ${width}×${height} 不匹配`);
    }
    if (decoded.toString('base64') !== bits) {
      throw new Error(`${where}.bits 不是规范的 base64`);
    }
    names.push({ championId, name, width, height, bits });
  }
  return names;
}

/**
 * 读取并校验一个 `name-fingerprints.json`。错误直接抛出（带路径由调用方补）。
 */
export async function readNameFingerprintsFile(path: string): Promise<readonly NameEntry[]> {
  const text = await readFile(path, 'utf8');
  return parseNameFingerprints(JSON.parse(text) as unknown);
}

/**
 * 按顺序尝试若干候选路径；缺失、读失败、JSON 损坏、空数组都只记录尝试结果，
 * 找到第一份有效且非空的资源就返回。全部失败返回 `found: false`（不抛）。
 */
export async function loadBundledNameFingerprints(
  candidates: readonly string[],
): Promise<NameFingerprintLoad> {
  const tried: NameFingerprintTrial[] = [];
  for (const path of [...new Set(candidates)]) {
    try {
      const names = await readNameFingerprintsFile(path);
      if (names.length === 0) {
        tried.push({ path, error: '文件为空（0 个名字指纹）' });
        continue;
      }
      return { found: true, path, names, tried };
    } catch (error) {
      tried.push({ path, error: describeError(error) });
    }
  }
  return { found: false, tried };
}

/**
 * CLI（`pnpm sync` / `pnpm templates`）的候选顺序：cwd 的 data/（仓库根运行时的
 * 既有口径）→ storeRoot 本身 → storeRoot 的 ../data。后两个覆盖在仓库外运行、
 * `--data-dir` 指向另一目录等情形。
 */
export function nameFingerprintCandidates(storeRoot: string): readonly string[] {
  return [
    resolve(process.cwd(), 'data', NAME_FINGERPRINTS_FILENAME),
    resolve(storeRoot, NAME_FINGERPRINTS_FILENAME),
    resolve(storeRoot, '..', 'data', NAME_FINGERPRINTS_FILENAME),
  ];
}

export interface BundledNameFingerprintCandidateInput {
  readonly isPackaged: boolean;
  /** 打包后：`process.resourcesPath/data`（extraResources 的 to: data）。 */
  readonly resourcesDataDir: string;
  /** 开发时：仓库数据目录（dev `findDevRepoDataDir` 的结果），找不到为 null。 */
  readonly repoDataDir: string | null;
  /** 开发时：当前生效的数据目录（`resolveDataDir()`），找不到为 null。 */
  readonly currentDataDir: string | null;
}

/**
 * 覆盖层的候选顺序。
 *   · 打包后**只认** `resources/data/name-fingerprints.json`（随包只读资源），
 *     不去猜用户目录/仓库路径 —— 行为可预期，也避免被工作目录里的同名文件误导；
 *   · 开发时先仓库 data/，再当前数据目录，最后 resources（`HEXBOX_DATA_DIR`
 *     指向别处时也能从仓库里取到）。
 */
export function bundledNameFingerprintCandidates(
  input: BundledNameFingerprintCandidateInput,
): readonly string[] {
  const dirs: Array<string | null> = input.isPackaged
    ? [input.resourcesDataDir]
    : [input.repoDataDir, input.currentDataDir, input.resourcesDataDir];
  const unique = new Set<string>();
  for (const dir of dirs) {
    if (dir !== null && dir.length > 0) unique.add(join(dir, NAME_FINGERPRINTS_FILENAME));
  }
  return [...unique];
}
